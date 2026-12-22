<script lang="ts" generics="TData">
	import type { Table } from '@tanstack/svelte-table';

	import { Checkbox } from '../checkbox';
	import * as DropdownMenu from '../dropdown-menu';

	let { table }: { table: Table<TData> } = $props();

	const currentPageCount = $derived(table.getRowModel().rows.length);
	const totalRowCount = $derived(table.getCoreRowModel().rows.length);

	const isSomeRowsSelected = $derived(
		table.getSelectedRowModel().rows.length > 0,
	);
</script>

{#if table.getPageCount() > 1}
	<DropdownMenu.Root>
		<DropdownMenu.Trigger
			class="flex items-center gap-2"
			aria-label="Seçim seçenekleri"
		>
			<Checkbox
				checked={table.getIsAllRowsSelected()}
				indeterminate={isSomeRowsSelected && !table.getIsAllRowsSelected()}
				aria-label="Seçim seçenekleri"
			/>
		</DropdownMenu.Trigger>
		<DropdownMenu.Content align="start">
			{#if !table.getIsAllPageRowsSelected() || table.getIsAllRowsSelected()}
				<DropdownMenu.Item
					onclick={() => {
						table.toggleAllRowsSelected(false);
						table.toggleAllPageRowsSelected(true);
					}}
				>
					Bu sayfayı seç ({currentPageCount})
				</DropdownMenu.Item>
			{/if}
			{#if !table.getIsAllRowsSelected()}
				<DropdownMenu.Item
					onclick={() => {
						table.toggleAllRowsSelected(true);
					}}
				>
					Hepsini seç ({totalRowCount})
				</DropdownMenu.Item>
			{/if}
			{#if isSomeRowsSelected}
				<DropdownMenu.Item
					onclick={() => {
						table.toggleAllRowsSelected(false);
						table.toggleAllPageRowsSelected(false);
					}}
				>
					Seçimi kaldır
				</DropdownMenu.Item>
			{/if}
		</DropdownMenu.Content>
	</DropdownMenu.Root>
{:else}
	<Checkbox
		bind:checked={() => table.getIsAllPageRowsSelected(),
			(value) => table.toggleAllPageRowsSelected(!!value)}
		indeterminate={isSomeRowsSelected && !table.getIsAllPageRowsSelected()}
		aria-label="Hepsini seç"
	/>
{/if}
