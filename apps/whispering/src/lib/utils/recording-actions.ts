import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
import { extractErrorMessage } from 'wellcrafted/error';
import { Err, tryAsync } from 'wellcrafted/result';
import { rpc } from '$lib/query';
import { deleteRecordings } from '$lib/query/recording-deletion';
import type { Recording } from '$lib/state/recordings.svelte';

/**
 * Recording management actions. These are UI-boundary functions that compose
 * confirmation dialogs, workspace writes, and notifications into reusable operations.
 *
 * Unlike the lifecycle commands in `actions.ts` (start/stop/cancel recording),
 * these handle recording management—operations users perform on existing recordings.
 *
 * @example
 * ```typescript
 * // Single delete from any component
 * recordingActions.deleteWithConfirmation(recording);
 *
 * // Bulk delete
 * recordingActions.deleteWithConfirmation(selectedRecordings);
 *
 * // With callback (e.g., close a modal after deletion)
 * recordingActions.deleteWithConfirmation(recording, {
 *   onSuccess: () => { isDialogOpen = false; },
 * });
 * ```
 */
export const recordingActions = {
	/**
	 * Delete one or more recordings with a confirmation dialog.
	 *
	 * Composes: confirmation dialog → audio delete → workspace delete →
	 * notification. A recording whose audio couldn't be deleted is kept, so
	 * no audio file is left behind without its recording.
	 *
	 * @param toDelete - Single recording or array of recordings to delete
	 * @param options.onSuccess - Called once every recording is deleted (e.g., close a modal)
	 */
	deleteWithConfirmation(
		toDelete: Recording | Recording[],
		options?: { onSuccess?: () => void },
	) {
		const arr = Array.isArray(toDelete) ? toDelete : [toDelete];
		// Fixed now: by the time of confirming, the caller may show another
		// recording (a newer one on the home page)
		const ids = arr.map(({ id }) => id);
		const isSingle = arr.length === 1;
		const failed = isSingle ? 'Kayıt silinemedi' : 'Kayıtlar silinemedi';

		confirmationDialog.open({
			title: isSingle ? 'Kayıt silinsin mi?' : 'Kayıtlar silinsin mi?',
			description: isSingle
				? 'Ses dosyası ve metni kalıcı olarak silinir.'
				: `${arr.length} kaydın ses dosyaları ve metinleri kalıcı olarak silinir.`,
			confirm: { text: 'Sil', variant: 'destructive' },
			onConfirm: async () => {
				// Each row goes only once its audio is gone
				const { data: result, error: unexpected } = await tryAsync({
					try: () => deleteRecordings(ids),
					// Wrapped, so the result narrows on it (a bare unknown can't)
					catch: (cause) => Err({ cause }),
				});
				if (unexpected) {
					// Not necessarily the audio: the rows may be what failed
					rpc.notify.error({
						title: failed,
						description: `Silme yarıda kaldı: ${extractErrorMessage(unexpected.cause)}`,
						action: { type: 'more-details', error: unexpected.cause },
					});
					return;
				}
				const { deleted, kept, error } = result;
				if (kept.length === 0) {
					rpc.notify.success({
						title: isSingle ? 'Kayıt silindi' : `${arr.length} kayıt silindi`,
						description: 'Ses dosyası ve metniyle birlikte.',
					});
					options?.onSuccess?.();
					return;
				}
				const whose =
					kept.length === 1 ? 'Kaydın sesi' : `${kept.length} kaydın sesi`;
				const stays = kept.length === 1 ? 'kayıt duruyor' : 'kayıtlar duruyor';
				// Only DeleteIncomplete saw the audio still there; any other error
				// means the delete couldn't be confirmed either way
				const audio =
					error?.name === 'DeleteIncomplete'
						? `${whose} silinemedi, bu yüzden ${stays}. Yeniden deneyin.`
						: `${whose} silindi mi anlaşılamadı (${error?.message ?? 'bilinmeyen hata'}), bu yüzden ${stays}. Yeniden deneyin.`;
				if (deleted.length === 0) {
					rpc.notify.error({
						title: failed,
						description: audio,
						action: { type: 'more-details', error },
					});
					return;
				}
				rpc.notify.warning({
					title: `${deleted.length + kept.length} kayıttan ${deleted.length} tanesi silindi`,
					description: audio,
					action: { type: 'more-details', error },
				});
			},
		});
	},
};
