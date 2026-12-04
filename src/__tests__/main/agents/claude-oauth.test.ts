import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';

const { execFileNoThrowMock, isMacOSMock } = vi.hoisted(() => ({
	execFileNoThrowMock: vi.fn(),
	isMacOSMock: vi.fn(),
}));

vi.mock('../../../main/utils/execFile', () => ({ execFileNoThrow: execFileNoThrowMock }));
vi.mock('../../../shared/platformDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/platformDetection')>()),
	isMacOS: isMacOSMock,
}));

import {
	claudeKeychainServices,
	claudeOAuthHeaders,
	readClaudeOAuthCredentials,
} from '../../../main/agents/claude-oauth';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const TEST_ROOT = path.join(process.cwd(), '.tmp-claude-oauth');

function stored(oauth: Record<string, unknown>): string {
	return JSON.stringify({ claudeAiOauth: oauth });
}

const VALID = {
	accessToken: 'redacted-access',
	refreshToken: 'redacted-refresh',
	expiresAt: NOW + 3_600_000,
	scopes: ['user:inference', 'user:profile'],
};

describe('claudeKeychainServices', () => {
	it('tries the unsuffixed name first for the default dir when explicitConfigDir is unknown', () => {
		const services = claudeKeychainServices('/Users/test/.claude', '/Users/test');
		expect(services[0]).toBe('Claude Code-credentials');
		expect(services[1]).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
	});

	it('picks only the hashed service for ~/.claude when CLAUDE_CONFIG_DIR was set', () => {
		const services = claudeKeychainServices('/Users/test/.claude', '/Users/test', true);
		expect(services).toHaveLength(1);
		expect(services[0]).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
	});

	it('picks only the unsuffixed service for ~/.claude when CLAUDE_CONFIG_DIR was unset', () => {
		const services = claudeKeychainServices('/Users/test/.claude', '/Users/test', false);
		expect(services).toEqual(['Claude Code-credentials']);
	});

	it('uses only the hashed name for any other dir', () => {
		// sha256('/Users/test/.claude-work').slice(0, 8), as Claude Code derives it.
		const services = claudeKeychainServices('/Users/test/.claude-work', '/Users/test');
		expect(services).toHaveLength(1);
		expect(services[0]).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
	});
});

