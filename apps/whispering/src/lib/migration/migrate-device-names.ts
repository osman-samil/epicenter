/**
 * Renames a saved CPAL device selection whose entry is now listed under a
 * different name (the system-audio-only entry), so the device pickers show
 * it as selected instead of as nothing.
 *
 * Safe on every start: the old name is never listed again, so only an
 * outdated value ever changes. Runs after the settings migration, which can
 * still write the saved device from an older settings format. A failure is
 * only logged, so the migrations after it still run (recording maps the old
 * name on its own either way).
 */

import { Ok, trySync } from 'wellcrafted/result';
import { upgradeLegacyDeviceName } from '$lib/services/desktop/recorder/cpal';
import { deviceConfig } from '$lib/state/device-config.svelte';

export function migrateDeviceNames(): void {
	trySync({
		try: () => {
			const saved = deviceConfig.get('recording.cpal.deviceId');
			if (!saved) return;
			const current = upgradeLegacyDeviceName(saved);
			if (current !== saved) {
				deviceConfig.set('recording.cpal.deviceId', current);
			}
		},
		catch: (err) => {
			console.warn('[device-name-migration] failed:', err);
			return Ok(undefined);
		},
	});
}
