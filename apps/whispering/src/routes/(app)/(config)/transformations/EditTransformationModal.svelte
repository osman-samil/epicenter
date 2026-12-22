<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import * as Modal from '@epicenter/ui/modal';
	import { Separator } from '@epicenter/ui/separator';
	import HistoryIcon from '@lucide/svelte/icons/history';
	import EditIcon from '@lucide/svelte/icons/pencil';
	import PlayIcon from '@lucide/svelte/icons/play';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import { Editor } from '$lib/components/transformations-editor';
	import { rpc } from '$lib/query';
	import { transformationSteps } from '$lib/state/transformation-steps.svelte';
	import {
		saveTransformationWithSteps,
		type Transformation,
		transformations,
	} from '$lib/state/transformations.svelte';
	import MarkTransformationActiveButton from './MarkTransformationActiveButton.svelte';

	let {
		transformation,
		class: className,
	}: { transformation: Transformation; class?: string } = $props();

	let isDialogOpen = $state(false);

	/**
	 * Working copy of the transformation metadata. Resets when upstream data changes.
	 * User edits the copy freely; only persisted to workspace on Save.
	 */
	let workingCopy = $derived(transformation);

	/**
	 * Working copy of the transformation steps. Resets when upstream data changes.
	 */
	let workingSteps = $derived(
		transformationSteps.getByTransformationId(transformation.id),
	);

	/**
	 * Tracks whether the user has made changes to either working copy.
	 * Resets to false when upstream transformation data changes.
	 */
	let isWorkingCopyDirty = $derived.by(() => {
		transformation;
		return false;
	});

	function promptUserConfirmLeave() {
		if (!isWorkingCopyDirty) {
			isDialogOpen = false;
			return;
		}

		confirmationDialog.open({
			title: 'Saklanmamış değişiklikler',
			description: 'Değişiklikleriniz saklanmadı. Yine de çıkılsın mı?',
			confirm: { text: 'Çık' },
			onConfirm: () => {
				workingCopy = transformation;
				workingSteps = transformationSteps.getByTransformationId(
					transformation.id,
				);
				isWorkingCopyDirty = false;
				isDialogOpen = false;
			},
		});
	}

	function saveTransformation() {
		saveTransformationWithSteps(
			$state.snapshot(workingCopy),
			$state.snapshot(workingSteps),
		);

		rpc.notify.success({
			title: 'Dönüşüm güncellendi',
			description: 'Değişiklikler saklandı.',
		});
		isDialogOpen = false;
	}
</script>

<Modal.Root bind:open={isDialogOpen}>
	<Modal.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				tooltip="Dönüşümü düzenle, dene ve geçmişini gör"
				variant="ghost"
				class={className}
			>
				<EditIcon class="size-4" />
				<PlayIcon class="size-4" />
				<HistoryIcon class="size-4" />
			</Button>
		{/snippet}
	</Modal.Trigger>

	<Modal.Content
		class="max-h-[80vh] sm:max-w-7xl"
		onEscapeKeydown={(e) => {
			e.preventDefault();
			if (isDialogOpen) {
				promptUserConfirmLeave();
			}
		}}
		onInteractOutside={(e) => {
			e.preventDefault();
			if (isDialogOpen) {
				promptUserConfirmLeave();
			}
		}}
	>
		<Modal.Header>
			<Modal.Title>Dönüşüm ayarları</Modal.Title>
			<Separator />
		</Modal.Header>

		<Editor
			bind:transformation={() => workingCopy,
				(v) => {
					workingCopy = v;
					isWorkingCopyDirty = true;
				}}
			bind:steps={() => workingSteps,
				(v) => {
					workingSteps = v;
					isWorkingCopyDirty = true;
				}}
		/>

		<Modal.Footer>
			<Button
				onclick={() => {
					confirmationDialog.open({
						title: 'Dönüşüm silinsin mi?',
						description: 'Bu işlem geri alınamaz.',
						confirm: { text: 'Sil', variant: 'destructive' },
						onConfirm: () => {
							transformations.delete(transformation.id);
							isDialogOpen = false;
							rpc.notify.success({
								title: 'Dönüşüm silindi',
								description:
									'Dönüşüm kalıcı olarak silindi.',
							});
						},
					});
				}}
				variant="destructive"
			>
				<TrashIcon class="size-4" />
				Sil
			</Button>
			<div class="flex items-center gap-2">
				<MarkTransformationActiveButton {transformation} />
				<Button variant="outline" onclick={() => promptUserConfirmLeave()}>
					Kapat
				</Button>
				<Button
					onclick={() => saveTransformation()}
					disabled={!isWorkingCopyDirty}
				>
					Kaydet
				</Button>
			</div>
		</Modal.Footer>
	</Modal.Content>
</Modal.Root>
