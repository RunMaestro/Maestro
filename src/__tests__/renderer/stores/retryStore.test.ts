/**
 * Tests for retryStore - the Agent Resilience auto-retry engine.
 *
 * Covers scheduling/classification gating, the scheduled → in-flight state
 * machine, backoff continuation, dispatch supersession, and the manual retry-now / cancel / settle transitions.
 *
 * Uses fake timers so the scheduled setTimeout is deterministic. `fireRetry`
 * invokes `processQueuedItem` synchronously before its
 * first await, so assertions can run immediately after a timer flush or
 * retryNow without additional microtask flushing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	scheduleRetryForError,
	scheduleHarnessRulesRetry,
	noteDispatch,
	retryNow,
	retryEarly,
	cancelRetry,
	clearRetryIfSettled,
	noteRetryProgress,
	failInFlightRetry,
	getRetryEntry,
	hasPendingRetry,
	getOutage,
	sessionHasActiveOutage,
	registerDispatchDepsProvider,
	noteDirectDispatch,
	replayAfterAuth,
	stopRetriesForAgent,
	resetPersistedSnapshotsForTests,
	persistDispatchSnapshotForAuth,
	prunePersistedSnapshots,
	useRetryStore,
	noteFailedTurnExited,
	cancelTurnRepair,
	cancelRecoveryForTab,
	isAwaitingContextCompaction,
	registerAgentErrorSurfacer,
	outageCauseOf,
	queueRetryHolds,
	noteOutageCutReply,
	withSleepContinuation,
	SLEEP_CONTINUATION_NOTE,
	retryStartupOutagesNow,
} from '../../../renderer/stores/retryStore';
import {
	registerContextCompactionSpawner,
	type HiddenTurnSpawner,
} from '../../../renderer/services/contextCompaction';
import { getContextCompactionBlocker } from '../../../shared/contextCompaction';
import { logger } from '../../../renderer/utils/logger';
import {
	useSessionStore,
	updateAiTab,
	updateSessionWith,
} from '../../../renderer/stores/sessionStore';
import { settleTabThinkingState } from '../../../renderer/utils/tabHelpers';
import { useAuthOutageStore } from '../../../renderer/stores/authOutageStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useQuitWhenIdleStore } from '../../../renderer/stores/quitWhenIdleStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useAgentStore, type ProcessQueuedItemDeps } from '../../../renderer/stores/agentStore';
import {
	availabilityDelayMs,
	AVAILABILITY_MAX_DELAY_MS,
	RESET_TIME_BUFFER_MS,
	TOKEN_EXHAUSTION_POLL_STEPS_MS,
} from '../../../shared/retryClassification';
import { AGENT_MODES, createMockSession, createModeSession } from '../../helpers/mockSession';
import { getSessionSshRemoteId } from '../../../renderer/utils/sessionHelpers';
import { createMockAITab } from '../../helpers/mockTab';
import type { AgentError } from '../../../renderer/types';

const NOW = new Date('2026-01-01T00:00:00Z').getTime();

const deps: ProcessQueuedItemDeps = {
	conductorProfile: '',
	customAICommands: [],
	speckitCommands: [],
	openspecCommands: [],
} as unknown as ProcessQueuedItemDeps;

let processQueuedItem: ReturnType<typeof vi.fn>;

/** A retry resend passes its deps plus the Stop check `fireRetry` adds. */
const withCancelCheck = (d: object) => ({ ...d, isCancelled: expect.any(Function) });

/** Build an AgentError-shaped object with sensible recoverable defaults. */
function err(partial: Partial<AgentError> & { message: string }): AgentError {
	return {
		type: 'rate_limited',
		recoverable: true,
		timestamp: NOW,
		agentId: 'claude-code',
		...partial,
	} as AgentError;
}

const overload = () => err({ type: 'rate_limited', message: 'API Error: 529 Overloaded' });
const quota = () => err({ type: 'rate_limited', message: 'Usage limit reached' });

/** Put a single resilience-enabled session (with one AI tab) into the store. */
function setupSession(id: string, tabId: string, overrides = {}) {
	setupTabs(id, [tabId], overrides);
}

/**
 * An agent with several tabs. A replay dispatches onto the item's OWN tab, so a
 * multi-tab case has to exist in the store: a snapshot naming a tab the agent
 * does not have is not replayable, and the store now says so instead of spawning
 * into nothing.
 */
function setupTabs(id: string, tabIds: string[], overrides = {}) {
	const session = createMockSession({
		id,
		aiTabs: tabIds.map((tabId) => createMockAITab({ id: tabId })),
		activeTabId: tabIds[0],
		...overrides,
	});
	useSessionStore.setState({ sessions: [session] } as any);
}

/** Record a dispatch snapshot so a retry has something to replay. */
function seedSnapshot(id: string, tabId: string) {
	noteDispatch(id, { id: 'item-1', timestamp: 1, tabId, type: 'message', text: 'hi' }, deps);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	useRetryStore.setState({ retries: {}, outages: {} });
	useSessionStore.setState({ sessions: [] } as any);
	// `true` = "a dispatch went out". A mock resolving undefined states the
	// opposite, and `fireRetry` reads that as a prompt that was never sent.
	processQueuedItem = vi.fn().mockResolvedValue(true);
	useAgentStore.setState({ processQueuedItem } as any);
});

afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
	registerDispatchDepsProvider(null);
});

// A dispatch callback armed on a tab must wait for Agent Resilience's resend
// rather than report the first refusal, so main hears every change to whether a
// tab's failed turn is being held.
describe('retry state reaches main for dispatch callbacks', () => {
	it('reports pending when a retry is scheduled and not pending once it is cancelled', () => {
		const notifyAiTabRetryState = vi.fn();
		const maestro = (window as unknown as { maestro: Record<string, unknown> }).maestro;
		const previousTabs = maestro.tabs;
		maestro.tabs = { ...(previousTabs as object), notifyAiTabRetryState };
		try {
			setupSession('s1', 't1');
			seedSnapshot('s1', 't1');

			expect(scheduleRetryForError('s1', 't1', quota())).toBe(true);
			expect(notifyAiTabRetryState).toHaveBeenLastCalledWith('s1', 't1', true);

			cancelRetry('s1', 't1');
			expect(notifyAiTabRetryState).toHaveBeenLastCalledWith('s1', 't1', false);
		} finally {
			maestro.tabs = previousTabs;
		}
	});
});

describe('scheduleRetryForError - classification gating', () => {
	it('schedules an availability retry when resilience is on and a snapshot exists', () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');

		expect(scheduleRetryForError('s1', 't1', overload())).toBe(true);

		const entry = getRetryEntry('s1', 't1');
		expect(entry?.strategy).toBe('availability');
		expect(entry?.status).toBe('scheduled');
		expect(entry?.attempt).toBe(0);
		expect(entry?.nextRetryAt).toBe(NOW + availabilityDelayMs(0));
		// The card's countdown bar measures the share of THIS wait left from it.
		expect(getOutage(entry!.outageId)?.retryArmedAt).toBe(NOW);
	});

	it('schedules a token-exhaustion retry for quota messages', () => {
		setupSession('s2', 't1');
		seedSnapshot('s2', 't1');

		expect(scheduleRetryForError('s2', 't1', quota())).toBe(true);
		expect(getRetryEntry('s2', 't1')?.strategy).toBe('token-exhaustion');
	});

	it('returns false (falls back to modal) when there is no snapshot to resend', () => {
		setupSession('s3', 't1');
		// No seedSnapshot for this key.
		expect(scheduleRetryForError('s3', 't1', overload())).toBe(false);
		expect(getRetryEntry('s3', 't1')).toBeUndefined();
	});

	it('returns false for a non-retryable error type', () => {
		setupSession('s4', 't1');
		seedSnapshot('s4', 't1');
		expect(
			scheduleRetryForError('s4', 't1', err({ type: 'auth_expired', message: 'expired' }))
		).toBe(false);
	});

	it('returns false when the availability toggle is off for the agent', () => {
		setupSession('s5', 't1', { retryOnAvailabilityErrors: false });
		seedSnapshot('s5', 't1');
		expect(scheduleRetryForError('s5', 't1', overload())).toBe(false);
	});

	it('returns false when the token-exhaustion toggle is off for the agent', () => {
		setupSession('s6', 't1', { retryOnTokenExhaustion: false });
		seedSnapshot('s6', 't1');
		expect(scheduleRetryForError('s6', 't1', quota())).toBe(false);
	});

	it('returns false when the session cannot be found', () => {
		seedSnapshot('missing', 't1');
		expect(scheduleRetryForError('missing', 't1', overload())).toBe(false);
	});
});

describe('scheduleRetryForError - what the outage card names (R6)', () => {
	/** The error a turn gets when its link is down: ssh to the remote, or the hosted agent's host. */
	const linkDown = (remoteId: string) =>
		err({
			type: 'network_error',
			message: 'SSH connection failed: Connection refused',
			sshRemoteId: remoteId,
		});

	it.each(AGENT_MODES)('names a provider overload as the provider, in %s mode', (mode) => {
		useSessionStore.setState({
			sessions: [
				createModeSession(mode, {
					id: 'm1',
					aiTabs: [createMockAITab({ id: 't1' })],
					activeTabId: 't1',
				}),
			],
		} as any);
		seedSnapshot('m1', 't1');
		expect(scheduleRetryForError('m1', 't1', overload())).toBe(true);
		const outage = getOutage(getRetryEntry('m1', 't1')!.outageId);
		expect(outage?.strategy).toBe('availability');
		expect(outage?.cause).toBeUndefined();
	});

	it.each(['ssh', 'hosted'] as const)(
		'names a link that was down as the connection, never an overload, in %s mode',
		(mode) => {
			const session = createModeSession(mode, {
				id: 'm2',
				aiTabs: [createMockAITab({ id: 't1' })],
				activeTabId: 't1',
			});
			useSessionStore.setState({ sessions: [session] } as any);
			seedSnapshot('m2', 't1');
			const remoteId = getSessionSshRemoteId(session)!;
			const error =
				mode === 'hosted'
					? { ...linkDown(remoteId), source: 'host-link' as const }
					: linkDown(remoteId);
			expect(scheduleRetryForError('m2', 't1', error)).toBe(true);
			const outage = getOutage(getRetryEntry('m2', 't1')!.outageId);
			// Same backoff as an availability outage; only the words differ.
			expect(outage?.strategy).toBe('availability');
			expect(outage?.cause).toBe('connection');
		}
	);

	// F-H6-3: a dropped link re-sends the kept message, so the card must say the text above it
	// is the cut run when the turn had streamed part of its reply.
	it.each([
		['streamed reply text', [{ source: 'user' }, { source: 'stdout' }], true],
		['streamed nothing yet', [{ source: 'user' }, { source: 'thinking' }], undefined],
		['a reply from an earlier turn only', [{ source: 'stdout' }, { source: 'user' }], undefined],
		// A steer the agent runs after this turn is written while this turn runs: the text above it
		// is still this turn's (CodeRabbit on #2204).
		[
			'streamed reply text before a queued steer',
			[
				{ source: 'user' },
				{ source: 'stdout' },
				{ source: 'user', steered: true, steerState: 'queued' },
			],
			true,
		],
		[
			'is a queued steer run after the earlier turn ended',
			[
				{ source: 'user' },
				{ source: 'stdout', turnEnded: true },
				{ source: 'user', steered: true, steerState: 'queued' },
				{ source: 'thinking' },
			],
			undefined,
		],
	])('marks a connection outage as a cut reply when the turn %s', (_label, sources, expected) => {
		const session = createModeSession('ssh', {
			id: 'm3',
			aiTabs: [createMockAITab({ id: 't1' })],
			activeTabId: 't1',
		});
		useSessionStore.setState({ sessions: [session] } as any);
		seedSnapshot('m3', 't1');
		expect(scheduleRetryForError('m3', 't1', linkDown(getSessionSshRemoteId(session)!))).toBe(true);
		const outageId = getRetryEntry('m3', 't1')!.outageId;
		const logs = (sources as Array<Record<string, unknown>>).map((entry, i) => ({
			id: `l${i}`,
			timestamp: i,
			text: 'x',
			...entry,
		}));
		noteOutageCutReply(outageId, logs as any);
		expect(getOutage(outageId)?.cutReply).toBe(expected);
	});

	it('never marks a provider outage as a cut reply', () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'm4', aiTabs: [createMockAITab({ id: 't1' })] })],
		} as any);
		seedSnapshot('m4', 't1');
		expect(scheduleRetryForError('m4', 't1', overload())).toBe(true);
		const outageId = getRetryEntry('m4', 't1')!.outageId;
		noteOutageCutReply(outageId, [
			{ id: 'u', timestamp: 0, source: 'user', text: 'go' },
			{ id: 'a', timestamp: 1, source: 'stdout', text: 'partial' },
		] as any);
		expect(getOutage(outageId)?.cutReply).toBeUndefined();
	});

	it('keeps a provider network error with no link as the provider (a local agent)', () => {
		expect(
			outageCauseOf(err({ type: 'network_error', message: 'fetch failed: ECONNRESET' }))
		).toBeUndefined();
		expect(outageCauseOf(linkDown('r1'))).toBe('connection');
	});
});

describe('scheduleRetryForError - backoff continuation', () => {
	it('increments the attempt and lengthens the delay when re-scheduled', () => {
		setupSession('s7', 't1');
		seedSnapshot('s7', 't1');

		scheduleRetryForError('s7', 't1', overload());
		expect(getRetryEntry('s7', 't1')?.attempt).toBe(0);

		// A failed resend re-enters scheduleRetryForError for the same key.
		scheduleRetryForError('s7', 't1', overload());
		const entry = getRetryEntry('s7', 't1');
		expect(entry?.attempt).toBe(1);
		expect(entry?.nextRetryAt).toBe(NOW + availabilityDelayMs(1));
		expect(availabilityDelayMs(1)).toBeGreaterThan(availabilityDelayMs(0));
	});
});

describe('scheduleRetryForError - another turn held the session', () => {
	const collision = () =>
		err({
			type: 'network_error',
			message: 'Claude Code recorded a different prompt than the one Maestro typed.',
			parsedJson: { type: 'result', is_error: true, error: 'prompt_replaced' },
		});

	it('resends the message by itself after 2 seconds', async () => {
		setupSession('c1', 't1');
		seedSnapshot('c1', 't1');

		expect(scheduleRetryForError('c1', 't1', collision())).toBe(true);
		await vi.advanceTimersByTimeAsync(1_999);
		expect(processQueuedItem).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem.mock.calls[0][1]).toMatchObject({ id: 'item-1', text: 'hi' });
	});

	it('waits longer each time the other turn is still running', async () => {
		setupSession('c1', 't1');
		seedSnapshot('c1', 't1');

		scheduleRetryForError('c1', 't1', collision());
		await vi.advanceTimersByTimeAsync(2_000);
		scheduleRetryForError('c1', 't1', collision());
		expect(getRetryEntry('c1', 't1')!.nextRetryAt - Date.now()).toBe(5_000);
	});

	it('names a collision on the card and holds only its own tab', () => {
		setupTabs('c1', ['t1', 't2']);
		seedSnapshot('c1', 't1');

		scheduleRetryForError('c1', 't1', collision());
		expect(outageCauseOf(collision())).toBe('collision');
		expect(queueRetryHolds('c1')).toEqual(new Map([['t1', 'tab']]));
	});
});

