/**
 * What the pending card (src-tauri/src/pending_card.rs) says about each
 * recording waiting for the user. The card only draws it; the texts are in
 * Turkish like the rest of the card.
 */

import type { Recording } from '$lib/workspace';

/** Must match `PendingRecording` in src-tauri/src/pending_card.rs */
export type PendingItem = {
	recordingId: string;
	title: string;
	detail: string;
	/** See `basisOf` */
	basis: string;
	error?: string;
};

type Waiting = Extract<NonNullable<Recording['hold']>, { state: 'waiting' }>;

/**
 * Everything the user's answer rests on, to the last digit: why the recording
 * waits, the amounts before rounding, the settings they were measured with,
 * and where it would go now. An answer given on one basis doesn't hold for
 * another, even if the card reads the same.
 */
export function basisOf(hold: Waiting, provider: string): string {
	return JSON.stringify([hold.skipped, provider]);
}

/** The recordings to ask about, in the order given */
export function pendingItems(
	recordings: Recording[],
	{
		provider,
		isBusy,
		errorOf,
		now,
	}: {
		/** Where a recording would be sent now */
		provider: string;
		/** Being sent or deleted: nothing to ask at the moment */
		isBusy: (recordingId: string) => boolean;
		/** Why the last try to send it from the card failed */
		errorOf: (recordingId: string) => string | undefined;
		now: Date;
	},
): PendingItem[] {
	return recordings.flatMap((recording) => {
		const { id, hold } = recording;
		if (hold?.state !== 'waiting' || isBusy(id)) return [];
		const error =
			errorOf(id) ??
			// Tried before the app was restarted: why is no longer known
			(recording.transcriptionStatus === 'FAILED'
				? 'Önceki gönderim başarısız oldu'
				: undefined);
		return [
			{
				recordingId: id,
				title: titleOf(recording, now),
				detail: detailOf(hold.skipped, provider),
				basis: basisOf(hold, provider),
				...(error === undefined ? {} : { error }),
			},
		];
	});
}

function titleOf({ recordedAt, duration }: Recording, now: Date): string {
	const at = new Date(recordedAt);
	const length =
		duration === undefined
			? 'Süresi bilinmeyen kayıt'
			: `${formatLength(duration)} kayıt`;
	if (Number.isNaN(at.getTime())) return length;
	const time = at.toLocaleTimeString('tr-TR', {
		hour: '2-digit',
		minute: '2-digit',
	});
	if (at.toDateString() === now.toDateString()) return `${time} · ${length}`;
	const day = at.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
	return `${day} ${time} · ${length}`;
}

function detailOf(skipped: Waiting['skipped'], provider: string): string {
	switch (skipped.reason) {
		case 'compression-failed':
			return `Kayıt sıkıştırılamadı, tamamı gönderilecek (${provider})`;
		case 'trim-unverified':
			return `Sessizlik çıkarılınca ses kaldığı doğrulanamadı, kaydın tamamı gönderilecek (${provider})`;
		case 'damaged-recording':
			return `Kayıt eksik, kaydedilen kısım gönderilecek (${provider})`;
		case 'awaiting-confirmation': {
			const amount =
				skipped.sendSeconds !== undefined
					? formatLength(skipped.sendSeconds)
					: skipped.removesSilence
						? 'Sessizlik çıkarılıp'
						: 'Tamamı';
			const send = `${amount} gönderilecek (${provider})`;
			switch (skipped.why) {
				case 'long-recording':
					return `${send} · ${
						skipped.ownSpeechSeconds === undefined
							? 'konuşma ölçülemedi'
							: skipped.ownSpeechSeconds === 0
								? 'yalnızca mikrofonda konuşma yok'
								: `yalnızca mikrofonda ${formatLength(skipped.ownSpeechSeconds)} konuşma`
					}`;
				case 'little-speech':
					return `${send} · ${formatShare(skipped.speechShare)}`;
				case 'unknown-length':
					// The title says so
					return send;
			}
		}
	}
}

function formatShare(share: number): string {
	if (share === 0) return 'konuşma algılanmadı';
	const percent = Math.round(share * 100);
	return percent < 1
		? "konuşma oranı %1'in altında"
		: `konuşma oranı %${percent}`;
}

/** With units: "20:13" would read as a time of day */
function formatLength(seconds: number): string {
	if (seconds > 0 && seconds < 1) return "1 sn'den kısa";
	const total = Math.round(seconds);
	const [h, m, s] = [
		Math.floor(total / 3600),
		Math.floor((total % 3600) / 60),
		total % 60,
	];
	// Past an hour, seconds no longer matter
	const parts =
		h > 0
			? [
					[h, 'sa'],
					[m, 'dk'],
				]
			: [
					[m, 'dk'],
					[s, 'sn'],
				];
	const shown = parts
		.filter(([n]) => n !== 0)
		.map(([n, unit]) => `${n} ${unit}`);
	return shown.length > 0 ? shown.join(' ') : '0 sn';
}
