/**
 * @vitest-environment jsdom
 */

import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import {
	clearCrewWorkspaceHashCache,
	computeCrewWorkspaceHash,
	computeCrewWorkspaceHashSync,
	normalizeWorkspacePathForHash,
	useResolvedCrewWorkspaceHash,
} from '../../../renderer/utils/crewWorkspaceHash';

describe('crewWorkspaceHash', () => {
	const originalEncore = useSettingsStore.getState().encoreFeatures;

	afterEach(() => {
		useSettingsStore.setState({ encoreFeatures: originalEncore });
		clearCrewWorkspaceHashCache();
	});

	it('resolves identical 16-char SHA-256 workspace hashes on plain-HTTP LAN when crypto.subtle is unavailable', async () => {
		const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
		const testPaths = [
			'/Users/demo/repos/maestro',
			'/Users/demo/repos/' + 'a'.repeat(80),
			'/Users/demo/repos/cafe-naif-日本語-🚀',
			'C:\\Users\\Demo\\Projects\\Maestro\\',
			'/',
		];

		try {
			Object.defineProperty(globalThis, 'crypto', {
				configurable: true,
				value: {},
			});
			clearCrewWorkspaceHashCache();

			for (const rawPath of testPaths) {
				const normalized = normalizeWorkspacePathForHash(rawPath);
				const expected = crypto
					.createHash('sha256')
					.update(normalized, 'utf8')
					.digest('hex')
					.slice(0, 16);
				expect(computeCrewWorkspaceHashSync(rawPath)).toBe(expected);
				clearCrewWorkspaceHashCache();
				expect(await computeCrewWorkspaceHash(rawPath)).toBe(expected);
			}

			clearCrewWorkspaceHashCache();
			const expectedLan = crypto
				.createHash('sha256')
				.update('/tmp/lan-plain-http-workspace', 'utf8')
				.digest('hex')
				.slice(0, 16);
			const { result } = renderHook(() =>
				useResolvedCrewWorkspaceHash({
					path: '/tmp/lan-plain-http-workspace',
					enabled: true,
				})
			);
			await waitFor(() => {
				expect(result.current.pending).toBe(false);
				expect(result.current.failed).toBe(false);
				expect(result.current.hash).toBe(expectedLan);
			});
		} finally {
			if (originalCryptoDescriptor) {
				Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
			}
			clearCrewWorkspaceHashCache();
		}
	});

	it('resolves canonical host workspace hash for local symlinks while skipping host probe for SSH remotes', async () => {
		const origMaestro = (window as unknown as { maestro?: unknown }).maestro;
		const getDiffAttribution = vi.fn(async () => ({
			workspaceHash: 'cafebabe12345678',
			workspaceLabel: 'real-repo',
			ref: null,
			headSha: null,
			files: {},
			totalFilesInspected: 0,
			truncatedCount: 0,
			generatedAtMs: Date.now(),
		}));

		try {
			useSettingsStore.setState({
				encoreFeatures: { ...originalEncore, crew: true },
			});
			(window as unknown as { maestro: unknown }).maestro = {
				crew: { getDiffAttribution },
			};
			clearCrewWorkspaceHashCache();

			const localHook = renderHook(() =>
				useResolvedCrewWorkspaceHash({
					path: '/tmp/symlink-checkout',
					isRemote: false,
					enabled: true,
				})
			);
			await waitFor(() => {
				expect(localHook.result.current.pending).toBe(false);
				expect(localHook.result.current.failed).toBe(false);
				expect(localHook.result.current.hash).toBe('cafebabe12345678');
			});
			expect(getDiffAttribution).toHaveBeenCalledTimes(1);
			expect(getDiffAttribution).toHaveBeenCalledWith({
				cwd: '/tmp/symlink-checkout',
				files: [],
			});

			// SSH remote path must NOT probe local host getDiffAttribution
			getDiffAttribution.mockClear();
			const expectedRemoteLexical = crypto
				.createHash('sha256')
				.update('/remote/same-path', 'utf8')
				.digest('hex')
				.slice(0, 16);
			const remoteHook = renderHook(() =>
				useResolvedCrewWorkspaceHash({
					path: '/remote/same-path',
					isRemote: true,
					enabled: true,
				})
			);
			await waitFor(() => {
				expect(remoteHook.result.current.pending).toBe(false);
				expect(remoteHook.result.current.hash).toBe(expectedRemoteLexical);
			});
			expect(getDiffAttribution).not.toHaveBeenCalled();
		} finally {
			(window as unknown as { maestro?: unknown }).maestro = origMaestro;
			clearCrewWorkspaceHashCache();
		}
	});
});
