/**
 * What a try to send a recording leaves on it when it fails (`failedSend`):
 * why, whether it went out at all, and whether it may have been charged for.
 * Kept on the recording, so that whoever offers to send it again knows after
 * a restart too, and whichever way the try was made.
 */

import type { WhisperingError } from '$lib/result';
import type { Recording } from '$lib/workspace';

export type FailedSend = NonNullable<Recording['failedSend']>;

/** What is known from the kind of failure alone */
const FAILURES: Record<
	FailedSend['kind'],
	Pick<FailedSend, 'wentOut' | 'mayHaveCharged'>
> = {
	'not-sent': { wentOut: false, mayHaveCharged: false },
	unreadable: { wentOut: false, mayHaveCharged: false },
	'no-key': { wentOut: false, mayHaveCharged: false },
	key: { wentOut: true, mayHaveCharged: false },
	credits: { wentOut: true, mayHaveCharged: false },
	refused: { wentOut: true, mayHaveCharged: false },
	busy: { wentOut: true, mayHaveCharged: false },
	unavailable: { wentOut: true, mayHaveCharged: true },
	connection: { wentOut: true, mayHaveCharged: true },
	// How far it got isn't known
	interrupted: { wentOut: true, mayHaveCharged: true },
	unknown: { wentOut: true, mayHaveCharged: true },
};

/** What earlier tries left on a recording, if any failed */
export function failedSendOf(
	recording: Pick<Recording, 'transcriptionStatus' | 'failedSend'>,
): FailedSend | undefined {
	if (recording.failedSend) return recording.failedSend;
	// Failed in a build that didn't keep how
	return recording.transcriptionStatus === 'FAILED'
		? afterFailedSend(undefined, {})
		: undefined;
}

/**
 * What is left once another try has failed. What an earlier one did stays: no
 * later try takes back what may have been charged.
 */
export function afterFailedSend(
	before: FailedSend | undefined,
	error: Pick<WhisperingError, 'sendFailure' | 'mayHaveCharged'>,
): FailedSend {
	return afterTry(before, error.sendFailure ?? 'unknown', error.mayHaveCharged);
}

/** What is left, likewise, once the app has closed on a try */
export function afterInterruptedSend(
	before: FailedSend | undefined,
): FailedSend {
	return afterTry(before, 'interrupted');
}

function afterTry(
	before: FailedSend | undefined,
	kind: FailedSend['kind'],
	charged = FAILURES[kind].mayHaveCharged,
): FailedSend {
	return {
		kind,
		wentOut: FAILURES[kind].wentOut || (before?.wentOut ?? false),
		mayHaveCharged: charged || (before?.mayHaveCharged ?? false),
	};
}
