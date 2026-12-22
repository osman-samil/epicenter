/**
 * Where this build's releases are published. The updater's own endpoint, in
 * tauri.conf.json, has to point at the same repository.
 */
const REPOSITORY = 'osman-samil/epicenter';

export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;

/** Where people download the app: the newest release, or their list before the first */
export const DOWNLOAD_URL = `${REPOSITORY_URL}/releases/latest`;

export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;

/** Keeps this build's tags apart from upstream's (`v7.11.0`), which the fork has too */
const TAG_PREFIX = 'fork-v';

/** The page with a version's release notes. */
export function releaseUrl(version: string): string {
	return `${REPOSITORY_URL}/releases/tag/${TAG_PREFIX}${version}`;
}

/** The version a release tag is for, or `null` when it isn't one of this build's. */
export function versionFromTag(tag: string): string | null {
	if (!tag.startsWith(TAG_PREFIX)) return null;
	const version = tag.slice(TAG_PREFIX.length);
	return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

/** Whether `version` comes after `current`, both as `major.minor.patch`. */
export function isNewerVersion(version: string, current: string): boolean {
	const a = version.split('.').map(Number);
	const b = current.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return false;
}
