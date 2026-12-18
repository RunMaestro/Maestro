/**
 * @file update-checker.test.ts
 * @description Tests for the update checker module
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Import after mocking
import {
	checkForUpdates,
	getReleaseDownloadFeedUrl,
	listRollbackTargets,
	rollbackTargetRefusal,
} from '../../main/update-checker';
import { updaterChannelFile, WINDOWS_SIGNATURE_ASSET } from '../../shared/updateRollback';

// Helper to create mock release
const createMockRelease = (
	overrides: Partial<{
		tag_name: string;
		name: string;
		body: string;
		html_url: string;
		published_at: string;
		prerelease: boolean;
		draft: boolean;
		assets: Array<{ name: string }>;
	}> = {}
) => ({
	tag_name: 'v1.0.0',
	name: 'Version 1.0.0',
	body: 'Release notes',
	html_url: 'https://github.com/RunMaestro/Maestro/releases/tag/v1.0.0',
	published_at: '2024-01-15T12:00:00Z',
	prerelease: false,
	draft: false,
	...overrides,
});

describe('update-checker', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('getReleaseDownloadFeedUrl', () => {
		it('builds the per-tag CDN asset directory for a release tag', () => {
			expect(getReleaseDownloadFeedUrl('v1.1.4-RC')).toBe(
				'https://github.com/RunMaestro/Maestro/releases/download/v1.1.4-RC/'
			);
		});

		// `updates:download` takes the tag from the renderer and from web clients,
		// so a crafted "tag" must never move the feed to another repository.
		it('refuses anything that is not a release tag', () => {
			for (const tag of [
				'../../../attacker/repo/releases/download/v99.0.0',
				'v1.0.0/../../x',
				'v1.0.0?x=1',
				'',
				{} as unknown as string,
			]) {
				expect(() => getReleaseDownloadFeedUrl(tag)).toThrow(/Not a Maestro release tag/);
			}
		});
	});

	describe('checkForUpdates', () => {
		it('returns update available when newer version exists', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.updateAvailable).toBe(true);
			expect(result.latestVersion).toBe('1.1.0');
			expect(result.versionsBehind).toBe(1);
		});

		it('returns no update when on latest version', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve([createMockRelease({ tag_name: 'v1.0.0' })]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.updateAvailable).toBe(false);
			expect(result.versionsBehind).toBe(0);
		});

		it('filters out draft releases', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0', draft: true }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.versionsBehind).toBe(1);
		});

		it('filters out prerelease flag releases', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0', prerelease: true }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.versionsBehind).toBe(1);
		});

		it('filters out releases with -rc suffix', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-rc' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.versionsBehind).toBe(1);
			expect(result.releases.some((r) => r.tag_name.includes('-rc'))).toBe(false);
		});

		it('filters out releases with -beta suffix', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-beta' }),
						createMockRelease({ tag_name: 'v1.2.0-beta.1' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.releases.some((r) => r.tag_name.includes('-beta'))).toBe(false);
		});

		it('filters out releases with -alpha suffix', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-alpha' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.releases.some((r) => r.tag_name.includes('-alpha'))).toBe(false);
		});

		it('filters out releases with -dev suffix', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-dev' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
		});

		it('filters out releases with -canary suffix', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-canary' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
		});

		it('is case-insensitive for prerelease suffixes', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.3.0-RC' }),
						createMockRelease({ tag_name: 'v1.2.0-Beta' }),
						createMockRelease({ tag_name: 'v1.1.0-ALPHA' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('0.9.0');

			expect(result.latestVersion).toBe('1.0.0');
			expect(result.releases.length).toBe(1);
		});

		it('handles API errors gracefully', async () => {
			mockFetch.mockResolvedValue({
				ok: false,
				status: 403,
				statusText: 'Forbidden',
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.updateAvailable).toBe(false);
			expect(result.error).toContain('GitHub API error');
		});

		it('handles network errors gracefully', async () => {
			mockFetch.mockRejectedValue(new Error('Network error'));

			const result = await checkForUpdates('1.0.0');

			expect(result.updateAvailable).toBe(false);
			expect(result.error).toBe('Network error');
		});

		it('counts multiple versions behind correctly', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.3.0' }),
						createMockRelease({ tag_name: 'v1.2.0' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.versionsBehind).toBe(3);
			expect(result.releases.length).toBe(3);
		});

		it('returns only newer releases in the releases array', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
						createMockRelease({ tag_name: 'v0.9.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.releases.length).toBe(2);
			expect(result.releases.map((r) => r.tag_name)).toEqual(['v1.2.0', 'v1.1.0']);
		});

		it('handles empty releases array', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve([]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.updateAvailable).toBe(false);
			expect(result.releases.length).toBe(0);
		});

		it('handles version with v prefix in current version', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve([createMockRelease({ tag_name: 'v1.1.0' })]),
			});

			// Should work with or without v prefix
			const result = await checkForUpdates('v1.0.0');

			expect(result.updateAvailable).toBe(true);
		});
	});

	describe('checkForUpdates with includePrerelease', () => {
		it('includes prerelease versions when includePrerelease is true', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.3.0-beta', prerelease: true }),
						createMockRelease({ tag_name: 'v1.2.0-rc', prerelease: true }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0', true);

			expect(result.updateAvailable).toBe(true);
			expect(result.latestVersion).toBe('1.3.0-beta');
			expect(result.releases.length).toBe(3);
			expect(result.releases.some((r) => r.tag_name.includes('-beta'))).toBe(true);
			expect(result.releases.some((r) => r.tag_name.includes('-rc'))).toBe(true);
		});

		it('excludes prerelease versions when includePrerelease is false', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.3.0-beta', prerelease: true }),
						createMockRelease({ tag_name: 'v1.2.0-rc', prerelease: true }),
						createMockRelease({ tag_name: 'v1.1.0' }),
						createMockRelease({ tag_name: 'v1.0.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0', false);

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.releases.length).toBe(1);
			expect(result.releases.some((r) => r.tag_name.includes('-beta'))).toBe(false);
			expect(result.releases.some((r) => r.tag_name.includes('-rc'))).toBe(false);
		});

		it('defaults to excluding prereleases when parameter not provided', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.2.0-alpha' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0');

			expect(result.latestVersion).toBe('1.1.0');
			expect(result.releases.some((r) => r.tag_name.includes('-alpha'))).toBe(false);
		});

		it('includes all prerelease suffix types when enabled', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.6.0-canary' }),
						createMockRelease({ tag_name: 'v1.5.0-dev' }),
						createMockRelease({ tag_name: 'v1.4.0-alpha' }),
						createMockRelease({ tag_name: 'v1.3.0-beta' }),
						createMockRelease({ tag_name: 'v1.2.0-rc' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0', true);

			expect(result.releases.length).toBe(6);
			expect(result.releases.some((r) => r.tag_name.includes('-canary'))).toBe(true);
			expect(result.releases.some((r) => r.tag_name.includes('-dev'))).toBe(true);
			expect(result.releases.some((r) => r.tag_name.includes('-alpha'))).toBe(true);
			expect(result.releases.some((r) => r.tag_name.includes('-beta'))).toBe(true);
			expect(result.releases.some((r) => r.tag_name.includes('-rc'))).toBe(true);
		});

		it('always filters out draft releases even with includePrerelease', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						createMockRelease({ tag_name: 'v1.3.0', draft: true }),
						createMockRelease({ tag_name: 'v1.2.0-beta' }),
						createMockRelease({ tag_name: 'v1.1.0' }),
					]),
			});

			const result = await checkForUpdates('1.0.0', true);

			expect(result.latestVersion).toBe('1.2.0-beta');
			expect(result.releases.every((r) => !r.draft)).toBe(true);
		});
	});

	describe('listRollbackTargets', () => {
		// The channel file electron-updater needs on whatever machine runs the suite.
		const channelFile = updaterChannelFile(process.platform, process.arch)!;
		// A Windows release is only installable once it carries the signature marker.
		const installableAssets = [{ name: channelFile }, { name: WINDOWS_SIGNATURE_ASSET }];
		const installable = (tag: string, extra: Record<string, unknown> = {}) =>
			createMockRelease({ tag_name: tag, assets: installableAssets, ...extra });

		it('lists only older, installable releases, newest first', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([
						installable('v0.9.0'),
						installable('v1.1.0'), // newer: an update, not a rollback
						installable('v1.0.0'), // the running version
						createMockRelease({ tag_name: 'v0.9.5', assets: [{ name: 'notes.txt' }] }),
						installable('v0.9.8'),
					]),
			});

			const result = await listRollbackTargets('1.0.0');

			expect(result.error).toBeUndefined();
			expect(result.currentVersion).toBe('1.0.0');
			expect(result.releases.map((r) => r.tag_name)).toEqual(['v0.9.8', 'v0.9.0']);
		});

		it('leaves prereleases out unless asked for them', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () =>
					Promise.resolve([installable('v0.9.9-RC', { prerelease: true }), installable('v0.9.0')]),
			});

			const stable = await listRollbackTargets('1.0.0');
			expect(stable.releases.map((r) => r.tag_name)).toEqual(['v0.9.0']);

			const withBeta = await listRollbackTargets('1.0.0', true);
			expect(withBeta.releases.map((r) => r.tag_name)).toEqual(['v0.9.9-RC', 'v0.9.0']);
		});

		it('caps the list', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				json: () => Promise.resolve(Array.from({ length: 25 }, (_, i) => installable(`v0.${i}.0`))),
			});

			const result = await listRollbackTargets('1.0.0');

			expect(result.releases).toHaveLength(15);
			expect(result.releases[0].tag_name).toBe('v0.24.0');
		});

		it('reports a failed fetch instead of throwing', async () => {
			mockFetch.mockResolvedValue({ ok: false, status: 503, statusText: 'Service Unavailable' });

			const result = await listRollbackTargets('1.0.0');

			expect(result.releases).toEqual([]);
			expect(result.error).toContain('503');
		});
	});

	describe('rollbackTargetRefusal', () => {
		const channelFile = updaterChannelFile(process.platform, process.arch)!;
		const installableAssets = [{ name: channelFile }, { name: WINDOWS_SIGNATURE_ASSET }];

		it('looks the one release up by tag and accepts an installable one', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				status: 200,
				json: () =>
					Promise.resolve(createMockRelease({ tag_name: 'v0.9.0', assets: installableAssets })),
			});

			expect(await rollbackTargetRefusal('v0.9.0', '1.0.0')).toBeNull();
			expect(mockFetch.mock.calls[0][0]).toBe(
				'https://api.github.com/repos/RunMaestro/Maestro/releases/tags/v0.9.0'
			);
		});

		it('applies the rollback rules to the release it found', async () => {
			mockFetch.mockResolvedValue({
				ok: true,
				status: 200,
				json: () =>
					Promise.resolve(
						createMockRelease({ tag_name: 'v0.9.0', assets: [{ name: 'notes.txt' }] })
					),
			});

			expect(await rollbackTargetRefusal('v0.9.0', '1.0.0')).toContain(`has no ${channelFile}`);
		});

		it('refuses a tag with no release, or only a draft', async () => {
			mockFetch.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });
			expect(await rollbackTargetRefusal('v0.9.0', '1.0.0')).toContain('No published release');

			mockFetch.mockResolvedValue({
				ok: true,
				status: 200,
				json: () =>
					Promise.resolve(
						createMockRelease({ tag_name: 'v0.9.0', draft: true, assets: installableAssets })
					),
			});
			expect(await rollbackTargetRefusal('v0.9.0', '1.0.0')).toContain('No published release');
		});

		it('returns the reason instead of throwing when GitHub is unreachable', async () => {
			mockFetch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND api.github.com'));

			expect(await rollbackTargetRefusal('v0.9.0', '1.0.0')).toContain('ENOTFOUND');
		});
	});
});
