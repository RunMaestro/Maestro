/**
 * Antigravity skill discovery in useWizardHandlers.
 *
 * These cases were part of the broad useWizardHandlers suite, which the test
 * cleanup in #2272 removed. They live on here because they are the only guard
 * for the rules #2250's review rounds settled on:
 *
 * - agy reports no skills in its turns, so the stored list is asked for again
 *   each time the agent is selected, and replaced whole.
 * - A list belongs to where it was found: the machine (this one, or the SSH
 *   remote), the folder, and the vars the lookup ran under (the agent's own,
 *   else the provider's, plus the global shell vars, which agy gets on this
 *   machine and on a remote alike). When any of those change the list is
 *   dropped, even if the new lookup fails, because its prompts point at files
 *   in the old machine, folder or account.
 * - A failed lookup under the same origin keeps the list.
 * - With SSH on but no remote picked, nothing is asked and no list is kept:
 *   asking would run agy on this machine, which is the wrong place.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

import { useWizardHandlers } from '../../../renderer/hooks/wizard/useWizardHandlers';
import type { UseWizardHandlersDeps } from '../../../renderer/hooks/wizard/useWizardHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import type { Session, AITab } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';
import { createMockMaestro } from '../../setup-maestro-mock';
import { getAgentCommands } from '../../../renderer/utils/agentCommands';
import { getActiveTab } from '../../../renderer/utils/tabHelpers';

/** The list the active tab can use: a list found under another scope is never offered. */
function scopedCommands() {
	const session = useSessionStore.getState().sessions[0];
	return getAgentCommands(session, getActiveTab(session)) ?? [];
}

const createMockTab = (overrides: Partial<AITab> = {}): AITab =>
	createMockAITab({
		agentSessionId: 'agent-session-1',
		name: 'Tab 1',
		createdAt: Date.now() - 60000,
		saveToHistory: true,
		showThinking: 'off',
		...overrides,
	});

// Every agent here works in /projects/test with one AI tab, so the hook has a
// project root to discover in and a tab to target.
const createMockSession = (overrides: Partial<Session> = {}): Session =>
	baseCreateMockSession({
		name: 'Test Agent',
		cwd: '/projects/test',
		fullPath: '/projects/test',
		projectRoot: '/projects/test',
		aiTabs: [createMockTab()],
		activeTabId: 'tab-1',
		unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		...overrides,
	});

// Discovery reads none of these; the hook only needs them to exist. No wizard
// is active, so the wizard effects stay idle.
const createMockDeps = (): UseWizardHandlersDeps => ({
	inlineWizardContext: {
		isWizardActive: false,
		isInitializing: false,
		isWaiting: false,
		wizardMode: 'new',
		wizardGoal: null,
		confidence: 0,
		ready: false,
		readyToGenerate: false,
		conversationHistory: [],
		isGeneratingDocs: false,
		generatedDocuments: [],
		existingDocuments: [],
		error: null,
		streamingContent: '',
		generationProgress: null,
		wizardTabId: null,
		agentSessionId: null,
		state: {} as any,
		getStateForTab: vi.fn(() => undefined),
		isWizardActiveForTab: vi.fn(() => false),
		selectWizardTab: vi.fn(),
		wizardActiveTabs: new Map(),
		startWizard: vi.fn(),
		endWizard: vi.fn().mockResolvedValue(null),
		sendMessage: vi.fn().mockResolvedValue(undefined),
		setConfidence: vi.fn(),
		setMode: vi.fn(),
		setGoal: vi.fn(),
		setGeneratingDocs: vi.fn(),
		setGeneratedDocuments: vi.fn(),
		setExistingDocuments: vi.fn(),
		setError: vi.fn(),
		clearError: vi.fn(),
		retryLastMessage: vi.fn().mockResolvedValue(undefined),
		addAssistantMessage: vi.fn(),
		clearConversation: vi.fn(),
		reset: vi.fn(),
		generateDocuments: vi.fn().mockResolvedValue(undefined),
	} as any,
	wizardContext: {
		state: { isOpen: false, selectedAgent: 'claude-code', isComplete: false } as any,
		completeWizard: vi.fn().mockResolvedValue(undefined),
		clearResumeState: vi.fn().mockResolvedValue(undefined),
	},
	spawnBackgroundSynopsis: vi.fn().mockResolvedValue({ success: true, response: '' }),
	addHistoryEntry: vi.fn(),
	startBatchRun: vi.fn(),
	handleAutoRunRefreshRef: { current: vi.fn() },
	setInputValueRef: { current: vi.fn() },
	inputRef: { current: null },
});

// A fresh bridge per test, so one test's lookup results never reach the next.
// The shared mock has no slash command bridges; discovery needs these four.
const installMaestroMock = () => {
	const base = createMockMaestro();
	(window as any).maestro = {
		...base,
		agents: {
			...base.agents,
			discoverSlashCommands: vi.fn().mockResolvedValue([]),
			// Provider-level env vars: none unless a test sets them.
			getCustomEnvVars: vi.fn().mockResolvedValue(null),
		},
		claude: {
			...base.claude,
			getCommands: vi.fn().mockResolvedValue([]),
			getSkills: vi.fn().mockResolvedValue([]),
		},
	};
};

