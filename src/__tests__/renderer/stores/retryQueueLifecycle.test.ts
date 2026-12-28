/**
 * Agent Resilience x message queue - full outage lifecycle.
 *
 * The unit tests around this cover the pieces (does the classifier fire, does
 * the helper return 'wait'). This file covers the CLAIM those pieces are
 * supposed to add up to, which is the thing a user actually cares about:
 *
 *   Queue three messages, hit a usage limit, walk away. When the quota resets,
 *   all three run, in the order you queued them, and none are lost.
 *
 * It drives the same call sequence `useAgentExitListener` performs on each
 * process exit - `clearRetryIfSettled` → `queueRetryHolds` → `chooseNextQueuedItem`
 * - against the real `retryStore`, so a regression in any one of them fails
 * here even if its own unit test still passes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	scheduleRetryForError,
	noteDispatch,
	clearRetryIfSettled,
	hasPendingRetry,
	isHeldByRecovery,
	cancelRecoveryForTab,
	getRetryEntry,
	getOutage,
	queueRetryHolds,
	useRetryStore,
} from '../../../renderer/stores/retryStore';
import {
	chooseNextQueuedItem,
	exitQueueHoldContext,
} from '../../../renderer/hooks/agent/internal/helpers/exitDequeue';
import { queueItemHeld } from '../../../renderer/utils/queueHolds';
import {
	RESET_TIME_BUFFER_MS,
	TOKEN_EXHAUSTION_POLL_BASE_MS,
} from '../../../shared/retryClassification';
import { getErrorPatterns, matchErrorPattern } from '../../../shared/agentErrorPatterns';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import { settleTabThinkingState } from '../../../renderer/utils/tabHelpers';
import { useAgentStore, type ProcessQueuedItemDeps } from '../../../renderer/stores/agentStore';
import { takeNextRunnableQueueItem } from '../../../renderer/utils/executionQueue';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { AgentError, QueuedItem, Session } from '../../../renderer/types';

const NOW = 1_700_000_000_000;
const SESSION = 's-queue';
const TAB = 'tab-1';

const deps = {} as unknown as ProcessQueuedItemDeps;

/** The Claude Code plan-limit notice, verbatim, with a parseable reset time. */
const LIMIT_NOTICE = "You've hit your session limit · resets 11:40am (America/Chicago)";

function quotaError(): AgentError {
	return {
		type: 'rate_limited',
		message: LIMIT_NOTICE,
		recoverable: true,
		timestamp: NOW,
		agentId: 'claude-code',
	} as AgentError;
}

function queuedItem(id: string, text: string): QueuedItem {
	return { id, timestamp: NOW, tabId: TAB, type: 'message', text };
}

/** Read the live session out of the store (the reducer mutates it as we go). */
function session(): Session {
	return useSessionStore.getState().sessions.find((s) => s.id === SESSION)!;
}

function setQueue(queue: QueuedItem[]): void {
	useSessionStore.setState({
		sessions: [{ ...session(), executionQueue: queue }],
	} as never);
}

let processQueuedItem: ReturnType<typeof vi.fn>;
/** Every prompt actually sent to the provider, in dispatch order. */
let dispatched: string[];

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	useRetryStore.setState({ retries: {}, outages: {} });
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: SESSION,
				aiTabs: [createMockAITab({ id: TAB })],
				activeTabId: TAB,
			}),
		],
	} as never);
	dispatched = [];
	processQueuedItem = vi.fn(async (_sessionId: string, item: QueuedItem) => {
		dispatched.push(item.text!);
		// Mirror the real dispatch path, which snapshots every send for replay.
		noteDispatch(_sessionId, item, deps);
		// And which reports that the dispatch actually went out.
		return true;
	});
	useAgentStore.setState({ processQueuedItem } as never);
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
});

/**
 * One turn of the loop the app runs per process exit, condensed to the three
 * calls that decide what happens next. Returns the item it dispatched, if any.
 */
