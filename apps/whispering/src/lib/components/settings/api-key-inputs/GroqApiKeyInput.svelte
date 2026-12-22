<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Group>
	<Field.Field>
		<Field.Label for="groq-api-key">Groq API anahtarı</Field.Label>
		<Input
			id="groq-api-key"
			type="password"
			placeholder="Groq API anahtarınız"
			autocomplete="off"
			bind:value={() => deviceConfig.get('apiKeys.groq'),
				(value) => deviceConfig.set('apiKeys.groq', value)}
		/>
		<Field.Description>
			Anahtarınızı şuradan alabilirsiniz: <Link
				href="https://console.groq.com/keys"
				target="_blank"
				rel="noopener noreferrer"
			>
				Groq konsolu
			</Link>
		</Field.Description>
	</Field.Field>
</Field.Group>
