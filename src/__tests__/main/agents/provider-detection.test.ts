import { beforeEach, describe, expect, it, vi } from 'vitest';

// Never reach a real network or this machine's PATH.
const { buildSshCommand, execSshWithTimeout, findAgentOwnCommand } = vi.hoisted(() => ({
	buildSshCommand: vi.fn(async () => ({ command: 'ssh', args: ['host'] })),
	execSshWithTimeout: vi.fn(),
	findAgentOwnCommand: vi.fn(),
}));
vi.mock('../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/ssh-command-builder')>()),
	buildSshCommand,
}));
vi.mock('../../../main/agents/model-discovery', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/agents/model-discovery')>()),
	execSshWithTimeout,
}));
vi.mock('../../../shared/maestro-lib/launch/agent-binary', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/maestro-lib/launch/agent-binary')>()),
	findAgentOwnCommand,
}));

import { checkAgentCommand } from '../../../main/agents/provider-detection';
import type { SshRemoteConfig } from '../../../shared/types';

const remote = {
	id: 'r1',
	name: 'Box',
	host: 'box.test',
	port: 22,
	enabled: true,
} as SshRemoteConfig;

beforeEach(() => vi.clearAllMocks());

describe('checkAgentCommand', () => {
	it('looks on this machine for a local agent', async () => {
		findAgentOwnCommand.mockResolvedValueOnce('/bin/goose').mockResolvedValueOnce(undefined);
		expect(await checkAgentCommand(' goose ')).toBe(true);
		expect(await checkAgentCommand('nope')).toBe(false);
		expect(findAgentOwnCommand).toHaveBeenNthCalledWith(1, 'goose');
		expect(buildSshCommand).not.toHaveBeenCalled();
	});

	it('has no answer for a blank command', async () => {
		expect(await checkAgentCommand('  ')).toBeNull();
		expect(await checkAgentCommand('', remote)).toBeNull();
		expect(execSshWithTimeout).not.toHaveBeenCalled();
	});

	it.each([
		[0, '/usr/bin/goose\n', '', true],
		[1, '', '', false],
		[255, '', 'ssh: connect to host box.test port 22: Connection refused', null],
		[127, '', '', null],
	])('reads exit code %s from the remote', async (exitCode, stdout, stderr, expected) => {
		execSshWithTimeout.mockResolvedValue({ exitCode, stdout, stderr });
		expect(await checkAgentCommand('goose', remote)).toBe(expected);
		expect(findAgentOwnCommand).not.toHaveBeenCalled();
	});

	it('does not call a remote that never answered a missing command', async () => {
		execSshWithTimeout.mockRejectedValue(new Error('timed out'));
		expect(await checkAgentCommand('goose', remote)).toBeNull();
	});

	it('escapes what the user typed, and leaves the remote home to the remote shell', async () => {
		execSshWithTimeout.mockResolvedValue({ exitCode: 1, stdout: '', stderr: '' });
		await checkAgentCommand('goose; rm -rf x', remote);
		await checkAgentCommand('~/bin/goose', remote);
		expect(buildSshCommand.mock.calls).toEqual([
			[remote, { command: "command -v 'goose; rm -rf x'", args: [] }],
			[remote, { command: 'command -v "$HOME/bin/goose"', args: [] }],
		]);
	});
});
