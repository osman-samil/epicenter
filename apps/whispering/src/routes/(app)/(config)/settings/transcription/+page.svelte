<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import * as Card from '@epicenter/ui/card';
	import * as Field from '@epicenter/ui/field';
	import { Link } from '@epicenter/ui/link';
	import * as Select from '@epicenter/ui/select';
	import { Switch } from '@epicenter/ui/switch';
	import { Textarea } from '@epicenter/ui/textarea';
	import {
		CompressionBody,
		ElevenLabsApiKeyInput,
		GroqApiKeyInput,
		OpenAiApiKeyInput,
	} from '$lib/components/settings';
	import LocalModelSelector from '$lib/components/settings/LocalModelSelector.svelte';
	import TranscriptionServiceSelect from '$lib/components/settings/TranscriptionServiceSelect.svelte';
	import { SUPPORTED_LANGUAGES_OPTIONS } from '$lib/constants/languages';
	import { TRANSCRIPTION } from '$lib/constants/transcription';
	import { MOONSHINE_MODELS } from '$lib/services/transcription/local/moonshine';
	import { PARAKEET_MODELS } from '$lib/services/transcription/local/parakeet';
	import { WHISPER_MODELS } from '$lib/services/transcription/local/whispercpp';
	import { deviceConfig } from '$lib/state/device-config.svelte';
	import { settings } from '$lib/state/settings.svelte';

	/**
	 * Feature capabilities for the currently selected transcription service.
	 * Used to conditionally disable UI fields that aren't supported by the service.
	 */
	const currentServiceCapabilities = $derived(
		TRANSCRIPTION[settings.get('transcription.service')].capabilities,
	);

	// Model options arrays — derived from the single TRANSCRIPTION record
	const openaiModelItems = TRANSCRIPTION.OpenAI.models.map((model) => ({
		value: model.name,
		label: model.name,
		...model,
	}));

	const groqModelItems = TRANSCRIPTION.Groq.models.map((model) => ({
		value: model.name,
		label: model.name,
		...model,
	}));

	const elevenlabsModelItems = TRANSCRIPTION.ElevenLabs.models.map((model) => ({
		value: model.name,
		label: model.name,
		...model,
	}));

	// Selected labels for select triggers
	const openaiModelLabel = $derived(
		openaiModelItems.find(
			(i) => i.value === settings.get('transcription.openai.model'),
		)?.label,
	);

	const groqModelLabel = $derived(
		groqModelItems.find(
			(i) => i.value === settings.get('transcription.groq.model'),
		)?.label,
	);

	const elevenlabsModelLabel = $derived(
		elevenlabsModelItems.find(
			(i) => i.value === settings.get('transcription.elevenlabs.model'),
		)?.label,
	);

	// Second language for scribe_v3, e.g. Turkish dictation with English terms
	const secondaryLanguageItems = [
		{ value: 'none', label: 'Yok' },
		...SUPPORTED_LANGUAGES_OPTIONS.filter((i) => i.value !== 'auto'),
	];
	const secondaryLanguageLabel = $derived(
		secondaryLanguageItems.find(
			(i) =>
				i.value === settings.get('transcription.elevenlabs.secondaryLanguage'),
		)?.label,
	);

	const numbersFormatItems = [
		{ value: 'auto', label: 'Modele bırak' },
		{ value: 'digits', label: 'Rakamla (42)' },
		{ value: 'words', label: 'Yazıyla (kırk iki)' },
	] as const;
	const numbersFormatLabel = $derived(
		numbersFormatItems.find(
			(i) => i.value === settings.get('transcription.elevenlabs.numbersFormat'),
		)?.label,
	);

	const isScribeV3 = $derived(
		settings.get('transcription.elevenlabs.model') === 'scribe_v3',
	);

	const outputLanguageLabel = $derived(
		SUPPORTED_LANGUAGES_OPTIONS.find(
			(i) => i.value === settings.get('transcription.language'),
		)?.label,
	);
</script>

