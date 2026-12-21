<script module lang="ts">
	import type { Update } from '@tauri-apps/plugin-updater';

	import type { ClosingBlocker } from '$lib/query/unfinished-work';

	export const updateDialog = createUpdateDialog();
	export type UpdateInfo = Pick<
		Update,
		'version' | 'date' | 'body' | 'download' | 'install'
	>;

	/** 'installed' is only seen if the restart after it failed: on Windows the
	 * installer closes the app itself */
	type Phase =
		| 'available'
		| 'downloading'
		| 'downloaded'
		| 'installing'
		| 'installed';

	function createUpdateDialog() {
		let isOpen = $state(false);
		// Raw: it is told apart by identity, and carries what it downloaded
		let update = $state.raw<UpdateInfo | null>(null);
		let phase = $state<Phase>('available');
		let downloaded = $state(0);
		let downloadTotal = $state(0);
		let error = $state<string | null>(null);
		let blocker = $state<ClosingBlocker | null>(null);

		return {
			get isOpen() {
				return isOpen;
			},
			set isOpen(v) {
				isOpen = v;
			},
			get update() {
				return update;
			},
			get phase() {
				return phase;
			},
			/** Null until the size is known */
			get progressPercentage() {
				return downloadTotal > 0
					? Math.min((downloaded / downloadTotal) * 100, 100)
					: null;
			},
			get error() {
				return error;
			},
			/** What kept the downloaded update from being installed */
			get blocker() {
				return blocker;
			},
			/** Opened again for the same update, it shows where that one is */
			open(newUpdate: UpdateInfo) {
				isOpen = true;
				if (newUpdate === update) return;
				update = newUpdate;
				this.enter('available');
			},
			close() {
				isOpen = false;
			},
			enter(
				newPhase: Phase,
				reason: { error?: string; blocker?: ClosingBlocker } = {},
			) {
				phase = newPhase;
				error = reason.error ?? null;
				blocker = reason.blocker ?? null;
				if (newPhase === 'available' || newPhase === 'downloading') {
					downloaded = 0;
					downloadTotal = 0;
				}
			},
			downloadStarted(total: number) {
				downloadTotal = total;
			},
			downloadProgressed(length: number) {
				downloaded += length;
			},
		};
	}
</script>

<script lang="ts">
	import * as Alert from '@epicenter/ui/alert';
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import { Link } from '@epicenter/ui/link';
	import { Progress } from '@epicenter/ui/progress';
	import { ScrollArea } from '@epicenter/ui/scroll-area';
	import { Separator } from '@epicenter/ui/separator';
	import AlertTriangleIcon from '@lucide/svelte/icons/alert-triangle';
	import ClockIcon from '@lucide/svelte/icons/clock';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import { relaunch } from '@tauri-apps/plugin-process';
	import DOMPurify from 'dompurify';
	import { marked } from 'marked';
	import { nanoid } from 'nanoid/non-secure';
	import { untrack } from 'svelte';
	import { extractErrorMessage } from 'wellcrafted/error';
	import { Err, tryAsync } from 'wellcrafted/result';
	import { rpc } from '$lib/query';
	import { releaseAppClosing } from '$lib/query/app-closing';
	import { claimAppClosing } from '$lib/query/unfinished-work';
	import { releaseUrl } from '$lib/utils/releases';

	function renderMarkdown(markdown: string): string {
		const html = marked.parse(markdown) as string;
		return DOMPurify.sanitize(html);
	}

	const BLOCKER_TEXT = {
		recording: 'A recording is in progress. Install the update once it ends.',
		processing:
			'A recording or text is still being processed. Install the update once that is done.',
		unknown:
			"Couldn't check whether a recording or a transformation is running. Restart Whispering, then update again.",
		closing: 'The update is already being installed.',
	} as const satisfies Record<ClosingBlocker, string>;

	const isBusy = $derived(
		updateDialog.phase === 'downloading' || updateDialog.phase === 'installing',
	);

	/**
	 * Downloads the update if it isn't yet, then installs it and restarts.
	 * Installing closes the app, so it waits for the user to ask again if work
	 * would be cut short, or if the dialog was closed during the download.
	 */
	async function installUpdate() {
		const { update } = updateDialog;
		if (!update || isBusy) return;

		if (updateDialog.phase === 'available') {
			updateDialog.enter('downloading');
			const { error } = await tryAsync({
				try: () =>
					update.download((event) => {
						if (event.event === 'Started') {
							updateDialog.downloadStarted(event.data.contentLength ?? 0);
						} else if (event.event === 'Progress') {
							updateDialog.downloadProgressed(event.data.chunkLength);
						}
					}),
				catch: (error) => Err(extractErrorMessage(error)),
			});
			if (error !== null) {
				updateDialog.enter('available', { error });
				rpc.notify.error({
					title: 'Failed to download update',
					description: error,
				});
				return;
			}
			updateDialog.enter('downloaded');
			if (!updateDialog.isOpen) return;
		}

		const isInstalled = updateDialog.phase === 'installed';
		const waiting = isInstalled ? 'installed' : 'downloaded';
		updateDialog.enter('installing');
		const blocker = await claimAppClosing();
		if (blocker) {
			updateDialog.enter(waiting, { blocker });
			return;
		}
		const { error: installError } = isInstalled
			? { error: null }
			: await tryAsync({
					try: () => update.install(),
					catch: (error) => Err(extractErrorMessage(error)),
				});
		const { error } =
			installError !== null
				? { error: installError }
				: await tryAsync({
						try: () => relaunch(),
						catch: (error) => Err(extractErrorMessage(error)),
					});
		if (error === null) return;
		releaseAppClosing();
		updateDialog.enter(installError !== null ? 'downloaded' : 'installed', {
			error,
		});
		rpc.notify.error({
			title:
				installError !== null
					? 'Failed to install update'
					: 'Failed to restart Whispering',
			description: error,
		});
	}

	// The way back to an update that was downloaded but not installed
	$effect(() => {
		const { update, phase, isOpen } = updateDialog;
		if (isOpen || !update || phase !== 'downloaded') return;
		const id = nanoid();
		untrack(() => {
			rpc.notify.info({
				id,
				title: `Update ${update.version} is downloaded`,
				description: 'Installing it restarts Whispering.',
				action: {
					type: 'button',
					label: 'View Update',
					onClick: () => updateDialog.open(update),
				},
				persist: true,
			});
		});
		return () => rpc.notify.dismiss(id);
	});
