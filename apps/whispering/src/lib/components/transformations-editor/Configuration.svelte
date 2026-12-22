<script lang="ts">
	import * as Accordion from '@epicenter/ui/accordion';
	import * as Alert from '@epicenter/ui/alert';
	import { Button } from '@epicenter/ui/button';
	import * as Card from '@epicenter/ui/card';
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import * as Select from '@epicenter/ui/select';
	import { Separator } from '@epicenter/ui/separator';
	import { Switch } from '@epicenter/ui/switch';
	import { Textarea } from '@epicenter/ui/textarea';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import { nanoid } from 'nanoid/non-secure';
	import { slide } from 'svelte/transition';
	import {
		AnthropicApiKeyInput,
		CustomEndpointInput,
		GoogleApiKeyInput,
		GroqApiKeyInput,
		OpenAiApiKeyInput,
		OpenRouterApiKeyInput,
	} from '$lib/components/settings';
	import { TRANSFORMATION_STEP_TYPE_OPTIONS } from '$lib/constants/database';
	import {
		INFERENCE,
		INFERENCE_PROVIDER_OPTIONS,
		type InferenceProviderId,
	} from '$lib/constants/inference';
	import {
		generateDefaultStep,
		type TransformationStep,
	} from '$lib/state/transformation-steps.svelte';
	import type { Transformation } from '$lib/state/transformations.svelte';

	// Derived labels for select triggers
	const stepTypeLabel = (type: string) =>
		TRANSFORMATION_STEP_TYPE_OPTIONS.find((o) => o.value === type)?.label;
	const providerLabel = (provider: string) =>
		INFERENCE[provider as InferenceProviderId]?.label;

	let {
		transformation = $bindable(),
		steps = $bindable(),
	}: {
		transformation: Transformation;
		steps: TransformationStep[];
	} = $props();

	/** Update a single field on a step by index. */
	function updateStep(index: number, patch: Partial<TransformationStep>) {
		steps = steps.map((s, i) => (i === index ? { ...s, ...patch } : s));
	}

	function addStep() {
		steps = [
			...steps,
			generateDefaultStep({
				transformationId: transformation.id,
				order: steps.length,
			}),
		];
	}

	function removeStep(index: number) {
		steps = steps.filter((_, i) => i !== index);
	}

	function duplicateStep(index: number) {
		const stepToDuplicate = steps[index];
		if (!stepToDuplicate) return;
		steps = [
			...steps.slice(0, index + 1),
			{ ...stepToDuplicate, id: nanoid() },
			...steps.slice(index + 1),
		];
	}
</script>

