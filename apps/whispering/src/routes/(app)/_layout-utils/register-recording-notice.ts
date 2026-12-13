import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { Err, tryAsync } from 'wellcrafted/result';
import { goto } from '$app/navigation';

/** Must match RECORDING_NOTICE_ACTIVATED_EVENT in src-tauri/src/notice.rs */
const RECORDING_NOTICE_ACTIVATED_EVENT = 'recording-notice-activated';

type RecordingNoticeActivated = { recordingId: string };

/**
 * Opens the recording a clicked notice is about (the native side has
 * already brought the window up). Returns a cleanup that also works if it
 * runs before listening has started.
 */
export function registerRecordingNotice() {
	if (!window.__TAURI_INTERNALS__) return;

	let disposed = false;
	let unlisten: UnlistenFn | undefined;

	listen<RecordingNoticeActivated>(
		RECORDING_NOTICE_ACTIVATED_EVENT,
		({ payload }) => {
			// An event can still arrive after cleanup, before unlisten has run
			if (disposed) return;
			void openRecording(payload.recordingId);
		},
	)
		.then((fn) => {
			if (disposed) fn();
			else unlisten = fn;
		})
		.catch((error) =>
			console.error('Failed to listen for recording notices:', error),
		);

	return () => {
		disposed = true;
		unlisten?.();
	};
}

async function openRecording(recordingId: string) {
	const { error } = await tryAsync({
		try: () => goto(`/recordings?recording=${encodeURIComponent(recordingId)}`),
		// Wrapped, so even a falsy reason counts as a failure
		catch: (cause) => Err({ cause }),
	});
	if (error) {
		console.error('Failed to open the recording from its notice:', error.cause);
	}
}
