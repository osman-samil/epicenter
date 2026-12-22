<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import * as Modal from '@epicenter/ui/modal';
	import { Separator } from '@epicenter/ui/separator';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { Editor } from '$lib/components/transformations-editor';
	import { rpc } from '$lib/query';
	import { type TransformationStep } from '$lib/state/transformation-steps.svelte';
	import {
		generateDefaultTransformation,
		saveTransformationWithSteps,
	} from '$lib/state/transformations.svelte';

	let isModalOpen = $state(false);
	let transformation = $state(generateDefaultTransformation());
	let steps = $state<TransformationStep[]>([]);

	function promptUserConfirmLeave() {
		confirmationDialog.open({
			title: 'Saklanmamış değişiklikler',
			description: 'Değişiklikleriniz saklanmadı. Yine de çıkılsın mı?',
			confirm: { text: 'Çık' },
			onConfirm: () => {
				isModalOpen = false;
			},
		});
	}

	function createTransformation() {
		saveTransformationWithSteps(
			$state.snapshot(transformation),
			$state.snapshot(steps),
		);

		isModalOpen = false;
		transformation = generateDefaultTransformation();
		steps = [];
		rpc.notify.success({
			title: 'Dönüşüm oluşturuldu',
			description: 'Artık kullanabilirsiniz.',
		});
	}
</script>

<Modal.Root bind:open={isModalOpen}>
	<Modal.Trigger>
		{#snippet child({ props })}
			<Button {...props}>
				<PlusIcon class="size-4" />
				Dönüşüm oluştur
			</Button>
		{/snippet}
	</Modal.Trigger>

	<Modal.Content
		class="max-h-[80vh] sm:max-w-7xl"
		onEscapeKeydown={(e) => {
			e.preventDefault();
			if (isModalOpen) {
				promptUserConfirmLeave();
			}
		}}
		onInteractOutside={(e) => {
			e.preventDefault();
			if (isModalOpen) {
				promptUserConfirmLeave();
			}
		}}
	>
		<Modal.Header>
			<Modal.Title>Dönüşüm oluştur</Modal.Title>
			<Separator />
		</Modal.Header>

		<Editor bind:transformation bind:steps />

		<Modal.Footer>
			<Button variant="outline" onclick={() => (isModalOpen = false)}>
				Vazgeç
			</Button>
			<Button onclick={() => createTransformation()}> Oluştur </Button>
		</Modal.Footer>
	</Modal.Content>
</Modal.Root>
