import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { detectCompanionApp } from '../../../main/agents/companion-apps';

describe('detectCompanionApp', () => {
	it('detects installed macOS companion desktop apps by application bundle path', () => {
		const homeDir = path.join('/Users', 'alice');
		const present = new Set([
			'/Applications/Claude.app',
			path.join(homeDir, 'Applications', 'Antigravity.app'),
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

	it('does not treat CLI config directories, VS Code, or gh config as companion desktop apps', () => {
		const homeDir = path.join('/Users', 'alice');
		const present = new Set([
			path.join(homeDir, '.claude'),
			path.join(homeDir, '.codex'),
			path.join(homeDir, '.factory'),
			path.join(homeDir, '.opencode'),
			path.join(homeDir, '.gemini', 'antigravity'),
			'/Applications/Visual Studio Code.app',
			path.join(homeDir, '.config', 'gh', 'hosts.yml'),
		]);
		const existsSync = (p: string) => present.has(p);

		for (const agentId of [
			'claude-code',
			'codex',
			'factory-droid',
			'opencode',
			'antigravity',
			'copilot-cli',
		]) {
			expect(
				detectCompanionApp(agentId, {
					platform: 'darwin',
					homeDir,
					existsSync,
				})
			).toBeUndefined();
		}
	});

	it('detects Windows Claude Desktop app install path using host path separators', () => {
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

	it('returns undefined for unknown agents or when no companion app exists', () => {
		const existsSync = () => false;
		expect(detectCompanionApp('claude-code', { platform: 'darwin', existsSync })).toBeUndefined();
		expect(detectCompanionApp('unknown-agent', { platform: 'darwin', existsSync })).toBeUndefined();
	});

	it('ignores permission errors from existsSync and continues probing', () => {
		const homeDir = path.join('/Users', 'alice');
		const fallbackApp = path.join(homeDir, 'Applications', 'Claude.app');
		const existsSync = (p: string) => {
			if (p === '/Applications/Claude.app') throw new Error('EACCES');
			return p === fallbackApp;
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
