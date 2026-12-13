import { nanoid } from 'nanoid/non-secure';
import { Err, Ok, type Result } from 'wellcrafted/result';
import type { WhisperingRecordingState } from '$lib/constants/audio';
import { PATHS } from '$lib/constants/paths';
import { defineMutation, defineQuery, queryClient } from '$lib/query/client';
import { WhisperingErr } from '$lib/result';
import { services } from '$lib/services';
import { desktopServices } from '$lib/services/desktop';
import {
	capturesSystemAudio,
	currentNativeRecording,
	type NativeRecording,
} from '$lib/services/desktop/recorder/cpal';
import type {
	RecorderError,
	RecorderService,
} from '$lib/services/recorder/types';
import type { DeviceIdentifier } from '$lib/services/types';
import { asDeviceIdentifier } from '$lib/services/types';
import { deviceConfig } from '$lib/state/device-config.svelte';
import { notify } from './notify';
import { forgetRecordings, noteRecordingBegun } from './recording-notes';

const recorderKeys = {
	recorderState: ['recorder', 'recorderState'] as const,
	devices: ['recorder', 'devices'] as const,
	startRecording: ['recorder', 'startRecording'] as const,
	stopRecording: ['recorder', 'stopRecording'] as const,
	cancelRecording: ['recorder', 'cancelRecording'] as const,
} as const;

type RecordingMethod = 'navigator' | 'ffmpeg' | 'cpal';

/**
 * The recording in progress: its ID (also its file name, used from start
 * through database save), the method it started with, so stopping reaches
 * the same recorder even if the setting changes meanwhile, and whether it
 * records what the computer plays.
 */
let currentRecording: {
	id: string;
	method: RecordingMethod;
	capturesSystemAudio: boolean;
} | null = null;

/** Whether a recording in this window is capturing system audio, so the
 * app's own sounds would end up in it. */
export function isCapturingSystemAudio(): boolean {
	return currentRecording?.capturesSystemAudio ?? false;
}

/** ID of the recording in progress in this window, if any. */
export function currentRecordingId(): string | undefined {
	return currentRecording?.id;
}

/**
 * Picking up a native recording that outlived a reload of this window (the
 * native recorder keeps running; this module's memory doesn't). Created by
 * the first caller, so no command acts before it is known. Cleared again
 * when the native recorder couldn't be asked, or a stop or cancel failed
 * (it may still be recording), so the next command asks again.
 */
let restored:
	| Promise<Result<NativeRecording | null, RecorderError>>
	| undefined;

/**
 * Takes over the native recording in progress, if this window doesn't know
 * it (after a reload), and returns it, so the caller can stop one whose
 * capture a failure already stopped. Every recorder command waits for it,
 * and fails if the native recorder couldn't be asked: not knowing whether
 * it records, a command could start a second recording.
 */
export function restoreRecording(): Promise<
	Result<NativeRecording | null, RecorderError>
> {
	restored ??= (async () => {
		if (!window.__TAURI_INTERNALS__ || currentRecording) return Ok(null);
		const { data: native, error } = await currentNativeRecording();
		if (error) {
			console.warn('Could not ask for a recording in progress:', error);
			restored = undefined;
			return Err(error);
		}
		if (!native || currentRecording) return Ok(null);
		currentRecording = {
			id: native.recordingId,
			method: 'cpal',
			capturesSystemAudio: native.capturesSystemAudio,
		};
		shownRecorderWarnings.set(native.recordingId, new Set());
		console.info(`Picked up recording ${native.recordingId} in progress`);
		return Ok(native);
	})();
	return restored;
}

/** The error a recorder command ends with when it couldn't learn whether a
 * recording is already in progress */
function restoreFailed(title: string, error: RecorderError) {
	return WhisperingErr({
		title,
		description: "Couldn't check whether a recording is already in progress.",
		serviceError: error,
	});
}

/** The method a recording would start with now: the setting, or the
 * browser recorder outside the desktop app. */
