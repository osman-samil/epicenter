import { SvelteSet } from 'svelte/reactivity';
import { Err, Ok, type Result } from 'wellcrafted/result';
import {
	SUPPORTED_LANGUAGES,
	type SupportedLanguage,
} from '$lib/constants/languages';
import { TRANSCRIPTION } from '$lib/constants/transcription';
import { rpc } from '$lib/query';
import { defineMutation, queryClient } from '$lib/query/client';
import {
	WhisperingErr,
	type WhisperingError,
	WhisperingWarningErr,
} from '$lib/result';
import { services } from '$lib/services';
import { type AudioSource, loadAudio } from '$lib/services/blob-store/types';
import { desktopServices } from '$lib/services/desktop';
import { trimsSilence } from '$lib/services/desktop/recorder/ffmpeg';
import {
	isDamagedRecording,
	type SpeechStats,
} from '$lib/services/recorder/types';
import { deviceConfig } from '$lib/state/device-config.svelte';
import { recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { APP_CLOSING_NOTICE, isAppClosing } from './app-closing';
import { afterFailedSend, failedSendOf } from './failed-send';
import { notify } from './notify';
import { isBeingDeleted } from './recording-deletion';
import { holdRecording } from './recording-hold';
import { deepgramErrorToWhisperingErr } from './transcription-errors/deepgram';
import { elevenlabsErrorToWhisperingErr } from './transcription-errors/elevenlabs';
import { groqErrorToWhisperingErr } from './transcription-errors/groq';
import { mistralErrorToWhisperingErr } from './transcription-errors/mistral';
import { openaiErrorToWhisperingErr } from './transcription-errors/openai';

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
	  }
	/** The recording was deleted before its audio was sent */
	| { kind: 'skipped'; reason: 'recording-deleted' }
	/** Another transcription of this recording is already under way */
	| { kind: 'skipped'; reason: 'already-transcribing' }
	/** Asked from a notice, but the recording was sent since it appeared */
	| { kind: 'skipped'; reason: 'already-transcribed' }
	/** Meant for one provider only, but it would go to another by now */
	| { kind: 'skipped'; reason: 'provider-changed' }
	/** Silence was removed, but whether any audio is left couldn't be told */
	| { kind: 'skipped'; reason: 'trim-unverified' }
	/** Not sent without the user's OK (see `autoSendDecision`); the numbers
	 * say what would be sent */
	| ({
			kind: 'skipped';
			reason: 'awaiting-confirmation';
			/** Length of the recording, when known */
			originalSeconds?: number;
			/** Audio that would be sent after removing silence, when measured */
			sendSeconds?: number;
			/** The settings the numbers were measured with: an OK given for them
			 * doesn't carry over to others */
			settings: string;
			/** Where it would be sent */
			provider: string;
			/** Whether silence would be removed first */
			removesSilence: boolean;
	  } & AskReason);

/** Why a recording waits for the user's OK before it is sent */
export type AskReason =
	/** Speech in only this share of a recording of up to 15 minutes */
	| { why: 'little-speech'; speechShare: number }
	/** Longer than 15 minutes without enough speech heard only by the
	 * microphone (undefined: speech wasn't measured) */
	| { why: 'long-recording'; ownSpeechSeconds?: number }
	/** Its length isn't known, so it isn't taken for a short one */
	| { why: 'unknown-length' };

/** An ask reason without the decision it came with */
export function askReasonOf(reason: AskReason): AskReason {
	switch (reason.why) {
		case 'little-speech':
			return { why: 'little-speech', speechShare: reason.speechShare };
		case 'long-recording':
			return {
				why: 'long-recording',
				ownSpeechSeconds: reason.ownSpeechSeconds,
			};
		case 'unknown-length':
			return { why: 'unknown-length' };
	}
}

/**
 * When a recording goes out on its own. Thresholds to be tuned on real
 * recordings.
 */
export const AUTO_SEND = {
	/** Up to this length, a recording is sent unless speech was measured and
	 * found in less than `minSpeechShare` of it */
	longRecordingSeconds: 15 * 60,
	minSpeechShare: 0.05,
	/** A longer one is sent only with at least this much speech heard only by
	 * the microphone (the user, people in the room), not just played audio */
	minOwnSpeechSeconds: 120,
	/** If compression fails, the original (nothing removed) goes out on its
	 * own only up to this length, and only with enough measured speech */
	uncompressedMaxSeconds: 120,
} as const;

/**
 * A speech measurement that can be relied on: complete, something analysed,
 * and counts that make sense together; anything else is no measurement.
 */
