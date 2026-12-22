<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import { Separator } from '@epicenter/ui/separator';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { rpc } from '$lib/query';
	import { resetLocalShortcuts } from '$routes/(app)/_layout-utils/register-commands';
	import ShortcutFormatHelp from '../keyboard-shortcut-recorder/ShortcutFormatHelp.svelte';
	import ShortcutTable from '../keyboard-shortcut-recorder/ShortcutTable.svelte';
</script>

<svelte:head> <title>Uygulama içi kısayollar - Divit</title> </svelte:head>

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
					Uygulama içi kısayollar
				</SectionHeader.Title>
				<ShortcutFormatHelp type="local" />
			</div>
			<SectionHeader.Description>
				Yalnızca Divit öndeyken çalışan kısayollar.
			</SectionHeader.Description>
		</SectionHeader.Root>
		<Button
			variant="outline"
			size="sm"
			onclick={() => {
				resetLocalShortcuts();
				rpc.notify.success({
					title: 'Kısayollar sıfırlandı',
					description: 'Uygulama içi kısayolların hepsi varsayılana döndü.',
				});
			}}
			class="shrink-0"
		>
			<RotateCcw class="size-4" />
			Varsayılana döndür
		</Button>
	</div>

	<Separator class="my-6" />

	<ShortcutTable type="local" />
</section>
