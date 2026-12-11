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

/** Create a minimal LogEntry */
const makeLog = (id: string): LogEntry => ({
	id,
	timestamp: Date.now(),
	source: 'ai',
	text: `log-${id}`,
});

/** Create a minimal FilePreviewTab for testing */
const makeFilePreviewTab = (overrides: Partial<FilePreviewTab> = {}): FilePreviewTab => ({
	id: overrides.id ?? `file-tab-${Math.random().toString(36).slice(2, 8)}`,
	path: overrides.path ?? '/test/file.ts',
	name: overrides.name ?? 'file',
	extension: overrides.extension ?? '.ts',
	content: overrides.content ?? 'console.log("test");',
	scrollTop: overrides.scrollTop ?? 0,
	searchQuery: overrides.searchQuery ?? '',
	editMode: overrides.editMode ?? false,
	editContent: overrides.editContent ?? undefined,
	createdAt: overrides.createdAt ?? Date.now(),
	lastModified: overrides.lastModified ?? Date.now(),
	sshRemoteId: overrides.sshRemoteId,
	isLoading: overrides.isLoading,
});

/** Create a minimal AITab with sensible defaults */
const makeTab = (overrides: Partial<AITab> = {}): AITab => ({
	id: overrides.id ?? `tab-${Math.random().toString(36).slice(2, 8)}`,
	agentSessionId: null,
	name: null,
	starred: false,
	logs: [],
	inputValue: '',
	stagedImages: [],
	createdAt: Date.now(),
	state: 'idle',
	...overrides,
});

/** Create a minimal BrowserTab with sensible defaults */
const makeBrowserTab = (overrides: Partial<BrowserTab> = {}): BrowserTab => ({
	id: overrides.id ?? `browser-${Math.random().toString(36).slice(2, 8)}`,
	url: overrides.url ?? 'https://example.com/docs',
	title: overrides.title ?? 'Example Docs',
	createdAt: overrides.createdAt ?? Date.now(),
	partition: overrides.partition,
	canGoBack: overrides.canGoBack ?? false,
	canGoForward: overrides.canGoForward ?? false,
	isLoading: overrides.isLoading ?? false,
	favicon: overrides.favicon ?? null,
	webContentsId: overrides.webContentsId,
});

/** Create a minimal Session with sensible defaults */
const makeSession = (overrides: Partial<Session> = {}): Session => {
	const defaultTab = makeTab({ id: 'default-tab' });
	return {
		id: overrides.id ?? `session-${Math.random().toString(36).slice(2, 8)}`,
		name: 'Test Session',
		toolType: 'claude-code',
		state: 'idle',
		cwd: '/test',
		fullPath: '/test',
		projectRoot: '/test',
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 0,
		isLive: false,
		changedFiles: [],
		isGitRepo: false,
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [defaultTab],
		activeTabId: defaultTab.id,
		closedTabHistory: [],
		...overrides,
	} as Session;
};

