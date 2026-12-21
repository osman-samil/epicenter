import { Err, tryAsync } from 'wellcrafted/result';
import { vadRecorder } from '$lib/state/vad-recorder.svelte';
import {
	beginAppClosing,
	holdOtherWindows,
	isAppClosing,
	isWorking,
	type Work,
} from './app-closing';
import { currentRecordingId, restoreRecording } from './recorder';
import { transcriptionInFlight } from './transcription';

/** Why the app can't close now: the work it would cut short, 'unknown' when
 * the native recorder or the other windows couldn't be asked, 'closing' if it
 * is closing already */
export type ClosingBlocker = Work | 'unknown' | 'closing';

/**
 * Asks to close the app. Null: nothing would be lost, and nothing new starts
 * until `releaseAppClosing`. Otherwise, what is in the way.
 */
export async function claimAppClosing(): Promise<ClosingBlocker | null> {
	// After a reload of this window, a recording in progress may not be known yet
	const { error } = await restoreRecording();
	if (error) return 'unknown';
	const { data: releaseOtherWindows, error: windowsError } = await tryAsync({
		try: () => holdOtherWindows(),
		catch: (cause) => Err({ cause }),
	});
	if (windowsError) {
		console.warn('Could not hold the other windows:', windowsError.cause);
		return 'unknown';
	}
	if (!releaseOtherWindows) return isAppClosing() ? 'closing' : 'processing';
	// Nothing is awaited from here on, so nothing can start in between
	const blocker = isAppClosing() ? 'closing' : runningHere();
	if (blocker) {
		releaseOtherWindows();
		return blocker;
	}
	beginAppClosing(releaseOtherWindows);
	return null;
}

/** What closing would cut short in this window */
function runningHere(): Work | null {
	if (
		currentRecordingId() !== undefined ||
		vadRecorder.state !== 'IDLE' ||
		isWorking('recording')
	) {
		return 'recording';
	}
	if (isWorking('processing') || transcriptionInFlight.any()) {
		return 'processing';
	}
	return null;
}
