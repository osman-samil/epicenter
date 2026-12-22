<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { Input } from '@epicenter/ui/input';
	import ExternalLink from '@lucide/svelte/icons/external-link';
	import FolderOpen from '@lucide/svelte/icons/folder-open';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { Ok, tryAsync } from 'wellcrafted/result';
	import { PATHS } from '$lib/constants/paths';
	import { rpc } from '$lib/query';
	import { deviceConfig } from '$lib/state/device-config.svelte';

	// Top-level await to get the default app data directory
	let defaultRecordingsFolder = $state<string | null>(null);

	// Initialize the default path asynchronously
	if (window.__TAURI_INTERNALS__) {
		PATHS.DB.RECORDINGS().then((path) => {
			defaultRecordingsFolder = path;
		});
	}

	// Derived state for the display path
	const displayPath = $derived(
		deviceConfig.get('recording.cpal.outputFolder') ??
			defaultRecordingsFolder ??
			null,
	);

	async function selectOutputFolder() {
		if (!window.__TAURI_INTERNALS__) return;

		const { open } = await import('@tauri-apps/plugin-dialog');
		const selected = await open({
			directory: true,
			multiple: false,
			title: 'Kayıt klasörü seçin',
		});

		if (selected) deviceConfig.set('recording.cpal.outputFolder', selected);
	}

	async function openOutputFolder() {
		if (!window.__TAURI_INTERNALS__) return;

		await tryAsync({
			try: async () => {
				const { openPath } = await import('@tauri-apps/plugin-opener');

				const folderPath =
					deviceConfig.get('recording.cpal.outputFolder') ??
					defaultRecordingsFolder;
				if (!folderPath) {
					throw new Error('Kayıt klasörü ayarlanmamış');
				}
				await openPath(folderPath);
			},
			catch: (error) => {
				rpc.notify.error({
					title: 'Klasör açılamadı',
					description:
						error instanceof Error ? error.message : 'Bilinmeyen hata',
				});
				return Ok(undefined);
			},
		});
	}
</script>

<div class="flex items-center gap-2">
	{#if displayPath === null}
		<Input type="text" placeholder="Yükleniyor..." disabled class="flex-1" />
	{:else}
		<Input type="text" value={displayPath} readonly class="flex-1" />
	{/if}

	<Button
		tooltip="Klasör seç"
		variant="outline"
		size="icon"
		onclick={selectOutputFolder}
	>
		<FolderOpen class="h-4 w-4" />
	</Button>

	<Button
		tooltip="Klasörü aç"
		variant="outline"
		size="icon"
		onclick={openOutputFolder}
		disabled={displayPath === null}
	>
		<ExternalLink class="h-4 w-4" />
	</Button>

	{#if deviceConfig.get('recording.cpal.outputFolder')}
		<Button
			tooltip="Varsayılan klasöre dön"
			variant="outline"
			size="icon"
			onclick={() => {
				deviceConfig.set('recording.cpal.outputFolder', null);
			}}
		>
			<RotateCcw class="h-4 w-4" />
		</Button>
	{/if}
</div>
