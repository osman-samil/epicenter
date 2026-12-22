import { defineKv, defineTable, defineWorkspace, type InferTableRow } from '@epicenter/workspace';
import { type } from 'arktype';
import type { JsonValue } from 'wellcrafted/json';

// ── Constant imports ─────────────────────────────────────────────────────────

import { RECORDING_MODES } from '$lib/constants/audio/recording-modes';
import { INFERENCE_PROVIDER_IDS } from '$lib/constants/inference';
import { IS_WINDOWS } from '$lib/constants/platform';
import {
	TRANSCRIPTION,
	TRANSCRIPTION_SERVICE_IDS,
} from '$lib/constants/transcription';
import { ALWAYS_ON_TOP_MODES } from '$lib/constants/ui/always-on-top';
import { FFMPEG_DEFAULT_COMPRESSION_OPTIONS } from '$lib/services/desktop/recorder/ffmpeg';

/**
 * Tables store normalized domain entities. Each row is replaced atomically via
 * `table.set()` — there's no field-level merging. Schemas validate on read, so old
 * data stays in storage until explicitly rewritten.
 */
/** Mirrors `RecordingQuality` in services/recorder/types.ts. */
const recordingQuality = type({
	outages: type({
		source: "'microphone' | 'output'",
		device: 'string',
		fromSecs: 'number',
		toSecs: 'number',
	}).array(),
	devicesLeft: type({ device: 'string', atSecs: 'number' }).array(),
	droppedMs: 'number',
	lateMs: 'number',
	overlapMs: 'number',
	writeError: 'string | null',
	finalizeError: 'string | null',
});

/** Mirrors `SpeechStats` in services/recorder/types.ts. */
const speechStats = type({
	analyzedSeconds: 'number',
	speechSeconds: 'number',
	micSpeechSeconds: 'number',
	systemSpeechSeconds: 'number',
	micOnlySpeechSeconds: 'number',
	complete: 'boolean',
});

/** An amount that may be unknown. Written as a check of its own: arktype's
 * `number | undefined` lets NaN through. */
const knownAmount = type.number
	.narrow((n, ctx) => (Number.isFinite(n) && n >= 0) || ctx.mustBe('an amount'))
	.or('undefined');

/**
 * Why a recording wasn't sent on its own and waits for the user: the outcomes
 * of `SkippedTranscription` (query/transcription.ts) that `holdsForUser`
 * names, kept whole so the question can be asked again after a restart.
 */
const awaitingConfirmation = type({
	kind: "'skipped'",
	reason: "'awaiting-confirmation'",
	'originalSeconds?': knownAmount,
	'sendSeconds?': knownAmount,
	settings: 'string',
	provider: 'string',
	removesSilence: 'boolean',
});
const heldTranscription = awaitingConfirmation
	.and({ why: "'little-speech'", speechShare: 'number >= 0' })
	.or(
		awaitingConfirmation.and({
			why: "'long-recording'",
			'ownSpeechSeconds?': knownAmount,
		}),
	)
	.or(awaitingConfirmation.and({ why: "'unknown-length'" }))
	.or({
		kind: "'skipped'",
		reason: "'compression-failed'",
		message: 'string',
	})
	.or({ kind: "'skipped'", reason: "'trim-unverified'" })
	.or({
		kind: "'skipped'",
		reason: "'damaged-recording'",
		message: 'string',
		savedAudio: "'some'",
	});

/** A recording not sent on its own: the user is asked, or has said no. */
const recordingHold = type({
	state: "'waiting'",
	skipped: heldTranscription,
}).or({ state: "'declined'" });

/**
 * Reads a hold, leaving out one that isn't valid (written by another build,
 * say): a row that fails its schema isn't listed at all, and the recording
 * matters more than the question about it.
 */
const readableHold = type.unknown.as<JsonValue | undefined>().pipe((value) => {
	const hold = recordingHold(value);
	return hold instanceof type.errors ? undefined : hold;
});

/** What is left of tries to send a recording that failed. */
const failedSend = type({
	/** Why the last one failed: `SendFailure` in $lib/result, where known, or
	 * `interrupted` when the app closed on it */
	kind: "'not-sent' | 'unreadable' | 'no-key' | 'key' | 'credits' | 'refused' | 'busy' | 'unavailable' | 'connection' | 'interrupted' | 'unknown'",
	/** Whether any of them may have reached a provider */
	wentOut: 'boolean',
	/** Whether a provider may have charged for any of them */
	mayHaveCharged: 'boolean',
});

