import { createPersistedState } from '@epicenter/svelte';
import { invoke } from '@tauri-apps/api/core';
import { join } from '@tauri-apps/api/path';
import { exists, remove, stat } from '@tauri-apps/plugin-fs';
import type { OsType } from '@tauri-apps/plugin-os';
import { Child } from '@tauri-apps/plugin-shell';
import { type } from 'arktype';
import { extractErrorMessage } from 'wellcrafted/error';
import { Err, Ok, type Result, tryAsync } from 'wellcrafted/result';
import type {
	CancelRecordingResult,
	WhisperingRecordingState,
} from '$lib/constants/audio';
import { PLATFORM_TYPE } from '$lib/constants/platform';
import {
	asShellCommand,
	CommandServiceLive,
} from '$lib/services/desktop/command';
import { FsServiceLive } from '$lib/services/desktop/fs';
import {
	type FfmpegRecordingParams,
	RecorderError,
	type RecorderService,
	type StoppedRecording,
} from '$lib/services/recorder/types';
import {
	asDeviceIdentifier,
	type Device,
	type DeviceAcquisitionOutcome,
	type DeviceIdentifier,
} from '$lib/services/types';

/**
 * Default FFmpeg global options.
 *
 * Empty by default - users can add options to control FFmpeg's general behavior:
 * - `-hide_banner`: Hide the startup banner
 * - `-loglevel warning`: Set logging level (error, warning, info, verbose, debug)
 * - `-nostats`: Disable progress statistics
 * - `-y`: Overwrite output files without asking
 *
 * @example
 * // User might set: '-hide_banner -loglevel warning'
 */
export const FFMPEG_DEFAULT_GLOBAL_OPTIONS = '' as const;

// Schema for persisted FFmpeg session state
// Either a complete session object or null - no individual nullable fields
const FfmpegSession = type({
	pid: 'number',
	outputPath: 'string',
}).or('null');

/**
 * Default FFmpeg output options optimized for Whisper transcription.
 *
 * Configuration:
 * - **Format**: WAV PCM 16-bit (`pcm_s16le`) - Uncompressed audio for maximum compatibility
 * - **Sample Rate**: 16kHz - Matches Whisper's expected input frequency
 * - **Channels**: Mono (`-ac 1`) - Single channel audio for consistent processing
 *
 * Benefits:
 * - Universal browser compatibility (all HTML5 audio elements support WAV)
 * - No codec issues or browser-specific quirks
 * - Direct PCM audio data, no compression artifacts
 * - Optimized for Whisper's audio processing pipeline
 *
 * @example
 * // Using default output options
 * const command = `ffmpeg -i input ${FFMPEG_DEFAULT_OUTPUT_OPTIONS} output.wav`;
 */
export const FFMPEG_DEFAULT_OUTPUT_OPTIONS =
	'-acodec pcm_s16le -ar 16000 -ac 1' as const;

/**
 * Default FFmpeg compression options optimized for transcription.
 *
 * Configuration:
 * - **Format**: Opus codec (`libopus`) - Best speech compression codec
 * - **Bitrate**: 32kbps - Good balance of size vs quality for speech
 * - **Sample Rate**: 16kHz - Matches transcription service expectations
 * - **Channels**: Mono (`-ac 1`) - Single channel for speech
 * - **Compression Level**: 10 - Maximum compression efficiency
 * - **Silence**: the lead-in is cut once 30 ms of sound is detected, keeping
 *   the 120 ms before it, so a first syllable isn't clipped; pauses inside
 *   the recording are capped at about one second. Peak detection at -50 dB:
 *   on real dictation, RMS at -48 dB trimmed only about 1% more and also
 *   removed quiet lead-ins after pauses.
 *
 * Benefits:
 * - ~6x smaller files than uncompressed WAV
 * - Preserves speech quality for accurate transcription
 * - Reduces bandwidth usage for API calls
 * - Supported by all major transcription services
 *
 * @example
 * // Typical compression: 1.5MB WAV → 240KB Opus
 * const command = `ffmpeg -i input.wav ${FFMPEG_DEFAULT_COMPRESSION_OPTIONS} output.opus`;
 */
