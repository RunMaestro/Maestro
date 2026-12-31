/**
 * Tests for useSessionCrud hook
 *
 * Tests:
 *   - addNewSession (opens new instance modal)
 *   - createNewSession (core session creation with git, SSH, validation)
 *   - deleteSession (opens delete agent modal)
 *   - deleteWorktreeGroup (confirmation + process kill + cleanup)
 *   - startRenamingSession / finishRenamingSession (rename + sync)
 *   - toggleBookmark (bookmark toggle)
 *   - handleDragStart / handleDragOver (drag and drop)
 *   - handleCreateGroupAndMove / handleGroupCreated (group move flow)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useDebouncedPersistence } from '../../../renderer/hooks/utils/useDebouncedPersistence';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import {
	archiveConversation,
	deleteConversationRecord,
	unarchiveConversation,
} from '../../../renderer/services/studioProviderSwitch';

// ============================================================================
// Mocks
// ============================================================================
let web = false;
vi.mock('../../../renderer/utils/runtimeContext', () => ({ isWebDesktop: () => web }));

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		isRepo: vi.fn().mockResolvedValue(false),
		getBranches: vi.fn().mockResolvedValue(['main']),
		getTags: vi.fn().mockResolvedValue([]),
	},
}));

vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual('../../../renderer/stores/notificationStore');
	return { ...actual, notifyToast: vi.fn() };
});

let idCounter = 0;
vi.mock('../../../renderer/utils/ids', () => ({
	generateId: vi.fn(() => `mock-id-${++idCounter}`),
}));

vi.mock('../../../renderer/utils/sessionValidation', () => ({
	validateNewSession: vi.fn(() => ({ valid: true, error: null })),
}));

// The token proxy half of a group seed has its own tests. Here only the call.
vi.mock('../../../renderer/services/groupDefaultsPublish', () => ({
	applySeededTokenProxy: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../renderer/services/agentGateway', () => ({
	applyDefaultAgentTokenProxy: vi.fn().mockResolvedValue(undefined),
}));

// ============================================================================
// Imports (after mocks)
// ============================================================================

import { useSessionCrud } from '../../../renderer/hooks/session/useSessionCrud';
import { applySeededTokenProxy } from '../../../renderer/services/groupDefaultsPublish';
import { applyDefaultAgentTokenProxy } from '../../../renderer/services/agentGateway';
import type { UseSessionCrudDeps } from '../../../renderer/hooks/session/useSessionCrud';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { gitService } from '../../../renderer/services/git';
import { validateNewSession } from '../../../renderer/utils/sessionValidation';
import type { AITab, Session } from '../../../renderer/types';
import { getAgentDefinition } from '../../../shared/maestro-lib/providers/definitions';
import { getAgentCapabilities } from '../../../shared/maestro-lib/providers/capabilities';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { resetStores } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

// ============================================================================
// Helpers
// ============================================================================

const mockMaestro = {
	agents: { get: vi.mocked(window.maestro.agents.get) },
	stats: { recordSessionCreated: vi.mocked(window.maestro.stats.recordSessionCreated) },
	process: { kill: vi.mocked(window.maestro.process.kill) },
	playbooks: { deleteAll: vi.mocked(window.maestro.playbooks.deleteAll) },
	claude: { updateSessionName: vi.mocked(window.maestro.claude.updateSessionName) },
	agentSessions: { setSessionName: vi.mocked(window.maestro.agentSessions.setSessionName) },
};

function createSession(overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id: 'sess-1',
		port: 3001,
		fileTreeAutoRefreshInterval: 180,
		shellCwd: '/test/project',
		aiCommandHistory: [],
		shellCommandHistory: [],
		aiTabs: [createMockAITab({ saveToHistory: false, showThinking: false })],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		autoRunFolderPath: '/test/project/.maestro/playbooks',
		...overrides,
	});
}

function createDeps(overrides: Partial<UseSessionCrudDeps> = {}): UseSessionCrudDeps {
	return {
		flushSessionPersistence: vi.fn(),
		setRemovedWorktreePaths: vi.fn(),
		showConfirmation: vi.fn(),
		inputRef: { current: { focus: vi.fn() } } as any,
		setCreateGroupModalOpen: vi.fn(),
		...overrides,
	};
}

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	idCounter = 0;
	vi.clearAllMocks();
	mockMaestro.agents.get.mockResolvedValue({
		id: 'claude-code',
		name: 'Claude Code',
		command: 'claude',
	} as never);

	// Reset stores
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
	});

	useSettingsStore.setState({
		defaultSaveToHistory: false,
		defaultShowThinking: false,
	} as any);

	useUIStore.setState({
		editingSessionId: null,
		draggingSessionId: null,
		activeFocus: 'main',
	} as any);

	// Reset modal store - close all modals
	useModalStore.getState().closeAll();
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// Tests
// ============================================================================

describe('useSessionCrud', () => {
	// ========================================================================
	// addNewSession
	// ========================================================================
	describe('addNewSession', () => {
		it('opens the streamlined new instance modal directly', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.addNewSession();
			});

			expect(useModalStore.getState().isOpen('newInstance')).toBe(true);
		});
	});

	// ========================================================================
	// createNewSession
	// ========================================================================
	describe('createNewSession', () => {
		it('finishes applying the saved proxy default before activating the new agent', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));
			vi.mocked(applyDefaultAgentTokenProxy).mockImplementationOnce(async (id) => {
				expect(useSessionStore.getState().sessions.some((s) => s.id === id)).toBe(true);
				expect(useSessionStore.getState().activeSessionId).not.toBe(id);
			});
			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Proxy default');
			});
			const id = useSessionStore.getState().sessions[0].id;
			expect(applyDefaultAgentTokenProxy).toHaveBeenCalledWith(id);
			expect(useSessionStore.getState().activeSessionId).toBe(id);
		});
		it('publishes a newly created agent behind an in-flight save while another agent keeps streaming', async () => {
			vi.useFakeTimers();
			web = true;

			const existing = createSession({ id: 'streaming-agent' });
			let hostSessions: Session[] = [existing];
			let releaseWrite!: () => void;
			const pendingWrite = new Promise<void>((resolve) => {
				releaseWrite = resolve;
			});
			const previousApi = window.maestro.sessions;
			window.maestro.sessions = {
				...previousApi,
				setActiveSessionId: vi.fn().mockResolvedValue(undefined),
				setAll: vi.fn(async (sessions: Session[]) => {
					await pendingWrite;
					hostSessions = structuredClone(sessions);
					return true;
				}),
				setMany: vi.fn(async (updates: Session[]) => {
					const merged = new Map(hostSessions.map((session) => [session.id, session]));
					for (const session of updates) merged.set(session.id, structuredClone(session));
					hostSessions = [...merged.values()];
					return true;
				}),
			};
			useSessionStore.setState({ sessions: [existing], sessionsReadOk: true });
			const loaded = { current: true };
			const view = renderHook(() => {
				const persistence = useDebouncedPersistence(loaded);
				const crud = useSessionCrud(createDeps({ flushSessionPersistence: persistence.flushNow }));
				return { ...crud, flush: persistence.flushNow };
			});
			try {
				await act(async () => {
					view.result.current.flush([existing]);
					await view.result.current.createNewSession('omp', '/test/project', 'Remote OMP');
					releaseWrite();
				});
				for (let tick = 0; tick < 10; tick++) {
					await act(async () => {
						await vi.advanceTimersByTimeAsync(500);
						useSessionStore
							.getState()
							.setSessions((sessions) =>
								sessions.map((session) =>
									session.id === existing.id ? { ...session, activeTimeMs: tick + 1 } : session
								)
							);
					});
				}

				expect(hostSessions.map((session) => session.name)).toContain('Remote OMP');
			} finally {
				releaseWrite();
				view.unmount();
				window.maestro.sessions = previousApi;
				web = false;
				vi.useRealTimers();
			}
		});

		it('creates a session with correct properties', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'My Session');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions).toHaveLength(1);
			expect(sessions[0].name).toBe('My Session');
			expect(sessions[0].cwd).toBe('/test/project');
			expect(sessions[0].toolType).toBe('claude-code');
			expect(sessions[0].state).toBe('idle');
			expect(sessions[0].projectRoot).toBe('/test/project');
		});

		it('writes the new agent to disk right away, since its first spawn routes from it', async () => {
			vi.useFakeTimers();
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('codex', '/test/project', 'Codex');
			});
			vi.runAllTimers();
			vi.useRealTimers();

			expect(deps.flushSessionPersistence).toHaveBeenCalled();
		});

		it('sets active session ID to the new session', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'My Session');
			});

			const { activeSessionId, sessions } = useSessionStore.getState();
			expect(activeSessionId).toBe(sessions[0].id);
		});

		it('records session created stats', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'My Session');
			});

			expect(mockMaestro.stats.recordSessionCreated).toHaveBeenCalledWith(
				expect.objectContaining({
					agentType: 'claude-code',
					projectPath: '/test/project',
					isRemote: false,
				})
			);
		});

		it('checks git repo status for local sessions', async () => {
			(gitService.isRepo as any).mockResolvedValueOnce(true);
			(gitService.getBranches as any).mockResolvedValueOnce(['main', 'develop']);
			(gitService.getTags as any).mockResolvedValueOnce(['v1.0']);

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Git Session');
			});

			expect(gitService.isRepo).toHaveBeenCalledWith('/test/project');
			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].isGitRepo).toBe(true);
			expect(sessions[0].gitBranches).toEqual(['main', 'develop']);
			expect(sessions[0].gitTags).toEqual(['v1.0']);
			expect(sessions[0].gitRefsCacheTime).toBeDefined();
		});

		it('skips git check for SSH remote sessions', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Remote Session',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ enabled: true, remoteId: 'remote-1' }
				);
			});

			expect(gitService.isRepo).not.toHaveBeenCalled();
			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].isGitRepo).toBe(false);
			expect(sessions[0].sessionSshRemoteConfig).toEqual({
				enabled: true,
				remoteId: 'remote-1',
			});
		});

		it('marks SSH remote sessions in stats', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Remote Session',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					{ enabled: true, remoteId: 'remote-1' }
				);
			});

			expect(mockMaestro.stats.recordSessionCreated).toHaveBeenCalledWith(
				expect.objectContaining({ isRemote: true })
			);
		});

		it('rejects duplicate sessions via validation', async () => {
			(validateNewSession as any).mockReturnValueOnce({
				valid: false,
				error: 'Duplicate session',
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Duplicate');
			});

			expect(useSessionStore.getState().sessions).toHaveLength(0);
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					title: 'Agent Creation Failed',
				})
			);
		});

		it('handles agent not found', async () => {
			mockMaestro.agents.get.mockResolvedValueOnce(null);
			const consoleError = vi.spyOn(logger, 'error').mockImplementation(() => {});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('unknown-agent', '/test/project', 'Bad Agent');
			});

			expect(useSessionStore.getState().sessions).toHaveLength(0);
			expect(consoleError).toHaveBeenCalledWith('Agent not found: unknown-agent');
			consoleError.mockRestore();
		});

		it('passes custom configuration to session', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Custom Session',
					'Do X first',
					'Init instructions',
					'/custom/path',
					'--flag',
					{ API_KEY: 'secret' },
					'gpt-4',
					8192,
					'/custom/provider',
					undefined,
					'high'
				);
			});

			const session = useSessionStore.getState().sessions[0];
			expect(session.nudgeMessage).toBe('Do X first');
			expect(session.newSessionMessage).toBe('Init instructions');
			expect(session.customPath).toBe('/custom/path');
			expect(session.customArgs).toBe('--flag');
			expect(session.customEnvVars).toEqual({ API_KEY: 'secret' });
			expect(session.customModel).toBe('gpt-4');
			expect(session.customContextWindow).toBe(8192);
			expect(session.customProviderPath).toBe('/custom/provider');
			expect(session.customEffort).toBe('high');
		});

		it('inherits groupId on the new session when provided (issue #827)', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Duplicated Agent',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'group-abc'
				);
			});

			const session = useSessionStore.getState().sessions[0];
			expect(session.groupId).toBe('group-abc');
		});

		it('sets input mode to terminal for terminal agent', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('terminal', '/test/project', 'Terminal Session');
			});

			expect(useSessionStore.getState().sessions[0].inputMode).toBe('terminal');
		});

		it('creates initial AI tab with default settings', async () => {
			useSettingsStore.setState({
				defaultSaveToHistory: true,
				defaultShowThinking: true,
			} as any);

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Session With Defaults'
				);
			});

			const session = useSessionStore.getState().sessions[0];
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].saveToHistory).toBe(true);
			expect(session.aiTabs[0].showThinking).toBe(true);
			expect(session.aiTabs[0].state).toBe('idle');
		});

		it('sets autoRunFolderPath correctly', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Auto Run Session');
			});

			expect(useSessionStore.getState().sessions[0].autoRunFolderPath).toBe(
				'/test/project/.maestro/playbooks'
			);
		});

		it('focuses input after session creation', async () => {
			vi.useFakeTimers();
			const focusMock = vi.fn();
			const deps = createDeps({
				inputRef: { current: { focus: focusMock } } as any,
			});
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Focus Test');
			});

			act(() => {
				vi.advanceTimersByTime(100);
			});

			expect(focusMock).toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('sets active focus to main', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession('claude-code', '/test/project', 'Focus Session');
			});

			expect(useUIStore.getState().activeFocus).toBe('main');
		});

		it('creates unified tab order with only the initial AI tab (no default terminal tab)', async () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				await result.current.createNewSession(
					'claude-code',
					'/test/project',
					'Unified Tab Session'
				);
			});

			const session = useSessionStore.getState().sessions[0];
			// New sessions start with only an AI tab - terminal tabs are created on demand
			expect(session.unifiedTabOrder).toHaveLength(1);
			const aiRef = session.unifiedTabOrder.find((r) => r.type === 'ai');
			const termRef = session.unifiedTabOrder.find((r) => r.type === 'terminal');
			expect(aiRef).toBeDefined();
			expect(aiRef!.id).toBe(session.activeTabId);
			expect(termRef).toBeUndefined();
			expect(session.terminalTabs).toHaveLength(0);
		});

		// An explicit choice is stored as given. An unset choice stays unset (= the default).
		it.each([
			['app-server', 'app-server'],
			['exec', 'exec'],
			[undefined, undefined],
		] as const)('stores codexTransport %s as %s', async (chosen, stored) => {
			mockMaestro.agents.get.mockResolvedValueOnce({
				id: 'codex',
				name: 'Codex',
				command: 'codex',
			});
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			// codexTransport is the 22nd positional argument; everything between
			// the name and it is left at its default.
			const args: unknown[] = ['codex', '/test/project', 'Codex Session'];
			args[21] = chosen;
			const create = result.current.createNewSession as (...a: unknown[]) => Promise<void>;
			await act(async () => {
				await create(...args);
			});
			const sessions = useSessionStore.getState().sessions;
			expect(sessions).toHaveLength(1);
			expect(sessions[0].codexTransport).toBe(stored);
		});
		describe('Grok creation consumer', () => {
			// permissionMode is the last (28th) positional argument, after the
			// gateway, Run on, peer grants, group seed and harness control mode.
			const PERMISSION_MODE_ARG = 27;
			beforeEach(() => {
				resetStores(useSessionStore, useSettingsStore, useUIStore);
				vi.useFakeTimers();
			});

			afterEach(() => {
				vi.clearAllTimers();
				vi.useRealTimers();
				resetStores(useSessionStore, useSettingsStore, useUIStore);
			});

			it.each<{
				account: string;
				env: Session['customEnvVars'];
				model: string | undefined;
				effort: string | undefined;
				storedEffort: string | undefined;
				remote: boolean;
			}>([
				{
					account: 'a',
					env: { GROK_HOME: '/synthetic/account-a', GROK_AUTH_PATH: '' },
					model: 'grok-4.5',
					effort: 'high',
					storedEffort: 'high',
					remote: false,
				},
				{
					account: 'b',
					env: { GROK_HOME: '/synthetic/account-b', GROK_AUTH_PATH: '' },
					model: 'grok-composer-2.5-fast',
					effort: ' low ',
					storedEffort: 'low',
					remote: true,
				},
				{
					account: 'inherited',
					env: undefined,
					model: undefined,
					effort: undefined,
					storedEffort: undefined,
					remote: false,
				},
				{
					account: 'empty',
					env: {},
					model: undefined,
					effort: '   ',
					storedEffort: undefined,
					remote: true,
				},
			])(
				'creates account $account with the selected configuration and ordinary tab defaults',
				async ({ account, env, model, effort, storedEffort, remote }) => {
					mockMaestro.agents.get.mockResolvedValueOnce({
						...getAgentDefinition('grok'),
						capabilities: getAgentCapabilities('grok'),
					});
					useSettingsStore.setState({ defaultSaveToHistory: true, defaultShowThinking: 'on' });
					const cwd = remote ? '/remote/project' : '/test/project';
					const ssh = remote
						? { enabled: true, remoteId: 'remote-1', workingDirOverride: '/remote/selected' }
						: undefined;
					const before = structuredClone({ env, ssh });
					const deps = createDeps();
					const { result } = renderHook(() => useSessionCrud(deps));
					await act(async () => {
						await result.current.createNewSession(
							'grok',
							cwd,
							`Grok ${account}`,
							'Project guidance',
							'Start here',
							'/synthetic/Grok CLI/grok',
							'--max-turns 2',
							env,
							model,
							undefined,
							undefined,
							ssh,
							effort
						);
						vi.runAllTimers();
					});

					const { sessions, activeSessionId } = useSessionStore.getState();
					expect(sessions).toHaveLength(1);
					const created = sessions[0];
					expect(mockMaestro.agents.get).toHaveBeenCalledExactlyOnceWith('grok');
					expect(created).toMatchObject({
						toolType: 'grok',
						cwd,
						fullPath: cwd,
						projectRoot: cwd,
						shellCwd: cwd,
						customPath: '/synthetic/Grok CLI/grok',
						customArgs: '--max-turns 2',
						nudgeMessage: 'Project guidance',
						newSessionMessage: 'Start here',
						state: 'idle',
						aiPid: 0,
						aiLogs: [],
						executionQueue: [],
					});
					expect(created.customEnvVars).toEqual(env);
					expect(created.customModel).toBe(model);
					expect(created.customEffort).toBe(storedEffort);
					expect(created.sessionSshRemoteConfig).toEqual(ssh);
					expect(created.sshRemoteId).toBeUndefined();
					expect(created.agentSessionId).toBeUndefined();
					expect(created.aiTabs).toHaveLength(1);
					const tab = created.aiTabs[0];
					expect(tab).toMatchObject({
						agentSessionId: null,
						state: 'idle',
						logs: [],
						inputValue: '',
						stagedImages: [],
						saveToHistory: true,
						showThinking: 'on',
					});
					expect(tab.nativeSessionBinding).toBeUndefined();
					expect(tab.providerSessions).toBeUndefined();
					expect(tab.permissionMode).toBeUndefined();
					expect(tab.readOnlyMode).toBeUndefined();
					expect(resolveTabPermissionMode(tab)).toBe('full');
					expect(tab.id).not.toBe(created.id);
					expect(activeSessionId).toBe(created.id);
					expect(created.activeTabId).toBe(tab.id);
					expect(created.unifiedTabOrder).toEqual([{ type: 'ai', id: tab.id }]);
					expect(validateNewSession).toHaveBeenCalledExactlyOnceWith(
						`Grok ${account}`,
						cwd,
						'grok',
						[],
						remote ? 'remote-1' : null
					);
					if (remote) expect(gitService.isRepo).not.toHaveBeenCalled();
					else expect(gitService.isRepo).toHaveBeenCalledExactlyOnceWith(cwd);
					expect(mockMaestro.stats.recordSessionCreated).toHaveBeenCalledExactlyOnceWith(
						expect.objectContaining({
							sessionId: created.id,
							agentType: 'grok',
							projectPath: cwd,
							isRemote: remote,
						})
					);
					expect(deps.flushSessionPersistence).toHaveBeenCalled();
					expect(notifyToast).not.toHaveBeenCalled();
					expect({ env, ssh }).toEqual(before);
				}
			);

			it.each<{
				account: string;
				env: Session['customEnvVars'];
				explicit: boolean;
				selection: Partial<AITab>;
				permission: 'full' | 'readonly';
				remote: boolean;
			}>([
				{
					account: 'a',
					env: { GROK_HOME: '/synthetic/account-a' },
					explicit: false,
					selection: { readOnlyMode: true },
					permission: 'readonly',
					remote: false,
				},
				{
					account: 'b',
					env: { GROK_HOME: '/synthetic/account-b' },
					explicit: true,
					selection: { permissionMode: 'full', readOnlyMode: true },
					permission: 'full',
					remote: true,
				},
				{
					account: 'empty',
					env: {},
					explicit: false,
					selection: { permissionMode: 'readonly', readOnlyMode: false },
					permission: 'readonly',
					remote: true,
				},
				{
					account: 'inherited',
					env: undefined,
					explicit: true,
					selection: { readOnlyMode: false },
					permission: 'full',
					remote: false,
				},
			])(
				'duplicates account $account with $permission permissions and fresh conversation identity',
				async ({ account, env, explicit, selection, permission, remote }) => {
					mockMaestro.agents.get.mockResolvedValueOnce({
						...getAgentDefinition('grok'),
						capabilities: getAgentCapabilities('grok'),
					});
					const source = createSession({
						id: `source-${account}`,
						toolType: 'grok',
						agentSessionId: 'same-native-id',
						customPath: '/synthetic/Grok CLI/grok',
						customArgs: '--max-turns 2',
						customEnvVars: env,
						customModel: explicit ? 'grok-4.5' : undefined,
						customEffort: explicit ? 'high' : undefined,
						cwd: remote ? '/remote/project' : '/test/project',
						sessionSshRemoteConfig: remote
							? { enabled: true, remoteId: 'remote-1', workingDirOverride: '/remote/selected' }
							: undefined,
					});
					source.aiTabs[0] = {
						...source.aiTabs[0],
						...selection,
						agentSessionId: 'same-native-id',
						nativeSessionBinding: { version: 1, state: 'unknown', reason: 'legacy' },
						providerSessions: { codex: { agentSessionId: 'parked-native' } },
						logs: [{ id: 'source-log', timestamp: 1, source: 'user', text: 'Source only' }],
						inputValue: 'Unsent source draft',
						stagedImages: ['source-image'],
					};
					const other = createSession({
						id: 'other-account',
						toolType: 'grok',
						agentSessionId: 'same-native-id',
						customEnvVars: {
							GROK_HOME: account === 'a' ? '/synthetic/account-b' : '/synthetic/account-a',
						},
					});
					const before = structuredClone([source, other]);
					useSessionStore.setState({ sessions: [source, other], activeSessionId: source.id });
					const deps = createDeps();
					const { result } = renderHook(() => useSessionCrud(deps));
					// The dialog suite proves the handoff; exercise its actual consumer here.
					const args: Parameters<typeof result.current.createNewSession> = [
						'grok',
						source.cwd,
						'Grok copy',
						undefined,
						undefined,
						source.customPath,
						source.customArgs,
						source.customEnvVars,
						source.customModel,
						undefined,
						undefined,
						source.sessionSshRemoteConfig,
						source.customEffort,
					];
					args[PERMISSION_MODE_ARG] = resolveTabPermissionMode(source.aiTabs[0]);
					await act(async () => {
						await result.current.createNewSession(...args);
						vi.runAllTimers();
					});

					const { sessions, activeSessionId } = useSessionStore.getState();
					expect(sessions).toHaveLength(3);
					expect(sessions.slice(0, 2)).toEqual(before);
					expect([source, other]).toEqual(before);
					const child = sessions[2];
					expect(child).toMatchObject({
						toolType: 'grok',
						cwd: source.cwd,
						state: 'idle',
						aiPid: 0,
						aiLogs: [],
						executionQueue: [],
					});
					expect(child.customPath).toBe(source.customPath);
					expect(child.customArgs).toBe(source.customArgs);
					expect(child.customEnvVars).toEqual(env);
					expect(child.customModel).toBe(source.customModel);
					expect(child.customEffort).toBe(source.customEffort);
					expect(child.sessionSshRemoteConfig).toEqual(source.sessionSshRemoteConfig);
					expect(child.agentSessionId).toBeUndefined();
					expect([source.id, other.id]).not.toContain(child.id);
					expect(child.aiTabs).toHaveLength(1);
					const tab = child.aiTabs[0];
					expect(tab).toMatchObject({
						permissionMode: permission,
						readOnlyMode: permission === 'readonly',
						agentSessionId: null,
						state: 'idle',
						logs: [],
						inputValue: '',
						stagedImages: [],
					});
					expect(tab.nativeSessionBinding).toBeUndefined();
					expect(tab.providerSessions).toBeUndefined();
					expect(tab.usageStats).toBeUndefined();
					expect([source.activeTabId, other.activeTabId, child.id]).not.toContain(tab.id);
					expect(child.activeTabId).toBe(tab.id);
					expect(child.unifiedTabOrder).toEqual([{ type: 'ai', id: tab.id }]);
					expect(activeSessionId).toBe(child.id);
					expect(deps.flushSessionPersistence).toHaveBeenCalled();
					expect(notifyToast).not.toHaveBeenCalled();
				}
			);

			it.each([
				{
					mode: 'standard' as const,
					readOnly: true,
					capabilities: {
						...getAgentCapabilities('grok'),
						supportsStandardPermissionMode: false,
					},
					label: 'Standard',
				},
				{
					mode: 'readonly' as const,
					readOnly: false,
					capabilities: { ...getAgentCapabilities('grok'), supportsReadOnlyMode: false },
					label: 'Read-Only',
				},
				{ mode: undefined, readOnly: true, capabilities: undefined, label: 'Read-Only' },
			])(
				'refuses unsupported $mode / legacy read-only $readOnly without creating a full-access agent',
				async ({ mode, readOnly, capabilities, label }) => {
					mockMaestro.agents.get.mockResolvedValueOnce({
						...getAgentDefinition('grok'),
						capabilities,
					});
					const source = createSession({ toolType: 'grok', agentSessionId: 'original-native' });
					source.aiTabs[0] = { ...source.aiTabs[0], permissionMode: mode, readOnlyMode: readOnly };
					const before = structuredClone(source);
					useSessionStore.setState({ sessions: [source], activeSessionId: source.id });
					useUIStore.setState({ activeFocus: 'sidebar' });
					const deps = createDeps();
					const { result } = renderHook(() => useSessionCrud(deps));
					const args: Parameters<typeof result.current.createNewSession> = [
						'grok',
						source.cwd,
						'Refused copy',
					];
					args[PERMISSION_MODE_ARG] = resolveTabPermissionMode(source.aiTabs[0]);
					await act(async () => {
						await result.current.createNewSession(...args);
						vi.runAllTimers();
					});

					expect(useSessionStore.getState().sessions).toEqual([before]);
					expect(source).toEqual(before);
					expect(useSessionStore.getState().activeSessionId).toBe(source.id);
					expect(useUIStore.getState().activeFocus).toBe('sidebar');
					expect(mockMaestro.agents.get).toHaveBeenCalledExactlyOnceWith('grok');
					expect(notifyToast).toHaveBeenCalledExactlyOnceWith({
						type: 'error',
						title: 'Agent Creation Failed',
						message: `Grok CLI does not support ${label} permissions in Maestro. Choose a supported permission mode before creating this agent.`,
					});
					expect(validateNewSession).not.toHaveBeenCalled();
					expect(gitService.isRepo).not.toHaveBeenCalled();
					expect(gitService.getBranches).not.toHaveBeenCalled();
					expect(gitService.getTags).not.toHaveBeenCalled();
					expect(mockMaestro.stats.recordSessionCreated).not.toHaveBeenCalled();
					expect(deps.flushSessionPersistence).not.toHaveBeenCalled();
					expect(deps.inputRef.current?.focus).not.toHaveBeenCalled();
					expect(idCounter).toBe(0);
				}
			);

			it('accepts a Standard Grok agent now that the ACP route is declared', async () => {
				mockMaestro.agents.get.mockResolvedValueOnce({
					...getAgentDefinition('grok'),
					capabilities: getAgentCapabilities('grok'),
				});
				const { result } = renderHook(() => useSessionCrud(createDeps()));
				const args: Parameters<typeof result.current.createNewSession> = [
					'grok',
					'/test/project',
					'Standard Grok',
				];
				args[PERMISSION_MODE_ARG] = 'standard';
				await act(async () => {
					await result.current.createNewSession(...args);
					vi.runAllTimers();
				});
				expect(notifyToast).not.toHaveBeenCalled();
				expect(useSessionStore.getState().sessions).toHaveLength(1);
				expect(useSessionStore.getState().sessions[0].toolType).toBe('grok');
				expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
					permissionMode: 'standard',
					readOnlyMode: false,
				});
			});

			it('retains Standard permissions for a capable comparator', async () => {
				mockMaestro.agents.get.mockResolvedValueOnce({
					...getAgentDefinition('claude-code'),
					capabilities: getAgentCapabilities('claude-code'),
				});
				const { result } = renderHook(() => useSessionCrud(createDeps()));
				const args: Parameters<typeof result.current.createNewSession> = [
					'claude-code',
					'/test/project',
					'Standard Claude',
				];
				args[PERMISSION_MODE_ARG] = 'standard';
				await act(async () => {
					await result.current.createNewSession(...args);
					vi.runAllTimers();
				});
				expect(useSessionStore.getState().sessions).toHaveLength(1);
				expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
					permissionMode: 'standard',
					readOnlyMode: false,
					agentSessionId: null,
				});
				expect(notifyToast).not.toHaveBeenCalled();
			});
		});

		// The New Agent Models tab's gateway. The token proxy mode is not set at
		// create, so a gateway that is the proxy's reads as passthrough.
		it.each([
			['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
			['', undefined],
			[undefined, undefined],
		] as const)('stores gatewayUrl %s as %s', async (chosen, stored) => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			// gatewayUrl is the 23rd positional argument.
			const args: unknown[] = ['claude-code', '/test/project', 'Gateway Session'];
			args[22] = chosen;
			const create = result.current.createNewSession as (...a: unknown[]) => Promise<void>;
			await act(async () => {
				await create(...args);
			});

			const session = useSessionStore.getState().sessions[0];
			expect(session.gatewayUrl).toBe(stored);
			expect(session.tokenProxyMode).toBeUndefined();
		});

		// The New Agent Models tab's model source. Absent means the provider's
		// own model, which is how every agent created before it reads.
		it.each([
			[{ type: 'source', endpointId: 'ep-ollama', model: 'qwen3:latest', contextTokens: 40960 }],
			[undefined],
		] as const)('stores runOn %j as chosen', async (chosen) => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			// runOn is the 24th positional argument.
			const args: unknown[] = ['claude-code', '/test/project', 'Run On Session'];
			args[23] = chosen;
			const create = result.current.createNewSession as (...a: unknown[]) => Promise<void>;
			await act(async () => {
				await create(...args);
			});

			expect(useSessionStore.getState().sessions[0].runOn).toEqual(chosen);
		});

		// The New Agent Peers tab's grants: the explicit rows, the group grant and
		// the worktree grant, in one argument.
		describe('Peer grants', () => {
			const createWith = async (peerGrants: unknown) => {
				const deps = createDeps();
				const { result } = renderHook(() => useSessionCrud(deps));

				// peerGrants is the 25th positional argument.
				const args: unknown[] = ['claude-code', '/test/project', 'Peer Session'];
				args[24] = peerGrants;
				const create = result.current.createNewSession as (...a: unknown[]) => Promise<void>;
				await act(async () => {
					await create(...args);
				});
				return useSessionStore.getState().sessions[0];
			};

			it('stores the rows and both grants on the created agent', async () => {
				const peerAgents = [
					{ sessionId: 'agent-a', read: true, write: false, description: 'Owns the docs' },
					// Neither bit lit: an exclusion, which must be stored as it is.
					{ sessionId: 'agent-b', read: false, write: false },
				];
				const session = await createWith({
					peerAgents,
					peerDescription: 'Builds labs',
					groupPeerAccess: { read: true, write: false },
					worktreePeerAccess: { read: true, write: true },
				});

				expect(session.peerAgents).toEqual(peerAgents);
				expect(session.peerDescription).toBe('Builds labs');
				expect(session.groupPeerAccess).toEqual({ read: true, write: false });
				expect(session.worktreePeerAccess).toEqual({ read: true, write: true });
			});

			it('stores only the sources that are on', async () => {
				const session = await createWith({
					peerAgents: undefined,
					groupPeerAccess: { read: true, write: false },
					worktreePeerAccess: undefined,
				});

				expect(session.peerAgents).toBeUndefined();
				expect(session.groupPeerAccess).toEqual({ read: true, write: false });
				expect(session.worktreePeerAccess).toBeUndefined();
			});

			// Every caller that predates the Peers tab passes 24 arguments.
			it('creates an agent with no peers when the argument is absent', async () => {
				const session = await createWith(undefined);

				expect(session.peerAgents).toBeUndefined();
				expect(session.groupPeerAccess).toBeUndefined();
				expect(session.worktreePeerAccess).toBeUndefined();
			});
		});
	});

	// ========================================================================
	// createNewSession: the group defaults the New Agent form has no control for
	// ========================================================================
	describe('createNewSession with group seed extras', () => {
		const createWith = async (seedExtras: unknown) => {
			vi.mocked(applySeededTokenProxy).mockClear();
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			// seedExtras is the 26th positional argument.
			const args: unknown[] = ['claude-code', '/test/project', 'Seeded Session'];
			args[25] = seedExtras;
			const create = result.current.createNewSession as (...a: unknown[]) => Promise<void>;
			await act(async () => {
				await create(...args);
			});
			return useSessionStore.getState().sessions[0];
		};

		it('stamps the tiers, the switched-off variables and the System One opt-out', async () => {
			const tierTargets = { low: { type: 'provider-model', model: 'haiku' } };
			const session = await createWith({
				tierTargets,
				customEnvVarsDisabled: { DEBUG: '1' },
				systemOneOptOut: true,
			});

			expect(session.tierTargets).toEqual(tierTargets);
			expect(session.customEnvVarsDisabled).toEqual({ DEBUG: '1' });
			expect(session.systemOneOptOut).toBe(true);
			// No proxy mode in the seed: the proxy writers are not called.
			expect(applySeededTokenProxy).not.toHaveBeenCalled();
		});

		it('hands the token proxy mode to its writer and never stamps it', async () => {
			const seedExtras = {
				tokenProxyMode: 'compress',
				backgroundRequests: {
					target: { type: 'source', endpointId: 'ep-cloud', model: 'qwen3-coder' },
				},
			};
			const session = await createWith(seedExtras);

			// The mode alone does nothing on a record: the writer sets the gateway.
			expect(session.tokenProxyMode).toBeUndefined();
			expect(session.backgroundRequests).toBeUndefined();
			expect(applySeededTokenProxy).toHaveBeenCalledWith(session.id, seedExtras);
			expect(applyDefaultAgentTokenProxy).not.toHaveBeenCalled();
		});

		// Every caller but a group-seeded form passes 25 arguments.
		it('creates a plain agent when the argument is absent', async () => {
			const session = await createWith(undefined);

			expect(session.tierTargets).toBeUndefined();
			expect(session.customEnvVarsDisabled).toBeUndefined();
			expect(session.systemOneOptOut).toBeUndefined();
			expect(applySeededTokenProxy).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// deleteSession
	// ========================================================================
	describe('deleteSession', () => {
		it('opens delete agent modal with session data', () => {
			const session = createSession({ id: 'sess-del' });
			useSessionStore.setState({ sessions: [session] });

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteSession('sess-del');
			});

			expect(useModalStore.getState().isOpen('deleteAgent')).toBe(true);
			const data = useModalStore.getState().getData('deleteAgent');
			expect(data?.session?.id).toBe('sess-del');
		});

		it('explains how to remove a station instead of opening the agent removal dialog', () => {
			const session = createSession({
				id: 'station-row',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'remote-1' },
			});
			useSessionStore.setState({ sessions: [session] });
			const { result } = renderHook(() => useSessionCrud(createDeps()));

			act(() => result.current.deleteSession(session.id));

			expect(useModalStore.getState().isOpen('deleteAgent')).toBe(false);
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ message: expect.stringContaining('Unlink Station') })
			);
		});

		it('does nothing when session not found', () => {
			useSessionStore.setState({ sessions: [] });

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteSession('nonexistent');
			});

			expect(useModalStore.getState().isOpen('deleteAgent')).toBe(false);
		});

		it('archives an active Studio thread instead of opening the delete agent modal', async () => {
			const thread = createSession({
				id: 'thread-1',
				name: 'Software Folder Sizes 2',
				sessionKind: 'conversation',
			});
			const agent = createSession({ id: 'agent-1', name: 'Main Agent' });
			useSessionStore.setState({ sessions: [thread, agent], activeSessionId: 'thread-1' });

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				result.current.deleteSession('thread-1');
				await Promise.resolve();
			});

			expect(useModalStore.getState().isOpen('deleteAgent')).toBe(false);
			expect(deps.showConfirmation).not.toHaveBeenCalled();
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'thread-1');
			expect(typeof updated?.archivedAt).toBe('number');
			expect(useSessionStore.getState().activeSessionId).toBe('agent-1');
		});

		it('uses thread-only confirmation (never deleteAgent modal) when deleting an archived thread', async () => {
			const archived = createSession({
				id: 'thread-arch',
				name: 'Old Thread',
				sessionKind: 'conversation',
				archivedAt: 1000,
			});
			useSessionStore.setState({ sessions: [archived], activeSessionId: 'thread-arch' });

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteSession('thread-arch');
			});

			expect(useModalStore.getState().isOpen('deleteAgent')).toBe(false);
			expect(deps.showConfirmation).toHaveBeenCalledTimes(1);
			const [message, onConfirm] = (deps.showConfirmation as ReturnType<typeof vi.fn>).mock
				.calls[0];
			expect(message).toContain('Permanently delete archived thread "Old Thread"');
			expect(message).toContain('will not be touched');

			await act(async () => {
				onConfirm();
				await Promise.resolve();
			});
			expect(useSessionStore.getState().sessions).toHaveLength(0);
		});

		it('blocks archiving a Studio thread that has worktree children and pauses queued work on archive', async () => {
			const parentThread = createSession({
				id: 'thread-parent',
				name: 'Parent Thread',
				sessionKind: 'conversation',
			});
			const childWorktree = createSession({
				id: 'wt-child',
				name: 'Child Worktree',
				parentSessionId: 'thread-parent',
			});
			const queuedThread = createSession({
				id: 'thread-queued',
				name: 'Queued Thread',
				sessionKind: 'conversation',
				executionQueue: [
					{
						id: 'q1',
						type: 'message',
						text: 'pending',
						timestamp: 1,
						tabId: 'tab-1',
					} as any,
				],
			});
			useSessionStore.setState({
				sessions: [parentThread, childWorktree, queuedThread],
				activeSessionId: 'thread-queued',
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			await act(async () => {
				result.current.deleteSession('thread-parent');
				await Promise.resolve();
			});
			expect(
				useSessionStore.getState().sessions.find((s) => s.id === 'thread-parent')?.archivedAt
			).toBeUndefined();

			await act(async () => {
				result.current.deleteSession('thread-queued');
				await Promise.resolve();
			});
			const archivedQueued = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'thread-queued');
			expect(typeof archivedQueued?.archivedAt).toBe('number');
			expect(archivedQueued?.executionQueue[0]?.paused).toBe(true);
		});

		it('rolls back and reports failure when archive, restore, or permanent delete cannot persist to disk', async () => {
			registerSessionPersistenceFlush(async () => false);
			try {
				const active = createSession({
					id: 'thread-fail-save',
					name: 'Unsaved Thread',
					sessionKind: 'conversation',
					bookmarked: true,
				});
				const agent = createSession({ id: 'agent-stay', name: 'Stay Agent' });
				useSessionStore.setState({
					sessions: [active, agent],
					activeSessionId: 'thread-fail-save',
				});

				const archiveResult = await archiveConversation('thread-fail-save', { silent: true });
				expect(archiveResult.archived).toBe(false);
				expect(
					useSessionStore.getState().sessions.find((s) => s.id === 'thread-fail-save')?.archivedAt
				).toBeUndefined();
				expect(
					useSessionStore.getState().sessions.find((s) => s.id === 'thread-fail-save')?.bookmarked
				).toBe(true);
				expect(useSessionStore.getState().activeSessionId).toBe('thread-fail-save');

				const archived = createSession({
					id: 'thread-fail-restore',
					name: 'Archived Thread',
					sessionKind: 'conversation',
					archivedAt: 12345,
				});
				useSessionStore.setState({
					sessions: [archived, agent],
					activeSessionId: 'agent-stay',
				});

				expect(await unarchiveConversation('thread-fail-restore', { silent: true })).toBe(false);
				expect(
					useSessionStore.getState().sessions.find((s) => s.id === 'thread-fail-restore')
						?.archivedAt
				).toBe(12345);
				expect(useSessionStore.getState().activeSessionId).toBe('agent-stay');

				expect(await deleteConversationRecord('thread-fail-restore')).toBe(false);
				expect(
					useSessionStore.getState().sessions.find((s) => s.id === 'thread-fail-restore')
				).toBeDefined();

				// If new work starts while restore is awaiting a failing save, the failed
				// rollback must NOT re-archive the running thread.
				let releaseFlush!: (ok: boolean) => void;
				registerSessionPersistenceFlush(
					() => new Promise<boolean>((resolve) => (releaseFlush = resolve))
				);
				const pendingRestore = unarchiveConversation('thread-fail-restore', { silent: true });
				useSessionStore
					.getState()
					.setSessions((prev) =>
						prev.map((s) => (s.id === 'thread-fail-restore' ? { ...s, state: 'busy' } : s))
					);
				releaseFlush(false);
				expect(await pendingRestore).toBe(false);
				const afterRace = useSessionStore
					.getState()
					.sessions.find((s) => s.id === 'thread-fail-restore');
				expect(afterRace?.state).toBe('busy');
				expect(afterRace?.archivedAt).toBeUndefined();
			} finally {
				registerSessionPersistenceFlush(null);
			}
		});
	});

	// ========================================================================
	// deleteWorktreeGroup
	// ========================================================================
	describe('deleteWorktreeGroup', () => {
		it('does nothing when group not found', () => {
			useSessionStore.setState({ groups: [] });
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('nonexistent');
			});

			expect(deps.showConfirmation).not.toHaveBeenCalled();
		});

		it('shows confirmation with correct message', () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'My Group' }],
				sessions: [
					createSession({ id: 's1', groupId: 'grp-1' }),
					createSession({ id: 's2', groupId: 'grp-1' }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			expect(deps.showConfirmation).toHaveBeenCalledWith(
				expect.stringContaining('My Group'),
				expect.any(Function)
			);
			expect(deps.showConfirmation).toHaveBeenCalledWith(
				expect.stringContaining('2 agents'),
				expect.any(Function)
			);
		});

		it('uses singular agent for single session', () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Solo Group' }],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const msg = (deps.showConfirmation as any).mock.calls[0][0];
			expect(msg).toContain('1 agent ');
			expect(msg).not.toContain('1 agents');
		});

		it('kills AI and terminal processes on confirm', async () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Kill Group' }],
				sessions: [
					createSession({ id: 's1', groupId: 'grp-1' }),
					createSession({ id: 's2', groupId: 'grp-1' }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			// Execute the confirmation callback
			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(mockMaestro.process.kill).toHaveBeenCalledWith('s1-ai');
			expect(mockMaestro.process.kill).toHaveBeenCalledWith('s1-terminal');
			expect(mockMaestro.process.kill).toHaveBeenCalledWith('s2-ai');
			expect(mockMaestro.process.kill).toHaveBeenCalledWith('s2-terminal');
		});

		it('deletes playbooks for each session on confirm', async () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'PB Group' }],
				sessions: [
					createSession({ id: 's1', groupId: 'grp-1' }),
					createSession({ id: 's2', groupId: 'grp-1' }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(mockMaestro.playbooks.deleteAll).toHaveBeenCalledWith('s1');
			expect(mockMaestro.playbooks.deleteAll).toHaveBeenCalledWith('s2');
		});

		it('removes sessions from store on confirm', async () => {
			const otherSession = createSession({ id: 'other', name: 'Other' });
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Del Group' }],
				sessions: [
					createSession({ id: 's1', groupId: 'grp-1' }),
					createSession({ id: 's2', groupId: 'grp-1' }),
					otherSession,
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions).toHaveLength(1);
			expect(sessions[0].id).toBe('other');
		});

		it('removes group from store on confirm', async () => {
			useSessionStore.setState({
				groups: [
					{ id: 'grp-1', name: 'Del Group' },
					{ id: 'grp-2', name: 'Keep Group' },
				],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			const groups = useSessionStore.getState().groups;
			expect(groups).toHaveLength(1);
			expect(groups[0].id).toBe('grp-2');
		});

		it('promotes child groups without deleting their sessions', async () => {
			const childSession = createSession({ id: 'child-session', groupId: 'child' });
			useSessionStore.setState({
				groups: [
					{ id: 'parent', name: 'Parent' },
					{ id: 'child', name: 'Child', parentGroupId: 'parent' },
				],
				sessions: [createSession({ id: 'parent-session', groupId: 'parent' }), childSession],
			});

			let onConfirm: () => void = () => {};
			const deps = createDeps({
				showConfirmation: (_message, callback) => {
					onConfirm = callback;
				},
			});
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('parent');
			});
			await act(async () => {
				await onConfirm();
			});

			const groups = useSessionStore.getState().groups;
			expect(groups).toEqual([expect.objectContaining({ id: 'child' })]);
			expect(groups[0].parentGroupId).toBeUndefined();
			expect(useSessionStore.getState().sessions).toEqual([childSession]);
		});

		it('flushes session persistence on confirm', async () => {
			vi.useFakeTimers();
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Flush Group' }],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			act(() => {
				vi.advanceTimersByTime(10);
			});

			expect(deps.flushSessionPersistence).toHaveBeenCalled();
			vi.useRealTimers();
		});

		it('switches to first remaining session when active session deleted', async () => {
			const remaining = createSession({ id: 'remaining', name: 'Remaining' });
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Switch Group' }],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' }), remaining],
				activeSessionId: 's1',
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(useSessionStore.getState().activeSessionId).toBe('remaining');
		});

		it('sets empty active session when no sessions remain', async () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Empty Group' }],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' })],
				activeSessionId: 's1',
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(useSessionStore.getState().activeSessionId).toBe('');
		});

		it('shows success toast on confirm', async () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Toast Group' }],
				sessions: [
					createSession({ id: 's1', groupId: 'grp-1' }),
					createSession({ id: 's2', groupId: 'grp-1' }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'success',
					title: 'Group Removed',
					message: expect.stringContaining('Toast Group'),
				})
			);
		});

		it('tracks removed worktree paths', async () => {
			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'WT Group' }],
				sessions: [
					createSession({
						id: 's1',
						groupId: 'grp-1',
						worktreeParentPath: '/parent',
						cwd: '/parent/wt1',
					}),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			expect(deps.setRemovedWorktreePaths).toHaveBeenCalled();
		});

		it('continues even if process kill fails', async () => {
			mockMaestro.process.kill.mockRejectedValueOnce(new Error('kill failed'));
			const consoleError = vi.spyOn(logger, 'error').mockImplementation(() => {});

			useSessionStore.setState({
				groups: [{ id: 'grp-1', name: 'Error Group' }],
				sessions: [createSession({ id: 's1', groupId: 'grp-1' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.deleteWorktreeGroup('grp-1');
			});

			const onConfirm = (deps.showConfirmation as any).mock.calls[0][1];
			await act(async () => {
				await onConfirm();
			});

			// Should still remove sessions despite kill failure
			expect(useSessionStore.getState().sessions).toHaveLength(0);
			consoleError.mockRestore();
		});
	});

	// ========================================================================
	// startRenamingSession / finishRenamingSession
	// ========================================================================
	describe('startRenamingSession', () => {
		it('sets editing session ID in UI store', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.startRenamingSession('bookmark-sess-1');
			});

			expect(useUIStore.getState().editingSessionId).toBe('bookmark-sess-1');
		});
	});

	describe('finishRenamingSession', () => {
		it.each([false, true])(
			'pairs the tab fallback with its native owner (pending %s)',
			(pending) => {
				const session = createSession({
					id: 'sess-1',
					toolType: 'claude-code',
					agentSessionId: undefined,
					projectRoot: '/my/project',
					activeTabId: 'foreign',
					aiTabs: [
						{
							...createSession().aiTabs[0],
							id: 'foreign',
							tabProvider: pending ? 'claude-code' : 'codex',
							agentSessionId: pending ? null : 'native-codex',
							...(pending
								? {
										pendingTranslation: 'codex' as const,
										providerSessions: { codex: { agentSessionId: 'native-codex' } },
									}
								: {}),
						},
					],
				});
				useSessionStore.setState({ sessions: [session] });
				const { result } = renderHook(() => useSessionCrud(createDeps()));
				act(() => result.current.finishRenamingSession(session.id, 'Owned name'));
				expect(mockMaestro.agentSessions.setSessionName).toHaveBeenCalledWith(
					'codex',
					'/my/project',
					'native-codex',
					'Owned name'
				);
				expect(mockMaestro.claude.updateSessionName).not.toHaveBeenCalled();
			}
		);

		it('renames the session in store', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', name: 'Old Name' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'New Name');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].name).toBe('New Name');
		});

		it('clears editing session ID after rename', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1' })],
			});
			useUIStore.setState({ editingSessionId: 'sess-1' } as any);

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'New Name');
			});

			expect(useUIStore.getState().editingSessionId).toBeNull();
		});

		it('syncs name to Claude session storage for claude-code agent', () => {
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						toolType: 'claude-code' as any,
						agentSessionId: 'agent-sess-123',
						projectRoot: '/my/project',
					}),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'Synced Name');
			});

			expect(mockMaestro.claude.updateSessionName).toHaveBeenCalledWith(
				'/my/project',
				'agent-sess-123',
				'Synced Name'
			);
		});

		it('syncs name to agent session storage for non-claude agents', () => {
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						toolType: 'codex' as any,
						agentSessionId: 'codex-sess-456',
						projectRoot: '/my/project',
					}),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'Codex Name');
			});

			expect(mockMaestro.agentSessions.setSessionName).toHaveBeenCalledWith(
				'codex',
				'/my/project',
				'codex-sess-456',
				'Codex Name'
			);
		});

		it('does not sync if session has no agentSessionId', () => {
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						agentSessionId: null as any,
					}),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'No Sync');
			});

			expect(mockMaestro.claude.updateSessionName).not.toHaveBeenCalled();
			expect(mockMaestro.agentSessions.setSessionName).not.toHaveBeenCalled();
		});

		it('does not sync if session has no projectRoot', () => {
			useSessionStore.setState({
				sessions: [
					createSession({
						id: 'sess-1',
						agentSessionId: 'agent-123',
						projectRoot: undefined as any,
					}),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-1', 'No Root');
			});

			expect(mockMaestro.claude.updateSessionName).not.toHaveBeenCalled();
		});

		it('does not affect other sessions when renaming', () => {
			useSessionStore.setState({
				sessions: [
					createSession({ id: 'sess-1', name: 'Keep Me' }),
					createSession({ id: 'sess-2', name: 'Rename Me' }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.finishRenamingSession('sess-2', 'Renamed');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].name).toBe('Keep Me');
			expect(sessions[1].name).toBe('Renamed');
		});
	});

	// ========================================================================
	// toggleBookmark
	// ========================================================================
	describe('toggleBookmark', () => {
		it('toggles bookmark on for a session', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', bookmarked: false })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.toggleBookmark('sess-1');
			});

			expect(useSessionStore.getState().sessions[0].bookmarked).toBe(true);
		});

		it('toggles bookmark off for a session', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1', bookmarked: true })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.toggleBookmark('sess-1');
			});

			expect(useSessionStore.getState().sessions[0].bookmarked).toBe(false);
		});

		it('only toggles the specified session', () => {
			useSessionStore.setState({
				sessions: [
					createSession({ id: 'sess-1', bookmarked: true }),
					createSession({ id: 'sess-2', bookmarked: false }),
				],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.toggleBookmark('sess-2');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].bookmarked).toBe(true); // unchanged
			expect(sessions[1].bookmarked).toBe(true); // toggled
		});
	});

	// ========================================================================
	// handleDragStart / handleDragOver
	// ========================================================================
	describe('handleDragStart', () => {
		it('sets dragging session ID in UI store', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleDragStart('sess-drag');
			});

			expect(useUIStore.getState().draggingSessionId).toBe('sess-drag');
		});
	});

	describe('handleDragOver', () => {
		it('prevents default event behavior', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			const mockEvent = { preventDefault: vi.fn() } as any;

			act(() => {
				result.current.handleDragOver(mockEvent);
			});

			expect(mockEvent.preventDefault).toHaveBeenCalled();
		});
	});

	// ========================================================================
	// handleCreateGroupAndMove / handleGroupCreated
	// ========================================================================
	describe('handleCreateGroupAndMove', () => {
		it('opens create group modal', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleCreateGroupAndMove('sess-move');
			});

			expect(deps.setCreateGroupModalOpen).toHaveBeenCalledWith(true);
		});

		it('stores pending move session ID', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleCreateGroupAndMove('sess-move');
			});

			expect(result.current.pendingMoveToGroupSessionId).toBe('sess-move');
		});

		it('clears a pending move when group creation is cancelled', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleCreateGroupAndMove('sess-move');
			});
			act(() => {
				result.current.clearPendingMoveToGroup();
			});

			expect(result.current.pendingMoveToGroupSessionId).toBeNull();
		});
	});

	describe('handleGroupCreated', () => {
		it('moves pending session to the new group', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-move' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			// First, set the pending move
			act(() => {
				result.current.handleCreateGroupAndMove('sess-move');
			});

			// Then, complete the group creation
			act(() => {
				result.current.handleGroupCreated('new-group-id');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].groupId).toBe('new-group-id');
		});

		it('clears pending move session ID after move', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-move' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleCreateGroupAndMove('sess-move');
			});

			act(() => {
				result.current.handleGroupCreated('new-group-id');
			});

			expect(result.current.pendingMoveToGroupSessionId).toBeNull();
		});

		it('does nothing when no pending session ID', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleGroupCreated('new-group-id');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].groupId).toBeUndefined();
		});

		it('does not affect other sessions during move', () => {
			useSessionStore.setState({
				sessions: [createSession({ id: 'sess-1' }), createSession({ id: 'sess-2' })],
			});

			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			act(() => {
				result.current.handleCreateGroupAndMove('sess-1');
			});

			act(() => {
				result.current.handleGroupCreated('grp-new');
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions[0].groupId).toBe('grp-new');
			expect(sessions[1].groupId).toBeUndefined();
		});
	});

	// ========================================================================
	// pendingMoveToGroupSessionId
	// ========================================================================
	describe('pendingMoveToGroupSessionId', () => {
		it('starts as null', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			expect(result.current.pendingMoveToGroupSessionId).toBeNull();
		});
	});

	// ========================================================================
	// Return type completeness
	// ========================================================================
	describe('return type', () => {
		it('returns all expected functions and state', () => {
			const deps = createDeps();
			const { result } = renderHook(() => useSessionCrud(deps));

			expect(typeof result.current.addNewSession).toBe('function');
			expect(typeof result.current.createNewSession).toBe('function');
			expect(typeof result.current.deleteSession).toBe('function');
			expect(typeof result.current.deleteWorktreeGroup).toBe('function');
			expect(typeof result.current.startRenamingSession).toBe('function');
			expect(typeof result.current.finishRenamingSession).toBe('function');
			expect(typeof result.current.toggleBookmark).toBe('function');
			expect(typeof result.current.handleDragStart).toBe('function');
			expect(typeof result.current.handleDragOver).toBe('function');
			expect(typeof result.current.handleCreateGroupAndMove).toBe('function');
			expect(typeof result.current.handleGroupCreated).toBe('function');
			expect(result.current).toHaveProperty('pendingMoveToGroupSessionId');
		});
	});
});
