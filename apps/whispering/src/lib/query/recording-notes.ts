/**
 * Notes of the native recordings being made, each with its file, kept outside
 * the recordings themselves: one gets its row only once it is stopped, so if
 * the app closes before that, its note is all that tells of it
 * (interrupted-recordings.ts).
 */

import { type } from 'arktype';
import { Err, trySync } from 'wellcrafted/result';

const STORAGE_KEY = 'whispering:recordings-in-progress';

/** Long enough for a row to have reached the disk: writing it returns before
 * that, and nothing says when it has */
const ROW_WRITTEN_MS = 60_000;

const RecordingNote = type({ path: 'string', startedAt: 'string' });
export type RecordingNote = typeof RecordingNote.infer;

/** The recordings noted, by ID */
export function readNotes(): Record<string, RecordingNote> {
	const { data: stored, error } = trySync({
		try: (): unknown =>
			JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}'),
		catch: (cause) => Err({ cause }),
	});
	if (error || typeof stored !== 'object' || stored === null) return {};
	return Object.fromEntries(
		Object.entries(stored).filter(([, note]) => RecordingNote.allows(note)),
	);
}

/** Never throws: a recording goes on without its note */
function changeNotes(change: (notes: Record<string, RecordingNote>) => void) {
	const { error } = trySync({
		try: () => {
			const notes = readNotes();
			change(notes);
			window.localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
		},
		catch: (cause) => Err({ cause }),
	});
	if (error) console.warn('[recording notes] not written:', error.cause);
}

/** A native recording has begun, into this file */
export function noteRecordingBegun(recordingId: string, path: string): void {
	const startedAt = new Date().toISOString();
	changeNotes((notes) => {
		notes[recordingId] = { path, startedAt };
	});
}

/** Cancelled, or deleted: they aren't to come back */
export function forgetRecordings(recordingIds: string[]): void {
	const noted = readNotes();
	if (!recordingIds.some((id) => id in noted)) return;
	changeNotes((notes) => {
		for (const id of recordingIds) delete notes[id];
	});
}

/** Its row was written: forgotten once that must have reached the disk. If
 * the app closes before, the next start finds the row, or makes it again. */
export function noteRecordingKept(recordingId: string): void {
	setTimeout(() => forgetRecordings([recordingId]), ROW_WRITTEN_MS);
}
