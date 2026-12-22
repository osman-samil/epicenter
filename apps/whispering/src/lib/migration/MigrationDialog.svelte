<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Dialog from '@epicenter/ui/dialog';
	import * as Field from '@epicenter/ui/field';
	import type { Snippet } from 'svelte';
	import { migrationDialog } from './migration-dialog.svelte';
	import { MOCK_RECORDING_COUNT } from './migration-test-data';

	let { trigger }: { trigger?: Snippet<[{ props: Record<string, unknown> }]> } =
		$props();

	let logsContainer = $state<HTMLDivElement | null>(null);

	// Auto-scroll logs to bottom
	$effect(() => {
		if (logsContainer && migrationDialog.logs.length > 0) {
			logsContainer.scrollTop = logsContainer.scrollHeight;
		}
	});
</script>

<Dialog.Root bind:open={migrationDialog.isOpen}>
	{#if trigger}
		<Dialog.Trigger>
			{#snippet child({ props })}
				{@render trigger({ props })}
			{/snippet}
		</Dialog.Trigger>
	{/if}
	<Dialog.Content class="max-h-[90vh] max-w-2xl overflow-y-auto">
		<Dialog.Header>
			<Dialog.Title>Veri taşıma</Dialog.Title>
			<Dialog.Description>
				Kayıtlarınızı ve dönüşümlerinizi yeni saklama biçimine taşıyın.
			</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-4">
			{#if migrationDialog.isPending}
				<Button
					onclick={migrationDialog.startWorkspaceMigration}
					disabled={migrationDialog.phase === 'running'}
					class="w-full"
				>
					{migrationDialog.phase === 'running' ? 'Taşınıyor…' : migrationDialog.hasFailedAttempt ? 'Yeniden dene' : 'Taşımayı başlat'}
				</Button>
			{:else}
				<Field.Description>Taşıma zaten tamamlanmış.</Field.Description>
			{/if}

			{#if migrationDialog.logs.length > 0}
				<Field.Set>
					<Field.Legend variant="label">İlerleme</Field.Legend>
					<div
						bind:this={logsContainer}
						class="max-h-48 overflow-y-auto rounded-lg border bg-muted p-3 font-mono text-xs"
					>
						{#each migrationDialog.logs as log}
							<div class="mb-1">{log}</div>
						{/each}
					</div>
				</Field.Set>
			{/if}

			{#if migrationDialog.migrationResult}
				{@const r = migrationDialog.migrationResult}
				<Field.Set class="rounded-lg border p-4">
					<Field.Legend variant="label">Sonuçlar</Field.Legend>
					<div class="space-y-1">
						<Field.Description>
							Kayıtlar: {r.recordings.migrated} taşındı,
							{r.recordings.skipped}
							atlandı, {r.recordings.failed} başarısız (toplam
							{r.recordings.total})
						</Field.Description>
						<Field.Description>
							Dönüşümler: {r.transformations.migrated} taşındı,
							{r.transformations.skipped}
							atlandı, {r.transformations.failed} başarısız (toplam
							{r.transformations.total})
						</Field.Description>
						<Field.Description>
							Adımlar: {r.steps.migrated} taşındı, {r.steps.skipped} atlandı,
							{r.steps.failed}
							başarısız (toplam {r.steps.total})
						</Field.Description>
					</div>
				</Field.Set>
			{/if}

			{#if import.meta.env.DEV}
				<Field.Set class="rounded-lg border border-dashed p-4">
					<Field.Legend>Dev Tools</Field.Legend>
					<Field.Group>
						<Field.Set>
							<Field.Legend variant="label">Seed & Clear</Field.Legend>
							<div class="flex flex-wrap gap-2">
								<Button
									onclick={migrationDialog.seedIndexedDB}
									disabled={migrationDialog.isDevBusy}
									variant="outline"
									size="sm"
								>
									{migrationDialog.isSeeding
										? 'Seeding\u2026'
									: `Seed ${MOCK_RECORDING_COUNT} Recordings`}
								</Button>
								<Button
									onclick={migrationDialog.clearIndexedDB}
									disabled={migrationDialog.isDevBusy}
									variant="outline"
									size="sm"
								>
									{migrationDialog.isClearing ? 'Clearing\u2026' : 'Clear IndexedDB'}
								</Button>
							</div>
						</Field.Set>
						<Field.Separator />
						<Field.Set>
							<Field.Legend variant="label">Reset</Field.Legend>
							<Field.Description>
								Clears workspace tables and resets localStorage—re-enables the
								migration button.
							</Field.Description>
							<Button
								onclick={migrationDialog.resetMigration}
								disabled={migrationDialog.isDevBusy}
								variant="outline"
								size="sm"
							>
								{migrationDialog.isResetting
									? 'Resetting\u2026'
									: 'Reset Migration State'}
							</Button>
						</Field.Set>
					</Field.Group>
				</Field.Set>
			{/if}
		</div>

		<Dialog.Footer>
			<Button
				onclick={() => (migrationDialog.isOpen = false)}
				variant="outline"
			>
				Kapat
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
