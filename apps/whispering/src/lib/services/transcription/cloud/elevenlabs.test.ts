import { describe, expect, test } from 'bun:test';
import { type ElevenLabsWord, formatSpeakerTurns } from './elevenlabs';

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
