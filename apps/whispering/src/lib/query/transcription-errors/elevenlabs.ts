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
					'ElevenLabs yanıt vermedi; kayıt ulaşmış da olabilir, ulaşmamış da. Bağlantınızı denetleyip yeniden deneyin.',
			});
		case 'Unexpected':
			return WhisperingErr({
				title: '🔧 Yazıya çevrilemedi',
				description:
					'ElevenLabs kaydı yazıya çeviremedi. Serviste bir sorun olabilir ya da ses biçimi desteklenmiyor olabilir. Yeniden deneyin.',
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
			title: '💳 ElevenLabs kredisi yetersiz',
			description:
				'ElevenLabs hesabınızdaki kredi bu kayda yetmiyor. Kredi ekleyip yeniden deneyin.',
		};
	}
	if (status >= 500) {
		return {
			...shared.serviceUnavailable('ElevenLabs', error),
			description: `ElevenLabs servisinde sorun var (hata ${status}). Daha sonra yeniden deneyin.`,
		};
	}
	const refused = {
		...shared.badRequest('ElevenLabs', error),
		description: `ElevenLabs isteği reddetti (hata ${status}).`,
	};
	switch (status) {
		case 400:
			return refused;
		case 401:
			return {
				...shared.unauthorized(error),
				description:
					'ElevenLabs API anahtarınızı kabul etmedi. Anahtarı ayarlardan güncelleyin.',
			};
		case 402:
			return {
				sendFailure: 'credits' as const,
				title: '💳 Ödeme gerekiyor',
				description:
					'ElevenLabs önce ödeme istiyor. Oradaki planınızı ve faturalandırmayı denetleyin.',
			};
		case 403:
			return {
				...shared.permissionDenied(error),
				description:
					'ElevenLabs planınız ya da API anahtarınız bu işleme izin vermiyor.',
			};
		case 413:
			return {
				...shared.payloadTooLarge(error),
				description: 'ElevenLabs kaydı çok büyük bulup reddetti.',
			};
		case 422:
			return {
				...shared.unprocessableEntity(error),
				description: 'ElevenLabs kaydı bu ayarlarla işleyemedi.',
			};
		case 429:
			return {
				...shared.rateLimit(error),
				description: 'ElevenLabs şu an çok yoğun. Biraz sonra yeniden deneyin.',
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