function simulateExit(): QueuedItem | null {
	clearRetryIfSettled(SESSION, TAB);
	const holds = queueRetryHolds(SESSION);
	const decision = chooseNextQueuedItem(session(), TAB, holds);
	if (decision.action !== 'dequeue' || !decision.item) return null;
	const { item, remaining } = takeNextRunnableQueueItem(
		session().executionQueue,
		queueItemHeld(exitQueueHoldContext(session(), TAB, holds))
	);
	setQueue(remaining);
	void useAgentStore.getState().processQueuedItem(SESSION, item!, deps);
	return item;
}

describe('queued messages across a quota outage', () => {
	it('holds the queue, then drains it in order when the quota resets', async () => {
		// The user queues three follow-ups behind the turn that is running.
		const queue = [
			queuedItem('q1', 'first'),
			queuedItem('q2', 'second'),
			queuedItem('q3', 'third'),
		];
		setQueue(queue);

		// The running turn is dispatched and fails on the plan limit.
		void useAgentStore.getState().processQueuedItem(SESSION, queuedItem('q0', 'running'), deps);
		await vi.advanceTimersByTimeAsync(0);
		expect(scheduleRetryForError(SESSION, TAB, quotaError())).toBe(true);

		// The process exits. THE WHOLE POINT: the queue must not drain into the
		// wall. Before this fix each of q1..q3 dispatched, failed, and superseded
		// the previous retry - so only q3 survived and q0..q2 were lost.
		expect(simulateExit()).toBeNull();
		expect(dispatched).toEqual(['running']);
		// The failed turn is back at the head of the queue, ahead of the three
		// follow-ups. It is not merely "remembered somewhere" for the retry: it
		// holds its slot in the same list every dispatch path reads, so it cannot
		// be overtaken, and it survives a quit the way the others do.
		expect(session().executionQueue.map((i) => i.id)).toEqual(['q0', 'q1', 'q2', 'q3']);

		// The retry POLLS rather than sleeping to the parsed reset: the first probe
		// is quick, because the seconds right after a limit fires are when a stale
		// notice or an already-switched account is most likely.
		const entry = getRetryEntry(SESSION, TAB)!;
		expect(entry.strategy).toBe('token-exhaustion');
		expect(entry.nextRetryAt).toBe(NOW + TOKEN_EXHAUSTION_POLL_BASE_MS);
		// The entry names the parked copy, which is what lets the queue card label
		// it as the pending resend instead of a second send of the same text.
		expect(entry.heldItemId).toBe('q0');

		// Quota is back by the time that probe lands. It fires and replays the
		// ORIGINAL failed prompt.
		await vi.advanceTimersByTimeAsync(entry.nextRetryAt - NOW + 10);
		expect(dispatched).toEqual(['running', 'running']);
		expect(getRetryEntry(SESSION, TAB)?.status).toBe('in-flight');
		// Handed to the dispatcher, so its queue slot is released in the same
		// beat - the prompt exists in exactly one place at a time.
		expect(session().executionQueue.map((i) => i.id)).toEqual(['q1', 'q2', 'q3']);

		// That resend succeeds and exits, which releases the queue. Each
		// subsequent exit walks one more item, in the order they were queued.
		expect(simulateExit()?.id).toBe('q1');
		expect(simulateExit()?.id).toBe('q2');
		expect(simulateExit()?.id).toBe('q3');

		expect(dispatched).toEqual(['running', 'running', 'first', 'second', 'third']);
		expect(session().executionQueue).toHaveLength(0);
		// The outage is over and its card has frozen into a summary.
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
		expect(getOutage(entry.outageId)?.status).toBe('recovered');
	});

	it('keeps holding while the provider is still refusing', async () => {
		setQueue([queuedItem('q1', 'first')]);
		void useAgentStore.getState().processQueuedItem(SESSION, queuedItem('q0', 'running'), deps);
		await vi.advanceTimersByTimeAsync(0);
		scheduleRetryForError(SESSION, TAB, quotaError());

		const first = getRetryEntry(SESSION, TAB)!;
		const firstGeneration = session().executionQueue.find(
			(item) => item.id === 'q0'
		)?.dispatchRecoveryGeneration;
		expect(firstGeneration).toBe(1);
		await vi.advanceTimersByTimeAsync(first.nextRetryAt - NOW + 10);

		// The resend fails too. agent-error arrives BEFORE process-exit, so the
		// entry is back to 'scheduled' by the time the exit lands - and the queue
		// must stay held rather than reading the reschedule as a recovery.
		scheduleRetryForError(SESSION, TAB, quotaError());
		expect(getRetryEntry(SESSION, TAB)?.status).toBe('scheduled');

		expect(simulateExit()).toBeNull();
		// The failed turn went back to the head when the resend failed, so the
		// second attempt starts from the same place the first did.
		expect(session().executionQueue.map((i) => i.id)).toEqual(['q0', 'q1']);
		// Same outage continued, not a fresh one - the card keeps one running count.
		expect(getRetryEntry(SESSION, TAB)?.outageId).toBe(first.outageId);
		expect(getRetryEntry(SESSION, TAB)?.attempt).toBe(1);
		expect(getRetryEntry(SESSION, TAB)?.heldItemId).toBe('q0');
		expect(
			session().executionQueue.find((item) => item.id === 'q0')?.dispatchRecoveryGeneration
		).toBe(2);
	});
});

