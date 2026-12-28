import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	MAX_AGENT_RUN_TIMEOUT_MS,
	agentRunAskerTabId,
	clampAgentRunTimeout,
	isAgentRunAskerKey,
	parseWireAgentRun,
} from '../../client/agent-run';
import type { ClientResult, ConsultAnswer } from '../../client/types';
import { createAgentRunLedger, type AgentRunAsk } from '../agent-run-ledger';
import { fail, ok } from '../result';

const ask = (over: Partial<AgentRunAsk> = {}): AgentRunAsk => ({
	runKey: 'k1',
	agentId: 'a1',
	prompt: 'go',
	permissionMode: 'full',
	...over,
});

/** A start whose turns end when the test says, and fail when their signal aborts. */
function turns() {
	const ends: Array<(answer: ClientResult<ConsultAnswer>) => void> = [];
	const start = vi.fn(
		(_ask: AgentRunAsk, signal: AbortSignal) =>
			new Promise<ClientResult<ConsultAnswer>>((resolve) => {
				ends.push(resolve);
				signal.addEventListener('abort', () =>
					resolve(fail('consults.ask', 'failed', 'process ended'))
				);
			})
	);
	return { start, ends };
}

describe('createAgentRunLedger', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('runs a prompt once however often its key is asked, also after it ended', async () => {
		const { start, ends } = turns();
		const ledger = createAgentRunLedger({ start });
		const first = ledger.ask(ask());
		const again = ledger.ask(ask({ attach: true }));
		await vi.advanceTimersByTimeAsync(0);
		ends[0](ok({ answer: 'done' }));
		expect(await first).toEqual(ok({ answer: 'done' }));
		expect(await again).toEqual(ok({ answer: 'done' }));
		expect(await ledger.ask(ask({ attach: true }))).toEqual(ok({ answer: 'done' }));
		expect(start).toHaveBeenCalledTimes(1);
		expect(ledger.inFlight()).toBe(0);
	});

	it('starts nothing for an attach to a run it does not know, or for another agent', async () => {
		const { start } = turns();
		const ledger = createAgentRunLedger({ start });
		expect(await ledger.ask(ask({ attach: true }))).toMatchObject({ error: { code: 'not-found' } });
		void ledger.ask(ask());
		expect(await ledger.ask(ask({ agentId: 'a2' }))).toMatchObject({ error: { code: 'invalid' } });
		expect(start).toHaveBeenCalledTimes(1);
	});

	it('refuses images out of bounds before any turn starts', async () => {
		const { start } = turns();
		const ledger = createAgentRunLedger({ start });
		expect(await ledger.ask(ask({ images: ['file:///etc/passwd'] }))).toMatchObject({
			error: { code: 'invalid' },
		});
		expect(start).not.toHaveBeenCalled();
	});

	it('stops a run by its key, and one whose cancel came before it', async () => {
		const { start } = turns();
		const ledger = createAgentRunLedger({ start });
		const running = ledger.ask(ask());
		await vi.advanceTimersByTimeAsync(0);
		expect(ledger.cancel('k1')).toBe(1);
		expect(await running).toMatchObject({ error: { code: 'rejected' } });

		expect(ledger.cancel('k2')).toBe(0);
		expect(await ledger.ask(ask({ runKey: 'k2' }))).toMatchObject({ error: { code: 'rejected' } });
		expect(start).toHaveBeenCalledTimes(1);
	});

	it('says a timeout is one, so a shell command can still answer with its output so far', async () => {
		const answer = ok({ answer: '', shell: { exitCode: null, stdout: 'up', stderr: '' } });
		const reasons: unknown[] = [];
		const ledger = createAgentRunLedger({
			start: (_ask, signal) =>
				new Promise((resolve) =>
					signal.addEventListener('abort', () => {
						reasons.push((signal.reason as Error).name);
						resolve(answer);
					})
				),
		});
		const slow = ledger.ask(ask({ timeoutMs: 20_000, shell: {} }));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await slow).toEqual(answer);
		const stopped = ledger.ask(ask({ runKey: 'k2', shell: {} }));
		await vi.advanceTimersByTimeAsync(0);
		ledger.cancel('k2');
		await stopped;
		expect(reasons).toEqual(['TimeoutError', 'AbortError']);
	});

	it('lets the oldest answers go once they hold too much, without forgetting that they ran', async () => {
		const stdout = 'x'.repeat(3 * 1024 * 1024);
		const answer = ok({ answer: '', shell: { exitCode: 0, stdout, stderr: '' } });
		const start = vi.fn(async () => answer);
		const ledger = createAgentRunLedger({ start });
		for (const runKey of ['k1', 'k2', 'k3']) {
			expect(await ledger.ask(ask({ runKey, shell: {} }))).toEqual(answer);
			await vi.advanceTimersByTimeAsync(1);
		}
		// Asked as a new run: the key is still known, so the command does not run a second time.
		expect(await ledger.ask(ask({ shell: {} }))).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining('no longer keeps') },
		});
		expect(await ledger.ask(ask({ runKey: 'k2', shell: {} }))).toEqual(answer);
		expect(start).toHaveBeenCalledTimes(3);
	});

	it('ends a run at its timeout as a timeout, and every run when the host closes', async () => {
		const { start } = turns();
		const ledger = createAgentRunLedger({ start, nameOf: () => 'Docs' });
		const slow = ledger.ask(ask({ timeoutMs: 20_000 }));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await slow).toMatchObject({
			error: { code: 'timeout', message: expect.stringContaining('Docs') },
		});

		const open = ledger.ask(ask({ runKey: 'k2' }));
		await vi.advanceTimersByTimeAsync(0);
		ledger.dispose();
		expect(await open).toMatchObject({ error: { message: expect.stringContaining('closing') } });
		expect((await ledger.ask(ask({ runKey: 'k3' }))).ok).toBe(false);
	});
});

