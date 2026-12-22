import type { CopyFn } from '@epicenter/ui/copy-button';
import { rpc } from '$lib/query';

/**
 * Creates a copy function that uses the app's RPC layer with toast notifications.
 *
 * @param contentDescription - Description of what's being copied (e.g., "Metin", "Kod")
 *                            Used in toast messages like "{contentDescription} panoya kopyalandı"
 *
 * @example
 * ```svelte
 * <CopyButton
 *   text={transcribedText}
 *   copyFn={createCopyFn('Metin')}
 * >
 *   <CopyIcon class="size-4" />
 * </CopyButton>
 * ```
 */
export function createCopyFn(contentDescription: string): CopyFn {
	return async (text: string) => {
		const { error } = await rpc.text.copyToClipboard({ text });
		if (error) {
			await rpc.notify.error({
				title: `${contentDescription} panoya kopyalanamadı`,
				description: error.message,
				action: { type: 'more-details', error },
			});
			throw error;
		}
		await rpc.notify.success({
			title: `${contentDescription} panoya kopyalandı`,
			description: text,
		});
	};
}
