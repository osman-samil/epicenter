<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Field from '@epicenter/ui/field';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import { Separator } from '@epicenter/ui/separator';
	import { Spinner } from '@epicenter/ui/spinner';
	import { Textarea } from '@epicenter/ui/textarea';
	import PlayIcon from '@lucide/svelte/icons/play';
	import { createMutation } from '@tanstack/svelte-query';
	import { rpc } from '$lib/query';
	import type { TransformationStep } from '$lib/state/transformation-steps.svelte';
	import type { Transformation } from '$lib/state/transformations.svelte';

	const transformInput = createMutation(
		() => rpc.transformer.transformInput.options,
	);

	let {
		transformation,
		steps,
	}: {
		transformation: Transformation;
		steps: TransformationStep[];
	} = $props();

	let input = $state('');
	let output = $state('');
</script>

<div class="flex flex-col gap-6 overflow-y-auto h-full px-2">
	<SectionHeader.Root>
		<SectionHeader.Title>Dönüşümü dene</SectionHeader.Title>
		<SectionHeader.Description>
			Dönüşümü örnek bir metinle deneyin
		</SectionHeader.Description>
	</SectionHeader.Root>

	<Separator />

	<div class="grid grid-cols-1 md:grid-cols-2 gap-6">
		<Field.Field>
			<Field.Label for="input">Örnek metin</Field.Label>
			<Textarea
				id="input"
				bind:value={input}
				placeholder="Dönüştürülecek metni yazın..."
				rows={5}
			/>
		</Field.Field>

		<Field.Field>
			<Field.Label for="output">Sonuç</Field.Label>
			<Textarea
				id="output"
				value={output}
				placeholder="Sonuç burada görünür..."
				rows={5}
				readonly
			/>
		</Field.Field>
	</div>

	<Button
		onclick={() =>
			transformInput.mutate(
				{ input, transformation, steps },
				{
					onSuccess: (o) => {
						if (o) {
							output = o;
						}
					},
				},
			)}
		disabled={!input.trim() || steps.length === 0}
		class="w-full"
	>
		{#if transformInput.isPending}
			<Spinner />
		{:else}
			<PlayIcon class="size-4" />
		{/if}
		{transformInput.isPending
			? 'Çalışıyor...'
			: 'Dönüşümü çalıştır'}
	</Button>
</div>
