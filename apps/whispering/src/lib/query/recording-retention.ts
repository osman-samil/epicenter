/**
 * Keeping only the latest recordings ("limit-count" retention).
 *
 * Recordings not transcribed yet (waiting for the user's OK, skipped, failed)
 * are left out of the count for a week, so one isn't deleted before the user
 * gets to it; one the user chose not to send counts right away. When those
 * left out grow past 1 GB together, the user is warned; nothing is deleted
 * for it, and the limit may be exceeded meanwhile. Deleting goes through
 * `deleteRecordings`: a row goes only once its audio is gone. A recording
 * being transcribed or deleted is left for a later run, and not counted until
 * then: it may be about to go, and another would have been deleted for it.
 */

import { Err, tryAsync } from 'wellcrafted/result';
import { services } from '$lib/services';
import { type Recording, recordings } from '$lib/state/recordings.svelte';
import { settings } from '$lib/state/settings.svelte';
import { notify } from './notify';
import {
	audioSavesSettled,
	deleteRecordings,
	isBeingDeleted,
} from './recording-deletion';
import { transcriptionInFlight } from './transcription';

export const RETENTION = {
	/** How long a recording not transcribed yet is left out of the count */
	pendingGraceDays: 7,
	/** Past this, recordings waiting for the user get a warning (1 GB as
	 * Windows shows it) */
	pendingWarnBytes: 2 ** 30,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Which recordings to delete under a limit of `maxCount`, newest first in
 * `sorted`, and which are left out of the count as not transcribed yet
 * (`pending`). Busy ones are neither counted nor deleted this time.
 */
export function planRetention(
	sorted: Recording[],
	{
		maxCount,
		now,
		busy,
	}: { maxCount: number; now: number; busy: (id: string) => boolean },
): { toDelete: string[]; pending: string[] } {
	const pending: string[] = [];
	const counted: string[] = [];
	for (const recording of sorted) {
		if (isPending(recording, now)) pending.push(recording.id);
		else if (!busy(recording.id)) counted.push(recording.id);
	}
	return { toDelete: counted.slice(maxCount), pending };
}

function isPending(recording: Recording, now: number): boolean {
	if (recording.transcriptionStatus === 'DONE') return false;
	// The user has got to it
	if (recording.hold?.state === 'declined') return false;
	const recordedAt = Date.parse(recording.recordedAt);
	// Of unknown age: kept rather than deleted unasked
	if (Number.isNaN(recordedAt)) return true;
	return now - recordedAt < RETENTION.pendingGraceDays * DAY_MS;
}

let running = false;
let runAgain = false;
/** Whether the size warning was shown since the total last went under it */
let warned = false;

/**
 * Applies the retention setting. One run at a time: a call during a run
 * makes it run once more afterwards, with what has changed meanwhile.
 */
export async function applyRetention(): Promise<void> {
	if (running) {
		runAgain = true;
		return;
	}
	running = true;
	do {
		runAgain = false;
		// Wrapped, so even a falsy reason counts as a failure
		const { error } = await tryAsync({
			try: applyOnce,
			catch: (cause) => Err({ cause }),
		});
		if (error) {
			// The run ends here; the next call starts afresh
			console.error('Retention: could not apply the limit:', error.cause);
			break;
		}
		// Checked and released with no wait in between, so a call that comes
		// as a run ends is either run again here or runs itself
	} while (runAgain);
	running = false;
}

async function applyOnce() {
	if (settings.get('retention.strategy') !== 'limit-count') {
		warned = false;
		return;
	}
	const { toDelete, pending } = planRetention(recordings.sorted, {
		maxCount: settings.get('retention.maxCount'),
		now: Date.now(),
		busy: (id) => transcriptionInFlight.has(id) || isBeingDeleted(id),
	});
	if (toDelete.length > 0) {
		const { kept, error } = await deleteRecordings(toDelete);
		// Tried again on the next run; not worth a notice each time
		if (kept.length > 0) {
			console.warn(
				`Retention: could not delete ${kept.length} recording(s), kept for now:`,
				kept,
				error,
			);
		}
	}
	// Changed meanwhile: the next run decides on what is there now
	if (runAgain) return;
	await warnIfPendingTooLarge(pending);
}

async function warnIfPendingTooLarge(pending: string[]) {
	if (pending.length === 0) {
		warned = false;
		return;
	}
	// Audio still being written counts once it is on disk
	await audioSavesSettled(pending);
	const { data: sizes, error } = await services.blobs.audio.sizes(pending);
	// Changed while measuring (one transcribed, the setting changed): this
	// measurement is stale, and the next run warns or not
	if (runAgain) return;
	if (error) {
		console.warn('Retention: could not measure the recordings waiting:', error);
		return;
	}
	let total = 0;
	for (const bytes of sizes.values()) total += bytes;
	if (total <= RETENTION.pendingWarnBytes) {
		warned = false;
		return;
	}
	if (warned) return;
	warned = true;
	const count =
		pending.length === 1
			? '1 recording not transcribed yet takes'
			: `${pending.length} recordings not transcribed yet take`;
	notify.warning({
		title: '⚠️ Recordings waiting for you take over 1 GB',
		description: `${count} ${(total / 2 ** 30).toFixed(1)} GB. They're kept for ${RETENTION.pendingGraceDays} days; send or delete them in Recordings.`,
		action: { type: 'link', label: 'Open Recordings', href: '/recordings' },
	});
}
