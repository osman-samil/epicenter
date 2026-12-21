import { rpc } from '$lib/query';
import { capturesSystemAudio } from '$lib/services/desktop/recorder/cpal';
import {
	getSelectedTranscriptionService,
	isTranscriptionServiceConfigured,
} from '$lib/settings/transcription-validation';
import { deviceConfig } from '$lib/state/device-config.svelte';
import { settings } from '$lib/state/settings.svelte';

/** For closing the welcome once there's nothing left to configure */
export const WELCOME_NOTICE_ID = 'onboarding-welcome';

const TITLE = "Whispering System Audio'ya hoş geldiniz";

/**
 * Whether recordings take in the microphone and the computer's sound without
 * anyone having chosen that. People have to be told while it's the case.
 */
export function recordsBothSourcesByDefault(): boolean {
	return (
		!!window.__TAURI_INTERNALS__ &&
		settings.get('recording.mode') === 'manual' &&
		deviceConfig.get('recording.method') === 'cpal' &&
		!deviceConfig.get('recording.cpal.deviceId') &&
		capturesSystemAudio(null)
	);
}

/**
 * Checks if the user has configured the necessary API keys/settings for their selected transcription service.
 * Shows an onboarding toast if configuration is missing. With a cloud service it also says that recordings
 * leave the computer, since the first one is sent as soon as it's made.
 */
export function registerOnboarding() {
	const selectedService = getSelectedTranscriptionService();

	// Check transcription service configuration
	if (!selectedService) {
		rpc.notify.info({
			id: WELCOME_NOTICE_ID,
			title: TITLE,
			description: 'Başlamak için bir yazıya çevirme servisi seçin.',
			action: {
				type: 'link',
				label: 'Servis seç',
				href: '/settings/transcription',
			},
			persist: true,
		});
		return;
	}

	if (!isTranscriptionServiceConfigured(selectedService)) {
		const { name, location } = selectedService;
		const missingConfig = (
			{
				cloud: {
					description: `Başlamak için ${name} API anahtarınızı girin. ${
						recordsBothSourcesByDefault()
							? 'Mikrofonunuz ve bilgisayarınızın sesi birlikte kaydedilir, kayıtlar'
							: 'Kayıtlarınız'
					} yazıya çevrilmek üzere bu servise gönderilir.`,
					label: 'Anahtarı gir',
				},
				'self-hosted': {
					description: `Başlamak için ${name} sunucu adresini girin.`,
					label: 'Ayarları aç',
				},
				local: {
					description: `Başlamak için ${name} model dosyasını seçin.`,
					label: 'Ayarları aç',
				},
			} as const
		)[location];

		rpc.notify.info({
			id: WELCOME_NOTICE_ID,
			title: TITLE,
			description: missingConfig.description,
			action: {
				type: 'link',
				label: missingConfig.label,
				href: '/settings/transcription',
			},
			persist: true,
		});
	}
}