<div class="flex flex-col gap-6 overflow-y-auto h-full px-2">
	<SectionHeader.Root>
		<SectionHeader.Title>Dönüşüm ayarları</SectionHeader.Title>
		<SectionHeader.Description>
			Dönüşümün başlığını, açıklamasını ve metni işleyecek adımları ayarlayın
		</SectionHeader.Description>
	</SectionHeader.Root>

	<Separator />

	<section class="space-y-4">
		<Field.Field>
			<Field.Label for="title">Başlık</Field.Label>
			<Input
				id="title"
				value={transformation.title}
				oninput={(e) => {
					transformation = {
						...transformation,
						title: e.currentTarget.value,
					};
				}}
				placeholder="örn. Toplantı notlarını düzenle"
			/>
			<Field.Description>
				Dönüşümün ne yaptığını anlatan kısa bir ad
			</Field.Description>
		</Field.Field>
		<Field.Field>
			<Field.Label for="description">Açıklama</Field.Label>
			<Textarea
				id="description"
				value={transformation.description}
				oninput={(e) => {
					transformation = {
						...transformation,
						description: e.currentTarget.value,
					};
				}}
				placeholder="örn. Toplantı metnini maddelere böler, yapılacakları öne çıkarır"
			/>
			<Field.Description>
				Dönüşümün ne yaptığını ve nerede kullanılacağını yazın
			</Field.Description>
		</Field.Field>
	</section>

	<Separator />

	<section class="space-y-6">
		<h3 class="font-medium">İşlem adımları</h3>
		{#if steps.length === 0}
			<Alert.Root variant="warning">
				<Alert.Title>İlk adımı ekleyin</Alert.Title>
				<Alert.Description>
					Adımlar metni sırayla işler. Metnin nasıl dönüşeceğini belirlemek için
					aşağıdan bir adım ekleyin.
				</Alert.Description>
			</Alert.Root>
		{/if}

		<div class="space-y-4">
			{#each steps as step, index (index)}
				<div
					class="bg-card text-card-foreground flex flex-col gap-6 rounded-xl border py-6 shadow-sm"
					transition:slide
				>
					<Card.Header class="space-y-4">
						<div class="flex items-center justify-between">
							<div class="flex items-center gap-3">
								<Card.Title class="shrink-0 text-xl"
									>{index + 1}. adım:</Card.Title
								>
								<Select.Root
									type="single"
									bind:value={() => step.type,
										(value) => {
											if (value) {
												updateStep(index, { type: value });
											}
										}}
								>
									<Select.Trigger id="step-type" class="h-8">
										{stepTypeLabel(step.type) ?? 'Adım türü seçin'}
									</Select.Trigger>
									<Select.Content>
										{#each TRANSFORMATION_STEP_TYPE_OPTIONS as item}
											<Select.Item value={item.value} label={item.label} />
										{/each}
									</Select.Content>
								</Select.Root>
							</div>
							<div class="flex items-center gap-2">
								<Button
									tooltip="Adımı çoğalt"
									variant="ghost"
									size="icon"
									class="size-8"
									onclick={() => duplicateStep(index)}
								>
									<CopyIcon class="size-4" />
								</Button>
								<Button
									tooltip="Adımı sil"
									variant="ghost"
									size="icon"
									class="size-8"
									onclick={() => removeStep(index)}
								>
									<TrashIcon class="size-4" />
								</Button>
							</div>
						</div>
						{#if step.type === 'prompt_transform'}
							<Card.Description>
								{index === 0
									? "Asıl metni kullanmak için '{{input}}' yazın"
									: `${index}. adımdan gelen metni kullanmak için '{{input}}' yazın`}
							</Card.Description>
						{/if}
					</Card.Header>
					<Card.Content>
						{#if step.type === 'find_replace'}
							<div class="space-y-6">
								<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
									<Field.Field>
										<Field.Label for="findText">Aranacak metin</Field.Label>
										<Input
											id="findText"
											value={step.findText}
											oninput={(e) => {
												updateStep(index, { findText: e.currentTarget.value });
											}}
											placeholder="Metinde aranacak söz ya da kalıp"
										/>
									</Field.Field>
									<Field.Field>
										<Field.Label for="replaceText"
											>Yerine yazılacak metin</Field.Label
										>
										<Input
											id="replaceText"
											value={step.replaceText}
											oninput={(e) => {
												updateStep(index, { replaceText: e.currentTarget.value });
											}}
											placeholder="Bulunanın yerine geçecek metin"
										/>
									</Field.Field>
								</div>
								<Accordion.Root type="single" class="w-full">
									<Accordion.Item class="border-none" value="advanced">
										<Accordion.Trigger class="text-sm">
											Gelişmiş seçenekler
										</Accordion.Trigger>
										<Accordion.Content>
											<Field.Field orientation="horizontal">
												<Switch
													id="useRegex"
													checked={step.useRegex}
													onCheckedChange={(v) => {
														updateStep(index, { useRegex: v });
													}}
												/>
												<Field.Content>
													<Field.Label for="useRegex"
														>Düzenli ifade (regex) kullan</Field.Label
													>
													<Field.Description>
														Aramayı düzenli ifadeyle yapar (ileri düzey)
													</Field.Description>
												</Field.Content>
											</Field.Field>
										</Accordion.Content>
									</Accordion.Item>
								</Accordion.Root>
							</div>
						{:else if step.type === 'prompt_transform'}
							<div class="space-y-6">
								<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
									<Field.Field>
										<Field.Label for="inferenceProvider">Servis</Field.Label>
										<Select.Root
											type="single"
											bind:value={() => step.inferenceProvider,
												(value) => {
													if (value) {
														updateStep(index, { inferenceProvider: value });
													}
												}}
										>
											<Select.Trigger id="inferenceProvider" class="w-full">
												{providerLabel(step.inferenceProvider) ?? 'Servis seçin'}
											</Select.Trigger>
											<Select.Content>
												{#each INFERENCE_PROVIDER_OPTIONS as item}
													<Select.Item value={item.value} label={item.label} />
												{/each}
											</Select.Content>
										</Select.Root>
									</Field.Field>

									{#if step.inferenceProvider === 'OpenAI'}
										<Field.Field>
											<Field.Label for="openaiModel">Model</Field.Label>
											<Select.Root
												type="single"
												bind:value={() => step.openaiModel,
													(value) => {
														if (value) {
															updateStep(index, { openaiModel: value });
														}
													}}
											>
												<Select.Trigger id="openaiModel" class="w-full">
													{step.openaiModel || 'Model seçin'}
												</Select.Trigger>
												<Select.Content>
													{#each INFERENCE.OpenAI.models as model}
														<Select.Item value={model} label={model} />
													{/each}
												</Select.Content>
											</Select.Root>
										</Field.Field>
									{:else if step.inferenceProvider === 'Groq'}
										<Field.Field>
											<Field.Label for="groqModel">Model</Field.Label>
											<Select.Root
												type="single"
												bind:value={() => step.groqModel,
													(value) => {
														if (value) {
															updateStep(index, { groqModel: value });
														}
													}}
											>
												<Select.Trigger id="groqModel" class="w-full">
													{step.groqModel || 'Model seçin'}
												</Select.Trigger>
												<Select.Content>
													{#each INFERENCE.Groq.models as model}
														<Select.Item value={model} label={model} />
													{/each}
												</Select.Content>
											</Select.Root>
										</Field.Field>
									{:else if step.inferenceProvider === 'Anthropic'}
										<Field.Field>
											<Field.Label for="anthropicModel">Model</Field.Label>
											<Select.Root
												type="single"
												bind:value={() => step.anthropicModel,
													(value) => {
														if (value) {
															updateStep(index, { anthropicModel: value });
														}
													}}
											>
												<Select.Trigger id="anthropicModel" class="w-full">
													{step.anthropicModel || 'Model seçin'}
												</Select.Trigger>
												<Select.Content>
													{#each INFERENCE.Anthropic.models as model}
														<Select.Item value={model} label={model} />
													{/each}
												</Select.Content>
											</Select.Root>
										</Field.Field>
									{:else if step.inferenceProvider === 'Google'}
										<Field.Field>
											<Field.Label for="googleModel">Model</Field.Label>
											<Select.Root
												type="single"
												bind:value={() => step.googleModel,
													(value) => {
														if (value) {
															updateStep(index, { googleModel: value });
														}
													}}
											>
												<Select.Trigger id="googleModel" class="w-full">
													{step.googleModel || 'Model seçin'}
												</Select.Trigger>
												<Select.Content>
													{#each INFERENCE.Google.models as model}
														<Select.Item value={model} label={model} />
													{/each}
												</Select.Content>
											</Select.Root>
										</Field.Field>
									{:else if step.inferenceProvider === 'OpenRouter'}
										<Field.Field>
											<Field.Label for="openrouterModel">Model</Field.Label>
											<Input
												id="openrouterModel"
												value={step.openrouterModel}
												oninput={(e) => {
													updateStep(index, { openrouterModel: e.currentTarget.value });
												}}
												placeholder="Model adını girin"
											/>
										</Field.Field>
									{:else if step.inferenceProvider === 'Custom'}
										<div class="space-y-4">
											<Field.Field>
												<Field.Label for="customBaseUrl"
													>API adresi</Field.Label
												>
												<Input
													id="customBaseUrl"
													value={step.customBaseUrl}
													oninput={(e) => {
														updateStep(index, { customBaseUrl: e.currentTarget.value });
													}}
													placeholder="http://localhost:11434/v1"
												/>
												<Field.Description>
													Ayarlardaki varsayılan adresin yerine geçer. Bu adım
													başka bir yerel sunucu kullanacaksa işe yarar.
												</Field.Description>
											</Field.Field>
											<Field.Field>
												<Field.Label for="customModel">Model</Field.Label>
												<Input
													id="customModel"
													value={step.customModel}
													oninput={(e) => {
														updateStep(index, { customModel: e.currentTarget.value });
													}}
													placeholder="llama3.2"
												/>
												<Field.Description>
													Modelin yerel servisinizdeki tam adını girin (görmek
													için:
													<code class="bg-muted px-1 rounded"
														>ollama list</code
													>).
												</Field.Description>
											</Field.Field>
										</div>
									{/if}
								</div>

								<Field.Field>
									<Field.Label for="systemPromptTemplate"
										>Sistem istemi</Field.Label
									>
									<Textarea
										id="systemPromptTemplate"
										value={step.systemPromptTemplate}
										oninput={(e) => {
											updateStep(index, { systemPromptTemplate: e.currentTarget.value });
										}}
										placeholder="Yapay zekânın rolünü ve uzmanlığını yazın. Örn. 'Toplantı notlarını düzenlemekte uzmansın. Metni başlıklara ve maddelere böl.'"
									/>
								</Field.Field>
								<Field.Field>
									<Field.Label for="userPromptTemplate"
										>Kullanıcı istemi</Field.Label
									>
									<Textarea
										id="userPromptTemplate"
										value={step.userPromptTemplate}
										oninput={(e) => {
											updateStep(index, { userPromptTemplate: e.currentTarget.value });
										}}
										placeholder="Yapay zekâya metinle ne yapacağını yazın. Metnin geleceği yere {'{{input}}'} koyun. Örn. 'Bu metni başlıklara böl: {'{{input}}'}'"
									/>
									{#if step.userPromptTemplate && !step.userPromptTemplate.includes('{{input}}')}
										<Field.Description>
											<span class="text-warning font-semibold">
												İsteme {'{{input}}'} eklemeyi unutmayın; metniniz oraya
												yerleşir!
											</span>
										</Field.Description>
									{/if}
								</Field.Field>
								<Accordion.Root type="single" class="w-full">
									<Accordion.Item class="border-none" value="advanced">
										<Accordion.Trigger class="text-sm">
											Gelişmiş seçenekler
										</Accordion.Trigger>
										<Accordion.Content>
											{#if step.inferenceProvider === 'OpenAI'}
												<OpenAiApiKeyInput />
											{:else if step.inferenceProvider === 'Groq'}
												<GroqApiKeyInput />
											{:else if step.inferenceProvider === 'Anthropic'}
												<AnthropicApiKeyInput />
											{:else if step.inferenceProvider === 'Google'}
												<GoogleApiKeyInput />
											{:else if step.inferenceProvider === 'OpenRouter'}
												<OpenRouterApiKeyInput />
											{:else if step.inferenceProvider === 'Custom'}
												<CustomEndpointInput showBaseUrl={false} />
											{/if}
										</Accordion.Content>
									</Accordion.Item>
								</Accordion.Root>
							</div>
						{/if}
					</Card.Content>
				</div>
			{/each}
		</div>

		<Button
			onclick={addStep}
			variant={steps.length === 0 ? 'default' : 'outline'}
			class="w-full"
		>
			<PlusIcon class="size-4" />
			{steps.length === 0
				? 'İlk adımı ekle'
				: 'Adım ekle'}
		</Button>
	</section>
</div>
