/**
 * One-time upgrade of the stored compression preset to the current one.
 *
 * Three generations of the built-in presets (32k and 16k Opus) exist: the
 * base ones trimmed only the silence before the first sound; an interim build
 * (fde1471d46) also capped pauses but still cut the start of short words and
 * stored its version during transcription; the current ones cap pauses and
 * keep the start of the first syllable. Only those built-in strings change:
 * custom options stay as they are. Running once (per device) means a user who
 * later puts an old preset back keeps it.
 *
 * Version 1 upgraded the exact base presets but missed the interim ones.
 * Version 2 upgrades those too; on a device where version 1 already ran, an
 * exact base preset still stored was put back by hand and stays.
 *
 * Runs after the settings migration, once workspace persistence has loaded,
 * so the stored value is read rather than the default.
 */

import { workspace } from '$lib/client';
import { upgradeLegacyCompressionOptions } from '$lib/services/desktop/recorder/ffmpeg';

const MIGRATION_STATE_KEY = 'whispering:compression-settings-migration';
const MIGRATION_VERSION = '2';

export async function migrateCompressionSettings(): Promise<void> {
	const done = window.localStorage.getItem(MIGRATION_STATE_KEY);
	if (done === MIGRATION_VERSION) return;
	if (done !== null && done !== '1') {
		// Written by a newer build: its upgrade already ran, and lowering the
		// mark would run this older one again after going back to that build
		console.warn(
			`[compression-migration] unknown migration mark "${done}", leaving settings as they are`,
		);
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
	const upgraded = upgradeLegacyCompressionOptions(
		stored,
		done === '1' ? { since: '1' } : {},
	);
	if (upgraded !== stored) {
		workspace.kv.set('transcription.compressionOptions', upgraded);
	}

	window.localStorage.setItem(MIGRATION_STATE_KEY, MIGRATION_VERSION);
}