function currentMethod(): RecordingMethod {
	return window.__TAURI_INTERNALS__
		? deviceConfig.get('recording.method')
		: 'navigator';
}

/** Desktop recorders are only touched when their method is asked for. */
function serviceFor(method: RecordingMethod): RecorderService {
	switch (method) {
		case 'navigator':
			return services.navigatorRecorder;
		case 'ffmpeg':
			return desktopServices.ffmpegRecorder;
		case 'cpal':
			return desktopServices.cpalRecorder;
	}
}

/** The recorder of the recording in progress, or of the current setting. */
function activeRecorderService(): RecorderService {
	return serviceFor(currentRecording?.method ?? currentMethod());
}

/**
 * Recorder warnings already shown, per recording. Warning events during a
 * recording are each shown as they arrive; this only keeps the stop result
 * from showing one of them a second time. A recording's set exists from its
 * start until its stop or cancel finishes, so a warning that arrives while
 * stopping still counts.
 */
const shownRecorderWarnings = new Map<string, Set<string>>();

/**
 * A warning the stop result showed, per recording: its event may still
 * arrive after the stop, and only that one late copy is skipped.
 */
const stopResultWarnings = new Map<string, string>();
const STOP_RESULT_WARNING_TTL_MS = 30_000;

/**
 * Decides whether to show a warning event and, if so, notes it so the stop
 * result doesn't repeat it. Events name their recording, so a late one never
 * attaches to a newer recording.
 */
export function shouldShowRecorderWarning(
	recordingId: string,
	message: string,
): boolean {
	if (stopResultWarnings.get(recordingId) === message) {
		stopResultWarnings.delete(recordingId);
		return false;
	}
	shownRecorderWarnings.get(recordingId)?.add(message);
	return true;
}

/** Remembers a warning the stop result will show, until its late event
 * arrives or the TTL passes. */
function rememberStopResultWarning(recordingId: string, message: string) {
	stopResultWarnings.set(recordingId, message);
	setTimeout(() => {
		if (stopResultWarnings.get(recordingId) === message) {
			stopResultWarnings.delete(recordingId);
		}
	}, STOP_RESULT_WARNING_TTL_MS);
}

/** Forgets a finished recording: clears its warnings and, if it is still the
 * current one, the current recording (a newer one may have started). */
function releaseRecording(recordingId: string | undefined) {
	if (!recordingId) return;
	shownRecorderWarnings.delete(recordingId);
	if (currentRecording?.id === recordingId) currentRecording = null;
}

/** Runs a recorder call that ends a recording, then releases the recording
 * even if the call throws, so it can't block the next start. If the call
 * failed, the native recorder may still be recording: the next command asks
 * it again. */
async function releasingAfter<T extends { error: unknown }>(
	recordingId: string | undefined,
	call: () => Promise<T>,
): Promise<T> {
	let failed = true;
	try {
		const result = await call();
		failed = !!result.error;
		return result;
	} finally {
		releaseRecording(recordingId);
		if (failed) restored = undefined;
	}
}

const invalidateRecorderState = () =>
	queryClient.invalidateQueries({ queryKey: recorderKeys.recorderState });

function parseDeviceId(deviceId: string | null): DeviceIdentifier | null {
	if (!deviceId) return null;
	return asDeviceIdentifier(deviceId);
}

/**
 * A method's device list, cached under its own key: one method's devices
 * (e.g. CPAL's system audio entries) are never shown for another while its
 * list loads. It asks that method's recorder, whatever the setting says by
 * the time it runs, so its key and its data never part.
 */
function defineDevicesQuery(method: RecordingMethod) {
	return defineQuery({
		queryKey: [...recorderKeys.devices, method],
		queryFn: async () => {
			const { data, error } = await serviceFor(method).enumerateDevices();
			if (error) {
				return WhisperingErr({
					title: '❌ Failed to enumerate devices',
					serviceError: error,
				});
			}
			return Ok(data);
		},
	});
}

/** One device query per method, made when first asked for */
const devicesQueries = new Map<
	RecordingMethod,
	ReturnType<typeof defineDevicesQuery>
