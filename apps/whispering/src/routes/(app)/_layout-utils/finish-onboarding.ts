import { untrack } from 'svelte';
import { rpc } from '$lib/query';
import {
	getSelectedTranscriptionService,
	isTranscriptionServiceConfigured,
} from '$lib/settings/transcription-validation';
import { deviceConfig } from '$lib/state/device-config.svelte';
import {
	recordsBothSourcesByDefault,
	WELCOME_NOTICE_ID,
} from './register-onboarding';

/**
 * Follows the welcome of `registerOnboarding` up once the transcription
 * service is configured: closes it and, the first time, says that the
 * microphone and the computer's sound are recorded together, and how to
 * record only the microphone.
 *
 * Meant for an `$effect`: it runs again when the settings it reads change,
 * and returns how to cancel a run that still waits.
 */
export function finishOnboarding() {
	const service = getSelectedTranscriptionService();
	if (!service || !isTranscriptionServiceConfigured(service)) return;
	const recordsBothSources = recordsBothSourcesByDefault();

	const finish = () =>
		untrack(() => {
			rpc.notify.dismiss(WELCOME_NOTICE_ID);
			if (recordsBothSources) explainBothSourcesOnce();
		});

	// An API key is saved on every key press; it's complete once its field is left
	const field = document.activeElement;
	if (!(field instanceof HTMLInputElement)) {
		finish();
		return;
	}
	field.addEventListener('blur', finish, { once: true });
	return () => field.removeEventListener('blur', finish);
}

function explainBothSourcesOnce() {
	if (deviceConfig.get('onboarding.systemAudioHintShown')) return;
	deviceConfig.set('onboarding.systemAudioHintShown', true);

	rpc.notify.info({
		title: 'Mikrofon ve bilgisayar sesi birlikte kaydedilir',
		description:
			'Toplantılarda karşı tarafın sesi de yazıya geçer. Yalnız mikrofonu kaydetmek isterseniz kayıt ayarlarından adı "+ sistem sesi" ile bitmeyen mikrofonu seçin.',
		action: {
			type: 'link',
			label: 'Kayıt ayarları',
			href: '/settings/recording',
		},
		persist: true,
	});
}
