import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { Err, Ok, type Result, tryAsync } from 'wellcrafted/result';
import type {
	CancelRecordingResult,
	WhisperingRecordingState,
} from '$lib/constants/audio';
import { IS_WINDOWS } from '$lib/constants/platform';
import { FsServiceLive } from '$lib/services/desktop/fs';
import {
	type CpalRecordingParams,
	RecorderError,
	type RecorderService,
	type RecordingQuality,
	type SpeechStats,
	type StartedRecording,
	type StoppedRecording,
} from '$lib/services/recorder/types';
import {
	asDeviceIdentifier,
	type Device,
	type DeviceAcquisitionOutcome,
	type DeviceIdentifier,
	type UpdateStatusMessageFn,
} from '$lib/services/types';

/**
 * Audio recording data returned from the Rust method
 */
type AudioRecording = {
	sampleRate: number;
	channels: number;
	durationSeconds: number;
	/** The recording that was stopped */
	recordingId: string;
	/** Rust `Option` fields arrive as `null` when empty */
	filePath?: string | null;
	/** Bytes in that file on disk; null when its length couldn't be read */
	fileBytes?: number | null;
	/** A problem during recording that left the file usable but incomplete */
	warning?: string | null;
	quality: RecordingQuality;
	/** Null when the speech detector didn't run */
	speech?: SpeechStats | null;
};

/** The native recording in progress (Rust `CurrentRecording`) */
export type NativeRecording = {
	recordingId: string;
	capturesSystemAudio: boolean;
	/** A failure stopped capture; the recording only waits to be stopped */
	captureStopped: boolean;
};

/** The native recording in progress, if any: begun and not yet stopped or
 * cancelled. Lets a reloaded window pick its recording up again. */
export async function currentNativeRecording(): Promise<
	Result<NativeRecording | null, RecorderError>
> {
	return invoke<NativeRecording | null>('get_current_recording');
}

/**
 * After an init or start that seemed to fail (maybe only its reply was
 * lost): closes the session if it is this recording and never began, and
 * tells whether this recording is in fact recording, so it isn't forgotten
 * while the native recorder keeps it running. Null when it isn't;
 * `captureStopped` is left out when it couldn't be checked.
 */
async function begunAfterFailure(
	recordingId: string,
): Promise<{ captureStopped?: boolean } | null> {
	const { data: outcome } = await invoke<'discarded' | 'recording' | 'none'>(
		'discard_unstarted_session',
		{ recordingId },
	);
	if (outcome === 'discarded' || outcome === 'none') return null;
	// It began, or the cleanup itself failed: ask what is recording
	const { data: current, error: currentError } = await currentNativeRecording();
	if (currentError) {
		// Only a clear "it began" counts without a current state
		return outcome === 'recording' ? {} : null;
	}
	if (current?.recordingId !== recordingId) return null;
	return { captureStopped: current.captureStopped };
}

/**
 * Enumerates available recording devices from the system.
 */
const enumerateDevices = async (): Promise<Result<Device[], RecorderError>> => {
	const { data: deviceNames, error: enumerateRecordingDevicesError } =
		await invoke<string[]>('enumerate_recording_devices');
	if (enumerateRecordingDevicesError) {
		return RecorderError.EnumerateDevices({
			cause: enumerateRecordingDevicesError,
		});
	}
	// On desktop, device names serve as both ID and label
	return Ok(
		deviceNames.map((name) => ({
			id: asDeviceIdentifier(name),
			label: name,
		})),
	);
};

/**
 * Device entries the Rust side adds for recording what the computer plays.
 * Must match SYSTEM_AUDIO_DEVICE, LEGACY_SYSTEM_AUDIO_DEVICE and
 * SYSTEM_AUDIO_MIX_SUFFIX in src-tauri/src/recorder/system_audio.rs.
 */
