import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const act = vi.fn();
let service: { act: typeof act } | null = { act };
vi.mock('../../../main/federation/auto-state', () => ({ getPeerMirrorService: () => service }));

import { runHostedAgentTurn, type HostedAgentTurn } from '../../../main/utils/hosted-agent-turn';

const turn = (over: Partial<HostedAgentTurn> = {}): HostedAgentTurn => ({
	agentId: 'local-1',
	pointer: { peer: 'box', agentId: 'h1', at: 1, hostRemoteId: 'r1' },
	prompt: 'go',
	permissionMode: 'full',
	querySource: 'cue',
	timeoutMs: 60_000,
	...over,
});

const answered = { ok: true, result: { kind: 'agent-run', answer: 'done', agentSessionId: 's1' } };
const lost = { ok: false, code: 'host-lost', error: 'The connection closed.' };

describe('runHostedAgentTurn', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		act.mockReset();
		service = { act };
	});
	afterEach(() => vi.useRealTimers());

	it("asks the agent's host over its remote and hands back the answer", async () => {
		act.mockResolvedValue(answered);
		expect(await runHostedAgentTurn(turn({ resumeSessionId: 's0' }))).toEqual({
			status: 'completed',
			answer: 'done',
			agentSessionId: 's1',
		});
		expect(act).toHaveBeenCalledExactlyOnceWith(
			{ remoteId: 'r1' },
			'h1',
			expect.objectContaining({
				kind: 'agent-run',
				askerAgentId: 'local-1',
				prompt: 'go',
				permissionMode: 'full',
				querySource: 'cue',
				resumeSessionId: 's0',
			})
		);
	});

	it.each([
		['the host is not connected', { ok: false, notSent: true, code: 'host-unavailable' }],
		['the host is too old', { ok: false, code: 'unsupported' }],
	])('fails without a start when %s, and asks once', async (_why, answer) => {
		act.mockResolvedValue({ ...answer, error: 'No.' });
		expect(await runHostedAgentTurn(turn())).toMatchObject({
			status: 'failed',
			started: false,
			error: expect.stringContaining('did not start this run. No.'),
		});
		expect(act).toHaveBeenCalledTimes(1);
	});

	it('fails when Federation is not running here', async () => {
		service = null;
		expect(await runHostedAgentTurn(turn())).toMatchObject({ status: 'failed', started: false });
	});

	it('asks again for an answer the link lost, by attaching to the same run', async () => {
		act
			.mockResolvedValueOnce(lost)
			.mockResolvedValueOnce({ ...lost, notSent: true, code: 'host-unavailable' })
			.mockResolvedValueOnce(answered);
		const result = runHostedAgentTurn(turn());
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await result).toMatchObject({ status: 'completed', answer: 'done' });
		const sent = act.mock.calls.map((call) => call[2]);
		expect(new Set(sent.map((action) => action.runId)).size).toBe(1);
		expect(sent.map((action) => action.attach)).toEqual([undefined, true, true]);
	});

	it('sends images with the run, and not again with an attach', async () => {
		act.mockResolvedValueOnce(lost).mockResolvedValueOnce(answered);
		const images = ['data:image/png;base64,aGk='];
		const result = runHostedAgentTurn(turn({ images }));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await result).toMatchObject({ status: 'completed' });
		expect(act.mock.calls.map((call) => call[2].images)).toEqual([images, undefined]);
	});

	it('gives up on a host that stays away, and says the run may have finished there', async () => {
		act.mockResolvedValue(lost);
		const result = runHostedAgentTurn(turn());
		await vi.advanceTimersByTimeAsync(11 * 60_000);
		expect(await result).toMatchObject({
			status: 'failed',
			started: true,
			error: expect.stringContaining('may have finished on the host'),
		});
	});

	it("reports the host's own timeout as a timeout once attached", async () => {
		act.mockResolvedValueOnce(lost).mockResolvedValueOnce({
			ok: false,
			code: 'timeout',
			error: 'Docs did not finish.',
		});
		const result = runHostedAgentTurn(turn());
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await result).toMatchObject({ status: 'timeout', started: true });
	});

	it('stops the run on the host when the caller stops, and starts none once stopped', async () => {
		act.mockImplementation((_peer, _agent, action) =>
			action.kind === 'agent-run' ? new Promise(() => {}) : Promise.resolve({ ok: true })
		);
		const controller = new AbortController();
		const result = runHostedAgentTurn(turn({ signal: controller.signal }));
		controller.abort();
		expect(await result).toEqual({ status: 'stopped', started: true });
		const [run, cancel] = act.mock.calls.map((call) => call[2]);
		expect(cancel).toEqual({
			kind: 'consult-cancel',
			asker: { agentId: 'local-1', tabId: `agent-run.${run.runId}` },
		});

		act.mockClear();
		expect(await runHostedAgentTurn(turn({ signal: controller.signal }))).toEqual({
			status: 'stopped',
			started: false,
		});
		expect(act).not.toHaveBeenCalled();
	});

	it('removes its abort listener after normal completion and cancels retry backoff on abort', async () => {
		const controller = new AbortController();
		const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
		act.mockResolvedValueOnce(answered);
		expect(await runHostedAgentTurn(turn({ signal: controller.signal }))).toMatchObject({
			status: 'completed',
		});
		expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

		act.mockReset();
		const retryController = new AbortController();
		act.mockResolvedValueOnce(lost).mockResolvedValueOnce({ ok: true });
		const pending = runHostedAgentTurn(turn({ signal: retryController.signal }));
		await vi.advanceTimersByTimeAsync(100);
		retryController.abort();
		expect(await pending).toEqual({ status: 'stopped', started: true });
		await vi.advanceTimersByTimeAsync(10_000);
		expect(act.mock.calls.map((call) => call[2].kind)).toEqual(['agent-run', 'consult-cancel']);
	});
});
