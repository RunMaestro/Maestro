import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetStore } from '../../../../helpers/resetStores';
import { renderHook, act } from '@testing-library/react';
import { noteStopRunHere } from '../../../../../renderer/services/turnInterrupt';
import { useAgentExitListener } from '../../../../../renderer/hooks/agent/internal/useAgentExitListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import {
	useRetryStore,
	noteDispatch,
	scheduleRetryForError,
	cancelTurnRepair,
} from '../../../../../renderer/stores/retryStore';
import { registerContextCompactionSpawner } from '../../../../../renderer/services/contextCompaction';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { useNotificationStore } from '../../../../../renderer/stores/notificationStore';
import { DEFAULT_BATCH_STATE } from '../../../../../renderer/hooks/batch/batchReducer';
import type { AITab, BatchRunState, Session } from '../../../../../renderer/types';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import {
	addAiTabToUnifiedHistory,
	closeTab,
	reopenUnifiedClosedTab,
} from '../../../../../renderer/utils/tabHelpers';
import {
	snoozeTab,
	snoozeTabGroup,
	wakeSnoozedTab,
	wakeSnoozedTabGroup,
} from '../../../../../renderer/utils/snoozeHelpers';
import { loadReopenedTabContent } from '../../../../../renderer/services/reopenedTabContent';
import { useAgentThinkingListener } from '../../../../../renderer/hooks/agent/internal/useAgentThinkingListener';
import { useAgentToolExecutionListener } from '../../../../../renderer/hooks/agent/internal/useAgentToolExecutionListener';
import { useBatchedSessionUpdates } from '../../../../../renderer/hooks/session/useBatchedSessionUpdates';

let mockIsWebDesktop = false;
vi.mock('../../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => mockIsWebDesktop,
}));

const mockAnnounceAgentFinished = vi.fn();
vi.mock('../../../../../renderer/services/spokenNotices', () => ({
	announceAgentFinished: (...args: unknown[]) => mockAnnounceAgentFinished(...args),
}));

const mockAutoDrive = vi.fn();
vi.mock('../../../../../renderer/services/autoDrive', () => ({
	autoDriveFinishedTurn: async (...args: unknown[]) => mockAutoDrive(...args),
}));

const mockCheckDecline = vi.fn();
vi.mock('../../../../../renderer/services/declinedStep', () => ({
	checkFinishedTurnForDecline: async (...args: unknown[]) => mockCheckDecline(...args),
}));

const mockSummarize = vi.fn();
vi.mock('../../../../../renderer/services/delegationSummary', () => ({
	summarizeFinishedDelegations: (...args: unknown[]) => mockSummarize(...args),
}));

let handler: ((sessionId: string, code: number) => Promise<void>) | undefined;
const mockUnsubscribe = vi.fn();

const mockProcess = {
	onExit: vi.fn((h: any) => {
		handler = h;
		return mockUnsubscribe;
	}),
	getActiveProcesses: vi.fn().mockResolvedValue([]),
};

function makeRef(): {
	current: Map<string, { toolName: string; toolState?: any }>;
} {
	return { current: new Map() };
}