const SYSTEM_AUDIO_DEVICE = 'Sistem sesi (tüm çıkışlar)';
/** What the first system audio build called that entry */
const LEGACY_SYSTEM_AUDIO_DEVICE = 'Sistem sesi (varsayılan çıkış)';
const SYSTEM_AUDIO_MIX_SUFFIX = ' + sistem sesi';

/**
 * The name an entry is listed under today: a selection saved under the
 * entry's earlier name gets its current one; anything else is unchanged.
 */
export function upgradeLegacyDeviceName(deviceId: string): string {
	return deviceId === LEGACY_SYSTEM_AUDIO_DEVICE
		? SYSTEM_AUDIO_DEVICE
		: deviceId;
}

/**
 * Recorded until a device is selected: on Windows both sides of a call, so
 * nobody has to find the setting first (`finish-onboarding.ts` tells them).
 * Rust resolves "default" to the microphone Windows uses at that moment. It
 * isn't saved as a selection, so changing the microphone in Windows is enough.
 *
 * Other platforms can't record system audio; a microphone is picked for them.
 */
const DEFAULT_DEVICE = IS_WINDOWS
	? asDeviceIdentifier(`default${SYSTEM_AUDIO_MIX_SUFFIX}`)
	: null;

/** What device pickers call `DEFAULT_DEVICE`; choosing it clears the selection */
export const DEFAULT_DEVICE_LABEL = DEFAULT_DEVICE
	? "Windows'un varsayılan mikrofonu + sistem sesi"
	: null;

/** What a device entry records */
type CaptureMode = 'microphone' | 'microphone-and-system' | 'system';

function captureModeOf(selectedDeviceId: string | null): CaptureMode {
	const deviceId = selectedDeviceId || DEFAULT_DEVICE;
	if (!deviceId) return 'microphone';
	if (upgradeLegacyDeviceName(deviceId) === SYSTEM_AUDIO_DEVICE) {
		return 'system';
	}
	if (deviceId.endsWith(SYSTEM_AUDIO_MIX_SUFFIX)) {
		return 'microphone-and-system';
	}
	return 'microphone';
}

/** Whether a selection, or having none, records what the computer plays */
export function capturesSystemAudio(deviceId: string | null): boolean {
	return captureModeOf(deviceId) !== 'microphone';
}

const NO_FALLBACK_MESSAGES: Record<CaptureMode, string> = {
	microphone:
		"We couldn't find the selected microphone. Make sure it's connected and try again!",
	'microphone-and-system':
		"We couldn't find the selected microphone, and no other microphone is available to record with system audio. Make sure it's connected and try again!",
	system: "System audio recording isn't available.",
};

/**
 * Picks the device to record with: the selected one, or a fallback that
 * records the same sources. A microphone falls back to another microphone,
 * microphone + system audio to another microphone + system audio, and system
 * audio only to nothing else. With nothing selected, `DEFAULT_DEVICE` is used
 * where there is one, and otherwise the first microphone.
 */
function acquireDevice({
	deviceIds,
	selectedDeviceId: savedDeviceId,
	sendStatus,
}: {
	deviceIds: DeviceIdentifier[];
	selectedDeviceId: DeviceIdentifier | null;
	sendStatus: UpdateStatusMessageFn;
}): Result<DeviceAcquisitionOutcome, RecorderError> {
	// A selection saved under an entry's earlier name is that entry
	const selectedDeviceId =
		savedDeviceId && asDeviceIdentifier(upgradeLegacyDeviceName(savedDeviceId));
	if (selectedDeviceId && deviceIds.includes(selectedDeviceId)) {
		return Ok({ outcome: 'success', deviceId: selectedDeviceId });
	}

	const mode = captureModeOf(selectedDeviceId);
	const fallbackDeviceId = deviceIds.find((id) => captureModeOf(id) === mode);
	if (!fallbackDeviceId) {
		return RecorderError.NoDevice({
			message: selectedDeviceId
				? NO_FALLBACK_MESSAGES[mode]
				: "We couldn't find any microphones. Make sure they're connected and try again!",
		});
	}

	if (!selectedDeviceId && DEFAULT_DEVICE) {
		return Ok({ outcome: 'success', deviceId: DEFAULT_DEVICE });
	}

	if (!selectedDeviceId) {
		sendStatus({
			title: '🔍 No Device Selected',
			description:
				"No worries! We'll find the best microphone for you automatically...",
		});
		return Ok({
			outcome: 'fallback',
			reason: 'no-device-selected',
			deviceId: fallbackDeviceId,
		});
	}

	sendStatus({
		title: '⚠️ Finding a New Microphone',
		description:
			"That device isn't available. Let's try another one that records the same sources...",
	});
	return Ok({
		outcome: 'fallback',
		reason: 'preferred-device-unavailable',
		deviceId: fallbackDeviceId,
	});
}

