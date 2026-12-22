<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import * as RadioGroup from '@epicenter/ui/radio-group';
	import * as Select from '@epicenter/ui/select';
	import { Switch } from '@epicenter/ui/switch';
	import { createMutation, createQuery } from '@tanstack/svelte-query';
	import { IS_WINDOWS } from '$lib/constants/platform';
	import { ALWAYS_ON_TOP_MODE_OPTIONS } from '$lib/constants/ui';
	import { rpc } from '$lib/query';
	import { desktopRpc } from '$lib/query/desktop';
	import { settings } from '$lib/state/settings.svelte';

	const retentionItems = [
		{ value: 'keep-forever', label: 'Bütün kayıtları sakla' },
		{ value: 'limit-count', label: 'Belirli sayıda sakla' },
	];

	const maxRecordingItems = [
		{ value: 0, label: 'Hiç saklama' },
		{ value: 5, label: '5 kayıt' },
		{ value: 10, label: '10 kayıt' },
		{ value: 25, label: '25 kayıt' },
		{ value: 50, label: '50 kayıt' },
		{ value: 100, label: '100 kayıt' },
	];

	const retentionLabel = $derived(
		retentionItems.find((i) => i.value === settings.get('retention.strategy'))
			?.label,
	);

	const maxRecordingLabel = $derived(
		maxRecordingItems.find(
			(i) => i.value === settings.get('retention.maxCount'),
		)?.label,
	);

	const alwaysOnTopLabel = $derived(
		ALWAYS_ON_TOP_MODE_OPTIONS.find(
			(i) => i.value === settings.get('ui.alwaysOnTop'),
		)?.label,
	);

	const autostartQuery = createQuery(
		() => desktopRpc.autostart.isEnabled.options,
	);
	const enableAutostartMutation = createMutation(
		() => desktopRpc.autostart.enable.options,
	);
	const disableAutostartMutation = createMutation(
		() => desktopRpc.autostart.disable.options,
	);
</script>

