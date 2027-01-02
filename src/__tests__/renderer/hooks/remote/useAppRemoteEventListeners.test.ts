// @vitest-environment jsdom
/**
 * Consolidated tests for useAppRemoteEventListeners mocked-store branches:
 * - Auto Run launch (maestro:configureAutoRun)
 * - Browser & terminal tabs (maestro:openBrowserTab / closeBrowserTab / openTerminalTab)
 * - Session & worktree creation (maestro:remoteCreateSession / createWorktreeSession)
 * - Groups (maestro:remoteCreateGroup / remoteUpdateGroup / remoteMoveSessionToGroup)
 * - Session config allowlist (maestro:remoteUpdateSessionConfig)
 * - Session CWD relocation (maestro:remoteUpdateSessionCwd)
 * - create-agent routing and group defaults (gateway, model source, group seeding)
 */
import { waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach, type Mock } from 'vitest';
import { createMockSession, pairedStationFields } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { Group } from '../../../../shared/types';
import type { Session } from '../../../../renderer/types';
import {
	applySessionUpdate as applyUpdate,
	dispatchRemoteEvent,
	flushRemoteEvents as flush,
	mountRemoteEventListeners,
} from './remoteEventListenersHarness';

const storeState: { groups: Group[]; groupPersistenceBaseline: Group[]; groupsLoaded: boolean } = {
	groups: [],
	groupPersistenceBaseline: [],
	groupsLoaded: true,
};
let activeSetSessions: Mock | null = null;
let activeSessionsRef: { current: Session[] } | null = null;
let mockGeneratedId = 'new-tab-id';
let mockSelectSessionByIdImpl: (id: string) => (state: any) => any = (id) => (state) =>
	state?.sessions?.find((s: { id: string }) => s.id === id);

const { setTabThinkingMode, selectTabProvider } = vi.hoisted(() => ({
	setTabThinkingMode: vi.fn(),
	selectTabProvider: vi.fn(),
}));

vi.mock('../../../../renderer/services/providerTranslation', () => ({
	continueWithoutTranslation: vi.fn(),
	requestProviderTranslation: vi.fn(),
}));
vi.mock('../../../../renderer/stores/sessionStore', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../renderer/stores/sessionStore')>();
	return {
		useSessionStore: Object.assign(vi.fn(), {
			getState: vi.fn(() => storeState),
			setState: (next: Partial<typeof storeState>) => Object.assign(storeState, next),
		}),
		selectSessionById: vi.fn((id: string) => mockSelectSessionByIdImpl(id)),
		mapSessionTab: actual.mapSessionTab,
		updateSessionWith: (sessionId: string, updater: (session: Session) => Session) => {
			const mapUpdater = (prev: Session[]) =>
				prev.map((s) => (s.id === sessionId ? updater(s) : s));
			activeSetSessions?.(mapUpdater);
			if (activeSessionsRef) {
				activeSessionsRef.current = mapUpdater(activeSessionsRef.current);
			}
		},
	};
});
vi.mock('../../../../renderer/stores/tabStore', () => ({
	useTabStore: {
		getState: vi.fn(() => ({ setTabSettings: selectTabProvider })),
	},
}));
vi.mock('../../../../renderer/services/tabThinkingMode', () => ({
	setTabThinkingMode: (...args: unknown[]) => setTabThinkingMode(...args),
}));
vi.mock('../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: Object.assign(vi.fn(), { getState: vi.fn(() => ({})) }),
}));
vi.mock('../../../../renderer/hooks/batch/batchUtils', () => ({
	DEFAULT_BATCH_PROMPT: 'default prompt',
}));
vi.mock('../../../../renderer/services/agentGateway', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/services/agentGateway')>()),
	applyDefaultAgentTokenProxy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../renderer/services/git', () => ({
	gitService: { isRepo: vi.fn(async () => false) },
}));
vi.mock('../../../../renderer/utils/worktreeSpawn', () => ({
	spawnWorktreeAgentAndDispatch: vi.fn(),
}));
vi.mock('../../../../renderer/services/autoRunDispatchTarget', () => ({
	resolveAutoRunDispatchTarget: vi.fn(),
}));
vi.mock('../../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));
vi.mock('../../../../renderer/services/terminalSpawn', () => ({ spawnPtyForTab: vi.fn() }));
vi.mock('../../../../renderer/components/TerminalView', () => ({
	createTabPidChangeHandler: () => vi.fn(),
	createTabStateChangeHandler: () => vi.fn(),
}));
vi.mock('../../../../renderer/utils/browserTabPersistence', () => ({
	getBrowserTabPartition: () => 'persist:test',
}));
vi.mock('../../../../renderer/utils/ids', () => ({ generateId: () => mockGeneratedId }));
vi.mock('../../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
	captureMessage: vi.fn(),
}));

import {
	continueWithoutTranslation,
	requestProviderTranslation,
} from '../../../../renderer/services/providerTranslation';
import { selectSessionById, useSessionStore } from '../../../../renderer/stores/sessionStore';
import { spawnPtyForTab } from '../../../../renderer/services/terminalSpawn';
import { notifyToast } from '../../../../renderer/stores/notificationStore';
import { getRetryEntry, useRetryStore } from '../../../../renderer/stores/retryStore';
import { resolveAutoRunDispatchTarget } from '../../../../renderer/services/autoRunDispatchTarget';
import { spawnWorktreeAgentAndDispatch } from '../../../../renderer/utils/worktreeSpawn';
import { registerSessionPersistenceFlush } from '../../../../renderer/services/sessionPersistenceFlush';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useTabStore } from '../../../../renderer/stores/tabStore';
import { applyDefaultAgentTokenProxy } from '../../../../renderer/services/agentGateway';

beforeEach(() => {
	vi.clearAllMocks();
	activeSetSessions = null;
	activeSessionsRef = null;
	mockGeneratedId = 'new-tab-id';
	storeState.groups = [];
	storeState.groupPersistenceBaseline = [];
	storeState.groupsLoaded = true;
	mockSelectSessionByIdImpl = (id) => (state) =>
		state?.sessions?.find((s: { id: string }) => s.id === id);
	vi.mocked(selectSessionById).mockImplementation((id: string) => mockSelectSessionByIdImpl(id));
	vi.mocked(useSessionStore.getState).mockImplementation(() => storeState as any);
});

