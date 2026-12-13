import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetStore } from '../../helpers/resetStores';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	clearCrewWorkspaceHashCache,
	getCachedCrewWorkspaceHash,
	normalizeWorkspacePathForHash,
	resolveCrewWorkspaceHash,
} from '../../../renderer/utils/crewWorkspaceHash';

describe('crewWorkspaceHash', () => {
	afterEach(() => {
		resetStore(useSettingsStore);
		vi.mocked(window.maestro.crew.resolveWorkspaceHash).mockReset();
		clearCrewWorkspaceHashCache();
	});

	it('resolves local vs SSH remote hashes via crew:resolve-workspace-hash IPC without mixing caches (I17/I22/I32)', async () => {
		const resolveWorkspaceHash = vi
			.mocked(window.maestro.crew.resolveWorkspaceHash)
			.mockImplementation(async (req) => ({
				workspaceHash: req.isRemote ? 'remote0011223344' : 'local00aabbccdde',
			}));

		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, crew: true },
		}));

		const localHash = await resolveCrewWorkspaceHash('/shared/symlink-path', { isRemote: false });
		expect(localHash).toBe('local00aabbccdde');

		// Same path over SSH remote MUST NOT inherit the local canonical hash
		const remoteHash = await resolveCrewWorkspaceHash('/shared/symlink-path', { isRemote: true });
		expect(remoteHash).toBe('remote0011223344');

		// Subsequent calls hit their respective caches without extra IPC roundtrips
		expect(await resolveCrewWorkspaceHash('/shared/symlink-path', { isRemote: false })).toBe(
			'local00aabbccdde'
		);
		expect(await resolveCrewWorkspaceHash('/shared/symlink-path', { isRemote: true })).toBe(
			'remote0011223344'
		);

		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(2);
		expect(resolveWorkspaceHash).toHaveBeenNthCalledWith(1, {
			workspacePath: '/shared/symlink-path',
			isRemote: false,
		});
		expect(resolveWorkspaceHash).toHaveBeenNthCalledWith(2, {
			workspacePath: '/shared/symlink-path',
			isRemote: true,
		});
		expect(getCachedCrewWorkspaceHash('/shared/symlink-path', { isRemote: false })).toBe(
			'local00aabbccdde'
		);
		expect(getCachedCrewWorkspaceHash('/shared/symlink-path', { isRemote: true })).toBe(
			'remote0011223344'
		);
	});

	it('never caches transient IPC bridge failures and recovers cleanly on retry (I18)', async () => {
		const resolveWorkspaceHash = vi
			.mocked(window.maestro.crew.resolveWorkspaceHash)
			.mockRejectedValueOnce(new Error('IPC temporarily unavailable'))
			.mockResolvedValueOnce({ workspaceHash: 'recovered1234567' });

		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, crew: true },
		}));

		await expect(
			resolveCrewWorkspaceHash('/tmp/transient-failure-repo', { isRemote: false })
		).rejects.toThrow('IPC temporarily unavailable');

		// Failure must NOT be cached
		expect(
			getCachedCrewWorkspaceHash('/tmp/transient-failure-repo', { isRemote: false })
		).toBeUndefined();

		// Retry hits IPC again and caches the recovered hash
		await expect(
			resolveCrewWorkspaceHash('/tmp/transient-failure-repo', { isRemote: false })
		).resolves.toBe('recovered1234567');
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(2);
		expect(getCachedCrewWorkspaceHash('/tmp/transient-failure-repo', { isRemote: false })).toBe(
			'recovered1234567'
		);
	});

	it('distinguishes empty path from resolution failure, prefers explicit hostWorkspaceHash, and falls back to WebCrypto when Crew is off', async () => {
		expect(await resolveCrewWorkspaceHash('')).toBeUndefined();
		expect(await resolveCrewWorkspaceHash('   ')).toBeUndefined();
		expect(getCachedCrewWorkspaceHash('')).toBeUndefined();

		expect(
			await resolveCrewWorkspaceHash('/symlink/path', { hostWorkspaceHash: 'deadbeef12345678' })
		).toBe('deadbeef12345678');

		const normalized = normalizeWorkspacePathForHash('C:\\Users\\Demo\\Projects\\Maestro\\');
		expect(normalized).toBe('c:\\Users\\Demo\\Projects\\Maestro');
		const expected = crypto
			.createHash('sha256')
			.update(normalized, 'utf8')
			.digest('hex')
			.slice(0, 16);
		expect(await resolveCrewWorkspaceHash('C:\\Users\\Demo\\Projects\\Maestro\\')).toBe(expected);
		expect(await resolveCrewWorkspaceHash('c:\\Users\\Demo\\Projects\\Maestro')).toBe(expected);
	});
});
