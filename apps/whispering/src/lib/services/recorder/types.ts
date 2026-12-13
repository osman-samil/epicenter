import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import type { Result } from 'wellcrafted/result';
import type {
	CancelRecordingResult,
	WhisperingRecordingState,
} from '$lib/constants/audio';
import type {
	Device,
	DeviceAcquisitionOutcome,
	DeviceIdentifier,
	UpdateStatusMessageFn,
} from '$lib/services/types';

export const RecorderError = defineErrors({
	EnumerateDevices: ({ cause }: { cause: unknown }) => ({
		message: `Failed to enumerate recording devices: ${extractErrorMessage(cause)}`,
		cause,
	}),
	NoDevice: ({ message }: { message: string }) => ({
		message,
	}),
	AlreadyRecording: () => ({
		message:
			'A recording is already in progress. Please stop the current recording before starting a new one.',
	}),
	NotRecording: ({ message }: { message: string }) => ({
		message,
	}),
	InitFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to initialize the audio recorder: ${extractErrorMessage(cause)}`,
		cause,
	}),
	StartFailed: ({ cause }: { cause: unknown }) => ({
		message: `Unable to start recording: ${extractErrorMessage(cause)}`,
		cause,
	}),
	StopFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to stop recording: ${extractErrorMessage(cause)}`,
		cause,
	}),
	StreamAcquisition: ({ cause }: { cause: unknown }) => ({
		message: `Failed to acquire recording stream: ${extractErrorMessage(cause)}`,
		cause,
	}),
	ReadFileFailed: ({ cause }: { cause: unknown }) => ({
		message: `Unable to read recording file: ${extractErrorMessage(cause)}`,
		cause,
	}),
	NoFilePath: () => ({
		message: 'Recording file path not provided by method.',
	}),
	EmptyRecording: () => ({
		message: 'Recording file is empty.',
	}),
	FileDeleteFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to delete recording file: ${extractErrorMessage(cause)}`,
		cause,
	}),
	GetStateFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to get recorder state: ${extractErrorMessage(cause)}`,
		cause,
	}),
	InvokeFailed: ({ command, cause }: { command: string; cause: unknown }) => ({
		message: `Tauri invoke '${command}' failed: ${extractErrorMessage(cause)}`,
		command,
		cause,
	}),
});
export type RecorderError = InferErrors<typeof RecorderError>;

/**
 * Base parameters shared across all methods
 */
type BaseRecordingParams = {
	selectedDeviceId: DeviceIdentifier | null;
	recordingId: string;
};

/**
 * CPAL (native Rust) recording parameters. No sample rate: the native
 * recorder always writes 16 kHz mono.
 */
export type CpalRecordingParams = BaseRecordingParams & {
	method: 'cpal';
	outputFolder: string;
};

/**
 * Navigator (MediaRecorder) recording parameters
 */
export type NavigatorRecordingParams = BaseRecordingParams & {
	method: 'navigator';
	bitrateKbps: string;
};

/**
 * FFmpeg recording parameters
 */
export type FfmpegRecordingParams = BaseRecordingParams & {
	method: 'ffmpeg';
	globalOptions: string;
	inputOptions: string;
	outputOptions: string;
	outputFolder: string;
};

/**
 * Discriminated union for recording parameters based on method
 */
export type StartRecordingParams =
	| CpalRecordingParams
	| NavigatorRecordingParams
	| FfmpegRecordingParams;

/**
 * What went wrong while the native recorder captured a recording; mirrors
 * `RecordingQuality` in src-tauri/src/recorder/engine.rs. Times are seconds
 * from the start of the recording.
 */
export type RecordingQuality = {
	/** Stretches in which a source captured nothing because it had failed */
	outages: {
		source: 'microphone' | 'output';
		device: string;
		fromSecs: number;
		toSecs: number;
	}[];
	/** Output devices that went away (what played on them may have moved on) */
	devicesLeft: { device: string; atSecs: number }[];
	/** Audio lost because the recorder fell behind the devices */
	droppedMs: number;
	/** Audio that arrived after its place in the file was written */
	lateMs: number;
	/** Audio dropped because a device delivered more than the elapsed time */
	overlapMs: number;
	/** The first failed write; nothing after it was saved */
	writeError: string | null;
	/** The file could not be closed properly; it may still be readable */
	finalizeError: string | null;
};