export function usableSpeech(
	speech: SpeechStats | undefined,
): SpeechStats | undefined {
	if (!speech?.complete) return undefined;
	const {
		analyzedSeconds,
		speechSeconds,
		micSpeechSeconds,
		systemSpeechSeconds,
		micOnlySpeechSeconds,
	} = speech;
	const counts = [
		analyzedSeconds,
		speechSeconds,
		micSpeechSeconds,
		systemSpeechSeconds,
		micOnlySpeechSeconds,
	];
	if (!counts.every((n) => Number.isFinite(n) && n >= 0)) return undefined;
	// Window counts turned into seconds: equal up to rounding
	const slack = 1e-3;
	const consistent =
		analyzedSeconds > 0 &&
		speechSeconds <= analyzedSeconds + slack &&
		micSpeechSeconds <= speechSeconds + slack &&
		systemSpeechSeconds <= speechSeconds + slack &&
		micOnlySpeechSeconds <= micSpeechSeconds + slack &&
		// Speech anywhere is the system audio's plus the microphone's alone
		Math.abs(speechSeconds - (systemSpeechSeconds + micOnlySpeechSeconds)) <=
			slack;
	return consistent ? speech : undefined;
}

/** Share of the analysed audio with speech in it, when measured */
function speechShare(speech: SpeechStats | undefined): number | undefined {
	const measured = usableSpeech(speech);
	return measured && measured.speechSeconds / measured.analyzedSeconds;
}

/**
 * Whether a finished recording goes out for transcription on its own, or
 * waits for the user's OK. Only for the automatic send after recording; a
 * send the user asks for is never held.
 * - Length unknown: waits (not taken for a short one).
 * - Up to 15 minutes: sent, unless speech was measured and is under 5%.
 * - Longer: sent only with 2+ minutes of speech heard only by the
 *   microphone; without a measurement it waits.
 */
export function autoSendDecision({
	durationSeconds,
	speech,
}: {
	durationSeconds: number | undefined;
	speech: SpeechStats | undefined;
}): { send: true } | ({ send: false } & AskReason) {
	if (
		durationSeconds === undefined ||
		!Number.isFinite(durationSeconds) ||
		durationSeconds < 0
	) {
		return { send: false, why: 'unknown-length' };
	}
	const measured = usableSpeech(speech);
	if (durationSeconds <= AUTO_SEND.longRecordingSeconds) {
		const share = speechShare(measured);
		return share !== undefined && share < AUTO_SEND.minSpeechShare
			? { send: false, why: 'little-speech', speechShare: share }
			: { send: true };
	}
	if (
		measured &&
		measured.micOnlySpeechSeconds >= AUTO_SEND.minOwnSpeechSeconds
	) {
		return { send: true };
	}
	return {
		send: false,
		why: 'long-recording',
		ownSpeechSeconds: measured?.micOnlySpeechSeconds,
	};
}

