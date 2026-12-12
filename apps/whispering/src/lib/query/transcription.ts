import { Err, Ok, type Result } from 'wellcrafted/result';
import {
	SUPPORTED_LANGUAGES,
	type SupportedLanguage,
} from '$lib/constants/languages';
import { rpc } from '$lib/query';
import { defineMutation, queryClient } from '$lib/query/client';
import { WhisperingErr, type WhisperingError } from '$lib/result';
import { services } from '$lib/services';
import { desktopServices } from '$lib/services/desktop';
import {
	FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
	FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
} from '$lib/services/desktop/recorder/ffmpeg';
import { deviceConfig } from '$lib/state/device-config.svelte';
import type { Recording } from '$lib/state/recordings.svelte';
import { recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { notify } from './notify';
import { deepgramErrorToWhisperingErr } from './transcription-errors/deepgram';
import { elevenlabsErrorToWhisperingErr } from './transcription-errors/elevenlabs';
import { groqErrorToWhisperingErr } from './transcription-errors/groq';
import { mistralErrorToWhisperingErr } from './transcription-errors/mistral';
import { openaiErrorToWhisperingErr } from './transcription-errors/openai';

/**
 * Built-in presets that remove silence and always write audio packets when
 * any audio is left, so FFmpeg reporting no output timestamp means the
 * recording held nothing but silence. Custom options give no such guarantee.
 */
const SILENCE_TRIMMING_PRESETS: readonly string[] = [
	FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
	FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
];

/**
 * If compression fails, the original audio (no silence removed) goes out on
 * its own only up to this length; a longer recording waits for the user, so
 * a long meeting isn't billed untrimmed by surprise.
 */
const AUTO_SEND_UNCOMPRESSED_MAX_SECONDS = 120;

/**
 * What a transcription attempt did: produced text, or sent nothing (not a
 * failure: nothing was billed).
 */
export type TranscriptionOutcome =
	| { kind: 'transcribed'; text: string }
	| SkippedTranscription;

export type SkippedTranscription =
	/** Removing silence left no audio */
	| { kind: 'skipped'; reason: 'empty-audio' }
	/** The recording itself holds no audio */
	| { kind: 'skipped'; reason: 'empty-source' }
	/** Compression failed and the recording was too long, or of unknown
	 * length, to send untrimmed without asking */
	| { kind: 'skipped'; reason: 'compression-failed'; message: string }
	/** Recording stopped early or its file could not be closed properly
	 * (e.g. the disk filled up); what was saved waits for the user */
	| {
			kind: 'skipped';
			reason: 'damaged-recording';
			message: string;
			/** Whether the saved file holds at least one complete audio frame;
			 * `unreadable` when its header couldn't be parsed, so it's unknown */
			savedAudio: 'some' | 'none' | 'unreadable';
	  };

/**
 * Notification text for a skipped transcription, and whether sending the
 * original audio could still produce something.
 */
export function describeSkippedTranscription(skipped: SkippedTranscription): {
	title: string;
	description: string;
	canSendAsIs: boolean;
} {
	switch (skipped.reason) {
		case 'empty-audio':
			return {
				title: '🔇 No audio left after trimming',
				description:
					'Nothing was left after removing silence, so nothing was sent for transcription.',
				canSendAsIs: true,
			};
		case 'empty-source':
			return {
				title: '🔇 Recording is empty',
				description:
					'The recording holds no audio, so nothing was sent for transcription.',
				canSendAsIs: false,
			};
		case 'compression-failed':
			return {
				title: '⚠️ Audio compression failed',
				description: `${skipped.message}. Without it, silence isn't removed, so this recording wasn't sent automatically.`,
				canSendAsIs: true,
			};
		case 'damaged-recording':
			return {
				title: '⚠️ Recording incomplete',
				description: {
					some: `${skipped.message} What was saved wasn't sent automatically.`,
					none: `${skipped.message} No audio was saved, so nothing was sent.`,
					unreadable: `${skipped.message} We couldn't tell whether any audio was saved, so nothing was sent.`,
				}[skipped.savedAudio],
				canSendAsIs: skipped.savedAudio === 'some',
			};
	}
}

/**
 * Complete audio frames actually present after a WAV file's data chunk
 * header, whatever the header claims (a file that wasn't closed properly may
 * claim more or less); a trailing partial frame doesn't count. Null when the
 * blob isn't a WAV file with a valid `fmt ` chunk followed by a `data` chunk
 * in its first 512 bytes.
 */
export async function wavAudioOnDisk(
	blob: Blob,
): Promise<{ frames: number; seconds: number } | null> {
	const header = new DataView(await blob.slice(0, 512).arrayBuffer());
	const tag = (offset: number) =>
		String.fromCharCode(
			header.getUint8(offset),
			header.getUint8(offset + 1),
			header.getUint8(offset + 2),
			header.getUint8(offset + 3),
		);
	if (header.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
		return null;
	}
	let format: { sampleRate: number; blockAlign: number } | null = null;
	let offset = 12;
	while (offset + 8 <= header.byteLength) {
		const size = header.getUint32(offset + 4, true);
		const body = offset + 8;
		if (tag(offset) === 'fmt ') {
			// sampleRate at +4 and blockAlign at +12 of the chunk body
			if (size < 16 || body + 16 > header.byteLength) return null;
			format = {
				sampleRate: header.getUint32(body + 4, true),
				blockAlign: header.getUint16(body + 12, true),
			};
			if (format.sampleRate === 0 || format.blockAlign === 0) return null;
		} else if (tag(offset) === 'data') {
			if (!format) return null;
			const frames = Math.floor(
				Math.max(0, blob.size - body) / format.blockAlign,
			);
			return { frames, seconds: frames / format.sampleRate };
		}
		// Chunks are padded to an even size
		offset = body + size + (size % 2);
	}
	return null;
}

/**
 * Whether a blob is a WAV file with no audio frames: its header says the data
 * chunk is empty and nothing follows it (a header that was never finalized
 * still has bytes after it). Anything else counts as not empty.
 */
export async function isEmptyWav(blob: Blob): Promise<boolean> {
	const header = new DataView(await blob.slice(0, 512).arrayBuffer());
	const tag = (offset: number) =>
		String.fromCharCode(
			header.getUint8(offset),
			header.getUint8(offset + 1),
			header.getUint8(offset + 2),
			header.getUint8(offset + 3),
		);
	if (header.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
		return false;
	}
	let offset = 12;
	while (offset + 8 <= header.byteLength) {
		const size = header.getUint32(offset + 4, true);
		if (tag(offset) === 'data') {
			return size === 0 && blob.size <= offset + 8;
		}
		// Chunks are padded to an even size
		offset += 8 + size + (size % 2);
	}
	return false;
}

const transcriptionKeys = {
	isTranscribing: ['transcription', 'isTranscribing'] as const,
} as const;

function getOutputLanguage(): SupportedLanguage {
	const language = settings.get('transcription.language');
	for (const supportedLanguage of SUPPORTED_LANGUAGES) {
		if (supportedLanguage === language) {
			return supportedLanguage;
		}
	}
	return 'auto';
}

export const transcription = {
	isCurrentlyTranscribing() {
		return (
			queryClient.isMutating({
				mutationKey: transcriptionKeys.isTranscribing,
			}) > 0
		);
	},
	transcribeRecording: defineMutation({
		mutationKey: transcriptionKeys.isTranscribing,
		mutationFn: ({
			recording,
			useOriginalAudio = false,
		}: {
			recording: Recording;
			/** Send the recording as is: no silence removal, no compression */
			useOriginalAudio?: boolean;
		}) => transcribeAndUpdateRecording(recording, { useOriginalAudio }),
	}),

	transcribeRecordings: defineMutation({
		mutationKey: transcriptionKeys.isTranscribing,
		mutationFn: async (selected: Recording[]) => {
			// One at a time: only one recording's audio is in memory, and paid
			// requests go out in order
			const transcribed: string[] = [];
			const skipped: { recordingId: string; skipped: SkippedTranscription }[] =
				[];
			const failed: { recordingId: string; error: unknown }[] = [];
			for (const recording of selected) {
				// One recording's unexpected error doesn't stop the rest
				try {
					const { data: outcome, error } =
						await transcribeAndUpdateRecording(recording);
					if (error) failed.push({ recordingId: recording.id, error });
					else if (outcome.kind === 'skipped') {
						skipped.push({ recordingId: recording.id, skipped: outcome });
					} else transcribed.push(recording.id);
				} catch (error) {
					failed.push({ recordingId: recording.id, error });
				}
			}
			return Ok({ transcribed, skipped, failed });
		},
	}),
};

/**
 * Transcribes a saved recording and writes the result to it: the transcript
 * and DONE, or FAILED on an error. When nothing was sent, the transcript and
 * status it had are kept.
 */
async function transcribeAndUpdateRecording(
	recording: Recording,
	{ useOriginalAudio = false }: { useOriginalAudio?: boolean } = {},
): Promise<Result<TranscriptionOutcome, WhisperingError>> {
	// Fetch audio blob by ID
	const { data: audioBlob, error: getAudioBlobError } =
		await services.blobs.audio.getBlob(recording.id);

	if (getAudioBlobError) {
		return WhisperingErr({
			title: '⚠️ Failed to fetch audio',
			description: `Unable to load audio for recording: ${getAudioBlobError.message}`,
		});
	}

	// Read before it changes, to restore it if nothing gets sent
	const previousStatus = recording.transcriptionStatus;
	recordings.update(recording.id, { transcriptionStatus: 'TRANSCRIBING' });
	let result: Result<TranscriptionOutcome, WhisperingError>;
	try {
		result = await transcribeBlob(audioBlob, {
			useOriginalAudio,
			durationSeconds: recording.duration,
		});
	} catch (error) {
		// Not left looking like it is still transcribing
		recordings.update(recording.id, { transcriptionStatus: 'FAILED' });
		throw error;
	}
	const { data: outcome, error: transcribeError } = result;
	if (transcribeError) {
		recordings.update(recording.id, { transcriptionStatus: 'FAILED' });
		return Err(transcribeError);
	}

	if (outcome.kind === 'skipped') {
		// Nothing was sent: keep the transcript and status it had
		recordings.update(recording.id, { transcriptionStatus: previousStatus });
		return Ok(outcome);
	}

	recordings.update(recording.id, {
		transcript: outcome.text,
		transcriptionStatus: 'DONE',
	});
	return Ok(outcome);
}

/**
 * Transcribe an audio blob directly without any database operations.
 * Use this when you need parallel execution and will handle DB updates separately.
 *
 * With `useOriginalAudio`, the blob is sent as is (no silence removal, no
 * compression), e.g. when the user asks to send a recording that silence
 * removal emptied. `durationSeconds`, when known, decides whether a failed
 * compression may fall back to sending the original on its own.
 * `sourcePath`, the file the blob was read from, lets FFmpeg read it directly
 * instead of a temporary copy.
 */
export async function transcribeBlob(
	blob: Blob,
	{
		useOriginalAudio = false,
		durationSeconds,
		sourcePath,
	}: {
		useOriginalAudio?: boolean;
		durationSeconds?: number;
		sourcePath?: string;
	} = {},
): Promise<Result<TranscriptionOutcome, WhisperingError>> {
	const selectedService = settings.get('transcription.service');

	// Log transcription request
	const startTime = Date.now();
	rpc.analytics.logEvent({
		type: 'transcription_requested',
		provider: selectedService,
	});

	// A recording stopped before any audio was written: nothing to send,
	// with or without compression
	if (blob.size === 0 || (await isEmptyWav(blob))) {
		return Ok({ kind: 'skipped', reason: 'empty-source' });
	}

	// Compress audio if enabled, else pass through original blob
	let audioToTranscribe = blob;
	if (!useOriginalAudio && settings.get('transcription.compressionEnabled')) {
		// A stored legacy preset was upgraded once at startup
		// (migrate-compression-settings)
		const compressionOptions = settings.get('transcription.compressionOptions');

		const { data: compressed, error: compressionError } =
			await desktopServices.ffmpeg.compressAudioBlob(blob, compressionOptions, {
				inputPath: sourcePath,
			});

		if (compressionError) {
			rpc.analytics.logEvent({
				type: 'compression_failed',
				provider: selectedService,
				error_message: compressionError.message,
			});
			// The original has no silence removed: only a recording known to be
			// short goes out on its own; a longer one, or one of unknown or
			// invalid length, waits
			const isKnownShort =
				durationSeconds !== undefined &&
				Number.isFinite(durationSeconds) &&
				durationSeconds >= 0 &&
				durationSeconds <= AUTO_SEND_UNCOMPRESSED_MAX_SECONDS;
			if (!isKnownShort) {
				return Ok({
					kind: 'skipped',
					reason: 'compression-failed',
					message: compressionError.message,
				});
			}
			notify.warning({
				title: 'Audio compression failed',
				description: `${compressionError.message}. Using original audio for transcription.`,
			});
		} else if (
			compressed.outputLength.kind === 'no-timestamp' &&
			SILENCE_TRIMMING_PRESETS.includes(compressionOptions)
		) {
			// Silence removal left no audio at all: the recording was silent,
			// so skip the request instead of paying for or failing on empty audio
			return Ok({ kind: 'skipped', reason: 'empty-audio' });
		} else {
			// Use compressed blob and notify user of success
			const compressedBlob = compressed.blob;
			audioToTranscribe = compressedBlob;
			const compressionRatio = Math.round(
				(1 - compressedBlob.size / blob.size) * 100,
			);
			notify.info({
				title: 'Audio compressed',
				description: `Reduced file size by ${compressionRatio}%`,
			});
			rpc.analytics.logEvent({
				type: 'compression_completed',
				provider: selectedService,
				original_size: blob.size,
				compressed_size: compressedBlob.size,
				compression_ratio: compressionRatio,
			});
		}
	}

	const transcriptionResult: Result<string, WhisperingError> =
		await (async () => {
			const outputLanguage = getOutputLanguage();
			const prompt = settings.get('transcription.prompt');
			const temperature = String(settings.get('transcription.temperature'));

			switch (selectedService) {
				case 'OpenAI': {
					const { data, error } = await services.transcriptions.openai.transcribe(
						audioToTranscribe,
						{
							outputLanguage,
							prompt,
							temperature,
							apiKey: deviceConfig.get('apiKeys.openai'),
							modelName: settings.get('transcription.openai.model'),
							baseURL: deviceConfig.get('apiEndpoints.openai') || undefined,
						},
					);
					if (error) return openaiErrorToWhisperingErr(error);
					return Ok(data);
				}
				case 'Groq': {
					const { data, error } = await services.transcriptions.groq.transcribe(
						audioToTranscribe,
						{
							outputLanguage,
							prompt,
							temperature,
							apiKey: deviceConfig.get('apiKeys.groq'),
							modelName: settings.get('transcription.groq.model'),
							baseURL: deviceConfig.get('apiEndpoints.groq') || undefined,
						},
					);
					if (error) return groqErrorToWhisperingErr(error);
					return Ok(data);
				}
				case 'speaches':
					return await services.transcriptions.speaches.transcribe(
						audioToTranscribe,
						{
							outputLanguage,
							prompt,
							temperature,
							modelId: deviceConfig.get('transcription.speaches.modelId'),
							baseUrl: deviceConfig.get('transcription.speaches.baseUrl'),
						},
					);
				case 'ElevenLabs': {
					const { data, error } =
						await services.transcriptions.elevenlabs.transcribe(
							audioToTranscribe,
							{
								outputLanguage,
								prompt,
								temperature,
								apiKey: deviceConfig.get('apiKeys.elevenlabs'),
								modelName: settings.get('transcription.elevenlabs.model'),
								noVerbatim: settings.get('transcription.elevenlabs.noVerbatim'),
								diarize: settings.get('transcription.elevenlabs.diarize'),
								labelSpeakers: settings.get(
									'transcription.elevenlabs.labelSpeakers',
								),
								secondaryLanguage: settings.get(
									'transcription.elevenlabs.secondaryLanguage',
								),
								numbersFormat: settings.get(
									'transcription.elevenlabs.numbersFormat',
								),
							},
						);
					if (error) return elevenlabsErrorToWhisperingErr(error);
					return Ok(data);
				}
				case 'Deepgram': {
					const { data, error } =
						await services.transcriptions.deepgram.transcribe(
							audioToTranscribe,
							{
								outputLanguage,
								prompt,
								temperature,
								apiKey: deviceConfig.get('apiKeys.deepgram'),
								modelName: settings.get('transcription.deepgram.model'),
							},
						);
					if (error) return deepgramErrorToWhisperingErr(error);
					return Ok(data);
				}
				case 'Mistral': {
					const { data, error } =
						await services.transcriptions.mistral.transcribe(
							audioToTranscribe,
							{
								outputLanguage,
								prompt,
								temperature,
								apiKey: deviceConfig.get('apiKeys.mistral'),
								modelName: settings.get('transcription.mistral.model'),
							},
						);
					if (error) return mistralErrorToWhisperingErr(error);
					return Ok(data);
				}
				case 'whispercpp': {
					// Pure Rust audio conversion now handles most formats without FFmpeg
					// Only compressed formats (MP3, M4A) require FFmpeg, which will be
					// handled automatically as a fallback in the Rust conversion pipeline
					return await services.transcriptions.whispercpp.transcribe(
						audioToTranscribe,
						{
							outputLanguage,
							modelPath: deviceConfig.get('transcription.whispercpp.modelPath'),
							prompt,
						},
					);
				}
				case 'parakeet': {
					// Pure Rust audio conversion now handles most formats without FFmpeg
					// Only compressed formats (MP3, M4A) require FFmpeg, which will be
					// handled automatically as a fallback in the Rust conversion pipeline
					return await services.transcriptions.parakeet.transcribe(
						audioToTranscribe,
						{
							modelPath: deviceConfig.get('transcription.parakeet.modelPath'),
						},
					);
				}
				case 'moonshine': {
					// Moonshine uses ONNX Runtime with encoder-decoder architecture
					// Variant is extracted from modelPath (e.g., "moonshine-tiny-en" → "tiny")
					return await services.transcriptions.moonshine.transcribe(
						audioToTranscribe,
						{
							modelPath: deviceConfig.get('transcription.moonshine.modelPath'),
						},
					);
				}
				default:
					return WhisperingErr({
						title: '⚠️ No transcription service selected',
						description: 'Please select a transcription service in settings.',
					});
			}
		})();

	// Log transcription result
	const duration = Date.now() - startTime;
	if (transcriptionResult.error) {
		rpc.analytics.logEvent({
			type: 'transcription_failed',
			provider: selectedService,
			error_title: transcriptionResult.error.title,
			error_description: transcriptionResult.error.description,
		});
	} else {
		rpc.analytics.logEvent({
			type: 'transcription_completed',
			provider: selectedService,
			duration,
		});
	}

	if (transcriptionResult.error) return Err(transcriptionResult.error);
	return Ok({ kind: 'transcribed', text: transcriptionResult.data });
}
