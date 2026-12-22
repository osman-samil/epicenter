<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Field>
	<Field.Label for="openrouter-api-key">OpenRouter API anahtarı</Field.Label>
	<Input
		id="openrouter-api-key"
		type="password"
		placeholder="OpenRouter API anahtarınız"
		autocomplete="off"
		bind:value={() => deviceConfig.get('apiKeys.openrouter'),
			(value) => deviceConfig.set('apiKeys.openrouter', value)}
	/>
	<Field.Description>
		Anahtarınızı şuradan alabilirsiniz: <Link
			href="https://openrouter.ai/keys"
			target="_blank"
			rel="noopener noreferrer"
		>
			OpenRouter konsolu
		</Link>
	</Field.Description>
</Field.Field>
