import { describe, it, expect } from 'vitest';
import { detectCompanionApp } from '../../../main/agents/companion-apps';

describe('detectCompanionApp', () => {
	it('detects installed macOS desktop apps and local provider dirs', () => {
		const present = new Set([
			'/Applications/Claude.app',
			'/Users/alice/.gemini/antigravity',
			'/Applications/Visual Studio Code.app',
			'/Applications/Grok Bot.app',
		]);
		const existsSync = (p: string) => present.has(p);

		expect(
			detectCompanionApp('claude-code', {
				platform: 'darwin',
				homeDir: '/Users/alice',
				existsSync,
			})
		).toBe('Claude Desktop');

		expect(
			detectCompanionApp('antigravity', {
				platform: 'darwin',
				homeDir: '/Users/alice',
				existsSync,
			})
		).toBe('Google Antigravity');

		expect(
			detectCompanionApp('copilot-cli', {
				platform: 'darwin',
				homeDir: '/Users/alice',
				existsSync,
			})
		).toBe('GitHub / VS Code');

		expect(
			detectCompanionApp('grok', {
				platform: 'darwin',
				homeDir: '/Users/alice',
				existsSync,
			})
		).toBe('Grok');

		expect(
			detectCompanionApp('opencode', {
				platform: 'darwin',
				homeDir: '/Users/alice',
				existsSync,
			})
		).toBeUndefined();
	});

	it('returns undefined for unknown agents or when no companion paths exist', () => {
		const existsSync = () => false;
		expect(detectCompanionApp('claude-code', { platform: 'darwin', existsSync })).toBeUndefined();
		expect(detectCompanionApp('unknown-agent', { platform: 'darwin', existsSync })).toBeUndefined();
	});
});
