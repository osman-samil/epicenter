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

<svelte:head> <title>API anahtarları - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>API anahtarları</Field.Legend>
	<Field.Description>
		Yalnızca kullandığınız servisin anahtarı yeter. Google ve Anthropic
		dönüşümler içindir.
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
