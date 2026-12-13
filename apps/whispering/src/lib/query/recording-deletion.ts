/**
 * Deleting recordings together with their audio.
 *
 * A row goes only once its audio is gone: one whose audio couldn't be
 * deleted stays, so the user sees it and can try again, instead of a file
 * left behind with nothing pointing to it. A save still writing a
 * recording's audio is waited for first, or its file would appear after the
 * delete. While a recording is being deleted it is no longer wanted: a
 * transcription about to send it skips it.
 */

import { services } from '$lib/services';
import type { BlobError } from '$lib/services/blob-store/types';
import { recordings } from '$lib/state/recordings.svelte';

/** Saves of recordings' audio still running, by recording ID (one recording
 * may have several); each settles (never rejects) when its save is done */
const pendingSaves = new Map<string, Set<Promise<void>>>();

/** How many deletions of each recording are running */
const deleting = new Map<string, number>();

/**
 * Registers a save of a recording's audio, so a deletion of that recording
 * waits for it. Returns the save as is.
 */
export function trackAudioSave<T>(recordingId: string, save: Promise<T>) {
	// A deletion only waits for it: a failed save doesn't fail the deletion,
	// and isn't reported a second time here
	const settled = save.then(
		() => undefined,
		() => undefined,
	);
	const saves = pendingSaves.get(recordingId) ?? new Set();
	saves.add(settled);
	pendingSaves.set(recordingId, saves);
	void settled.then(() => {
		saves.delete(settled);
		if (saves.size === 0 && pendingSaves.get(recordingId) === saves) {
			pendingSaves.delete(recordingId);
		}
	});
	return save;
}

/** Settles once every save of these recordings' audio running now is done */
export async function audioSavesSettled(recordingIds: string[]): Promise<void> {
	await Promise.all(
		recordingIds.flatMap((id) => [...(pendingSaves.get(id) ?? [])]),
	);
}

/** Whether a deletion of this recording has started and not ended */
export function isBeingDeleted(recordingId: string): boolean {
	return deleting.has(recordingId);
}

/**
 * Deletes the recordings' audio, then the rows of those whose audio is gone.
 * `kept` are the ones still there (their audio couldn't be deleted), with
 * the error that says why.
 */
export async function deleteRecordings(recordingIds: string[]): Promise<{
	deleted: string[];
	kept: string[];
	error: BlobError | null;
}> {
	const ids = [...new Set(recordingIds)];
	for (const id of ids) deleting.set(id, (deleting.get(id) ?? 0) + 1);
	try {
		// Every save still running for them, whatever order they end in
		await audioSavesSettled(ids);

		const { error } = await services.blobs.audio.delete(ids);
		const kept = !error
			? []
			: error.name === 'DeleteIncomplete'
				? ids.filter((id) => error.remainingKeys.includes(id))
				: ids;
		const deleted = ids.filter((id) => !kept.includes(id));
		for (const id of deleted) services.blobs.audio.revokeUrl(id);
		if (deleted.length > 0) await recordings.bulkDelete(deleted);
		return { deleted, kept, error };
	} finally {
		for (const id of ids) {
			const left = (deleting.get(id) ?? 1) - 1;
			if (left > 0) deleting.set(id, left);
			else deleting.delete(id);
		}
	}
}
