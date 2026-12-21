import { nanoid } from 'nanoid/non-secure';
import { defineErrors } from 'wellcrafted/error';
import { Err, Ok, type Result, tryAsync, trySync } from 'wellcrafted/result';
import { rpc } from '$lib/query';
import { defineMutation } from '$lib/query/client';
import {
	WhisperingErr,
	type WhisperingError,
	type WhisperingResult,
} from '$lib/result';
import { services } from '$lib/services';
import { type AudioSource, loadAudio } from '$lib/services/blob-store/types';
import { currentNativeRecording } from '$lib/services/desktop/recorder/cpal';
import {
	hasQualityNotes,
	isDamagedRecording,
	type RecordingQuality,
	type SpeechStats,
} from '$lib/services/recorder/types';
import { deviceConfig } from '$lib/state/device-config.svelte';
import { recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { transformationSteps } from '$lib/state/transformation-steps.svelte';
import { transformations } from '$lib/state/transformations.svelte';
import { vadRecorder } from '$lib/state/vad-recorder.svelte';
import * as transformClipboardWindow from '$routes/transform-clipboard/transformClipboardWindow.tauri';

const ImportError = defineErrors({
	NoImportableFiles: () => ({
		message: 'No valid audio or video files found',
	}),
});

import {
	APP_CLOSING_NOTICE,
	beginWork,
	countedAs,
	isAppClosing,
} from './app-closing';
import { delivery } from './delivery';
import { afterFailedSend } from './failed-send';
import { notify } from './notify';
import { askOnCard, isWaitingForUser } from './pending-card';
import { currentRecordingId, recorder, restoreRecording } from './recorder';
import {
	audioSavesSettled,
	isBeingDeleted,
	trackAudioSave,
} from './recording-deletion';
import { holdRecording, holdsForUser } from './recording-hold';
import { noteRecordingKept } from './recording-notes';
import {
	clearLongRecordingReminder,
	remindWhenLong,
} from './recording-reminder';
import { sound } from './sound';
import { text } from './text';
import {
	type AskReason,
	askReasonOf,
	autoSendDecision,
	describeSkippedTranscription,
	type SkippedTranscription,
	type TranscriptionOutcome,
	transcribeBlob,
	transcription,
	transcriptionInFlight,
	unstoredTranscript,
	wavAudioOnDisk,
} from './transcription';
import { transformer } from './transformer';
import { deliverUnstored } from './unstored-transcript';

/**
 * Application actions. These are mutations at the UI boundary that can be invoked
 * from anywhere: command registry, components, state modules, etc.
 *
 * They always return Ok() because there's nowhere left to propagate errors—errors flow
 * sideways through notify.error() instead of up the call stack. Actions are
 * the end of the operation chain.
 */

// Track manual recording start time for duration calculation
let manualRecordingStartTime: number | null = null;

/**
 * The manual recording operation running, if any. A request arriving
 * meanwhile is kept in `followUp` and run as soon as the operation ends,
 * instead of being dropped: a quick second press of the toggle while a
 * recording starts, or starting the next part while the previous one is
 * being stopped. Taken synchronously by the `run*` functions, which the
 * requests and follow-ups call directly (a mutation runs its function only
 * a few microtasks after being called).
 */
let operation: 'start' | 'stop' | 'cancel' | null = null;

/**
 * What to do once the running operation ends; only the latest request
 * counts. After a start, 'stop' or 'cancel' ends the recording it started;
 * after a stop or cancel, 'start' begins a new one.
 */
let followUp: 'start' | 'stop' | 'cancel' | null = null;

/**
 * A recording the native recorder gave up on (no more audio could be saved)
 * while an operation was running; it is stopped once that ends, if it is
 * still the recording in progress.
 */
let pendingFailureStopId: string | null = null;

/** The last recording whose failure was shown: the same failure can be seen
 * more than once (its event, a check after a reload, a reconciled start),
 * and only one recording is ever in progress. */
let lastFailureShownId: string | null = null;

const RECORDING_FAILURE_MESSAGE =
	'The recording stopped saving audio (e.g. the disk is full). What was saved is kept.';

/**
 * A recording the native recorder gave up on (no more audio can be saved):
 * says so once, in a notification that stays until dismissed, and stops it
 * so what was saved is kept. Only the recording in progress: returns false
 * for a late notice about an earlier one, which never stops a newer one.
 */
export function handleRecordingFailure(
	recordingId: string,
	message: string = RECORDING_FAILURE_MESSAGE,
): boolean {
	if (currentRecordingId() !== recordingId) return false;
	if (lastFailureShownId !== recordingId) {
		lastFailureShownId = recordingId;
		// The recording ended without the user
		notify.error({
			title: '❌ Recording stopped',
			description: message,
			persist: true,
			requireInteraction: true,
		});
	}
	stopRecordingAfterFailure(recordingId);
	return true;
}

/** Stops the recording in progress after a failure, once the running
 * operation (if any) ends. */
function stopRecordingAfterFailure(recordingId: string) {
	if (currentRecordingId() !== recordingId) return;
	if (operation) {
		pendingFailureStopId = recordingId;
		return;
	}
	inBackground(runStop());
}

/**
 * Ends the running operation and starts what waited for it: after a start,
 * a failure stop of its recording, else a requested cancel or stop; after a
 * stop or cancel, a requested start. Returns whether the recording a start
 * produced is already being ended, so that start isn't announced.
 */
function releaseRecordingOperation(): boolean {
	const ended = operation;
	const next = followUp;
	const failed = pendingFailureStopId;
	operation = null;
	followUp = null;
	pendingFailureStopId = null;
	const recordingId = currentRecordingId();
	if (failed && failed === recordingId) {
		inBackground(runStop());
		return true;
	}
	if (ended === 'start') {
		// A start that failed left nothing to end
		if (!recordingId) return false;
		if (next === 'cancel') {
			inBackground(runCancel());
			return true;
		}
		if (next === 'stop') {
			inBackground(runStop());
			return true;
		}
		return false;
	}
	if (next === 'start') inBackground(runStart());
	return false;
}

/** Runs an operation nobody awaits (a follow-up), logging what it throws */
function inBackground(operation: Promise<unknown>) {
	operation.catch((error) =>
		console.error('Recording operation failed:', error),
	);
}

/**
 * Runs an operation holding the mutex. The body releases it as soon as the
 * recorder is done (see releaseRecordingOperation); if the body throws first,
 * it is released anyway, so it can't block every later request.
 */
async function holdingOperation<T>(
	kind: 'start' | 'stop' | 'cancel',
	body: (release: () => boolean) => Promise<T>,
): Promise<T | undefined> {
	if (operation) return undefined;
	operation = kind;
	const endWork = beginWork('recording');
	let released = false;
	const release = () => {
		released = true;
		endWork();
		return releaseRecordingOperation();
	};
	try {
		return await body(release);
	} finally {
		if (!released) release();
	}
}

/**
 * Waits until a recording kept through a window reload is known, so a
 * request decides on the real state. False (after saying why) when the
 * native recorder couldn't be asked, or the request was taken up by
 * stopping a picked-up recording that can no longer save audio.
 */
async function recorderKnown(): Promise<boolean> {
	const { data: picked, error } = await restoreRecording();
	if (error) {
		notify.error({
			title: '❌ Recorder unavailable',
			description: "Couldn't check whether a recording is already in progress.",
			action: { type: 'more-details', error },
		});
		return false;
	}
	// A picked-up recording whose capture a failure stopped (also when the
	// startup check couldn't run) is stopped now, and the request that found
	// it ends here: a toggle meant to stop it mustn't queue a new start
	if (picked?.captureStopped && handleRecordingFailure(picked.recordingId)) {
		return false;
	}
	return true;
}

/** A start request: keeps a recording being started; during a stop or
 * cancel, starts a new one once it ends. */
async function requestStart() {
	if (!(await recorderKnown())) return;
	switch (operation) {
		case null:
			await runStart();
			return;
		case 'start':
			followUp = null;
			return;
		default:
			followUp = 'start';
	}
}

/** A stop request: during a start, stops what it starts; during a stop or
 * cancel, drops a start waiting for it. */
async function requestStop() {
	if (!(await recorderKnown())) return;
	switch (operation) {
		case null:
			await runStop();
			return;
		case 'start':
			followUp = 'stop';
			return;
		default:
			followUp = null;
	}
}

/** A cancel request: during a start, cancels what it starts; during a stop
 * or cancel, drops a start waiting for it. */
async function requestCancel() {
	if (!(await recorderKnown())) return;
	switch (operation) {
		case null:
			await runCancel();
			return;
		case 'start':
			followUp = 'cancel';
			return;
		default:
			followUp = null;
	}
}

/** A toggle: each press flips what the recording will end up doing, also
 * while an operation is running. */
async function requestToggle() {
	if (!(await recorderKnown())) return;
	switch (operation) {
		case null:
			if (currentRecordingId()) await runStop();
			else await runStart();
			return;
		case 'start':
			followUp = followUp ? null : 'stop';
			return;
		default:
			followUp = followUp === 'start' ? null : 'start';
	}
}

/**
 * Starts a manual recording. Returns its ID once it is announced; undefined
 * when it didn't start, or is already being ended (a failure, or a stop or
 * cancel requested while it started).
 */
async function runStart(): Promise<string | undefined> {
	if (isAppClosing()) {
		notify.warning(APP_CLOSING_NOTICE);
		return undefined;
	}
	return holdingOperation('start', startHolding);
}

async function startHolding(
	release: () => boolean,
): Promise<string | undefined> {
	settings.set('recording.mode', 'manual');

	const toastId = nanoid();
	const preparing = notify.loading({
		id: toastId,
		title: '🎙️ Preparing to record...',
		description: 'Setting up your recording environment...',
	});

	const { data: deviceAcquisitionOutcome, error: startRecordingError } =
		await recorder.startRecording({ toastId });

	if (startRecordingError) {
		// Release mutex after the actual start operation completes
		release();
		notify.error({ id: toastId, ...startRecordingError });
		return undefined;
	}

	const recordingId = currentRecordingId();
	// Track start time for duration calculation, before the mutex is
	// released, so a stop that waited for this start measures from here
	manualRecordingStartTime = Date.now();
	remindWhenLong(recordingId, manualRecordingStartTime);
	// Found recording only after its start reply was lost, with capture a
	// failure had already stopped: its fatal warning may never have arrived
	if (deviceAcquisitionOutcome.captureStopped && recordingId) {
		handleRecordingFailure(recordingId);
	}
	// Release mutex after the actual start operation completes. If this
	// recording is already being ended (a failure, or a stop or cancel asked
	// for while it started), nothing is announced or kept (not even a
	// fallback device as the selection).
	if (release()) {
		// Closed once it was shown (showing it is asynchronous)
		await preparing;
		notify.dismiss(toastId);
		console.info('Recording started, but is already being ended');
		return undefined;
	}

	switch (deviceAcquisitionOutcome.outcome) {
		case 'success': {
			notify.success({
				id: toastId,
				title: '🎙️ Whispering is recording...',
				description: 'Speak now and stop recording when done',
			});
			break;
		}
		case 'fallback': {
			// The method the recording actually started with
			const { method } = deviceAcquisitionOutcome;
			switch (deviceAcquisitionOutcome.reason) {
				case 'no-device-selected': {
					// Nothing to keep, so the device found becomes the selection,
					// unless one was chosen meanwhile
					const deviceKey = `recording.${method}.deviceId` as const;
					if (!deviceConfig.get(deviceKey)) {
						deviceConfig.set(deviceKey, deviceAcquisitionOutcome.deviceId);
					}
					notify.info({
						id: toastId,
						title: '🎙️ Switched to available microphone',
						description:
							'No microphone was selected, so we automatically connected to an available one. You can update your selection in settings.',
						action: {
							type: 'link',
							label: 'Open Settings',
							href: '/settings/recording',
						},
					});
					break;
				}
				case 'preferred-device-unavailable': {
					// The selection is kept, so the preferred device is used
					// again once it's back. Only CPAL IDs are readable names
					// (browser device IDs are opaque).
					const usedDevice =
						method === 'cpal'
							? `"${deviceAcquisitionOutcome.deviceId}"`
							: 'an available one';
					notify.info({
						id: toastId,
						title: '🎙️ Switched to different microphone',
						description: `Your selected device wasn't found, so this recording uses ${usedDevice}. Your selection is kept for next time.`,
						action: {
							type: 'link',
							label: 'Open Settings',
							href: '/settings/recording',
						},
					});
					break;
				}
			}
		}
	}
	console.info('Recording started');
	sound.playSoundIfEnabled('manual-start');
	return recordingId;
}

/**
 * Stops the manual recording, then reads and processes it. The recorder is
 * free as soon as the recording is closed: a start waiting for this stop
 * begins then, while this recording is read from disk and transcribed.
 */
const runStop = countedAs('processing', async (): Promise<void> => {
	await holdingOperation('stop', stopHolding);
});

async function stopHolding(release: () => boolean): Promise<void> {
	const toastId = nanoid();
	notify.loading({
		id: toastId,
		title: '⏸️ Stopping recording...',
		description: 'Finalizing your audio capture...',
	});

	// Wall-clock end, taken before the recording is read from disk
	const stoppedAt = Date.now();
	// This recording's start, taken and cleared before the mutex is released,
	// so a start waiting for this stop can't be measured from it
	const startedAt = manualRecordingStartTime;
	manualRecordingStartTime = null;
	clearLongRecordingReminder();
	const { data, error: stopRecordingError } = await recorder.stopRecording({
		toastId,
	});

	if (stopRecordingError) {
		release();
		notify.error({ id: toastId, ...stopRecordingError });
		return;
	}

	const {
		loadBlob,
		file,
		recordingId,
		method,
		durationSeconds,
		warning,
		filePath,
		quality,
		speech,
	} = data;

	// Announced before the mutex is released, so a start waiting for this
	// stop is heard after it. Saving happens in the pipeline, which reports
	// its result.
	notify.success({
		id: toastId,
		title: '🎙️ Recording stopped',
		description: 'Audio capture has ended.',
	});
	// Not already shown as an event during the recording
	if (warning) {
		notify.warning({ title: '⚠️ Recording warning', description: warning });
	}
	console.info('Recording stopped');
	sound.playSoundIfEnabled('manual-stop');

	// The recorder is free: a start waiting for this stop begins now
	release();

	// A native recording whose file length is known goes on from its file,
	// read only if its original has to be sent
	let audio: AudioSource;
	if (file) {
		audio = { ...file, load: loadBlob };
	} else {
		// Otherwise the audio is read now (the other recorders return it at
		// once; a native one is read from disk, with its own toast)
		const readToastId = nanoid();
		const reading =
			method === 'cpal'
				? notify.loading({
						id: readToastId,
						title: '📁 Reading recording...',
						description: 'Loading your recording from disk...',
					})
				: undefined;
		const { data: blob, error: loadBlobError } = await loadBlob();
		// Shown before it is replaced or closed, however fast the reading was
		await reading;
		if (loadBlobError) {
			// The file stays where the recorder wrote it. Its length couldn't be
			// told either, so no row is made for a file that may not be there.
			notify.error({
				id: reading ? readToastId : toastId,
				title: '❌ Recording could not be read',
				description: filePath
					? `It is saved at ${filePath}, but couldn't be loaded for transcription.`
					: "It couldn't be loaded for transcription.",
				action: { type: 'more-details', error: loadBlobError },
				persist: true,
			});
			return;
		}
		if (reading) notify.dismiss(readToastId);
		audio = blob;
	}

	// Log manual recording completion
	const duration = startedAt !== null ? stoppedAt - startedAt : undefined;
	rpc.analytics.logEvent({
		type: 'manual_recording_completed',
		blob_size: audio.size,
		duration,
	});

	// Pipeline runs after mutex is released - new recordings can start
	// while transcription/transformation are in progress
	await processRecordingPipeline({
		audio,
		recordingId,
		// What the recorder wrote; otherwise the wall-clock length
		durationSeconds:
			durationSeconds ?? (duration !== undefined ? duration / 1000 : undefined),
		sourcePath: filePath,
		quality,
		speech,
		origin: 'manual',
		toastId,
		completionTitle: '✨ Recording Complete!',
		completionDescription: 'Recording saved and session closed successfully',
	});
}

/** Cancels the manual recording: its audio is discarded. */
async function runCancel(): Promise<void> {
	await holdingOperation('cancel', cancelHolding);
}

async function cancelHolding(release: () => boolean): Promise<void> {
	const toastId = nanoid();
	notify.loading({
		id: toastId,
		title: '⏸️ Canceling recording...',
		description: 'Cleaning up recording session...',
	});
	// Cleared before the mutex is released (see runStop)
	manualRecordingStartTime = null;
	clearLongRecordingReminder();
	const { data: cancelRecordingResult, error: cancelRecordingError } =
		await recorder.cancelRecording({ toastId });

	if (cancelRecordingError) {
		release();
		notify.error({ id: toastId, ...cancelRecordingError });
		return;
	}
	// Announced before the mutex is released (see runStop)
	switch (cancelRecordingResult.status) {
		case 'no-recording': {
			notify.info({
				id: toastId,
				title: 'No active recording',
				description: 'There is no recording in progress to cancel.',
			});
			break;
		}
		case 'cancelled': {
			notify.success({
				id: toastId,
				title: '✅ All Done!',
				description: 'Recording cancelled successfully',
			});
			sound.playSoundIfEnabled('manual-cancel');
			console.info('Recording cancelled');
			break;
		}
	}
	release();
}

/** Whether the push-to-talk key is held down, whatever its press did: a key
 * repeat is never a new press. */
let pushToTalkHeld = false;

/** The push-to-talk press that started a recording, until its release:
 * that release stops only this recording. A press that was refused (a
 * recording or operation was already running) has none. */
let pushToTalkPress: { recordingId?: string; released: boolean } | null = null;

async function pushToTalkPressed() {
	if (pushToTalkHeld) return;
	pushToTalkHeld = true;
	if (!(await recorderKnown())) return;
	// Released while waiting
	if (!pushToTalkHeld || pushToTalkPress) return;
	if (operation || currentRecordingId()) {
		console.info('Push to talk ignored: a recording is already in progress');
		return;
	}
	const press: { recordingId?: string; released: boolean } = {
		released: false,
	};
	pushToTalkPress = press;
	const recordingId = await runStart();
	if (!recordingId) {
		if (pushToTalkPress === press) pushToTalkPress = null;
		return;
	}
	press.recordingId = recordingId;
	// Released after its start ended but before its ID was known
	if (press.released) stopIfInProgress(recordingId);
}

function pushToTalkReleased() {
	pushToTalkHeld = false;
	const press = pushToTalkPress;
	if (!press) return;
	pushToTalkPress = null;
	press.released = true;
	if (press.recordingId) {
		stopIfInProgress(press.recordingId);
		return;
	}
	// Its start is still running: stop what it starts. (If the start just
	// ended, the press stops its recording once it has the ID.)
	if (operation === 'start') followUp = 'stop';
}

/** Stops this recording if it is still the one in progress and nothing is
 * ending it already. */
function stopIfInProgress(recordingId: string) {
	if (currentRecordingId() !== recordingId || operation) return;
	inBackground(runStop());
}

/** Whether the startup check below has run (it may be asked for again) */
let restoreChecked = false;

/**
 * At startup, once recorder warnings are heard: picks up a recording this
 * window lost track of (a reload), and stops one whose capture a failure
 * already stopped, keeping what was saved. The native recorder is asked
 * again here, since a failure before warnings were heard only shows there.
 */
export async function restoreManualRecording(): Promise<void> {
	if (restoreChecked) return;
	restoreChecked = true;
	const { data: picked, error } = await restoreRecording();
	if (error) {
		// The next request asks again; so may a later check
		restoreChecked = false;
		return;
	}
	const recordingId = currentRecordingId();
	if (!recordingId) return;
	const { data: now } = await currentNativeRecording();
	// Either answer is enough: a failed second question doesn't undo the first
	const captureStopped =
		(picked?.recordingId === recordingId && picked.captureStopped) ||
		(now?.recordingId === recordingId && now.captureStopped);
	if (captureStopped) handleRecordingFailure(recordingId);
}

// Mutations for manual recording: each request is decided against the
// running operation (see `operation`)
const startManualRecording = defineMutation({
	mutationKey: ['commands', 'startManualRecording'] as const,
	mutationFn: async () => {
		await requestStart();
		return Ok(undefined);
	},
});

const stopManualRecording = defineMutation({
	mutationKey: ['commands', 'stopManualRecording'] as const,
	mutationFn: async () => {
		await requestStop();
		return Ok(undefined);
	},
});

// Internal mutations for VAD recording
const startVadRecording = defineMutation({
	mutationKey: ['commands', 'startVadRecording'] as const,
	mutationFn: countedAs('recording', async () => {
		if (isAppClosing()) {
			notify.warning(APP_CLOSING_NOTICE);
			return Ok(undefined);
		}
		settings.set('recording.mode', 'vad');

		const toastId = nanoid();
		console.info('Starting voice activated capture');
		notify.loading({
			id: toastId,
			title: '🎙️ Starting voice activated capture',
			description: 'Your voice activated capture is starting...',
		});
		const { data: deviceAcquisitionOutcome, error: startActiveListeningError } =
			await vadRecorder.startActiveListening({
				onSpeechStart: () => {
					notify.success({
						title: '🎙️ Speech started',
						description: 'Recording started. Speak clearly and loudly.',
					});
				},
				onSpeechEnd: countedAs('processing', async (blob: Blob) => {
					const toastId = nanoid();
					notify.success({
						id: toastId,
						title: '🎙️ Voice activated speech captured',
						description: 'Your voice activated speech has been captured.',
					});
					console.info('Voice activated speech captured');
					sound.playSoundIfEnabled('vad-capture');

					// Log VAD recording completion
					rpc.analytics.logEvent({
						type: 'vad_recording_completed',
						blob_size: blob.size,
						// VAD doesn't track duration by default
					});

					await processRecordingPipeline({
						audio: blob,
						origin: 'vad',
						toastId,
						completionTitle: '✨ Voice activated capture complete!',
						completionDescription:
							'Voice activated capture complete! Ready for another take',
					});
				}),
			});
		if (startActiveListeningError) {
			notify.error({ id: toastId, ...startActiveListeningError });
			return Ok(undefined);
		}

		// Handle device acquisition outcome
		switch (deviceAcquisitionOutcome.outcome) {
			case 'success': {
				notify.success({
					id: toastId,
					title: '🎙️ Voice activated capture started',
					description: 'Your voice activated capture has been started.',
				});
				break;
			}
			case 'fallback': {
				switch (deviceAcquisitionOutcome.reason) {
					case 'no-device-selected': {
						// Nothing to keep, so the device found becomes the selection,
						// unless one was chosen meanwhile
						if (!deviceConfig.get('recording.navigator.deviceId')) {
							deviceConfig.set(
								'recording.navigator.deviceId',
								deviceAcquisitionOutcome.deviceId,
							);
						}
						notify.info({
							id: toastId,
							title: '🎙️ VAD started with available microphone',
							description:
								'No microphone was selected for VAD, so we automatically connected to an available one. You can update your selection in settings.',
							action: {
								type: 'link',
								label: 'Open Settings',
								href: '/settings/recording',
							},
						});
						break;
					}
					case 'preferred-device-unavailable': {
						notify.info({
							id: toastId,
							title: '🎙️ VAD switched to different microphone',
							description:
								"Your selected VAD microphone wasn't found, so we used an available one. Your selection is kept for next time.",
							action: {
								type: 'link',
								label: 'Open Settings',
								href: '/settings/recording',
							},
						});
						break;
					}
				}
			}
		}

		sound.playSoundIfEnabled('vad-start');
		return Ok(undefined);
	}),
});

const stopVadRecording = defineMutation({
	mutationKey: ['commands', 'stopVadRecording'] as const,
	mutationFn: async () => {
		const toastId = nanoid();
		console.info('Stopping voice activated capture');
		notify.loading({
			id: toastId,
			title: '⏸️ Stopping voice activated capture...',
			description: 'Finalizing your voice activated capture...',
		});
		const { error: stopVadError } = await vadRecorder.stopActiveListening();
		if (stopVadError) {
			notify.error({ id: toastId, ...stopVadError });
			return Ok(undefined);
		}
		notify.success({
			id: toastId,
			title: '🎙️ Voice activated capture stopped',
			description: 'Your voice activated capture has been stopped.',
		});
		sound.playSoundIfEnabled('vad-stop');
		return Ok(undefined);
	},
});

export const actions = {
	startManualRecording,
	stopManualRecording,
	startVadRecording,
	stopVadRecording,

	// Toggle manual recording
	toggleManualRecording: defineMutation({
		mutationKey: ['commands', 'toggleManualRecording'] as const,
		mutationFn: async () => {
			await requestToggle();
			return Ok(undefined);
		},
	}),

	// Cancel manual recording
	cancelManualRecording: defineMutation({
		mutationKey: ['commands', 'cancelManualRecording'] as const,
		mutationFn: async () => {
			await requestCancel();
			return Ok(undefined);
		},
	}),

	// Push to talk: a press starts a recording only when none is running, and
	// its release stops only the recording that press started
	pushToTalk: defineMutation({
		mutationKey: ['commands', 'pushToTalk'] as const,
		mutationFn: async (state: 'Pressed' | 'Released') => {
			if (state === 'Pressed') await pushToTalkPressed();
			else pushToTalkReleased();
			return Ok(undefined);
		},
	}),

	// Toggle VAD recording
	toggleVadRecording: defineMutation({
		mutationKey: ['commands', 'toggleVadRecording'] as const,
		mutationFn: async () => {
			if (
				vadRecorder.state === 'LISTENING' ||
				vadRecorder.state === 'SPEECH_DETECTED'
			) {
				return await stopVadRecording(undefined);
			}
			return await startVadRecording(undefined);
		},
	}),

	/**
	 * Transcribes a saved recording (from Recordings) and delivers the text.
	 * With `useOriginalAudio` it goes as is, no silence removal or
	 * compression: for a recording that silence removal emptied. The
	 * notifications live here, not in the row: a row unmounts when its
	 * recording is deleted, and a component's mutate callbacks never run
	 * after that.
	 */
	transcribeSavedRecording: defineMutation({
		mutationKey: ['commands', 'transcribeSavedRecording'] as const,
		mutationFn: countedAs(
			'processing',
			async ({
				recordingId,
				useOriginalAudio = false,
				approved,
				unlessTranscribedSince,
			}: {
				recordingId: string;
				useOriginalAudio?: boolean;
				/** The user's OK to a recording that waited for it */
				approved?: { settings: string; ask: AskReason };
				/** Asked from a notice: not sent if transcribed since it appeared */
				unlessTranscribedSince?: number;
			}) => {
				const toastId = nanoid();
				if (!recordings.get(recordingId)) {
					notify.error({
						id: toastId,
						title: '❌ Recording not found',
						description: 'This recording was deleted, so it cannot be sent.',
					});
					return Ok(undefined);
				}

				notify.loading({
					id: toastId,
					title: '📋 Transcribing...',
					description: useOriginalAudio
						? 'Sending the recording without removing silence...'
						: 'Your recording is being transcribed...',
				});
				const { data: outcome, error: transcribeError } =
					await transcription.transcribeRecording({
						recordingId,
						useOriginalAudio,
						approved,
						unlessTranscribedSince,
					});
				if (transcribeError) {
					const transcript = unstoredTranscript(transcribeError);
					if (transcript !== undefined) {
						await deliverUnstored({
							transcript,
							error: transcribeError,
							toastId,
						});
						return Ok(undefined);
					}
					notifyTranscriptionError(toastId, transcribeError, {
						title: '❌ Failed to transcribe recording',
						description: 'Your recording could not be transcribed.',
					});
					return Ok(undefined);
				}
				if (outcome.kind === 'skipped') {
					// Nothing was sent. Sent as is, only an empty recording is
					// skipped, and sending again wouldn't change that.
					const { title, description } = describeSkippedTranscription(outcome);
					notify.info({
						id: toastId,
						title,
						description,
						action: retryButton(recordingId, outcome, {
							sentAsIs: useOriginalAudio,
						}),
					});
					return Ok(undefined);
				}

				sound.playSoundIfEnabled('transcriptionComplete');
				await delivery.deliverTranscriptionResult({
					text: outcome.text,
					toastId,
				});
				return Ok(undefined);
			},
		),
	}),

	/**
	 * Transcribes the selected recordings one at a time and sums up what
	 * happened. Lives here, not in the Recordings page, so the summary still
	 * shows if the page is left while it runs.
	 */
	transcribeRecordings: defineMutation({
		mutationKey: ['commands', 'transcribeRecordings'] as const,
		mutationFn: async (recordingIds: string[]) => {
			const toastId = nanoid();
			notify.loading({
				id: toastId,
				title: 'Transcribing recordings...',
				description: 'This may take a while.',
			});
			const { data, error } =
				await transcription.transcribeRecordings(recordingIds);
			if (error) {
				notifyTranscriptionError(toastId, error, {
					title: '❌ Failed to transcribe recordings',
					description: 'Your recordings could not be transcribed.',
				});
				return Ok(undefined);
			}
			const { transcribed, skipped, failed } = data;
			if (skipped.length === 0 && failed.length === 0) {
				const n = transcribed.length;
				notify.success({
					id: toastId,
					title: `Transcribed ${n} recording${n === 1 ? '' : 's'}!`,
					description: `Your ${n} recording${n === 1 ? ' has' : 's have'} been transcribed successfully.`,
				});
				return Ok(undefined);
			}

			// Skipped ones weren't sent (not failures); the details list them by
			// ID so they can be sent one by one
			const parts = [`${transcribed.length} transcribed`];
			for (const [reason, label] of Object.entries(BULK_SKIP_LABELS)) {
				const n = skipped.filter((s) => s.skipped.reason === reason).length;
				if (n > 0) parts.push(`${n} ${label}`);
			}
			if (failed.length > 0) parts.push(`${failed.length} failed`);

			const total = transcribed.length + skipped.length + failed.length;
			const notice = {
				id: toastId,
				title: `Transcribed ${transcribed.length} of ${total} recordings`,
				description: `${parts.join(', ')}.`,
				action: {
					type: 'more-details',
					error: {
						skipped: skipped.map(({ recordingId, skipped }) => ({
							recordingId,
							reason: skipped.reason,
						})),
						failed,
					},
				},
				// A transcript that couldn't be stored is only in the details
				persist: failed.some(
					({ error }) => unstoredTranscript(error) !== undefined,
				),
			} as const;
			if (failed.length === 0) {
				notify.info(notice);
			} else if (transcribed.length === 0 && skipped.length === 0) {
				const n = failed.length;
				notify.error({
					...notice,
					title: `Failed to transcribe ${n} recording${n === 1 ? '' : 's'}`,
					description:
						n === 1
							? 'Your recording could not be transcribed.'
							: 'None of your recordings could be transcribed.',
				});
			} else {
				notify.warning(notice);
			}
			return Ok(undefined);
		},
	}),

	// Upload recordings (supports multiple files)
	uploadRecordings: defineMutation({
		mutationKey: ['recordings', 'uploadRecordings'] as const,
		mutationFn: countedAs(
			'processing',
			async ({ files }: { files: File[] }) => {
				if (isAppClosing()) {
					notify.warning(APP_CLOSING_NOTICE);
					return Ok({ processedCount: 0, skippedCount: files.length });
				}
				settings.set('recording.mode', 'upload');
				// Partition files into valid and invalid in a single pass
				const { valid: validFiles, invalid: invalidFiles } = files.reduce<{
					valid: File[];
					invalid: File[];
				}>(
					(acc, file) => {
						const isValid =
							file.type.startsWith('audio/') || file.type.startsWith('video/');
						acc[isValid ? 'valid' : 'invalid'].push(file);
						return acc;
					},
					{ valid: [], invalid: [] },
				);

				if (validFiles.length === 0) {
					return ImportError.NoImportableFiles();
				}

				if (invalidFiles.length > 0) {
					notify.warning({
						title: '⚠️ Some files were skipped',
						description: `${invalidFiles.length} file(s) were not audio or video files`,
					});
				}

				// Process all valid files in parallel
				await Promise.all(
					validFiles.map(async (file) => {
						const arrayBuffer = await file.arrayBuffer();
						const audioBlob = new Blob([arrayBuffer], { type: file.type });

						// Log file upload event
						rpc.analytics.logEvent({
							type: 'file_uploaded',
							blob_size: audioBlob.size,
						});

						// Each file gets its own toast notification
						const toastId = nanoid();
						await processRecordingPipeline({
							audio: audioBlob,
							origin: 'upload',
							toastId,
							completionTitle: '📁 File uploaded successfully!',
							completionDescription: file.name,
						});
					}),
				);

				return Ok({
					processedCount: validFiles.length,
					skippedCount: invalidFiles.length,
				});
			},
		),
	}),

	// Open transformation picker to select a transformation
	openTransformationPicker: defineMutation({
		mutationKey: ['commands', 'openTransformationPicker'] as const,
		mutationFn: async () => {
			await transformClipboardWindow.toggle();
			return Ok(undefined);
		},
	}),

	// Run selected transformation on clipboard
	runTransformationOnClipboard: defineMutation({
		mutationKey: ['commands', 'runTransformationOnClipboard'] as const,
		mutationFn: countedAs<[], WhisperingResult<undefined>>(
			'processing',
			async () => {
				// Get selected transformation from settings
				const transformationId = settings.get('transformation.selectedId');

				if (!transformationId) {
					return WhisperingErr({
						title: '⚠️ No transformation selected',
						description: 'Please select a transformation in settings first.',
						action: {
							type: 'link',
							label: 'Select a transformation',
							href: '/transformations',
						},
					});
				}

				// Get the transformation from workspace state
				const transformation = transformations.get(transformationId);

				if (!transformation) {
					settings.set('transformation.selectedId', null);
					return WhisperingErr({
						title: '⚠️ Transformation not found',
						description:
							'The selected transformation no longer exists. Please select a different one.',
						action: {
							type: 'link',
							label: 'Select a transformation',
							href: '/transformations',
						},
					});
				}

				// Read clipboard text
				const { data: clipboardText, error: readClipboardError } =
					await text.readFromClipboard.fetch();

				if (readClipboardError) {
					return WhisperingErr({
						title: '❌ Failed to read clipboard',
						serviceError: readClipboardError,
					});
				}

				if (!clipboardText?.trim()) {
					return WhisperingErr({
						title: '📋 Empty clipboard',
						description:
							'Please copy some text before running a transformation.',
					});
				}

				// Run transformation
				const toastId = nanoid();
				notify.loading({
					id: toastId,
					title: '🔄 Running transformation...',
					description: 'Transforming your clipboard text...',
				});

				const { data: output, error: transformError } =
					await transformer.transformInput({
						input: clipboardText,
						transformation,
						steps: transformationSteps.getByTransformationId(transformation.id),
					});

				if (transformError) {
					notify.error({ id: toastId, ...transformError });
					return Ok(undefined);
				}

				sound.playSoundIfEnabled('transformationComplete');

				await delivery.deliverTransformationResult({
					text: output,
					toastId,
				});

				return Ok(undefined);
			},
		),
		onError: (error) => {
			notify.error(error);
		},
	}),
};

/**
 * Processes a recording through the full pipeline: save → transcribe → transform
 *
 * This function handles the complete flow from recording creation through transcription:
 * 1. Creates recording metadata and saves to database
 * 2. Handles database save errors
 * 3. Shows completion toast
 * 4. Executes transcription flow
 * 5. Applies transformation if one is selected
 *
 * @param recordingId - Optional recording ID. When provided (e.g., from CPAL recorder),
 * the ID was generated earlier in the pipeline and is passed through for consistency.
 * When omitted (e.g., VAD recording, file uploads), a new ID is generated here using nanoid().
 * This flexibility allows different recording methods to control ID generation at the
 * appropriate point in their respective pipelines.
 */
/** How a bulk run's summary names each reason a recording wasn't sent */
const BULK_SKIP_LABELS: Record<SkippedTranscription['reason'], string> = {
	'empty-audio': 'with no audio left after trimming',
	'empty-source': 'empty',
	'compression-failed': 'skipped because compression failed',
	'damaged-recording': 'incomplete',
	'recording-deleted': 'deleted before sending',
	'already-transcribing': 'already being transcribed',
	'already-transcribed': 'already transcribed',
	'provider-changed': 'for another provider',
	'trim-unverified': 'unchecked after trimming',
	'awaiting-confirmation': 'waiting for your OK',
};

/**
 * The button a skipped transcription's notice offers: the OK to send a
 * recording that waited for it (good for the settings it was measured
 * with), or sending the original as is; none after an as-is send. Either
 * sends nothing if the recording has been transcribed since the notice
 * appeared (the notice may stay up long after).
 */
export function retryButton(
	recordingId: string,
	skipped: SkippedTranscription,
	{ sentAsIs = false }: { sentAsIs?: boolean } = {},
) {
	const { retry } = describeSkippedTranscription(skipped);
	// Read now, when the notice appears, not when the button is pressed
	const unlessTranscribedSince = transcriptionInFlight.sentCount(recordingId);
	if (retry === 'confirm' && skipped.reason === 'awaiting-confirmation') {
		const approved = { settings: skipped.settings, ask: askReasonOf(skipped) };
		return {
			type: 'button',
			label: 'Transcribe',
			onClick: () => {
				void actions.transcribeSavedRecording({
					recordingId,
					approved,
					unlessTranscribedSince,
				});
			},
		} as const;
	}
	if (retry === 'as-is' && !sentAsIs) {
		return {
			type: 'button',
			label: 'Transcribe anyway',
			onClick: () => {
				void actions.transcribeSavedRecording({
					recordingId,
					useOriginalAudio: true,
					unlessTranscribedSince,
				});
			},
		} as const;
	}
	return undefined;
}

/** Shows a transcription error in the given toast: our own errors as they
 * are (a warning stays a warning), anything else as the fallback with its
 * details */
function notifyTranscriptionError(
	toastId: string,
	error: unknown,
	fallback: { title: string; description: string },
) {
	if (isWhisperingError(error)) {
		const show = error.severity === 'warning' ? notify.warning : notify.error;
		show({ id: toastId, ...error });
		return;
	}
	notify.error({
		id: toastId,
		...fallback,
		action: { type: 'more-details', error },
	});
}

function isWhisperingError(error: unknown): error is WhisperingError {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as { name?: unknown }).name === 'WhisperingError'
	);
}

