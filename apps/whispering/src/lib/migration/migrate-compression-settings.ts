/**
 * One-time upgrade of the stored compression preset to the current one.
 *
 * The two earlier built-in presets (32k and 16k Opus) trimmed only the
 * silence before the first sound; their current versions also cap pauses
 * inside the recording and keep the start of the first syllable. Only those
 * exact strings change: custom options stay as they are. Running once (per
 * device) means a user who later puts an old preset back keeps it.
 *
 * Runs after the settings migration, once workspace persistence has loaded,
 * so the stored value is read rather than the default.
 */

import { workspace } from '$lib/client';
import { upgradeLegacyCompressionOptions } from '$lib/services/desktop/recorder/ffmpeg';

const MIGRATION_STATE_KEY = 'whispering:compression-settings-migration';
const MIGRATION_VERSION = '1';

export async function migrateCompressionSettings(): Promise<void> {
	if (window.localStorage.getItem(MIGRATION_STATE_KEY) === MIGRATION_VERSION) {
		return;
	}

	// Without loaded persistence the default would be read instead of the
	// stored value, and the migration marked done without running
	try {
		await workspace.whenReady;
	} catch (err) {
		console.warn(
			'[compression-migration] workspace.whenReady failed, aborting:',
			err,
		);
		return;
	}

	const stored = workspace.kv.get('transcription.compressionOptions');
	const upgraded = upgradeLegacyCompressionOptions(stored);
	if (upgraded !== stored) {
		workspace.kv.set('transcription.compressionOptions', upgraded);
	}

	window.localStorage.setItem(MIGRATION_STATE_KEY, MIGRATION_VERSION);
}
