<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { deviceConfig } from '$lib/state/device-config.svelte';

	type Props = {
		showBaseUrl?: boolean;
	};

	let { showBaseUrl = true }: Props = $props();
</script>

<Field.Group>
	{#if showBaseUrl}
		<Field.Field>
			<Field.Label for="custom-endpoint-base-url">Özel API adresi</Field.Label>
			<Input
				id="custom-endpoint-base-url"
				placeholder="örn. http://localhost:11434/v1"
				autocomplete="off"
				bind:value={() => deviceConfig.get('completion.custom.baseUrl'),
					(value) => deviceConfig.set('completion.custom.baseUrl', value)}
			/>
			<Field.Description>
				OpenAI uyumlu servislerin (Ollama, LM Studio, llama.cpp vb.) varsayılan
				adresi. Dönüşüm adımlarında ayrı ayrı değiştirilebilir.
			</Field.Description>
		</Field.Field>
	{/if}

	<Field.Field>
		<Field.Label for="custom-endpoint-api-key">Özel API anahtarı</Field.Label>
		<Input
			id="custom-endpoint-api-key"
			type="password"
			placeholder="Gerekmiyorsa boş bırakın"
			autocomplete="off"
			bind:value={() => deviceConfig.get('apiKeys.custom'),
				(value) => deviceConfig.set('apiKeys.custom', value)}
		/>
		<Field.Description>
			Yerel servislerin çoğu anahtar istemez. Yalnızca servisiniz istiyorsa
			girin.
		</Field.Description>
	</Field.Field>
</Field.Group>
