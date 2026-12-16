/**
 * Update checker for Maestro
 * Fetches release information from GitHub API to check for updates
 */

import { compareVersions } from '../shared/pathUtils';
import {
	isReleaseTag,
	ROLLBACK_LIST_LIMIT,
	rollbackRefusal,
	type RollbackTargetsResult,
} from '../shared/updateRollback';
import { logger } from './utils/logger';
import { fetchWithTimeout } from './utils/fetchWithTimeout';

// GitHub repository information
const GITHUB_OWNER = 'RunMaestro';
const GITHUB_REPO = 'Maestro';
const RELEASES_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;

/** Request budget for the GitHub releases poll. */
const RELEASES_FETCH_TIMEOUT_MS = 15_000;

/**
 * Build the generic-provider feed URL for a specific release tag.
 *
 * electron-updater's default GitHub provider fetches `releases.atom` to discover
 * the latest version, and that dynamically-generated feed intermittently (and
 * sometimes persistently) returns 504 Gateway Time-out. Release *assets* -
 * including the `latest*.yml` channel files electron-builder publishes - are
 * served from GitHub's reliable CDN instead. Pointing electron-updater at this
 * per-tag download URL via a generic provider sidesteps the atom feed entirely.
 *
 * The tag is checked here, at the one place it is spliced into a URL, because
 * `updates:download` takes it from the renderer and from web clients: a "tag"
 * such as `../../../other/repo/releases/download/v99.0.0` would otherwise point
 * the updater at release assets anybody can publish.
 *
 * @param tag The release tag verbatim (e.g. `v1.2.3`), as returned in `tag_name`.
 * @throws When `tag` is not a release tag.
 */
export function getReleaseDownloadFeedUrl(tag: string): string {
	if (typeof tag !== 'string' || !isReleaseTag(tag)) {
		throw new Error(`Not a Maestro release tag: ${JSON.stringify(tag)}`);
	}
	return `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/${tag}/`;
}

export interface ReleaseAsset {
	name: string;
	browser_download_url: string;
	size: number;
	content_type: string;
}

export interface Release {
	tag_name: string;
	name: string;
	body: string;
	html_url: string;
	published_at: string;
	prerelease: boolean;
	draft: boolean;
	assets: ReleaseAsset[];
}

export interface UpdateCheckResult {
	currentVersion: string;
	latestVersion: string;
	updateAvailable: boolean;
	versionsBehind: number;
	releases: Release[];
	releasesUrl: string;
	assetsReady: boolean;
	error?: string;
}

/**
 * Check if a release has assets available for the current platform
 */
function hasAssetsForPlatform(release: Release): boolean {
	if (!release.assets || release.assets.length === 0) {
		return false;
	}

	const platform = process.platform;
	const assetNames = release.assets.map((a) => a.name.toLowerCase());

	switch (platform) {
		case 'darwin':
			// macOS: look for .dmg or .zip (arm64 or x64)
			return assetNames.some(
				(name) =>
					name.endsWith('.dmg') ||
					(name.endsWith('.zip') && (name.includes('mac') || name.includes('darwin')))
			);
		case 'win32':
			// Windows: look for .exe or .msi
			return assetNames.some((name) => name.endsWith('.exe') || name.endsWith('.msi'));
		case 'linux':
			// Linux: look for .AppImage, .deb, .rpm, or .tar.gz
			return assetNames.some(
				(name) =>
					name.endsWith('.appimage') ||
					name.endsWith('.deb') ||
					name.endsWith('.rpm') ||
					(name.endsWith('.tar.gz') && name.includes('linux'))
			);
		default:
			// Unknown platform, assume assets are ready if any exist
			return release.assets.length > 0;
	}
}

/**
 * Fetch all releases from GitHub API
 * @param includePrerelease - If true, include beta/rc/alpha releases. Default: false (stable only)
 */