/** `m:ss`, or `h:mm:ss` from an hour */
function formatDuration(seconds: number): string {
	const total = Math.max(0, Math.round(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = String(total % 60).padStart(2, '0');
	return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * Notification text for a skipped transcription, and what the user can do:
 * send the original audio as is (`as-is`), give the OK to send it the usual
 * way (`confirm`), or nothing.
 */
export function describeSkippedTranscription(skipped: SkippedTranscription): {
	title: string;
	description: string;
	retry: 'as-is' | 'confirm' | null;
} {
	switch (skipped.reason) {
		case 'empty-audio':
			return {
				title: '🔇 No audio left after trimming',
				description:
					'Nothing was left after removing silence, so nothing was sent for transcription.',
				retry: 'as-is',
			};
		case 'empty-source':
			return {
				title: '🔇 Recording is empty',
				description:
					'The recording holds no audio, so nothing was sent for transcription.',
				retry: null,
			};
		case 'compression-failed':
			return {
				title: '⚠️ Audio compression failed',
				description: `${skipped.message}. Without it, silence isn't removed, so this recording wasn't sent automatically.`,
				retry: 'as-is',
			};
		case 'damaged-recording':
			return {
				title: '⚠️ Recording incomplete',
				description: {
					some: `${skipped.message} What was saved wasn't sent automatically.`,
					none: `${skipped.message} No audio was saved, so nothing was sent.`,
					unreadable: `${skipped.message} We couldn't tell whether any audio was saved, so nothing was sent.`,
				}[skipped.savedAudio],
				retry: skipped.savedAudio === 'some' ? 'as-is' : null,
			};
		case 'recording-deleted':
			return {
				title: '🗑️ Recording deleted',
				description:
					'The recording was deleted before its audio was sent, so nothing was sent for transcription.',
				retry: null,
			};
		case 'trim-unverified':
			return {
				title: '⚠️ Trimmed audio not checked',
				description:
					"We couldn't tell whether any audio was left after removing silence, so nothing was sent.",
				retry: 'as-is',
			};
		case 'already-transcribing':
			return {
				title: '⏳ Already transcribing',
				description:
					'This recording is already being transcribed, so it was not sent a second time.',
				retry: null,
			};
		case 'already-transcribed':
			return {
				title: '✅ Already transcribed',
				description:
					"This recording was transcribed after this notice appeared, so it wasn't sent again. To send it again, use its button in Recordings.",
				retry: null,
			};
		case 'provider-changed':
			return {
				title: '↪️ Provider changed',
				description:
					'The transcription provider has changed since you agreed to send this recording, so nothing was sent.',
				retry: null,
			};
		case 'awaiting-confirmation': {
			const length =
				skipped.originalSeconds === undefined
					? 'This recording'
					: `This ${formatDuration(skipped.originalSeconds)} recording`;
			const why = {
				'little-speech':
					skipped.why === 'little-speech'
						? `has speech in only ${Math.round(skipped.speechShare * 100)}% of it`
						: '',
				'long-recording':
					skipped.why === 'long-recording'
						? skipped.ownSpeechSeconds === undefined
							? "is long and couldn't be checked for speech"
							: `is long and has ${formatDuration(skipped.ownSpeechSeconds)} of speech heard only by the microphone`
						: '',
				'unknown-length': 'is of unknown length',
			}[skipped.why];
			const trimmed = skipped.removesSilence ? ' after removing silence' : '';
			const send =
				skipped.sendSeconds === undefined
					? ` It would be sent to ${skipped.provider}${trimmed}.`
					: ` ${formatDuration(skipped.sendSeconds)} would be sent to ${skipped.provider}${trimmed}.`;
			return {
				title: '✋ Waiting for your OK',
				description: `${length} ${why}, so it wasn't sent automatically.${send}`,
				retry: 'confirm',
			};
		}
	}
}

/**
 * Bytes at the start of a WAV file searched for its `fmt ` and `data` chunk
 * headers. A WAV file with no audio frames ends within them, so a longer
 * file is never an empty one.
 */
const WAV_HEADER_SCAN_BYTES = 512;

/**
 * Complete audio frames actually present after a WAV file's data chunk
 * header, whatever the header claims (a file that wasn't closed properly may
 * claim more or less); a trailing partial frame doesn't count. Null when the
 * blob isn't a WAV file with a valid `fmt ` chunk followed by a `data` chunk
 * in its first `WAV_HEADER_SCAN_BYTES`.
 */
export async function wavAudioOnDisk(
	blob: Blob,
): Promise<{ frames: number; seconds: number } | null> {
	const header = new DataView(
		await blob.slice(0, WAV_HEADER_SCAN_BYTES).arrayBuffer(),
	);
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
	const header = new DataView(
		await blob.slice(0, WAV_HEADER_SCAN_BYTES).arrayBuffer(),
	);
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

/** What the native recorder's WAV header takes up, and the largest size a
 * WAV file can give in it */
const RECORDER_WAV_HEADER_BYTES = 44;
const MAX_WAV_SIZE = 0xffffffff;

/**
 * A native recording whose file wasn't closed properly, as a copy whose
 * header gives the length of the audio that is there (its complete frames).
 * The recorder brings its header up to date only now and then, and a reader
 * stops where it says. The audio is returned as it is if its header is right
 * already, or isn't the one the recorder writes (44 bytes, 16-bit PCM).
 */
export async function withTrueWavLength(wav: Blob): Promise<Blob> {
	if (wav.size < RECORDER_WAV_HEADER_BYTES) return wav;
	const header = new DataView(
		await wav.slice(0, RECORDER_WAV_HEADER_BYTES).arrayBuffer(),
	);
	const hasTag = (offset: number, tag: string) =>
		[...tag].every(
			(char, i) => header.getUint8(offset + i) === char.charCodeAt(0),
		);
	const channels = header.getUint16(22, true);
	const sampleRate = header.getUint32(24, true);
	const frameBytes = header.getUint16(32, true);
	const isRecorders =
		hasTag(0, 'RIFF') &&
		hasTag(8, 'WAVE') &&
		hasTag(12, 'fmt ') &&
		header.getUint32(16, true) === 16 &&
		header.getUint16(20, true) === 1 &&
		channels > 0 &&
		sampleRate > 0 &&
		header.getUint32(28, true) === sampleRate * frameBytes &&
		frameBytes === channels * 2 &&
		header.getUint16(34, true) === 16 &&
		hasTag(36, 'data');
	if (!isRecorders) return wav;

	const held = wav.size - RECORDER_WAV_HEADER_BYTES;
	const dataBytes = held - (held % frameBytes);
	const riffBytes = dataBytes + RECORDER_WAV_HEADER_BYTES - 8;
	if (riffBytes > MAX_WAV_SIZE) return wav;
	if (
		header.getUint32(4, true) === riffBytes &&
		header.getUint32(40, true) === dataBytes &&
		held === dataBytes
	) {
		return wav;
	}
	header.setUint32(4, riffBytes, true);
	header.setUint32(40, dataBytes, true);
	const audio = wav.slice(
		RECORDER_WAV_HEADER_BYTES,
		RECORDER_WAV_HEADER_BYTES + dataBytes,
	);
	return new Blob([header, audio], { type: wav.type });
}

/**
 * Whether audio holds nothing to send: no bytes, or a WAV file with no
 * frames (only a file this short can be one, so a longer one isn't checked).
 */
async function isEmptySource(audio: Blob): Promise<boolean> {
	return (
		audio.size === 0 ||
		(audio.size <= WAV_HEADER_SCAN_BYTES && (await isEmptyWav(audio)))
	);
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

/**
 * Recordings whose audio is being transcribed right now, by any path
 * (automatic after recording, a row's button, bulk, "Transcribe anyway"). A
 * recording is sent by one of them at a time, so a meeting isn't billed twice.
 * Kept in memory only: a status left at TRANSCRIBING by a crash doesn't block
 * a retry.
 */
const inFlight = new SvelteSet<string>();

/** Holds `'bulk'` while a bulk transcription runs (kept apart from recording
 * IDs): only one runs at a time, so a second click can't resend recordings
 * the first one has already finished and released */
const bulk = new SvelteSet<'bulk'>();

/** Saved recordings' successful transcriptions in this session, counted
 * when the provider answers (paid for even if the transcript isn't stored).
 * Memory is enough: a notice's button lives no longer. */
const sent = new Map<string, number>();

export const transcriptionInFlight = {
	/** Reactive: components re-render when the recording is claimed or released */
	has(recordingId: string): boolean {
		return inFlight.has(recordingId);
	},
	/** Takes the recording for one transcription; false if another holds it */
	claim(recordingId: string): boolean {
		if (inFlight.has(recordingId)) return false;
		inFlight.add(recordingId);
		return true;
	},
	/** Only the holder that claimed the recording releases it */
	release(recordingId: string): void {
		inFlight.delete(recordingId);
	},
	/** Whether anything is being transcribed */
	any(): boolean {
		return inFlight.size > 0 || bulk.size > 0;
	},
	/** Reactive: whether a bulk transcription is running */
	batchRunning(): boolean {
		return bulk.has('bulk');
	},
	/** How many times a saved recording's audio has been transcribed in this
	 * session: a notice's button remembers it, so it doesn't resend a
	 * recording sent since the notice appeared */
	sentCount(recordingId: string): number {
		return sent.get(recordingId) ?? 0;
	},
};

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
		mutationFn: async ({
			recordingId,
			useOriginalAudio = false,
			onlyTo,
			approved,
			unlessTranscribedSince,
		}: {
			recordingId: string;
			/** Send the recording as is: no silence removal, no compression */
			useOriginalAudio?: boolean;
			/** The provider the user agreed to: not sent if it would go to
			 * another by the time it is sent */
			onlyTo?: string;
			/** The user's OK to a recording that waited for it */
			approved?: { settings: string; ask: AskReason };
			/** Asked from a notice: its `sentCount` when it appeared. Not sent
			 * if the recording has been transcribed since. */
			unlessTranscribedSince?: number;
		}): Promise<Result<TranscriptionOutcome, WhisperingError>> => {
			if (isAppClosing()) {
				return WhisperingWarningErr({
					...APP_CLOSING_NOTICE,
					sendFailure: 'not-sent',
				});
			}
			if (!transcriptionInFlight.claim(recordingId)) {
				return Ok({ kind: 'skipped', reason: 'already-transcribing' });
			}
			try {
				if (
					unlessTranscribedSince !== undefined &&
					transcriptionInFlight.sentCount(recordingId) > unlessTranscribedSince
				) {
					return Ok({ kind: 'skipped', reason: 'already-transcribed' });
				}
				return await transcribeAndUpdateRecording(recordingId, {
					useOriginalAudio,
					onlyTo,
					approved,
				});
			} finally {
				transcriptionInFlight.release(recordingId);
			}
		},
	}),

	transcribeRecordings: defineMutation({
		mutationKey: transcriptionKeys.isTranscribing,
		mutationFn: async (recordingIds: string[]) => {
			if (isAppClosing()) return WhisperingWarningErr(APP_CLOSING_NOTICE);
			if (bulk.has('bulk')) {
				return WhisperingWarningErr({
					title: '⏳ Already transcribing recordings',
					description: 'Wait for the current bulk transcription to finish.',
				});
			}
			bulk.add('bulk');
			try {
				return Ok(await transcribeInTurn(recordingIds));
			} finally {
				bulk.delete('bulk');
			}
		},
	}),
};

/** A bulk transcription's work: the recordings one at a time (only one
 * recording's audio is in memory, and paid requests go out in order) */
async function transcribeInTurn(recordingIds: string[]) {
	const transcribed: string[] = [];
	const skipped: { recordingId: string; skipped: SkippedTranscription }[] = [];
	const failed: { recordingId: string; error: unknown }[] = [];
	// Every queued recording is taken up front, so one sent elsewhere
	// while it waits here isn't sent again when its turn comes. Only the
	// ones this batch took and still holds are released by it.
	const held = new Set<string>();
	try {
		for (const recordingId of new Set(recordingIds)) {
			if (transcriptionInFlight.claim(recordingId)) held.add(recordingId);
			else {
				skipped.push({
					recordingId,
					skipped: { kind: 'skipped', reason: 'already-transcribing' },
				});
			}
		}
		for (const recordingId of [...held]) {
			// One recording's unexpected error doesn't stop the rest
			try {
				const { data: outcome, error } =
					await transcribeAndUpdateRecording(recordingId);
				if (error) failed.push({ recordingId, error });
				else if (outcome.kind === 'skipped') {
					skipped.push({ recordingId, skipped: outcome });
				} else transcribed.push(recordingId);
			} catch (error) {
				failed.push({ recordingId, error });
			} finally {
				held.delete(recordingId);
				transcriptionInFlight.release(recordingId);
			}
		}
	} finally {
		for (const recordingId of held) {
			transcriptionInFlight.release(recordingId);
		}
	}
	return { transcribed, skipped, failed };
}

/**
 * Transcribes a saved recording and writes the result to it: the transcript
 * and DONE, or FAILED on an error, with what is left of the try (see
 * failed-send.ts). When nothing was sent, also because its audio couldn't be
 * read, the transcript and status it had are kept, and it waits for the user
 * if that is why (see recording-hold.ts). The recording is read when its turn comes, so one
 * deleted meanwhile isn't sent; the caller must hold it in
 * `transcriptionInFlight`.
 */
async function transcribeAndUpdateRecording(
	recordingId: string,
	{
		useOriginalAudio = false,
		onlyTo,
		approved,
	}: {
		useOriginalAudio?: boolean;
		onlyTo?: string;
		approved?: { settings: string; ask: AskReason };
	} = {},
): Promise<Result<TranscriptionOutcome, WhisperingError>> {
	// Gone, or being deleted (its row goes once its audio is deleted): not
	// wanted any more, so not even read
	const isWanted = () =>
		!isBeingDeleted(recordingId) && recordings.get(recordingId) !== undefined;
	if (!isWanted()) return Ok({ kind: 'skipped', reason: 'recording-deleted' });

	const { data: audio, error: getAudioError } =
		await savedRecordingAudio(recordingId);
	if (getAudioError) return Err(getAudioError);

	// Read now (loading the audio took a while), to restore it if nothing
	// gets sent
	const current = recordings.get(recordingId);
	if (!current || !isWanted()) {
		return Ok({ kind: 'skipped', reason: 'recording-deleted' });
	}
	const previousStatus = current.transcriptionStatus;
	const failedBefore = failedSendOf(current);
	const markFailed = (
		error: Pick<WhisperingError, 'sendFailure' | 'mayHaveCharged'>,
	) =>
		recordings.update(recordingId, {
			transcriptionStatus: 'FAILED',
			failedSend: afterFailedSend(failedBefore, error),
		});
	const marked = recordings.update(recordingId, {
		transcriptionStatus: 'TRANSCRIBING',
	});
	if (marked.status === 'not_found') {
		return Ok({ kind: 'skipped', reason: 'recording-deleted' });
	}
	if (marked.status !== 'updated') {
		return WhisperingErr({
			title: '⚠️ Recording could not be updated',
			sendFailure: 'not-sent',
			description:
				'The recording could not be marked as transcribing, so it was not sent.',
			action: { type: 'more-details', error: marked },
		});
	}

	let result: Result<TranscriptionOutcome, WhisperingError>;
	try {
		result = await transcribeBlob(audio, {
			useOriginalAudio,
			onlyTo,
			durationSeconds: current.duration,
			stillWanted: isWanted,
			speech: current.speech,
			approved,
			isDamaged: isDamagedRecording(current.quality),
		});
	} catch (error) {
		// Not left looking like it is still transcribing
		markFailed({});
		throw error;
	}
	const { data: outcome, error: transcribeError } = result;
	if (transcribeError) {
		// Its audio may be gone: not marked as one that can be sent again, nor
		// as one that failed, which would count as having been sent
		if (transcribeError.sendFailure === 'unreadable') {
			recordings.update(recordingId, { transcriptionStatus: previousStatus });
		} else {
			markFailed(transcribeError);
		}
		return Err(transcribeError);
	}

	if (outcome.kind === 'skipped') {
		// Nothing was sent: keep the transcript and status it had
		recordings.update(recordingId, { transcriptionStatus: previousStatus });
		holdRecording(recordingId, outcome);
		return Ok(outcome);
	}

	// Paid for from here, whether or not the transcript can be stored
	sent.set(recordingId, transcriptionInFlight.sentCount(recordingId) + 1);
	const stored = recordings.update(recordingId, {
		transcript: outcome.text,
		transcriptionStatus: 'DONE',
		hold: undefined,
		failedSend: undefined,
	});
	if (stored.status !== 'updated') {
		// Paid for but not kept: the text stays reachable from the error
		return WhisperingErr({
			title: '⚠️ Transcript not saved',
			description:
				stored.status === 'not_found'
					? 'The recording was deleted while it was being transcribed, so its transcript was not saved.'
					: 'The transcript could not be saved to the recording.',
			action: {
				type: 'more-details',
				error: {
					recordingId,
					transcript: outcome.text,
					update: stored,
				} satisfies UnstoredTranscript,
			},
		});
	}
	return Ok(outcome);
}

/**
 * The transcript in the error of a recording that was transcribed (and paid
 * for) but couldn't keep it; undefined for any other error
 */
export function unstoredTranscript(error: unknown): string | undefined {
	const { action } = error as Partial<WhisperingError>;
	if (action?.type !== 'more-details') return undefined;
	const details = action.error as Partial<UnstoredTranscript> | undefined;
	return details?.update && typeof details.transcript === 'string'
		? details.transcript
		: undefined;
}

type UnstoredTranscript = {
	recordingId: string;
	transcript: string;
	/** Why the recording didn't take it */
	update: unknown;
};

/**
 * A saved recording's audio: its file when it has one, so FFmpeg reads it
 * where it is and it is read into memory (that very file) only to send the
 * original; otherwise read from the store (web, or audio not yet moved out
 * of IndexedDB). A failed look for the file still tries the store, as
 * reading does; if that fails too, both errors are kept.
 */
async function savedRecordingAudio(
	recordingId: string,
): Promise<Result<AudioSource, WhisperingError>> {
	const { data: file, error: locateError } =
		await services.blobs.audio.locate(recordingId);
	if (file) {
		return Ok({
			...file,
			load: () => desktopServices.fs.pathToBlob(file.path),
		});
	}
	const { data: blob, error: getBlobError } =
		await services.blobs.audio.getBlob(recordingId);
	if (getBlobError) {
		return WhisperingErr({
			title: '⚠️ Failed to fetch audio',
			sendFailure: 'unreadable',
			description: `Unable to load audio for recording: ${getBlobError.message}`,
			...(locateError
				? {
						action: {
							type: 'more-details',
							error: { locateError, getBlobError },
						},
					}
				: {}),
		});
	}
	return Ok(blob);
}

/**
 * Transcribe audio directly without any database operations.
 * Use this when you need parallel execution and will handle DB updates separately.
 *
 * Audio still in a file is compressed where it is and read into memory only
 * when its original is sent (or, for a file small enough to be an empty
 * WAV, to check that), and then only once.
 *
 * With `useOriginalAudio`, the audio is sent as is (no silence removal, no
 * compression), e.g. when the user asks to send a recording that silence
 * removal emptied. `durationSeconds`, when known, decides whether a failed
 * compression may fall back to sending the original on its own.
 * `sourcePath`, the file a blob was read from, lets FFmpeg read it directly
 * instead of a temporary copy. `stillWanted` is asked right before the paid
 * request (compression or reading can take a while): false skips it as
 * `recording-deleted`.
 */
export async function transcribeBlob(
	audio: AudioSource,
	{
		useOriginalAudio = false,
		onlyTo,
		durationSeconds,
		sourcePath,
		stillWanted,
		speech,
		ask,
		approved,
		isDamaged = false,
	}: {
		useOriginalAudio?: boolean;
		/** The provider the user agreed to, if to one only */
		onlyTo?: string;
		durationSeconds?: number;
		sourcePath?: string;
		stillWanted?: () => boolean;
		/** What the speech detector found; decides whether a failed
		 * compression may fall back to the original on its own */
		speech?: SpeechStats;
		/** Ask before sending: compress, then return what would be sent
		 * instead of sending it */
		ask?: AskReason;
		/** The user's OK to a recording that was waiting: it holds for the
		 * settings it was given for; with others it is asked again */
		approved?: { settings: string; ask: AskReason };
		/** A native recording that wasn't closed properly: its header is put
		 * right in what is sent or compressed (the file stays as it is) */
		isDamaged?: boolean;
	} = {},
): Promise<Result<TranscriptionOutcome, WhisperingError>> {
	const selectedService = settings.get('transcription.service');
	// Checked against the very value the audio is sent by: the setting may
	// have changed while a saved recording's audio was looked up
	if (onlyTo !== undefined && onlyTo !== selectedService) {
		return Ok({ kind: 'skipped', reason: 'provider-changed' });
	}
	const compressing =
		!useOriginalAudio && settings.get('transcription.compressionEnabled');
	const compressionOptions = settings.get('transcription.compressionOptions');
	// What decides what goes out and where: the provider and how the audio
	// is compressed
	const sendSettings = JSON.stringify([
		selectedService,
		compressing ? compressionOptions.trim() : null,
	]);
	const mustAsk =
		ask ??
		(approved && approved.settings !== sendSettings ? approved.ask : undefined);

	// Log transcription request
	const startTime = Date.now();
	rpc.analytics.logEvent({
		type: 'transcription_requested',
		provider: selectedService,
	});

	// Where the audio is on disk, if it is: FFmpeg reads it there
	const filePath = audio instanceof Blob ? sourcePath : audio.path;
	// The audio's bytes, read at most once
	let loaded = audio instanceof Blob ? audio : undefined;
	const readAudio = async (): Promise<Result<Blob, WhisperingError>> => {
		if (loaded) return Ok(loaded);
		const { data, error } = await loadAudio(audio);
		if (error) {
			// The file stays where it is
			return WhisperingErr({
				title: '❌ Recording could not be read',
				sendFailure: 'unreadable',
				description: filePath
					? `It is saved at ${filePath}, but couldn't be loaded for transcription.`
					: "It couldn't be loaded for transcription.",
				action: { type: 'more-details', error },
			});
		}
		loaded = data;
		return Ok(data);
	};

	// A recording stopped before any audio was written: nothing to send,
	// with or without compression. Only a file this short can be an empty
	// WAV, so a longer one isn't read to check.
	if (audio.size === 0) {
		return Ok({ kind: 'skipped', reason: 'empty-source' });
	}
	if (audio.size <= WAV_HEADER_SCAN_BYTES) {
		const { data: bytes, error: readError } = await readAudio();
		if (readError) return Err(readError);
		if (await isEmptySource(bytes)) {
			return Ok({ kind: 'skipped', reason: 'empty-source' });
		}
	}

	// Compressed audio when compression is on and worked; otherwise the
	// original is sent, read only once it is about to go
	let compressedAudio: Blob | undefined;
	// Length of what would be sent, when known
	let sendSeconds = durationSeconds;
	if (compressing) {
		let source: Blob | { path: string } =
			audio instanceof Blob
				? sourcePath !== undefined
					? { path: sourcePath }
					: audio
				: { path: audio.path };
		if (isDamaged) {
			// From its file, FFmpeg would stop where the header says
			const { data: original, error: readError } = await readAudio();
			if (readError) return Err(readError);
			const mended = await withTrueWavLength(original);
			if (mended !== original) source = mended;
		}
		// A stored legacy preset was upgraded once at startup
		// (migrate-compression-settings)
		const { data: compressed, error: compressionError } =
			await desktopServices.ffmpeg.compressAudioBlob(
				source,
				compressionOptions,
			);

		// Whether these options remove silence: only then does audio that came
		// out empty mean the recording was silent
		const trimming = trimsSilence(compressionOptions);
		// Nothing out of a recording that has audio, without removing any
		// silence, is a broken compression, not a silent recording
		const failure = compressionError
			? compressionError.message
			: compressed.audio.kind === 'none' && !trimming
				? 'Compression produced no audio'
				: undefined;

		if (failure !== undefined) {
			rpc.analytics.logEvent({
				type: 'compression_failed',
				provider: selectedService,
				error_message: failure,
			});
			// The original has no silence removed: it goes out on its own only
			// if known to be short and measured to hold enough speech; anything
			// else (longer, unknown length, no usable measurement) waits
			const isKnownShort =
				durationSeconds !== undefined &&
				Number.isFinite(durationSeconds) &&
				durationSeconds >= 0 &&
				durationSeconds <= AUTO_SEND.uncompressedMaxSeconds;
			const share = speechShare(speech);
			const hasSpeech =
				share !== undefined && share >= AUTO_SEND.minSpeechShare;
			if (!isKnownShort || !hasSpeech) {
				return Ok({
					kind: 'skipped',
					reason: 'compression-failed',
					message: failure,
				});
			}
			notify.warning({
				title: 'Audio compression failed',
				description: `${failure}. Using original audio for transcription.`,
			});
		} else if (compressed?.audio.kind === 'none') {
			// Silence removal left no audio at all: the recording was silent,
			// so skip the request instead of paying for or failing on empty audio
			return Ok({ kind: 'skipped', reason: 'empty-audio' });
		} else if (compressed?.audio.kind === 'unknown' && trimming) {
			// Maybe nothing but silence was there: not sent without asking
			return Ok({ kind: 'skipped', reason: 'trim-unverified' });
		} else if (compressed) {
			// Use compressed blob and notify user of success
			const compressedBlob = compressed.blob;
			compressedAudio = compressedBlob;
			sendSeconds =
				compressed.audio.kind === 'some' ? compressed.audio.seconds : undefined;
			const compressionRatio = Math.round(
				(1 - compressedBlob.size / audio.size) * 100,
			);
			notify.info({
				title: 'Audio compressed',
				description: `Reduced file size by ${compressionRatio}%`,
			});
			rpc.analytics.logEvent({
				type: 'compression_completed',
				provider: selectedService,
				original_size: audio.size,
				compressed_size: compressedBlob.size,
				compression_ratio: compressionRatio,
			});
		}
	}

	if (mustAsk) {
		return Ok({
			kind: 'skipped',
			reason: 'awaiting-confirmation',
			...mustAsk,
			originalSeconds: durationSeconds,
			sendSeconds,
			settings: sendSettings,
			provider: selectedService,
			removesSilence:
				compressing &&
				trimsSilence(compressionOptions) &&
				compressedAudio !== undefined,
		});
	}

	let audioToTranscribe: Blob;
	if (compressedAudio) {
		audioToTranscribe = compressedAudio;
	} else {
		const { data: original, error: readError } = await readAudio();
		if (readError) return Err(readError);
		// The file may have changed since its size was taken: what was read is
		// what would be paid for
		if (original.size !== audio.size && (await isEmptySource(original))) {
			return Ok({ kind: 'skipped', reason: 'empty-source' });
		}
		audioToTranscribe = isDamaged
			? await withTrueWavLength(original)
			: original;
	}

	if (stillWanted && !stillWanted()) {
		return Ok({ kind: 'skipped', reason: 'recording-deleted' });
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
						sendFailure: 'not-sent',
						description: 'Please select a transcription service in settings.',
					});
			}
		})().catch((cause) =>
			// Nothing a provider should do
			WhisperingErr({
				title: '❌ Failed to transcribe recording',
				description: 'Your recording could not be transcribed.',
				action: { type: 'more-details', error: cause },
			}),
		);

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

	if (transcriptionResult.error) {
		const isCloud = TRANSCRIPTION[selectedService].location === 'cloud';
		return Err({
			...transcriptionResult.error,
			// One of the user's own never charges, however it failed
			...(isCloud ? {} : { mayHaveCharged: false }),
		});
	}
	return Ok({ kind: 'transcribed', text: transcriptionResult.data });
}