describe('scheduleRetryForError - turn cut off by machine sleep', () => {
	const sleepCut = () =>
		err({
			type: 'network_error',
			message: 'The connection to the provider was lost while the computer slept.',
			interruption: 'system-sleep',
		});

	it('resends almost at once instead of after the availability delay', () => {
		setupSession('sl1', 't1');
		seedSnapshot('sl1', 't1');

		expect(scheduleRetryForError('sl1', 't1', sleepCut())).toBe(true);
		const entry = getRetryEntry('sl1', 't1');
		expect(entry?.continueAfterSleep).toBe(true);
		expect(entry!.nextRetryAt - NOW).toBeLessThan(availabilityDelayMs(0));
	});

	it('asks the agent to continue, as agent-only context ahead of the original prompt', () => {
		setupSession('sl2', 't1');
		seedSnapshot('sl2', 't1');
		scheduleRetryForError('sl2', 't1', sleepCut());

		vi.advanceTimersByTime(availabilityDelayMs(0));

		expect(processQueuedItem).toHaveBeenCalledWith(
			'sl2',
			expect.objectContaining({ text: 'hi', agentContext: SLEEP_CONTINUATION_NOTE }),
			withCancelCheck(deps)
		);
	});

	it('keeps the continuation through a resend that fails again, on the normal backoff', () => {
		setupSession('sl3', 't1');
		seedSnapshot('sl3', 't1');
		scheduleRetryForError('sl3', 't1', sleepCut());
		// The resend hit a plain network error (network still coming back).
		scheduleRetryForError('sl3', 't1', err({ type: 'network_error', message: 'ECONNRESET' }));

		const entry = getRetryEntry('sl3', 't1');
		expect(entry?.continueAfterSleep).toBe(true);
		expect(entry?.nextRetryAt).toBe(NOW + availabilityDelayMs(1));
	});

	it('leaves an ordinary outage resend untouched', () => {
		setupSession('sl4', 't1');
		seedSnapshot('sl4', 't1');
		scheduleRetryForError('sl4', 't1', overload());

		vi.advanceTimersByTime(availabilityDelayMs(0));

		const sent = processQueuedItem.mock.calls[0][1];
		expect(sent.agentContext).toBeUndefined();
		expect(getRetryEntry('sl4', 't1')?.continueAfterSleep).toBeUndefined();
	});

	it('withSleepContinuation keeps existing agent context and skips slash commands', () => {
		const message = withSleepContinuation({
			id: 'm',
			timestamp: 1,
			tabId: 't1',
			type: 'message',
			text: 'hi',
			agentContext: 'consult replies',
		});
		expect(message.agentContext).toBe(`${SLEEP_CONTINUATION_NOTE}\n\nconsult replies`);
		// Idempotent across repeated resends.
		expect(withSleepContinuation(message).agentContext).toBe(message.agentContext);

		const command = { id: 'c', timestamp: 1, tabId: 't1', type: 'command' as const, command: '/x' };
		expect(withSleepContinuation(command)).toBe(command);
	});
});

