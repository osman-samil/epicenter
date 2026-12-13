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

import type { Result } from 'wellcrafted/result';
import { services } from '$lib/services';
import type { BlobError } from '$lib/services/blob-store/types';
import { recordings } from '$lib/state/recordings.svelte';
import { forgetRecordings } from './recording-notes';

/** Saves of recordings' audio still running, by recording ID (one recording
 * may have several); each settles (never rejects) when its save is done */
const pendingSaves = new Map<string, Set<Promise<void>>>();

/** How many deletions of each recording are running */
const deleting = new Map<string, number>();

/**
 * Recordings whose audio save found a different file already holding their
 * name (`Conflict`): that file isn't theirs, so deleting them never deletes
 * it. Kept for the session.
 */
const conflicted = new Set<string>();

/**
 * Registers a save of a recording's audio, so a deletion of that recording
 * waits for it. Returns the save as is.
 */
export function trackAudioSave(
	recordingId: string,
	save: Promise<Result<void, BlobError>>,
) {
	// A deletion only waits for it: a failed save doesn't fail the deletion,
	// and isn't reported a second time here. A conflict is noted before any
	// deletion waiting for this save goes on.
	// Never rejects, whatever the save settles with
	const settled = save.then(
		(result) => {
			if (result?.error?.name === 'Conflict') conflicted.add(recordingId);
		},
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

		// A file that met a recording's save under its name isn't that
		// recording's audio: left alone, and the row is free to go
		const withAudio = ids.filter((id) => !conflicted.has(id));
		const { error } =
			withAudio.length > 0
				? await services.blobs.audio.delete(withAudio)
				: { error: null };
		const kept = !error
			? []
			: error.name === 'DeleteIncomplete'
				? withAudio.filter((id) => error.remainingKeys.includes(id))
				: withAudio;
		const deleted = ids.filter((id) => !kept.includes(id));
		for (const id of deleted) services.blobs.audio.revokeUrl(id);
		if (deleted.length > 0) await recordings.bulkDelete(deleted);
		// One just made may still be noted, and its file in a folder the user
		// chose stays: it would come back at the next start
		forgetRecordings(deleted);
		return { deleted, kept, error };
	} finally {
		for (const id of ids) {
			const left = (deleting.get(id) ?? 1) - 1;
			if (left > 0) deleting.set(id, left);
			else deleting.delete(id);
		}
	}
}