export const FFMPEG_DEFAULT_COMPRESSION_OPTIONS =
	'-af silenceremove=start_periods=1:start_duration=0.03:start_silence=0.12:start_threshold=-50dB:stop_periods=-1:stop_duration=0.7:stop_silence=0.3:stop_threshold=-50dB:detection=peak,aformat=sample_fmts=s16:sample_rates=16000:channel_layouts=mono -c:a libopus -b:a 32k -ar 16000 -ac 1 -compression_level 10' as const;

/**
 * Earlier default preset, which trimmed only the silence before the first
 * sound. The current default also caps every pause inside the recording at
 * about one second (`stop_duration` + `stop_silence`), so billed audio length
 * drops by roughly the share of long pauses in a recording.
 */
const FFMPEG_LEGACY_DEFAULT_COMPRESSION_OPTIONS =
	'-af silenceremove=start_periods=1:start_duration=0.1:start_threshold=-50dB:detection=peak,aformat=sample_fmts=s16:sample_rates=16000:channel_layouts=mono -c:a libopus -b:a 32k -ar 16000 -ac 1 -compression_level 10';

/**
 * Variant of the default compression preset prioritizing smallest file size.
 *
 * Identical to {@link FFMPEG_DEFAULT_COMPRESSION_OPTIONS} except for the lower
 * Opus bitrate (16kbps instead of 32kbps).
 */
export const FFMPEG_SMALLEST_COMPRESSION_OPTIONS =
	FFMPEG_DEFAULT_COMPRESSION_OPTIONS.replace('-b:a 32k', '-b:a 16k');

/**
 * The default preset as an interim build (fde1471d46) stored it: pauses
 * already capped, but the first 100 ms of a sound still detected away with
 * nothing kept before it, so short words lost their start.
 */
const FFMPEG_INTERIM_DEFAULT_COMPRESSION_OPTIONS =
	'-af silenceremove=start_periods=1:start_duration=0.1:start_threshold=-50dB:stop_periods=-1:stop_duration=0.7:stop_silence=0.3:stop_threshold=-50dB:detection=peak,aformat=sample_fmts=s16:sample_rates=16000:channel_layouts=mono -c:a libopus -b:a 32k -ar 16000 -ac 1 -compression_level 10';

const at16k = (options: string) => options.replace('-b:a 32k', '-b:a 16k');

/** Earlier built-in presets and the current one each becomes. `interim`
 * marks the ones the first upgrade (migration v1) didn't know. */
const PRESET_UPGRADES: readonly {
	old: string;
	current: string;
	interim: boolean;
}[] = [
	{
		old: FFMPEG_LEGACY_DEFAULT_COMPRESSION_OPTIONS,
		current: FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
		interim: false,
	},
	{
		old: at16k(FFMPEG_LEGACY_DEFAULT_COMPRESSION_OPTIONS),
		current: FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
		interim: false,
	},
	{
		old: FFMPEG_INTERIM_DEFAULT_COMPRESSION_OPTIONS,
		current: FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
		interim: true,
	},
	{
		old: at16k(FFMPEG_INTERIM_DEFAULT_COMPRESSION_OPTIONS),
		current: FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
		interim: true,
	},
];

/**
 * Maps a stored earlier built-in preset (also with surrounding whitespace,
 * which FFmpeg ignores) to its current version. Custom options pass through
 * unchanged. `since: '1'` is for a device the first upgrade already ran on:
 * it upgraded the exact earlier presets, so one still stored exactly was put
 * back by hand and stays; it missed the interim ones and padded ones.
 */
export function upgradeLegacyCompressionOptions(
	options: string,
	{ since }: { since?: '1' } = {},
): string {
	const upgrade = PRESET_UPGRADES.find(({ old }) => old === options.trim());
	if (!upgrade) return options;
	if (since === '1' && !upgrade.interim && options === upgrade.old) {
		return options;
	}
	return upgrade.current;
}