</script>

<Dialog.Root bind:open={updateDialog.isOpen}>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Update Available</Dialog.Title>
			<Dialog.Description>
				Version {updateDialog.update?.version} is ready to install
				{#if updateDialog.update?.date}
					&middot; {new Date(updateDialog.update.date).toLocaleDateString()}
				{/if}
				{#if updateDialog.update?.version}
					&middot;
					<Link
						href={releaseUrl(updateDialog.update.version)}
						target="_blank"
						rel="noopener noreferrer"
					>
						View release notes
					</Link>
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		{#if updateDialog.update?.body}
			<ScrollArea class="max-h-[300px]">
				<div class="prose prose-sm max-w-none pr-4">
					{@html renderMarkdown(updateDialog.update.body)}
				</div>
			</ScrollArea>
			<Separator />
		{/if}

		{#if updateDialog.phase !== 'available'}
			<div class="space-y-2">
				<div
					class="flex items-center justify-between text-sm text-muted-foreground"
				>
					<span>
						{updateDialog.phase === 'downloading'
							? 'Downloading...'
							: 'Download complete'}
					</span>
					{#if updateDialog.phase === 'downloading' && updateDialog.progressPercentage !== null}
						<span class="tabular-nums">
							{Math.round(updateDialog.progressPercentage)}%
						</span>
					{/if}
				</div>
				<Progress
					value={updateDialog.phase === 'downloading'
						? updateDialog.progressPercentage
						: 100}
					max={100}
				/>
			</div>
		{/if}

		{#if updateDialog.blocker}
			<Alert.Root>
				<ClockIcon />
				<Alert.Title>Not installed yet</Alert.Title>
				<Alert.Description>
					{BLOCKER_TEXT[updateDialog.blocker]}
				</Alert.Description>
			</Alert.Root>
		{/if}

		{#if updateDialog.error}
			<Alert.Root variant="destructive">
				<AlertTriangleIcon />
				<Alert.Title>
					{updateDialog.phase === 'available'
						? 'Download failed'
						: updateDialog.phase === 'installed'
							? 'Restart failed'
							: 'Installation failed'}
				</Alert.Title>
				<Alert.Description> {updateDialog.error} </Alert.Description>
			</Alert.Root>
		{/if}

		<Dialog.Footer>
			<Button
				variant="outline"
				onclick={() => updateDialog.close()}
				disabled={isBusy}
			>
				Later
			</Button>
			<Button onclick={installUpdate} disabled={isBusy}>
				{#if updateDialog.phase === 'downloading'}
					Downloading...
				{:else if updateDialog.phase === 'installing'}
					Installing...
				{:else if updateDialog.phase === 'installed'}
					Restart Now
				{:else}
					<DownloadIcon />
					Install and Restart
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
