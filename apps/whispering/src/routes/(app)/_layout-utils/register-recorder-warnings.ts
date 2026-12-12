import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { notify } from '$lib/query/notify';
import { shouldShowRecorderWarning } from '$lib/query/recorder';

/** Must match RECORDER_WARNING_EVENT in src-tauri/src/recorder/commands.rs */
const RECORDER_WARNING_EVENT = 'recorder-warning';

type RecorderWarning = { recordingId: string; message: string };

/**
 * Shows each warning the native recorder sends during a recording, except a
 * late copy of one the stop result already showed. Returns a cleanup that
 * also works if it runs before listening has started.
 */
export function registerRecorderWarnings() {
	if (!window.__TAURI_INTERNALS__) return;

	let disposed = false;
	let unlisten: UnlistenFn | undefined;

	listen<RecorderWarning>(RECORDER_WARNING_EVENT, ({ payload }) => {
		const { recordingId, message } = payload;
		// An event can still arrive after cleanup, before unlisten has run
		if (disposed || !shouldShowRecorderWarning(recordingId, message)) return;
		notify.warning({ title: '⚠️ Recording warning', description: message });
	})
		.then((fn) => {
			if (disposed) fn();
			else unlisten = fn;
		})
		.catch((error) =>
			console.error('Failed to listen for recorder warnings:', error),
		);

	return () => {
		disposed = true;
		unlisten?.();
	};
}
