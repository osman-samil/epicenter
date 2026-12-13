import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import { Ok, type Result } from 'wellcrafted/result';

export const BlobError = defineErrors({
	ReadFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to read from blob store: ${extractErrorMessage(cause)}`,
		cause,
	}),
	WriteFailed: ({ cause }: { cause: unknown }) => ({
		message: `Failed to write to blob store: ${extractErrorMessage(cause)}`,
		cause,
	}),
	/** Some of the blobs asked for are still there after deleting */
	DeleteIncomplete: ({
		remainingKeys,
		cause,
	}: {
		remainingKeys: string[];
		cause?: unknown;
	}) => ({
		message: `Could not delete the audio of ${remainingKeys.length} recording${remainingKeys.length === 1 ? '' : 's'}${cause === undefined ? '' : `: ${extractErrorMessage(cause)}`}`,
		remainingKeys,
		cause,
	}),
	/**
	 * Another file already holds the name a recording's audio is kept under
	 * (`path`). Nothing was written and that file is untouched; a recording a
	 * recorder wrote stays where it is (`sourcePath`).
	 */
	Conflict: ({ path, sourcePath }: { path: string; sourcePath?: string }) => ({
		message: `A different file already exists at ${path}${sourcePath === undefined ? '' : `; the recording is still at ${sourcePath}`}`,
		path,
		sourcePath,
	}),
});
export type BlobError = InferErrors<typeof BlobError>;

/**
 * Audio that is still only in a file (a recorder's, or one the store keeps).
 * FFmpeg and the store work on the file itself; `load` reads it into memory,
 * for whoever really needs its bytes.
 */
export type FileAudio = {
	path: string;
	/** Bytes in the file */
	size: number;
	load: () => Promise<Result<Blob, { message: string }>>;
};

/** Audio in memory, or still only in a file */
export type AudioSource = Blob | FileAudio;

/** The audio in memory, reading its file if it is still only there. */
export async function loadAudio(
	audio: AudioSource,
): Promise<Result<Blob, { message: string }>> {
	return audio instanceof Blob ? Ok(audio) : audio.load();
}

export type BlobSaveOptions = {
	/**
	 * The file the blob was read from, when a recorder wrote one (a
	 * `FileAudio` names its own). Desktop keeps that very file when it is
	 * already in the recordings folder and copies it there otherwise. Any other
	 * file already holding the recording's name there is a `Conflict`, never
	 * replaced or joined.
	 */
	sourcePath?: string;
};

export type BlobStore = {
	save(
		key: string,
		audio: AudioSource,
		options?: BlobSaveOptions,
	): Promise<Result<void, BlobError>>;
	/**
	 * Deletes the blobs of these keys. Desktop checks afterwards what is left
	 * and reports those keys as `DeleteIncomplete`; any other error means none
	 * may be gone.
	 */
	delete(key: string | string[]): Promise<Result<void, BlobError>>;
	clear(): Promise<Result<void, BlobError>>;

	/**
	 * Get blob by key. Fetches on-demand.
	 * - Desktop: Reads file from predictable path using services.fs.pathToBlob()
	 * - Web: Fetches from IndexedDB by ID, converts serialized data to Blob
	 */
	getBlob(key: string): Promise<Result<Blob, BlobError>>;

	/**
	 * The file a recording's audio is kept in and its size, so it can be
	 * worked on without reading it into memory. Null when there is no such
	 * file (web, or audio still in IndexedDB on desktop).
	 */
	locate(
		key: string,
	): Promise<Result<{ path: string; size: number } | null, BlobError>>;

	/**
	 * Bytes of audio stored for each of these keys; a key with no audio isn't
	 * in the map. Web reads one recording at a time, so a large total isn't
	 * held in memory at once.
	 */
	sizes(keys: string[]): Promise<Result<Map<string, number>, BlobError>>;

	/**
	 * Get playback URL for blob. Creates and caches URL.
	 * - Desktop: Uses convertFileSrc() to create asset:// URL
	 * - Web: Creates and caches object URL, manages lifecycle
	 */
	ensurePlaybackUrl(key: string): Promise<Result<string, BlobError>>;

	/**
	 * Revoke cached URL if present. Cleanup method.
	 * - Desktop: No-op (asset:// URLs managed by Tauri)
	 * - Web: Calls URL.revokeObjectURL() and removes from cache
	 */
	revokeUrl(key: string): void;
};
