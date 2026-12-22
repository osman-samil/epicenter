<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Group>
	<Field.Field>
		<Field.Label for="openai-api-key">OpenAI API Key</Field.Label>
		<Input
			id="openai-api-key"
			type="password"
			placeholder="Your OpenAI API Key"
			autocomplete="off"
			bind:value={() => deviceConfig.get('apiKeys.openai'),
				(value) => deviceConfig.set('apiKeys.openai', value)}
		/>
		<Field.Description>
			You can find your API key in your <Link
				href="https://platform.openai.com/api-keys"
				target="_blank"
				rel="noopener noreferrer"
			>
				account settings
			</Link>
			. Make sure <Link
				href="https://platform.openai.com/settings/organization/billing/overview"
				target="_blank"
				rel="noopener noreferrer"
			>
				billing
			</Link>
			is enabled.
		</Field.Description>
	</Field.Field>
</Field.Group>