>();

function devicesQuery(method: RecordingMethod) {
	let query = devicesQueries.get(method);
	if (!query) {
		query = defineDevicesQuery(method);
		devicesQueries.set(method, query);
	}
	return query;
}

export const recorder = {
	/**
	 * Query that enumerates the recording devices, with labels, of the method
	 * chosen now. Read inside a reactive closure (`createQuery(() => …)`), it
	 * follows a change of method.
	 */
	get enumerateDevices() {
		return devicesQuery(currentMethod());
	},

	// Query that returns the recorder state (IDLE or RECORDING)
	getRecorderState: defineQuery({
		queryKey: recorderKeys.recorderState,
		queryFn: async () => {
			// A picked-up recording decides which recorder to ask
			const { error: restoreError } = await restoreRecording();
			if (restoreError) {
				return restoreFailed('❌ Failed to get recorder state', restoreError);
			}
			const { data: state, error: getStateError } =
				await activeRecorderService().getRecorderState();
			if (getStateError) {
				return WhisperingErr({
					title: '❌ Failed to get recorder state',
					serviceError: getStateError,
				});
			}
			return Ok(state);
		},
		initialData: 'IDLE' as WhisperingRecordingState,
	}),

	startRecording: defineMutation({
		mutationKey: recorderKeys.startRecording,
		mutationFn: async ({ toastId }: { toastId: string }) => {
			const { error: restoreError } = await restoreRecording();
			if (restoreError) {
				return restoreFailed('❌ Failed to start recording', restoreError);
			}
			// A second start must not take over the recording in progress
			if (currentRecording) {
				return WhisperingErr({
					title: '❌ Failed to start recording',
					description:
						'A recording is already in progress. Please stop the current recording before starting a new one.',
				});
			}

			// Read before awaiting, so the recording starts, stops and is saved
			// with one method even if the setting changes meanwhile
			const method = currentMethod();

			// Generate a unique recording ID that will serve as the file name
			const recordingId = nanoid();

			// Store the recording so stopping reuses its ID and method. Whether
			// it captures system audio is known from the selection before the
			// devices open: a fallback keeps the selection's sources, and with
			// nothing selected it is always a microphone.
			const selectedCpalDeviceId = deviceConfig.get('recording.cpal.deviceId');
			currentRecording = {
				id: recordingId,
				method,
				capturesSystemAudio:
					method === 'cpal' &&
					!!selectedCpalDeviceId &&
					capturesSystemAudio(selectedCpalDeviceId),
			};
			shownRecorderWarnings.set(recordingId, new Set());

			// Released on any failure, thrown or returned, so it can't block the
			// next start
			let started = false;
			try {
				// New app sounds stay silent from here on (isCapturingSystemAudio);
				// one still playing is cut off before capture opens, so it isn't
				// recorded
				if (currentRecording.capturesSystemAudio) services.sound.stopAll();

				// Prepare recording parameters based on which method we're using
				const baseParams = {
					recordingId,
				};

				// Resolve the output folder - use default if null
				const outputFolder = window.__TAURI_INTERNALS__
					? (deviceConfig.get('recording.cpal.outputFolder') ??
						(await PATHS.DB.RECORDINGS()))
					: '';

				const paramsMap = {
					navigator: {
						...baseParams,
						method: 'navigator' as const,
						selectedDeviceId: parseDeviceId(
							deviceConfig.get('recording.navigator.deviceId'),
						),
						bitrateKbps: deviceConfig.get('recording.navigator.bitrateKbps'),
					},
					ffmpeg: {
						...baseParams,
						method: 'ffmpeg' as const,
						selectedDeviceId: parseDeviceId(
							deviceConfig.get('recording.ffmpeg.deviceId'),
						),
						globalOptions: deviceConfig.get('recording.ffmpeg.globalOptions'),
						inputOptions: deviceConfig.get('recording.ffmpeg.inputOptions'),
						outputOptions: deviceConfig.get('recording.ffmpeg.outputOptions'),
						outputFolder,
					},
					cpal: {
						...baseParams,
						method: 'cpal' as const,
						// The same selection the system audio check used
						selectedDeviceId: parseDeviceId(selectedCpalDeviceId),
						outputFolder,
					},
				} as const;

				const params = paramsMap[method];

				const { data: deviceAcquisitionOutcome, error: startRecordingError } =
					await serviceFor(method).startRecording(params, {
						sendStatus: (options) =>
							notify.loading({ id: toastId, ...options }),
					});

				if (startRecordingError) {
					return WhisperingErr({
						title: '❌ Failed to start recording',
						serviceError: startRecordingError,
					});
				}
				started = true;
				if (method === 'cpal') {
					// The file it is written into, as the native recorder names it
					const folder = outputFolder.replace(/[\\/]+$/, '');
					noteRecordingBegun(recordingId, `${folder}/${recordingId}.wav`);
				}
				return Ok({ ...deviceAcquisitionOutcome, method });
			} finally {
				if (!started) {
					releaseRecording(recordingId);
					// The native recorder may have started it anyway (a lost reply
					// it couldn't settle): the next command asks it again
					restored = undefined;
				}
			}
		},
		onSettled: invalidateRecorderState,
	}),

	stopRecording: defineMutation({
		mutationKey: recorderKeys.stopRecording,
		mutationFn: async ({ toastId }: { toastId: string }) => {
			const { error: restoreError } = await restoreRecording();
			if (restoreError) {
				return restoreFailed('❌ Failed to stop recording', restoreError);
			}
			// Taken before awaiting the recorder, so a recording started
			// meanwhile can't lend it its ID; the recorder is told which
			// recording is meant
			const recordingId = currentRecording?.id;
			if (!recordingId) {
				return WhisperingErr({
					title: '❌ Failed to stop recording',
					description: 'No recording is in progress.',
				});
			}
			// The method it started with, whatever the setting says now
			const method = currentRecording?.method ?? currentMethod();
			const service = serviceFor(method);
			const shownWarnings = shownRecorderWarnings.get(recordingId);

			const { data: stopped, error: stopRecordingError } = await releasingAfter(
				recordingId,
				() =>
					service.stopRecording(
						{ recordingId },
						{
							sendStatus: (options) =>
								notify.loading({ id: toastId, ...options }),
						},
					),
			);

			if (stopRecordingError) {
				return WhisperingErr({
					title: '❌ Failed to stop recording',
					serviceError: stopRecordingError,
				});
			}

			// A warning already shown as an event during recording is not
			// repeated
			const warning =
				stopped.warning && !shownWarnings?.has(stopped.warning)
					? stopped.warning
					: undefined;
			if (warning) rememberStopResultWarning(recordingId, warning);

			return Ok({ ...stopped, warning, recordingId, method });
		},
		onSettled: invalidateRecorderState,
	}),

	cancelRecording: defineMutation({
		mutationKey: recorderKeys.cancelRecording,
		mutationFn: async ({ toastId }: { toastId: string }) => {
			const { error: restoreError } = await restoreRecording();
			if (restoreError) {
				return restoreFailed('❌ Failed to cancel recording', restoreError);
			}
			const recordingId = currentRecording?.id;
			if (!recordingId) return Ok({ status: 'no-recording' as const });
			const service = activeRecorderService();
			const { data: cancelResult, error: cancelRecordingError } =
				await releasingAfter(recordingId, () =>
					service.cancelRecording(
						{ recordingId },
						{
							sendStatus: (options) =>
								notify.loading({ id: toastId, ...options }),
						},
					),
				);

			if (cancelRecordingError) {
				return WhisperingErr({
					title: '❌ Failed to cancel recording',
					serviceError: cancelRecordingError,
				});
			}

			if (cancelResult.status === 'cancelled') forgetRecordings([recordingId]);
			return Ok(cancelResult);
		},
		onSettled: invalidateRecorderState,
	}),
};

/**
 * Get the recorder service for the current settings and environment
 */
export function recorderService() {
	return serviceFor(currentMethod());
}
