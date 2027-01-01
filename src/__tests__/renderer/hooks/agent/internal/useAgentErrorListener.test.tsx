import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useAgentErrorListener } from '../../../../../renderer/hooks/agent/internal/useAgentErrorListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import {
	useRetryStore,
	noteDispatch,
	cancelRetry,
	clearRetryIfSettled,
	retryNow,
} from '../../../../../renderer/stores/retryStore';
import { registerBatchResumer } from '../../../../../renderer/services/batchResumer';
import { useAgentStore } from '../../../../../renderer/stores/agentStore';
import {
	clearAutoResume,
	useAutoRunResumeStore,
} from '../../../../../renderer/stores/autoRunResumeStore';
import { useAuthOutageStore } from '../../../../../renderer/stores/authOutageStore';
import { useSshOutageStore } from '../../../../../renderer/stores/sshOutageStore';
import {
	armEffortFallback,
	settleEffortFallback,
} from '../../../../../renderer/services/effortRejection';
import { resetEffortRejections } from '../../../../../shared/effortRejection';
import { resolveEffortLevel } from '../../../../../shared/modelTiers';
import { useNotificationStore } from '../../../../../renderer/stores/notificationStore';

let handler: ((sessionId: string, error: any) => void) | undefined;
let authExpiredHandler: ((payload: any) => void) | undefined;
const mockUnsubscribe = vi.fn();
const mockAuthUnsubscribe = vi.fn();

const mockProcess = {
	onAgentError: vi.fn((h: any) => {
		handler = h;
		return mockUnsubscribe;
	}),
	onAuthExpired: vi.fn((h: any) => {
		authExpiredHandler = h;
		return mockAuthUnsubscribe;
	}),
};

function makeRef(): {
	current: Map<string, { toolName: string; toolState?: any }>;
} {
	return { current: new Map() };
}

const baseError = {
	type: 'auth_expired',
	message: 'expired',
	timestamp: 1700000000000,
	agentId: 'claude-code',
	recoverable: true,
};

beforeEach(() => {
	vi.clearAllMocks();
	handler = undefined;
	authExpiredHandler = undefined;
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		initialLoadComplete: false,
		removedWorktreePaths: new Set(),
	});
	useModalStore.getState().closeAll();
	useAuthOutageStore.setState({ outages: {} });
	useRetryStore.setState({ retries: {}, outages: {} });
	(window as any).maestro = { ...((window as any).maestro || {}), process: mockProcess };
});

const overloadError = {
	type: 'rate_limited',
	message: 'API Error: 529 Overloaded',
	timestamp: 1700000000000,
	agentId: 'claude-code',
	recoverable: true,
};

function seedSnapshot(sessionId: string, tabId: string) {
	noteDispatch(
		sessionId,
		{ id: 'item-1', timestamp: 1, tabId, type: 'message', text: 'hi' },
		{ conductorProfile: '', customAICommands: [], speckitCommands: [], openspecCommands: [] }
	);
}

function makeDeps() {
	return {
		getBatchStateRef: { current: null },
		pauseBatchOnErrorRef: { current: null },
		addHistoryEntryRef: { current: null },
		batchedUpdater: {
			appendLog: vi.fn(),
			markDelivered: vi.fn(),
			markUnread: vi.fn(),
			updateUsage: vi.fn(),
			updateContextUsage: vi.fn(),
			updateCycleBytes: vi.fn(),
			updateCycleTokens: vi.fn(),
			flushNow: vi.fn(),
		},
		activeHiddenToolRef: makeRef(),
	};
}

