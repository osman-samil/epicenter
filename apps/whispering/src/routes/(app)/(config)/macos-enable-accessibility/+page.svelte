<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Card from '@epicenter/ui/card';
	import { toast } from '@epicenter/ui/sonner';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import CheckIcon from '@lucide/svelte/icons/check';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import { goto } from '$app/navigation';
	import { desktopServices } from '$lib/services/desktop';
	import { asShellCommand } from '$lib/services/desktop/command';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const isAccessibilityGranted = $derived(data.isAccessibilityGranted);

	async function openAccessibilitySettings() {
		// Adds Divit to the list, switched off, if it isn't there yet
		await desktopServices.permissions.accessibility.request();
		const { error } = await desktopServices.command.execute(
			asShellCommand(
				'open "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"',
			),
		);
		if (error) {
			toast.info('Sistem Ayarları açılamadı', {
				description:
					'Apple menüsü → Sistem Ayarları → Gizlilik ve Güvenlik → Erişilebilirlik yolunu izleyin.',
				duration: 10000,
			});
		}
	}
</script>

<svelte:head> <title>Erişilebilirlik izni - Divit</title> </svelte:head>

<main class="flex flex-1 items-center justify-center">
	<Card.Root class="w-full max-w-2xl">
		<Card.Header>
			<Card.Title class="text-xl">Erişilebilirlik izni</Card.Title>
			<Card.Description class="leading-7">
				Divit, yazıya çevrilen metni imlecin olduğu yere yapıştırmak için bu
				izni kullanır. İzin vermezseniz metin yalnızca panoya kopyalanır.
			</Card.Description>
		</Card.Header>
		<Card.Content>
			<ol
				class="text-muted-foreground list-inside list-decimal space-y-1 text-sm leading-7"
			>
				<li>
					Aşağıdaki düğmeye basın ya da
					<span class="text-primary font-semibold tracking-tight">
						Sistem Ayarları → Gizlilik ve Güvenlik → Erişilebilirlik
					</span>
					sayfasını açın.
				</li>
				<li>
					Listede
					<span class="text-primary font-semibold tracking-tight">Divit</span>
					uygulamasını açık duruma getirin.
				</li>
				<li>
					Zaten açık görünüyor ama metin yapıştırılmıyorsa Divit'i eksi (−)
					düğmesiyle listeden çıkarın, artı (+) düğmesiyle yeniden ekleyin. Bir
					güncellemeden sonra bu gerekebilir.
				</li>
			</ol>
		</Card.Content>
		<Card.Footer class="flex flex-col gap-3">
			{#if isAccessibilityGranted}
				<Badge variant="success">
					<CheckIcon class="size-4" />
					İzin verilmiş
				</Badge>
			{/if}
			<div class="flex w-full gap-3">
				<Button
					variant="outline"
					onclick={() => goto('/')}
					class="flex-1 text-sm"
				>
					<ArrowLeft class="size-4" />
					Ana ekrana dön
				</Button>
				<Button onclick={openAccessibilitySettings} class="flex-1 text-sm">
					<SettingsIcon class="size-4" />
					Ayarları aç
				</Button>
			</div>
		</Card.Footer>
	</Card.Root>
</main>
