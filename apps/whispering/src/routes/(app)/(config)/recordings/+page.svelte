<script lang="ts">
	import { createPersistedState } from '@epicenter/svelte';
	import * as Alert from '@epicenter/ui/alert';
	import { Badge } from '@epicenter/ui/badge';
	import { Button, buttonVariants } from '@epicenter/ui/button';
	import * as ButtonGroup from '@epicenter/ui/button-group';
	import { Card } from '@epicenter/ui/card';
	import { Checkbox } from '@epicenter/ui/checkbox';
	import { CopyButton } from '@epicenter/ui/copy-button';
	import * as DropdownMenu from '@epicenter/ui/dropdown-menu';
	import * as Empty from '@epicenter/ui/empty';
	import { Input } from '@epicenter/ui/input';
	import { Label } from '@epicenter/ui/label';
	import * as Modal from '@epicenter/ui/modal';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import * as Table from '@epicenter/ui/table';
	import { SelectAllPopover, SortableTableHeader } from '@epicenter/ui/table';
	import { Textarea } from '@epicenter/ui/textarea';
	import { cn } from '@epicenter/ui/utils';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
	import LoadingTranscriptionIcon from '@lucide/svelte/icons/ellipsis';
	import MicIcon from '@lucide/svelte/icons/mic';
	import StartTranscriptionIcon from '@lucide/svelte/icons/play';
	import RetryTranscriptionIcon from '@lucide/svelte/icons/repeat';
	import SearchIcon from '@lucide/svelte/icons/search';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import {
		createTable as createSvelteTable,
		FlexRender,
		renderComponent,
	} from '@tanstack/svelte-table';
	import type {
		ColumnDef,
		ColumnFiltersState,
		PaginationState,
	} from '@tanstack/table-core';
	import {
		getCoreRowModel,
		getFilteredRowModel,
		getPaginationRowModel,
		getSortedRowModel,
	} from '@tanstack/table-core';
	import { type } from 'arktype';
	import { format } from 'date-fns';
	import { tr } from 'date-fns/locale';
	import { createRawSnippet, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import TranscriptDialog from '$lib/components/copyable/TranscriptDialog.svelte';
	import OpenFolderButton from '$lib/components/OpenFolderButton.svelte';
	import { PATHS } from '$lib/constants/paths';
	import { rpc } from '$lib/query';
	import { transcriptionInFlight } from '$lib/query/transcription';
	import { type Recording, recordings } from '$lib/state/recordings.svelte';
	import { createCopyFn } from '$lib/utils/createCopyFn';
	import { recordingActions } from '$lib/utils/recording-actions';
	import LatestTransformationRunOutputByRecordingId from './LatestTransformationRunOutputByRecordingId.svelte';
	import RenderAudioUrl from './RenderAudioUrl.svelte';
	import { RecordingRowActions } from './row-actions';

	/**
	 * Returns a cell renderer for a date/time column using date-fns format.
	 *
	 * @param formatString - date-fns format string
	 */
	function formattedCell(formatString: string) {
		return ({ getValue }: { getValue: () => unknown }) => {
			const value = getValue();
			if (typeof value !== 'string' || !value) return '';
			const date = new Date(value);
			if (Number.isNaN(date.getTime())) return value;
			try {
				return format(date, formatString, { locale: tr });
			} catch {
				return value;
			}
		};
	}

	const DATE_FORMAT = 'PP p'; // e.g., 13 Ağu 2025 10:00

	const columns = [
		{
			id: 'select',
			header: ({ table }) =>
				renderComponent(SelectAllPopover<Recording>, { table }),
			cell: ({ row }) =>
				renderComponent(Checkbox, {
					checked: row.getIsSelected(),
					onCheckedChange: (value) => row.toggleSelected(!!value),
					'aria-label': 'Satırı seç',
				}),
			enableSorting: false,
			enableHiding: false,
			filterFn: (row, _columnId, filterValue) => {
				const title = String(row.getValue('title'));
				const transcript = String(row.getValue('transcript'));
				return (
					title.toLowerCase().includes(filterValue.toLowerCase()) ||
					transcript.toLowerCase().includes(filterValue.toLowerCase())
				);
			},
		},
		{
			accessorKey: 'id',
			meta: { label: 'ID' },
			header: ({ column }) =>
				renderComponent(SortableTableHeader, { column, headerText: 'ID' }),
			cell: ({ getValue }) => {
				const id = getValue<string>();
				return renderComponent(Badge, {
					variant: 'id',
					children: createRawSnippet(() => ({
						render: () => id,
					})),
				});
			},
		},
		{
			accessorKey: 'title',
			meta: { label: 'Başlık' },
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Başlık',
				}),
		},
		{
			accessorKey: 'recordedAt',
			meta: { label: 'Kayıt zamanı' },
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Kayıt zamanı',
				}),
			cell: formattedCell(DATE_FORMAT),
		},
		{
			accessorKey: 'updatedAt',
			meta: { label: 'Güncellenme' },
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Güncellenme',
				}),
			cell: formattedCell(DATE_FORMAT),
		},
		{
			accessorKey: 'transcript',
			meta: { label: 'Metin' },
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Metin',
				}),
			cell: ({ getValue, row }) => {
				const transcript = getValue<string>();
				if (!transcript) return;
				return renderComponent(TranscriptDialog, {
					recordingId: row.id,
					transcript: transcript,
					// Deletes the audio too, and keeps the recording if that fails
					onDelete: () => recordingActions.deleteWithConfirmation(row.original),
				});
			},
		},
		{
			id: 'latestTransformationRunOutput',
			meta: { label: 'Son dönüşüm sonucu' },
			accessorFn: ({ id }) => id,
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Son dönüşüm sonucu',
				}),
			cell: ({ getValue }) => {
				const recordingId = getValue<string>();
				return renderComponent(LatestTransformationRunOutputByRecordingId, {
					recordingId,
				});
			},
		},
		{
			id: 'audio',
			meta: { label: 'Ses' },
			accessorFn: ({ id }) => id,
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Ses',
				}),
			cell: ({ getValue }) => {
				const id = getValue<string>();
				return renderComponent(RenderAudioUrl, { id });
			},
		},
		{
			id: 'actions',
			meta: { label: 'İşlemler' },
			accessorFn: (recording) => recording,
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'İşlemler',
				}),
			cell: ({ getValue }) => {
				const recording = getValue<Recording>();
				return renderComponent(RecordingRowActions, {
					recordingId: recording.id,
				});
			},
		},
	] satisfies ColumnDef<Recording>[];

	let sorting = createPersistedState({
		key: 'whispering-recordings-data-table-sorting',
		schema: type({ desc: 'boolean', id: 'string' }).array(),
		defaultValue: [{ id: 'recordedAt', desc: true }],
	});
	let columnFilters = $state<ColumnFiltersState>([]);
	let columnVisibility = createPersistedState({
		key: 'whispering-recordings-data-table-column-visibility',
		schema: type('Record<string, boolean>'),
		defaultValue: {
			id: false,
			updatedAt: false,
		},
	});
	let rowSelection = createPersistedState({
		key: 'whispering-recordings-data-table-row-selection',
		schema: type('Record<string, boolean>'),
		defaultValue: {},
	});
	let pagination = $state<PaginationState>({ pageIndex: 0, pageSize: 10 });
	let globalFilter = $state('');

	/** The recording a clicked notice opened (`?recording=<id>`): shown alone,
	 * with the search and filters set aside until all are shown again */
	const openedId = $derived(page.url.searchParams.get('recording'));
	const openedExists = $derived(
		openedId !== null && recordings.get(openedId) !== undefined,
	);
	const shownRecordings = $derived(
		openedId === null
			? recordings.sorted
			: recordings.sorted.filter((recording) => recording.id === openedId),
	);
	/** One array, so the table doesn't see a new filter on every read */
	const NO_COLUMN_FILTERS: ColumnFiltersState = [];
	$effect(() => {
		openedId;
		// Its single row is on the first page
		pagination = {
			pageIndex: 0,
			pageSize: untrack(() => pagination.pageSize),
		};
	});

	const table = createSvelteTable({
		getRowId: (originalRow) => originalRow.id,
		get data() {
			return shownRecordings;
		},
		columns,
		getCoreRowModel: getCoreRowModel(),
		getSortedRowModel: getSortedRowModel(),
		getFilteredRowModel: getFilteredRowModel(),
		getPaginationRowModel: getPaginationRowModel(),
		onSortingChange: (updater) => {
			if (typeof updater === 'function') {
				sorting.current = updater(sorting.current);
			} else {
				sorting.current = updater;
			}
		},
		onColumnFiltersChange: (updater) => {
			if (typeof updater === 'function') {
				columnFilters = updater(columnFilters);
			} else {
				columnFilters = updater;
			}
		},
		onColumnVisibilityChange: (updater) => {
			if (typeof updater === 'function') {
				columnVisibility.current = updater(columnVisibility.current);
			} else {
				columnVisibility.current = updater;
			}
		},
		onRowSelectionChange: (updater) => {
			if (typeof updater === 'function') {
				rowSelection.current = updater(rowSelection.current);
			} else {
				rowSelection.current = updater;
			}
		},
		onPaginationChange: (updater) => {
			if (typeof updater === 'function') {
				pagination = updater(pagination);
			} else {
				pagination = updater;
			}
		},
		onGlobalFilterChange: (updater) => {
			if (typeof updater === 'function') {
				globalFilter = updater(globalFilter);
			} else {
				globalFilter = updater;
			}
		},
		state: {
			get sorting() {
				return sorting.current;
			},
			get columnFilters() {
				return openedId === null ? columnFilters : NO_COLUMN_FILTERS;
			},
			get columnVisibility() {
				return columnVisibility.current;
			},
			get rowSelection() {
				return rowSelection.current;
			},
			get pagination() {
				return pagination;
			},
			get globalFilter() {
				return openedId === null ? globalFilter : '';
			},
		},
	});

	const selectedRecordingRows = $derived(
		table.getFilteredSelectedRowModel().rows,
	);

	let template = $state('{{recordedAt}} {{transcript}}');
	let delimiter = $state('\n\n');

	let isDialogOpen = $state(false);

	const joinedTranscriptionsText = $derived.by(() => {
		const transcriptions = selectedRecordingRows
			.map(({ original }) => original)
			.filter((recording) => recording.transcript !== '')
			.map((recording) =>
				template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
					if (key in recording) {
						const value = recording[key as keyof Recording];
						return typeof value === 'string' ? value : '';
					}
					return '';
				}),
			);
		return transcriptions.join(delimiter);
	});