async function fetchReleases(includePrerelease: boolean = false): Promise<Release[]> {
	logger.info(
		`Fetching releases from GitHub (includePrerelease: ${includePrerelease})`,
		'UpdateChecker'
	);

	const response = await fetchWithTimeout(
		RELEASES_URL,
		{
			headers: {
				Accept: 'application/vnd.github.v3+json',
				'User-Agent': 'Maestro-Update-Checker',
			},
		},
		RELEASES_FETCH_TIMEOUT_MS
	);

	if (!response.ok) {
		const errorMsg = `GitHub API error: ${response.status} ${response.statusText}`;
		logger.error(errorMsg, 'UpdateChecker', {
			url: RELEASES_URL,
			status: response.status,
			statusText: response.statusText,
		});
		throw new Error(errorMsg);
	}

	const releases = (await response.json()) as Release[];
	logger.info(`Fetched ${releases.length} total releases from GitHub`, 'UpdateChecker');

	// Filter out drafts (always excluded)
	// Filter out prereleases and prerelease suffixes (-rc, -beta, -alpha) unless includePrerelease is true
	const prereleasePattern = /-(rc|beta|alpha|dev|canary)/i;
	const filtered = releases
		.filter((r) => {
			// Always filter out drafts
			if (r.draft) return false;

			// If including prereleases, allow all non-draft releases
			if (includePrerelease) return true;

			// Otherwise, filter out prereleases and releases with prerelease suffixes
			return !r.prerelease && !prereleasePattern.test(r.tag_name);
		})
		.sort((a, b) => compareVersions(b.tag_name, a.tag_name));

	const filteredOut = releases.length - filtered.length;
	logger.info(
		`After filtering: ${filtered.length} eligible releases (${filteredOut} excluded as drafts/prereleases)`,
		'UpdateChecker',
		{ versions: filtered.map((r) => r.tag_name) }
	);

	return filtered;
}

/**
 * Count how many versions behind the current version is
 */
function countVersionsBehind(currentVersion: string, releases: Release[]): number {
	let count = 0;
	for (const release of releases) {
		if (compareVersions(release.tag_name, currentVersion) > 0) {
			count++;
		} else {
			break;
		}
	}
	return count;
}

/**
 * Get releases that are newer than the current version
 */
function getNewerReleases(currentVersion: string, releases: Release[]): Release[] {
	return releases.filter((r) => compareVersions(r.tag_name, currentVersion) > 0);
}

/**
 * Check for updates
 * @param currentVersion - The current app version
 * @param includePrerelease - If true, include beta/rc/alpha releases. Default: false (stable only)
 */
