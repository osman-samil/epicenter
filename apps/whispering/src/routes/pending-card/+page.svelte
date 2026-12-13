<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import RotateCwIcon from '@lucide/svelte/icons/rotate-cw';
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
	 * One short line per recording. What else there is to say comes up in that
	 * line's place under the mouse, so nothing moves or grows meanwhile.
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
	/** Where the mouse is on the card, if it is: up from the bottom, as that
	 * edge stays put on the screen when the card grows or shrinks */
	let mouse: { x: number; up: number } | null = null;
	/** The button under the mouse, and the recording whose row it is in */
	let hovered = $state<HTMLButtonElement | null>(null);
	let hoveredRow = $state<string | null>(null);
	/** Lists drawn but not yet fitted on screen: nothing can be pressed until
	 * it is clear which buttons have moved */
	let fitting = 0;
	/** The window's height when last fitted */
	let height = 0;
	let root: HTMLElement;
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
				findHovered();
			},
			catch: (cause) => Err({ cause }),
		});
		fitting--;
		if (error) console.error('[pending card] not reported:', error.cause);
	}

	function buttonPlaces(): Placed[] {
		return [...root.querySelectorAll('button')].map((button) => {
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

	/**
	 * Works out what is under the mouse. Not only when it moves: what sending
	 * does is said for the button under it, also for one that came there by
	 * itself. Returns whether the mouse is on the card.
	 */
	function findHovered(): boolean {
		const element =
			mouse && document.elementFromPoint(mouse.x, height - mouse.up);
		hovered =
			element?.closest<HTMLButtonElement>('button:not(:disabled)') ?? null;
		hoveredRow =
			element?.closest<HTMLElement>('[data-row]')?.dataset.row ?? null;
		return element !== null;
	}

	function onPointer(pointer: Pointer) {
		if (pointer.kind === 'wheel') {
			scroller.scrollTop -= pointer.notches * 80;
			rules.scrolled(buttonPlaces());
			findHovered();
			return;
		}
		mouse =
			pointer.kind === 'leave'
				? null
				: {
						x: pointer.x / devicePixelRatio,
						up: height - pointer.y / devicePixelRatio,
					};
		// Also while a button pressed on the card is dragged off it
		if (!findHovered()) rules.away();
		const target = hovered && targetOf(hovered);
		if (pointer.kind === 'down') rules.down(fitting > 0 ? null : target);
		if (pointer.kind === 'up' && rules.up(target)) hovered?.click();
	}

	const isHovered = (action: Target['action'], recordingId?: string) =>
		hovered?.dataset.action === action &&
		hovered.dataset.recording === recordingId;

	/** What a recording's line says in place of when it was made and how long
	 * it is, if anything */
	function hintOf(item: PendingItem): string | undefined {
		const id = item.recordingId;
		if (list.chosen.includes(id)) return 'İletiliyor…';
		if (isHovered('send', id)) return item.sendHint;
		if (isHovered('decline', id)) return 'Bir daha sorma';
		if (isHovered('close') && item === list.items.at(-1)) return 'Kapat';
		if (unanswered.includes(id)) return 'Yanıt gelmedi';
		if (hoveredRow === id) return item.error ?? item.reason;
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

<!-- The window is resized first, and what is drawn in it a moment later -->
<svelte:window onresize={findHovered} />

<main bind:this={root} class="relative h-screen select-none">
	<div
		bind:this={scroller}
		class="h-full overflow-y-auto [scrollbar-width:none]"
	>
		<!-- On the right, room for the button that closes the card -->
		<div bind:this={content} class="flex flex-col gap-1 py-1.5 pr-7.5 pl-2.5">
			{#each list.items as item (item.recordingId)}
				{@const id = item.recordingId}
				{@const isChosen = list.chosen.includes(id)}
				{@const hint = hintOf(item)}
				<section data-row={id} class="flex items-center">
					<p class="min-w-0 flex-1 truncate text-xs">
						{#if hint !== undefined}
							{hint}
						{:else}
							<!-- After a failed send, the button to try again says as much -->
							<span class={item.error && !item.retry ? 'text-warning' : ''}>
								{item.title}
							</span>
							·
							{#if item.sentLength}
								<s class="text-muted-foreground">{item.length}</s>
								{item.sentLength}
							{:else}
								{item.length}
							{/if}
						{/if}
					</p>
					<Button
						variant="ghost"
						size="icon-xs"
						disabled={isChosen}
						data-action="send"
						data-recording={id}
						aria-label={item.retry ? 'Yeniden dene' : 'Gönder'}
						class={isHovered('send', id) ? 'bg-accent' : ''}
						onclick={() => choose(id, true)}
					>
						{#if item.retry}
							<RotateCwIcon class="size-3.5" />
						{:else}
							<CheckIcon class="size-3.5" />
						{/if}
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						disabled={isChosen}
						data-action="decline"
						data-recording={id}
						aria-label="Gönderme"
						class={isHovered('decline', id) ? 'bg-accent' : ''}
						onclick={() => choose(id, false)}
					>
						<XIcon class="size-3.5" />
					</Button>
				</section>
			{/each}
		</div>
	</div>
	<!-- Outside the list, so a long one needs no scrolling to be closed -->
	<Button
		variant="ghost"
		size="icon-xs"
		data-action="close"
		aria-label="Kapat"
		class="text-muted-foreground absolute right-1.5 bottom-1.5 {isHovered('close')
			? 'bg-accent'
			: ''}"
		onclick={() => invoke('close_pending_card')}
	>
		<ChevronDownIcon class="size-3.5" />
	</Button>
</main>
