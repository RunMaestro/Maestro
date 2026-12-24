import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	cancelHostedTurn,
	readHostedTurnRequest,
	startHostedTurn,
	waitForHostedTurn,
	type HostedTurnRequest,
} from '../../../main/federation/hosted-turn-jobs';
import type { HostedAgentTurnResult } from '../../../main/utils/hosted-agent-turn';
import { installHostedLaunchGuard } from '../../../main/utils/hosted-launch-guard';
import { AGENT_MODES, agentModeFields, type AgentMode } from '../../helpers/mockSession';

const request: HostedTurnRequest = { prompt: 'go', permissionMode: 'readonly', timeoutMs: 60_000 };
const IMAGE = 'data:image/png;base64,aGk=';
const inline = async (images: unknown[]) => images;
const runTurn = vi.fn();

let turns = 0;
const nextTurn = () => `turn-${++turns}`;

const install = (mode: AgentMode) =>
	installHostedLaunchGuard({
		sessions: () => [{ id: 'agent-1', ...agentModeFields(mode) }],
		hostedEnabled: () => true,
		runTurn,
	});

describe('hosted turn jobs', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		runTurn.mockReset().mockResolvedValue({ status: 'completed', answer: 'done' });
		install('hosted');
	});
	afterEach(() => {
		installHostedLaunchGuard(null);
		vi.useRealTimers();
	});

	it.each(AGENT_MODES)('starts a turn of a %s agent only when it is hosted', async (mode) => {
		install(mode);
		const id = nextTurn();
		if (mode !== 'hosted') {
			expect(() => startHostedTurn('agent-1', id, request, inline)).toThrow('no longer runs');
			expect(await waitForHostedTurn(id)).toEqual({ status: 'unknown' });
			expect(runTurn).not.toHaveBeenCalled();
			return;
		}
		startHostedTurn('agent-1', id, request, inline);
		expect(await waitForHostedTurn(id)).toMatchObject({ status: 'completed', answer: 'done' });
	});

	it('runs a prompt once however often its id is started, and keeps the answer', async () => {
		const id = nextTurn();
		startHostedTurn('agent-1', id, request, inline);
		startHostedTurn('agent-1', id, request, inline);
		await waitForHostedTurn(id);
		startHostedTurn('agent-1', id, request, inline);
		expect(await waitForHostedTurn(id)).toMatchObject({ answer: 'done' });
		expect(runTurn).toHaveBeenCalledTimes(1);
	});

	it('answers a wait before the turn ends, so a browser is never left without a reply', async () => {
		let end: (result: HostedAgentTurnResult) => void = () => {};
		runTurn.mockReturnValue(new Promise((resolve) => (end = resolve)));
		const id = nextTurn();
		startHostedTurn('agent-1', id, request, inline);
		const first = waitForHostedTurn(id);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await first).toEqual({ status: 'running' });
		end({ status: 'completed', answer: 'late' });
		expect(await waitForHostedTurn(id)).toMatchObject({ answer: 'late' });
	});

	it('passes a cancel to the host, also one that comes before the turn left', async () => {
		const id = nextTurn();
		startHostedTurn('agent-1', id, request, inline);
		expect(cancelHostedTurn(id)).toBe(true);
		await waitForHostedTurn(id);
		expect(runTurn.mock.calls[0][0].signal.aborted).toBe(true);
		expect(cancelHostedTurn('someone-else')).toBe(false);
	});

	it.each([
		['one that is gone from this computer', async () => [], 'no longer on this computer'],
		['one that is no image', async () => ['file:///x'], 'could not be read'],
	])('sends nothing when an image is %s', async (_why, inlineImages, error) => {
		const id = nextTurn();
		startHostedTurn('agent-1', id, { ...request, images: [IMAGE] }, inlineImages);
		expect(await waitForHostedTurn(id)).toMatchObject({
			status: 'failed',
			started: false,
			error: expect.stringContaining(error),
		});
		expect(runTurn).not.toHaveBeenCalled();
	});

	it('refuses a request it would have to guess about', () => {
		expect(readHostedTurnRequest({ ...request, extra: 1 })).toEqual(request);
		for (const bad of [
			undefined,
			{ ...request, prompt: ' ' },
			// Nobody is there to answer a prompt of a `standard` turn.
			{ ...request, permissionMode: 'standard' },
			{ ...request, permissionMode: undefined },
			{ ...request, timeoutMs: 0 },
			{ ...request, images: 'one' },
		]) {
			expect(() => readHostedTurnRequest(bad)).toThrow();
		}
	});
});