/**
 * Default FFmpeg input options for the current platform.
 *
 * Specifies the audio capture framework to use based on the operating system:
 * - **macOS**: AVFoundation (`-f avfoundation`) - Apple's audio/video framework
 * - **Windows**: DirectShow (`-f dshow`) - Windows multimedia framework
 * - **Linux**: ALSA (`-f alsa`) - Advanced Linux Sound Architecture
 *
 * Empty string on non-desktop platforms (FFmpeg recording is desktop-only).
 *
 * @example
 * const command = `ffmpeg ${FFMPEG_DEFAULT_INPUT_OPTIONS} -i device output.wav`;
 */
export const FFMPEG_DEFAULT_INPUT_OPTIONS = (
	{
		macos: '-f avfoundation',
		windows: '-f dshow',
		linux: '-f alsa',
		ios: '',
		android: '',
	} as const satisfies Record<OsType, string>
)[PLATFORM_TYPE];

/**
 * Platform-specific command to enumerate available audio recording devices.
 *
 * Commands by platform:
 * - **macOS**: Uses FFmpeg with AVFoundation to list devices
 * - **Windows**: Uses FFmpeg with DirectShow to list devices
 * - **Linux**: Uses `arecord` to list ALSA devices
 *
 * The output of these commands is parsed by `parseDevices()` to extract
 * device IDs and labels for the UI.
 *
 * Empty string on non-desktop platforms (FFmpeg recording is desktop-only).
 *
 * @example
 * const command = asShellCommand(FFMPEG_ENUMERATE_DEVICES_COMMAND);
 * const result = await services.command.execute(command);
 */
export const FFMPEG_ENUMERATE_DEVICES_COMMAND = (
	{
		macos: 'ffmpeg -f avfoundation -list_devices true -i ""',
		windows: 'ffmpeg -list_devices true -f dshow -i dummy',
		linux: 'arecord -l',
		ios: '',
		android: '',
	} as const satisfies Record<OsType, string>
)[PLATFORM_TYPE];

/**
 * Default audio device identifier for the current platform.
 *
 * These are fallback device identifiers used when:
 * - No devices can be enumerated
 * - User hasn't selected a specific device
 * - The selected device is unavailable
 *
 * Platform defaults:
 * - **macOS**: `"0"` - First audio device index in AVFoundation
 * - **Windows**: `"default"` - System default DirectShow audio capture device
 * - **Linux**: `"default"` - System default ALSA/PulseAudio device
 *
 * Falls back to `"default"` on non-desktop platforms.
 *
 * @example
 * const deviceId = selectedDeviceId ?? FFMPEG_DEFAULT_DEVICE_IDENTIFIER;
 */
export const FFMPEG_DEFAULT_DEVICE_IDENTIFIER = asDeviceIdentifier(
	(
		{
			macos: '0',
			windows: 'default',
			linux: 'default',
			ios: 'default',
			android: 'default',
		} as const satisfies Record<OsType, string>
	)[PLATFORM_TYPE],
);

// Persisted state - single source of truth
const sessionState = createPersistedState({
	key: 'whispering-ffmpeg-recording-session',
	schema: FfmpegSession,
	defaultValue: null,
});

// Helper to get current Child instance lazily from PID
// Returns null if no session is active
const getCurrentChild = (): Child | null => {
	const session = sessionState.current;
	return session ? new Child(session.pid) : null;
};

// Helper to clear session and kill any running process
const clearSession = async (): Promise<void> => {
	const session = sessionState.current;
	if (!session) return;

	// Try to kill the process if it exists
	await tryAsync({
		try: async () => {
			const child = new Child(session.pid);
			await child.kill();
			console.log(`Killed FFmpeg process (PID: ${session.pid})`);
		},
		catch: (e) => {
			console.log(
				`Error terminating FFmpeg process (PID: ${session.pid}): ${extractErrorMessage(e)}`,
			);
			return Ok(undefined);
		},
	});

	// Clear the session state
	sessionState.current = null;
};