describe('useAgentErrorListener', () => {
	it('opens the agentError modal and stamps session error state', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'agent_crashed' });

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.state).toBe('error');
		expect(updated.agentError?.type).toBe('agent_crashed');
		expect(updated.aiTabs[0].agentError?.type).toBe('agent_crashed');

		const modal = useModalStore.getState();
		const agentErrorEntry = modal.modals.get('agentError');
		expect(agentErrorEntry).toBeDefined();
		expect(agentErrorEntry?.data).toEqual({ sessionId: 'sess-1' });
	});

	// Main sends a failed turn's last output ahead of its error. That output is
	// still in the renderer's batch when the error lands, so it has to be flushed
	// first or the card is appended above the text it ends.
	it('flushes batched output before appending the error card', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		const deps = makeDeps();
		let logsAtFlush: number | undefined;
		deps.batchedUpdater.flushNow.mockImplementation(() => {
			logsAtFlush = useSessionStore.getState().sessions[0].aiTabs[0].logs.length;
		});
		renderHook(() => useAgentErrorListener(deps));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'agent_crashed' });

		expect(deps.batchedUpdater.flushNow).toHaveBeenCalledTimes(1);
		expect(logsAtFlush).toBe(0);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(1);
	});

	// An expired token downs every agent and pipeline on the provider at once,
	// so it skips the generic error modal and goes straight to the login flow.
	it('routes auth_expired to the reauth modal instead of the agentError modal', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', baseError);

		const modal = useModalStore.getState();
		expect(modal.modals.get('agentError')?.open ?? false).toBe(false);
		// Addressed by provider, not by agent - one login fixes every agent on it.
		expect(modal.modals.get('reauth')?.data).toEqual({ providerKey: 'claude-code' });
		// The session still carries the error so the transcript and Left Bar agree.
		expect(useSessionStore.getState().sessions[0].agentError?.type).toBe('auth_expired');
		// The failing tab is recorded now so the resume can replay exactly it.
		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toEqual([
			{ sessionId: 'sess-1', tabIds: ['tab-1'], lastFailureAt: expect.any(Number) },
		]);
	});

	// The whole point of the provider scope: 30 agents on one expired token is
	// one problem with one fix, not 30 dialogs.
	it('raises ONE prompt for many agents sharing an expired provider', () => {
		const sessions = Array.from({ length: 30 }, (_, i) =>
			createMockSession({
				id: `sess-${i}`,
				toolType: 'claude-code',
				aiTabs: [createMockAITab({ id: `tab-${i}` })],
				activeTabId: `tab-${i}`,
			})
		);
		useSessionStore.setState({ sessions } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		let opens = 0;
		const unsub = useModalStore.subscribe((state, prev) => {
			if (state.modals.get('reauth') !== prev.modals.get('reauth')) opens++;
		});
		sessions.forEach((s, i) => handler!(`${s.id}-ai-tab-${i}`, baseError));
		unsub();

		expect(opens).toBe(1);
		// ...but every one of them is on the roster, or its queued work could
		// never be resumed.
		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toHaveLength(30);
	});

	it('keeps a different provider on its own prompt', () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'sess-claude',
					toolType: 'claude-code',
					aiTabs: [createMockAITab({ id: 'tab-1' })],
					activeTabId: 'tab-1',
				}),
				createMockSession({
					id: 'sess-codex',
					toolType: 'codex',
					aiTabs: [createMockAITab({ id: 'tab-2' })],
					activeTabId: 'tab-2',
				}),
			],
		} as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-claude-ai-tab-1', baseError);
		handler!('sess-codex-ai-tab-2', baseError);

		const outages = useAuthOutageStore.getState().outages;
		expect(Object.keys(outages).sort()).toEqual(['claude-code', 'codex']);
	});

	// Cue spawns its agents outside the ProcessManager, so a pipeline auth
	// failure arrives on its own channel - and that is the case where a silent
	// failure costs the most.
	it('folds a pipeline auth failure into the same provider outage', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		authExpiredHandler!({
			sessionId: 'sess-1',
			agentId: 'claude-code',
			message: 'OAuth token has expired.',
			fromPipeline: true,
		});

		expect(useModalStore.getState().modals.get('reauth')?.data).toEqual({
			providerKey: 'claude-code',
		});
		const outage = useAuthOutageStore.getState().outages['claude-code'];
		expect(outage.fromPipeline).toBe(true);
		// A pipeline run owns no AI tab, so there is no turn to replay for it.
		expect(outage.blocked).toEqual([
			{ sessionId: 'sess-1', tabIds: [], lastFailureAt: expect.any(Number) },
		]);
	});

	it('ignores a pipeline auth failure for an agent that no longer exists', () => {
		useSessionStore.setState({ sessions: [] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		authExpiredHandler!({
			sessionId: 'deleted',
			agentId: 'claude-code',
			message: 'OAuth token has expired.',
		});

		expect(useModalStore.getState().modals.get('reauth')?.open ?? false).toBe(false);
	});

	it('clears stale agentSessionId on session_not_found', () => {
		const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'old-id' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'session_not_found' });

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].agentSessionId).toBeNull();
		// Modal should NOT open for session_not_found
		const entry = useModalStore.getState().modals.get('agentError');
		expect(entry?.open ?? false).toBe(false);
	});

	it('stamps recoveryAction with the last user prompt on session_not_found', () => {
		const userLog = {
			id: 'log-user',
			timestamp: 100,
			source: 'user' as const,
			text: 'do the thing that died',
		};
		const tab = createMockAITab({
			id: 'tab-1',
			agentSessionId: 'old-id',
			logs: [userLog],
		});
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'session_not_found' });

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		const systemEntry = tabAfter.logs.find((l) => l.source === 'system');
		expect(systemEntry?.recoveryAction).toEqual({
			lastUserPrompt: 'do the thing that died',
			tabId: 'tab-1',
		});
	});

	it('omits recoveryAction when no user message exists yet', () => {
		const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'old-id', logs: [] });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'session_not_found' });

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		const systemEntry = tabAfter.logs.find((l) => l.source === 'system');
		expect(systemEntry?.recoveryAction).toBeUndefined();
	});

	it('appends an error log entry to the targeted tab', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', baseError);

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		const errorLog = tabAfter.logs.find((l) => l.source === 'error');
		expect(errorLog).toBeDefined();
		expect(errorLog?.text).toBe('expired');
	});

	it('tags the error log with renderStyle=text-stream when the session is interactive', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
		} as any);
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', baseError);

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		const errorLog = tabAfter.logs.find((l) => l.source === 'error');
		expect(errorLog?.renderStyle).toBe('text-stream');
	});

	it('leaves renderStyle unset on API-mode (non-interactive) errors', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			claudeInteractive: { mode: 'api', modeReason: 'auto' },
		} as any);
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', baseError);

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		const errorLog = tabAfter.logs.find((l) => l.source === 'error');
		expect(errorLog?.renderStyle).toBeUndefined();
	});

	it('deletes the activeHiddenToolRef entry on error', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		const deps = makeDeps();
		deps.activeHiddenToolRef.current.set('sess-1:tab-1', { toolName: 'Read' });

		renderHook(() => useAgentErrorListener(deps));
		handler!('sess-1-ai-tab-1', baseError);

		expect(deps.activeHiddenToolRef.current.has('sess-1:tab-1')).toBe(false);
	});

	it('leaves the prompt to the auto-retry instead of stashing it on the retry card', () => {
		const tab = createMockAITab({
			id: 'tab-retry',
			logs: [{ id: 'log-user', timestamp: 100, source: 'user' as const, text: 'hi' }],
		});
		const session = createMockSession({
			id: 'sess-retry',
			aiTabs: [tab],
			activeTabId: 'tab-retry',
		});
		useSessionStore.setState({ sessions: [session] } as any);
		seedSnapshot('sess-retry', 'tab-retry');

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-retry-ai-tab-retry', overloadError);

		const retryCard = useSessionStore
			.getState()
			.sessions[0].aiTabs[0].logs.find((l) => l.retryOutageId);
		expect(retryCard).toBeDefined();
		expect(retryCard?.recoveryAction).toBeUndefined();
		cancelRetry('sess-retry', 'tab-retry');
	});

	it('seeds auto-resume metadata and stashes the last prompt on a limit error', async () => {
		const getLimitResetAt = vi.fn().mockResolvedValue(1700000123456);
		(window as any).maestro.agents = { getLimitResetAt };

		const userLog = {
			id: 'log-user',
			timestamp: 100,
			source: 'user' as const,
			text: 'do the rate-limited thing',
		};
		const tab = createMockAITab({ id: 'tab-1', logs: [userLog] });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'rate_limited', message: 'usage limit' });

		// Synchronous pause: error stamped, paused, retry counter seeded to 0.
		const paused = useSessionStore.getState().sessions[0];
		expect(paused.state).toBe('error');
		expect(paused.agentErrorPaused).toBe(true);
		expect(paused.agentError?.type).toBe('rate_limited');
		expect(paused.agentError?.resumeAttemptCount).toBe(0);

		// The captured prompt rides along on the error log so Phase 3 can re-fire it.
		const errorLog = paused.aiTabs[0].logs.find((l) => l.source === 'error');
		expect(errorLog?.recoveryAction).toEqual({
			lastUserPrompt: 'do the rate-limited thing',
			tabId: 'tab-1',
		});

		// Best-effort reset estimate is patched in asynchronously.
		expect(getLimitResetAt).toHaveBeenCalledWith('claude-code');
		await waitFor(() => {
			expect(useSessionStore.getState().sessions[0].agentError?.limitResetAt).toBe(1700000123456);
		});
	});

	it('does not stamp a local reset estimate on an SSH-backed session', async () => {
		const getLimitResetAt = vi.fn().mockResolvedValue(1700000123456);
		(window as any).maestro.agents = { getLimitResetAt };

		const tab = createMockAITab({ id: 'tab-1' });
		// SSH-backed: the local usage snapshot reflects the wrong account, so the
		// estimate must be skipped and the session left to the interval fallback.
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			sshRemoteId: 'remote-1',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', { ...baseError, type: 'rate_limited', message: 'usage limit' });

		// Still pauses synchronously; only the local reset probe is skipped.
		const paused = useSessionStore.getState().sessions[0];
		expect(paused.agentErrorPaused).toBe(true);
		expect(getLimitResetAt).not.toHaveBeenCalled();
		expect(paused.agentError?.limitResetAt).toBeUndefined();
	});

	it('auto-retries a recoverable overload error and suppresses the modal', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);
		// A prompt must have been dispatched so there's something to resend.
		seedSnapshot('sess-1', 'tab-1');

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-ai-tab-1', overloadError);

		// No blocking error state / modal - the retry engine owns it.
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.state).not.toBe('error');
		expect(updated.agentError).toBeUndefined();
		expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(false);

		// A retry was scheduled with the availability strategy.
		const entry = useRetryStore.getState().retries['sess-1:tab-1'];
		expect(entry?.strategy).toBe('availability');
		expect(entry?.attempt).toBe(0);

		// The transcript gets ONE outage-marker entry (a live status card anchor):
		// a non-blocking system entry carrying the outage id, not a red error frame.
		const markers = updated.aiTabs[0].logs.filter((l) => l.retryOutageId);
		expect(markers).toHaveLength(1);
		expect(markers[0].source).toBe('system');
		expect(markers[0].retryOutageId).toBe(entry?.outageId);
		expect(updated.aiTabs[0].logs.some((l) => l.source === 'error')).toBe(false);

		cancelRetry('sess-1', 'tab-1'); // clear the pending timer
	});

	it('collapses a continued outage into the single existing marker (no new entries)', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);
		seedSnapshot('sess-1', 'tab-1');

		renderHook(() => useAgentErrorListener(makeDeps()));
		// First failure → one marker appended.
		handler!('sess-1-ai-tab-1', overloadError);
		const outageId = useRetryStore.getState().retries['sess-1:tab-1']?.outageId;

		// A second failure for the same outage (the resend failed again) must NOT
		// append another transcript entry - the live card already covers it.
		handler!('sess-1-ai-tab-1', overloadError);

		const logs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
		const markers = logs.filter((l) => l.retryOutageId);
		expect(markers).toHaveLength(1);
		expect(markers[0].retryOutageId).toBe(outageId);

		cancelRetry('sess-1', 'tab-1');
	});

	// Closing a tab mid-turn is fire-and-forget: its turn, and a retry of that
	// turn, still run in the background on the parked tab (#2492).
	describe('for a tab the user closed mid-turn', () => {
		const realProcessQueuedItem = useAgentStore.getState().processQueuedItem;

		afterEach(() => {
			cancelRetry('sess-1', 'tab-1');
			useAgentStore.setState({ processQueuedItem: realProcessQueuedItem });
		});

		function seedClosedTab(overrides: Record<string, unknown> = {}) {
			const session = createMockSession({
				id: 'sess-1',
				aiTabs: [createMockAITab({ id: 'tab-open' })],
				activeTabId: 'tab-open',
				orphanedThinkingTabs: [
					createMockAITab({ id: 'tab-1', state: 'busy', customModel: 'tab-model' }),
				],
				state: 'busy',
				busySource: 'ai',
				executionQueue: [],
				...overrides,
			});
			useSessionStore.setState({ sessions: [session] } as any);
		}

		it('resends the message on that tab when the retry fires', async () => {
			const processQueuedItem = vi.fn().mockResolvedValue(true);
			useAgentStore.setState({ processQueuedItem });
			seedClosedTab();
			seedSnapshot('sess-1', 'tab-1');

			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('sess-1-ai-tab-1', overloadError);

			// Still parked, with the outage card a reopened tab draws. It stays busy:
			// the failed process has not exited yet, and its exit settles the tab.
			const waiting = useSessionStore.getState().sessions[0];
			const outageId = useRetryStore.getState().retries['sess-1:tab-1']?.outageId;
			expect(waiting.orphanedThinkingTabs?.map((t) => [t.id, t.state])).toEqual([
				['tab-1', 'busy'],
			]);
			expect(waiting.orphanedThinkingTabs?.[0].logs.map((l) => l.retryOutageId)).toEqual([
				outageId,
			]);
			expect(waiting.aiTabs[0].logs).toEqual([]);

			retryNow('sess-1', 'tab-1');
			await waitFor(() => expect(processQueuedItem).toHaveBeenCalledTimes(1));

			const [, item] = processQueuedItem.mock.calls[0];
			expect(item).toMatchObject({ id: 'item-1', tabId: 'tab-1', text: 'hi' });
			// The closed tab's own model, not the agent default.
			expect(item.turnSettings.model).toBe('tab-model');
			const resent = useSessionStore.getState().sessions[0];
			expect(resent.orphanedThinkingTabs?.[0].state).toBe('busy');
			expect(resent.aiTabs[0].state).toBe('idle');
			expect(useRetryStore.getState().outages[outageId!]?.status).toBe('active');

			// The resend answers: the outage ends and takes the tab's error with it.
			expect(resent.orphanedThinkingTabs?.[0].agentError).toBeDefined();
			clearRetryIfSettled('sess-1', 'tab-1');
			expect(useRetryStore.getState().outages[outageId!]?.status).toBe('recovered');
			expect(
				useSessionStore.getState().sessions[0].orphanedThinkingTabs?.[0].agentError
			).toBeUndefined();
		});

		it('keeps the tab for a follow-up still queued on it when the error is not retried', () => {
			const followUp = {
				id: 'item-2',
				timestamp: 2,
				tabId: 'tab-1',
				type: 'message',
				text: 'next',
			};
			seedClosedTab({ executionQueue: [followUp] });

			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('sess-1-ai-tab-1', { ...baseError, type: 'agent_crashed', message: 'boom' });

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.orphanedThinkingTabs?.map((t) => t.id)).toEqual(['tab-1']);
			expect(updated.orphanedThinkingTabs?.[0].logs.map((l) => l.text)).toEqual(['boom']);
			// The user cannot see this tab, so its error does not block the agent.
			expect(updated.state).toBe('busy');
			expect(updated.agentError).toBeUndefined();
		});

		it('drops the tab when nothing is left to send on it', () => {
			seedClosedTab();

			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('sess-1-ai-tab-1', { ...baseError, type: 'agent_crashed' });

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.orphanedThinkingTabs).toBeUndefined();
			expect(updated.state).toBe('idle');
		});
	});

	describe('while an Auto Run is running on the same agent', () => {
		const policy = { delayMs: 60_000, maxAttempts: 3 };
		const resumer = vi.fn();
		const processQueuedItem = vi.fn().mockResolvedValue(true);
		const realProcessQueuedItem = useAgentStore.getState().processQueuedItem;

		function setup() {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session] } as any);
			const pauseBatchOnError = vi.fn();
			const addHistoryEntry = vi.fn();
			const deps = {
				...makeDeps(),
				getBatchStateRef: {
					current: () => ({
						isRunning: true,
						errorPaused: false,
						documents: ['plan.md'],
						currentDocumentIndex: 0,
						autoResumePolicy: policy,
					}),
				},
				pauseBatchOnErrorRef: { current: pauseBatchOnError },
				addHistoryEntryRef: { current: addHistoryEntry },
			} as any;
			renderHook(() => useAgentErrorListener(deps));
			return { pauseBatchOnError, addHistoryEntry };
		}

		beforeEach(() => {
			registerBatchResumer(resumer);
			useAgentStore.setState({ processQueuedItem } as any);
			useNotificationStore.setState({ toasts: [] });
			useAutoRunResumeStore.setState({ entries: {} });
		});

		afterEach(() => {
			cancelRetry('sess-1', 'tab-1');
			clearAutoResume('sess-1');
			registerBatchResumer(null);
			useAgentStore.setState({ processQueuedItem: realProcessQueuedItem });
		});

		// The run's tasks have their own `-batch-` process. A chat tab failing beside
		// it used to be taken for the run's failure: the retry resumed the run instead
		// of re-sending the message, and its card stuck on "Next attempt now...".
		it('re-sends a failed chat turn and leaves the run alone', () => {
			const { pauseBatchOnError, addHistoryEntry } = setup();
			seedSnapshot('sess-1', 'tab-1');

			handler!('sess-1-ai-tab-1', overloadError);

			expect(pauseBatchOnError).not.toHaveBeenCalled();
			expect(addHistoryEntry).not.toHaveBeenCalled();
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
			expect(useRetryStore.getState().retries['sess-1:tab-1']?.heldItemId).toBe('item-1');

			retryNow('sess-1', 'tab-1');
			expect(processQueuedItem).toHaveBeenCalledWith(
				'sess-1',
				expect.objectContaining({ id: 'item-1', text: 'hi' }),
				expect.anything()
			);
			expect(resumer).not.toHaveBeenCalled();
		});

		it('leaves the run alone when the chat failure cannot be retried', () => {
			const { pauseBatchOnError, addHistoryEntry } = setup();

			handler!('sess-1-ai-tab-1', { ...baseError, type: 'agent_crashed' });

			expect(pauseBatchOnError).not.toHaveBeenCalled();
			expect(addHistoryEntry).not.toHaveBeenCalled();
			expect(useAutoRunResumeStore.getState().entries['sess-1']).toBeUndefined();
			// The chat tab still surfaces its own error.
			expect(useSessionStore.getState().sessions[0].aiTabs[0].agentError?.type).toBe(
				'agent_crashed'
			);
			expect(useModalStore.getState().modals.get('agentError')?.open).toBe(true);
		});

		it("parks the run and schedules its auto-resume when the run's own task fails", () => {
			const { pauseBatchOnError, addHistoryEntry } = setup();

			handler!('sess-1-batch-1700000000000', { ...baseError, type: 'agent_crashed' });

			expect(pauseBatchOnError).toHaveBeenCalledTimes(1);
			expect(addHistoryEntry).toHaveBeenCalledTimes(1);
			expect(useNotificationStore.getState().toasts).toHaveLength(1);
			expect(useAutoRunResumeStore.getState().entries['sess-1']).toMatchObject({
				attempts: 1,
				maxAttempts: policy.maxAttempts,
			});
			expect(useRetryStore.getState().retries).toEqual({});
		});
	});

	it('falls back to the error modal when there is no prompt to resend', () => {
		const tab = createMockAITab({ id: 'tab-2' });
		const session = createMockSession({ id: 'sess-2', aiTabs: [tab], activeTabId: 'tab-2' });
		useSessionStore.setState({ sessions: [session] } as any);
		// No seedSnapshot → nothing captured → cannot auto-retry.

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-2-ai-tab-2', overloadError);

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.state).toBe('error');
		expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(true);
		expect(useRetryStore.getState().retries['sess-2:tab-2']).toBeUndefined();
	});

	// An Auto Run task process owns no AI tab. Before this guard the tab fallback
	// resolved to getActiveTab(), so killing an Auto Run painted the batch's error
	// into the user's unrelated chat tab and flipped the whole agent to `error`.
	it('leaves the active chat tab alone when a running Auto Run errors', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		const pauseBatchOnError = vi.fn();
		const deps = {
			...makeDeps(),
			getBatchStateRef: {
				current: () => ({
					isRunning: true,
					errorPaused: false,
					documents: ['plan.md'],
					currentDocumentIndex: 0,
				}),
			},
			pauseBatchOnErrorRef: { current: pauseBatchOnError },
		} as any;

		renderHook(() => useAgentErrorListener(deps));
		handler!('sess-1-batch-1700000000000', { ...baseError, type: 'agent_crashed' });

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.state).not.toBe('error');
		expect(updated.agentError).toBeUndefined();
		expect(updated.agentErrorPaused ?? false).toBe(false);
		expect(updated.aiTabs[0].logs).toHaveLength(tab.logs.length);
		expect(updated.aiTabs[0].agentError).toBeUndefined();

		// The Auto Run banner is the surface, not the blocking modal.
		expect(pauseBatchOnError).toHaveBeenCalled();
		expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(false);
	});

	// session_not_found nulls the target tab's agentSessionId. Borrowing the
	// active tab for a batch error severed an unrelated conversation's resume
	// chain, which is unrecoverable once the process is gone.
	it('never clears the active chat tab agentSessionId for a batch error', () => {
		const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'claude-abc' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		// No batch state registered: the straggler path still must not touch the tab.
		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-batch-1700000000000', { ...baseError, type: 'session_not_found' });

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].agentSessionId).toBe('claude-abc');
		expect(updated.aiTabs[0].logs).toHaveLength(tab.logs.length);
	});

	it('skips synopsis-process errors', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-synopsis', baseError);

		expect(useSessionStore.getState().sessions[0].state).not.toBe('error');
	});

	it('leaves the open chat tab alone when the Cue assistant fails', () => {
		const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'chat-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-1-cue-assist-1700000000000', { ...baseError, type: 'session_not_found' });
		handler!('sess-1-cue-assist-1700000000000', baseError);

		expect(useSessionStore.getState().sessions[0]).toBe(session);
	});

	describe('effort refused by the provider', () => {
		// The API answering the effort a turn asked for with a 400. Codex dropped
		// `minimal` this way; the only trace was a tab that never got a name.
		const effortRefusal = {
			type: 'unknown',
			timestamp: 1700000000000,
			agentId: 'codex',
			recoverable: true,
			message:
				'{"type":"error","error":{"message":"Unsupported value: \'low\' is not supported with the \'gpt-6-astra\' model. Supported values are: \'medium\', \'high\'.","type":"invalid_request_error","param":"reasoning.effort","code":"unsupported_value"},"status":400}',
		};

		const runningBatchDeps = (pauseBatchOnError: ReturnType<typeof vi.fn>) =>
			({
				...makeDeps(),
				getBatchStateRef: {
					current: () => ({
						isRunning: true,
						errorPaused: false,
						documents: ['plan.md'],
						currentDocumentIndex: 0,
					}),
				},
				pauseBatchOnErrorRef: { current: pauseBatchOnError },
			}) as any;

		beforeEach(() => {
			resetEffortRejections();
			useNotificationStore.setState({ toasts: [] });
		});

		it('notes and toasts a refusal from a spawn this handler otherwise ignores', () => {
			// Tab naming runs in the main process under a synthetic id with no
			// session behind it. The refusal must not be silent just because of that.
			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('tab-naming-abc', effortRefusal);

			expect(resolveEffortLevel('codex', 'low')).toBeUndefined();
			const toasts = useNotificationStore.getState().toasts;
			expect(toasts).toHaveLength(1);
			expect(toasts[0].title).toBe('Codex rejected effort "low"');
		});

		it('notes a refusal from a synopsis, which returns before any other handling', () => {
			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('sess-1-synopsis-1700000000000', effortRefusal);

			expect(resolveEffortLevel('codex', 'low')).toBeUndefined();
		});

		it('leaves a running Auto Run alone when its task is armed to retry itself', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session] } as any);
			const pauseBatchOnError = vi.fn();

			armEffortFallback('sess-1-batch-1700000000000');
			renderHook(() => useAgentErrorListener(runningBatchDeps(pauseBatchOnError)));
			handler!('sess-1-batch-1700000000000', effortRefusal);

			// Parking the run behind an error banner for a task that is about to be
			// re-run would stop the run the retry is trying to save.
			expect(pauseBatchOnError).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].state).not.toBe('error');
			// The refusal is held for the spawn's exit handler to collect.
			expect(settleEffortFallback('sess-1-batch-1700000000000')?.value).toBe('low');
		});

		it('still parks the Auto Run when the task is not armed', () => {
			// No effort override was sent, so nothing will retry: the refusal is of
			// the agent's own setting and the user has to see it.
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session] } as any);
			const pauseBatchOnError = vi.fn();

			renderHook(() => useAgentErrorListener(runningBatchDeps(pauseBatchOnError)));
			handler!('sess-1-batch-1700000000001', effortRefusal);

			expect(pauseBatchOnError).toHaveBeenCalled();
		});

		it('still surfaces the refusal on an ordinary tab turn', () => {
			// The user picked this effort on the tab. Their turn fails with the
			// provider's own message; nothing here rewrites their choice.
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1' });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentErrorListener(makeDeps()));
			handler!('sess-1-ai-tab-1', effortRefusal);

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.state).toBe('error');
			expect(updated.aiTabs[0].agentError?.message).toContain('Unsupported value');
		});
	});
});