<svelte:head> <title>Ayarlar - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>Genel</Field.Legend>
	<Field.Description> Divit'in genel ayarları. </Field.Description>
	<Field.Separator />
	<Field.Group>
		<Field.Set>
			<Field.Legend variant="label">Metin hazır olunca</Field.Legend>
			<Field.Description>
				Kayıt yazıya çevrilir çevrilmez uygulanır.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Switch
						id="transcription.copyToClipboardOnSuccess"
						bind:checked={() => settings.get('output.transcription.clipboard'),
							(v) => settings.set('output.transcription.clipboard', v)}
					/>
					<Field.Label for="transcription.copyToClipboardOnSuccess">
						Metni panoya kopyala
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="transcription.writeToCursorOnSuccess"
						bind:checked={() => settings.get('output.transcription.cursor'),
							(v) => settings.set('output.transcription.cursor', v)}
					/>
					<Field.Label for="transcription.writeToCursorOnSuccess">
						Metni imlecin olduğu yere yapıştır
					</Field.Label>
				</Field.Field>

				{#if window.__TAURI_INTERNALS__ && settings.get('output.transcription.cursor')}
					<Field.Field orientation="horizontal">
						<Switch
							id="transcription.simulateEnterAfterOutput"
							bind:checked={() => settings.get('output.transcription.enter'),
								(v) => settings.set('output.transcription.enter', v)}
						/>
						<Field.Label for="transcription.simulateEnterAfterOutput">
							Yapıştırınca Enter'a bas
						</Field.Label>
					</Field.Field>
				{/if}
			</Field.Group>
		</Field.Set>

		<Field.Separator />

		<Field.Set>
			<Field.Legend variant="label">Dönüşüm tamamlanınca</Field.Legend>
			<Field.Description>
				Bir metinde dönüşüm çalıştırdıktan sonra uygulanır.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Switch
						id="transformation.copyToClipboardOnSuccess"
						bind:checked={() => settings.get('output.transformation.clipboard'),
							(v) => settings.set('output.transformation.clipboard', v)}
					/>
					<Field.Label for="transformation.copyToClipboardOnSuccess">
						Dönüştürülen metni panoya kopyala
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="transformation.writeToCursorOnSuccess"
						bind:checked={() => settings.get('output.transformation.cursor'),
							(v) => settings.set('output.transformation.cursor', v)}
					/>
					<Field.Label for="transformation.writeToCursorOnSuccess">
						Dönüştürülen metni imlecin olduğu yere yapıştır
					</Field.Label>
				</Field.Field>

				{#if window.__TAURI_INTERNALS__ && settings.get('output.transformation.cursor')}
					<Field.Field orientation="horizontal">
						<Switch
							id="transformation.simulateEnterAfterOutput"
							bind:checked={() => settings.get('output.transformation.enter'),
								(v) => settings.set('output.transformation.enter', v)}
						/>
						<Field.Label for="transformation.simulateEnterAfterOutput">
							Yapıştırınca Enter'a bas
						</Field.Label>
					</Field.Field>
				{/if}
			</Field.Group>
		</Field.Set>

		<Field.Separator />

		<Field.Field>
			<Field.Label for="recording-retention-strategy"
				>Eski kayıtları kendiliğinden sil</Field.Label
			>
			<Select.Root
				type="single"
				bind:value={() => settings.get('retention.strategy'),
					(v) => settings.set('retention.strategy', v)}
			>
				<Select.Trigger id="recording-retention-strategy" class="w-full">
					{retentionLabel ?? 'Saklama biçimi seçin'}
				</Select.Trigger>
				<Select.Content>
					{#each retentionItems as item}
						<Select.Item value={item.value} label={item.label} />
					{/each}
				</Select.Content>
			</Select.Root>
		</Field.Field>

		{#if settings.get('retention.strategy') === 'limit-count'}
			<Field.Field>
				<Field.Label for="max-recording-count"
					>En çok kaç kayıt saklansın</Field.Label
				>
				<Select.Root
					type="single"
					bind:value={() => String(settings.get('retention.maxCount')),
						(v) => settings.set('retention.maxCount', Number(v))}
				>
					<Select.Trigger id="max-recording-count" class="w-full">
						{maxRecordingLabel ?? 'Sayı seçin'}
					</Select.Trigger>
					<Select.Content>
						{#each maxRecordingItems as item}
							<Select.Item value={String(item.value)} label={item.label} />
						{/each}
					</Select.Content>
				</Select.Root>
			</Field.Field>
		{/if}

		{#if window.__TAURI_INTERNALS__}
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="autostart">Bilgisayar açılınca başlat</Field.Label>
					<Field.Description>
						Oturum açtığınızda Divit kendiliğinden açılır
					</Field.Description>
				</Field.Content>
				<Switch
					id="autostart"
					checked={autostartQuery.data ?? false}
					onCheckedChange={(checked) => {
						if (checked) {
							enableAutostartMutation.mutate(undefined, {
								onError: (error) => rpc.notify.error(error),
							});
						} else {
							disableAutostartMutation.mutate(undefined, {
								onError: (error) => rpc.notify.error(error),
							});
						}
					}}
					disabled={autostartQuery.isPending ||
						enableAutostartMutation.isPending ||
						disableAutostartMutation.isPending}
				/>
			</Field.Field>
			<Field.Field orientation="horizontal">
				<Field.Content>
					<Field.Label for="notifications">
						{IS_WINDOWS ? 'Windows bildirimleri' : 'Sistem bildirimleri'}
					</Field.Label>
					<Field.Description>
						Bir sorun çıktığında ya da kaçırabileceğiniz bir şey olduğunda
					</Field.Description>
				</Field.Content>
				<Switch
					id="notifications"
					bind:checked={() => settings.get('notifications.outsideApp'),
						(v) => settings.set('notifications.outsideApp', v)}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="always-on-top">Pencereyi üstte tut</Field.Label>
				<Select.Root
					type="single"
					bind:value={() => settings.get('ui.alwaysOnTop'),
					(v) => settings.set('ui.alwaysOnTop', v)}
				>
					<Select.Trigger id="always-on-top" class="w-full">
						{alwaysOnTopLabel ?? 'Ne zaman üstte dursun'}
					</Select.Trigger>
					<Select.Content>
						{#each ALWAYS_ON_TOP_MODE_OPTIONS as item}
							<Select.Item value={item.value} label={item.label} />
						{/each}
					</Select.Content>
				</Select.Root>
			</Field.Field>
		{/if}
	</Field.Group>
</Field.Set>
