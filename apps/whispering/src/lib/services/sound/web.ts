import { Ok } from 'wellcrafted/result';
// import { extension } from '@epicenter/extension';
import type { PlaySoundService } from '.';
import { audioElements, stopAllAudioElements } from './assets';

export function createPlaySoundServiceWeb(): PlaySoundService {
	return {
		playSound: async (soundName) => {
			if (!document.hidden) {
				await audioElements[soundName].play();
				return Ok(undefined);
			}
			return Ok(undefined);
		},
		stopAll: stopAllAudioElements,
	};
}
