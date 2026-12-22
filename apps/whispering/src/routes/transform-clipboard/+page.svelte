<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { useCombobox } from '@epicenter/ui/hooks';
	import * as Popover from '@epicenter/ui/popover';
	import { Textarea } from '@epicenter/ui/textarea';
	import LayersIcon from '@lucide/svelte/icons/layers';
	import { createQuery } from '@tanstack/svelte-query';
	import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
	import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
	import { nanoid } from 'nanoid/non-secure';
	import { onDestroy, onMount } from 'svelte';
	import TransformationPickerBody from '$lib/components/TransformationPickerBody.svelte';
	import { rpc } from '$lib/query';
	import { APP_CLOSING_NOTICE, keepAppOpenWhile } from '$lib/query/app-closing';
	import { transformationSteps } from '$lib/state/transformation-steps.svelte';
	import type { Transformation } from '$lib/state/transformations.svelte';
	import * as transformClipboardWindow from './transformClipboardWindow.tauri';

	const combobox = useCombobox();

	const clipboardQuery = createQuery(() => ({
		...rpc.text.readFromClipboard.options,
		refetchInterval: 1000,
	}));

	const clipboardText = $derived(clipboardQuery.data ?? '');

	let unlistenOpenCombobox: UnlistenFn | null = null;

	// Listen for event to open combobox
	onMount(async () => {
		unlistenOpenCombobox = await listen(
			'transform-clipboard-open-combobox',
			() => {
				// Try to focus the window
				const currentWindow = WebviewWindow.getCurrent();
				currentWindow.setFocus().catch(() => {
					// setFocus often fails on macOS, ignore the error
				});

				// Open the combobox
				combobox.open = true;
			},
		);
	});

	onDestroy(() => {
		unlistenOpenCombobox?.();
	});

	// Auto-open popover when clipboard has text
	$effect(() => {
		if (clipboardQuery.isSuccess && clipboardText.trim()) {
			combobox.open = true;
		}
	});

	$effect(() => {
		if (!window.__TAURI_INTERNALS__) return;

		if (clipboardQuery.error) {
			rpc.notify.error({
				title: '❌ Pano okunamadı',
				description: clipboardQuery.error.message,
				action: { type: 'more-details', error: clipboardQuery.error },
			});
			void transformClipboardWindow.hide();
		}

		if (clipboardQuery.isSuccess && !clipboardQuery.data?.trim()) {
			rpc.notify.info({
				title: 'Pano boş',
				description: 'Dönüşümü çalıştırmadan önce bir metin kopyalayın.',
				// This window hides right away
				outsideApp: true,
			});
			void transformClipboardWindow.hide();
		}
	});

	async function transform(input: string, transformation: Transformation) {
		const toastId = nanoid();
		rpc.notify.loading({
			id: toastId,
			title: '🔄 Dönüşüm çalışıyor...',
			description: 'Panodaki metin dönüştürülüyor...',
		});

		const { data: output, error: transformError } =
			await rpc.transformer.transformInput({
				input,
				transformation,
				steps: transformationSteps.getByTransformationId(transformation.id),
			});

		if (transformError) {
			rpc.notify.error({ id: toastId, ...transformError });
			await transformClipboardWindow.hide();
			return;
		}

		// Played by the main window, which knows whether a recording
		// would capture it; delivery goes on even if this fails
		emit('clipboard-transformation-complete').catch((error) =>
			console.error('Failed to request the completion sound:', error),
		);

		await rpc.delivery.deliverTransformationResult({
			text: output,
			toastId,
		});

		await transformClipboardWindow.hide();
	}
</script>

<div class="flex h-screen flex-col p-6 gap-4">
	<div class="space-y-2">
		<h2 class="text-2xl font-semibold">Panodaki metni dönüştür</h2>
		<p class="text-sm text-muted-foreground">
			Panodaki metne uygulanacak dönüşümü seçin
		</p>
	</div>

	{#if clipboardQuery.isPending}
		<div class="flex min-h-32 items-center justify-center">
			<p class="text-sm text-muted-foreground">Pano okunuyor...</p>
		</div>
	{:else}
		<Textarea
			value={clipboardText}
			readonly
			class="min-h-32 resize-none font-mono text-sm"
		/>
	{/if}

	<Popover.Root bind:open={combobox.open}>
		<Popover.Trigger bind:ref={combobox.triggerRef}>
			{#snippet child({ props })}
				<Button
					{...props}
					role="combobox"
					aria-expanded={combobox.open}
					variant="outline"
					class="w-full justify-start gap-2"
				>
					<LayersIcon class="size-4" />
					Dönüşüm seçin
				</Button>
			{/snippet}
		</Popover.Trigger>
		<Popover.Content class="w-[var(--bits-popover-anchor-width)] p-0">
			<TransformationPickerBody
				onSelect={async (transformation) => {
					if (!clipboardText) return;

					combobox.closeAndFocusTrigger();

					const outcome = await keepAppOpenWhile(() =>
						transform(clipboardText, transformation),
					);
					if (outcome === 'done') return;
					rpc.notify.warning(
						outcome === 'closing'
							? APP_CLOSING_NOTICE
							: {
									title: '⚠️ Dönüşüm başlatılamadı',
									description:
										"Divit'in yeniden başlamak üzere olup olmadığı anlaşılamadı. Panonuz değişmedi. Divit'i yeniden başlatıp yeniden deneyin.",
								},
					);
					await transformClipboardWindow.hide();
				}}
				onSelectManageTransformations={async () => {
					combobox.closeAndFocusTrigger();
					await transformClipboardWindow.hide();
					await emit('navigate-main-window', { path: '/transformations' });
				}}
				placeholder="Dönüşüm ara..."
			/>
		</Popover.Content>
	</Popover.Root>
</div>