describe('useAppRemoteEventListeners - Auto Run launch', () => {
	const ack = vi.fn();
	const SESSION_ID = 'agent-1';
	const FOLDER = '/repo/.maestro/playbooks';
	const makeSession = (): Session =>
		createMockSession({ id: SESSION_ID, name: 'Worker', autoRunFolderPath: FOLDER }) as Session;
	const setup = (startBatchRun: ReturnType<typeof vi.fn>, sessions: Session[] = [makeSession()]) =>
		mountRemoteEventListeners(sessions, { startBatchRun });
	const launch = (config: Record<string, unknown> = {}) =>
		dispatchRemoteEvent('maestro:configureAutoRun', {
			sessionId: SESSION_ID,
			config: { documents: [{ filename: `${FOLDER}/ship-it.md` }], launch: true, ...config },
			responseChannel: 'ch',
		});

	beforeEach(() => {
		mockGeneratedId = 'doc-id';
		vi.mocked(selectSessionById).mockImplementation(() => () => undefined);
		vi.mocked(resolveAutoRunDispatchTarget).mockResolvedValue({ ok: true, sessionId: SESSION_ID });
		(window as any).maestro = {
			process: { sendRemoteConfigureAutoRunResponse: ack },
			logger: { log: vi.fn() },
		};
	});

	describe('maestro:configureAutoRun launch', () => {
		it('starts the run in the launching agent when no worktree is named', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch();
			await flush();

			expect(ack).toHaveBeenCalledWith('ch', { success: true });
			const [targetId, config, folder] = startBatchRun.mock.calls[0] as unknown as [
				string,
				Record<string, unknown>,
				string,
			];
			expect(targetId).toBe(SESSION_ID);
			expect(folder).toBe(FOLDER);
			expect(config.documents).toEqual([
				{ id: 'doc-id', filename: 'ship-it', resetOnCompletion: false, isDuplicate: false },
			]);
			expect(config.worktreeTarget).toBeUndefined();
		});

		it('hands the run the Cue run that launched it, whichever agent it executes in', async () => {
			vi.mocked(resolveAutoRunDispatchTarget).mockResolvedValue({
				ok: true,
				sessionId: 'wt-child',
			});
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({
				cueRunId: 'cue-run-7',
				worktreeTarget: {
					mode: 'create-new',
					newBranchName: 'nightly',
					createPROnCompletion: false,
				},
			});
			await flush();

			expect(startBatchRun.mock.calls[0]).toEqual([
				'wt-child',
				expect.objectContaining({ cueRunId: 'cue-run-7' }),
				FOLDER,
			]);
		});

		it('leaves a launch that Cue did not make without one', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({ cueRunId: 42 });
			await flush();

			const config = (startBatchRun.mock.calls[0] as unknown as [string, object])[1];
			expect(config).not.toHaveProperty('cueRunId');
		});

		// A scheduled run names its target the way the Auto Run window does, in any
		// of the three modes, and it is handed to the resolver as it arrived.
		it('runs in the agent the worktree target resolves to', async () => {
			vi.mocked(resolveAutoRunDispatchTarget).mockResolvedValue({
				ok: true,
				sessionId: 'wt-child',
			});
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);
			const worktreeTarget = {
				mode: 'existing-open',
				sessionId: 'wt-child',
				createPROnCompletion: false,
			};

			launch({ worktreeTarget });
			await flush();

			const resolved = vi.mocked(resolveAutoRunDispatchTarget).mock.calls[0];
			expect(resolved[0]).toMatchObject({ id: SESSION_ID });
			expect(resolved[1].worktreeTarget).toEqual(worktreeTarget);
			// The documents still come from the launching agent's folder.
			expect(startBatchRun.mock.calls[0]).toEqual([
				'wt-child',
				expect.objectContaining({ worktreeTarget }),
				FOLDER,
			]);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('fails the launch, and starts nothing, when the worktree target cannot be resolved', async () => {
			vi.mocked(resolveAutoRunDispatchTarget).mockResolvedValue({
				ok: false,
				reason: 'target-missing',
				message: 'worktree agent wt-child no longer exists',
			});
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({
				worktreeTarget: {
					mode: 'existing-open',
					sessionId: 'wt-child',
					createPROnCompletion: false,
				},
			});
			await flush();

			expect(startBatchRun).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'worktree agent wt-child no longer exists',
			});
		});

		// The CLI and the web client send the older `worktree` block, which only
		// ever meant "create a new one".
		it('reads the older worktree block as a new worktree', async () => {
			setup(vi.fn(() => Promise.resolve()));

			launch({
				worktree: {
					enabled: true,
					branchName: 'nightly',
					baseBranch: 'rc',
					prTargetBranch: 'main',
					createPROnCompletion: true,
				},
			});
			await flush();

			expect(vi.mocked(resolveAutoRunDispatchTarget).mock.calls[0][1].worktreeTarget).toEqual({
				mode: 'create-new',
				newBranchName: 'nightly',
				baseBranch: 'rc',
				createPROnCompletion: true,
			});
		});

		it('sets the worktree up quietly for a launch in the background', async () => {
			setup(vi.fn(() => Promise.resolve()));

			launch({ background: true, worktree: { enabled: true, branchName: 'nightly' } });
			await flush();

			expect(vi.mocked(resolveAutoRunDispatchTarget).mock.calls[0][1].worktreeTarget).toMatchObject(
				{ quiet: true }
			);
		});

		it('falls back to the PR target, then to main, for the older block base branch', async () => {
			setup(vi.fn(() => Promise.resolve()));

			launch({ worktree: { enabled: true, branchName: 'a', prTargetBranch: 'release' } });
			launch({ worktree: { enabled: true, branchName: 'b' } });
			await flush();

			const bases = vi
				.mocked(resolveAutoRunDispatchTarget)
				.mock.calls.map((call) => call[1].worktreeTarget?.baseBranch);
			expect(bases).toEqual(['release', 'main']);
		});

		it('carries the run options a scheduled run was configured with', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({
				prompt: 'Work the list',
				loopEnabled: true,
				maxLoops: 3,
				model: 'opus',
				effort: 'high',
				taskSelectionMode: 'document',
				ignoreModelHints: true,
				autoResumeOnError: false,
				autoResumeAfterMin: 12,
				maxAutoResumes: 2,
			});
			await flush();

			expect((startBatchRun.mock.calls[0] as unknown[])[1]).toMatchObject({
				prompt: 'Work the list',
				loopEnabled: true,
				maxLoops: 3,
				model: 'opus',
				effort: 'high',
				taskSelectionMode: 'document',
				ignoreModelHints: true,
				autoResumeOnError: false,
				autoResumeAfterMin: 12,
				maxAutoResumes: 2,
			});
		});

		// Absent means the documented default everywhere else, so nothing is
		// written for an option the caller did not choose.
		it('leaves unset options off the run config', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch();
			await flush();

			const config = (startBatchRun.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
			expect(config.prompt).toBe('default prompt');
			for (const key of [
				'model',
				'effort',
				'taskSelectionMode',
				'ignoreModelHints',
				'autoResumeOnError',
				'autoResumeAfterMin',
				'maxAutoResumes',
			]) {
				expect(config).not.toHaveProperty(key);
			}
		});
	});

	// The CLI's `auto-run` and a Cue `autorun` subscription send absolute `.md`
	// paths. Every runner reads `${folder}/${filename}.md`, so a saved playbook
	// that kept the absolute paths could never run.
	describe('maestro:configureAutoRun document names', () => {
		const create = vi.fn();

		beforeEach(() => {
			create.mockResolvedValue({ success: true, playbook: { id: 'pb-1' } });
			(window as any).maestro.playbooks = { create };
		});

		it('saves a playbook with folder-relative names without .md', async () => {
			setup(vi.fn(() => Promise.resolve()));

			launch({
				launch: undefined,
				saveAsPlaybook: 'Nightly',
				documents: [
					{ filename: `${FOLDER}/batch/DOC-01.md` },
					{ filename: `${FOLDER}/batch/DOC-02.md`, resetOnCompletion: true },
				],
			});
			await flush();

			expect(create).toHaveBeenCalledWith(SESSION_ID, {
				name: 'Nightly',
				documents: [
					{ filename: 'batch/DOC-01', resetOnCompletion: false },
					{ filename: 'batch/DOC-02', resetOnCompletion: true },
				],
				loopEnabled: false,
				maxLoops: undefined,
				prompt: '',
			});
			expect(ack).toHaveBeenCalledWith('ch', {
				success: true,
				playbookId: 'pb-1',
				error: undefined,
			});
		});

		it('refuses to save a playbook naming a document outside the Auto Run folder', async () => {
			setup(vi.fn(() => Promise.resolve()));

			launch({
				launch: undefined,
				saveAsPlaybook: 'Nightly',
				documents: [{ filename: `${FOLDER}/ok.md` }, { filename: '/elsewhere/stray.md' }],
			});
			await flush();

			expect(create).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: `Document is outside the Auto Run folder (${FOLDER}): /elsewhere/stray.md`,
			});
		});

		it('refuses to launch a document outside the Auto Run folder instead of running its basename', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({ documents: [{ filename: '/elsewhere/ship-it.md' }] });
			await flush();

			expect(startBatchRun).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: `Document is outside the Auto Run folder (${FOLDER}): /elsewhere/ship-it.md`,
			});
		});

		it('keeps subfolders when launching', async () => {
			const startBatchRun = vi.fn(() => Promise.resolve());
			setup(startBatchRun);

			launch({ documents: [{ filename: `${FOLDER}/phase/one.md` }] });
			await flush();

			expect(((startBatchRun.mock.calls[0] as unknown[])[1] as any).documents[0].filename).toBe(
				'phase/one'
			);
		});
	});
});

describe('useAppRemoteEventListeners - Browser and terminal tabs', () => {
	const openAck = vi.fn();
	const closeAck = vi.fn();
	const terminalAck = vi.fn();
	const setup = (sessions: Session[]) => {
		const res = mountRemoteEventListeners(sessions);
		activeSessionsRef = res.sessionsRef;
		activeSetSessions = res.setSessions;
		return res;
	};
	const dispatchOpen = (detail: Record<string, unknown>) =>
		dispatchRemoteEvent('maestro:openBrowserTab', detail);
	const dispatchClose = (detail: Record<string, unknown>) =>
		dispatchRemoteEvent('maestro:closeBrowserTab', detail);

	beforeEach(() => {
		mockGeneratedId = 'new-tab-id';
		(window as any).maestro = {
			process: {
				sendRemoteOpenBrowserTabResponse: openAck,
				sendRemoteCloseBrowserTabResponse: closeAck,
				sendRemoteOpenTerminalTabResponse: terminalAck,
			},
		};
	});

	describe('maestro:openTerminalTab human input', () => {
		it('notifies only after the terminal shell starts, without moving the view', () => {
			const sessions = [createMockSession({ id: 'session-1', name: 'Maestro Codex' })];
			vi.mocked(selectSessionById).mockReturnValue(() => sessions[0]);
			const { setActiveSessionId } = setup(sessions);
			window.dispatchEvent(
				new CustomEvent('maestro:openTerminalTab', {
					detail: {
						sessionId: 'session-1',
						config: { name: 'Sudo', inputRequired: true },
						background: true,
						responseChannel: 'ch',
					},
				})
			);
			expect(setActiveSessionId).not.toHaveBeenCalled();
			expect(terminalAck).toHaveBeenCalledWith('ch', true, 'new-tab-id');
			expect(notifyToast).not.toHaveBeenCalled();
			const spawnOptions = vi.mocked(spawnPtyForTab).mock.calls[0][0];
			sessions[0].terminalTabs = [spawnOptions.tab];
			spawnOptions.onPid('new-tab-id', 123);
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({
					project: 'Maestro Codex',
					tabName: 'Sudo',
					clickAction: { kind: 'open-terminal', sessionId: 'session-1', tabRef: 'new-tab-id' },
				})
			);
		});
	});

	describe('maestro:openTerminalTab for an agent on a paired station', () => {
		it('opens no tab and answers with the reason', () => {
			const sessions = [createMockSession({ id: 'session-1', ...pairedStationFields() })];
			const { setSessions, setActiveSessionId } = setup(sessions);
			dispatchRemoteEvent('maestro:openTerminalTab', {
				sessionId: 'session-1',
				config: {},
				responseChannel: 'ch',
			});
			expect(terminalAck).toHaveBeenCalledWith(
				'ch',
				false,
				undefined,
				expect.stringContaining('station')
			);
			expect(setSessions).not.toHaveBeenCalled();
			expect(setActiveSessionId).not.toHaveBeenCalled();
			expect(spawnPtyForTab).not.toHaveBeenCalled();
		});
	});

	describe('terminal notification names', () => {
		it('uses the current tab position and agent name after shell startup', () => {
			const sessions = [
				createMockSession({
					id: 'session-1',
					name: 'Before',
					terminalTabs: [{ id: 'old-tab' } as any],
				}),
			];
			vi.mocked(selectSessionById).mockReturnValue(() => sessions[0]);
			setup(sessions);
			window.dispatchEvent(
				new CustomEvent('maestro:openTerminalTab', {
					detail: {
						sessionId: 'session-1',
						config: { inputRequired: true },
						background: true,
					},
				})
			);
			const options = vi.mocked(spawnPtyForTab).mock.calls[0][0];
			// The first tab closed while the new shell was starting.
			sessions[0].terminalTabs = [options.tab];
			sessions[0].name = 'After';
			options.onPid('new-tab-id', 123);
			expect(notifyToast).toHaveBeenCalledWith(
				expect.objectContaining({ project: 'After', tabName: 'Terminal 1' })
			);
		});
	});

	describe('maestro:openBrowserTab', () => {
		it('focuses the agent and the new tab for a foreground open', () => {
			const sessions = [createMockSession({ id: 'session-1', activeBrowserTabId: 'existing' })];
			const { setActiveSessionId, setSessions } = setup(sessions);

			dispatchOpen({ sessionId: 'session-1', url: 'https://example.com/', responseChannel: 'ch' });

			expect(setActiveSessionId).toHaveBeenCalledWith('session-1');
			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.browserTabs).toHaveLength(1);
			expect(updated.activeBrowserTabId).toBe('new-tab-id');
		});

		it('does not switch agents or change the visible tab for a background open', () => {
			const sessions = [createMockSession({ id: 'session-1', activeBrowserTabId: 'existing' })];
			const { setActiveSessionId, setSessions } = setup(sessions);

			dispatchOpen({
				sessionId: 'session-1',
				url: 'https://example.com/',
				responseChannel: 'ch',
				background: true,
			});

			expect(setActiveSessionId).not.toHaveBeenCalled();
			const [updated] = applyUpdate(setSessions, sessions);
			// Tab exists, but the user is left exactly where they were.
			expect(updated.browserTabs).toHaveLength(1);
			expect(updated.activeBrowserTabId).toBe('existing');
		});

		it('acks with the created tab id so the caller can close it again', () => {
			const sessions = [createMockSession({ id: 'session-1' })];
			setup(sessions);

			dispatchOpen({
				sessionId: 'session-1',
				url: 'https://example.com/',
				responseChannel: 'ch',
				background: true,
			});

			expect(openAck).toHaveBeenCalledWith('ch', true, 'new-tab-id');
		});

		it('acks false when the session does not exist', () => {
			setup([createMockSession({ id: 'session-1' })]);

			dispatchOpen({ sessionId: 'ghost', url: 'https://example.com/', responseChannel: 'ch' });

			expect(openAck).toHaveBeenCalledWith('ch', false, undefined);
		});
	});

	describe('maestro:closeBrowserTab', () => {
		const withTabs = () =>
			createMockSession({
				id: 'session-1',
				browserTabs: [
					{ id: 'tab-a', url: 'https://a.test/' },
					{ id: 'tab-b', url: 'https://b.test/' },
				] as any,
				activeBrowserTabId: 'tab-a',
				unifiedTabOrder: [
					{ type: 'browser', id: 'tab-a' },
					{ type: 'browser', id: 'tab-b' },
				] as any,
			});

		it('removes the tab from the owning session without needing an agent id', () => {
			const sessions = [withTabs()];
			const { setSessions } = setup(sessions);

			dispatchClose({ tabId: 'tab-b', responseChannel: 'ch' });

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.browserTabs?.map((t) => t.id)).toEqual(['tab-a']);
			expect(updated.unifiedTabOrder).toEqual([{ type: 'browser', id: 'tab-a' }]);
			expect(closeAck).toHaveBeenCalledWith('ch', true);
		});

		it('leaves the visible tab alone when a background tab closes', () => {
			const sessions = [withTabs()];
			const { setSessions } = setup(sessions);

			dispatchClose({ tabId: 'tab-b', responseChannel: 'ch' });

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.activeBrowserTabId).toBe('tab-a');
		});

		it('clears the active pointer when the closed tab was the visible one', () => {
			const sessions = [withTabs()];
			const { setSessions } = setup(sessions);

			dispatchClose({ tabId: 'tab-a', responseChannel: 'ch' });

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.activeBrowserTabId).toBeNull();
		});

		it('acks false for an unknown tab so a cleanup no-op is distinguishable', () => {
			setup([withTabs()]);

			dispatchClose({ tabId: 'ghost-tab', responseChannel: 'ch' });

			expect(closeAck).toHaveBeenCalledWith('ch', false);
		});
	});
});

