/**
 * Tests for src/renderer/services/crossAgentMentions.ts
 *
 * Cross-agent `@mentions`: resolving which agents a message pings, and firing
 * the consults. The split between the two is the point of this module - a
 * message sent while the agent is busy is queued, and its consult must not
 * reach the other agent until that message is actually dispatched.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendCrossAgentRequest = vi.fn();
vi.mock('../../../renderer/hooks/agent/useCrossAgentDispatch', () => ({
	sendCrossAgentRequest: (...args: unknown[]) => sendCrossAgentRequest(...args),
}));

import {
	planCrossAgentMentions,
	dispatchCrossAgentMentions,
	dispatchCrossAgentMentionsForMessage,
	previewMentionDispatch,
	queuedMentionFields,
	withMentionTurnNotes,
	NO_MENTION_DISPATCH,
	type CrossAgentMentionPlan,
} from '../../../renderer/services/crossAgentMentions';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { LogEntry, Session } from '../../../renderer/types';

const SOURCE_ID = 'session-source';
const SOURCE_TAB = 'tab-source';

function sourceSession(overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: SOURCE_ID,
		name: 'Frontend',
		aiTabs: [createMockAITab({ id: SOURCE_TAB })],
		activeTabId: SOURCE_TAB,
		...overrides,
	});
}

function targetSession(id: string, name: string, overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id,
		name,
		aiTabs: [createMockAITab({ id: `${id}-tab` })],
		...overrides,
	});
}

function seed(sessions: Session[]): void {
	useSessionStore.setState({ sessions, groups: [], activeSessionId: SOURCE_ID });
}

beforeEach(() => {
	vi.clearAllMocks();
	useSessionStore.setState({ sessions: [], groups: [], activeSessionId: '' });
});

describe('planCrossAgentMentions', () => {
	it('returns null when the message mentions no other agent', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);

		expect(planCrossAgentMentions('just do the thing', SOURCE_ID)).toBeNull();
		// An email address is not a mention, and a file path is a file reference.
		expect(planCrossAgentMentions('mail ops@example.com', SOURCE_ID)).toBeNull();
		expect(planCrossAgentMentions('@src/app.ts what does this do?', SOURCE_ID)).toBeNull();
	});

	it('resolves a mentioned agent and does not send anything', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);

		const plan = planCrossAgentMentions('does this look right to @Backend?', SOURCE_ID);

		expect(plan?.targetSessionIds).toEqual(['session-backend']);
		// Planning is pure resolution - the consult fires separately, when the
		// message it belongs to is actually dispatched.
		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
	});

	it('suppresses the local send only when the message LEADS with the mention', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);

		// Addressed at the mentioned agent: the source agent stays quiet.
		expect(planCrossAgentMentions('@Backend does this look right?', SOURCE_ID)?.suppressLocal).toBe(
			true
		);
		// Mid-sentence: the user wants both perspectives.
		expect(
			planCrossAgentMentions('does this look right to @Backend?', SOURCE_ID)?.suppressLocal
		).toBe(false);
	});

	it('routes by the wording around a mid-message mention', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);
		const route = (message: string) => planCrossAgentMentions(message, SOURCE_ID);

		expect(route('@Backend does this look right?')).toMatchObject({
			routing: 'only',
			suppressLocal: true,
		});
		expect(route('does this look right to @Backend?')).toMatchObject({
			routing: 'parallel',
			suppressLocal: false,
		});
		// The source agent answers only once the consult is in, so nothing spawns
		// at dispatch: the deferred consult hold is what starts its turn.
		expect(route('check with @Backend first, then fix it')).toMatchObject({
			routing: 'consult-first',
			suppressLocal: true,
		});
		expect(route('fix it, then send the results to @Backend')).toMatchObject({
			routing: 'handoff',
			suppressLocal: false,
		});
	});

	it('lets an explicit routing override the wording, and remembers both', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);

		const plan = planCrossAgentMentions(
			'does this look right to @Backend?',
			SOURCE_ID,
			'consult-first'
		);

		expect(plan).toMatchObject({
			routing: 'consult-first',
			inferredRouting: 'parallel',
			routingSource: 'explicit',
			// The override decides suppressLocal too: the source agent waits.
			suppressLocal: true,
		});
		// A leading mention can be opened back up to this agent.
		expect(
			planCrossAgentMentions('@Backend does this look right?', SOURCE_ID, 'parallel')
		).toMatchObject({ routing: 'parallel', inferredRouting: 'only', suppressLocal: false });
		// No override: the wording decides, and says so.
		expect(
			planCrossAgentMentions('does this look right to @Backend?', SOURCE_ID, null)
		).toMatchObject({ routing: 'parallel', routingSource: 'wording' });
	});

	it('never resolves the mentioning agent itself', () => {
		// Self-mention guard: consulting yourself would spawn a second process on
		// the same agent and answer its own question.
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);

		expect(planCrossAgentMentions('@Frontend fix it', SOURCE_ID)).toBeNull();
	});
});

describe('dispatchCrossAgentMentions', () => {
	it('consults every resolved target once, with the source tab transcript', () => {
		const logs: LogEntry[] = [{ id: 'l1', timestamp: 1, source: 'user', text: 'earlier question' }];
		const source = sourceSession({ aiTabs: [createMockAITab({ id: SOURCE_TAB, logs })] });
		seed([
			source,
			targetSession('session-backend', 'Backend'),
			targetSession('session-api', 'API'),
		]);

		const plan = planCrossAgentMentions('ask @Backend and @API about this', SOURCE_ID)!;
		dispatchCrossAgentMentions(plan, 'ask @Backend and @API about this', source, SOURCE_TAB);

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(2);
		expect(sendCrossAgentRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				sourceSessionId: SOURCE_ID,
				sourceAgentName: 'Frontend',
				sourceTabId: SOURCE_TAB,
				targetSessionId: 'session-backend',
				userPrompt: 'ask @Backend and @API about this',
				sourceLogs: logs,
				sourceCwd: source.cwd,
			})
		);
		expect(sendCrossAgentRequest).toHaveBeenCalledWith(
			expect.objectContaining({ targetSessionId: 'session-api' })
		);
	});

	it('forwards the transcript as it stands at dispatch, not at plan time', () => {
		// A queued message can sit for minutes. The consulted agent should see the
		// conversation as it is when it is pulled in, including whatever the source
		// agent said in the meantime.
		const source = sourceSession();
		seed([source, targetSession('session-backend', 'Backend')]);
		const plan = planCrossAgentMentions('later, ask @Backend', SOURCE_ID)!;

		const laterLogs: LogEntry[] = [
			{ id: 'l1', timestamp: 1, source: 'user', text: 'q' },
			{ id: 'l2', timestamp: 2, source: 'ai', text: 'answer that arrived while queued' },
		];
		const sourceAtDispatch = sourceSession({
			aiTabs: [createMockAITab({ id: SOURCE_TAB, logs: laterLogs })],
		});

		dispatchCrossAgentMentions(plan, 'later, ask @Backend', sourceAtDispatch, SOURCE_TAB);

		expect(sendCrossAgentRequest).toHaveBeenCalledWith(
			expect.objectContaining({ sourceLogs: laterLogs })
		);
	});
});

describe('dispatchCrossAgentMentions consult hold', () => {
	const queueOf = () =>
		useSessionStore.getState().sessions.find((s) => s.id === SOURCE_ID)?.executionQueue ?? [];

	it('holds the source turn open when the source agent answers too', () => {
		// A mid-message mention: both agents answer, and this one must not finish
		// before the consulted agent replies.
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const plan = planCrossAgentMentions('work with @Backend on this', SOURCE_ID)!;

		const { consultTargets: targets, handoffTargets } = dispatchCrossAgentMentions(
			plan,
			'work with @Backend on this',
			source,
			SOURCE_TAB
		);

		expect(targets).toEqual([{ targetSessionId: 'session-backend', targetAgentName: 'Backend' }]);
		expect(handoffTargets).toEqual([]);
		const [hold] = queueOf();
		expect(hold.tabId).toBe(SOURCE_TAB);
		expect(hold.awaitingConsult?.pending).toEqual(targets);
		expect(hold.awaitingConsult?.deferred).toBeUndefined();
	});

	it('holds nothing for a leading mention, where the source agent does not answer', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const plan = planCrossAgentMentions('@Backend look at this', SOURCE_ID)!;

		expect(dispatchCrossAgentMentions(plan, '@Backend look at this', source, SOURCE_TAB)).toEqual(
			NO_MENTION_DISPATCH
		);
		expect(queueOf()).toEqual([]);
	});

	it('parks the message itself on a deferred hold when the consult runs FIRST', () => {
		// "check with @Backend first": the source agent must not start until the
		// reply is in, so nothing is returned for the local turn (there is none)
		// and the hold carries the unanswered message and its images.
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const message = 'check with @Backend first, then write the migration';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		expect(
			dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB, ['data:image/png;base64,AA'])
		).toEqual(NO_MENTION_DISPATCH);

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(1);
		const [hold] = queueOf();
		expect(hold.awaitingConsult?.pending).toEqual([
			{ targetSessionId: 'session-backend', targetAgentName: 'Backend' },
		]);
		expect(hold.awaitingConsult?.deferred).toEqual({
			message,
			images: ['data:image/png;base64,AA'],
		});
	});
});

describe('dispatchCrossAgentMentions hand-off', () => {
	const tabOf = () =>
		useSessionStore
			.getState()
			.sessions.find((s) => s.id === SOURCE_ID)
			?.aiTabs.find((t) => t.id === SOURCE_TAB);

	it('consults nobody yet and arms the hand-off on the source tab', () => {
		// "feed whatever we learn over to @Kensho": the target gets this turn's
		// answer when it ends, so pinging it now would hand it an empty question.
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-kensho', 'Kensho')]);
		const message = 'research MNQ trading and feed whatever we learn over to @Kensho';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		const result = dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB);

		const kensho = { targetSessionId: 'session-kensho', targetAgentName: 'Kensho' };
		expect(result).toEqual({ consultTargets: [], handoffTargets: [kensho] });
		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
		expect(tabOf()?.pendingMentionHandoff).toEqual({ targets: [kensho], message });
		// No hold: the source turn runs freely and nothing waits on a reply.
		expect(
			useSessionStore.getState().sessions.find((s) => s.id === SOURCE_ID)?.executionQueue
		).toEqual([]);
	});
});

describe('previewMentionDispatch / withMentionTurnNotes', () => {
	it('previews what each routing tells the local turn, without side effects', () => {
		seed([sourceSession({ executionQueue: [] }), targetSession('session-backend', 'Backend')]);
		const backend = { targetSessionId: 'session-backend', targetAgentName: 'Backend' };
		const plan = (routing: CrossAgentMentionPlan['routing']): CrossAgentMentionPlan => ({
			targetSessionIds: ['session-backend'],
			routing,
			suppressLocal: routing === 'only' || routing === 'consult-first',
		});

		expect(previewMentionDispatch(plan('parallel'))).toEqual({
			consultTargets: [backend],
			handoffTargets: [],
		});
		expect(previewMentionDispatch(plan('handoff'))).toEqual({
			consultTargets: [],
			handoffTargets: [backend],
		});
		expect(previewMentionDispatch(plan('consult-first'))).toEqual(NO_MENTION_DISPATCH);
		expect(previewMentionDispatch(plan('only'))).toEqual(NO_MENTION_DISPATCH);
		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
	});

	it('leaves the prompt alone when there is nothing to tell the turn', () => {
		expect(withMentionTurnNotes('do it', undefined)).toBe('do it');
		expect(withMentionTurnNotes('do it', NO_MENTION_DISPATCH)).toBe('do it');
	});
});

describe('queuedMentionFields', () => {
	it('stamps the deferred consult, and the routing only when the user picked it', () => {
		seed([sourceSession(), targetSession('session-backend', 'Backend')]);
		const message = 'does this look right to @Backend?';

		expect(queuedMentionFields(null)).toEqual({});
		expect(queuedMentionFields(planCrossAgentMentions(message, SOURCE_ID))).toEqual({
			crossAgentMention: true,
		});
		expect(queuedMentionFields(planCrossAgentMentions(message, SOURCE_ID, 'handoff'))).toEqual({
			crossAgentMention: true,
			mentionRouting: 'handoff',
		});
	});
});

describe('dispatchCrossAgentMentionsForMessage', () => {
	it('re-resolves at dispatch time, so a deleted agent drops out', () => {
		// The queue drain holds only the raw text. An agent the user deleted while
		// the message waited must not be consulted by a stale id.
		const source = sourceSession();
		seed([source, targetSession('session-backend', 'Backend')]);
		useSessionStore.setState({ sessions: [source] }); // Backend is gone.

		dispatchCrossAgentMentionsForMessage('ask @Backend to review', source, SOURCE_TAB);

		expect(sendCrossAgentRequest).not.toHaveBeenCalled();
	});

	it("honors a queued item's picked routing over its wording", () => {
		// "then send the results to" is a hand-off by wording, so without the
		// override nobody would be consulted at dispatch.
		const source = sourceSession();
		seed([source, targetSession('session-backend', 'Backend')]);

		const dispatch = dispatchCrossAgentMentionsForMessage(
			'fix it, then send the results to @Backend',
			source,
			SOURCE_TAB,
			undefined,
			{ routingOverride: 'parallel' }
		);

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(1);
		expect(dispatch.consultTargets).toHaveLength(1);
		expect(dispatch.handoffTargets).toEqual([]);
	});

	it('consults an agent that still resolves', () => {
		const source = sourceSession();
		seed([source, targetSession('session-backend', 'Backend')]);

		dispatchCrossAgentMentionsForMessage('ask @Backend to review', source, SOURCE_TAB);

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(1);
		expect(sendCrossAgentRequest).toHaveBeenCalledWith(
			expect.objectContaining({
				targetSessionId: 'session-backend',
				userPrompt: 'ask @Backend to review',
			})
		);
	});

	it('resolves from planText but sends the whole message', () => {
		// The drain hands in the message with its Design Mode chip blocks removed:
		// a picked page that says @Other must not consult Other.
		const source = sourceSession();
		seed([
			source,
			targetSession('session-backend', 'Backend'),
			targetSession('session-other', 'Other'),
		]);
		const message = '<a>ping @Other</a>\n\nask @Backend to review';

		dispatchCrossAgentMentionsForMessage(message, source, SOURCE_TAB, undefined, {
			planText: 'ask @Backend to review',
		});

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(1);
		expect(sendCrossAgentRequest).toHaveBeenCalledWith(
			expect.objectContaining({ targetSessionId: 'session-backend', userPrompt: message })
		);
	});
});

// A message another agent sent with `maestro-cli dispatch` arrives in a consult
// chain. Its mentions are that agent's consults, so the chain has to reach
// everything the mention sets off, or the budget loses track of the tree there.
describe('dispatchCrossAgentMentions consult chain', () => {
	const chain = { chainId: 'chain-a', depth: 1 };
	const sourceOf = () => useSessionStore.getState().sessions.find((s) => s.id === SOURCE_ID);

	it('sends the turn chain with every consult of a dispatched message', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([
			source,
			targetSession('session-backend', 'Backend'),
			targetSession('session-api', 'API'),
		]);
		const message = '@Backend and @API look at this';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB, undefined, {
			consultChain: chain,
		});

		expect(sendCrossAgentRequest).toHaveBeenCalledTimes(2);
		for (const [options] of sendCrossAgentRequest.mock.calls) {
			// The SOURCE turn's place, unchanged: main spends and moves one hop down.
			expect(options.sourceConsultChain).toEqual(chain);
			// Never as an admitted chain, which main would not charge.
			expect(options).not.toHaveProperty('consultChain');
		}
	});

	it('sends no chain with a mention the user typed', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const plan = planCrossAgentMentions('@Backend look at this', SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, '@Backend look at this', source, SOURCE_TAB);

		expect(sendCrossAgentRequest.mock.calls[0][0]).not.toHaveProperty('sourceConsultChain');
		expect(sendCrossAgentRequest.mock.calls[0][0]).not.toHaveProperty('consultChain');
	});

	it('keeps the turn a parallel hold releases into in the chain', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const message = 'work with @Backend on this';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB, undefined, {
			consultChain: chain,
		});

		expect(sourceOf()?.executionQueue?.[0].consultChain).toEqual(chain);
	});

	it('keeps the turn a consult-first hold releases into in the chain', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const message = 'check with @Backend first, then write the migration';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB, undefined, {
			consultChain: chain,
		});

		const [hold] = sourceOf()?.executionQueue ?? [];
		expect(hold.consultChain).toEqual(chain);
		expect(hold.awaitingConsult?.deferred).toEqual({ message });
	});

	it('puts no chain on the hold of a message the user typed', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-backend', 'Backend')]);
		const plan = planCrossAgentMentions('work with @Backend on this', SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, 'work with @Backend on this', source, SOURCE_TAB);

		expect(sourceOf()?.executionQueue?.[0]).not.toHaveProperty('consultChain');
	});

	it('arms a hand-off with the chain, to spend when the answer goes out', () => {
		const source = sourceSession({ executionQueue: [] });
		seed([source, targetSession('session-kensho', 'Kensho')]);
		const message = 'research MNQ trading and feed whatever we learn over to @Kensho';
		const plan = planCrossAgentMentions(message, SOURCE_ID)!;

		dispatchCrossAgentMentions(plan, message, source, SOURCE_TAB, undefined, {
			consultChain: chain,
		});

		const handoff = sourceOf()?.aiTabs.find((t) => t.id === SOURCE_TAB)?.pendingMentionHandoff;
		expect(handoff?.sourceConsultChain).toEqual(chain);
	});

	it('passes the chain of a queued item through the plan-and-dispatch step', () => {
		const source = sourceSession();
		seed([source, targetSession('session-backend', 'Backend')]);

		dispatchCrossAgentMentionsForMessage('@Backend review this', source, SOURCE_TAB, undefined, {
			consultChain: chain,
		});

		expect(sendCrossAgentRequest.mock.calls[0][0].sourceConsultChain).toEqual(chain);
	});
});
