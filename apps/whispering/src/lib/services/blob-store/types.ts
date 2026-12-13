import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import type { Result } from 'wellcrafted/result';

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
});
export type BlobError = InferErrors<typeof BlobError>;

export type BlobSaveOptions = {
	/**
	 * The file the blob was read from, when a recorder wrote one. Desktop
	 * keeps a file already at the save location (it may be that very file)
	 * instead of rewriting it.
	 */
	sourcePath?: string;
};

export type BlobStore = {
	save(
		key: string,
		blob: Blob,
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