describe('useAppRemoteEventListeners - Session and worktree creation', () => {
	const ack = vi.fn();
	const worktreeAck = vi.fn();
	const setup = (sessions: Session[] = []) => mountRemoteEventListeners(sessions);
	const create = async (toolType: string, config: Record<string, unknown>): Promise<Session> => {
		const { setSessions } = setup();
		dispatchRemoteEvent('maestro:remoteCreateSession', {
			name: 'Copy',
			toolType,
			cwd: '/p',
			config,
			responseChannel: 'ch',
			background: true,
		});
		await waitFor(() =>
			expect(ack).toHaveBeenCalledWith('ch', expect.objectContaining({ sessionId: 'new-id' }))
		);
		return applyUpdate(setSessions, [])[0];
	};

	beforeEach(() => {
		mockGeneratedId = 'new-id';
		// The real store always holds `sessions`: a create ends by asking the group's
		// Onboarding (`startGroupOnboarding`), which looks the new agent up there.
		vi.mocked(useSessionStore.getState).mockImplementation(
			() => ({ ...storeState, sessions: [] }) as never
		);
		(window as any).maestro = {
			agents: { get: vi.fn(async (id: string) => ({ id })) },
			stats: { recordSessionCreated: vi.fn() },
			sessions: { setMany: vi.fn(async () => undefined) },
			process: {
				sendRemoteCreateSessionResponse: ack,
				sendRemoteCreateWorktreeSessionResponse: worktreeAck,
			},
		};
	});

	describe('maestro:createWorktreeSession', () => {
		const parent = { id: 'parent', name: 'Lead', cwd: '/repo' } as Session;
		const child = {
			id: 'child',
			name: 'feature/x',
			cwd: '/repo-wt',
			parentSessionId: 'parent',
		} as Session;

		/** The store holds `before`; the spawn adds the child and answers with its id. */
		function spawnAddsChild(before: Session[]) {
			let sessions = before;
			vi.mocked(useSessionStore.getState).mockImplementation(() => ({ sessions }) as never);
			vi.mocked(selectSessionById).mockImplementation(
				((id: string) => (state: { sessions: Session[] }) =>
					state.sessions.find((s) => s.id === id)) as never
			);
			vi.mocked(spawnWorktreeAgentAndDispatch).mockImplementation(async () => {
				if (!sessions.includes(child)) sessions = [...sessions, child];
				return child.id;
			});
		}

		/** Ask once. `mount: false` asks the hook an earlier call mounted, as a retry does. */
		async function createWorktree({ mount = true } = {}) {
			if (mount) setup([parent]);
			window.dispatchEvent(
				new CustomEvent('maestro:createWorktreeSession', {
					detail: {
						parentSessionId: 'parent',
						config: { branchName: 'feature/x' },
						responseChannel: 'wt',
						background: true,
					},
				})
			);
			await waitFor(() => expect(worktreeAck).toHaveBeenCalled());
		}

		it('saves a new worktree agent before it hands back its id', async () => {
			spawnAddsChild([parent]);
			const order: string[] = [];
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
				order.push('saved');
				return true;
			});
			worktreeAck.mockImplementation(() => order.push('answered'));

			await createWorktree();

			expect(window.maestro.sessions.setMany).toHaveBeenCalledWith([child], [], [child]);
			expect(order).toEqual(['saved', 'answered']);
			expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
		});

		// The worktree and the agent exist and a retry reuses them, so every way the
		// save can fail gets the one answer that names the agent to check. A bare
		// error message would leave the caller with no id.
		it.each(['is refused', 'throws', 'cannot start because the tracked flush throws'])(
			'answers "created but not saved", with the id, when the save %s',
			async (failure) => {
				spawnAddsChild([parent]);
				const save = vi.mocked(window.maestro.sessions.setMany);
				if (failure === 'is refused') save.mockResolvedValueOnce(false);
				if (failure === 'throws') save.mockRejectedValueOnce(new Error('write failed'));
				registerSessionPersistenceFlush(
					failure.includes('flush')
						? async () => {
								throw new Error('flush failed');
							}
						: null
				);
				try {
					await createWorktree();
				} finally {
					registerSessionPersistenceFlush(null);
				}

				expect(worktreeAck).toHaveBeenCalledTimes(1);
				expect(worktreeAck).toHaveBeenCalledWith('wt', {
					success: false,
					error:
						'Worktree agent child was created but is not saved yet. Check that ID before retrying.',
				});
			}
		);

		// Being in the store does not make a child saved: the first request below
		// leaves it there with its save refused, and the retry reuses it.
		it('saves again on the retry after a refused save, and only then reports success', async () => {
			spawnAddsChild([parent]);
			const save = vi.mocked(window.maestro.sessions.setMany);
			save.mockResolvedValueOnce(false);
			await createWorktree();
			expect(worktreeAck).toHaveBeenLastCalledWith(
				'wt',
				expect.objectContaining({ success: false })
			);

			worktreeAck.mockClear();
			save.mockResolvedValueOnce(true);
			await createWorktree({ mount: false });

			expect(save).toHaveBeenCalledTimes(2);
			expect(save).toHaveBeenLastCalledWith([child], [], [child]);
			expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
		});

		// The child is its own baseline: "this window changed nothing". With no
		// baseline the save would replace the stored record whole, and a rename
		// another window saved a moment ago would be lost to this window's older copy.
		it('confirms a child an earlier run left in the worktree without changing what is stored', async () => {
			spawnAddsChild([parent, child]);

			await createWorktree();

			expect(window.maestro.sessions.setMany).toHaveBeenCalledWith([child], [], [child]);
			expect(worktreeAck).toHaveBeenCalledWith('wt', { success: true, sessionId: 'child' });
		});

		// The tracked flush first, so the direct save that confirms the child writes
		// what the persistence hook already holds as its baseline.
		it('flushes tracked changes before the save that confirms the child', async () => {
			spawnAddsChild([parent]);
			const order: string[] = [];
			const flush = vi.fn(async () => {
				order.push('flushed');
			});
			registerSessionPersistenceFlush(flush);
			try {
				vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
					order.push('saved');
					return true;
				});

				await createWorktree();

				expect(order).toEqual(['flushed', 'saved']);
				expect(flush).toHaveBeenCalledWith([parent, child]);
			} finally {
				registerSessionPersistenceFlush(null);
			}
		});
	});

	/** Dispatch one create and wait for its answer. */
	async function createWorker(config?: Record<string, unknown>) {
		const { setSessions } = setup();
		window.dispatchEvent(
			new CustomEvent('maestro:remoteCreateSession', {
				detail: {
					name: 'Worker',
					toolType: 'codex',
					cwd: '/p',
					config,
					responseChannel: 'ch',
					background: true,
				},
			})
		);
		await waitFor(() => expect(ack).toHaveBeenCalled());
		return { setSessions: setSessions as Mock };
	}

	describe('maestro:remoteCreateSession', () => {
		// The host names the agent before it asks, so a reply it never receives can
		// still say which agent to look for.
		it('creates the agent under the id the host chose', async () => {
			const { setSessions } = await createWorker({ newAgentId: 'host-chosen' });

			expect(ack).toHaveBeenCalledWith('ch', expect.objectContaining({ sessionId: 'host-chosen' }));
			expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'host-chosen' })],
				[]
			);
			const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
			expect(updater([])[0].id).toBe('host-chosen');
		});

		it.each([undefined, '', 7, { id: 'x' }])(
			'makes its own id when the host sent %j',
			async (newAgentId) => {
				await createWorker({ newAgentId });
				expect(ack).toHaveBeenCalledWith('ch', expect.objectContaining({ sessionId: 'new-id' }));
			}
		);

		it('saves the agent before it shows it or hands back its id', async () => {
			const order: string[] = [];
			vi.mocked(window.maestro.sessions.setMany).mockImplementation(async () => {
				order.push('saved');
				return true;
			});
			ack.mockImplementation(() => order.push('answered'));
			const { setSessions } = setup();
			setSessions.mockImplementation(() => order.push('shown'));
			window.dispatchEvent(
				new CustomEvent('maestro:remoteCreateSession', {
					detail: { name: 'Worker', toolType: 'codex', cwd: '/p', responseChannel: 'ch' },
				})
			);

			await waitFor(() => expect(ack).toHaveBeenCalled());
			expect(order).toEqual(['saved', 'shown', 'answered']);
		});

		// The save's own lifecycle broadcast can add the agent to the list first.
		it('does not list the agent twice when the save already delivered it', async () => {
			const { setSessions } = await createWorker();

			const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
			const delivered = [{ id: 'new-id' } as Session];
			expect(updater(delivered)).toBe(delivered);
		});

		it.each(['refused', 'rejected'])(
			'does not publish an agent when the save is %s',
			async (failure) => {
				const { setSessions } = setup();
				const save = vi.mocked(window.maestro.sessions.setMany);
				if (failure === 'refused') save.mockResolvedValueOnce(false);
				else save.mockRejectedValueOnce(new Error('write failed'));
				window.dispatchEvent(
					new CustomEvent('maestro:remoteCreateSession', {
						detail: {
							name: 'Worker',
							toolType: 'codex',
							cwd: '/p',
							responseChannel: 'ch',
							background: true,
						},
					})
				);
				await waitFor(() => expect(ack).toHaveBeenCalled());
				expect(ack).toHaveBeenCalledWith('ch', null);
				expect(setSessions).not.toHaveBeenCalled();
				expect(window.maestro.stats.recordSessionCreated).not.toHaveBeenCalled();
			}
		);

		it('stores the duplicate fields and stamps the fresh Claude mode', async () => {
			const agent = await create('claude-code', {
				additionalDirectories: [{ path: '/shared', read: true, write: false }],
				enableMaestroP: true,
				maestroPMode: 'interactive',
				maestroPPath: '/opt/maestro-p',
				retryOnAvailabilityErrors: false,
				retryOnTokenExhaustion: true,
			});

			expect(agent).toMatchObject({
				additionalDirectories: [{ path: '/shared', read: true, write: false }],
				enableMaestroP: true,
				maestroPMode: 'interactive',
				maestroPPath: '/opt/maestro-p',
				retryOnAvailabilityErrors: false,
				retryOnTokenExhaustion: true,
				claudeInteractive: { mode: 'api', modeReason: 'auto' },
			});
		});

		it('keeps an explicit Adaptive Mode off and drops its refinements', async () => {
			const agent = await create('claude-code', {
				enableMaestroP: false,
				maestroPMode: 'interactive',
				maestroPPath: '/opt/maestro-p',
			});

			expect(agent.enableMaestroP).toBe(false);
			expect(agent.maestroPMode).toBeUndefined();
			expect(agent.maestroPPath).toBeUndefined();
		});

		it('stores both valid Codex transports and omits unset defaults, like createNewSession()', async () => {
			const optedIn = await create('codex', {
				codexAutoResetOnExhaustion: true,
				codexTransport: 'app-server',
			});
			expect(optedIn).toMatchObject({
				codexAutoResetOnExhaustion: true,
				codexTransport: 'app-server',
			});
			expect(optedIn.claudeInteractive).toBeUndefined();

			ack.mockClear();
			const explicitExec = await create('codex', {
				codexAutoResetOnExhaustion: false,
				codexKeepAlive: false,
				codexTransport: 'exec',
			});
			expect('codexAutoResetOnExhaustion' in explicitExec).toBe(false);
			expect(explicitExec.codexKeepAlive).toBe(false);
			expect(explicitExec.codexTransport).toBe('exec');

			ack.mockClear();
			const defaults = await create('codex', {});
			expect('codexTransport' in defaults).toBe(false);
		});

		it('stores native Control Mode, and leaves current unset, like createNewSession()', async () => {
			const native = await create('hermes', { harnessControlMode: 'native' });
			expect(native.harnessControlMode).toBe('native');

			ack.mockClear();
			const current = await create('hermes', { harnessControlMode: 'current' });
			expect('harnessControlMode' in current).toBe(false);
		});
	});
});

