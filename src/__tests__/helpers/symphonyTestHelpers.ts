import { vi } from 'vitest';
import type { App, BrowserWindow } from 'electron';
import type { SymphonyHandlerDependencies } from '../../main/ipc/handlers/symphony';
import { DEFAULT_CONTRIBUTOR_STATS } from '../../shared/symphony-constants';
import type {
	ActiveContribution,
	ContributorStats,
	SymphonyIssue,
	SymphonyRegistry,
	SymphonyState,
} from '../../shared/symphony-types';

export interface MockSymphonyDepsBundle {
	mockApp: App;
	mockMainWindow: BrowserWindow;
	mockSessionsStore: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
	mockSettingsStore: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
	mockDeps: SymphonyHandlerDependencies;
}

export function createSymphonyDeps(userDataPath = '/mock/userData'): MockSymphonyDepsBundle {
	const mockApp = {
		getPath: vi.fn().mockReturnValue(userDataPath),
	} as unknown as App;

	const mockMainWindow = {
		isDestroyed: vi.fn().mockReturnValue(false),
		webContents: {
			send: vi.fn(),
			isDestroyed: vi.fn().mockReturnValue(false),
		},
	} as unknown as BrowserWindow;

	const mockSessionsStore = {
		get: vi.fn().mockReturnValue([]),
		set: vi.fn(),
	};

	const mockSettingsStore = {
		get: vi.fn().mockReturnValue([]),
		set: vi.fn(),
	};

	const mockDeps: SymphonyHandlerDependencies = {
		app: mockApp,
		getMainWindow: () => mockMainWindow,
		sessionsStore: mockSessionsStore as any,
		settingsStore: mockSettingsStore as any,
	};

	return { mockApp, mockMainWindow, mockSessionsStore, mockSettingsStore, mockDeps };
}

export function execOk(stdout = '', stderr = '') {
	return { stdout, stderr, exitCode: 0 };
}

export function execFail(stderr = 'error', exitCode = 1, stdout = '') {
	return { stdout, stderr, exitCode };
}

/** What `fs` rejects with when a file is not there: the code is what callers test. */
export function fileMissingError(): NodeJS.ErrnoException {
	return Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
}

export type ExecResult = { stdout: string; stderr: string; exitCode: number };

export interface GitExecRoutes {
	ghAuth?: ExecResult;
	gitClone?: ExecResult;
	gitCheckout?: ExecResult;
	gitSymbolicRef?: ExecResult;
	gitRevList?: ExecResult;
	gitRevParse?: ExecResult;
	gitPush?: ExecResult;
	ghPrCreate?: ExecResult;
	ghPrReady?: ExecResult;
	ghPrComment?: ExecResult;
	fallback?: ExecResult;
}

export function createGitExecImpl(routes: GitExecRoutes = {}) {
	return async (cmd: string, args?: string[]) => {
		const a0 = args?.[0];
		const a1 = args?.[1];
		if (cmd === 'gh' && a0 === 'auth') return routes.ghAuth ?? execOk('Logged in to github.com');
		if (cmd === 'git' && a0 === 'clone') return routes.gitClone ?? execOk();
		if (cmd === 'git' && a0 === 'checkout') return routes.gitCheckout ?? execOk();
		if (cmd === 'git' && a0 === 'symbolic-ref') {
			return routes.gitSymbolicRef ?? execOk('refs/remotes/origin/main');
		}
		if (cmd === 'git' && a0 === 'rev-list') return routes.gitRevList ?? execOk('1');
		if (cmd === 'git' && a0 === 'rev-parse') {
			return routes.gitRevParse ?? execOk('symphony/issue-1-test');
		}
		if (cmd === 'git' && a0 === 'push') return routes.gitPush ?? execOk();
		if (cmd === 'gh' && a0 === 'pr' && a1 === 'create') {
			return routes.ghPrCreate ?? execOk('https://github.com/test-owner/test-repo/pull/1');
		}
		if (cmd === 'gh' && a0 === 'pr' && a1 === 'ready') return routes.ghPrReady ?? execOk();
		if (cmd === 'gh' && a0 === 'pr' && a1 === 'comment') return routes.ghPrComment ?? execOk();
		return routes.fallback ?? execOk();
	};
}

