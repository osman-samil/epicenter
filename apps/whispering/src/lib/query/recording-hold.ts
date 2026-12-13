/**
 * Recordings that wait for the user instead of being sent on their own.
 *
 * Why one waits is kept on its row (`hold`), not only in the notice about it,
 * so the question outlives the notice and the app being closed. It goes once
 * the recording is transcribed; "don't send" replaces it for good.
 */

import { type Recording, recordings } from '$lib/state/recordings.svelte';
import { failedSendOf } from './failed-send';
import type { SkippedTranscription } from './transcription';

/** The outcomes that leave a recording waiting for the user */
export type HeldTranscription =
	| Extract<
			SkippedTranscription,
			{
				reason:
					| 'awaiting-confirmation'
					| 'compression-failed'
					| 'trim-unverified';
			}
	  >
	| (Extract<SkippedTranscription, { reason: 'damaged-recording' }> & {
			savedAudio: 'some';
	  });

/**
 * Whether a recording that wasn't sent automatically waits for the user:
 * its notice then stays until dismissed and, on Windows, opens the
 * recording when clicked. Not after trimming left no audio: an accidental
 * press would leave a notice behind.
 */
export function holdsForUser(
	skipped: SkippedTranscription,
): skipped is HeldTranscription {
	switch (skipped.reason) {
		case 'awaiting-confirmation':
		case 'compression-failed':
		case 'trim-unverified':
			return true;
		case 'damaged-recording':
			return skipped.savedAudio === 'some';
		default:
			return false;
	}
}

/** The hold an outcome puts on its recording, if it leaves it waiting */
export function heldAs(skipped: SkippedTranscription): Recording['hold'] {
	if (!holdsForUser(skipped)) return undefined;
	if (skipped.reason !== 'awaiting-confirmation') {
		return { state: 'waiting', skipped };
	}
	// An amount that isn't one is unknown; stored, it would void the hold
	const known = (amount: number | undefined) =>
		amount !== undefined && Number.isFinite(amount) && amount >= 0
			? amount
			: undefined;
	return {
		state: 'waiting',
		skipped: {
			...skipped,
			originalSeconds: known(skipped.originalSeconds),
			sendSeconds: known(skipped.sendSeconds),
			...(skipped.why === 'long-recording'
				? {
						why: skipped.why,
						ownSpeechSeconds: known(skipped.ownSpeechSeconds),
					}
				: {}),
		},
	};
}

/**
 * The user chose not to send a recording that waits: it isn't asked about
 * again, and retention counts it like any other. Returns whether that could
 * be kept.
 */
export function declineRecording(recordingId: string): boolean {
	const result = recordings.update(recordingId, {
		hold: { state: 'declined' },
	});
	return result.status === 'updated' && result.row.hold?.state === 'declined';
}

/**
 * Leaves a recording waiting for the user after an attempt that sent
 * nothing. Not one that has its transcript, nor one the user chose not to
 * send: trying it again by hand doesn't bring the question back. Returns
 * whether it waits.
 */
export function holdRecording(
	recordingId: string,
	skipped: SkippedTranscription,
): boolean {
	const hold = heldAs(skipped);
	const recording = recordings.get(recordingId);
	if (!hold || !recording) return false;
	if (recording.transcriptionStatus === 'DONE' || recording.transcript) {
		return false;
	}
	if (recording.hold?.state === 'declined') return false;

	const result = recordings.update(recordingId, {
		hold,
		// Asked about now, which is no failure; what earlier ones left stays
		...(recording.transcriptionStatus === 'FAILED'
			? {
					transcriptionStatus: 'UNPROCESSED',
					failedSend: failedSendOf(recording),
				}
			: {}),
	});
	// A hold that isn't valid is dropped while the row counts as updated
	const isHeld = result.status === 'updated' && result.row.hold !== undefined;
	if (!isHeld) {
		console.warn('[hold] could not keep why a recording waits:', hold, result);
	}
	return isHeld;
}
