<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Empty from '@epicenter/ui/empty';
	import { page } from '$app/state';
</script>

<svelte:head>
	<title>{page.status === 404 ? 'Sayfa bulunamadı' : 'Hata'} - Divit</title>
</svelte:head>

<Empty.Root class="flex-1 p-8">
	<Empty.Header>
		<Empty.Title class="text-4xl font-bold text-foreground">
			{#if page.status === 404}
				404 - Sayfa bulunamadı
			{:else}
				Bir şeyler ters gitti
			{/if}
		</Empty.Title>
		<Empty.Description class="text-lg">
			{#if page.status === 404}
				Aradığınız sayfa yok.
			{:else}
				Beklenmeyen bir hata oluştu.
			{/if}
		</Empty.Description>
	</Empty.Header>
	<Empty.Content> <Button href="/">Ana sayfaya dön</Button> </Empty.Content>
</Empty.Root>
