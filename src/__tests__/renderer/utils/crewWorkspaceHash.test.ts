/**
 * @vitest-environment jsdom
 */

import crypto from 'node:crypto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMockMaestro } from '../../setup-maestro-mock';
import { resetStore } from '../../helpers/resetStores';
import { useCrewStore } from '../../../renderer/stores/crewStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	clearCrewWorkspaceHashCache,
	getCachedCrewWorkspaceHash,
	normalizeWorkspacePathForHash,
	resolveCrewWorkspaceHash,
	useCrewWorkspaceHash,
	useSyncCrewWorkspaceHash,
} from '../../../renderer/utils/crewWorkspaceHash';

describe('crewWorkspaceHash', () => {
	beforeAll(() => {
		if (!window.maestro) {
			Object.defineProperty(window, 'maestro', {
				configurable: true,
				writable: true,
				value: createMockMaestro(),
			});
		}
	});
	afterEach(() => {
		resetStore(useSettingsStore);
		resetStore(useCrewStore);
		resetStore(useSessionStore);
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

	it('revalidates a retargeted local symlink via IPC on workspace switch and reopen without leaking stale hash or duplicating in-flight calls', async () => {
		let currentTargetHash = 'aaaaaaaaaaaaaaaa';
		let resolvePendingRevalidation: ((res: { workspaceHash: string }) => void) | null = null;
		let resolveRetiredInFlight: ((res: { workspaceHash: string }) => void) | null = null;
		const resolveWorkspaceHash = vi
			.mocked(window.maestro.crew.resolveWorkspaceHash)
			.mockImplementation((req) => {
				if (req.workspacePath === '/work/other') {
					return Promise.resolve({ workspaceHash: '0000000000000001' });
				}
				if (currentTargetHash === 'bbbbbbbbbbbbbbbb') {
					return new Promise((resolve) => {
						resolvePendingRevalidation = resolve;
					});
				}
				if (currentTargetHash === 'dddddddddddddddd') {
					return new Promise((resolve) => {
						resolveRetiredInFlight = resolve;
					});
				}
				return Promise.resolve({ workspaceHash: currentTargetHash });
			});

		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, crew: true },
		}));

		// 1. Initial activation of /work/current -> repo A
		const { result, rerender } = renderHook(
			({ path, enabled }: { path: string; enabled: boolean }) => ({
				resolved: useCrewWorkspaceHash({ path, isRemote: false, enabled, syncToStore: true }),
				sibling: useCrewWorkspaceHash({ path, isRemote: false, enabled }),
				synced: useSyncCrewWorkspaceHash({ explicitPath: path, isRemote: false, enabled }),
			}),
			{ initialProps: { path: '/work/current', enabled: true } }
		);

		await waitFor(
			() => {
				expect(result.current.resolved.hash).toBe('aaaaaaaaaaaaaaaa');
				expect(result.current.sibling.hash).toBe('aaaaaaaaaaaaaaaa');
				expect(result.current.synced).toBe('aaaaaaaaaaaaaaaa');
			},
			{ interval: 5 }
		);
		// Sibling hooks activating together coalesce onto a single IPC lookup
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(1);
		expect(useCrewStore.getState().workspaceHash).toBe('aaaaaaaaaaaaaaaa');

		// 2. Switch away to /work/other, retarget /work/current -> repo B, then switch back
		rerender({ path: '/work/other', enabled: true });
		await waitFor(
			() => {
				expect(result.current.resolved.hash).toBe('0000000000000001');
			},
			{ interval: 5 }
		);
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(2);

		currentTargetHash = 'bbbbbbbbbbbbbbbb';
		rerender({ path: '/work/current', enabled: true });

		// Before IPC finishes, hook must stay pending and NOT leak stale repo A hash
		expect(result.current.resolved.hash).toBeUndefined();
		expect(result.current.resolved.pending).toBe(true);
		expect(result.current.synced).toBeUndefined();
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(3);

		act(() => {
			resolvePendingRevalidation?.({ workspaceHash: 'bbbbbbbbbbbbbbbb' });
		});
		await waitFor(
			() => {
				expect(result.current.resolved.hash).toBe('bbbbbbbbbbbbbbbb');
				expect(result.current.sibling.hash).toBe('bbbbbbbbbbbbbbbb');
				expect(result.current.synced).toBe('bbbbbbbbbbbbbbbb');
			},
			{ interval: 5 }
		);
		expect(useCrewStore.getState().workspaceHash).toBe('bbbbbbbbbbbbbbbb');
		expect(getCachedCrewWorkspaceHash('/work/current', { isRemote: false })).toBe(
			'bbbbbbbbbbbbbbbb'
		);

		// 3. Close (enabled=false), retarget /work/current -> repo C, and reopen (enabled=true)
		rerender({ path: '/work/current', enabled: false });
		expect(getCachedCrewWorkspaceHash('/work/current', { isRemote: false })).toBeUndefined();
		currentTargetHash = 'cccccccccccccccc';
		rerender({ path: '/work/current', enabled: true });

		await waitFor(
			() => {
				expect(result.current.resolved.hash).toBe('cccccccccccccccc');
				expect(result.current.synced).toBe('cccccccccccccccc');
			},
			{ interval: 5 }
		);
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(4);
		expect(useCrewStore.getState().workspaceHash).toBe('cccccccccccccccc');

		// 4. Close while an in-flight lookup for D is still pending, retarget -> E, reopen, and
		//    deliver D's stale reply AFTER reopen: new activation must not join D and stays on E.
		rerender({ path: '/work/current', enabled: false });
		currentTargetHash = 'dddddddddddddddd';
		rerender({ path: '/work/current', enabled: true });
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(5);
		expect(result.current.resolved.pending).toBe(true);

		// Close while D's IPC promise is still unresolved, retarget to E, then reopen
		rerender({ path: '/work/current', enabled: false });
		currentTargetHash = 'eeeeeeeeeeeeeeee';
		rerender({ path: '/work/current', enabled: true });
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(6);

		// Deliver retired D reply after reopen, then verify E wins and D never poisons cache/store
		act(() => {
			resolveRetiredInFlight?.({ workspaceHash: 'dddddddddddddddd' });
		});
		await waitFor(
			() => {
				expect(result.current.resolved.hash).toBe('eeeeeeeeeeeeeeee');
				expect(result.current.sibling.hash).toBe('eeeeeeeeeeeeeeee');
				expect(result.current.synced).toBe('eeeeeeeeeeeeeeee');
			},
			{ interval: 5 }
		);
		expect(useCrewStore.getState().workspaceHash).toBe('eeeeeeeeeeeeeeee');
		expect(getCachedCrewWorkspaceHash('/work/current', { isRemote: false })).toBe(
			'eeeeeeeeeeeeeeee'
		);
	});
});
