<script lang="ts">
	import * as Alert from '@epicenter/ui/alert';
	import * as Field from '@epicenter/ui/field';
	import { Link } from '@epicenter/ui/link';
	import * as Select from '@epicenter/ui/select';
	import InfoIcon from '@lucide/svelte/icons/info';
	import { RECORDING_MODE_OPTIONS } from '$lib/constants/audio';
	import { asDeviceIdentifier } from '$lib/services/types';
	import { deviceConfig } from '$lib/state/device-config.svelte';
	import { settings } from '$lib/state/settings.svelte';
	import {
		COMPRESSION_RECOMMENDED_MESSAGE,
		isCompressionRecommended,
	} from '$routes/(app)/_layout-utils/check-ffmpeg';
	import DesktopOutputFolder from './DesktopOutputFolder.svelte';
	import ManualSelectRecordingDevice from './ManualSelectRecordingDevice.svelte';
	import VadSelectRecordingDevice from './VadSelectRecordingDevice.svelte';

	// Derived labels for select triggers
	const recordingModeLabel = $derived(
		RECORDING_MODE_OPTIONS.find(
			(o) => o.value === settings.get('recording.mode'),
		)?.label,
	);

</script>

<svelte:head> <title>Recording Settings - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>Recording</Field.Legend>
	<Field.Description>
		Configure your Divit recording preferences.
	</Field.Description>
	<Field.Separator />
	<Field.Group>
		<Field.Field>
			<Field.Label for="recording-mode">Recording Mode</Field.Label>
			<Select.Root
				type="single"
				bind:value={() => settings.get('recording.mode'),
					(selected) => {
						if (selected) settings.set('recording.mode', selected);
					}}
			>
				<Select.Trigger id="recording-mode" class="w-full">
					{recordingModeLabel ?? 'Select a recording mode'}
				</Select.Trigger>
				<Select.Content>
					{#each RECORDING_MODE_OPTIONS as item}
						<Select.Item value={item.value} label={item.label} />
					{/each}
				</Select.Content>
			</Select.Root>
			<Field.Description>
				Choose how you want to activate recording:
				{RECORDING_MODE_OPTIONS.map(
					(option) => option.label.toLowerCase(),
				).join(', ')}
			</Field.Description>
		</Field.Field>

		{#if window.__TAURI_INTERNALS__ && settings.get('recording.mode') === 'manual'}
			{#if isCompressionRecommended()}
				<Alert.Root class="border-blue-500/20 bg-blue-500/5">
					<InfoIcon class="size-4 text-blue-600 dark:text-blue-400" />
					<Alert.Title class="text-blue-600 dark:text-blue-400">
						Enable Compression for Faster Uploads
					</Alert.Title>
					<Alert.Description>
						{COMPRESSION_RECOMMENDED_MESSAGE}
						<Link
							href="/settings/transcription"
							class="font-medium underline underline-offset-4 hover:text-blue-700 dark:hover:text-blue-300"
						>
							Enable in Transcription Settings →
						</Link>
					</Alert.Description>
				</Alert.Root>
			{/if}

		{/if}

		{#if settings.get('recording.mode') === 'manual'}
			<ManualSelectRecordingDevice
				bind:selected={() => {
					const selected = deviceConfig.get('recording.cpal.deviceId');
					return selected ? asDeviceIdentifier(selected) : null;
					},
					(selected) => deviceConfig.set('recording.cpal.deviceId', selected)}
			/>
		{:else if settings.get('recording.mode') === 'vad'}
			<VadSelectRecordingDevice
				bind:selected={() => {
					const selected = deviceConfig.get('recording.navigator.deviceId');
					return selected ? asDeviceIdentifier(selected) : null;
					},
					(selected) =>
						deviceConfig.set('recording.navigator.deviceId', selected)}
			/>
		{/if}

		{#if window.__TAURI_INTERNALS__ && settings.get('recording.mode') === 'manual'}
			<Field.Field>
				<Field.Label for="output-folder">Recording Output Folder</Field.Label>
				<DesktopOutputFolder></DesktopOutputFolder>
				<Field.Description>
					Choose where to save your recordings. Default location is secure and
					managed by the app.
				</Field.Description>
			</Field.Field>
		{/if}
	</Field.Group>
</Field.Set>
