/**
 * Tests for `maestro-cli dispatch --shell` and `maestro-cli shell read / stop`.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type * as MaestroClientModule from '../../../cli/services/maestro-client';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof MaestroClientModule>()),
	withMaestroClient: vi.fn(),
}));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => `${id}-full`),
	readActiveAgentId: vi.fn(),
	readSettingValue: vi.fn(),
}));

import { dispatch, runDispatch, type DispatchOptions } from '../../../cli/commands/dispatch';
import { shellRead, shellStop } from '../../../cli/commands/shell';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const sendCommand = vi.fn();
const run = (fields: Record<string, unknown> = {}) => ({
	success: true,
	run: {
		runId: 'r1',
		tabId: 't1',
		command: 'ls',
		cwd: '/repo',
		status: 'finished',
		exitCode: 0,
		output: 'file.txt',
		...fields,
	},
});

let log: MockInstance;
let err: MockInstance;

beforeEach(() => {
	vi.clearAllMocks();
	sendCommand.mockReset();
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand } as never)
	);
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
	err = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(process, 'exit').mockImplementation((code) => {
		throw new Error(`exit ${code}`);
	});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('dispatch --shell', () => {
	it('runs in the background by default and returns the run id', async () => {
		sendCommand.mockResolvedValue(run({ status: 'running' }));
		const result = await runDispatch('a1', 'ls', { shell: true, tab: 't1' });
		expect(sendCommand).toHaveBeenCalledWith(
			{
				type: 'chat_shell_command',
				action: 'run',
				sessionId: 'a1-full',
				command: 'ls',
				runId: expect.any(String),
				tabId: 't1',
				background: true,
			},
			'chat_shell_command_result'
		);
		expect(result).toEqual({
			success: true,
			agentId: 'a1-full',
			sessionId: 't1',
			tabId: 't1',
			runId: 'r1',
			cwd: '/repo',
		});
	});

	it('--focus drops the background flag', async () => {
		sendCommand.mockResolvedValue(run());
		await runDispatch('a1', 'ls', { shell: true, focus: true });
		expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('background');
	});

	it.each<[string, DispatchOptions]>([
		['--new-tab', { newTab: true }],
		['--force', { force: true }],
		['--queue', { queue: true }],
		['--wait', { wait: true }],
		['--notify-on-complete', { notifyOnComplete: 'a2' }],
		['--callback-timeout', { callbackTimeout: '5' }],
	])('refuses %s, which only means something for a turn', async (flag, options) => {
		const result = await runDispatch('a1', 'ls', { shell: true, ...options });
		expect(result.code).toBe('INVALID_OPTIONS');
		expect(result.error).toContain(flag);
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('names the run itself, prints the name when the answer is lost, and takes it on a retry', async () => {
		sendCommand.mockRejectedValue(new Error('Timed out'));
		const lost = await runDispatch('a1', 'ls', { shell: true });
		const { runId } = sendCommand.mock.calls[0][0];
		expect(lost).toMatchObject({ success: false, runId });
		await expect(dispatch('a1', 'ls', { shell: true, runId })).rejects.toThrow('exit 1');
		expect(sendCommand.mock.calls[1][0].runId).toBe(runId);
		expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ success: false, runId });

		expect((await runDispatch('a1', 'ls', { runId })).code).toBe('INVALID_OPTIONS');
	});

	it("passes the desktop's refusal through", async () => {
		sendCommand.mockResolvedValue({
			success: false,
			error: 'Tab not found: t9',
			code: 'TAB_NOT_FOUND',
		});
		expect(await runDispatch('a1', 'ls', { shell: true, tab: 't9' })).toEqual({
			success: false,
			error: 'Tab not found: t9',
			code: 'TAB_NOT_FOUND',
			runId: expect.any(String),
		});
	});
});

describe('shell read', () => {
	it('keeps stdout to the output alone and puts the status on stderr', async () => {
		sendCommand.mockResolvedValue(run({ exitCode: 2 }));
		await shellRead('a1', undefined, {});
		expect(log.mock.calls).toEqual([['file.txt']]);
		expect(err.mock.calls[0][0]).toContain('exit 2');
	});

	it('--wait polls until the run ends, pinned to the run it first saw', async () => {
		vi.useFakeTimers();
		sendCommand
			.mockResolvedValueOnce(run({ status: 'running' }))
			.mockResolvedValueOnce(run({ status: 'finished' }));
		const done = shellRead('a1', undefined, { wait: true, json: true });
		await vi.runAllTimersAsync();
		await done;
		expect(sendCommand).toHaveBeenCalledTimes(2);
		expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('runId');
		expect(sendCommand.mock.calls[1][0].runId).toBe('r1');
		expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
			success: true,
			run: { status: 'finished' },
		});
	});

	it('--wait gives up with exit 1 but still hands back what was printed', async () => {
		vi.useFakeTimers();
		sendCommand.mockResolvedValue(run({ status: 'running' }));
		const done = expect(
			shellRead('a1', 'r1', { wait: true, timeout: '1', json: true })
		).rejects.toThrow('exit 1');
		await vi.runAllTimersAsync();
		await done;
		expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
			success: false,
			run: { status: 'running', output: 'file.txt' },
		});
	});

	it('does not wait on an interrupted run', async () => {
		sendCommand.mockResolvedValue(run({ status: 'interrupted', exitCode: undefined }));
		await shellRead('a1', undefined, { wait: true });
		expect(sendCommand).toHaveBeenCalledTimes(1);
	});

	it.each([{ tail: '0' }, { tail: 'x' }, { wait: true, timeout: '-1' }, { timeout: '5' }])(
		'rejects %j before connecting',
		async (options) => {
			await expect(shellRead('a1', undefined, options)).rejects.toThrow('exit 1');
			expect(sendCommand).not.toHaveBeenCalled();
		}
	);
});

describe('shell stop', () => {
	it('names the run, and exits 1 when it is not running', async () => {
		sendCommand.mockResolvedValueOnce(run({ status: 'running' }));
		await shellStop('a1', 'r1', { json: true });
		expect(sendCommand.mock.calls[0][0]).toEqual({
			type: 'chat_shell_command',
			action: 'stop',
			sessionId: 'a1-full',
			runId: 'r1',
		});
		sendCommand.mockResolvedValueOnce({ success: false, error: 'not running' });
		await expect(shellStop('a1', 'r1', {})).rejects.toThrow('exit 1');
	});
});