/** The skip outcome for a damaged recording; the file's own bytes tell
 * whether any audio was saved before the failure. Audio still in a file is
 * read for that. */
async function skipDamagedRecording(
	audio: AudioSource,
	quality: RecordingQuality | undefined,
): Promise<Ok<TranscriptionOutcome>> {
	const message =
		quality?.writeError ??
		quality?.finalizeError ??
		'The recording file is incomplete.';
	// The recorder writes raw PCM, so every complete frame after the header is
	// audio, whatever the header (maybe never updated) claims. A header that
	// can't be parsed, or a file that can't be read, leaves it unknown.
	const { data: saved } = await tryAsync({
		try: async () => {
			const { data: blob, error } = await loadAudio(audio);
			return error ? null : await wavAudioOnDisk(blob);
		},
		catch: () => Ok(null),
	});
	const savedAudio =
		saved == null ? 'unreadable' : saved.frames > 0 ? 'some' : 'none';
	return Ok({
		kind: 'skipped',
		reason: 'damaged-recording',
		message,
		savedAudio,
	});
}

async function processRecordingPipeline({
	audio,
	recordingId,
	durationSeconds,
	sourcePath,
	quality,
	speech,
	origin,
	toastId,
	completionTitle,
	completionDescription,
}: {
	/** The audio, in memory or still only in its file */
	audio: AudioSource;
	/** Where the audio came from: a recording started by hand (any method;
	 * only the native one measures speech), a voice-activated capture, or an
	 * uploaded file */
	origin: 'manual' | 'vad' | 'upload';
	/** Speech the native recorder's detector found, when it ran */
	speech?: SpeechStats;
	recordingId?: string;
	/** Length of the audio in seconds, when known */
	durationSeconds?: number;
	/** The file the recorder wrote a blob's audio to, if any */
	sourcePath?: string;
	/** What went wrong while recording (native recorder only) */
	quality?: RecordingQuality;
	toastId: string;
	completionTitle: string;
	completionDescription: string;
}) {
	const now = new Date().toISOString();
	const newRecordingId = recordingId ?? nanoid();

	const recording = {
		id: newRecordingId,
		title: '',
		recordedAt: now,
		updatedAt: now,
		transcript: '',
		duration: durationSeconds,
		// Kept only when something went wrong, so it can be checked later
		quality: hasQualityNotes(quality) ? quality : undefined,
		// Kept, so a later send can apply the same rules
		speech,
		// From the start, so a send the app closes on can be told from one
		// never made (see interrupted-sends.ts)
		transcriptionStatus: 'TRANSCRIBING',
	} as const;

	// Show transcribing toast immediately
	const transcribeToastId = nanoid();
	notify.loading({
		id: transcribeToastId,
		title: '📋 Transcribing...',
		description: 'Your recording is being transcribed...',
	});

	// Tracked so a deletion of this recording waits for the file to be saved
	const saveAudio = () =>
		trackAudioSave(
			recording.id,
			services.blobs.audio.save(recording.id, audio, { sourcePath }),
		);
	/**
	 * A blob's save found a different file holding the recording's name: the
	 * row can't own that file, so it goes (directly: deleting the recording
	 * would delete that file). The audio was only in memory, so it is lost;
	 * it may have been sent already. Done as soon as the save says so,
	 * whatever the transcription is doing.
	 */
	const dropAfterConflict = (error: { path: string }) => {
		if (recordings.get(recording.id)) recordings.delete(recording.id);
		notify.warning({
			id: toastId,
			title: '⚠️ Recording not kept',
			description: `A different file already exists at ${error.path}, so this recording's audio couldn't be saved and it was removed from Recordings.`,
			action: { type: 'more-details', error },
			persist: true,
		});
	};
	let saveAudioPromise: ReturnType<typeof saveAudio>;
	if (audio instanceof Blob) {
		// Save metadata to workspace (instant) and audio blob to BlobStore
		// (async)
		recordings.set(recording);
		saveAudioPromise = saveAudio();
		void saveAudioPromise.then(
			({ error }) => {
				if (error?.name === 'Conflict') dropAfterConflict(error);
			},
			() => undefined,
		);
	} else {
		// Audio in a file is saved first (in the recordings folder that is
		// only a look at the folder): its row is made only once the file is
		// known to be its own, never for a different file holding its name
		const saved = await saveAudio();
		if (saved.error?.name === 'Conflict') {
			notify.error({
				id: transcribeToastId,
				title: '❌ Recording not saved',
				description: `A different file already exists at ${saved.error.path}. The recording is still at ${saved.error.sourcePath ?? audio.path}; nothing was sent.`,
				action: { type: 'more-details', error: saved.error },
				persist: true,
			});
			return;
		}
		recordings.set(recording);
		saveAudioPromise = Promise.resolve(saved);
	}
	if (origin === 'manual') noteRecordingKept(recording.id);
	/** Gone, or being deleted (its row stays until its audio is gone) */
	const isWanted = () =>
		!isBeingDeleted(recording.id) && recordings.get(recording.id) !== undefined;
	const markNotSent = () =>
		recordings.update(recording.id, { transcriptionStatus: 'UNPROCESSED' });
	// Rules B and C hold back only the automatic send after a recording
	// started by hand; voice-activated captures and uploads go as before, and
	// a send the user asks for later is never held
	const decision =
		origin === 'manual'
			? autoSendDecision({ durationSeconds, speech })
			: ({ send: true } as const);
	const ask = decision.send ? undefined : askReasonOf(decision);
	// Held while this recording is sent, so a row's button or a bulk run
	// doesn't send it a second time meanwhile. The ID is new, so it is free;
	// if it somehow isn't, nothing is sent and the holder's claim stays.
	const claimed = transcriptionInFlight.claim(recording.id);
	let holdsClaim = claimed;
	/** Only once: later, the claim would be another send's */
	const releaseClaim = () => {
		if (!holdsClaim) return;
		holdsClaim = false;
		transcriptionInFlight.release(recording.id);
	};
	try {
		// A recording that stopped early or wasn't closed properly is kept but
		// not sent on its own: the user decides whether what was saved is worth it
		const transcribePromise: Promise<
			Result<TranscriptionOutcome, WhisperingError>
		> = !claimed
			? Promise.resolve(Ok({ kind: 'skipped', reason: 'already-transcribing' }))
			: isDamagedRecording(quality)
				? skipDamagedRecording(audio, quality)
				: transcribeBlob(audio, {
						durationSeconds,
						sourcePath,
						// Deleted while being compressed: not sent
						stillWanted: isWanted,
						speech,
						ask,
					});

		// Await transcription first (latency-critical path)
		const { data: outcome, error: transcribeError } =
			await transcribePromise.catch((cause) =>
				// Nothing it should do, but the recording must still be marked and
				// the user told
				WhisperingErr({
					title: '❌ Failed to transcribe recording',
					description: 'Your recording could not be transcribed.',
					action: { type: 'more-details', error: cause },
				}),
			);

		if (transcribeError) {
			// Only with its audio saved can it be sent again, so that is waited
			// for before it is marked as one that can
			const { error: saveAudioError } = await saveAudioPromise;
			const canSendAgain =
				!saveAudioError && transcribeError.sendFailure !== 'unreadable';
			let isOffered = false;
			if (transcribeError.sendFailure === 'unreadable') {
				markNotSent();
			} else {
				const marked = recordings.update(recording.id, {
					transcriptionStatus: 'FAILED',
					...(canSendAgain
						? { failedSend: afterFailedSend(undefined, transcribeError) }
						: {}),
				});
				if (marked.status !== 'updated') {
					console.warn(
						'[pipeline] could not mark the recording FAILED:',
						marked,
					);
				}
				// One that isn't valid is dropped while the row counts as updated
				isOffered =
					marked.status === 'updated' && marked.row.failedSend !== undefined;
			}
			if (isOffered && isWanted()) {
				// As for one that waits for an answer, below
				releaseClaim();
				const isAsked = await askOnCard(recording.id);
				if (isAsked || !isWaitingForUser(recording.id)) {
					notify.dismiss(transcribeToastId);
					return;
				}
			}
			// Stays until dismissed if it is all that says there is something left
			// to send
			const reminder =
				canSendAgain && isWanted()
					? { persist: true, opensRecording: recording.id }
					: {};
			if (transcribeError.name === 'WhisperingError') {
				notify.error({
					id: transcribeToastId,
					...transcribeError,
					...reminder,
				});
			} else {
				notify.error({
					id: transcribeToastId,
					title: '\u274C Failed to transcribe recording',
					description: 'Your recording could not be transcribed.',
					action: { type: 'more-details', error: transcribeError },
					...reminder,
				});
			}
			// A conflict was reported when the save ended
			if (saveAudioError && saveAudioError.name !== 'Conflict') {
				notify.warning({
					id: toastId,
					title: '\u26A0\uFE0F Audio not saved',
					description: 'The recording could not be transcribed or saved.',
					action: { type: 'more-details', error: saveAudioError },
				});
			}
			return;
		}

		if (outcome.kind === 'skipped') {
			// Nothing was sent: no delivery or transformation. The recording is
			// unprocessed and, once its audio is saved, can be sent as is. If
			// another send holds it, its status is that send's.
			if (outcome.reason !== 'already-transcribing') markNotSent();
			const { title, description, retry } =
				describeSkippedTranscription(outcome);
			// Only a recording that can still be sent is known to hold audio
			const saved = retry ? 'The audio' : 'The recording file';
			const { error: saveAudioError } = await saveAudioPromise;
			if (saveAudioError?.name === 'Conflict') {
				// Its row is gone (reported when the save ended): nothing is kept
				// to point to. Skipped because of that, there is nothing to add.
				if (outcome.reason === 'recording-deleted') {
					notify.dismiss(transcribeToastId);
				} else {
					notify.info({ id: transcribeToastId, title, description });
				}
				return;
			}
			// Deleted meanwhile: nothing is kept to point to or send
			if (!isWanted()) {
				notify.info({ id: transcribeToastId, title, description });
				return;
			}
			if (saveAudioError) {
				notify.warning({
					id: transcribeToastId,
					title,
					description: `${description} ${saved} could not be saved either.`,
					action: { type: 'more-details', error: saveAudioError },
				});
				return;
			}
			if (holdRecording(recording.id, outcome)) {
				// Nothing is being sent any more, and an answer on the card sends
				// it right away
				releaseClaim();
				const isAsked = await askOnCard(recording.id);
				// Not shown, but settled meanwhile (from Recordings, say): the
				// question is no longer one
				if (isAsked || !isWaitingForUser(recording.id)) {
					notify.dismiss(transcribeToastId);
					return;
				}
			}
			notify.info({
				id: transcribeToastId,
				title,
				description: `${description} ${saved} is ${retry ? 'saved' : 'kept'} in Recordings.`,
				action: retryButton(recording.id, outcome),
				...(holdsForUser(outcome)
					? {
							persist: true,
							opensRecording: recording.id,
						}
					: {}),
			});
			return;
		}
		const transcribedText = outcome.text;

		// Kept first: it is paid for, and delivering it may fail or be cut short
		const { data: stored, error: storeError } = trySync({
			try: () =>
				recordings.update(recording.id, {
					transcript: transcribedText,
					transcriptionStatus: 'DONE',
				}),
			catch: (cause) => Err({ cause }),
		});
		const isStored = stored?.status === 'updated';
		if (!isStored) {
			console.warn(
				'[pipeline] transcript not stored on the recording:',
				storeError ?? stored,
			);
		}

		// Transcription succeeded - deliver text immediately
		sound.playSoundIfEnabled('transcriptionComplete');
		await delivery.deliverTranscriptionResult({
			text: transcribedText,
			toastId: transcribeToastId,
		});

		// Check audio save result (best-effort). A failure keeps its warning
		// instead of being replaced by the completion toast.
		const { error: saveAudioError } = await saveAudioPromise;
		if (saveAudioError?.name === 'Conflict') {
			// The text is delivered; there is no recording to keep it on (its
			// row went when the save ended, with its own warning)
			return;
		}
		if (saveAudioError) {
			notify.warning({
				id: toastId,
				title: '\u26A0\uFE0F Audio not saved',
				description: 'Transcription delivered but audio blob was not saved.',
				action: { type: 'more-details', error: saveAudioError },
			});
		} else {
			notify.success({
				id: toastId,
				title: completionTitle,
				description: completionDescription,
			});
		}

		// The text is delivered either way; a transformation would read the
		// recording's transcript, which this one isn't
		if (!isStored) return;
	} finally {
		// Held until its audio is saved too: should that end in a conflict, its
		// row goes, and it must not have pushed out another (see
		// recording-retention.ts)
		await audioSavesSettled([recording.id]);
		releaseClaim();
	}

	// Being deleted: its text was delivered, but isn't sent on to another
	// provider
	if (!isWanted()) return;

	// Determine if we need to chain to transformation
	const transformationId = settings.get('transformation.selectedId');

	// Check if transformation is valid if specified
	if (!transformationId) return;
	const transformation = transformations.get(transformationId);

	if (!transformation) {
		settings.set('transformation.selectedId', null);
		notify.warning({
			title: '⚠️ No matching transformation found',
			description:
				'No matching transformation found. Please select a different transformation.',
			action: {
				type: 'link',
				label: 'Select a different transformation',
				href: '/transformations',
			},
		});
		return;
	}

	const transformToastId = nanoid();
	notify.loading({
		id: transformToastId,
		title: '🔄 Running transformation...',
		description:
			'Applying your selected transformation to the transcribed text...',
	});
	const { data: transformationRun, error: transformError } =
		await transformer.transformRecording({
			recordingId: recording.id,
			transformation,
		});
	if (transformError) {
		notify.error({ id: transformToastId, ...transformError });
		return;
	}

	if (transformationRun.status === 'failed') {
		notify.error({
			id: transformToastId,
			title: '⚠️ Transformation error',
			description: transformationRun.error,
			action: { type: 'more-details', error: transformationRun.error },
		});
		return;
	}

	sound.playSoundIfEnabled('transformationComplete');

	await delivery.deliverTransformationResult({
		text: transformationRun.output,
		toastId: transformToastId,
	});
}
