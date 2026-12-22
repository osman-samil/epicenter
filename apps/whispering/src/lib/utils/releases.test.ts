import { describe, expect, test } from 'bun:test';
import tauriConfig from '../../../src-tauri/tauri.conf.json';
import {
	DOWNLOAD_URL,
	isNewerVersion,
	REPOSITORY_URL,
	releaseUrl,
	versionFromTag,
} from './releases';

describe('releases', () => {
	test('the updater looks at the same repository', () => {
		expect(tauriConfig.plugins.updater.endpoints).toEqual([
			`${REPOSITORY_URL}/releases/latest/download/latest.json`,
		]);
	});

	test('the GitHub button opens the newest release of the same repository', () => {
		expect(DOWNLOAD_URL).toBe(`${REPOSITORY_URL}/releases/latest`);
	});

	test('a version links to its own tag', () => {
		expect(releaseUrl('7.12.0')).toBe(
			`${REPOSITORY_URL}/releases/tag/fork-v7.12.0`,
		);
		expect(versionFromTag('fork-v7.12.0')).toBe('7.12.0');
	});

	test("tags that aren't this build's releases have no version", () => {
		for (const tag of [
			'v7.12.0',
			'ffmpeg-8.1.4-1',
			'fork-v7.12',
			'fork-v7.12.0-beta',
			'fork-v',
			'',
		]) {
			expect(versionFromTag(tag)).toBeNull();
		}
	});

	test('versions compare by number, not as text', () => {
		expect(isNewerVersion('7.12.1', '7.12.0')).toBe(true);
		expect(isNewerVersion('7.12.10', '7.12.9')).toBe(true);
		expect(isNewerVersion('8.0.0', '7.99.99')).toBe(true);
		expect(isNewerVersion('7.12.0', '7.12.0')).toBe(false);
		expect(isNewerVersion('7.11.9', '7.12.0')).toBe(false);
		expect(isNewerVersion('7.99.99', '8.0.0')).toBe(false);
	});
});