export async function checkForUpdates(
	currentVersion: string,
	includePrerelease: boolean = false
): Promise<UpdateCheckResult> {
	const releasesUrl = RELEASES_PAGE_URL;

	logger.info(
		`Checking for updates (current: ${currentVersion}, includePrerelease: ${includePrerelease}, platform: ${process.platform})`,
		'UpdateChecker'
	);

	try {
		const allReleases = await fetchReleases(includePrerelease);

		if (allReleases.length === 0) {
			logger.info('No eligible releases found on GitHub', 'UpdateChecker');
			return {
				currentVersion,
				latestVersion: currentVersion,
				updateAvailable: false,
				versionsBehind: 0,
				releases: [],
				releasesUrl,
				assetsReady: false,
			};
		}

		const latestVersion = allReleases[0].tag_name.replace(/^v/, '');
		const newerReleases = getNewerReleases(currentVersion, allReleases);
		const versionsBehind = countVersionsBehind(currentVersion, allReleases);
		const updateAvailable = versionsBehind > 0;

		// Check if the latest release has assets ready for this platform
		const assetsReady = allReleases.length > 0 && hasAssetsForPlatform(allReleases[0]);

		if (updateAvailable) {
			logger.info(
				`Update available: ${currentVersion} → ${latestVersion} (${versionsBehind} version(s) behind, assets ready: ${assetsReady})`,
				'UpdateChecker',
				{ newerVersions: newerReleases.map((r) => r.tag_name) }
			);
		} else {
			logger.info(
				`Already up to date (current: ${currentVersion}, latest: ${latestVersion})`,
				'UpdateChecker'
			);
		}

		return {
			currentVersion,
			latestVersion,
			updateAvailable,
			versionsBehind,
			releases: newerReleases,
			releasesUrl,
			assetsReady,
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error';
		logger.error(`Update check failed: ${errorMessage}`, 'UpdateChecker', {
			currentVersion,
			includePrerelease,
			stack: error instanceof Error ? error.stack : undefined,
		});
		return {
			currentVersion,
			latestVersion: currentVersion,
			updateAvailable: false,
			versionsBehind: 0,
			releases: [],
			releasesUrl,
			assetsReady: false,
			error: errorMessage,
		};
	}
}

/**
 * True when electron-updater can install this release in place on this
 * platform: it must carry the channel file the updater reads to find the
 * installer. See `updaterChannelFile()`.
 */
/**
 * Why the release tagged `tag` cannot be rolled back to on this machine, or
 * null when it can. Looks the one release up so a tag typed into `maestro-cli
 * rollback` gets the same check as the rollback list, before anything
 * downloads. `tag` must already be a valid release tag (`isReleaseTag()`).
 */
export async function rollbackTargetRefusal(
	tag: string,
	currentVersion: string
): Promise<string | null> {
	const url = `${RELEASES_URL}/tags/${tag}`;
	let response: Response;
	try {
		response = await fetchWithTimeout(
			url,
			{
				headers: {
					Accept: 'application/vnd.github.v3+json',
					'User-Agent': 'Maestro-Update-Checker',
				},
			},
			RELEASES_FETCH_TIMEOUT_MS
		);
	} catch (error) {
		// Offline or timed out: the download would fail the same way, so refuse
		// with the reason instead of throwing out of the IPC handler.
		const message = error instanceof Error ? error.message : String(error);
		return `Could not look up ${tag}: ${message}`;
	}
	if (response.status === 404) return `No published release is tagged ${tag}`;
	if (!response.ok) {
		return `Could not look up ${tag}: GitHub API error ${response.status} ${response.statusText}`;
	}
	const release = (await response.json()) as Release;
	if (release.draft) return `No published release is tagged ${tag}`;
	return rollbackRefusal(release, currentVersion, process.platform, process.arch);
}

/**
 * List the releases the user can roll back to: older than `currentVersion`,
 * installable on this platform (see `rollbackRefusal()`), newest first, capped
 * at `ROLLBACK_LIST_LIMIT`. Prereleases are included only when
 * `includePrerelease` is set, matching the Check for Updates toggle.
 */
export async function listRollbackTargets(
	currentVersion: string,
	includePrerelease: boolean = false
): Promise<RollbackTargetsResult> {
	try {
		const allReleases = await fetchReleases(includePrerelease);
		const releases = allReleases
			.filter((r) => rollbackRefusal(r, currentVersion, process.platform, process.arch) === null)
			.slice(0, ROLLBACK_LIST_LIMIT)
			.map((r) => ({
				tag_name: r.tag_name,
				name: r.name,
				body: r.body,
				html_url: r.html_url,
				published_at: r.published_at,
				prerelease: r.prerelease,
			}));
		logger.info(
			`Found ${releases.length} rollback target(s) below v${currentVersion}`,
			'UpdateChecker',
			{ versions: releases.map((r) => r.tag_name) }
		);
		return { currentVersion, releases, releasesUrl: RELEASES_PAGE_URL };
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error';
		logger.error(`Listing rollback targets failed: ${errorMessage}`, 'UpdateChecker');
		return { currentVersion, releases: [], releasesUrl: RELEASES_PAGE_URL, error: errorMessage };
	}
}
