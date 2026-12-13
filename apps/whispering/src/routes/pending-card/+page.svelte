<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import CheckIcon from '@lucide/svelte/icons/check';
	import XIcon from '@lucide/svelte/icons/x';
	import { invoke } from '@tauri-apps/api/core';
	import { listen } from '@tauri-apps/api/event';
	import { onMount, tick } from 'svelte';
	import { Err, tryAsync } from 'wellcrafted/result';
	import type { PendingItem } from '$lib/query/pending-card-items';
	import { createPressRules, type Placed, type Target } from './press';

	/**
	 * The pending card (src-tauri/src/pending_card.rs). Only draws the list it
	 * is given and reports what is chosen: the recordings themselves are the
	 * main window's, and nothing here may open the workspace.
	 *
	 * The window around it keeps the mouse and passes on what it does, so that
	 * a click never takes the focus from where the user is typing. Hence no
	 * `hover:` styles here: they wouldn't show.
	 */

	/** Must match `PendingList` in src-tauri/src/pending_card.rs */
	type PendingList = {
		revision: number;
		items: PendingItem[];
		/** Decided about already; the next list says what came of it */
		chosen: string[];
	};
	/** Must match `Pointer` in src-tauri/src/pending_card.rs; physical pixels */
	type Pointer =
		| { kind: 'move' | 'down' | 'up'; x: number; y: number }
		| { kind: 'leave' }
		| { kind: 'wheel'; notches: number };

	let list = $state.raw<PendingList>({ revision: -1, items: [], chosen: [] });
	/** Recordings whose choice the main window didn't take */
	let unanswered = $state.raw<string[]>([]);
	let hovered = $state<HTMLElement | null>(null);
	/** Lists drawn but not yet fitted on screen: nothing can be pressed until
	 * it is clear which buttons have moved */
	let fitting = 0;
	/** The window's height when last fitted */
	let height = 0;
	let scroller: HTMLElement;
	let content: HTMLElement;
	const rules = createPressRules();

	async function draw(next: PendingList) {
		// An older list arriving late: the newer one is drawn already
		if (next.revision < list.revision) return;
		list = next;
		unanswered = unanswered.filter((id) =>
			next.items.some((item) => item.recordingId === id),
		);
		await report();
	}

	/** Says how tall the content is once it is drawn, so the window fits it */
	async function report() {
		const { revision } = list;
		fitting++;
		const { error } = await tryAsync({
			try: async () => {
				await tick();
				// A newer list is being drawn, and reported on its own
				if (revision !== list.revision) return;
				const drawn = content.getBoundingClientRect().height;
				const fitted = await invoke<number | null>('pending_card_drawn', {
					revision,
					height: drawn,
				});
				if (revision !== list.revision) return;
				height = fitted ?? drawn;
				rules.drawn(buttonPlaces());
			},
			catch: (cause) => Err({ cause }),
		});
		fitting--;
		if (error) console.error('[pending card] not reported:', error.cause);
	}

	function buttonPlaces(): Placed[] {
		return [...content.querySelectorAll('button')].map((button) => {
			const { left, right, top, bottom } = button.getBoundingClientRect();
			return {
				...targetOf(button),
				left,
				right,
				top: height - top,
				bottom: height - bottom,
			};
		});
	}

	function targetOf({ dataset }: HTMLElement): Target {
		return {
			action: dataset.action as Target['action'],
			recordingId: dataset.recording ?? null,
			revision: list.revision,
		};
	}

	async function choose(recordingId: string, send: boolean) {
		const { revision } = list;
		list = { ...list, chosen: [...list.chosen, recordingId] };
		unanswered = unanswered.filter((id) => id !== recordingId);
		const { error } = await tryAsync({
			try: () =>
				invoke('choose_pending_recording', { recordingId, send, revision }),
			catch: (cause) => Err({ cause }),
		});
		if (!error) return;
		console.warn('[pending card] choice not taken:', error.cause);
		// On a newer list the recording is asked about afresh
		if (revision !== list.revision) return;
		list = {
			...list,
			chosen: list.chosen.filter((id) => id !== recordingId),
		};
		unanswered = [...unanswered, recordingId];
		await report();
	}

	function onPointer(pointer: Pointer) {
		if (pointer.kind === 'wheel') {
			scroller.scrollTop -= pointer.notches * 80;
			rules.scrolled(buttonPlaces());
			return;
		}
		const element =
			pointer.kind === 'leave'
				? null
				: document.elementFromPoint(
						pointer.x / devicePixelRatio,
						pointer.y / devicePixelRatio,
					);
		// Also while a button pressed on the card is dragged off it
		if (!element) rules.away();
		const button =
			element?.closest<HTMLButtonElement>('button:not(:disabled)') ?? null;
		hovered = button;
		const target = button && targetOf(button);
		if (pointer.kind === 'down') rules.down(fitting > 0 ? null : target);
		if (pointer.kind === 'up' && rules.up(target)) button?.click();
	}

	onMount(() => {
		const unlisten = [
			listen<PendingList>('pending-recordings', ({ payload }) => draw(payload)),
			listen<Pointer>('pending-card-pointer', ({ payload }) =>
				onPointer(payload),
			),
		];
		// Listening first, so no list is missed in between
		Promise.all(unlisten)
			.then(() => invoke<PendingList>('get_pending_recordings'))
			.then(draw)
			// Never drawn, the card doesn't come up and the user is notified
			.catch((error) => console.error('[pending card] not drawn:', error));
		return () => {
			for (const stop of unlisten) void stop.then((fn) => fn());
		};
	});
