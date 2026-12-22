<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import {
		AnthropicApiKeyInput,
		ElevenLabsApiKeyInput,
		GoogleApiKeyInput,
		GroqApiKeyInput,
		OpenAiApiKeyInput,
	} from '$lib/components/settings';
</script>

<svelte:head> <title>API Keys - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>API Keys</Field.Legend>
	<Field.Description>
		You only need the key of the service you use. Google and Anthropic are for
		transformations.
	</Field.Description>
	<Field.Separator />
	<Field.Group>
		<ElevenLabsApiKeyInput />
		<Field.Separator />
		<GroqApiKeyInput />
		<Field.Separator />
		<OpenAiApiKeyInput />
		<Field.Separator />
		<GoogleApiKeyInput />
		<Field.Separator />
		<AnthropicApiKeyInput />
	</Field.Group>
</Field.Set>
