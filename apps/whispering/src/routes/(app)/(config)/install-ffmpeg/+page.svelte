<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { buttonVariants } from '@epicenter/ui/button';
	import * as Card from '@epicenter/ui/card';
	import { Link } from '@epicenter/ui/link';
	import { createQuery } from '@tanstack/svelte-query';
	import { desktopRpc } from '$lib/query/desktop';
	import { REPOSITORY_URL } from '$lib/utils/releases';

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
					<Badge variant="secondary">Working</Badge>
				{:else if ffmpegQuery.data === false}
					<Badge variant="destructive">Not found</Badge>
				{/if}
			</Card.Title>
			<Card.Description class="text-base leading-relaxed">
				Divit compresses and converts audio with FFmpeg, which is installed
				along with it. If it isn't found, its file was deleted or blocked, most
				likely by an antivirus program. Installing Divit again brings it back.
				Your recordings and settings stay.
			</Card.Description>
		</Card.Header>
		<Card.Content>
			<Link
				href="{REPOSITORY_URL}/releases/latest"
				target="_blank"
				rel="noopener noreferrer"
				class={buttonVariants()}
			>
				Download Divit
			</Link>
		</Card.Content>
	</Card.Root>
</main>
