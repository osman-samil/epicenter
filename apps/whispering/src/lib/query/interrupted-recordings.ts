/**
 * Recordings the app closed on while they were being made (it was quit or
 * crashed, or the computer went down). The native recorder writes its WAV
 * file as it goes, but the recording's row is only written once it is
 * stopped, so nothing would point to the audio. Its start is therefore noted
 * (recording-notes.ts), and at the next start whatever is noted without a row
 * gets one and waits for the user.
 *
 * Only what was noted is looked for: a WAV file without a row may be anything,
 * above all in a folder the user chose.
 */

import { dirname } from '@tauri-apps/api/path';
import { exists } from '@tauri-apps/plugin-fs';
import { Err, tryAsync } from 'wellcrafted/result';
import { workspace } from '$lib/client';
import { services } from '$lib/services';
import { desktopServices } from '$lib/services/desktop';
import { currentNativeRecording } from '$lib/services/desktop/recorder/cpal';
import { recordings } from '$lib/state/recordings.svelte';
import { heldAs } from './recording-hold';
import {
	forgetRecordings,
	noteRecordingKept,
	type RecordingNote,
	readNotes,
} from './recording-notes';
import { wavAudioOnDisk } from './transcription';

/**
 * Gives every recording the app closed on a row that waits for the user. For
 * startup; nothing is sent, and the pending card isn't brought up.
 */
export async function recoverInterruptedRecordings(): Promise<void> {
	if (!window.__TAURI_INTERNALS__) return;
	// What is noted now: whatever begins from here on isn't interrupted
	const noted = Object.entries(readNotes());
	if (noted.length === 0) return;
	// Asked before anything else, as one still being recorded (only the window
	// was reloaded) may be stopped meanwhile. If the recorder can't say, none
	// can be told from it: left for the next start
	const { data: current, error: currentError } = await currentNativeRecording();
	if (currentError) {
		console.warn('[interrupted recordings] left for later:', currentError);
		return;
	}
	const { error: loadError } = await tryAsync({
		try: async () => void (await workspace.whenReady),
		catch: (cause) => Err({ cause }),
	});
	if (loadError) {
		console.warn('[interrupted recordings] not loaded:', loadError.cause);
		return;
	}
	for (const [recordingId, note] of noted) {
		if (recordingId === current?.recordingId) continue;
		const { data: isSettled, error } = await tryAsync({
			try: () => recover(recordingId, note),
			catch: (cause) => Err({ cause }),
		});
		if (error) {
			console.warn(
				`[interrupted recordings] ${note.path} left for the next start:`,
				error.cause,
			);
		} else if (isSettled === 'kept') {
			noteRecordingKept(recordingId);
		} else {
			forgetRecordings([recordingId]);
		}
	}
}

/** Throws if it has to be tried again */
async function recover(
	recordingId: string,
	{ path, startedAt }: RecordingNote,
): Promise<'kept' | 'nothing-to-keep'> {
	if (recordings.get(recordingId)) return 'kept';
	if (!(await exists(path))) {
		// On a drive that isn't there now, it may come back
		if (await exists(await dirname(path))) return 'nothing-to-keep';
		throw new Error('Klasörü yerinde yok');
	}
	const load = () => desktopServices.fs.pathToBlob(path);
	const { data: blob, error: readError } = await load();
	if (readError) throw readError;
	const audio = await wavAudioOnDisk(blob);
	if (!audio) throw new Error('Okunabilir bir WAV dosyası değil');
	if (audio.frames === 0) return 'nothing-to-keep';

	// As when a recording is stopped: its row only once its file is its own
	const { error: saveError } = await services.blobs.audio.save(
		recordingId,
		{ path, size: blob.size, load },
		{ sourcePath: path },
	);
	if (saveError) {
		// Its copy from an earlier try that the app closed on before the row
		const isCopied =
			saveError.name === 'Conflict' && (await isKeptAs(recordingId, blob));
		if (!isCopied) throw saveError;
	}

	const message = await describeFile(blob, audio);
	recordings.set({
		id: recordingId,
		title: '',
		recordedAt: startedAt,
		updatedAt: new Date().toISOString(),
		transcript: '',
		duration: audio.seconds,
		quality: {
			outages: [],
			devicesLeft: [],
			droppedMs: 0,
			lateMs: 0,
			overlapMs: 0,
			writeError: null,
			finalizeError: message,
		},
		transcriptionStatus: 'UNPROCESSED',
		hold: heldAs({
			kind: 'skipped',
			reason: 'damaged-recording',
			message,
			savedAudio: 'some',
		}),
	});
	return 'kept';
}

/** Whether the file kept under the recording's name is this very audio */
async function isKeptAs(recordingId: string, audio: Blob): Promise<boolean> {
	const { data: file } = await services.blobs.audio.locate(recordingId);
	if (!file || file.size !== audio.size) return false;
	const { data: kept } = await desktopServices.fs.pathToBlob(file.path);
	if (!kept || kept.size !== audio.size) return false;
	const keptBytes = new Uint8Array(await kept.arrayBuffer());
	const bytes = new Uint8Array(await audio.arrayBuffer());
	return bytes.every((byte, at) => byte === keptBytes[at]);
}

/**
 * What became of the file. Its header is brought up to date every second or
 * so, and neither it nor the samples are sure to have reached the disk if the
 * computer went down: where the two differ, both are given.
 */
async function describeFile(
	wav: Blob,
	{ frames, seconds }: { frames: number; seconds: number },
): Promise<string> {
	const closed = 'Bu kayıt sürerken uygulama kapandı.';
	// The recorder's header is always 44 bytes: the size of a frame is at 32,
	// and of all the audio at 40
	const header = new DataView(await wav.slice(0, 44).arrayBuffer());
	const claimed = header.getUint32(40, true) / header.getUint16(32, true);
	if (claimed === frames) return closed;
	const inSeconds = (count: number) =>
		((count / frames) * seconds).toFixed(1).replace('.', ',');
	return `${closed} Dosyada ${inSeconds(frames)} sn ses var; başlığında ${inSeconds(claimed)} sn yazıyor.`;
}
