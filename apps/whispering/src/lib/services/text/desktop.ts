import { invoke } from '@tauri-apps/api/core';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { tryAsync } from 'wellcrafted/result';
import type { TextService } from './types';
import { TextError } from './types';

export function createTextServiceDesktop(): TextService {
	// Writing to the cursor pastes over the clipboard and then puts back what
	// was there before. A copy made meanwhile would be pasted instead, or lost
	// when the old text comes back, so the two take turns.
	let lastTurn: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
		const turn = lastTurn.then(work, work);
		lastTurn = turn;
		return turn;
	};

	return {
		readFromClipboard: () =>
			tryAsync({
				try: async () => {
					const text = await readText();
					return text ?? null;
				},
				catch: (error) => TextError.ClipboardRead({ cause: error }),
			}),

		copyToClipboard: (text) =>
			tryAsync({
				try: () => inTurn(() => writeText(text)),
				catch: (error) => TextError.ClipboardWrite({ cause: error }),
			}),

		writeToCursor: async (text) =>
			tryAsync({
				try: () => inTurn(() => invoke<void>('write_text', { text })),
				catch: (error) => TextError.WriteToCursor({ cause: error }),
			}),

		simulateEnterKeystroke: () =>
			tryAsync({
				try: () => invoke<void>('simulate_enter_keystroke'),
				catch: (error) => TextError.SimulateKeystroke({ cause: error }),
			}),
	};
}
