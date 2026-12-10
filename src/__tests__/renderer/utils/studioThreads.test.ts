import { describe, expect, it } from 'vitest';
import {
	buildProviderHandoffContext,
	collectProjectFolders,
	deriveConversationTitle,
	effectiveSessionSshRemoteId,
	findReusableEmptyThread,
	groupConversationsByProject,
	isArchivedConversation,
	isConversationSession,
	isDefaultConversationName,
	makeUniqueConversationName,
	projectFolderKey,
	resolveDefaultConversationProvider,
} from '../../../renderer/utils/studioThreads';
import type { LogEntry, Session } from '../../../renderer/types';

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 's-1',
		name: 'Agent One',
		toolType: 'claude-code',
		state: 'idle',
		cwd: 'C:\\Projects\\Maestro',
		fullPath: 'C:\\Projects\\Maestro',
		projectRoot: 'C:\\Projects\\Maestro',
		createdAt: 1000,
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 3001,
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: 'C:\\Projects\\Maestro',
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [
			{
				id: 'tab-1',
				agentSessionId: null,
				name: null,
				starred: false,
				logs: [],
				inputValue: '',
				stagedImages: [],
				createdAt: 1000,
				state: 'idle',
			},
		],
		activeTabId: 'tab-1',
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		isGitRepo: true,
		...overrides,
	} as Session;
}