/** Reads what is left of failed tries, like `readableHold` */
const readableFailedSend = type.unknown
	.as<JsonValue | undefined>()
	.pipe((value) => {
		const failed = failedSend(value);
		return failed instanceof type.errors ? undefined : failed;
	});

/** Audio recordings captured by the user. One row per recording session. */
const recordings = defineTable(
	type({
		id: 'string',
		title: 'string',
		subtitle: 'string',
		timestamp: 'string',
		createdAt: 'string',
		updatedAt: 'string',
		transcribedText: 'string',
		transcriptionStatus: "'UNPROCESSED' | 'TRANSCRIBING' | 'DONE' | 'FAILED'",
		_v: '1',
	}),
	type({
		id: 'string',
		title: 'string',
		recordedAt: 'string',
		updatedAt: 'string',
		transcript: 'string',
		transcriptionStatus: "'UNPROCESSED' | 'TRANSCRIBING' | 'DONE' | 'FAILED'",
		// Duration in seconds
		'duration?': 'number | undefined',
		// What went wrong while recording (source outages, lost audio, file
		// errors); only kept when something did. Added within version 2:
		// optional, and builds that don't know it ignore it
		'quality?': recordingQuality.or('undefined'),
		// What the speech detector found while recording (native recorder);
		// decides whether it is sent without asking. Added within version 2
		// the same way
		'speech?': speechStats.or('undefined'),
		// Set when it wasn't sent on its own and the user decides, until it is
		// transcribed. Added within version 2 the same way
		'hold?': readableHold,
		// Set with FAILED once the audio is known to be kept, until it is
		// transcribed. Added within version 2 the same way; a FAILED one
		// without it is from before, or has no audio to send again
		'failedSend?': readableFailedSend,
		_v: '2',
	}),
).migrate((row) => {
	switch (row._v) {
		case 1: {
			return {
				id: row.id,
				title: row.title,
				recordedAt: row.timestamp,
				updatedAt: row.updatedAt,
				transcript: row.transcribedText,
				transcriptionStatus: row.transcriptionStatus,
				duration: undefined,
				_v: 2,
			};
		}
		case 2:
			return row;
	}
});

/** Recording row type inferred from the latest workspace table schema version. */
export type Recording = InferTableRow<typeof recordings>;

/** User-defined transformation pipelines. Each transformation has ordered steps. */
const transformations = defineTable(
	type({
		id: 'string',
		title: 'string',
		description: 'string',
		createdAt: 'string',
		updatedAt: 'string',
		_v: '1',
	}),
);

/**
 * Individual steps within a transformation pipeline.
 *
 * Uses a flat row schema — all `prompt_transform` and `find_replace` fields are
 * present on every row, discriminated by the `type` field. This is intentional:
 *
 * - `table.set()` replaces the entire row. A discriminated union would lose the
 *   inactive variant's data on every write. Flat rows preserve everything.
 * - Per-provider model memory: each inference provider's model selection is stored
 *   independently. Switching providers and switching back retains your choices.
 *
 * @see {@link https://github.com/EpicenterHQ/epicenter/blob/main/specs/20260312T170000-whispering-workspace-polish-and-migration.md | Spec Decision 1}
 */
const transformationSteps = defineTable(
	type({
		id: 'string',
		transformationId: 'string',
		order: 'number',
		type: "'prompt_transform' | 'find_replace'",

		// Prompt transform: active provider
		inferenceProvider: type.enumerated(...INFERENCE_PROVIDER_IDS),

		// Prompt transform: per-provider model memory
		openaiModel: 'string',
		groqModel: 'string',
		anthropicModel: 'string',
		googleModel: 'string',
		openrouterModel: 'string',
		customModel: 'string',
		customBaseUrl: 'string',

		// Prompt transform: prompt templates
		systemPromptTemplate: 'string',
		userPromptTemplate: 'string',

		// Find & replace
		findText: 'string',
		replaceText: 'string',
		useRegex: 'boolean',

		_v: '1',
	}),
);

/**
 * Execution records for transformation pipelines. One run per invocation.
 *
 * Uses a discriminated union on `status`—unlike `transformationSteps` (which uses
 * flat rows to preserve per-provider model memory across type switches), runs have
 * one-way state transitions (running → completed | failed) with no data to preserve
 * across states. The union ensures `output` exists only on completed runs and `error`
 * exists only on failed runs, eliminating null checks after status narrowing.
 *
 * @see {@link https://github.com/EpicenterHQ/epicenter/blob/main/specs/20260312T170000-whispering-workspace-polish-and-migration.md | Spec Decision 1}
 */
