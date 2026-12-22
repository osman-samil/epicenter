<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Field>
	<Field.Label for="google-api-key">Google API anahtarı</Field.Label>
	<Input
		id="google-api-key"
		type="password"
		placeholder="Google API anahtarınız"
		autocomplete="off"
		bind:value={() => deviceConfig.get('apiKeys.google'),
			(value) => deviceConfig.set('apiKeys.google', value)}
	/>
	<Field.Description>
		Anahtarınızı şuradan alabilirsiniz: <Link
			href="https://aistudio.google.com/app/apikey"
			target="_blank"
			rel="noopener noreferrer"
		>
			Google AI Studio
		</Link>
	</Field.Description>
</Field.Field>
