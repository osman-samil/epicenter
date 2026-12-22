import type { AnyTaggedError } from 'wellcrafted/error';

type LinkActionShape = {
	type: 'link';
	label: string;
	href: `/${string}`;
};

const updateApiKeyAction: LinkActionShape = {
	type: 'link',
	label: 'API anahtarını güncelle',
	href: '/settings/transcription',
};

const addApiKeyAction: LinkActionShape = {
	type: 'link',
	label: 'API anahtarı ekle',
	href: '/settings/transcription',
};

export const apiKeyRequired = (provider: string) => ({
	title: '🔑 API anahtarı gerekli',
	description: `${provider} API anahtarınızı ayarlardan girin.`,
	action: addApiKeyAction,
	sendFailure: 'no-key' as const,
});

export const invalidApiKeyFormat = (provider: string, prefixes: string) => ({
	title: '🔑 API anahtarı geçersiz görünüyor',
	description: `${provider} API anahtarı ${prefixes} ile başlar. Anahtarınızı denetleyip güncelleyin.`,
	action: updateApiKeyAction,
	sendFailure: 'no-key' as const,
});

export const fileTooLarge = ({
	sizeMb,
	maxMb,
}: {
	sizeMb: number;
	maxMb: number;
}) => ({
	title: `Dosya çok büyük (${sizeMb.toFixed(1).replace('.', ',')} MB)`,
	description: `${maxMb} MB sınırının altında bir dosya yükleyin.`,
	sendFailure: 'not-sent' as const,
});

export const fileCreationFailed = (serviceError: AnyTaggedError) => ({
	title: '📄 Dosya oluşturulamadı',
	description: 'Gönderilecek ses dosyası oluşturulamadı. Yeniden deneyin.',
	serviceError,
	sendFailure: 'not-sent' as const,
});

export const unauthorized = (serviceError: AnyTaggedError) => ({
	title: '🔑 Anahtar kabul edilmedi',
	description:
		serviceError.message ||
		'API anahtarınız geçersiz ya da süresi dolmuş görünüyor. Sürdürmek için ayarlardan güncelleyin.',
	action: updateApiKeyAction,
	sendFailure: 'key' as const,
});

export const rateLimit = (serviceError: AnyTaggedError) => ({
	title: '⏱️ İstek sınırına ulaşıldı',
	description:
		serviceError.message ||
		'Çok fazla istek gönderildi. Daha sonra yeniden deneyin.',
	serviceError,
	sendFailure: 'busy' as const,
});

export const serviceUnavailable = (
	provider: string,
	serviceError: AnyTaggedError & { status: number },
) => ({
	title: '🔧 Servis kullanılamıyor',
	description:
		serviceError.message ||
		`${provider} servisi geçici olarak kullanılamıyor (hata ${serviceError.status}). Daha sonra yeniden deneyin.`,
	serviceError,
	sendFailure: 'unavailable' as const,
});

export const connectionIssue = (
	provider: string,
	serviceError: AnyTaggedError,
) => ({
	title: '🌐 Bağlantı sorunu',
	description:
		serviceError.message ||
		`${provider} servisine bağlanılamadı. İnternette ya da serviste geçici bir sorun olabilir.`,
	serviceError,
	sendFailure: 'connection' as const,
});

export const badRequest = (provider: string, serviceError: AnyTaggedError) => ({
	title: '❌ Geçersiz istek',
	description: serviceError.message || `${provider} isteği kabul etmedi.`,
	serviceError,
	sendFailure: 'refused' as const,
});

export const permissionDenied = (serviceError: AnyTaggedError) => ({
	title: '⛔ İzin yok',
	description:
		serviceError.message ||
		'Hesabınızın bu özelliğe erişimi yok. Planınız ya da hesap kısıtlamaları nedeniyle olabilir.',
	serviceError,
	sendFailure: 'refused' as const,
});

export const notFound = (serviceError: AnyTaggedError) => ({
	title: '🔍 Bulunamadı',
	description:
		serviceError.message ||
		'İstenen kaynak bulunamadı. Model ya da API adresi yanlış olabilir.',
	serviceError,
	sendFailure: 'refused' as const,
});

export const payloadTooLarge = (serviceError: AnyTaggedError) => ({
	title: '📦 Ses dosyası çok büyük',
	description:
		serviceError.message ||
		'Ses dosyanız izin verilen boyutu aşıyor. Daha kısa parçalara bölün ya da ses kalitesini düşürün.',
	serviceError,
	sendFailure: 'refused' as const,
});

export const unsupportedMediaType = (serviceError: AnyTaggedError) => ({
	title: '🎵 Biçim desteklenmiyor',
	description:
		serviceError.message ||
		'Bu ses biçimi desteklenmiyor. Dosyayı MP3, WAV, M4A gibi yaygın bir biçime dönüştürün.',
	serviceError,
	sendFailure: 'refused' as const,
});

export const unprocessableEntity = (serviceError: AnyTaggedError) => ({
	title: '⚠️ Geçersiz giriş',
	description:
		serviceError.message ||
		'Sunucu isteği işleyemedi. Ses dosyasını ve ayarları denetleyin.',
	serviceError,
	sendFailure: 'refused' as const,
});

/** Without `sendFailure`: it may have gone out or not */
export const unexpected = (serviceError: AnyTaggedError) => ({
	title: '❌ Beklenmeyen hata',
	description:
		serviceError.message || 'Beklenmeyen bir hata oluştu. Yeniden deneyin.',
	serviceError,
});
