import {
	FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
	FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
	trimsSilence,
} from '$lib/services/desktop/recorder/ffmpeg';

/**
 * The compression presets offered in settings (UI only: settings store the
 * options themselves). Whether one removes silence isn't written here: it
 * is read from its options, so the text can't drift from what it does.
 */
export const COMPRESSION_PRESETS = {
	recommended: {
		label: 'Recommended',
		icon: '🎯',
		summary: 'Opus at 32 kbps',
		options: FFMPEG_DEFAULT_COMPRESSION_OPTIONS,
	},
	preserve: {
		label: 'Preserve Audio',
		icon: '📼',
		summary: 'Opus at 32 kbps',
		options: '-c:a libopus -b:a 32k -ar 16000 -ac 1 -compression_level 10',
	},
	smallest: {
		label: 'Smallest',
		icon: '🗜️',
		summary: 'Opus at 16 kbps',
		options: FFMPEG_SMALLEST_COMPRESSION_OPTIONS,
	},
	compatible: {
		label: 'MP3',
		icon: '✅',
		// Its quality setting (-q:a), not -b:a, decides its real bitrate
		summary: 'MP3',
		options: '-c:a libmp3lame -b:a 32k -ar 16000 -ac 1 -q:a 9',
	},
} as const;

export type CompressionPresetKey = keyof typeof COMPRESSION_PRESETS;
type CompressionPreset = (typeof COMPRESSION_PRESETS)[CompressionPresetKey];

/** A preset's tooltip: what it encodes, and whether it removes silence */
export function presetTooltip(preset: CompressionPreset): string {
	return `${preset.summary}; ${
		trimsSilence(preset.options)
			? 'removes silence'
			: 'keeps all audio (no silence removed)'
	}`;
}

/** The preset these options are, exactly as its button shows it as active */
export function activePreset(
	options: string,
): CompressionPresetKey | undefined {
	return (Object.keys(COMPRESSION_PRESETS) as CompressionPresetKey[]).find(
		(key) => COMPRESSION_PRESETS[key].options === options,
	);
}

/**
 * What the options in use do with silence. A preset's options are known, so
 * it says what they do; for custom options only whether a silence removal
 * filter is there can be told (other options may still cut audio).
 */
export function trimmingNote(options: string): string {
	const preset = activePreset(options);
	const trims = trimsSilence(options);
	if (preset) {
		return trims
			? "This preset removes silence: long pauses are shortened, and a recording with nothing but silence isn't sent."
			: 'This preset keeps all audio: no silence is removed.';
	}
	return trims
		? 'Silence removal filter detected in these options.'
		: 'No silence removal filter detected in these options.';
}
