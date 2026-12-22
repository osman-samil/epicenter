/**
 * Installing an update closes the app, so it must neither cut work short nor
 * have new work start under it. Work that would be lost is counted here while
 * it runs, and nothing new starts once closing has begun. What can be told
 * from elsewhere isn't counted (see unfinished-work.ts, which decides).
 *
 * Kept free of imports: recording, sending and transforming all use it.
 */

/** 'recording' while a recorder starts or stops, 'processing' for what follows
 * (reading, saving, sending and transforming) */
export type Work = 'recording' | 'processing';

const running: Record<Work, number> = { recording: 0, processing: 0 };
let isClosing = false;

/**
 * The other windows have a copy of this module of their own, so between
 * windows a Web Lock tells: shared by those at work, exclusive while the app
 * closes. Without Web Locks, only this window's work is known.
 */
const WINDOWS_LOCK = 'whispering-app-closing';
let letWindowsWork: (() => void) | undefined;

/** Counts work until the returned function is called (again does nothing) */
export function beginWork(kind: Work): () => void {
	let hasEnded = false;
	running[kind]++;
	return () => {
		if (hasEnded) return;
		hasEnded = true;
		running[kind]--;
	};
}

/** The same function, counted as work each time it runs, until it settles */
export function countedAs<Args extends unknown[], T>(
	kind: Work,
	run: (...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
	return async (...args) => {
		const end = beginWork(kind);
		try {
			return await run(...args);
		} finally {
			end();
		}
	};
}

export function isWorking(kind: Work): boolean {
	return running[kind] > 0;
}

/** Whether the app is about to close: nothing new may start */
export function isAppClosing(): boolean {
	return isClosing;
}

/**
 * For work in a window other than the main one: the app doesn't close until
 * it settles. Only 'done' ran it: 'closing' means the app is about to close,
 * 'unknown' that this couldn't be told. What the work throws is passed on.
 */
export async function keepAppOpenWhile(
	work: () => Promise<void>,
): Promise<'done' | 'closing' | 'unknown'> {
	if (!navigator.locks) {
		await work();
		return 'done';
	}
	let hasStarted = false;
	try {
		return await navigator.locks.request(
			WINDOWS_LOCK,
			{ mode: 'shared', ifAvailable: true },
			async (lock) => {
				if (!lock) return 'closing';
				hasStarted = true;
				await work();
				return 'done';
			},
		);
	} catch (error) {
		if (hasStarted) throw error;
		console.warn('Could not ask whether the app is closing:', error);
		return 'unknown';
	}
}

/** Keeps the other windows from starting work until the returned function is
 * called; null if one is at work. Rejects if that couldn't be told. */
export function holdOtherWindows(): Promise<(() => void) | null> {
	if (!navigator.locks) return Promise.resolve(() => {});
	return new Promise((resolve, reject) => {
		navigator.locks
			.request(WINDOWS_LOCK, { ifAvailable: true }, (lock) => {
				if (lock) return new Promise<void>((release) => resolve(release));
				resolve(null);
			})
			.catch(reject);
	});
}

/** From here on nothing new starts. Only for `claimAppClosing`, which first
 * checks that nothing is running and holds the other windows. */
export function beginAppClosing(releaseOtherWindows: () => void) {
	isClosing = true;
	letWindowsWork = releaseOtherWindows;
}

/** The app stays open after all (the install failed) */
export function releaseAppClosing() {
	isClosing = false;
	letWindowsWork?.();
	letWindowsWork = undefined;
}

/** What someone who tries to start something meanwhile is told */
export const APP_CLOSING_NOTICE = {
	title: '⏳ Güncelleme kuruluyor',
	description: 'Divit yeniden başlamak üzere. Ondan sonra yeniden deneyin.',
} as const;