const TransformationRunBase = type({
	id: 'string',
	transformationId: 'string',
	recordingId: 'string | null',
	input: 'string',
	startedAt: 'string',
	completedAt: 'string | null',
	_v: '1',
});

const transformationRuns = defineTable(
	TransformationRunBase.merge(
		type.or(
			{ status: "'running'" },
			{ status: "'completed'", output: 'string' },
			{ status: "'failed'", error: 'string' },
		),
	),
);

/**
 * Per-step execution records within a transformation run.
 *
 * Same discriminated union pattern as `transformationRuns`—`output` and `error`
 * are only present on the relevant status variant.
 */
const TransformationStepRunBase = type({
	id: 'string',
	transformationRunId: 'string',
	stepId: 'string',
	order: 'number',
	input: 'string',
	startedAt: 'string',
	completedAt: 'string | null',
	_v: '1',
});

const transformationStepRuns = defineTable(
	TransformationStepRunBase.merge(
		type.or(
			{ status: "'running'" },
			{ status: "'completed'", output: 'string' },
			{ status: "'failed'", error: 'string' },
		),
	),
);

/**
 * Synced settings stored as individual KV entries with last-write-wins resolution.
 *
 * Each key is independently resolved — two devices can change different settings
 * simultaneously without one overwriting the other. Dot-notation keys create a
 * natural namespace hierarchy and give per-key LWW granularity (unlike table rows
 * which are replaced atomically).
 *
 * Only preferences that roam across devices live here. API keys, filesystem paths,
 * hardware device IDs, base URLs, and global shortcuts stay in localStorage.
 */
/**
 * Sound effect toggles. Each event can independently play/mute a sound.
 * Manual = user-initiated recording. VAD = voice activity detection.
 */
const sound = {
	'sound.manualStart': defineKv(type('boolean'), false),
	'sound.manualStop': defineKv(type('boolean'), false),
	'sound.manualCancel': defineKv(type('boolean'), false),
	'sound.vadStart': defineKv(type('boolean'), false),
	'sound.vadCapture': defineKv(type('boolean'), false),
	'sound.vadStop': defineKv(type('boolean'), false),
	'sound.transcriptionComplete': defineKv(type('boolean'), false),
	'sound.transformationComplete': defineKv(type('boolean'), false),
} as const;

/**
 * Output behavior after transcription/transformation completes.
 * Controls clipboard, cursor paste, and simulated Enter key per pipeline stage.
 *
 * Uses `output.*` prefix to separate post-processing behavior from service
 * configuration—avoids polluting `transcription.*` and `transformation.*`
 * namespaces with unrelated concerns.
 */
const output = {
	'output.transcription.clipboard': defineKv(type('boolean'), true),
	'output.transcription.cursor': defineKv(type('boolean'), true),
	'output.transcription.enter': defineKv(type('boolean'), false),
	'output.transformation.clipboard': defineKv(type('boolean'), true),
	'output.transformation.cursor': defineKv(type('boolean'), false),
	'output.transformation.enter': defineKv(type('boolean'), false),
} as const;

/**
 * Whether what matters outside the app (see `isShownOutsideApp`) is a Windows
 * notification too. Off: the tray icon and the card about waiting recordings
 * are enough for most.
 */
const notifications = {
	'notifications.outsideApp': defineKv(type('boolean'), false),
} as const;

/** Window behavior and navigation layout preferences. */
const ui = {
	'ui.alwaysOnTop': defineKv(type.enumerated(...ALWAYS_ON_TOP_MODES), 'Never'),
} as const;

/**
 * Recording retention policy. `maxCount` is stored as an integer — the old
 * settings schema used `string.digits` for localStorage; the workspace uses
 * the semantically correct numeric type.
 */
const dataRetention = {
	'retention.strategy': defineKv(
		type("'keep-forever' | 'limit-count'"),
		'keep-forever',
	),
	'retention.maxCount': defineKv(type('number.integer >= 1'), 100),
} as const;

/** User's preferred recording mode — manual trigger vs voice activity detection. */
const recording = {
	'recording.mode': defineKv(type.enumerated(...RECORDING_MODES), 'manual'),
} as const;

