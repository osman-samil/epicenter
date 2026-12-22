/**
 * A reminder, once and silent, when a recording started by hand gets longer
 * than 15 minutes: from then on it is sent on its own only with enough
 * speech heard only by the microphone (rule C, see `autoSendDecision`).
 */

import { notify } from './notify';
import { currentRecordingId } from './recorder';
import { AUTO_SEND } from './transcription';

let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Schedules the reminder for a recording that started at `startedAt`
 * (epoch ms), replacing any earlier one. It is shown just past the limit
 * (at the limit itself the shorter recordings' rule still holds), and only
 * if that recording is still the one in progress.
 */
export function remindWhenLong(
	recordingId: string | undefined,
	startedAt: number,
) {
	clearLongRecordingReminder();
	if (!recordingId) return;
	const due = startedAt + (AUTO_SEND.longRecordingSeconds + 1) * 1000;
	timer = setTimeout(
		() => {
			timer = null;
			if (currentRecordingId() !== recordingId) return;
			const minutes = AUTO_SEND.longRecordingSeconds / 60;
			const ownMinutes = AUTO_SEND.minOwnSpeechSeconds / 60;
			notify.info({
				title: `⏱️ Kayıt ${minutes} dakikayı geçti`,
				description: `Bundan sonra kendiliğinden gönderilmesi için yalnız mikrofonun duyduğu en az ${ownMinutes} dakika konuşma olması gerekir; yoksa onayınızı bekler.`,
				silent: true,
				outsideApp: true,
			});
		},
		Math.max(0, due - Date.now()),
	);
}

/** Drops the pending reminder (the recording stopped or was cancelled) */
export function clearLongRecordingReminder() {
	if (timer) {
		clearTimeout(timer);
		timer = null;
	}
}
