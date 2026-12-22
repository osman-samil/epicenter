<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Empty from '@epicenter/ui/empty';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import { Separator } from '@epicenter/ui/separator';
	import Layers2Icon from '@lucide/svelte/icons/layers-2';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { rpc } from '$lib/query';
	import { desktopRpc } from '$lib/query/desktop';
	import { resetGlobalShortcuts } from '$routes/(app)/_layout-utils/register-commands';
	import ShortcutFormatHelp from '../keyboard-shortcut-recorder/ShortcutFormatHelp.svelte';
	import ShortcutTable from '../keyboard-shortcut-recorder/ShortcutTable.svelte';
</script>

<svelte:head> <title>Genel kısayollar - Divit</title> </svelte:head>

{#if window.__TAURI_INTERNALS__}
	<section>
		<div
			class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between"
		>
			<SectionHeader.Root>
				<div class="flex items-center gap-2">
					<SectionHeader.Title
						level={2}
						class="text-xl tracking-tight sm:text-2xl"
					>
						Genel kısayollar
					</SectionHeader.Title>
					<ShortcutFormatHelp type="global" />
				</div>
				<SectionHeader.Description>
					Divit önde değilken de, bilgisayarın her yerinde çalışan kısayollar.
				</SectionHeader.Description>
			</SectionHeader.Root>
			<Button
				variant="outline"
				size="sm"
				onclick={async () => {
					await desktopRpc.globalShortcuts.unregisterAll();
					resetGlobalShortcuts();
					rpc.notify.success({
						title: 'Kısayollar sıfırlandı',
						description: 'Genel kısayolların hepsi varsayılana döndü.',
					});
				}}
				class="shrink-0"
			>
				<RotateCcw class="size-4" />
				Varsayılana döndür
			</Button>
		</div>

		<Separator class="my-6" />

		<ShortcutTable type="global" />
	</section>
{:else}
	<Empty.Root>
		<Empty.Header>
			<Empty.Media>
				<Layers2Icon class="size-10 text-muted-foreground" />
			</Empty.Media>
			<Empty.Title>Genel kısayollar</Empty.Title>
			<Empty.Description>
				Genel kısayollarla Divit'i her uygulamanın içinden kullanabilirsiniz.
				Yalnızca kurulu uygulamada çalışır.
			</Empty.Description>
		</Empty.Header>
	</Empty.Root>
{/if}
