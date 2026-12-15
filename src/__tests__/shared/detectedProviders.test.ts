/**
 * @file detectedProviders.test.ts
 * @description The rows `maestro-cli list providers` reports, built from what
 * `agents:detect` returns.
 */

import { describe, it, expect } from 'vitest';
import { toDetectedProviderRows } from '../../shared/detectedProviders';

describe('toDetectedProviderRows', () => {
	it('lists what New Agent lists: hidden providers are left out', () => {
		const rows = toDetectedProviderRows([
			{ id: 'terminal', name: 'Terminal', binaryName: 'bash', available: true, hidden: true },
			{ id: 'codex', name: 'Codex', binaryName: 'codex', available: true, path: '/usr/bin/codex' },
		]);

		expect(rows.map((row) => row.id)).toEqual(['codex']);
	});

	it('orders rows as New Agent does (by display name), with an unknown id last', () => {
		const rows = toDetectedProviderRows([
			{ id: 'zz-future', name: 'Aardvark' },
			{ id: 'opencode', name: 'OpenCode' },
			{ id: 'codex', name: 'Codex' },
			{ id: 'claude-code', name: 'Claude Code' },
			{ id: 'antigravity', name: 'Antigravity CLI' },
		]);

		expect(rows.map((row) => row.id)).toEqual([
			'antigravity',
			'claude-code',
			'codex',
			'opencode',
			'zz-future',
		]);
	});

	it('reports a found provider with its path, custom path, readiness and version', () => {
		const [row] = toDetectedProviderRows([
			{
				id: 'claude-code',
				name: 'Claude Code',
				binaryName: 'claude',
				available: true,
				path: '/opt/claude/bin/claude',
				customPath: '/opt/claude/bin/claude',
				snapshot: { status: 'auth_required', version: '2.1.0', lastError: 'Not logged in' },
			},
		]);

		expect(row).toEqual({
			id: 'claude-code',
			name: 'Claude Code',
			binaryName: 'claude',
			available: true,
			path: '/opt/claude/bin/claude',
			customPath: '/opt/claude/bin/claude',
			status: 'auth_required',
			version: '2.1.0',
			error: 'Not logged in',
		});
	});

	it('reports a missing provider with nulls, not undefined, so the JSON keeps every key', () => {
		const [row] = toDetectedProviderRows([{ id: 'grok', name: 'Grok CLI', binaryName: 'grok' }]);

		expect(row).toEqual({
			id: 'grok',
			name: 'Grok CLI',
			binaryName: 'grok',
			available: false,
			path: null,
			customPath: null,
			status: null,
			version: null,
			error: null,
		});
	});

	it('does not show an old probe error once the provider is ok again', () => {
		const [row] = toDetectedProviderRows([
			{
				id: 'codex',
				name: 'Codex',
				available: true,
				snapshot: { status: 'ok', lastError: 'spawn ENOENT' },
			},
		]);

		expect(row.error).toBeNull();
	});

	it('prefers the detection error (an SSH connection failure) over the snapshot error', () => {
		const [row] = toDetectedProviderRows([
			{
				id: 'codex',
				name: 'Codex',
				available: false,
				error: 'Connection refused',
				snapshot: { status: 'failed', lastError: 'older failure' },
			},
		]);

		expect(row.error).toBe('Connection refused');
	});
});