</script>

<main bind:this={scroller} class="h-screen overflow-y-auto select-none">
	<div bind:this={content} class="flex flex-col gap-3 px-4 pt-3 pb-4">
		<header class="flex items-center justify-between">
			<h1 class="text-sm font-semibold">Onay bekleyen kayıtlar</h1>
			<Button
				variant="ghost"
				size="icon-sm"
				data-action="close"
				aria-label="Kapat"
				class={hovered?.dataset.action === 'close' ? 'bg-accent' : ''}
				onclick={() => invoke('close_pending_card')}
			>
				<XIcon />
			</Button>
		</header>
		{#each list.items as item (item.recordingId)}
			{@const isChosen = list.chosen.includes(item.recordingId)}
			{@const problem = unanswered.includes(item.recordingId)
				? 'Yanıt gelmedi, yeniden deneyin'
				: item.error}
			<section class="flex flex-col gap-1 border-t pt-3">
				<h2 class="text-sm font-medium">{item.title}</h2>
				<p class="text-muted-foreground text-sm">{item.detail}</p>
				{#if problem}
					<p class="text-destructive text-sm">{problem}</p>
				{/if}
				<div class="mt-1 flex items-center gap-2">
					<Button
						size="sm"
						disabled={isChosen}
						data-action="send"
						data-recording={item.recordingId}
						class={hovered?.dataset.action === 'send' &&
						hovered.dataset.recording === item.recordingId
							? 'bg-primary/80'
							: ''}
						onclick={() => choose(item.recordingId, true)}
					>
						<CheckIcon />
						Gönder
					</Button>
					<Button
						variant="outline"
						size="sm"
						disabled={isChosen}
						data-action="decline"
						data-recording={item.recordingId}
						class={hovered?.dataset.action === 'decline' &&
						hovered.dataset.recording === item.recordingId
							? 'bg-accent'
							: ''}
						onclick={() => choose(item.recordingId, false)}
					>
						<XIcon />
						Gönderme
					</Button>
					{#if isChosen}
						<span class="text-muted-foreground text-sm">İletiliyor…</span>
					{/if}
				</div>
			</section>
		{/each}
	</div>
</main>
