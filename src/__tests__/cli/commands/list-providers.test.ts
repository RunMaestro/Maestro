/**
 * @file list-providers.test.ts
 * @description Tests for `maestro-cli list providers` - the CLI half of the
 * provider list in New Agent and the refresh beside each provider.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));
// `--ssh-remote` resolves a name or an ID prefix as create-agent does; the
// desktop only knows a remote by its full ID.
vi.mock('../../../cli/services/storage', () => ({
	resolveSshRemoteId: vi.fn((ref: string) => {
		if (ref === 'remote-1' || ref === 'durable') return 'remote-1';
		throw new Error(`SSH remote not found: ${ref}`);
	}),
}));
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter({
		formatDetectedProviders: vi.fn(() => 'PROVIDERS TABLE'),
	})
);

import { LIST_PROVIDERS_TIMEOUT_MS, listProviders } from '../../../cli/commands/list-providers';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { MaestroNotRunningError } from '../../../cli/services/maestro-not-running';
import { formatDetectedProviders } from '../../../cli/output/formatter';
import { ExitCode } from '../../../cli/exit-codes';

function mockSend(result: Record<string, unknown>) {
	let captured: { payload?: Record<string, unknown>; responseType?: string; timeoutMs?: number } =
		{};
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi
				.fn()
				.mockImplementation(
					(payload: Record<string, unknown>, responseType: string, timeoutMs?: number) => {
						captured = { payload, responseType, timeoutMs };
						return Promise.resolve(result);
					}
				),
		} as never)
	);
	return () => captured;
}

const CODEX_ROW = {
	id: 'codex',
	name: 'Codex',
	binaryName: 'codex',
	available: false,
	path: null,
	customPath: null,
	status: 'not_installed',
	version: null,
	error: null,
};

const DEBUG_INFO = {
	agentId: 'codex',
	available: false,
	path: null,
	binaryName: 'codex',
	envPath: '/usr/bin:/bin',
	homeDir: '/home/dev',
	platform: 'linux',
	whichCommand: 'which',
	error: 'which codex failed (exit code 1): Binary not found in PATH',
};

describe('list providers command', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' });

	it('asks the desktop for the cached list by default and prints it', async () => {
		const sent = mockSend({ success: true, sshRemoteId: null, providers: [CODEX_ROW] });

		await listProviders(undefined, {});

		expect(sent()).toEqual({
			payload: { type: 'list_providers', recheck: false },
			responseType: 'list_providers_result',
			// Longer than the bridge default: one remote check alone may take 15 s.
			timeoutMs: LIST_PROVIDERS_TIMEOUT_MS,
		});
		expect(formatDetectedProviders).toHaveBeenCalledWith([CODEX_ROW], null, { onSshRemote: false });
		expect(spies.consoleSpy).toHaveBeenCalledWith('PROVIDERS TABLE');
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	it('passes a provider, --recheck and --ssh-remote through and reports JSON', async () => {
		const sent = mockSend({
			success: true,
			sshRemoteId: 'remote-1',
			providers: [CODEX_ROW],
			debugInfo: DEBUG_INFO,
		});

		await listProviders('codex', { recheck: true, sshRemote: 'remote-1', json: true });

		expect(sent().payload).toEqual({
			type: 'list_providers',
			agentId: 'codex',
			recheck: true,
			sshRemoteId: 'remote-1',
		});
		expect(spies.getJsonOutput()).toEqual({
			success: true,
			sshRemoteId: 'remote-1',
			rechecked: true,
			providers: [CODEX_ROW],
			debugInfo: DEBUG_INFO,
		});
	});

	it('resolves an SSH remote named on the command line to its ID', async () => {
		const sent = mockSend({ success: true, sshRemoteId: 'remote-1', providers: [CODEX_ROW] });

		await listProviders(undefined, { sshRemote: 'durable' });

		expect(sent().payload).toEqual({
			type: 'list_providers',
			recheck: false,
			sshRemoteId: 'remote-1',
		});
		expect(formatDetectedProviders).toHaveBeenCalledWith([CODEX_ROW], null, { onSshRemote: true });
	});

	it('refuses an unknown SSH remote before asking the desktop', async () => {
		vi.mocked(withMaestroClient).mockClear();

		await expect(listProviders(undefined, { sshRemote: 'nowhere', json: true })).rejects.toThrow(
			'__exit__'
		);

		expect(spies.getJsonOutput()).toEqual({
			success: false,
			error: 'SSH remote not found: nowhere',
		});
		expect(withMaestroClient).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('exits non-zero with the desktop error', async () => {
		mockSend({ success: false, error: 'Unknown provider "nope". Providers: codex.' });

		await expect(listProviders('nope', {})).rejects.toThrow('__exit__');

		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			'Error: Unknown provider "nope". Providers: codex.'
		);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('exits with the not-running code when the desktop is not running', async () => {
		vi.mocked(withMaestroClient).mockRejectedValue(new MaestroNotRunningError('no-discovery-file'));

		await expect(listProviders(undefined, { json: true })).rejects.toThrow('__exit__');

		expect(spies.getJsonOutput()).toMatchObject({ success: false });
		expect(spies.processExitSpy).toHaveBeenCalledWith(ExitCode.NotRunning);
	});
});
