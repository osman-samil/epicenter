import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import {
	exists,
	mkdir,
	readDir,
	stat,
	writeFile as tauriWriteFile,
} from '@tauri-apps/plugin-fs';
import mime from 'mime';
import otherTypes from 'mime/types/other.js';
import standardTypes from 'mime/types/standard.js';
import { Err, Ok, tryAsync } from 'wellcrafted/result';
import { PATHS } from '$lib/constants/paths';
import { FsServiceLive } from '$lib/services/desktop/fs';
import type { BlobStore } from './types';
import { BlobError } from './types';

/** Thrown inside `save` when another file already holds the recording's name */
class SaveConflict extends Error {
	constructor(
		readonly path: string,
		readonly sourcePath?: string,
	) {
		super(`A different file already exists at ${path}`);
	}
}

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
		async save(key, audio, options = {}) {
			const sourcePath =
				options.sourcePath ?? (audio instanceof Blob ? undefined : audio.path);
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					await mkdir(recordingsPath, { recursive: true });

					// A recorder's file keeps its extension: the MIME round trip
					// renames some (.opus and .ogg become .oga, .mp3 becomes .mpga),
					// which would save the same recording a second time
					const sourceExtension = sourcePath && fileExtension(sourcePath);
					if (sourceExtension && !isAudioExtension(sourceExtension)) {
						// Saved under this name, nothing here would find it again
						throw new Error(
							`Recordings aren't kept as .${sourceExtension} files (${sourcePath})`,
						);
					}
					const extension =
						sourceExtension ||
						extensionForType(audio instanceof Blob ? audio.type : '');
					const audioPath = await PATHS.DB.RECORDING_AUDIO(
						key,
						extension,
					);

					// Files already holding audio under this recording's name,
					// whatever their extension: reading, measuring and deleting go
					// by that name, so a file that isn't this recording must never
					// share it
					const held: string[] = [];
					for (const file of await readDir(recordingsPath)) {
						if (file.isFile && audioFileKey(file.name) === key) {
							held.push(await PATHS.DB.RECORDING_FILE(file.name));
						}
					}
					if (sourcePath) {
						// A recorder that writes into the recordings folder has
						// already saved this file (and compression may be reading
						// it): it is the saved audio as it is, nothing to read or
						// write. Told by what file it is, never by its size.
						let own: string | undefined;
						for (const path of held) {
							if (
								isSamePath(path, sourcePath) ||
								(await isSameFile(path, sourcePath))
							) {
								own = path;
							}
						}
						const foreign = held.find((path) => path !== own);
						if (foreign) throw new SaveConflict(foreign, sourcePath);
						if (own) return;
						if (isSamePath(audioPath, sourcePath)) {
							throw new Error(`The recording file is missing: ${sourcePath}`);
						}
					} else if (held[0]) {
						throw new SaveConflict(held[0]);
					}

					// Nothing holds the name. Whatever happens meanwhile, the audio
					// only ever goes into a file this save creates (creating fails
					// if one appeared), never into one that is already there
					if (audio instanceof Blob) {
						// In memory already: written in the step that creates the file
						const bytes = new Uint8Array(await audio.arrayBuffer());
						const { error: writeError } = await tryAsync({
							try: () => tauriWriteFile(audioPath, bytes, { createNew: true }),
							catch: (cause) => Err(cause),
						});
						if (!writeError) return;
						if (isAlreadyExistsError(writeError)) {
							throw new SaveConflict(audioPath, sourcePath);
						}
						throw writeError;
					}
					// Still only in its file, recorded into another folder: copied
					// on disk by the app itself, through the handle of the file
					// that copy creates. It is given the name alone and puts the
					// file into the recordings folder, which is where `audioPath`
					// points
					const outcome = await invoke<'copied' | 'exists'>(
						'copy_recording_file',
						{ from: audio.path, fileName: `${key}.${extension}` },
					);
					if (outcome === 'exists') {
						throw new SaveConflict(audioPath, sourcePath);
					}
				},
				catch: (error) =>
					error instanceof SaveConflict
						? BlobError.Conflict({
								path: error.path,
								sourcePath: error.sourcePath,
							})
						: BlobError.WriteFailed({ cause: error }),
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

		async locate(key) {
			return tryAsync({
				try: async () => {
					const recordingsPath = await PATHS.DB.RECORDINGS();
					if (!(await exists(recordingsPath))) return null;
					const audioFilename = await findAudioFile(recordingsPath, key);
					if (!audioFilename) return null;
					const path = await PATHS.DB.RECORDING_FILE(audioFilename);
					const { size } = await stat(path);
					return { path, size };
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

/** The extension of a file path's last component, without the dot, if any */
function fileExtension(path: string): string | undefined {
	const name = path.split(/[\\/]/).pop() ?? '';
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot + 1) : undefined;
}

/**
 * Whether creating a file failed because one is already there: the
 * system's own code for it (Windows 80 and 183, elsewhere 17), which the
 * file plugin passes on in its message whatever the system's language.
 */
function isAlreadyExistsError(error: unknown): boolean {
	const message =
		error instanceof Error ? error.message : JSON.stringify(error) ?? '';
	return /\(os error (?:80|183|17)\)/.test(`${message} ${String(error)}`);
}

/**
 * Whether two paths are the same path. Windows paths (a drive letter or a
 * leading `\\`) ignore case, the kind of separator and a `\\?\` prefix,
 * as Windows does; any other path is compared as it is, where names that
 * differ by case alone are different files.
 */
function isSamePath(a: string, b: string): boolean {
	const comparable = (path: string) => {
		const isWindowsPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
		if (!isWindowsPath) return path.replace(/(?<=.)\/+$/, '');
		return path
			.replace(/^\\\\\?\\(?!UNC\\)/i, '')
			.replace(/\//g, '\\')
			.replace(/(?<=.)\\+$/, '')
			.toLowerCase();
	};
	return comparable(a) === comparable(b);
}

/**
 * Whether two different paths lead to one file on disk (a link, another
 * spelling of the folder), by the system's own file identity. Where none is
 * reported (Windows), or a file can't be examined, nothing proves it: sizes
 * and times that match don't, so the answer is no.
 */
async function isSameFile(a: string, b: string): Promise<boolean> {
	const { data: files } = await tryAsync({
		try: () => Promise.all([stat(a), stat(b)]),
		catch: () => Ok(null),
	});
	if (!files) return false;
	const [one, other] = files;
	if (!one.isFile || !other.isFile) return false;
	return (
		one.ino !== null &&
		other.ino !== null &&
		one.dev !== null &&
		other.dev !== null &&
		one.ino === other.ino &&
		one.dev === other.dev
	);
}

/** What a blob is saved as when its type has no extension of its own */
const UNKNOWN_TYPE_EXTENSION = 'bin';

/**
 * Every extension a recording's audio is saved under:
 * - a recorder's own file: `wav` (CPAL) or what
 *   `getFileExtensionFromFfmpegOptions` gives (`opus`, `mp3`, `ogg`, `m4a`,
 *   `wav`), all of them audio types' extensions;
 * - the extension of the blob's MIME type, which is an audio or a video one
 *   (uploads can be either). All of a type's extensions count, not only the
 *   one `mime` picks today: older builds saved `audio/aac` as `.aac`, now it
 *   is `.adts`;
 * - `bin` for a type without one.
 */
const AUDIO_EXTENSIONS = new Set([
	UNKNOWN_TYPE_EXTENSION,
	...[...Object.keys(standardTypes), ...Object.keys(otherTypes)]
		.filter((type) => /^(audio|video)\//.test(type))
		.flatMap((type) => [...(mime.getAllExtensions(type) ?? [])]),
]);

function isAudioExtension(extension: string): boolean {
	return AUDIO_EXTENSIONS.has(extension.toLowerCase());
}

/**
 * The extension a blob of this MIME type is saved under: always one
 * `audioFileKey` knows, so what is saved can be found again. (`mime` gives
 * an empty string, not null, for an empty type.)
 */
function extensionForType(type: string): string {
	const extension = mime.getExtension(type);
	return extension && isAudioExtension(extension)
		? extension
		: UNKNOWN_TYPE_EXTENSION;
}

/**
 * The recording ID an audio file in the recordings folder belongs to, or
 * undefined for anything else. Audio is only ever saved as `{id}.{ext}` with
 * one extension out of `AUDIO_EXTENSIONS`: `A.txt`, `A.json`, `A.notes.txt`,
 * `A.wav.part` or the workspace's `A.md` aren't A's audio. The whole name
 * before the dot is the ID, so `Abc.wav` is never A's either.
 */
function audioFileKey(name: string): string | undefined {
	const [, key, extension] = /^([^.]+)\.([a-z0-9]+)$/i.exec(name) ?? [];
	if (!key || !extension || !isAudioExtension(extension)) return undefined;
	return key;
}

/** The name of a recording's audio file in `dir`, read in one listing. */
async function findAudioFile(dir: string, id: string): Promise<string | null> {
	const files = await readDir(dir);
	const audioFile = files.find((f) => f.isFile && audioFileKey(f.name) === id);
	return audioFile?.name ?? null;
}
