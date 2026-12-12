import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { handleRecordingFailure } from '$lib/query/actions';
import { notify } from '$lib/query/notify';
import {
	restoreRecording,
	shouldShowRecorderWarning,
} from '$lib/query/recorder';

/** Must match RECORDER_WARNING_EVENT in src-tauri/src/recorder/commands.rs */
const RECORDER_WARNING_EVENT = 'recorder-warning';

type RecorderWarning = {
	recordingId: string;
	message: string;
	/** Nothing more can be saved: capture has stopped */
	fatal: boolean;
};

/**
 * Shows each warning the native recorder sends during a recording, except a
 * late copy of one the stop result already showed. A fatal one (no more
 * audio can be saved) also stops its recording, so what was saved is kept.
 * `onListening` runs once listening has started (or failed to), so a check
 * of the recorder made then can't miss a warning sent before it. Returns a
 * cleanup that also works if it runs before listening has started.
 */
export function registerRecorderWarnings(onListening?: () => void) {
	if (!window.__TAURI_INTERNALS__) return;

	let disposed = false;
	let unlisten: UnlistenFn | undefined;

	listen<RecorderWarning>(RECORDER_WARNING_EVENT, ({ payload }) => {
		const { recordingId, message, fatal } = payload;
		// An event can still arrive after cleanup, before unlisten has run
		if (disposed) return;
		if (fatal) {
			// Decided once a recording kept through a reload is picked up, so
			// its ID is known here. A late notice about a recording that has
			// already ended (stopped or cancelled) shows nothing: a newer one
			// may be running.
			void restoreRecording().then(() => {
				if (!handleRecordingFailure(recordingId, message)) {
					console.warn(
						`Recorder gave up on recording ${recordingId}, no longer in progress: ${message}`,
					);
				}
			});
			return;
		}
		if (!shouldShowRecorderWarning(recordingId, message)) return;
		notify.warning({ title: '⚠️ Recording warning', description: message });
	})
		.then((fn) => {
			if (disposed) fn();
			else unlisten = fn;
		})
		.catch((error) =>
			console.error('Failed to listen for recorder warnings:', error),
		)
		.finally(() => {
			if (!disposed) onListening?.();
		});

	return () => {
		disposed = true;
		unlisten?.();
	};
}