describe('firing the retry', () => {
	it('replays the snapshot through processQueuedItem when the timer fires', () => {
		setupSession('s8', 't1');
		seedSnapshot('s8', 't1');
		scheduleRetryForError('s8', 't1', overload());

		vi.advanceTimersByTime(availabilityDelayMs(0));

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem).toHaveBeenCalledWith(
			's8',
			expect.objectContaining({ id: 'item-1', tabId: 't1' }),
			withCancelCheck(deps)
		);
		// Flipped to in-flight before dispatch; stays there until the exit listener settles it.
		expect(getRetryEntry('s8', 't1')?.status).toBe('in-flight');
	});

	// `processQueuedItem` marks nothing busy - its callers do - and the resend
	// used to skip that half. The provider ran the turn while the tab read idle:
	// no Thinking pill, no pulsing dot, and the failed attempt's last output on
	// screen as if it were the answer.
	it('marks the tab running before the resend, without a second user bubble', () => {
		setupSession('s8b', 't1');
		seedSnapshot('s8b', 't1');
		scheduleRetryForError('s8b', 't1', overload());
		let stateAtDispatch: { session?: string; tab?: string } = {};
		processQueuedItem.mockImplementation(async () => {
			const s = useSessionStore.getState().sessions.find((x) => x.id === 's8b');
			stateAtDispatch = { session: s?.state, tab: s?.aiTabs[0].state };
			return true;
		});

		retryNow('s8b', 't1');

		expect(stateAtDispatch).toEqual({ session: 'busy', tab: 'busy' });
		const session = useSessionStore.getState().sessions.find((x) => x.id === 's8b')!;
		expect(session.busySource).toBe('ai');
		expect(session.aiTabs[0].thinkingStartTime).toBe(NOW);
		expect(session.aiTabs[0].logs.filter((l) => l.source === 'user')).toHaveLength(0);
	});

	it('retryNow cancels the timer and fires immediately', () => {
		setupSession('s9', 't1');
		seedSnapshot('s9', 't1');
		scheduleRetryForError('s9', 't1', overload());

		retryNow('s9', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);

		// The scheduled timer must not also fire.
		vi.advanceTimersByTime(availabilityDelayMs(0));
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// "Quit after active agents finish" waits only for the turns already running.
	describe('while a deferred quit holds the queues', () => {
		beforeEach(() => {
			setupSession('quit', 't1');
			seedSnapshot('quit', 't1');
			scheduleRetryForError('quit', 't1', overload());
			useQuitWhenIdleStore.setState({ queueHeld: true });
		});

		afterEach(() => {
			useQuitWhenIdleStore.setState({ queueHeld: false });
			useSettingsStore.setState({ federationHostedAgents: false });
		});

		it('keeps the prompt queued past its countdown, then sends it once the quit is cancelled', () => {
			vi.advanceTimersByTime(availabilityDelayMs(0) + 60_000);

			expect(processQueuedItem).not.toHaveBeenCalled();
			expect(getRetryEntry('quit', 't1')?.status).toBe('scheduled');
			const queue = useSessionStore.getState().sessions[0].executionQueue;
			expect(queue.map((item) => item.id)).toEqual(['item-1']);

			useQuitWhenIdleStore.setState({ queueHeld: false });
			vi.advanceTimersByTime(1_000);

			expect(processQueuedItem).toHaveBeenCalledTimes(1);
		});

		it('holds a retry Maestro fires early', () => {
			retryEarly('quit', 't1');

			expect(processQueuedItem).not.toHaveBeenCalled();
			expect(getRetryEntry('quit', 't1')?.status).toBe('scheduled');
		});

		it('lets a hosted agent retry, whose turn runs on its host', () => {
			useSettingsStore.setState({ federationHostedAgents: true });
			useSessionStore.setState({
				sessions: [
					createModeSession('hosted', { id: 'quit', aiTabs: [createMockAITab({ id: 't1' })] }),
				],
			} as any);

			vi.advanceTimersByTime(availabilityDelayMs(0));

			expect(processQueuedItem).toHaveBeenCalledTimes(1);
		});

		it('still sends on the user Try Now', () => {
			retryNow('quit', 't1');

			expect(processQueuedItem).toHaveBeenCalledTimes(1);
		});
	});

	// `startProviderWatch` has always refused to fire an in-flight entry ("a
	// resend is already on its way"). `retryNow` did not, and the card's Try Now
	// button survives an early fire because nothing moves `nextRetryAt` - so
	// re-pointing the provider and then clicking Try Now put the same prompt on
	// the wire twice.
	it('retryNow refuses to fire a resend that is already in flight', () => {
		setupSession('s9b', 't1');
		seedSnapshot('s9b', 't1');
		scheduleRetryForError('s9b', 't1', overload());

		retryNow('s9b', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(getRetryEntry('s9b', 't1')?.status).toBe('in-flight');

		retryNow('s9b', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// The reported sequence adapted to this branch. `rc` fires the resend early
	// when the user re-points the provider mid-outage; there is no provider watch
	// here, so the only early fire is Try Now itself - and the card leaves that
	// button live for the whole countdown, so a second press lands on a resend
	// already running. Same double dispatch, one press later.
	it('Try now pressed twice during a quota outage dispatches exactly once', () => {
		setupSession('s9d', 't1', { toolType: 'claude-code' });
		seedSnapshot('s9d', 't1');
		scheduleRetryForError('s9d', 't1', quota());

		const scheduled = getRetryEntry('s9d', 't1')!;
		expect(scheduled.status).toBe('scheduled');
		expect(scheduled.nextRetryAt).toBeGreaterThan(NOW);

		retryNow('s9d', 't1');
		const fired = getRetryEntry('s9d', 't1')!;
		expect(fired.status).toBe('in-flight');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);

		// The outage record is unchanged, which is why the card kept drawing a live
		// countdown - and an enabled button - over a resend already on the wire.
		expect(getOutage(fired.outageId)!.nextRetryAt).toBe(scheduled.nextRetryAt);
		expect(getOutage(fired.outageId)!.nextRetryAt).toBeGreaterThan(Date.now());

		retryNow('s9d', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// `processQueuedItem` RESOLVES without dispatching when the item's tab is
	// gone. The prompt exists only in the dispatch snapshot, so reading that as a
	// send destroys it silently and leaves the entry in-flight forever.
	it('ends the outage and names the prompt when the dispatch never ran', async () => {
		setupSession('s9c', 't1');
		seedSnapshot('s9c', 't1');
		scheduleRetryForError('s9c', 't1', overload());
		const outageId = getRetryEntry('s9c', 't1')!.outageId;
		processQueuedItem.mockResolvedValueOnce(false);

		retryNow('s9c', 't1');
		await vi.advanceTimersByTimeAsync(0);

		// Not stranded in-flight: nothing would ever have settled it.
		expect(getRetryEntry('s9c', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('stopped');

		// And the user is told which message was not sent.
		const toast = useNotificationStore.getState().toasts.at(-1);
		expect(toast?.message).toContain('hi');
		expect(toast?.sessionId).toBe('s9c');
	});

	it('retryNow is a no-op when there is no active retry', () => {
		retryNow('nope', 't1');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	// The failed attempt's exit idles the tab, and `processQueuedItem` leaves the
	// busy transition to its callers. Skipping it made every auto-retry a ghost
	// turn: a live process under a green "Ready" dot with no Thinking pill, for
	// as long as the resend ran.
	it('marks the tab and the agent busy before the resend spawns', () => {
		setupSession('s9e', 't1');
		seedSnapshot('s9e', 't1');
		scheduleRetryForError('s9e', 't1', overload());
		const logsBefore = useSessionStore.getState().sessions[0].aiTabs[0].logs.length;
		let stateAtSpawn: string | undefined;
		processQueuedItem.mockImplementationOnce(async () => {
			stateAtSpawn = useSessionStore.getState().sessions[0].aiTabs[0].state;
			return true;
		});

		retryNow('s9e', 't1');

		expect(stateAtSpawn).toBe('busy');
		const session = useSessionStore.getState().sessions[0];
		expect(session.aiTabs[0].state).toBe('busy');
		expect(session.state).toBe('busy');
		expect(session.busySource).toBe('ai');
		// No second bubble and no per-attempt note: the outage card owns that.
		expect(session.aiTabs[0].logs).toHaveLength(logsBefore);
	});

	it('does not resend onto a tab that is still mid-turn, and tries again shortly', () => {
		setupSession('s9f', 't1');
		seedSnapshot('s9f', 't1');
		scheduleRetryForError('s9f', 't1', overload());
		updateSessionWith('s9f', (s) => ({
			...s,
			aiTabs: s.aiTabs.map((t) => ({ ...t, state: 'busy' as const })),
		}));

		retryNow('s9f', 't1');

		// A second spawn on a live tab key is refused by main; not dispatching at
		// all is the same answer without the round trip.
		expect(processQueuedItem).not.toHaveBeenCalled();
		const entry = getRetryEntry('s9f', 't1')!;
		expect(entry.status).toBe('scheduled');
		expect(entry.nextRetryAt).toBe(Date.now() + 10 * 1000);
		// The short re-wait is a new wait: its bar starts over from now.
		expect(getOutage(entry.outageId)?.retryArmedAt).toBe(Date.now());
		expect(entry.attempt).toBe(0);
		expect(useSessionStore.getState().sessions[0].executionQueue.map((i) => i.id)).toEqual([
			'item-1',
		]);
	});

	// The queue resolves a dead tabId onto the ACTIVE tab, but a replay has to go
	// back to the conversation it came from or nowhere.
	it('does not mark another tab running when the retried tab is gone', () => {
		setupTabs('s9g', ['t1', 't2']);
		seedSnapshot('s9g', 't1');
		scheduleRetryForError('s9g', 't1', overload());
		const outageId = getRetryEntry('s9g', 't1')!.outageId;
		updateSessionWith('s9g', (s) => ({
			...s,
			aiTabs: s.aiTabs.filter((t) => t.id !== 't1'),
			activeTabId: 't2',
		}));

		retryNow('s9g', 't1');

		expect(processQueuedItem).not.toHaveBeenCalled();
		const session = useSessionStore.getState().sessions[0];
		expect(session.aiTabs[0].state).toBe('idle');
		expect(session.state).toBe('idle');
		expect(getRetryEntry('s9g', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('stopped');
	});

	it('lets a copy the user re-sent during the countdown replace the resend', () => {
		setupSession('s9h', 't1');
		seedSnapshot('s9h', 't1');
		scheduleRetryForError('s9h', 't1', overload());
		const outageId = getRetryEntry('s9h', 't1')!.outageId;
		updateSessionWith('s9h', (s) => ({
			...s,
			executionQueue: [
				...s.executionQueue,
				{ id: 'user-copy', timestamp: 2, tabId: 't1', type: 'message', text: 'hi' },
			],
		}));

		retryNow('s9h', 't1');

		// One ask, one turn: the queued copy drains once the outage releases the queue.
		expect(processQueuedItem).not.toHaveBeenCalled();
		expect(getRetryEntry('s9h', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('stopped');
		expect(useSessionStore.getState().sessions[0].executionQueue.map((i) => i.id)).toEqual([
			'user-copy',
		]);
	});

	// `startProviderWatch` has always refused to fire an in-flight entry ("a
	// resend is already on its way"). `retryNow` did not, and the card's Try Now
	// button survives an early fire because nothing moves `nextRetryAt` - so
	// re-pointing the provider and then clicking Try Now put the same prompt on
	// the wire twice.
	it('retryNow refuses to fire a resend that is already in flight', () => {
		setupSession('s9b', 't1');
		seedSnapshot('s9b', 't1');
		scheduleRetryForError('s9b', 't1', overload());

		retryNow('s9b', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(getRetryEntry('s9b', 't1')?.status).toBe('in-flight');

		retryNow('s9b', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// The reported sequence, in order, because this was found by READING and then
	// hit again in a shipping build: out of tokens, swap the provider, click Try
	// now. The swap is what makes the click reachable - `startProviderWatch` fires
	// the resend immediately and nothing moves `nextRetryAt`, so the record the
	// card draws from still describes a countdown that is no longer running.
	it('quota outage, provider swap, then Try now dispatches exactly once', () => {
		setupSession('s9d', 't1', { toolType: 'claude-code' });
		seedSnapshot('s9d', 't1');
		scheduleRetryForError('s9d', 't1', quota());

		const scheduled = getRetryEntry('s9d', 't1')!;
		expect(scheduled.status).toBe('scheduled');
		expect(scheduled.nextRetryAt).toBeGreaterThan(NOW);

		// He re-points the agent at a provider that still has credit.
		useSessionStore.setState((state: any) => ({
			sessions: state.sessions.map((session: any) =>
				session.id === 's9d' ? { ...session, toolType: 'codex' } : session
			),
		}));

		const fired = getRetryEntry('s9d', 't1')!;
		expect(fired.status).toBe('in-flight');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);

		// The outage record is unchanged, which is exactly why the card kept
		// drawing a live countdown over a resend already on the wire.
		expect(getOutage(fired.outageId)!.nextRetryAt).toBe(scheduled.nextRetryAt);
		expect(getOutage(fired.outageId)!.nextRetryAt).toBeGreaterThan(Date.now());

		// He clicks Try now anyway. The second dispatch is what sent his message
		// twice.
		retryNow('s9d', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// `processQueuedItem` RESOLVES without dispatching when the item's tab is
	// gone - ordinary on a wait measured in tens of minutes. The prompt is out of
	// the queue by then, so reading that as a send destroys it silently and
	// leaves the entry in-flight forever.
	it('ends the outage and names the prompt when the dispatch never ran', async () => {
		setupSession('s9c', 't1');
		seedSnapshot('s9c', 't1');
		scheduleRetryForError('s9c', 't1', overload());
		const outageId = getRetryEntry('s9c', 't1')!.outageId;
		processQueuedItem.mockResolvedValueOnce(false);

		retryNow('s9c', 't1');
		await vi.advanceTimersByTimeAsync(0);

		// Not stranded in-flight: nothing would ever have settled it, and the
		// queue holds on the entry existing.
		expect(getRetryEntry('s9c', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('stopped');
		// And the tab's queue is released rather than held shut behind an entry
		// nothing would ever settle.
		expect(hasPendingRetry('s9c', 't1')).toBe(false);

		// And the user is told which message was not sent.
		const toast = useNotificationStore.getState().toasts.at(-1);
		expect(toast?.message).toContain('hi');
		expect(toast?.sessionId).toBe('s9c');
	});

	// Codify-at-send freezes model/effort onto the QueuedItem so a queued turn
	// runs under what was selected when the user hit Enter. A retry is the one
	// case that must NOT honor that freeze: the whole reason a user touches the
	// model (or the agent's provider) during the countdown is to get out from
	// behind the wall that just failed the turn.
	it('retains the captured retry provider when another harness is selected', () => {
		setupSession('s10', 't1', { customModel: 'opus' });
		const session = useSessionStore.getState().sessions[0];
		session.aiTabs[0] = {
			...session.aiTabs[0],
			tabProvider: 'codex',
			agentSessionId: 'codex-native',
			providerSessions: {
				'claude-code': { agentSessionId: 'claude-native', customModel: 'sonnet' },
			},
		};
		noteDispatch(
			's10',
			{
				id: 'item-1',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'hi',
				turnSettings: { provider: 'claude-code', model: 'opus' },
			},
			deps
		);
		scheduleRetryForError('s10', 't1', quota());
		retryNow('s10', 't1');
		expect(processQueuedItem).toHaveBeenCalledWith(
			's10',
			expect.objectContaining({
				turnSettings: expect.objectContaining({ provider: 'claude-code', model: 'sonnet' }),
			}),
			withCancelCheck(deps)
		);
	});

	it('resends under the model and effort the agent carries NOW, not the frozen ones', () => {
		setupSession('s10', 't1', { customModel: 'fable', customEffort: 'low' });
		noteDispatch(
			's10',
			{
				id: 'item-1',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'hi',
				turnSettings: { model: 'opus', effort: 'high' },
			},
			deps
		);
		scheduleRetryForError('s10', 't1', quota());

		retryNow('s10', 't1');

		expect(processQueuedItem).toHaveBeenCalledWith(
			's10',
			expect.objectContaining({
				text: 'hi',
				turnSettings: expect.objectContaining({ model: 'fable', effort: 'low' }),
			}),
			withCancelCheck(deps)
		);
	});

	// The router's answer is about the prompt, and the prompt resent is the one
	// that was sent. So a resend on the Auto model keeps the answer rather than
	// asking again, and a resend on a named model has no use for it.
	it('resends a turn that went out on Auto with the answer the router gave it', () => {
		const route = { tier: 'low', effort: 'low', engine: 'Embedding router', calibrated: false };
		setupSession('s10a', 't1', { customModel: 'auto', customEffort: 'low' });
		noteDispatch(
			's10a',
			{
				id: 'item-1',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'hi',
				turnSettings: { model: 'auto', effort: 'high', route },
			},
			deps
		);
		scheduleRetryForError('s10a', 't1', quota());

		retryNow('s10a', 't1');

		expect(processQueuedItem).toHaveBeenCalledWith(
			's10a',
			expect.objectContaining({
				turnSettings: expect.objectContaining({ model: 'auto', effort: 'low', route }),
			}),
			withCancelCheck(deps)
		);
	});

	it('drops the answer when the agent has been moved to a named model since', () => {
		const route = { tier: 'low', effort: 'low', engine: 'Embedding router', calibrated: false };
		setupSession('s10b', 't1', { customModel: 'opus' });
		noteDispatch(
			's10b',
			{
				id: 'item-1',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'hi',
				turnSettings: { model: 'auto', route },
			},
			deps
		);
		scheduleRetryForError('s10b', 't1', quota());

		retryNow('s10b', 't1');

		expect(processQueuedItem).toHaveBeenCalledWith(
			's10b',
			expect.objectContaining({
				turnSettings: expect.objectContaining({ model: 'opus', effort: undefined }),
			}),
			withCancelCheck(deps)
		);
	});

	it('prefers the tab override over the agent default when re-codifying', () => {
		const tab = createMockAITab({ id: 't1', customModel: 'sonnet', customEffort: 'medium' });
		useSessionStore.setState({
			sessions: [createMockSession({ id: 's11', aiTabs: [tab], activeTabId: 't1' })],
		} as any);
		seedSnapshot('s11', 't1');
		scheduleRetryForError('s11', 't1', quota());

		retryNow('s11', 't1');

		expect(processQueuedItem).toHaveBeenCalledWith(
			's11',
			expect.objectContaining({
				turnSettings: expect.objectContaining({ model: 'sonnet', effort: 'medium' }),
			}),
			withCancelCheck(deps)
		);
	});
});

describe('cancel and settle transitions', () => {
	it('cancelRetry removes the entry and stops the timer', () => {
		setupSession('s10', 't1');
		seedSnapshot('s10', 't1');
		scheduleRetryForError('s10', 't1', overload());

		cancelRetry('s10', 't1');
		expect(getRetryEntry('s10', 't1')).toBeUndefined();

		vi.advanceTimersByTime(availabilityDelayMs(0));
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	// Stopping a countdown ends the turn: nothing is running, so the tab must not
	// keep pulsing (and the Thinking pill must stop counting elapsed time).
	it('cancelRetry settles the tab that was left marked busy', () => {
		setupSession('s10b', 't1', {
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: NOW - 60_000,
			aiTabs: [createMockAITab({ id: 't1', state: 'busy', thinkingStartTime: NOW - 60_000 })],
		});
		seedSnapshot('s10b', 't1');
		scheduleRetryForError('s10b', 't1', overload());

		cancelRetry('s10b', 't1');

		const session = useSessionStore.getState().sessions[0];
		expect(session.aiTabs[0].state).toBe('idle');
		expect(session.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(session.state).toBe('idle');
		expect(session.busySource).toBeUndefined();
		expect(session.thinkingStartTime).toBeUndefined();
	});

	// An in-flight resend is a REAL running process - the exit listener owns its
	// busy state, so cancelling must not idle a tab that is still working.
	it('cancelRetry leaves an in-flight resend busy', () => {
		// Idle when the retry fires, as the failed attempt's exit leaves it; the
		// resend itself marks the tab running.
		setupSession('s10c', 't1');
		seedSnapshot('s10c', 't1');
		scheduleRetryForError('s10c', 't1', overload());
		retryNow('s10c', 't1'); // → in-flight
		expect(useSessionStore.getState().sessions[0].aiTabs[0].state).toBe('busy');

		cancelRetry('s10c', 't1');

		const session = useSessionStore.getState().sessions[0];
		expect(session.aiTabs[0].state).toBe('busy');
		expect(session.state).toBe('busy');
	});

	// Stop can land while the resend loads the agent and system prompt, before
	// any process exists to interrupt. The spawn checks for it last.
	it('tells a resend still being prepared that Stop ended it, and toasts nothing', async () => {
		setupSession('stopMid', 't1');
		seedSnapshot('stopMid', 't1');
		scheduleRetryForError('stopMid', 't1', overload());
		let cancelledAtSpawn: boolean | undefined;
		processQueuedItem.mockImplementationOnce(async (_sid, _item, d: ProcessQueuedItemDeps) => {
			expect(d.isCancelled?.()).toBe(false);
			stopRetriesForAgent('stopMid');
			cancelledAtSpawn = d.isCancelled?.();
			return false;
		});
		const toastsBefore = useNotificationStore.getState().toasts.length;

		retryNow('stopMid', 't1');
		await vi.advanceTimersByTimeAsync(0);

		expect(cancelledAtSpawn).toBe(true);
		expect(useNotificationStore.getState().toasts).toHaveLength(toastsBefore);
		// The prompt had already left the queue, so Stop had nothing to hold.
		// It comes back paused, exactly once.
		const [session] = useSessionStore.getState().sessions;
		expect(session.executionQueue.map((i) => [i.id, i.paused])).toEqual([['item-1', true]]);
	});

	it("stopRetriesForAgent ends only that agent's outages and raises no error", () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'stopA', aiTabs: [createMockAITab({ id: 't1' })] }),
				createMockSession({ id: 'stopB', aiTabs: [createMockAITab({ id: 't1' })] }),
			],
		} as any);
		seedSnapshot('stopA', 't1');
		seedSnapshot('stopB', 't1');
		scheduleRetryForError('stopA', 't1', overload());
		scheduleRetryForError('stopB', 't1', overload());
		const outageA = getRetryEntry('stopA', 't1')!.outageId;

		stopRetriesForAgent('stopA');

		expect(getRetryEntry('stopA', 't1')).toBeUndefined();
		expect(getOutage(outageA)?.status).toBe('stopped');
		expect(getRetryEntry('stopB', 't1')?.status).toBe('scheduled');
		const [a, b] = useSessionStore.getState().sessions;
		// The parked prompt is held, not released into Stop's own queue drain.
		expect(a.executionQueue.map((i) => [i.id, i.paused])).toEqual([['item-1', true]]);
		expect(b.executionQueue[0].paused).toBeFalsy();
		expect(a.state).not.toBe('error');

		// And the timer that would have resent it is gone.
		vi.advanceTimersByTime(availabilityDelayMs(0));
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem.mock.calls[0][0]).toBe('stopB');
	});

	// Parity R45: a stopped card says so on its own transcript entry, so a client that reads this
	// tab from another machine (a hosted agent's desktop host) knows no retry holds the message.
	it.each(AGENT_MODES)('%s: Stop marks the card it ends as stopped (R45)', (mode) => {
		useSessionStore.setState({
			sessions: [
				createModeSession(mode, {
					id: 'stopCard',
					aiTabs: [
						createMockAITab({
							id: 't1',
							logs: [
								{ id: 'u1', timestamp: 1, source: 'user', text: 'hi' },
								{ id: 'old', timestamp: 2, source: 'system', text: 'x', retryOutageId: 'other' },
							],
						}),
					],
				}),
			],
		} as any);
		seedSnapshot('stopCard', 't1');
		scheduleRetryForError('stopCard', 't1', overload());
		const outageId = getRetryEntry('stopCard', 't1')!.outageId;
		updateAiTab('stopCard', 't1', (tab) => ({
			...tab,
			logs: [
				...tab.logs,
				{ id: 'card', timestamp: 3, source: 'system', text: 'Overloaded', retryOutageId: outageId },
			],
		}));

		stopRetriesForAgent('stopCard');

		const logs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
		expect(logs.find((entry) => entry.id === 'card')?.retryStopped).toBe(true);
		// Another outage's card is left alone.
		expect(logs.find((entry) => entry.id === 'old')?.retryStopped).toBeUndefined();
	});

	// `maestro-cli interrupt --tab` stops one turn: the agent's other tabs keep
	// their retries, and the count tells the Stop whether it had anything to end.
	it("stopRetriesForAgent with a tabId ends only that tab's outage and counts it", () => {
		setupTabs('stopT', ['t1', 't2']);
		seedSnapshot('stopT', 't1');
		seedSnapshot('stopT', 't2');
		scheduleRetryForError('stopT', 't1', overload());
		scheduleRetryForError('stopT', 't2', overload());

		expect(stopRetriesForAgent('stopT', 't2')).toBe(1);
		expect(getRetryEntry('stopT', 't2')).toBeUndefined();
		expect(getRetryEntry('stopT', 't1')?.status).toBe('scheduled');

		// Nothing left on that tab: a repeat is a counted no-op.
		expect(stopRetriesForAgent('stopT', 't2')).toBe(0);
		expect(stopRetriesForAgent('stopT')).toBe(1);
		expect(getRetryEntry('stopT', 't1')).toBeUndefined();
	});

	it('clearRetryIfSettled clears an in-flight entry (clean completion)', () => {
		setupSession('s11', 't1');
		seedSnapshot('s11', 't1');
		scheduleRetryForError('s11', 't1', overload());
		retryNow('s11', 't1'); // → in-flight

		clearRetryIfSettled('s11', 't1');
		expect(getRetryEntry('s11', 't1')).toBeUndefined();
	});

	it('clearRetryIfSettled leaves a re-scheduled entry alone', () => {
		setupSession('s12', 't1');
		seedSnapshot('s12', 't1');
		scheduleRetryForError('s12', 't1', overload()); // status: scheduled

		clearRetryIfSettled('s12', 't1');
		expect(getRetryEntry('s12', 't1')?.status).toBe('scheduled');
	});
});

describe('noteDispatch supersession', () => {
	it('takes a freshly dispatched tab off the auth outage roster', () => {
		useAuthOutageStore.setState({
			outages: {
				'claude-code': {
					providerKey: 'claude-code',
					toolType: 'claude-code',
					message: 'expired',
					startedAt: 1,
					blocked: [{ sessionId: 'sess-auth', tabIds: ['tab-1', 'tab-2'] }],
					fromPipeline: false,
					initiatedBy: 'failure',
				},
			},
		});

		noteDispatch(
			'sess-auth',
			{ id: 'again', timestamp: 2, tabId: 'tab-1', type: 'message', text: 'hi' },
			deps
		);

		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toEqual([
			{ sessionId: 'sess-auth', tabIds: ['tab-2'] },
		]);
		useAuthOutageStore.setState({ outages: {} });
	});

	it('a fresh dispatch (new item id) cancels a pending scheduled retry', () => {
		setupSession('s13', 't1');
		seedSnapshot('s13', 't1');
		scheduleRetryForError('s13', 't1', overload());
		expect(getRetryEntry('s13', 't1')?.status).toBe('scheduled');

		// User moves on and sends a different prompt for the same tab.
		noteDispatch(
			's13',
			{ id: 'item-2', timestamp: 2, tabId: 't1', type: 'message', text: 'different' },
			deps
		);
		expect(getRetryEntry('s13', 't1')).toBeUndefined();
	});

	it('does not cancel an in-flight retry (our own resend re-dispatches the same item)', () => {
		setupSession('s14', 't1');
		seedSnapshot('s14', 't1');
		scheduleRetryForError('s14', 't1', overload());
		retryNow('s14', 't1'); // → in-flight, dispatches item-1

		// The resend itself calls noteDispatch for the same item; must not clear.
		noteDispatch(
			's14',
			{ id: 'item-1', timestamp: 1, tabId: 't1', type: 'message', text: 'hi' },
			deps
		);
		expect(getRetryEntry('s14', 't1')?.status).toBe('in-flight');
	});

	// Superseding drops the entry, which also kills the timer. If the outage
	// record stayed 'active' the transcript card would tick "Failing for" upward
	// forever on a retry that is never coming, show "Next attempt: now…", and its
	// Stop button would be inert (cancelRetry early-returns without an entry).
	it('freezes the outage card when a fresh dispatch supersedes the retry', () => {
		setupSession('s15', 't1');
		seedSnapshot('s15', 't1');
		scheduleRetryForError('s15', 't1', quota());
		const outageId = getRetryEntry('s15', 't1')!.outageId;
		expect(getOutage(outageId)?.status).toBe('active');

		noteDispatch(
			's15',
			{ id: 'item-2', timestamp: 2, tabId: 't1', type: 'message', text: 'different' },
			deps
		);

		expect(getOutage(outageId)?.status).toBe('stopped');
		expect(getOutage(outageId)?.resolvedAt).toBe(NOW);
	});
});

// The green "Connection recovered" card and the red error banner were both on
// screen at once: the error listener deliberately keeps `tab.agentError` set
// during a retry so Stop can surface it, and nothing cleared it on success.
describe('clearing the error banner on recovery', () => {
	/** Put an error on the tab the way the agent-error listener does. */
	function setTabError(id: string, tabId: string, message: string) {
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s: any) =>
				s.id !== id
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t: any) =>
								t.id === tabId ? { ...t, agentError: err({ message }) } : t
							),
						}
			),
		} as any);
	}

	const tabError = (id: string, tabId: string) =>
		useSessionStore
			.getState()
			.sessions.find((s: any) => s.id === id)
			?.aiTabs.find((t: any) => t.id === tabId)?.agentError;

	it('clears the tab error when the resend settles', () => {
		setupSession('s17', 't1');
		seedSnapshot('s17', 't1');
		scheduleRetryForError('s17', 't1', quota());
		setTabError('s17', 't1', quota().message);
		retryNow('s17', 't1');

		clearRetryIfSettled('s17', 't1');

		expect(getRetryEntry('s17', 't1')).toBeUndefined();
		expect(tabError('s17', 't1')).toBeUndefined();
	});

	it('keeps a DIFFERENT error that arrived on the resend', () => {
		setupSession('s18', 't1');
		seedSnapshot('s18', 't1');
		scheduleRetryForError('s18', 't1', quota());
		retryNow('s18', 't1');
		// agent-error fires before process-exit, so a non-retryable failure on the
		// resend is already on the tab when the exit lands. It must survive.
		setTabError('s18', 't1', 'Permission denied');

		clearRetryIfSettled('s18', 't1');

		expect(tabError('s18', 't1')?.message).toBe('Permission denied');
	});

	it('leaves the tab alone when a retry is still scheduled', () => {
		setupSession('s19', 't1');
		seedSnapshot('s19', 't1');
		scheduleRetryForError('s19', 't1', quota());
		setTabError('s19', 't1', quota().message);

		// Still counting down - not settled, so nothing is cleared.
		clearRetryIfSettled('s19', 't1');

		expect(getRetryEntry('s19', 't1')?.status).toBe('scheduled');
		expect(tabError('s19', 't1')).toBeDefined();
	});
});

describe("dropping the provider's limit banner on recovery", () => {
	const BANNER = "You've hit your weekly limit · resets 10am (America/Chicago)";

	/** Lay out the transcript the error listener leaves: prompt, card, banner. */
	function seedOutageTranscript(id: string, tabId: string) {
		const outageId = getRetryEntry(id, tabId)!.outageId;
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s: any) =>
				s.id !== id
					? s
					: {
							...s,
							aiTabs: s.aiTabs.map((t: any) =>
								t.id !== tabId
									? t
									: {
											...t,
											logs: [
												{ id: 'u', timestamp: NOW, source: 'user', text: 'hi' },
												{
													id: 'card',
													timestamp: NOW,
													source: 'system',
													text: quota().message,
													retryOutageId: outageId,
												},
												{ id: 'banner', timestamp: NOW, source: 'stdout', text: BANNER },
											],
										}
							),
						}
			),
		} as any);
	}

	const logIds = (id: string, tabId: string) =>
		useSessionStore
			.getState()
			.sessions.find((s: any) => s.id === id)
			?.aiTabs.find((t: any) => t.id === tabId)
			?.logs.map((l: any) => l.id);

	it('removes the banner once the resend gets through', () => {
		setupSession('s30', 't1');
		seedSnapshot('s30', 't1');
		scheduleRetryForError('s30', 't1', quota());
		seedOutageTranscript('s30', 't1');
		retryNow('s30', 't1');

		clearRetryIfSettled('s30', 't1');

		expect(logIds('s30', 't1')).toEqual(['u', 'card']);
	});

	it('keeps the banner when the user stops the retry', () => {
		// Stopped means the limit still stands, so the banner is still true.
		setupSession('s31', 't1');
		seedSnapshot('s31', 't1');
		scheduleRetryForError('s31', 't1', quota());
		seedOutageTranscript('s31', 't1');

		cancelRetry('s31', 't1');

		expect(logIds('s31', 't1')).toEqual(['u', 'card', 'banner']);
	});
});

// Every outage resolution - recovered, stopped, or superseded - must persist
// exactly one resilience_events row for the Usage Dashboard. The funnel is
// resolveOutage, so all three paths are asserted through the public API.
describe('resilience event recording', () => {
	const recordMock = () =>
		(window as any).maestro.stats.recordResilience as ReturnType<typeof vi.fn>;

	beforeEach(() => recordMock().mockClear());

	it('records the failed provider after a selection or agent default change', () => {
		setupSession('ensemble-stats', 't1');
		noteDispatch(
			'ensemble-stats',
			{
				id: 'stats-failed',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'retry',
				turnSettings: { provider: 'codex' },
			},
			deps
		);
		scheduleRetryForError('ensemble-stats', 't1', quota());
		updateSessionWith('ensemble-stats', (session) => ({ ...session, toolType: 'opencode' }));
		cancelRetry('ensemble-stats', 't1');
		expect(recordMock()).toHaveBeenCalledWith(expect.objectContaining({ agentType: 'codex' }));
	});

	it('records a recovered outage when the resend settles', () => {
		setupSession('s20', 't1');
		seedSnapshot('s20', 't1');
		scheduleRetryForError('s20', 't1', quota());
		const outageId = getRetryEntry('s20', 't1')!.outageId;
		retryNow('s20', 't1');
		expect(recordMock()).not.toHaveBeenCalled(); // never while live

		clearRetryIfSettled('s20', 't1');

		expect(recordMock()).toHaveBeenCalledTimes(1);
		expect(recordMock()).toHaveBeenCalledWith(
			expect.objectContaining({
				id: outageId,
				sessionId: 's20',
				strategy: 'token-exhaustion',
				outcome: 'recovered',
				retries: 1,
			})
		);
	});

	it('records a stopped outage when the user cancels', () => {
		setupSession('s21', 't1');
		seedSnapshot('s21', 't1');
		scheduleRetryForError('s21', 't1', overload());

		cancelRetry('s21', 't1');

		expect(recordMock()).toHaveBeenCalledTimes(1);
		expect(recordMock()).toHaveBeenCalledWith(
			expect.objectContaining({ outcome: 'stopped', strategy: 'availability', retries: 0 })
		);
	});

	it('records a stopped outage when a new prompt supersedes the retry', () => {
		setupSession('s22', 't1');
		seedSnapshot('s22', 't1');
		scheduleRetryForError('s22', 't1', quota());

		noteDispatch(
			's22',
			{ id: 'item-2', timestamp: 2, tabId: 't1', type: 'message', text: 'moved on' },
			deps
		);

		expect(recordMock()).toHaveBeenCalledTimes(1);
		expect(recordMock()).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'stopped' }));
	});

	it('does not record on a reschedule (outage continues)', () => {
		setupSession('s23', 't1');
		seedSnapshot('s23', 't1');
		scheduleRetryForError('s23', 't1', overload());
		scheduleRetryForError('s23', 't1', overload()); // resend failed again

		expect(recordMock()).not.toHaveBeenCalled();
	});
});

describe('hasPendingRetry', () => {
	it('is true for the whole outage, including an in-flight resend', () => {
		setupSession('s16', 't1');
		seedSnapshot('s16', 't1');
		expect(hasPendingRetry('s16', 't1')).toBe(false);

		scheduleRetryForError('s16', 't1', quota());
		expect(hasPendingRetry('s16', 't1')).toBe(true);

		// An in-flight resend holds the queue too. It used to be excluded because
		// a live resend leaves the tab busy and a busy tab blocks the queue on its
		// own - which stops being true the moment the dispatch throws instead of
		// spawning: the tab and session go idle with the outage unresolved, and
		// everything queued behind the failed turn drains into the same wall.
		retryNow('s16', 't1');
		expect(getRetryEntry('s16', 't1')?.status).toBe('in-flight');
		expect(hasPendingRetry('s16', 't1')).toBe(true);

		// The hold ends when the outage does, not before.
		clearRetryIfSettled('s16', 't1');
		expect(hasPendingRetry('s16', 't1')).toBe(false);
	});

	it('is false for a tab with no retry at all', () => {
		expect(hasPendingRetry('nope', 'nope')).toBe(false);
	});
});

describe('outage records (transcript status card)', () => {
	it('scheduling creates an active outage keyed to the retry entry', () => {
		setupSession('o1', 't1');
		seedSnapshot('o1', 't1');
		scheduleRetryForError('o1', 't1', overload());

		const entry = getRetryEntry('o1', 't1');
		expect(entry?.outageId).toBeTruthy();
		const outage = getOutage(entry!.outageId);
		expect(outage).toMatchObject({
			sessionId: 'o1',
			tabId: 't1',
			strategy: 'availability',
			status: 'active',
			attempts: 0,
			startedAt: NOW,
		});
		expect(sessionHasActiveOutage('o1')).toBe(true);
	});

	// The outage card is the surface that has to explain WHICH limit was hit, so
	// the structured quota payload has to reach the record. See issue #1472.
	it('carries the provider quota detail onto the outage record', () => {
		setupSession('oq', 't1');
		seedSnapshot('oq', 't1');
		scheduleRetryForError(
			'oq',
			't1',
			err({
				message: "You've hit your session limit · resets 11:40am (America/Chicago)",
				parsedJson: {
					quotaLimits: {
						status: 'rejected',
						resetsAt: 1787416800,
						rateLimitType: 'five_hour',
						overageStatus: 'rejected',
						overageDisabledReason: 'out_of_credits',
					},
				},
			})
		);

		const outage = getOutage(getRetryEntry('oq', 't1')!.outageId)!;
		expect(outage.quota).toMatchObject({
			window: 'five_hour',
			status: 'rejected',
			overageDisabledReason: 'out_of_credits',
		});
	});

	it('leaves quota undefined when the provider sent no quota payload', () => {
		setupSession('oq2', 't1');
		seedSnapshot('oq2', 't1');
		scheduleRetryForError('oq2', 't1', quota());

		expect(getOutage(getRetryEntry('oq2', 't1')!.outageId)!.quota).toBeUndefined();
	});

	// A long outage can cross out of the 5-hour window and into the weekly one; a
	// card still naming the first sends the user to wait out a reset that already
	// happened.
	it('re-reads the quota detail on a reschedule instead of freezing the first one', () => {
		setupSession('oq3', 't1');
		seedSnapshot('oq3', 't1');
		const withWindow = (rateLimitType: string) =>
			err({
				message: "You've hit your session limit",
				parsedJson: { quotaLimits: { rateLimitType, status: 'rejected' } },
			});

		scheduleRetryForError('oq3', 't1', withWindow('five_hour'));
		const outageId = getRetryEntry('oq3', 't1')!.outageId;
		expect(getOutage(outageId)!.quota?.window).toBe('five_hour');

		vi.setSystemTime(NOW + 60_000);
		scheduleRetryForError('oq3', 't1', withWindow('seven_day'));
		expect(getOutage(outageId)!.quota?.window).toBe('seven_day');
	});

	it('preserves outageId and startedAt across backoff continuations, bumping attempts', () => {
		setupSession('o2', 't1');
		seedSnapshot('o2', 't1');
		scheduleRetryForError('o2', 't1', overload());
		const first = getRetryEntry('o2', 't1')!.outageId;

		// Advance time, then a failed resend re-schedules for the same key.
		vi.setSystemTime(NOW + 60_000);
		scheduleRetryForError('o2', 't1', overload());

		const entry = getRetryEntry('o2', 't1')!;
		expect(entry.outageId).toBe(first); // same outage
		expect(entry.startedAt).toBe(NOW); // first-failure time preserved
		const outage = getOutage(first)!;
		expect(outage.attempts).toBe(1);
		expect(outage.startedAt).toBe(NOW);
		expect(outage.status).toBe('active');
	});

	it('clearRetryIfSettled marks the outage recovered with a resolve time', () => {
		setupSession('o3', 't1');
		seedSnapshot('o3', 't1');
		scheduleRetryForError('o3', 't1', overload());
		const outageId = getRetryEntry('o3', 't1')!.outageId;
		retryNow('o3', 't1'); // → in-flight

		vi.setSystemTime(NOW + 5_000);
		clearRetryIfSettled('o3', 't1');

		const outage = getOutage(outageId)!;
		expect(outage.status).toBe('recovered');
		expect(outage.resolvedAt).toBe(NOW + 5_000);
		// Active retry entry is gone, but the outage record persists for the card.
		expect(getRetryEntry('o3', 't1')).toBeUndefined();
		expect(sessionHasActiveOutage('o3')).toBe(false);
	});

	// A resend that got through used to stay "Failing for… / Next attempt: now…"
	// for the whole turn, because only process exit resolved the outage.
	it('noteRetryProgress marks an in-flight outage recovered before exit', () => {
		setupSession('o3b', 't1');
		seedSnapshot('o3b', 't1');
		scheduleRetryForError('o3b', 't1', quota());
		const outageId = getRetryEntry('o3b', 't1')!.outageId;
		retryNow('o3b', 't1'); // → in-flight

		vi.setSystemTime(NOW + 2_000);
		noteRetryProgress('o3b', 't1');

		const outage = getOutage(outageId)!;
		expect(outage.status).toBe('recovered');
		expect(outage.resolvedAt).toBe(NOW + 2_000);
		expect(getRetryEntry('o3b', 't1')).toBeUndefined();
		expect(sessionHasActiveOutage('o3b')).toBe(false);

		// The exit that follows finds nothing left to settle.
		vi.setSystemTime(NOW + 60_000);
		clearRetryIfSettled('o3b', 't1');
		expect(getOutage(outageId)!.resolvedAt).toBe(NOW + 2_000);
	});

	it('noteRetryProgress ignores a retry still counting down', () => {
		setupSession('o3c', 't1');
		seedSnapshot('o3c', 't1');
		scheduleRetryForError('o3c', 't1', quota());
		const outageId = getRetryEntry('o3c', 't1')!.outageId;

		noteRetryProgress('o3c', 't1');

		expect(getOutage(outageId)!.status).toBe('active');
		expect(getRetryEntry('o3c', 't1')?.status).toBe('scheduled');
	});

	it('a failure after the resend recovered starts a new outage', () => {
		setupSession('o3d', 't1');
		seedSnapshot('o3d', 't1');
		scheduleRetryForError('o3d', 't1', overload());
		const first = getRetryEntry('o3d', 't1')!.outageId;
		retryNow('o3d', 't1');
		noteRetryProgress('o3d', 't1');

		scheduleRetryForError('o3d', 't1', overload());

		const entry = getRetryEntry('o3d', 't1')!;
		expect(entry.outageId).not.toBe(first);
		expect(entry.attempt).toBe(0);
		expect(getOutage(first)!.status).toBe('recovered');
	});

	// Profile switch → resend hits "No conversation found" → exit used to paint
	// the card "Connection recovered." above the session-not-found error.
	it('failInFlightRetry ends an in-flight outage as failed, and exit does not recover it', () => {
		setupSession('o3e', 't1');
		seedSnapshot('o3e', 't1');
		scheduleRetryForError('o3e', 't1', quota());
		const outageId = getRetryEntry('o3e', 't1')!.outageId;
		retryNow('o3e', 't1'); // → in-flight

		failInFlightRetry('o3e', 't1', 'Session not found.');
		clearRetryIfSettled('o3e', 't1');

		const outage = getOutage(outageId)!;
		expect(outage.status).toBe('failed');
		expect(outage.failureMessage).toBe('Session not found.');
		expect(getRetryEntry('o3e', 't1')).toBeUndefined();
	});

	it('failInFlightRetry ignores a retry still counting down', () => {
		setupSession('o3f', 't1');
		seedSnapshot('o3f', 't1');
		scheduleRetryForError('o3f', 't1', quota());
		const outageId = getRetryEntry('o3f', 't1')!.outageId;

		failInFlightRetry('o3f', 't1', 'Session not found.');

		expect(getOutage(outageId)!.status).toBe('active');
		expect(getRetryEntry('o3f', 't1')?.status).toBe('scheduled');
	});

	it('cancelRetry marks the outage stopped', () => {
		setupSession('o4', 't1');
		seedSnapshot('o4', 't1');
		scheduleRetryForError('o4', 't1', overload());
		const outageId = getRetryEntry('o4', 't1')!.outageId;

		cancelRetry('o4', 't1');

		const outage = getOutage(outageId)!;
		expect(outage.status).toBe('stopped');
		expect(outage.resolvedAt).toBe(NOW);
		expect(sessionHasActiveOutage('o4')).toBe(false);
	});
});

describe('replayAfterAuth', () => {
	// The user's ask: after re-authenticating once, the work that died on the
	// expired token comes back on its own. `auth_expired` is deliberately
	// non-retryable on a timer (only a human can fix it), so this replay hangs
	// off the human's login instead.
	it('resends the snapshotted turn for each failed tab', () => {
		setupSession('sess-1', 'tab-1');
		seedSnapshot('sess-1', 'tab-1');

		replayAfterAuth('sess-1', ['tab-1']);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem).toHaveBeenCalledWith(
			'sess-1',
			expect.objectContaining({ text: 'hi', tabId: 'tab-1' }),
			deps
		);
	});

	it('replays every failed tab of a multi-tab agent', () => {
		setupTabs('sess-1', ['tab-1', 'tab-2']);
		seedSnapshot('sess-1', 'tab-1');
		noteDispatch(
			'sess-1',
			{ id: 'item-2', timestamp: 2, tabId: 'tab-2', type: 'message', text: 'second' },
			deps
		);

		replayAfterAuth('sess-1', ['tab-1', 'tab-2']);

		expect(processQueuedItem).toHaveBeenCalledTimes(2);
	});

	// Every tab has a snapshot, including ones whose last turn succeeded.
	// Replaying those would put a message the user never asked for on the wire.
	it('replays only the tabs it was given', () => {
		setupSession('sess-1', 'tab-1');
		seedSnapshot('sess-1', 'tab-1');
		noteDispatch(
			'sess-1',
			{ id: 'item-2', timestamp: 2, tabId: 'tab-healthy', type: 'message', text: 'fine' },
			deps
		);

		replayAfterAuth('sess-1', ['tab-1']);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem).not.toHaveBeenCalledWith(
			'sess-1',
			expect.objectContaining({ tabId: 'tab-healthy' }),
			expect.anything()
		);
	});

	// Snapshots are in memory only, so an app restart between the failure and
	// the login leaves nothing to replay. (Distinct ids because the snapshot map
	// is module-scoped and outlives the store resets in beforeEach.)
	it('does nothing for a tab with no snapshot', () => {
		setupSession('sess-fresh', 'tab-fresh');

		expect(() => replayAfterAuth('sess-fresh', ['tab-fresh'])).not.toThrow();
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('replays the remaining tabs when one has no snapshot', () => {
		setupSession('sess-1', 'tab-1');
		seedSnapshot('sess-1', 'tab-1');

		replayAfterAuth('sess-1', ['tab-never-dispatched', 'tab-1']);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// A `resend` outage parks the failed turn back in the execution queue
	// (holdFailedItemInQueue), so by the time the login lands the work is already
	// accounted for. The replay must then cancel the timer and NOT dispatch: the
	// queue owns that item and drains it on the tab's next idle render, and a
	// direct replay on top of it would send one ask twice - which is exactly what
	// applyReplayDispatch's `already-queued` refusal exists to prevent.
	it('supersedes a pending auto-retry on the same tab', () => {
		setupSession('sess-1', 'tab-1');
		seedSnapshot('sess-1', 'tab-1');
		scheduleRetryForError('sess-1', 'tab-1', overload());
		expect(getRetryEntry('sess-1', 'tab-1')).toBeDefined();

		replayAfterAuth('sess-1', ['tab-1']);

		// We are dispatching that work right now; the timer must not fire it again.
		expect(getRetryEntry('sess-1', 'tab-1')).toBeUndefined();
		vi.runAllTimers();
		expect(processQueuedItem).not.toHaveBeenCalled();
		// Still there, exactly once, and runnable - so it is dispatched, not lost.
		const queue =
			useSessionStore.getState().sessions.find((s) => s.id === 'sess-1')?.executionQueue ?? [];
		expect(queue.filter((i) => i.tabId === 'tab-1')).toHaveLength(1);
		expect(queue[0].paused).toBeFalsy();
	});

	it('keeps replaying after a dispatch throws', () => {
		setupTabs('sess-1', ['tab-1', 'tab-2']);
		seedSnapshot('sess-1', 'tab-1');
		noteDispatch(
			'sess-1',
			{ id: 'item-2', timestamp: 2, tabId: 'tab-2', type: 'message', text: 'second' },
			deps
		);
		processQueuedItem.mockRejectedValueOnce(new Error('spawn failed'));

		expect(() => replayAfterAuth('sess-1', ['tab-1', 'tab-2'])).not.toThrow();
		expect(processQueuedItem).toHaveBeenCalledTimes(2);
	});

	// The bug this path exists to fix: a replayed turn used to spawn a real
	// process while its tab still read idle, so nothing pulsed, nothing counted,
	// and nothing appeared in the transcript. The user concluded the resume had
	// done nothing and re-sent by hand - which queued behind the invisible turn
	// and then ran the same prompt a second time.
	it('marks the tab and the agent busy before dispatching', () => {
		setupSession('sess-busy', 'tab-1');
		seedSnapshot('sess-busy', 'tab-1');

		replayAfterAuth('sess-busy', ['tab-1']);

		const session = useSessionStore.getState().sessions.find((s) => s.id === 'sess-busy')!;
		expect(session.state).toBe('busy');
		expect(session.busySource).toBe('ai');
		expect(session.thinkingStartTime).toBe(NOW);
		const tab = session.aiTabs.find((t) => t.id === 'tab-1')!;
		expect(tab.state).toBe('busy');
		expect(tab.thinkingStartTime).toBe(NOW);
	});

	it('says in the transcript that the turn was re-sent', () => {
		setupSession('sess-note', 'tab-1');
		seedSnapshot('sess-note', 'tab-1');

		replayAfterAuth('sess-note', ['tab-1']);

		const tab = useSessionStore
			.getState()
			.sessions.find((s) => s.id === 'sess-note')!
			.aiTabs.find((t) => t.id === 'tab-1')!;
		const last = tab.logs[tab.logs.length - 1];
		expect(last.source).toBe('system');
		expect(last.text).toContain('Re-sent after re-authentication');
		// NOT a second copy of the user's message: the original send already wrote
		// one before the turn died.
		expect(tab.logs.filter((l) => l.source === 'user' && l.text === 'hi')).toHaveLength(0);
	});

	it('settles the tab when the dispatch throws, so nothing blinks forever', async () => {
		setupSession('sess-throw', 'tab-1');
		seedSnapshot('sess-throw', 'tab-1');
		processQueuedItem.mockRejectedValueOnce(new Error('spawn failed'));

		replayAfterAuth('sess-throw', ['tab-1']);
		await vi.runAllTimersAsync();

		const session = useSessionStore.getState().sessions.find((s) => s.id === 'sess-throw')!;
		expect(session.aiTabs.find((t) => t.id === 'tab-1')!.state).toBe('idle');
		expect(session.state).toBe('idle');
	});

	// A second spawn on one tab key makes the main process KILL the live one, so
	// a replay must never race a turn that is already running there.
	it('does not replay onto a tab that is already mid-turn', () => {
		setupSession('sess-live', 'tab-1');
		seedSnapshot('sess-live', 'tab-1');
		useSessionStore.setState({
			sessions: useSessionStore
				.getState()
				.sessions.map((s) =>
					s.id === 'sess-live'
						? { ...s, aiTabs: s.aiTabs.map((t) => ({ ...t, state: 'busy' as const })) }
						: s
				),
		} as any);

		replayAfterAuth('sess-live', ['tab-1']);

		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	// Both copies exist because the failed turn was invisible: the user re-sent
	// by hand while the resume still held the snapshot. Running both spends two
	// turns on one question and lands two sets of edits.
	it('skips the replay when the user already re-sent the same prompt', () => {
		setupSession('sess-dup', 'tab-1');
		seedSnapshot('sess-dup', 'tab-1');
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) =>
				s.id === 'sess-dup'
					? {
							...s,
							executionQueue: [
								{ id: 'user-copy', timestamp: 5, tabId: 'tab-1', type: 'message', text: 'hi' },
							],
						}
					: s
			),
		} as any);

		replayAfterAuth('sess-dup', ['tab-1']);

		expect(processQueuedItem).not.toHaveBeenCalled();
		// The user's own copy is untouched - it drains through the normal queue.
		const session = useSessionStore.getState().sessions.find((s) => s.id === 'sess-dup')!;
		expect(session.executionQueue).toHaveLength(1);
		expect(session.state).not.toBe('busy');
	});

	it('notes provider CLI install rather than re-auth when replayed with reason install', () => {
		setupSession('sess-install', 'tab-1');
		seedSnapshot('sess-install', 'tab-1');

		replayAfterAuth('sess-install', ['tab-1'], 'install');

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		const tab = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(tab.logs.some((l: any) => l.text === 'Re-sent after installing provider CLI.')).toBe(
			true
		);
	});

	// No fallback onto the active tab: processQueuedItem refuses an item whose
	// own tab is gone, so marking another tab busy for it would leave that tab
	// pulsing with no turn behind it (see applyReplayDispatch).
	it('does not move an auth replay onto the active tab when the original tab was closed', () => {
		setupSession('sess-closed-tab', 'tab-other');
		seedSnapshot('sess-closed-tab', 'tab-closed');

		replayAfterAuth('sess-closed-tab', ['tab-closed']);

		expect(processQueuedItem).not.toHaveBeenCalled();
		const tab = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(tab.id).toBe('tab-other');
		expect(tab.state).not.toBe('busy');
		expect(tab.logs.some((l: any) => l.text === 'Re-sent after re-authentication.')).toBe(false);
	});

	it('notifies and does not fall back to the active tab on install replay if the tab closes during persisted snapshot read', async () => {
		resetPersistedSnapshotsForTests();
		setupTabs('sess-persisted-install', ['tab-1', 'tab-other']);
		useNotificationStore.setState({ toasts: [] } as any);

		let resolveSettingsGet!: (value: unknown) => void;
		const settingsGet = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveSettingsGet = resolve;
				})
		);
		const settingsSet = vi.fn().mockResolvedValue(undefined);
		const prevSettings = (window as any).maestro?.settings;
		(window as any).maestro = {
			...(window as any).maestro,
			settings: { get: settingsGet, set: settingsSet },
		};

		try {
			replayAfterAuth('sess-persisted-install', ['tab-1'], 'install');

			// Close tab-1 while loadPersistedSnapshots is awaiting settings.get.
			setupTabs('sess-persisted-install', ['tab-other']);
			resolveSettingsGet({
				'sess-persisted-install:tab-1': {
					item: { id: 'item-p', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'hi' },
					deps,
					savedAt: NOW,
				},
			});

			await vi.waitFor(() => {
				const toasts = useNotificationStore.getState().toasts;
				expect(toasts.some((t) => t.color === 'yellow' && t.title === 'Nothing to resend')).toBe(
					true
				);
			});
			expect(processQueuedItem).not.toHaveBeenCalled();
		} finally {
			resetPersistedSnapshotsForTests();
			(window as any).maestro = { ...(window as any).maestro, settings: prevSettings };
		}
	});
});

/**
 * Auth replay snapshots live in the settings file, so every byte in them is paid
 * on each settings write and each sync read. A field file carried 1.7 MB of
 * them: two entries days past their TTL (only ever filtered in memory), each
 * holding the whole custom-command list and conductor profile.
 */
describe('persisted auth replay snapshots', () => {
	const HOUR = 60 * 60 * 1000;
	const ship = { command: '/ship', description: 'Ship', prompt: 'ship {{CONDUCTOR_PROFILE}}' };
	const bigDeps = {
		conductorProfile: 'a long conductor profile',
		customAICommands: [ship, { command: '/other', description: 'Other', prompt: 'x'.repeat(5000) }],
		speckitCommands: [{ command: '/speckit.plan', description: 'Plan', prompt: 'plan' }],
		openspecCommands: [],
		bmadCommands: [],
	} as unknown as ProcessQueuedItemDeps;
	const message = (tabId: string) => ({
		id: 'item-m',
		timestamp: 1,
		tabId,
		type: 'message' as const,
		text: 'hi',
	});
	const command = (tabId: string) => ({
		id: 'item-c',
		timestamp: 1,
		tabId,
		type: 'command' as const,
		command: '/ship',
		text: '/ship',
	});

	let settingsGet: ReturnType<typeof vi.fn>;
	let settingsSet: ReturnType<typeof vi.fn>;
	let prevSettings: unknown;

	function onDisk(value: unknown) {
		settingsGet.mockResolvedValue(value);
	}

	beforeEach(() => {
		resetPersistedSnapshotsForTests();
		settingsGet = vi.fn().mockResolvedValue(undefined);
		settingsSet = vi.fn().mockResolvedValue(undefined);
		prevSettings = (window as any).maestro?.settings;
		(window as any).maestro = {
			...(window as any).maestro,
			settings: { get: settingsGet, set: settingsSet },
		};
	});

	afterEach(() => {
		resetPersistedSnapshotsForTests();
		(window as any).maestro = { ...(window as any).maestro, settings: prevSettings };
	});

	it('writes the pruned set back when an entry has expired', async () => {
		const live = { item: message('tab-1'), savedAt: NOW - HOUR };
		onDisk({
			'sess:tab-1': live,
			'sess:tab-old': { item: message('tab-old'), savedAt: NOW - 25 * HOUR },
		});

		await prunePersistedSnapshots();

		expect(settingsSet).toHaveBeenCalledTimes(1);
		expect(settingsSet).toHaveBeenCalledWith('authReplaySnapshots', { 'sess:tab-1': live });
	});

	it('empties the key when every entry has expired', async () => {
		onDisk({ 'sess:tab-old': { item: message('tab-old'), savedAt: NOW - 48 * HOUR } });

		await prunePersistedSnapshots();

		expect(settingsSet).toHaveBeenCalledWith('authReplaySnapshots', {});
	});

	it('leaves the settings file alone when nothing has expired', async () => {
		onDisk({ 'sess:tab-1': { item: message('tab-1'), savedAt: NOW - HOUR } });

		await prunePersistedSnapshots();
		await prunePersistedSnapshots();

		expect(settingsGet).toHaveBeenCalledTimes(1);
		expect(settingsSet).not.toHaveBeenCalled();
	});

	it('persists a plain message without any deps', async () => {
		setupSession('sess-pm', 'tab-1');
		noteDispatch('sess-pm', message('tab-1'), bigDeps);

		await persistDispatchSnapshotForAuth('sess-pm', 'tab-1');

		const written = settingsSet.mock.calls[0][1]['sess-pm:tab-1'];
		expect(written).toEqual({ item: expect.objectContaining({ text: 'hi' }), savedAt: NOW });
		expect(written).not.toHaveProperty('deps');
	});

	it('persists only the definition a command replay needs', async () => {
		setupSession('sess-pc', 'tab-1');
		noteDispatch('sess-pc', command('tab-1'), bigDeps);

		await persistDispatchSnapshotForAuth('sess-pc', 'tab-1');

		expect(settingsSet.mock.calls[0][1]['sess-pc:tab-1'].deps).toEqual({
			conductorProfile: 'a long conductor profile',
			customAICommands: [ship],
			speckitCommands: [],
			openspecCommands: [],
			bmadCommands: [],
		});
	});

	it('replays a persisted message against the live deps', async () => {
		setupSession('sess-rm', 'tab-1');
		registerDispatchDepsProvider(() => bigDeps);
		onDisk({ 'sess-rm:tab-1': { item: message('tab-1'), savedAt: NOW - HOUR } });

		replayAfterAuth('sess-rm', ['tab-1']);

		await vi.waitFor(() => expect(processQueuedItem).toHaveBeenCalledTimes(1));
		expect(processQueuedItem).toHaveBeenCalledWith(
			'sess-rm',
			expect.objectContaining({ text: 'hi', tabId: 'tab-1' }),
			bigDeps
		);
	});

	it('replays a persisted command with its send-time definition over the live deps', async () => {
		setupSession('sess-rc', 'tab-1');
		const edited = { ...ship, prompt: 'edited while signing back in' };
		registerDispatchDepsProvider(() => ({ ...bigDeps, customAICommands: [edited] }));
		const savedDeps = {
			conductorProfile: 'send-time profile',
			customAICommands: [ship],
			speckitCommands: [],
			openspecCommands: [],
			bmadCommands: [],
		};
		onDisk({ 'sess-rc:tab-1': { item: command('tab-1'), deps: savedDeps, savedAt: NOW - HOUR } });

		replayAfterAuth('sess-rc', ['tab-1']);

		await vi.waitFor(() => expect(processQueuedItem).toHaveBeenCalledTimes(1));
		expect(processQueuedItem.mock.calls[0][2]).toEqual(savedDeps);
	});
});

/**
 * The queue is the record of what is still owed.
 *
 * A deep queue that hits a quota wall must finish the turn that failed BEFORE
 * anything behind it runs, and must still be owed that turn after a quit. Both
 * properties come from the failed prompt physically sitting at the head of
 * `executionQueue` while the outage lasts, rather than only in the in-memory
 * snapshot map.
 */
describe('queue durability across an outage', () => {
	const queuedItem = (id: string, tabId: string, text: string) => ({
		id,
		timestamp: 1,
		tabId,
		type: 'message' as const,
		text,
	});

	function sessionQueue(): string[] {
		return (useSessionStore.getState().sessions[0].executionQueue ?? []).map((i: any) => i.id);
	}

	it('puts the failed turn back at the head of its tab queue', () => {
		setupSession('q1', 't1', {
			executionQueue: [queuedItem('item-2', 't1', '2'), queuedItem('item-3', 't1', '3')],
		});
		seedSnapshot('q1', 't1'); // dispatches 'item-1'

		scheduleRetryForError('q1', 't1', quota());

		// Ahead of everything the user queued behind it, in its original order.
		expect(sessionQueue()).toEqual(['item-1', 'item-2', 'item-3']);
	});

	it('does not reorder another tab work', () => {
		setupSession('q2', 't2', {
			executionQueue: [queuedItem('other-1', 'tOther', 'x'), queuedItem('item-2', 't2', '2')],
		});
		noteDispatch('q2', queuedItem('item-1', 't2', '1'), deps);

		scheduleRetryForError('q2', 't2', quota());

		// Inserted at the head of ITS tab's work, not the head of the queue.
		expect(sessionQueue()).toEqual(['other-1', 'item-1', 'item-2']);
	});

	it('takes the held copy back out when the resend goes', () => {
		setupSession('q3', 't1', { executionQueue: [queuedItem('item-2', 't1', '2')] });
		seedSnapshot('q3', 't1');
		scheduleRetryForError('q3', 't1', quota());
		expect(sessionQueue()).toEqual(['item-1', 'item-2']);

		retryNow('q3', 't1');

		// Exactly one copy exists at a time: the queue slot is released the moment
		// the prompt is handed to the dispatcher, or it would be sent twice.
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(sessionQueue()).toEqual(['item-2']);
	});

	it('re-queues and reschedules when the resend cannot be dispatched', async () => {
		setupSession('q4', 't1', { executionQueue: [queuedItem('item-2', 't1', '2')] });
		seedSnapshot('q4', 't1');
		scheduleRetryForError('q4', 't1', quota());
		processQueuedItem.mockRejectedValueOnce(new Error('Agent process already running'));

		retryNow('q4', 't1');
		await vi.waitFor(() => expect(getRetryEntry('q4', 't1')?.status).toBe('scheduled'));

		// The prompt is back in line and the entry is back on a timer. Leaving it
		// in-flight would strand the turn and, because the queue holds while an
		// entry exists, everything behind it too.
		expect(sessionQueue()).toEqual(['item-1', 'item-2']);
		expect(hasPendingRetry('q4', 't1')).toBe(true);
	});

	it('holds the queue for the whole outage and releases it on recovery', () => {
		setupSession('q5', 't1', { executionQueue: [queuedItem('item-2', 't1', '2')] });
		seedSnapshot('q5', 't1');

		scheduleRetryForError('q5', 't1', quota());
		expect(hasPendingRetry('q5', 't1')).toBe(true);

		retryNow('q5', 't1');
		expect(hasPendingRetry('q5', 't1')).toBe(true); // in-flight still holds

		clearRetryIfSettled('q5', 't1');
		expect(hasPendingRetry('q5', 't1')).toBe(false); // recovered: queue drains
	});

	it('drops the held prompt but keeps the queue held after the user stops the retry', () => {
		setupSession('q6', 't1', {
			executionQueue: [queuedItem('item-2', 't1', '2')],
			aiTabs: [createMockAITab({ id: 't1', agentError: quota() })],
		});
		seedSnapshot('q6', 't1');
		scheduleRetryForError('q6', 't1', quota());

		cancelRetry('q6', 't1');

		// Stop means "do not send that again": the parked copy of the failed
		// prompt leaves the queue. The session enters the blocking error state,
		// which every dispatch path already refuses to run in, so the work behind
		// it does not drain into the wall the user just stopped retrying against.
		const session = useSessionStore.getState().sessions[0];
		expect(session.state).toBe('error');
		expect(session.agentErrorTabId).toBe('t1');
		expect(sessionQueue()).toEqual(['item-2']);
	});

	// Parity R62: Stop on a message kept for a lost link leaves the agent Ready, as a local agent
	// and a hosted one read: the outage dialog says what is down, nothing in the agent is the
	// user's to fix. The stopped card stays; the tab's copy of the link error goes with it.
	it.each(['ssh', 'hosted'] as const)(
		'leaves a %s agent Ready after Stop on a message kept for a lost link (R62)',
		(mode) => {
			const linkDown = err({
				type: 'network_error',
				message: 'SSH connection failed: Connection refused',
				sshRemoteId: 'r1',
			});
			useSessionStore.setState({
				sessions: [
					createModeSession(mode, {
						id: 'q7',
						state: 'idle',
						activeTabId: 't1',
						aiTabs: [createMockAITab({ id: 't1', agentError: linkDown })],
					}),
				],
			} as any);
			seedSnapshot('q7', 't1');
			expect(scheduleRetryForError('q7', 't1', linkDown)).toBe(true);
			const outageId = getRetryEntry('q7', 't1')!.outageId;

			cancelRetry('q7', 't1');

			const session = useSessionStore.getState().sessions[0];
			expect(session.state).not.toBe('error');
			expect(session.agentError).toBeUndefined();
			expect(session.agentErrorTabId).toBeUndefined();
			expect(session.aiTabs[0].agentError).toBeUndefined();
			expect(useRetryStore.getState().outages[outageId]?.status).toBe('stopped');
		}
	);
});

/**
 * "I changed the provider - just go."
 *
 * Re-pointing the agent at something that can answer is the user answering the
 * question the countdown is asking, so the retry fires immediately instead of
 * waiting out a reset that no longer applies to it.
 */
describe('provider change during an outage', () => {
	it('watches the captured provider slot without reacting to another tab or agent default', () => {
		setupTabs('ensemble-retry', ['t1', 't2'], { toolType: 'claude-code' });
		updateSessionWith('ensemble-retry', (session) => ({
			...session,
			aiTabs: session.aiTabs.map((tab) =>
				tab.id === 't1' ? { ...tab, tabProvider: 'codex', customModel: 'gpt-a' } : tab
			),
		}));
		noteDispatch(
			'ensemble-retry',
			{
				id: 'ensemble-failed',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'retry',
				turnSettings: { provider: 'codex', model: 'gpt-a' },
			},
			deps
		);
		scheduleRetryForError('ensemble-retry', 't1', quota());
		updateSessionWith('ensemble-retry', (session) => ({
			...session,
			customModel: 'another-claude',
			aiTabs: session.aiTabs.map((tab) =>
				tab.id === 't2' ? { ...tab, customModel: 'sibling' } : tab
			),
		}));
		expect(processQueuedItem).not.toHaveBeenCalled();
		updateSessionWith('ensemble-retry', (session) => ({
			...session,
			aiTabs: session.aiTabs.map((tab) =>
				tab.id === 't1' ? { ...tab, customModel: 'gpt-b' } : tab
			),
		}));
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem.mock.calls[0][1].turnSettings).toMatchObject({
			provider: 'codex',
			model: 'gpt-b',
		});
	});

	it('retries when the captured provider account changes, including a parked provider', () => {
		setupSession('ensemble-account', 't1', {
			toolType: 'claude-code',
			providerOverrides: { codex: { customEnvVars: { CODEX_HOME: '/accounts/old' } } },
		});
		noteDispatch(
			'ensemble-account',
			{
				id: 'account-failed',
				timestamp: 1,
				tabId: 't1',
				type: 'message',
				text: 'retry',
				turnSettings: { provider: 'codex' },
			},
			deps
		);
		scheduleRetryForError('ensemble-account', 't1', quota());
		updateSessionWith('ensemble-account', (session) => ({
			...session,
			providerOverrides: { codex: { customEnvVars: { CODEX_HOME: '/accounts/new' } } },
		}));
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem.mock.calls[0][1].turnSettings.provider).toBe('codex');
	});

	it('fires the waiting retry when the model changes', () => {
		setupSession('p1', 't1', { customModel: 'opus' });
		seedSnapshot('p1', 't1');
		scheduleRetryForError('p1', 't1', quota());
		expect(processQueuedItem).not.toHaveBeenCalled();

		useSessionStore.setState({
			sessions: [{ ...useSessionStore.getState().sessions[0], customModel: 'sonnet' }],
		} as any);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('fires when the Claude token source changes', () => {
		setupSession('p2', 't1', { enableMaestroP: true, maestroPMode: 'interactive' });
		seedSnapshot('p2', 't1');
		scheduleRetryForError('p2', 't1', quota());

		useSessionStore.setState({
			sessions: [{ ...useSessionStore.getState().sessions[0], enableMaestroP: false }],
		} as any);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('ignores changes that do not decide who answers', () => {
		setupSession('p3', 't1', { customModel: 'opus' });
		seedSnapshot('p3', 't1');
		scheduleRetryForError('p3', 't1', quota());

		useSessionStore.setState({
			sessions: [{ ...useSessionStore.getState().sessions[0], name: 'renamed' }],
		} as any);

		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('stops watching once the outage is over', () => {
		setupSession('p4', 't1', { customModel: 'opus' });
		seedSnapshot('p4', 't1');
		scheduleRetryForError('p4', 't1', quota());
		cancelRetry('p4', 't1');

		useSessionStore.setState({
			sessions: [{ ...useSessionStore.getState().sessions[0], customModel: 'sonnet' }],
		} as any);

		expect(processQueuedItem).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Token exhaustion spins until the quota comes back
// ============================================================================

describe('token-exhaustion outage - spin, not sleep', () => {
	/** The real Claude notice, with an authoritative reset five hours out. */
	function quotaWithReset(resetInMs: number) {
		return err({
			message: "You've hit your session limit · resets 8pm (America/Chicago)",
			parsedJson: {
				error: 'rate_limit',
				quotaLimits: {
					status: 'rejected',
					resetsAt: Math.floor((NOW + resetInMs) / 1000),
					rateLimitType: 'five_hour',
				},
			},
		} as Partial<AgentError> & { message: string });
	}

	/**
	 * Run the outage forward, refusing every probe, and report how many resends
	 * were actually attempted. Mirrors the live loop: the agent-error listener
	 * reschedules on each failure, which is what advances `attempt`, and the
	 * refused probe's process then exits, which idles its tab.
	 */
	async function spinRefusing(error: AgentError, forMs: number): Promise<number> {
		const step = 5 * 1000;
		for (let elapsed = 0; elapsed < forMs; elapsed += step) {
			const before = processQueuedItem.mock.calls.length;
			await vi.advanceTimersByTimeAsync(step);
			// Every probe that fired is refused again, exactly as the provider does
			// while the quota is still out.
			for (let i = before; i < processQueuedItem.mock.calls.length; i++) {
				scheduleRetryForError('s1', 't1', error);
				updateSessionWith('s1', (s) => settleTabThinkingState(s, 't1'));
			}
		}
		return processQueuedItem.mock.calls.length;
	}

	// The observed failure: a 2h26m outage that "cleared after 0 retries" - one
	// attempt, at the very end, with no idea what was true at any point between.
	it('keeps probing all the way through a multi-hour reset window', async () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		const error = quotaWithReset(5 * 60 * 60 * 1000);

		expect(scheduleRetryForError('s1', 't1', error)).toBe(true);
		const probes = await spinRefusing(error, 60 * 60 * 1000);

		// Several probes across the hour, not one at the end of five hours. The
		// upper bound is the other half of the promise: after two quick probes the
		// cadence is the 15-minute floor, so an hour buys about five attempts
		// rather than the 60+ a one-a-minute poll produced.
		expect(probes).toBeGreaterThanOrEqual(4);
		expect(probes).toBeLessThan(10);
		expect(getRetryEntry('s1', 't1')?.status).toBe('scheduled');
		expect(getOutage(getRetryEntry('s1', 't1')!.outageId)?.status).toBe('active');
	});

	it('recovers the moment the quota returns, without waiting for the reset', async () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		const error = quotaWithReset(5 * 60 * 60 * 1000);
		scheduleRetryForError('s1', 't1', error);

		// The account is topped up (or swapped) ten minutes in. The next probe
		// succeeds, and nothing reschedules it.
		await spinRefusing(error, 10 * 60 * 1000);
		const before = processQueuedItem.mock.calls.length;
		// One floor interval, since that is the spacing once the two quick probes
		// are behind us. The point of the test is that recovery is noticed by the
		// NEXT probe, not that the probe is soon.
		await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
		expect(processQueuedItem.mock.calls.length).toBeGreaterThan(before);

		// The successful resend settles on process exit, as the exit listener does.
		clearRetryIfSettled('s1', 't1');
		expect(getRetryEntry('s1', 't1')).toBeUndefined();
		// Well inside the five-hour window the notice advertised.
		expect(Date.now()).toBeLessThan(NOW + 30 * 60 * 1000);
	});

	it('goes on probing when the advertised reset comes and goes', async () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		// The provider said two minutes. It lied, or it meant a different window.
		const error = quotaWithReset(2 * 60 * 1000);
		scheduleRetryForError('s1', 't1', error);

		const probes = await spinRefusing(error, 10 * 60 * 1000);

		// A reset in the past is not a reason to stop asking. The count is small
		// because the floor governs once the advertised window has gone by; what
		// matters is that it is not zero and the entry is still scheduled.
		expect(probes).toBeGreaterThanOrEqual(3);
		expect(getRetryEntry('s1', 't1')?.status).toBe('scheduled');
	});

	it('never sleeps past a reset it can read', () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		// A reset closer than the poll cadence: the probe lands ON it (plus the
		// standard cushion) rather than a cadence tick after it.
		scheduleRetryForError('s1', 't1', quotaWithReset(5 * 1000));

		expect(getRetryEntry('s1', 't1')?.nextRetryAt).toBe(NOW + 5 * 1000 + RESET_TIME_BUFFER_MS);
	});

	it('probes on the poll cadence when no reset can be read at all', () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		// A bare "Usage limit reached" carries no time. This used to mean a blind
		// one-hour sleep.
		scheduleRetryForError('s1', 't1', quota());

		expect(getRetryEntry('s1', 't1')?.nextRetryAt).toBe(NOW + 15 * 1000);
	});

	it('counts every probe on the outage record', async () => {
		setupSession('s1', 't1');
		seedSnapshot('s1', 't1');
		const error = quotaWithReset(60 * 60 * 1000);
		scheduleRetryForError('s1', 't1', error);
		const outageId = getRetryEntry('s1', 't1')!.outageId;

		await spinRefusing(error, 5 * 60 * 1000);

		// The card reads "cleared after N retries"; N is now the truth rather
		// than the 0 a single sleep always reported. Five minutes covers the two
		// quick probes, with the third due at the 15-minute floor.
		expect(getOutage(outageId)!.attempts).toBeGreaterThanOrEqual(2);
	});
});

// ============================================================================
// Direct spawns snapshot through noteDirectDispatch
// ============================================================================

// The 2026-09-10 incident: a message typed into an IDLE tab spawns directly
// instead of going through agentStore.processQueuedItem, so it never called
// noteDispatch. It hit the weekly limit, scheduleRetryForError found no snapshot,
// logged "No prompt snapshot to resend; falling back to modal", and the retry
// loop never started.
describe('noteDirectDispatch', () => {
	const weekly = () =>
		err({
			message: "You've hit your weekly limit · resets 10am (America/Chicago)",
			parsedJson: {
				error: 'rate_limit',
				quotaLimits: { status: 'rejected', rateLimitType: 'seven_day' },
			},
		} as Partial<AgentError> & { message: string });

	const providerDeps = {
		conductorProfile: 'from-provider',
		customAICommands: [],
		speckitCommands: [],
		openspecCommands: [],
	} as unknown as ProcessQueuedItemDeps;

	const directItem = {
		id: 'direct-1',
		timestamp: 1,
		tabId: 't1',
		type: 'message' as const,
		text: 'almost perfect, just move it to the left a bit',
		images: ['data:image/png;base64,AAAA'],
		crossAgentMention: true,
	};

	it('puts a directly spawned prompt into the retry loop', () => {
		setupSession('s1', 't1');
		registerDispatchDepsProvider(() => providerDeps);

		noteDirectDispatch('s1', directItem);

		expect(scheduleRetryForError('s1', 't1', weekly())).toBe(true);
		expect(getRetryEntry('s1', 't1')?.strategy).toBe('token-exhaustion');
	});

	it('replays the exact prompt with the provider deps and without re-firing the consult', async () => {
		setupSession('s1', 't1');
		registerDispatchDepsProvider(() => providerDeps);
		noteDirectDispatch('s1', directItem);
		scheduleRetryForError('s1', 't1', weekly());

		retryNow('s1', 't1');
		await vi.advanceTimersByTimeAsync(0);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		const [sessionId, item, replayDeps] = processQueuedItem.mock.calls[0];
		expect(sessionId).toBe('s1');
		expect(item.text).toBe(directItem.text);
		expect(item.images).toEqual(directItem.images);
		// The consult already went out with the original send.
		expect(item.crossAgentMention).toBeUndefined();
		expect(replayDeps).toEqual(withCancelCheck(providerDeps));
	});

	it('records nothing when no provider is registered, rather than a snapshot with no deps', () => {
		// Its own key: snapshots are module-level and outlive a test, so reusing
		// s1:t1 would read the snapshot an earlier test left behind.
		setupSession('s-unwired', 't-unwired');

		noteDirectDispatch('s-unwired', { ...directItem, tabId: 't-unwired' });

		expect(scheduleRetryForError('s-unwired', 't-unwired', weekly())).toBe(false);
	});
});

/**
 * Grok's context-limit recovery is a required-feature blocker:
 * there is no qualified native compaction operation, so the store
 * must decline by name and hand the original refusal back. A scripted Grok
 * operation that would report success is wired in every case, so a decline that
 * silently spawned it, or read its result as a compaction, would show up as a
 * call, a pill, an entry or a resend. Each case uses its own keys: dispatch
 * snapshots are module-level and outlive a test.
 */
describe('Grok context-limit recovery is a visible blocker', () => {
	const GROK_NATIVE_ID = 'grok-native-session-9';
	const GROK_ACCOUNT_ENV = { GROK_HOME: '/accounts/grok-work' };
	const GROK_SSH = { enabled: true, remoteId: 'grok-host-1' };
	/**
	 * Host dispatch facts saying the prompt never reached the provider, so the
	 * classifier itself would not fail closed for Grok: a decline must come from
	 * the blocker. The renderer AgentError does not declare the field the shared
	 * classifier reads, hence the cast.
	 */
	function notDispatched(error: AgentError): AgentError {
		return {
			...error,
			terminal: { status: 'failed', kind: 'provider', dispatchState: 'not-dispatched' },
		} as AgentError;
	}
	const ORIGINAL_PROMPT = 'summarize the failing suites, then fix the first one';

	let operation: ReturnType<typeof vi.fn<HiddenTurnSpawner>>;
	let surfaced: ReturnType<typeof vi.fn<(processSessionId: string, error: AgentError) => void>>;
	let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };

	function grokContextLimit(): AgentError {
		return notDispatched(
			err({
				type: 'token_exhaustion',
				message: 'Prompt is too long. Try a shorter message or start a new session.',
				agentId: 'grok',
			})
		);
	}

	/** A Grok agent mid-conversation on a selected account, model and host. */
	function setupGrok(id: string, tabId: string) {
		const session = createMockSession({
			id,
			toolType: 'grok',
			customModel: 'grok-4',
			customEnvVars: { ...GROK_ACCOUNT_ENV },
			sessionSshRemoteConfig: { ...GROK_SSH },
			aiTabs: [createMockAITab({ id: tabId, agentSessionId: GROK_NATIVE_ID })],
			activeTabId: tabId,
		});
		useSessionStore.setState({ sessions: [session] } as any);
	}

	/** The user's Grok turn goes out and is refused on the context limit. */
	function failGrokOnContextLimit(id: string, tabId: string) {
		noteDispatch(
			id,
			{ id: `turn-${id}`, timestamp: 1, tabId, type: 'message', text: ORIGINAL_PROMPT },
			deps
		);
		return scheduleRetryForError(id, tabId, grokContextLimit());
	}

	function grokTab(id: string, tabId: string) {
		return useSessionStore
			.getState()
			.sessions.find((s) => s.id === id)!
			.aiTabs.find((t) => t.id === tabId)!;
	}

	function blockerWarns() {
		return warn.mock.calls.filter(([message]) =>
			String(message).includes('compaction is a required-feature blocker')
		);
	}

	/** Nothing in the store claims a compaction or a retry for this key. */
	function expectNothingTakenOver(id: string, tabId: string) {
		expect(getRetryEntry(id, tabId)).toBeUndefined();
		expect(hasPendingRetry(id, tabId)).toBe(false);
		expect(isAwaitingContextCompaction(id, tabId)).toBe(false);
		expect(grokTab(id, tabId).logs.some((log) => log.contextCompaction)).toBe(false);
		expect(operation).not.toHaveBeenCalled();
		expect(processQueuedItem).not.toHaveBeenCalled();
	}

	beforeEach(() => {
		operation = vi.fn<HiddenTurnSpawner>().mockResolvedValue({ success: true });
		registerContextCompactionSpawner(operation);
		surfaced = vi.fn<(processSessionId: string, error: AgentError) => void>();
		registerAgentErrorSurfacer(surfaced);
		warn = vi.spyOn(logger, 'warn');
	});

	afterEach(() => {
		registerContextCompactionSpawner(null);
		registerAgentErrorSurfacer(null);
		warn.mockRestore();
	});

	it('declines by name and hands the original refusal back to the caller', async () => {
		setupGrok('g1', 't1');

		// false is the hand-back: the caller surfaces the original error unchanged.
		expect(failGrokOnContextLimit('g1', 't1')).toBe(false);

		const blocker = getContextCompactionBlocker('grok')!;
		expect(blockerWarns()).toHaveLength(1);
		expect(blockerWarns()[0][2]).toEqual({
			key: expect.stringContaining('g1'),
			feature: blocker.feature,
			parityRows: blocker.parityRows,
		});

		// The failed turn exits and time passes: still nothing starts.
		noteFailedTurnExited('g1', 't1');
		await vi.advanceTimersByTimeAsync(60_000);

		expectNothingTakenOver('g1', 't1');
		// The store raises nothing of its own over the caller's surfacing.
		expect(surfaced).not.toHaveBeenCalled();
		expect(useRetryStore.getState().outages).toEqual({});
	});

	it('keeps the native session, account, host and model exactly as they were', async () => {
		setupGrok('g2', 't1');
		failGrokOnContextLimit('g2', 't1');
		noteFailedTurnExited('g2', 't1');
		await vi.advanceTimersByTimeAsync(0);

		const session = useSessionStore.getState().sessions[0];
		expect(grokTab('g2', 't1').agentSessionId).toBe(GROK_NATIVE_ID);
		expect(session.customEnvVars).toEqual(GROK_ACCOUNT_ENV);
		expect(session.sessionSshRemoteConfig).toEqual(GROK_SSH);
		expect(session.customModel).toBe('grok-4');
		expect(session.toolType).toBe('grok');
		// The original prompt is not parked, rewritten or resent behind the user.
		expect(session.executionQueue.some((item) => item.text === ORIGINAL_PROMPT)).toBe(false);
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('stays bounded: repeated and late refusals never start a retry or a compaction', async () => {
		setupGrok('g3', 't1');

		for (let i = 0; i < 5; i++) {
			expect(failGrokOnContextLimit('g3', 't1')).toBe(false);
			noteFailedTurnExited('g3', 't1');
		}
		// A late refusal for a turn that already ended, after a long wait.
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(scheduleRetryForError('g3', 't1', grokContextLimit())).toBe(false);
		await vi.advanceTimersByTimeAsync(0);

		expect(blockerWarns()).toHaveLength(6);
		expectNothingTakenOver('g3', 't1');
		expect(Object.keys(useRetryStore.getState().retries)).toEqual([]);
	});

	it('leaves Stop and cancellation with nothing to undo', async () => {
		setupGrok('g4', 't1');
		failGrokOnContextLimit('g4', 't1');

		cancelTurnRepair('g4');
		cancelRecoveryForTab('g4', 't1');
		stopRetriesForAgent('g4');
		noteFailedTurnExited('g4', 't1');
		await vi.advanceTimersByTimeAsync(30_000);

		expectNothingTakenOver('g4', 't1');
		expect(surfaced).not.toHaveBeenCalled();
	});

	it("declines the user's own /compact on Grok the same way, never sending it as a prompt", async () => {
		setupGrok('g5', 't1');
		noteDispatch(
			'g5',
			{ id: 'turn-g5', timestamp: 1, tabId: 't1', type: 'message', text: '/compact' },
			deps
		);

		expect(scheduleRetryForError('g5', 't1', grokContextLimit())).toBe(false);
		noteFailedTurnExited('g5', 't1');
		await vi.advanceTimersByTimeAsync(0);

		expectNothingTakenOver('g5', 't1');
	});

	it('scopes the blocker to compaction: a Grok availability refusal still retries', () => {
		setupGrok('g7', 't1');
		noteDispatch(
			'g7',
			{ id: 'turn-g7', timestamp: 1, tabId: 't1', type: 'message', text: ORIGINAL_PROMPT },
			deps
		);

		expect(
			scheduleRetryForError(
				'g7',
				't1',
				notDispatched(err({ message: 'API Error: 529 Overloaded', agentId: 'grok' }))
			)
		).toBe(true);
		expect(getRetryEntry('g7', 't1')?.strategy).toBe('availability');
		expect(blockerWarns()).toHaveLength(0);
		expect(operation).not.toHaveBeenCalled();
	});
});

/**
 * Grok transient and quota refusals through the resilience engine.
 * A Grok refusal is replayed only on host facts that the prompt never reached
 * the provider (the shared classifier fails closed otherwise), the replay is
 * the exact snapshotted turn on the same tab, account, host and native
 * session, the schedule is the bounded shared one, and a reset time is used
 * only when the refusal itself reported one: Grok has no usage snapshot, so
 * an unknown reset is polled on the fixed cadence and never read as capacity.
 * Each case uses its own keys: dispatch snapshots are module-level.
 */
describe('Grok retry and reset', () => {
	const NATIVE_ID = 'grok-native-11a';
	const ACCOUNT_ENV = { GROK_HOME: '/accounts/grok-11a' };
	const SSH = { enabled: true, remoteId: 'grok-host-11a' };
	const PROMPT = 'rerun the flaky suite and report the first failure';
	const NOT_DISPATCHED = { status: 'failed', kind: 'provider', dispatchState: 'not-dispatched' };

	/** The renderer AgentError does not declare the field the shared classifier reads. */
	function grokError(
		partial: Partial<AgentError> & { message: string },
		terminal: object | null = NOT_DISPATCHED
	): AgentError {
		return {
			...err({ agentId: 'grok', ...partial }),
			...(terminal ? { terminal } : {}),
		} as AgentError;
	}

	function setupGrokTurn(id: string, overrides: Record<string, unknown> = {}) {
		const session = createMockSession({
			id,
			toolType: 'grok',
			customModel: 'grok-4',
			customEnvVars: { ...ACCOUNT_ENV },
			sessionSshRemoteConfig: { ...SSH },
			aiTabs: [createMockAITab({ id: 't1', agentSessionId: NATIVE_ID })],
			activeTabId: 't1',
			...overrides,
		});
		useSessionStore.setState({ sessions: [session] } as any);
		noteDispatch(
			id,
			{ id: `turn-${id}`, timestamp: 1, tabId: 't1', type: 'message', text: PROMPT },
			deps
		);
	}

	function expectUntouched(id: string) {
		const session = useSessionStore.getState().sessions.find((s) => s.id === id)!;
		expect(session.toolType).toBe('grok');
		expect(session.customModel).toBe('grok-4');
		expect(session.customEnvVars).toEqual(ACCOUNT_ENV);
		expect(session.sessionSshRemoteConfig).toEqual(SSH);
		expect(session.aiTabs[0].agentSessionId).toBe(NATIVE_ID);
	}

	it('replays a not-dispatched Grok rate limit once, as the original turn, on a bounded backoff', async () => {
		setupGrokTurn('gr1');
		const throttle = grokError({ message: 'Rate limit exceeded. Please try again later.' });

		expect(scheduleRetryForError('gr1', 't1', throttle)).toBe(true);
		expect(getRetryEntry('gr1', 't1')).toMatchObject({ strategy: 'availability', attempt: 0 });
		expect(getRetryEntry('gr1', 't1')?.nextRetryAt).toBe(NOW + availabilityDelayMs(0));

		await vi.advanceTimersByTimeAsync(availabilityDelayMs(0) - 1);
		expect(processQueuedItem).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem).toHaveBeenCalledWith(
			'gr1',
			expect.objectContaining({ id: 'turn-gr1', tabId: 't1', type: 'message', text: PROMPT }),
			withCancelCheck(deps)
		);
		expectUntouched('gr1');

		// Each refused resend continues one outage; the delay doubles and stops at the cap.
		const outageId = getRetryEntry('gr1', 't1')!.outageId;
		for (let attempt = 1; attempt <= 8; attempt++) {
			scheduleRetryForError('gr1', 't1', throttle);
			const entry = getRetryEntry('gr1', 't1')!;
			expect(entry.attempt).toBe(attempt);
			expect(entry.outageId).toBe(outageId);
			expect(entry.nextRetryAt - Date.now()).toBe(availabilityDelayMs(attempt));
			expect(entry.nextRetryAt - Date.now()).toBeLessThanOrEqual(AVAILABILITY_MAX_DELAY_MS);
		}
		expect(availabilityDelayMs(8)).toBe(AVAILABILITY_MAX_DELAY_MS);
		// Rescheduling sends nothing by itself.
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		cancelRetry('gr1', 't1');
	});

	it.each([
		['no host dispatch facts', null],
		[
			'a prompt that may have run',
			{ status: 'failed', kind: 'provider', dispatchState: 'unknown' },
		],
		['a dispatched prompt', { status: 'failed', kind: 'provider', dispatchState: 'dispatched' }],
		[
			'a cancelled turn',
			{ status: 'cancelled', kind: 'provider', dispatchState: 'not-dispatched' },
		],
	])('never replays a Grok rate limit with %s', async (_label, terminal) => {
		const id = `gr2-${_label.replace(/\W+/g, '-')}`;
		setupGrokTurn(id);
		expect(
			scheduleRetryForError(id, 't1', grokError({ message: 'Rate limit exceeded' }, terminal))
		).toBe(false);
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(getRetryEntry(id, 't1')).toBeUndefined();
		expect(useRetryStore.getState().outages).toEqual({});
		expect(processQueuedItem).not.toHaveBeenCalled();
		expectUntouched(id);
	});

	it.each([
		['an expired login', { type: 'auth_expired', message: 'Grok credentials have expired.' }],
		['a refused permission', { type: 'permission_denied', message: 'Rate limit exceeded' }],
		[
			'an HTTP 401 error body',
			{
				message: 'Rate limit exceeded',
				parsedJson: { type: 'error', message: 'Rate limit exceeded', status: 401 },
			},
		],
		[
			'a JSON-RPC server refusal',
			{
				message: 'Rate limit exceeded',
				parsedJson: {
					jsonrpc: '2.0',
					id: 3,
					error: { code: -32000, message: 'Rate limit exceeded' },
				},
			},
		],
		[
			'an auth phrase in the provider text',
			{ message: 'Not authenticated. Run grok login (rate limit)' },
		],
		[
			'an unavailable provider',
			{ type: 'agent_crashed', message: 'Grok ACP could not start: spawn grok ENOENT' },
		],
		['a non-recoverable refusal', { recoverable: false, message: 'Rate limit exceeded' }],
	])('treats %s as permanent: no schedule, no outage, no resend', async (_label, partial) => {
		const id = `gr3-${_label.replace(/\W+/g, '-')}`;
		setupGrokTurn(id);
		expect(
			scheduleRetryForError(
				id,
				't1',
				grokError(partial as Partial<AgentError> & { message: string })
			)
		).toBe(false);
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(hasPendingRetry(id, 't1')).toBe(false);
		expect(useRetryStore.getState().outages).toEqual({});
		expect(processQueuedItem).not.toHaveBeenCalled();
		expectUntouched(id);
	});

	it('honors the per-agent resilience toggles for Grok', () => {
		setupGrokTurn('gr4a', { retryOnAvailabilityErrors: false });
		expect(scheduleRetryForError('gr4a', 't1', grokError({ message: 'Rate limit exceeded' }))).toBe(
			false
		);
		setupGrokTurn('gr4b', { retryOnTokenExhaustion: false });
		expect(scheduleRetryForError('gr4b', 't1', grokError({ message: 'Usage limit reached' }))).toBe(
			false
		);
		// The other strategy on the same agent is still governed by its own toggle.
		expect(scheduleRetryForError('gr4b', 't1', grokError({ message: 'Rate limit exceeded' }))).toBe(
			true
		);
		cancelRetry('gr4b', 't1');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('polls an unknown Grok quota reset on the fixed cadence and never reads it as capacity', () => {
		setupGrokTurn('gr5');
		const quotaOut = grokError({ message: 'Usage limit reached' });
		const steps = [...TOKEN_EXHAUSTION_POLL_STEPS_MS, TOKEN_EXHAUSTION_POLL_STEPS_MS.at(-1)!];
		steps.forEach((step, attempt) => {
			expect(scheduleRetryForError('gr5', 't1', quotaOut)).toBe(true);
			const entry = getRetryEntry('gr5', 't1')!;
			expect(entry).toMatchObject({ strategy: 'token-exhaustion', attempt });
			// Neither an immediate resend (zero) nor an unbounded wait (unlimited).
			expect(entry.nextRetryAt - Date.now()).toBe(step);
		});
		const outage = getOutage(getRetryEntry('gr5', 't1')!.outageId)!;
		expect(outage.quota).toBeUndefined();
		expect(outage.status).toBe('active');
		expect(processQueuedItem).not.toHaveBeenCalled();
		cancelRetry('gr5', 't1');
	});

	it('meets a reset the Grok refusal reported exactly, plus the buffer', () => {
		setupGrokTurn('gr6');
		const reported = grokError({ message: 'Usage limit reached. Retry after 20 seconds.' });
		// The first probe (15s) lands before the reported reset (20s + buffer).
		scheduleRetryForError('gr6', 't1', reported);
		expect(getRetryEntry('gr6', 't1')!.nextRetryAt).toBe(NOW + TOKEN_EXHAUSTION_POLL_STEPS_MS[0]);
		// The second (60s) would overshoot it, so the reported reset is the wake time.
		scheduleRetryForError('gr6', 't1', reported);
		expect(getRetryEntry('gr6', 't1')!.nextRetryAt).toBe(NOW + 20_000 + RESET_TIME_BUFFER_MS);
		cancelRetry('gr6', 't1');
	});

	it('ends on Stop with nothing resent, and a later dispatch supersedes a pending retry', async () => {
		setupGrokTurn('gr7');
		scheduleRetryForError('gr7', 't1', grokError({ message: 'Rate limit exceeded' }));
		const outageId = getRetryEntry('gr7', 't1')!.outageId;
		cancelRetry('gr7', 't1');
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(getRetryEntry('gr7', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('stopped');
		expect(processQueuedItem).not.toHaveBeenCalled();

		setupGrokTurn('gr8');
		scheduleRetryForError('gr8', 't1', grokError({ message: 'Rate limit exceeded' }));
		const superseded = getRetryEntry('gr8', 't1')!.outageId;
		noteDispatch(
			'gr8',
			{ id: 'next-gr8', timestamp: 2, tabId: 't1', type: 'message', text: 'new' },
			deps
		);
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(getOutage(superseded)?.status).toBe('stopped');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('sends no second resend when a late Grok error arrives for a resend that may have run', async () => {
		setupGrokTurn('gr9');
		scheduleRetryForError('gr9', 't1', grokError({ message: 'Rate limit exceeded' }));
		retryNow('gr9', 't1');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(getRetryEntry('gr9', 't1')?.status).toBe('in-flight');
		const outageId = getRetryEntry('gr9', 't1')!.outageId;

		// The late refusal cannot prove the resend never reached Grok.
		const late = grokError(
			{ message: 'Rate limit exceeded' },
			{ status: 'failed', kind: 'provider', dispatchState: 'unknown' }
		);
		expect(scheduleRetryForError('gr9', 't1', late)).toBe(false);
		failInFlightRetry('gr9', 't1', late.message);
		// A duplicate delivery of the same late error changes nothing further.
		expect(scheduleRetryForError('gr9', 't1', late)).toBe(false);
		failInFlightRetry('gr9', 't1', late.message);
		retryNow('gr9', 't1');
		await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(getRetryEntry('gr9', 't1')).toBeUndefined();
		expect(getOutage(outageId)?.status).toBe('failed');
		expectUntouched('gr9');
	});
});

// A Claude TUI turn that failed on a startup dialog, retried once because a
// newer harness rules pack landed (services/harnessRulesRecovery.ts).
describe('scheduleHarnessRulesRetry', () => {
	const tuiExited = () => err({ type: 'agent_crashed', message: 'claude exited (tui_exited)' });

	it('arms an immediate retry from the snapshot when no retry exists', () => {
		setupSession('hr1', 't1');
		seedSnapshot('hr1', 't1');

		expect(scheduleHarnessRulesRetry('hr1', 't1', tuiExited())).toBe(true);

		const entry = getRetryEntry('hr1', 't1');
		expect(entry).toMatchObject({
			status: 'scheduled',
			strategy: 'availability',
			attempt: 0,
			nextRetryAt: NOW,
			heldItemId: 'item-1',
		});
		expect(processQueuedItem).not.toHaveBeenCalled();

		vi.advanceTimersByTime(0);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem).toHaveBeenCalledWith(
			'hr1',
			expect.objectContaining({ id: 'item-1', tabId: 't1' }),
			withCancelCheck(deps)
		);
		expect(getRetryEntry('hr1', 't1')?.status).toBe('in-flight');
	});

	it('fires a retry already counting down now instead of arming another', () => {
		setupSession('hr2', 't1');
		seedSnapshot('hr2', 't1');
		scheduleRetryForError('hr2', 't1', overload());
		const before = getRetryEntry('hr2', 't1')!;
		expect(before.nextRetryAt).toBe(NOW + availabilityDelayMs(0));

		expect(scheduleHarnessRulesRetry('hr2', 't1', tuiExited())).toBe(true);

		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		const after = getRetryEntry('hr2', 't1')!;
		expect(after.status).toBe('in-flight');
		expect(after.outageId).toBe(before.outageId);
		// The old backoff timer is gone: no second resend when it would have fired.
		vi.advanceTimersByTime(availabilityDelayMs(0));
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('leaves a retry already on the wire alone and returns false', () => {
		setupSession('hr3', 't1');
		seedSnapshot('hr3', 't1');
		scheduleRetryForError('hr3', 't1', overload());
		retryNow('hr3', 't1');
		expect(getRetryEntry('hr3', 't1')?.status).toBe('in-flight');
		const inFlight = getRetryEntry('hr3', 't1');

		expect(scheduleHarnessRulesRetry('hr3', 't1', tuiExited())).toBe(false);

		expect(getRetryEntry('hr3', 't1')).toEqual(inFlight);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('returns false with no prompt snapshot to resend', () => {
		setupSession('hr4', 't1');

		expect(scheduleHarnessRulesRetry('hr4', 't1', tuiExited())).toBe(false);
		expect(getRetryEntry('hr4', 't1')).toBeUndefined();
	});
});

// An ended login that maestro-p could not name fails as a startup timeout, so its message sat in a
// backoff of up to 30 minutes after the sign-in that fixed it.
describe('startup retries once the account works again', () => {
	const neverBegan = () =>
		err({
			type: 'network_error',
			message: 'Claude Code started but never began the turn after the prompt was sent.',
			parsedJson: { type: 'result', is_error: true, error: 'first_byte_timeout' },
		});

	/** `waiting` has a failed turn in backoff; `working` runs a turn begun at `turnStartedAt`. */
	function setupPair(turnStartedAt: number, workingOverrides = {}) {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'waiting', aiTabs: [createMockAITab({ id: 't1' })] }),
				createMockSession({
					id: 'working',
					aiTabs: [createMockAITab({ id: 't2', thinkingStartTime: turnStartedAt })],
					...workingOverrides,
				}),
			],
		} as any);
		seedSnapshot('waiting', 't1');
		expect(scheduleRetryForError('waiting', 't1', neverBegan())).toBe(true);
	}

	it('sends the message at the sign-in, not at the end of its backoff', () => {
		setupPair(NOW);

		expect(retryStartupOutagesNow(new Set(['working']))).toBe(0);
		expect(processQueuedItem).not.toHaveBeenCalled();

		expect(retryStartupOutagesNow(new Set(['waiting']))).toBe(1);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('leaves a provider overload on its backoff', () => {
		setupSession('busy', 't1');
		seedSnapshot('busy', 't1');
		scheduleRetryForError('busy', 't1', overload());

		expect(retryStartupOutagesNow(new Set(['busy']))).toBe(0);
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('sends it when a later turn on the same account produces output, once per outage', () => {
		setupPair(NOW + 1000);

		noteRetryProgress('working', 't2');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);

		// It failed again, so the account was not the cause: the backoff stands.
		scheduleRetryForError('waiting', 't1', neverBegan());
		noteRetryProgress('working', 't2');
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	it('takes no proof from a turn that was already running when the outage began', () => {
		setupPair(NOW - 1000);
		noteRetryProgress('working', 't2');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	it('takes no proof from another account', () => {
		setupPair(NOW + 1000, { customEnvVars: { CLAUDE_CONFIG_DIR: '/home/u/.claude-work' } });
		noteRetryProgress('working', 't2');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});
});