describe('useAgentErrorListener - SSH transport errors', () => {
	const sshError = {
		type: 'network_error',
		message: 'Unable to connect to "pedtome" over SSH. Connection closed by UNKNOWN port 65535',
		timestamp: 1700000000000,
		agentId: 'claude-code',
		recoverable: true,
		sshRemoteId: 'remote-1',
	};

	// Its own agent id: an earlier test's dispatch snapshot for `sess-1` would
	// make Agent Resilience auto-retry these and suppress every modal.
	function seedSshSession() {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-ssh', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);
	}

	function mockReachability(reachable: boolean) {
		const checkReachability = vi.fn().mockResolvedValue({
			success: true,
			reachable,
			event: reachable
				? undefined
				: {
						remoteId: 'remote-1',
						remoteName: 'pedtome',
						reachable: false,
						message: sshError.message,
						since: 1,
					},
		});
		(window as any).maestro = {
			...(window as any).maestro,
			sshRemote: { ...((window as any).maestro?.sshRemote || {}), checkReachability },
		};
		return checkReachability;
	}

	beforeEach(() => {
		useSshOutageStore.setState({ outages: {} });
	});

	it('leaves the per-agent modal closed when the remote is confirmed down (the outage dialog covers it)', async () => {
		seedSshSession();
		const check = mockReachability(false);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-ssh-ai-tab-1', sshError);

		await waitFor(() => expect(check).toHaveBeenCalledWith('remote-1'));
		await waitFor(() =>
			expect(useSshOutageStore.getState().outages['remote-1']?.event.remoteName).toBe('pedtome')
		);
		// A live turn died on it: surfaced, so the dialog shows wherever the user is.
		await waitFor(() =>
			expect(useSshOutageStore.getState().outages['remote-1']?.surfaced).toBe(true)
		);
		expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(false);
		// The tab still records the failure.
		expect(useSessionStore.getState().sessions[0].aiTabs[0].agentError?.type).toBe('network_error');
	});

	it('falls back to the per-agent modal when the host answers (a one-off drop)', async () => {
		seedSshSession();
		mockReachability(true);

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-ssh-ai-tab-1', sshError);

		await waitFor(() =>
			expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(true)
		);
	});

	it('does not probe again for a remote already in an outage', async () => {
		seedSshSession();
		const check = mockReachability(false);
		useSshOutageStore.getState().applyReachability({
			remoteId: 'remote-1',
			remoteName: 'pedtome',
			reachable: false,
			since: 1,
		});

		renderHook(() => useAgentErrorListener(makeDeps()));
		handler!('sess-ssh-ai-tab-1', sshError);
		await Promise.resolve();

		expect(check).not.toHaveBeenCalled();
		expect(useModalStore.getState().modals.get('agentError')?.open ?? false).toBe(false);
	});
});

