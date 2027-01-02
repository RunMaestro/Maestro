import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	runCrossAgentAsk,
	CROSS_AGENT_ASK_SESSION_ID,
	CROSS_AGENT_ASK_TAB_ID,
} from '../../../renderer/services/crossAgentAsk';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { CrossAgentCompletion } from '../../../renderer/hooks/agent/useCrossAgentDispatch';
import type { SendCrossAgentRequestOptions } from '../../../renderer/hooks/agent/useCrossAgentDispatch';

const sendCrossAgentRequest = vi.hoisted(() => vi.fn());

vi.mock('../../../renderer/hooks/agent/useCrossAgentDispatch', () => ({
	sendCrossAgentRequest,
}));

/** The options the service handed to the shared consult dispatcher. */
function sentOptions(): SendCrossAgentRequestOptions {
	return sendCrossAgentRequest.mock.calls[0][0] as SendCrossAgentRequestOptions;
}

/** Settle the in-flight consult with a terminal completion. */
function complete(completion: CrossAgentCompletion): void {
	sentOptions().onComplete?.(completion);
}

describe('runCrossAgentAsk', () => {
	beforeEach(() => {
		sendCrossAgentRequest.mockClear();
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'target', name: '📜 Substrate PedTome', cwd: '/Users/me/sub' }),
				createMockSession({ id: 'caller', name: '🥋 Kensho', cwd: '/Users/me/kensho' }),
			],
		} as never);
	});

	it('resolves with an error instead of throwing when the target is gone', async () => {
		const result = await runCrossAgentAsk({ targetSessionId: 'nope', question: 'hi' });
		expect(result.success).toBe(false);
		expect(result.error).toContain('not found');
		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
	});

	it('refuses a self-consult', async () => {
		const result = await runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'hi',
			fromSessionId: 'target',
		});
		expect(result.success).toBe(false);
		expect(result.error).toContain('cannot consult itself');
		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
	});

	it('sends a fresh context by default - no transcript is forwarded', async () => {
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'How does the gate work?',
			fromSessionId: 'caller',
		});
		expect(sentOptions().sourceLogs).toEqual([]);
		complete({ text: 'HMAC cookie.' });
		await pending;
	});

	it('passes on the moment the caller stops waiting', async () => {
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'q',
			startBefore: 1_700_000_060_000,
		});
		expect(sentOptions().startBefore).toBe(1_700_000_060_000);
		complete({ text: 'a' });
		await pending;
	});

	it('forwards the caller transcript only when asked', async () => {
		const caller = createMockSession({ id: 'caller', name: '🥋 Kensho' });
		caller.aiTabs = [
			{
				id: 'caller-tab',
				name: 'Work',
				logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'earlier' }],
			},
		] as never;
		caller.activeTabId = 'caller-tab';
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'target', name: 'PedTome' }), caller],
		} as never);

		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'and now?',
			fromSessionId: 'caller',
			withContext: true,
		});
		expect(sentOptions().sourceLogs).toHaveLength(1);
		complete({ text: 'ok' });
		await pending;
	});

	it('passes the chain the CLI admitted the ask at on to the consult', async () => {
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'q',
			fromSessionId: 'caller',
			consultChain: { chainId: 'chain-a', depth: 2 },
		});
		expect(sentOptions().consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
		complete({ text: 'a' });
		await pending;
	});

	it('sends no chain for an ask that carries none', async () => {
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'q',
			fromSessionId: 'caller',
		});
		expect(sentOptions()).not.toHaveProperty('consultChain');
		complete({ text: 'a' });
		await pending;
	});

	it('forwards the ASKING tab transcript, not whichever tab the user has open', async () => {
		const caller = createMockSession({ id: 'caller', name: '🥋 Kensho' });
		caller.aiTabs = [
			{
				id: 'asking-tab',
				name: 'Work',
				state: 'busy',
				logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'the real thread' }],
			},
			{
				id: 'open-tab',
				name: 'Unrelated',
				logs: [{ id: 'l2', timestamp: 2, source: 'user', text: 'something else' }],
			},
		] as never;
		caller.activeTabId = 'open-tab';
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'target', name: 'PedTome' }), caller],
		} as never);

		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'and now?',
			fromSessionId: 'caller',
			fromTabId: 'asking-tab',
			withContext: true,
		});
		expect(sentOptions().sourceLogs.map((log: { id: string }) => log.id)).toEqual(['l1']);
		complete({ text: 'ok' });
		await pending;
	});

	it('keys the consult on the CALLING AGENT, not on whichever tab it had open', async () => {
		// One consult tab per (caller -> target) pairing is what lets a follow-up
		// `ask` resume the earlier exchange. Keying it on the caller's active tab
		// would start over every time the agent switched tabs.
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'q',
			fromSessionId: 'caller',
		});
		expect(sentOptions().sourceSessionId).toBe('caller');
		expect(sentOptions().sourceTabId).toBe(CROSS_AGENT_ASK_TAB_ID);
		// The caller's cwd rides along so the target may read the caller's project.
		expect(sentOptions().sourceCwd).toBe('/Users/me/kensho');
		complete({ text: 'a' });
		await pending;
	});

	it('falls back to a shared CLI origin when the caller does not name itself', async () => {
		const pending = runCrossAgentAsk({ targetSessionId: 'target', question: 'q' });
		expect(sentOptions().sourceSessionId).toBe(CROSS_AGENT_ASK_SESSION_ID);
		expect(sentOptions().sourceAgentName).toBe('CLI');
		expect(sentOptions().sourceCwd).toBeUndefined();
		complete({ text: 'a' });
		await pending;
	});

	it('uses the name, context, and hand-off an asker on another machine sends (Federation)', async () => {
		const transcript = [{ source: 'user', text: 'we drop events', timestamp: 1 }];
		const pending = runCrossAgentAsk({
			targetSessionId: 'target',
			question: 'q',
			fromAgentName: 'Laptop Agent',
			transcript,
			handoffAnswer: 'the plan',
		});
		expect(sentOptions().sourceSessionId).toBe(CROSS_AGENT_ASK_SESSION_ID);
		expect(sentOptions().sourceAgentName).toBe('Laptop Agent');
		expect(sentOptions().contextTranscript).toEqual(transcript);
		expect(sentOptions().handoffAnswer).toBe('the plan');
		complete({ text: 'a' });
		await pending;
	});

	it('gives each remote asker key its own consult thread, and an unreadable key the shared one', async () => {
		const sources: string[] = [];
		for (const askerKey of ['laptop/agent-a/tab-1', 'laptop/agent-a/tab-2', 'caller', undefined]) {
			sendCrossAgentRequest.mockClear();
			const pending = runCrossAgentAsk({
				targetSessionId: 'target',
				question: 'q',
				fromAgentName: 'Laptop Agent',
				...(askerKey ? { askerKey } : {}),
			});
			expect(sentOptions().sourceTabId).toBe(CROSS_AGENT_ASK_TAB_ID);
			sources.push(sentOptions().sourceSessionId);
			complete({ text: 'a' });
			await pending;
		}
		expect(sources).toEqual([
			'remote-asker:laptop/agent-a/tab-1',
			'remote-asker:laptop/agent-a/tab-2',
			// A bare agent id is not a key: it never reaches that agent's own consult tab.
			CROSS_AGENT_ASK_SESSION_ID,
			CROSS_AGENT_ASK_SESSION_ID,
		]);
	});

	it('returns the answer and the consult tab on success', async () => {
		const pending = runCrossAgentAsk({ targetSessionId: 'target', question: 'q' });
		complete({ text: 'Signed cookie, no session table.', targetTabId: 'consult-1' });
		await expect(pending).resolves.toEqual({
			success: true,
			answer: 'Signed cookie, no session table.',
			error: undefined,
			canceled: undefined,
			targetAgentName: '📜 Substrate PedTome',
			targetTabId: 'consult-1',
		});
	});

	it('keeps a partial answer alongside the failure reason', async () => {
		// A consult that said something before it died still said something; the
		// caller needs both halves to decide what to do next.
		const pending = runCrossAgentAsk({ targetSessionId: 'target', question: 'q' });
		complete({ text: 'Half an ans', error: 'agent timed out' });
		const result = await pending;
		expect(result.success).toBe(false);
		expect(result.answer).toBe('Half an ans');
		expect(result.error).toBe('agent timed out');
	});

	it('reports a stop as canceled rather than as a failure of the target', async () => {
		const pending = runCrossAgentAsk({ targetSessionId: 'target', question: 'q' });
		complete({ text: '', canceled: true });
		const result = await pending;
		expect(result.success).toBe(false);
		expect(result.canceled).toBe(true);
		expect(result.error).toBeUndefined();
	});

	describe('consult pill in the asking agent transcript', () => {
		const pillsIn = (tabId: string) =>
			useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'caller')!
				.aiTabs.find((t) => t.id === tabId)!
				.logs.filter((log) => log.delegation);

		beforeEach(() => {
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'target', name: '📜 Substrate PedTome', cwd: '/Users/me/sub' }),
					createMockSession({
						id: 'caller',
						name: '🥋 Kensho',
						cwd: '/Users/me/kensho',
						aiTabs: [
							createMockAITab({ id: 'asking-tab', state: 'busy', logs: [] }),
							createMockAITab({ id: 'other-tab', logs: [] }),
						],
						activeTabId: 'other-tab',
					}),
				],
			} as never);
		});

		it('shows a pending pill in the asking tab, then settles it with the consult tab', async () => {
			const pending = runCrossAgentAsk({
				targetSessionId: 'target',
				question: 'How does the gate work?',
				fromSessionId: 'caller',
				fromTabId: 'asking-tab',
			});

			expect(pillsIn('asking-tab')).toHaveLength(1);
			expect(pillsIn('asking-tab')[0].delegation).toMatchObject({
				kind: 'ask',
				toSessionId: 'target',
				status: 'pending',
				subject: 'How does the gate work?',
			});
			expect(pillsIn('other-tab')).toHaveLength(0);

			complete({ text: 'Signed cookie.', targetTabId: 'consult-1', targetToolType: 'codex' });
			await pending;

			expect(pillsIn('asking-tab')[0].delegation).toMatchObject({
				status: 'done',
				toTabId: 'consult-1',
				toToolType: 'codex',
			});
		});

		it('settles the pill as an error when no answer came back', async () => {
			const pending = runCrossAgentAsk({
				targetSessionId: 'target',
				question: 'q',
				fromSessionId: 'caller',
				fromTabId: 'asking-tab',
			});
			complete({ text: '', error: 'agent timed out' });
			await pending;

			expect(pillsIn('asking-tab')[0].delegation).toMatchObject({
				status: 'error',
				error: 'agent timed out',
			});
		});

		it('marks nothing for an unattributed caller', async () => {
			const pending = runCrossAgentAsk({ targetSessionId: 'target', question: 'q' });
			complete({ text: 'a' });
			await pending;

			expect(pillsIn('asking-tab')).toHaveLength(0);
			expect(pillsIn('other-tab')).toHaveLength(0);
		});
	});
});
