import { Ok, trySync } from 'wellcrafted/result';
import { WhisperingErr } from '$lib/result';
import type { ElevenLabsError } from '$lib/services/transcription/cloud/elevenlabs';
import * as shared from './shared';

export function elevenlabsErrorToWhisperingErr(error: ElevenLabsError) {
	switch (error.name) {
		case 'MissingApiKey':
			return WhisperingErr(shared.apiKeyRequired('ElevenLabs'));
		case 'FileTooLarge':
			return WhisperingErr(shared.fileTooLarge(error));
		case 'Connection':
			return WhisperingErr({
				...shared.connectionIssue('ElevenLabs', error),
				description:
					'ElevenLabs did not answer, so the recording may or may not have reached it. Please check your connection and try again.',
			});
		case 'Unexpected':
			return WhisperingErr({
				title: '🔧 Transcription Failed',
				description:
					'Unable to complete the transcription using ElevenLabs. This may be due to a service issue or unsupported audio format. Please try again.',
				serviceError: error,
			});
		case 'ApiError':
			return WhisperingErr({ ...describeApiError(error), serviceError: error });
		default:
			return error satisfies never;
	}
}

/**
 * An error answer by its status. Described in our own words: the description
 * ends up in notifications and analytics, where what ElevenLabs wrote has no
 * place. That stays in the details.
 *
 * @see https://elevenlabs.io/docs/eleven-api/resources/errors
 */
function describeApiError(
	error: Extract<ElevenLabsError, { name: 'ApiError' }>,
) {
	const { status, body } = error;
	// Only where it is the reason: a service in trouble may say it too, and
	// may have charged
	if (
		(status === 401 || status === 402) &&
		OUT_OF_CREDITS.has(errorCodeOf(body))
	) {
		return {
			sendFailure: 'credits' as const,
			title: '💳 Insufficient ElevenLabs credits',
			description:
				"Your ElevenLabs account doesn't have enough credits for this recording. Add credits there, then try again.",
		};
	}
	if (status >= 500) {
		return {
			...shared.serviceUnavailable('ElevenLabs', error),
			description: `The ElevenLabs service had a problem (error ${status}). Please try again later.`,
		};
	}
	const refused = {
		...shared.badRequest('ElevenLabs', error),
		description: `ElevenLabs refused the request (error ${status}).`,
	};
	switch (status) {
		case 400:
			return refused;
		case 401:
			return {
				...shared.unauthorized(error),
				description:
					'ElevenLabs did not accept your API key. Please update it in settings.',
			};
		case 402:
			return {
				sendFailure: 'credits' as const,
				title: '💳 Payment Required',
				description:
					'ElevenLabs asks for a payment first. Please check your plan and billing there.',
			};
		case 403:
			return {
				...shared.permissionDenied(error),
				description:
					"Your ElevenLabs plan or API key doesn't allow this transcription.",
			};
		case 413:
			return {
				...shared.payloadTooLarge(error),
				description: 'ElevenLabs refused the recording as too large.',
			};
		case 422:
			return {
				...shared.unprocessableEntity(error),
				description:
					'ElevenLabs could not process the recording with these settings.',
			};
		case 429:
			return {
				...shared.rateLimit(error),
				description:
					'ElevenLabs is getting too many requests. Please try again in a moment.',
			};
		default:
			// Not an answer we know, so not known to be free either
			return { ...refused, sendFailure: undefined };
	}
}

/** `quota_exceeded` is the older name, sent with a 401 */
const OUT_OF_CREDITS: ReadonlySet<unknown> = new Set([
	'insufficient_credits',
	'quota_exceeded',
]);

/** What ElevenLabs calls the error, if the body says: `code`, or `status` in
 * older answers */
function errorCodeOf(body: string): unknown {
	const { data } = trySync({
		try: () => JSON.parse(body)?.detail,
		catch: () => Ok(undefined),
	});
	return data?.code ?? data?.status;
}