describe('readClaudeOAuthCredentials', () => {
	beforeEach(async () => {
		execFileNoThrowMock.mockReset();
		isMacOSMock.mockReset();
		await fs.rm(TEST_ROOT, { recursive: true, force: true });
		await fs.mkdir(TEST_ROOT, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(TEST_ROOT, { recursive: true, force: true });
	});

	it('reads only the hashed Keychain service for ~/.claude when explicitConfigDir is true', async () => {
		isMacOSMock.mockReturnValue(true);
		execFileNoThrowMock.mockImplementation(async (_cmd: string, args: string[]) => {
			const serviceIdx = args.indexOf('-s');
			const service = serviceIdx >= 0 ? args[serviceIdx + 1] : '';
			if (service === 'Claude Code-credentials') {
				return {
					exitCode: 0,
					stdout: stored({ ...VALID, accessToken: 'wrong-unsuffixed-token' }),
					stderr: '',
				};
			}
			return {
				exitCode: 0,
				stdout: stored({ ...VALID, accessToken: 'right-hashed-token' }),
				stderr: '',
			};
		});

		const homeDefaultDir = path.join((await import('os')).default.homedir(), '.claude');
		await expect(readClaudeOAuthCredentials(homeDefaultDir, NOW, true)).resolves.toEqual({
			ok: true,
			accessToken: 'right-hashed-token',
		});
		expect(execFileNoThrowMock).toHaveBeenCalledTimes(1);
		const args = execFileNoThrowMock.mock.calls[0][1] as string[];
		const service = args[args.indexOf('-s') + 1];
		expect(service).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
	});

	it('reads only the unsuffixed Keychain service for ~/.claude when explicitConfigDir is false', async () => {
		isMacOSMock.mockReturnValue(true);
		execFileNoThrowMock.mockResolvedValue({
			exitCode: 0,
			stdout: stored({ ...VALID, accessToken: 'unsuffixed-token' }),
			stderr: '',
		});

		const homeDefaultDir = path.join((await import('os')).default.homedir(), '.claude');
		await expect(readClaudeOAuthCredentials(homeDefaultDir, NOW, false)).resolves.toEqual({
			ok: true,
			accessToken: 'unsuffixed-token',
		});
		expect(execFileNoThrowMock).toHaveBeenCalledTimes(1);
		const args = execFileNoThrowMock.mock.calls[0][1] as string[];
		expect(args[args.indexOf('-s') + 1]).toBe('Claude Code-credentials');
	});

	it('reads the Keychain on macOS', async () => {
		isMacOSMock.mockReturnValue(true);
		execFileNoThrowMock.mockResolvedValue({ exitCode: 0, stdout: stored(VALID), stderr: '' });

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toEqual({
			ok: true,
			accessToken: 'redacted-access',
		});
		const args = execFileNoThrowMock.mock.calls[0][1] as string[];
		expect(args).toContain('find-generic-password');
		expect(args).toContain('-w');
	});

	it('skips a Keychain item that holds only MCP tokens', async () => {
		isMacOSMock.mockReturnValue(true);
		execFileNoThrowMock.mockResolvedValue({
			exitCode: 0,
			stdout: JSON.stringify({ mcpOAuth: {} }),
			stderr: '',
		});
		await fs.writeFile(path.join(TEST_ROOT, '.credentials.json'), stored(VALID));

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toMatchObject({ ok: true });
	});

	it('reads .credentials.json off macOS', async () => {
		isMacOSMock.mockReturnValue(false);
		await fs.writeFile(path.join(TEST_ROOT, '.credentials.json'), stored(VALID));

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toEqual({
			ok: true,
			accessToken: 'redacted-access',
		});
		expect(execFileNoThrowMock).not.toHaveBeenCalled();
	});

	it('reports missing when nothing is stored', async () => {
		isMacOSMock.mockReturnValue(true);
		execFileNoThrowMock.mockResolvedValue({ exitCode: 44, stdout: '', stderr: '' });

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toEqual({
			ok: false,
			reason: 'missing',
		});
	});

	it('reports an expired token instead of refreshing it', async () => {
		// Refreshing would rotate the refresh token out from under Claude Code.
		isMacOSMock.mockReturnValue(false);
		await fs.writeFile(
			path.join(TEST_ROOT, '.credentials.json'),
			stored({ ...VALID, expiresAt: NOW + 30_000 })
		);

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toEqual({
			ok: false,
			reason: 'expired',
		});
	});

	it('refuses a token without the profile scope (claude setup-token)', async () => {
		isMacOSMock.mockReturnValue(false);
		await fs.writeFile(
			path.join(TEST_ROOT, '.credentials.json'),
			stored({ ...VALID, scopes: ['user:inference'] })
		);

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toEqual({
			ok: false,
			reason: 'scope',
		});
	});

	it('accepts an older store that lists no scopes or expiry', async () => {
		isMacOSMock.mockReturnValue(false);
		await fs.writeFile(
			path.join(TEST_ROOT, '.credentials.json'),
			stored({ accessToken: 'redacted-access' })
		);

		await expect(readClaudeOAuthCredentials(TEST_ROOT, NOW)).resolves.toMatchObject({ ok: true });
	});
});

describe('claudeOAuthHeaders', () => {
	it('sends the bearer token, the OAuth beta, and Maestro as the client', () => {
		expect(claudeOAuthHeaders('tok', { 'Content-Type': 'application/json' })).toEqual({
			Authorization: 'Bearer tok',
			'anthropic-beta': 'oauth-2025-04-20',
			'User-Agent': 'Maestro',
			'Content-Type': 'application/json',
		});
	});
});
