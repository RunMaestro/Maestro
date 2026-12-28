/**
 * Tests for `maestro-cli install-command <provider>`.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockReadSettingValue } = vi.hoisted(() => ({ mockReadSettingValue: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	readSettingValue: (key: string) => mockReadSettingValue(key),
}));

import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import { installCommand } from '../../../cli/commands/install-command';
import { ExitCode } from '../../../cli/exit-codes';
import { getAgentInstallCommand } from '../../../shared/agentInstall';

describe('installCommand', () => {
	const spies = useCliProcessSpies();

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('prints the install command for the requested platform', () => {
		installCommand('codex', { platform: 'linux' });
		expect(spies.consoleSpy).toHaveBeenCalledWith('npm install -g @openai/codex');

		// The command text itself is owned by agentInstall.ts and tested there;
		// this checks the CLI prints exactly what the shared table holds.
		spies.consoleSpy.mockClear();
		installCommand('claude-code', { platform: 'win32' });
		expect(spies.consoleSpy).toHaveBeenCalledWith(getAgentInstallCommand('claude-code', 'win32'));

		spies.consoleSpy.mockClear();
		installCommand('claude-code', { platform: 'darwin' });
		expect(spies.consoleSpy).toHaveBeenCalledWith(getAgentInstallCommand('claude-code', 'darwin'));
	});

	it('defaults to process.platform when --platform is omitted', () => {
		const originalPlatform = process.platform;
		Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
		try {
			installCommand('codex', {});
			expect(spies.consoleSpy).toHaveBeenCalledWith('npm install -g @openai/codex');
		} finally {
			Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
		}
	});

	it('outputs structured JSON with --json', () => {
		installCommand('codex', { platform: 'darwin', json: true });

		expect(spies.consoleSpy).toHaveBeenCalledTimes(1);
		const parsed = JSON.parse(spies.consoleSpy.mock.calls[0][0] as string);
		expect(parsed).toEqual({
			provider: 'codex',
			name: 'Codex',
			platform: 'darwin',
			command: 'npm install -g @openai/codex',
			docsUrl: 'https://github.com/openai/codex#installing-and-running-codex-cli',
		});
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	it('exits with GeneralError when a provider has no one-line install', () => {
		expect(() => installCommand('antigravity', { platform: 'linux' })).toThrow(
			`process.exit(${ExitCode.GeneralError})`
		);
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('No one-line install')
		);
	});

	it('outputs JSON with null command and exits with GeneralError when no install exists', () => {
		expect(() => installCommand('antigravity', { platform: 'linux', json: true })).toThrow(
			`process.exit(${ExitCode.GeneralError})`
		);
		const parsed = JSON.parse(spies.consoleSpy.mock.calls[0][0] as string);
		expect(parsed).toEqual({
			provider: 'antigravity',
			name: 'Antigravity CLI',
			platform: 'linux',
			command: null,
			docsUrl: null,
		});
	});

	it('exits with InvalidUsage for an unsupported platform', () => {
		expect(() => installCommand('codex', { platform: 'freebsd' })).toThrow(
			`process.exit(${ExitCode.InvalidUsage})`
		);
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('unsupported platform')
		);
	});

	it('exits with InvalidUsage for an unknown provider', () => {
		expect(() => installCommand('nonexistent-cli', { platform: 'linux' })).toThrow(
			`process.exit(${ExitCode.InvalidUsage})`
		);
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('unknown provider'));
	});

	it('refuses the ACP agent by feature name until its Encore Feature is on', () => {
		expect(() => installCommand('acp', { platform: 'linux' })).toThrow('process.exit');
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('ACP Agents is turned off')
		);

		spies.consoleErrorSpy.mockClear();
		mockReadSettingValue.mockReturnValueOnce({ acpAgents: true });
		expect(() => installCommand('acp', { platform: 'linux' })).toThrow('process.exit');
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('No one-line install')
		);
	});
});
