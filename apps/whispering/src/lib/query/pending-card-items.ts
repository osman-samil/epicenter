/**
 * What the pending card (src-tauri/src/pending_card.rs) says about each
 * recording waiting for the user. The card only draws it: one short line per
 * recording, with the rest in its place under the mouse, so every text here
 * has to fit that line. They are in Turkish like the rest of the card.
 */

import type { SendFailure } from '$lib/result';
import type { Recording } from '$lib/workspace';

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

/** What is left of choices on the card that didn't work out */
export type Failure = {
	/** Why the last one didn't, if it was that */
	error?: string;
	/** An earlier try to send it failed */
	retry: boolean;
	/** An earlier try may have been charged for */
	mayCostAgain: boolean;
};

type Waiting = Extract<NonNullable<Recording['hold']>, { state: 'waiting' }>;

/**
 * Everything the user's answer rests on, to the last digit: why the recording
 * waits, the amounts before rounding, the settings they were measured with,
 * and where it would go now. An answer given on one basis doesn't hold for
 * another, even if the card reads the same.
 */
export function basisOf(hold: Waiting, provider: string): string {
	return JSON.stringify([hold.skipped, provider]);
}

/** The recordings to ask about, in the order given */
export function pendingItems(
	recordings: Recording[],
	{
		provider,
		mayCharge,
		isBusy,
		failureOf,
		now,
	}: {
		/** Where a recording would be sent now */
		provider: string;
		/** Whether that provider is one that can charge for it */
		mayCharge: boolean;
		/** Being sent or deleted: nothing to ask at the moment */
		isBusy: (recordingId: string) => boolean;
		failureOf: (recordingId: string) => Failure | undefined;
		now: Date;
	},
): PendingItem[] {
	return recordings.flatMap((recording) => {
		const { id, hold } = recording;
		if (hold?.state !== 'waiting' || isBusy(id)) return [];
		const failure =
			failureOf(id) ??
			(recording.transcriptionStatus === 'FAILED'
				? UNKNOWN_FAILURE
				: undefined);
		return [
			{
				recordingId: id,
				title: titleOf(recording.recordedAt, now),
				...lengthsOf(recording.duration, hold.skipped),
				reason: reasonOf(hold.skipped),
				sendHint: sendHintOf(failure, { provider, mayCharge }),
				retry: failure?.retry ?? false,
				basis: basisOf(hold, provider),
				...(failure?.error === undefined ? {} : { error: failure.error }),
			},
		];
	});
}

/** Tried before the app was restarted: why it failed is no longer known, nor
 * whether it was charged for */
export const UNKNOWN_FAILURE: Failure = {
	error: 'gönderilemedi',
	retry: true,
	mayCostAgain: true,
};

const SEND_FAILURES: Record<
	SendFailure | 'unknown',
	{ error: string; wentOut: boolean; mayHaveCost: boolean }
> = {
	'not-sent': { error: 'gönderilemedi', wentOut: false, mayHaveCost: false },
	'no-key': { error: 'API anahtarı', wentOut: false, mayHaveCost: false },
	key: { error: 'API anahtarı', wentOut: true, mayHaveCost: false },
	credits: { error: 'kredi yetersiz', wentOut: true, mayHaveCost: false },
	refused: { error: 'reddedildi', wentOut: true, mayHaveCost: false },
	busy: { error: 'servis yoğun', wentOut: true, mayHaveCost: false },
	unavailable: { error: 'servis arızası', wentOut: true, mayHaveCost: true },
	connection: { error: 'yanıt alınamadı', wentOut: true, mayHaveCost: true },
	unknown: { error: 'gönderilemedi', wentOut: true, mayHaveCost: true },
};

/**
 * What is left after a try to send failed. What an earlier one may have cost
 * stays: no later try undoes it.
 */
export function afterFailedSend(
	before: Failure | undefined,
	{
		sendFailure,
		mayCharge,
	}: {
		sendFailure?: SendFailure;
		/** Of the provider that was tried */
		mayCharge: boolean;
	},
): Failure {
	const { error, wentOut, mayHaveCost } =
		SEND_FAILURES[sendFailure ?? 'unknown'];
	return {
		error,
		retry: wentOut || (before?.retry ?? false),
		mayCostAgain: (mayHaveCost && mayCharge) || (before?.mayCostAgain ?? false),
	};
}

function sendHintOf(
	failure: Failure | undefined,
	{ provider, mayCharge }: { provider: string; mayCharge: boolean },
): string {
	if (failure?.mayCostAgain && mayCharge) return 'Çift ücret riski';
	return failure?.retry ? 'Yeniden dene' : `→ ${provider}`;
}

function titleOf(recordedAt: string, now: Date): string {
	const at = new Date(recordedAt);
	if (Number.isNaN(at.getTime())) return '?';
	return at.toDateString() === now.toDateString()
		? at.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
		: at.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}

function lengthsOf(
	duration: number | undefined,
	skipped: Waiting['skipped'],
): Pick<PendingItem, 'length' | 'sentLength'> {
	const { originalSeconds, sendSeconds } =
		skipped.reason === 'awaiting-confirmation'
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
