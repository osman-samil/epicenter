import { nanoid } from 'nanoid/non-secure';
import { settings } from '$lib/state/settings.svelte';
import { transformations } from '$lib/state/transformations.svelte';
import { delivery } from './delivery';
import { notify } from './notify';
import { sound } from './sound';
import { transformer } from './transformer';

/**
 * Runs the selected transformation, if there is one, on a recording that has
 * just been transcribed, and delivers its result.
 */
export async function applySelectedTransformation(recordingId: string) {
	const transformationId = settings.get('transformation.selectedId');

	// Check if transformation is valid if specified
	if (!transformationId) return;
	const transformation = transformations.get(transformationId);

	if (!transformation) {
		settings.set('transformation.selectedId', null);
		notify.warning({
			title: '⚠️ Dönüşüm bulunamadı',
			description: 'Seçili dönüşüm bulunamadı. Başka bir dönüşüm seçin.',
			action: {
				type: 'link',
				label: 'Başka dönüşüm seç',
				href: '/transformations',
			},
		});
		return;
	}

	const transformToastId = nanoid();
	notify.loading({
		id: transformToastId,
		title: '🔄 Dönüşüm çalışıyor...',
		description: 'Seçtiğiniz dönüşüm metne uygulanıyor...',
	});
	const { data: transformationRun, error: transformError } =
		await transformer.transformRecording({
			recordingId,
			transformation,
		});
	if (transformError) {
		notify.error({ id: transformToastId, ...transformError });
		return;
	}

	if (transformationRun.status === 'failed') {
		notify.error({
			id: transformToastId,
			title: '⚠️ Dönüşüm hatası',
			description: transformationRun.error,
			action: { type: 'more-details', error: transformationRun.error },
		});
		return;
	}

	sound.playSoundIfEnabled('transformationComplete');

	await delivery.deliverTransformationResult({
		text: transformationRun.output,
		toastId: transformToastId,
	});
}
