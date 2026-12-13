import {
	defineErrors,
	extractErrorMessage,
	type InferErrors,
} from 'wellcrafted/error';
import { Err, type Result, tryAsync } from 'wellcrafted/result';

const MAX_FILE_SIZE_MB = 1000 as const;
const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';

/**
 * Batch models that accept `no_verbatim`. The scribe_v1 models don't support
 * it, so we leave the flag off for them instead of sending an unknown field.
 *
 * @see https://elevenlabs.io/docs/overview/models
 */
const NO_VERBATIM_MODELS: ReadonlySet<string> = new Set([
	'scribe_v3',
	'scribe_v2',
]);

/** How scribe_v3 writes numbers. `auto` lets the model choose. */
export type ElevenLabsNumbersFormat = 'auto' | 'digits' | 'words';

/**
 * Form fields only scribe_v3 accepts. ElevenLabs rejects them with
 * `invalid_parameters` on any other model, so other models get none.
 *
 * Secondary languages are declared alongside a main `language_code`, so they
 * are skipped when the main language is auto-detected.
 *
 * @see https://elevenlabs.io/docs/eleven-api/guides/how-to/speech-to-text/batch/number-and-language-options
 */
export function scribeV3Fields({
	modelName,
	outputLanguage,
	secondaryLanguage,
	numbersFormat,
}: {
	modelName: string;
	outputLanguage: string;
	secondaryLanguage: string;
	numbersFormat: ElevenLabsNumbersFormat;
}): [name: string, value: string][] {
	if (modelName !== 'scribe_v3') return [];
	const fields: [string, string][] = [];
	if (numbersFormat !== 'auto') fields.push(['numbers_format', numbersFormat]);
	if (
		outputLanguage !== 'auto' &&
		secondaryLanguage !== 'none' &&
		secondaryLanguage !== outputLanguage
	) {
		fields.push(['secondary_language_codes', secondaryLanguage]);
	}
	return fields;
}

/** One entry of the `words` array in an ElevenLabs transcription response. */
export type ElevenLabsWord = {
	text: string;
	type: 'word' | 'spacing' | 'audio_event';
	speaker_id?: string | null;
};

/**
 * Turn diarized words into speaker turns labeled S1, S2, and so on, numbered
 * in the order speakers first talk. Returns `null` when the audio has fewer
 * than two speakers, so single-speaker dictation keeps the plain transcript.
 *
 * @example
 * ```ts
 * formatSpeakerTurns(words);
 * // "S1: Merhaba, nasılsın?\nS2: İyiyim, teşekkürler."
 * ```
 */
export function formatSpeakerTurns(words: ElevenLabsWord[]): string | null {
	const labels = new Map<string, string>();
	const turns: { label: string; text: string }[] = [];

	for (const word of words) {
		const current = turns.at(-1);
		// Spacing and unlabeled words belong to whoever is talking right now.
		if (word.type === 'spacing' || !word.speaker_id) {
			if (current) current.text += word.text;
			continue;
		}
		let label = labels.get(word.speaker_id);
		if (!label) {
			label = `S${labels.size + 1}`;
			labels.set(word.speaker_id, label);
		}
		if (current?.label === label) {
			current.text += word.text;
		} else {
			turns.push({ label, text: word.text });
		}
	}

	if (labels.size < 2) return null;
	return turns
		.map(({ label, text }) => `${label}: ${text.trim()}`)
		.join('\n');
}

export const ElevenLabsError = defineErrors({
	MissingApiKey: () => ({
		message: 'ElevenLabs API key is required',
	}),
	FileTooLarge: ({
		sizeMb,
		maxMb,
	}: {
		sizeMb: number;
		maxMb: number;
	}) => ({
		message: `File size ${sizeMb.toFixed(1)}MB exceeds ${maxMb}MB limit`,
		sizeMb,
		maxMb,
	}),
	ApiError: ({
		status,
		body,
	}: {
		status: number;
		body: string;
	}) => ({
		message: `ElevenLabs API error ${status}: ${body}`,
		status,
		body,
	}),
	/** No answer came back. Whether the audio got there isn't known. */
	Connection: ({ cause }: { cause: unknown }) => ({
		message: extractErrorMessage(cause),
		cause,
	}),
	Unexpected: ({ cause }: { cause: unknown }) => ({
		message: extractErrorMessage(cause),
		cause,
	}),
});
export type ElevenLabsError = InferErrors<typeof ElevenLabsError>;

export const ElevenLabsTranscriptionServiceLive = {
	transcribe: async (
		audioBlob: Blob,
		options: {
			prompt: string;
			temperature: string;
			outputLanguage: string;
			apiKey: string;
			modelName: string;
			/** Remove filler words, false starts, and non-speech sounds. */
			noVerbatim: boolean;
			/** Label which speaker said each word. */
			diarize: boolean;
			/**
			 * Prefix speaker turns with S1, S2, … when more than one speaker is
			 * detected. Only takes effect when `diarize` is on.
			 */
			labelSpeakers: boolean;
			/** Second language mixed into the audio, or `none`. scribe_v3 only. */
			secondaryLanguage: string;
			/** Write numbers as digits or words. scribe_v3 only. */
			numbersFormat: ElevenLabsNumbersFormat;
		},
	): Promise<Result<string, ElevenLabsError>> => {
		if (!options.apiKey) return ElevenLabsError.MissingApiKey();

		const sizeMb = audioBlob.size / (1024 * 1024);
		if (sizeMb > MAX_FILE_SIZE_MB) {
			return ElevenLabsError.FileTooLarge({
				sizeMb,
				maxMb: MAX_FILE_SIZE_MB,
			});
		}

		const formData = new FormData();
		formData.append('file', audioBlob);
		formData.append('model_id', options.modelName);
		if (options.outputLanguage !== 'auto') {
			formData.append('language_code', options.outputLanguage);
		}
		formData.append('tag_audio_events', 'false');
		formData.append('diarize', String(options.diarize));
		if (options.noVerbatim && NO_VERBATIM_MODELS.has(options.modelName)) {
			formData.append('no_verbatim', 'true');
		}
		for (const [name, value] of scribeV3Fields(options)) {
			formData.append(name, value);
		}

		const { data: response, error: fetchError } = await tryAsync({
			try: () =>
				fetch(ELEVENLABS_STT_URL, {
					method: 'POST',
					headers: { 'xi-api-key': options.apiKey },
					body: formData,
				}),
			catch: (cause) => ElevenLabsError.Connection({ cause }),
		});
		if (fetchError) return Err(fetchError);

		if (!response.ok) {
			const body = await response.text().catch(() => '');
			return ElevenLabsError.ApiError({ status: response.status, body });
		}

		return tryAsync({
			try: async () => {
				const data = (await response.json()) as {
					text: string;
					words?: ElevenLabsWord[];
				};
				if (options.diarize && options.labelSpeakers && data.words) {
					const labeled = formatSpeakerTurns(data.words);
					if (labeled) return labeled;
				}
				return data.text.trim();
			},
			catch: (cause) => ElevenLabsError.Unexpected({ cause }),
		});
	},
};

export type ElevenLabsTranscriptionService =
	typeof ElevenLabsTranscriptionServiceLive;
