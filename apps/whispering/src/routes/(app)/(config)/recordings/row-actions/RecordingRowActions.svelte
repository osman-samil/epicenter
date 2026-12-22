<script lang="ts">
	import { Button } from '@epicenter/ui/button';
	import { confirmationDialog } from '@epicenter/ui/confirmation-dialog';
	import { CopyButton } from '@epicenter/ui/copy-button';
	import { Skeleton } from '@epicenter/ui/skeleton';
	import { Spinner } from '@epicenter/ui/spinner';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import EllipsisIcon from '@lucide/svelte/icons/ellipsis';
	import FileStackIcon from '@lucide/svelte/icons/file-stack';
	import PlayIcon from '@lucide/svelte/icons/play';
	import RepeatIcon from '@lucide/svelte/icons/repeat';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import TrashIcon from '@lucide/svelte/icons/trash-2';
	import { createMutation } from '@tanstack/svelte-query';
	import { rpc } from '$lib/query';
	import { transcriptionInFlight } from '$lib/query/transcription';
	import { recordings } from '$lib/state/recordings.svelte';
	import { transformationRuns } from '$lib/state/transformation-runs.svelte';
	import { createCopyFn } from '$lib/utils/createCopyFn';
	import { recordingActions } from '$lib/utils/recording-actions';
	import { viewTransition } from '$lib/utils/viewTransitions';
	import EditRecordingModal from './EditRecordingModal.svelte';
	import TransformationPicker from './TransformationPicker.svelte';
	import ViewTransformationRunsDialog from './ViewTransformationRunsDialog.svelte';

	const downloadRecording = createMutation(
		() => rpc.download.downloadRecording.options,
	);

	let { recordingId }: { recordingId: string } = $props();

	const latestRun = $derived(
		transformationRuns.getLatestByRecordingId(recordingId),
	);

	const recording = $derived(recordings.get(recordingId));

	/** Being sent right now by any path (this button, bulk, the automatic
	 * transcription after recording); a status left at TRANSCRIBING by a
	 * crash isn't, so it can be retried */
	const inFlight = $derived(transcriptionInFlight.has(recordingId));
</script>

<div class="flex items-center gap-1">
	{#if !recording}
		<Skeleton class="size-8" />
		<Skeleton class="size-8" />
		<Skeleton class="size-8" />
		<Skeleton class="size-8" />
		<Skeleton class="size-8" />
	{:else}
		<Button
			tooltip={inFlight
				? 'Yazıya çevriliyor...'
				: recording.transcriptionStatus === 'UNPROCESSED'
					? 'Bu kaydı yazıya çevir'
					: recording.transcriptionStatus === 'TRANSCRIBING'
						? 'Yazıya çevirme yarım kaldı; yeniden denemek için tıklayın'
						: recording.transcriptionStatus === 'DONE'
							? 'Yeniden yazıya çevir'
							: 'Yazıya çevrilemedi; yeniden denemek için tıklayın'}
			disabled={inFlight}
			onclick={() => {
				// The action shows its own notifications: this row unmounts if the
				// recording is deleted meanwhile
				void rpc.actions.transcribeSavedRecording({ recordingId: recording.id });
			}}
			variant="ghost"
			size="icon"
		>
			{#if inFlight}
				<EllipsisIcon class="size-4" />
			{:else if recording.transcriptionStatus === 'UNPROCESSED'}
				<PlayIcon class="size-4" />
			{:else if recording.transcriptionStatus === 'TRANSCRIBING'}
				<RotateCcwIcon class="size-4" />
			{:else if recording.transcriptionStatus === 'DONE'}
				<RepeatIcon class="size-4 text-green-500" />
			{:else if recording.transcriptionStatus === 'FAILED'}
				<RotateCcwIcon class="size-4 text-red-500" />
			{/if}
		</Button>

		<TransformationPicker recordingId={recording.id} />

		<EditRecordingModal {recording} />

		<CopyButton
			text={recording.transcript}
			copyFn={createCopyFn('Metin')}
			style="view-transition-name: {viewTransition.recording(recordingId)
				.transcript}"
		/>

		{#if latestRun?.status === 'completed'}
			<CopyButton
				text={latestRun.output}
				copyFn={createCopyFn('Son dönüşüm sonucu')}
				style="view-transition-name: {viewTransition.recording(recordingId)
					.transformationOutput}"
			>
				{#snippet icon()}
					<FileStackIcon class="size-4" />
				{/snippet}
			</CopyButton>
		{/if}

		<ViewTransformationRunsDialog {recordingId} />

		<Button
			tooltip="Kaydı indir"
			onclick={() =>
				downloadRecording.mutate(recording, {
					onError: (error) => {
						if (error.name === 'WhisperingError') {
							rpc.notify.error(error);
							return;
						}
						rpc.notify.error({
							title: 'Kayıt indirilemedi',
							description: 'Kaydınız indirilemedi.',
							action: { type: 'more-details', error },
						});
					},
					onSuccess: () => {
						rpc.notify.success({
							title: 'Kayıt indirildi',
							description: 'Kaydınız indirildi.',
						});
					},
				})}
			variant="ghost"
			size="icon"
		>
			{#if downloadRecording.isPending}
				<Spinner />
			{:else}
				<DownloadIcon class="size-4" />
			{/if}
		</Button>

		<Button
			tooltip="Kaydı sil"
			onclick={() => recordingActions.deleteWithConfirmation(recording)}
			variant="ghost"
			size="icon"
		>
			<TrashIcon class="size-4" />
		</Button>
	{/if}
</div>