/**
 * CPAL recorder service that uses the Rust CPAL method.
 * This service handles device enumeration, recording start/stop operations, and file management
 * for desktop audio recording using the CPAL library.
 */
export const CpalRecorderServiceLive: RecorderService = {
	/**
	 * Gets the current state of the recorder.
	 */
	getRecorderState: async (): Promise<
		Result<WhisperingRecordingState, RecorderError>
	> => {
		const { data: recordingId, error: getRecorderStateError } = await invoke<
			string | null
		>('get_current_recording_id');
		if (getRecorderStateError)
			return RecorderError.GetStateFailed({
				cause: getRecorderStateError,
			});

		return Ok(recordingId ? 'RECORDING' : 'IDLE');
	},

	enumerateDevices,

	/**
	 * Starts a recording session with the specified parameters.
	 * Handles device selection, fallback logic, and recording initialization.
	 *
	 * @param params - Recording parameters including device ID, recording ID and output folder
	 * @param callbacks - Callback functions for status updates
	 */
	startRecording: async (
		{
			selectedDeviceId,
			recordingId,
			outputFolder,
		}: CpalRecordingParams,
		{ sendStatus },
	): Promise<Result<StartedRecording, RecorderError>> => {
		const { data: devices, error: enumerateError } = await enumerateDevices();
		if (enumerateError) return Err(enumerateError);

		const { data: deviceOutcome, error: acquireDeviceError } = acquireDevice({
			deviceIds: devices.map((d) => d.id),
			selectedDeviceId,
			sendStatus,
		});
		if (acquireDeviceError) return Err(acquireDeviceError);

		// Use the device from the outcome
		const deviceIdentifier = deviceOutcome.deviceId;

		// Now initialize recording with the chosen device
		sendStatus({
			title: '🎤 Setting Up',
			description:
				captureModeOf(deviceIdentifier) === 'system'
					? 'Initializing your recording session and checking system audio access...'
					: 'Initializing your recording session and checking microphone access...',
		});

		const { error: initRecordingSessionError } = await invoke(
			'init_recording_session',
			{
				deviceIdentifier,
				recordingId,
				outputFolder,
			},
		);
		if (initRecordingSessionError) {
			// Closes a session the call may still have opened (its devices
			// would stay open); nothing can have begun yet
			await begunAfterFailure(recordingId);
			return RecorderError.InitFailed({
				cause: initRecordingSessionError,
			});
		}

		sendStatus({
			title: '🎙️ Starting Recording',
			description:
				'Recording session initialized, now starting to capture audio...',
		});
		const { error: startRecordingError } = await invoke<void>(
			'start_recording',
			{ recordingId },
		);
		if (startRecordingError) {
			// If the recording began anyway, it counts as started: it has to be
			// tracked to be stopped, and capture a failure already stopped is
			// passed on, in case its fatal warning never reached the window
			const begun = await begunAfterFailure(recordingId);
			if (!begun) {
				return RecorderError.StartFailed({ cause: startRecordingError });
			}
			return Ok({ ...deviceOutcome, ...begun });
		}

		return Ok(deviceOutcome);
	},

	/**
	 * Stops the recording and returns what the native recorder measured
	 * (duration, file, warnings); the file is read only when asked, and the
	 * caller shows that reading (the recorder is free by then).
	 *
	 * @param params - The recording meant; the native recorder refuses another
	 */
	stopRecording: async (
		{ recordingId },
		_callbacks,
	): Promise<Result<StoppedRecording, RecorderError>> => {
		// Stopping also closes the native session: no separate close call,
		// which could arrive late and close a session started meanwhile
		const { data: audioRecording, error: stopRecordingError } =
			await invoke<AudioRecording>('stop_recording', { recordingId });
		if (stopRecordingError) {
			return RecorderError.StopFailed({ cause: stopRecordingError });
		}

		const filePath = audioRecording.filePath ?? undefined;
		// The native recorder only stops the recording named, so another one
		// here means a broken reply; its file is named so it can be found
		if (audioRecording.recordingId !== recordingId) {
			return RecorderError.StopFailed({
				cause: `Expected recording ${recordingId}, but recording ${audioRecording.recordingId} was stopped (file: ${filePath ?? 'unknown'})`,
			});
		}
		// Desktop recorder should always write to a file
		if (!filePath) {
			return RecorderError.NoFilePath();
		}

		// Without a length that can be trusted there is no `file` entry at all,
		// and the caller reads the audio instead
		const { fileBytes } = audioRecording;
		const file =
			typeof fileBytes === 'number' &&
			Number.isSafeInteger(fileBytes) &&
			fileBytes >= 0
				? { path: filePath, size: fileBytes }
				: undefined;

		return Ok({
			loadBlob: async () => {
				// On failure the WAV file stays where it is
				const { data: blob, error: readRecordingFileError } =
					await FsServiceLive.pathToBlob(filePath);
				if (readRecordingFileError) {
					return RecorderError.ReadFileFailed({
						cause: readRecordingFileError,
					});
				}
				return Ok(blob);
			},
			durationSeconds: audioRecording.durationSeconds,
			filePath,
			...(file ? { file } : {}),
			warning: audioRecording.warning ?? undefined,
			quality: audioRecording.quality,
			speech: audioRecording.speech ?? undefined,
		});
	},

	/**
	 * Cancels the current recording: the native recorder discards the audio,
	 * closes the session and deletes the file.
	 *
	 * @param params - The recording meant; the native recorder refuses another
	 * @param callbacks - Callback functions for status updates
	 */
	cancelRecording: async (
		{ recordingId },
		{ sendStatus },
	): Promise<Result<CancelRecordingResult, RecorderError>> => {
		// Check current state first
		const { data: current, error: getCurrentRecordingError } =
			await currentNativeRecording();
		if (getCurrentRecordingError) {
			return RecorderError.GetStateFailed({
				cause: getCurrentRecordingError,
			});
		}

		if (!current) {
			return Ok({ status: 'no-recording' });
		}

		sendStatus({
			title: '🛑 Cancelling',
			description:
				'Safely stopping your recording and cleaning up resources...',
		});

		// Fails if the recording file could not be deleted, or if another
		// recording than the one meant is in progress
		const { error: cancelError } = await invoke<void>('cancel_recording', {
			recordingId,
		});
		if (cancelError) return Err(cancelError);

		return Ok({ status: 'cancelled' });
	},
};

/**
 * Wrapper function for Tauri invoke calls that handles errors consistently.
 * Converts Tauri invoke calls into Result types for better error handling.
 *
 * @param command - The Tauri command to invoke
 * @param args - Optional arguments to pass to the command
 */
async function invoke<T>(command: string, args?: Record<string, unknown>) {
	return tryAsync({
		try: async () => await tauriInvoke<T>(command, args),
		catch: (error) => RecorderError.InvokeFailed({ command, cause: error }),
	});
}