/**
 * Transcription service and per-service model selections.
 *
 * Each service's model is its own KV entry so switching from OpenAI → Groq and
 * back preserves your OpenAI model choice. `temperature` is stored as a number
 * (0–1) — the old settings schema used a string for localStorage.
 *
 * @see {@link https://github.com/EpicenterHQ/epicenter/blob/main/specs/20260312T170000-whispering-workspace-polish-and-migration.md | Spec Decision 2}
 */
const transcription = {
	'transcription.service': defineKv(
		type.enumerated(...TRANSCRIPTION_SERVICE_IDS),
		// Moonshine isn't offered on Windows (see TRANSCRIPTION_SERVICES)
		IS_WINDOWS ? 'ElevenLabs' : 'moonshine',
	),
	'transcription.openai.model': defineKv(
		type('string'),
		TRANSCRIPTION.OpenAI.defaultModel,
	),
	'transcription.groq.model': defineKv(
		type('string'),
		TRANSCRIPTION.Groq.defaultModel,
	),
	'transcription.elevenlabs.model': defineKv(
		type('string'),
		TRANSCRIPTION.ElevenLabs.defaultModel,
	),
	'transcription.elevenlabs.noVerbatim': defineKv(type('boolean'), true),
	'transcription.elevenlabs.diarize': defineKv(type('boolean'), true),
	'transcription.elevenlabs.labelSpeakers': defineKv(type('boolean'), true),
	'transcription.elevenlabs.secondaryLanguage': defineKv(type('string'), 'en'),
	'transcription.elevenlabs.numbersFormat': defineKv(
		type("'auto' | 'digits' | 'words'"),
		'digits',
	),
	// Not 'auto': detection picks wrong languages for short or unclear speech,
	// and ElevenLabs takes a second language only next to a chosen one
	'transcription.language': defineKv(type('string'), 'tr'),
	'transcription.prompt': defineKv(type('string'), ''),
	'transcription.temperature': defineKv(type('0 <= number <= 1'), 0),
	'transcription.compressionEnabled': defineKv(type('boolean'), true),
	'transcription.compressionOptions': defineKv(
		type('string'),
		FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
	),
} as const;

/**
 * Currently active transformation pipeline and default completion model.
 *
 * `selectedId`: FK to `transformations` table. `null` = no transformation selected.
 * `openrouterModel`: Default OpenRouter model for new transformation steps.
 * Merged from `completion.*` — this is transformation pipeline config, not a separate domain.
 */
const transformation = {
	'transformation.selectedId': defineKv(type('string | null'), null),
	'transformation.openrouterModel': defineKv(
		type('string'),
		'mistralai/mixtral-8x7b',
	),
} as const;

/** Anonymized event logging (Aptabase). Off, with no page to turn it on: this
 * build has no Aptabase key and sends nothing. */
const analytics = {
	'analytics.enabled': defineKv(type('boolean'), false),
} as const;

/**
 * In-app keyboard shortcuts. System-global shortcuts are device-specific and stay
 * in localStorage — these are only the shortcuts within the Whispering window.
 * `null` = unbound.
 */
const shortcuts = {
	'shortcut.toggleManualRecording': defineKv(type('string | null'), ' '),
	'shortcut.startManualRecording': defineKv(type('string | null'), null),
	'shortcut.stopManualRecording': defineKv(type('string | null'), null),
	'shortcut.cancelManualRecording': defineKv(type('string | null'), 'c'),
	'shortcut.toggleVadRecording': defineKv(type('string | null'), 'v'),
	'shortcut.startVadRecording': defineKv(type('string | null'), null),
	'shortcut.stopVadRecording': defineKv(type('string | null'), null),
	'shortcut.pushToTalk': defineKv(type('string | null'), 'p'),
	'shortcut.openTransformationPicker': defineKv(type('string | null'), 't'),
	'shortcut.runTransformationOnClipboard': defineKv(type('string | null'), 'r'),
} as const;

/**
 * The Whispering workspace definition — 5 normalized tables for domain data
 * and ~40 KV entries for synced preferences.
 */
export const whisperingDefinition = defineWorkspace({
	id: 'whispering',
	tables: {
		recordings,
		transformations,
		transformationSteps,
		transformationRuns,
		transformationStepRuns,
	},
	kv: {
		...sound,
		...output,
		...notifications,
		...ui,
		...dataRetention,
		...recording,
		...transcription,
		...transformation,
		...analytics,
		...shortcuts,
	},
});
