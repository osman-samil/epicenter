import { describe, expect, test } from 'bun:test';
import {
	type ElevenLabsWord,
	formatSpeakerTurns,
	scribeV3Fields,
} from './elevenlabs';

describe('scribeV3Fields', () => {
	const options = {
		modelName: 'scribe_v3',
		outputLanguage: 'tr',
		secondaryLanguage: 'en',
		numbersFormat: 'digits',
	} as const;

	test('sends number format and second language on scribe_v3', () => {
		expect(scribeV3Fields(options)).toEqual([
			['numbers_format', 'digits'],
			['secondary_language_codes', 'en'],
		]);
	});

	test('sends nothing on other models', () => {
		expect(scribeV3Fields({ ...options, modelName: 'scribe_v2' })).toEqual([]);
	});

	test('skips the second language when it adds nothing', () => {
		const numbersOnly: [string, string][] = [['numbers_format', 'digits']];
		expect(scribeV3Fields({ ...options, outputLanguage: 'auto' })).toEqual(
			numbersOnly,
		);
		expect(scribeV3Fields({ ...options, outputLanguage: 'en' })).toEqual(
			numbersOnly,
		);
		expect(scribeV3Fields({ ...options, secondaryLanguage: 'none' })).toEqual(
			numbersOnly,
		);
	});

	test('omits the number format on auto', () => {
		expect(scribeV3Fields({ ...options, numbersFormat: 'auto' })).toEqual([
			['secondary_language_codes', 'en'],
		]);
	});
});

/** Build a words array the way ElevenLabs returns it: words joined by spacing. */
function words(...parts: [speaker: string, text: string][]): ElevenLabsWord[] {
	return parts.flatMap(([speaker, text], i) => {
		const word: ElevenLabsWord = { text, type: 'word', speaker_id: speaker };
		if (i === 0) return [word];
		return [{ text: ' ', type: 'spacing', speaker_id: speaker }, word];
	});
}

describe('formatSpeakerTurns', () => {
	test('returns null for a single speaker', () => {
		expect(
			formatSpeakerTurns(words(['speaker_0', 'Merhaba'], ['speaker_0', 'dünya.'])),
		).toBeNull();
	});

	test('returns null when there are no speaker ids', () => {
		expect(formatSpeakerTurns([{ text: 'Merhaba', type: 'word' }])).toBeNull();
	});

	test('labels turns in order of first appearance', () => {
		const result = formatSpeakerTurns(
			words(
				['speaker_3', 'Merhaba,'],
				['speaker_3', 'nasılsın?'],
				['speaker_1', 'İyiyim,'],
				['speaker_1', 'teşekkürler.'],
				['speaker_3', 'Güzel.'],
			),
		);
		expect(result).toBe(
			'S1: Merhaba, nasılsın?\nS2: İyiyim, teşekkürler.\nS1: Güzel.',
		);
	});

	test('keeps spacing with the current turn and trims turn edges', () => {
		const result = formatSpeakerTurns([
			{ text: 'Evet.', type: 'word', speaker_id: 'speaker_0' },
			{ text: ' ', type: 'spacing', speaker_id: 'speaker_1' },
			{ text: 'Hayır.', type: 'word', speaker_id: 'speaker_1' },
		]);
		expect(result).toBe('S1: Evet.\nS2: Hayır.');
	});
});
