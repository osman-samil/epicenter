import { tryAsync } from 'wellcrafted/result';
import type { PlaySoundService } from '.';
import { audioElements, stopAllAudioElements } from './assets';
import { SoundError } from './types';

export function createPlaySoundServiceDesktop(): PlaySoundService {
	return {
		playSound: async (soundName) =>
			tryAsync({
				try: async () => {
					await audioElements[soundName].play();
				},
				catch: (error) => SoundError.Play({ cause: error }),
			}),
		stopAll: stopAllAudioElements,
	};
}
