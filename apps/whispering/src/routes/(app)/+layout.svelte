<script lang="ts">
	import * as Sidebar from '@epicenter/ui/sidebar';
	import { listen, type UnlistenFn } from '@tauri-apps/api/event';
	import { onDestroy, onMount } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { goto } from '$app/navigation';
	import { migrateCompressionSettings } from '$lib/migration/migrate-compression-settings';
	import { migrateDeviceNames } from '$lib/migration/migrate-device-names';
	import { migrateOldSettings } from '$lib/migration/migrate-settings';
	import { rpc } from '$lib/query';
	import { restoreManualRecording } from '$lib/query/actions';
	import { recoverInterruptedRecordings } from '$lib/query/interrupted-recordings';
	import { markInterruptedSends } from '$lib/query/interrupted-sends';
	import { syncPendingCard } from '$lib/query/pending-card';
	import { services } from '$lib/services';
	import AppLayout from './_components/AppLayout.svelte';
	import BottomNav from './_components/BottomNav.svelte';
	import VerticalNav from './_components/VerticalNav.svelte';
	import { registerPendingCard } from './_layout-utils/register-pending-card';
	import { registerRecorderWarnings } from './_layout-utils/register-recorder-warnings';
	import { registerRecordingNotice } from './_layout-utils/register-recording-notice';

	// Migrate old monolithic settings blob to per-key stores (one-time, idempotent),
	// then rename a saved device entry listed under a new name (every start,
	// idempotent), then upgrade a stored legacy compression preset (one-time)
	migrateOldSettings()
		.then(migrateDeviceNames)
		.then(migrateCompressionSettings);

	// What was being sent or recorded when the app last closed waits for the
	// user. Before anything here can stop a recording still in progress.
	void markInterruptedSends();
	void recoverInterruptedRecordings();

	let { children } = $props();

	let sidebarOpen = $state(false);
	let unlistenNavigate: UnlistenFn | null = null;

	// Sidebar when wide, bottom bar on narrow viewports (phone, small window).
	const isNarrow = new MediaQuery('(max-width: 767px)');

	$effect(() => {
		const unlisten = services.localShortcutManager.listen();
		return () => unlisten();
	});

	// Recorder warnings for the whole app life, not AppLayout's (which is
	// rebuilt when the window crosses the narrow breakpoint). Once they are
	// heard, a recording a reload lost track of is picked up again.
	$effect(() => registerRecorderWarnings(restoreManualRecording));

	// A clicked notice about a recording (Windows) opens that recording
	$effect(() => registerRecordingNotice());

	// What the user chooses on the pending card (Windows), and the card and
	// the tray's dot kept up to date as recordings start or stop waiting. This
	// never brings the card up: at startup only the dot shows.
	$effect(() => registerPendingCard());
	$effect(() => void syncPendingCard());

	// The clipboard transformation window has no recording state, so this
	// window plays its completion sound (silent during system audio capture)
	$effect(() => {
		if (!window.__TAURI_INTERNALS__) return;
		let disposed = false;
		let unlisten: UnlistenFn | undefined;
		listen('clipboard-transformation-complete', () => {
			// An event can still arrive after cleanup, before unlisten has run
			if (disposed) return;
			rpc.sound.playSoundIfEnabled('transformationComplete');
		})
			.then((fn) => {
				if (disposed) fn();
				else unlisten = fn;
			})
			.catch((error) =>
				console.error('Failed to listen for clipboard transformations:', error),
			);
		return () => {
			disposed = true;
			unlisten?.();
		};
	});

	// Log app started event once on mount
	$effect(() => {
		rpc.analytics.logEvent({ type: 'app_started' });
	});

	// Listen for navigation events from other windows
	onMount(async () => {
		if (!window.__TAURI_INTERNALS__) return;
		unlistenNavigate = await listen<{ path: string }>(
			'navigate-main-window',
			(event) => {
				goto(event.payload.path);
			},
		);
	});

	onDestroy(() => {
		unlistenNavigate?.();
	});
</script>

{#if isNarrow.current}
	<div class="flex h-full min-h-svh flex-col">
		<div class="flex-1 pb-14">
			<AppLayout> {@render children()} </AppLayout>
		</div>
		<BottomNav />
	</div>
{:else}
	<Sidebar.Provider bind:open={sidebarOpen}>
		<VerticalNav />
		<Sidebar.Inset>
			<AppLayout> {@render children()} </AppLayout>
		</Sidebar.Inset>
	</Sidebar.Provider>
{/if}