function makeDeps() {
	return {
		getBatchStateRef: { current: null },
		processQueuedItemRef: { current: null },
		addHistoryEntryRef: { current: null },
		spawnBackgroundSynopsisRef: { current: null },
		rightPanelRef: { current: null },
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

beforeEach(() => {
	vi.clearAllMocks();
	useSettingsStore.setState(useSettingsStore.getInitialState(), true);
	useNotificationStore.setState(useNotificationStore.getInitialState(), true);
	useNotificationStore.getState().setOsNotifications(false);
	// Completions are asserted in the inbox, which exists only with the Notification Center on.
	useNotificationStore.getState().setHistoryEnabled(true);
	handler = undefined;
	mockIsWebDesktop = false;
	useRetryStore.setState({ retries: {}, outages: {} } as any);
	resetStore(useSessionStore);
	(window as any).maestro = {
		...window.maestro,
		process: mockProcess,
	};
});

afterEach(async () => {
	// Exit side effects are intentionally deferred; settle them before resetting stores.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
});

describe('useAgentExitListener', () => {
	it('skips terminal-tab format session ids', async () => {
		renderHook(() => useAgentExitListener(makeDeps()));
		await handler!('sess-1-terminal-tab-1', 0);
		expect(mockProcess.getActiveProcesses).not.toHaveBeenCalled();
	});

	it('skips batch session ids', async () => {
		renderHook(() => useAgentExitListener(makeDeps()));
		await handler!('sess-1-batch-tab-1', 0);
		expect(mockProcess.getActiveProcesses).not.toHaveBeenCalled();
	});

	it('transitions an exiting AI tab to idle', async () => {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime: 0,
		});
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].state).toBe('idle');
		expect(updated.state).toBe('idle');
	});

	describe('the spoken notice', () => {
		beforeEach(async () => {
			// An exit defers its notifications by a tick. Let any that an earlier
			// test left pending run now, so they are not counted here.
			await new Promise((r) => setTimeout(r, 0));
			mockAnnounceAgentFinished.mockClear();
		});

		/** An agent whose tab just answered a request. */
		function finishedTurn() {
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: 0,
				logs: [
					{ id: 'l1', timestamp: 1, source: 'user', text: 'Fix the login test' },
					{ id: 'l2', timestamp: 2, source: 'stdout', text: 'Fixed. Tests pass.' },
				],
			} as any);
			const session = createMockSession({
				id: 'sess-1',
				name: 'Backend',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				state: 'busy',
				busySource: 'ai',
				thinkingStartTime: 1000,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'sess-1' } as any);
		}

		async function exit() {
			renderHook(() => useAgentExitListener(makeDeps()));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((r) => setTimeout(r, 0));
			});
		}

		it('reports a finished turn with who finished, the request, and the reply', async () => {
			finishedTurn();
			await exit();

			// Reported even though the finished tab is the one on screen: whether to
			// speak is main's call (the setting, window focus, a live voice session).
			expect(mockAnnounceAgentFinished).toHaveBeenCalledTimes(1);
			expect(mockAnnounceAgentFinished).toHaveBeenCalledWith({
				agentName: 'Backend',
				prompt: 'Fix the login test',
				response: 'Fixed. Tests pass.',
			});
		});

		it('is not reported from a web-desktop client, which does not own the side effects', async () => {
			// The line is spoken on the host, so a browser reporting the same turn
			// would say it a second time.
			mockIsWebDesktop = true;
			finishedTurn();
			await exit();

			expect(mockAnnounceAgentFinished).not.toHaveBeenCalled();
		});

		it('is not reported for a quiet tab main opened hidden for a dispatch callback', async () => {
			finishedTurn();
			const session = useSessionStore.getState().sessions[0];
			useSessionStore.setState({
				sessions: [
					{
						...session,
						aiTabs: session.aiTabs.map((t) => ({ ...t, hidden: true, quietCompletion: true })),
					},
				],
				activeSessionId: 'sess-1',
			} as any);
			await exit();

			expect(mockAnnounceAgentFinished).not.toHaveBeenCalled();
		});
	});

	describe('Auto Drive', () => {
		async function exit(
			code: number,
			overrides: Partial<Parameters<typeof createMockSession>[0]> = {}
		) {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
						activeTabId: 'tab-1',
						state: 'busy',
						...overrides,
					}),
				],
			} as any);
			const deps = makeDeps();
			deps.processQueuedItemRef.current = vi.fn().mockResolvedValue(undefined) as never;
			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', code);
			});
		}

		it('is handed a turn that ended well', async () => {
			await exit(0);
			expect(mockAutoDrive).toHaveBeenCalledTimes(1);
			expect(mockAutoDrive).toHaveBeenCalledWith('sess-1', 'tab-1');
		});

		it('decides before the delegations of the turn are summarized', async () => {
			let decide: () => void = () => {};
			mockAutoDrive.mockReturnValueOnce(new Promise<void>((resolve) => (decide = resolve)));
			await exit(0);
			expect(mockSummarize).not.toHaveBeenCalled();
			decide();
			await vi.waitFor(() => expect(mockSummarize).toHaveBeenCalledWith('sess-1', 'tab-1'));
		});

		it('is not handed a failed turn', async () => {
			await exit(1);
			expect(mockAutoDrive).not.toHaveBeenCalled();
		});

		it('is not handed a turn the queue goes on from', async () => {
			await exit(0, {
				executionQueue: [{ id: 'q1', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'Next' }],
			});
			expect(mockAutoDrive).not.toHaveBeenCalled();
		});

		it('is left to the host by a browser client', async () => {
			mockIsWebDesktop = true;
			await exit(0);
			expect(mockAutoDrive).not.toHaveBeenCalled();
		});
	});

	describe('the declined-step check', () => {
		async function exit(code: number, tab = {}, session = {}) {
			const logs = [
				{ id: 'u1', timestamp: 1, source: 'user', text: 'Buy it' },
				{ id: 'r1', timestamp: 2, source: 'ai', text: 'The order is placed.' },
			];
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', logs, ...tab } as never)],
						activeTabId: 'tab-1',
						state: 'busy',
						...session,
					}),
				],
			} as any);
			const deps = makeDeps();
			deps.processQueuedItemRef.current = vi.fn().mockResolvedValue(undefined) as never;
			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', code);
			});
			return useSessionStore.getState().sessions[0].aiTabs[0];
		}

		it('reads the turn as it ended, even when the queue goes on at once', async () => {
			await exit(
				0,
				{},
				{
					executionQueue: [
						{ id: 'q1', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'Next' },
					],
				}
			);
			expect(mockCheckDecline).toHaveBeenCalledTimes(1);
			const [sessionId, tab] = mockCheckDecline.mock.calls[0];
			expect(sessionId).toBe('sess-1');
			expect(tab.logs.map((entry: { id: string }) => entry.id)).toEqual(['u1', 'r1']);
		});

		it('is not run on a failed turn, or by a browser client', async () => {
			await exit(1);
			mockIsWebDesktop = true;
			await exit(0);
			expect(mockCheckDecline).not.toHaveBeenCalled();
		});

		it("hands a detached turn's exchange to the tab's own model, and no other turn's", async () => {
			const detached = await exit(0, { turnDetached: { agentSessionId: 'side' } });
			expect(detached.pendingMergedContext).toMatch(
				/User: Buy it\n\nOther model: The order is placed\./
			);
			expect((await exit(0)).pendingMergedContext).toBeUndefined();
		});
	});

	describe('the stats row of a finished turn', () => {
		const OLLAMA_QWEN = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
		const MAESTRO_QWEN = {
			type: 'source' as const,
			endpointId: 'maestro-server',
			model: 'qwen3.5-4b',
		};

		/** Finish one turn on a tab with these send-time stamps, and return its stats row. */
		async function recordedRow(
			tabStamps: Record<string, unknown>,
			session: Record<string, unknown> = {}
		): Promise<Record<string, unknown>> {
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: 0,
				logs: [
					{ id: 'l1', timestamp: 1, source: 'user', text: 'Rename formatDate' },
					{ id: 'l2', timestamp: 2, source: 'stdout', text: 'Renamed.' },
				],
				...tabStamps,
			} as any);
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						aiTabs: [tab],
						activeTabId: 'tab-1',
						state: 'busy',
						busySource: 'ai',
						thinkingStartTime: 1000,
						...session,
					}),
				],
				activeSessionId: 'sess-1',
			} as any);

			renderHook(() => useAgentExitListener(makeDeps()));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((r) => setTimeout(r, 0));
			});

			const recordQuery = (window as any).maestro.stats.recordQuery;
			expect(recordQuery).toHaveBeenCalledTimes(1);
			return recordQuery.mock.calls[0][0];
		}

		it('names no source and no tier for a turn on a named model on the provider', async () => {
			const row = await recordedRow({ turnModel: 'opus' });

			expect(row).toMatchObject({ sessionId: 'sess-1', tabId: 'tab-1', source: 'user' });
			expect(row).not.toHaveProperty('runOnEndpoint');
			expect(row).not.toHaveProperty('runOnModel');
			expect(row).not.toHaveProperty('routedTier');
		});

		it('names the model source the turn was sent on', async () => {
			const row = await recordedRow(
				{ turnRunOn: 'qwen3:latest · Ollama', turnRunOnSource: OLLAMA_QWEN },
				{ runOn: OLLAMA_QWEN }
			);

			expect(row).toMatchObject({ runOnEndpoint: 'ep-ollama', runOnModel: 'qwen3:latest' });
			expect(row).not.toHaveProperty('routedTier');
		});

		it('files the turn where it was SENT, not where the agent points when it ends', async () => {
			// Settings are codified at send. The agent's target was changed while the
			// turn ran: once to another source, once back to the provider.
			const retargeted = await recordedRow(
				{ turnRunOn: 'qwen3:latest · Ollama', turnRunOnSource: OLLAMA_QWEN },
				{ runOn: MAESTRO_QWEN }
			);
			expect(retargeted).toMatchObject({ runOnEndpoint: 'ep-ollama', runOnModel: 'qwen3:latest' });

			(window as any).maestro.stats.recordQuery.mockClear();
			const backOnProvider = await recordedRow(
				{ turnRunOn: 'qwen3:latest · Ollama', turnRunOnSource: OLLAMA_QWEN },
				{ runOn: undefined }
			);
			expect(backOnProvider).toMatchObject({
				runOnEndpoint: 'ep-ollama',
				runOnModel: 'qwen3:latest',
			});
		});

		it('does not file a provider turn under a source the agent was pointed at afterwards', async () => {
			const row = await recordedRow({ turnModel: 'opus' }, { runOn: OLLAMA_QWEN });

			expect(row).not.toHaveProperty('runOnEndpoint');
			expect(row).not.toHaveProperty('runOnModel');
		});

		it("records the tier Auto's router chose, and the source that tier launched on", async () => {
			const row = await recordedRow({
				turnModel: 'qwen3.5-4b',
				turnRunOn: 'qwen3.5-4b · Maestro model server',
				turnRunOnSource: MAESTRO_QWEN,
				turnAuto: {
					status: 'routed',
					runOn: MAESTRO_QWEN,
					route: { tier: 'low', effort: 'low', engine: 'Jev (TypeSafe cloud)', calibrated: true },
				},
			});

			expect(row).toMatchObject({
				runOnEndpoint: 'maestro-server',
				runOnModel: 'qwen3.5-4b',
				routedTier: 'low',
			});
		});

		it('records the tier of a routed turn that stayed on the provider', async () => {
			const row = await recordedRow({
				turnModel: 'opus',
				turnAuto: {
					status: 'routed',
					route: { tier: 'high', effort: 'medium', engine: 'Embedding router', calibrated: false },
				},
			});

			expect(row).toMatchObject({ routedTier: 'high' });
			expect(row).not.toHaveProperty('runOnEndpoint');
		});

		it('files a turn by who started it, not by who steered it', async () => {
			const said = (id: string, extra = {}) => ({
				id,
				timestamp: 1,
				source: 'user',
				text: 'Go on.',
				...extra,
			});
			const reply = { id: 'r', timestamp: 2, source: 'stdout', text: 'Done.' };
			const driven = said('d', { autoDrive: true });

			const rows = [];
			for (const logs of [
				[said('p'), reply, driven, reply],
				[driven, said('s', { steered: true }), reply],
				[driven, reply, said('p'), reply],
			]) {
				(window as any).maestro.stats.recordQuery.mockClear();
				const { source, autoDrive } = await recordedRow({ logs });
				rows.push({ source, autoDrive });
			}
			expect(rows).toEqual([
				{ source: 'auto', autoDrive: true },
				{ source: 'auto', autoDrive: true },
				{ source: 'user', autoDrive: undefined },
			]);
		});

		it('records no tier for an Auto turn no router decided', async () => {
			const off = await recordedRow({
				turnAuto: {
					status: 'router-off',
					route: { skipped: 'off', detail: 'Model routing is off.' },
				},
			});
			expect(off).not.toHaveProperty('routedTier');

			(window as any).maestro.stats.recordQuery.mockClear();
			const slow = await recordedRow({
				turnAuto: {
					status: 'no-decision',
					route: { skipped: 'timeout', detail: 'No decision within 400 ms.' },
				},
			});
			expect(slow).not.toHaveProperty('routedTier');
		});
	});

	it('does not say the user stopped a turn that failed after a sleep', async () => {
		const failure = {
			id: 'failed',
			timestamp: 2,
			source: 'error' as const,
			text: 'No answer after the computer woke up',
			agentError: { type: 'network_error', message: 'x', recoverable: true, timestamp: 2 },
		};
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'sess-1',
					aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', logs: [failure as any] })],
					activeTabId: 'tab-1',
					state: 'busy',
				}),
			],
		} as any);
		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await (handler as any)('sess-1-ai-tab-1', 0, undefined, false, true);
		});
		const { logs } = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(logs.map((log) => log.id)).toEqual(['failed']);
	});

	it('writes the canceled line for a Stop pressed in a browser, and not for its own', async () => {
		const ask = { id: 'ask', timestamp: 1, source: 'user' as const, text: 'go' };
		const seed = () =>
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', logs: [ask] })],
						activeTabId: 'tab-1',
						state: 'busy',
					}),
				],
			} as any);
		const lines = () =>
			useSessionStore.getState().sessions[0].aiTabs[0].logs.map((log) => [log.id, log.text]);
		renderHook(() => useAgentExitListener(makeDeps()));
		const exitCanceled = () =>
			act(async () => {
				await (handler as any)('sess-1-ai-tab-1', 0, undefined, false, true);
			});

		seed();
		await exitCanceled();
		// The browser wrote its own copy under the same id, so the two sync into one row.
		expect(lines()).toEqual([
			['ask', 'go'],
			['turn-canceled-ask', 'Canceled by user'],
		]);

		seed();
		noteStopRunHere('sess-1-ai-tab-1');
		await exitCanceled();
		expect(lines()).toEqual([['ask', 'go']]);
	});

	// 2026-10-12: a `--print` turn emits its whole reply on the final result, an
	// instant before exit, so the reply was still in the batch buffer when the
	// exit reducer appended the next queued message's card. The transcript then
	// read "next question, previous answer" and the running turn looked finished.
	it('lands the finished reply before the next queued message card', async () => {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime: 0,
			logs: [{ id: 'u1', timestamp: 1, source: 'user', text: 'first question' }],
		});
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [
				{ id: 'q-next', timestamp: 2, tabId: 'tab-1', type: 'message', text: 'second question' },
			] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const deps = makeDeps();
		deps.processQueuedItemRef.current = vi.fn().mockResolvedValue(undefined) as any;
		// The buffered reply only reaches the store when the batch is flushed.
		let buffered = true;
		deps.batchedUpdater.flushNow.mockImplementation(() => {
			if (!buffered) return;
			buffered = false;
			useSessionStore.getState().setSessions((prev) =>
				prev.map((s) => ({
					...s,
					aiTabs: s.aiTabs.map((t) => ({
						...t,
						logs: [
							...t.logs,
							{ id: 'a1', timestamp: 3, source: 'stdout' as const, text: 'first answer' },
						],
					})),
				}))
			);
		});

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		const logs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
		expect(logs.map((l) => l.text)).toEqual(['first question', 'first answer', 'second question']);
		expect(logs[2].queuedItemId).toBe('q-next');
	});

	describe('on a web-desktop client', () => {
		// Every process:* event is fanned out to every connected browser, so a
		// web-desktop client must render the exit (tab idle) but never run the
		// one-shot effects the desktop renderer owns: stats row, queue dequeue,
		// synopsis (and with it the History entry), spoken notification.
		beforeEach(() => {
			mockIsWebDesktop = true;
		});

		it('flips the tab idle but records no stats row', async () => {
			const tab = createMockAITab({ id: 'tab-1', state: 'busy', thinkingStartTime: 0 });
			const session = createMockSession({
				id: 'sess-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				state: 'busy',
				busySource: 'ai',
				thinkingStartTime: 1000,
			});
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentExitListener(makeDeps()));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((r) => setTimeout(r, 0));
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.aiTabs[0].state).toBe('idle');
			expect(updated.state).toBe('idle');
			expect((window as any).maestro.stats.recordQuery).not.toHaveBeenCalled();
		});

		it('leaves the execution queue intact and dispatches nothing', async () => {
			const tabA = createMockAITab({ id: 'tab-A', state: 'busy', thinkingStartTime: 0 });
			const tabB = createMockAITab({ id: 'tab-B', state: 'idle' });
			const itemB = {
				id: 'item-B',
				timestamp: 1,
				tabId: 'tab-B',
				type: 'message' as const,
				text: 'BRAVO',
				readOnlyMode: true,
			};
			const session = createMockSession({
				id: 'sess-1',
				aiTabs: [tabA, tabB],
				activeTabId: 'tab-A',
				state: 'busy',
				busySource: 'ai',
				executionQueue: [itemB] as any,
			});
			useSessionStore.setState({ sessions: [session] } as any);

			const processQueuedItem = vi.fn().mockResolvedValue(undefined);
			const deps = makeDeps();
			deps.processQueuedItemRef.current = processQueuedItem as any;

			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-A', 0);
				await new Promise((r) => setTimeout(r, 0));
			});

			const updated = useSessionStore.getState().sessions[0];
			expect(updated.aiTabs.find((t) => t.id === 'tab-A')?.state).toBe('idle');
			expect(updated.aiTabs.find((t) => t.id === 'tab-B')?.state).toBe('idle');
			expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-B']);
			expect(updated.state).toBe('idle');
			expect(processQueuedItem).not.toHaveBeenCalled();
		});

		it('never spawns the exit synopsis', async () => {
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: 0,
				agentSessionId: 'asid-1',
				logs: [
					{ id: 'l-user', timestamp: 1, source: 'user', text: 'do work' },
					{ id: 'l-tool', timestamp: 2, source: 'tool', text: 'Edit(file.ts)' },
					{ id: 'l-out', timestamp: 3, source: 'stdout', text: 'done' },
				] as any,
			});
			const session = createMockSession({
				id: 'sess-1',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				state: 'busy',
				busySource: 'ai',
			});
			useSessionStore.setState({ sessions: [session] } as any);

			const spawn = vi.fn();
			const addHistory = vi.fn();
			const deps = makeDeps();
			deps.spawnBackgroundSynopsisRef.current = spawn as any;
			deps.addHistoryEntryRef.current = addHistory as any;

			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((r) => setTimeout(r, 0));
			});

			expect(spawn).not.toHaveBeenCalled();
			expect(addHistory).not.toHaveBeenCalled();
		});
	});

	it('appends a system log on terminal exit', async () => {
		const session = createMockSession({ id: 'sess-1', shellLogs: [] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await handler!('sess-1-terminal', 1);
		});

		const updated = useSessionStore.getState().sessions[0];
		const log = updated.shellLogs[updated.shellLogs.length - 1];
		expect(log?.text).toContain('exited with code 1');
	});

	it('retires a finished orphan and dispatches the next queued item for ANOTHER tab exactly once', async () => {
		// Regression: A is a closed/orphaned tab whose turn just finished. B is a
		// second closed/orphaned tab with a queued read-only message; C is an open
		// tab with a queued read-only message. When A exits, the retire branch must
		// dequeue B's item (in lockstep with the post-reducer spawn) and mark B busy
		// - NOT leave it in the queue. Leaving it queued caused B to run twice (once
		// from queuedItemToProcess at A's exit, again when that run exited) and never
		// surface as busy in the UI.
		const orphanA = createMockAITab({ id: 'tab-A', state: 'busy', thinkingStartTime: 0 });
		const orphanB = createMockAITab({ id: 'tab-B', state: 'idle', agentSessionId: 'asid-B' });
		const tabC = createMockAITab({ id: 'tab-C', state: 'idle' });
		const itemB = {
			id: 'item-B',
			timestamp: 1,
			tabId: 'tab-B',
			type: 'message' as const,
			text: 'BRAVO',
			readOnlyMode: true,
		};
		const itemC = {
			id: 'item-C',
			timestamp: 2,
			tabId: 'tab-C',
			type: 'message' as const,
			text: 'CHARLIE',
			readOnlyMode: true,
		};
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tabC],
			orphanedThinkingTabs: [orphanA, orphanB],
			activeTabId: 'tab-C',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [itemB, itemC] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-A', 0);
			// queued-item dispatch is fired on a setTimeout(0) after the reducer
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		// A retired; B promoted to busy and dequeued; C still queued.
		expect(updated.orphanedThinkingTabs?.map((t) => t.id)).toEqual(['tab-B']);
		expect(updated.orphanedThinkingTabs?.[0].state).toBe('busy');
		expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-C']);
		expect(updated.state).toBe('busy');
		// Spawned exactly once, with B's item.
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
		expect(processQueuedItem.mock.calls[0][1].id).toBe('item-B');
	});

	it('idles the open copy as well when the exiting tab is also parked', async () => {
		const busy = { id: 'tab-A', state: 'busy' as const, thinkingStartTime: 1 };
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [createMockAITab(busy)],
			orphanedThinkingTabs: [createMockAITab(busy)],
			activeTabId: 'tab-A',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [],
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await handler!('sess-1-ai-tab-A', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.orphanedThinkingTabs).toBeUndefined();
		expect(updated.aiTabs.map((t) => [t.id, t.state])).toEqual([['tab-A', 'idle']]);
		expect(updated.state).toBe('idle');
	});

	it('keeps an orphan follow-up queued when another tab owns a blocking session error', async () => {
		// Regression: C (open tab) owns a non-retryable session error, so
		// chooseNextQueuedItem selects no dispatch. The orphan A has a queued
		// follow-up. The runNextOnOrphan branch must not dequeue it or mark A busy
		// when nothing is going to spawn it.
		const orphanA = createMockAITab({ id: 'tab-A', state: 'busy', thinkingStartTime: 0 });
		const tabC = createMockAITab({
			id: 'tab-C',
			state: 'idle',
			agentError: { type: 'auth_error', message: 'boom' } as any,
		});
		const itemA = {
			id: 'item-A',
			timestamp: 1,
			tabId: 'tab-A',
			type: 'message' as const,
			text: 'ALPHA',
			readOnlyMode: true,
		};
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tabC],
			orphanedThinkingTabs: [orphanA],
			activeTabId: 'tab-C',
			state: 'error',
			agentError: { type: 'auth_error', message: 'boom' } as any,
			agentErrorTabId: 'tab-C',
			busySource: 'ai',
			executionQueue: [itemA] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-A', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(processQueuedItem).not.toHaveBeenCalled();
		expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-A']);
		expect(updated.orphanedThinkingTabs?.[0].state).not.toBe('busy');
		expect(updated.agentErrorTabId).toBe('tab-C');
	});

	it('retires a finished orphan with no queued work and goes idle', async () => {
		const orphanA = createMockAITab({ id: 'tab-A', state: 'busy', thinkingStartTime: 0 });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [createMockAITab({ id: 'tab-C', state: 'idle' })],
			orphanedThinkingTabs: [orphanA],
			activeTabId: 'tab-C',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [],
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-A', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.orphanedThinkingTabs).toBeUndefined();
		expect(updated.state).toBe('idle');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	describe('a tab snoozed mid-turn, woken after the turn ended', () => {
		const question = { id: 'q', timestamp: 1, source: 'user' as const, text: 'when?' };
		const HOUR = 60 * 60 * 1000;
		const pane = (id: string) => ({
			kind: 'leaf' as const,
			id: `leaf-${id}`,
			tab: { type: 'ai' as const, id },
		});
		const tiled = {
			activeGroupId: 'g1',
			tabGroups: [
				{
					id: 'g1',
					name: 'Review',
					createdAt: 1,
					focusedPaneId: 'leaf-tab-A',
					layout: {
						kind: 'split' as const,
						id: 'split-1',
						direction: 'row' as const,
						children: [pane('tab-A'), pane('tab-B')],
						sizes: [0.5, 0.5],
					},
				},
			],
			unifiedTabOrder: [
				{ type: 'group' as const, id: 'g1' },
				{ type: 'ai' as const, id: 'tab-C' },
			],
		};

		it.each([
			['on its own', {}, (s: Session) => snoozeTab(s, 'tab-A', Date.now() + HOUR), wakeSnoozedTab],
			[
				'in a group',
				tiled,
				(s: Session) => snoozeTabGroup(s, 'g1', Date.now() + HOUR),
				wakeSnoozedTabGroup,
			],
		])('comes back idle with the reply, snoozed %s', async (_label, layout, snooze, wake) => {
			const open = createMockSession({
				id: 'sess-1',
				toolType: 'claude-code',
				aiTabs: [
					createMockAITab({
						id: 'tab-A',
						state: 'busy',
						thinkingStartTime: 5,
						agentSessionId: null,
						logs: [question],
					}),
					createMockAITab({ id: 'tab-B' }),
					createMockAITab({ id: 'tab-C' }),
				],
				activeTabId: 'tab-A',
				unifiedTabOrder: ['tab-A', 'tab-B', 'tab-C'].map((id) => ({ type: 'ai' as const, id })),
				state: 'busy',
				busySource: 'ai',
				executionQueue: [],
				...layout,
			});
			const { session: snoozed, entry } = snooze(open)!;
			// The provider names a new conversation only once its turn is under way.
			const named = {
				...snoozed,
				orphanedThinkingTabs: snoozed.orphanedThinkingTabs!.map((tab) => ({
					...tab,
					agentSessionId: 'conv-1',
				})),
			};
			useSessionStore.setState({ sessions: [named] } as any);

			const { result: updater } = renderHook(() => useBatchedSessionUpdates());
			renderHook(() =>
				useAgentExitListener({ ...makeDeps(), batchedUpdater: updater.current } as any)
			);
			await act(async () => {
				updater.current.appendLog('sess-1', 'tab-A', true, 'At noon.');
				await handler!('sess-1-ai-tab-A', 0);
			});

			const ended = useSessionStore.getState().sessions[0];
			expect(ended.orphanedThinkingTabs).toBeUndefined();
			const woken = wake(ended, entry.id)!.session.aiTabs.find((t) => t.id === 'tab-A')!;
			expect(woken).toMatchObject({ state: 'idle', agentSessionId: 'conv-1' });
			expect(woken.logs.filter((log) => !log.snoozeReturn).map((log) => log.text)).toEqual([
				'when?',
				'At noon.',
			]);
		});
	});

	describe('a tab closed mid-turn, reopened after the turn ended', () => {
		const question = { id: 'q', timestamp: 1, source: 'user' as const, text: 'when?' };
		const shellOutput = {
			id: 'sh',
			timestamp: 2,
			source: 'stdout' as const,
			text: 'file-a',
			shellCommand: { command: 'ls', cwd: '/repo', status: 'finished' as const, exitCode: 0 },
		};
		const note = { id: 'n', timestamp: 3, source: 'system' as const, text: 'Model changed' };

		/** Close the tab mid-turn, let the turn print `reply` and exit, then reopen the tab. */
		async function closeExitReopen({
			tab = {},
			agent = {},
			exitCode = 0,
			reply = 'At noon.',
			beforeReply,
		}: {
			tab?: Record<string, unknown>;
			agent?: Record<string, unknown>;
			exitCode?: number;
			reply?: string;
			beforeReply?: () => void;
		} = {}) {
			const running = createMockAITab({
				id: 'tab-A',
				state: 'busy',
				thinkingStartTime: 5,
				agentSessionId: 'conv-1',
				logs: [question, shellOutput, note],
				...tab,
			});
			const open = createMockSession({
				id: 'sess-1',
				toolType: 'claude-code',
				aiTabs: [running, createMockAITab({ id: 'tab-B', state: 'idle' })],
				activeTabId: 'tab-A',
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-A' },
					{ type: 'ai', id: 'tab-B' },
				],
				state: 'busy',
				busySource: 'ai',
				executionQueue: [],
				...agent,
			});
			const closed = addAiTabToUnifiedHistory(closeTab(open, 'tab-A')!.session, running, 0);
			useSessionStore.setState({ sessions: [closed] } as any);

			const { result: updater } = renderHook(() => useBatchedSessionUpdates());
			renderHook(() =>
				useAgentExitListener({ ...makeDeps(), batchedUpdater: updater.current } as any)
			);
			await act(async () => {
				beforeReply?.();
				// Still in the batch when the exit arrives, as a `--print` reply is.
				updater.current.appendLog('sess-1', 'tab-A', true, reply);
				updater.current.markDelivered('sess-1', 'tab-A');
				await handler!('sess-1-ai-tab-A', exitCode);
			});

			const { session, tabId } = reopenUnifiedClosedTab(useSessionStore.getState().sessions[0])!;
			useSessionStore.setState({ sessions: [session] } as any);
			return { session, tab: session.aiTabs.find((entry) => entry.id === tabId)! };
		}

		const texts = (tab: { logs: { text: string }[] }) => tab.logs.map((entry) => entry.text);

		it('shows the reply once, after every message it already had', async () => {
			const { session, tab } = await closeExitReopen();

			expect(session.state).toBe('idle');
			expect(tab).toMatchObject({ state: 'idle', agentSessionId: 'conv-1' });
			expect(tab.logs[0]).toMatchObject({ ...question, delivered: true });
			expect(tab.logs.slice(1, 3)).toEqual([shellOutput, note]);
			expect(texts(tab)).toEqual(['when?', 'file-a', 'Model changed', 'At noon.']);
		});

		it('keeps every message when the provider transcript cannot be read', async () => {
			const read = vi.mocked(window.maestro.agentSessions.read);
			read.mockRejectedValue(new Error('unreadable'));
			const { session, tab } = await closeExitReopen();

			await loadReopenedTabContent(session.id, { type: 'ai', id: tab.id });

			const after = useSessionStore
				.getState()
				.sessions[0].aiTabs.find((entry) => entry.id === tab.id)!;
			expect(texts(after)).toEqual(['when?', 'file-a', 'Model changed', 'At noon.']);
		});

		it('keeps what a failed turn wrote before it stopped', async () => {
			const { tab } = await closeExitReopen({ exitCode: 1, reply: 'At no' });

			expect(tab.state).toBe('idle');
			expect(texts(tab)).toEqual(['when?', 'file-a', 'Model changed', 'At no']);
		});

		it('drops the thinking of the turn, as an open tab does', async () => {
			const thinking = { id: 't', timestamp: 4, source: 'thinking' as const, text: 'hmm' };
			const { tab } = await closeExitReopen({
				tab: { logs: [question, thinking], showThinking: 'on' },
			});

			expect(texts(tab)).toEqual(['when?', 'At noon.']);
		});

		it('keeps sticky thinking and the real result of a tool that ended after the close', async () => {
			const tool = {
				id: 'tool-c1',
				timestamp: 4,
				source: 'tool' as const,
				text: 'Read',
				metadata: { toolState: { status: 'running' as const } },
			};
			let onThinking: any;
			let onTool: any;
			const process = window.maestro.process as any;
			process.onThinkingChunk = vi.fn((h: any) => ((onThinking = h), vi.fn()));
			process.onToolExecution = vi.fn((h: any) => ((onTool = h), vi.fn()));
			renderHook(() => useAgentThinkingListener());
			renderHook(() => useAgentToolExecutionListener());

			const { tab } = await closeExitReopen({
				tab: { logs: [question, tool], showThinking: 'sticky' },
				beforeReply: () => {
					onTool('sess-1-ai-tab-A', {
						toolCallId: 'c1',
						toolName: 'Read',
						state: { status: 'completed' },
						timestamp: 5,
					});
					onThinking('sess-1-ai-tab-A', 'It is lunch.');
				},
			});

			expect(texts(tab)).toEqual(['when?', 'Read', 'It is lunch.', 'At noon.']);
			expect(tab.logs[1].metadata?.toolState?.status).toBe('completed');
			expect(tab.logs[1].metadata?.toolState?.interrupted).toBeUndefined();
		});

		it.each([
			{ where: 'before the provider named the conversation', tab: { agentSessionId: null } },
			{
				where: 'on an SSH agent',
				agent: { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } },
			},
			{ where: 'in a browser client', browser: true },
		])('shows the reply $where', async ({ tab: overrides, agent, browser }) => {
			mockIsWebDesktop = !!browser;
			const { tab } = await closeExitReopen({ tab: overrides, agent });

			expect(tab.state).toBe('idle');
			expect(texts(tab)).toEqual(['when?', 'file-a', 'Model changed', 'At noon.']);
		});
	});

	// Desktop document/spec-mode Auto Run synopsizes each task from this exit path,
	// which sets up the synopsis and dispatches it via runExitSynopsis (reaching
	// spawnBackgroundSynopsisRef), so the run-scoped model override must reach the
	// synopsis spawn config here for parity with the CLI batch processor.
	function setupSynopsisRun(opts: {
		sessionCustomModel?: string;
		runModelOverride?: string;
		turnProvider?: string;
		turnModel?: string;
		tabConversation?: string | null;
		/** Conversations the tab holds with providers other than the agent's. */
		providerSessions?: AITab['providerSessions'];
	}) {
		const tab = createMockAITab({
			id: 'tab-1',
			turnProvider: opts.turnProvider,
			turnModel: opts.turnModel,
			state: 'busy',
			thinkingStartTime: 0,
			agentSessionId: opts.tabConversation === undefined ? 'asid-1' : opts.tabConversation,
			providerSessions: opts.providerSessions,
			// Auto Run tabs opt into the exit-path synopsis via saveToHistory.
			saveToHistory: true,
			// Thinking on -> tool logs are recorded, so the activity gate trusts the
			// tool log below as evidence of meaningful work.
			showThinking: 'on',
			logs: [
				{ id: 'l-user', timestamp: 1, source: 'user', text: 'do the task' },
				{ id: 'l-tool', timestamp: 2, source: 'tool', text: 'Edit(file.ts)' },
			],
		} as any);
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
			toolType: 'codex',
			customModel: opts.sessionCustomModel,
			// What another tab of this agent reported last.
			agentSessionId: 'asid-other-tab',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const spawn = vi.fn().mockResolvedValue({ success: false });
		const deps = makeDeps();
		deps.spawnBackgroundSynopsisRef.current = spawn as any;
		// runExitSynopsis bails before spawning unless a history-entry sink exists.
		deps.addHistoryEntryRef.current = vi.fn() as any;
		// The active run exposes its per-run model override via getBatchStateRef.
		const batchState: BatchRunState = {
			...DEFAULT_BATCH_STATE,
			isRunning: true,
			runModelOverride: opts.runModelOverride,
		};
		deps.getBatchStateRef.current = (() => batchState) as any;
		return { deps, spawn };
	}

	it('records the completed owner when a different provider is selected at exit', async () => {
		const { deps, spawn } = setupSynopsisRun({ sessionCustomModel: 'agent-model' });
		const session = useSessionStore.getState().sessions[0];
		session.aiTabs[0] = {
			...session.aiTabs[0],
			tabProvider: 'codex',
			turnProvider: 'claude-code',
			turnRunOnTarget: { type: 'source', endpointId: 'local', model: 'frozen-local' },
			agentSessionId: 'codex-live',
			providerSessions: { 'claude-code': { agentSessionId: 'claude-parked' } },
		};
		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(spawn).toHaveBeenCalled();
		expect(spawn.mock.calls[0]).toContain('claude-parked');
		expect(spawn.mock.calls[0]).toContain('claude-code');
		expect(spawn.mock.calls[0][5].runOnOverride).toEqual({
			type: 'source',
			endpointId: 'local',
			model: 'frozen-local',
		});
	});

	it('spawns the exit-path synopsis under the run model override, not the session model', async () => {
		const { deps, spawn } = setupSynopsisRun({
			sessionCustomModel: 'session-sonnet',
			runModelOverride: 'run-opus',
		});

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(spawn).toHaveBeenCalledTimes(1);
		// 6th arg is the synopsis sessionConfig.
		const sessionConfig = spawn.mock.calls[0][5];
		expect(sessionConfig.customModel).toBe('run-opus');
	});

	it.each([
		{ tabConversation: 'asid-1', resumed: ['asid-1'] },
		{ tabConversation: null, resumed: [] },
	])(
		'resumes only the finished tab own conversation (tab: $tabConversation)',
		async ({ tabConversation, resumed }) => {
			const { deps, spawn } = setupSynopsisRun({ tabConversation });

			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((r) => setTimeout(r, 0));
			});

			// 3rd arg is the conversation the synopsis resumes.
			expect(spawn.mock.calls.map((call) => call[2])).toEqual(resumed);
		}
	);

	it('falls back to the session model when the run has no model override', async () => {
		const { deps, spawn } = setupSynopsisRun({
			sessionCustomModel: 'session-sonnet',
			runModelOverride: undefined,
		});

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(spawn).toHaveBeenCalledTimes(1);
		const sessionConfig = spawn.mock.calls[0][5];
		expect(sessionConfig.customModel).toBe('session-sonnet');
	});

	async function synopsisModelFor(opts: Parameters<typeof setupSynopsisRun>[0]) {
		const { deps, spawn } = setupSynopsisRun(opts);
		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(spawn).toHaveBeenCalledTimes(1);
		return spawn.mock.calls[0][5].customModel;
	}

	// The synopsis resumes the tab's own provider session. Resuming it on another
	// model writes a model switch into that thread (Codex warns "This session was
	// recorded with model X" on the next turn), so it runs on the model the turn
	// was codified with at send.
	it('resumes the synopsis on the tab turn model, not the agent default', async () => {
		const model = await synopsisModelFor({
			sessionCustomModel: 'gpt-6.1-sol',
			turnProvider: 'codex',
			turnModel: 'gpt-6-astra',
		});
		expect(model).toBe('gpt-6-astra');
	});

	it('passes an undefined turn model through so the provider default runs again', async () => {
		const model = await synopsisModelFor({
			sessionCustomModel: 'gpt-6.1-sol',
			turnProvider: 'codex',
			turnModel: undefined,
		});
		expect(model).toBeUndefined();
	});

	it('keeps the run model override ahead of the tab turn model', async () => {
		const model = await synopsisModelFor({
			runModelOverride: 'run-opus',
			turnProvider: 'codex',
			turnModel: 'gpt-6-astra',
		});
		expect(model).toBe('run-opus');
	});

	// Settings are codified at send: a turn stamped under another provider than
	// the agent's default ran there, so the synopsis resumes that provider's
	// session with the model it was codified with. Provider and model travel
	// together, so a model is never sent to a provider it does not belong to.
	it('resumes a turn stamped under another provider on that provider and its model', async () => {
		const { deps, spawn } = setupSynopsisRun({
			sessionCustomModel: 'gpt-6.1-sol',
			turnProvider: 'claude-code',
			turnModel: 'opus',
			providerSessions: { 'claude-code': { agentSessionId: 'asid-claude' } },
		});
		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(spawn).toHaveBeenCalledTimes(1);
		expect(spawn.mock.calls[0][2]).toBe('asid-claude');
		expect(spawn.mock.calls[0]).toContain('claude-code');
		expect(spawn.mock.calls[0][5].customModel).toBe('opus');
	});

	// Agent Resilience: the exiting turn failed and a resend is counting down.
	// The reducer must leave the queue alone. Draining it would fail every item
	// against the same provider, and the dispatch would supersede the pending
	// retry (noteDispatch), silently discarding the prompt that is waiting.
	it('holds the execution queue while a retry is counting down', async () => {
		const tab = createMockAITab({ id: 'tab-1', state: 'busy', thinkingStartTime: 0 });
		const queued = {
			id: 'item-1',
			timestamp: 1,
			tabId: 'tab-1',
			type: 'message' as const,
			text: 'QUEUED',
			readOnlyMode: true,
		};
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [queued] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);
		useRetryStore.setState({
			retries: {
				'sess-1:tab-1': {
					sessionId: 'sess-1',
					tabId: 'tab-1',
					key: 'sess-1:tab-1',
					outageId: 'outage-1',
					strategy: { kind: 'fixed', delayMs: 60_000, maxAttempts: 5 },
					mode: 'auto',
					status: 'scheduled',
					attempt: 0,
					startedAt: 0,
					nextRetryAt: 60_000,
					lastMessage: 'overloaded',
				},
			},
		} as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 1);
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-1']);
		expect(updated.aiTabs[0].state).toBe('idle');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	// The same hold for a tab closed mid-turn. The held item is that tab's own
	// next item, so without the hold the reducer takes it off the queue and marks
	// the tab busy with no process behind it.
	it('parks a closed tab idle, its message still queued, while a retry is counting down', async () => {
		const held = { id: 'item-1', timestamp: 1, tabId: 'tab-A', type: 'message', text: 'HELD' };
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [createMockAITab({ id: 'tab-C', state: 'idle' })],
			orphanedThinkingTabs: [createMockAITab({ id: 'tab-A', state: 'busy', thinkingStartTime: 0 })],
			activeTabId: 'tab-C',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [held] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);
		useRetryStore.setState({
			retries: {
				'sess-1:tab-A': { sessionId: 'sess-1', tabId: 'tab-A', status: 'scheduled' },
			},
		} as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-A', 1);
			await new Promise((r) => setTimeout(r, 0));
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.executionQueue.map((i) => i.id)).toEqual(['item-1']);
		expect(updated.orphanedThinkingTabs?.map((t) => [t.id, t.state])).toEqual([['tab-A', 'idle']]);
		expect(updated.state).toBe('idle');
		expect(processQueuedItem).not.toHaveBeenCalled();
	});

	// A failed attempt is not a completed turn. Each attempt of an outage used to
	// raise a green "success" toast quoting whatever the dying turn printed last,
	// so the user was told the work was done three times while it had not run.
	it.each([
		['raises no completion toast while a retry is counting down', true, 0],
		['raises the completion toast once no retry is pending', false, 1],
	])('%s', async (_name, retryPending, expectedToasts) => {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime: 0,
			logs: [
				{ id: 'u', timestamp: 1, source: 'user', text: 'do the thing' },
				{ id: 'a', timestamp: 2, source: 'stdout', text: 'Halfway there before it died.' },
			],
		});
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [],
		});
		useSessionStore.setState({ sessions: [session] } as any);
		useNotificationStore.setState({ toasts: [] } as any);
		if (retryPending) {
			useRetryStore.setState({
				retries: {
					'sess-1:tab-1': {
						sessionId: 'sess-1',
						tabId: 'tab-1',
						key: 'sess-1:tab-1',
						outageId: 'outage-1',
						status: 'scheduled',
						attempt: 0,
						startedAt: 0,
						nextRetryAt: 60_000,
						lastMessage: 'Your workspace is out of credits.',
					},
				},
			} as any);
		}

		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 1);
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(useNotificationStore.getState().toasts).toHaveLength(expectedToasts);
		expect(useNotificationStore.getState().history).toHaveLength(expectedToasts);
	});

	it('drains the queue normally once the retry has settled', async () => {
		// Same shape as above with no retry entry: proves the hold is the retry's
		// doing, not the exit code or the read-only flag.
		const tab = createMockAITab({ id: 'tab-1', state: 'busy', thinkingStartTime: 0 });
		const queued = {
			id: 'item-1',
			timestamp: 1,
			tabId: 'tab-1',
			type: 'message' as const,
			text: 'QUEUED',
			readOnlyMode: true,
		};
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
			busySource: 'ai',
			executionQueue: [queued] as any,
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const processQueuedItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps();
		deps.processQueuedItemRef.current = processQueuedItem as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 1);
			await new Promise((r) => setTimeout(r, 0));
		});

		expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([]);
		expect(processQueuedItem).toHaveBeenCalledTimes(1);
	});

	// The whole point of tying the compaction to this exit: the failed turn's
	// process is gone (no second writer on the provider session), the tab has
	// been settled, and no synopsis or completion runs for a turn that is about
	// to be re-run.
	it('starts a waiting context compaction once the failed turn has exited', async () => {
		const compact = vi.fn(() => new Promise<{ success: boolean }>(() => {}));
		registerContextCompactionSpawner(compact);
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime: 0,
			agentSessionId: 'claude-abc',
			saveToHistory: true,
			// Tool calls are not recorded, so the turn counts as work and only the
			// pending repair keeps the synopsis off the session being repaired.
			showThinking: 'off',
		});
		const session = createMockSession({
			id: 'sess-1',
			toolType: 'claude-code',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
		});
		useSessionStore.setState({ sessions: [session] } as any);
		noteDispatch(
			'sess-1',
			{ id: 'turn-1', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'hi' },
			{} as any
		);
		scheduleRetryForError('sess-1', 'tab-1', {
			type: 'token_exhaustion',
			message: 'Prompt is too long',
			recoverable: true,
			timestamp: 1,
			agentId: 'claude-code',
		} as any);
		expect(compact).not.toHaveBeenCalled();

		const deps = makeDeps();
		const spawnSynopsis = vi.fn();
		deps.spawnBackgroundSynopsisRef = { current: spawnSynopsis } as any;
		const processQueuedItem = vi.fn().mockResolvedValue(true);
		deps.processQueuedItemRef = { current: processQueuedItem } as any;

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 1);
		});

		expect(compact).toHaveBeenCalledTimes(1);
		// The turn still reads as running, the parked prompt was not drained, and
		// the turn that died got no synopsis.
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.aiTabs[0].state).toBe('busy');
		expect(updated.state).toBe('busy');
		expect(updated.executionQueue.map((i) => i.id)).toEqual(['turn-1']);
		expect(processQueuedItem).not.toHaveBeenCalled();
		expect(spawnSynopsis).not.toHaveBeenCalled();
		expect(useRetryStore.getState().retries['sess-1:tab-1']?.status).toBe('in-flight');

		cancelTurnRepair('sess-1');
		registerContextCompactionSpawner(null);
	});

	it('deletes activeHiddenToolRef entry on AI exit', async () => {
		const tab = createMockAITab({ id: 'tab-1', state: 'busy' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		const deps = makeDeps();
		deps.activeHiddenToolRef.current.set('sess-1:tab-1', { toolName: 'Read' });

		renderHook(() => useAgentExitListener(deps));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
		});

		expect(deps.activeHiddenToolRef.current.has('sess-1:tab-1')).toBe(false);
	});
	it.each([true, false])(
		'records a final completion with viewing=%s while retaining popup/audio defaults',
		async (viewing) => {
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: Date.now() - 100,
				logs: [],
			});
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1', state: 'busy' }),
				],
				activeSessionId: viewing ? 'sess-1' : '',
			});
			const speak = vi.fn().mockResolvedValue(undefined);
			window.maestro.notification.speak = speak;
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			renderHook(() => useAgentExitListener(makeDeps()));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(useNotificationStore.getState().history).toHaveLength(1);
			expect(useNotificationStore.getState().toasts).toHaveLength(viewing ? 0 : 1);
			expect(speak).toHaveBeenCalledTimes(1);
		}
	);

	it.each([
		['a hidden quiet tab (a callback main opened)', { hidden: true, quietCompletion: true }, 0, 0],
		['a quiet tab the user revealed', { hidden: false, quietCompletion: true }, 1, 1],
		['an ordinary hidden dispatch tab', { hidden: true }, 1, 1],
	])(
		'finishing in %s records the completion, with %i popups and %i cues',
		async (_label, fields, popups, cues) => {
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: Date.now() - 100,
				logs: [],
				...fields,
			});
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1', state: 'busy' }),
				],
				activeSessionId: '',
			});
			const speak = vi.fn().mockResolvedValue(undefined);
			window.maestro.notification.speak = speak;
			useNotificationStore.getState().setAudioFeedback(true, 'say');
			renderHook(() => useAgentExitListener(makeDeps()));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(useNotificationStore.getState().history).toHaveLength(1);
			expect(useNotificationStore.getState().toasts).toHaveLength(popups);
			expect(speak).toHaveBeenCalledTimes(cues);
		}
	);

	// F-H6-2: a plain SSH turn whose local ssh was killed raised the Agent Error
	// modal and an error entry, and ALSO a green "Completed in 20s" toast quoting
	// the partial reply.
	it.each([
		['an error raised during this turn', 1_000, 0],
		['an error left over from an earlier turn', -1_000, 1],
	])('counts the success toasts of a turn with %s', async (_label, errorOffset, count) => {
		const thinkingStartTime = Date.now() - 100;
		const agentError = {
			type: 'agent_crashed',
			message: 'Claude Code was terminated by SIGKILL before it finished.',
			recoverable: true,
			agentId: 'claude-code',
			timestamp: thinkingStartTime + errorOffset,
		} as any;
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime,
			agentError,
			logs: [
				{ id: 'u', timestamp: thinkingStartTime, source: 'user', text: 'go' },
				{ id: 'a', timestamp: thinkingStartTime + 1, source: 'stdout', text: 'partial' },
			],
		});
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'sess-1', aiTabs: [tab], activeTabId: 'tab-1', state: 'busy' }),
			],
			activeSessionId: '',
		});
		renderHook(() => useAgentExitListener(makeDeps()));
		await act(async () => {
			await handler!('sess-1-ai-tab-1', 0);
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const successes = useNotificationStore
			.getState()
			.history.filter((entry: any) => entry.type === 'success');
		expect(successes).toHaveLength(count);
	});

	it.each([false, true])(
		'records intermediate queued replies only when opted in (%s)',
		async (enabled) => {
			useSettingsStore.setState({ notificationHistoryQueuedReplies: enabled });
			const tab = createMockAITab({
				id: 'tab-1',
				state: 'busy',
				thinkingStartTime: Date.now() - 100,
				logs: [],
			});
			const queued = {
				id: 'next',
				timestamp: 1,
				tabId: 'tab-1',
				type: 'message' as const,
				text: 'Next',
				readOnlyMode: true,
			};
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						aiTabs: [tab],
						activeTabId: 'tab-1',
						state: 'busy',
						executionQueue: [queued],
					}),
				],
			});
			const dispatch = vi.fn().mockResolvedValue(undefined);
			const deps = makeDeps();
			deps.processQueuedItemRef.current = dispatch as never;
			renderHook(() => useAgentExitListener(deps));
			await act(async () => {
				await handler!('sess-1-ai-tab-1', 0);
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(useNotificationStore.getState().history).toHaveLength(enabled ? 1 : 0);
			expect(useNotificationStore.getState().toasts).toHaveLength(0);
		}
	);
});
