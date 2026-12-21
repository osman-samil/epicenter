import { notify } from './notify';
import { text } from './text';

/**
 * Transcribed and paid for, but the recording couldn't keep its transcript:
 * the clipboard and this notice are the only places it is in, so the notice
 * stays, with the text in its details.
 */
export async function deliverUnstored({
	transcript,
	error,
	toastId,
}: {
	transcript: string;
	/** What it is found in (see `unstoredTranscript`) */
	error: unknown;
	/** The notification to turn into this notice, if one is showing */
	toastId?: string;
}) {
	const { error: copyError } = await text.copyToClipboard({
		text: transcript,
	});
	notify.warning({
		id: toastId,
		title: '⚠️ Metin kayda yazılamadı',
		description: `${
			copyError ? 'Metin yalnızca' : 'Metin panoda ve'
		} bu bildirimin ayrıntılarında. Kaydı yeniden göndermek yeniden ücretlendirilir.`,
		action: { type: 'more-details', error },
		persist: true,
	});
}
