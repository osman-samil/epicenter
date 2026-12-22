<script lang="ts">
	import { createPersistedState } from '@epicenter/svelte';
	import { Badge } from '@epicenter/ui/badge';
	import { Button } from '@epicenter/ui/button';
	import * as ButtonGroup from '@epicenter/ui/button-group';
	import { Checkbox } from '@epicenter/ui/checkbox';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import * as Empty from '@epicenter/ui/empty';
	import { Input } from '@epicenter/ui/input';
	import * as SectionHeader from '@epicenter/ui/section-header';
	import * as Table from '@epicenter/ui/table';
	import { SelectAllPopover, SortableTableHeader } from '@epicenter/ui/table';
	import SearchIcon from '@lucide/svelte/icons/search';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import WandSparklesIcon from '@lucide/svelte/icons/wand-sparkles';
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
	import { createRawSnippet } from 'svelte';
	import OpenFolderButton from '$lib/components/OpenFolderButton.svelte';
	import { PATHS } from '$lib/constants/paths';
	import { rpc } from '$lib/query';
	import {
		type Transformation,
		transformations,
	} from '$lib/state/transformations.svelte';
	import { viewTransition } from '$lib/utils/viewTransitions';
	import CreateTransformationButton from './CreateTransformationButton.svelte';
	import MarkTransformationActiveButton from './MarkTransformationActiveButton.svelte';
	import TransformationRowActions from './TransformationRowActions.svelte';

	const columns = [
		{
			id: 'select',
			header: ({ table }) =>
				renderComponent(SelectAllPopover<Transformation>, { table }),
			cell: ({ row }) =>
				renderComponent(Checkbox, {
					checked: row.getIsSelected(),
					onCheckedChange: (value) => row.toggleSelected(!!value),
					'aria-label': 'Satırı seç',
				}),
			enableSorting: false,
			enableHiding: false,
		},
		{
			id: 'mark-selected',
			cell: ({ row }) =>
				renderComponent(MarkTransformationActiveButton, {
					transformation: row.original,
					size: 'icon',
				}),
			enableSorting: false,
			enableHiding: false,
		},
		{
			accessorKey: 'id',
			cell: ({ getValue }) =>
				renderComponent(Badge, {
					variant: 'id',
					children: createRawSnippet((_name) => ({
						render: () => getValue<string>(),
					})),
				}),
			header: 'ID',
		},
		{
			accessorKey: 'title',
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Başlık',
				}),
		},
		{
			accessorKey: 'description',
			header: ({ column }) =>
				renderComponent(SortableTableHeader, {
					column,
					headerText: 'Açıklama',
				}),
		},
		{
			id: 'actions',
			accessorFn: (transformation) => transformation,
			header: 'İşlemler',
			cell: ({ getValue }) => {
				const transformation = getValue<Transformation>();
				return renderComponent(TransformationRowActions, {
					transformationId: transformation.id,
				});
			},
		},
	] satisfies ColumnDef<Transformation>[];

	let sorting = createPersistedState({
		key: 'whispering-transformations-data-table-sorting',
		schema: type({ desc: 'boolean', id: 'string' }).array(),
		defaultValue: [{ id: 'title', desc: false }],
	});
	let columnFilters = $state<ColumnFiltersState>([]);
	let rowSelection = createPersistedState({
		key: 'whispering-transformations-data-table-row-selection',
		schema: type('Record<string, boolean>'),
		defaultValue: {},
	});
	let pagination = $state<PaginationState>({ pageIndex: 0, pageSize: 10 });
	let globalFilter = $state('');

	const table = createSvelteTable({
		getRowId: (originalRow) => originalRow.id,
		get data() {
			return transformations.sorted;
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
				return columnFilters;
			},
			get rowSelection() {
				return rowSelection.current;
			},
			get pagination() {
				return pagination;
			},
			get globalFilter() {
				return globalFilter;
			},
		},
	});

	const selectedTransformationRows = $derived(
		table.getFilteredSelectedRowModel().rows,
	);
</script>

<svelte:head> <title>Dönüşümler</title> </svelte:head>

<main class="flex w-full flex-1 flex-col gap-2 px-4 py-4 sm:px-8 mx-auto">
	<SectionHeader.Root>
		<SectionHeader.Title
			level={1}
			class="scroll-m-20 text-4xl tracking-tight lg:text-5xl"
		>
			Dönüşümler
		</SectionHeader.Title>
		<SectionHeader.Description>
			Metin dönüşümleriniz bu bilgisayarda saklanır.
		</SectionHeader.Description>
	</SectionHeader.Root>

	<div class="flex items-center justify-between gap-2 w-full">
		<Input
			placeholder="Dönüşümlerde ara..."
			type="text"
			class="w-full"
			bind:value={globalFilter}
		/>
		{#if selectedTransformationRows.length > 0}
			<Button
				tooltip="Seçili dönüşümleri sil"
				variant="outline"
				size="icon"
				onclick={() => {
					confirmationDialog.open({
						title: 'Dönüşümler silinsin mi?',
						description:
							'Seçtiğiniz dönüşümler kalıcı olarak silinir.',
						confirm: { text: 'Sil', variant: 'destructive' },
						onConfirm: () => {
							for (const { original } of selectedTransformationRows) {
								transformations.delete(original.id);
							}
							rpc.notify.success({
								title: 'Dönüşümler silindi',
								description:
									'Seçtiğiniz dönüşümler silindi.',
							});
						},
					});
				}}
			>
				<TrashIcon class="size-4" />
			</Button>
		{/if}

		<OpenFolderButton
			getFolderPath={PATHS.DB.TRANSFORMATIONS}
			tooltipText="Dönüşüm klasörünü aç"
		/>

		<CreateTransformationButton />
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
						<Table.Row
							style="view-transition-name: {viewTransition.transformation(
								row.id,
							)}"
						>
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
										{#if globalFilter}
											<SearchIcon />
										{:else}
											<WandSparklesIcon />
										{/if}
									</Empty.Media>
									<Empty.Title>
										{#if globalFilter}
											Dönüşüm bulunamadı
										{:else}
											Henüz dönüşüm yok
										{/if}
									</Empty.Title>
									<Empty.Description>
										{#if globalFilter}
											Aramayı değiştirmeyi deneyin.
										{:else}
											Eklemek için "Dönüşüm oluştur" düğmesine basın.
										{/if}
									</Empty.Description>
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
			{selectedTransformationRows.length}
			/
			{table.getFilteredRowModel().rows
				.length}
			dönüşüm seçili.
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
</main>
