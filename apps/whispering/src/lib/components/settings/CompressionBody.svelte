<script lang="ts">
	import * as Alert from '@epicenter/ui/alert';
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import { Checkbox } from '@epicenter/ui/checkbox';
	import * as Field from '@epicenter/ui/field';
	import { Input } from '@epicenter/ui/input';
	import { Link } from '@epicenter/ui/link';
	import { cn } from '@epicenter/ui/utils';
	import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import { createQuery } from '@tanstack/svelte-query';
	import {
		activePreset,
		COMPRESSION_PRESETS,
		type CompressionPresetKey,
		presetTooltip,
		trimmingNote,
	} from '$lib/constants/compression-presets';
	import { desktopRpc } from '$lib/query/desktop';
	import { FFMPEG_DEFAULT_COMPRESSION_OPTIONS } from '$lib/services/desktop/recorder/ffmpeg';
	import { settings } from '$lib/state/settings.svelte';
	import { isCompressionRecommended } from '$routes/(app)/_layout-utils/check-ffmpeg';

	/** Whether a preset's options are the ones set, as its button shows */
	function isPresetActive(presetKey: CompressionPresetKey): boolean {
		return (
			activePreset(settings.get('transcription.compressionOptions')) ===
			presetKey
		);
	}

	// Check if FFmpeg is installed
	const ffmpegQuery = createQuery(
		() => desktopRpc.ffmpeg.checkFfmpegInstalled.options,
	);

	const isFfmpegInstalled = $derived(ffmpegQuery.data ?? false);
	// Without FFmpeg compression can't be turned on, but one left on can
	// always be turned off
	const compressionDisabled = $derived(
		!isFfmpegInstalled && !settings.get('transcription.compressionEnabled'),
	);
	const isFfmpegCheckLoading = $derived(ffmpegQuery.isPending);

	// Show recommended badge if compression is recommended
	const showRecommendedBadge = $derived(isCompressionRecommended());
</script>

<Field.Group>
	<!-- Enable/Disable Toggle -->
	<Field.Field orientation="horizontal">
		<Checkbox
			id="compression-enabled"
			checked={settings.get('transcription.compressionEnabled')}
			onCheckedChange={(checked) =>
				settings.set(
					'transcription.compressionEnabled',
					checked === true,
				)}
			disabled={compressionDisabled}
		/>
		<Field.Content>
			<div class="flex items-center gap-2">
				<Field.Label
					for="compression-enabled"
					class={cn(compressionDisabled && 'text-muted-foreground')}
				>
					Compress audio before transcription
				</Field.Label>
				{#if showRecommendedBadge}
					<Badge variant="secondary" class="text-xs">Recommended</Badge>
				{/if}
			</div>
			<Field.Description>
				Reduce file sizes and trim silence for faster uploads and lower API
				costs
			</Field.Description>
		</Field.Content>
	</Field.Field>

	{#if settings.get('transcription.compressionEnabled')}
		<!-- Preset Selection Badges -->
		<Field.Group>
			<Field.Set>
				<Field.Legend variant="label">Compression Presets</Field.Legend>
				<div class="flex flex-wrap gap-2">
					{#each Object.entries(COMPRESSION_PRESETS) as [ presetKey, preset ]}
						<Button
							tooltip={presetTooltip(preset)}
							variant={isPresetActive(presetKey as CompressionPresetKey)
							? 'default'
							: 'outline'}
							size="sm"
							class={cn(
							'cursor-pointer transition-colors h-auto px-2 py-1',
							isPresetActive(presetKey as CompressionPresetKey)
								? 'hover:bg-primary/90'
								: 'hover:bg-accent hover:text-accent-foreground',
						)}
							onclick={() =>
							settings.set(
								'transcription.compressionOptions',
								preset.options,
							)}
						>
							<span class="mr-1">{preset.icon}</span>
							<span>{preset.label}</span>
						</Button>
					{/each}
				</div>
				<Field.Description>
					Choose a preset or customize FFmpeg options below.
					{trimmingNote(settings.get('transcription.compressionOptions'))}
				</Field.Description>
			</Field.Set>

			<!-- Custom Options Input -->
			<Field.Field>
				<Field.Label for="compression-options">Custom Options</Field.Label>
				<div class="flex gap-2">
					<Input
						id="compression-options"
						value={settings.get('transcription.compressionOptions')}
						oninput={(e) =>
						settings.set(
							'transcription.compressionOptions',
							e.currentTarget.value,
						)}
						placeholder={FFMPEG_DEFAULT_COMPRESSION_OPTIONS}
						class="flex-1"
					/>
					{#if settings.get('transcription.compressionOptions') !== FFMPEG_DEFAULT_COMPRESSION_OPTIONS}
						<Button
							tooltip="Reset to default"
							variant="ghost"
							size="icon"
							class="h-9 w-9"
							onclick={() => {
							settings.set(
								'transcription.compressionOptions',
								FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
							);
						}}
						>
							<RotateCcw class="h-3 w-3" />
						</Button>
					{/if}
				</div>
				<Field.Description>
					FFmpeg compression options. Changes here will be reflected in
					real-time during transcription.
				</Field.Description>
			</Field.Field>
		</Field.Group>

		<!-- Command Preview -->
		<div class="text-xs text-muted-foreground">
			<p class="font-medium mb-1">Command Preview:</p>
			<code class="bg-muted rounded px-2 py-1 text-xs break-all block">
				ffmpeg -i input.wav
				{settings.get('transcription.compressionOptions')}
				output.opus
			</code>
		</div>
	{/if}

	<!-- FFmpeg Installation Warning -->
	{#if !isFfmpegInstalled && !isFfmpegCheckLoading}
		<Alert.Root variant="warning">
			<AlertTriangle class="size-4" />
			<Alert.Title>FFmpeg Required</Alert.Title>
			<Alert.Description>
				Audio compression requires FFmpeg to be installed on your system. <Link
					href="/install-ffmpeg"
					class="font-medium underline underline-offset-4"
					>Install FFmpeg</Link
				> to enable this feature.
			</Alert.Description>
		</Alert.Root>
	{/if}
</Field.Group>