describe('useWizardHandlers: Antigravity skill discovery', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Global shell vars are part of a list's origin, so no test may inherit
		// another's settings.
		resetStores(useSessionStore, useSettingsStore, useUIStore, useModalStore);
		installMaestroMock();
	});

	afterEach(() => {
		cleanup();
	});

	it('discovers skills for antigravity sessions and keeps their expansion', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

		const prompt = '/release-notes $ARGUMENTS\n\nUse the skill at "/p/SKILL.md".';
		(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
			{ name: 'release-notes', description: 'Draft release notes', prompt },
		]);

		const deps = createMockDeps();
		renderHook(() => useWizardHandlers(deps));

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect((window as any).maestro.claude.getCommands).not.toHaveBeenCalled();
		expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
			'antigravity',
			'/projects/test',
			undefined,
			undefined
		);
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([
			{ command: '/release-notes', description: 'Draft release notes', prompt },
		]);
	});

	// No turn reports agy's skills, so a stored list would never learn about a
	// skill added later: it is asked for again on selection and replaced whole.
	it('replaces a stored antigravity skill list on selection', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: [{ command: '/removed-skill', description: 'Deleted since' }],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([
			{ name: 'added-skill', description: 'Added since', prompt: '/added-skill $ARGUMENTS' },
		]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledOnce();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([
			{ command: '/added-skill', description: 'Added since', prompt: '/added-skill $ARGUMENTS' },
		]);
	});

	it("asks for antigravity skills with the agent's own vars", async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			customEnvVars: { GEMINI_CLI_HOME: '/alt' },
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue([]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
			'antigravity',
			session.cwd,
			undefined,
			undefined,
			{ GEMINI_CLI_HOME: '/alt' }
		);
	});

	// SSH is on but no remote is picked: asking would run agy on this machine.
	it('never asks this machine for the skills of an agent whose remote is not picked', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			sessionSshRemoteConfig: { enabled: true, remoteId: null },
			agentCommands: [{ command: '/old-skill', description: 'Found elsewhere' }],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		expect((window as any).maestro.agents.discoverSlashCommands).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});

	it('drops skills found here once SSH is turned on, before a remote is picked', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([{ name: 'local-skill', prompt: '/local-skill $ARGUMENTS' }]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

		discover.mockClear();
		await act(async () => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({
					...s,
					sessionSshRemoteConfig: { enabled: true, remoteId: null },
				})),
			}));
		});

		expect(discover).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});

	it('drops skills found under other global shell vars, even if agy now gives none', async () => {
		useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([{ name: 'a-skill', prompt: '/a-skill $ARGUMENTS' }]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

		discover.mockClear().mockResolvedValue(null);
		await act(async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-b' } });
		});

		expect(discover).toHaveBeenCalledOnce();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});

	it('drops skills found in another folder, even if agy there gives none', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([{ name: 'old-skill', prompt: '/old-skill $ARGUMENTS' }]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

		// Its prompt points at the old project's SKILL.md, so the move drops it.
		discover.mockClear().mockResolvedValue(null);
		await act(async () => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({ ...s, cwd: '/projects/other' })),
			}));
		});

		expect(discover).toHaveBeenCalledWith('antigravity', '/projects/other', undefined, undefined);
		expect(scopedCommands()).toEqual([]);
	});

	it('drops skills found on a remote under other global shell vars, even if the remote cannot be asked', async () => {
		useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
		const session = createMockSession({
			toolType: 'antigravity' as any,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([{ name: 'a-skill', prompt: '/a-skill $ARGUMENTS' }]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

		// agy on the remote gets the global shell vars too, so other vars can be another account.
		discover.mockClear().mockRejectedValue(new Error('remote unreachable'));
		await act(async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-b' } });
		});

		expect(discover).toHaveBeenCalledOnce();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});

	it('drops a restored list once the global shell vars change, even if every lookup fails', async () => {
		useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
		const restored = [{ command: '/a-skill', description: 'Account A skill' }];
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: restored,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue(null);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		// A failed probe keeps the restored list.
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual(restored);

		discover.mockClear();
		await act(async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-b' } });
		});

		expect(discover).toHaveBeenCalledOnce();
		expect(scopedCommands()).toEqual([]);
	});

	// The agent has no vars of its own, so discovery runs with the provider's.
	it('drops a restored list once the provider-level vars change, even if every lookup fails', async () => {
		const agents = (window as any).maestro.agents;
		agents.getCustomEnvVars.mockResolvedValue({ GEMINI_CLI_HOME: '/account-a' });
		const restored = [{ command: '/a-skill', description: 'Account A skill' }];
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: restored,
		});
		const other = createMockSession({ id: 'session-2', toolType: 'terminal' as any });
		useSessionStore.setState({ sessions: [session, other], activeSessionId: 'session-1' });
		agents.discoverSlashCommands.mockResolvedValue(null);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(agents.getCustomEnvVars).toHaveBeenCalledWith('antigravity');
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual(restored);

		// The provider's vars change while another agent is selected; then come back.
		agents.getCustomEnvVars.mockResolvedValue({ GEMINI_CLI_HOME: '/account-b' });
		agents.discoverSlashCommands.mockClear();
		await act(async () => useSessionStore.setState({ activeSessionId: 'session-2' }));
		await act(async () => useSessionStore.setState({ activeSessionId: 'session-1' }));

		expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();
		expect(scopedCommands()).toEqual([]);
	});

	it('waits for the provider-level vars before asking, and skips the read when the agent has its own', async () => {
		const agents = (window as any).maestro.agents;
		let finishRead!: (env: Record<string, string> | null) => void;
		agents.getCustomEnvVars.mockReturnValue(new Promise((resolve) => (finishRead = resolve)));
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		agents.discoverSlashCommands.mockResolvedValue([]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(agents.discoverSlashCommands).not.toHaveBeenCalled();

		await act(async () => finishRead({ GEMINI_CLI_HOME: '/account-a' }));
		expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();

		agents.getCustomEnvVars.mockClear();
		agents.discoverSlashCommands.mockClear();
		await act(async () =>
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({
					...s,
					customEnvVars: { GEMINI_CLI_HOME: '/own' },
				})),
			}))
		);
		expect(agents.getCustomEnvVars).not.toHaveBeenCalled();
		expect(agents.discoverSlashCommands).toHaveBeenCalledOnce();
	});

	it('keeps its list when a lookup under the same vars fails', async () => {
		useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([{ name: 'a-skill', prompt: '/a-skill $ARGUMENTS' }]);

		const { rerender } = renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		discover.mockClear().mockResolvedValue(null);
		await act(async () => {
			useSettingsStore.setState({ shellEnvVars: { GEMINI_CLI_HOME: '/account-a' } });
			rerender();
		});

		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);
	});

	it('clears the list of an agent with no remote picked without waiting for the provider vars', async () => {
		const agents = (window as any).maestro.agents;
		agents.getCustomEnvVars.mockReturnValue(new Promise(() => {}));
		const session = createMockSession({
			toolType: 'antigravity' as any,
			sessionSshRemoteConfig: { enabled: true, remoteId: null },
			agentCommands: [{ command: '/old-skill', description: 'Found elsewhere' }],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		expect(agents.discoverSlashCommands).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});

	it('ignores a lookup on this machine that finishes after SSH is turned on', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		let finishLocal!: (skills: unknown) => void;
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockReturnValue(new Promise((resolve) => (finishLocal = resolve)));

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(discover).toHaveBeenCalledOnce();

		await act(async () => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({
					...s,
					sessionSshRemoteConfig: { enabled: true, remoteId: null },
				})),
			}));
		});
		await act(async () => {
			finishLocal([{ name: 'local-skill', prompt: '/local-skill $ARGUMENTS' }]);
		});

		expect(discover).toHaveBeenCalledOnce();
		expect(useSessionStore.getState().sessions[0].agentCommands ?? []).toEqual([]);
	});

	it('drops skills found on a remote once the agent is back here, even if agy here gives none', async () => {
		const remoteSkill = {
			name: 'deploy',
			description: 'Remote skill',
			prompt: '/deploy $ARGUMENTS\n\nUse the skill at "/srv/SKILL.md".',
		};
		const session = createMockSession({
			toolType: 'antigravity' as any,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			agentCommands: undefined,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		const discover = (window as any).maestro.agents.discoverSlashCommands;
		discover.mockResolvedValue([remoteSkill]);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});
		expect(useSessionStore.getState().sessions[0].agentCommands).toHaveLength(1);

		discover.mockClear().mockResolvedValue(null);
		await act(async () => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) => ({
					...s,
					sessionSshRemoteConfig: { enabled: false, remoteId: null },
				})),
			}));
		});

		expect(discover).toHaveBeenCalledWith('antigravity', session.cwd, undefined, undefined);
		expect(scopedCommands()).toEqual([]);
	});

	it('drops antigravity skills found on this machine once the agent runs on a remote', async () => {
		const session = createMockSession({
			toolType: 'antigravity' as any,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			agentCommands: [{ command: '/local-skill', description: 'Local skill' }],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
		(window as any).maestro.agents.discoverSlashCommands.mockResolvedValue(null);

		renderHook(() => useWizardHandlers(createMockDeps()));
		await act(async () => {});

		expect((window as any).maestro.agents.discoverSlashCommands).toHaveBeenCalledWith(
			'antigravity',
			session.cwd,
			undefined,
			'remote-1'
		);
		expect(useSessionStore.getState().sessions[0].agentCommands).toEqual([]);
	});
});