/** Create a ref that renderHook can use for initialLoadComplete */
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
	// Regression: never write a session tree that was never read
	// -----------------------------------------------------------------------
	//
	// sessions:getAll answers [] both for a new install and for a registry it
	// could not read, and the restoration hook sets the tree to [] on failure.
	// initialLoadComplete is set in a finally, so it is true either way, and
	// flushNow with a snapshot skips it altogether. persistInternal is the one
	// gate every flush path shares, so the refusal lives there.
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

	describe('sessionsReadOk gate', () => {
		it('does not persist on the debounce timer when the read never came back', () => {
			useSessionStore.setState({ sessionsReadOk: false });
			const initialLoadRef = makeInitialLoadRef(true);
			renderPersistence(initialLoadRef);

			act(() => {
				seedSessions([makeSession()]);
			});
			act(() => {
				vi.advanceTimersByTime(5000);
			});

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('does not persist on flushNow with a snapshot when the read never came back', () => {
			useSessionStore.setState({ sessionsReadOk: false });
			const initialLoadRef = makeInitialLoadRef(true);
			const hook = renderPersistence(initialLoadRef);

			// The snapshot form is the path that bypasses initialLoadComplete.
			act(() => {
				hook.result.current.flushNow([makeSession()]);
			});

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
		});

		it('does not persist on unmount when the read never came back', () => {
			useSessionStore.setState({ sessionsReadOk: false });
			const initialLoadRef = makeInitialLoadRef(true);
			const hook = renderPersistence(initialLoadRef);

			act(() => {
				seedSessions([makeSession()]);
			});
			hook.unmount();

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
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
			// clearAllMocks keeps implementations; put the setup defaults back.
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
			it('should filter out tabs with active wizard state', () => {
				const regularTab = makeTab({ id: 'regular' });
				const wizardTab = makeTab({
					id: 'wizard',
					wizardState: {
						isActive: true,
						mode: 'new',
						confidence: 0,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [regularTab, wizardTab],
					activeTabId: 'regular',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				// Force flush
				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const calls = vi.mocked(window.maestro.sessions.setAll).mock.calls;
				expect(calls.length).toBe(1);
				const persisted = calls[0][0] as Session[];
				expect(persisted[0].aiTabs).toHaveLength(1);
				expect(persisted[0].aiTabs[0].id).toBe('regular');
			});

			it('should keep tabs with inactive wizard state (wizardState.isActive = false)', () => {
				const tab = makeTab({
					id: 'completed-wizard',
					wizardState: {
						isActive: false,
						mode: null,
						confidence: 100,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 'completed-wizard',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs).toHaveLength(1);
				expect(persisted[0].aiTabs[0].id).toBe('completed-wizard');
			});

			it('should keep tabs with no wizard state', () => {
				const tab = makeTab({ id: 'plain' });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 'plain',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs).toHaveLength(1);
				expect(persisted[0].aiTabs[0].id).toBe('plain');
			});

			it('should create a fresh empty tab when all tabs are active wizard tabs', () => {
				const wizardTab1 = makeTab({
					id: 'w1',
					wizardState: {
						isActive: true,
						mode: 'new',
						confidence: 0,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const wizardTab2 = makeTab({
					id: 'w2',
					wizardState: {
						isActive: true,
						mode: 'iterate',
						confidence: 50,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [wizardTab1, wizardTab2],
					activeTabId: 'w1',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs).toHaveLength(1);
				// Fresh tab keeps the first tab's ID for consistency
				expect(persisted[0].aiTabs[0].id).toBe('w1');
				expect(persisted[0].aiTabs[0].agentSessionId).toBeNull();
				expect(persisted[0].aiTabs[0].logs).toEqual([]);
				expect(persisted[0].aiTabs[0].state).toBe('idle');
				expect(persisted[0].aiTabs[0].inputValue).toBe('');
				expect(persisted[0].aiTabs[0].starred).toBe(false);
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
				// The closed-tab stack persists as pointers (src/shared/closedTabHistory.ts), and a
				// pointer still carries the parked provider slot with its binding.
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
				const session = makeSession({
					id: 'session-browser',
					browserTabs: [browserTab],
					activeBrowserTabId: 'browser-1',
					unifiedTabOrder: [
						{ type: 'ai', id: 'default-tab' },
						{ type: 'browser', id: 'browser-1' },
					],
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi
					.mocked(window.maestro.sessions.setAll)
					.mock.calls.at(-1)?.[0] as Session[];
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
				// Ephemeral is recognized by flag OR partition prefix; cover both.
				const flagged: BrowserTab = {
					...makeBrowserTab({ id: 'browser-flagged' }),
					ephemeral: true,
				};
				const prefixOnly = makeBrowserTab({
					id: 'browser-prefix',
					partition: 'maestro-ephemeral-session-eph-a1b2c3d4',
				});
				const session = makeSession({
					id: 'session-eph',
					browserTabs: [keeper, flagged, prefixOnly],
					activeBrowserTabId: 'browser-flagged',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi
					.mocked(window.maestro.sessions.setAll)
					.mock.calls.at(-1)?.[0] as Session[];
				// Only the normal tab reaches disk; both incognito markers are dropped.
				expect(persisted[0].browserTabs.map((tab) => tab.id)).toEqual(['browser-keep']);
				// The active pointer referenced a dropped incognito tab: nulled, so a
				// restart cannot resurrect a tab whose in-memory partition is gone.
				expect(persisted[0].activeBrowserTabId).toBeNull();
			});

			it('repairs unsafe persisted browser partitions and stale active browser ids', () => {
				const browserTab = makeBrowserTab({
					id: 'browser-1',
					url: 'javascript:alert(1)',
					title: '',
					partition: 'persist:evil',
					webContentsId: 12,
				});
				const session = makeSession({
					id: 'session-safe',
					browserTabs: [browserTab],
					activeBrowserTabId: 'missing-browser',
					unifiedTabOrder: [
						{ type: 'ai', id: 'default-tab' },
						{ type: 'browser', id: 'browser-1' },
					],
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi
					.mocked(window.maestro.sessions.setAll)
					.mock.calls.at(-1)?.[0] as Session[];
				expect(persisted[0].browserTabs[0]).toMatchObject({
					url: 'about:blank',
					title: 'New Tab',
					partition: 'persist:maestro-browser-session-session-safe',
				});
				expect(persisted[0].activeBrowserTabId).toBeNull();
			});

			it('persists legacy browser tabs with safe defaults while preserving valid active selection', () => {
				const browserTab = makeBrowserTab({
					id: 'browser-legacy',
					url: '',
					title: '',
					partition: undefined,
					favicon: undefined,
				});
				const session = makeSession({
					id: 'session legacy/browser',
					browserTabs: [browserTab],
					activeBrowserTabId: 'browser-legacy',
					unifiedTabOrder: [
						{ type: 'ai', id: 'default-tab' },
						{ type: 'browser', id: 'browser-legacy' },
					],
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi
					.mocked(window.maestro.sessions.setAll)
					.mock.calls.at(-1)?.[0] as Session[];
				expect(persisted[0].browserTabs[0]).toMatchObject({
					url: 'about:blank',
					title: 'New Tab',
					partition: 'persist:maestro-browser-session-session-legacy-browser',
					favicon: null,
				});
				expect(persisted[0].activeBrowserTabId).toBe('browser-legacy');
			});
		});

		describe('log truncation', () => {
			it('should compact oversized tool output before persistence', () => {
				const oversizedOutput = 'x'.repeat(50_000);
				const tab = makeTab({
					id: 'tool-output',
					logs: [
						{
							...makeLog('tool'),
							metadata: {
								toolState: { status: 'completed', output: oversizedOutput },
							},
						},
					],
				});
				const session = makeSession({ aiTabs: [tab], activeTabId: tab.id });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const output = persisted[0].aiTabs[0].logs[0].metadata?.toolState?.output as string;
				expect(output.length).toBeLessThan(5_000);
				expect(output).toContain('[tool output truncated');
			});

			it('should persist a connection hold until ownership reconciliation succeeds', () => {
				const session = makeSession({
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
				});
				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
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

			it('should truncate tab logs to 100 entries (MAX_PERSISTED_LOGS_PER_TAB)', () => {
				const logs = Array.from({ length: 200 }, (_, i) => makeLog(`log-${i}`));
				const tab = makeTab({ id: 'big-logs', logs });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 'big-logs',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].logs).toHaveLength(100);
			});

			it('should keep the last 100 entries (tail of the log array)', () => {
				const logs = Array.from({ length: 150 }, (_, i) => makeLog(`log-${i}`));
				const tab = makeTab({ id: 't', logs });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				// The last entry should be log-149
				expect(persisted[0].aiTabs[0].logs[99].id).toBe('log-149');
				// The first entry should be log-50 (150 - 100 = 50)
				expect(persisted[0].aiTabs[0].logs[0].id).toBe('log-50');
			});

			it('should drop tool and thinking rows before prompts and replies (#2266)', () => {
				const prompt: LogEntry = { ...makeLog('prompt'), source: 'user' };
				const reply: LogEntry = { ...makeLog('reply'), source: 'stdout' };
				const activity = Array.from(
					{ length: 120 },
					(_, i): LogEntry => ({ ...makeLog(`act-${i}`), source: i % 2 ? 'tool' : 'thinking' })
				);
				const tab = makeTab({ id: 't', logs: [prompt, reply, ...activity] });
				seedSessions([makeSession({ aiTabs: [tab], activeTabId: 't' })]);
				const { result } = renderPersistence(makeInitialLoadRef(true));

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const stored = persisted[0].aiTabs[0].logs;
				expect(stored).toHaveLength(100);
				expect(stored[0].id).toBe('prompt');
				expect(stored[1].id).toBe('reply');
				expect(stored[2].id).toBe('act-22');
				expect(stored[99].id).toBe('act-119');
			});

			it('should not truncate logs with 100 or fewer entries', () => {
				const logs = Array.from({ length: 100 }, (_, i) => makeLog(`log-${i}`));
				const tab = makeTab({ id: 't', logs });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].logs).toHaveLength(100);
				expect(persisted[0].aiTabs[0].logs[0].id).toBe('log-0');
			});

			it('should not truncate logs with fewer than 100 entries', () => {
				const logs = Array.from({ length: 50 }, (_, i) => makeLog(`log-${i}`));
				const tab = makeTab({ id: 't', logs });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].logs).toHaveLength(50);
			});
		});

		describe('tab runtime state reset', () => {
			it('should reset tab state to idle', () => {
				const tab = makeTab({ id: 't', state: 'busy' });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].state).toBe('idle');
			});

			it('should clear tab thinkingStartTime and translation progress', () => {
				const tab = makeTab({ id: 't', thinkingStartTime: 123456, translatingFrom: 'codex' });
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].thinkingStartTime).toBeUndefined();
				expect(persisted[0].aiTabs[0].translatingFrom).toBeUndefined();
			});

			it('should clear tab agentError', () => {
				const tab = makeTab({
					id: 't',
					agentError: {
						type: 'network_error',
						message: 'API overloaded',
						timestamp: Date.now(),
						recoverable: true,
						agentId: 'claude-code',
					},
				});
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].agentError).toBeUndefined();
			});

			it('should clear tab wizardState entirely from persisted data', () => {
				// Even inactive wizard state should be cleared from persisted tabs
				const tab = makeTab({
					id: 't',
					wizardState: {
						isActive: false,
						mode: null,
						confidence: 100,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 't',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].wizardState).toBeUndefined();
			});
		});

		describe('session runtime fields removal', () => {
			it('should remove closedTabHistory', () => {
				const closedTab = makeTab({ id: 'closed' });
				const session = makeSession({
					closedTabHistory: [{ tab: closedTab, index: 0, closedAt: Date.now() }],
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].closedTabHistory).toBeUndefined();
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
				const withStack = makeSession({ id: 'with-stack', unifiedClosedTabHistory: history });
				const empty = makeSession({ id: 'empty-stack', unifiedClosedTabHistory: [] });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([withStack, empty]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const stored = persisted.find((s) => s.id === 'with-stack')!.unifiedClosedTabHistory;
				expect(stored).toHaveLength(MAX_CLOSED_TAB_HISTORY);
				expect(stored[0].tab.id).toBe('closed-0');
				expect((stored[0].tab as { logs: unknown[] }).logs).toEqual([]);
				expect((stored[0].tab as { state: string }).state).toBe('idle');
				// The in-memory stack keeps the full tab for an in-run reopen.
				expect(
					(useSessionStore.getState().sessions[0].unifiedClosedTabHistory[0].tab as any).logs
				).toHaveLength(1);
				expect(persisted.find((s) => s.id === 'empty-stack')).not.toHaveProperty(
					'unifiedClosedTabHistory'
				);
			});

			it('should remove session-level agentError', () => {
				const session = makeSession({
					agentError: {
						type: 'network_error',
						message: 'API overloaded',
						timestamp: Date.now(),
						recoverable: true,
						agentId: 'claude-code',
					},
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].agentError).toBeUndefined();
			});

			it('should remove agentErrorPaused', () => {
				const session = makeSession({
					agentErrorPaused: true,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].agentErrorPaused).toBeUndefined();
			});

			it('should remove agentErrorTabId', () => {
				const session = makeSession({
					agentErrorTabId: 'some-tab-id',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].agentErrorTabId).toBeUndefined();
			});

			it('should remove sshConnectionFailed', () => {
				const session = makeSession({
					sshConnectionFailed: true,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].sshConnectionFailed).toBeUndefined();
			});

			it('should remove filePreviewHistory', () => {
				const session = makeSession({
					filePreviewHistory: [
						{ name: 'test.ts', content: 'console.log("hello")', path: '/test/test.ts' },
					],
					filePreviewHistoryIndex: 0,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewHistory).toBeUndefined();
				expect(persisted[0].filePreviewHistoryIndex).toBeUndefined();
			});

			it('should clear fileTree to empty array', () => {
				const session = makeSession({
					fileTree: [
						{ name: 'src', type: 'folder', children: [{ name: 'index.ts', type: 'file' }] },
						{ name: 'README.md', type: 'file' },
					],
					fileTreeStats: { fileCount: 2, folderCount: 1, totalSize: 1024 },
					fileTreeLoading: true,
					fileTreeLastScanTime: Date.now(),
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].fileTree).toEqual([]);
				expect(persisted[0].fileTreeStats).toBeUndefined();
				expect(persisted[0].fileTreeLoading).toBe(false);
				expect(persisted[0].fileTreeLastScanTime).toBeUndefined();
			});

			it('should remove fileTreeLoadedCap and fileTreeTruncated', () => {
				// Regression: a persisted fileTreeLoadedCap beside the stripped tree
				// told the auto-loader the empty tree was already loaded, so the
				// Files panel stayed on "No files found" after every restart.
				const session = makeSession({
					fileTreeLoadedCap: 250_000,
					fileTreeTruncated: true,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].fileTreeLoadedCap).toBeUndefined();
				expect(persisted[0].fileTreeTruncated).toBeUndefined();
			});

			it('should remove fileTreeError and fileTreeRetryAt', () => {
				// Regression: persisting fileTreeError resurfaced a stale error
				// on next app launch, and the `hasLoadedOnce` gate in
				// useFileTreeManagement blocked auto-retry, so the panel
				// displayed an out-of-date error from a prior code path even
				// after the underlying bug was fixed.
				const session = makeSession({
					fileTreeError: 'Cannot access directory: /remote/path\nCommand failed: ssh …',
					fileTreeRetryAt: Date.now() + 20000,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].fileTreeError).toBeUndefined();
				expect(persisted[0].fileTreeRetryAt).toBeUndefined();
			});
		});

		describe('limit-pause persistence (Auto-Resume On Limit)', () => {
			// A limit pause is the one error state we deliberately KEEP so auto-resume
			// can re-find the paused session after an app restart. Every other error
			// stays stripped (covered by the tests above).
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

			it('persists session-level limit-pause state and keeps state error', () => {
				const error = makeLimitError();
				const tab = makeTab({ id: 'paused', agentError: error as any });
				const session = makeSession({
					state: 'error',
					agentError: error as any,
					agentErrorPaused: true,
					agentErrorTabId: 'paused',
					aiTabs: [tab],
					activeTabId: 'paused',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].state).toBe('error');
				expect(persisted[0].agentErrorPaused).toBe(true);
				expect(persisted[0].agentErrorTabId).toBe('paused');
				// Give-up/backoff fields survive the round-trip.
				expect(persisted[0].agentError).toEqual(error);
			});

			it('keeps the paused tab agentError so the coordinator can re-attach', () => {
				const error = makeLimitError();
				const tab = makeTab({ id: 'paused', agentError: error as any });
				const session = makeSession({
					state: 'error',
					agentError: error as any,
					agentErrorPaused: true,
					agentErrorTabId: 'paused',
					aiTabs: [tab],
					activeTabId: 'paused',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].aiTabs[0].agentError).toEqual(error);
			});

			it('drops a limit error on a non-paused tab so stale error UI cannot revive', () => {
				const error = makeLimitError();
				// The session is paused on 'paused', but a DIFFERENT tab also carries a
				// stale limit error. Only the paused tab's error should round-trip.
				const pausedTab = makeTab({ id: 'paused', agentError: error as any });
				const otherTab = makeTab({ id: 'other', agentError: error as any });
				const session = makeSession({
					state: 'error',
					agentError: error as any,
					agentErrorPaused: true,
					agentErrorTabId: 'paused',
					aiTabs: [pausedTab, otherTab],
					activeTabId: 'paused',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const persistedPaused = persisted[0].aiTabs.find((t) => t.id === 'paused');
				const persistedOther = persisted[0].aiTabs.find((t) => t.id === 'other');
				expect(persistedPaused?.agentError).toEqual(error);
				expect(persistedOther?.agentError).toBeUndefined();
			});

			it('still strips a non-limit error pause (auth/crash must not survive restart)', () => {
				const session = makeSession({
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
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].agentError).toBeUndefined();
				expect(persisted[0].agentErrorPaused).toBeUndefined();
				expect(persisted[0].agentErrorTabId).toBeUndefined();
			});
		});

		describe('session runtime state reset', () => {
			it('should reset session state to idle', () => {
				const session = makeSession({ state: 'busy' });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].state).toBe('idle');
			});

			it('should clear busySource', () => {
				const session = makeSession({ busySource: 'ai' });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].busySource).toBeUndefined();
			});

			it('should clear thinkingStartTime', () => {
				const session = makeSession({ thinkingStartTime: Date.now() });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].thinkingStartTime).toBeUndefined();
			});

			it('should clear currentCycleTokens', () => {
				const session = makeSession({ currentCycleTokens: 5000 });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].currentCycleTokens).toBeUndefined();
			});

			it('should clear currentCycleBytes', () => {
				const session = makeSession({ currentCycleBytes: 128000 });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].currentCycleBytes).toBeUndefined();
			});

			it('should clear statusMessage', () => {
				const session = makeSession({ statusMessage: 'Agent is thinking...' });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].statusMessage).toBeUndefined();
			});
		});

		describe('SSH runtime state clearing', () => {
			it('should clear sshRemote', () => {
				const session = makeSession({
					sshRemote: { id: 'remote-1', name: 'My Server', host: 'server.example.com' },
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].sshRemote).toBeUndefined();
			});

			it('should clear sshRemoteId', () => {
				const session = makeSession({ sshRemoteId: 'remote-1' });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].sshRemoteId).toBeUndefined();
			});

			it('should clear remoteCwd', () => {
				const session = makeSession({ remoteCwd: '/remote/home/user/project' });

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].remoteCwd).toBeUndefined();
			});
		});

		describe('activeTabId fix-up', () => {
			it('should fix activeTabId when it pointed to a filtered wizard tab', () => {
				const regularTab = makeTab({ id: 'regular' });
				const wizardTab = makeTab({
					id: 'active-wizard',
					wizardState: {
						isActive: true,
						mode: 'new',
						confidence: 0,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [regularTab, wizardTab],
					activeTabId: 'active-wizard', // points to wizard tab that will be filtered
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				// activeTabId should now point to the first remaining tab
				expect(persisted[0].activeTabId).toBe('regular');
			});

			it('should keep activeTabId when it points to a valid non-wizard tab', () => {
				const tab1 = makeTab({ id: 'tab-1' });
				const tab2 = makeTab({ id: 'tab-2' });
				const session = makeSession({
					aiTabs: [tab1, tab2],
					activeTabId: 'tab-2',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].activeTabId).toBe('tab-2');
			});

			it('should set activeTabId to fresh tab id when all tabs were wizard tabs', () => {
				const wizardTab = makeTab({
					id: 'wizard-only',
					wizardState: {
						isActive: true,
						mode: 'new',
						confidence: 0,
						conversationHistory: [],
						previousUIState: {
							readOnlyMode: false,
							saveToHistory: false,
							showThinking: 'off',
						},
					},
				});
				const session = makeSession({
					aiTabs: [wizardTab],
					activeTabId: 'wizard-only',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				// The fresh tab reuses the first tab's ID
				expect(persisted[0].activeTabId).toBe('wizard-only');
				expect(persisted[0].aiTabs[0].id).toBe('wizard-only');
			});
		});

		describe('session with no aiTabs', () => {
			it('should still strip runtime-only fields when aiTabs is empty', () => {
				const session = makeSession({
					aiTabs: [],
					activeTabId: '',
					state: 'busy',
					busySource: 'ai',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				// aiTabs stays empty, but runtime state is reset so a stuck
				// busy state can't survive a restart with no process backing it.
				expect(persisted[0].aiTabs).toEqual([]);
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].busySource).toBeUndefined();
			});
		});

		describe('preserves non-runtime fields', () => {
			it('should preserve session name, cwd, and other persistent fields', () => {
				const session = makeSession({
					id: 'my-session',
					name: 'Important Session',
					cwd: '/projects/test',
					fullPath: '/projects/test',
					projectRoot: '/projects/test',
					autoRunFolderPath: '/path/to/docs',
					bookmarked: true,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].id).toBe('my-session');
				expect(persisted[0].name).toBe('Important Session');
				expect(persisted[0].cwd).toBe('/projects/test');
				expect(persisted[0].autoRunFolderPath).toBe('/path/to/docs');
				expect(persisted[0].bookmarked).toBe(true);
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
				const session = makeSession({
					aiTabs: [tab],
					activeTabId: 'important-tab',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const persistedTab = persisted[0].aiTabs[0];
				expect(persistedTab.agentSessionId).toBe('session-uuid-123');
				expect(persistedTab.name).toBe('My Conversation');
				expect(persistedTab.starred).toBe(true);
				expect(persistedTab.inputValue).toBe('draft message');
				expect(persistedTab.stagedImages).toEqual(['base64img']);
			});
		});

		describe('multiple sessions', () => {
			it('should prepare all sessions for persistence', () => {
				const session1 = makeSession({
					id: 's1',
					state: 'busy',
					busySource: 'ai',
					thinkingStartTime: 1000,
				});
				const session2 = makeSession({
					id: 's2',
					state: 'connecting',
					statusMessage: 'Connecting...',
					sshRemote: { id: 'r1', name: 'Server', host: 'host' },
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session1, session2]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted).toHaveLength(2);

				// Session 1 should be reset
				expect(persisted[0].state).toBe('idle');
				expect(persisted[0].busySource).toBeUndefined();
				expect(persisted[0].thinkingStartTime).toBeUndefined();

				// Session 2 should be reset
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
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(false);

				const hook = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session]);
				});

				// Advance well past the debounce delay
				act(() => {
					vi.advanceTimersByTime(5000);
				});

				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it('should use the loaded tree as the first incremental baseline', () => {
				const session = makeSession();
				const secondSession = makeSession({ id: 'second-session' });
				const persisted = mockPersistedSessions([session, secondSession]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);

				// Session change while load incomplete must not persist
				act(() => {
					seedSessions([session, secondSession]);
				});
				act(() => {
					vi.advanceTimersByTime(3000);
				});
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				// Mark initial load complete, then mutate sessions to schedule persist
				initialLoadRef.current = true;
				const updatedSession = { ...session, name: 'Updated' };
				act(() => {
					seedSessions([updatedSession]);
				});

				act(() => {
					vi.advanceTimersByTime(2000);
				});

				expect(persisted()).toMatchObject([{ id: session.id, name: 'Updated' }]);
			});

			it('should persist untouched startup repairs on the first flush', () => {
				const first = makeSession({ id: 'first', name: 'Stored First' });
				const second = makeSession({ id: 'second', name: 'Stored Second' });
				const persisted = mockPersistedSessions([first, second]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([first, second]);
				});

				const repairedFirst = { ...first, name: 'Repaired First' };
				const repairedSecond = { ...second, name: 'Repaired Second' };
				act(() => {
					seedSessions([repairedFirst, repairedSecond]);
				});

				initialLoadRef.current = true;
				const updatedFirst = { ...repairedFirst, state: 'busy' as const };
				act(() => {
					seedSessions([updatedFirst, repairedSecond]);
				});
				act(() => {
					vi.advanceTimersByTime(2000);
				});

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
				act(() => {
					seedSessions([first]);
				});
				act(() => {
					vi.advanceTimersByTime(2000);
				});

				expect(persisted().map((session) => session.id)).toEqual(['first']);
			});

			it('should tombstone an agent removed right after a restore that marks the read ok last', () => {
				// useSessionRestoration writes the loaded tree first and only then
				// flips sessionsReadOk. A worktree child the startup scan removes
				// before the first flush must still reach disk as a removal: setAll
				// keeps omitted ids, so it would come back on every launch.
				useSessionStore.setState({ sessionsReadOk: false });
				const parent = makeSession({ id: 'parent' });
				const child = makeSession({ id: 'stale-child' });
				const persisted = mockPersistedSessions([parent, child]);
				const initialLoadRef = makeInitialLoadRef(false);

				renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([parent, child]);
				});
				act(() => {
					useSessionStore.setState({ sessionsReadOk: true });
				});
				initialLoadRef.current = true;

				act(() => {
					seedSessions([parent]);
				});
				act(() => {
					vi.advanceTimersByTime(2000);
				});

				expect(persisted().map((session) => session.id)).toEqual(['parent']);
			});
		});

		describe('debounce behavior', () => {
			it('should not call setAll immediately when sessions change', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				const hook = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session]);
				});

				// Don't advance timers - it should not have been called yet
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it('should call setAll after debounce delay', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				const hook = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session]);
				});

				act(() => {
					vi.advanceTimersByTime(2000);
				});

				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should reset debounce timer on rapid session changes', () => {
				const session1 = makeSession({ id: 's1', name: 'First' });
				const initialLoadRef = makeInitialLoadRef(true);

				renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session1]);
				});

				// Advance 1500ms (not enough for debounce)
				act(() => {
					vi.advanceTimersByTime(1500);
				});
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				// Trigger a new session change which resets the timer
				const session2 = makeSession({ id: 's1', name: 'Second' });
				act(() => {
					seedSessions([session2]);
				});

				// Advance another 1500ms (total 3000ms from start, but only 1500ms from last change)
				act(() => {
					vi.advanceTimersByTime(1500);
				});
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				// Advance the remaining 500ms
				act(() => {
					vi.advanceTimersByTime(500);
				});
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should respect custom delay parameter', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				const hook = renderPersistence(initialLoadRef, 500);
				act(() => {
					seedSessions([session]);
				});

				act(() => {
					vi.advanceTimersByTime(499);
				});
				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();

				act(() => {
					vi.advanceTimersByTime(1);
				});
				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});
		});

		describe('flushNow()', () => {
			it('should persist immediately when called with pending changes', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				const { result } = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session]);
				});

				act(() => {
					result.current.flushNow();
				});

				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			});

			it('should cancel pending debounce timer when flushing', () => {
				const sessions = [makeSession()];
				const initialLoadRef = makeInitialLoadRef(true);

				const { result } = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions(sessions);
				});

				vi.clearAllMocks();

				// Flush immediately - should clear the pending debounce timer
				act(() => {
					result.current.flushNow();
				});

				expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
				vi.clearAllMocks();

				// Advance past the original debounce delay - the timer was cleared
				// by flushNow, so no additional call should occur
				act(() => {
					vi.advanceTimersByTime(3000);
				});

				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});

			it('should persist a snapshot passed to flushNow even when nothing is pending', async () => {
				const sessions = [makeSession({ id: 's1' })];
				const initialLoadRef = makeInitialLoadRef(true);

				seedSessions(sessions);
				const { result } = renderPersistence(initialLoadRef);

				// Seed the baseline with the initial setAll flush. Await the async
				// persist so flushingRef settles before the next flush; clear mocks
				// so the assertion only sees the snapshot-driven flush.
				await act(async () => {
					result.current.flushNow(sessions);
					await Promise.resolve();
				});
				vi.clearAllMocks();

				// Simulate a synchronous mutation the hook hasn't observed via
				// store subscribe yet. Passing it to flushNow must persist it via
				// setMany even though isPending is false.
				const mutated = [makeSession({ id: 's1', name: 'Renamed Via Snapshot' })];
				act(() => {
					result.current.flushNow(mutated);
				});

				expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
				const persisted = vi.mocked(window.maestro.sessions.setMany).mock.calls[0][0] as Session[];
				expect(persisted).toHaveLength(1);
				expect(persisted[0].name).toBe('Renamed Via Snapshot');
			});

			it('should not let a stale sessions ref clobber the snapshot on flush', async () => {
				// Regression: a startup command set synchronously in an event
				// handler was lost because flushNow read the pre-render (stale)
				// sessions ref. The snapshot argument must win.
				const original = [makeSession({ id: 's1', name: 'Original' })];
				const initialLoadRef = makeInitialLoadRef(true);

				seedSessions(original);
				const { result } = renderPersistence(initialLoadRef);

				await act(async () => {
					result.current.flushNow(original);
					await Promise.resolve();
				});
				vi.clearAllMocks();

				const fresh = [makeSession({ id: 's1', name: 'Fresh Snapshot' })];
				act(() => {
					result.current.flushNow(fresh);
				});

				const persisted = vi.mocked(window.maestro.sessions.setMany).mock.calls[0][0] as Session[];
				expect(persisted[0].name).toBe('Fresh Snapshot');
			});
		});

		describe('isPending state', () => {
			it('should be false initially (before initialLoadComplete)', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(false);

				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				expect(result.current.isPending).toBe(false);
			});

			it('should become true when sessions change after initial load', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				const { result } = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions([session]);
				});

				expect(result.current.isPending).toBe(true);
			});

			it('should become false after debounce timer fires', async () => {
				const sessions = [makeSession()];
				const initialLoadRef = makeInitialLoadRef(true);

				const { result } = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions(sessions);
				});

				expect(result.current.isPending).toBe(true);

				// Async because persistInternal awaits the IPC; isPending is
				// only flipped after the awaited promise resolves.
				await act(async () => {
					await vi.advanceTimersByTimeAsync(2000);
				});

				expect(result.current.isPending).toBe(false);
			});

			it('should become false after flushNow', async () => {
				const sessions = [makeSession()];
				const initialLoadRef = makeInitialLoadRef(true);

				const { result } = renderPersistence(initialLoadRef);
				act(() => {
					seedSessions(sessions);
				});

				expect(result.current.isPending).toBe(true);

				await act(async () => {
					result.current.flushNow();
					// Flush microtasks so the awaited persistInternal resolves
					// and isPending is updated.
					await vi.advanceTimersByTimeAsync(0);
				});

				expect(result.current.isPending).toBe(false);
			});
		});

		describe('flush on unmount', () => {
			it('should persist on unmount when initialLoadComplete is true', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(true);

				seedSessions([session]);
				const { unmount } = renderPersistence(initialLoadRef);

				unmount();

				// Should have called setAll on unmount
				expect(window.maestro.sessions.setAll).toHaveBeenCalled();
			});

			it('should not persist on unmount when initialLoadComplete is false', () => {
				const session = makeSession();
				const initialLoadRef = makeInitialLoadRef(false);

				seedSessions([session]);
				const { unmount } = renderPersistence(initialLoadRef);

				unmount();

				expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			});
		});
	});

	// -----------------------------------------------------------------------
	// File Preview Tab Persistence
	// -----------------------------------------------------------------------
	describe('file preview tab persistence', () => {
		describe('preserves file tab state', () => {
			it('should preserve file preview tabs with all their state', () => {
				const fileTab = makeFilePreviewTab({
					id: 'file-1',
					path: '/test/document.md',
					name: 'document',
					extension: '.md',
					content: '# Hello World',
					scrollTop: 350,
					searchQuery: 'world',
					editMode: false,
					editContent: undefined,
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'file-1',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs).toHaveLength(1);
				const persistedTab = persisted[0].filePreviewTabs![0];
				expect(persistedTab.id).toBe('file-1');
				expect(persistedTab.path).toBe('/test/document.md');
				expect(persistedTab.scrollTop).toBe(350);
				expect(persistedTab.searchQuery).toBe('world');
				expect(persistedTab.content).toBe('# Hello World');
			});

			it('should preserve scroll position across persistence cycles', () => {
				const fileTab = makeFilePreviewTab({
					id: 'scrolled-file',
					scrollTop: 1200, // User scrolled to line 1200 pixels
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'scrolled-file',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs![0].scrollTop).toBe(1200);
			});

			it('should preserve search query in file tabs', () => {
				const fileTab = makeFilePreviewTab({
					id: 'searched-file',
					searchQuery: 'function calculateTotal',
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'searched-file',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs![0].searchQuery).toBe('function calculateTotal');
			});

			it('should preserve edit mode and unsaved content', () => {
				const fileTab = makeFilePreviewTab({
					id: 'editing-file',
					content: 'original content',
					editMode: true,
					editContent: 'modified content with changes',
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'editing-file',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				const persistedTab = persisted[0].filePreviewTabs![0];
				expect(persistedTab.editMode).toBe(true);
				expect(persistedTab.editContent).toBe('modified content with changes');
				expect(persistedTab.content).toBe('original content');
			});

			it('should preserve activeFileTabId', () => {
				const fileTab1 = makeFilePreviewTab({ id: 'file-1' });
				const fileTab2 = makeFilePreviewTab({ id: 'file-2' });
				const session = makeSession({
					filePreviewTabs: [fileTab1, fileTab2],
					activeFileTabId: 'file-2',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].activeFileTabId).toBe('file-2');
			});
		});

		describe('preserves multiple file tabs', () => {
			it('should persist all file tabs in a session', () => {
				const fileTabs = [
					makeFilePreviewTab({ id: 'f1', path: '/a.ts', scrollTop: 100 }),
					makeFilePreviewTab({ id: 'f2', path: '/b.ts', scrollTop: 200 }),
					makeFilePreviewTab({ id: 'f3', path: '/c.ts', scrollTop: 300 }),
				];
				const session = makeSession({
					filePreviewTabs: fileTabs,
					activeFileTabId: 'f2',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs).toHaveLength(3);
				expect(persisted[0].filePreviewTabs![0].scrollTop).toBe(100);
				expect(persisted[0].filePreviewTabs![1].scrollTop).toBe(200);
				expect(persisted[0].filePreviewTabs![2].scrollTop).toBe(300);
			});

			it('should preserve file tabs across multiple sessions', () => {
				const session1 = makeSession({
					id: 's1',
					filePreviewTabs: [makeFilePreviewTab({ id: 'f1', scrollTop: 500 })],
					activeFileTabId: 'f1',
				});
				const session2 = makeSession({
					id: 's2',
					filePreviewTabs: [makeFilePreviewTab({ id: 'f2', scrollTop: 1000 })],
					activeFileTabId: 'f2',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session1, session2]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs![0].scrollTop).toBe(500);
				expect(persisted[1].filePreviewTabs![0].scrollTop).toBe(1000);
			});
		});

		describe('preserves unified tab order', () => {
			it('should preserve unifiedTabOrder with mixed AI and file tabs', () => {
				const aiTab = makeTab({ id: 'ai-1' });
				const fileTab = makeFilePreviewTab({ id: 'file-1' });
				const unifiedOrder: UnifiedTabRef[] = [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				];
				const session = makeSession({
					aiTabs: [aiTab],
					activeTabId: 'ai-1',
					filePreviewTabs: [fileTab],
					activeFileTabId: null,
					unifiedTabOrder: unifiedOrder,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].unifiedTabOrder).toEqual([
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				]);
			});
		});

		describe('handles edge cases', () => {
			it('should handle empty filePreviewTabs array', () => {
				const session = makeSession({
					filePreviewTabs: [],
					activeFileTabId: null,
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs).toEqual([]);
				expect(persisted[0].activeFileTabId).toBeNull();
			});

			it('should handle undefined filePreviewTabs', () => {
				const session = makeSession();
				// Remove filePreviewTabs to simulate legacy session without file tabs
				delete (session as Partial<Session>).filePreviewTabs;

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				// Should pass through without error
				expect(persisted).toHaveLength(1);
			});

			it('should preserve SSH remote file metadata', () => {
				const fileTab = makeFilePreviewTab({
					id: 'ssh-file',
					path: '/remote/server/app.ts',
					sshRemoteId: 'my-remote-server',
					isLoading: false,
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'ssh-file',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs![0].sshRemoteId).toBe('my-remote-server');
			});

			it('should preserve large scroll positions (>10000 pixels)', () => {
				const fileTab = makeFilePreviewTab({
					id: 'long-file',
					scrollTop: 150000, // Very long file
				});
				const session = makeSession({
					filePreviewTabs: [fileTab],
					activeFileTabId: 'long-file',
				});

				const initialLoadRef = makeInitialLoadRef(true);
				seedSessions([session]);
				const { result } = renderPersistence(initialLoadRef);

				act(() => {
					result.current.flushNow(useSessionStore.getState().sessions);
				});

				const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
				expect(persisted[0].filePreviewTabs![0].scrollTop).toBe(150000);
			});
		});
	});
	// -----------------------------------------------------------------------
	// Terminal tab persistence
	// -----------------------------------------------------------------------
	describe('terminal tab persistence', () => {
		const makeTerminalTab = (overrides: Partial<TerminalTab> = {}): TerminalTab => ({
			id: overrides.id ?? `term-${Math.random().toString(36).slice(2, 8)}`,
			name: overrides.name ?? null,
			shellType: overrides.shellType ?? 'zsh',
			pid: overrides.pid ?? 0,
			ptyInitialized: overrides.ptyInitialized,
			cwd: overrides.cwd ?? '/home/user',
			createdAt: overrides.createdAt ?? Date.now(),
			state: overrides.state ?? 'idle',
			exitCode: overrides.exitCode,
			scrollTop: overrides.scrollTop,
			searchQuery: overrides.searchQuery,
		});

		it('should reset terminal tab runtime state (pid, state, exitCode) on persist', () => {
			const session = makeSession({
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
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			const persistedTab = persisted[0].terminalTabs![0];
			expect(persistedTab.pid).toBe(0);
			expect(persistedTab.state).toBe('idle');
			expect(persistedTab.exitCode).toBeUndefined();
			expect(persistedTab).not.toHaveProperty('ptyInitialized');
		});

		it('should preserve terminal tab metadata (name, shellType, cwd, createdAt)', () => {
			const createdAt = 1700000000000;
			const session = makeSession({
				terminalTabs: [
					makeTerminalTab({
						id: 'term-1',
						name: 'My Terminal',
						shellType: 'bash',
						pid: 999,
						cwd: '/projects/myapp',
						createdAt,
						state: 'idle',
					}),
				],
				activeTerminalTabId: 'term-1',
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			const persistedTab = persisted[0].terminalTabs![0];
			expect(persistedTab.id).toBe('term-1');
			expect(persistedTab.name).toBe('My Terminal');
			expect(persistedTab.shellType).toBe('bash');
			expect(persistedTab.cwd).toBe('/projects/myapp');
			expect(persistedTab.createdAt).toBe(createdAt);
		});

		it('should preserve terminal tab scrollTop and searchQuery', () => {
			const session = makeSession({
				terminalTabs: [
					makeTerminalTab({
						id: 'term-1',
						scrollTop: 5000,
						searchQuery: 'error',
					}),
				],
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			const persistedTab = persisted[0].terminalTabs![0];
			expect(persistedTab.scrollTop).toBe(5000);
			expect(persistedTab.searchQuery).toBe('error');
		});

		it('should handle empty terminalTabs array', () => {
			const session = makeSession({
				terminalTabs: [],
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			expect(persisted[0].terminalTabs).toEqual([]);
		});

		it('should handle undefined terminalTabs gracefully', () => {
			const session = makeSession();
			delete (session as Partial<Session>).terminalTabs;

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			expect(persisted[0].terminalTabs).toEqual([]);
		});

		it('should preserve valid activeTerminalTabId on persist', () => {
			const session = makeSession({
				terminalTabs: [makeTerminalTab({ id: 'term-1' }), makeTerminalTab({ id: 'term-2' })],
				activeTerminalTabId: 'term-2',
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			expect(persisted[0].activeTerminalTabId).toBe('term-2');
		});

		it('should normalize stale activeTerminalTabId to first tab on persist', () => {
			const session = makeSession({
				terminalTabs: [makeTerminalTab({ id: 'term-1' }), makeTerminalTab({ id: 'term-2' })],
				activeTerminalTabId: 'term-stale-999',
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			expect(persisted[0].activeTerminalTabId).toBe('term-1');
		});

		it('should set activeTerminalTabId to null when terminalTabs is empty', () => {
			const session = makeSession({
				terminalTabs: [],
				activeTerminalTabId: 'term-orphan',
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			expect(persisted[0].activeTerminalTabId).toBeNull();
		});

		it('should reset runtime state for multiple terminal tabs while preserving metadata', () => {
			const session = makeSession({
				terminalTabs: [
					makeTerminalTab({ id: 'term-1', pid: 100, state: 'busy', name: 'Tab 1' }),
					makeTerminalTab({ id: 'term-2', pid: 200, state: 'exited', exitCode: 1, name: 'Tab 2' }),
				],
				activeTerminalTabId: 'term-1',
			});

			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

			act(() => {
				result.current.flushNow(useSessionStore.getState().sessions);
			});

			const persisted = vi.mocked(window.maestro.sessions.setAll).mock.calls[0][0] as Session[];
			const tab1 = persisted[0].terminalTabs![0];
			const tab2 = persisted[0].terminalTabs![1];

			expect(tab1.pid).toBe(0);
			expect(tab1.state).toBe('idle');
			expect(tab1.name).toBe('Tab 1'); // Metadata preserved

			expect(tab2.pid).toBe(0);
			expect(tab2.state).toBe('idle');
			expect(tab2.exitCode).toBeUndefined();
			expect(tab2.name).toBe('Tab 2'); // Metadata preserved
		});
	});

	// -----------------------------------------------------------------------
	// PR-A 1.1: dirty-only flushes via setMany after first flush
	//
	// First flush after load uses setAll to seed main process and capture a
	// diff baseline. Subsequent flushes diff sessions by reference and ship
	// only the changed subset (and tombstone ids) via setMany.
	// -----------------------------------------------------------------------
	describe('dirty-only flushes (PR-A 1.1)', () => {
		it('first flush after load uses setAll to seed the baseline', () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const initialLoadRef = makeInitialLoadRef(true);

			const hook = renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			act(() => {
				vi.advanceTimersByTime(2000);
			});

			expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('second flush with one mutated session ships only that session via setMany', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const s2 = makeSession({ id: 's2', name: 'Two' });
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1, s2]);
			});
			// First flush - establishes baseline via setAll. Async because
			// persistInternal awaits the IPC; the baseline is only captured
			// after the mock's resolved promise flushes through microtasks.
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			expect(window.maestro.sessions.setAll).toHaveBeenCalledTimes(1);

			// Mutate s1 only - Zustand pattern produces a new session object
			const s1Updated = { ...s1, name: 'One Updated' };
			act(() => {
				seedSessions([s1Updated, s2]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toHaveLength(1);
			expect(updates[0].id).toBe('s1');
			expect(updates[0].name).toBe('One Updated');
			expect(removeIds).toEqual([]);
		});

		it('second flush with no changes is a no-op (no IPC call)', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setAll).mockClear();
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			// Same sessions reference - store subscribe sees no change, so no IPC.
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});

		it('second flush with one removed session ships empty updates + tombstone id', async () => {
			const s1 = makeSession({ id: 's1' });
			const s2 = makeSession({ id: 's2' });
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1, s2]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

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
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			act(() => {
				seedSessions([s1, s2]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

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
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1, s2, s3]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			const s2Updated = { ...s2, name: 'Mutated' };
			const s4 = makeSession({ id: 's4', name: 'New' });
			act(() => {
				seedSessions([s1, s2Updated, s4]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			const [updates, removeIds] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates.map((s) => s.id).sort()).toEqual(['s2', 's4']);
			expect(removeIds).toEqual(['s3']);
		});

		it('rapid mutations within one debounce window collapse into one setMany', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			// Three rapid mutations within the debounce window
			act(() => {
				seedSessions([{ ...s1, name: 'B' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(500);
			});
			act(() => {
				seedSessions([{ ...s1, name: 'C' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(500);
			});
			act(() => {
				seedSessions([{ ...s1, name: 'D' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [updates] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates[0].name).toBe('D'); // Final value wins
		});

		it('flushNow() after first flush uses setMany for dirty changes', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			const initialLoadRef = makeInitialLoadRef(true);

			const { result } = renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			act(() => {
				seedSessions([{ ...s1, name: 'B' }]);
			});
			await act(async () => {
				result.current.flushNow();
				await vi.advanceTimersByTimeAsync(0);
			});

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
		});

		it('unmount after first flush uses setMany when dirty', async () => {
			const s1 = makeSession({ id: 's1', name: 'A' });
			const initialLoadRef = makeInitialLoadRef(true);

			const { unmount } = renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setAll).mockClear();
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			act(() => {
				seedSessions([{ ...s1, name: 'B' }]);
			});
			unmount();

			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(window.maestro.sessions.setAll).not.toHaveBeenCalled();
		});

		// Retry contract: when the IPC reports a recoverable failure, the
		// baseline must NOT advance and isPending must NOT clear - otherwise
		// beforeunload (which gates on isPending) would have no chance to
		// retry, and the next debounce flush would diff against a baseline
		// that doesn't reflect what's actually on disk.
		it('keeps isPending true and does not advance baseline when setMany returns false', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const initialLoadRef = makeInitialLoadRef(true);

			const { result } = renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			// First flush succeeds (mock returns undefined, treated as truthy).
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();
			expect(result.current.isPending).toBe(false);

			// Next flush hits a recoverable disk error.
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
			act(() => {
				seedSessions([{ ...s1, name: 'Two' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			// setMany was called and returned false. isPending stays true so
			// the next mutation OR beforeunload will retry.
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			expect(result.current.isPending).toBe(true);

			// Recovery: next flush should re-ship the same dirty session
			// because the baseline didn't advance on the previous failure.
			vi.mocked(window.maestro.sessions.setMany).mockClear();
			// Same name but new array/object refs so subscribe fires again.
			act(() => {
				seedSessions([{ ...s1, name: 'Two' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			// The same session is dirty again because previouslyPersistedRef
			// was preserved at the pre-failure baseline.
			const [updates] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0] as [
				Session[],
				string[],
			];
			expect(updates).toHaveLength(1);
			expect(updates[0].id).toBe('s1');
			expect(updates[0].name).toBe('Two');
		});

		it('keeps isPending true when persistInternal rejects (unexpected exception)', async () => {
			const s1 = makeSession({ id: 's1', name: 'One' });
			const initialLoadRef = makeInitialLoadRef(true);

			const { result } = renderPersistence(initialLoadRef);
			act(() => {
				seedSessions([s1]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			vi.mocked(window.maestro.sessions.setMany).mockRejectedValueOnce(
				new Error('IPC channel closed')
			);
			act(() => {
				seedSessions([{ ...s1, name: 'Two' }]);
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(2000);
			});

			expect(result.current.isPending).toBe(true);
		});

		it('reference-equal session array on setState is treated as unchanged', () => {
			const s1 = makeSession({ id: 's1' });
			const initial = [s1];
			const initialLoadRef = makeInitialLoadRef(true);

			renderPersistence(initialLoadRef);
			act(() => {
				seedSessions(initial);
			});
			act(() => {
				vi.advanceTimersByTime(2000);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			// Same array reference - subscribe early-returns on === sessions
			act(() => {
				seedSessions(initial);
			});
			act(() => {
				vi.advanceTimersByTime(2000);
			});

			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
		});
	});

	describe('failed-flush Sentry reporting (MAESTRO-QF)', () => {
		it('does not report a recoverable disk error to Sentry', async () => {
			// `setAll` returning false is the main process deliberately signalling a
			// recoverable disk error (e.g. transient ENOSPC). persistInternal throws
			// only to preserve `isPending` for retry - it's an expected user-env
			// condition, not a Maestro bug, so it must stay out of Sentry.
			vi.mocked(window.maestro.sessions.setAll).mockResolvedValueOnce(false);
			const session = makeSession({ id: 'session-qf' });
			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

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
			const initialLoadRef = makeInitialLoadRef(true);
			seedSessions([session]);
			const { result } = renderPersistence(initialLoadRef);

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
			const previousListener = window.maestro.sessions.onLifecycleSync;
			const listeners = new Set<(payload: SessionLifecycleSyncPayload) => void>();
			window.maestro.sessions.onLifecycleSync = (callback) => {
				listeners.add(callback);
				return () => listeners.delete(callback);
			};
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
					for (const listener of listeners)
						listener({ updated: [structuredClone(host)], baselines: [original] });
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
				window.maestro.sessions.onLifecycleSync = previousListener;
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
		// Its first cancellation was accepted, but another event restored the same
		// object before the acknowledgement reached the browser. Cancel again.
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
		// The attempted mutation is not safe to replay from an unknown outcome.
		expect(rebasePendingSessionChanges([original])[0].executionQueue).toEqual([item]);
		act(() => {
			seedSessions([original]);
			seedSessions([{ ...original, executionQueue: [] }]);
		});
		// A later explicit cancellation is new work, even for the same object.
		expect(rebasePendingSessionChanges([original])[0].executionQueue).toEqual([]);
	});

	it('saves an agent created on the host after an empty bootstrap with its unmodified observed baseline', async () => {
		const originalListener = window.maestro.sessions.onLifecycleSync;
		const listeners = new Set<Parameters<typeof window.maestro.sessions.onLifecycleSync>[0]>();
		window.maestro.sessions.onLifecycleSync = (callback) => {
			listeners.add(callback);
			return () => listeners.delete(callback);
		};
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
			// A real restoration pass can repair nested fields before persistence.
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
				const payload = { added: [structuredClone(host)], removedIds: [] };
				for (const listener of listeners) listener(payload);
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
			window.maestro.sessions.onLifecycleSync = originalListener;
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});
	it('keeps a queued item gone once this client runs an item a peer queued', async () => {
		// A phone queues a message; the desktop runs it and drops it from its queue.
		// The desktop's own baseline never held the item, so without folding the
		// peer's save into it the removal diffed as "unchanged" and the store kept
		// the message queued: shown on every client, and run again after a restart.
		const originalListener = window.maestro.sessions.onLifecycleSync;
		const listeners = new Set<(payload: SessionLifecycleSyncPayload) => void>();
		window.maestro.sessions.onLifecycleSync = (callback) => {
			listeners.add(callback);
			return () => listeners.delete(callback);
		};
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
				const payload = { added: [], removedIds: [], updated: [host], baselines: [before] };
				for (const listener of listeners) listener(structuredClone(payload));
				// Let the delta apply, but not the 2 s save debounce: the run happens
				// inside that window (Stop right after queueing), so this client never
				// saved the peer's item itself.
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
			window.maestro.sessions.onLifecycleSync = originalListener;
			vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(true);
		}
	});

	it('keeps an edit that undoes an in-flight save when a peer saved during that save', async () => {
		// Rename A -> B; a phone queues a message while that save is in flight; rename
		// back to A. The phone's save was folded into the pre-write (name A)
		// baseline, so unless B is applied on top of it, "A against A" reads as
		// unchanged and the store keeps B.
		const originalListener = window.maestro.sessions.onLifecycleSync;
		const listeners = new Set<(payload: SessionLifecycleSyncPayload) => void>();
		window.maestro.sessions.onLifecycleSync = (callback) => {
			listeners.add(callback);
			return () => listeners.delete(callback);
		};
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
				const payload = { added: [], removedIds: [], updated: [host], baselines: [before] };
				for (const listener of listeners) listener(structuredClone(payload));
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
			window.maestro.sessions.onLifecycleSync = originalListener;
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
				window.dispatchEvent(
					new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, { detail: { sessions: [observed] } })
				);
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
		const initialLoad = makeInitialLoadRef(true);
		const original = makeSession({ id: 'recovery-edit', name: 'Before', cwd: '/original' });
		useSessionStore.setState({
			sessions: [original],
			sessionsReadOk: true,
			initialLoadComplete: true,
		});
		const view = renderHook(() => useDebouncedPersistence(initialLoad));
		await act(async () => {
			await vi.runAllTimersAsync();
		});
		const flushNow = view.result.current.flushNow;
		try {
			const recovered = { ...original, name: 'Recovered host', cwd: '/host-progressed' };
			const edited = { ...recovered, name: 'Local edit during recovery' };
			await act(async () => {
				useSessionStore.getState().setSessions([edited]);
				window.dispatchEvent(
					new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, {
						detail: { sessions: [recovered], recovered: true },
					})
				);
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
	it('accepts the recovered host baseline without replaying an ambiguous save or its queued flush', async () => {
		const initialLoad = makeInitialLoadRef(true);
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
		const view = renderHook(() => useDebouncedPersistence(initialLoad));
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
				window.dispatchEvent(
					new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, {
						detail: { sessions: [recovered], recovered: true },
					})
				);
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
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
			await act(async () => {
				seedSessions([{ ...session, name: 'Unsent local edit' }]);
				await vi.advanceTimersByTimeAsync(DEFAULT_DEBOUNCE_DELAY + 1);
			});
			expect(view.result.current.isPending).toBe(true);
			expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
			await act(async () => {
				(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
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
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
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
				window.dispatchEvent(
					new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, {
						detail: { sessions: [host], recovered: true },
					})
				);
			});
			expect(view.result.current.isPending).toBe(true);
			await act(async () => {
				(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
			const [changes, , baselines] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0];
			expect(changes[0]).toMatchObject({
				name: 'Unsent name',
				cwd: '/host-progressed',
				bookmarked: true,
			});
			expect(baselines?.[0]).toEqual(host);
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
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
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
				window.dispatchEvent(
					new CustomEvent(SESSION_PERSISTENCE_BASELINE_EVENT, {
						detail: { sessions: [host], recovered: true },
					})
				);
				(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(2);
			expect(vi.mocked(window.maestro.sessions.setMany).mock.calls[1][0][0]).toMatchObject({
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
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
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
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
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
			await act(async () => {
				seedSessions([clean, dirtyModified]);
			});
			// Clear the timer scheduled by dirtyModified so we can observe only dehydration behavior
			const cleanDehydrated: Session = {
				...clean,
				aiTabs: [{ ...clean.aiTabs[0], logs: [] }],
				deferredContent: { tabIds: ['tab-clean'], commands: true },
			};
			const dirtyDehydrated: Session = {
				...dirtyModified,
				aiTabs: [{ ...dirtyModified.aiTabs[0], logs: [] }],
				deferredContent: { tabIds: ['tab-dirty'], commands: true },
			};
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

			// Now flush dirtyModified, then dehydrate clean2 and confirm zero setMany calls
			await act(async () => {
				await view.result.current.flushNow([cleanDehydrated, dirtyModified]);
			});
			vi.mocked(window.maestro.sessions.setMany).mockClear();

			const secondDehydrated: Session = {
				...dirtyModified,
				aiTabs: [{ ...dirtyModified.aiTabs[0], logs: [] }],
				deferredContent: { tabIds: ['tab-dirty'], commands: true },
			};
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
});
