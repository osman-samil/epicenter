/**
 * The main window's side of the pending card (src-tauri/src/pending_card.rs):
 * hands over which recordings wait for the user, has the card brought up, and
 * does what the user decides there. Windows only; elsewhere the caller
 * notifies instead. What the user reads is in Turkish, like the card.
 */

import { invoke } from '@tauri-apps/api/core';
import { SvelteMap } from 'svelte/reactivity';
import { Err, tryAsync } from 'wellcrafted/result';
import { IS_WINDOWS } from '$lib/constants/platform';
import {
	TRANSCRIPTION,
	type TranscriptionServiceId,
} from '$lib/constants/transcription';
import type { WhisperingError } from '$lib/result';
import { recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { delivery } from './delivery';
import { notify } from './notify';
import {
	afterFailedSend,
	basisOf,
	type Failure,
	pendingItems,
	UNKNOWN_FAILURE,
} from './pending-card-items';
import { isBeingDeleted } from './recording-deletion';
import { declineRecording, type HeldTranscription } from './recording-hold';
import { sound } from './sound';
import { text } from './text';
import {
	askReasonOf,
	describeSkippedTranscription,
	transcription,
	transcriptionInFlight,
	unstoredTranscript,
} from './transcription';

/** Must match `PendingChoice` in src-tauri/src/pending_card.rs */
export type PendingChoice = {
	recordingId: string;
	/** What the question rested on when the user answered it */
	basis: string;
	send: boolean;
	choiceId: number;
};

/**
 * What is left of choices on the card that didn't work out, by recording. From
 * the first choice on it goes by this, and not by the status: a try fails on
 * the recording before what it may have cost is known here.
 */
const failures = new SvelteMap<string, Failure>();

const mayCharge = (provider: TranscriptionServiceId) =>
	TRANSCRIPTION[provider].location === 'cloud';

function waitingItems() {
	const provider = settings.get('transcription.service');
	return pendingItems(recordings.sorted, {
		provider,
		mayCharge: mayCharge(provider),
		isBusy: (id) =>
			transcriptionInFlight.has(id) ||
			isBeingDeleted(id) ||
			// Paid for, though its transcript couldn't be stored: sending it
			// again would be paid for again
			transcriptionInFlight.sentCount(id) > 0,
		failureOf: (id) => failures.get(id),
		now: new Date(),
	});
}

/** Whether a recording is still to be asked about: one sent, declined or
 * deleted meanwhile isn't */
export function isWaitingForUser(recordingId: string): boolean {
	return waitingItems().some((item) => item.recordingId === recordingId);
}

/** Wrapped, so even a falsy reason counts as a failure */
const call = <T>(command: string, args: () => Record<string, unknown>) =>
	tryAsync({
		try: async () => await invoke<T>(command, args()),
		catch: (cause) => Err({ cause }),
	});

let lastTurn: Promise<unknown> = Promise.resolve();

/**
 * Hands over the recordings that wait, as they are when its turn comes: the
 * lists go one after another, so an older one never replaces a newer one.
 */
function passOnList() {
	const turn = lastTurn.then(() =>
		call<void>('set_pending_recordings', () => ({ items: waitingItems() })),
	);
	lastTurn = turn;
	return turn;
}

/**
 * Keeps the card and the tray's dot up to date without bringing the card up.
 * Run in an effect: it reads everything the list is made of.
 */
export async function syncPendingCard(): Promise<void> {
	if (!isAvailable()) return;
	waitingItems();
	const { error } = await passOnList();
	if (error) console.warn('[pending card] list not passed on:', error.cause);
}

function isAvailable() {
	return Boolean(window.__TAURI_INTERNALS__) && IS_WINDOWS;
}

/**
 * Asks about a recording that waits, on the card. False when the card didn't
 * come up and the user hasn't been told: the caller notifies. True also when
 * there is nothing left to ask.
 */
export async function askOnCard(recordingId: string): Promise<boolean> {
	if (!isAvailable()) return false;
	const { error: listError } = await passOnList();
	const { error } = listError
		? { error: listError }
		: await call<void>('show_pending_card', () => ({ recordingId }));
	if (error) {
		console.warn('[pending card] not shown, notifying instead:', error.cause);
		return false;
	}
	return true;
}

/** Does what the user chose on the card, if it still holds */
export async function handlePendingChoice({
	recordingId,
	basis,
	send,
	choiceId,
}: PendingChoice): Promise<void> {
	// False: taken back meanwhile, the card offers it again
	const { data: accepted, error } = await call<boolean>(
		'accept_pending_choice',
		() => ({ choiceId }),
	);
	if (error) {
		console.warn('[pending card] choice not accepted:', error.cause);
		return;
	}
	if (!accepted) return;

	// Read now: what the answer was about may have changed on this side
	// before the card heard of it
	const recording = recordings.get(recordingId);
	const hold = recording?.hold;
	const provider = settings.get('transcription.service');
	if (hold?.state !== 'waiting' || basisOf(hold, provider) !== basis) {
		await passOnList();
		return;
	}

	const { retry, mayCostAgain } =
		failures.get(recordingId) ??
		(recording?.transcriptionStatus === 'FAILED'
			? UNKNOWN_FAILURE
			: { retry: false, mayCostAgain: false });
	// Before this choice. Without why the last one failed: it is made anew.
	const before: Failure = { retry, mayCostAgain };
	failures.set(recordingId, before);
	if (send) {
		await sendApproved(recordingId, hold.skipped, { provider, before });
		return;
	}
	if (declineRecording(recordingId)) failures.delete(recordingId);
	else failures.set(recordingId, { ...before, error: 'kaydedilemedi' });
	await passOnList();
}

/** Sends a recording the way its question said it would be sent */
async function sendApproved(
	recordingId: string,
	skipped: HeldTranscription,
	{ provider, before }: { provider: TranscriptionServiceId; before: Failure },
) {
	const { data: outcome, error } = await transcription.transcribeRecording({
		recordingId,
		// The one the card named, which needn't be the one it was measured for
		onlyTo: provider,
		...(skipped.reason === 'awaiting-confirmation'
			? {
					approved: {
						settings: skipped.settings,
						ask: askReasonOf(skipped),
					},
				}
			: { useOriginalAudio: true }),
	});

	if (error) {
		const transcript = unstoredTranscript(error);
		if (transcript !== undefined) {
			await deliverUnstored(transcript, error);
			return;
		}
		await askAgain(recordingId, {
			failure: afterFailedSend(before, {
				sendFailure: (error as Partial<WhisperingError>).sendFailure,
				mayCharge: mayCharge(provider),
			}),
			notice: {
				title: '❌ Kayıt gönderilemedi',
				description: reasonOf(error),
				action: { type: 'more-details', error },
			},
		});
		return;
	}

	if (outcome.kind === 'transcribed') {
		failures.delete(recordingId);
		sound.playSoundIfEnabled('transcriptionComplete');
		await delivery.deliverToClipboard({ text: outcome.text, recordingId });
		return;
	}

	switch (outcome.reason) {
		// Another send has it, or nobody wants it any more
		case 'already-transcribing':
		case 'already-transcribed':
		case 'recording-deleted':
			return;
		case 'empty-audio':
			await askAgain(recordingId, {
				failure: { ...before, error: 'ses kalmadı' },
				notice: describeSkippedTranscription(outcome),
			});
			return;
		case 'empty-source':
			await askAgain(recordingId, {
				failure: { ...before, error: 'ses yok' },
				notice: describeSkippedTranscription(outcome),
			});
			return;
		// It would go out differently than what the user agreed to: the
		// question now says how
		case 'provider-changed':
		case 'awaiting-confirmation':
		case 'compression-failed':
		case 'trim-unverified':
		case 'damaged-recording':
			await askAgain(recordingId, {
				notice: describeSkippedTranscription(outcome),
			});
			return;
	}
}

/** Nothing was sent: back on the card, or a notice if it doesn't come up */
async function askAgain(
	recordingId: string,
	{
		failure,
		notice: { title, description, action },
	}: {
		/** What the card goes by from now on */
		failure?: Failure;
		notice: Pick<
			Parameters<typeof notify.warning>[0],
			'title' | 'description' | 'action'
		>;
	},
) {
	if (failure) failures.set(recordingId, failure);
	if (await askOnCard(recordingId)) return;
	// Settled while the card was failing to come up: nothing to act on
	if (!isWaitingForUser(recordingId)) return;
	notify.warning({
		title,
		description,
		action,
		persist: true,
		opensRecording: recordingId,
	});
}

/**
 * Transcribed and paid for, but the recording couldn't keep its transcript:
 * the clipboard and this notice are the only places it is in, so the notice
 * stays, with the text in its details.
 */
async function deliverUnstored(transcript: string, error: unknown) {
	const { error: copyError } = await text.copyToClipboard({
		text: transcript,
	});
	notify.warning({
		title: '⚠️ Metin kayda yazılamadı',
		description: `${
			copyError ? 'Metin yalnızca' : 'Metin panoda ve'
		} bu bildirimin ayrıntılarında. Kaydı yeniden göndermek yeniden ücretlendirilir.`,
		action: { type: 'more-details', error },
		persist: true,
	});
	await passOnList();
}

function reasonOf(error: unknown): string {
	const { description, title, message } = error as {
		description?: string;
		title?: string;
		message?: string;
	};
	const reason = description || title || message || 'bilinmeyen hata';
	return reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
}
