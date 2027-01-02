/**
 * Tests for src/renderer/services/crossAgentConsultHold.ts
 *
 * A turn that @mentions another agent mid-message must not finish before the
 * consult replies. The local turn runs in parallel carrying a pending note, and
 * a hold item at the head of the queue waits for every reply, then turns into
 * the continuation that hands the replies to the agent verbatim.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
	CONSULT_INTERRUPTED_BY_RESTART,
	buildConsultFirstContext,
	buildConsultHoldItem,
	buildConsultPendingNote,
	buildConsultReplyContext,
	consultHoldReleasedText,
	formatConsultedAgentNames,
	formatConsultReplies,
	holdTurnForConsults,
	interruptConsultHolds,
	loadCrossAgentConsultPrompts,
	resolveConsultTargets,
	settleConsultHold,
	settleConsultInQueue,
	withConsultPendingNote,
	withHandoffPendingNote,
} from '../../../renderer/services/crossAgentConsultHold';
import { applyQueuedItemDispatchFailure } from '../../../renderer/utils/executionQueue';
import { codifyQueuedTurnSettings } from '../../../renderer/utils/providerTabSessions';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { ConsultHoldTarget, QueuedItem, Session } from '../../../renderer/types';

const SOURCE_ID = 'session-source';
const SOURCE_TAB = 'tab-source';
const BACKEND: ConsultHoldTarget = {
	targetSessionId: 'session-backend',
	targetAgentName: 'Backend',
};
const API: ConsultHoldTarget = { targetSessionId: 'session-api', targetAgentName: 'API' };

const REPLY_TEMPLATE = 'REPLIES:\n\n{{CONSULT_REPLIES}}\n\nFinish.';

function hold(targets: ConsultHoldTarget[], overrides: Partial<QueuedItem> = {}): QueuedItem {
	return {
		id: 'hold-1',
		timestamp: 5,
		tabId: SOURCE_TAB,
		type: 'message',
		text: 'Waiting',
		awaitingConsult: { pending: [...targets], replies: [] },
		...overrides,
	};
}

function sourceSession(overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: SOURCE_ID,
		name: 'Frontend',
		aiTabs: [createMockAITab({ id: SOURCE_TAB })],
		activeTabId: SOURCE_TAB,
		executionQueue: [],
		...overrides,
	});
}

function queueOf(sessionId = SOURCE_ID): QueuedItem[] {
	return useSessionStore.getState().sessions.find((s) => s.id === sessionId)?.executionQueue ?? [];
}

function stubPrompts(content: Record<string, string>): void {
	const w = window as unknown as { maestro: Record<string, unknown> };
	w.maestro = {
		...w.maestro,
		prompts: {
			get: async (id: string) => ({ success: true, content: content[id] }),
		},
	};
}

beforeEach(() => {
	useSessionStore.setState({ sessions: [], groups: [], activeSessionId: '' });
});

describe('formatConsultedAgentNames', () => {
	it('joins names the way a sentence would', () => {
		expect(formatConsultedAgentNames(['Backend'])).toBe('Backend');
		expect(formatConsultedAgentNames(['Backend', 'API'])).toBe('Backend and API');
		expect(formatConsultedAgentNames(['A', 'B', 'C'])).toBe('A, B and C');
		expect(formatConsultedAgentNames([])).toBe('another agent');
	});
});

describe('pending note', () => {
	it('fills every consulted-agent placeholder', () => {
		expect(buildConsultPendingNote('{{CONSULTED_AGENTS}} / {{CONSULTED_AGENTS}}', ['A', 'B'])).toBe(
			'A and B / A and B'
		);
	});

	it('is appended to the prompt once the template has loaded', async () => {
		stubPrompts({
			'cross-agent-consult-pending': 'Consulting {{CONSULTED_AGENTS}}.',
			'cross-agent-consult-reply': REPLY_TEMPLATE,
		});
		await loadCrossAgentConsultPrompts(true);

		expect(withConsultPendingNote('do the thing', [BACKEND])).toBe(
			'do the thing\n\n---\n\nConsulting Backend.'
		);
	});

	it('leaves the prompt alone when nothing is being consulted', async () => {
		stubPrompts({
			'cross-agent-consult-pending': 'Consulting {{CONSULTED_AGENTS}}.',
			'cross-agent-consult-reply': REPLY_TEMPLATE,
		});
		await loadCrossAgentConsultPrompts(true);

		expect(withConsultPendingNote('do the thing', [])).toBe('do the thing');
	});
});

describe('reply formatting', () => {
	it('labels each reply with who said it, verbatim', () => {
		const body = formatConsultReplies([
			{ ...BACKEND, text: 'Use a queue.' },
			{ ...API, text: 'partial', error: 'timed out' },
		]);
		expect(body).toContain('### Reply from Backend\n\nUse a queue.');
		// A failed consult says why, and keeps whatever it managed to say.
		expect(body).toContain('### API could not respond\n\ntimed out');
		expect(body).toContain('partial');
	});

	it('wraps the replies in the reply template', () => {
		expect(buildConsultReplyContext(REPLY_TEMPLATE, [{ ...BACKEND, text: 'ok' }])).toBe(
			'REPLIES:\n\n### Reply from Backend\n\nok\n\nFinish.'
		);
	});

	it('names who answered and who could not in the visible continuation', () => {
		expect(consultHoldReleasedText([{ ...BACKEND, text: 'ok' }])).toBe(
			'Backend replied. Finish your answer with what came back.'
		);
		expect(
			consultHoldReleasedText([
				{ ...BACKEND, text: 'ok' },
				{ ...API, text: '', error: 'gone' },
			])
		).toBe('Backend replied. API could not respond. Finish your answer with what came back.');
	});
});

describe('settleConsultInQueue', () => {
	const settle = (queue: QueuedItem[], targetSessionId: string, extra = {}) =>
		settleConsultInQueue(
			queue,
			{
				sourceSessionId: SOURCE_ID,
				sourceTabId: SOURCE_TAB,
				targetSessionId,
				text: 'answer',
				...extra,
			},
			REPLY_TEMPLATE
		);

	it('keeps holding while another consult is still pending', () => {
		const next = settle([hold([BACKEND, API])], BACKEND.targetSessionId);

		expect(next[0].awaitingConsult?.pending).toEqual([API]);
		expect(next[0].awaitingConsult?.replies).toEqual([{ ...BACKEND, text: 'answer' }]);
		expect(next[0].agentContext).toBeUndefined();
	});

	it('releases into a runnable continuation once the last reply lands', () => {
		const next = settle(
			settle([hold([BACKEND, API])], BACKEND.targetSessionId),
			API.targetSessionId
		);

		expect(next[0].awaitingConsult).toBeUndefined();
		expect(next[0].text).toBe('Backend and API replied. Finish your answer with what came back.');
		expect(next[0].agentContext).toContain('### Reply from Backend\n\nanswer');
		expect(next[0].agentContext).toContain('### Reply from API\n\nanswer');
		// Keeps its place: the release does not re-stamp the item.
		expect(next[0].timestamp).toBe(5);
	});

	it('records a failed consult as a reply, so the agent can still finish', () => {
		const next = settle([hold([BACKEND])], BACKEND.targetSessionId, {
			text: '',
			error: 'not found',
		});

		expect(next[0].awaitingConsult).toBeUndefined();
		expect(next[0].agentContext).toContain('Backend could not respond');
	});

	it('removes the hold when the user stopped the consult', () => {
		const other: QueuedItem = { id: 'q2', timestamp: 6, tabId: SOURCE_TAB, type: 'message' };
		const next = settle([hold([BACKEND]), other], BACKEND.targetSessionId, { canceled: true });

		expect(next).toEqual([other]);
	});

	it('is a no-op for a consult nothing is holding for', () => {
		const queue = [hold([BACKEND])];
		// Different tab (a `maestro-cli ask`, a different conversation).
		expect(
			settleConsultInQueue(
				queue,
				{
					sourceSessionId: SOURCE_ID,
					sourceTabId: 'other-tab',
					targetSessionId: BACKEND.targetSessionId,
					text: '',
				},
				REPLY_TEMPLATE
			)
		).toBe(queue);
		// Same target settling twice.
		const released = settle(queue, BACKEND.targetSessionId);
		expect(settle(released, BACKEND.targetSessionId)).toBe(released);
	});
});

describe('consult-first hold', () => {
	const FIRST_TEMPLATE =
		'Heard from {{CONSULTED_AGENTS}}:\n\n{{CONSULT_REPLIES}}\n\nAnswer:\n\n{{USER_MESSAGE}}';
	const deferredHold = (targets: ConsultHoldTarget[]) =>
		hold(targets, {
			awaitingConsult: {
				pending: [...targets],
				replies: [],
				deferred: { message: 'check with @Backend first', images: ['img-1'] },
			},
		});
	const settleFirst = (queue: QueuedItem[], targetSessionId: string) =>
		settleConsultInQueue(
			queue,
			{
				sourceSessionId: SOURCE_ID,
				sourceTabId: SOURCE_TAB,
				targetSessionId,
				text: 'answer',
			},
			REPLY_TEMPLATE,
			FIRST_TEMPLATE
		);

	it('keeps the deferred message while other consults are pending', () => {
		const [next] = settleFirst([deferredHold([BACKEND, API])], BACKEND.targetSessionId);

		expect(next.awaitingConsult?.pending).toEqual([API]);
		expect(next.awaitingConsult?.deferred?.message).toBe('check with @Backend first');
	});

	it('releases into the turn that ANSWERS the message, carrying its images', () => {
		// The source agent never saw the message: the released hold has to hand it
		// over along with the replies, not ask it to "finish" an answer it never began.
		const [next] = settleFirst([deferredHold([BACKEND])], BACKEND.targetSessionId);

		expect(next.awaitingConsult).toBeUndefined();
		expect(next.text).toBe('Backend replied. Answer the message with what came back.');
		expect(next.agentContext).toBe(
			'Heard from Backend:\n\n### Reply from Backend\n\nanswer\n\nAnswer:\n\ncheck with @Backend first'
		);
		expect(next.images).toEqual(['img-1']);
	});

	it('still hands over the message when the template has not loaded', () => {
		expect(buildConsultFirstContext('', [{ ...BACKEND, text: 'hi' }], 'the question')).toBe(
			'### Reply from Backend\n\nhi\n\nthe question'
		);
	});

	it('reads as waiting to ANSWER, not to finish, while it waits', () => {
		const session = sourceSession();
		const item = buildConsultHoldItem({
			session,
			tab: session.aiTabs[0],
			targets: [BACKEND],
			deferred: { message: 'm' },
		});

		expect(item.text).toBe('Waiting for Backend to reply before answering.');
		expect(consultHoldReleasedText([{ ...BACKEND, text: 'x' }], true)).toBe(
			'Backend replied. Answer the message with what came back.'
		);
	});

	// Parity R48: settings are codified at send. A queued message's own settings win over the
	// tab's, and the turn the hold releases into keeps them.
	it("runs on the queued message's settings, not the tab's, through the release (R48)", () => {
		const session = sourceSession();
		const tab = { ...session.aiTabs[0], readOnlyMode: false, customModel: 'tab-model' };
		const hold = buildConsultHoldItem({
			session,
			tab,
			targets: [BACKEND],
			deferred: { message: 'm' },
			settings: {
				readOnlyMode: true,
				turnSettings: { model: 'queued-model', effort: 'high' },
				turnSaveToHistory: false,
			},
		});
		expect(hold).toMatchObject({
			readOnlyMode: true,
			turnSettings: { model: 'queued-model', effort: 'high' },
			turnSaveToHistory: false,
		});
		const [released] = settleConsultInQueue(
			[hold],
			{
				sourceSessionId: session.id,
				sourceTabId: tab.id,
				targetSessionId: BACKEND.targetSessionId,
				text: 'x',
			},
			'{{CONSULT_REPLIES}}'
		);
		expect(released).toMatchObject({
			readOnlyMode: true,
			turnSettings: { model: 'queued-model', effort: 'high' },
			turnSaveToHistory: false,
		});
		// Queued on a provider the agent was translated off since: its model is not this provider's,
		// so the tab's settings decide, as the drain's own codification does (CodeRabbit on #2171).
		const translated = sourceSession({
			toolType: 'claude-code',
			providerTranslationQueuedOrigins: { q1: 'codex' },
		});
		expect(
			buildConsultHoldItem({
				session: translated,
				tab,
				targets: [BACKEND],
				settings: { id: 'q1', readOnlyMode: true, turnSettings: { model: 'gpt-5' } },
			})
		).toMatchObject({ readOnlyMode: true, turnSettings: { model: 'tab-model' } });
		// No queued settings (a message sent at once): the tab's, as before.
		expect(buildConsultHoldItem({ session, tab, targets: [BACKEND] })).toMatchObject({
			readOnlyMode: false,
			turnSettings: { model: 'tab-model' },
		});
	});
});

// A turn another agent's `maestro-cli dispatch` started is in that agent's
// consult chain. The hold releases into a NEW spawn, which would root a fresh
// chain (and a fresh budget) if the hold did not carry the turn's place.
describe('consult chain on a hold', () => {
	const chain = { chainId: 'chain-a', depth: 1 };
	const heldItem = (deferred?: { message: string }) => {
		const session = sourceSession();
		return buildConsultHoldItem({
			session,
			tab: session.aiTabs[0],
			targets: [BACKEND],
			deferred,
			consultChain: chain,
		});
	};
	const release = (item: QueuedItem) =>
		settleConsultInQueue(
			[item],
			{
				sourceSessionId: SOURCE_ID,
				sourceTabId: SOURCE_TAB,
				targetSessionId: BACKEND.targetSessionId,
				text: 'answer',
			},
			REPLY_TEMPLATE
		)[0];

	it('carries the held turn chain, and keeps it when the hold releases', () => {
		const item = heldItem();

		expect(item.consultChain).toEqual(chain);
		const released = release(item);
		expect(released.awaitingConsult).toBeUndefined();
		expect(released.consultChain).toEqual(chain);
	});

	it('keeps it on the turn a consult-first hold releases into', () => {
		expect(release(heldItem({ message: 'check with @Backend first' })).consultChain).toEqual(chain);
	});

	it('carries none for a turn the user started', () => {
		const session = sourceSession();
		const item = buildConsultHoldItem({ session, tab: session.aiTabs[0], targets: [BACKEND] });

		expect(item).not.toHaveProperty('consultChain');
	});
});

describe('hand-off note', () => {
	it('is appended once the template has loaded, naming every target', async () => {
		stubPrompts({ 'cross-agent-handoff-pending': 'Forwarding to {{HANDOFF_AGENTS}}.' });
		await loadCrossAgentConsultPrompts(true);

		expect(withHandoffPendingNote('do it', [BACKEND, API])).toBe(
			'do it\n\n---\n\nForwarding to Backend and API.'
		);
		expect(withHandoffPendingNote('do it', [])).toBe('do it');
	});
});

describe('interruptConsultHolds', () => {
	it('releases every pending consult as interrupted', () => {
		const queue = [hold([BACKEND, API])];
		const next = interruptConsultHolds(queue, REPLY_TEMPLATE);

		expect(next[0].awaitingConsult).toBeUndefined();
		expect(next[0].agentContext).toContain(CONSULT_INTERRUPTED_BY_RESTART);
	});

	it('returns the same queue when nothing is held', () => {
		const queue: QueuedItem[] = [{ id: 'q', timestamp: 0, tabId: SOURCE_TAB, type: 'message' }];
		expect(interruptConsultHolds(queue, REPLY_TEMPLATE)).toBe(queue);
	});
});

describe('store-bound hold', () => {
	it('resolves target names from the store, keeping unknown agents', () => {
		useSessionStore.setState({
			sessions: [sourceSession(), createMockSession({ id: 'session-backend', name: 'Backend' })],
		});

		expect(resolveConsultTargets(['session-backend', 'session-gone'])).toEqual([
			BACKEND,
			{ targetSessionId: 'session-gone', targetAgentName: 'another agent' },
		]);
	});

	it('puts the hold at the head of the queue, ahead of anything queued later', () => {
		const later: QueuedItem = { id: 'later', timestamp: 9, tabId: SOURCE_TAB, type: 'message' };
		useSessionStore.setState({ sessions: [sourceSession({ executionQueue: [later] })] });

		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND]);

		const queue = queueOf();
		expect(queue).toHaveLength(2);
		expect(queue[0].awaitingConsult?.pending).toEqual([BACKEND]);
		expect(queue[0].tabId).toBe(SOURCE_TAB);
		expect(queue[1]).toBe(later);
	});

	it('puts the deferred message and the consult chain on the hold', () => {
		useSessionStore.setState({ sessions: [sourceSession()] });

		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND], {
			deferred: { message: 'check with @Backend first' },
			consultChain: { chainId: 'chain-a', depth: 1 },
		});

		const [held] = queueOf();
		expect(held.awaitingConsult?.deferred).toEqual({ message: 'check with @Backend first' });
		expect(held.consultChain).toEqual({ chainId: 'chain-a', depth: 1 });
	});

	it('keeps the queue id of the message a consult-first hold parks', () => {
		useSessionStore.setState({ sessions: [sourceSession()] });
		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND], {
			deferred: { message: 'go' },
			settings: { id: 'item-1' },
		});
		expect(queueOf()[0]).toMatchObject({ id: 'item-1', awaitingConsult: { deferred: {} } });
	});

	it('resumes a translated message on the settings the hold took, not on later ones', () => {
		useSessionStore.setState({
			sessions: [
				sourceSession({
					toolType: 'claude-code',
					providerTranslationQueuedOrigins: { 'item-1': 'codex', other: 'codex' },
					aiTabs: [createMockAITab({ id: SOURCE_TAB, customModel: 'model-at-hold' })],
				}),
			],
		});
		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND], {
			deferred: { message: 'go' },
			settings: { id: 'item-1', turnSettings: { model: 'gpt-5' } },
		});

		const [session] = useSessionStore.getState().sessions;
		const laterTab = { ...session.aiTabs[0], customModel: 'model-later' };
		expect(codifyQueuedTurnSettings(queueOf()[0], laterTab, session).turnModel).toBe(
			'model-at-hold'
		);
		// Messages still queued from the old provider keep their mark.
		expect(session.providerTranslationQueuedOrigins).toEqual({ other: 'codex' });
	});

	it('keeps the question in the transcript when the resumed turn fails to start', () => {
		const base = sourceSession();
		const card = {
			id: 'card',
			timestamp: 1,
			source: 'user' as const,
			text: 'the question',
			queuedItemId: 'item-1',
		};
		useSessionStore.setState({
			sessions: [
				{
					...base,
					aiTabs: base.aiTabs.map((t) => (t.id === SOURCE_TAB ? { ...t, logs: [card] } : t)),
				},
			],
		});
		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND], {
			deferred: { message: 'the question' },
			settings: { id: 'item-1' },
		});

		// The resumed dispatch adds its own card under the same id, then throws.
		const [session] = useSessionStore.getState().sessions;
		const resumed = {
			...session,
			aiTabs: session.aiTabs.map((t) =>
				t.id === SOURCE_TAB
					? { ...t, logs: [...t.logs, { ...card, id: 'resumed', text: 'consult done' }] }
					: t
			),
		};
		const failed = applyQueuedItemDispatchFailure(resumed, queueOf()[0], { hold: false });
		const logs = failed.aiTabs.find((t) => t.id === SOURCE_TAB)!.logs;
		expect(logs.map((l) => l.text)).toEqual(['the question']);
	});

	it('does nothing without targets', () => {
		useSessionStore.setState({ sessions: [sourceSession()] });
		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, []);
		expect(queueOf()).toEqual([]);
	});

	it('settles the hold from a terminal chunk', () => {
		useSessionStore.setState({ sessions: [sourceSession()] });
		holdTurnForConsults(SOURCE_ID, SOURCE_TAB, [BACKEND]);

		settleConsultHold({
			sourceSessionId: SOURCE_ID,
			sourceTabId: SOURCE_TAB,
			targetSessionId: BACKEND.targetSessionId,
			text: 'here you go',
		});

		const [released] = queueOf();
		expect(released.awaitingConsult).toBeUndefined();
		expect(released.agentContext).toContain('here you go');
	});
});