</script>

<svelte:head> <title>Kayıtlar</title> </svelte:head>

<main class="flex w-full flex-1 flex-col gap-2 px-4 py-4 sm:px-8 mx-auto">
	<SectionHeader.Root>
		<SectionHeader.Title
			level={1}
			class="scroll-m-20 text-4xl tracking-tight lg:text-5xl"
		>
			Kayıtlar
		</SectionHeader.Title>
		<SectionHeader.Description>
			Kayıtlarınız ve metinleri
			{window.__TAURI_INTERNALS__ ? 'bu bilgisayarda saklanır' : 'bu tarayıcıda saklanır'}.
		</SectionHeader.Description>
	</SectionHeader.Root>
	<Card class="flex flex-col gap-4 p-6">
		{#if openedId !== null}
			<Alert.Root>
				<Alert.Description
					class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
				>
					{openedExists
						? 'Bildirimdeki kayıt gösteriliyor.'
						: 'O kayıt artık yok.'}
					<Button
						variant="outline"
						size="sm"
						onclick={() => goto('/recordings', { replaceState: true })}
					>
						Bütün kayıtları göster
					</Button>
				</Alert.Description>
			</Alert.Root>
		{/if}
		<div class="flex flex-col md:flex-row items-center justify-between gap-2">
			{#if openedId === null}
				<Input
					placeholder="Metinlerde ara..."
					type="text"
					class="w-full md:max-w-sm"
					bind:value={globalFilter}
				/>
			{/if}
			<div class="flex w-full items-center justify-between gap-2">
				{#if selectedRecordingRows.length > 0}
					<Button
						tooltip="Seçili kayıtları yazıya çevir"
						variant="outline"
						size="icon"
						disabled={transcriptionInFlight.batchRunning() ||
							selectedRecordingRows.every(({ original }) =>
								transcriptionInFlight.has(original.id),
							)}
						onclick={() => {
							// The action shows its own summary, also if this page is
							// left while it runs
							void rpc.actions.transcribeRecordings(
								selectedRecordingRows.map(({ original }) => original.id),
							);
						}}
					>
						{#if transcriptionInFlight.batchRunning()}
							<EllipsisIcon class="size-4" />
						{:else if selectedRecordingRows.some(({ original }) =>
							transcriptionInFlight.has(original.id),
						)}
							<LoadingTranscriptionIcon class="size-4" />
						{:else if selectedRecordingRows.some(
							({ original }) =>
								recordings.get(original.id)?.transcriptionStatus === 'DONE',
						)}
							<RetryTranscriptionIcon class="size-4" />
						{:else}
							<StartTranscriptionIcon class="size-4" />
						{/if}
					</Button>

					<Modal.Root
						open={isDialogOpen}
						onOpenChange={(v) => (isDialogOpen = v)}
					>
						<Modal.Trigger>
							<Button
								tooltip="Seçili kayıtların metinlerini kopyala"
								variant="outline"
								size="icon"
							>
								<CopyIcon class="size-4" />
							</Button>
						</Modal.Trigger>
						<Modal.Content>
							<Modal.Header>
								<Modal.Title>Metinleri kopyala</Modal.Title>
								<Modal.Description>
									Kopyalanacak metnin biçimini ayarlayın.
								</Modal.Description>
							</Modal.Header>
							<div class="grid gap-4 py-4">
								<div class="grid grid-cols-4 items-center gap-4">
									<Label for="template" class="text-right">Şablon</Label>
									<Textarea
										id="template"
										bind:value={template}
										class="col-span-3"
									/>
								</div>
								<div class="grid grid-cols-4 items-center gap-4">
									<Label for="delimiter" class="text-right">Ayraç</Label>
									<Textarea
										id="delimiter"
										bind:value={delimiter}
										class="col-span-3"
									/>
								</div>
							</div>
							<Textarea
								placeholder="Kopyalanacak metnin önizlemesi"
								readonly
								class="h-32"
								value={joinedTranscriptionsText}
							/>
							<Modal.Footer>
								<CopyButton
									text={joinedTranscriptionsText}
									copyFn={createCopyFn('Metinler')}
									size="default"
									onCopy={(status) => {
										if (status === 'success') isDialogOpen = false;
									}}
								>
									Metinleri kopyala
								</CopyButton>
							</Modal.Footer>
						</Modal.Content>
					</Modal.Root>

					<Button
						tooltip="Seçili kayıtları sil"
						variant="outline"
						size="icon"
						onclick={() =>
						recordingActions.deleteWithConfirmation(
							selectedRecordingRows.map(({ original }) => original),
						)}
					>
						<TrashIcon class="size-4" />
					</Button>
				{/if}

				<OpenFolderButton
					getFolderPath={PATHS.DB.RECORDINGS}
					tooltipText="Kayıt klasörünü aç"
				/>

				<DropdownMenu.Root>
					<DropdownMenu.Trigger
						class={cn(
							buttonVariants({ variant: 'outline' }),
							'ml-auto items-center transition-all [&[data-state=open]>svg]:rotate-180',
						)}
					>
						Sütunlar
						<ChevronDownIcon class="size-4 transition-transform duration-200" />
					</DropdownMenu.Trigger>
					<DropdownMenu.Content>
						{#each table
							.getAllColumns()
							.filter((c) => c.getCanHide()) as column (column.id)}
							<DropdownMenu.CheckboxItem
								bind:checked={() => column.getIsVisible(),
									(value) => column.toggleVisibility(!!value)}
							>
								{(column.columnDef.meta as { label?: string })?.label ?? column.id}
							</DropdownMenu.CheckboxItem>
						{/each}
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			</div>
		</div>

		<div class="rounded-md border">
			<Table.Root>
				<Table.Header>
					{#each table.getHeaderGroups() as headerGroup}
						<Table.Row>
							{#each headerGroup.headers as header}
								<Table.Head colspan={header.colSpan}>
									{#if !header.isPlaceholder}
										<FlexRender
											content={header.column.columnDef.header}
											context={header.getContext()}
										/>
									{/if}
								</Table.Head>
							{/each}
						</Table.Row>
					{/each}
				</Table.Header>
				<Table.Body>
					{#if table.getRowModel().rows?.length}
						{#each table.getRowModel().rows as row (row.id)}
							<Table.Row>
								{#each row.getVisibleCells() as cell}
									<Table.Cell>
										<FlexRender
											content={cell.column.columnDef.cell}
											context={cell.getContext()}
										/>
									</Table.Cell>
								{/each}
							</Table.Row>
						{/each}
					{:else}
						<Table.Row>
							<Table.Cell colspan={columns.length}>
								<Empty.Root class="py-8">
									<Empty.Header>
										<Empty.Media variant="icon">
											{#if globalFilter || openedId !== null}
												<SearchIcon />
											{:else}
												<MicIcon />
											{/if}
										</Empty.Media>
										<Empty.Title>
											{#if globalFilter || openedId !== null}
												Kayıt bulunamadı
											{:else}
												Henüz kayıt yok
											{/if}
										</Empty.Title>
										{#if openedId === null}
											<Empty.Description>
												{#if globalFilter}
													Aramayı değiştirmeyi deneyin.
												{:else}
													İlk kaydınız burada görünecek.
												{/if}
											</Empty.Description>
										{/if}
									</Empty.Header>
								</Empty.Root>
							</Table.Cell>
						</Table.Row>
					{/if}
				</Table.Body>
			</Table.Root>
		</div>

		<div class="flex items-center justify-between">
			<div class="text-muted-foreground text-sm">
				{selectedRecordingRows.length}
				/
				{table.getFilteredRowModel().rows
					.length}
				kayıt seçili.
			</div>
			<ButtonGroup.Root>
				<Button
					variant="outline"
					size="sm"
					onclick={() => table.previousPage()}
					disabled={!table.getCanPreviousPage()}
				>
					Önceki
				</Button>
				<Button
					variant="outline"
					size="sm"
					onclick={() => table.nextPage()}
					disabled={!table.getCanNextPage()}
				>
					Sonraki
				</Button>
			</ButtonGroup.Root>
		</div>
	</Card>
</main>