describe('useAppRemoteEventListeners - Groups', () => {
	const createAck = vi.fn();
	const updateAck = vi.fn();
	const moveAck = vi.fn();
	const setAll = vi.fn().mockResolvedValue(true);
	const DEFAULT_EMOJI = '\u{1F4C2}';

	const setup = (sessions: Session[] = []) => {
		storeState.groupPersistenceBaseline = storeState.groups;
		const setGroups = vi.fn((update: Group[] | ((groups: Group[]) => Group[])) => {
			storeState.groups = typeof update === 'function' ? update(storeState.groups) : update;
		});
		return mountRemoteEventListeners(sessions, { setGroups });
	};
	const resultingGroups = (setGroups: Mock, prev: Group[]): Group[] => {
		const arg = setGroups.mock.calls[0][0];
		return typeof arg === 'function' ? arg(prev) : arg;
	};
	const dispatchCreate = (detail: Record<string, unknown>) =>
		dispatchRemoteEvent('maestro:remoteCreateGroup', { responseChannel: 'ch', ...detail });
	const dispatchUpdate = (groupId: string, update: Record<string, unknown>) =>
		dispatchRemoteEvent('maestro:remoteUpdateGroup', { groupId, update, responseChannel: 'ch' });
	const group = (overrides: Partial<Group> & { id: string }): Group =>
		({ name: 'TEAM', emoji: DEFAULT_EMOJI, collapsed: false, ...overrides }) as Group;

	beforeEach(() => {
		mockGeneratedId = 'new-group';
		setAll.mockResolvedValue(true);
		(window as any).maestro = {
			process: {
				sendRemoteCreateGroupResponse: createAck,
				sendRemoteUpdateGroupResponse: updateAck,
				sendRemoteMoveSessionToGroupResponse: moveAck,
				kill: vi.fn().mockResolvedValue(undefined),
			},
			groups: { setAll },
			sessions: { setMany: vi.fn().mockResolvedValue(undefined) },
		};
	});

	describe('maestro:remoteCreateGroup', () => {
		it('stores a normalized icon and color and flushes before acking', async () => {
			const { setGroups } = setup();

			dispatchCreate({ name: 'Team', appearance: { icon: 'rocket', color: '#EF4444' } });
			await flush();

			const [created] = resultingGroups(setGroups, []);
			expect(created).toMatchObject({
				id: 'group-new-group',
				name: 'TEAM',
				icon: 'rocket',
				color: '#EF4444',
			});
			expect(setAll).toHaveBeenCalled();
			expect(createAck).toHaveBeenCalledWith('ch', { id: 'group-new-group' });
			// The disk write has to happen before the ack, or a CLI readback races it.
			expect(setAll.mock.invocationCallOrder[0]).toBeLessThan(
				createAck.mock.invocationCallOrder[0]
			);
		});

		it('falls back to the default emoji when no appearance is requested', async () => {
			const { setGroups } = setup();

			dispatchCreate({ name: 'Team', appearance: {} });
			await flush();

			expect(resultingGroups(setGroups, [])[0].emoji).toBe(DEFAULT_EMOJI);
		});

		it('refuses an icon the picker cannot draw, even straight off the socket', async () => {
			const { setGroups } = setup();

			dispatchCreate({ name: 'Team', appearance: { icon: 'sparkle-pony' } });
			await flush();

			expect(setGroups).not.toHaveBeenCalled();
			expect(createAck).toHaveBeenCalledWith('ch', null);
		});

		it('refuses an emoji and an icon together', async () => {
			const { setGroups } = setup();

			dispatchCreate({ name: 'Team', emoji: '🚀', appearance: { icon: 'rocket' } });
			await flush();

			expect(setGroups).not.toHaveBeenCalled();
			expect(createAck).toHaveBeenCalledWith('ch', null);
		});
	});

	describe('maestro:remoteUpdateGroup', () => {
		it('applies an icon and color and flushes before acking', async () => {
			storeState.groups = [group({ id: 'g1' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { icon: 'shield', color: '#22C55E' });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).toMatchObject({
				icon: 'shield',
				color: '#22C55E',
			});
			expect(updateAck).toHaveBeenCalledWith('ch', true);
			expect(setAll.mock.invocationCallOrder[0]).toBeLessThan(
				updateAck.mock.invocationCallOrder[0]
			);
		});

		it('keeps the emoji when an icon is set, so the Groups+-off view still has a glyph', async () => {
			storeState.groups = [group({ id: 'g1', emoji: '🚀' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { icon: 'shield' });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).toMatchObject({
				emoji: '🚀',
				icon: 'shield',
			});
		});

		it('uppercases a new name, matching the rename path', async () => {
			storeState.groups = [group({ id: 'g1' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { name: 'Team Alpha' });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0].name).toBe('TEAM ALPHA');
		});

		it('removes icon and color on an explicit clear', async () => {
			storeState.groups = [group({ id: 'g1', icon: 'shield', color: '#22C55E' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { clear: ['icon', 'color'] });
			await flush();

			const updated = resultingGroups(setGroups, storeState.groups)[0];
			expect(updated).not.toHaveProperty('icon');
			expect(updated).not.toHaveProperty('color');
		});

		it('restores the default folder when the emoji is cleared', async () => {
			storeState.groups = [group({ id: 'g1', emoji: '🚀' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { clear: ['emoji'] });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0].emoji).toBe(DEFAULT_EMOJI);
		});

		it('reparents a group under a root group', async () => {
			storeState.groups = [group({ id: 'g1' }), group({ id: 'root', name: 'ROOT' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { parentGroupId: 'root' });
			await flush();

			const updated = resultingGroups(setGroups, storeState.groups).find((g) => g.id === 'g1');
			expect(updated?.parentGroupId).toBe('root');
			expect(updateAck).toHaveBeenCalledWith('ch', true);
		});

		it('promotes a group to the top level on clear-parent', async () => {
			storeState.groups = [group({ id: 'g1', parentGroupId: 'root' }), group({ id: 'root' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { clear: ['parent'] });
			await flush();

			const updated = resultingGroups(setGroups, storeState.groups).find((g) => g.id === 'g1');
			expect(updated?.parentGroupId).toBeUndefined();
		});

		it('refuses an illegal reparent without writing anything', async () => {
			// Nesting is one level deep, so a group that already has a child cannot
			// itself become a child.
			storeState.groups = [group({ id: 'g1' }), group({ id: 'child', parentGroupId: 'g1' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { parentGroupId: 'child' });
			await flush();

			expect(setGroups).not.toHaveBeenCalled();
			expect(setAll).not.toHaveBeenCalled();
			expect(updateAck).toHaveBeenCalledWith('ch', false);
		});

		it('refuses an update to a group that no longer exists', async () => {
			storeState.groups = [];
			const { setGroups } = setup();

			dispatchUpdate('gone', { icon: 'shield' });
			await flush();

			expect(setGroups).not.toHaveBeenCalled();
			expect(updateAck).toHaveBeenCalledWith('ch', false);
		});

		it('refuses an update that sets and clears the same field', async () => {
			storeState.groups = [group({ id: 'g1' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { icon: 'shield', clear: ['icon'] });
			await flush();

			expect(setGroups).not.toHaveBeenCalled();
			expect(updateAck).toHaveBeenCalledWith('ch', false);
		});

		it('parks a group out of the Left Bar and flushes before acking', async () => {
			storeState.groups = [group({ id: 'g1' })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { hidden: true });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).toMatchObject({ hidden: true });
			expect(setAll).toHaveBeenCalled();
			expect(updateAck).toHaveBeenCalledWith('ch', true);
		});

		it('brings a hidden group back, storing no hidden key', async () => {
			storeState.groups = [group({ id: 'g1', hidden: true })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { hidden: false });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).not.toHaveProperty('hidden');
			expect(updateAck).toHaveBeenCalledWith('ch', true);
		});

		it('collapses a group and writes it to disk before acking', async () => {
			storeState.groups = [group({ id: 'g1', collapsed: false })];
			const baseline = storeState.groups;
			const { setGroups } = setup();

			dispatchUpdate('g1', { collapsed: true });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).toMatchObject({ collapsed: true });
			expect(setAll).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'g1', collapsed: true })],
				baseline
			);
			// `list groups --json` read right after the ack must see the new value.
			expect(setAll.mock.invocationCallOrder[0]).toBeLessThan(
				updateAck.mock.invocationCallOrder[0]
			);
			expect(updateAck).toHaveBeenCalledWith('ch', true);
		});

		it('expands a collapsed group', async () => {
			storeState.groups = [group({ id: 'g1', collapsed: true })];
			const { setGroups } = setup();

			dispatchUpdate('g1', { collapsed: false });
			await flush();

			expect(resultingGroups(setGroups, storeState.groups)[0]).toMatchObject({ collapsed: false });
			expect(updateAck).toHaveBeenCalledWith('ch', true);
		});
	});

	describe('maestro:remoteMoveSessionToGroup', () => {
		const agent = (id: string, extra: Partial<Session> = {}) => ({ id, ...extra }) as Session;
		const dispatchMove = (sessionId: string, groupId: string | null) =>
			window.dispatchEvent(
				new CustomEvent('maestro:remoteMoveSessionToGroup', {
					detail: { sessionId, groupId, responseChannel: 'ch' },
				})
			);

		it('moves the worktree children with their parent, the same write as a Left Bar drag', () => {
			const sessions = [
				agent('p', { groupId: 'g1' }),
				agent('wt', { parentSessionId: 'p', groupId: 'g1' }),
				agent('other', { groupId: 'g1' }),
			];
			const { setSessions } = setup(sessions);
			dispatchMove('p', 'g2');

			const updater = setSessions.mock.calls[0][0] as (prev: Session[]) => Session[];
			const next = updater(sessions);
			expect(next.map((s) => s.groupId)).toEqual(['g2', 'g2', 'g1']);
			expect(moveAck).toHaveBeenCalledWith('ch', true);
		});

		it('ungroups with a null group and stores no groupId key', () => {
			const sessions = [
				agent('p', { groupId: 'g1' }),
				agent('wt', { parentSessionId: 'p', groupId: 'g1' }),
			];
			const { setSessions } = setup(sessions);
			dispatchMove('p', null);

			const next = (setSessions.mock.calls[0][0] as (prev: Session[]) => Session[])(sessions);
			expect(next.every((s) => !('groupId' in s))).toBe(true);
		});

		it('refuses an unknown agent without writing', () => {
			const { setSessions } = setup([agent('p')]);
			dispatchMove('missing', 'g1');
			expect(setSessions).not.toHaveBeenCalled();
			expect(moveAck).toHaveBeenCalledWith('ch', false);
		});
	});
});

describe('useAppRemoteEventListeners - Session config allowlist', () => {
	const ack = vi.fn();
	const setMany = vi.fn().mockResolvedValue(undefined);
	const setup = (sessions: Session[]) => {
		vi.mocked(useSessionStore.getState).mockReturnValue({ ...storeState, sessions } as never);
		const res = mountRemoteEventListeners(sessions);
		activeSessionsRef = res.sessionsRef;
		activeSetSessions = res.setSessions;
		return res;
	};
	const dispatchPatch = (sessionId: string, configPatch: Record<string, unknown>) =>
		dispatchRemoteEvent('maestro:remoteUpdateSessionConfig', {
			sessionId,
			configPatch,
			responseChannel: 'ch',
		});
	/** An agent whose second tab is the one under test. */
	function twoTabSession() {
		const session = createMockSession({ id: 'session-1' });
		session.aiTabs = [
			{ ...session.aiTabs[0], id: 'tab-1', hasUnread: false, saveToHistory: true },
			{ ...session.aiTabs[0], id: 'tab-2', hasUnread: false, saveToHistory: true },
		];
		return session;
	}

	beforeEach(() => {
		mockGeneratedId = 'new-tab-id';
		setMany.mockResolvedValue(undefined);
		selectTabProvider.mockResolvedValue(undefined);
		vi.mocked(useTabStore.getState).mockReturnValue({ setTabSettings: selectTabProvider } as never);
		vi.mocked(useSettingsStore.getState).mockReturnValue({} as never);
		(window as any).maestro = {
			process: {
				sendRemoteUpdateSessionConfigResponse: ack,
				kill: vi.fn().mockResolvedValue(undefined),
			},
			sessions: { setMany },
		};
		// Stands in for the tracked save App registers: it writes what the store holds.
		registerSessionPersistenceFlush(
			async () => (await setMany(activeSessionsRef?.current ?? [], [])) !== false
		);
	});

	afterEach(() => registerSessionPersistenceFlush(null));

	describe('maestro:remoteUpdateSessionConfig', () => {
		it.each(['Builds labs', '', null])(
			'persists an advertised specialty before acking: %s',
			async (peerDescription) => {
				const sessions = [createMockSession({ id: 'session-1', peerDescription: 'Old specialty' })];
				const { setSessions } = setup(sessions);
				dispatchPatch('session-1', { peerDescription });
				await flush();
				const expected = peerDescription || undefined;
				expect(applyUpdate(setSessions, sessions)[0].peerDescription).toBe(expected);
				expect(setMany).toHaveBeenCalledWith(
					[expect.objectContaining({ id: 'session-1', peerDescription: expected })],
					[]
				);
				expect(ack).toHaveBeenCalledWith('ch', { success: true });
			}
		);

		it('rejects a malformed specialty without changing or persisting the agent', async () => {
			const { setSessions } = setup([createMockSession({ id: 'session-1' })]);
			dispatchPatch('session-1', { peerDescription: 42 });
			await flush();
			expect(setSessions).not.toHaveBeenCalled();
			expect(setMany).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'peerDescription must be text or null.',
			});
		});

		it('forwards a tab-scoped translation to the shared client', async () => {
			setup([createMockSession({ id: 'session-1' })]);
			vi.mocked(requestProviderTranslation).mockResolvedValue({ success: true });
			dispatchPatch('session-1', {
				toolType: 'codex',
				tabId: 'selected-tab',
				migrationAction: 'plan',
			});
			await flush();
			expect(requestProviderTranslation).toHaveBeenCalledWith(
				expect.objectContaining({
					agentId: 'session-1',
					tabId: 'selected-tab',
					destination: 'codex',
					action: 'plan',
				})
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('continues one tab without a conversion, and reports why it cannot', async () => {
			setup([createMockSession({ id: 'session-1' })]);
			const patch = {
				toolType: 'antigravity',
				tabId: 'selected-tab',
				migrationAction: 'continue',
				translationFallback: 'fresh',
			};
			dispatchPatch('session-1', patch);
			await flush();
			expect(continueWithoutTranslation).toHaveBeenCalledWith(
				'session-1',
				'selected-tab',
				'antigravity',
				'fresh'
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });

			vi.mocked(continueWithoutTranslation).mockImplementationOnce(() => {
				throw new Error('The tab is mid-turn.');
			});
			dispatchPatch('session-1', patch);
			await flush();
			expect(ack).toHaveBeenLastCalledWith('ch', {
				success: false,
				error: 'The tab is mid-turn.',
			});
		});

		it('rolls the change back and says so when the tracked save fails', async () => {
			setup([createMockSession({ id: 'session-1', bookmarked: false })]);
			setMany.mockResolvedValueOnce(false);

			dispatchPatch('session-1', { bookmarked: true });
			await flush();

			expect(activeSessionsRef?.current[0].bookmarked).toBe(false);
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'Failed to save session config',
			});
		});

		it('writes the bookmark flag so the CLI can pin an agent in the Left Bar', async () => {
			const sessions = [createMockSession({ id: 'session-1', bookmarked: false })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { bookmarked: true });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.bookmarked).toBe(true);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('clears the bookmark on an explicit false rather than treating it as unset', async () => {
			const sessions = [createMockSession({ id: 'session-1', bookmarked: true })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { bookmarked: false });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].bookmarked).toBe(false);
		});

		it('flushes the bookmark to disk before acking, so a follow-up CLI read is not stale', async () => {
			const sessions = [createMockSession({ id: 'session-1', bookmarked: false })];
			setup(sessions);

			dispatchPatch('session-1', { bookmarked: true });
			await flush();

			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'session-1', bookmarked: true })],
				[]
			);
		});

		it('ignores keys outside the allowlist', async () => {
			const sessions = [createMockSession({ id: 'session-1' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { bookmarked: true, aiPid: 99999, name: 'hijacked' });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.bookmarked).toBe(true);
			expect(updated.aiPid).toBe(sessions[0].aiPid);
			expect(updated.name).toBe(sessions[0].name);
		});

		it('keeps the env vars a conductor could not read when it sends an env map', async () => {
			const sessions = [
				createMockSession({
					id: 'session-1',
					customEnvVars: { A: '1', HIDDEN: 'h', API_TOKEN: 'sk-1' },
				}),
			];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { customEnvVars: { A: '2' }, customEnvVarsKeep: ['HIDDEN'] });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.customEnvVars).toEqual({ A: '2', HIDDEN: 'h', API_TOKEN: 'sk-1' });
			expect(updated).not.toHaveProperty('customEnvVarsKeep');
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('replaces the whole env map without a keep list, and refuses a malformed one', async () => {
			const sessions = [
				createMockSession({ id: 'session-1', customEnvVars: { A: '1', API_TOKEN: 'sk-1' } }),
			];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { customEnvVars: { A: '2' }, customEnvVarsKeep: 'API_TOKEN' });
			await flush();
			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', expect.objectContaining({ success: false }));

			dispatchPatch('session-1', { customEnvVars: { A: '2' } });
			await flush();
			expect(applyUpdate(setSessions, sessions)[0].customEnvVars).toEqual({ A: '2' });
		});

		it('rejects a patch containing nothing editable', async () => {
			const sessions = [createMockSession({ id: 'session-1' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { aiPid: 1 });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'No editable config fields in patch',
			});
		});

		it('rejects an unknown agent', async () => {
			setup([createMockSession({ id: 'session-1' })]);

			dispatchPatch('nope', { bookmarked: true });
			await flush();

			expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Agent not found' });
		});
	});

	describe('maestro:remoteUpdateSessionConfig codexTransport', () => {
		it('writes the app-server opt-in and flushes it before acking', async () => {
			const sessions = [createMockSession({ id: 'session-1', toolType: 'codex' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { codexTransport: 'app-server' });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBe('app-server');
			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'session-1', codexTransport: 'app-server' })],
				[]
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('stores exec as an explicit field, so it is not mistaken for the default', async () => {
			const sessions = [
				createMockSession({ id: 'session-1', toolType: 'codex', codexTransport: 'app-server' }),
			];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { codexTransport: 'exec' });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBe('exec');
		});

		it('clears the opt-in on null', async () => {
			const sessions = [
				createMockSession({ id: 'session-1', toolType: 'codex', codexTransport: 'app-server' }),
			];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { codexTransport: null });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].codexTransport).toBeUndefined();
		});

		it('rejects an unknown transport by name instead of persisting it', async () => {
			const sessions = [createMockSession({ id: 'session-1', toolType: 'codex' })];
			const { setSessions } = setup(sessions);

			// Alongside a valid field: the whole patch is refused, not applied in part.
			dispatchPatch('session-1', { codexTransport: 'websocket', customModel: 'gpt-x' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for field 'codexTransport'",
			});
		});
	});

	describe('maestro:remoteUpdateSessionConfig harnessControlMode', () => {
		it('writes native and flushes it before acking', async () => {
			const sessions = [createMockSession({ id: 'session-1', toolType: 'hermes' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { harnessControlMode: 'native' });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].harnessControlMode).toBe('native');
			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'session-1', harnessControlMode: 'native' })],
				[]
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it.each(['current', null])('stores %s as an unset field, as Edit Agent does', async (value) => {
			const sessions = [
				createMockSession({ id: 'session-1', toolType: 'hermes', harnessControlMode: 'native' }),
			];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { harnessControlMode: value });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].harnessControlMode).toBeUndefined();
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('rejects an unknown mode by name instead of persisting it', async () => {
			const sessions = [createMockSession({ id: 'session-1', toolType: 'hermes' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { harnessControlMode: 'sdk', customModel: 'x' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for field 'harnessControlMode'",
			});
		});
	});

	describe('maestro:remoteUpdateSessionConfig with a tabId', () => {
		it('patches only the targeted tab', async () => {
			const sessions = [twoTabSession()];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { tabId: 'tab-2', hasUnread: true });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.aiTabs[0].hasUnread).toBe(false);
			expect(updated.aiTabs[1].hasUnread).toBe(true);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('flushes the tab flag to disk before acking', async () => {
			setup([twoTabSession()]);

			dispatchPatch('session-1', { tabId: 'tab-2', saveToHistory: false });
			await flush();

			const [[persisted]] = setMany.mock.calls.at(-1) as [Session[]];
			expect(persisted.aiTabs[1].saveToHistory).toBe(false);
			expect(persisted.aiTabs[0].saveToHistory).toBe(true);
		});

		it('ignores tab keys outside the allowlist', async () => {
			const sessions = [twoTabSession()];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { tabId: 'tab-1', starred: true, logs: [], name: 'x' });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.aiTabs[0].starred).toBe(true);
			expect(updated.aiTabs[0].name).toBe(sessions[0].aiTabs[0].name);
			expect(updated.aiTabs[0].logs).toBe(sessions[0].aiTabs[0].logs);
		});

		it.each([
			['new', undefined],
			['old', true],
		])('a merged context patched to "%s" leaves its in-logs mark %s', async (context, mark) => {
			const sessions = [twoTabSession()];
			sessions[0].aiTabs[1] = {
				...sessions[0].aiTabs[1],
				pendingMergedContext: 'old',
				pendingContextInLogs: true,
			};
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { tabId: 'tab-2', pendingMergedContext: context });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.aiTabs[1].pendingMergedContext).toBe(context);
			expect(updated.aiTabs[1].pendingContextInLogs).toBe(mark);
		});

		it("adopts the provider session a wizard that ran elsewhere hands the tab, dropping the old one's binding", async () => {
			const sessions = [twoTabSession()];
			sessions[0].aiTabs[1] = {
				...sessions[0].aiTabs[1],
				agentSessionId: 'old',
				nativeSessionBinding: { provider: 'claude-code' } as never,
			};
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { tabId: 'tab-2', agentSessionId: 'wizard-session' });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.aiTabs[1].agentSessionId).toBe('wizard-session');
			expect(updated.aiTabs[1].nativeSessionBinding).toBeUndefined();
			expect(updated.aiTabs[0].agentSessionId).toBe(sessions[0].aiTabs[0].agentSessionId);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('rejects an unknown tab instead of silently patching nothing', async () => {
			const { setSessions } = setup([twoTabSession()]);

			dispatchPatch('session-1', { tabId: 'tab-nope', hasUnread: true });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Tab not found' });
		});

		it('writes the composer-chip settings (thinking, read-only, model, effort)', async () => {
			const sessions = [twoTabSession()];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', {
				tabId: 'tab-2',
				showThinking: 'sticky',
				readOnlyMode: true,
				customModel: 'opus',
				customEffort: 'high',
				enterToSend: false,
			});
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			// Thinking takes the one Thinking write, which also tells a hosted agent's host (T6).
			expect(setTabThinkingMode).toHaveBeenCalledWith('session-1', 'tab-2', 'sticky');
			expect(updated.aiTabs[1].readOnlyMode).toBe(true);
			expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', {
				model: 'opus',
				effort: 'high',
			});
			expect(updated.aiTabs[1].customModel).toBe(sessions[0].aiTabs[1].customModel);
			expect(updated.aiTabs[1].enterToSend).toBe(false);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('clears an override on null so the tab inherits again', async () => {
			const sessions = [twoTabSession()];
			sessions[0].aiTabs[1] = { ...sessions[0].aiTabs[1], customModel: 'opus', enterToSend: false };
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { tabId: 'tab-2', customModel: null, enterToSend: null });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', {
				model: null,
			});
			expect(updated.aiTabs[1].customModel).toBe('opus');
			expect(updated.aiTabs[1].enterToSend).toBeUndefined();
		});

		it("sets a tab's own model source through the validated tab write", async () => {
			const sessions = [twoTabSession()];
			setup(sessions);
			const target = { type: 'source', endpointId: 'ollama', model: 'qwen3:latest' };

			dispatchPatch('session-1', { tabId: 'tab-2', runOn: target });
			await flush();

			expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', { runOn: target });
			expect(setMany).toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it("drops a tab's model source on null, so it follows the agent again", async () => {
			setup([twoTabSession()]);

			dispatchPatch('session-1', { tabId: 'tab-2', runOn: null });
			await flush();

			expect(selectTabProvider).toHaveBeenCalledWith('session-1', 'tab-2', { runOn: null });
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('answers a refused tab model source by name, storing nothing', async () => {
			const { setSessions } = setup([twoTabSession()]);
			selectTabProvider.mockRejectedValueOnce(
				new Error('Model sources are not available for SSH tabs.')
			);

			dispatchPatch('session-1', {
				tabId: 'tab-2',
				runOn: { type: 'source', endpointId: 'ollama', model: 'x' },
			});
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'Model sources are not available for SSH tabs.',
			});
		});

		it('rejects a wrongly-typed tab value instead of persisting it', async () => {
			const { setSessions } = setup([twoTabSession()]);

			dispatchPatch('session-1', { tabId: 'tab-1', readOnlyMode: 'yes' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for tab field 'readOnlyMode'",
			});
		});

		it('rejects an unknown thinking mode', async () => {
			const { setSessions } = setup([twoTabSession()]);

			dispatchPatch('session-1', { tabId: 'tab-1', showThinking: 'loud' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for tab field 'showThinking'",
			});
		});

		it('rejects a tab-targeted patch with no editable tab fields', async () => {
			const { setSessions } = setup([twoTabSession()]);

			// `bookmarked` is agent state, not tab state - it must not leak across.
			dispatchPatch('session-1', { tabId: 'tab-1', bookmarked: true });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'No editable tab fields in patch',
			});
		});
	});

	describe('provider migration parity', () => {
		it.each([undefined, true])(
			'passes resource consent and the library report through without resetting source work (%s)',
			async (projectResourcesIntoRepo) => {
				const session = createMockSession({ id: 'agent', toolType: 'claude-code' });
				const { setSessions } = setup([session]);
				const report = {
					success: false,
					error: 'unverified native resume',
					plan: { id: 'plan', status: 'ready' },
				} as any;
				vi.mocked(requestProviderTranslation).mockResolvedValue(report);
				dispatchPatch(session.id, {
					toolType: 'codex',
					migrationAction: 'plan',
					projectResourcesIntoRepo,
				});
				await flush();
				expect(requestProviderTranslation).toHaveBeenCalledWith(
					expect.objectContaining({
						action: 'plan',
						agentId: session.id,
						destination: 'codex',
						projectResourcesIntoRepo: projectResourcesIntoRepo === true,
					})
				);
				expect(ack).toHaveBeenCalledWith('ch', report);
				expect(setSessions).not.toHaveBeenCalled();
				expect(setMany).not.toHaveBeenCalled();
			}
		);

		it('rejects retired provider selection without invoking settings or persistence', async () => {
			const { setSessions } = setup([twoTabSession()]);
			dispatchPatch('session-1', { tabId: 'tab-2', tabProviderSelection: { provider: 'codex' } });
			await flush();
			expect(selectTabProvider).not.toHaveBeenCalled();
			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith(
				'ch',
				expect.objectContaining({
					success: false,
					error: expect.stringContaining('has been removed'),
				})
			);
		});

		it('rejects a raw pin even when another editable field accompanies it', async () => {
			const { setSessions } = setup([twoTabSession()]);
			dispatchPatch('session-1', { tabId: 'tab-2', tabProvider: 'codex', customModel: 'gpt-x' });
			await flush();
			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith(
				'ch',
				expect.objectContaining({
					success: false,
					error: expect.stringContaining('parking operation'),
				})
			);
		});

		it('refuses retired provider reads', async () => {
			setup([twoTabSession()]);
			dispatchPatch('session-1', { tabId: 'tab-2', tabProviderSelection: {} });
			await flush();
			expect(ack).toHaveBeenCalledWith(
				'ch',
				expect.objectContaining({
					success: false,
					error: expect.stringContaining('has been removed'),
				})
			);
		});
	});

	describe('Federation lift pointer (maestro-cli lift)', () => {
		const pointer = { peer: 'build-box', agentId: 'host-1', at: 1_700_000_000_000 };

		it('sets liftedTo, keeps every tab, drops only the moved queue items, and flushes before the ack', async () => {
			const session = createMockSession({
				id: 'agent',
				executionQueue: [
					{ id: 'q1', timestamp: 1, tabId: 't', type: 'message', text: 'moves' },
					{ id: 'q2', timestamp: 2, tabId: 't', type: 'command', command: '/commit' },
				] as any,
			});
			const { setSessions } = setup([session]);

			dispatchPatch(session.id, { liftedTo: pointer, liftedQueueItemIds: ['q1'] });
			await flush();

			const [updated] = applyUpdate(setSessions, [session]);
			expect(updated.liftedTo).toEqual(pointer);
			expect(updated.aiTabs).toBe(session.aiTabs);
			expect(updated.executionQueue.map((item) => item.id)).toEqual(['q2']);
			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: session.id, liftedTo: pointer })],
				[]
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('keeps a message the host did not take, held', async () => {
			const session = createMockSession({
				id: 'agent',
				executionQueue: [
					{ id: 'q1', timestamp: 1, tabId: 't', type: 'message', text: 'moves' },
					{ id: 'q2', timestamp: 2, tabId: 't', type: 'message', text: 'refused' },
				] as any,
			});
			const { setSessions } = setup([session]);

			dispatchPatch(session.id, {
				liftedTo: pointer,
				liftedQueueItemIds: ['q1'],
				keptQueueItemIds: ['q2'],
			});
			await flush();

			const [updated] = applyUpdate(setSessions, [session]);
			expect(updated.executionQueue).toEqual([
				expect.objectContaining({ id: 'q2', text: 'refused', paused: true }),
			]);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('ends the automatic retry of a message that moved to the host queue, and keeps any other', async () => {
			const session = createMockSession({
				id: 'agent',
				executionQueue: [
					{ id: 'q1', timestamp: 1, tabId: 'gone', type: 'message', text: 'moves' },
					{ id: 'q2', timestamp: 2, tabId: 'stays', type: 'message', text: 'stays' },
				] as any,
				aiTabs: [createMockAITab({ id: 'gone' }), createMockAITab({ id: 'stays' })],
			});
			setup([session]);
			const retry = (tabId: string, heldItemId: string) => ({
				key: `agent:${tabId}`,
				sessionId: 'agent',
				tabId,
				outageId: `o-${tabId}`,
				status: 'waiting',
				heldItemId,
			});
			useRetryStore.setState({
				retries: { 'agent:gone': retry('gone', 'q1'), 'agent:stays': retry('stays', 'q2') } as any,
			});

			dispatchPatch(session.id, { liftedTo: pointer, liftedQueueItemIds: ['q1'] });
			await flush();

			expect(getRetryEntry('agent', 'gone')).toBeUndefined();
			expect(getRetryEntry('agent', 'stays')).toBeDefined();
			useRetryStore.setState({ retries: {} });
		});

		it('keeps the queue and its retry when the save fails, and says so', async () => {
			const session = createMockSession({
				id: 'agent',
				executionQueue: [
					{ id: 'q1', timestamp: 1, tabId: 't', type: 'message', text: 'moves' },
				] as any,
				aiTabs: [createMockAITab({ id: 't' })],
			});
			const { setSessions } = setup([session]);
			const retry = { key: 'agent:t', sessionId: 'agent', tabId: 't', heldItemId: 'q1' };
			useRetryStore.setState({ retries: { 'agent:t': { ...retry, status: 'waiting' } } as any });
			for (const fail of [
				() => setMany.mockResolvedValueOnce(false),
				() => setMany.mockRejectedValueOnce(new Error('disk full')),
			]) {
				fail();
				ack.mockClear();
				dispatchPatch(session.id, { liftedTo: pointer, liftedQueueItemIds: ['q1'] });
				await flush();
				expect(ack).toHaveBeenCalledWith('ch', {
					success: false,
					error: expect.stringContaining('Could not save the agent'),
				});
			}
			expect(setSessions).not.toHaveBeenCalled();
			expect(getRetryEntry('agent', 't')).toBeDefined();
			useRetryStore.setState({ retries: {} });
		});

		it('takes nothing off the queue until the save is done', async () => {
			const session = createMockSession({ id: 'agent' });
			const { setSessions } = setup([session]);
			let saved: (ok: boolean) => void = () => {};
			setMany.mockReturnValueOnce(new Promise<boolean>((resolve) => (saved = resolve)));
			dispatchPatch(session.id, { liftedTo: pointer, liftedQueueItemIds: ['q1'] });
			await flush();
			expect(setSessions).not.toHaveBeenCalled();
			saved(true);
			await flush();
			expect(applyUpdate(setSessions, [session])[0].liftedTo).toEqual(pointer);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('refuses a pointer that arrives after main stopped waiting for it', async () => {
			const session = createMockSession({ id: 'agent' });
			const { setSessions } = setup([session]);
			dispatchPatch(session.id, { liftedTo: pointer, liftBy: Date.now() - 1 });
			await flush();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: expect.stringContaining('stopped waiting'),
			});
			expect(setMany).not.toHaveBeenCalled();
			expect(setSessions).not.toHaveBeenCalled();
		});

		it('writes the token source the lift chose with the pointer', async () => {
			const session = createMockSession({ id: 'agent' });
			const { setSessions } = setup([session]);
			const tokenSource = { enableMaestroP: true, maestroPMode: 'interactive' };

			dispatchPatch(session.id, { liftedTo: { ...pointer, tokenSource } });
			await flush();

			expect(applyUpdate(setSessions, [session])[0]).toMatchObject(tokenSource);
		});

		it('rejects a malformed pointer', async () => {
			const session = createMockSession({ id: 'agent' });
			const { setSessions } = setup([session]);

			dispatchPatch(session.id, { liftedTo: { peer: 'build-box' } });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for field 'liftedTo'",
			});
		});

		it('refuses an agent that was already lifted', async () => {
			const session = createMockSession({ id: 'agent', liftedTo: pointer });
			const { setSessions } = setup([session]);

			dispatchPatch(session.id, { liftedTo: { ...pointer, agentId: 'host-2' } });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', { success: false, error: 'Agent was already lifted' });
		});

		it('refuses while a tab runs a turn, so the CLI rolls the host copy back', async () => {
			const session = createMockSession({
				id: 'agent',
				name: 'Docs',
				aiTabs: [createMockAITab({ id: 't1', name: 'Main', state: 'busy' })],
			});
			const { setSessions } = setup([session]);

			dispatchPatch(session.id, { liftedTo: pointer });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: expect.stringContaining('A running turn cannot move'),
			});
		});
	});

	describe('maestro:remoteUpdateSessionConfig fileTreeRoot (maestro-cli files-root)', () => {
		const withDirs = (overrides: Partial<Session> = {}) =>
			createMockSession({
				id: 'session-1',
				cwd: '/work/app',
				projectRoot: '/work/app',
				additionalDirectories: [
					{ path: '/work/shared', read: true, write: false },
					{ path: '/work/off', read: false, write: false },
				],
				fileTree: [{ name: 'old.ts', type: 'file' }],
				fileTreeStats: { fileCount: 1, folderCount: 0, totalSize: 1 },
				...overrides,
			});

		it('points the Files panel at an additional directory and clears the old tree', async () => {
			const sessions = [withDirs()];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { fileTreeRoot: '/work/shared/' });
			await flush();

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.fileTreeRoot).toBe('/work/shared');
			expect(updated.fileTree).toEqual([]);
			expect(updated.fileTreeStats).toBeUndefined();
			expect(setMany).toHaveBeenCalledWith(
				[expect.objectContaining({ id: 'session-1', fileTreeRoot: '/work/shared' })],
				[]
			);
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('returns to the working directory on null', async () => {
			const sessions = [withDirs({ fileTreeRoot: '/work/shared' })];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { fileTreeRoot: null });
			await flush();

			expect(applyUpdate(setSessions, sessions)[0].fileTreeRoot).toBeUndefined();
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('rejects a path that is not a reachable additional directory', async () => {
			const sessions = [withDirs()];
			const { setSessions } = setup(sessions);

			dispatchPatch('session-1', { fileTreeRoot: '/work/off' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(setMany).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'Not an additional directory of this agent: /work/off',
			});
		});

		it('rejects a value that is neither a string nor null', async () => {
			setup([withDirs()]);

			dispatchPatch('session-1', { fileTreeRoot: 42 });
			await flush();

			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: "Invalid value for 'fileTreeRoot'",
			});
		});
	});
});

