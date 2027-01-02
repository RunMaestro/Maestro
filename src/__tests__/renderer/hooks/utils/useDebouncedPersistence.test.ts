import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	useDebouncedPersistence,
	prepareSessionForPersistence,
	DEFAULT_DEBOUNCE_DELAY,
	SESSION_PERSISTENCE_BASELINE_EVENT,
	SESSION_PERSISTENCE_DEHYDRATE_EVENT,
	type SessionPersistenceDehydrateDetail,
	rebasePendingSessionChanges,
} from '../../../../renderer/hooks/utils/useDebouncedPersistence';
import { MAX_CLOSED_TAB_HISTORY } from '../../../../shared/closedTabHistory';
import type {
	Session,
	AITab,
	LogEntry,
	FilePreviewTab,
	UnifiedTabRef,
	TerminalTab,
} from '../../../../renderer/types';
import type { BrowserTab } from '../../../../shared/browserPage';
import {
	switchTabProvider,
	updateProviderSlot,
	type NativeSessionBinding,
} from '../../../../shared/maestro-lib/agents/providerSwap';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { resetStore } from '../../../helpers/resetStores';
import { createMockSession } from '../../../helpers/mockSession';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockFileTab,
	createMockTerminalTab,
} from '../../../helpers/mockTab';

import { useSessionLifecycleSync } from '../../../../renderer/hooks/session/useSessionLifecycleSync';
import { mergeSessionPersistenceChanges } from '../../../../shared/sessionPersistenceMerge';
import { BridgeTransportError } from '../../../../shared/bridgeError';

// The renderer sentry module only exports these two helpers, so a full mock is
// safe and avoids pulling @sentry/electron/renderer into jsdom. Lets us assert
// what does / doesn't reach Sentry on a failed flush (MAESTRO-QF).
const { captureExceptionMock } = vi.hoisted(() => ({ captureExceptionMock: vi.fn() }));
vi.mock('../../../../renderer/utils/sentry', () => ({
	captureException: captureExceptionMock,
	captureMessage: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeLog = (id: string): LogEntry => ({
	id,
	timestamp: Date.now(),
	source: 'ai',
	text: `log-${id}`,
});

const makeFilePreviewTab = (overrides: Partial<FilePreviewTab> = {}): FilePreviewTab =>
	createMockFileTab({
		id: `file-tab-${Math.random().toString(36).slice(2, 8)}`,
		content: 'console.log("test");',
		...overrides,
	});

const makeTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		id: `tab-${Math.random().toString(36).slice(2, 8)}`,
		...overrides,
	});

const makeBrowserTab = (overrides: Partial<BrowserTab> = {}): BrowserTab =>
	createMockBrowserTab({
		id: `browser-${Math.random().toString(36).slice(2, 8)}`,
		url: 'https://example.com/docs',
		title: 'Example Docs',
		...overrides,
	});

const makeTerminalTab = (overrides: Partial<TerminalTab> = {}): TerminalTab =>
	createMockTerminalTab({
		id: overrides.id ?? `term-${Math.random().toString(36).slice(2, 8)}`,
		cwd: overrides.cwd ?? '/home/user',
		...overrides,
	});

const makeWizardState = (
	overrides: Partial<NonNullable<AITab['wizardState']>> = {}
): NonNullable<AITab['wizardState']> => ({
	isActive: true,
	mode: 'new',
	confidence: 0,
	conversationHistory: [],
	previousUIState: {
		readOnlyMode: false,
		saveToHistory: false,
		showThinking: 'off',
	},
	...overrides,
});

const makeSession = (overrides: Partial<Session> = {}): Session => {
	const defaultTab = makeTab({ id: 'default-tab' });
	return createMockSession({
		id: `session-${Math.random().toString(36).slice(2, 8)}`,
		cwd: '/test',
		fullPath: '/test',
		projectRoot: '/test',
		aiTabs: [defaultTab],
		activeTabId: defaultTab.id,
		...overrides,
	});
};

const makeInitialLoadRef = (value: boolean) => ({ current: value });

function seedSessions(sessions: Session[]) {
	useSessionStore.setState({ sessions });
}

function mockPersistedSessions(initial: Session[]) {
	let stored = structuredClone(initial);
	const save = async (updates: Session[], removedIds: string[] = [], baselines?: Session[]) => {
		stored = stored.filter((session) => !removedIds.includes(session.id));
		for (const update of updates) {
			const index = stored.findIndex((session) => session.id === update.id);
			if (index < 0) stored.push(update);
			else {
				const baseline = baselines?.find((session) => session.id === update.id);
				if (!baseline) throw new Error('Session save rejected: missing observed baseline');
				stored[index] = mergeSessionPersistenceChanges(update, stored[index], baseline, true);
			}
		}
		return true;
	};
	vi.mocked(window.maestro.sessions.setAll).mockImplementation((updates, baselines) =>
		save(updates, [], baselines)
	);
	vi.mocked(window.maestro.sessions.setMany).mockImplementation(save);
	return () => stored;
}

function renderPersistence(initialLoadRef: { current: boolean }, delay?: number) {
	return renderHook(() =>
		delay === undefined
			? useDebouncedPersistence(initialLoadRef)
			: useDebouncedPersistence(initialLoadRef, delay)
	);
}

/** Seed sessions, mount persistence hook, flushNow, and return the persisted array passed to setAll. */
function flushAndGetPersisted(sessions: Session | Session[]): Session[] {
	const list = Array.isArray(sessions) ? sessions : [sessions];
	seedSessions(list);
	const { result } = renderPersistence(makeInitialLoadRef(true));
	act(() => {
		result.current.flushNow(useSessionStore.getState().sessions);
	});
	return vi.mocked(window.maestro.sessions.setAll).mock.calls.at(-1)?.[0] as Session[];
}

function dispatchBaselineEvent(sessions: Session[], recovered?: boolean) {
	window.dispatchEvent(
		new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, {
			detail: recovered !== undefined ? { sessions, recovered } : { sessions },
		})
	);
}

