<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import * as Card from '@epicenter/ui/card';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import * as Empty from '@epicenter/ui/empty';
	import { Label } from '@epicenter/ui/label';
	import * as Table from '@epicenter/ui/table';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import PlayIcon from '@lucide/svelte/icons/play';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import { format } from 'date-fns';
	import { tr } from 'date-fns/locale';
	import CopyablePre from '$lib/components/copyable/CopyablePre.svelte';
	import TextPreviewDialog from '$lib/components/copyable/TextPreviewDialog.svelte';
	import { rpc } from '$lib/query';
	import type { TransformationRun } from '$lib/state/transformation-runs.svelte';
	import { transformationRuns } from '$lib/state/transformation-runs.svelte';
	import { transformationStepRuns } from '$lib/state/transformation-step-runs.svelte';
	import { viewTransition } from '$lib/utils/viewTransitions';
	import RunStatusBadge from './RunStatusBadge.svelte';

	let { runs }: { runs: TransformationRun[] } = $props();

	let expandedRunId = $state<string | null>(null);

	function toggleRunExpanded(runId: string) {
		expandedRunId = expandedRunId === runId ? null : runId;
	}

	function formatDate(dateStr: string) {
		return format(new Date(dateStr), 'd MMM yyyy HH:mm', { locale: tr });
	}
</script>

{#if runs.length === 0}
	<Empty.Root class="h-full">
		<Empty.Header>
			<Empty.Media variant="icon"> <PlayIcon /> </Empty.Media>
			<Empty.Title>Henüz çalıştırılmadı</Empty.Title>
			<Empty.Description>
				Dönüşümü çalıştırdığınızda sonuçlar burada görünür.
			</Empty.Description>
		</Empty.Header>
	</Empty.Root>
{:else}
	<div class="space-y-4">
		<div class="flex justify-end px-2">
			<Button
				variant="destructive"
				size="sm"
				onclick={() => {
					confirmationDialog.open({
						title: 'Çalıştırma geçmişi silinsin mi?',
						description: `Geçmişteki ${runs.length} çalıştırma kalıcı olarak silinir. Bu işlem geri alınamaz.`,
						confirm: { text: 'Hepsini sil', variant: 'destructive' },
						onConfirm: () => {
							for (const run of runs) {
						transformationRuns.delete(run.id);
							}
							rpc.notify.success({
								title: 'Çalıştırma geçmişi silindi',
								description: 'Eski sonuçların hepsi kaldırıldı.',
							});
						},
					});
				}}
			>
				<Trash2 class="size-4" />
				Geçmişi sil
			</Button>
		</div>
		<div class="h-full overflow-y-auto px-2">
			<Table.Root>
				<Table.Header>
					<Table.Row>
						<Table.Head>Genişlet</Table.Head>
						<Table.Head>Durum</Table.Head>
						<Table.Head>Başladı</Table.Head>
						<Table.Head>Bitti</Table.Head>
						<Table.Head class="text-right">İşlemler</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each runs as run}
						<Table.Row>
							<Table.Cell>
								<Button
									variant="ghost"
									size="icon"
									class="size-8 shrink-0"
									onclick={() => toggleRunExpanded(run.id)}
								>
									{#if expandedRunId === run.id}
										<ChevronDown class="size-4" />
									{:else}
										<ChevronRight class="size-4" />
									{/if}
								</Button>
							</Table.Cell>
							<Table.Cell> <RunStatusBadge status={run.status} /> </Table.Cell>
							<Table.Cell> {formatDate(run.startedAt)} </Table.Cell>
							<Table.Cell>
								{run.completedAt ? formatDate(run.completedAt) : '-'}
							</Table.Cell>
							<Table.Cell class="text-right">
								<Button
									variant="ghost"
									size="icon"
									tooltip="Çalıştırmayı sil"
									onclick={() => {
										confirmationDialog.open({
											title: 'Bu çalıştırma silinsin mi?',
											description: `${formatDate(run.startedAt)} tarihli çalıştırma kalıcı olarak silinir. Bu işlem geri alınamaz.`,
											confirm: { text: 'Sil', variant: 'destructive' },
										onConfirm: () => {
						transformationRuns.delete(run.id);
											rpc.notify.success({
												title: 'Çalıştırma silindi',
												description:
													'Sonucu da geçmişten kaldırıldı.',
											});
										},
										});
									}}
								>
									<Trash2 class="size-4" />
								</Button>
							</Table.Cell>
						</Table.Row>

						{#if expandedRunId === run.id}
							{@const stepRuns = transformationStepRuns.getByRunId(run.id)}
							<Table.Row>
								<Table.Cell class="space-y-4 p-4" colspan={5}>
									<Label class="text-sm font-medium">Giriş metni</Label>
									<CopyablePre variant="text" copyableText={run.input} />

									{#if run.status === 'completed'}
										<Label class="text-sm font-medium">Sonuç</Label>
										<CopyablePre variant="text" copyableText={run.output} />
									{:else if run.status === 'failed'}
										<Label class="text-sm font-medium">Hata</Label>
										<CopyablePre variant="error" copyableText={run.error} />
									{/if}
									{#if stepRuns.length > 0}
										<div class="flex flex-col gap-2">
											<Label class="text-sm font-medium">Adımlar</Label>
											<Card.Root>
												<Table.Root>
													<Table.Header>
														<Table.Row>
															<Table.Head>Durum</Table.Head>
															<Table.Head>Başladı</Table.Head>
															<Table.Head>Bitti</Table.Head>
															<Table.Head>Giriş</Table.Head>
															<Table.Head>Sonuç</Table.Head>
														</Table.Row>
													</Table.Header>
													<Table.Body>
														{#each stepRuns as stepRun}
															<Table.Row>
																<Table.Cell>
																	<RunStatusBadge status={stepRun.status} />
																</Table.Cell>
																<Table.Cell>
																	{formatDate(stepRun.startedAt)}
																</Table.Cell>
																<Table.Cell>
																	{stepRun.completedAt
																		? formatDate(stepRun.completedAt)
																		: '-'}
																</Table.Cell>
																<Table.Cell>
																	<TextPreviewDialog
																		id={viewTransition.stepRun(stepRun.id)
																			.input}
																		title="Adımın girişi"
																		label="Adımın girişi"
																		text={stepRun.input}
																	/>
																</Table.Cell>
																<Table.Cell>
																	{#if stepRun.status === 'completed'}
																		<TextPreviewDialog
																			id={viewTransition.stepRun(stepRun.id)
																				.output}
																			title="Adımın sonucu"
																			label="Adımın sonucu"
																			text={stepRun.output}
																		/>
																	{:else if stepRun.status === 'failed'}
																		<TextPreviewDialog
																			id={viewTransition.stepRun(stepRun.id)
																				.error}
																			title="Adımın hatası"
																			label="Adımın hatası"
																			text={stepRun.error}
																		/>
																	{/if}
																</Table.Cell>
															</Table.Row>
														{/each}
													</Table.Body>
												</Table.Root>
											</Card.Root>
										</div>
									{/if}
								</Table.Cell>
							</Table.Row>
						{/if}
					{/each}
				</Table.Body>
			</Table.Root>
		</div>
	</div>
{/if}