describe('useAppRemoteEventListeners - Session CWD relocation', () => {
	const ack = vi.fn();
	const setup = (sessions: Session[]) => {
		const res = mountRemoteEventListeners(sessions);
		activeSessionsRef = res.sessionsRef;
		activeSetSessions = res.setSessions;
		return res;
	};
	const dispatchCwd = (sessionId: string, newCwd: string) =>
		dispatchRemoteEvent('maestro:remoteUpdateSessionCwd', {
			sessionId,
			newCwd,
			responseChannel: 'ch',
		});
	const oldLocation = () =>
		createMockSession({
			id: 'session-1',
			aiPid: 0,
			cwd: '/projects/old',
			fullPath: '/projects/old',
			shellCwd: '/projects/old',
			projectRoot: '/projects/old',
			autoRunFolderPath: '/projects/old/.maestro/playbooks',
		});

	beforeEach(() => {
		(window as any).maestro = { process: { sendRemoteUpdateSessionCwdResponse: ack } };
	});

	describe('maestro:remoteUpdateSessionCwd', () => {
		it('refuses to relocate a station pointer even when idle', () => {
			const { setSessions } = setup([
				{
					...oldLocation(),
					liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'remote-1' },
				},
			]);

			dispatchCwd('session-1', '/projects/new');

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: expect.stringContaining('Federation station'),
			});
		});

		it('moves projectRoot and the Auto Run folder along with cwd', () => {
			const sessions = [oldLocation()];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '/projects/new');

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.cwd).toBe('/projects/new');
			expect(updated.fullPath).toBe('/projects/new');
			expect(updated.shellCwd).toBe('/projects/new');
			expect(updated.projectRoot).toBe('/projects/new');
			expect(updated.autoRunFolderPath).toBe('/projects/new/.maestro/playbooks');
			expect(ack).toHaveBeenCalledWith('ch', { success: true });
		});

		it('clears the old file tree so the Files panel reloads from the new directory', () => {
			const sessions = [
				{ ...oldLocation(), fileTree: [{ name: 'stale.ts', type: 'file' as const }] },
			];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '/projects/new');

			expect(applyUpdate(setSessions, sessions)[0].fileTree).toEqual([]);
		});

		// The repair gets the full relocation, not a cwd-only patch: a stale file
		// tree or SSH override would leave the agent split in a different way.
		it('repairs an agent an older --cwd left split when moved back to its projectRoot', () => {
			const sessions = [
				{
					...oldLocation(),
					cwd: '/projects/new',
					fullPath: '/projects/new',
					shellCwd: '/projects/new',
					fileTree: [{ name: 'stale.ts', type: 'file' as const }],
					sessionSshRemoteConfig: {
						enabled: true,
						remoteId: 'remote-1',
						workingDirOverride: '/projects/new',
					},
				},
			];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '/projects/old');

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.cwd).toBe('/projects/old');
			expect(updated.fullPath).toBe('/projects/old');
			expect(updated.shellCwd).toBe('/projects/old');
			expect(updated.projectRoot).toBe('/projects/old');
			expect(updated.sessionSshRemoteConfig?.workingDirOverride).toBe('/projects/old');
			expect(updated.fileTree).toEqual([]);
		});

		it('stores the directory without surrounding whitespace', () => {
			const sessions = [oldLocation()];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '  /projects/new  ');

			const [updated] = applyUpdate(setSessions, sessions);
			expect(updated.cwd).toBe('/projects/new');
			expect(updated.projectRoot).toBe('/projects/new');
		});

		it('refuses while the agent process is running', () => {
			const sessions = [{ ...oldLocation(), aiPid: 4242 }];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '/projects/new');

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'Stop the agent before changing its working directory.',
			});
		});

		it('refuses while the agent is busy even when no process id is recorded', () => {
			const sessions = [{ ...oldLocation(), state: 'busy' as const }];
			const { setSessions } = setup(sessions);

			dispatchCwd('session-1', '/projects/new');

			expect(setSessions).not.toHaveBeenCalled();
			expect(ack).toHaveBeenCalledWith('ch', {
				success: false,
				error: 'Stop the agent before changing its working directory.',
			});
		});
	});
});