describe('an Antigravity quota outage, from the message agy prints', () => {
	const FIRST_NOTICE_AT = Date.UTC(2026, 11, 24, 6, 53, 24);
	const RESET_AT = Date.UTC(2026, 11, 24, 9, 44, 25);

	/** The error the app raises for agy's notice while `leftMs` of the wait remain. */
	function agyQuotaError(leftMs: number): AgentError {
		const seconds = Math.round(leftMs / 1000);
		const parts = [
			[Math.floor(seconds / 3600), 'h'],
			[Math.floor(seconds / 60) % 60, 'm'],
			[seconds % 60, 's'],
		] as const;
		const left = parts.flatMap(([value, unit]) => (value > 0 ? [`${value}${unit}`] : [])).join('');
		const match = matchErrorPattern(
			getErrorPatterns('antigravity'),
			`Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ${left}.`
		);
		return { ...match!, timestamp: Date.now(), agentId: 'antigravity' };
	}

	it('sends again just after the reset, survives another refusal there, then drains the queue', async () => {
		vi.setSystemTime(FIRST_NOTICE_AT);
		setQueue([queuedItem('q1', 'first'), queuedItem('q2', 'second')]);
		void useAgentStore.getState().processQueuedItem(SESSION, queuedItem('q0', 'running'), deps);
		await vi.advanceTimersByTimeAsync(0);

		const refuse = (leftMs: number): number => {
			expect(scheduleRetryForError(SESSION, TAB, agyQuotaError(leftMs))).toBe(true);
			updateSessionWith(SESSION, (s) => settleTabThinkingState(s, TAB));
			expect(simulateExit()).toBeNull();
			return getRetryEntry(SESSION, TAB)!.nextRetryAt;
		};
		const sendAt = async (time: number) => {
			const sent = dispatched.length;
			await vi.advanceTimersByTimeAsync(time - Date.now());
			expect(dispatched).toHaveLength(sent + 1);
		};

		// Every probe before the reset is refused with the time that is left.
		let next = refuse(RESET_AT - Date.now());
		while (next < RESET_AT) {
			await sendAt(next);
			next = refuse(RESET_AT - Date.now());
		}
		expect(next).toBe(RESET_AT + RESET_TIME_BUFFER_MS);

		// The send at the reset meets the same message, with four more minutes to go.
		await sendAt(next);
		const secondReset = Date.now() + (4 * 60 + 9) * 1000;
		next = refuse(secondReset - Date.now());
		expect(next).toBe(secondReset + RESET_TIME_BUFFER_MS);
		expect(session().executionQueue.map((i) => i.id)).toEqual(['q0', 'q1', 'q2']);
		expect(dispatched.every((text) => text === 'running')).toBe(true);

		// That one goes through, and its exits release the waiting messages in order.
		await sendAt(next);
		expect(getRetryEntry(SESSION, TAB)?.status).toBe('in-flight');
		expect(simulateExit()?.id).toBe('q1');
		expect(simulateExit()?.id).toBe('q2');
		expect(session().executionQueue).toHaveLength(0);
		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
	});
});