describe('the agent run on the wire', () => {
	it('is an error, not a consult, when it cannot be read', () => {
		expect(parseWireAgentRun(undefined)).toBeUndefined();
		expect(parseWireAgentRun('full')).toMatchObject({ ok: false });
		expect(parseWireAgentRun({ permissionMode: 'root' })).toMatchObject({ ok: false });
		expect(
			parseWireAgentRun({
				permissionMode: 'readonly',
				querySource: 'nobody',
				model: ' ',
				attach: 1,
			})
		).toEqual({ ok: true, request: { permissionMode: 'readonly' } });
		expect(parseWireAgentRun({ permissionMode: 'full', images: 'one' })).toMatchObject({
			ok: false,
		});
	});

	it('is an error when its shell cannot be read, never a prompt for the agent', () => {
		const parse = (shell: unknown) => parseWireAgentRun({ permissionMode: 'full', shell });
		expect(parse('bash')).toMatchObject({ ok: false });
		expect(parse({ env: { A: 1 } })).toMatchObject({ ok: false });
		expect(parse({ cwd: '/srv', env: { A: 'x', 'B;rm': 'y' } })).toEqual({
			ok: true,
			request: { permissionMode: 'full', shell: { cwd: '/srv', env: { A: 'x' } } },
		});
	});

	it('names its cancel apart from a consult, and holds the time to its bounds', () => {
		expect(isAgentRunAskerKey(`box/a1/${agentRunAskerTabId('r1')}`)).toBe(true);
		expect(isAgentRunAskerKey('box/agent-run.x/tab-1')).toBe(false);
		expect(clampAgentRunTimeout(1)).toBe(10_000);
		expect(clampAgentRunTimeout(9e9)).toBe(MAX_AGENT_RUN_TIMEOUT_MS);
		// A shell command's own short limit is kept.
		expect(clampAgentRunTimeout(2_000, true)).toBe(2_000);
	});
});