describe('studioThreads helpers', () => {
	it('identifies conversation sessions vs long-lasting agents', () => {
		expect(isConversationSession(makeSession())).toBe(false);
		expect(isConversationSession(makeSession({ sessionKind: 'agent' }))).toBe(false);
		expect(isConversationSession(makeSession({ sessionKind: 'conversation' }))).toBe(true);
		expect(isConversationSession(undefined)).toBe(false);
	});

	it('generates unique placeholder names and detects them for auto-titling', () => {
		expect(isDefaultConversationName('New thread')).toBe(true);
		expect(isDefaultConversationName('New thread 3')).toBe(true);
		expect(isDefaultConversationName('Fix login race')).toBe(false);

		const existing = [
			makeSession({ id: '1', name: 'New thread' }),
			makeSession({ id: '2', name: 'New thread 2' }),
		];
		expect(makeUniqueConversationName(existing)).toBe('New thread 3');
	});

	it('derives clean titles from the first prompt without colliding', () => {
		const existing = [makeSession({ id: '1', name: 'Refactor auth middleware' })];
		expect(deriveConversationTitle('### Refactor auth middleware\nmore details', [])).toBe(
			'Refactor auth middleware'
		);
		expect(deriveConversationTitle('Refactor auth middleware', existing)).toBe(
			'Refactor auth middleware 2'
		);
		expect(deriveConversationTitle('/compact', existing)).toBeNull();
		expect(deriveConversationTitle('   \n  ', existing)).toBeNull();
	});

	it('reuses an existing empty default thread in the same folder', () => {
		const emptyThread = makeSession({
			id: 'empty-1',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: 'C:\\Projects\\Maestro',
		});
		const startedThread = makeSession({
			id: 'started-1',
			name: 'New thread 2',
			sessionKind: 'conversation',
			projectRoot: 'C:\\Projects\\Maestro',
			aiTabs: [
				{
					id: 'tab-1',
					agentSessionId: 'sess-1',
					name: null,
					starred: false,
					logs: [{ id: 'u1', timestamp: 1, source: 'user', text: 'Hi' }],
					inputValue: '',
					stagedImages: [],
					createdAt: 1000,
					state: 'idle',
				},
			],
		});
		expect(
			findReusableEmptyThread([startedThread, emptyThread], 'c:\\projects\\maestro\\')?.id
		).toBe('empty-1');
		expect(findReusableEmptyThread([startedThread], 'C:\\Projects\\Maestro')).toBeUndefined();
		// Never reuse remote/SSH, lifted, different-cwd, or other-window threads
		const sshThread = makeSession({
			id: 'ssh-empty',
			name: 'New thread',
			sessionKind: 'conversation',
			cwd: 'C:\\Projects\\Maestro',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		});
		const liftedThread = makeSession({
			id: 'lifted-empty',
			name: 'New thread',
			sessionKind: 'conversation',
			cwd: 'C:\\Projects\\Maestro',
			liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
		});
		const differentCwdThread = makeSession({
			id: 'subdir-empty',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: 'C:\\Projects\\Maestro',
			cwd: 'C:\\Projects\\Maestro\\packages\\app',
		});
		expect(
			findReusableEmptyThread(
				[sshThread, liftedThread, differentCwdThread],
				'C:\\Projects\\Maestro'
			)
		).toBeUndefined();
		expect(
			findReusableEmptyThread([emptyThread], 'C:\\Projects\\Maestro', () => false)
		).toBeUndefined();
	});

	it('resolves the default CLI honoring saved preference when available', () => {
		const agents = [
			{ id: 'terminal', available: true },
			{ id: 'codex', available: true },
			{ id: 'claude-code', available: true },
			{ id: 'omp', available: false },
		];
		expect(resolveDefaultConversationProvider('codex', agents)).toBe('codex');
		expect(resolveDefaultConversationProvider('omp', agents)).toBe('claude-code');
		expect(resolveDefaultConversationProvider(null, agents)).toBe('claude-code');
		expect(
			resolveDefaultConversationProvider('codex', [{ id: 'terminal', available: true }], true)
		).toBeNull();
		expect(resolveDefaultConversationProvider('codex', [], false)).toBe('codex');
	});

	it('collects deduplicated project folders across saved projects, threads, and local agents', () => {
		const sessions = [
			makeSession({
				id: 't1',
				sessionKind: 'conversation',
				projectRoot: 'C:\\Projects\\Maestro',
				createdAt: 5000,
			}),
			makeSession({
				id: 'a1',
				projectRoot: 'c:\\projects\\maestro',
				createdAt: 2000,
			}),
			makeSession({
				id: 'a2',
				projectRoot: 'C:\\Projects\\Other',
				createdAt: 3000,
			}),
			makeSession({
				id: 'remote',
				projectRoot: '/srv/remote',
				sshRemoteId: 'ssh-1',
				createdAt: 9999,
			}),
		];
		const folders = collectProjectFolders(sessions, ['C:\\Projects\\PinnedEmpty']);
		expect(folders.map((f) => f.name)).toEqual(['Maestro', 'Other', 'PinnedEmpty']);
		expect(folders[0].threadCount).toBe(1);
		expect(folders[0].agentCount).toBe(1);
	});

	it('groups conversations by project and keeps saved empty projects visible', () => {
		const conversations = [
			makeSession({
				id: 't1',
				name: 'Old thread',
				sessionKind: 'conversation',
				projectRoot: 'C:\\Projects\\Maestro',
				createdAt: 1000,
			}),
			makeSession({
				id: 't2',
				name: 'Newer thread',
				sessionKind: 'conversation',
				projectRoot: 'C:\\Projects\\Maestro',
				createdAt: 4000,
			}),
		];
		const groups = groupConversationsByProject(conversations, ['C:\\Projects\\EmptyProj']);
		expect(groups.map((g) => g.name)).toEqual(['Maestro', 'EmptyProj']);
		expect(groups[0].threads.map((t) => t.id)).toEqual(['t2', 't1']);
		expect(groups[1].threads).toEqual([]);
	});

	it('builds compact handoff context from conversational turns and skips thinking/tool noise', () => {
		const logs: LogEntry[] = [
			{ id: '1', timestamp: 1, source: 'system', text: 'Started' },
			{ id: '2', timestamp: 2, source: 'user', text: 'Find the bug in auth.ts' },
			{ id: '3', timestamp: 3, source: 'thinking', text: 'hmm' },
			{ id: '4', timestamp: 4, source: 'stdout', text: 'Found a missing null check on line 42.' },
		];
		const handoff = buildProviderHandoffContext(logs, 'claude-code', 'codex');
		expect(handoff).toContain('Claude Code');
		expect(handoff).toContain('Codex');
		expect(handoff).toContain('Find the bug in auth.ts');
		expect(handoff).toContain('Found a missing null check on line 42.');
		expect(handoff).not.toContain('hmm');
	});

	it('excludes archived conversations from active project groups, counts, and reusable empty threads', () => {
		const active = makeSession({
			id: 't-active',
			name: 'Active thread',
			sessionKind: 'conversation',
			projectRoot: 'C:\\Projects\\Maestro',
			createdAt: 2000,
		});
		const archived = makeSession({
			id: 't-archived',
			name: 'New thread',
			sessionKind: 'conversation',
			archivedAt: 3000,
			projectRoot: 'C:\\Projects\\Maestro',
			cwd: 'C:\\Projects\\Maestro',
			createdAt: 1000,
		});
		expect(isArchivedConversation(active)).toBe(false);
		expect(isArchivedConversation(archived)).toBe(true);
		expect(isArchivedConversation(makeSession({ archivedAt: 1234 }))).toBe(false);

		const groups = groupConversationsByProject([active, archived], []);
		expect(groups).toHaveLength(1);
		expect(groups[0].threads.map((t) => t.id)).toEqual(['t-active']);

		const folders = collectProjectFolders([active, archived], []);
		expect(folders[0].threadCount).toBe(1);

		expect(findReusableEmptyThread([archived], 'C:\\Projects\\Maestro')).toBeUndefined();
	});

	it('honors explicit SSH disable over stale sshRemoteId and preserves literal backslashes for SSH paths', () => {
		const disabledSsh = makeSession({
			id: 't-local-again',
			sessionKind: 'conversation',
			projectRoot: 'C:\\Projects\\Maestro',
			cwd: 'C:\\Projects\\Maestro',
			sshRemoteId: 'old-remote',
			sessionSshRemoteConfig: { enabled: false, remoteId: null },
		});
		expect(effectiveSessionSshRemoteId(disabledSsh)).toBeUndefined();
		const localGroups = groupConversationsByProject([disabledSsh], []);
		expect(localGroups[0].sshRemoteId).toBeUndefined();

		const sshSlash = makeSession({
			id: 't-ssh-slash',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: '/work/a/b',
			cwd: '/work/a/b',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'rem-1' },
		});
		const sshBackslash = makeSession({
			id: 't-ssh-backslash',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: '/work/a\\b',
			cwd: '/work/a\\b',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'rem-1' },
		});
		expect(projectFolderKey('/work/a\\b', true)).not.toBe(projectFolderKey('/work/a/b', true));
		const sshGroups = groupConversationsByProject([sshSlash, sshBackslash], []);
		expect(sshGroups).toHaveLength(2);
		expect(
			findReusableEmptyThread([sshSlash, sshBackslash], '/work/a\\b', undefined, 'rem-1')?.id
		).toBe('t-ssh-backslash');

		const sshOverride = makeSession({
			id: 't-ssh-override',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: '/work/old',
			cwd: '/work/old',
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'rem-1',
				workingDirOverride: '/work/new',
			},
		});
		const overrideGroups = groupConversationsByProject([sshOverride], []);
		expect(overrideGroups[0].path).toBe('/work/new');
		expect(findReusableEmptyThread([sshOverride], '/work/old', undefined, 'rem-1')).toBeUndefined();
		expect(findReusableEmptyThread([sshOverride], '/work/new', undefined, 'rem-1')?.id).toBe(
			't-ssh-override'
		);

		// Preserve literal trailing spaces in SSH paths while keeping local path trimming.
		const sshPlain = makeSession({
			id: 't-ssh-plain',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: '/srv/team',
			cwd: '/srv/team',
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'rem-1',
				workingDirOverride: '/srv/team',
			},
		});
		const sshTrailingSpace = makeSession({
			id: 't-ssh-space',
			name: 'New thread',
			sessionKind: 'conversation',
			projectRoot: '/srv/team',
			cwd: '/srv/team',
			sessionSshRemoteConfig: {
				enabled: true,
				remoteId: 'rem-1',
				workingDirOverride: '/srv/team ',
			},
		});
		expect(projectFolderKey('/srv/team ', true)).toBe('/srv/team ');
		expect(projectFolderKey('/srv/team ', true)).not.toBe(projectFolderKey('/srv/team', true));
		expect(projectFolderKey('  C:\\Projects\\Maestro  ', false)).toBe('c:/projects/maestro');
		const spacedGroups = groupConversationsByProject([sshPlain, sshTrailingSpace], []);
		expect(spacedGroups).toHaveLength(2);
		expect(spacedGroups.map((g) => g.path).sort()).toEqual(['/srv/team', '/srv/team ']);
		expect(
			findReusableEmptyThread([sshPlain, sshTrailingSpace], '/srv/team ', undefined, 'rem-1')?.id
		).toBe('t-ssh-space');
	});
});