describe('how far a retry holds the queue (real retryStore)', () => {
	const OTHER = 'tab-2';

	/** Claude Code never reached its input prompt (maestro-p exit 4), as the parser reports it. */
	function readyTimeoutError(): AgentError {
		return {
			type: 'network_error',
			message: 'Claude Code did not finish starting up in time, so the prompt was never sent.',
			recoverable: true,
			timestamp: NOW,
			agentId: 'claude-code',
			parsedJson: { type: 'result', is_error: true, error: 'ready_timeout' },
		} as AgentError;
	}

	function twoTabSession(): void {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: SESSION,
					aiTabs: [createMockAITab({ id: TAB }), createMockAITab({ id: OTHER })],
					activeTabId: OTHER,
					executionQueue: [
						{ ...queuedItem('heartbeat', 'cue heartbeat'), tabId: TAB },
						{ ...queuedItem('user', 'my message'), tabId: OTHER },
					],
				}),
			],
		} as never);
	}

	it("a ready_timeout retry holds only its own tab: another tab's message drains", () => {
		twoTabSession();
		expect(scheduleRetryForError(SESSION, TAB, readyTimeoutError())).toBe(true);
		expect(getOutage(getRetryEntry(SESSION, TAB)!.outageId)?.cause).toBe('startup');
		expect(queueRetryHolds(SESSION)).toEqual(new Map([[TAB, 'tab']]));

		const decision = chooseNextQueuedItem(session(), undefined, queueRetryHolds(SESSION));
		expect(decision.action).toBe('dequeue');
		expect(decision.item?.id).toBe('user');
	});

	it('a provider-wall retry (plan quota) holds every tab of the agent', () => {
		twoTabSession();
		expect(scheduleRetryForError(SESSION, TAB, quotaError())).toBe(true);
		expect(queueRetryHolds(SESSION)).toEqual(new Map([[TAB, 'agent']]));

		const decision = chooseNextQueuedItem(session(), undefined, queueRetryHolds(SESSION));
		expect(decision.action).toBe('wait');
	});

	it('nothing pending holds nothing', () => {
		twoTabSession();
		expect(queueRetryHolds(SESSION).size).toBe(0);
		expect(chooseNextQueuedItem(session(), undefined, queueRetryHolds(SESSION)).item?.id).toBe(
			'heartbeat'
		);
	});
});

describe('a turn the user withdrew during an outage', () => {
	/** A turn that ran, hit the plan limit, and is now parked for its resend. */
	async function failRunningTurn() {
		void useAgentStore.getState().processQueuedItem(SESSION, queuedItem('q0', 'running'), deps);
		await vi.advanceTimersByTimeAsync(0);
		expect(scheduleRetryForError(SESSION, TAB, quotaError())).toBe(true);
	}

	it('tells a held item from one that is only waiting', async () => {
		setQueue([queuedItem('q1', 'waiting')]);
		await failRunningTurn();

		// Both sit in the same queue. Only one of them already ran.
		expect(session().executionQueue.map((i) => i.id)).toEqual(['q0', 'q1']);
		expect(isHeldByRecovery('q0')).toBe(true);
		expect(isHeldByRecovery('q1')).toBe(false);
		expect(isHeldByRecovery(null)).toBe(false);
	});

	it("ends that tab's recovery, so the withdrawn turn is never resent", async () => {
		await failRunningTurn();
		cancelRecoveryForTab(SESSION, TAB);

		expect(hasPendingRetry(SESSION, TAB)).toBe(false);
		expect(isHeldByRecovery('q0')).toBe(false);
		// Past every wait the outage could have scheduled: nothing goes out again.
		await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
		expect(dispatched).toEqual(['running']);
	});

	it("leaves another tab's recovery alone", async () => {
		await failRunningTurn();
		cancelRecoveryForTab(SESSION, 'some-other-tab');
		expect(hasPendingRetry(SESSION, TAB)).toBe(true);
	});
});
