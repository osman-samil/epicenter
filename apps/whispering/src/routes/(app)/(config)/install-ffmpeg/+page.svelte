<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { buttonVariants } from '@epicenter/ui/button';
	import * as Card from '@epicenter/ui/card';
	import { Link } from '@epicenter/ui/link';
	import { createQuery } from '@tanstack/svelte-query';
	import { desktopRpc } from '$lib/query/desktop';
	import { DOWNLOAD_URL } from '$lib/utils/releases';

	const ffmpegQuery = createQuery(() => ({
		...desktopRpc.ffmpeg.checkFfmpegInstalled.options,
		refetchInterval: 5000,
		refetchOnWindowFocus: true,
		staleTime: 1000,
	}));
</script>

<svelte:head> <title>FFmpeg - Divit</title> </svelte:head>

<main class="flex flex-1 items-center justify-center p-8">
	<Card.Root class="w-full max-w-xl">
		<Card.Header>
			<Card.Title class="flex items-center gap-3 text-2xl">
				FFmpeg
				{#if ffmpegQuery.data === true}
					<Badge variant="secondary">Çalışıyor</Badge>
				{:else if ffmpegQuery.data === false}
					<Badge variant="destructive">Bulunamadı</Badge>
				{/if}
			</Card.Title>
			<Card.Description class="text-base leading-relaxed">
				Divit, sesi sıkıştırmak ve dönüştürmek için kendisiyle birlikte kurulan
				FFmpeg'i kullanır. Bulunamıyorsa dosyası silinmiş ya da büyük olasılıkla
				bir virüs programı tarafından engellenmiştir. Divit'i yeniden kurmak onu
				geri getirir. Kayıtlarınız ve ayarlarınız kalır.
			</Card.Description>
		</Card.Header>
		<Card.Content>
			<Link
				href={DOWNLOAD_URL}
				target="_blank"
				rel="noopener noreferrer"
				class={buttonVariants()}
			>
				Divit'i indir
			</Link>
		</Card.Content>
	</Card.Root>
</main>
