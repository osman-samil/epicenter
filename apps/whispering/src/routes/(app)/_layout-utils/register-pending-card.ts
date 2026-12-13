import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import {
	handlePendingChoice,
	type PendingChoice,
} from '$lib/query/pending-card';

/** Must match PENDING_RECORDING_CHOICE_EVENT in src-tauri/src/pending_card.rs */
const PENDING_RECORDING_CHOICE_EVENT = 'pending-recording-choice';

/**
 * Does what the user chooses on the pending card. One chosen while nobody
 * listens isn't accepted, and the card offers it again. Returns a cleanup
 * that also works if it runs before listening has started.
 */
export function registerPendingCard() {
	if (!window.__TAURI_INTERNALS__) return;

	let disposed = false;
	let unlisten: UnlistenFn | undefined;

	listen<PendingChoice>(PENDING_RECORDING_CHOICE_EVENT, ({ payload }) => {
		// An event can still arrive after cleanup, before unlisten has run
		if (disposed) return;
		handlePendingChoice(payload).catch((error) =>
			console.error('Failed to handle a choice on the pending card:', error),
		);
	})
		.then((fn) => {
			if (disposed) fn();
			else unlisten = fn;
		})
		.catch((error) =>
			console.error('Failed to listen for choices on the pending card:', error),
		);

	return () => {
		disposed = true;
		unlisten?.();
	};
}