// Clear any orphaned process on initialization
if (sessionState.current) {
	console.log('Found orphaned FFmpeg session, cleaning up...');
	clearSession();
}

const enumerateDevices = async (): Promise<Result<Device[], RecorderError>> => {
	// Build platform-specific commands
	const command = asShellCommand(FFMPEG_ENUMERATE_DEVICES_COMMAND);

	const { data: result, error: executeError } =
		await CommandServiceLive.execute(command);
	if (executeError) {
		return RecorderError.EnumerateDevices({ cause: executeError });
	}

	// FFmpeg lists devices to stderr, not stdout
	const output = result.stderr;

	const devices = parseDevices(output);

	if (devices.length === 0) {
		return RecorderError.NoDevice({
			message: 'No recording devices found',
		});
	}

	return Ok(devices);
};

/**
 * FFmpeg recorder service that uses FFmpeg command-line tool for recording.
 * Only available in desktop environment.
 */
export const FfmpegRecorderServiceLive: RecorderService = {
	getRecorderState: async (): Promise<
		Result<WhisperingRecordingState, RecorderError>
	> => {
		return Ok(sessionState.current ? 'RECORDING' : 'IDLE');
	},

	enumerateDevices,

	startRecording: async (
		{
			selectedDeviceId,
			outputFolder,
			recordingId,
			globalOptions,
			inputOptions,
			outputOptions,
		}: FfmpegRecordingParams,
		{ sendStatus },
	): Promise<Result<DeviceAcquisitionOutcome, RecorderError>> => {
		// Stop any existing recording
		await clearSession();

		// Enumerate devices to validate selection
		const { data: devices, error: enumerateError } = await enumerateDevices();
		if (enumerateError) return Err(enumerateError);

		const acquireDevice = (): Result<
			DeviceAcquisitionOutcome,
			RecorderError
		> => {
			const deviceIds = devices.map((d) => d.id);
			const fallbackDeviceId = deviceIds.at(0);

			if (!fallbackDeviceId) {
				return RecorderError.NoDevice({
					message: selectedDeviceId
						? "We couldn't find the selected microphone. Make sure it's connected and try again!"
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

			const deviceExists = deviceIds.includes(selectedDeviceId);

			if (deviceExists)
				return Ok({ outcome: 'success', deviceId: selectedDeviceId });

			sendStatus({
				title: '⚠️ Finding a New Microphone',
				description:
					"That microphone isn't available. Let's try finding another one...",
			});

			return Ok({
				outcome: 'fallback',
				reason: 'preferred-device-unavailable',
				deviceId: fallbackDeviceId,
			});
		};

		const { data: deviceOutcome, error: acquireDeviceError } = acquireDevice();
		if (acquireDeviceError) return Err(acquireDeviceError);
		const deviceIdentifier = deviceOutcome.deviceId;

		// Determine the file extension from the output options
		const fileExtension = getFileExtensionFromFfmpegOptions(outputOptions);

		// Construct the output path
		const outputPath = await join(
			outputFolder,
			`${recordingId}.${fileExtension}`,
		);

		// Build FFmpeg command using the shared function
		const command = buildFfmpegCommand({
			globalOptions,
			inputOptions,
			deviceIdentifier,
			outputOptions,
			outputPath,
		});

		sendStatus({
			title: '🎤 Setting Up',
			description: 'Initializing FFmpeg recording session...',
		});

		// Use command service to spawn FFmpeg process
		// This will now throw if FFmpeg exits immediately with an error
		const { data: process, error: startError } = await CommandServiceLive.spawn(
			asShellCommand(command),
		);

		if (startError) {
			return RecorderError.StartFailed({ cause: startError });
		}

		// Store the PID and session info for recovery after refresh
		sessionState.current = {
			pid: process.pid,
			outputPath,
		};

		sendStatus({
			title: '🎙️ Recording',
			description: 'FFmpeg is now recording audio...',
		});

		return Ok(deviceOutcome);
	},

	// One FFmpeg recording at a time, so the ID is not needed
	stopRecording: async (
		_params,
		{ sendStatus },
	): Promise<Result<StoppedRecording, RecorderError>> => {
		const child = getCurrentChild();
		const session = sessionState.current;
		if (!child || !session) {
			return RecorderError.NotRecording({
				message: 'No active recording to stop',
			});
		}

		sendStatus({
			title: '⏹️ Stopping',
			description: 'Stopping FFmpeg recording...',
		});

		// Send SIGINT for graceful shutdown
		const { error: killError } = await tryAsync({
			try: async () => {
				const signalResult = await sendSigint(session.pid);

				if (!signalResult.success) {
					// Fall back to SIGKILL if SIGINT fails
					await child.kill();
				} else {
					// Schedule a force kill after 1 second (but don't wait)
					setTimeout(() => {
						child.kill().catch(() => {
							// Process already exited, expected
						});
					}, 1000);
				}
			},
			catch: (error) => RecorderError.StopFailed({ cause: error }),
		});

		if (killError) {
			sendStatus({
				title: '❌ Error Stopping Recording',
				description:
					"We couldn't stop the recording properly. Attempting to recover your audio...",
			});
		}

		const outputPath = session.outputPath;

		// Clear the session
		sessionState.current = null;

		// Poll for file stabilization
		const MAX_WAIT_TIME = 3000; // 3 seconds max
		const POLL_INTERVAL = 100; // Check every 100ms
		const startTime = Date.now();
		let lastSize = -1;
		let stableChecks = 0;
		const STABLE_THRESHOLD = 2; // File size must be stable for 2 checks

		while (Date.now() - startTime < MAX_WAIT_TIME) {
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));

			await tryAsync({
				try: async () => {
					const fileExists = await exists(outputPath);
					if (fileExists) {
						const stats = await stat(outputPath);
						const currentSize = stats.size;

						// Check if file size has stabilized
						if (currentSize > 0 && currentSize === lastSize) {
							stableChecks++;
							if (stableChecks >= STABLE_THRESHOLD) {
								// File is stable, FFmpeg has finished
								return;
							}
						} else {
							// Size changed, reset stability counter
							stableChecks = 0;
							lastSize = currentSize;
						}
					}
				},
				catch: () => Ok(undefined), // File might not exist yet, continue polling
			});

			// Break if file is stable
			if (stableChecks >= STABLE_THRESHOLD) break;
		}

		// Read the recorded file
		sendStatus({
			title: '📁 Reading Recording',
			description: 'Loading your recording from disk...',
		});

		const { data: blob, error: readError } =
			await FsServiceLive.pathToBlob(outputPath);

		if (readError) {
			return RecorderError.ReadFileFailed({ cause: readError });
		}

		// Validate the blob has actual content
		if (!blob || blob.size === 0) {
			return RecorderError.EmptyRecording();
		}

		// Already read and checked above; not read a second time
		const recordedBlob = blob;
		return Ok({
			loadBlob: async () => Ok(recordedBlob),
			filePath: outputPath,
		});
	},

	cancelRecording: async (
		_params,
		{ sendStatus },
	): Promise<Result<CancelRecordingResult, RecorderError>> => {
		const session = sessionState.current;
		if (!session) {
			return Ok({ status: 'no-recording' });
		}

		sendStatus({
			title: '🛑 Cancelling',
			description: 'Stopping FFmpeg recording and cleaning up...',
		});

		// Store the path before clearing the session
		const pathToCleanup = session.outputPath;

		// Clear the session and kill the process
		await clearSession();

		// Delete the output file if it exists
		if (pathToCleanup) {
			const { error: removeError } = await tryAsync({
				try: async () => {
					const fileExists = await exists(pathToCleanup);
					if (fileExists) await remove(pathToCleanup);
				},
				catch: (error) => RecorderError.FileDeleteFailed({ cause: error }),
			});

			if (removeError) {
				sendStatus({
					title: '❌ Error Deleting Recording File',
					description:
						"We couldn't delete the recording file. Continuing with the cancellation process...",
				});
			}
		}

		return Ok({ status: 'cancelled' });
	},
};

/**
 * Parse FFmpeg device enumeration output based on platform
 */
function parseDevices(output: string): Device[] {
	// Platform-specific parsing configuration
	// Note: Regex capture groups are guaranteed to exist when the regex matches.
	// We use optional chaining with fallbacks to satisfy the linter.
	const platformConfig = {
		macos: {
			// macOS format: [AVFoundation input device @ 0x...] [0] Built-in Microphone
			regex: /\[AVFoundation.*?\]\s+\[(\d+)\]\s+(.+)/,
			extractDevice: (match: RegExpMatchArray) => ({
				id: asDeviceIdentifier(match[2]?.trim() ?? ''),
				label: match[2]?.trim() ?? '',
			}),
		},
		windows: {
			// Windows DirectShow format: "Microphone Name" (audio)
			regex: /^\s*"(.+?)"\s+\(audio\)/,
			extractDevice: (match: RegExpMatchArray) => ({
				id: asDeviceIdentifier(match[1] ?? ''),
				label: match[1] ?? '',
			}),
		},
		linux: {
			// Linux ALSA format: hw:0,0 Device Name
			regex: /^(hw:\d+,\d+)\s+(.+)/,
			extractDevice: (match: RegExpMatchArray) => ({
				id: asDeviceIdentifier(match[1] ?? ''),
				label: match[2]?.trim() ?? '',
			}),
		},
	};

	// Select configuration based on platform (only called on desktop)
	if (PLATFORM_TYPE === 'ios' || PLATFORM_TYPE === 'android') return [];
	const config = platformConfig[PLATFORM_TYPE];

	// Parse all devices
	const allDevices = output.split('\n').reduce<Device[]>((devices, line) => {
		const match = line.match(config.regex);
		if (match) devices.push(config.extractDevice(match));
		return devices;
	}, []);

	// Deduplicate devices based on ID (important for macOS where devices appear in both video and audio sections)
	const seenIds = new Set<string>();
	return allDevices.filter((device) => {
		if (seenIds.has(device.id)) return false;
		seenIds.add(device.id);
		return true;
	});
}

/**
 * Format device identifier for platform-specific FFmpeg input
 * @param deviceId The device identifier to format
 * @returns The formatted device string for FFmpeg -i parameter
 */
export function formatDeviceForPlatform(deviceId: string) {
	switch (PLATFORM_TYPE) {
		case 'macos':
			return `:${deviceId}`;
		case 'windows':
			return `audio=${deviceId}`;
		default:
			return deviceId;
	}
}

/**
 * Build the complete FFmpeg command string.
 * This is the single source of truth for command construction.
 *
 * @param params Command parameters
 * @returns Complete FFmpeg command string
 */
export function buildFfmpegCommand({
	globalOptions,
	inputOptions,
	deviceIdentifier,
	outputOptions,
	outputPath,
}: {
	globalOptions: string;
	inputOptions: string;
	deviceIdentifier: DeviceIdentifier;
	outputOptions: string;
	outputPath: string;
}): string {
	// Format device for platform
	const formattedDevice = formatDeviceForPlatform(deviceIdentifier);

	// Apply platform-specific defaults if input options are empty
	const finalInputOptions = inputOptions.trim() || FFMPEG_DEFAULT_INPUT_OPTIONS;

	// Build command using template string - much simpler!
	// Filter out empty parts inline
	const parts = [
		'ffmpeg',
		globalOptions.trim(),
		finalInputOptions,
		'-i',
		`"${formattedDevice}"`,
		outputOptions.trim(),
		`"${outputPath}"`,
	].filter((part) => part); // Remove empty strings

	return parts.join(' ');
}

/** Options whose value is a filter graph applied to the audio */
const AUDIO_FILTER_OPTION =
	/^-(?:af|filter(?::a(?::\d+)?)?|filter_complex|lavfi)$/;

/**
 * Whether compression options remove silence: a `silenceremove` filter in an
 * audio filter graph (`-af`, `-filter:a`, `-filter_complex`, ...), not just
 * the word somewhere (a `-metadata` value, say). Only then can audio that
 * comes out empty be taken as a recording of silence.
 */
export function trimsSilence(options: string): boolean {
	const args = splitArguments(options);
	return args.some((arg, i) => {
		const graph = args[i + 1];
		return (
			AUDIO_FILTER_OPTION.test(arg) &&
			graph !== undefined &&
			filterNames(graph).includes('silenceremove')
		);
	});
}

/**
 * Splits a command line into arguments the way the native command runner
 * does (`parse_command` in command.rs): runs of non-space characters and
 * double-quoted parts, with double quotes at either end removed. Single
 * quotes and backslashes reach FFmpeg as they are.
 */
function splitArguments(commandLine: string): string[] {
	return (commandLine.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((part) =>
		part.replace(/^"+|"+$/g, ''),
	);
}

/**
 * The filter names in a filter graph. Filters are separated by `,` and
 * chains by `;`, except inside single quotes (FFmpeg's quoting of a filter's
 * arguments), after a backslash, or inside `[label]`s; a filter's name comes
 * after its input labels and before `=` (arguments), `@` (instance name) or
 * `[` (an output label).
 */
function filterNames(graph: string): string[] {
	const filters: string[] = [];
	let current = '';
	let quoted = false;
	let inLabel = false;
	for (let i = 0; i < graph.length; i++) {
		const char = graph.charAt(i);
		if (char === '\\' && i + 1 < graph.length) {
			current += char + graph.charAt(++i);
		} else if (char === "'") {
			quoted = !quoted;
			current += char;
		} else if (!quoted && char === '[') {
			inLabel = true;
			current += char;
		} else if (!quoted && char === ']') {
			inLabel = false;
			current += char;
		} else if (!quoted && !inLabel && (char === ',' || char === ';')) {
			filters.push(current);
			current = '';
		} else current += char;
	}
	filters.push(current);
	return filters.map(
		(filter) =>
			filter
				.trim()
				.replace(/^(?:\[[^\]]*\]\s*)+/, '')
				.split(/[=@[]/, 1)[0]
				?.trim() ?? '',
	);
}

/**
 * Determines the appropriate file extension from FFmpeg output options.
 * Analyzes the codec specified in the options and returns the corresponding file extension.
 *
 * @param outputOptions - FFmpeg output options string (e.g., "-c:a libopus -b:a 32k")
 * @returns The appropriate file extension without the dot (e.g., "opus", "mp3", "wav")
 *
 * @example
 * getFileExtensionFromFfmpegOptions('-c:a libopus -b:a 32k') // returns 'opus'
 * getFileExtensionFromFfmpegOptions('-c:a libmp3lame -b:a 128k') // returns 'mp3'
 */
export function getFileExtensionFromFfmpegOptions(outputOptions: string) {
	if (outputOptions.includes('libopus')) return 'opus';
	if (outputOptions.includes('libmp3lame')) return 'mp3';
	if (outputOptions.includes('libvorbis')) return 'ogg';
	if (outputOptions.includes('aac')) return 'm4a';
	if (outputOptions.includes('pcm_')) return 'wav';

	// Default to wav for maximum compatibility
	return 'wav';
}

type SignalResult = {
	success: boolean;
	message: string;
};

/**
 * Send a SIGINT signal to a process by PID (equivalent to Ctrl+C).
 * This is the preferred method for gracefully stopping console applications
 * like FFmpeg, as they're designed to handle Ctrl+C properly.
 *
 * On Unix systems, this sends the actual SIGINT signal.
 * On Windows, this attempts to send a Ctrl+C event to the console process.
 */
async function sendSigint(pid: number): Promise<SignalResult> {
	return invoke<SignalResult>('send_sigint', { pid });
}