/**
 * What the native recorder's speech detector (Silero VAD) found in a
 * recording; mirrors `SpeechStats` in src-tauri/src/recorder/vad.rs. The
 * microphone and the system audio are measured apart, window by window.
 */
export type SpeechStats = {
	/** Audio analysed, in seconds */
	analyzedSeconds: number;
	/** Seconds in which any source speaks */
	speechSeconds: number;
	micSpeechSeconds: number;
	systemSpeechSeconds: number;
	/** Seconds in which the microphone speaks and the system audio doesn't */
	micOnlySpeechSeconds: number;
	/** False when part of the recording wasn't analysed */
	complete: boolean;
};

/** Whether the file may be missing audio or be damaged. */
export function isDamagedRecording(quality: RecordingQuality | undefined) {
	return !!quality && (!!quality.writeError || !!quality.finalizeError);
}

/** Whether anything worth keeping with the recording happened. */
export function hasQualityNotes(quality: RecordingQuality | undefined) {
	return (
		!!quality &&
		(quality.outages.length > 0 ||
			quality.devicesLeft.length > 0 ||
			quality.droppedMs > 0 ||
			quality.lateMs > 0 ||
			quality.overlapMs > 0 ||
			isDamagedRecording(quality))
	);
}

/**
 * How a recording started: the device it uses and, for a native recording
 * whose start reply was lost, whether a failure (e.g. a full disk) had
 * already stopped its capture by the time it was found recording. Such a
 * recording is only waiting to be stopped; its fatal warning may never have
 * reached the window.
 */
export type StartedRecording = DeviceAcquisitionOutcome & {
	captureStopped?: boolean;
};

/**
 * What a stopped recording returns. Only the audio is always there; the
 * native (CPAL) recorder also reports what it measured and wrote.
 */
export type StoppedRecording = {
	/**
	 * Reads the recorded audio. The recorder is already free when this is
	 * called: a native recording is read from its file only now, so a long
	 * one doesn't hold up the next recording. On failure the file stays.
	 */
	loadBlob: () => Promise<Result<Blob, RecorderError>>;
	/** Length of the recorded audio in seconds, as written */
	durationSeconds?: number;
	/** Where the recorder wrote the audio, if it wrote a file */
	filePath?: string;
	/**
	 * That file, closed, with its length on disk when the recording stopped.
	 * Only there when the recorder could tell the length (native recorder):
	 * the audio can then be worked on from the file, without `loadBlob`.
	 */
	file?: { path: string; size: number };
	/** A problem during recording that left the audio usable but incomplete */
	warning?: string;
	/** What went wrong while recording (native recorder only) */
	quality?: RecordingQuality;
	/** Speech found in the recording (native recorder, when its speech
	 * detector ran) */
	speech?: SpeechStats;
};

/**
 * Recorder service interface shared by all methods
 */
export type RecorderService = {
	/**
	 * Get the current recorder state
	 * Returns 'IDLE' if no recording is active, 'RECORDING' if recording is in progress
	 */
	getRecorderState(): Promise<Result<WhisperingRecordingState, RecorderError>>;

	/**
	 * Enumerate available recording devices with their labels and identifiers
	 */
	enumerateDevices(): Promise<Result<Device[], RecorderError>>;

	/**
	 * Start a new recording session
	 */
	startRecording(
		params: StartRecordingParams,
		callbacks: {
			sendStatus: UpdateStatusMessageFn;
		},
	): Promise<Result<StartedRecording, RecorderError>>;

	/**
	 * Stop the current recording and return what is known about it, with a
	 * way to read its audio. `recordingId` names the recording meant: the
	 * native recorder refuses to stop another one.
	 */
	stopRecording(
		params: { recordingId: string },
		callbacks: {
			sendStatus: UpdateStatusMessageFn;
		},
	): Promise<Result<StoppedRecording, RecorderError>>;

	/**
	 * Cancel the current recording without saving. `recordingId` names the
	 * recording meant: the native recorder refuses to cancel another one.
	 */
	cancelRecording(
		params: { recordingId: string },
		callbacks: {
			sendStatus: UpdateStatusMessageFn;
		},
	): Promise<Result<CancelRecordingResult, RecorderError>>;
};