export function mockGitHubJson(
	data: unknown,
	opts: { ok?: boolean; status?: number; statusText?: string } = {}
) {
	return {
		ok: opts.ok ?? true,
		status: opts.status ?? 200,
		statusText: opts.statusText ?? 'OK',
		json: async () => data,
	};
}

export function readWrittenState<T = SymphonyState>(
	writeFileMock: ReturnType<typeof vi.fn> | { mock: { calls: unknown[][] } },
	matchPath = 'symphony-state.json'
): T {
	const calls = writeFileMock.mock.calls;
	const hit =
		[...calls].reverse().find((c) => typeof c[0] === 'string' && c[0].includes(matchPath)) ??
		calls[calls.length - 1];
	if (!hit) {
		throw new Error(`No fs.writeFile call found matching "${matchPath}"`);
	}
	return JSON.parse(hit[1] as string) as T;
}

export function createSymphonyStats(overrides: Partial<ContributorStats> = {}): ContributorStats {
	return {
		...DEFAULT_CONTRIBUTOR_STATS,
		repositoriesContributed: [],
		...overrides,
	};
}

export function createSymphonyState(
	overrides: Partial<{
		active: unknown[];
		history: unknown[];
		stats: Partial<ContributorStats>;
	}> = {}
): SymphonyState {
	return {
		active: (overrides.active ?? []) as ActiveContribution[],
		history: (overrides.history ?? []) as SymphonyState['history'],
		stats: createSymphonyStats(overrides.stats),
	};
}

export function createMockRegistry(overrides: Partial<SymphonyRegistry> = {}): SymphonyRegistry {
	return {
		schemaVersion: '1.0',
		lastUpdated: new Date().toISOString(),
		repositories: [
			{
				slug: 'test-owner/test-repo',
				name: 'Test Repository',
				description: 'A test repository for Symphony',
				url: 'https://github.com/test-owner/test-repo',
				category: 'developer-tools',
				maintainer: { name: 'Test Maintainer' },
				isActive: true,
				addedAt: new Date().toISOString(),
			},
		],
		...overrides,
	};
}

export function createMockIssue(overrides: Partial<SymphonyIssue> = {}): SymphonyIssue {
	return {
		number: 1,
		title: 'Test Issue',
		body: '- `docs/task.md`\n- `docs/setup.md`',
		url: 'https://api.github.com/repos/test-owner/test-repo/issues/1',
		htmlUrl: 'https://github.com/test-owner/test-repo/issues/1',
		author: 'test-author',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		documentPaths: [
			{ name: 'task.md', path: 'docs/task.md', isExternal: false },
			{ name: 'setup.md', path: 'docs/setup.md', isExternal: false },
		],
		status: 'available',
		...overrides,
	};
}

export function createGitHubIssueResponse(
	issues: Partial<SymphonyIssue>[] = [createMockIssue()]
): unknown[] {
	return issues.map((issue, index) => ({
		number: issue.number ?? index + 1,
		title: issue.title ?? `Test Issue ${index + 1}`,
		body: issue.body ?? '- `docs/task.md`',
		url: issue.url ?? `https://api.github.com/repos/test-owner/test-repo/issues/${index + 1}`,
		html_url: issue.htmlUrl ?? `https://github.com/test-owner/test-repo/issues/${index + 1}`,
		user: { login: issue.author ?? 'test-author' },
		created_at: issue.createdAt ?? new Date().toISOString(),
		updated_at: issue.updatedAt ?? new Date().toISOString(),
	}));
}

export function makeGitHubRawIssue(overrides: Record<string, unknown> = {}) {
	return {
		number: 1,
		title: 'Test',
		body: '',
		url: 'https://api.github.com/repos/owner/repo/issues/1',
		html_url: 'https://github.com/owner/repo/issues/1',
		user: { login: 'user' },
		created_at: '2024-01-01',
		updated_at: '2024-01-01',
		...overrides,
	};
}
