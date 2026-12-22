<script lang="ts">
	import * as Field from '@epicenter/ui/field';
	import { Switch } from '@epicenter/ui/switch';
	import { settings } from '$lib/state/settings.svelte';
</script>

<svelte:head> <title>Ses ayarları - Divit</title> </svelte:head>

<Field.Set>
	<Field.Legend>Sesler</Field.Legend>
	<Field.Description>
		Hangi durumlarda ses çalınacağını seçin.
	</Field.Description>
	<Field.Separator />
	<Field.Group>
		<Field.Set>
			<Field.Legend variant="label">Elle kayıt</Field.Legend>
			<Field.Description>
				Kaydı elle başlatıp durdururken çalan sesler.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.manual-start"
						bind:checked={() => settings.get('sound.manualStart'),
							(v) => settings.set('sound.manualStart', v)}
					/>
					<Field.Label for="sound.playOn.manual-start">
						Kayıt başlayınca ses çal
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.manual-stop"
						bind:checked={() => settings.get('sound.manualStop'),
							(v) => settings.set('sound.manualStop', v)}
					/>
					<Field.Label for="sound.playOn.manual-stop">
						Kayıt durunca ses çal
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.manual-cancel"
						bind:checked={() => settings.get('sound.manualCancel'),
							(v) => settings.set('sound.manualCancel', v)}
					/>
					<Field.Label for="sound.playOn.manual-cancel">
						Kayıt iptal edilince ses çal
					</Field.Label>
				</Field.Field>
			</Field.Group>
		</Field.Set>

		<Field.Separator />

		<Field.Set>
			<Field.Legend variant="label">Sesle kayıt</Field.Legend>
			<Field.Description>
				Konuşmayla başlayan kayıtta çalan sesler.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.vad-start"
						bind:checked={() => settings.get('sound.vadStart'),
							(v) => settings.set('sound.vadStart', v)}
					/>
					<Field.Label for="sound.playOn.vad-start">
						Sesle kayıt açılınca ses çal
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.vad-capture"
						bind:checked={() => settings.get('sound.vadCapture'),
							(v) => settings.set('sound.vadCapture', v)}
					/>
					<Field.Label for="sound.playOn.vad-capture">
						Konuşma kaydedilince ses çal
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="sound.playOn.vad-stop"
						bind:checked={() => settings.get('sound.vadStop'),
							(v) => settings.set('sound.vadStop', v)}
					/>
					<Field.Label for="sound.playOn.vad-stop">
						Sesle kayıt kapanınca ses çal
					</Field.Label>
				</Field.Field>
			</Field.Group>
		</Field.Set>

		<Field.Separator />

		<Field.Set>
			<Field.Legend variant="label">İş bitince</Field.Legend>
			<Field.Description>
				Metin ya da dönüşüm hazır olunca çalan sesler.
			</Field.Description>
			<Field.Group>
				<Field.Field orientation="horizontal">
					<Switch
						id="play-sound-transcription"
						bind:checked={() => settings.get('sound.transcriptionComplete'),
							(v) => settings.set('sound.transcriptionComplete', v)}
					/>
					<Field.Label for="play-sound-transcription">
						Metin hazır olunca ses çal
					</Field.Label>
				</Field.Field>

				<Field.Field orientation="horizontal">
					<Switch
						id="play-sound-transformation"
						bind:checked={() => settings.get('sound.transformationComplete'),
							(v) => settings.set('sound.transformationComplete', v)}
					/>
					<Field.Label for="play-sound-transformation">
						Dönüşüm bitince ses çal
					</Field.Label>
				</Field.Field>
			</Field.Group>
		</Field.Set>
	</Field.Group>
</Field.Set>
