/**
 * Single source of truth for transcription services and their models.
 *
 * Access patterns:
 * - Service IDs:    `keyof typeof TRANSCRIPTION` → 'OpenAI' | 'Groq' | ...
 * - Cloud models:   `TRANSCRIPTION.OpenAI.models` → readonly [{name, description, cost}, ...]
 * - Model names:    `TRANSCRIPTION.OpenAI.models.map(m => m.name)` for schema enums
 * - Labels:         `TRANSCRIPTION.OpenAI.label` → 'OpenAI'
 * - Capabilities:   `TRANSCRIPTION.OpenAI.capabilities.supportsPrompt`
 * - Default model:  `TRANSCRIPTION.OpenAI.defaultModel` → 'whisper-1'
 * - Enumerate:      `Object.keys(TRANSCRIPTION)` / `Object.entries(TRANSCRIPTION)`
 * - Schema:         `type.enumerated(...TRANSCRIPTION.OpenAI.models.map(m => m.name))`
 */
export const TRANSCRIPTION = {
	// ── Cloud services ──────────────────────────────────────────────
	OpenAI: {
		label: 'OpenAI',
		location: 'cloud',
		defaultModel: 'whisper-1',
		models: [
			{
				name: 'whisper-1',
				description:
					"OpenAI'ın çok dilli temel modeli. Birçok iş için güvenilir ve doğru.",
				cost: '$0.36/saat',
			},
			{
				name: 'gpt-4o-transcribe',
				description:
					'GPT-4o tabanlı; bağlamı daha iyi anlar. Zor ses kayıtları için en iyisi.',
				cost: '$0.36/saat',
			},
			{
				name: 'gpt-4o-mini-transcribe',
				description:
					'Daha ucuz GPT-4o mini modeli. Sıradan işler için başarım ve fiyat dengesi iyi.',
				cost: '$0.18/saat',
			},
		],
		capabilities: {
			supportsPrompt: true,
			supportsTemperature: true,
			supportsLanguage: true,
		},
	},
	Groq: {
		label: 'Groq',
		location: 'cloud',
		defaultModel: 'whisper-large-v3-turbo',
		models: [
			{
				name: 'whisper-large-v3',
				description:
					'En yüksek doğruluk (%10,3 kelime hatası) ve çeviri dâhil tam çok dilli destek. Hatanın önemli olduğu işler için önerilir.',
				cost: '$0.111/saat',
			},
			{
				name: 'whisper-large-v3-turbo',
				description:
					'Hızlı, çok dilli ve doğruluğu iyi (%12 kelime hatası). Fiyatına göre en iyi seçenek.',
				cost: '$0.04/saat',
			},
		],
		capabilities: {
			supportsPrompt: true,
			supportsTemperature: true,
			supportsLanguage: true,
		},
	},
	ElevenLabs: {
		label: 'ElevenLabs',
		location: 'cloud',
		defaultModel: 'scribe_v3',
		models: [
			{
				name: 'scribe_v3',
				description:
					"En yeni model. 102 dilde Scribe v2'den %27 daha az kelime hatası yapar, konuşmacıları daha iyi ayırır. Dolgu sözlerini çıkarmayı, anahtar sözcük ipucunu ve varlık tanımayı destekler.",
				cost: '$0.20/saat',
			},
			{
				name: 'scribe_v2',
				description:
					"Bir önceki ana model. 90'dan fazla dilde konuşmacı ayırma, varlık tanıma, anahtar sözcük ipucu ve dolgu sözlerini çıkarma sunar.",
				cost: '$0.20/saat',
			},
			{
				name: 'scribe_v1',
				description:
					'Önceki kuşak model; İngilizcede %96,7 doğruluk. 99 dil, sözcük düzeyinde zaman damgası ve konuşmacı ayırma.',
				cost: '$0.40/saat',
			},
			{
				name: 'scribe_v1_experimental',
				description:
					"Scribe'ın deneme sürümü. En yeni özellikleri içerebilir ama kararsız çalışabilir.",
				cost: '$0.40/saat',
			},
		],
		capabilities: {
			// Its API takes no free text hint: the setting isn't sent
			supportsPrompt: false,
			supportsTemperature: true,
			supportsLanguage: true,
		},
	},

	// ── Local services ──────────────────────────────────────────────
	// Models are null — download metadata (file URLs, sizes, ONNX configs)
	// stays co-located with service implementations.
	whispercpp: {
		label: 'Whisper C++',
		location: 'local',
		models: null,
		capabilities: {
			supportsPrompt: true,
			supportsTemperature: false,
			supportsLanguage: true,
		},
	},
	parakeet: {
		label: 'Parakeet',
		location: 'local',
		models: null,
		capabilities: {
			supportsPrompt: false,
			supportsTemperature: false,
			supportsLanguage: false,
		},
	},
	moonshine: {
		label: 'Moonshine',
		location: 'local',
		models: null,
		capabilities: {
			supportsPrompt: false,
			supportsTemperature: false,
			supportsLanguage: false,
		},
	},
} as const;

export type TranscriptionServiceId = keyof typeof TRANSCRIPTION;

/** Convenience array for `type.enumerated(...TRANSCRIPTION_SERVICE_IDS)` in schemas. */
export const TRANSCRIPTION_SERVICE_IDS = Object.keys(
	TRANSCRIPTION,
) as TranscriptionServiceId[];

/** UI dropdown options for service selection. */
export const TRANSCRIPTION_SERVICE_OPTIONS = TRANSCRIPTION_SERVICE_IDS.map(
	(id) => ({
		value: id,
		label: TRANSCRIPTION[id].label,
	}),
);

/** Lookup: service ID → display label. */
export const TRANSCRIPTION_SERVICE_ID_TO_LABEL = Object.fromEntries(
	TRANSCRIPTION_SERVICE_IDS.map((id) => [id, TRANSCRIPTION[id].label]),
) as Record<TranscriptionServiceId, string>;
