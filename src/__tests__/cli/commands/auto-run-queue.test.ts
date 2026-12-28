/**
 * @file auto-run-queue.test.ts
 * @description Tests for `maestro-cli auto-run-queue`: list (one agent or all),
 * remove, clear, resume, flag validation, and JSON output.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
}));
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import { autoRunQueue } from '../../../cli/commands/auto-run-queue';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import type { AutoRunQueueSnapshot } from '../../../shared/autoRunQueue';

function mockSend(result: Record<string, unknown>) {
	let captured: Record<string, unknown> = {};
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
				captured = payload;
				return Promise.resolve(result);
			}),
		} as never)
	);
	return () => captured;
}

function snapshot(overrides: Partial<AutoRunQueueSnapshot> = {}): AutoRunQueueSnapshot {
	return {
		agentId: 'agent-1',
		running: true,
		held: false,
		items: [
			{
				id: 'ab12cd34',
				queuedAt: Date.now(),
				config: {
					documents: [{ filename: '/repo/.maestro/playbooks/Phase-02.md' }],
					loopEnabled: true,
					maxLoops: 3,
					model: 'opus',
				},
			},
		],
		...overrides,
	};
}

describe('auto-run-queue command', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	const printed = () => logSpy.mock.calls.map((call) => String(call[0])).join('\n');

	it('lists one agent queue with document names, options and state', async () => {
		const sent = mockSend({ success: true, queue: snapshot() });

		await autoRunQueue({ agent: 'agent-1' });

		expect(sent()).toEqual({ type: 'auto_run_queue', action: 'list', sessionId: 'agent-1' });
		expect(printed()).toContain('agent-1: 1 queued, waiting for the current Auto Run');
		expect(printed()).toContain('[ab12cd34] Phase-02.md, loop x3, model opus');
	});

	it('lists every agent queue when no agent is given', async () => {
		const sent = mockSend({
			success: true,
			queues: [snapshot(), snapshot({ agentId: 'agent-2', running: false })],
		});

		await autoRunQueue({});

		expect(sent()).toEqual({ type: 'auto_run_queue', action: 'list' });
		expect(printed()).toContain('agent-1: 1 queued');
		expect(printed()).toContain('agent-2: 1 queued, agent idle');
		expect(printed()).toContain('auto-run-queue --resume -a agent-2');
	});

	it('says so when nothing is queued', async () => {
		mockSend({ success: true, queues: [] });

		await autoRunQueue({});

		expect(printed()).toContain('No Auto Runs queued on any agent.');
	});

	it('shows why a held queue is held and the last error', async () => {
		mockSend({
			success: true,
			queue: snapshot({
				running: false,
				held: true,
				holdReason: 'launch-failed',
				lastError: 'No Auto Run folder configured for this session',
			}),
		});

		await autoRunQueue({ agent: 'agent-1' });

		expect(printed()).toContain('HELD (the next run failed to start)');
		expect(printed()).toContain('Last error: No Auto Run folder configured for this session');
		expect(printed()).toContain('auto-run-queue --resume -a agent-1');
	});

	it('removes a run by queue ID', async () => {
		const sent = mockSend({
			success: true,
			removed: 'ab12cd34',
			queue: snapshot({ items: [] }),
		});

		await autoRunQueue({ agent: 'agent-1', remove: 'ab12' });

		expect(sent()).toEqual({
			type: 'auto_run_queue',
			action: 'remove',
			sessionId: 'agent-1',
			queueId: 'ab12',
		});
		expect(printed()).toContain('Removed queued Auto Run ab12cd34.');
		expect(printed()).toContain('No Auto Runs queued for agent-1.');
	});

	it('clears a queue', async () => {
		const sent = mockSend({ success: true, cleared: 2, queue: snapshot({ items: [] }) });

		await autoRunQueue({ agent: 'agent-1', clear: true });

		expect(sent()).toMatchObject({ action: 'clear', sessionId: 'agent-1' });
		expect(printed()).toContain('Cleared 2 queued Auto Runs.');
	});

	it('resumes a queue and reports whether the next run started', async () => {
		const sent = mockSend({ success: true, started: true, queue: snapshot() });

		await autoRunQueue({ agent: 'agent-1', resume: true });

		expect(sent()).toMatchObject({ action: 'resume', sessionId: 'agent-1' });
		expect(printed()).toContain('the next Auto Run is starting');
	});

	it('requires --agent for a write', async () => {
		await expect(autoRunQueue({ clear: true })).rejects.toThrow('__exit__');

		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--clear needs --agent'));
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('refuses more than one action', async () => {
		await expect(autoRunQueue({ agent: 'agent-1', clear: true, resume: true })).rejects.toThrow(
			'__exit__'
		);

		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Pass only one of'));
	});

	it('fails with the desktop error', async () => {
		mockSend({ success: false, error: 'No queued Auto Run matches "zz"' });

		await expect(autoRunQueue({ agent: 'agent-1', remove: 'zz' })).rejects.toThrow('__exit__');

		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No queued Auto Run matches'));
	});

	it('prints the reply as JSON with --json', async () => {
		const reply = { success: true, queue: snapshot() };
		mockSend(reply);

		await autoRunQueue({ agent: 'agent-1', json: true });

		expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(reply);
	});
});
