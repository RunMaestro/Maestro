/**
 * The end of a background `acp` turn, as a caller that must know how it ended reads it.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPlan = vi.hoisted(() => vi.fn());
vi.mock('../../../main/agents/acp-background-turn', () => ({ planAcpBackgroundTurn: mockPlan }));

import {
	runAcpBackgroundTurn,
	type AcpBackgroundRun,
} from '../../../main/agents/acp-background-run';

const ID = 'cue-run-1';
const usage = (outputTokens: number) => ({
	inputTokens: 1,
	outputTokens,
	cacheReadInputTokens: 0,
	cacheCreationInputTokens: 0,
	totalCostUsd: 0.5,
	contextWindow: 100,
});

class FakeManager extends EventEmitter {
	spawn = vi.fn(() => ({ pid: 1, success: true }) as { pid: number; success: boolean });
	kill = vi.fn((_id: string) => {
		// A real kill ends the process, and its exit must not answer a second time.
		this.emit('exit', ID, 0, undefined, { outcome: 'interrupted', answerCaptured: false });
		return true;
	});
}

let manager: FakeManager;
const start = (more: Partial<AcpBackgroundRun> = {}) =>
	runAcpBackgroundTurn(manager as never, {
		sessionId: ID,
		cwd: '/project',
		prompt: 'Do it',
		args: [],
		permissionMode: 'full',
		audience: 'background',
		timeoutMs: 1_000,
		...more,
	});
const spawned = () => vi.waitFor(() => expect(manager.spawn).toHaveBeenCalled(), { interval: 5 });

beforeEach(() => {
	manager = new FakeManager();
	mockPlan.mockReset().mockResolvedValue({ ok: true, config: { sessionId: ID, toolType: 'acp' } });
});

afterEach(() => {
	expect(manager.eventNames()).toEqual([]);
	vi.useRealTimers();
});

describe('runAcpBackgroundTurn', () => {
	it('answers with the text, the session and the summed usage of its own turn', async () => {
		const directories = [{ path: '/other', access: 'read' as const }];
		const result = start({ isCueRun: true, additionalDirectories: directories as never });
		await spawned();
		manager.emit('session-id', ID, 'acp-1');
		manager.emit('data', 'another-turn', 'not mine');
		manager.emit('data', ID, 'one ');
		manager.emit('data', ID, 'two');
		manager.emit('usage', ID, usage(2));
		manager.emit('usage', ID, usage(3));
		manager.emit('exit', ID, 0, undefined, { outcome: 'completed', answerCaptured: true });

		await expect(result).resolves.toMatchObject({
			status: 'completed',
			answer: 'one two',
			agentSessionId: 'acp-1',
			usage: { inputTokens: 2, outputTokens: 5, totalCostUsd: 1 },
		});
		expect(manager.spawn).toHaveBeenCalledWith(
			expect.objectContaining({
				querySource: 'auto',
				isCueRun: true,
				sessionAdditionalDirectories: directories,
			})
		);
	});

	it('fails with the error of the agent, whatever text came before it', async () => {
		const result = start();
		await spawned();
		manager.emit('data', ID, 'half an ans');
		manager.emit('agent-error', ID, { message: 'The answer is incomplete.' });
		manager.emit('exit', ID, 1, undefined, { outcome: 'crashed', answerCaptured: true });

		await expect(result).resolves.toEqual({
			status: 'failed',
			error: 'The answer is incomplete.',
			started: true,
		});
	});

	it('is stopped when somebody else kills the process', async () => {
		const result = start();
		await spawned();
		manager.emit('exit', ID, 0, undefined, { outcome: 'interrupted', answerCaptured: false });
		await expect(result).resolves.toEqual({ status: 'stopped', started: true });
	});

	it('kills the process when its caller stops the run', async () => {
		const controller = new AbortController();
		const result = start({ signal: controller.signal });
		await spawned();
		controller.abort();
		await expect(result).resolves.toEqual({ status: 'stopped', started: true });
		expect(manager.kill).toHaveBeenCalledExactlyOnceWith(ID);
	});

	it('kills the process at its deadline', async () => {
		vi.useFakeTimers();
		const result = start();
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(result).resolves.toMatchObject({ status: 'timeout', started: true });
		expect(manager.kill).toHaveBeenCalledExactlyOnceWith(ID);
	});

	it('starts nothing for a run stopped while it was planned, or one with no plan', async () => {
		await expect(start({ signal: AbortSignal.abort() })).resolves.toEqual({
			status: 'stopped',
			started: false,
		});
		mockPlan.mockResolvedValue({ ok: false, error: 'No command.' });
		await expect(start()).resolves.toEqual({
			status: 'failed',
			error: 'No command.',
			started: false,
		});
		expect(manager.spawn).not.toHaveBeenCalled();
	});

	it('says why the process manager refused the launch', async () => {
		manager.spawn.mockImplementation(() => {
			manager.emit('agent-error', ID, { message: 'ACP Agents is turned off.' });
			return { pid: -1, success: false };
		});
		await expect(start()).resolves.toEqual({
			status: 'failed',
			error: 'ACP Agents is turned off.',
			started: false,
		});
	});
});
