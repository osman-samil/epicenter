/**
 * Sends the app closed on (it was quit or crashed, or the computer went
 * down). While a recording is being sent it is TRANSCRIBING, and only memory
 * knows who is sending it (`transcriptionInFlight`): one still TRANSCRIBING
 * that nobody is sending was cut off.
 */

import { workspace } from '$lib/client';
import { recordings } from '$lib/state/recordings.svelte';
import { afterInterruptedSend, failedSendOf } from './failed-send';
import { transcriptionInFlight } from './transcription';

/**
 * Marks them as failed, so the pending card offers them again. For startup:
 * sends begun meanwhile are left alone. Desktop only, where no other tab can
 * be sending one.
 */
export async function markInterruptedSends(): Promise<void> {
	if (!window.__TAURI_INTERNALS__) return;
	try {
		await workspace.whenReady;
	} catch (err) {
		console.warn('[interrupted sends] recordings not loaded:', err);
		return;
	}
	const interrupted = recordings.sorted.filter(
		({ id, transcriptionStatus }) =>
			transcriptionStatus === 'TRANSCRIBING' && !transcriptionInFlight.has(id),
	);
	for (const recording of interrupted) {
		const marked = recordings.update(recording.id, {
			transcriptionStatus: 'FAILED',
			failedSend: afterInterruptedSend(failedSendOf(recording)),
		});
		if (marked.status !== 'updated') {
			console.warn('[interrupted sends] could not mark a recording:', marked);
		}
	}
}