<svelte:head> <title>Yazıya çevirme ayarları - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>Yazıya çevirme</Field.Legend>
	<Field.Description>
		Kayıtların nasıl yazıya çevrileceğini ayarlayın.
	</Field.Description>
	<Field.Separator />
	<Field.Group>
		<TranscriptionServiceSelect
			id="selected-transcription-service"
			label="Yazıya çevirme servisi"
			bind:selected={() => settings.get('transcription.service'),
				(selected) =>
					settings.set('transcription.service', selected)}
		/>

		{#if settings.get('transcription.service') === 'OpenAI'}
			<Field.Field>
				<Field.Label for="openai-model">OpenAI modeli</Field.Label>
				<Select.Root
					type="single"
					bind:value={() => settings.get('transcription.openai.model'),
						(v) => settings.set('transcription.openai.model', v)}
				>
					<Select.Trigger id="openai-model" class="w-full">
						{openaiModelLabel ?? 'Model seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each openaiModelItems as item}
							<Select.Item value={item.value} label={item.label}>
								{@render renderModelOption({ item })}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
				<Field.Description>
					Modellerin ayrıntıları: <Link
						href="https://platform.openai.com/docs/guides/speech-to-text"
						target="_blank"
						rel="noopener noreferrer"
					>
						OpenAI belgeleri
					</Link>
				</Field.Description>
			</Field.Field>
			<OpenAiApiKeyInput />
		{:else if settings.get('transcription.service') === 'Groq'}
			<Field.Field>
				<Field.Label for="groq-model">Groq modeli</Field.Label>
				<Select.Root
					type="single"
					bind:value={() => settings.get('transcription.groq.model'),
						(v) => settings.set('transcription.groq.model', v)}
				>
					<Select.Trigger id="groq-model" class="w-full">
						{groqModelLabel ?? 'Model seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each groqModelItems as item}
							<Select.Item value={item.value} label={item.label}>
								{@render renderModelOption({ item })}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
				<Field.Description>
					Modellerin ayrıntıları: <Link
						href="https://console.groq.com/docs/speech-to-text"
						target="_blank"
						rel="noopener noreferrer"
					>
						Groq belgeleri
					</Link>
				</Field.Description>
			</Field.Field>
			<GroqApiKeyInput />
		{:else if settings.get('transcription.service') === 'ElevenLabs'}
			<Field.Field>
				<Field.Label for="elevenlabs-model">ElevenLabs modeli</Field.Label>
				<Select.Root
					type="single"
					bind:value={() => settings.get('transcription.elevenlabs.model'),
						(v) => settings.set('transcription.elevenlabs.model', v)}
				>
					<Select.Trigger id="elevenlabs-model" class="w-full">
						{elevenlabsModelLabel ?? 'Model seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each elevenlabsModelItems as item}
							<Select.Item value={item.value} label={item.label}>
								{@render renderModelOption({ item })}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
				<Field.Description>
					Modellerin ayrıntıları: <Link
						href="https://elevenlabs.io/docs/capabilities/speech-to-text"
						target="_blank"
						rel="noopener noreferrer"
					>
						ElevenLabs belgeleri
					</Link>
				</Field.Description>
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="elevenlabs-no-verbatim">
						Dolgu sözlerini çıkar
					</Field.Label>
					<Field.Description>
						"Eee", "hmm" gibi dolgu sözlerini, yarım kalan başlangıçları ve
						gülme gibi sesleri yazmaz. scribe_v3 ve scribe_v2 ile çalışır.
					</Field.Description>
				</Field.Content>
				<Switch
					id="elevenlabs-no-verbatim"
					bind:checked={() => settings.get('transcription.elevenlabs.noVerbatim'),
						(v) => settings.set('transcription.elevenlabs.noVerbatim', v)}
				/>
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="elevenlabs-diarize">Konuşmacıları ayır</Field.Label>
					<Field.Description>
						Hangi sözü kimin söylediğini belirler. Konuşmacı etiketleri için
						gerekir.
					</Field.Description>
				</Field.Content>
				<Switch
					id="elevenlabs-diarize"
					bind:checked={() => settings.get('transcription.elevenlabs.diarize'),
						(v) => settings.set('transcription.elevenlabs.diarize', v)}
				/>
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="elevenlabs-label-speakers">
						Konuşmacıları etiketle
					</Field.Label>
					<Field.Description>
						Birden çok kişi konuşuyorsa her söz S1, S2 diye başlar. Tek kişilik
						kayıtlar düz metin kalır.
					</Field.Description>
				</Field.Content>
				<Switch
					id="elevenlabs-label-speakers"
					disabled={!settings.get('transcription.elevenlabs.diarize')}
					bind:checked={() =>
						settings.get('transcription.elevenlabs.labelSpeakers'),
						(v) => settings.set('transcription.elevenlabs.labelSpeakers', v)}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="elevenlabs-secondary-language">
					İkinci dil
				</Field.Label>
				<Select.Root
					type="single"
					bind:value={() =>
						settings.get('transcription.elevenlabs.secondaryLanguage'),
						(v) => settings.set('transcription.elevenlabs.secondaryLanguage', v)}
					disabled={!isScribeV3 ||
						settings.get('transcription.language') === 'auto'}
				>
					<Select.Trigger id="elevenlabs-secondary-language" class="w-full">
						{secondaryLanguageLabel ?? 'Dil seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each secondaryLanguageItems as item}
							<Select.Item value={item.value} label={item.label} />
						{/each}
					</Select.Content>
				</Select.Root>
				<Field.Description>
					Konuşmaya başka dilden sözcükler karışıyorsa işe yarar. scribe_v3 ve
					"Otomatik" dışında bir konuşma dili gerektirir.
				</Field.Description>
			</Field.Field>
			<Field.Field>
				<Field.Label for="elevenlabs-numbers-format">Sayılar</Field.Label>
				<Select.Root
					type="single"
					bind:value={() =>
						settings.get('transcription.elevenlabs.numbersFormat'),
						(v) =>
							settings.set(
								'transcription.elevenlabs.numbersFormat',
								v as (typeof numbersFormatItems)[number]['value'],
							)}
					disabled={!isScribeV3}
				>
					<Select.Trigger id="elevenlabs-numbers-format" class="w-full">
						{numbersFormatLabel ?? 'Biçim seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each numbersFormatItems as item}
							<Select.Item value={item.value} label={item.label} />
						{/each}
					</Select.Content>
				</Select.Root>
				<Field.Description>
					Metinde sayıların nasıl yazılacağı. scribe_v3 gerektirir.
				</Field.Description>
			</Field.Field>
			<ElevenLabsApiKeyInput />
		{:else if settings.get('transcription.service') === 'whispercpp'}
			<div class="space-y-4">
				<!-- Whisper Model Selector Component -->
				{#if window.__TAURI_INTERNALS__}
					<LocalModelSelector
						models={WHISPER_MODELS}
						title="Whisper modeli"
						description="Hazır bir model seçin ya da kendi modelinizi gösterin. Modeller internetsiz, bu bilgisayarda çalışır."
						fileSelectionMode="file"
						fileExtensions={['bin', 'gguf', 'ggml']}
						bind:value={() => deviceConfig.get('transcription.whispercpp.modelPath'),
							(v) => deviceConfig.set('transcription.whispercpp.modelPath', v)}
					>
						{#snippet prebuiltFooter()}
							<Field.Description>
								Modeller{' '}
								<Link
									href="https://huggingface.co/ggerganov/whisper.cpp"
									target="_blank"
									rel="noopener noreferrer"
								>
									Hugging Face
								</Link>
								{' '}üzerinden indirilir ve uygulamanın veri klasöründe
								saklanır. Küçültülmüş (quantized) modeller az kalite kaybıyla
								daha az yer kaplar.
							</Field.Description>
						{/snippet}

						{#snippet manualInstructions()}
							<div>
								<p class="text-sm font-medium mb-2">
									<span class="text-muted-foreground">1. adım:</span>
									Bir Whisper modeli indirin
								</p>
								<ul class="ml-6 mt-2 space-y-2 text-sm text-muted-foreground">
									<li class="list-disc">
										Şuraya gidin:{' '}
										<Link
											href="https://huggingface.co/ggerganov/whisper.cpp/tree/main"
											target="_blank"
											rel="noopener noreferrer"
										>
											model deposu
										</Link>
									</li>
									<li class="list-disc">
										Bir model dosyası indirin (örn. yalnız İngilizce için
										ggml-base.en.bin)
									</li>
									<li class="list-disc">
										Küçültülmüş modeller (q5_0, q8_0) az kalite kaybıyla daha az
										yer kaplar
									</li>
								</ul>
							</div>
						{/snippet}
					</LocalModelSelector>
				{/if}
			</div>
		{:else if settings.get('transcription.service') === 'parakeet'}
			<div class="space-y-4">
				<!-- Parakeet Model Selector Component -->
				{#if window.__TAURI_INTERNALS__}
					<LocalModelSelector
						models={PARAKEET_MODELS}
						title="Parakeet modeli"
						description="Parakeet, hızlı çalışan bir NVIDIA NeMo modelidir. İnternetsiz çalışır, dili kendisi algılar; elle dil seçilemez."
						fileSelectionMode="directory"
						bind:value={() => deviceConfig.get('transcription.parakeet.modelPath'),
						(v) => deviceConfig.set('transcription.parakeet.modelPath', v)}
					>
						{#snippet prebuiltFooter()}
							<Field.Description>
								Modeller{' '}
								<Link
									href="https://github.com/EpicenterHQ/epicenter/releases/tag/models/parakeet-tdt-0.6b-v3-int8"
									target="_blank"
									rel="noopener noreferrer"
								>
									GitHub yayınlarından
								</Link>
								{' '}indirilir ve uygulamanın veri klasöründe saklanır. Arşivde
								INT8 ile küçültülmüş NVIDIA Parakeet modeli bulunur; indirilince
								kendiliğinden açılır.
							</Field.Description>
						{/snippet}

						{#snippet manualInstructions()}
							<Card.Root class="bg-muted/50">
								<Card.Content class="p-4">
									<Field.Legend variant="label">
										Parakeet modeli nereden bulunur
									</Field.Legend>
									<ul class="space-y-2 text-sm text-muted-foreground">
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span> "Hazır modeller" sekmesinden indirin </span>
										</li>
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span>
												Ya da buradan indirin:{' '}
												<Link
													href="https://github.com/NVIDIA/NeMo"
													target="_blank"
													rel="noopener noreferrer"
												>
													NVIDIA NeMo
												</Link>
											</span>
										</li>
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span>
												Parakeet modeli, ONNX dosyalarını içeren bir klasördür
											</span>
										</li>
									</ul>
								</Card.Content>
							</Card.Root>
						{/snippet}
					</LocalModelSelector>
				{/if}
			</div>
		{:else if settings.get('transcription.service') === 'moonshine'}
			<div class="space-y-4">
				<!-- Moonshine Model Selector Component -->
				{#if window.__TAURI_INTERNALS__}
					<LocalModelSelector
						models={MOONSHINE_MODELS}
						title="Moonshine modeli"
						description="Moonshine, UsefulSensors'ın verimli ONNX modelidir. Yalnızca İngilizce; hızlı ve küçüktür (~30 MB)."
						fileSelectionMode="directory"
						bind:value={() => deviceConfig.get('transcription.moonshine.modelPath'),
						(v) => deviceConfig.set('transcription.moonshine.modelPath', v)}
					>
						{#snippet prebuiltFooter()}
							<Field.Description>
								Modeller{' '}
								<Link
									href="https://huggingface.co/UsefulSensors/moonshine"
									target="_blank"
									rel="noopener noreferrer"
								>
									Hugging Face
								</Link>
								{' '}üzerinden indirilir ve uygulamanın veri klasöründe
								saklanır. Moonshine, küçültülmüş ONNX modelleri kullanır.
							</Field.Description>
						{/snippet}

						{#snippet manualInstructions()}
							<Card.Root class="bg-muted/50">
								<Card.Content class="p-4">
									<Field.Legend variant="label">
										Moonshine modeli nereden bulunur
									</Field.Legend>
									<ul class="space-y-2 text-sm text-muted-foreground">
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span> "Hazır modeller" sekmesinden indirin </span>
										</li>
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span>
												Ya da buradan indirin:{' '}
												<Link
													href="https://huggingface.co/UsefulSensors/moonshine"
													target="_blank"
													rel="noopener noreferrer"
												>
													Hugging Face'te UsefulSensors
												</Link>
											</span>
										</li>
										<li class="flex items-start gap-2">
											<span
												class="mt-0.5 block size-1.5 rounded-full bg-muted-foreground/50"
											/>
											<span>
												Moonshine modeli, ONNX dosyalarını ve tokenizer'ı içeren
												bir klasördür
											</span>
										</li>
									</ul>
									<div
										class="mt-3 rounded border border-amber-500/20 bg-amber-500/5 p-3"
									>
										<p
											class="text-xs font-medium text-amber-600 dark:text-amber-400"
										>
											Klasör adı kuralı
										</p>
										<p class="mt-1 text-xs text-muted-foreground">
											Model klasörünün adı şöyle olmalı:{' '}
											<code class="rounded bg-muted px-1 py-0.5 font-mono"
												>moonshine-&#123;variant&#125;-&#123;lang&#125;</code
											>
											{' '}(örn.
											<code class="rounded bg-muted px-1 py-0.5 font-mono"
												>moonshine-tiny-en</code
											>,
											{' '}
											<code class="rounded bg-muted px-1 py-0.5 font-mono"
												>moonshine-base-en</code
											>). Modelin yapısını tür (tiny/base) belirler.
										</p>
									</div>
								</Card.Content>
							</Card.Root>
						{/snippet}
					</LocalModelSelector>
				{/if}
			</div>
		{/if}

		<!-- Audio Compression Settings -->
		<CompressionBody />

		<Field.Field>
			<Field.Label for="output-language">Konuşma dili</Field.Label>
			<Select.Root
				type="single"
				bind:value={() => settings.get('transcription.language'),
					(v) => settings.set('transcription.language', v)}
				disabled={!currentServiceCapabilities.supportsLanguage}
			>
				<Select.Trigger id="output-language" class="w-full">
					{outputLanguageLabel ?? 'Dil seçin'}
				</Select.Trigger>
				<Select.Content>
					{#each SUPPORTED_LANGUAGES_OPTIONS as item}
						<Select.Item value={item.value} label={item.label} />
					{/each}
				</Select.Content>
			</Select.Root>
			{#if !currentServiceCapabilities.supportsLanguage}
				<Field.Description>
					{settings.get('transcription.service') ===
					'moonshine'
						? 'Moonshine yalnızca İngilizce anlar'
						: 'Parakeet dili kendisi algılar'}
				</Field.Description>
			{/if}
		</Field.Field>

		<Field.Field>
			<Field.Label for="transcription-prompt">İpucu metni</Field.Label>
			<Textarea
				id="transcription-prompt"
				placeholder="örn. Kuantum fiziği dersi; 'özdeğer' ve 'Schrödinger' gibi terimler geçiyor"
				disabled={!currentServiceCapabilities.supportsPrompt}
				bind:value={() => settings.get('transcription.prompt'),
					(value) => settings.set('transcription.prompt', value)}
			/>
			<Field.Description>
				{currentServiceCapabilities.supportsPrompt
					? 'Servisin özel adları, terimleri ve konuyu daha iyi tanımasına yardım eder. Metni sonradan değiştirmek için Dönüşümler sayfasını kullanın.'
					: 'Seçili servis ipucu metni kabul etmiyor'}
			</Field.Description>
		</Field.Field>
	</Field.Group>
</Field.Set>

{#snippet renderModelOption({
	item,
}: {
	item: {
		name: string;
		description: string;
		cost: string;
	};
})}
	<div class="flex flex-col gap-1 py-1">
		<div class="font-medium">{item.name}</div>
		<div class="text-sm text-muted-foreground">{item.description}</div>
		<Badge variant="outline" class="text-xs">{item.cost}</Badge>
	</div>
{/snippet}
