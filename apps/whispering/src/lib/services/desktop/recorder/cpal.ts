import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { Err, Ok, type Result, tryAsync } from 'wellcrafted/result';
import type {
	CancelRecordingResult,
	WhisperingRecordingState,
} from '$lib/constants/audio';
import { FsServiceLive } from '$lib/services/desktop/fs';
import {
	type CpalRecordingParams,
	RecorderError,
	type RecordingQuality,
	type RecorderService,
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
	/** Rust `Option` fields arrive as `null` when empty */
	filePath?: string | null;
	/** A problem during recording that left the file usable but incomplete */
	warning?: string | null;
	quality: RecordingQuality;
};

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

/** What a device entry records */
type CaptureMode = 'microphone' | 'microphone-and-system' | 'system';

function captureModeOf(deviceId: string): CaptureMode {
	if (upgradeLegacyDeviceName(deviceId) === SYSTEM_AUDIO_DEVICE) {
		return 'system';
	}
	if (deviceId.endsWith(SYSTEM_AUDIO_MIX_SUFFIX)) {
		return 'microphone-and-system';
	}
	return 'microphone';
}

/** Whether a device entry records what the computer plays */
export function capturesSystemAudio(deviceId: string): boolean {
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
 * audio only to nothing else; with nothing selected, only microphones are
 * considered, so a dictation never records computer playback by surprise.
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

	const mode = selectedDeviceId
		? captureModeOf(selectedDeviceId)
		: 'microphone';
	const fallbackDeviceId = deviceIds.find((id) => captureModeOf(id) === mode);
	if (!fallbackDeviceId) {
		return RecorderError.NoDevice({
			message: selectedDeviceId
				? NO_FALLBACK_MESSAGES[mode]
				: "We couldn't find any microphones. Make sure they're connected and try again!",
		});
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
	 * @param params - Recording parameters including device ID, recording ID, output folder, and sample rate
	 * @param callbacks - Callback functions for status updates
	 */
	startRecording: async (
		{
			selectedDeviceId,
			recordingId,
			outputFolder,
			sampleRate,
		}: CpalRecordingParams,
		{ sendStatus },
	): Promise<Result<DeviceAcquisitionOutcome, RecorderError>> => {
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

		// Convert sample rate string to number if provided
		const sampleRateNum = sampleRate
			? Number.parseInt(sampleRate, 10)
			: undefined;

		const { error: initRecordingSessionError } = await invoke(
			'init_recording_session',
			{
				deviceIdentifier,
				recordingId,
				outputFolder,
				sampleRate: sampleRateNum,
			},
		);
		if (initRecordingSessionError)
			return RecorderError.InitFailed({
				cause: initRecordingSessionError,
			});

		sendStatus({
			title: '🎙️ Starting Recording',
			description:
				'Recording session initialized, now starting to capture audio...',
		});
		const { error: startRecordingError } =
			await invoke<void>('start_recording');
		if (startRecordingError)
			return RecorderError.StartFailed({ cause: startRecordingError });

		return Ok(deviceOutcome);
	},

	/**
	 * Stops the current recording and returns the audio with what the native
	 * recorder measured (duration, file, warnings).
	 *
	 * @param callbacks - Callback functions for status updates
	 */
	stopRecording: async ({
		sendStatus,
	}): Promise<Result<StoppedRecording, RecorderError>> => {
		// Stopping also closes the native session: no separate close call,
		// which could arrive late and close a session started meanwhile
		const { data: audioRecording, error: stopRecordingError } =
			await invoke<AudioRecording>('stop_recording');
		if (stopRecordingError) {
			return RecorderError.StopFailed({ cause: stopRecordingError });
		}

		const filePath = audioRecording.filePath ?? undefined;
		// Desktop recorder should always write to a file
		if (!filePath) {
			return RecorderError.NoFilePath();
		}

		sendStatus({
			title: '📁 Reading Recording',
			description: 'Loading your recording from disk...',
		});

		// On failure the WAV file stays where it is
		const { data: blob, error: readRecordingFileError } =
			await FsServiceLive.pathToBlob(filePath);
		if (readRecordingFileError)
			return RecorderError.ReadFileFailed({
				cause: readRecordingFileError,
			});

		return Ok({
			blob,
			durationSeconds: audioRecording.durationSeconds,
			filePath,
			warning: audioRecording.warning ?? undefined,
			quality: audioRecording.quality,
		});
	},

	/**
	 * Cancels the current recording: the native recorder discards the audio,
	 * closes the session and deletes the file.
	 *
	 * @param callbacks - Callback functions for status updates
	 */
	cancelRecording: async ({
		sendStatus,
	}): Promise<Result<CancelRecordingResult, RecorderError>> => {
		// Check current state first
		const { data: recordingId, error: getRecordingIdError } = await invoke<
			string | null
		>('get_current_recording_id');
		if (getRecordingIdError) {
			return RecorderError.GetStateFailed({
				cause: getRecordingIdError,
			});
		}

		if (!recordingId) {
			return Ok({ status: 'no-recording' });
		}

		sendStatus({
			title: '🛑 Cancelling',
			description:
				'Safely stopping your recording and cleaning up resources...',
		});

		// Fails if the recording file could not be deleted
		const { error: cancelError } = await invoke<void>('cancel_recording');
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
