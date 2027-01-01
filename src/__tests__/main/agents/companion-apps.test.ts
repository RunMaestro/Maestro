import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { detectCompanionApp } from '../../../main/agents/companion-apps';

describe('detectCompanionApp', () => {
	it('detects installed macOS desktop apps and local provider dirs', () => {
		const homeDir = path.join('/Users', 'alice');
		const present = new Set([
			'/Applications/Claude.app',
			path.join(homeDir, '.gemini', 'antigravity'),
			'/Applications/Visual Studio Code.app',
			'/Applications/Grok Bot.app',
		]);
		const existsSync = (p: string) => present.has(p);

		expect(
			detectCompanionApp('claude-code', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBe('Claude Desktop');

		expect(
			detectCompanionApp('antigravity', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBe('Google Antigravity');

		expect(
			detectCompanionApp('copilot-cli', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBe('GitHub / VS Code');

		expect(
			detectCompanionApp('grok', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBe('Grok');

		expect(
			detectCompanionApp('opencode', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBeUndefined();
	});

	it('detects companion config directories on Linux and Windows using host path separators', () => {
		const linuxHome = path.join('/home', 'bob');
		const linuxPresent = new Set([path.join(linuxHome, '.codex')]);
		expect(
			detectCompanionApp('codex', {
				platform: 'linux',
				homeDir: linuxHome,
				existsSync: (p) => linuxPresent.has(p),
			})
		).toBe('ChatGPT / Codex');

		const winHome = path.join('C:', 'Users', 'carol');
		const localAppData = path.join(winHome, 'AppData', 'Local');
		const winPresent = new Set([path.join(localAppData, 'AnthropicClaude')]);
		expect(
			detectCompanionApp('claude-code', {
				platform: 'win32',
				homeDir: winHome,
				env: { LOCALAPPDATA: localAppData },
				existsSync: (p) => winPresent.has(p),
			})
		).toBe('Claude Desktop');
	});

	it('returns undefined for unknown agents or when no companion paths exist', () => {
		const existsSync = () => false;
		expect(detectCompanionApp('claude-code', { platform: 'darwin', existsSync })).toBeUndefined();
		expect(detectCompanionApp('unknown-agent', { platform: 'darwin', existsSync })).toBeUndefined();
	});

	it('ignores permission errors from existsSync and continues probing', () => {
		const homeDir = path.join('/Users', 'alice');
		const fallbackPath = path.join(homeDir, '.claude');
		const existsSync = (p: string) => {
			if (p === '/Applications/Claude.app') throw new Error('EACCES');
			return p === fallbackPath;
		};
		expect(
			detectCompanionApp('claude-code', {
				platform: 'darwin',
				homeDir,
				existsSync,
			})
		).toBe('Claude Desktop');
	});
});
