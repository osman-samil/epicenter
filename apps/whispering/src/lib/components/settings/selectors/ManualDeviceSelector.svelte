<script lang="ts">
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as Command from '@epicenter/ui/command';
	import { useCombobox } from '@epicenter/ui/hooks';
	import * as Popover from '@epicenter/ui/popover';
	import { Spinner } from '@epicenter/ui/spinner';
	import { cn } from '@epicenter/ui/utils';
	import CheckIcon from '@lucide/svelte/icons/check';
	import MicIcon from '@lucide/svelte/icons/mic';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import { createQuery } from '@tanstack/svelte-query';
	import { rpc } from '$lib/query';
	import { DEFAULT_DEVICE_LABEL } from '$lib/services/desktop/recorder/cpal';
	import type { DeviceIdentifier } from '$lib/services/types';
	import { deviceConfig } from '$lib/state/device-config.svelte';

	const combobox = useCombobox();

	const selectedMethod = $derived(deviceConfig.get('recording.method'));

	// Get the device ID for the current method
	const selectedDeviceId = $derived(
		deviceConfig.get(`recording.${selectedMethod}.deviceId`),
	);

	// Where CPAL has a default device, no selection means that one
	const defaultDeviceLabel = $derived(
		window.__TAURI_INTERNALS__ && selectedMethod === 'cpal'
			? DEFAULT_DEVICE_LABEL
			: null,
	);

	const isDeviceSelected = $derived(!!selectedDeviceId || !!defaultDeviceLabel);

	// Recording method options with descriptions
	const RECORDING_METHODS = {
		cpal: {
			label: 'CPAL',
			description: 'Native audio recording with low latency',
			badge: 'Recommended',
			isAvailable: window.__TAURI_INTERNALS__, // Desktop only
		},
		ffmpeg: {
			label: 'FFmpeg',
			description: 'Customizable command-line recording',
			badge: 'Advanced',
			isAvailable: window.__TAURI_INTERNALS__, // Desktop only
		},
		navigator: {
			label: 'Navigator',
			description: 'Browser MediaRecorder API',
			badge: 'Universal',
			isAvailable: true, // Always available
		},
	} as const;

	const getDevicesQuery = createQuery(() => ({
		...rpc.recorder.enumerateDevices.options,
		enabled: combobox.open,
	}));

	$effect(() => {
		if (getDevicesQuery.isError) {
			rpc.notify.warning(getDevicesQuery.error);
		}
	});
</script>

{#snippet deviceItem(id: DeviceIdentifier | null, label: string)}
	{@const isSelected = (selectedDeviceId || null) === id}
	<!-- Choosing the chosen one clears the choice, unless a default records in
	its place: that one adds the computer's sound -->
	<Command.Item
		value={`device-${id ?? 'default'} ${label}`}
		onSelect={() =>
			deviceConfig.set(
				`recording.${selectedMethod}.deviceId`,
				isSelected && !defaultDeviceLabel ? null : id,
			)}
		class="flex items-center gap-3 px-3 py-2"
	>
		<CheckIcon
			class={cn('size-4 shrink-0', isSelected ? 'opacity-100' : 'opacity-0')}
		/>
		<span class="flex-1 text-sm">{label}</span>
	</Command.Item>
{/snippet}

<Popover.Root bind:open={combobox.open}>
	<Popover.Trigger bind:ref={combobox.triggerRef}>
		{#snippet child({ props })}
			<Button
				{...props}
				tooltip={isDeviceSelected
					? `Recording via ${RECORDING_METHODS[selectedMethod].label} - Change device or method`
					: `Select recording device (${RECORDING_METHODS[selectedMethod].label} method)`}
				role="combobox"
				aria-expanded={combobox.open}
				variant="ghost"
				size="icon"
			>
				{#if isDeviceSelected}
					<MicIcon class="size-4 text-green-500" />
				{:else}
					<MicIcon class="size-4 text-warning" />
				{/if}
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content class="p-0">
		<Command.Root loop>
			<Command.Input placeholder="Search devices and methods..." />
			<Command.List class="max-h-[40vh]">
				<Command.Empty>No recording devices found.</Command.Empty>

				<!-- Recording Method Selection -->
				<Command.Group heading="Recording Method">
					{#each Object.entries(RECORDING_METHODS) as [ methodKey, method ]}
						{@const isSelected = selectedMethod === methodKey}
						{#if method.isAvailable}
							<Command.Item
								value={`method-${methodKey} ${method.label} ${method.description}`}
								onSelect={() => {
						deviceConfig.set(
										'recording.method',
										methodKey as keyof typeof RECORDING_METHODS,
									);
									// The device query follows the method: its own list
									// loads under its own key
								}}
								class="flex items-center gap-3 px-3 py-2"
							>
								<CheckIcon
									class={cn(
										'size-4 shrink-0',
										isSelected ? 'opacity-100' : 'opacity-0',
									)}
								/>
								<div class="flex-1 min-w-0">
									<div class="flex items-center gap-2">
										<span class="font-medium text-sm">{method.label}</span>
										<Badge
											variant={isSelected ? 'default' : 'secondary'}
											class="text-xs"
										>
											{method.badge}
										</Badge>
									</div>
									<p class="text-xs text-muted-foreground mt-1">
										{method.description}
									</p>
								</div>
							</Command.Item>
						{/if}
					{/each}
				</Command.Group>

				<Command.Separator />

				<!-- Device Selection -->
				<Command.Group heading="Recording Device">
					{#if getDevicesQuery.isPending}
						<div class="p-4 text-center text-sm text-muted-foreground">
							Loading devices...
						</div>
					{:else if getDevicesQuery.isError}
						<div class="p-4 text-center text-sm text-destructive">
							{getDevicesQuery.error.title}
						</div>
					{:else}
						{#if defaultDeviceLabel}
							{@render deviceItem(null, defaultDeviceLabel)}
						{/if}
						{#each getDevicesQuery.data as device (device.id)}
							{@render deviceItem(device.id, device.label)}
						{/each}
					{/if}
				</Command.Group>
				<Command.Separator />
				<Command.Group>
					<Command.Item
						onSelect={() => {
							getDevicesQuery.refetch();
						}}
					>
						{#if getDevicesQuery.isRefetching}
							<Spinner />
						{:else}
							<RefreshCwIcon class="size-4" />
						{/if}
						Refresh devices
					</Command.Item>
				</Command.Group>
			</Command.List>
		</Command.Root>
	</Popover.Content>
</Popover.Root>
