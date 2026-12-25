import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { RefObject } from 'react';
import { useAgentSessionManagement } from '../../../renderer/hooks/agent/useAgentSessionManagement';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session, AITab, LogEntry } from '../../../renderer/types';
import { createMockSessionWithTab } from '../../helpers/mockSession';
import type { RightPanelHandle } from '../../../renderer/components/RightPanel';
import { createMockAITab } from '../../helpers/mockTab';
import { resetStore } from '../../helpers/resetStores';
import type { NativeSessionBinding } from '../../../shared/maestro-lib/agents/providerSwap';

const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		createdAt: 1700000000000,
		saveToHistory: true,
		...overrides,
	});

// Thin wrapper: pre-populates an AI tab so the hook has session state to
// write history entries against.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	createMockSessionWithTab({ isGitRepo: true, ...overrides });

function seedActiveSession(session: Session | null) {
	if (session) {
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id } as any);
	} else {
		useSessionStore.setState({ sessions: [], activeSessionId: null } as any);
	}
}

describe('useAgentSessionManagement', () => {
	const createRightPanelRef = (): RefObject<RightPanelHandle | null> =>
		({ current: { refreshHistoryPanel: vi.fn() } }) as RefObject<RightPanelHandle | null>;

	beforeEach(() => {
		vi.clearAllMocks();
		resetStore(useSessionStore);

		vi.mocked(window.maestro.history.add)
			.mockReset()
			.mockResolvedValue(true as never);
		vi.mocked(window.maestro.agentSessions.read)
			.mockReset()
			.mockResolvedValue({ messages: [], total: 0, hasMore: false } as never);
		vi.mocked(window.maestro.claude.getSessionOrigins)
			.mockReset()
			.mockResolvedValue({} as never);
	});

	it.each([false, true])(
		'reopens an explicit native owner without duplicate tabs (parked: %s)',
		async (parked) => {
			const logs: LogEntry[] = [
				{ id: 'native-log', timestamp: 1, source: 'user', text: 'hello', turnProvider: 'codex' },
			];
			const tab = createMockTab(
				parked
					? {
							id: 'existing',
							tabProvider: 'opencode',
							agentSessionId: 'opencode-native',
							providerSessions: {
								codex: { agentSessionId: 'codex-native', customModel: 'saved-codex' },
							},
							logs,
						}
					: { id: 'other', agentSessionId: 'other-native' }
			);
			const session = createMockSession({
				toolType: 'claude-code',
				aiTabs: [tab],
				activeTabId: tab.id,
			});
			seedActiveSession(session);
			// The resume confirms its commit landed in the store, so the updater must apply.
			const setSessions = vi.fn((updater) => useSessionStore.getState().setSessions(updater));
			const { result } = renderHook(() =>
				useAgentSessionManagement({
					setSessions,
					setActiveAgentSessionId: vi.fn(),
					setAgentSessionsOpen: vi.fn(),
					rightPanelRef: createRightPanelRef(),
					defaultSaveToHistory: true,
					defaultShowThinking: 'off',
				})
			);
			await act(async () => {
				expect(
					await result.current.handleResumeSession(
						'codex-native',
						logs,
						undefined,
						undefined,
						undefined,
						undefined,
						{ provider: 'codex' }
					)
				).toBe(true);
			});
			const [updated] = setSessions.mock.calls[0][0]([session]) as Session[];
			const reopened = updated.aiTabs.find((t) => t.id === updated.activeTabId)!;
			expect(updated.toolType).toBe('claude-code');
			expect(reopened).toMatchObject({ tabProvider: 'codex', agentSessionId: 'codex-native' });
			expect(reopened.providerSessions?.codex).toBeUndefined();
			if (parked) {
				expect(updated.aiTabs).toHaveLength(1);
				expect(reopened.customModel).toBe('saved-codex');
				expect(reopened.providerSessions?.opencode?.agentSessionId).toBe('opencode-native');
			}
		}
	);

	it('deduplicates pinned live tabs independently of the agent default', async () => {
		const tab = createMockTab({
			id: 'pinned',
			tabProvider: 'codex',
			agentSessionId: 'native',
			logs: [{ id: 'log', timestamp: 1, source: 'user', text: 'hello' }],
		});
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedActiveSession(session);
		const setSessions = vi.fn();
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);
		await act(async () => {
			await result.current.handleResumeSession('native');
		});
		const [updated] = setSessions.mock.calls[0][0]([session]) as Session[];
		expect(updated.aiTabs).toHaveLength(1);
		expect(updated.activeTabId).toBe(tab.id);
	});

	it('adds history entries using active session metadata', async () => {
		const activeSession = createMockSession({
			contextUsage: 42,
			aiTabs: [createMockTab({ id: 'tab-2', name: 'Active Tab' })],
			activeTabId: 'tab-2',
		});

		const rightPanelRef = createRightPanelRef();
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1700000000123);

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef,
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.addHistoryEntry({
				type: 'USER',
				summary: 'Summary',
				fullResponse: 'Full response',
				agentSessionId: 'agent-1',
			});
		});

		const historyAdd = vi.mocked(window.maestro.history.add);

		expect(historyAdd).toHaveBeenCalledOnce();
		const payload = historyAdd.mock.calls[0][0];

		expect(payload).toMatchObject({
			type: 'USER',
			summary: 'Summary',
			fullResponse: 'Full response',
			agentSessionId: 'agent-1',
			sessionId: activeSession.id,
			sessionName: 'Active Tab',
			projectPath: activeSession.cwd,
			contextUsage: 42,
			timestamp: 1700000000123,
		});
		expect(payload.id).toEqual(expect.any(String));
		expect(Object.prototype.hasOwnProperty.call(payload, 'contextUsage')).toBe(true);
		expect(rightPanelRef.current?.refreshHistoryPanel).toHaveBeenCalledOnce();

		nowSpy.mockRestore();
	});

	it('avoids cross-session context usage when overriding session info', async () => {
		const activeSession = createMockSession({
			contextUsage: 99,
			aiTabs: [createMockTab({ id: 'tab-3', name: 'Active Tab' })],
			activeTabId: 'tab-3',
		});

		const rightPanelRef = createRightPanelRef();

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef,
				defaultSaveToHistory: false,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.addHistoryEntry({
				type: 'AUTO',
				summary: 'Background summary',
				sessionId: 'session-override',
				projectPath: '/override/project',
				sessionName: 'Background Session',
			});
		});

		const payload = vi.mocked(window.maestro.history.add).mock.calls[0][0];

		expect(payload).toMatchObject({
			type: 'AUTO',
			summary: 'Background summary',
			sessionId: 'session-override',
			projectPath: '/override/project',
			sessionName: 'Background Session',
		});
		expect(Object.prototype.hasOwnProperty.call(payload, 'contextUsage')).toBe(false);
	});

	it('uses entry contextUsage as fallback for cross-session history entries', async () => {
		const activeSession = createMockSession({
			contextUsage: 99,
			aiTabs: [createMockTab({ id: 'tab-4', name: 'Active Tab' })],
			activeTabId: 'tab-4',
		});

		const rightPanelRef = createRightPanelRef();

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef,
				defaultSaveToHistory: false,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.addHistoryEntry({
				type: 'AUTO',
				summary: 'Background task with context',
				sessionId: 'session-override',
				projectPath: '/override/project',
				sessionName: 'Background Session',
				contextUsage: 75, // From the spawned agent's last usage event
			});
		});

		const payload = vi.mocked(window.maestro.history.add).mock.calls[0][0];

		// Should use entry's contextUsage (75), not active session's (99)
		expect(payload.contextUsage).toBe(75);
	});

	describe('SSH shared-history context', () => {
		const sshAgent = () =>
			createMockSession({
				id: 'ssh-agent',
				cwd: '/remote/project',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'studio', syncHistory: true },
			});
		const localAgent = () => createMockSession({ id: 'local-agent', cwd: '/local/project' });

		const renderWith = (sessions: Session[], activeSessionId: string) => {
			useSessionStore.setState({ sessions, activeSessionId } as any);
			return renderHook(() =>
				useAgentSessionManagement({
					setSessions: vi.fn(),
					setActiveAgentSessionId: vi.fn(),
					setAgentSessionsOpen: vi.fn(),
					rightPanelRef: createRightPanelRef(),
					defaultSaveToHistory: false,
					defaultShowThinking: 'off',
				})
			);
		};

		it('does not mirror a background local agent into the active SSH agent host', async () => {
			const { result } = renderWith([sshAgent(), localAgent()], 'ssh-agent');

			await act(async () => {
				await result.current.addHistoryEntry({
					type: 'USER',
					summary: 'Finished in the background',
					sessionId: 'local-agent',
					projectPath: '/local/project',
				});
			});

			const [payload, sharedContext] = vi.mocked(window.maestro.history.add).mock.calls[0];
			expect(payload.sessionId).toBe('local-agent');
			expect(sharedContext).toBeUndefined();
		});

		it('mirrors a background SSH agent to its own host while a local agent is active', async () => {
			const { result } = renderWith([sshAgent(), localAgent()], 'local-agent');

			await act(async () => {
				await result.current.addHistoryEntry({
					type: 'USER',
					summary: 'Finished in the background',
					sessionId: 'ssh-agent',
					projectPath: '/remote/project',
				});
			});

			const [, sharedContext] = vi.mocked(window.maestro.history.add).mock.calls[0];
			expect(sharedContext).toEqual({ sshRemoteId: 'studio', remoteCwd: '/remote/project' });
		});

		it('sends no context for an entry whose agent is no longer in the store', async () => {
			const { result } = renderWith([sshAgent()], 'ssh-agent');

			await act(async () => {
				await result.current.addHistoryEntry({
					type: 'AUTO',
					summary: 'Agent was removed mid-turn',
					sessionId: 'gone-agent',
					projectPath: '/somewhere/else',
				});
			});

			const [, sharedContext] = vi.mocked(window.maestro.history.add).mock.calls[0];
			expect(sharedContext).toBeUndefined();
		});
	});

	it('switches to an existing tab when resuming a known agent session', async () => {
		const existingTab = createMockTab({
			id: 'tab-existing',
			agentSessionId: 'agent-123',
			logs: [{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'hello' }],
		});
		const activeSession = createMockSession({
			aiTabs: [createMockTab({ id: 'tab-1' }), existingTab],
			activeTabId: 'tab-1',
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const setActiveAgentSessionId = vi.fn();

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId,
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-123');
		});

		expect(window.maestro.agentSessions.read).not.toHaveBeenCalled();
		expect(setSessions).toHaveBeenCalledOnce();
		expect(setActiveAgentSessionId).toHaveBeenCalledWith('agent-123');

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);

		expect(updatedSession.activeTabId).toBe('tab-existing');
		expect(updatedSession.activeFileTabId).toBeNull();
		expect(updatedSession.inputMode).toBe('ai');
	});

	it('restores a closed tab that still holds queued messages instead of duplicating it', async () => {
		const parkedTab = createMockTab({
			id: 'tab-parked',
			agentSessionId: 'agent-123',
			logs: [{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'hello' }],
		});
		const activeSession = createMockSession({
			aiTabs: [createMockTab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
			projectRoot: '/test/project',
			orphanedThinkingTabs: [parkedTab],
		});
		const setSessions = vi.fn();

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-123');
		});

		const [updatedSession] = setSessions.mock.calls[0][0]([activeSession]);
		expect(updatedSession.activeTabId).toBe('tab-parked');
		expect(updatedSession.aiTabs.map((t: { id: string }) => t.id)).toEqual(['tab-1', 'tab-parked']);
		expect(updatedSession.orphanedThinkingTabs).toBeUndefined();
	});

	it('clears activeFileTabId when resuming an existing tab from file preview', async () => {
		const existingTab = createMockTab({
			id: 'tab-existing',
			agentSessionId: 'agent-123',
			logs: [{ id: 'log-1', timestamp: Date.now(), source: 'user', text: 'hello' }],
		});
		const activeSession = createMockSession({
			aiTabs: [createMockTab({ id: 'tab-1' }), existingTab],
			activeTabId: 'tab-1',
			activeFileTabId: 'file-tab-1',
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-123');
		});

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);

		expect(updatedSession.activeTabId).toBe('tab-existing');
		expect(updatedSession.activeFileTabId).toBeNull();
		expect(updatedSession.inputMode).toBe('ai');
	});

	it('reloads messages from disk when existing tab has empty logs', async () => {
		const existingTab = createMockTab({
			id: 'tab-existing',
			agentSessionId: 'agent-123',
			logs: [], // Empty logs - should trigger reload from disk
		});
		const activeSession = createMockSession({
			aiTabs: [createMockTab({ id: 'tab-1' }), existingTab],
			activeTabId: 'tab-1',
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const setActiveAgentSessionId = vi.fn();

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{
					type: 'user',
					content: 'Hello from disk',
					timestamp: '2024-01-01T00:00:00.000Z',
					uuid: 'msg-1',
				},
				{
					type: 'assistant',
					content: 'Hi there',
					timestamp: '2024-01-01T00:00:01.000Z',
					uuid: 'msg-2',
				},
			],
			total: 2,
			hasMore: false,
		});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId,
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-123');
		});

		// Should have loaded messages from disk since existing tab had empty logs
		expect(window.maestro.agentSessions.read).toHaveBeenCalled();
		expect(setSessions).toHaveBeenCalledOnce();
		expect(setActiveAgentSessionId).toHaveBeenCalledWith('agent-123');

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);

		// Should repopulate the existing tab, not create a new one
		expect(updatedSession.activeTabId).toBe('tab-existing');
		const reloadedTab = updatedSession.aiTabs.find((t: { id: string }) => t.id === 'tab-existing');
		expect(reloadedTab.logs).toHaveLength(2);
		expect(reloadedTab.logs[0].text).toBe('Hello from disk');
		expect(reloadedTab.logs[1].text).toBe('Hi there');
	});

	it('does not create a duplicate tab when a concurrent resume already opened the session', async () => {
		// handleResumeSession is async (awaits disk read), so two activations of the
		// same starred session can both pass the pre-await dedup with no tab present.
		// The functional setSessions update must re-check FRESH state and focus the
		// already-created tab instead of appending a second one. There must never be
		// two tabs for one agent session.
		const activeSession = createMockSession({
			aiTabs: [createMockTab({ id: 'tab-1', agentSessionId: null })],
			activeTabId: 'tab-1',
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{ type: 'user', content: 'Hello', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			],
			total: 1,
			hasMore: false,
		});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		// At call time activeSession has NO tab for 'agent-race', so the resume goes
		// through the disk-read + createTab path.

		// Simulate the concurrent first-resume having already committed its tab into
		// the store before this updater runs.
		const raceTab = createMockTab({ id: 'tab-race', agentSessionId: 'agent-race', logs: [] });
		const committedSession = {
			...activeSession,
			aiTabs: [...activeSession.aiTabs, raceTab],
		};

		setSessions.mockImplementationOnce((updater) => {
			useSessionStore.setState({ sessions: [committedSession] });
			useSessionStore.getState().setSessions(updater);
		});
		await act(async () => {
			expect(await result.current.handleResumeSession('agent-race')).toBe(true);
		});
		const [updatedSession] = useSessionStore.getState().sessions;

		// Exactly one tab for 'agent-race' (the first one), focused - no duplicate.
		const raceTabs = updatedSession.aiTabs.filter((t: AITab) => t.agentSessionId === 'agent-race');
		expect(raceTabs).toHaveLength(1);
		expect(updatedSession.activeTabId).toBe('tab-race');
	});

	it('clears activeFileTabId when resuming a new agent session from file preview', async () => {
		const activeSession = createMockSession({
			activeFileTabId: 'file-tab-1',
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{ type: 'user', content: 'Hello', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			],
			total: 1,
			hasMore: false,
		});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-new');
		});

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);

		expect(updatedSession.activeFileTabId).toBeNull();
		expect(updatedSession.inputMode).toBe('ai');
	});

	it('reads an SSH agent transcript from the remote before the agent has spawned', async () => {
		// After a restart the runtime `sshRemoteId` is cleared and only comes back
		// when the agent spawns. Opening a history entry before then must still
		// read from the configured remote, not the local disk.
		const activeSession = createMockSession({
			projectRoot: '/test/project',
			sshRemoteId: undefined,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'studio' },
		});

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{ type: 'user', content: 'Hello', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			],
			total: 1,
			hasMore: false,
		});
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});
		seedActiveSession(activeSession);

		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(useSessionStore.getState().setSessions),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession(
				'agent-remote',
				undefined,
				undefined,
				undefined,
				undefined,
				'/remote/project'
			);
		});

		expect(window.maestro.agentSessions.read).toHaveBeenCalledWith(
			'claude-code',
			'/remote/project',
			'agent-remote',
			{ offset: 0, limit: 500, omitToolUse: true },
			'studio'
		);
	});

	it('loads messages and metadata when resuming a new agent session', async () => {
		const activeSession = createMockSession({
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const setActiveAgentSessionId = vi.fn();

		const messages = [
			{ type: 'user', content: 'Hello', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			{
				type: 'assistant',
				content: 'Hi there',
				timestamp: '2024-01-01T00:00:01.000Z',
				uuid: 'msg-2',
			},
		];

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages,
			total: messages.length,
			hasMore: false,
		});

		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({
			'agent-456': { sessionName: 'Loaded Session', starred: true },
		});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId,
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-456');
		});

		expect(window.maestro.agentSessions.read).toHaveBeenCalledWith(
			'claude-code',
			'/test/project',
			'agent-456',
			{ offset: 0, limit: 500, omitToolUse: true },
			undefined
		);
		expect(window.maestro.claude.getSessionOrigins).toHaveBeenCalledOnce();
		expect(setActiveAgentSessionId).toHaveBeenCalledWith('agent-456');

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);
		const resumedTab = updatedSession.aiTabs.find((tab) => tab.agentSessionId === 'agent-456');

		expect(resumedTab).toBeTruthy();
		expect(resumedTab?.name).toBe('Loaded Session');
		expect(resumedTab?.starred).toBe(true);
		expect(resumedTab?.logs).toEqual<LogEntry[]>([
			{
				id: 'msg-1',
				timestamp: new Date('2024-01-01T00:00:00.000Z').getTime(),
				source: 'user',
				text: 'Hello',
				turnProvider: 'claude-code',
			},
			{
				id: 'msg-2',
				timestamp: new Date('2024-01-01T00:00:01.000Z').getTime(),
				source: 'stdout',
				text: 'Hi there',
				turnProvider: 'claude-code',
			},
		]);
		expect(updatedSession.activeFileTabId).toBeNull();
		expect(updatedSession.inputMode).toBe('ai');
	});

	it('preserves text content from messages that include tool use', async () => {
		const activeSession = createMockSession({
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const setActiveAgentSessionId = vi.fn();

		const messages = [
			{
				type: 'user',
				content: 'Read file.ts',
				timestamp: '2024-01-01T00:00:00.000Z',
				uuid: 'msg-1',
			},
			{
				type: 'assistant',
				content: 'Let me read that file',
				timestamp: '2024-01-01T00:00:01.000Z',
				uuid: 'msg-2',
				toolUse: [{ type: 'tool_use', name: 'Read', input: { path: 'file.ts' } }],
			},
			{
				type: 'assistant',
				content: 'Here is the content',
				timestamp: '2024-01-01T00:00:02.000Z',
				uuid: 'msg-3',
			},
		];

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages,
			total: messages.length,
			hasMore: false,
		});

		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId,
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-tool');
		});

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);
		const resumedTab = updatedSession.aiTabs.find(
			(tab: AITab) => tab.agentSessionId === 'agent-tool'
		);

		// All 3 messages should be preserved - including the one with toolUse
		expect(resumedTab?.logs).toHaveLength(3);
		expect(resumedTab?.logs[0].text).toBe('Read file.ts');
		expect(resumedTab?.logs[1].text).toBe('Let me read that file');
		expect(resumedTab?.logs[2].text).toBe('Here is the content');
	});

	it('skips message fetch when messages are already provided', async () => {
		const activeSession = createMockSession({ projectRoot: '/test/project' });
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		const providedMessages: LogEntry[] = [
			{
				id: 'msg-3',
				timestamp: 1700000000200,
				source: 'stdout',
				text: 'Loaded',
			},
		];

		await act(async () => {
			await result.current.handleResumeSession(
				'agent-789',
				providedMessages,
				'Named Session',
				false
			);
		});

		// Origin lookup is still called to get contextUsage for context window persistence
		expect(window.maestro.claude.getSessionOrigins).toHaveBeenCalled();
		// But message fetch should be skipped since messages were provided
		expect(window.maestro.agentSessions.read).not.toHaveBeenCalled();
	});

	it('filters out tool-use-only messages with empty text content', async () => {
		const activeSession = createMockSession({
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const setActiveAgentSessionId = vi.fn();

		const messages = [
			{
				type: 'user',
				content: 'Read file.ts',
				timestamp: '2024-01-01T00:00:00.000Z',
				uuid: 'msg-1',
			},
			{
				type: 'assistant',
				content: '',
				timestamp: '2024-01-01T00:00:01.000Z',
				uuid: 'msg-2',
				toolUse: [{ type: 'tool_use', name: 'Read', input: { path: 'file.ts' } }],
			},
			{
				type: 'assistant',
				content: 'Here is the content',
				timestamp: '2024-01-01T00:00:02.000Z',
				uuid: 'msg-3',
			},
		];

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages,
			total: messages.length,
			hasMore: false,
		});
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId,
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('agent-filter');
		});

		const updateFn = setSessions.mock.calls[0][0];
		const [updatedSession] = updateFn([activeSession]);
		const resumedTab = updatedSession.aiTabs.find(
			(tab: AITab) => tab.agentSessionId === 'agent-filter'
		);

		// Tool-use-only message (msg-2) should be filtered out
		expect(resumedTab?.logs).toHaveLength(2);
		expect(resumedTab?.logs[0].text).toBe('Read file.ts');
		expect(resumedTab?.logs[1].text).toBe('Here is the content');
	});

	it('shows flash notification when session file is not found', async () => {
		const activeSession = createMockSession({
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const showFlash = vi.fn();

		window.maestro.agentSessions.read = vi
			.fn()
			.mockRejectedValue(new Error('ENOENT: no such file or directory'));
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
				showFlash,
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('nonexistent-session');
		});

		expect(showFlash).toHaveBeenCalledWith('Session file not found on disk');
		expect(setSessions).not.toHaveBeenCalled();
	});

	it('shows flash notification when all messages are empty', async () => {
		const activeSession = createMockSession({
			projectRoot: '/test/project',
		});
		const setSessions = vi.fn().mockImplementation(useSessionStore.getState().setSessions);
		const showFlash = vi.fn();

		// All messages have empty content (tool-use only)
		const messages = [
			{
				type: 'assistant',
				content: '',
				timestamp: '2024-01-01T00:00:01.000Z',
				uuid: 'msg-1',
				toolUse: [{ type: 'tool_use', name: 'Read', input: {} }],
			},
			{
				type: 'assistant',
				content: '   ',
				timestamp: '2024-01-01T00:00:02.000Z',
				uuid: 'msg-2',
				toolUse: [{ type: 'tool_use', name: 'Write', input: {} }],
			},
		];

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages,
			total: messages.length,
			hasMore: false,
		});
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions,
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
				showFlash,
			})
		);

		await act(async () => {
			await result.current.handleResumeSession('empty-session');
		});

		expect(showFlash).toHaveBeenCalledWith('Session has no displayable messages');
		expect(setSessions).not.toHaveBeenCalled();
	});

	it('returns true when a session resumes successfully', async () => {
		const activeSession = createMockSession({ projectRoot: '/test/project' });

		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{ type: 'user', content: 'Hello', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			],
			total: 1,
			hasMore: false,
		});
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(useSessionStore.getState().setSessions),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
			})
		);

		let resumed: boolean | undefined;
		await act(async () => {
			resumed = await result.current.handleResumeSession('agent-ok');
		});

		expect(resumed).toBe(true);
	});

	it('returns false without flashing when suppressUnavailableFlash is set and no messages load', async () => {
		const activeSession = createMockSession({ projectRoot: '/test/project' });
		const showFlash = vi.fn();

		// Aged-out session: read resolves with no messages.
		window.maestro.agentSessions.read = vi
			.fn()
			.mockResolvedValue({ messages: [], total: 0, hasMore: false });
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		seedActiveSession(activeSession);
		const { result } = renderHook(() =>
			useAgentSessionManagement({
				setSessions: vi.fn(useSessionStore.getState().setSessions),
				setActiveAgentSessionId: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				rightPanelRef: createRightPanelRef(),
				defaultSaveToHistory: true,
				defaultShowThinking: 'off',
				showFlash,
			})
		);

		let resumed: boolean | undefined;
		await act(async () => {
			resumed = await result.current.handleResumeSession(
				'aged-out',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ suppressUnavailableFlash: true }
			);
		});

		expect(resumed).toBe(false);
		expect(showFlash).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		'says why a named owner that is not here cannot reopen (suppressed: %s)',
		async (suppressUnavailableFlash) => {
			const showFlash = vi.fn();
			seedActiveSession(createMockSession({ id: 'active-agent' }));
			const { result } = renderHook(() =>
				useAgentSessionManagement({
					setSessions: vi.fn(useSessionStore.getState().setSessions),
					setActiveAgentSessionId: vi.fn(),
					setAgentSessionsOpen: vi.fn(),
					rightPanelRef: createRightPanelRef(),
					defaultSaveToHistory: true,
					defaultShowThinking: 'off',
					showFlash,
				})
			);

			let resumed: boolean | undefined;
			await act(async () => {
				// Shared History from another host names that host's agent id.
				resumed = await result.current.handleResumeSession(
					'native',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ targetSessionId: 'agent-on-another-host', suppressUnavailableFlash }
				);
			});

			expect(resumed).toBe(false);
			if (suppressUnavailableFlash) expect(showFlash).not.toHaveBeenCalled();
			else
				expect(showFlash).toHaveBeenCalledExactlyOnceWith(
					"Cannot reopen this conversation: its agent isn't on this machine"
				);
		}
	);

	it('resumes into targetSessionId resolved from the store, not the active session', async () => {
		// Active session (stale closure value) lives in a different project than the
		// target we explicitly ask to resume into.
		const activeSession = createMockSession({
			id: 'active-agent',
			projectRoot: '/active/project',
			toolType: 'claude-code',
		});
		const targetSession = createMockSession({
			id: 'target-agent',
			projectRoot: '/target/project',
			toolType: 'codex',
		});

		const previousStore = useSessionStore.getState();
		useSessionStore.setState({
			sessions: [activeSession, targetSession],
			activeSessionId: activeSession.id,
		});

		const setActiveAgentSessionId = vi.fn();
		window.maestro.agentSessions.read = vi.fn().mockResolvedValue({
			messages: [
				{ type: 'user', content: 'Hi', timestamp: '2024-01-01T00:00:00.000Z', uuid: 'msg-1' },
			],
			total: 1,
			hasMore: false,
		});
		window.maestro.claude.getSessionOrigins = vi.fn().mockResolvedValue({});

		try {
			const { result } = renderHook(() =>
				useAgentSessionManagement({
					setSessions: vi.fn(useSessionStore.getState().setSessions),
					setActiveAgentSessionId,
					setAgentSessionsOpen: vi.fn(),
					rightPanelRef: createRightPanelRef(),
					defaultSaveToHistory: true,
					defaultShowThinking: 'off',
				})
			);

			let resumed: boolean | undefined;
			await act(async () => {
				resumed = await result.current.handleResumeSession(
					'agent-x',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ targetSessionId: 'target-agent' }
				);
			});

			expect(resumed).toBe(true);
			// Reads against the target's agent + projectRoot, not the active session's.
			expect(window.maestro.agentSessions.read).toHaveBeenCalledWith(
				'codex',
				'/target/project',
				'agent-x',
				{ offset: 0, limit: 500, omitToolUse: true },
				undefined
			);
			expect(setActiveAgentSessionId).toHaveBeenCalledWith('agent-x');
		} finally {
			useSessionStore.setState({ sessions: previousStore.sessions });
		}
	});

	it.each(['same', 'legacy', 'account', 'host', 'host-kind', 'cwd', 'provider'])(
		'resumes the recorded owner and retains scoped tabs for %s ownership',
		async (scope) => {
			const binding = {
				version: 1,
				state: 'bound',
				provider: 'grok',
				nativeSessionId: 'collision',
				accountRef: 'account-a',
				host: { kind: 'ssh', identity: 'endpoint-a' },
				cwd: '/project',
			} satisfies NativeSessionBinding;
			let otherBinding: NativeSessionBinding | undefined = structuredClone(binding);
			if (scope === 'account') otherBinding = { ...binding, accountRef: 'account-b' };
			if (scope === 'host')
				otherBinding = { ...binding, host: { ...binding.host, identity: 'endpoint-b' } };
			if (scope === 'cwd') otherBinding = { ...binding, cwd: '/other-project' };
			if (scope === 'provider') otherBinding = { ...binding, provider: 'codex' };
			if (scope === 'host-kind')
				otherBinding = { ...binding, host: { ...binding.host, kind: 'local' } };
			if (scope === 'legacy') otherBinding = undefined;
			const retained = createMockTab({
				id: 'retained',
				agentSessionId: 'collision',
				logs: [{ id: 'kept', timestamp: 1, source: 'stdout', text: 'Retained conversation' }],
				nativeSessionBinding: otherBinding,
			});
			const owner = createMockSession({
				id: 'owner',
				toolType: 'grok',
				cwd: '/project',
				projectRoot: '/project',
				aiTabs: [retained],
				activeTabId: retained.id,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-a' },
			});
			const visible = createMockSession({ id: 'visible' });
			useSessionStore.setState({ sessions: [visible, owner], activeSessionId: visible.id });
			vi.mocked(window.maestro.agentSessions.read).mockResolvedValue({
				messages: [
					{ type: 'user', content: 'Native conversation', uuid: 'native', timestamp: '2024-01-01' },
				],
				total: 1,
				hasMore: false,
				source: { provider: 'grok', status: 'available' },
				nativeSessionBinding: structuredClone(binding),
			});
			const selectHistory = vi.fn();
			const { result } = renderHook(() =>
				useAgentSessionManagement({
					setSessions: useSessionStore.getState().setSessions,
					setActiveAgentSessionId: selectHistory,
					setAgentSessionsOpen: vi.fn(),
					rightPanelRef: createRightPanelRef(),
					defaultSaveToHistory: true,
					defaultShowThinking: 'off',
				})
			);
			await act(async () => {
				expect(
					await result.current.handleResumeSession(
						'collision',
						retained.logs,
						'Selected',
						false,
						undefined,
						undefined,
						{ targetSessionId: owner.id, nativeSessionBinding: binding }
					)
				).toBe(true);
			});
			expect(window.maestro.agentSessions.read).toHaveBeenCalledWith(
				'grok',
				'/project',
				'collision',
				{
					offset: 0,
					limit: 500,
					omitToolUse: true,
					ownerAgentId: 'owner',
					nativeSessionBinding: binding,
				},
				'remote-a'
			);
			expect(window.maestro.claude.getSessionOrigins).not.toHaveBeenCalled();
			const [untouched, committed] = useSessionStore.getState().sessions;
			expect(untouched).toBe(visible);
			expect(committed.aiTabs).toHaveLength(scope === 'same' ? 1 : 2);
			const focused = committed.aiTabs.find((tab) => tab.id === committed.activeTabId)!;
			expect(focused.nativeSessionBinding).toEqual(binding);
			if (scope === 'same') {
				expect(focused.logs).toBe(retained.logs);
			} else {
				expect(committed.aiTabs[0]).toBe(retained);
				expect(focused.logs[0].text).toBe('Native conversation');
				binding.accountRef = 'mutated-caller';
				expect(focused.nativeSessionBinding).toMatchObject({ accountRef: 'account-a' });
			}
			expect(selectHistory).toHaveBeenCalledWith('collision');
		}
	);
});
