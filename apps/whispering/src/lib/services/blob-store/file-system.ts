import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
	exists,
	mkdir,
	readDir,
	stat,
	writeFile as tauriWriteFile,
} from '@tauri-apps/plugin-fs';
import mime from 'mime';
import { Err, Ok, tryAsync } from 'wellcrafted/result';
import { PATHS } from '$lib/constants/paths';
import { FsServiceLive } from '$lib/services/desktop/fs';
import type { BlobStore } from './types';
import { BlobError } from './types';

/**
 * Deletes files inside a directory by filename.
 * Validates that filenames are single path components (no traversal).
 *
 * @param directory - Absolute path to the directory containing the files
 * @param filenames - Array of leaf filenames to delete
 * @returns Number of files successfully deleted
 */
async function deleteFilesInDirectory(
	directory: string,
	filenames: string[],
): Promise<number> {
	return invoke('delete_files_in_directory', { directory, filenames });
}

/**
 * File system-based blob store implementation for desktop.
 * Stores audio files on the Tauri filesystem.
 *
 * Directory structure:
 * - recordings/
 *   - {id}.{ext} (audio file: .wav, .opus, .mp3, etc.)
 *   - {id}.md (metadata materialized by workspace, NOT written by this service)
 */
export function createFileSystemBlobStore(): BlobStore {
	return {
		async save(key, blob, { sourcePath } = {}) {
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					await mkdir(recordingsPath, { recursive: true });

					// A recorder's file keeps its extension: the MIME round trip
					// renames some (.opus and .ogg become .oga, .mp3 becomes .mpga),
					// which would save the same recording a second time
					const extension =
						(sourcePath && fileExtension(sourcePath)) ||
						(mime.getExtension(blob.type) ?? 'bin');
					const audioPath = await PATHS.DB.RECORDING_AUDIO(
						key,
						extension,
					);

					// A recorder that writes into the recordings folder has already
					// saved this file, and it may be the very file the blob came
					// from (and that compression is reading): rewriting it could
					// only truncate or shorten it. A smaller file there is not this
					// recording's complete audio, so it is an error, not a success.
					if (sourcePath && (await exists(audioPath))) {
						const existing = await stat(audioPath);
						if (existing.isFile && existing.size >= blob.size) return;
						throw new Error(
							`A different file already exists at ${audioPath} (${existing.size} bytes, recording is ${blob.size} bytes)`,
						);
					}

					const arrayBuffer = await blob.arrayBuffer();
					await tauriWriteFile(audioPath, new Uint8Array(arrayBuffer));
				},
				catch: (error) => BlobError.WriteFailed({ cause: error }),
			});
		},

		async delete(idOrIds) {
			const keys = new Set(Array.isArray(idOrIds) ? idOrIds : [idOrIds]);
			let callError: unknown;
			const { data: remainingKeys, error } = await tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					if (!(await exists(recordingsPath))) return [];
					// Only audio: each recording's .md file belongs to the
					// workspace, which removes it with the recording
					const audioFilesLeft = async () =>
						(await readDir(recordingsPath)).flatMap((file) => {
							const key = file.isFile ? audioFileKey(file.name) : undefined;
							return key !== undefined && keys.has(key)
								? [{ name: file.name, key }]
								: [];
						});
					const filenames = (await audioFilesLeft()).map(({ name }) => name);
					if (filenames.length === 0) return [];
					const { error: deleteError } = await tryAsync({
						try: () => deleteFilesInDirectory(recordingsPath, filenames),
						catch: (cause) => Err(cause),
					});
					callError = deleteError ?? undefined;
					// The command skips files it can't delete without saying
					// which: what is still there tells
					return [...new Set((await audioFilesLeft()).map(({ key }) => key))];
				},
				catch: (error) => BlobError.WriteFailed({ cause: error }),
			});
			if (error) return Err(error);
			if (remainingKeys.length > 0) {
				return BlobError.DeleteIncomplete({ remainingKeys, cause: callError });
			}
			return Ok(undefined);
		},

		async getBlob(key: string) {
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					const audioFilename = await findAudioFile(
						recordingsPath,
						key,
					);

					if (!audioFilename) {
						throw new Error(
						`Audio file not found for key ${key}`,
						);
					}

					const audioPath = await PATHS.DB.RECORDING_FILE(audioFilename);

					// Use existing fsService.pathToBlob utility
					const { data: blob, error } =
						await FsServiceLive.pathToBlob(audioPath);
					if (error) throw error;

					return blob;
				},
				catch: (error) => BlobError.ReadFailed({ cause: error }),
			});
		},

		async sizes(keys) {
			const wanted = new Set(keys);
			return tryAsync({
				try: async () => {
					const sizes = new Map<string, number>();
					const recordingsPath = await PATHS.DB.RECORDINGS();
					if (wanted.size === 0 || !(await exists(recordingsPath))) {
						return sizes;
					}
					for (const file of await readDir(recordingsPath)) {
						const key = file.isFile ? audioFileKey(file.name) : undefined;
						if (key === undefined || !wanted.has(key)) continue;
						const { size } = await stat(
							await PATHS.DB.RECORDING_FILE(file.name),
						);
						sizes.set(key, (sizes.get(key) ?? 0) + size);
					}
					return sizes;
				},
				catch: (error) => BlobError.ReadFailed({ cause: error }),
			});
		},

		async ensurePlaybackUrl(key: string) {
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					const audioFilename = await findAudioFile(
						recordingsPath,
						key,
					);

					if (!audioFilename) {
						throw new Error(
						`Audio file not found for key ${key}`,
						);
					}

					const audioPath = await PATHS.DB.RECORDING_FILE(audioFilename);
					const assetUrl = convertFileSrc(audioPath);

					// Return the URL as-is from convertFileSrc()
					// The Tauri backend handles URL decoding automatically
					return assetUrl;
				},
				catch: (error) => BlobError.ReadFailed({ cause: error }),
			});
		},

		revokeUrl(_key: string) {
			// No-op on desktop, URLs are asset:// protocol managed by Tauri
		},

		async clear() {
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					const dirExists = await exists(recordingsPath);
					if (!dirExists) return undefined;

					const allFiles = await readDir(recordingsPath);
					const filenames = allFiles.map((file) => file.name);
					await deleteFilesInDirectory(recordingsPath, filenames);
				},
				catch: (error) => BlobError.WriteFailed({ cause: error }),
			});
		},
	};
}

/**
 * Helper function to find audio file by ID.
 * Reads directory once and finds the matching file by ID prefix.
 * This is much faster than checking every possible extension.
 */
/** The extension of a file path's last component, without the dot, if any */
function fileExtension(path: string): string | undefined {
	const name = path.split(/[\\/]/).pop() ?? '';
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot + 1) : undefined;
}

/**
 * The recording ID an audio file in the recordings folder belongs to, or
 * undefined for anything else. Audio is only ever saved as `{id}.{ext}` with
 * one plain extension (a recorder's own, or the MIME type's): `A.notes.txt`,
 * `A.md.bak` or the workspace's `A.md` aren't A's audio.
 */
function audioFileKey(name: string): string | undefined {
	const [, key, extension] = /^([^.]+)\.([a-z0-9]+)$/i.exec(name) ?? [];
	if (!key || !extension || extension.toLowerCase() === 'md') return undefined;
	return key;
}

async function findAudioFile(dir: string, id: string): Promise<string | null> {
	const files = await readDir(dir);
	const audioFile = files.find((f) => f.isFile && audioFileKey(f.name) === id);
	return audioFile?.name ?? null;
}
