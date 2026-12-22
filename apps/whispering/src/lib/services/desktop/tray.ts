import { invoke } from '@tauri-apps/api/core';
import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import { tryAsync } from 'wellcrafted/result';
import type { WhisperingRecordingState } from '$lib/constants/audio';

const TrayError = defineErrors({
	SetIcon: ({ cause }: { cause: unknown }) => ({
		message: `Tepsi simgesi değiştirilemedi: ${extractErrorMessage(cause)}`,
		cause,
	}),
});
export type TrayError = InferErrors<typeof TrayError>;

/** Resolves once the last call to Rust is over, however it went */
let lastCall: Promise<void> = Promise.resolve();

export const TrayIconServiceLive = {
	/**
	 * Shows on the tray icon whether a recording is being made. Rust creates
	 * the icon and draws it (`pending_card.rs`), as it also carries the dot for
	 * recordings that wait for the user.
	 *
	 * One call at a time: Rust runs them in parallel, so an older state could
	 * otherwise be drawn last.
	 */
	setTrayIcon: (recorderState: WhisperingRecordingState) =>
		tryAsync({
			try: () => {
				const call = lastCall.then(() =>
					invoke<void>('set_tray_recording', {
						recording: recorderState === 'RECORDING',
					}),
				);
				lastCall = call.catch(() => {});
				return call;
			},
			catch: (error) =>
				TrayError.SetIcon({
					cause: error,
				}),
		}),
};

export type TrayIconService = typeof TrayIconServiceLive;
