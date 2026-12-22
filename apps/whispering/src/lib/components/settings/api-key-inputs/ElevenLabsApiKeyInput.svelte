<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Field>
	<Field.Label for="elevenlabs-api-key">ElevenLabs API anahtarı</Field.Label>
	<Input
		id="elevenlabs-api-key"
		type="password"
		placeholder="ElevenLabs API anahtarınız"
		autocomplete="off"
		bind:value={() => deviceConfig.get('apiKeys.elevenlabs'),
			(value) => deviceConfig.set('apiKeys.elevenlabs', value)}
	/>
	<Field.Description>
		Anahtarınızı şuradan alabilirsiniz: <Link
			href="https://elevenlabs.io/app/settings/api-keys"
			target="_blank"
			rel="noopener noreferrer"
		>
			ElevenLabs konsolu
		</Link>
	</Field.Description>
</Field.Field>
