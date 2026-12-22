<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import { Link } from '@epicenter/ui/link';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import { Separator } from '@epicenter/ui/separator';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { rpc } from '$lib/query';
	import { deviceConfig } from '$lib/state/device-config.svelte';
	import { settings } from '$lib/state/settings.svelte';
	import {
		isNewerVersion,
		LATEST_RELEASE_API_URL,
		releaseUrl,
		versionFromTag,
	} from '$lib/utils/releases';
	import SidebarNav from './SidebarNav.svelte';

	let { children } = $props();

	const versionPromise = (async () => {
		const res = await fetch(LATEST_RELEASE_API_URL);
		const { tag_name: tag } = await res.json();
		const latestVersion = typeof tag === 'string' ? versionFromTag(tag) : null;
		if (!latestVersion) throw new Error('Son sürüm öğrenilemedi');
		if (!window.__TAURI_INTERNALS__)
			return { isOutdated: false, version: latestVersion } as const;
		const { getVersion } = await import('@tauri-apps/api/app');
		const currentVersion = await getVersion();
		if (!isNewerVersion(latestVersion, currentVersion)) {
			return { isOutdated: false, version: currentVersion } as const;
		}
		return { isOutdated: true, latestVersion, currentVersion } as const;
	})();
</script>

<main class="flex w-full flex-1 flex-col pb-4 pt-2 px-4 mx-auto max-w-6xl">
	<div
		class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
	>
		<SectionHeader.Root class="space-y-0.5">
			<SectionHeader.Title level={2} class="text-2xl font-bold tracking-tight"
				>Ayarlar</SectionHeader.Title
			>
			<SectionHeader.Description>
				{#await versionPromise}
					Divit'i kendinize göre ayarlayın.
				{:then v}
					{#if v.isOutdated}
						{@const { latestVersion, currentVersion } = v}
						Sürümünüz v{currentVersion}
						· en yenisi
						<Link
							href={releaseUrl(latestVersion)}
							target="_blank"
							rel="noopener noreferrer"
						>
							v{latestVersion}
						</Link>
					{:else}
						{@const { version } = v}
						Divit'i kendinize göre ayarlayın. Sürüm: v{version}.
					{/if}
				{:catch error}
					Divit'i kendinize göre ayarlayın.
				{/await}
			</SectionHeader.Description>
		</SectionHeader.Root>
		<Button
			variant="outline"
			size="sm"
			onclick={() => {
				confirmationDialog.open({
					title: 'Bütün ayarlar sıfırlansın mı?',
					description:
						'Bütün ayarlar varsayılana döner, girdiğiniz API anahtarları da silinir. Bu işlem geri alınamaz.',
					confirm: { text: 'Ayarları sıfırla', variant: 'destructive' },
					onConfirm: () => {
						settings.reset();
						deviceConfig.reset();
						rpc.notify.success({
							title: 'Ayarlar sıfırlandı',
							description: 'Bütün ayarlar varsayılana döndü.',
						});
					},
				});
			}}
			class="shrink-0"
		>
			<RotateCcw class="size-4" />
			Varsayılana döndür
		</Button>
	</div>
	<Separator class="my-6" />
	<div class="flex flex-col space-y-8 lg:flex-row lg:gap-8">
		<aside class="lg:w-1/6"><SidebarNav /></aside>
		<main class="flex-1 p-1.5 lg:max-w-3xl">{@render children()}</main>
	</div>
</main>