describe('useAppRemoteEventListeners - create-agent routing and group defaults', () => {
	const respond = vi.fn();
	const setMany = vi.fn();

	/**
	 * Mount the hook. The store mock tracks what `setSessions` writes, and
	 * `sessionsRef` reads the store the way App's does, so a later read sees it.
	 */
	function setup() {
		const initial = useSessionStore.getState() as { sessions?: Session[] };
		let sessions = initial.sessions ?? [];
		const setSessions = vi.fn((update: Session[] | ((prev: Session[]) => Session[])) => {
			sessions = typeof update === 'function' ? update(sessions) : update;
		});
		vi.mocked(useSessionStore.getState).mockImplementation(
			() => ({ ...initial, sessions, setSessions }) as never
		);
		mountRemoteEventListeners([], {
			sessionsRef: {
				get current() {
					return sessions;
				},
			},
			setSessions,
		});
		return { setSessions };
	}

	/** The agent the handler added, from the updater it handed setSessions. */
	const createdSession = (setSessions: Mock): Session => applyUpdate(setSessions, [])[0];

	function dispatchCreate(toolType: string, config?: Record<string, unknown>, groupId?: string) {
		dispatchRemoteEvent('maestro:remoteCreateSession', {
			name: 'CLI Agent',
			toolType,
			cwd: '/tmp/project',
			groupId,
			config,
			responseChannel: 'ch',
			background: true,
		});
	}

	beforeEach(() => {
		setMany.mockReset().mockResolvedValue(undefined);
		respond.mockReset();
		vi.mocked(useSessionStore.getState).mockReturnValue({ sessions: [], groups: [] } as never);
		(window as any).maestro = {
			agents: { get: vi.fn(async (id: string) => ({ id })) },
			process: { sendRemoteCreateSessionResponse: respond },
			sessions: { setMany },
			stats: { recordSessionCreated: vi.fn() },
		};
	});

	describe('maestro:remoteCreateSession gateway', () => {
		it('persists the routed record before replying, without overwriting it with the create snapshot', async () => {
			setup();
			// Stands in for the tracked save App registers.
			registerSessionPersistenceFlush(async (sessions) => (await setMany(sessions, [])) !== false);
			vi.mocked(applyDefaultAgentTokenProxy).mockImplementationOnce(async (id) => {
				const store = useSessionStore.getState();
				store.setSessions((sessions) =>
					sessions.map((session) =>
						session.id === id
							? {
									...session,
									gatewayUrl: 'http://127.0.0.1:48123/anthropic',
									tokenProxyMode: 'compress',
								}
							: session
					)
				);
			});
			dispatchCreate('claude-code');
			await flush();
			expect(setMany).toHaveBeenLastCalledWith(
				[
					expect.objectContaining({
						gatewayUrl: 'http://127.0.0.1:48123/anthropic',
						tokenProxyMode: 'compress',
					}),
				],
				[]
			);
			expect(respond).toHaveBeenCalledWith(
				'ch',
				expect.objectContaining({ sessionId: expect.any(String) })
			);
			expect(setMany.mock.invocationCallOrder[0]).toBeLessThan(respond.mock.invocationCallOrder[0]);
		});
		it('stores the normalized gateway on the new agent, with no proxy mode', async () => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', { gatewayUrl: 'http://127.0.0.1:8787/' });
			await flush();

			const session = createdSession(setSessions);
			expect(session.gatewayUrl).toBe('http://127.0.0.1:8787');
			expect(session.tokenProxyMode).toBeUndefined();
			expect(respond).toHaveBeenCalledWith('ch', {
				sessionId: session.id,
				seededFromGroup: null,
				skipped: [],
			});
		});

		it('creates the agent with no gateway when none was sent', async () => {
			const { setSessions } = setup();

			dispatchCreate('codex');
			await flush();

			expect(createdSession(setSessions).gatewayUrl).toBeUndefined();
		});

		it('refuses the create when the provider cannot use a gateway', async () => {
			const { setSessions } = setup();

			dispatchCreate('copilot-cli', { gatewayUrl: 'http://127.0.0.1:8787' });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(setMany).not.toHaveBeenCalled();
			expect(respond).toHaveBeenCalledWith('ch', null);
		});

		it('refuses the create when the gateway is not a string', async () => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', { gatewayUrl: 8787 });
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(respond).toHaveBeenCalledWith('ch', null);
		});
	});

	describe('maestro:remoteCreateSession Run on', () => {
		const OLLAMA = {
			id: 'ep-ollama',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		};
		const QWEN = {
			type: 'source',
			endpointId: OLLAMA.id,
			model: 'qwen3:latest',
			contextTokens: 65_536,
		};

		beforeEach(() => {
			vi.mocked(useSettingsStore.getState).mockReturnValue({
				localModelEndpoints: [OLLAMA],
			} as never);
		});
		afterEach(() => {
			vi.mocked(useSettingsStore.getState).mockReturnValue({} as never);
		});

		it('stores the target on the new agent and flushes it to main', async () => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', { runOn: QWEN });
			await flush();

			const session = createdSession(setSessions);
			expect(session.runOn).toEqual(QWEN);
			// The launch reads the target from main's store.
			expect(setMany).toHaveBeenCalledWith([expect.objectContaining({ runOn: QWEN })], []);
			expect(respond).toHaveBeenCalledWith('ch', {
				sessionId: session.id,
				seededFromGroup: null,
				skipped: [],
			});
		});

		it.each([[undefined], [{ type: 'provider' }]])(
			'creates the agent on its provider for %j: no target is stored',
			async (runOn) => {
				const { setSessions } = setup();

				dispatchCreate('claude-code', runOn ? { runOn } : undefined);
				await flush();

				expect(createdSession(setSessions)).not.toHaveProperty('runOn');
			}
		);

		it.each([
			['a provider with no recipe', 'gemini-cli', { runOn: QWEN }],
			[
				'a source id that names nothing',
				'claude-code',
				{ runOn: { ...QWEN, endpointId: 'ep-typo' } },
			],
			[
				'a target with no model',
				'claude-code',
				{ runOn: { type: 'source', endpointId: OLLAMA.id } },
			],
			[
				'a context under the agent minimum',
				'claude-code',
				{ runOn: { ...QWEN, contextTokens: 8192 } },
			],
			['a target that is not an object', 'claude-code', { runOn: 'ep-ollama:qwen3' }],
			[
				'a gateway beside a source target',
				'claude-code',
				{ runOn: QWEN, gatewayUrl: 'http://127.0.0.1:8787' },
			],
		])('refuses the create for %s: no agent is made', async (_name, toolType, config) => {
			const { setSessions } = setup();

			dispatchCreate(toolType, config);
			await flush();

			expect(setSessions).not.toHaveBeenCalled();
			expect(setMany).not.toHaveBeenCalled();
			expect(respond).toHaveBeenCalledWith('ch', null);
		});
	});

	describe('maestro:remoteCreateSession group defaults', () => {
		const GROUP = {
			id: 'group-1',
			name: 'Work',
			emoji: '💼',
			collapsed: false,
			defaults: {
				toolType: 'claude-code',
				customModel: 'opus',
				nudgeMessage: 'Be brief.',
				customEnvVars: { CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'group' },
				customEnvVarsDisabled: { DEBUG: '1' },
				systemOneOptOut: true,
				peerAgents: [{ agentId: 'peer-1', canConsult: true }],
			},
		};

		beforeEach(() => {
			vi.mocked(useSessionStore.getState).mockReturnValue({
				groups: [GROUP],
				sessions: [],
			} as never);
		});
		afterEach(() => {
			vi.mocked(useSessionStore.getState).mockReturnValue({} as never);
		});

		it('starts the agent from the group, and reports the group', async () => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', undefined, 'group-1');
			await flush();

			const session = createdSession(setSessions);
			expect(session).toMatchObject({
				groupId: 'group-1',
				customModel: 'opus',
				nudgeMessage: 'Be brief.',
				customEnvVars: { CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'group' },
				customEnvVarsDisabled: { DEBUG: '1' },
				systemOneOptOut: true,
				peerAgents: [{ agentId: 'peer-1', canConsult: true }],
			});
			expect(respond).toHaveBeenCalledWith('ch', {
				sessionId: session.id,
				seededFromGroup: 'group-1',
				skipped: [],
			});
		});

		it('lets a flag beat the group, key by key for environment variables', async () => {
			const { setSessions } = setup();

			dispatchCreate(
				'claude-code',
				{ customModel: 'sonnet', customEnvVars: { SHARED: 'flag' } },
				'group-1'
			);
			await flush();

			const session = createdSession(setSessions);
			expect(session.customModel).toBe('sonnet');
			expect(session.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '~/.work', SHARED: 'flag' });
			expect(session.nudgeMessage).toBe('Be brief.');
		});

		it('does not hand a provider-bound default to another provider', async () => {
			const { setSessions } = setup();

			dispatchCreate('codex', undefined, 'group-1');
			await flush();

			const session = createdSession(setSessions);
			expect(session).not.toHaveProperty('customModel');
			expect(session.nudgeMessage).toBe('Be brief.');
		});

		it('creates a bare agent in the group for seedFromGroup: false', async () => {
			const { setSessions } = setup();

			dispatchCreate('claude-code', { seedFromGroup: false }, 'group-1');
			await flush();

			const session = createdSession(setSessions);
			expect(session.groupId).toBe('group-1');
			expect(session).not.toHaveProperty('customModel');
			expect(session).not.toHaveProperty('peerAgents');
			expect(respond).toHaveBeenCalledWith('ch', {
				sessionId: session.id,
				seededFromGroup: null,
				skipped: [],
			});
		});

		it('seeds nothing from a group that holds no defaults', async () => {
			vi.mocked(useSessionStore.getState).mockReturnValue({
				groups: [{ ...GROUP, defaults: undefined }],
				sessions: [],
			} as never);
			const { setSessions } = setup();

			dispatchCreate('claude-code', undefined, 'group-1');
			await flush();

			expect(createdSession(setSessions)).not.toHaveProperty('customModel');
			expect(respond).toHaveBeenCalledWith(
				'ch',
				expect.objectContaining({ seededFromGroup: null })
			);
		});
	});
});
