/**
 * The main window's side of the pending card (src-tauri/src/pending_card.rs):
 * hands over which recordings wait for the user, has the card brought up, and
 * does what the user decides there. Windows only; elsewhere the caller
 * notifies instead. What the user reads is in Turkish, like the card.
 */

import { invoke } from '@tauri-apps/api/core';
import { nanoid } from 'nanoid/non-secure';
import { SvelteMap } from 'svelte/reactivity';
import { Err, tryAsync } from 'wellcrafted/result';
import { IS_WINDOWS } from '$lib/constants/platform';
import { TRANSCRIPTION } from '$lib/constants/transcription';
import type { WhisperingError } from '$lib/result';
import { recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { countedAs } from './app-closing';
import { delivery } from './delivery';
import { notify } from './notify';
import { askedAbout, basisOf, pendingItems } from './pending-card-items';
import { isBeingDeleted } from './recording-deletion';
import { declineRecording, type HeldTranscription } from './recording-hold';
import { applySelectedTransformation } from './selected-transformation';
import { sound } from './sound';
import {
	askReasonOf,
	describeSkippedTranscription,
	transcription,
	transcriptionInFlight,
	unstoredTranscript,
} from './transcription';
import { deliverUnstored } from './unstored-transcript';

/** Must match `PendingChoice` in src-tauri/src/pending_card.rs */
export type PendingChoice = {
	recordingId: string;
	/** What the question rested on when the user answered it */
	basis: string;
	send: boolean;
	choiceId: number;
};

/** Why the last choice on the card didn't work out, by recording, where it
 * isn't a failed send: that is kept on the recording */
const notes = new SvelteMap<string, string>();

function waitingItems() {
	const provider = settings.get('transcription.service');
	return pendingItems(recordings.sorted, {
		provider,
		mayCharge: TRANSCRIPTION[provider].location === 'cloud',
		isBusy: (id) =>
			transcriptionInFlight.has(id) ||
			isBeingDeleted(id) ||
			// Paid for, though its transcript couldn't be stored: sending it
			// again would be paid for again
			transcriptionInFlight.sentCount(id) > 0,
		noteOf: (id) => notes.get(id),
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
	const asked = recording && askedAbout(recording);
	const provider = settings.get('transcription.service');
	if (!asked || basisOf(recording, provider) !== basis) {
		await passOnList();
		return;
	}

	notes.delete(recordingId);
	if (send) {
		await countedSend(recordingId, asked.skipped, provider);
		return;
	}
	if (!declineRecording(recordingId)) notes.set(recordingId, 'kaydedilemedi');
	await passOnList();
}

/** Counted until its text is delivered, so no update is installed before */
const countedSend = countedAs('processing', sendApproved);

/** Sends a recording the way its question said it would be sent: one whose
 * send failed goes the way it did then, as nothing had held it back */
async function sendApproved(
	recordingId: string,
	skipped: HeldTranscription | undefined,
	provider: string,
) {
	const { data: outcome, error } = await transcription.transcribeRecording({
		recordingId,
		// The one the card named, which needn't be the one it was measured for
		onlyTo: provider,
		...(skipped?.reason === 'awaiting-confirmation'
			? {
					approved: {
						settings: skipped.settings,
						ask: askReasonOf(skipped),
					},
				}
			: { useOriginalAudio: skipped !== undefined }),
	});

	if (error) {
		const transcript = unstoredTranscript(error);
		if (transcript !== undefined) {
			await deliverUnstored({ transcript, error });
			await passOnList();
			return;
		}
		await askAgain(recordingId, {
			// Leaves nothing on the recording
			note:
				(error as Partial<WhisperingError>).sendFailure === 'unreadable'
					? 'ses okunamadı'
					: undefined,
			notice: {
				title: '❌ Kayıt gönderilemedi',
				description: reasonOf(error),
				action: { type: 'more-details', error },
			},
		});
		return;
	}

	if (outcome.kind === 'transcribed') {
		sound.playSoundIfEnabled('transcriptionComplete');
		// From here on as if it had been sent on its own: delivered the way the
		// output preferences say, and transformed
		await delivery.deliverTranscriptionResult({
			text: outcome.text,
			toastId: nanoid(),
		});
		if (isBeingDeleted(recordingId) || !recordings.get(recordingId)) return;
		await applySelectedTransformation(recordingId);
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
				note: 'ses kalmadı',
				notice: describeSkippedTranscription(outcome),
			});
			return;
		case 'empty-source':
			await askAgain(recordingId, {
				note: 'ses yok',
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
		note,
		notice: { title, description, action },
	}: {
		/** Why, where the recording doesn't say */
		note?: string;
		notice: Pick<
			Parameters<typeof notify.warning>[0],
			'title' | 'description' | 'action'
		>;
	},
) {
	if (note !== undefined) notes.set(recordingId, note);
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

function reasonOf(error: unknown): string {
	const { description, title, message } = error as {
		description?: string;
		title?: string;
		message?: string;
	};
	const reason = description || title || message || 'bilinmeyen hata';
	return reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
}
