<script lang="ts">
	import * as Alert from '@epicenter/ui/alert';
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import { Checkbox } from '@epicenter/ui/checkbox';
	import * as Field from '@epicenter/ui/field';
	import { Link } from '@epicenter/ui/link';
	import { cn } from '@epicenter/ui/utils';
	import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
	import { createQuery } from '@tanstack/svelte-query';
	import {
		activePreset,
		COMPRESSION_PRESETS,
		type CompressionPresetKey,
		presetTooltip,
		trimmingNote,
	} from '$lib/constants/compression-presets';
	import { desktopRpc } from '$lib/query/desktop';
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
					Choose a preset.
					{trimmingNote(settings.get('transcription.compressionOptions'))}
				</Field.Description>
			</Field.Set>
		</Field.Group>
	{/if}

	<!-- FFmpeg Installation Warning -->
	{#if !isFfmpegInstalled && !isFfmpegCheckLoading}
		<Alert.Root variant="warning">
			<AlertTriangle class="size-4" />
			<Alert.Title>FFmpeg Required</Alert.Title>
			<Alert.Description>
				Audio compression needs FFmpeg, which is missing. <Link
					href="/install-ffmpeg"
					class="font-medium underline underline-offset-4"
					>Fix FFmpeg</Link
				> to enable this feature.
			</Alert.Description>
		</Alert.Root>
	{/if}
</Field.Group>
