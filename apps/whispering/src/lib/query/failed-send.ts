/**
 * What a try to send a recording leaves on it when it fails (`failedSend`):
 * why, whether it went out at all, and whether it may have been charged for.
 * Kept on the recording, so that whoever offers to send it again knows after
 * a restart too, and whichever way the try was made.
 */

import type { SendFailure, WhisperingError } from '$lib/result';
import type { Recording } from '$lib/workspace';

export type FailedSend = NonNullable<Recording['failedSend']>;

/** What is known from the kind of failure alone */
const FAILURES: Record<
	SendFailure | 'unknown',
	Pick<FailedSend, 'wentOut' | 'mayHaveCharged'>
> = {
	'not-sent': { wentOut: false, mayHaveCharged: false },
	'no-key': { wentOut: false, mayHaveCharged: false },
	key: { wentOut: true, mayHaveCharged: false },
	credits: { wentOut: true, mayHaveCharged: false },
	refused: { wentOut: true, mayHaveCharged: false },
	busy: { wentOut: true, mayHaveCharged: false },
	unavailable: { wentOut: true, mayHaveCharged: true },
	connection: { wentOut: true, mayHaveCharged: true },
	unknown: { wentOut: true, mayHaveCharged: true },
};

/**
 * What is left once another try has failed. What an earlier one did stays: no
 * later try takes back what may have been charged.
 */
export function afterFailedSend(
	before: FailedSend | undefined,
	error: Pick<WhisperingError, 'sendFailure' | 'mayHaveCharged'>,
): FailedSend {
	const kind = error.sendFailure ?? 'unknown';
	const { wentOut, mayHaveCharged } = FAILURES[kind];
	return {
		kind,
		wentOut: wentOut || (before?.wentOut ?? false),
		mayHaveCharged:
			(error.mayHaveCharged ?? mayHaveCharged) ||
			(before?.mayHaveCharged ?? false),
	};
}