function setBridgeState(state: string, emitEvent = false) {
	(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = state;
	if (emitEvent) {
		window.dispatchEvent(new CustomEvent('maestro:bridge-state', { detail: { state } }));
	}
}

function captureLifecycleSyncListeners() {
	const previousListener = window.maestro.sessions.onLifecycleSync;
	const listeners = new Set<Parameters<typeof window.maestro.sessions.onLifecycleSync>[0]>();
	window.maestro.sessions.onLifecycleSync = (callback) => {
		listeners.add(callback);
		return () => listeners.delete(callback);
	};
	return {
		emit: (
			payload: Parameters<Parameters<typeof window.maestro.sessions.onLifecycleSync>[0]>[0]
		) => {
			for (const listener of listeners) listener(payload);
		},
		restore: () => {
			window.maestro.sessions.onLifecycleSync = previousListener;
		},
	};
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('useDebouncedPersistence', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		resetStore(useSessionStore);
		// The hook refuses to write a tree that was never read from disk. Every
		// test here is about what happens AFTER a successful read, so model one.
		useSessionStore.setState({ sessionsReadOk: true });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	// -----------------------------------------------------------------------
	// Queue synchronization during streaming
	// -----------------------------------------------------------------------
	describe('queue synchronization during streaming', () => {
		it('persists a dequeue promptly while another agent keeps streaming', async () => {
			const item = { id: 'consumed', type: 'message' as const, text: 'Ja bitte', timestamp: 1 };
			const owner = makeSession({ id: 'owner', executionQueue: [item] });
			const other = makeSession({ id: 'streaming' });
			seedSessions([owner, other]);
			const stored = mockPersistedSessions([owner, other]);
			renderPersistence(makeInitialLoadRef(true));
			act(() => seedSessions([{ ...owner, executionQueue: [] }, other]));
			for (let i = 0; i < 4; i++) {
				await act(async () => {
					await vi.advanceTimersByTimeAsync(500);
				});
				act(() =>
					useSessionStore
						.getState()
						.setSessions((prev) =>
							prev.map((session) =>
								session.id === other.id ? { ...session, contextUsage: i + 1 } : session
							)
						)
				);
			}
			expect(stored().find((session) => session.id === owner.id)?.executionQueue).toEqual([]);
		});

		it('bounds persistence delay even when ordinary session updates never stop', async () => {
			const session = makeSession({ id: 'streaming' });
			seedSessions([session]);
			const stored = mockPersistedSessions([session]);
			renderPersistence(makeInitialLoadRef(true));
			for (let i = 1; i <= 20; i++) {
				act(() => seedSessions([{ ...session, contextUsage: i }]));
				await act(async () => {
					await vi.advanceTimersByTimeAsync(500);
				});
			}
			expect(stored()[0].contextUsage).toBeGreaterThan(0);
		});

		it('coalesces a synchronous queue burst into one save of the final queue', async () => {
			const session = makeSession({ id: 'queue' });
			seedSessions([session]);
			const stored = mockPersistedSessions([session]);
			renderPersistence(makeInitialLoadRef(true));
			const item = { id: 'queued', type: 'message' as const, text: 'new work', timestamp: 1 };
			act(() => {
				seedSessions([{ ...session, executionQueue: [item] }]);
				seedSessions([{ ...session, executionQueue: [{ ...item, paused: true }] }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(stored()[0].executionQueue).toEqual([{ ...item, paused: true }]);
			expect(
				vi.mocked(window.maestro.sessions.setAll).mock.calls.length +
					vi.mocked(window.maestro.sessions.setMany).mock.calls.length
			).toBe(1);
		});
	});

	// -----------------------------------------------------------------------
	// Regression: never write a session tree that was never read
	// -----------------------------------------------------------------------
	describe('sessionsReadOk gate', () => {
		it.each([
			[
				'on the debounce timer',
				(hook: ReturnType<typeof renderPersistence>) => {
					void hook;
					act(() => seedSessions([makeSession()]));
					act(() => vi.advanceTimersByTime(5000));
				},
			],
			[
				'on flushNow with a snapshot',
				(hook: ReturnType<typeof renderPersistence>) => {
					act(() => {
						hook.result.current.flushNow([makeSession()]);
					});
				},
			],
			[
				'on unmount',
				(hook: ReturnType<typeof renderPersistence>) => {
					act(() => seedSessions([makeSession()]));
					hook.unmount();
				},
			],
		])('does not persist %s when the read never came back', (_label, trigger) => {
			useSessionStore.setState({ sessionsReadOk: false });
			const hook = renderPersistence(makeInitialLoadRef(true));
			trigger(hook);

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});
	});

	// -----------------------------------------------------------------------
	// flushNow resolves when the write is done (maestro-cli tab reopen awaits it)
	// -----------------------------------------------------------------------
	describe('flushNow promise', () => {
		function gateWrites() {
			const releases: Array<() => void> = [];
			const write = () => new Promise<boolean>((resolve) => releases.push(() => resolve(true)));
			vi.mocked(window.maestro.sessions.setAll).mockImplementation(write);
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(write);
			return releases;
		}

		afterEach(() => {
			vi.mocked(window.maestro.sessions.setAll).mockResolvedValue(undefined as never);
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(undefined as never);
		});

		it('resolves only after the write has finished', async () => {
			const releases = gateWrites();
			const hook = renderPersistence(makeInitialLoadRef(true));
			let done = false;

			const flushed = hook.result.current.flushNow([makeSession()]).then(() => {
				done = true;
			});
			await vi.waitFor(() => expect(releases).toHaveLength(1));
			expect(done).toBe(false);

			releases[0]();
			await flushed;
			expect(done).toBe(true);
		});

		it('a flush asked for mid-write resolves after the rerun, not the older write', async () => {
			const releases = gateWrites();
			const hook = renderPersistence(makeInitialLoadRef(true));
			const session = makeSession();

			const first = hook.result.current.flushNow([session]);
			await vi.waitFor(() => expect(releases).toHaveLength(1));
			let secondDone = false;
			const second = hook.result.current.flushNow([{ ...session, name: 'Renamed' }]).then(() => {
				secondDone = true;
			});

			releases[0]();
			await first;
			await vi.waitFor(() => expect(releases).toHaveLength(2));
			expect(secondDone).toBe(false);

			releases[1]();
			await second;
			expect(secondDone).toBe(true);
		});
	});

	// -----------------------------------------------------------------------
	// prepareSessionForPersistence (tested indirectly through hook flush)
	// -----------------------------------------------------------------------
	describe('prepareSessionForPersistence (via hook flush)', () => {
		describe('wizard tab filtering', () => {
			it.each([
				[
					'should filter out tabs with active wizard state',
					[makeTab({ id: 'regular' }), makeTab({ id: 'wizard', wizardState: makeWizardState() })],
					'regular',
					'regular',
				],
				[
					'should keep tabs with inactive wizard state (wizardState.isActive = false)',
					[
						makeTab({
							id: 'completed-wizard',
							wizardState: makeWizardState({ isActive: false, mode: null, confidence: 100 }),
						}),
					],
					'completed-wizard',
					'completed-wizard',
				],
				['should keep tabs with no wizard state', [makeTab({ id: 'plain' })], 'plain', 'plain'],
			])('%s', (_label, aiTabs, activeTabId, expectedTabId) => {
				const persisted = flushAndGetPersisted(makeSession({ aiTabs, activeTabId }));
				expect(persisted[0].aiTabs).toHaveLength(1);
				expect(persisted[0].aiTabs[0].id).toBe(expectedTabId);
			});

			it('should create a fresh empty tab when all tabs are active wizard tabs', () => {
				const session = makeSession({
					aiTabs: [
						makeTab({ id: 'w1', wizardState: makeWizardState() }),
						makeTab({
							id: 'w2',
							wizardState: makeWizardState({ mode: 'iterate', confidence: 50 }),
						}),
					],
					activeTabId: 'w1',
				});

				const persisted = flushAndGetPersisted(session);
				expect(persisted[0].aiTabs).toHaveLength(1);
				expect(persisted[0].aiTabs[0]).toMatchObject({
					id: 'w1',
					agentSessionId: null,
					logs: [],
					state: 'idle',
					inputValue: '',
					starred: false,
				});
			});
		});

		describe('native session binding persistence', () => {
			const observed: Extract<NativeSessionBinding, { state: 'bound' }> = {
				version: 1,
				state: 'bound',
				provider: 'grok',
				nativeSessionId: 'same-native-id',
				accountRef: 'grok:fixture-account-a',
				host: { kind: 'local', identity: 'fixture-machine-a' },
				cwd: '/fixture/project-a',
			};

			it.each<[string, NativeSessionBinding | undefined]>([
				['observed', observed],
				['different account', { ...observed, accountRef: 'grok:fixture-account-b' }],
				['different host', { ...observed, host: { kind: 'ssh', identity: 'fixture-host-b' } }],
				['different cwd', { ...observed, cwd: '/fixture/project-b' }],
				['different provider', { ...observed, provider: 'codex' }],
				['legacy absent', undefined],
				['explicit legacy unknown', { version: 1, state: 'unknown', reason: 'legacy' }],
				['explicit unobserved', { version: 1, state: 'unknown', reason: 'unobserved' }],
			])('retains %s scope through open/snoozed serialization and reload', async (_, binding) => {
				const provider = binding?.state === 'bound' ? binding.provider : 'grok';
				const tab = makeTab({
					id: 'scoped-tab',
					agentSessionId: observed.nativeSessionId,
					...(binding ? { nativeSessionBinding: binding } : {}),
					logs: [makeLog('retained-history')],
				});
				const parked = switchTabProvider(tab, provider, 'claude-code');
				const sessions = [
					makeSession({
						id: 'original-owner',
						toolType: 'grok',
						aiTabs: [makeTab({ ...tab, nativeSessionBinding: observed })],
					}),
					makeSession({ id: 'live-owner', toolType: provider, aiTabs: [tab] }),
					makeSession({
						id: 'parked-owner',
						toolType: 'claude-code',
						aiTabs: [parked],
						snoozedTabs: [
							{
								id: 'snooze',
								type: 'ai',
								tab: { ...parked, id: 'snoozed-tab' },
								unifiedIndex: 1,
								snoozedAt: 100,
								wakeAt: 200,
							},
						],
						closedTabHistory: [{ tab: parked, index: 0, closedAt: 100 }],
						unifiedClosedTabHistory: [{ type: 'ai', tab: parked, unifiedIndex: 0, closedAt: 100 }],
					}),
				];
				seedSessions(sessions);
				const hook = renderPersistence(makeInitialLoadRef(true));
				await act(async () => hook.result.current.flushNow(sessions));
				const reloaded: Session[] = JSON.parse(
					JSON.stringify(vi.mocked(window.maestro.sessions.setAll).mock.calls.at(-1)![0])
				);
				hook.unmount();
				vi.mocked(window.maestro.sessions.setAll).mockClear();
				expect(reloaded[0].aiTabs[0].nativeSessionBinding).toEqual(observed);
				expect(reloaded[1].aiTabs[0].nativeSessionBinding).toEqual(binding);
				expect(reloaded[2].aiTabs[0].agentSessionId).toBeNull();
				expect(reloaded[2].aiTabs[0].nativeSessionBinding).toBeUndefined();
				const snoozed = reloaded[2].snoozedTabs![0];
				if (snoozed.type !== 'ai') throw new Error('Expected persisted AI snooze');
				for (const snapshot of [reloaded[2].aiTabs[0], snoozed.tab]) {
					expect(snapshot.providerSessions?.[provider]?.nativeSessionBinding).toEqual(binding);
					const restored = switchTabProvider(snapshot, 'claude-code', provider);
					expect(restored.agentSessionId).toBe(observed.nativeSessionId);
					expect(restored.nativeSessionBinding).toEqual(binding);
					expect(restored.logs).toEqual(tab.logs);
				}
				expect(reloaded[2].closedTabHistory).toBeUndefined();
				const closed = reloaded[2].unifiedClosedTabHistory;
				expect(closed).toHaveLength(1);
				if (closed[0].type !== 'ai') throw new Error('Expected persisted AI closed tab');
				expect(closed[0].tab.agentSessionId).toBeNull();
				expect(closed[0].tab.nativeSessionBinding).toBeUndefined();
				expect(closed[0].tab.providerSessions?.[provider]?.nativeSessionBinding).toEqual(binding);
				expect(sessions[2].closedTabHistory[0].tab).toBe(parked);
				seedSessions(reloaded);
				const restarted = renderPersistence(makeInitialLoadRef(true));
				await act(async () => restarted.result.current.flushNow(reloaded));
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
				expect(
					JSON.parse(
						JSON.stringify(vi.mocked(window.maestro.sessions.setAll).mock.calls.at(-1)![0])
					)
				).toEqual(reloaded);
				restarted.unmount();
				expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
				expect(window.maestro.agentSessions.read).not.toHaveBeenCalled();
			});

			it('persists late Grok allocations into separate parked slots before reload', async () => {
				const bindings = [observed, { ...observed, accountRef: 'grok:fixture-account-b' }];
				const incoming = { agentSessionId: 'codex-native-id', customModel: 'codex-model' };
				const sessions = bindings.map((_, index) =>
					makeSession({
						id: `owner-${index}`,
						toolType: 'codex',
						aiTabs: [
							switchTabProvider(
								makeTab({
									id: `tab-${index}`,
									turnProvider: 'grok',
									logs: [makeLog(`history-${index}`)],
									providerSessions: { codex: incoming },
								}),
								'grok',
								'codex'
							),
						],
					})
				);
				const setAll = vi.mocked(window.maestro.sessions.setAll);
				const setMany = vi.mocked(window.maestro.sessions.setMany);
				const previousAll = setAll.getMockImplementation();
				const previousMany = setMany.getMockImplementation();
				const stored = mockPersistedSessions([]);
				seedSessions(sessions);
				const hook = renderPersistence(makeInitialLoadRef(true));
				try {
					await act(async () => hook.result.current.flushNow(sessions));
					const allocated = sessions.map((session, index) => ({
						...session,
						aiTabs: [
							updateProviderSlot(session.aiTabs[0], session, 'grok', {
								agentSessionId: bindings[index].nativeSessionId,
								nativeSessionBinding: bindings[index],
							}),
						],
					}));
					act(() => seedSessions(allocated));
					await act(async () => hook.result.current.flushNow(allocated));
					expect(setMany).toHaveBeenCalledTimes(1);
					const reloaded: Session[] = JSON.parse(JSON.stringify(stored()));
					for (const [index, session] of reloaded.entries()) {
						const tab = session.aiTabs[0];
						expect(tab).toMatchObject(incoming);
						expect(tab.nativeSessionBinding).toBeUndefined();
						expect(tab.providerSessions?.grok).toEqual({
							agentSessionId: bindings[index].nativeSessionId,
							nativeSessionBinding: bindings[index],
						});
						const restored = switchTabProvider(tab, 'codex', 'grok');
						expect(restored.nativeSessionBinding).toEqual(bindings[index]);
						expect(restored.agentSessionId).toBe(observed.nativeSessionId);
						expect(restored.logs).toEqual(sessions[index].aiTabs[0].logs);
						expect(restored.providerSessions?.codex).toMatchObject(incoming);
						expect(sessions[index].aiTabs[0].providerSessions?.grok?.agentSessionId).toBeNull();
					}
				} finally {
					hook.unmount();
					setAll.mockImplementation(previousAll!);
					setMany.mockImplementation(previousMany!);
				}
			});
		});

		describe('browser tab persistence', () => {
			it('preserves browser tab order, active selection, URL, title, and safe partition', () => {
				const browserTab = makeBrowserTab({
					id: 'browser-1',
					url: 'localhost:5173/docs',
					title: 'Local Docs',
					partition: 'persist:maestro-browser-session-session-browser',
					canGoBack: true,
					canGoForward: true,
					isLoading: true,
					webContentsId: 77,
				});
				const persisted = flushAndGetPersisted(
					makeSession({
						id: 'session-browser',
						browserTabs: [browserTab],
						activeBrowserTabId: 'browser-1',
						unifiedTabOrder: [
							{ type: 'ai', id: 'default-tab' },
							{ type: 'browser', id: 'browser-1' },
						],
					})
				);

				expect(persisted[0].browserTabs).toHaveLength(1);
				expect(persisted[0].browserTabs[0]).toMatchObject({
					id: 'browser-1',
					url: 'http://localhost:5173/docs',
					title: 'Local Docs',
					partition: 'persist:maestro-browser-session-session-browser',
					canGoBack: false,
					canGoForward: false,
					isLoading: false,
					favicon: null,
				});
				expect(persisted[0].browserTabs[0].webContentsId).toBeUndefined();
				expect(persisted[0].activeBrowserTabId).toBe('browser-1');
				expect(persisted[0].unifiedTabOrder).toEqual([
					{ type: 'ai', id: 'default-tab' },
					{ type: 'browser', id: 'browser-1' },
				]);
			});

			it('drops ephemeral (incognito) tabs from persistence and nulls a stale active id', () => {
				const keeper = makeBrowserTab({
					id: 'browser-keep',
					partition: 'persist:maestro-browser-session-session-eph',
				});
				const flagged: BrowserTab = {
					...makeBrowserTab({ id: 'browser-flagged' }),
					ephemeral: true,
				};
				const prefixOnly = makeBrowserTab({
					id: 'browser-prefix',
					partition: 'maestro-ephemeral-session-eph-a1b2c3d4',
				});
				const persisted = flushAndGetPersisted(
					makeSession({
						id: 'session-eph',
						browserTabs: [keeper, flagged, prefixOnly],
						activeBrowserTabId: 'browser-flagged',
					})
				);

				expect(persisted[0].browserTabs.map((tab) => tab.id)).toEqual(['browser-keep']);
				expect(persisted[0].activeBrowserTabId).toBeNull();
			});

			it.each([
				[
					'repairs unsafe persisted browser partitions and stale active browser ids',
					'session-safe',
					makeBrowserTab({
						id: 'browser-1',
						url: 'javascript:alert(1)',
						title: '',
						partition: 'persist:evil',
						webContentsId: 12,
					}),
					'missing-browser',
					{
						url: 'about:blank',
						title: 'New Tab',
						partition: 'persist:maestro-browser-session-session-safe',
					},
					null,
				],
				[
					'persists legacy browser tabs with safe defaults while preserving valid active selection',
					'session legacy/browser',
					makeBrowserTab({
						id: 'browser-legacy',
						url: '',
						title: '',
						partition: undefined,
						favicon: undefined,
					}),
					'browser-legacy',
					{
						url: 'about:blank',
						title: 'New Tab',
						partition: 'persist:maestro-browser-session-session-legacy-browser',
						favicon: null,
					},
					'browser-legacy',
				],
			])('%s', (_label, sessionId, browserTab, activeBrowserTabId, expectedTab, expectedActive) => {
				const persisted = flushAndGetPersisted(
					makeSession({
						id: sessionId,
						browserTabs: [browserTab],
						activeBrowserTabId,
						unifiedTabOrder: [
							{ type: 'ai', id: 'default-tab' },
							{ type: 'browser', id: browserTab.id },
						],
					})
				);

				expect(persisted[0].browserTabs[0]).toMatchObject(expectedTab);
				expect(persisted[0].activeBrowserTabId).toBe(expectedActive);
			});
		});

		describe('log truncation', () => {
			it('should compact oversized tool output before persistence', () => {
				const tab = makeTab({
					id: 'tool-output',
					logs: [
						{
							...makeLog('tool'),
							metadata: {
								toolState: { status: 'completed', output: 'x'.repeat(50_000) },
							},
						},
					],
				});
				const persisted = flushAndGetPersisted(makeSession({ aiTabs: [tab], activeTabId: tab.id }));
				const output = persisted[0].aiTabs[0].logs[0].metadata?.toolState?.output as string;
				expect(output.length).toBeLessThan(5_000);
				expect(output).toContain('[tool output truncated');
			});

			it('should persist a connection hold until ownership reconciliation succeeds', () => {
				const persisted = flushAndGetPersisted(
					makeSession({
						executionQueue: [
							{
								id: 'held-message',
								timestamp: 1,
								tabId: 'default-tab',
								type: 'message',
								text: 'send after reconnect',
								waitingForConnection: true,
							},
						],
					})
				);
				expect(persisted[0].executionQueue[0].waitingForConnection).toBe(true);
			});

			it('preserves full document chat history and its binding, including snoozed chats', () => {
				const logs = Array.from({ length: 200 }, (_, i) => makeLog(`document-${i}`));
				const tab = makeTab({
					id: 'document-chat',
					documentOrigin: { path: '/docs/plan.md' },
					hidden: true,
					agentSessionId: 'provider-conversation',
					logs,
				});
				const saved = prepareSessionForPersistence(
					makeSession({
						aiTabs: [tab],
						snoozedTabs: [
							{
								id: 'snoozed-document',
								type: 'ai',
								tab,
								unifiedIndex: 0,
								snoozedAt: 0,
								wakeAt: 10,
							},
						],
					})
				);
				expect(saved.aiTabs[0]).toMatchObject({
					documentOrigin: tab.documentOrigin,
					hidden: true,
					agentSessionId: 'provider-conversation',
					logs,
				});
				expect(saved.snoozedTabs?.[0]).toMatchObject({ tab: { logs } });
			});

			it.each([
				[
					'should truncate tab logs to 100 entries (MAX_PERSISTED_LOGS_PER_TAB)',
					200,
					100,
					'log-100',
					'log-199',
				],
				['should keep the last 100 entries (tail of the log array)', 150, 100, 'log-50', 'log-149'],
				['should not truncate logs with 100 or fewer entries', 100, 100, 'log-0', 'log-99'],
				['should not truncate logs with fewer than 100 entries', 50, 50, 'log-0', 'log-49'],
			])('%s', (_label, count, expectedLen, expectedFirst, expectedLast) => {
				const logs = Array.from({ length: count }, (_, i) => makeLog(`log-${i}`));
				const tab = makeTab({ id: 't', logs });
				const persisted = flushAndGetPersisted(makeSession({ aiTabs: [tab], activeTabId: 't' }));
				const stored = persisted[0].aiTabs[0].logs;
				expect(stored).toHaveLength(expectedLen);
				expect(stored[0].id).toBe(expectedFirst);
				expect(stored[expectedLen - 1].id).toBe(expectedLast);
			});

			it('should drop tool and thinking rows before prompts and replies (#2266)', () => {
				const prompt: LogEntry = { ...makeLog('prompt'), source: 'user' };
				const reply: LogEntry = { ...makeLog('reply'), source: 'stdout' };
				const activity = Array.from(
					{ length: 120 },
					(_, i): LogEntry => ({ ...makeLog(`act-${i}`), source: i % 2 ? 'tool' : 'thinking' })
				);
				const tab = makeTab({ id: 't', logs: [prompt, reply, ...activity] });
				const persisted = flushAndGetPersisted(makeSession({ aiTabs: [tab], activeTabId: 't' }));
				const stored = persisted[0].aiTabs[0].logs;
				expect(stored).toHaveLength(100);
				expect(stored[0].id).toBe('prompt');
				expect(stored[1].id).toBe('reply');
				expect(stored[2].id).toBe('act-22');
				expect(stored[99].id).toBe('act-119');
			});
		});

		describe('tab runtime state reset', () => {
			it.each<[string, Partial<AITab>, keyof AITab, unknown]>([
				['should reset tab state to idle', { state: 'busy' }, 'state', 'idle'],
				[
					'should clear tab thinkingStartTime',
					{ thinkingStartTime: 123456 },
					'thinkingStartTime',
					undefined,
				],
				[
					'should clear tab translation progress',
					{ translatingFrom: 'codex' },
					'translatingFrom',
					undefined,
				],
				[
					'should clear tab agentError',
					{
						agentError: {
							type: 'network_error',
							message: 'API overloaded',
							timestamp: Date.now(),
							recoverable: true,
							agentId: 'claude-code',
						},
					},
					'agentError',
					undefined,
				],
				[
					'should clear tab wizardState entirely from persisted data',
					{ wizardState: makeWizardState({ isActive: false, mode: null, confidence: 100 }) },
					'wizardState',
					undefined,
				],
			])('%s', (_label, tabOverrides, field, expected) => {
				const tab = makeTab({ id: 't', ...tabOverrides });
				const persisted = flushAndGetPersisted(makeSession({ aiTabs: [tab], activeTabId: 't' }));
				expect(persisted[0].aiTabs[0][field]).toBe(expected);
			});
		});

		describe('session runtime fields removal', () => {
			it('should save the rows only the parked copy of an open tab received', () => {
				const [asked, reply] = [makeLog('asked'), makeLog('reply')];
				const [saved] = flushAndGetPersisted(
					makeSession({
						aiTabs: [makeTab({ id: 'dup', logs: [asked] })],
						activeTabId: 'dup',
						orphanedThinkingTabs: [makeTab({ id: 'dup', state: 'busy', logs: [asked, reply] })],
					})
				);
				expect(saved.orphanedThinkingTabs).toBeUndefined();
				expect(saved.aiTabs[0].state).toBe('idle');
				expect(saved.aiTabs[0].logs.map((log) => log.id)).toEqual([asked.id, reply.id]);
			});

			it('should keep a closed tab only while the queue still points at it', () => {
				const queuedTab = makeTab({
					id: 'closed-queued',
					agentSessionId: 'provider-1',
					state: 'busy',
					logs: [makeLog('1')],
				});
				const session = makeSession({
					orphanedThinkingTabs: [queuedTab, makeTab({ id: 'closed-done' })],
					executionQueue: [
						{ id: 'q1', timestamp: 1, tabId: 'closed-queued', type: 'message', paused: true },
					],
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].orphanedThinkingTabs).toHaveLength(1);
				expect(persisted[0].orphanedThinkingTabs?.[0]).toMatchObject({
					id: 'closed-queued',
					agentSessionId: 'provider-1',
					state: 'idle',
					logs: [{ id: '1' }],
				});
			});

			it.each<[string, Partial<Session>, Array<[keyof Session, unknown]>]>([
				[
					'should remove closedTabHistory',
					{
						closedTabHistory: [{ tab: makeTab({ id: 'closed' }), index: 0, closedAt: Date.now() }],
					},
					[['closedTabHistory', undefined]],
				],
				[
					'should remove session-level agentError',
					{
						agentError: {
							type: 'network_error',
							message: 'API overloaded',
							timestamp: Date.now(),
							recoverable: true,
							agentId: 'claude-code',
						},
					},
					[['agentError', undefined]],
				],
				[
					'should remove agentErrorPaused',
					{ agentErrorPaused: true },
					[['agentErrorPaused', undefined]],
				],
				[
					'should remove agentErrorTabId',
					{ agentErrorTabId: 'some-tab-id' },
					[['agentErrorTabId', undefined]],
				],
				[
					'should remove sshConnectionFailed',
					{ sshConnectionFailed: true },
					[['sshConnectionFailed', undefined]],
				],
				[
					'should remove filePreviewHistory',
					{
						filePreviewHistory: [
							{ name: 'test.ts', content: 'console.log("hello")', path: '/test/test.ts' },
						],
						filePreviewHistoryIndex: 0,
					},
					[
						['filePreviewHistory', undefined],
						['filePreviewHistoryIndex', undefined],
					],
				],
				[
					'should clear fileTree to empty array',
					{
						fileTree: [
							{ name: 'src', type: 'folder', children: [{ name: 'index.ts', type: 'file' }] },
							{ name: 'README.md', type: 'file' },
						],
						fileTreeStats: { fileCount: 2, folderCount: 1, totalSize: 1024 },
						fileTreeLoading: true,
						fileTreeLastScanTime: Date.now(),
					},
					[
						['fileTree', []],
						['fileTreeStats', undefined],
						['fileTreeLoading', false],
						['fileTreeLastScanTime', undefined],
					],
				],
				[
					'should remove fileTreeLoadedCap and fileTreeTruncated',
					{ fileTreeLoadedCap: 250_000, fileTreeTruncated: true },
					[
						['fileTreeLoadedCap', undefined],
						['fileTreeTruncated', undefined],
					],
				],
				[
					'should remove fileTreeError and fileTreeRetryAt',
					{
						fileTreeError: 'Cannot access directory: /remote/path\nCommand failed: ssh ...',
						fileTreeRetryAt: Date.now() + 20000,
					},
					[
						['fileTreeError', undefined],
						['fileTreeRetryAt', undefined],
					],
				],
			])('%s', (_label, overrides, assertions) => {
				const persisted = flushAndGetPersisted(makeSession(overrides));
				for (const [field, expected] of assertions) {
					expect(persisted[0][field]).toEqual(expected);
				}
			});

			it('should persist the closed-tab stack as pointers, capped, and omit it when empty', () => {
				const history = Array.from({ length: MAX_CLOSED_TAB_HISTORY + 3 }, (_, i) => ({
					type: 'ai' as const,
					tab: makeTab({
						id: `closed-${i}`,
						agentSessionId: `provider-${i}`,
						logs: [{ id: `l${i}`, timestamp: 1, source: 'user', text: 'hi' }],
						state: 'busy',
					}),
					unifiedIndex: i,
					closedAt: i,
				}));
				const persisted = flushAndGetPersisted([
					makeSession({ id: 'with-stack', unifiedClosedTabHistory: history }),
					makeSession({ id: 'empty-stack', unifiedClosedTabHistory: [] }),
				]);
				const stored = persisted.find((s) => s.id === 'with-stack')!.unifiedClosedTabHistory;
				expect(stored).toHaveLength(MAX_CLOSED_TAB_HISTORY);
				expect(stored[0].tab.id).toBe('closed-0');
				expect((stored[0].tab as { logs: unknown[] }).logs).toEqual([]);
				expect((stored[0].tab as { state: string }).state).toBe('idle');
				expect(
					(useSessionStore.getState().sessions[0].unifiedClosedTabHistory[0].tab as any).logs
				).toHaveLength(1);
				expect(persisted.find((s) => s.id === 'empty-stack')).not.toHaveProperty(
					'unifiedClosedTabHistory'
				);
			});
		});

		describe('limit-pause persistence (Auto-Resume On Limit)', () => {
			const makeLimitError = () => ({
				type: 'rate_limited' as const,
				message: 'Rate limited',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 1000,
				resumeAttemptCount: 1,
				limitResetAt: 5000,
				limitPausedAt: 1000,
			});

			const makeLimitPausedSession = (
				error: ReturnType<typeof makeLimitError>,
				extraTabs: AITab[] = []
			) =>
				makeSession({
					state: 'error',
					agentError: error as any,
					agentErrorPaused: true,
					agentErrorTabId: 'paused',
					aiTabs: [makeTab({ id: 'paused', agentError: error as any }), ...extraTabs],
					activeTabId: 'paused',
				});

			it('persists session-level limit-pause state and keeps state error', () => {
				const error = makeLimitError();
				const persisted = flushAndGetPersisted(makeLimitPausedSession(error));
				expect(persisted[0].state).toBe('error');
				expect(persisted[0].agentErrorPaused).toBe(true);
				expect(persisted[0].agentErrorTabId).toBe('paused');
				expect(persisted[0].agentError).toEqual(error);
			});

			it('keeps the paused tab agentError so the coordinator can re-attach', () => {
				const error = makeLimitError();
				const persisted = flushAndGetPersisted(makeLimitPausedSession(error));
				expect(persisted[0].aiTabs[0].agentError).toEqual(error);
			});

			it('drops a limit error on a non-paused tab so stale error UI cannot revive', () => {
				const error = makeLimitError();
				const persisted = flushAndGetPersisted(
					makeLimitPausedSession(error, [makeTab({ id: 'other', agentError: error as any })])
				);
				expect(persisted[0].aiTabs.find((t) => t.id === 'paused')?.agentError).toEqual(error);
				expect(persisted[0].aiTabs.find((t) => t.id === 'other')?.agentError).toBeUndefined();
			});

			it('still strips a non-limit error pause (auth/crash must not survive restart)', () => {
				const persisted = flushAndGetPersisted(
					makeSession({
						state: 'error',
						agentError: {
							type: 'auth_expired',
							message: 'Auth expired',
							recoverable: true,
							agentId: 'claude-code',
							timestamp: 1000,
						} as any,
						agentErrorPaused: true,
						agentErrorTabId: 'default-tab',
					})
				);
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].agentError).toBeUndefined();
				expect(persisted[0].agentErrorPaused).toBeUndefined();
				expect(persisted[0].agentErrorTabId).toBeUndefined();
			});
		});

		describe('session runtime state reset', () => {
			it.each<[string, Partial<Session>, keyof Session, unknown]>([
				['should reset session state to idle', { state: 'busy' }, 'state', 'idle'],
				['should clear busySource', { busySource: 'ai' }, 'busySource', undefined],
				[
					'should clear thinkingStartTime',
					{ thinkingStartTime: Date.now() },
					'thinkingStartTime',
					undefined,
				],
				[
					'should clear currentCycleTokens',
					{ currentCycleTokens: 5000 },
					'currentCycleTokens',
					undefined,
				],
				[
					'should clear currentCycleBytes',
					{ currentCycleBytes: 128000 },
					'currentCycleBytes',
					undefined,
				],
				[
					'should clear statusMessage',
					{ statusMessage: 'Agent is thinking...' },
					'statusMessage',
					undefined,
				],
			])('%s', (_label, overrides, field, expected) => {
				const persisted = flushAndGetPersisted(makeSession(overrides));
				expect(persisted[0][field]).toBe(expected);
			});
		});

		describe('SSH runtime state clearing', () => {
			it.each<[string, Partial<Session>, keyof Session]>([
				[
					'should clear sshRemote',
					{ sshRemote: { id: 'remote-1', name: 'My Server', host: 'server.example.com' } },
					'sshRemote',
				],
				['should clear sshRemoteId', { sshRemoteId: 'remote-1' }, 'sshRemoteId'],
				['should clear remoteCwd', { remoteCwd: '/remote/home/user/project' }, 'remoteCwd'],
			])('%s', (_label, overrides, field) => {
				const persisted = flushAndGetPersisted(makeSession(overrides));
				expect(persisted[0][field]).toBeUndefined();
			});
		});

		describe('activeTabId fix-up', () => {
			it.each([
				[
					'should fix activeTabId when it pointed to a filtered wizard tab',
					[
						makeTab({ id: 'regular' }),
						makeTab({ id: 'active-wizard', wizardState: makeWizardState() }),
					],
					'active-wizard',
					'regular',
					'regular',
				],
				[
					'should keep activeTabId when it points to a valid non-wizard tab',
					[makeTab({ id: 'tab-1' }), makeTab({ id: 'tab-2' })],
					'tab-2',
					'tab-2',
					'tab-1',
				],
				[
					'should set activeTabId to fresh tab id when all tabs were wizard tabs',
					[makeTab({ id: 'wizard-only', wizardState: makeWizardState() })],
					'wizard-only',
					'wizard-only',
					'wizard-only',
				],
			])('%s', (_label, aiTabs, activeTabId, expectedActive, expectedFirstId) => {
				const persisted = flushAndGetPersisted(makeSession({ aiTabs, activeTabId }));
				expect(persisted[0].activeTabId).toBe(expectedActive);
				expect(persisted[0].aiTabs[0].id).toBe(expectedFirstId);
			});
		});

		describe('session with no aiTabs', () => {
			it('should still strip runtime-only fields when aiTabs is empty', () => {
				const persisted = flushAndGetPersisted(
					makeSession({ aiTabs: [], activeTabId: '', state: 'busy', busySource: 'ai' })
				);
				expect(persisted[0].aiTabs).toEqual([]);
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].busySource).toBeUndefined();
			});
		});

		describe('preserves non-runtime fields', () => {
			it('should preserve session name, cwd, and other persistent fields', () => {
				const persisted = flushAndGetPersisted(
					makeSession({
						id: 'my-session',
						name: 'Important Session',
						cwd: '/projects/test',
						fullPath: '/projects/test',
						projectRoot: '/projects/test',
						autoRunFolderPath: '/path/to/docs',
						bookmarked: true,
					})
				);
				expect(persisted[0]).toMatchObject({
					id: 'my-session',
					name: 'Important Session',
					cwd: '/projects/test',
					autoRunFolderPath: '/path/to/docs',
					bookmarked: true,
				});
			});

			it('should preserve tab fields like inputValue, starred, agentSessionId', () => {
				const tab = makeTab({
					id: 'important-tab',
					agentSessionId: 'session-uuid-123',
					name: 'My Conversation',
					starred: true,
					inputValue: 'draft message',
					stagedImages: ['base64img'],
				});
				const persisted = flushAndGetPersisted(
					makeSession({ aiTabs: [tab], activeTabId: 'important-tab' })
				);
				expect(persisted[0].aiTabs[0]).toMatchObject({
					agentSessionId: 'session-uuid-123',
					name: 'My Conversation',
					starred: true,
					inputValue: 'draft message',
					stagedImages: ['base64img'],
				});
			});
		});

		describe('multiple sessions', () => {
			it('should prepare all sessions for persistence', () => {
				const persisted = flushAndGetPersisted([
					makeSession({ id: 's1', state: 'busy', busySource: 'ai', thinkingStartTime: 1000 }),
					makeSession({
						id: 's2',
						state: 'connecting',
						statusMessage: 'Connecting...',
						sshRemote: { id: 'r1', name: 'Server', host: 'host' },
					}),
				]);
				expect(persisted).toHaveLength(2);
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].busySource).toBeUndefined();
				expect(persisted[0].thinkingStartTime).toBeUndefined();
				expect(persisted[1].state).toBe('idle');
				expect(persisted[1].statusMessage).toBeUndefined();
				expect(persisted[1].sshRemote).toBeUndefined();
			});
		});
	});

	// -----------------------------------------------------------------------
	// Hook behavior
	// -----------------------------------------------------------------------
	describe('hook behavior', () => {
		describe('initialLoadComplete gate', () => {
			afterEach(() => {
				vi.mocked(window.maestro.sessions.setAll).mockResolvedValue(true);
				vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
			});

			it('should not persist before initialLoadComplete is true', () => {
				renderPersistence(makeInitialLoadRef(false));
				act(() => seedSessions([makeSession()]));
				act(() => vi.advanceTimersByTime(5000));

				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it('should use the loaded tree as the first incremental baseline', () => {
				const session = makeSession();
				const secondSession = makeSession({ id: 'second-session' });
				const persisted = mockPersistedSessions([session, secondSession]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);
				act(() => seedSessions([session, secondSession]));
				act(() => vi.advanceTimersByTime(3000));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				initialLoadRef.current = true;
				act(() => seedSessions([{ ...session, name: 'Updated' }]));
				act(() => vi.advanceTimersByTime(2000));

				expect(persisted()).toMatchObject([{ id: session.id, name: 'Updated' }]);
			});

			it('should persist untouched startup repairs on the first flush', () => {
				const first = makeSession({ id: 'first', name: 'Stored First' });
				const second = makeSession({ id: 'second', name: 'Stored Second' });
				const persisted = mockPersistedSessions([first, second]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);
				act(() => seedSessions([first, second]));

				const repairedFirst = { ...first, name: 'Repaired First' };
				const repairedSecond = { ...second, name: 'Repaired Second' };
				act(() => seedSessions([repairedFirst, repairedSecond]));

				initialLoadRef.current = true;
				act(() => seedSessions([{ ...repairedFirst, state: 'busy' as const }, repairedSecond]));
				act(() => vi.advanceTimersByTime(2000));

				expect(persisted()).toMatchObject([
					{ id: 'first', name: 'Repaired First' },
					{ id: 'second', name: 'Repaired Second' },
				]);
			});

			it('should preserve a deletion when the loaded tree predates the subscription', () => {
				const first = makeSession({ id: 'first' });
				const second = makeSession({ id: 'second' });
				const persisted = mockPersistedSessions([first, second]);
				seedSessions([first, second]);

				renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([first]));
				act(() => vi.advanceTimersByTime(2000));

				expect(persisted().map((session) => session.id)).toEqual(['first']);
			});

			it('should tombstone an agent removed right after a restore that marks the read ok last', () => {
				useSessionStore.setState({ sessionsReadOk: false });
				const parent = makeSession({ id: 'parent' });
				const child = makeSession({ id: 'stale-child' });
				const persisted = mockPersistedSessions([parent, child]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);
				act(() => seedSessions([parent, child]));
				act(() => useSessionStore.setState({ sessionsReadOk: true }));
				initialLoadRef.current = true;

				act(() => seedSessions([parent]));
				act(() => vi.advanceTimersByTime(2000));

				expect(persisted().map((session) => session.id)).toEqual(['parent']);
			});
		});

		describe('debounce behavior', () => {
			it('should not call setAll immediately when sessions change', () => {
				renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it('should call setAll after debounce delay', () => {
				renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				act(() => vi.advanceTimersByTime(2000));
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should reset debounce timer on rapid session changes', () => {
				renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession({ id: 's1', name: 'First' })]));

				act(() => vi.advanceTimersByTime(1500));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				act(() => seedSessions([makeSession({ id: 's1', name: 'Second' })]));
				act(() => vi.advanceTimersByTime(1500));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				act(() => vi.advanceTimersByTime(500));
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should respect custom delay parameter', () => {
				renderPersistence(makeInitialLoadRef(true), 500);
				act(() => seedSessions([makeSession()]));

				act(() => vi.advanceTimersByTime(499));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				act(() => vi.advanceTimersByTime(1));
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});
		});

		describe('flushNow()', () => {
			it('should persist immediately when called with pending changes', () => {
				const { result } = renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				act(() => {
					result.current.flushNow();
				});
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should cancel pending debounce timer when flushing', () => {
				const { result } = renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				vi.clearAllMocks();

				act(() => {
					result.current.flushNow();
				});
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
				vi.clearAllMocks();

				act(() => vi.advanceTimersByTime(3000));
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it.each([
				[
					'should persist a snapshot passed to flushNow even when nothing is pending',
					'Original',
					'Renamed Via Snapshot',
				],
				[
					'should not let a stale sessions ref clobber the snapshot on flush',
					'Original',
					'Fresh Snapshot',
				],
			])('%s', async (_label, initialName, snapshotName) => {
				const initial = [makeSession({ id: 's1', name: initialName })];
				seedSessions(initial);
				const { result } = renderPersistence(makeInitialLoadRef(true));

				await act(async () => {
					result.current.flushNow(initial);
					await Promise.resolve();
				});
				vi.clearAllMocks();

				const mutated = [makeSession({ id: 's1', name: snapshotName })];
				act(() => {
					result.current.flushNow(mutated);
				});

				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
				const persisted = vi.mocked(window.maestro.sessions.setMany).mock.calls[0][0] as Session[];
				expect(persisted).toHaveLength(1);
				expect(persisted[0].name).toBe(snapshotName);
			});
		});

		describe('isPending state', () => {
			it('should be false initially (before initialLoadComplete)', () => {
				seedSessions([makeSession()]);
				const { result } = renderPersistence(makeInitialLoadRef(false));
				expect(result.current.isPending).toBe(false);
			});

			it('should become true when sessions change after initial load', () => {
				const { result } = renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				expect(result.current.isPending).toBe(true);
			});

			it.each([
				[
					'after debounce timer fires',
					async () => {
						await vi.advanceTimersByTimeAsync(2000);
					},
				],
				[
					'after flushNow',
					async (flushNow: () => Promise<void>) => {
						flushNow();
						await vi.advanceTimersByTimeAsync(0);
					},
				],
			])('should become false %s', async (_label, settle) => {
				const { result } = renderPersistence(makeInitialLoadRef(true));
				act(() => seedSessions([makeSession()]));
				expect(result.current.isPending).toBe(true);

				await act(async () => {
					await settle(result.current.flushNow);
				});
				expect(result.current.isPending).toBe(false);
			});
		});

		describe('flush on unmount', () => {
			it.each([
				['should persist on unmount when initialLoadComplete is true', true, true],
				['should not persist on unmount when initialLoadComplete is false', false, false],
			])('%s', (_label, loaded, shouldPersist) => {
				seedSessions([makeSession()]);
				const { unmount } = renderPersistence(makeInitialLoadRef(loaded));
				unmount();

				if (shouldPersist) {
					expect(window.maestro.sessions.setAll).toHaveBeenCalled();
				} else {
					expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
				}
			});
		});
	});

	// -----------------------------------------------------------------------
	// File Preview Tab Persistence
	// -----------------------------------------------------------------------
	describe('file preview tab persistence', () => {
		describe('preserves file tab state', () => {
			it.each<[string, Partial<FilePreviewTab>, Partial<FilePreviewTab>]>([
				[
					'should preserve file preview tabs with all their state',
					{
						id: 'file-1',
						path: '/test/document.md',
						name: 'document',
						extension: '.md',
						content: '# Hello World',
						scrollTop: 350,
						searchQuery: 'world',
						editMode: false,
						editContent: undefined,
					},
					{
						id: 'file-1',
						path: '/test/document.md',
						scrollTop: 350,
						searchQuery: 'world',
						content: '# Hello World',
					},
				],
				[
					'should preserve scroll position across persistence cycles',
					{ id: 'scrolled-file', scrollTop: 1200 },
					{ scrollTop: 1200 },
				],
				[
					'should preserve search query in file tabs',
					{ id: 'searched-file', searchQuery: 'function calculateTotal' },
					{ searchQuery: 'function calculateTotal' },
				],
				[
					'should preserve edit mode and unsaved content',
					{
						id: 'editing-file',
						content: 'original content',
						editMode: true,
						editContent: 'modified content with changes',
					},
					{
						editMode: true,
						editContent: 'modified content with changes',
						content: 'original content',
					},
				],
			])('%s', (_label, tabOverrides, expected) => {
				const fileTab = makeFilePreviewTab(tabOverrides);
				const persisted = flushAndGetPersisted(
					makeSession({ filePreviewTabs: [fileTab], activeFileTabId: fileTab.id })
				);
				expect(persisted[0].filePreviewTabs).toHaveLength(1);
				expect(persisted[0].filePreviewTabs![0]).toMatchObject(expected);
			});

			it('should preserve activeFileTabId', () => {
				const persisted = flushAndGetPersisted(
					makeSession({
						filePreviewTabs: [
							makeFilePreviewTab({ id: 'file-1' }),
							makeFilePreviewTab({ id: 'file-2' }),
						],
						activeFileTabId: 'file-2',
					})
				);
				expect(persisted[0].activeFileTabId).toBe('file-2');
			});
		});

		describe('preserves multiple file tabs', () => {
			it('should persist all file tabs in a session', () => {
				const persisted = flushAndGetPersisted(
					makeSession({
						filePreviewTabs: [
							makeFilePreviewTab({ id: 'f1', path: '/a.ts', scrollTop: 100 }),
							makeFilePreviewTab({ id: 'f2', path: '/b.ts', scrollTop: 200 }),
							makeFilePreviewTab({ id: 'f3', path: '/c.ts', scrollTop: 300 }),
						],
						activeFileTabId: 'f2',
					})
				);
				expect(persisted[0].filePreviewTabs?.map((t) => t.scrollTop)).toEqual([100, 200, 300]);
			});

			it('should preserve file tabs across multiple sessions', () => {
				const persisted = flushAndGetPersisted([
					makeSession({
						id: 's1',
						filePreviewTabs: [makeFilePreviewTab({ id: 'f1', scrollTop: 500 })],
						activeFileTabId: 'f1',
					}),
					makeSession({
						id: 's2',
						filePreviewTabs: [makeFilePreviewTab({ id: 'f2', scrollTop: 1000 })],
						activeFileTabId: 'f2',
					}),
				]);
				expect(persisted[0].filePreviewTabs![0].scrollTop).toBe(500);
				expect(persisted[1].filePreviewTabs![0].scrollTop).toBe(1000);
			});
		});

		describe('preserves unified tab order', () => {
			it('should preserve unifiedTabOrder with mixed AI and file tabs', () => {
				const unifiedOrder: UnifiedTabRef[] = [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				];
				const persisted = flushAndGetPersisted(
					makeSession({
						aiTabs: [makeTab({ id: 'ai-1' })],
						activeTabId: 'ai-1',
						filePreviewTabs: [makeFilePreviewTab({ id: 'file-1' })],
						activeFileTabId: null,
						unifiedTabOrder: unifiedOrder,
					})
				);
				expect(persisted[0].unifiedTabOrder).toEqual(unifiedOrder);
			});
		});

		describe('handles edge cases', () => {
			it('should handle empty filePreviewTabs array', () => {
				const persisted = flushAndGetPersisted(
					makeSession({ filePreviewTabs: [], activeFileTabId: null })
				);
				expect(persisted[0].filePreviewTabs).toEqual([]);
				expect(persisted[0].activeFileTabId).toBeNull();
			});

			it('should handle undefined filePreviewTabs', () => {
				const session = makeSession();
				delete (session as Partial<Session>).filePreviewTabs;
				expect(flushAndGetPersisted(session)).toHaveLength(1);
			});

			it.each<[string, Partial<FilePreviewTab>, keyof FilePreviewTab, unknown]>([
				[
					'should preserve SSH remote file metadata',
					{
						id: 'ssh-file',
						path: '/remote/server/app.ts',
						sshRemoteId: 'my-remote-server',
						isLoading: false,
					},
					'sshRemoteId',
					'my-remote-server',
				],
				[
					'should preserve large scroll positions (>10000 pixels)',
					{ id: 'long-file', scrollTop: 150000 },
					'scrollTop',
					150000,
				],
			])('%s', (_label, tabOverrides, field, expected) => {
				const fileTab = makeFilePreviewTab(tabOverrides);
				const persisted = flushAndGetPersisted(
					makeSession({ filePreviewTabs: [fileTab], activeFileTabId: fileTab.id })
				);
				expect(persisted[0].filePreviewTabs![0][field]).toBe(expected);
			});
		});
	});

	// -----------------------------------------------------------------------
	// Terminal tab persistence
	// -----------------------------------------------------------------------
	describe('terminal tab persistence', () => {
		it('should reset terminal tab runtime state (pid, state, exitCode) on persist', () => {
			const persisted = flushAndGetPersisted(
				makeSession({
					terminalTabs: [
						makeTerminalTab({
							id: 'term-1',
							name: 'My Terminal',
							pid: 12345,
							ptyInitialized: true,
							state: 'busy',
							exitCode: 1,
						}),
					],
					activeTerminalTabId: 'term-1',
				})
			);
			const persistedTab = persisted[0].terminalTabs![0];
			expect(persistedTab.pid).toBe(0);
			expect(persistedTab.state).toBe('idle');
			expect(persistedTab.exitCode).toBeUndefined();
			expect(persistedTab).not.toHaveProperty('ptyInitialized');
		});

		it.each<[string, Partial<TerminalTab>, Partial<TerminalTab>]>([
			[
				'should preserve terminal tab metadata (name, shellType, cwd, createdAt)',
				{
					id: 'term-1',
					name: 'My Terminal',
					shellType: 'bash',
					pid: 999,
					cwd: '/projects/myapp',
					createdAt: 1700000000000,
					state: 'idle',
				},
				{
					id: 'term-1',
					name: 'My Terminal',
					shellType: 'bash',
					cwd: '/projects/myapp',
					createdAt: 1700000000000,
				},
			],
			[
				'should preserve terminal tab scrollTop and searchQuery',
				{ id: 'term-1', scrollTop: 5000, searchQuery: 'error' },
				{ scrollTop: 5000, searchQuery: 'error' },
			],
		])('%s', (_label, tabOverrides, expected) => {
			const persisted = flushAndGetPersisted(
				makeSession({
					terminalTabs: [makeTerminalTab(tabOverrides)],
					activeTerminalTabId: 'term-1',
				})
			);
			expect(persisted[0].terminalTabs![0]).toMatchObject(expected);
		});

		it('should handle empty terminalTabs array', () => {
			const persisted = flushAndGetPersisted(makeSession({ terminalTabs: [] }));
			expect(persisted[0].terminalTabs).toEqual([]);
		});

		it('should handle undefined terminalTabs gracefully', () => {
			const session = makeSession();
			delete (session as Partial<Session>).terminalTabs;
			expect(flushAndGetPersisted(session)[0].terminalTabs).toEqual([]);
		});

		it.each([
			[
				'should preserve valid activeTerminalTabId on persist',
				[makeTerminalTab({ id: 'term-1' }), makeTerminalTab({ id: 'term-2' })],
				'term-2',
				'term-2',
			],
			[
				'should normalize stale activeTerminalTabId to first tab on persist',
				[makeTerminalTab({ id: 'term-1' }), makeTerminalTab({ id: 'term-2' })],
				'term-stale-999',
				'term-1',
			],
			[
				'should set activeTerminalTabId to null when terminalTabs is empty',
				[],
				'term-orphan',
				null,
			],
		])('%s', (_label, terminalTabs, activeTerminalTabId, expectedActive) => {
			const persisted = flushAndGetPersisted(makeSession({ terminalTabs, activeTerminalTabId }));
			expect(persisted[0].activeTerminalTabId).toBe(expectedActive);
		});

		it('should reset runtime state for multiple terminal tabs while preserving metadata', () => {
			const persisted = flushAndGetPersisted(
				makeSession({
					terminalTabs: [
						makeTerminalTab({ id: 'term-1', pid: 100, state: 'busy', name: 'Tab 1' }),
						makeTerminalTab({
							id: 'term-2',
							pid: 200,
							state: 'exited',
							exitCode: 1,
							name: 'Tab 2',
						}),
					],
					activeTerminalTabId: 'term-1',
				})
			);
			const [tab1, tab2] = persisted[0].terminalTabs!;
			expect(tab1).toMatchObject({ pid: 0, state: 'idle', name: 'Tab 1' });
			expect(tab2).toMatchObject({ pid: 0, state: 'idle', name: 'Tab 2' });
			expect(tab2.exitCode).toBeUndefined();
		});
	});

	// -----------------------------------------------------------------------
	// PR-A 1.1: dirty-only flushes via setMany after first flush
	// -----------------------------------------------------------------------
	describe('dirty-only flushes (PR-A 1.1)', () => {
		async function establishBaseline(initial: Session[]) {
			const hook = renderPersistence(makeInitialLoadRef(true));
			act(() => seedSessions(initial));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setAll).mockClear();
			vi.mocked(window.maestro.sessions.setMany).mockClear();
			return hook;
		}

		async function mutateAndFlush(next: Session[]) {
			act(() => seedSessions(next));
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
		}

		it('first flush after load uses setAll to seed the baseline', () => {
			renderPersistence(makeInitialLoadRef(true));
			act(() => seedSessions([makeSession({ id: 's1', name: 'One' })]));
			act(() => vi.advanceTimersByTime(2000));

			expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('second flush with one mutated session ships only that session via setMany', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const s2 = makeSession({ id: 's2', name: 'Two' });
			await establishBaseline([s1, s2]);
			await mutateAndFlush([{ ...s1, name: 'One Updated' }, s2]);

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toHaveLength(1);
			expect(updates[0]).toMatchObject({ id: 's1', name: 'One Updated' });
			expect(removeIds).toEqual([]);
		});

		it('second flush with no changes is a no-op (no IPC call)', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			await establishBaseline([s1]);
			await mutateAndFlush([s1]);

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('second flush with one removed session ships empty updates + tombstone id', async () => {
			const s1 = makeSession({ id: 's1' });
			const s2 = makeSession({ id: 's2' });
			await establishBaseline([s1, s2]);
			await mutateAndFlush([s1]);

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toEqual([]);
			expect(removeIds).toEqual(['s2']);
		});

		it('second flush with one new session ships it as an update (no tombstones)', async () => {
			const s1 = makeSession({ id: 's1' });
			const s2 = makeSession({ id: 's2' });
			await establishBaseline([s1]);
			await mutateAndFlush([s1, s2]);

			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toHaveLength(1);
			expect(updates[0].id).toBe('s2');
			expect(removeIds).toEqual([]);
		});

		it('second flush handles mixed update + add + remove in one call', async () => {
			const s1 = makeSession({ id: 's1', name: 'Keep' });
			const s2 = makeSession({ id: 's2', name: 'Mutate' });
			const s3 = makeSession({ id: 's3', name: 'Drop' });
			await establishBaseline([s1, s2, s3]);
			await mutateAndFlush([
				s1,
				{ ...s2, name: 'Mutated' },
				makeSession({ id: 's4', name: 'New' }),
			]);

			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates.map((s) => s.id).sort()).toEqual(['s2', 's4']);
			expect(removeIds).toEqual(['s3']);
		});

		it('rapid mutations within one debounce window collapse into one setMany', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			await establishBaseline([s1]);

			for (const name of ['B', 'C']) {
				act(() => seedSessions([{ ...s1, name }]));
				await act(async () => {
					await vi.advanceTimersByTimeAsync(500);
				});
			}
			await mutateAndFlush([{ ...s1, name: 'D' }]);

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates[0].name).toBe('D');
		});

		it('flushNow() after first flush uses setMany for dirty changes', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			const { result } = await establishBaseline([s1]);

			act(() => seedSessions([{ ...s1, name: 'B' }]));
			await act(async () => {
				result.current.flushNow();
				await vi.advanceTimersByTimeAsync(0);
			});

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
		});

		it('unmount after first flush uses setMany when dirty', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			const { unmount } = await establishBaseline([s1]);

			act(() => seedSessions([{ ...s1, name: 'B' }]));
			unmount();

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
		});

		it('keeps isPending true and does not advance baseline when setMany returns false', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const { result } = await establishBaseline([s1]);
			expect(result.current.isPending).toBe(false);

			vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
			await mutateAndFlush([{ ...s1, name: 'Two' }]);

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(result.current.isPending).toBe(true);

			vi.mocked(window.maestro.sessions.setMany).mockClear();
			await mutateAndFlush([{ ...s1, name: 'Two' }]);

			const [updates] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toHaveLength(1);
			expect(updates[0]).toMatchObject({ id: 's1', name: 'Two' });
		});

		it('keeps isPending true when persistInternal rejects (unexpected exception)', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const { result } = await establishBaseline([s1]);

			vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(
				new Error('IPC channel closed')
			);
			await mutateAndFlush([{ ...s1, name: 'Two' }]);

			expect(result.current.isPending).toBe(true);
		});

		it('reference-equal session array on setState is treated as unchanged', () => {
			const initial = [makeSession({ id: 's1' })];
			renderPersistence(makeInitialLoadRef(true));
			act(() => seedSessions(initial));
			act(() => vi.advanceTimersByTime(2000));
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			act(() => seedSessions(initial));
			act(() => vi.advanceTimersByTime(2000));

			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});
	});

	describe('failed-flush Sentry reporting (MAESTRO-QF)', () => {
		it('does not report a recoverable disk error to Sentry', async () => {
			vi.mocked(window.maestro.sessions.setAll).mockResolvedValueOnce(false);
			const session = makeSession({ id: 'session-qf' });
			seedSessions([session]);
			const { result } = renderPersistence(makeInitialLoadRef(true));

			await act(async () => {
				result.current.flushNow([session]);
				await vi.runAllTimersAsync();
			});

			expect(window.maestro.sessions.setAll).toHaveBeenCalled();
			expect(captureExceptionMock).not.toHaveBeenCalled();
		});

		it('reports a genuine flush failure to Sentry', async () => {
			vi.mocked(window.maestro.sessions.setAll).mockRejectedValueOnce(new Error('boom'));
			const session = makeSession({ id: 'session-qf-2' });
			seedSessions([session]);
			const { result } = renderPersistence(makeInitialLoadRef(true));

			await act(async () => {
				result.current.flushNow([session]);
				await vi.runAllTimersAsync();
			});

			expect(captureExceptionMock).toHaveBeenCalledTimes(1);
			const reported = captureExceptionMock.mock.calls[0][0] as Error;
			expect(reported).toBeInstanceOf(Error);
			expect(reported.message).toBe('boom');
		});
	});

	it.each([true, false])(
		'saves removal of an observed recovery despite an older in-flight save (initially queued=%s)',
		async (initiallyQueued) => {
			const item = {
				id: 'recovered',
				type: 'message' as const,
				text: 'work',
				timestamp: 1,
				tabId: 'default-tab',
			};
			const original = makeSession({
				id: 'observed-removal',
				executionQueue: initiallyQueued ? [item] : [],
			});
			seedSessions([original]);
			useSessionStore.setState({ initialLoadComplete: true });
			let host = structuredClone(original);
			let releaseSave!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseSave = resolve;
			});
			let calls = 0;
			const save = async (updates: Session[], _removedIds: string[], baselines?: Session[]) => {
				if (++calls === 1) await gate;
				for (const update of updates)
					host = mergeSessionPersistenceChanges(
						update,
						host,
						baselines?.find((s) => s.id === update.id),
						true
					);
				return true;
			};
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(save);
			vi.mocked(window.maestro.sessions.setAll).mockImplementation((updates, baselines) =>
				save(updates, [], baselines)
			);
			const lifecycle = captureLifecycleSyncListeners();
			const initialLoad = makeInitialLoadRef(true);
			const view = renderHook(() => {
				const persistence = useDebouncedPersistence(initialLoad);
				useSessionLifecycleSync(async (session) => session);
				return persistence;
			});
			try {
				let first!: Promise<void>;
				await act(async () => {
					first = view.result.current.flushNow([{ ...original, name: 'older save' }]);
				});
				host = {
					...host,
					executionQueue: [{ ...item, paused: true, dispatchRecoveryGeneration: 1 }],
				};
				await act(async () => {
					lifecycle.emit({ updated: [structuredClone(host)], baselines: [original] });
				});
				expect(
					useSessionStore.getState().sessions[0].executionQueue[0].dispatchRecoveryGeneration
				).toBe(1);
				let cancellation!: Promise<void>;
				await act(async () => {
					const local = useSessionStore.getState().sessions[0];
					seedSessions([{ ...local, executionQueue: [] }]);
					cancellation = view.result.current.flushNow();
				});
				expect(rebasePendingSessionChanges([host])[0].executionQueue).toEqual([]);
				await act(async () => {
					releaseSave();
					await first;
					await cancellation;
				});
				expect(host.executionQueue).toEqual([]);
				expect(view.result.current.isPending).toBe(false);
			} finally {
				view.unmount();
				lifecycle.restore();
			}
		}
	);

	it('does not discard a newer cancellation of the same object when an older save acknowledges', async () => {
		const item = {
			id: 'same-object',
			type: 'message' as const,
			text: 'work',
			timestamp: 1,
			tabId: 'default-tab',
		};
		const original = makeSession({ id: 'successive-removals', executionQueue: [item] });
		seedSessions([original]);
		const stored = mockPersistedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		await act(async () => {
			await view.result.current.flushNow([original]);
		});
		let acknowledge!: (ok: boolean) => void;
		vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					acknowledge = resolve;
				})
		);
		let first!: Promise<void>;
		await act(async () => {
			seedSessions([{ ...original, executionQueue: [] }]);
			first = view.result.current.flushNow();
		});
		act(() => {
			seedSessions([original]);
			seedSessions([{ ...original, executionQueue: [] }]);
		});
		let second!: Promise<void>;
		await act(async () => {
			second = view.result.current.flushNow();
		});
		await act(async () => {
			acknowledge(true);
			await first;
			await second;
		});
		expect(stored()[0].executionQueue).toEqual([]);
	});

	it('rebases only later cancellations, without replaying an uncertain submitted removal', async () => {
		const item = {
			id: 'uncertain-removal',
			type: 'message' as const,
			text: 'work',
			timestamp: 1,
			tabId: 'default-tab',
			dispatchRecoveryGeneration: 1,
		};
		const original = makeSession({ id: 'uncertain-removal', executionQueue: [item] });
		seedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		await act(async () => {
			await view.result.current.flushNow([original]);
		});
		vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(
			new Error('Submission uncertainty: removal response lost')
		);
		await act(async () => {
			seedSessions([{ ...original, executionQueue: [] }]);
			await view.result.current.flushNow();
		});
		expect(rebasePendingSessionChanges([original])[0].executionQueue).toEqual([item]);
		act(() => {
			seedSessions([original]);
			seedSessions([{ ...original, executionQueue: [] }]);
		});
		expect(rebasePendingSessionChanges([original])[0].executionQueue).toEqual([]);
	});

	it('saves an agent created on the host after an empty bootstrap with its unmodified observed baseline', async () => {
		const lifecycle = captureLifecycleSyncListeners();
		const initialLoadRef = makeInitialLoadRef(true);
		useSessionStore.setState({ initialLoadComplete: true, sessions: [] });
		let host = makeSession({
			id: 'host-created',
			name: 'Host created',
			cwd: '/original',
			aiTabs: [makeTab({ id: 'host-tab', starred: false })],
		});
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(
			async (updates, _removedIds, baselines) => {
				for (const update of updates) {
					const baseline = baselines?.find((session) => session.id === update.id);
					if (!baseline) throw new Error('Session save rejected: missing observed baseline');
					host = mergeSessionPersistenceChanges(update, host, baseline, true);
				}
				return true;
			}
		);
		const restore = async (session: Session) => {
			session.aiTabs[0].starred = true;
			return { ...session, name: 'Restored host agent' };
		};
		const view = renderHook(() => {
			const persistence = useDebouncedPersistence(initialLoadRef);
			useSessionLifecycleSync(restore);
			return persistence;
		});
		try {
			await act(async () => {
				view.result.current.flushNow([]);
				await vi.runAllTimersAsync();
			});
			await act(async () => {
				lifecycle.emit({ added: [structuredClone(host)], removedIds: [] });
			});
			host = { ...host, cwd: '/host-changed-after-event' };
			await act(async () => {
				useSessionStore
					.getState()
					.setSessions((sessions) =>
						sessions.map((session) => ({ ...session, name: 'Client renamed' }))
					);
				await vi.runAllTimersAsync();
			});
			expect(host.name).toBe('Client renamed');
			expect(host.cwd).toBe('/host-changed-after-event');
			expect(host.aiTabs[0].starred).toBe(true);
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
			lifecycle.restore();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('keeps a queued item gone once this client runs an item a peer queued', async () => {
		const lifecycle = captureLifecycleSyncListeners();
		let host = makeSession({ id: 'drained', name: 'Agent' });
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(
			async (updates, _removedIds, baselines) => {
				for (const update of updates) {
					const baseline = baselines?.find((session) => session.id === update.id);
					host = mergeSessionPersistenceChanges(update, host, baseline, true);
				}
				return true;
			}
		);
		useSessionStore.setState({ initialLoadComplete: true, sessions: [structuredClone(host)] });
		const view = renderHook(() => {
			const persistence = useDebouncedPersistence(makeInitialLoadRef(true));
			useSessionLifecycleSync(async (session) => session);
			return persistence;
		});
		try {
			await act(async () => {
				view.result.current.flushNow(useSessionStore.getState().sessions);
				await vi.runAllTimersAsync();
			});
			const before = structuredClone(host);
			const queued = { id: 'from-phone', timestamp: 1, tabId: 'tab-1', type: 'message' as const };
			host = { ...host, executionQueue: [{ ...queued, text: 'run me' }] };
			await act(async () => {
				lifecycle.emit(
					structuredClone({ added: [], removedIds: [], updated: [host], baselines: [before] })
				);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);

			await act(async () => {
				useSessionStore
					.getState()
					.setSessions((sessions) =>
						sessions.map((session) => ({ ...session, executionQueue: [], name: 'Ran it' }))
					);
				await vi.runAllTimersAsync();
			});
			expect(host.name).toBe('Ran it');
			expect(host.executionQueue).toEqual([]);
		} finally {
			view.unmount();
			lifecycle.restore();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('keeps an edit that undoes an in-flight save when a peer saved during that save', async () => {
		const lifecycle = captureLifecycleSyncListeners();
		let host = makeSession({ id: 'renamed', name: 'A' });
		const gate: { hold: boolean; release?: (ok: boolean) => void } = { hold: false };
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(
			async (updates, _removedIds, baselines) => {
				for (const update of updates) {
					const baseline = baselines?.find((session) => session.id === update.id);
					host = mergeSessionPersistenceChanges(update, host, baseline, true);
				}
				if (!gate.hold) return true;
				gate.hold = false;
				return new Promise<boolean>((resolve) => {
					gate.release = resolve;
				});
			}
		);
		useSessionStore.setState({ initialLoadComplete: true, sessions: [structuredClone(host)] });
		const view = renderHook(() => {
			const persistence = useDebouncedPersistence(makeInitialLoadRef(true));
			useSessionLifecycleSync(async (session) => session);
			return persistence;
		});
		const rename = (name: string) =>
			useSessionStore
				.getState()
				.setSessions((sessions) => sessions.map((session) => ({ ...session, name })));
		try {
			await act(async () => {
				view.result.current.flushNow(useSessionStore.getState().sessions);
				await vi.runAllTimersAsync();
			});
			gate.hold = true;
			await act(async () => {
				rename('B');
				await vi.advanceTimersByTimeAsync(2000);
			});
			expect(gate.release).toBeDefined();
			expect(host.name).toBe('B');

			const before = structuredClone(host);
			const queued = { id: 'from-phone', timestamp: 1, tabId: 'tab-1', type: 'message' as const };
			host = { ...host, executionQueue: [{ ...queued, text: 'run me' }] };
			await act(async () => {
				lifecycle.emit(
					structuredClone({ added: [], removedIds: [], updated: [host], baselines: [before] })
				);
				await vi.advanceTimersByTimeAsync(0);
			});

			await act(async () => {
				rename('A');
				gate.release?.(true);
				await vi.runAllTimersAsync();
			});
			expect(host.name).toBe('A');
			expect(host.executionQueue).toHaveLength(1);
		} finally {
			view.unmount();
			lifecycle.restore();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('saves the first restored bootstrap with the raw observed baseline before sessionsReadOk becomes true', async () => {
		let stored = makeSession({ id: 'startup-host', name: 'Host', cwd: '/original' });
		const observed = structuredClone(stored);
		const initialLoad = makeInitialLoadRef(false);
		useSessionStore.setState({ sessions: [], sessionsReadOk: false, initialLoadComplete: false });
		vi.mocked(window.maestro.sessions.setAll).mockImplementation(async (updates, baselines) => {
			const baseline = baselines?.find((row) => row.id === stored.id);
			if (!baseline) throw new Error('Session save rejected: missing observed baseline');
			stored = mergeSessionPersistenceChanges(updates[0], stored, baseline, true);
			return true;
		});
		vi.mocked(window.maestro.sessions.setMany).mockImplementation((updates, _removed, baselines) =>
			vi.mocked(window.maestro.sessions.setAll)(updates, baselines)
		);
		const view = renderHook(() => useDebouncedPersistence(initialLoad));
		try {
			await act(async () => {
				dispatchBaselineEvent([observed]);
				useSessionStore.getState().setSessions([{ ...observed, name: 'Restored name' }]);
				useSessionStore.getState().setSessionsReadOk(true);
				initialLoad.current = true;
			});
			stored = { ...stored, cwd: '/host-concurrently-updated' };
			await act(async () => {
				view.result.current.flushNow(useSessionStore.getState().sessions);
				await vi.runAllTimersAsync();
			});
			expect(stored.name).toBe('Restored name');
			expect(stored.cwd).toBe('/host-concurrently-updated');
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
			vi.mocked(window.maestro.sessions.setAll).mockResolvedValue(true);
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('persists a local edit made during recovery against the recovered host baseline', async () => {
		const original = makeSession({ id: 'recovery-edit', name: 'Before', cwd: '/original' });
		useSessionStore.setState({
			sessions: [original],
			sessionsReadOk: true,
			initialLoadComplete: true,
		});
		const view = renderPersistence(makeInitialLoadRef(true));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		const flushNow = view.result.current.flushNow;
		try {
			const recovered = { ...original, name: 'Recovered host', cwd: '/host-progressed' };
			const edited = { ...recovered, name: 'Local edit during recovery' };
			await act(async () => {
				useSessionStore.getState().setSessions([edited]);
				dispatchBaselineEvent([recovered], true);
			});
			await act(async () => {
				await vi.runAllTimersAsync();
			});
			await act(async () => {
				await flushNow(useSessionStore.getState().sessions);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(vi.mocked(window.maestro.sessions.setMany).mock.calls[0][0][0].name).toBe(
				'Local edit during recovery'
			);
		} finally {
			view.unmount();
		}
	});

	// The store is one file, so every save rewrites all of it (issue #2520).
	describe('scroll-only changes', () => {
		const logs = [makeLog('1')];
		const patchTab = (updates: Partial<AITab>) =>
			act(() => {
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((session) => ({
						...session,
						aiTabs: session.aiTabs.map((tab) => ({ ...tab, ...updates })),
					})),
				}));
			});
		const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
		const savedTab = () =>
			vi.mocked(window.maestro.sessions.setMany).mock.calls.at(-1)?.[0][0].aiTabs[0];

		/** Mount with a saved baseline, so later flushes ship only what changed. */
		const mountWithBaseline = async () => {
			seedSessions([makeSession({ id: 's1', aiTabs: [makeTab({ id: 't1', logs })] })]);
			const hook = renderPersistence(makeInitialLoadRef(true));
			patchTab({ inputValue: 'baseline' });
			await wait(DEFAULT_DEBOUNCE_DELAY);
			vi.mocked(window.maestro.sessions.setAll).mockClear();
			vi.mocked(window.maestro.sessions.setMany).mockClear();
			return hook;
		};

		it('does not save, then rides along with the next real change', async () => {
			await mountWithBaseline();

			patchTab({ scrollTop: 420, isAtBottom: false });
			await wait(DEFAULT_DEBOUNCE_DELAY * 10);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

			patchTab({ inputValue: 'draft' });
			await wait(DEFAULT_DEBOUNCE_DELAY);
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(savedTab()).toMatchObject({ scrollTop: 420, inputValue: 'draft' });
		});

		// That save sends every agent, so it must not wait and go out with old copies.
		it('still starts the first save after startup', async () => {
			useSessionStore.setState({ sessionsReadOk: false });
			const initialLoadRef = makeInitialLoadRef(false);
			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([makeSession({ id: 's1', aiTabs: [makeTab({ id: 't1', logs })] })]);
				useSessionStore.setState({ sessionsReadOk: true });
			});
			initialLoadRef.current = true;

			patchTab({ scrollTop: 420 });
			await wait(DEFAULT_DEBOUNCE_DELAY);
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);

			patchTab({ scrollTop: 840 });
			await wait(DEFAULT_DEBOUNCE_DELAY);
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
		});

		it('does not push back a save that a real change already armed', async () => {
			await mountWithBaseline();

			patchTab({ inputValue: 'draft' });
			await wait(DEFAULT_DEBOUNCE_DELAY - 100);
			patchTab({ scrollTop: 420 });
			await wait(100);

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(savedTab()).toMatchObject({ scrollTop: 420, inputValue: 'draft' });
		});

		it('does not save when the app closes', async () => {
			await mountWithBaseline();

			patchTab({ scrollTop: 420 });
			await act(async () => void window.dispatchEvent(new Event('beforeunload')));

			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
		});

		// A later scroll no longer saves these, so the slow save must not drop them.
		describe('a real change made while a save is still running', () => {
			/** Start a save that stays open until the returned function is called. */
			const startSlowSave = async () => {
				let finish!: (ok: boolean) => void;
				vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(
					() => new Promise<boolean>((resolve) => (finish = resolve))
				);
				patchTab({ inputValue: 'first' });
				await wait(DEFAULT_DEBOUNCE_DELAY);
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
				return async () => {
					finish(true);
					await wait(0);
				};
			};

			it('is saved right after, when its own timer already fired', async () => {
				const hook = await mountWithBaseline();
				const finishSave = await startSlowSave();

				patchTab({ inputValue: 'second' });
				await wait(DEFAULT_DEBOUNCE_DELAY);
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);

				await finishSave();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
				expect(savedTab()).toMatchObject({ inputValue: 'second' });
				expect(hook.result.current.isPending).toBe(false);
			});

			it('stays pending until its own timer fires', async () => {
				const hook = await mountWithBaseline();
				const finishSave = await startSlowSave();

				patchTab({ inputValue: 'second' });
				await finishSave();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
				expect(hook.result.current.isPending).toBe(true);

				await wait(DEFAULT_DEBOUNCE_DELAY);
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
				expect(savedTab()).toMatchObject({ inputValue: 'second' });
				expect(hook.result.current.isPending).toBe(false);
			});

			it('is sent once when the hook unmounts before that save ends', async () => {
				const hook = await mountWithBaseline();
				const finishSave = await startSlowSave();

				patchTab({ inputValue: 'second' });
				await act(async () => hook.unmount());
				// The unmount save waits for the running one, so the two cannot cross.
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);

				await finishSave();
				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
				expect(savedTab()).toMatchObject({ inputValue: 'second' });
			});

			it('does not save again when the change was only a scroll', async () => {
				const hook = await mountWithBaseline();
				const finishSave = await startSlowSave();

				patchTab({ scrollTop: 420 });
				await finishSave();

				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
				expect(hook.result.current.isPending).toBe(false);
			});
		});

		// The scrolled agent may now belong to another window, which holds newer data. The save
		// carries this window's baseline, so only the offset is applied to what is stored.
		it.each(['debounce', 'close', 'unmount', 'flushNow'])(
			"goes out with a save of another agent without undoing another window's change (%s)",
			async (trigger) => {
				seedSessions([
					makeSession({ id: 's1', name: 'Old', aiTabs: [makeTab({ id: 't1', logs })] }),
					makeSession({ id: 's2', aiTabs: [makeTab({ id: 't2', logs })] }),
				]);
				const hook = renderPersistence(makeInitialLoadRef(true));
				patchTab({ inputValue: 'baseline' });
				await wait(DEFAULT_DEBOUNCE_DELAY);
				vi.mocked(window.maestro.sessions.setMany).mockClear();

				patchTab({ scrollTop: 420 });
				act(() => {
					useSessionStore.setState((state) => ({
						sessions: state.sessions.map((session) =>
							session.id === 's2' ? { ...session, name: 'Renamed' } : session
						),
					}));
				});
				if (trigger === 'debounce') await wait(DEFAULT_DEBOUNCE_DELAY);
				if (trigger === 'close')
					await act(async () => void window.dispatchEvent(new Event('beforeunload')));
				if (trigger === 'unmount') await act(async () => hook.unmount());
				if (trigger === 'flushNow') await act(async () => void hook.result.current.flushNow());

				const calls = vi.mocked(window.maestro.sessions.setMany).mock.calls;
				expect(calls).toHaveLength(1);
				const [updates, , baselines] = calls[0];
				const scrolled = updates.find((session) => session.id === 's1')!;
				const baseline = baselines!.find((session) => session.id === 's1')!;
				const stored = { ...baseline, name: 'Renamed in another window' };
				const merged = mergeSessionPersistenceChanges(scrolled, stored, baseline);
				expect(merged.name).toBe('Renamed in another window');
				expect(merged.aiTabs[0].scrollTop).toBe(420);
			}
		);
	});

	it('accepts the recovered host baseline without replaying an ambiguous save or its queued flush', async () => {
		let host = makeSession({ id: 'recovery', name: 'Before', cwd: '/original' });
		useSessionStore.setState({ sessions: [host], sessionsReadOk: true, initialLoadComplete: true });
		vi.mocked(window.maestro.sessions.setAll).mockResolvedValue(true);
		let rejectOld!: (error: Error) => void;
		vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(async (updates) => {
			host = updates[0];
			return new Promise<boolean>((_resolve, reject) => {
				rejectOld = reject;
			});
		});

		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => {
				view.result.current.flushNow([host]);
			});
			await act(async () => {
				useSessionStore.getState().setSessions([{ ...host, name: 'Ambiguous old save' }]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 1);
			});
			act(() => {
				void view.result.current.flushNow(useSessionStore.getState().sessions);
			});
			const recovered = { ...host, name: 'Newer host state', cwd: '/host-progressed' };
			host = recovered;
			await act(async () => {
				useSessionStore.getState().setSessions([recovered]);
				dispatchBaselineEvent([recovered], true);
				rejectOld(new Error('Submission uncertainty: connection lost'));
				await vi.runAllTimersAsync();
			});
			expect(host.name).toBe('Newer host state');
			expect(view.result.current.isPending).toBe(false);
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(
				async (updates, _removed, baselines) => {
					host = mergeSessionPersistenceChanges(updates[0], host, baselines![0], true);
					return true;
				}
			);
			host = { ...host, cwd: '/peer-changed-after-recovery' };
			await act(async () => {
				useSessionStore.getState().setSessions([{ ...recovered, name: 'Fresh explicit change' }]);
				await vi.runAllTimersAsync();
			});
			expect(host.name).toBe('Fresh explicit change');
			expect(host.cwd).toBe('/peer-changed-after-recovery');
		} finally {
			view.unmount();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});
});

describe('Ensemble persistence round trip', () => {
	it('retains pins, Auto, Run on and pending ownership in live and snoozed tabs', () => {
		const tab = makeTab({
			id: 'mixed',
			state: 'busy',
			tabProvider: 'codex',
			customModel: 'auto',
			customEffort: 'high',
			runOn: { type: 'provider' },
			pendingTranslation: 'claude-code',
			providerSessions: {
				'claude-code': {
					agentSessionId: 'source',
					customModel: 'opus',
					runOn: { type: 'provider' },
				},
			},
		});
		const session = makeSession({
			aiTabs: [tab],
			snoozedTabs: [{ id: 'snooze', type: 'ai', tab, unifiedIndex: 0, snoozedAt: 0, wakeAt: 10 }],
		});
		const persisted = prepareSessionForPersistence(session);
		const expected = {
			...tab,
			state: 'idle',
			thinkingStartTime: undefined,
			translatingFrom: undefined,
			agentError: undefined,
			wizardState: undefined,
		};
		expect(persisted.aiTabs[0]).toEqual(expected);
		expect(persisted.snoozedTabs?.[0]).toMatchObject({
			tab: {
				tabProvider: 'codex',
				customModel: 'auto',
				runOn: tab.runOn,
				pendingTranslation: 'claude-code',
				providerSessions: tab.providerSessions,
			},
		});
	});
});

describe('bridge persistence recovery', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		resetStore(useSessionStore);
		useSessionStore.setState({ sessionsReadOk: true, initialLoadComplete: true });
	});

	afterEach(() => {
		delete (window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__;
		vi.useRealTimers();
	});

	it('pauses offline writes and flushes pending work when reconnect completes without another mutation', async () => {
		const session = makeSession({ id: 'offline-dirty', name: 'Saved' });
		seedSessions([session]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([session]));
			vi.mocked(window.maestro.sessions.setAll).mockClear();
			vi.mocked(window.maestro.sessions.setMany).mockClear();
			setBridgeState('reconnecting');
			await act(async () => {
				seedSessions([{ ...session, name: 'Unsent local edit' }]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 1);
			});
			expect(view.result.current.isPending).toBe(true);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			await act(async () => {
				setBridgeState('connected', true);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(vi.mocked(window.maestro.sessions.setMany).mock.calls[0][0][0].name).toBe(
				'Unsent local edit'
			);
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
		}
	});

	it('retains unsent local metadata, respects host conflicts, and saves against the recovered baseline', async () => {
		const original = makeSession({ id: 'rebase-unsent', name: 'Saved', cwd: '/before' });
		seedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([original]));
			setBridgeState('reconnecting');
			await act(async () => {
				seedSessions([{ ...original, name: 'Unsent name', bookmarked: true }]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 1);
			});
			const host = { ...original, cwd: '/host-progressed' };
			const recovered = rebasePendingSessionChanges([host]);
			expect(recovered[0]).toMatchObject({
				name: 'Unsent name',
				cwd: '/host-progressed',
				bookmarked: true,
			});
			expect(rebasePendingSessionChanges([{ ...host, name: 'Newer host name' }])[0].name).toBe(
				'Newer host name'
			);
			await act(async () => {
				seedSessions(recovered);
				dispatchBaselineEvent([host], true);
			});
			expect(view.result.current.isPending).toBe(true);
			await act(async () => {
				setBridgeState('connected', true);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [changes, , baselines] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0];
			expect(changes[0]).toMatchObject({
				id: 'rebase-unsent',
				name: 'Unsent name',
				bookmarked: true,
			});
			// Unchanged host field (`cwd`) is omitted from the sparse desktop delta, and
			// merging against `host` preserves the host's `cwd` alongside local edits.
			expect(changes[0]).not.toHaveProperty('cwd');
			expect(baselines?.[0]).toMatchObject({ id: 'rebase-unsent', name: 'Saved' });
			expect(mergeSessionPersistenceChanges(changes[0], host, baselines?.[0])).toMatchObject({
				name: 'Unsent name',
				cwd: '/host-progressed',
				bookmarked: true,
			});
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
		}
	});

	it('drops an ambiguous attempted diff while saving later edits after host reconciliation', async () => {
		const original = makeSession({ id: 'rebase-uncertain', name: 'Saved', bookmarked: false });
		seedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([original]));
			vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(
				new BridgeTransportError(
					'Submission uncertainty: reply lost',
					'BRIDGE_SUBMISSION_UNCERTAIN',
					'unknown',
					'sessions:setMany'
				)
			);
			const attempted = { ...original, name: 'Possibly accepted name' };
			await act(async () => {
				seedSessions([attempted]);
				await view.result.current.flushNow();
			});
			setBridgeState('reconnecting');
			await act(async () => seedSessions([{ ...attempted, bookmarked: true }]));
			const host = { ...original, name: 'Authoritative name', cwd: '/host-progressed' };
			const recovered = rebasePendingSessionChanges([host]);
			expect(recovered[0]).toMatchObject({
				name: 'Authoritative name',
				bookmarked: true,
				cwd: '/host-progressed',
			});
			await act(async () => {
				seedSessions(recovered);
				dispatchBaselineEvent([host], true);
				setBridgeState('connected', true);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
			const [retryChanges, , retryBaselines] = vi.mocked(window.maestro.sessions.setMany).mock
				.calls[1];
			expect(retryChanges[0]).toMatchObject({
				id: 'rebase-uncertain',
				bookmarked: true,
			});
			// Unchanged authoritative `name` is omitted from the sparse delta and preserved on merge.
			expect(retryChanges[0]).not.toHaveProperty('name');
			expect(
				mergeSessionPersistenceChanges(retryChanges[0], host, retryBaselines?.[0])
			).toMatchObject({
				name: 'Authoritative name',
				bookmarked: true,
			});
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('keeps a not-submitted flush pending without reporting it to Sentry and retries on connected', async () => {
		const original = makeSession({ id: 'not-sent', name: 'Saved' });
		seedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([original]));
			vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(
				new BridgeTransportError(
					'Not submitted: restoring authoritative host state. Your current work is retained.',
					'BRIDGE_RESTORING'
				)
			);
			await act(async () => {
				seedSessions([{ ...original, name: 'Unsent' }]);
				await view.result.current.flushNow();
			});
			expect(view.result.current.isPending).toBe(true);
			expect(captureExceptionMock).not.toHaveBeenCalled();
			await act(async () => {
				setBridgeState('connected', true);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
			expect(view.result.current.isPending).toBe(false);
		} finally {
			view.unmount();
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('rebases unsent additions and deletions without overwriting authoritative transcript rows', async () => {
		const kept = makeSession({ id: 'keep', name: 'Before' });
		const removed = makeSession({ id: 'remove' });
		const added = makeSession({ id: 'local-add', name: 'Unsent addition' });
		seedSessions([kept, removed]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([kept, removed]));
			setBridgeState('reconnecting');
			await act(async () => {
				seedSessions([
					{
						...kept,
						name: 'Unsent rename',
						aiTabs: [{ ...kept.aiTabs[0], logs: [makeLog('local-stale')] }],
					},
					added,
				]);
			});
			const host = {
				...kept,
				aiTabs: [{ ...kept.aiTabs[0], logs: [makeLog('host-authoritative')] }],
			};
			const recovered = rebasePendingSessionChanges([host, removed]);
			expect(recovered.map((session) => session.id)).toEqual(['keep', 'local-add']);
			expect(recovered[0].name).toBe('Unsent rename');
			expect(recovered[0].aiTabs[0].logs).toEqual(host.aiTabs[0].logs);
		} finally {
			view.unmount();
		}
	});

	it('serializes shutdown flushes behind the active save rather than sending the same mutation again', async () => {
		const original = makeSession({ id: 'shutdown', name: 'Before' });
		seedSessions([original]);
		const view = renderPersistence(makeInitialLoadRef(true));
		await act(async () => view.result.current.flushNow([original]));
		let resolveSave!: (value: boolean) => void;
		vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(
			() =>
				new Promise<boolean>((resolve) => {
					resolveSave = resolve;
				})
		);
		let saving!: Promise<void>;
		await act(async () => {
			seedSessions([{ ...original, name: 'Save once' }]);
			saving = view.result.current.flushNow();
		});
		act(() => window.dispatchEvent(new Event('beforeunload')));
		view.unmount();
		expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolveSave(true);
			await saving;
		});
		expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
	});

	it('accepts clean LRU dehydration without scheduling a persistence flush and rejects dirty sessions', async () => {
		const clean = makeSession({
			id: 'clean-inactive',
			name: 'Clean Inactive',
			aiTabs: [makeTab({ id: 'tab-clean', logs: [makeLog('log-1')] })],
		});
		const dirty = makeSession({
			id: 'dirty-inactive',
			name: 'Dirty Inactive',
			aiTabs: [makeTab({ id: 'tab-dirty', logs: [makeLog('log-2')] })],
		});
		seedSessions([clean, dirty]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => view.result.current.flushNow([clean, dirty]));
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			const dirtyModified = { ...dirty, name: 'Unsaved local edit' };
			await act(async () => seedSessions([clean, dirtyModified]));

			const dehydrate = (session: Session, tabId: string): Session => ({
				...session,
				aiTabs: [{ ...session.aiTabs[0], logs: [] }],
				deferredContent: { tabIds: [tabId], commands: true },
			});
			const cleanDehydrated = dehydrate(clean, 'tab-clean');
			const dirtyDehydrated = dehydrate(dirtyModified, 'tab-dirty');
			const detail: SessionPersistenceDehydrateDetail = {
				candidates: new Map([
					[clean, cleanDehydrated],
					[dirtyModified, dirtyDehydrated],
				]),
				accepted: new Map(),
			};
			act(() => {
				window.dispatchEvent(
					new CustomEvent<SessionPersistenceDehydrateDetail>(SESSION_PERSISTENCE_DEHYDRATE_EVENT, {
						detail,
					})
				);
			});

			expect(detail.accepted.get(clean)).toBe(cleanDehydrated);
			expect(detail.accepted.has(dirtyModified)).toBe(false);

			await act(async () => {
				await view.result.current.flushNow([cleanDehydrated, dirtyModified]);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			const secondDehydrated = dehydrate(dirtyModified, 'tab-dirty');
			const detail2: SessionPersistenceDehydrateDetail = {
				candidates: new Map([[dirtyModified, secondDehydrated]]),
				accepted: new Map(),
			};
			act(() => {
				window.dispatchEvent(
					new CustomEvent<SessionPersistenceDehydrateDetail>(SESSION_PERSISTENCE_DEHYDRATE_EVENT, {
						detail: detail2,
					})
				);
				seedSessions([cleanDehydrated, secondDehydrated]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY * 2);
			});
			expect(detail2.accepted.get(dirtyModified)).toBe(secondDehydrated);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		} finally {
			view.unmount();
		}
	});

	it('ships sparse desktop deltas for existing sessions and omits runtime-only/fileTree-only mutations', async () => {
		const initial = makeSession({
			id: 'sparse-desktop',
			name: 'Before',
			fileTree: [{ name: 'big.ts', type: 'file', path: '/big.ts' }],
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'unchanged transcript' }],
				}),
			],
		});
		seedSessions([initial]);
		const view = renderPersistence(makeInitialLoadRef(true));
		try {
			await act(async () => {
				await view.result.current.flushNow([initial]);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			// Runtime-only + fileTree-only mutation: nothing persisted changed -> no IPC
			const runtimeOnly: Session = {
				...initial,
				state: 'busy',
				thinkingStartTime: Date.now(),
				fileTree: [],
				fileTreeStats: { totalFiles: 0, totalFolders: 0, totalSize: 0 },
			};
			await act(async () => {
				seedSessions([runtimeOnly]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 10);
			});
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();

			// Persisted field change ships ONLY the sparse delta (omitting unchanged aiTabs)
			await act(async () => {
				seedSessions([{ ...runtimeOnly, name: 'After' }]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 10);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates, removeIds, baselines] = vi.mocked(window.maestro.sessions.setMany).mock
				.calls[0];
			expect(removeIds).toEqual([]);
			expect(updates).toEqual([{ id: 'sparse-desktop', name: 'After' }]);
			expect(baselines).toEqual([{ id: 'sparse-desktop', name: 'Before' }]);
		} finally {
			view.unmount();
		}
	});

	it('reuses stripped baseline copy across re-renders without breaking clean identity checks', async () => {
		const initial = makeSession({
			id: 'lazy-mounted-ref',
			name: 'Stable',
			fileTree: [{ name: 'index.ts', type: 'file', path: '/index.ts' }],
		});
		seedSessions([initial]);
		const initialLoadRef = makeInitialLoadRef(true);
		const view = renderPersistence(initialLoadRef, DEFAULT_DEBOUNCE_DELAY);
		try {
			await act(async () => {
				await view.result.current.flushNow([initial]);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			// Trigger multiple hook re-renders while sessionsReadOk === true and fileTree is populated.
			view.rerender({ initialLoad: initialLoadRef, delay: DEFAULT_DEBOUNCE_DELAY });
			view.rerender({ initialLoad: initialLoadRef, delay: DEFAULT_DEBOUNCE_DELAY });

			// Unchanged session must still diff as clean with zero spurious IPC.
			await act(async () => {
				await view.result.current.flushNow([initial]);
			});
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		} finally {
			view.unmount();
		}
	});

	it('strips transient file tab isLoading, loadRequestId, and loadError before persisting', () => {
		const session = makeSession({
			id: 'evicted-mid-reload',
			filePreviewTabs: [
				{
					id: 'file-1',
					path: '/repo/large.md',
					name: 'large',
					extension: '.md',
					content: '',
					contentEvicted: true,
					isLoading: true,
					loadRequestId: 'req-42',
					loadError: 'Transient network error',
					scrollTop: 0,
					searchQuery: '',
					editMode: false,
					lastModified: 0,
					createdAt: 1,
				},
			],
		});

		const prepared = prepareSessionForPersistence(session);
		const persistedTab = prepared.filePreviewTabs[0];
		expect(persistedTab.contentEvicted).toBe(true);
		expect(persistedTab.isLoading).toBeUndefined();
		expect(persistedTab.loadRequestId).toBeUndefined();
		expect(persistedTab.loadError).toBeUndefined();
	});

	it('preserves unsaved editContent on oversized snoozed file tabs while stripping cached content and transient load flags', () => {
		const bigContent = 'x'.repeat(300 * 1024);
		const snoozedFileTab: FilePreviewTab = {
			id: 'snoozed-file-1',
			path: '/repo/huge.md',
			name: 'huge',
			extension: '.md',
			content: bigContent,
			editContent: 'unsaved user draft',
			editContentPath: '/repo/huge.md',
			isLoading: true,
			loadRequestId: 'req-7',
			loadError: 'transient error',
			scrollTop: 0,
			searchQuery: '',
			editMode: true,
			lastModified: 1,
			createdAt: 1,
		};
		const session = makeSession({
			id: 'snoozed-draft-session',
			snoozedTabs: [
				{
					type: 'file',
					id: 'snooze-1',
					tab: snoozedFileTab,
					unifiedIndex: 0,
					snoozedAt: 100,
					wakeAt: 200,
				},
			],
		});

		const prepared = prepareSessionForPersistence(session);
		const persistedSnooze = prepared.snoozedTabs?.[0];
		expect(persistedSnooze?.type).toBe('file');
		if (persistedSnooze?.type === 'file') {
			expect(persistedSnooze.tab.content).toBe('');
			expect(persistedSnooze.tab.contentEvicted).toBe(true);
			expect(persistedSnooze.tab.editContent).toBe('unsaved user draft');
			expect(persistedSnooze.tab.isLoading).toBeUndefined();
			expect(persistedSnooze.tab.loadRequestId).toBeUndefined();
			expect(persistedSnooze.tab.loadError).toBeUndefined();
		}
	});
});
