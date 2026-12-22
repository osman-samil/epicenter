/**
 * Window always-on-top behavior options
 */

/** Stored as they are: what the user sees is in ALWAYS_ON_TOP_MODE_LABELS */
export const ALWAYS_ON_TOP_MODES = [
	'Always',
	'When Recording and Transcribing',
	'When Recording',
	'Never',
] as const;

const ALWAYS_ON_TOP_MODE_LABELS: Record<
	(typeof ALWAYS_ON_TOP_MODES)[number],
	string
> = {
	Always: 'Her zaman',
	'When Recording and Transcribing': 'Kaydederken ve yazıya çevirirken',
	'When Recording': 'Kaydederken',
	Never: 'Hiçbir zaman',
};

export const ALWAYS_ON_TOP_MODE_OPTIONS = ALWAYS_ON_TOP_MODES.map((mode) => ({
	label: ALWAYS_ON_TOP_MODE_LABELS[mode],
	value: mode,
}));
