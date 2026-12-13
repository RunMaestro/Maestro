/**
 * @vitest-environment jsdom
 */

import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	clearCrewWorkspaceHashCache,
	getCachedCrewWorkspaceHash,
	normalizeWorkspacePathForHash,
	resolveCrewWorkspaceHash,
	useCrewWorkspaceHash,
} from '../../../renderer/utils/crewWorkspaceHash';

describe('crewWorkspaceHash', () => {
	const originalEncore = useSettingsStore.getState().encoreFeatures;
	const origMaestro = (window as unknown as { maestro?: unknown }).maestro;

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: originalEncore });
		(window as unknown as { maestro?: unknown }).maestro = origMaestro;
		clearCrewWorkspaceHashCache();
	});

	it('resolves local vs SSH remote hashes via crew:resolve-workspace-hash IPC without mixing caches (I17/I22/I32)', async () => {
		const resolveWorkspaceHash = vi.fn(
			async (req: { workspacePath: string; isRemote?: boolean }) => ({
				workspaceHash: req.isRemote ? 'remote0011223344' : 'local00aabbccdde',
			})
		);

		useSettingsStore.setState({ encoreFeatures: { ...originalEncore, crew: true } });
		(window as unknown as { maestro: unknown }).maestro = {
			crew: { resolveWorkspaceHash },
		};

		const localHook = renderHook(() =>
			useCrewWorkspaceHash({
				path: '/shared/symlink-path',
				isRemote: false,
				enabled: true,
			})
		);
		await waitFor(() => {
			expect(localHook.result.current.pending).toBe(false);
			expect(localHook.result.current.error).toBeNull();
			expect(localHook.result.current.hash).toBe('local00aabbccdde');
		});

		// Same path over SSH remote MUST NOT inherit the local canonical hash
		const remoteHook = renderHook(() =>
			useCrewWorkspaceHash({
				path: '/shared/symlink-path',
				isRemote: true,
				enabled: true,
			})
		);
		await waitFor(() => {
			expect(remoteHook.result.current.pending).toBe(false);
			expect(remoteHook.result.current.error).toBeNull();
			expect(remoteHook.result.current.hash).toBe('remote0011223344');
		});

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
			.fn()
			.mockRejectedValueOnce(new Error('IPC temporarily unavailable'))
			.mockResolvedValueOnce({ workspaceHash: 'recovered1234567' });

		useSettingsStore.setState({ encoreFeatures: { ...originalEncore, crew: true } });
		(window as unknown as { maestro: unknown }).maestro = {
			crew: { resolveWorkspaceHash },
		};

		const { result } = renderHook(() =>
			useCrewWorkspaceHash({
				path: '/tmp/transient-failure-repo',
				isRemote: false,
				enabled: true,
			})
		);

		await waitFor(() => {
			expect(result.current.pending).toBe(false);
			expect(result.current.failed).toBe(true);
			expect(result.current.error).toContain('IPC temporarily unavailable');
			expect(result.current.hash).toBeUndefined();
		});

		// Failure must NOT be cached
		expect(
			getCachedCrewWorkspaceHash('/tmp/transient-failure-repo', { isRemote: false })
		).toBeUndefined();

		act(() => {
			result.current.retry();
		});

		await waitFor(() => {
			expect(result.current.pending).toBe(false);
			expect(result.current.failed).toBe(false);
			expect(result.current.error).toBeNull();
			expect(result.current.hash).toBe('recovered1234567');
		});
		expect(resolveWorkspaceHash).toHaveBeenCalledTimes(2);
	});

	it('distinguishes empty path from resolution failure and falls back to WebCrypto when preload is absent', async () => {
		const emptyHook = renderHook(() =>
			useCrewWorkspaceHash({
				path: '',
				enabled: true,
			})
		);
		expect(emptyHook.result.current.hash).toBeUndefined();
		expect(emptyHook.result.current.pending).toBe(false);
		expect(emptyHook.result.current.error).toBeNull();
		expect(emptyHook.result.current.failed).toBe(false);

		const normalized = normalizeWorkspacePathForHash('C:\\Users\\Demo\\Projects\\Maestro\\');
		expect(normalized).toBe('c:\\Users\\Demo\\Projects\\Maestro');
		const expected = crypto
			.createHash('sha256')
			.update(normalized, 'utf8')
			.digest('hex')
			.slice(0, 16);
		expect(await resolveCrewWorkspaceHash('C:\\Users\\Demo\\Projects\\Maestro\\')).toBe(expected);
	});
});
