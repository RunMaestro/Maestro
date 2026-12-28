/**
 * Tests for spawnWorktreeAgentAndDispatch, focused on the dedup-mark robustness
 * that keeps sibling watchers from adopting a Maestro-spawned worktree under the
 * wrong parent (PR #946).
 *
 * The helper marks the worktree path as recently-created so the chokidar watcher
 * in useWorktreeHandlers skips it. The race window is the slow stretch between
 * `git worktree add` finishing and the owning session being committed to the
 * store (getBranches / buildWorktreeSession). These tests pin that the RESOLVED
 * path stays marked across that window, including the case where the branch was
 * already attached elsewhere and the path is reassigned to `existingPath`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../renderer/services/git', () => ({
	gitService: {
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

import { spawnWorktreeAgentAndDispatch } from '../../../renderer/utils/worktreeSpawn';
import {
	isRecentlyCreatedWorktreePath,
	clearRecentlyCreatedWorktreePath,
} from '../../../renderer/utils/worktreeDedup';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { BatchRunConfig } from '../../../renderer/types';
import { assembleTurn } from '../../../shared/maestro-lib/turns/assemble';
import { makeContext } from '../../shared/maestro-lib/turns/fixtures';
import { gitService } from '../../../renderer/services/git';

const mockGit = {
	worktreeSetup: vi.fn().mockResolvedValue({ success: true }),
};

const parentSession = {
	id: 'parent-1',
	name: 'Parent',
	cwd: '/repos/repo-a',
	fullPath: '/repos/repo-a',
	projectRoot: '/repos/repo-a',
	toolType: 'claude-code' as const,
	groupId: 'group-1',
	inputMode: 'ai' as const,
	state: 'idle',
	worktreeConfig: { basePath: '/shared/worktrees', watchEnabled: true },
	aiTabs: [],
	aiLogs: [],
	shellLogs: [],
	workLog: [],
	executionQueue: [],
	closedTabHistory: [],
	filePreviewTabs: [],
	unifiedTabOrder: [],
	unifiedClosedTabHistory: [],
} as any;

function makeConfig(): BatchRunConfig {
	return {
		documents: [],
		prompt: 'do the thing',
		worktreeTarget: {
			mode: 'create-new',
			newBranchName: 'feat-autorun',
			baseBranch: 'main',
			createPROnCompletion: false,
		},
	} as any;
}

beforeEach(() => {
	vi.clearAllMocks();
	idCounter = 0;
	mockGit.worktreeSetup.mockResolvedValue({ success: true });
	useSessionStore.setState({
		sessions: [parentSession],
		activeSessionId: 'parent-1',
		sessionsLoaded: true,
	} as any);
	useSettingsStore.setState({
		defaultSaveToHistory: true,
		defaultShowThinking: 'off',
	} as any);
	if (!(window.maestro as any).git) (window.maestro as any).git = {};
	Object.assign((window.maestro as any).git, mockGit);
});

afterEach(() => {
	// Clear any marks left behind so tests don't leak state into each other.
	clearRecentlyCreatedWorktreePath('/shared/worktrees/feat-autorun');
	clearRecentlyCreatedWorktreePath('/repos/other-checkout/feat-autorun');
});

describe('spawnWorktreeAgentAndDispatch dedup-mark robustness', () => {
	it('leaves the created worktree path marked after the spawn completes', async () => {
		await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		// The mark must still be live once the helper returns: the chokidar
		// discovery for the new directory fires asynchronously and must find it.
		expect(isRecentlyCreatedWorktreePath('/shared/worktrees/feat-autorun')).toBe(true);
	});

	it('marks the RESOLVED existing path (not just the requested path) when the branch was already attached elsewhere', async () => {
		// Regression: previously the requested-path mark was cleared and the path
		// reassigned to existingPath WITHOUT re-marking, leaving the real worktree
		// path unprotected so a sibling watcher could adopt it.
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: '/repos/other-checkout/feat-autorun',
		});

		await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(isRecentlyCreatedWorktreePath('/repos/other-checkout/feat-autorun')).toBe(true);
	});

	it('says it opened an existing worktree, unless the launch asked for quiet', async () => {
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: '/repos/other-checkout/feat-autorun',
		});
		const notices = () =>
			vi
				.mocked(notifyToast)
				.mock.calls.filter(([toast]) => toast.title === 'Worktree Already Existed').length;
		const before = notices();

		const quiet = makeConfig();
		quiet.worktreeTarget = { ...quiet.worktreeTarget!, quiet: true };
		await spawnWorktreeAgentAndDispatch(parentSession, quiet);
		expect(notices()).toBe(before);

		await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());
		expect(notices()).toBe(before + 1);
	});

	it('does not leave the path marked when worktree creation fails', async () => {
		mockGit.worktreeSetup.mockResolvedValue({ success: false, error: 'boom' });

		const result = await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(result).toBeNull();
		expect(isRecentlyCreatedWorktreePath('/shared/worktrees/feat-autorun')).toBe(false);
	});
});

describe('spawnWorktreeAgentAndDispatch parent-scoped reuse', () => {
	const resolvedPath = '/repos/other-checkout/feat-autorun';

	function childAt(parentId: string, id: string) {
		return {
			id,
			name: 'feat-autorun',
			cwd: resolvedPath,
			fullPath: resolvedPath,
			projectRoot: resolvedPath,
			parentSessionId: parentId,
			worktreeBranch: 'feat-autorun',
			state: 'idle',
			toolType: 'claude-code' as const,
			inputMode: 'ai' as const,
			aiTabs: [],
			aiLogs: [],
			shellLogs: [],
			workLog: [],
			executionQueue: [],
			closedTabHistory: [],
			filePreviewTabs: [],
			unifiedTabOrder: [],
			unifiedClosedTabHistory: [],
		} as any;
	}

	it('does NOT dispatch onto a same-repo sibling child at the resolved path; builds a fresh child for the launching parent', async () => {
		// A sibling agent (parent-2) already owns a child at the resolved worktree
		// path. Reusing it would attribute parent-1's Auto Run to parent-2, the
		// exact wrong-parent bug this flow prevents.
		useSessionStore.setState({
			sessions: [parentSession, childAt('parent-2', 'sibling-child')],
			activeSessionId: 'parent-1',
			sessionsLoaded: true,
		} as any);
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: resolvedPath,
		});

		const result = await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(result).not.toBe('sibling-child');
		const created = useSessionStore.getState().sessions.find((s) => s.id === result);
		expect(created?.parentSessionId).toBe('parent-1');
		expect(created?.cwd).toBe(resolvedPath);
	});

	it('refuses to duplicate into a worktree a BUSY sibling is already running in', async () => {
		// A sibling (parent-2) owns a BUSY child at the resolved path. Reuse is
		// parent-scoped so parent-1 won't adopt it, but building a second child and
		// dispatching there would put two agents in the same checkout - bail instead.
		const busySibling = { ...childAt('parent-2', 'busy-sibling'), state: 'busy' };
		useSessionStore.setState({
			sessions: [parentSession, busySibling],
			activeSessionId: 'parent-1',
			sessionsLoaded: true,
		} as any);
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: resolvedPath,
		});

		const result = await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(result).toBeNull();
		// No new child was created for parent-1.
		const created = useSessionStore
			.getState()
			.sessions.filter((s) => s.parentSessionId === 'parent-1');
		expect(created).toHaveLength(0);
	});

	it('DOES reuse an existing child owned by the launching parent', async () => {
		useSessionStore.setState({
			sessions: [parentSession, childAt('parent-1', 'own-child')],
			activeSessionId: 'parent-1',
			sessionsLoaded: true,
		} as any);
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: resolvedPath,
		});

		const result = await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(result).toBe('own-child');
	});
});

describe('Grok worktree turn configuration', () => {
	it.each([undefined, 'ssh-grok'])('assembles a fresh child on host %s', async (remoteId) => {
		const parent = {
			...parentSession,
			toolType: 'grok',
			customPath: '/tools/custom grok',
			customArgs: '--max-turns 3',
			customEnvVars: { GROK_HOME: '/accounts/selected' },
			customModel: 'grok-4.5',
			customEffort: 'low',
			activeTabId: 'selected-tab',
			aiTabs: [
				{
					id: 'selected-tab',
					agentSessionId: 'parent-native',
					customModel: 'grok-composer-2.5-fast',
					customEffort: 'high',
					permissionMode: 'readonly',
					readOnlyMode: true,
				},
			],
			sessionSshRemoteConfig: remoteId
				? { enabled: true, remoteId, workingDirOverride: parentSession.cwd }
				: undefined,
		};
		const before = structuredClone(parent);
		useSessionStore.setState({ sessions: [parent] });
		const config = makeConfig();
		config.worktreeTarget = { mode: 'existing-closed', worktreePath: '/shared/worktrees/grok' };
		const id = await spawnWorktreeAgentAndDispatch(parent, config);
		const child = useSessionStore.getState().sessions.find((session) => session.id === id)!;
		expect(child.toolType).toBe('grok');
		expect(child.cwd).toBe('/shared/worktrees/grok');
		expect(child.aiTabs[0].agentSessionId).toBeNull();
		expect(gitService.getBranches).toHaveBeenCalledWith(child.cwd, remoteId);

		// Exercise the shared send consumer with the registered child, not a copied request.
		const assembled = assembleTurn(
			child,
			child.aiTabs[0],
			{ text: 'inspect changes' },
			makeContext('grok', { command: child.customPath! })
		);
		expect(assembled.ok).toBe(true);
		if (!assembled.ok) throw new Error(assembled.message);
		expect(assembled.turn).toMatchObject({
			settings: { provider: 'grok', model: 'grok-composer-2.5-fast', effort: 'high' },
			permissionMode: 'readonly',
			resumeSessionId: undefined,
			launch: {
				command: '/tools/custom grok',
				remoteCommand: '/tools/custom grok',
				cwd: child.cwd,
				sessionCustomEnvVars: { GROK_HOME: '/accounts/selected' },
				isResuming: false,
				readOnlyMode: true,
				sshRemoteConfig: remoteId
					? { enabled: true, remoteId, workingDirOverride: child.cwd }
					: undefined,
			},
		});
		expect(assembled.turn.launch.args).toEqual(
			expect.arrayContaining([
				'-m',
				'grok-composer-2.5-fast',
				'--reasoning-effort',
				'high',
				'--max-turns',
				'3',
				'--permission-mode',
				'plan',
			])
		);
		expect(assembled.turn.launch.args).not.toContain('--resume');
		expect(assembled.turn.launch.args).not.toContain('--always-approve');
		expect(parent).toEqual(before);
		expect(mockGit.worktreeSetup).not.toHaveBeenCalled();
	});
});

describe('spawnWorktreeAgentAndDispatch lifecycle recording', () => {
	it('records the new worktree agent in session_lifecycle as a worktree', async () => {
		vi.mocked(window.maestro.stats.recordSessionCreated).mockClear();

		const result = await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(result).toBeTruthy();
		expect(window.maestro.stats.recordSessionCreated).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: result, isWorktree: true })
		);
	});

	it('records nothing when it reuses an existing child', async () => {
		vi.mocked(window.maestro.stats.recordSessionCreated).mockClear();
		const resolvedPath = '/repos/other-checkout/feat-autorun';
		useSessionStore.setState({
			sessions: [
				parentSession,
				{
					id: 'own-child',
					name: 'feat-autorun',
					cwd: resolvedPath,
					fullPath: resolvedPath,
					projectRoot: resolvedPath,
					parentSessionId: 'parent-1',
					worktreeBranch: 'feat-autorun',
					state: 'idle',
					toolType: 'claude-code',
					inputMode: 'ai',
					aiTabs: [],
				},
			],
			activeSessionId: 'parent-1',
			sessionsLoaded: true,
		} as any);
		mockGit.worktreeSetup.mockResolvedValue({
			success: true,
			alreadyExisted: true,
			existingPath: resolvedPath,
		});

		await spawnWorktreeAgentAndDispatch(parentSession, makeConfig());

		expect(window.maestro.stats.recordSessionCreated).not.toHaveBeenCalled();
	});
});
