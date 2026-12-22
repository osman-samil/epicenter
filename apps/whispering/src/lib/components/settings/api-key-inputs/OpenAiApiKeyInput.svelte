<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { deviceConfig } from '$lib/state/device-config.svelte';
</script>

<Field.Group>
	<Field.Field>
		<Field.Label for="openai-api-key">OpenAI API anahtarı</Field.Label>
		<Input
			id="openai-api-key"
			type="password"
			placeholder="OpenAI API anahtarınız"
			autocomplete="off"
			bind:value={() => deviceConfig.get('apiKeys.openai'),
				(value) => deviceConfig.set('apiKeys.openai', value)}
		/>
		<Field.Description>
			Anahtarınızı <Link
				href="https://platform.openai.com/api-keys"
				target="_blank"
				rel="noopener noreferrer"
			>
				hesap ayarlarınızdan
			</Link>
			alabilirsiniz. Hesabınızda <Link
				href="https://platform.openai.com/settings/organization/billing/overview"
				target="_blank"
				rel="noopener noreferrer"
			>
				ödeme yönteminin
			</Link>
			tanımlı olması gerekir.
		</Field.Description>
	</Field.Field>
</Field.Group>