describe('Auto Run history hint for agent_not_installed', () => {
	function runBatchError(error: any) {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-batch', aiTabs: [tab], activeTabId: 'tab-1' });
		useSessionStore.setState({ sessions: [session] } as any);

		const addHistoryEntry = vi.fn();
		const deps = {
			...makeDeps(),
			getBatchStateRef: {
				current: () => ({
					isRunning: true,
					errorPaused: false,
					documents: ['task.md'],
					currentDocumentIndex: 0,
				}),
			},
			pauseBatchOnErrorRef: { current: vi.fn() },
			addHistoryEntryRef: { current: addHistoryEntry },
		};

		renderHook(() => useAgentErrorListener(deps as any));
		handler!('sess-batch-batch-1700000000000', error);
		return addHistoryEntry;
	}

	it('tells the user to restore the runtime rather than reinstall the CLI when runtime-missing', () => {
		const addHistoryEntry = runBatchError({
			...baseError,
			type: 'agent_not_installed',
			message: 'Codex CLI is installed, but the runtime it needs (Node.js) is not on PATH.',
			raw: {
				exitCode: 127,
				stderr: 'env: node: No such file or directory',
			},
		});

		expect(addHistoryEntry).toHaveBeenCalledTimes(1);
		const fullResponse = addHistoryEntry.mock.calls[0][0].fullResponse as string;
		expect(fullResponse).toContain('Restore Node.js to PATH');
		expect(fullResponse).not.toContain('Install the provider CLI');
	});

	it('tells the user to install the provider CLI when the binary itself is not found', () => {
		const addHistoryEntry = runBatchError({
			...baseError,
			type: 'agent_not_installed',
			message: 'Codex CLI not installed.',
			raw: {
				exitCode: 127,
				stderr: 'zsh: command not found: codex',
			},
		});

		expect(addHistoryEntry).toHaveBeenCalledTimes(1);
		const fullResponse = addHistoryEntry.mock.calls[0][0].fullResponse as string;
		expect(fullResponse).toContain(
			'Install the provider CLI (open the error for the install command), then resume'
		);
	});
});
