/**
 * What the pending card (src-tauri/src/pending_card.rs) says about each
 * recording waiting for the user or not sent. The card only draws it: one short line per
 * recording, with the rest in its place under the mouse, so every text here
 * has to fit that line. They are in Turkish like the rest of the card.
 */

import type { Recording } from '$lib/workspace';
import { type FailedSend, failedSendOf } from './failed-send';

/** Must match `PendingRecording` in src-tauri/src/pending_card.rs */
export type PendingItem = {
	recordingId: string;
	/** When it was made: the time, or the day when that isn't today */
	title: string;
	/** In whole minutes, without the unit, like `sentLength` */
	length: string;
	/** How much of it goes out, where that reads differently */
	sentLength?: string;
	/** Why it waits: under the mouse */
	reason: string;
	/** What sending does: with the mouse on that button */
	sendHint: string;
	/** Sending is a second try */
	retry: boolean;
	/** See `basisOf` */
	basis: string;
	/** Why what was last chosen for it didn't work out: in place of `reason` */
	error?: string;
};

type Waiting = Extract<NonNullable<Recording['hold']>, { state: 'waiting' }>;

/**
 * What the card asks about a recording, if anything: one that waits for an
 * answer, or one whose audio is there but whose send failed.
 */
type Asked =
	| { skipped: Waiting['skipped']; failed: FailedSend | undefined }
	| { skipped: undefined; failed: FailedSend };

export function askedAbout(recording: Recording): Asked | undefined {
	const { hold, failedSend, transcriptionStatus, transcript } = recording;
	// Being sent, so answered already; one the app closed on is asked about
	// once it is marked as such (see interrupted-sends.ts)
	if (transcriptionStatus === 'TRANSCRIBING') return undefined;
	if (hold?.state === 'waiting') {
		return { skipped: hold.skipped, failed: failedSendOf(recording) };
	}
	// One that failed before how it did was kept isn't brought up unasked
	if (hold || !failedSend || transcriptionStatus !== 'FAILED' || transcript) {
		return undefined;
	}
	return { skipped: undefined, failed: failedSend };
}

/**
 * Everything the user's answer rests on, to the last digit: why the recording
 * waits, the amounts before rounding, the settings they were measured with,
 * where it would go now, and whether it may be paid for again. An answer
 * given on one basis doesn't hold for another, even if the card reads the
 * same. Undefined when nothing is asked.
 */
export function basisOf(
	recording: Recording,
	provider: string,
): string | undefined {
	const asked = askedAbout(recording);
	if (!asked) return undefined;
	return JSON.stringify([
		asked.skipped ?? 'failed',
		provider,
		asked.failed?.mayHaveCharged ?? false,
	]);
}

/** The recordings to ask about, in the order given */
export function pendingItems(
	recordings: Recording[],
	{
		provider,
		mayCharge,
		isBusy,
		noteOf,
		now,
	}: {
		/** Where a recording would be sent now */
		provider: string;
		/** Whether that provider is one that can charge for it */
		mayCharge: boolean;
		/** Being sent or deleted: nothing to ask at the moment */
		isBusy: (recordingId: string) => boolean;
		/** Why what was last chosen on the card didn't work out, where the
		 * recording itself doesn't say */
		noteOf: (recordingId: string) => string | undefined;
		now: Date;
	},
): PendingItem[] {
	return recordings.flatMap((recording) => {
		const { id } = recording;
		const asked = askedAbout(recording);
		const basis = basisOf(recording, provider);
		if (!asked || basis === undefined || isBusy(id)) return [];
		const { skipped, failed } = asked;
		// Why the last send failed, unless something else was asked since
		const failure =
			failed && recording.transcriptionStatus === 'FAILED'
				? FAILURE_TEXTS[failed.kind]
				: undefined;
		const error = noteOf(id) ?? failure;
		const retry = !skipped || (failed?.wentOut ?? false);
		return [
			{
				recordingId: id,
				title: titleOf(recording.recordedAt, now),
				...lengthsOf(recording.duration, skipped),
				reason: skipped ? reasonOf(skipped) : FAILURE_TEXTS[failed.kind],
				sendHint:
					failed?.mayHaveCharged && mayCharge
						? 'Çift ücret riski'
						: retry
							? 'Yeniden dene'
							: `→ ${provider}`,
				retry,
				basis,
				...(error === undefined ? {} : { error }),
			},
		];
	});
}

const FAILURE_TEXTS: Record<FailedSend['kind'], string> = {
	'not-sent': 'gönderilemedi',
	unreadable: 'ses okunamadı',
	'no-key': 'API anahtarı',
	key: 'API anahtarı',
	credits: 'kredi yetersiz',
	refused: 'reddedildi',
	busy: 'servis yoğun',
	unavailable: 'servis arızası',
	connection: 'yanıt alınamadı',
	interrupted: 'yarım kaldı',
	unknown: 'gönderilemedi',
};

function titleOf(recordedAt: string, now: Date): string {
	const at = new Date(recordedAt);
	if (Number.isNaN(at.getTime())) return '?';
	return at.toDateString() === now.toDateString()
		? at.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
		: at.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}

function lengthsOf(
	duration: number | undefined,
	skipped: Waiting['skipped'] | undefined,
): Pick<PendingItem, 'length' | 'sentLength'> {
	const { originalSeconds, sendSeconds } =
		skipped?.reason === 'awaiting-confirmation'
			? skipped
			: { originalSeconds: undefined, sendSeconds: undefined };
	const seconds = duration ?? originalSeconds;
	const length = seconds === undefined ? '?' : inMinutes(seconds);
	if (sendSeconds === undefined) return { length };
	const sentLength = inMinutes(sendSeconds);
	return sentLength === length ? { length } : { length, sentLength };
}

function reasonOf(skipped: Waiting['skipped']): string {
	switch (skipped.reason) {
		case 'compression-failed':
			return 'sıkıştırılamadı';
		case 'trim-unverified':
			return 'kırpma şüpheli';
		case 'damaged-recording':
			return 'kayıt eksik';
		case 'awaiting-confirmation':
			switch (skipped.why) {
				case 'long-recording':
					// Speech while the computer played nothing, so not all there
					// was on the microphone
					if (skipped.ownSpeechSeconds === undefined) return 'ölçülemedi';
					return `yalnız mik. ${
						skipped.ownSpeechSeconds === 0
							? '0'
							: inMinutes(skipped.ownSpeechSeconds)
					}`;
				case 'little-speech':
					return formatShare(skipped.speechShare);
				case 'unknown-length':
					return 'süre belirsiz';
			}
	}
}

function formatShare(share: number): string {
	if (share === 0) return 'konuşma yok';
	const percent = Math.round(share * 100);
	return percent < 1 ? 'konuşma <%1' : `konuşma %${percent}`;
}

/** Whole minutes, past an hour too */
function inMinutes(seconds: number): string {
	return seconds < 60 ? '<1' : String(Math.round(seconds / 60));
}
