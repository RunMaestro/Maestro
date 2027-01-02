/**
 * Tests for the Git IPC handlers
 *
 * These tests verify the Git-related IPC handlers that provide
 * git operations used across the application.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { withPlatform } from '../../../helpers/pathExpect';
import { registerGitHandlers } from '../../../../main/ipc/handlers/git';
import {
	invalidateGitRemoteCache,
	invalidateLocalGitLogCache,
} from '../../../../main/ipc/handlers/git/read';
import { invalidateDefaultBranchCache } from '../../../../main/ipc/handlers/git/branch';
import * as execFile from '../../../../main/utils/execFile';
import * as remoteGit from '../../../../main/utils/remote-git';
import * as remoteFs from '../../../../main/utils/remote-fs';
import * as cliDetection from '../../../../main/utils/cliDetection';
import * as sshCommandBuilder from '../../../../main/utils/ssh-command-builder';
import * as shellPathModule from '../../../../main/runtime/getShellPath';
import { logger } from '../../../../main/utils/logger';
import fsPromises from 'fs/promises';
import chokidar from 'chokidar';
import {
	markWorktreeCreatedByMaestro,
	isWorktreeCreatedByMaestro,
	clearWorktreeCreationMarks,
} from '../../../../main/ipc/handlers/git/worktreeCreationMarks';
import { captureException } from '../../../../main/utils/sentry';
import path from 'path';
import type { SshRemoteConfig } from '../../../../shared/types';

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// Mock the execFile module
vi.mock('../../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
	execFileBufferNoThrow: vi.fn(),
	execFileStreaming: vi.fn(),
}));

// Mock the SSH command builder (used by the streaming git:runCommand path)
vi.mock('../../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	// The real execSshCommand runs the mocked execFileNoThrow.
	...(await importOriginal<typeof import('../../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn().mockResolvedValue({ command: 'ssh', args: ['host', 'git push'] }),
}));

// Mock the web-desktop bridge fanout so we can assert that worktree watcher
// events reach browser clients even when no desktop window is available.
const { mockBroadcastBridgeEvent } = vi.hoisted(() => ({
	mockBroadcastBridgeEvent: vi.fn(),
}));
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: mockBroadcastBridgeEvent,
}));

// Mock the cliDetection module
vi.mock('../../../../main/utils/cliDetection', () => ({
	resolveGhPath: vi.fn().mockResolvedValue('gh'),
	getCachedGhStatus: vi.fn().mockReturnValue(null),
	setCachedGhStatus: vi.fn(),
	getExpandedEnv: vi.fn().mockReturnValue({ PATH: '/expanded/path:/usr/bin' }),
}));

// Mock fs/promises
vi.mock('fs/promises', () => ({
	default: {
		access: vi.fn(),
		readdir: vi.fn(),
		readFile: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
		rmdir: vi.fn(),
		// stat: resolves by default so every scanned subdirectory looks like it
		// carries a `.git` entry and the git-based classification below runs.
		// Tests for the precheck itself reject for specific paths.
		stat: vi.fn().mockResolvedValue({}),
		// realpath: identity by default so symlink-resolution paths in scanWorktreeDirectory
		// and the chokidar discovery validator behave like a no-op in tests. Individual
		// tests can override this via vi.mocked(fs.realpath).mockResolvedValue(...) to
		// exercise the symlink-resolution behavior.
		// Separators are normalized to '/' so that on Windows, product paths built with
		// path.join (backslashes) compare equal to the POSIX paths returned by the mocked
		// `git rev-parse --show-toplevel`. On POSIX this is a no-op.
		realpath: vi.fn().mockImplementation(async (p: string) => String(p).replace(/\\/g, '/')),
	},
}));

// Mock chokidar
vi.mock('chokidar', () => ({
	default: {
		watch: vi.fn(() => ({
			on: vi.fn().mockReturnThis(),
			close: vi.fn().mockResolvedValue(undefined),
		})),
	},
}));

// Mock gitSettingsStore
vi.mock('../../../../main/services/gitSettingsStore', () => ({
	gitSettingsStore: {
		get: vi.fn(),
	},
}));

// Mock getShellPath
vi.mock('../../../../shared/maestro-lib/launch/getShellPath', () => ({
	getShellPath: vi.fn().mockResolvedValue('/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'),
}));

// Mock worktree-stale so unlinkDir / removeWorktree unit tests do not read the live host agent-runs ledger.
vi.mock('../../../../main/agent-run/worktree-stale', () => ({
	markStaleForDeletedWorktreeUsingStore: vi.fn(() => []),
}));

// Mock remote-git
vi.mock('../../../../main/utils/remote-git', () => ({
	execGitRemote: vi.fn(),
	execGit: vi.fn(),
	execGitReadOnly: vi.fn(),
	execShellRemote: vi.fn(),
	pollGitStatusRemote: vi.fn(),
	isGitTimeout: (result: { exitCode: number | string }) => result.exitCode === 'ETIMEDOUT',
	listWorktreesRemote: vi.fn(),
	listWorktreesWithPathsRemote: vi.fn(),
	scanWorktreeDirectoryRemote: vi.fn(),
	resolveWorktreePathsRemote: vi.fn(),
	resolveWorktreeAliasesRemote: vi.fn(),
}));

// The branch-switch guard has its own suite (branch-switch-guard.test.ts). Its
// rev-parse calls would shift every ordered execFileNoThrow mock here.
const { mockBranchSwitchBlocker, mockBeginRemoteSync } = vi.hoisted(() => ({
	mockBranchSwitchBlocker: vi.fn(),
	mockBeginRemoteSync: vi.fn(),
}));
vi.mock('../../../../main/utils/branch-switch-guard', () => ({
	branchSwitchBlocker: mockBranchSwitchBlocker,
	beginRemoteSync: mockBeginRemoteSync,
}));

// Mock remote-fs (used by scanWorktreeDirectory's SSH branch)
vi.mock('../../../../main/utils/remote-fs', () => ({
	readDirRemote: vi.fn(),
}));

// Mock the stores module - git.ts now imports getSshRemoteById from here
// instead of receiving it via dependency injection. We delegate to the
// mockSettingsStore so existing tests can still drive SSH remote lookups
// by configuring `mockSettingsStore.get.mockReturnValue([...])`.
const { mockSettingsStore } = vi.hoisted(() => ({
	mockSettingsStore: {
		get: vi.fn().mockReturnValue([] as Array<{ id: string }>),
	},
}));
vi.mock('../../../../main/stores', () => ({
	getSshRemoteById: (id: string) => {
		const remotes = mockSettingsStore.get('sshRemotes', []) as Array<{ id: string }>;
		return remotes.find((r) => r.id === id);
	},
}));

// Mock child_process for spawnSync (used in git:showFile for images)
// The handler uses require('child_process') at runtime - need vi.hoisted for proper hoisting
const { mockSpawnSync } = vi.hoisted(() => ({
	mockSpawnSync: vi.fn(),
}));

// The secret screen's optional model pass. Off, which is the shipped default,
// so only the pattern scan decides what `git:createGist` refuses.
vi.mock('../../../../main/local-models/task-router', () => ({
	// Asked first: it answers `not-assigned` for any assignment but System One.
	runSystemOneTask: vi.fn(async () => ({ status: 'not-assigned' })),
	runClassifierTask: vi.fn(async () => ({ status: 'off' })),
}));

vi.mock('child_process', () => {
	const mock = {
		spawnSync: mockSpawnSync,
		// Include other exports that might be needed
		spawn: vi.fn(),
		exec: vi.fn(),
		execSync: vi.fn(),
		execFile: vi.fn(),
		execFileSync: vi.fn(),
		fork: vi.fn(),
	};
	// Also expose as default for modules that import via CJS interop
	return { ...mock, default: mock };
});

describe('Git IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	// Worktree watcher events now route through safeSend(getMainWindow); each
	// test that exercises a watcher assigns its mock window here so the send
	// path has a live window to target.
	let currentMockWindow: any = null;

	type ExecResult = { stdout: string; stderr: string; exitCode: number | string };
	const ok = (stdout = '', stderr = ''): ExecResult => ({ stdout, stderr, exitCode: 0 });
	const fail = (stderr = '', exitCode: number | string = 128, stdout = ''): ExecResult => ({
		stdout,
		stderr,
		exitCode,
	});
	const invoke = (channel: string, ...args: unknown[]) =>
		handlers.get(channel)!({} as any, ...args);
	const mockGit = (result: ExecResult) =>
		vi.mocked(execFile.execFileNoThrow).mockResolvedValue(result);
	const mockGitOnce = (...results: ExecResult[]) => {
		const mocked = vi.mocked(execFile.execFileNoThrow);
		for (const r of results) mocked.mockResolvedValueOnce(r);
		return mocked;
	};
	const SSH_REMOTE = {
		id: 'ssh-remote-123',
		enabled: true,
		host: 'example.com',
		user: 'testuser',
		privateKeyPath: '/path/to/key',
		knownHostsPath: '/path/to/known_hosts',
	};
	const makeMockWindow = (sendImpl?: (...args: any[]) => void) => ({
		isDestroyed: vi.fn().mockReturnValue(false),
		webContents: {
			isDestroyed: vi.fn().mockReturnValue(false),
			send: sendImpl ? vi.fn(sendImpl) : vi.fn(),
		},
	});
	const makeMockWatcher = () => {
		const listeners: Record<string, (...args: any[]) => any> = {};
		const watcher = {
			on: vi.fn((event: string, cb: (...args: any[]) => any) => {
				listeners[event] = cb;
				return watcher;
			}),
			close: vi.fn().mockResolvedValue(undefined),
		};
		return { watcher, listeners };
	};
	const buildRevParseOutput = (
		args: readonly string[] | undefined,
		cwdStr: string,
		config: {
			isInside?: boolean;
			toplevel?: string | ((cwd: string) => string);
			branch?: string | null;
			gitDir?: string;
			gitCommonDir?: string;
			onCheck?: (cwd: string) => void;
		}
	): ExecResult => {
		const lines: string[] = [];
		if (args?.includes('--is-inside-work-tree')) {
			config.onCheck?.(cwdStr);
			if (config.isInside === false) return fail('fatal: not a git repository');
			lines.push('true');
		}
		if (args?.includes('--show-toplevel')) {
			const top =
				typeof config.toplevel === 'function'
					? config.toplevel(cwdStr)
					: (config.toplevel ?? cwdStr);
			lines.push(top);
		}
		if (args?.includes('--git-dir')) lines.push((config.gitDir ?? '.git').trim());
		if (args?.includes('--git-common-dir')) lines.push((config.gitCommonDir ?? '.git').trim());
		if (args?.includes('--abbrev-ref')) {
			if (config.branch === null) {
				return fail(
					"fatal: ambiguous argument 'HEAD'",
					128,
					lines.length ? `${lines.join('\n')}\n` : ''
				);
			}
			lines.push(config.branch ?? 'feature');
		}
		return lines.length > 0 ? ok(`${lines.join('\n')}\n`) : ok();
	};
	const mockWorktreeProbe = (
		config: {
			isInside?: boolean;
			toplevel?: string | ((cwd: string) => string);
			branch?: string | null;
			gitDir?: string;
			gitCommonDir?: string;
			onCheck?: (cwd: string) => void;
		} = {}
	) =>
		vi
			.mocked(execFile.execFileNoThrow)
			.mockImplementation(async (_cmd, args, cwd) =>
				buildRevParseOutput(args, String(cwd), config)
			);
	const withFakeTimers = async (fn: () => Promise<void>) => {
		vi.useFakeTimers();
		try {
			await fn();
		} finally {
			vi.useRealTimers();
		}
	};

	beforeEach(async () => {
		// Clear mocks
		vi.clearAllMocks();
		currentMockWindow = null;
		// The "Maestro created this worktree" registry is module-level process
		// state; a mark left by one test would suppress another's discovery event.
		clearWorktreeCreationMarks();
		invalidateGitRemoteCache();
		invalidateDefaultBranchCache();
		vi.mocked(fsPromises.stat).mockResolvedValue({} as any);
		vi.mocked(fsPromises.readFile).mockRejectedValue(
			Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
		);

		// Reset hoisted settings store mock to a clean state for each test
		mockSettingsStore.get.mockReturnValue([]);
		mockBranchSwitchBlocker.mockResolvedValue(null);
		mockBeginRemoteSync.mockResolvedValue(() => {});

		ipc.clear();

		// Register handlers with mock settings store
		registerGitHandlers({
			settingsStore: mockSettingsStore,
			getMainWindow: () => currentMockWindow,
		});

		// Set up execGit mock to dispatch to local or remote
		const dispatchGit = async (
			args: string[],
			localCwd: string,
			sshRemote?: SshRemoteConfig | null
		) => {
			if (sshRemote) {
				return remoteGit.execGitRemote(args, { sshRemote, remoteCwd: localCwd });
			} else {
				return execFile.execFileNoThrow('git', args, localCwd);
			}
		};
		vi.mocked(remoteGit.execGit).mockImplementation(dispatchGit);
		// The read-only runner's own behaviour (locks flag, timeout,
		// single-flight) is covered in remote-git.test.ts.
		vi.mocked(remoteGit.execGitReadOnly).mockImplementation(dispatchGit);
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all git handlers', () => {
			const expectedChannels = [
				'git:status',
				'git:statusSummaryBatch',
				'git:diff',
				'git:isRepo',
				'git:init',
				'git:commitAll',
				'git:stage',
				'git:unstage',
				'git:revert',
				'git:reviewDiff',
				'git:numstat',
				'git:branch',
				'git:remote',
				'git:branches',
				'git:tags',
				'git:info',
				'git:log',
				'git:runCommand',
				'git:cancelCommand',
				'git:checkoutBranch',
				'git:commitCount',
				'git:show',
				'git:showFile',
				'git:worktreeInfo',
				'git:getRepoRoot',
				'git:worktreeSetup',
				'git:worktreeRunSetup',
				'git:worktreeCheckout',
				'git:createPR',
				'git:checkGhCli',
				'git:getDefaultBranch',
				'git:listWorktrees',
				'git:scanWorktreeDirectory',
				'git:watchWorktreeDirectory',
				'git:unwatchWorktreeDirectory',
				'git:worktreeRemovalStatus',
				'git:removeWorktree',
				'git:createGist',
				'git:graph',
				'git:switch',
			];

			expect(handlers.size).toBe(expectedChannels.length);
			for (const channel of expectedChannels) {
				expect(handlers.has(channel)).toBe(true);
			}
		});
	});

	describe('background read-only polls (#1739)', () => {
		const timedOut = fail('ETIMEDOUT: process timed out after 20000ms', 'ETIMEDOUT');

		it('routes status, diff, numstat, branch, branches, tags, remote, log, SSH isRepo and info through the read-only runner', async () => {
			mockGit(ok());
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(ok('true\n'));
			for (const channel of [
				'git:status',
				'git:diff',
				'git:numstat',
				'git:branch',
				'git:branches',
				'git:tags',
				'git:remote',
				'git:info',
				'git:log',
			]) {
				await invoke(channel, '/test/repo');
			}
			// Local git:isRepo uses the filesystem fast path (no git process spawn),
			// while SSH remote git:isRepo still routes through execGitReadOnly.
			await invoke('git:isRepo', '/test/repo');
			await invoke('git:isRepo', '/remote/repo', SSH_REMOTE.id);

			const readOnlyArgs = vi.mocked(remoteGit.execGitReadOnly).mock.calls.map((c) => c[0]);
			expect(readOnlyArgs).toEqual(
				expect.arrayContaining([
					['status', '--porcelain'],
					['diff'],
					['diff', '--numstat'],
					['rev-parse', '--abbrev-ref', 'HEAD'],
					['branch', '-a', '--format=%(refname:short)'],
					['tag', '--list'],
					['rev-parse', '--is-inside-work-tree'],
					['status', '--porcelain=v1', '-b'],
					['remote', 'get-url', 'origin'],
					[
						'log',
						'--max-count=100',
						'--pretty=format:COMMIT_START%H|%an|%ad|%D|%s',
						'--date=iso-strict',
						'--shortstat',
					],
				])
			);
			expect(remoteGit.execGit).not.toHaveBeenCalled();
		});

		it('marks a timed-out status, numstat or branch reply so it is not read as clean', async () => {
			mockGit(timedOut);
			for (const channel of ['git:status', 'git:numstat', 'git:branch']) {
				expect(await invoke(channel, '/icloud/repo')).toEqual({
					stdout: '',
					stderr: timedOut.stderr,
					timedOut: true,
				});
			}
		});

		it('marks git:info when any one of its queries timed out', async () => {
			mockGitOnce(ok('## main...origin/main\n M a.ts\n'), timedOut);
			expect(await invoke('git:info', '/icloud/repo')).toEqual(
				expect.objectContaining({ branch: 'main', ahead: 0, behind: 0, timedOut: true })
			);
		});

		it('leaves timedOut off a reply git actually answered', async () => {
			mockGit(ok());
			for (const channel of ['git:status', 'git:numstat', 'git:branch', 'git:info']) {
				expect(await invoke(channel, '/test/repo')).not.toHaveProperty('timedOut');
			}
		});
	});

	describe('git:status', () => {
		it.each([
			{
				label: 'should return stdout from execFileNoThrow on success',
				cwd: '/test/repo',
				response: ok('M  file.txt\nA  new.txt\n'),
				expected: { stdout: 'M  file.txt\nA  new.txt\n', stderr: '' },
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { stdout: '', stderr: 'fatal: not a git repository' },
			},
			{
				label: 'should pass cwd parameter correctly',
				cwd: '/custom/path',
				response: ok(),
				expected: { stdout: '', stderr: '' },
			},
			{
				label: 'should return empty stdout for clean repository',
				cwd: '/clean/repo',
				response: ok(),
				expected: { stdout: '', stderr: '' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:status', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', ['status', '--porcelain'], cwd);
			expect(result).toEqual(expected);
		});

		it('coalesces concurrent local git:status calls without caching stale status across sequential calls', async () => {
			let resolveFirst!: (res: ExecResult) => void;
			vi.mocked(execFile.execFileNoThrow)
				.mockImplementationOnce(
					() =>
						new Promise<ExecResult>((resolve) => {
							resolveFirst = resolve;
						})
				)
				.mockResolvedValueOnce(ok(' M changed-later.ts\n'));

			const p1 = invoke('git:status', '/coalesce/repo');
			const p2 = invoke('git:status', '/coalesce/repo/');
			resolveFirst(ok('M  file.txt\n'));

			const [r1, r2] = await Promise.all([p1, p2]);
			expect(r1).toEqual({ stdout: 'M  file.txt\n', stderr: '' });
			expect(r2).toEqual({ stdout: 'M  file.txt\n', stderr: '' });
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// Subsequent sequential call must run fresh, never serving stale working-tree status.
			const r3 = await invoke('git:status', '/coalesce/repo');
			expect(r3).toEqual({ stdout: ' M changed-later.ts\n', stderr: '' });
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it('piggybacks local git:status onto an in-flight local git:info status spawn and strips the branch header', async () => {
			let resolveInfoStatus!: (res: ExecResult) => void;
			vi.mocked(execFile.execFileNoThrow).mockImplementation((_cmd, args) => {
				if (args[0] === 'status') {
					return new Promise<ExecResult>((resolve) => {
						resolveInfoStatus = resolve;
					});
				}
				return Promise.resolve(ok('git@github.com:user/repo.git\n'));
			});

			const infoPromise = invoke('git:info', '/shared-status/repo');
			// Wait a tick so git:info finishes lookupCachedLocalRemoteUrl and starts statusPromise.
			await vi.waitFor(() =>
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'git',
					['status', '--porcelain=v1', '-b'],
					'/shared-status/repo'
				)
			);

			const statusPromise = invoke('git:status', '/shared-status/repo');
			resolveInfoStatus(ok('## main...origin/main [ahead 1]\n M app.ts\n'));

			const [infoResult, statusResult] = await Promise.all([infoPromise, statusPromise]);
			expect(infoResult).toMatchObject({
				branch: 'main',
				ahead: 1,
				statusStdout: ' M app.ts\n',
			});
			expect(statusResult).toEqual({ stdout: ' M app.ts\n', stderr: '' });
			const statusCalls = vi
				.mocked(execFile.execFileNoThrow)
				.mock.calls.filter((c) => c[1][0] === 'status');
			expect(statusCalls).toHaveLength(1);
		});

		it('does not coalesce concurrent local git:status calls for differently cased paths on darwin', async () => {
			await withPlatform('darwin', async () => {
				const resolvers = new Map<string, (res: ExecResult) => void>();
				vi.mocked(execFile.execFileNoThrow).mockImplementation((_cmd, _args, cwd) => {
					return new Promise<ExecResult>((resolve) => {
						resolvers.set(String(cwd), resolve);
					});
				});

				const upperPromise = invoke('git:status', '/case-sensitive/Repo');
				const lowerPromise = invoke('git:status', '/case-sensitive/repo');

				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
				resolvers.get('/case-sensitive/Repo')!(ok('M  upper.ts\n'));
				resolvers.get('/case-sensitive/repo')!(ok('M  lower.ts\n'));

				const [upperResult, lowerResult] = await Promise.all([upperPromise, lowerPromise]);
				expect(upperResult).toEqual({ stdout: 'M  upper.ts\n', stderr: '' });
				expect(lowerResult).toEqual({ stdout: 'M  lower.ts\n', stderr: '' });
			});
		});
	});

	describe('git:diff', () => {
		it.each([
			{
				label: 'should return diff output for unstaged changes',
				cwd: '/test/repo',
				file: undefined,
				expectedArgs: ['diff'],
				response: ok(
					'diff --git a/file.txt b/file.txt\nindex abc1234..def5678 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -1,3 +1,4 @@\n line 1\n+new line\n line 2\n line 3'
				),
			},
			{
				label: 'should return diff for specific file when file path is provided',
				cwd: '/test/repo',
				file: 'specific.txt',
				expectedArgs: ['diff', '--', 'specific.txt'],
				response: ok(
					'diff --git a/specific.txt b/specific.txt\nindex 1234567..abcdefg 100644\n--- a/specific.txt\n+++ b/specific.txt\n@@ -1 +1 @@\n-old content\n+new content'
				),
			},
			{
				label: 'should return empty diff when no changes exist',
				cwd: '/test/repo',
				file: undefined,
				expectedArgs: ['diff'],
				response: ok(),
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				file: undefined,
				expectedArgs: ['diff'],
				response: fail('fatal: not a git repository'),
			},
		])('$label', async ({ cwd, file, expectedArgs, response }) => {
			mockGit(response);
			const result =
				file === undefined ? await invoke('git:diff', cwd) : await invoke('git:diff', cwd, file);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', expectedArgs, cwd);
			expect(result).toEqual({ stdout: response.stdout, stderr: response.stderr });
		});

		// #19: the path is bridge-reachable. Before `--`, a path of
		// `--output=<file>` made git write the diff to that file.
		it.each(['--output=/tmp/x', '-notes.txt'])(
			'passes a path that starts with "-" after "--" so git reads it as a path: %s',
			async (file) => {
				mockGit(ok());
				await invoke('git:diff', '/test/repo', file);
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'git',
					['diff', '--', file],
					'/test/repo'
				);
			}
		);

		it('passes the path after "--" over SSH too', async () => {
			const sshRemote = { id: 'ssh-remote-123', enabled: true, host: 'example.com' };
			mockSettingsStore.get.mockReturnValue([sshRemote]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(ok());

			await invoke('git:diff', '/test/repo', '--output=/tmp/x', 'ssh-remote-123');

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(['diff', '--', '--output=/tmp/x'], {
				sshRemote,
				remoteCwd: '/test/repo',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:isRepo', () => {
		it('checks local worktrees via filesystem without spawning git', async () => {
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/valid/git/repo/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			expect(await invoke('git:isRepo', '/valid/git/repo')).toBe(true);
			expect(await invoke('git:isRepo', '/not/a/repo')).toBe(false);
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			expect(remoteGit.execGitReadOnly).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should return true when remote directory is inside a git work tree',
				cwd: '/valid/git/repo',
				response: ok('true\n'),
				expected: true,
			},
			{
				label: 'should return false when remote directory is not a git repository',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository (or any of the parent directories): .git'),
				expected: false,
			},
			{
				label: 'should return false for remote non-zero exit codes',
				cwd: '/some/path',
				response: fail('error', 1),
				expected: false,
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(response);
			const result = await invoke('git:isRepo', cwd, SSH_REMOTE.id);
			expect(remoteGit.execGitReadOnly).toHaveBeenCalledWith(
				['rev-parse', '--is-inside-work-tree'],
				cwd,
				SSH_REMOTE,
				cwd
			);
			expect(result).toBe(expected);
		});
	});

	describe('git:numstat', () => {
		it.each([
			{
				label: 'should return parsed numstat output for changed files',
				cwd: '/test/repo',
				response: ok('10\t5\tfile1.ts\n3\t0\tfile2.ts\n0\t20\tfile3.ts'),
			},
			{
				label: 'should return empty stdout when no changes exist',
				cwd: '/test/repo',
				response: ok(),
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
			},
			{
				label: 'should handle binary files in numstat output',
				cwd: '/test/repo',
				response: ok('10\t5\tfile1.ts\n-\t-\timage.png'),
			},
		])('$label', async ({ cwd, response }) => {
			mockGit(response);
			const result = await invoke('git:numstat', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', ['diff', '--numstat'], cwd);
			expect(result).toEqual({ stdout: response.stdout, stderr: response.stderr });
		});
	});

	describe('git:branch', () => {
		it.each([
			{
				label: 'should return current branch name trimmed',
				cwd: '/test/repo',
				response: ok('main\n'),
				expected: { stdout: 'main', stderr: '' },
			},
			{
				label: 'should return HEAD for detached HEAD state',
				cwd: '/test/repo',
				response: ok('HEAD\n'),
				expected: { stdout: 'HEAD', stderr: '' },
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { stdout: '', stderr: 'fatal: not a git repository' },
			},
			{
				label: 'should handle feature branch names',
				cwd: '/test/repo',
				response: ok('feature/my-new-feature\n'),
				expected: { stdout: 'feature/my-new-feature', stderr: '' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:branch', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['rev-parse', '--abbrev-ref', 'HEAD'],
				cwd
			);
			expect(result).toEqual(expected);
		});

		it('reads local .git/HEAD directly without spawning git for symbolic and detached HEADs', async () => {
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/fast/repo/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});
			vi.mocked(fsPromises.readFile).mockResolvedValueOnce('ref: refs/heads/feature/fast-branch\n');
			expect(await invoke('git:branch', '/fast/repo')).toEqual({
				stdout: 'feature/fast-branch',
				stderr: '',
			});

			vi.mocked(fsPromises.readFile).mockResolvedValueOnce(
				'0123456789abcdef0123456789abcdef01234567\n'
			);
			expect(await invoke('git:branch', '/fast/repo')).toEqual({
				stdout: 'HEAD',
				stderr: '',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();

			// Unexpected HEAD format falls back to execGitReadOnly.
			vi.mocked(fsPromises.readFile).mockResolvedValueOnce('ref: refs/heads/.invalid\n');
			mockGit(ok('reftable-branch\n'));
			expect(await invoke('git:branch', '/fast/repo')).toEqual({
				stdout: 'reftable-branch',
				stderr: '',
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['rev-parse', '--abbrev-ref', 'HEAD'],
				'/fast/repo'
			);
		});
	});

	describe('git:remote', () => {
		it.each([
			{
				label: 'should return remote URL for origin',
				cwd: '/test/repo',
				response: ok('git@github.com:user/repo.git\n'),
				expected: { stdout: 'git@github.com:user/repo.git', stderr: '' },
			},
			{
				label: 'should return HTTPS remote URL',
				cwd: '/test/repo',
				response: ok('https://github.com/user/repo.git\n'),
				expected: { stdout: 'https://github.com/user/repo.git', stderr: '' },
			},
			{
				label: 'should return stderr when no remote configured',
				cwd: '/test/repo',
				response: fail("fatal: No such remote 'origin'", 2),
				expected: { stdout: '', stderr: "fatal: No such remote 'origin'" },
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { stdout: '', stderr: 'fatal: not a git repository' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:remote', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['remote', 'get-url', 'origin'],
				cwd
			);
			expect(result).toEqual(expected);
		});

		it('serves cached local remote URL while .git/config is unchanged and invalidates when mtime changes', async () => {
			const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
			process.env.GIT_CONFIG_NOSYSTEM = '1';
			try {
				let configMtimeMs = 1_700_000_000_000;
				let configSize = 240;
				vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
					const p = String(target).replace(/\\/g, '/');
					if (p.endsWith('/.git')) {
						return { isDirectory: () => true, isFile: () => false } as any;
					}
					if (p.endsWith('/.git/config')) {
						return {
							isDirectory: () => false,
							isFile: () => true,
							mtimeMs: configMtimeMs,
							size: configSize,
						} as any;
					}
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				});
				vi.mocked(fsPromises.readFile).mockImplementation(async (target) => {
					const p = String(target).replace(/\\/g, '/');
					if (p.endsWith('/.git/config')) {
						return '[core]\n\trepositoryformatversion = 0\n';
					}
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				});

				mockGitOnce(ok('git@github.com:user/v1.git\n'), ok('git@github.com:user/v2.git\n'));

				expect(await invoke('git:remote', '/remote-cached/repo')).toEqual({
					stdout: 'git@github.com:user/v1.git',
					stderr: '',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

				// Unchanged .git/config -> cache hit, no second git spawn!
				expect(await invoke('git:remote', '/remote-cached/repo')).toEqual({
					stdout: 'git@github.com:user/v1.git',
					stderr: '',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

				// Mutated .git/config -> re-queries git immediately!
				configMtimeMs += 2000;
				configSize = 250;
				expect(await invoke('git:remote', '/remote-cached/repo')).toEqual({
					stdout: 'git@github.com:user/v2.git',
					stderr: '',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
			} finally {
				if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
				else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
			}
		});
	});

	describe('git:branches', () => {
		it.each([
			{
				label: 'should return array of branch names',
				cwd: '/test/repo',
				response: ok('main\nfeature/awesome\nfix/bug-123\n'),
				expected: { branches: ['main', 'feature/awesome', 'fix/bug-123'] },
			},
			{
				label: 'should deduplicate local and remote branches',
				cwd: '/test/repo',
				response: ok('main\norigin/main\nfeature/foo\norigin/feature/foo\ndevelop\n'),
				expected: { branches: ['main', 'feature/foo', 'develop'] },
			},
			{
				label: 'should filter out HEAD from branch list',
				cwd: '/test/repo',
				response: ok('main\nHEAD\norigin/HEAD\nfeature/test\n'),
				expected: { branches: ['main', 'feature/test'] },
			},
			{
				label: 'should return empty array when no branches exist',
				cwd: '/test/repo',
				response: ok(),
				expected: { branches: [] },
			},
			{
				label: 'should return empty array with stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { branches: [], stderr: 'fatal: not a git repository' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:branches', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['branch', '-a', '--format=%(refname:short)'],
				cwd
			);
			expect(result).toEqual(expected);
		});

		it('caches local branches while refs signature is unchanged and invalidates on ref mutation or git:switch', async () => {
			let refsHeadsMtime = 1_700_000_000_000;
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				if (p.endsWith('/.git/HEAD')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 23 } as any;
				}
				if (p.endsWith('/.git/refs/heads')) {
					return {
						isFile: () => false,
						isDirectory: () => true,
						mtimeMs: refsHeadsMtime,
						size: 4096,
					} as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			mockGitOnce(
				ok('main\nfeature/a\n'),
				ok('main\nfeature/a\nfeature/b\n'),
				ok(''), // git:switch
				ok('main\nfeature/c\n')
			);

			expect(await invoke('git:branches', '/refs-cached/repo')).toEqual({
				branches: ['main', 'feature/a'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// Unchanged refs signature -> cache hit!
			expect(await invoke('git:branches', '/refs-cached/repo')).toEqual({
				branches: ['main', 'feature/a'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// refs/heads mtime changes -> cache miss and refresh!
			refsHeadsMtime += 1000;
			expect(await invoke('git:branches', '/refs-cached/repo')).toEqual({
				branches: ['main', 'feature/a', 'feature/b'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);

			// git:switch invalidates cache even if mocked mtime stayed identical
			await invoke('git:switch', '/refs-cached/repo', 'feature/b');
			expect(await invoke('git:branches', '/refs-cached/repo')).toEqual({
				branches: ['main', 'feature/c'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(4);
		});

		it('bypasses local branch cache for reftable repositories', async () => {
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				if (p.endsWith('/.git/HEAD')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 26 } as any;
				}
				if (p.endsWith('/.git/reftable/tables.list')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 16 } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});
			vi.mocked(fsPromises.readFile).mockResolvedValue('ref: refs/heads/.invalid\n' as any);

			mockGitOnce(ok('main\n'), ok('main\nfeature/new\n'));

			expect(await invoke('git:branches', '/reftable/repo')).toEqual({
				branches: ['main'],
			});
			expect(await invoke('git:branches', '/reftable/repo')).toEqual({
				branches: ['main', 'feature/new'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
		});
	});

	describe('git:tags', () => {
		it.each([
			{
				label: 'should return array of tag names',
				cwd: '/test/repo',
				response: ok('v1.0.0\nv1.1.0\nv2.0.0-beta\n'),
				expected: { tags: ['v1.0.0', 'v1.1.0', 'v2.0.0-beta'] },
			},
			{
				label: 'should handle tags with special characters',
				cwd: '/test/repo',
				response: ok('release/1.0\nhotfix-2023.01.15\nmy_tag_v1\n'),
				expected: { tags: ['release/1.0', 'hotfix-2023.01.15', 'my_tag_v1'] },
			},
			{
				label: 'should return empty array when no tags exist',
				cwd: '/test/repo',
				response: ok(),
				expected: { tags: [] },
			},
			{
				label: 'should return empty array with stderr when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { tags: [], stderr: 'fatal: not a git repository' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:tags', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', ['tag', '--list'], cwd);
			expect(result).toEqual(expected);
		});

		it('caches local tags while refs signature is unchanged and invalidates on refs/tags mtime change', async () => {
			let refsTagsMtime = 1_700_000_000_000;
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				if (p.endsWith('/.git/refs/tags')) {
					return {
						isFile: () => false,
						isDirectory: () => true,
						mtimeMs: refsTagsMtime,
						size: 4096,
					} as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			mockGitOnce(ok('v1.0.0\n'), ok('v1.0.0\nv1.1.0\n'));

			expect(await invoke('git:tags', '/tags-cached/repo')).toEqual({ tags: ['v1.0.0'] });
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// Unchanged refs/tags -> cache hit!
			expect(await invoke('git:tags', '/tags-cached/repo')).toEqual({ tags: ['v1.0.0'] });
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// refs/tags mtime changes -> refreshes from git!
			refsTagsMtime += 5000;
			expect(await invoke('git:tags', '/tags-cached/repo')).toEqual({
				tags: ['v1.0.0', 'v1.1.0'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it('bypasses local tag cache for reftable repositories', async () => {
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				if (p.endsWith('/.git/reftable/tables.list')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 16 } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			mockGitOnce(ok('v1.0.0\n'), ok('v1.0.0\nv1.1.0\n'));

			expect(await invoke('git:tags', '/reftable-tags/repo')).toEqual({ tags: ['v1.0.0'] });
			expect(await invoke('git:tags', '/reftable-tags/repo')).toEqual({
				tags: ['v1.0.0', 'v1.1.0'],
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
		});
	});

	describe('git:info', () => {
		it.each([
			{
				label: 'should return combined git info object with all fields',
				responses: [
					ok(
						'## main...origin/main [ahead 5, behind 3]\nM  file1.ts\nA  file2.ts\n?? untracked.txt\n'
					),
					ok('git@github.com:user/repo.git\n'),
				],
				expected: {
					branch: 'main',
					remote: 'git@github.com:user/repo.git',
					behind: 3,
					ahead: 5,
					uncommittedChanges: 3,
					statusStdout: 'M  file1.ts\nA  file2.ts\n?? untracked.txt\n',
				},
			},
			{
				label: 'should return partial info when remote command fails',
				responses: [
					ok('## feature/my-branch...origin/feature/my-branch [ahead 2]\n'),
					fail("fatal: No such remote 'origin'", 2),
				],
				expected: {
					branch: 'feature/my-branch',
					remote: '',
					behind: 0,
					ahead: 2,
					uncommittedChanges: 0,
					statusStdout: '',
				},
			},
			{
				label: 'should return zero behind/ahead when upstream is not set',
				responses: [ok('## new-branch\nM  changed.ts\n'), ok('https://github.com/user/repo.git\n')],
				expected: {
					branch: 'new-branch',
					remote: 'https://github.com/user/repo.git',
					behind: 0,
					ahead: 0,
					uncommittedChanges: 1,
					statusStdout: 'M  changed.ts\n',
				},
			},
			{
				label: 'should handle clean repo with no changes and in sync with upstream',
				responses: [ok('## main...origin/main\n'), ok('git@github.com:user/repo.git\n')],
				expected: {
					branch: 'main',
					remote: 'git@github.com:user/repo.git',
					behind: 0,
					ahead: 0,
					uncommittedChanges: 0,
					statusStdout: '',
				},
			},
			{
				label: 'should handle detached HEAD state',
				responses: [ok('## HEAD (no branch)\n'), ok('git@github.com:user/repo.git\n')],
				expected: {
					branch: 'HEAD',
					remote: 'git@github.com:user/repo.git',
					behind: 0,
					ahead: 0,
					uncommittedChanges: 0,
					statusStdout: '',
				},
			},
		])('$label', async ({ responses, expected }) => {
			mockGitOnce(...responses);
			expect(await invoke('git:info', '/test/repo')).toEqual(expected);
		});

		it('caches local origin remote URL while .git/config mtimeMs/size is unchanged and invalidates when it changes', async () => {
			const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
			process.env.GIT_CONFIG_NOSYSTEM = '1';
			try {
				let configMtimeMs = 1_700_000_000_000;
				let configSize = 256;
				vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
					const p = String(target).replace(/\\/g, '/');
					if (p.endsWith('/.git')) {
						return { isDirectory: () => true, isFile: () => false } as any;
					}
					if (p.endsWith('/.git/config')) {
						return {
							isDirectory: () => false,
							isFile: () => true,
							mtimeMs: configMtimeMs,
							size: configSize,
						} as any;
					}
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				});
				vi.mocked(fsPromises.readFile).mockImplementation(async (target) => {
					const p = String(target).replace(/\\/g, '/');
					if (p.endsWith('/.git/config')) {
						return '[core]\n\trepositoryformatversion = 0\n';
					}
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				});

				mockGitOnce(
					ok('## main...origin/main\n'),
					ok('git@github.com:user/repo.git\n'),
					ok('## main...origin/main [ahead 1]\n M a.ts\n'),
					ok('## main...origin/main\n'),
					ok('git@github.com:user/renamed-repo.git\n')
				);
				const first = await invoke('git:info', '/cached/repo');
				expect(first).toMatchObject({ branch: 'main', remote: 'git@github.com:user/repo.git' });
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);

				// Unchanged `.git/config`: steady-state poll runs only 1 git command.
				const second = await invoke('git:info', '/cached/repo');
				expect(second).toMatchObject({
					branch: 'main',
					remote: 'git@github.com:user/repo.git',
					ahead: 1,
					uncommittedChanges: 1,
					statusStdout: ' M a.ts\n',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(3);

				// `.git/config` modified externally: cache invalidates immediately.
				configMtimeMs += 5000;
				configSize = 270;
				const third = await invoke('git:info', '/cached/repo');
				expect(third).toMatchObject({
					branch: 'main',
					remote: 'git@github.com:user/renamed-repo.git',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(5);
			} finally {
				if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
				else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
			}
		});

		it('does not cache failed origin lookups in git:info', async () => {
			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) return { isDirectory: () => true, isFile: () => false } as any;
				if (p.endsWith('/.git/config')) {
					return { isDirectory: () => false, isFile: () => true, mtimeMs: 1000, size: 100 } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			mockGitOnce(
				ok('## main\n'),
				fail("fatal: No such remote 'origin'", 2),
				ok('## main\n'),
				ok('https://github.com/user/new-origin.git\n')
			);

			const first = await invoke('git:info', '/no-origin/repo');
			expect(first).toMatchObject({ branch: 'main', remote: '' });
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);

			// Second call must re-query `remote get-url origin` instead of returning cached empty string.
			const second = await invoke('git:info', '/no-origin/repo');
			expect(second).toMatchObject({
				branch: 'main',
				remote: 'https://github.com/user/new-origin.git',
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(4);
		});

		it('batches remote git:info into one SSH poll call and skips cross-call remote URL caching', async () => {
			const remoteConfig = {
				id: 'ssh-remote-info',
				name: 'devbox',
				enabled: true,
				host: 'devbox.example.com',
				port: 22,
			};
			mockSettingsStore.get.mockReturnValue([remoteConfig]);
			vi.mocked(remoteGit.pollGitStatusRemote)
				.mockResolvedValueOnce({
					statusStdout: '## main...origin/main\n',
					statusStderr: '',
					statusExitCode: 0,
					remoteStdout: 'git@github.com:org/v1.git\n',
					remoteExitCode: 0,
				})
				.mockResolvedValueOnce({
					statusStdout: '## main...origin/main [ahead 2]\n M a.ts\n',
					statusStderr: '',
					statusExitCode: 0,
					remoteStdout: 'git@github.com:org/v2.git\n',
					remoteExitCode: 0,
					numstatStdout: '7\t2\ta.ts\n',
					numstatExitCode: 0,
				});

			const first = await invoke('git:info', '/remote/repo', 'ssh-remote-info');
			expect(first).toMatchObject({ branch: 'main', remote: 'git@github.com:org/v1.git' });
			expect(remoteGit.pollGitStatusRemote).toHaveBeenNthCalledWith(
				1,
				'/remote/repo',
				remoteConfig,
				{ includeNumstat: false }
			);

			const second = await invoke('git:info', '/remote/repo', 'ssh-remote-info', undefined, {
				includeNumstat: true,
			});
			expect(second).toMatchObject({
				branch: 'main',
				remote: 'git@github.com:org/v2.git',
				ahead: 2,
				uncommittedChanges: 1,
				statusStdout: ' M a.ts\n',
				numstatStdout: '7\t2\ta.ts\n',
			});
			expect(remoteGit.pollGitStatusRemote).toHaveBeenNthCalledWith(
				2,
				'/remote/repo',
				remoteConfig,
				{ includeNumstat: true }
			);
			expect(remoteGit.pollGitStatusRemote).toHaveBeenCalledTimes(2);
			expect(remoteGit.execGitRemote).not.toHaveBeenCalled();
		});
	});

	describe('git:log', () => {
		const LOG_FORMAT_ARGS = [
			'--pretty=format:COMMIT_START%H|%an|%ad|%D|%s',
			'--date=iso-strict',
			'--shortstat',
		];

		it('should return parsed log entries with correct structure', async () => {
			mockGit(
				ok(
					'COMMIT_STARTabc123456789|John Doe|2024-01-15T10:30:00+00:00|HEAD -> main, origin/main|Initial commit\n\n 2 files changed, 50 insertions(+), 10 deletions(-)\nCOMMIT_STARTdef987654321|Jane Smith|2024-01-14T09:00:00+00:00||Add feature\n\n 1 file changed, 25 insertions(+)'
				)
			);

			const result = await invoke('git:log', '/test/repo');

			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['log', '--max-count=100', ...LOG_FORMAT_ARGS],
				'/test/repo'
			);
			expect(result).toEqual({
				entries: [
					{
						hash: 'abc123456789',
						shortHash: 'abc1234',
						author: 'John Doe',
						date: '2024-01-15T10:30:00+00:00',
						refs: ['HEAD -> main', 'origin/main'],
						subject: 'Initial commit',
						additions: 50,
						deletions: 10,
					},
					{
						hash: 'def987654321',
						shortHash: 'def9876',
						author: 'Jane Smith',
						date: '2024-01-14T09:00:00+00:00',
						refs: [],
						subject: 'Add feature',
						additions: 25,
						deletions: 0,
					},
				],
				error: null,
			});
		});

		it.each([
			{
				label: 'should use custom limit parameter',
				options: { limit: 50 },
				expectedArgs: ['log', '--max-count=50', ...LOG_FORMAT_ARGS],
			},
			{
				label: 'should include search filter when provided',
				options: { search: 'bugfix' },
				expectedArgs: [
					'log',
					'--max-count=100',
					...LOG_FORMAT_ARGS,
					'--all',
					'--grep=bugfix',
					'-i',
				],
			},
		])('$label', async ({ options, expectedArgs }) => {
			mockGit(ok());
			await invoke('git:log', '/test/repo', options);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', expectedArgs, '/test/repo');
		});

		it('should return empty entries when no commits exist', async () => {
			mockGit(ok());
			expect(await invoke('git:log', '/test/repo')).toEqual({ entries: [], error: null });
		});

		it('should return error when not a git repo', async () => {
			mockGit(fail('fatal: not a git repository'));
			expect(await invoke('git:log', '/not/a/repo')).toEqual({
				entries: [],
				error: 'fatal: not a git repository',
			});
		});

		it('should handle commit subject containing pipe characters', async () => {
			mockGit(
				ok(
					'COMMIT_STARTabc123|Author|2024-01-15T10:00:00+00:00||Fix: handle a | b condition\n\n 1 file changed, 5 insertions(+)'
				)
			);
			const result = (await invoke('git:log', '/test/repo')) as any;
			expect(result.entries[0].subject).toBe('Fix: handle a | b condition');
		});

		it('should handle commits without shortstat (no file changes)', async () => {
			mockGit(
				ok(
					"COMMIT_STARTabc1234567890abcdef1234567890abcdef12345678|Author|2024-01-15T10:00:00+00:00|HEAD -> main|Merge branch 'feature'"
				)
			);
			const result = (await invoke('git:log', '/test/repo')) as any;
			expect(result.entries[0]).toEqual({
				hash: 'abc1234567890abcdef1234567890abcdef12345678',
				shortHash: 'abc1234',
				author: 'Author',
				date: '2024-01-15T10:00:00+00:00',
				refs: ['HEAD -> main'],
				subject: "Merge branch 'feature'",
				additions: 0,
				deletions: 0,
			});
		});

		it('should use SSH remote execution when sshRemoteId is provided', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(
				ok(
					'COMMIT_STARTabc123|John Doe|2024-01-15T10:30:00+00:00|HEAD -> main|Initial commit\n\n  2 files changed, 50 insertions(+), 10 deletions(-)\nCOMMIT_STARTdef987654321|Jane Smith|2024-01-14T09:00:00+00:00||Add feature\n\n  1 file changed, 25 insertions(+)'
				)
			);

			const result = (await invoke('git:log', '/test/repo', undefined, 'ssh-remote-123')) as any;

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(
				['log', '--max-count=100', ...LOG_FORMAT_ARGS],
				{ sshRemote: SSH_REMOTE, remoteCwd: '/test/repo' }
			);
			expect(result.entries).toHaveLength(2);
			expect(result.entries[0].subject).toBe('Initial commit');
		});

		it('caches local git:log while HEAD and refs signature are unchanged and invalidates on commit, switch, or explicit clear', async () => {
			let headContent = 'ref: refs/heads/main\n';
			let mainRefSha = '1111111111111111111111111111111111111111\n';
			let refsHeadsMtime = 1_700_000_000_000;

			vi.mocked(fsPromises.stat).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git')) {
					return { isDirectory: () => true, isFile: () => false } as any;
				}
				if (p.endsWith('/.git/HEAD')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 21 } as any;
				}
				if (p.endsWith('/.git/refs/heads')) {
					return {
						isFile: () => false,
						isDirectory: () => true,
						mtimeMs: refsHeadsMtime,
						size: 4096,
					} as any;
				}
				if (p.endsWith('/.git/refs/heads/main')) {
					return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000, size: 41 } as any;
				}
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});
			vi.mocked(fsPromises.readFile).mockImplementation(async (target) => {
				const p = String(target).replace(/\\/g, '/');
				if (p.endsWith('/.git/HEAD')) return headContent as any;
				if (p.endsWith('/.git/refs/heads/main')) return mainRefSha as any;
				throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
			});

			const commitLine = (hash: string, subject: string) =>
				`COMMIT_START${hash}|Author|2024-01-15T10:00:00+00:00|HEAD -> main|${subject}\n\n 1 file changed, 1 insertion(+)`;

			mockGitOnce(
				ok(commitLine('1111111111', 'First commit')),
				ok(commitLine('1111111111', 'Limited commit')),
				ok(commitLine('2222222222', 'Second commit')),
				ok(commitLine('3333333333', 'Switched branch commit')),
				ok(commitLine('4444444444', 'Ref-updated commit')),
				ok(commitLine('5555555555', 'Post-clear commit'))
			);

			// First call populates cache
			const first = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(first.entries[0].subject).toBe('First commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// Second identical call hits cache without spawning git
			const second = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(second.entries[0].subject).toBe('First commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);

			// Different options (limit) use a distinct cache key
			const limited = (await invoke('git:log', '/log-cached/repo', { limit: 25 })) as any;
			expect(limited.entries[0].subject).toBe('Limited commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);

			// Commit / amend updates refs/heads/main SHA (even with identical mtime/size) -> immediate miss
			mainRefSha = '2222222222222222222222222222222222222222\n';
			const afterCommit = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(afterCommit.entries[0].subject).toBe('Second commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(3);

			// Checkout / detached HEAD changes HEAD content -> immediate miss
			headContent = '3333333333333333333333333333333333333333\n';
			const afterCheckout = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(afterCheckout.entries[0].subject).toBe('Switched branch commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(4);

			// Ref tree mutation (e.g. branch/ref decoration update) -> immediate miss
			refsHeadsMtime += 1000;
			const afterRefUpdate = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(afterRefUpdate.entries[0].subject).toBe('Ref-updated commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(5);

			// Explicit invalidation clears cache even if mocked metadata is unchanged
			invalidateLocalGitLogCache('/log-cached/repo');
			const afterInvalidate = (await invoke('git:log', '/log-cached/repo')) as any;
			expect(afterInvalidate.entries[0].subject).toBe('Post-clear commit');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(6);
		});
	});

	describe('git:runCommand', () => {
		/** Fake streaming handle: emits chunks, then resolves with the result. */
		function mockStreaming(
			chunks: Array<[string, 'stdout' | 'stderr']>,
			result: { stdout?: string; stderr?: string; exitCode: number | string }
		) {
			vi.mocked(execFile.execFileStreaming).mockImplementation((_cmd, _args, options) => {
				for (const [chunk, stream] of chunks) {
					options.onChunk(chunk, stream);
				}
				return {
					result: Promise.resolve({
						stdout: result.stdout ?? '',
						stderr: result.stderr ?? '',
						exitCode: result.exitCode,
					}),
					cancel: vi.fn(),
				};
			});
		}

		const mockEvent = () => ({ sender: { isDestroyed: () => false, send: vi.fn() } }) as any;
		const runCmd = (opts: Record<string, unknown>, event = mockEvent()) =>
			handlers.get('git:runCommand')!(event, opts) as Promise<any>;

		it('streams chunks to the requesting window and reports success', async () => {
			mockStreaming(
				[
					['Fetching origin\n', 'stderr'],
					['Already up to date.\n', 'stdout'],
				],
				{ exitCode: 0 }
			);
			const event = mockEvent();
			const result = await runCmd({ runId: 'run-1', operation: 'pull', cwd: '/test/repo' }, event);

			expect(execFile.execFileStreaming).toHaveBeenCalledWith(
				'git',
				['-c', 'color.ui=always', 'pull', '--progress'],
				expect.objectContaining({ cwd: '/test/repo' })
			);
			expect(event.sender.send).toHaveBeenCalledWith('git:commandOutput', {
				runId: 'run-1',
				stream: 'stderr',
				chunk: 'Fetching origin\n',
			});
			expect(event.sender.send).toHaveBeenCalledTimes(2);
			expect(result).toEqual({
				success: true,
				exitCode: 0,
				cancelled: false,
				error: undefined,
			});
		});

		// MAESTRO-14Y: a pull or push started from a web-desktop browser reaches
		// this handler through the bridge, whose synthetic event has no `sender`.
		it('streams chunks to bridge clients when the invoker has no WebContents', async () => {
			mockStreaming([['Fetching origin\n', 'stderr']], { exitCode: 0 });
			mockBroadcastBridgeEvent.mockClear();

			const result = await runCmd({ runId: 'run-web', operation: 'pull', cwd: '/test/repo' }, {
				senderFrame: null,
				frameId: -1,
				processId: -1,
				type: 'bridge',
			} as any);

			expect(mockBroadcastBridgeEvent).toHaveBeenCalledWith('git:commandOutput', [
				{ runId: 'run-web', stream: 'stderr', chunk: 'Fetching origin\n' },
			]);
			expect(result).toEqual({
				success: true,
				exitCode: 0,
				cancelled: false,
				error: undefined,
			});
		});

		it('coalesces adjacent same-stream git:commandOutput chunks and flushes on stream switch and completion', async () => {
			mockStreaming(
				[
					['Counting objects: 10%\r', 'stderr'],
					['Counting objects: 50%\r', 'stderr'],
					['Counting objects: 100%\n', 'stderr'],
					['Fast-forward\n', 'stdout'],
					[' 1 file changed\n', 'stdout'],
				],
				{ exitCode: 0 }
			);
			const event = mockEvent();
			const result = await runCmd(
				{ runId: 'run-coalesce', operation: 'pull', cwd: '/test/repo' },
				event
			);

			expect(result.success).toBe(true);
			expect(event.sender.send).toHaveBeenCalledTimes(2);
			expect(event.sender.send).toHaveBeenNthCalledWith(1, 'git:commandOutput', {
				runId: 'run-coalesce',
				stream: 'stderr',
				chunk: 'Counting objects: 10%\rCounting objects: 50%\rCounting objects: 100%\n',
			});
			expect(event.sender.send).toHaveBeenNthCalledWith(2, 'git:commandOutput', {
				runId: 'run-coalesce',
				stream: 'stdout',
				chunk: 'Fast-forward\n 1 file changed\n',
			});
		});

		it('holds branch switches for a push, releases on failure, and skips fetch', async () => {
			const release = vi.fn();
			mockBeginRemoteSync.mockResolvedValue(release);
			mockStreaming([], { stderr: 'pre-push hook failed\n', exitCode: 1 });

			await runCmd({ runId: 'run-h', operation: 'push', cwd: '/test/repo' });
			expect(mockBeginRemoteSync).toHaveBeenCalledWith('push', '/test/repo', undefined, undefined);
			expect(release).toHaveBeenCalledTimes(1);

			mockBeginRemoteSync.mockClear();
			await runCmd({ runId: 'run-f', operation: 'fetch', cwd: '/test/repo' });
			expect(mockBeginRemoteSync).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'surfaces stderr as the error on failure',
				runId: 'run-2',
				streamResult: { stderr: 'fatal: could not read from remote\n', exitCode: 128 },
				expected: {
					success: false,
					exitCode: 128,
					cancelled: false,
					error: 'fatal: could not read from remote',
				},
			},
			{
				label: 'strips ANSI colors and progress overwrites from the failure message',
				runId: 'run-2b',
				streamResult: {
					stderr:
						'\x1b[33mwarn\x1b[39m index.html\n' +
						'Writing objects:  50% (1/2)\rWriting objects: 100% (2/2), done.\n' +
						"\x1b[31merror: failed to push some refs to 'origin'\x1b[0m\n",
					exitCode: 1,
				},
				expected: {
					success: false,
					exitCode: 1,
					cancelled: false,
					error:
						'warn index.html\n' +
						'Writing objects: 100% (2/2), done.\n' +
						"error: failed to push some refs to 'origin'",
				},
			},
			{
				label: 'reports a SIGTERM exit as cancelled rather than failed',
				runId: 'run-3',
				streamResult: { exitCode: 'SIGTERM' },
				expected: {
					success: false,
					exitCode: 'SIGTERM',
					cancelled: true,
					error: undefined,
				},
			},
		])('$label', async ({ runId, streamResult, expected }) => {
			mockStreaming([], streamResult);
			const result = await runCmd({ runId, operation: 'push', cwd: '/test/repo' });
			expect(result).toEqual(expected);
		});

		it('resolves the branch name when pushing with setUpstream', async () => {
			mockGit(ok('feature/login\n'));
			mockStreaming([], { exitCode: 0 });

			await runCmd({ runId: 'run-4', operation: 'push', cwd: '/test/repo', setUpstream: true });

			expect(execFile.execFileStreaming).toHaveBeenCalledWith(
				'git',
				[
					'-c',
					'color.ui=always',
					'push',
					'--progress',
					'--set-upstream',
					'origin',
					'feature/login',
				],
				expect.anything()
			);
		});

		it('forces color from git and from whatever its hooks run', async () => {
			mockStreaming([], { exitCode: 0 });

			await runCmd({ runId: 'run-color', operation: 'push', cwd: '/test/repo' });

			// The console renders ANSI, but nothing in this chain is a TTY: git
			// needs color.ui=always and a pre-push hook's tooling needs FORCE_COLOR,
			// or the whole transcript arrives gray.
			const [, args, options] = vi.mocked(execFile.execFileStreaming).mock.calls[0];
			expect(args.slice(0, 2)).toEqual(['-c', 'color.ui=always']);
			expect(options?.env).toMatchObject({ FORCE_COLOR: '1', CLICOLOR_FORCE: '1' });
		});

		it('fails loudly when the requested SSH remote cannot be resolved', async () => {
			mockStreaming([], { exitCode: 0 });

			const result = await runCmd({
				runId: 'run-5',
				operation: 'pull',
				cwd: '/test/repo',
				sshRemoteId: 'missing-remote',
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain('missing-remote');
			// Never silently falls back to the local repo.
			expect(execFile.execFileStreaming).not.toHaveBeenCalled();
		});
	});

	describe('git:cancelCommand', () => {
		function mockDeferredStreaming() {
			const cancel = vi.fn();
			let resolveRun: (value: any) => void = () => {};
			vi.mocked(execFile.execFileStreaming).mockImplementation(() => ({
				result: new Promise((resolve) => {
					resolveRun = resolve;
				}),
				cancel,
			}));
			return { cancel, resolveRun: (v: any) => resolveRun(v) };
		}

		const startPush = (runId: string) =>
			handlers.get('git:runCommand')!(
				{ sender: { isDestroyed: () => false, send: vi.fn() } } as any,
				{ runId, operation: 'push', cwd: '/test/repo' }
			);

		it('cancels a running command and reports whether it was found', async () => {
			const { cancel, resolveRun } = mockDeferredStreaming();

			const runPromise = startPush('run-cancel');
			// The run registers its cancel callback only after awaiting the shell
			// PATH lookup, so let the microtask queue drain before cancelling.
			await vi.waitFor(() => expect(execFile.execFileStreaming).toHaveBeenCalled());

			expect(await invoke('git:cancelCommand', 'run-cancel')).toEqual({ success: true });
			expect(cancel).toHaveBeenCalled();

			resolveRun({ stdout: '', stderr: '', exitCode: 'SIGTERM' });
			await runPromise;
		});

		it('honours a cancel that arrives before the process is spawned', async () => {
			const { cancel, resolveRun } = mockDeferredStreaming();

			// Cancel is clickable while the run is still resolving the shell PATH
			// and building its command; that click has to survive to the spawn.
			expect(await invoke('git:cancelCommand', 'run-early')).toEqual({ success: true });

			const runPromise = startPush('run-early');
			await vi.waitFor(() => expect(cancel).toHaveBeenCalled());

			resolveRun({ stdout: '', stderr: '', exitCode: 'SIGTERM' });
			expect(await runPromise).toEqual(expect.objectContaining({ cancelled: true }));
		});
	});

	describe('git:switch', () => {
		it('switches to a normal branch', async () => {
			mockGit(ok('', "Switched to branch 'feature/x'\n"));
			const result = await invoke('git:switch', '/test/repo', 'feature/x');
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['switch', 'feature/x'],
				'/test/repo'
			);
			expect(result).toEqual({
				success: true,
				stdout: '',
				stderr: "Switched to branch 'feature/x'\n",
			});
		});

		it.each([
			{
				label: 'refuses --output=/tmp/x, which git would read as an option, without running git',
				branchName: '--output=/tmp/x',
				stderr:
					'Invalid branch name: --output=/tmp/x (it starts with "-", so git would read it as an option)',
			},
			{
				label: 'refuses -c, which git would read as an option, without running git',
				branchName: '-c',
				stderr: 'Invalid branch name: -c (it starts with "-", so git would read it as an option)',
			},
			{
				label: 'refuses -, which git would read as an option, without running git',
				branchName: '-',
				stderr: 'Invalid branch name: - (it starts with "-", so git would read it as an option)',
			},
			{
				label: 'refuses a missing branch name without running git',
				branchName: undefined,
				stderr: 'Invalid branch name: expected a non-empty string',
			},
		])('$label', async ({ branchName, stderr }) => {
			expect(await invoke('git:switch', '/test/repo', branchName)).toEqual({
				success: false,
				stdout: '',
				stderr,
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:checkoutBranch', () => {
		// #19: `git checkout -f` throws away local changes.
		it.each([
			['-f', false],
			['--output=/tmp/x', false],
			['-f', true],
		] as const)(
			'refuses %s (createTracking: %s) without running git or the switch guard',
			async (branch, createTracking) => {
				expect(await invoke('git:checkoutBranch', '/test/repo', branch, createTracking)).toEqual({
					success: false,
					error: `Invalid branch name: ${branch} (it starts with "-", so git would read it as an option)`,
				});
				expect(mockBranchSwitchBlocker).not.toHaveBeenCalled();
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			}
		);

		it('refuses without running git while the guard reports a blocker', async () => {
			mockBranchSwitchBlocker.mockResolvedValue('A git push is running in this working tree.');
			expect(await invoke('git:checkoutBranch', '/test/repo', 'main')).toEqual({
				success: false,
				error: 'A git push is running in this working tree.',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'checks out an existing branch',
				args: ['/test/repo', 'main'] as const,
				response: ok('', "Switched to branch 'main'\n"),
				expectedGitArgs: ['checkout', 'main'],
				expected: { success: true, output: "Switched to branch 'main'" },
			},
			{
				label: 'creates a tracking branch when createTracking is set',
				args: ['/test/repo', 'feature/x', true] as const,
				response: ok(''),
				expectedGitArgs: ['checkout', '-b', 'feature/x', '--track', 'origin/feature/x'],
				expected: { success: true, output: '' },
			},
			{
				label: 'returns the git error when the checkout fails',
				args: ['/test/repo', 'main'] as const,
				response: fail('error: Your local changes would be overwritten\n'),
				expectedGitArgs: ['checkout', 'main'],
				expected: { success: false, error: 'error: Your local changes would be overwritten' },
			},
		])('$label', async ({ args, response, expectedGitArgs, expected }) => {
			mockGit(response);
			const result = await invoke('git:checkoutBranch', ...args);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', expectedGitArgs, '/test/repo');
			expect(result).toEqual(expected);
		});

		it('fails loudly when the requested SSH remote cannot be resolved', async () => {
			expect(
				await invoke('git:checkoutBranch', '/test/repo', 'main', false, 'missing-remote')
			).toEqual({ success: false, error: 'SSH remote not found: missing-remote' });
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:commitCount', () => {
		it.each([
			{
				label: 'should return commit count number',
				cwd: '/test/repo',
				response: ok('142\n'),
				expected: { count: 142, error: null },
			},
			{
				label: 'should return 0 when repository has no commits',
				cwd: '/empty/repo',
				response: fail("fatal: bad revision 'HEAD'"),
				expected: { count: 0, error: "fatal: bad revision 'HEAD'" },
			},
			{
				label: 'should return error when not a git repo',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: { count: 0, error: 'fatal: not a git repository' },
			},
			{
				label: 'should handle large commit counts',
				cwd: '/large/repo',
				response: ok('50000\n'),
				expected: { count: 50000, error: null },
			},
			{
				label: 'should return 0 for non-numeric output',
				cwd: '/test/repo',
				response: ok('not a number\n'),
				expected: { count: 0, error: null },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:commitCount', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['rev-list', '--count', 'HEAD'],
				cwd
			);
			expect(result).toEqual(expected);
		});

		it('should use SSH remote execution when sshRemoteId is provided for git:commitCount', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(ok('250\n'));

			const result = await invoke('git:commitCount', '/test/repo', 'ssh-remote-123');

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(['rev-list', '--count', 'HEAD'], {
				sshRemote: SSH_REMOTE,
				remoteCwd: '/test/repo',
			});
			expect(result).toEqual({ count: 250, error: null });
		});
	});

	describe('git:show', () => {
		it.each([
			{
				label: 'should return commit details with stat and patch',
				cwd: '/test/repo',
				rev: 'abc123456789',
				response: ok(
					'commit abc123456789abcdef1234567890abcdef12345678\nAuthor: John Doe <john@example.com>\n\n    Add new feature\n\n src/feature.ts | 25 +++++++++++++++++++++++++'
				),
			},
			{
				label: 'should return stderr for invalid commit hash',
				cwd: '/test/repo',
				rev: 'invalidhash123',
				response: fail('fatal: bad object invalidhash123'),
			},
			{
				label: 'should handle short commit hashes',
				cwd: '/test/repo',
				rev: 'abc1234',
				response: ok('commit abc1234\nAuthor: Jane Doe <jane@example.com>\n\n    Fix bug'),
			},
			{
				label: 'should return stderr when not a git repo',
				cwd: '/not/a/repo',
				rev: 'abc123',
				response: fail('fatal: not a git repository'),
			},
			{
				label: 'should handle merge commits with multiple parents',
				cwd: '/test/repo',
				rev: 'def789012345',
				response: ok(
					"commit def789012345abcdef789012345abcdef12345678\nMerge: abc1234 xyz5678\n\n    Merge branch 'feature' into main"
				),
			},
		])('$label', async ({ cwd, rev, response }) => {
			mockGit(response);
			const result = await invoke('git:show', cwd, rev);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['show', '--stat', '--patch', rev],
				cwd
			);
			expect(result).toEqual({ stdout: response.stdout, stderr: response.stderr });
		});

		it('should use SSH remote execution when sshRemoteId is provided for git:show', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(
				ok('commit abc123456789\nAuthor: Test Author <test@example.com>\n\n    Test commit')
			);

			const result = await invoke('git:show', '/test/repo', 'abc123456789', 'ssh-remote-123');

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(
				['show', '--stat', '--patch', 'abc123456789'],
				{ sshRemote: SSH_REMOTE, remoteCwd: '/test/repo' }
			);
			expect(result).toEqual({ stdout: expect.stringContaining('Test commit'), stderr: '' });
		});

		// #19: `git show --output=<file>` writes the commit to that file.
		it.each([undefined, 'ssh-remote-123'])(
			'refuses a revision that starts with "-" without running git (sshRemoteId: %s)',
			async (sshRemoteId) => {
				mockSettingsStore.get.mockReturnValue([
					{ id: 'ssh-remote-123', enabled: true, host: 'example.com' },
				]);

				const result = await invoke('git:show', '/test/repo', '--output=/tmp/x', sshRemoteId);

				expect(result).toEqual({
					stdout: '',
					stderr:
						'Invalid revision: --output=/tmp/x (it starts with "-", so git would read it as an option)',
				});
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
				expect(remoteGit.execGitRemote).not.toHaveBeenCalled();
			}
		);

		it('refuses a missing revision without running git', async () => {
			const result = await invoke('git:show', '/test/repo', undefined);

			expect(result).toEqual({
				stdout: '',
				stderr: 'Invalid revision: expected a non-empty string',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:showFile', () => {
		beforeEach(() => {
			mockSpawnSync.mockReset();
		});

		it.each([
			{
				label: 'should return file content for text files',
				ref: 'HEAD',
				filePath: 'src/Component.tsx',
				response: ok("import React from 'react';\nexport function Component() { return <div />; }"),
				expected: {
					content: "import React from 'react';\nexport function Component() { return <div />; }",
				},
			},
			{
				label: 'should return error when file not found in commit',
				ref: 'HEAD',
				filePath: 'nonexistent.txt',
				response: fail("fatal: path 'nonexistent.txt' does not exist in 'HEAD'"),
				expected: { error: "fatal: path 'nonexistent.txt' does not exist in 'HEAD'" },
			},
			{
				label: 'should return error for invalid commit reference',
				ref: 'invalidref',
				filePath: 'file.txt',
				response: fail("fatal: invalid object name 'invalidref'"),
				expected: { error: "fatal: invalid object name 'invalidref'" },
			},
			{
				label: 'should return fallback error for text files when execFile fails with no stderr',
				ref: 'HEAD',
				filePath: 'missing.txt',
				response: fail('', 1),
				expected: { error: 'Failed to read file from git' },
			},
			{
				label: 'should handle file paths with special characters',
				ref: 'HEAD',
				filePath: 'path with spaces/file (1).txt',
				response: ok('content'),
				expected: { content: 'content' },
			},
			{
				label: 'reads a path that starts with "-" at a normal ref',
				ref: 'HEAD',
				filePath: '-notes.txt',
				response: ok('notes'),
				expected: { content: 'notes' },
			},
		])('$label', async ({ ref, filePath, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:showFile', '/test/repo', ref, filePath);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['show', `${ref}:${filePath}`],
				'/test/repo'
			);
			expect(result).toEqual(expected);
		});

		it('reads text on the remote when sshRemoteId is provided', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_REMOTE]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValue(ok('remote text'));

			const result = await invoke(
				'git:showFile',
				'/test/repo',
				'HEAD',
				'src/a.ts',
				'ssh-remote-123'
			);

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(['show', 'HEAD:src/a.ts'], {
				sshRemote: SSH_REMOTE,
				remoteCwd: '/test/repo',
			});
			expect(result).toEqual({ content: 'remote text' });
		});

		it('never reads this machine for a remote that is gone', async () => {
			mockSettingsStore.get.mockReturnValue([]);
			mockGit(ok('text of the local folder with the same path'));

			expect(
				await invoke('git:showFile', '/test/repo', 'HEAD', 'src/a.ts', 'missing-remote')
			).toEqual({ error: 'SSH remote not found: missing-remote' });
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should recognize image files and read them via the async buffer exec',
				filePath: 'assets/logo.gif',
				exitCode: 1,
			},
			{
				label: 'should return fallback error when image buffer exec fails without stderr',
				filePath: 'missing.gif',
				exitCode: 128,
			},
		])('$label', async ({ filePath, exitCode }) => {
			vi.mocked(execFile.execFileBufferNoThrow).mockResolvedValue({
				stdout: Buffer.from(''),
				stderr: '',
				exitCode,
			});

			const result = await invoke('git:showFile', '/test/repo', 'HEAD', filePath);

			expect(execFile.execFileBufferNoThrow).toHaveBeenCalledWith(
				'git',
				['show', `HEAD:${filePath}`],
				'/test/repo',
				50 * 1024 * 1024
			);
			expect(result).toEqual({ error: 'Failed to read file from git' });
		});

		it('should return a base64 data URL for an image read successfully', async () => {
			const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
			vi.mocked(execFile.execFileBufferNoThrow).mockResolvedValue({
				stdout: pngBytes,
				stderr: '',
				exitCode: 0,
			});

			const result = await invoke('git:showFile', '/test/repo', 'HEAD', 'assets/logo.png');

			expect(result).toEqual({
				content: `data:image/png;base64,${pngBytes.toString('base64')}`,
			});
		});

		it('should handle different git refs (tags, branches, commit hashes)', async () => {
			mockGit(ok('version = "1.0.0"'));

			for (const [ref, file] of [
				['v1.0.0', 'package.json'],
				['feature/new-feature', 'config.ts'],
				['abc1234', 'README.md'],
			]) {
				await invoke('git:showFile', '/test/repo', ref, file);
				expect(execFile.execFileNoThrow).toHaveBeenLastCalledWith(
					'git',
					['show', `${ref}:${file}`],
					'/test/repo'
				);
			}
		});

		// #19: the ref leads `<ref>:<path>`, so `--output=/tmp/x` as the ref made
		// the whole argument `--output=/tmp/x:<path>` and git wrote a file there.
		it.each(['notes.txt', 'logo.png'])(
			'refuses a ref that starts with "-" without running git (%s)',
			async (filePath) => {
				const result = await invoke('git:showFile', '/test/repo', '--output=/tmp/x', filePath);

				expect(result).toEqual({
					error:
						'Invalid ref: --output=/tmp/x (it starts with "-", so git would read it as an option)',
				});
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
				expect(execFile.execFileBufferNoThrow).not.toHaveBeenCalled();
			}
		);

		it('refuses an empty ref without running git', async () => {
			const result = await invoke('git:showFile', '/test/repo', '', 'notes.txt');
			expect(result).toEqual({ error: 'Invalid ref: expected a non-empty string' });
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:worktreeInfo', () => {
		it('should return exists: false when path does not exist', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
			expect(await invoke('git:worktreeInfo', '/nonexistent/path')).toEqual({
				success: true,
				exists: false,
				isWorktree: false,
			});
		});

		it('should return isWorktree: false when path exists but is not a git repo', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			mockGit(fail('fatal: not a git repository'));
			expect(await invoke('git:worktreeInfo', '/not/a/repo')).toEqual({
				success: true,
				exists: true,
				isWorktree: false,
			});
		});

		it.each([
			{
				label: 'should return worktree info when path is a worktree',
				target: '/worktree/path',
				responses: [ok('true\n.git\n/main/repo/.git\n/worktree/path\nfeature/my-branch\n')],
				expected: {
					success: true,
					exists: true,
					isWorktree: true,
					currentBranch: 'feature/my-branch',
					repoRoot: '/main/repo',
				},
			},
			{
				label: 'should return isWorktree: false when path is a main git repo',
				target: '/main/repo',
				responses: [ok('true\n.git\n.git\n/main/repo\nmain\n')],
				expected: {
					success: true,
					exists: true,
					isWorktree: false,
					currentBranch: 'main',
					repoRoot: '/main/repo',
				},
			},
			{
				label: 'should handle detached HEAD state in worktree',
				target: '/worktree/path',
				responses: [ok('true\n.git\n/main/repo/.git\n/worktree/path\nHEAD\n')],
				expected: {
					success: true,
					exists: true,
					isWorktree: true,
					currentBranch: 'HEAD',
					repoRoot: '/main/repo',
				},
			},
			{
				label: 'should handle branch command failure gracefully',
				target: '/main/repo',
				responses: [
					fail("fatal: ambiguous argument 'HEAD'", 128, 'true\n.git\n.git\n/main/repo\n'),
				],
				expected: {
					success: true,
					exists: true,
					isWorktree: false,
					currentBranch: undefined,
					repoRoot: '/main/repo',
				},
			},
		])('$label', async ({ target, responses, expected }) => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			mockGitOnce(...responses);
			expect(await invoke('git:worktreeInfo', target)).toEqual(expected);
		});
	});

	describe('git:getRepoRoot', () => {
		it.each([
			{
				label: 'should return repository root path',
				cwd: '/Users/dev/my-project/src',
				response: ok('/Users/dev/my-project\n'),
				expected: { success: true, root: '/Users/dev/my-project' },
			},
			{
				label: 'should throw error when not in a git repository',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository (or any of the parent directories): .git'),
				expected: {
					success: false,
					error: 'Error: fatal: not a git repository (or any of the parent directories): .git',
				},
			},
			{
				label: 'should return root from deeply nested directory',
				cwd: '/Users/dev/project/src/components/ui/buttons',
				response: ok('/Users/dev/project\n'),
				expected: { success: true, root: '/Users/dev/project' },
			},
			{
				label: 'should handle paths with spaces',
				cwd: '/Users/dev/My Projects/awesome project/src',
				response: ok('/Users/dev/My Projects/awesome project\n'),
				expected: { success: true, root: '/Users/dev/My Projects/awesome project' },
			},
			{
				label: 'should return error with fallback message when stderr is empty',
				cwd: '/some/path',
				response: fail('', 1),
				expected: { success: false, error: 'Error: Not a git repository' },
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:getRepoRoot', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['rev-parse', '--show-toplevel'],
				cwd
			);
			expect(result).toMatchObject(expected);
		});

		it('says where below the top the folder is', async () => {
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_command, args) =>
				ok(args?.includes('--show-prefix') ? 'packages/api/\n' : '/work/repo\n')
			);
			expect(await invoke('git:getRepoRoot', '/work/repo/packages/api')).toEqual({
				success: true,
				root: '/work/repo',
				prefix: 'packages/api/',
			});
		});

		it('keeps the folder name exactly as it is', async () => {
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_command, args) =>
				ok(args?.includes('--show-prefix') ? ' api/\n' : '/work/repo\n')
			);
			expect(await invoke('git:getRepoRoot', '/work/repo/ api')).toMatchObject({ prefix: ' api/' });
		});

		it('fails when the place in the repository cannot be read', async () => {
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_command, args) =>
				args?.includes('--show-prefix') ? fail('fatal: timed out') : ok('/work/repo\n')
			);
			expect(await invoke('git:getRepoRoot', '/work/repo/api')).toMatchObject({
				success: false,
				error: 'Error: fatal: timed out',
			});
		});
	});

	describe('git:worktreeSetup', () => {
		it.each([
			{
				label: 'should create worktree successfully with new branch',
				worktreePath: '/worktrees/feature',
				branch: 'feature-branch',
				baseBranch: undefined,
				verifyResponse: fail('fatal: Needed a single revision'),
				addOutput: "Preparing worktree (new branch 'feature-branch')",
				expectedAddArgs: ['worktree', 'add', '-b', 'feature-branch', '/worktrees/feature'],
			},
			{
				label: 'should pass baseBranch to git worktree add when branch is new',
				worktreePath: '/worktrees/feature',
				branch: 'feature-from-rc',
				baseBranch: 'rc',
				verifyResponse: fail('fatal: Needed a single revision'),
				addOutput: "Preparing worktree (new branch 'feature-from-rc')",
				expectedAddArgs: ['worktree', 'add', '-b', 'feature-from-rc', '/worktrees/feature', 'rc'],
			},
			{
				label: 'should ignore baseBranch when the branch already exists',
				worktreePath: '/worktrees/existing',
				branch: 'already-exists',
				baseBranch: 'rc',
				verifyResponse: ok('abc123'),
				addOutput: '',
				expectedAddArgs: ['worktree', 'add', '/worktrees/existing', 'already-exists'],
			},
			{
				label: 'should create worktree with existing branch',
				worktreePath: '/worktrees/existing',
				branch: 'existing-branch',
				baseBranch: undefined,
				verifyResponse: ok('abc123456789'),
				addOutput: "Preparing worktree (checking out 'existing-branch')",
				expectedAddArgs: ['worktree', 'add', '/worktrees/existing', 'existing-branch'],
			},
		])(
			'$label',
			async ({ worktreePath, branch, baseBranch, verifyResponse, addOutput, expectedAddArgs }) => {
				vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
				mockGitOnce(verifyResponse, ok(addOutput));

				const result =
					baseBranch !== undefined
						? await invoke(
								'git:worktreeSetup',
								'/main/repo',
								worktreePath,
								branch,
								undefined,
								baseBranch
							)
						: await invoke('git:worktreeSetup', '/main/repo', worktreePath, branch);

				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'git',
					['rev-parse', '--verify', branch],
					'/main/repo'
				);
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', expectedAddArgs, '/main/repo');
				expect(result).toEqual({
					success: true,
					created: true,
					currentBranch: branch,
					requestedBranch: branch,
					branchMismatch: false,
				});
			}
		);

		it.each([
			{
				label: 'should return existing worktree info when path already exists with same branch',
				currentBranch: 'feature-branch',
				branchMismatch: false,
			},
			{
				label: 'should return branchMismatch when existing worktree has different branch',
				currentBranch: 'other-branch',
				branchMismatch: true,
			},
		])('$label', async ({ currentBranch, branchMismatch }) => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			mockGitOnce(ok('true\n'), ok('/main/repo/.git\n'), ok('.git\n'), ok(`${currentBranch}\n`));

			expect(
				await invoke('git:worktreeSetup', '/main/repo', '/worktrees/feature', 'feature-branch')
			).toEqual({
				success: true,
				created: false,
				currentBranch,
				requestedBranch: 'feature-branch',
				branchMismatch,
			});
		});

		it('should reject nested worktree path inside main repo', async () => {
			expect(
				await invoke(
					'git:worktreeSetup',
					'/main/repo',
					'/main/repo/worktrees/feature',
					'feature-branch'
				)
			).toEqual({
				success: false,
				error:
					'Worktree path cannot be inside the main repository. Please use a sibling directory (e.g., ../my-worktree) instead.',
			});
		});

		it('should fail when path exists but is not a git repo and not empty', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			vi.mocked(fsPromises.readdir).mockResolvedValue(['file1.txt', 'file2.txt'] as any);
			mockGitOnce(fail('fatal: not a git repository'));

			expect(
				await invoke('git:worktreeSetup', '/main/repo', '/worktrees/existing', 'feature-branch')
			).toEqual({
				success: false,
				error: 'Path exists but is not a git worktree or repository (and is not empty)',
			});
		});

		it('should remove empty directory and create worktree', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			vi.mocked(fsPromises.readdir).mockResolvedValue([]);
			vi.mocked(fsPromises.rmdir).mockResolvedValue(undefined);
			mockGitOnce(fail('fatal: not a git repository'), ok('abc123'), ok('Preparing worktree'));

			const result = await invoke(
				'git:worktreeSetup',
				'/main/repo',
				'/worktrees/empty',
				'feature-branch'
			);

			expect(fsPromises.rmdir).toHaveBeenCalledWith(expect.stringContaining('empty'));
			expect(result).toEqual({
				success: true,
				created: true,
				currentBranch: 'feature-branch',
				requestedBranch: 'feature-branch',
				branchMismatch: false,
			});
		});

		it('should fail when worktree belongs to a different repository', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			mockGitOnce(ok('true\n'), ok('/different/repo/.git\n'), ok('.git\n'));

			expect(
				await invoke('git:worktreeSetup', '/main/repo', '/worktrees/feature', 'feature-branch')
			).toEqual({
				success: false,
				error: 'Worktree path belongs to a different repository',
			});
		});

		it('should recover when branch is already checked out at another worktree', async () => {
			vi.mocked(fsPromises.access).mockImplementation(async (p: any) => {
				if (String(p) === '/existing/wt/feature-branch') return undefined;
				throw new Error('ENOENT');
			});
			mockGitOnce(
				ok('abc123456789'),
				fail("fatal: 'feature-branch' is already checked out at '/existing/wt/feature-branch'"),
				ok(
					'worktree /main/repo\nHEAD aaa\nbranch refs/heads/main\n\nworktree /existing/wt/feature-branch\nHEAD bbb\nbranch refs/heads/feature-branch\n'
				)
			);

			const result = await invoke(
				'git:worktreeSetup',
				'/main/repo',
				'/worktrees/feature',
				'feature-branch'
			);

			expect(result).toEqual({
				success: true,
				created: false,
				alreadyExisted: true,
				existingPath: '/existing/wt/feature-branch',
				currentBranch: 'feature-branch',
				requestedBranch: 'feature-branch',
				branchMismatch: false,
			});
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['worktree', 'list', '--porcelain'],
				'/main/repo'
			);
		});

		it.each([
			{
				label: 'should fail when the branch is checked out in the main repository itself (#2189)',
				existingAccessPath: '/main/repo',
				addStderr: "fatal: 'feature-branch' is already checked out at '/main/repo'",
				porcelain: 'worktree /main/repo\nHEAD aaa\nbranch refs/heads/feature-branch\n',
				expectAccessPath: null,
			},
			{
				label:
					'should fall through to error when porcelain returns a stale worktree path that no longer exists on disk',
				existingAccessPath: null,
				addStderr: "fatal: 'feature-branch' is already checked out at '/stale/path'",
				porcelain:
					'worktree /main/repo\nHEAD aaa\nbranch refs/heads/main\n\nworktree /stale/path\nHEAD bbb\nbranch refs/heads/feature-branch\n',
				expectAccessPath: '/stale/path',
			},
			{
				label:
					'should still surface error when branch is "already used" but porcelain lookup yields no match',
				existingAccessPath: null,
				addStderr: "fatal: 'feature-branch' is already used by worktree at '/gone'",
				porcelain: 'worktree /main/repo\nHEAD aaa\nbranch refs/heads/main\n',
				expectAccessPath: null,
			},
		])('$label', async ({ existingAccessPath, addStderr, porcelain, expectAccessPath }) => {
			vi.mocked(fsPromises.access).mockImplementation(async (p: any) => {
				if (existingAccessPath && String(p) === existingAccessPath) return undefined;
				throw new Error('ENOENT');
			});
			mockGitOnce(ok('abc123'), fail(addStderr), ok(porcelain));

			expect(
				await invoke('git:worktreeSetup', '/main/repo', '/worktrees/feature', 'feature-branch')
			).toEqual({ success: false, error: addStderr });
			if (expectAccessPath) {
				expect(fsPromises.access).toHaveBeenCalledWith(expectAccessPath);
			}
		});

		it('should surface unrelated git worktree creation failures unchanged', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
			mockGitOnce(fail('fatal: Needed a single revision'), fail('fatal: permission denied'));

			expect(
				await invoke('git:worktreeSetup', '/main/repo', '/worktrees/feature', 'feature-branch')
			).toEqual({ success: false, error: 'fatal: permission denied' });
			expect(execFile.execFileNoThrow).not.toHaveBeenCalledWith(
				'git',
				['worktree', 'list', '--porcelain'],
				'/main/repo'
			);
		});

		it('marks the requested worktree path as created by Maestro', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
			mockGitOnce(
				fail('fatal: Needed a single revision'),
				ok("Preparing worktree (new branch 'feature-branch')")
			);

			expect(isWorktreeCreatedByMaestro('/worktrees/feature')).toBe(false);
			await invoke('git:worktreeSetup', '/main/repo', '/worktrees/feature', 'feature-branch');
			expect(isWorktreeCreatedByMaestro(path.resolve('/main/repo', '/worktrees/feature'))).toBe(
				true
			);
		});

		it('resolves a relative worktree path from the main repository before marking it', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
			mockGitOnce(fail('missing branch'), ok('Preparing worktree'));

			await invoke('git:worktreeSetup', '/main/repo', '../worktrees/feature', 'feature-branch');

			expect(isWorktreeCreatedByMaestro(path.resolve('/main/repo', '../worktrees/feature'))).toBe(
				true
			);
			expect(isWorktreeCreatedByMaestro('../worktrees/feature')).toBe(false);
		});

		it('releases the requested path mark when setup fails', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
			vi.mocked(fsPromises.realpath).mockResolvedValueOnce('/physical/worktrees');
			mockGitOnce(fail('missing branch'), fail('fatal: permission denied'));

			const result = (await invoke(
				'git:worktreeSetup',
				'/main/repo',
				'/worktrees/feature',
				'feature-branch'
			)) as any;

			expect(result.success).toBe(false);
			expect(isWorktreeCreatedByMaestro('/worktrees/feature')).toBe(false);
			expect(isWorktreeCreatedByMaestro('/physical/worktrees/feature')).toBe(false);
		});

		it('marks the recovered existing path when the branch is already checked out', async () => {
			vi.mocked(fsPromises.access).mockImplementation(async (target: any) => {
				if (String(target) === '/elsewhere/feature') return undefined as any;
				throw new Error('ENOENT');
			});
			vi.mocked(fsPromises.realpath)
				.mockResolvedValueOnce('/worktrees')
				.mockResolvedValueOnce('/physical/elsewhere');
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args) => {
				if (args?.includes('--verify')) return ok('abc123');
				if (args?.[0] === 'worktree' && args?.[1] === 'add') {
					return fail(
						"fatal: 'feature-branch' is already used by worktree at '/elsewhere/feature'"
					);
				}
				if (args?.[0] === 'worktree' && args?.[1] === 'list') {
					return ok(
						'worktree /main/repo\nHEAD aaa\nbranch refs/heads/main\n\nworktree /elsewhere/feature\nHEAD abc123\nbranch refs/heads/feature-branch\n'
					);
				}
				return ok();
			});

			const result = (await invoke(
				'git:worktreeSetup',
				'/main/repo',
				'/worktrees/feature',
				'feature-branch'
			)) as any;

			expect(result.existingPath).toBe('/elsewhere/feature');
			expect(isWorktreeCreatedByMaestro('/elsewhere/feature')).toBe(true);
			expect(isWorktreeCreatedByMaestro('/physical/elsewhere/feature')).toBe(true);
		});
	});

	describe('git:worktreeCheckout', () => {
		it('refuses without running git while the guard reports a blocker', async () => {
			mockBranchSwitchBlocker.mockResolvedValue('Maestro has a turn running in this working tree.');

			expect(await invoke('git:worktreeCheckout', '/worktree/path', 'feature/x', false)).toEqual({
				success: false,
				hasUncommittedChanges: false,
				error: 'Maestro has a turn running in this working tree.',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should switch branch successfully in worktree',
				cwd: '/worktree/path',
				branch: 'feature-branch',
				createIfMissing: false,
				responses: [ok(), ok('abc123456789'), ok("Switched to branch 'feature-branch'")],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'feature-branch'],
					['checkout', 'feature-branch'],
				],
				expected: { success: true, hasUncommittedChanges: false },
			},
			{
				label: 'should fail when worktree has uncommitted changes',
				cwd: '/worktree/path',
				branch: 'feature-branch',
				createIfMissing: false,
				responses: [ok('M  modified.ts\nA  added.ts\n?? untracked.ts\n')],
				expectedCalls: [['status', '--porcelain']],
				expected: {
					success: false,
					hasUncommittedChanges: true,
					error: 'Worktree has uncommitted changes. Please commit or stash them first.',
				},
			},
			{
				label: 'should fail when branch does not exist and createIfMissing is false',
				cwd: '/worktree/path',
				branch: 'nonexistent-branch',
				createIfMissing: false,
				responses: [ok(), fail('fatal: Needed a single revision')],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'nonexistent-branch'],
				],
				expected: {
					success: false,
					hasUncommittedChanges: false,
					error: "Branch 'nonexistent-branch' does not exist",
				},
			},
			{
				label: 'should create branch when it does not exist and createIfMissing is true',
				cwd: '/worktree/path',
				branch: 'new-feature',
				createIfMissing: true,
				responses: [
					ok(),
					fail('fatal: Needed a single revision'),
					ok("Switched to a new branch 'new-feature'"),
				],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'new-feature'],
					['checkout', '-b', 'new-feature'],
				],
				expected: { success: true, hasUncommittedChanges: false },
			},
			{
				label: 'should fail when git status command fails',
				cwd: '/not/a/worktree',
				branch: 'feature-branch',
				createIfMissing: false,
				responses: [fail('fatal: not a git repository')],
				expectedCalls: [['status', '--porcelain']],
				expected: {
					success: false,
					hasUncommittedChanges: false,
					error: 'Failed to check git status',
				},
			},
			{
				label: 'should fail when checkout command fails',
				cwd: '/worktree/path',
				branch: 'feature-branch',
				createIfMissing: false,
				responses: [
					ok(),
					ok('abc123'),
					fail("error: pathspec 'feature-branch' did not match any file(s) known to git", 1),
				],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'feature-branch'],
					['checkout', 'feature-branch'],
				],
				expected: {
					success: false,
					hasUncommittedChanges: false,
					error: "error: pathspec 'feature-branch' did not match any file(s) known to git",
				},
			},
			{
				label: 'should return fallback error when checkout fails without stderr',
				cwd: '/worktree/path',
				branch: 'feature-branch',
				createIfMissing: false,
				responses: [ok(), ok('abc123'), fail('', 1)],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'feature-branch'],
					['checkout', 'feature-branch'],
				],
				expected: { success: false, hasUncommittedChanges: false, error: 'Checkout failed' },
			},
			{
				label: 'should handle branch names with slashes',
				cwd: '/worktree/path',
				branch: 'feature/my-awesome-feature',
				createIfMissing: false,
				responses: [ok(), ok('abc123'), ok("Switched to branch 'feature/my-awesome-feature'")],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'feature/my-awesome-feature'],
					['checkout', 'feature/my-awesome-feature'],
				],
				expected: { success: true, hasUncommittedChanges: false },
			},
			{
				label: 'should detect only whitespace in status as no uncommitted changes',
				cwd: '/worktree/path',
				branch: 'main',
				createIfMissing: false,
				responses: [ok('   \n  \n'), ok('abc123'), ok("Switched to branch 'main'")],
				expectedCalls: [
					['status', '--porcelain'],
					['rev-parse', '--verify', 'main'],
					['checkout', 'main'],
				],
				expected: { success: true, hasUncommittedChanges: false },
			},
		])('$label', async ({ cwd, branch, createIfMissing, responses, expectedCalls, expected }) => {
			mockGitOnce(...responses);
			const result = await invoke('git:worktreeCheckout', cwd, branch, createIfMissing);
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(expectedCalls.length);
			for (const args of expectedCalls) {
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', args, cwd);
			}
			expect(result).toEqual(expected);
		});

		it('rejects flag-like branch names before invoking git', async () => {
			const handler = handlers.get('git:worktreeCheckout');
			const result = await handler!({} as any, '/worktree/path', '--orphan=evil', true);

			expect(result).toEqual({
				success: false,
				hasUncommittedChanges: false,
				error:
					'Invalid branch name: --orphan=evil (it starts with "-", so git would read it as an option)',
			});
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
		});
	});

	describe('git:createPR', () => {
		const ENRICHED_PATH = expect.objectContaining({
			PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
		});

		it('should create PR successfully via gh CLI', async () => {
			mockGitOnce(ok('Everything up-to-date'), ok('https://github.com/user/repo/pull/123'));

			const result = await invoke(
				'git:createPR',
				'/worktree/path',
				'main',
				'Add new feature',
				'This PR adds a new feature'
			);

			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['push', '-u', 'origin', 'HEAD'],
				'/worktree/path',
				ENRICHED_PATH
			);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'gh',
				[
					'pr',
					'create',
					'--base',
					'main',
					'--title',
					'Add new feature',
					'--body',
					'This PR adds a new feature',
				],
				'/worktree/path',
				ENRICHED_PATH
			);
			expect(result).toEqual({ success: true, prUrl: 'https://github.com/user/repo/pull/123' });
		});

		it.each([
			{
				label: 'should return error when gh CLI is not installed',
				ghResponse: fail('command not found: gh', 127),
				expectedError: 'GitHub CLI (gh) is not installed. Please install it to create PRs.',
			},
			{
				label: 'should return error when gh is not recognized',
				ghResponse: fail("'gh' is not recognized as an internal or external command", 1),
				expectedError: 'GitHub CLI (gh) is not installed. Please install it to create PRs.',
			},
			{
				label: 'should return error when gh pr create fails',
				ghResponse: fail('pull request already exists for branch feature-branch', 1),
				expectedError: 'pull request already exists for branch feature-branch',
			},
			{
				label: 'should return fallback error when gh fails without stderr',
				ghResponse: fail('', 1),
				expectedError: 'Failed to create PR',
			},
		])('$label', async ({ ghResponse, expectedError }) => {
			mockGitOnce(ok('Everything up-to-date'), ghResponse);
			expect(await invoke('git:createPR', '/worktree/path', 'main', 'Title', 'Body')).toEqual({
				success: false,
				error: expectedError,
			});
		});

		it('should return error when push fails', async () => {
			mockGitOnce(fail('fatal: unable to access remote repository'));
			expect(await invoke('git:createPR', '/worktree/path', 'main', 'Title', 'Body')).toEqual({
				success: false,
				error: 'Failed to push branch: fatal: unable to access remote repository',
			});
		});

		it('should use custom gh path when provided', async () => {
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('/opt/homebrew/bin/gh');
			mockGitOnce(ok('Everything up-to-date'), ok('https://github.com/user/repo/pull/456'));

			const result = await invoke(
				'git:createPR',
				'/worktree/path',
				'main',
				'Title',
				'Body',
				'/opt/homebrew/bin/gh'
			);

			expect(cliDetection.resolveGhPath).toHaveBeenCalledWith('/opt/homebrew/bin/gh');
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'/opt/homebrew/bin/gh',
				['pr', 'create', '--base', 'main', '--title', 'Title', '--body', 'Body'],
				'/worktree/path',
				ENRICHED_PATH
			);
			expect(result).toEqual({ success: true, prUrl: 'https://github.com/user/repo/pull/456' });
		});

		it('should proceed without enriched PATH when getShellPath rejects', async () => {
			vi.mocked(shellPathModule.getShellPath).mockRejectedValueOnce(
				new Error('Shell exited with code 1')
			);
			mockGitOnce(ok('Everything up-to-date'), ok('https://github.com/user/repo/pull/789'));

			const result = await invoke('git:createPR', '/worktree/path', 'main', 'Title', 'Body');

			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['push', '-u', 'origin', 'HEAD'],
				'/worktree/path',
				undefined
			);
			expect(result).toEqual({ success: true, prUrl: 'https://github.com/user/repo/pull/789' });
		});

		describe('on an SSH remote', () => {
			const sshRemote = {
				id: 'ssh-remote-123',
				name: 'devbox',
				enabled: true,
				host: 'devbox.example.com',
				port: 22,
			};

			beforeEach(() => {
				mockSettingsStore.get.mockReturnValue([sshRemote]);
			});

			it('pushes and runs gh pr create on the remote, never locally', async () => {
				vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(ok());
				vi.mocked(sshCommandBuilder.buildSshCommand).mockResolvedValueOnce({
					command: 'ssh',
					args: ['devbox.example.com', 'gh pr create'],
				});
				mockGitOnce(ok('https://github.com/user/repo/pull/7\n'));

				const result = await invoke(
					'git:createPR',
					'/home/user/worktrees/repo/feature',
					'main',
					'Title',
					'Body',
					'/opt/homebrew/bin/gh',
					'ssh-remote-123'
				);

				expect(remoteGit.execGitRemote).toHaveBeenCalledWith(['push', '-u', 'origin', 'HEAD'], {
					sshRemote,
					remoteCwd: '/home/user/worktrees/repo/feature',
				});
				expect(sshCommandBuilder.buildSshCommand).toHaveBeenCalledWith(sshRemote, {
					command: 'gh',
					args: ['pr', 'create', '--base', 'main', '--title', 'Title', '--body-file', '-'],
					cwd: '/home/user/worktrees/repo/feature',
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'ssh',
					['devbox.example.com', 'gh pr create'],
					undefined,
					{ input: 'Body' }
				);
				expect(result).toEqual({ success: true, prUrl: 'https://github.com/user/repo/pull/7' });
			});

			it('stops before gh when the remote push fails', async () => {
				vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(fail('rejected', 1));

				const result = await invoke(
					'git:createPR',
					'/home/user/worktrees/repo/feature',
					'main',
					'Title',
					'Body',
					undefined,
					'ssh-remote-123'
				);

				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
				expect(result).toEqual({ success: false, error: 'Failed to push branch: rejected' });
			});

			it('names the remote when gh is missing there', async () => {
				vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(ok());
				mockGitOnce(fail('sh: 1: gh: command not found', 127));

				expect(
					await invoke(
						'git:createPR',
						'/home/user/worktrees/repo/feature',
						'main',
						'Title',
						'Body',
						undefined,
						'ssh-remote-123'
					)
				).toEqual({
					success: false,
					error:
						'GitHub CLI (gh) is not installed on devbox. Please install it there to create PRs.',
				});
			});

			it('reports an unknown SSH remote without running anything', async () => {
				const result = await invoke(
					'git:createPR',
					'/home/user/worktrees/repo/feature',
					'main',
					'Title',
					'Body',
					undefined,
					'missing-remote'
				);

				expect(remoteGit.execGitRemote).not.toHaveBeenCalled();
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
				expect(result).toEqual({ success: false, error: 'SSH remote not found: missing-remote' });
			});
		});
	});

	describe('git:checkGhCli', () => {
		const EXPANDED_ENV = { PATH: '/expanded/path:/usr/bin' };

		beforeEach(() => {
			vi.mocked(cliDetection.getCachedGhStatus).mockReturnValue(null);
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('gh');
		});

		describe('with an SSH remote', () => {
			const sshRemote = { id: 'ssh-remote-123', name: 'devbox', host: 'devbox.example.com' };

			beforeEach(() => {
				mockSettingsStore.get.mockReturnValue([sshRemote]);
			});

			it('runs both probes on the remote, where gh pr create runs', async () => {
				vi.mocked(sshCommandBuilder.buildSshCommand).mockResolvedValue({
					command: 'ssh',
					args: ['devbox.example.com', 'gh'],
				});
				mockGitOnce(ok('gh version 2.40.1'), fail('not logged in', 1));

				const result = await invoke('git:checkGhCli', undefined, 'ssh-remote-123');

				expect(sshCommandBuilder.buildSshCommand).toHaveBeenCalledWith(sshRemote, {
					command: 'gh',
					args: ['--version'],
				});
				expect(sshCommandBuilder.buildSshCommand).toHaveBeenCalledWith(sshRemote, {
					command: 'gh',
					args: ['auth', 'status'],
				});
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(2);
				expect(execFile.execFileNoThrow).not.toHaveBeenCalledWith(
					'gh',
					expect.anything(),
					expect.anything(),
					expect.anything()
				);
				expect(cliDetection.setCachedGhStatus).not.toHaveBeenCalled();
				expect(result).toEqual({ installed: true, authenticated: false });
			});

			it('reads a remote without gh as not installed', async () => {
				mockGitOnce(fail('gh: command not found', 127));
				const result = await invoke('git:checkGhCli', undefined, 'ssh-remote-123');
				expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(1);
				expect(result).toEqual({ installed: false, authenticated: false });
			});
		});

		it.each([
			{
				label:
					'should return installed: true and authenticated: true when gh is installed and authed',
				responses: [ok('gh version 2.40.1\n'), ok('github.com\n  Logged in\n')],
				expectedCalls: 2,
				expected: { installed: true, authenticated: true },
			},
			{
				label: 'should return installed: false when gh is not installed',
				responses: [fail('command not found: gh', 127)],
				expectedCalls: 1,
				expected: { installed: false, authenticated: false },
			},
			{
				label:
					'should return installed: true and authenticated: false when gh is installed but not authed',
				responses: [
					ok('gh version 2.40.1\n'),
					fail('You are not logged into any GitHub hosts.', 1),
				],
				expectedCalls: 2,
				expected: { installed: true, authenticated: false },
			},
		])('$label', async ({ responses, expectedCalls, expected }) => {
			mockGitOnce(...responses);
			const result = await invoke('git:checkGhCli');
			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(expectedCalls);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'gh',
				['--version'],
				undefined,
				EXPANDED_ENV
			);
			if (expectedCalls === 2) {
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'gh',
					['auth', 'status'],
					undefined,
					EXPANDED_ENV
				);
			}
			expect(result).toEqual(expected);
		});

		it('should use cached result when available and no custom ghPath', async () => {
			vi.mocked(cliDetection.getCachedGhStatus).mockReturnValue({
				installed: true,
				authenticated: true,
			});

			const result = await invoke('git:checkGhCli');

			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			expect(cliDetection.getCachedGhStatus).toHaveBeenCalledWith('gh');
			expect(result).toEqual({ installed: true, authenticated: true });
		});

		it('should bypass cache when custom ghPath is provided', async () => {
			vi.mocked(cliDetection.getCachedGhStatus).mockReturnValue({
				installed: true,
				authenticated: true,
			});
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('/opt/homebrew/bin/gh');
			mockGitOnce(ok('gh version 2.40.1\n'), fail('Not logged in', 1));

			const result = await invoke('git:checkGhCli', '/opt/homebrew/bin/gh');

			expect(cliDetection.resolveGhPath).toHaveBeenCalledWith('/opt/homebrew/bin/gh');
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'/opt/homebrew/bin/gh',
				['--version'],
				undefined,
				EXPANDED_ENV
			);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'/opt/homebrew/bin/gh',
				['auth', 'status'],
				undefined,
				EXPANDED_ENV
			);
			expect(result).toEqual({ installed: true, authenticated: false });
		});

		it('should cache result when checking without custom ghPath', async () => {
			mockGitOnce(ok('gh version 2.40.1\n'), ok('Logged in\n'));
			await invoke('git:checkGhCli');
			expect(cliDetection.setCachedGhStatus).toHaveBeenCalledWith('gh', true, true);
		});

		it('should not cache result when using custom ghPath', async () => {
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('/custom/path/gh');
			mockGitOnce(ok('gh version 2.40.1\n'), ok('Logged in\n'));
			await invoke('git:checkGhCli', '/custom/path/gh');
			expect(cliDetection.setCachedGhStatus).not.toHaveBeenCalled();
		});
	});

	describe('git:createGist', () => {
		it('sends the content on stdin AND the expanded env', async () => {
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('gh');
			mockGitOnce(ok('https://gist.github.com/user/abc123\n'));

			const result = await invoke(
				'git:createGist',
				'log.txt',
				'gist body contents',
				'a description',
				false
			);

			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'gh',
				expect.arrayContaining(['gist', 'create', '--filename', 'log.txt']),
				undefined,
				{ input: 'gist body contents', env: { PATH: '/expanded/path:/usr/bin' } }
			);
			expect(result).toEqual({ success: true, gistUrl: 'https://gist.github.com/user/abc123' });
		});

		it('honors a custom ghPath', async () => {
			vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('/custom/bin/gh');
			mockGitOnce(ok('https://gist.github.com/user/def456\n'));

			await invoke('git:createGist', 'log.txt', 'body', '', false, '/custom/bin/gh');

			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'/custom/bin/gh',
				expect.any(Array),
				undefined,
				expect.objectContaining({ env: { PATH: '/expanded/path:/usr/bin' } })
			);
		});

		// This handler is where the Publish Gist modal and `maestro-cli gist
		// create` meet, so it is where the secret screen has to refuse. Tokens
		// are assembled at runtime so no literal sits in the repository.
		describe('secret screen', () => {
			const githubToken = ['ghp', 'a1B2c3D4e5'.repeat(4).slice(0, 36)].join('_');
			const body = `# Session\n\nthe agent printed ${githubToken} here\n`;

			it('refuses a gist whose content holds a token, and runs no gh command', async () => {
				const handler = handlers.get('git:createGist');
				const result = await handler!({} as any, 'session_context.md', body, '', false);

				expect(result).toEqual({
					success: false,
					error: 'Found 1 possible secret in the gist. Nothing was sent.',
					code: 'SECRETS_FOUND',
					secretFindings: [
						{
							kind: 'github-token',
							line: 3,
							preview: `••••••••${githubToken.slice(-4)}`,
							source: 'session_context.md',
						},
					],
				});
				expect(JSON.stringify(result)).not.toContain(githubToken);
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			});

			it('screens the description too', async () => {
				const handler = handlers.get('git:createGist');
				const result = await handler!({} as any, 'notes.md', 'clean body', githubToken, true);

				expect(result.success).toBe(false);
				expect(result.secretFindings).toEqual([
					expect.objectContaining({ kind: 'github-token', source: 'description' }),
				]);
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			});

			it('publishes the same content when the caller allows secrets', async () => {
				const cliDetection = await import('../../../../main/utils/cliDetection');
				vi.mocked(cliDetection.resolveGhPath).mockResolvedValue('gh');
				vi.mocked(execFile.execFileNoThrow).mockResolvedValueOnce({
					stdout: 'https://gist.github.com/user/allowed\n',
					stderr: '',
					exitCode: 0,
				});

				const handler = handlers.get('git:createGist');
				const result = await handler!({} as any, 'session_context.md', body, '', false, undefined, {
					allowSecrets: true,
				});

				expect(result).toEqual({ success: true, gistUrl: 'https://gist.github.com/user/allowed' });
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
					'gh',
					expect.any(Array),
					undefined,
					expect.objectContaining({ input: body })
				);
			});

			it('does not read a truthy non-boolean as consent', async () => {
				const handler = handlers.get('git:createGist');
				const result = await handler!({} as any, 'session_context.md', body, '', false, undefined, {
					allowSecrets: 'yes',
				});

				expect(result.code).toBe('SECRETS_FOUND');
				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			});
		});
	});

	describe('git:getDefaultBranch', () => {
		it('should detect the default branch on the SSH remote by querying ls-remote --symref origin HEAD first', async () => {
			mockSettingsStore.get.mockReturnValue([
				{
					id: 'ssh-remote-123',
					name: 'devbox',
					enabled: true,
					host: 'devbox.example.com',
					port: 22,
				},
			]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(
				ok('ref: refs/heads/master\tHEAD\nabc123\tHEAD\n')
			);

			const result = await invoke('git:getDefaultBranch', '/home/dev/repo', 'ssh-remote-123');

			expect(remoteGit.execGitRemote).toHaveBeenCalledWith(
				['ls-remote', '--symref', 'origin', 'HEAD'],
				{
					sshRemote: expect.objectContaining({ id: 'ssh-remote-123' }),
					remoteCwd: '/home/dev/repo',
				}
			);
			expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
			expect(result).toEqual({ success: true, branch: 'master' });

			// Second call within 60s TTL returns cached branch without another SSH call.
			const cachedResult = await invoke('git:getDefaultBranch', '/home/dev/repo', 'ssh-remote-123');
			expect(cachedResult).toEqual({ success: true, branch: 'master' });
			expect(remoteGit.execGitRemote).toHaveBeenCalledTimes(1);
		});

		it('falls back in 1 batched SSH shell call when remote ls-remote fails without caching the offline guess', async () => {
			mockSettingsStore.get.mockReturnValue([
				{
					id: 'ssh-remote-123',
					name: 'devbox',
					enabled: true,
					host: 'devbox.example.com',
					port: 22,
				},
			]);
			vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(fail('fatal: unable to access'));
			vi.mocked(remoteGit.execShellRemote).mockResolvedValueOnce(ok('SYM:origin/main\n'));

			const result = await invoke('git:getDefaultBranch', '/home/dev/repo', 'ssh-remote-123');
			expect(result).toEqual({ success: true, branch: 'main' });
			expect(remoteGit.execShellRemote).toHaveBeenCalledTimes(1);

			// Next call after reconnect must query origin live rather than returning cached fallback.
			vi.mocked(remoteGit.execGitRemote).mockResolvedValueOnce(
				ok('ref: refs/heads/trunk\tHEAD\nabc123\tHEAD\n')
			);
			const reconnected = await invoke('git:getDefaultBranch', '/home/dev/repo', 'ssh-remote-123');
			expect(reconnected).toEqual({ success: true, branch: 'trunk' });
		});

		it.each([
			{
				label:
					'should query ls-remote --symref origin HEAD first so renamed default branches are picked up',
				responses: [ok('ref: refs/heads/main\tHEAD\nabc123\tHEAD\n')],
				expectedCalls: [['ls-remote', '--symref', 'origin', 'HEAD']],
				expected: { success: true, branch: 'main' },
			},
			{
				label: 'should fall back to local symbolic-ref when ls-remote fails (offline)',
				responses: [fail('fatal: unable to access remote'), ok('origin/main\n')],
				expectedCalls: [
					['ls-remote', '--symref', 'origin', 'HEAD'],
					['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
				],
				expected: { success: true, branch: 'main' },
			},
			{
				label: 'should return master when remote reports master as HEAD branch',
				responses: [ok('ref: refs/heads/master\tHEAD\nabc123\tHEAD\n')],
				expectedCalls: [['ls-remote', '--symref', 'origin', 'HEAD']],
				expected: { success: true, branch: 'master' },
			},
			{
				label:
					'should fallback to main branch when remote and symbolic-ref fail but main exists locally',
				responses: [
					fail('fatal: unable to access remote'),
					fail('fatal: not a symbolic ref'),
					ok('abc123def456\n'),
				],
				expectedCalls: [
					['ls-remote', '--symref', 'origin', 'HEAD'],
					['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
					['rev-parse', '--verify', 'main'],
				],
				expected: { success: true, branch: 'main' },
			},
			{
				label: 'should fallback to master branch when remote, symbolic-ref, and main fail',
				responses: [
					fail('fatal: unable to access remote'),
					fail('fatal: not a symbolic ref'),
					fail('fatal: Needed a single revision'),
					ok('abc123def456\n'),
				],
				expectedCalls: [
					['ls-remote', '--symref', 'origin', 'HEAD'],
					['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
					['rev-parse', '--verify', 'master'],
				],
				expected: { success: true, branch: 'master' },
			},
			{
				label:
					'should return error when neither main nor master exist and remote/symbolic-ref fail',
				responses: [
					fail('fatal: no remote'),
					fail('fatal: not a symbolic ref'),
					fail('fatal: Needed a single revision'),
					fail('fatal: Needed a single revision'),
				],
				expectedCalls: [['ls-remote', '--symref', 'origin', 'HEAD']],
				expected: { success: false, error: 'Error: Could not determine default branch' },
			},
			{
				label: 'should handle custom default branch names from remote',
				responses: [ok('ref: refs/heads/develop\tHEAD\nabc123\tHEAD\n')],
				expectedCalls: [['ls-remote', '--symref', 'origin', 'HEAD']],
				expected: { success: true, branch: 'develop' },
			},
			{
				label: 'should fallback when remote output does not contain symref HEAD line',
				responses: [ok('abc123\tHEAD\n'), fail('fatal: not a symbolic ref'), ok('abc123\n')],
				expectedCalls: [
					['ls-remote', '--symref', 'origin', 'HEAD'],
					['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
					['rev-parse', '--verify', 'main'],
				],
				expected: { success: true, branch: 'main' },
			},
		])('$label', async ({ responses, expectedCalls, expected }) => {
			mockGitOnce(...responses);
			const result = await invoke('git:getDefaultBranch', '/test/repo');
			for (const args of expectedCalls) {
				expect(execFile.execFileNoThrow).toHaveBeenCalledWith('git', args, '/test/repo');
			}
			expect(result).toEqual(expected);
		});

		it('does not cache local offline fallback guesses so reconnecting immediately picks up origin HEAD', async () => {
			mockGitOnce(
				fail('fatal: unable to access remote'),
				fail('fatal: not a symbolic ref'),
				ok('abc123\n')
			);
			expect(await invoke('git:getDefaultBranch', '/test/offline-repo')).toEqual({
				success: true,
				branch: 'main',
			});

			mockGitOnce(ok('ref: refs/heads/trunk\tHEAD\nabc123\tHEAD\n'));
			expect(await invoke('git:getDefaultBranch', '/test/offline-repo')).toEqual({
				success: true,
				branch: 'trunk',
			});
		});

		it('allows bypassing the TTL cache with bypassCache: true for live PR creation checks', async () => {
			mockGitOnce(ok('ref: refs/heads/main\tHEAD\nabc123\tHEAD\n'));
			expect(await invoke('git:getDefaultBranch', '/test/pr-repo')).toEqual({
				success: true,
				branch: 'main',
			});

			mockGitOnce(ok('ref: refs/heads/release\tHEAD\ndef456\tHEAD\n'));
			expect(
				await invoke('git:getDefaultBranch', '/test/pr-repo', undefined, { bypassCache: true })
			).toEqual({
				success: true,
				branch: 'release',
			});
		});
	});

	describe('git:listWorktrees', () => {
		const SSH_CONFIG = { id: 'ssh-1', host: 'example.com', enabled: true };

		it('preserves the empty-list contract for legacy SSH callers on a Git failure', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
			vi.mocked(remoteGit.listWorktreesRemote).mockResolvedValueOnce({
				success: false,
				error: 'not a git repository',
			});
			expect(await invoke('git:listWorktrees', '/not-a-repo', 'ssh-1')).toEqual({
				success: true,
				worktrees: [],
			});
		});

		it.each([false, true])(
			'batches SSH path resolution, worktree list, and alias probing into 1 call (prunable: %s)',
			async (isPrunable) => {
				mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
				const saved = '/old-alias/review';
				const alias = '/data/trees/group/review';
				const missing = '/data/trees/group/removed';
				const unresolved = '/data/trees/inaccessible/review';
				const unsafe = '/data/trees/line\nfeed';
				const worktrees = [
					{ path: '/data/repo.git', head: '', branch: null, isBare: true },
					{
						path: alias,
						head: 'abc',
						branch: 'review',
						isBare: false,
						resolvedPath: '/migrated-group/review',
					},
					{
						path: missing,
						head: 'def',
						branch: 'removed',
						isBare: false,
						...(isPrunable ? { isPrunable: true } : {}),
						resolvedPath: '/migrated-group/removed',
						pathMissing: true,
					},
					{
						path: unresolved,
						head: 'ghi',
						branch: 'unreadable',
						isBare: false,
						pathUnresolved: true,
					},
					{ path: unsafe, head: 'jkl', branch: 'unsafe', isBare: false, pathUnresolved: true },
				];
				vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
					success: true,
					data: {
						resolvedCwd: '/data/repo',
						resolvedBasePath: '/data/trees',
						resolvedSessionPaths: { [saved]: '/migrated-group/review' },
						worktrees,
					},
				});

				const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees', [
					saved,
					saved,
				]);

				expect(remoteGit.listWorktreesWithPathsRemote).toHaveBeenCalledWith(
					'~/repo',
					'~/trees',
					[saved, saved],
					SSH_CONFIG
				);
				expect(result).toEqual({
					success: true,
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/trees',
					resolvedSessionPaths: { [saved]: '/migrated-group/review' },
					worktrees,
				});
			}
		);

		it('withholds reconciliation metadata when the batched SSH probe fails', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
			vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
				success: false,
				error: 'SSH connection timed out during alias probe',
			});

			const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees', [
				'/old-alias/deleted',
			]);

			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('SSH connection timed out during alias probe'),
			});
			expect(result).not.toHaveProperty('worktrees');
			expect(result).not.toHaveProperty('missingSessionPaths');
		});

		it('forwards unresolved SSH aliases without withholding the healthy registry', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
			const worktrees = [
				{
					path: '/data/repo',
					head: 'abc',
					branch: 'main',
					isBare: false,
					resolvedPath: '/data/repo',
				},
				{
					path: '/data/trees/live',
					head: 'def',
					branch: 'live',
					isBare: false,
					resolvedPath: '/data/trees/live',
				},
			];
			const payload = {
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/trees',
				unresolvedSessionPaths: ['/old-alias/unreadable'],
				worktrees,
			};
			vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
				success: true,
				data: payload,
			});

			const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees', [
				'/old-alias/unreadable',
			]);

			expect(result).toEqual({ success: true, ...payload });
		});

		it.each([false, true])(
			'lists the SSH registry and forwards missing old aliases when a live child is present: %s',
			async (hasLiveChild) => {
				mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
				const sessionPaths = ['/old-alias/deleted', '/old-alias/live'];
				const worktrees = [
					{
						path: '/data/repo',
						head: 'abc',
						branch: 'main',
						isBare: false,
						resolvedPath: '/data/repo',
					},
					...(hasLiveChild
						? [
								{
									path: '/data/trees/live',
									head: 'def',
									branch: 'live',
									isBare: false,
									resolvedPath: '/data/trees/live',
								},
							]
						: []),
				];
				const payload = {
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/trees',
					resolvedSessionPaths: {
						'/old-alias/deleted': '/data/trees/deleted',
						'/old-alias/live': '/data/trees/live',
					},
					missingSessionPaths: ['/old-alias/deleted'],
					worktrees,
				};
				vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
					success: true,
					data: payload,
				});

				const result = await invoke(
					'git:listWorktrees',
					'~/repo',
					'ssh-1',
					'~/trees',
					sessionPaths
				);

				expect(remoteGit.listWorktreesWithPathsRemote).toHaveBeenCalledWith(
					'~/repo',
					'~/trees',
					sessionPaths,
					SSH_CONFIG
				);
				expect(result).toEqual({ success: true, ...payload });
			}
		);

		it.each(['SSH connection timed out', 'Permission denied', 'Malformed remote path output'])(
			'fails SSH discovery cleanly on batched probe error: %s',
			async (error) => {
				mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
				vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
					success: false,
					error,
				});

				const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees', [
					'/old-alias/deleted',
					'/old-alias/live',
				]);

				expect(result).toMatchObject({ success: false, error: expect.stringContaining(error) });
				expect(result).not.toHaveProperty('worktrees');
				expect(result).not.toHaveProperty('missingSessionPaths');
				expect(remoteGit.listWorktreesRemote).not.toHaveBeenCalled();
			}
		);

		it('resolves SSH directories before listing and returns canonical paths', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
			const worktrees = [
				{
					path: '/data/repo',
					head: 'abc',
					branch: 'main',
					isBare: false,
					resolvedPath: '/data/repo',
				},
			];
			vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
				success: true,
				data: {
					worktrees,
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/trees',
				},
			});

			const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees');

			expect(remoteGit.listWorktreesWithPathsRemote).toHaveBeenCalledWith(
				'~/repo',
				'~/trees',
				[],
				SSH_CONFIG
			);
			expect(result).toEqual({
				success: true,
				worktrees,
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/trees',
			});
		});

		it('fails SSH discovery when the base directory cannot be resolved', async () => {
			mockSettingsStore.get.mockReturnValue([SSH_CONFIG]);
			vi.mocked(remoteGit.listWorktreesWithPathsRemote).mockResolvedValueOnce({
				success: false,
				error: 'Permission denied',
			});

			const result = await invoke('git:listWorktrees', '~/repo', 'ssh-1', '~/trees');

			expect(result).toMatchObject({
				success: false,
				error: expect.stringContaining('Permission denied'),
			});
			expect(remoteGit.listWorktreesRemote).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should return list of worktrees with parsed details',
				cwd: '/home/user/project',
				response: ok(
					'worktree /home/user/project\nHEAD abc123def456789\nbranch refs/heads/main\n\nworktree /home/user/project-feature\nHEAD def456abc789012\nbranch refs/heads/feature/new-feature\n\n'
				),
				expected: [
					{ path: '/home/user/project', head: 'abc123def456789', branch: 'main', isBare: false },
					{
						path: '/home/user/project-feature',
						head: 'def456abc789012',
						branch: 'feature/new-feature',
						isBare: false,
					},
				],
			},
			{
				label: 'should return empty list when not a git repository',
				cwd: '/not/a/repo',
				response: fail('fatal: not a git repository'),
				expected: [],
			},
			{
				label: 'should return empty list when no worktrees exist',
				cwd: '/test/repo',
				response: ok(),
				expected: [],
			},
			{
				label: 'should handle detached HEAD state in worktree',
				cwd: '/home/user/project',
				response: ok(
					'worktree /home/user/project\nHEAD abc123def456789\nbranch refs/heads/main\n\nworktree /home/user/project-detached\nHEAD def456abc789012\ndetached\n\n'
				),
				expected: [
					{ path: '/home/user/project', head: 'abc123def456789', branch: 'main', isBare: false },
					{
						path: '/home/user/project-detached',
						head: 'def456abc789012',
						branch: null,
						isBare: false,
					},
				],
			},
			{
				label: 'should handle bare repository entry',
				cwd: '/home/user/project.git',
				response: ok('worktree /home/user/project.git\nbare\n\n'),
				expected: [{ path: '/home/user/project.git', head: '', branch: null, isBare: true }],
			},
			{
				label: 'should handle output without trailing newline',
				cwd: '/home/user/project',
				response: ok('worktree /home/user/project\nHEAD abc123def456789\nbranch refs/heads/main'),
				expected: [
					{ path: '/home/user/project', head: 'abc123def456789', branch: 'main', isBare: false },
				],
			},
			{
				label: 'should handle multiple worktrees with various branch formats',
				cwd: '/home/user/project',
				response: ok(
					'worktree /home/user/project\nHEAD abc123\nbranch refs/heads/main\n\nworktree /home/user/worktree-1\nHEAD def456\nbranch refs/heads/feature/deep/nested/branch\n\nworktree /home/user/worktree-2\nHEAD ghi789\nbranch refs/heads/bugfix-123\n\n'
				),
				expected: [
					{ path: '/home/user/project', head: 'abc123', branch: 'main', isBare: false },
					{
						path: '/home/user/worktree-1',
						head: 'def456',
						branch: 'feature/deep/nested/branch',
						isBare: false,
					},
					{ path: '/home/user/worktree-2', head: 'ghi789', branch: 'bugfix-123', isBare: false },
				],
			},
		])('$label', async ({ cwd, response, expected }) => {
			mockGit(response);
			const result = await invoke('git:listWorktrees', cwd);
			expect(execFile.execFileNoThrow).toHaveBeenCalledWith(
				'git',
				['worktree', 'list', '--porcelain'],
				cwd
			);
			expect(result).toEqual({ success: true, worktrees: expected });
		});
	});

	describe('git:scanWorktreeDirectory', () => {
		const dirEntries = (...names: string[]) =>
			names.map((name) => ({ name, isDirectory: () => true })) as any;

		function respondAsWorktreeAt(
			args: readonly string[] | undefined,
			workPath: string,
			{
				branch = path.basename(workPath),
				gitDir = '.git',
				gitCommonDir = '.git',
			}: { branch?: string | null; gitDir?: string; gitCommonDir?: string } = {}
		) {
			return buildRevParseOutput(args, workPath, {
				toplevel: workPath,
				branch,
				gitDir,
				gitCommonDir,
			});
		}

		it.each(['identity', 'dirent', 'group-read'])(
			'protects physical aliases of native errored candidates while discovering healthy siblings: %s',
			async (failure) => {
				const base = path.resolve('/alias/trees');
				const physicalBase = path.resolve('/physical/trees');
				const broken = path.join(base, 'broken');
				const physicalBroken = path.join(physicalBase, 'broken');
				vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) => {
					if (String(dir) === broken && failure === 'group-read') {
						throw Object.assign(new Error('EACCES: cannot read group'), { code: 'EACCES' });
					}
					if (String(dir) !== base) return [];
					return [
						{
							name: 'broken',
							isDirectory: () => {
								if (failure === 'dirent') throw new Error('Candidate metadata unavailable');
								return true;
							},
						},
						{ name: 'healthy', isDirectory: () => true },
					] as any;
				});
				vi.mocked(fsPromises.realpath).mockImplementation(async (value: any) => {
					const candidate = String(value);
					return candidate === base || candidate.startsWith(`${base}${path.sep}`)
						? path.join(physicalBase, path.relative(base, candidate))
						: candidate;
				});
				vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
					const candidate = String(cwd);
					if (candidate === broken && failure === 'group-read') {
						return fail('fatal: not a git repository');
					}
					if (candidate === broken && args?.includes('--git-dir') && failure === 'identity') {
						throw new Error('Candidate Git metadata unavailable');
					}
					return respondAsWorktreeAt(
						args,
						path.join(physicalBase, path.relative(base, candidate)),
						{ branch: path.basename(candidate) }
					);
				});

				const result = (await invoke('git:scanWorktreeDirectory', base)) as any;

				expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual(['healthy']);
				expect(result.unresolvedPaths).toEqual([broken, physicalBroken]);
				expect(result.scanFailed).toBeFalsy();
			}
		);

		it('derives an unresolved native leaf from its reachable symlinked group instead of the base', async () => {
			const base = path.resolve('/alias/trees');
			const physicalBase = path.resolve('/physical/trees');
			const group = path.join(base, 'group');
			const physicalGroup = path.resolve('/elsewhere/group');
			const broken = path.join(group, 'broken');
			vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === base) return dirEntries('group');
				if (String(dir) === group) return dirEntries('broken', 'healthy');
				return [];
			});
			vi.mocked(fsPromises.realpath).mockImplementation(async (value: any) => {
				const candidate = String(value);
				if (candidate === broken) {
					throw Object.assign(new Error('ENOENT: candidate moved during scan'), { code: 'ENOENT' });
				}
				if (candidate === group || candidate.startsWith(`${group}${path.sep}`)) {
					return path.join(physicalGroup, path.relative(group, candidate));
				}
				return candidate === base ? physicalBase : candidate;
			});
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const candidate = String(cwd);
				if (candidate === group) return fail('fatal: not a git repository');
				if (candidate === broken) throw new Error('Candidate moved during scan');
				return respondAsWorktreeAt(args, path.join(physicalGroup, 'healthy'));
			});

			const result = (await invoke('git:scanWorktreeDirectory', base)) as any;

			expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual(['healthy']);
			expect(result.unresolvedPaths).toEqual([broken, path.join(physicalGroup, 'broken')]);
			expect(result.unresolvedPaths).not.toContain(path.join(physicalBase, 'group', 'broken'));
			expect(result.scanFailed).toBeFalsy();
		});

		it.each(['unreadable', 'malformed'])(
			'isolates one bad native directory entry without withholding its healthy siblings: %s',
			async (kind) => {
				const parent = path.resolve('/parent');
				const broken = path.join(parent, 'broken');
				const badEntry =
					kind === 'unreadable'
						? {
								name: 'broken',
								isDirectory: () => {
									throw Object.assign(new Error('EACCES: metadata unavailable'), {
										code: 'EACCES',
									});
								},
							}
						: { name: 123, isDirectory: () => true };
				vi.mocked(fsPromises.readdir).mockResolvedValue([
					{ name: 'before', isDirectory: () => true },
					badEntry,
					{ name: 'after', isDirectory: () => true },
				] as any);
				vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) =>
					respondAsWorktreeAt(args, String(cwd))
				);

				const result = (await invoke('git:scanWorktreeDirectory', parent)) as any;

				expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual([
					'before',
					'after',
				]);
				expect(result.unresolvedPaths).toEqual([kind === 'unreadable' ? broken : parent]);
				expect(result.scanFailed).toBeFalsy();
			}
		);

		it('isolates a malformed SSH directory entry without withholding its healthy siblings', async () => {
			const parent = '/remote/trees';
			mockSettingsStore.get.mockReturnValue([{ id: 'ssh-1', host: 'example.com', enabled: true }]);
			vi.mocked(remoteGit.scanWorktreeDirectoryRemote).mockResolvedValueOnce({
				gitSubdirs: [
					{
						path: '/remote/trees/before',
						name: 'before',
						isWorktree: true,
						branch: 'before',
						repoRoot: '/remote/repo',
					},
					{
						path: '/remote/trees/after',
						name: 'after',
						isWorktree: true,
						branch: 'after',
						repoRoot: '/remote/repo',
					},
				],
				unresolvedPaths: [parent],
			});

			const result = (await invoke('git:scanWorktreeDirectory', parent, 'ssh-1')) as any;

			expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual([
				'before',
				'after',
			]);
			expect(result.unresolvedPaths).toEqual([parent]);
			expect(result.scanFailed).toBeFalsy();
		});

		it.each([
			'--is-inside-work-tree',
			'--show-toplevel',
			'--git-dir',
			'--git-common-dir',
			'--abbrev-ref',
		])(
			'isolates a rejecting candidate Git probe and discovers both healthy siblings: %s',
			async (probe) => {
				const parent = path.resolve('/parent');
				const broken = path.join(parent, 'broken');
				vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) =>
					String(dir) === parent ? dirEntries('before', 'broken', 'after') : []
				);
				vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
					const candidate = String(cwd);
					if (candidate === broken && args?.includes(probe)) {
						throw Object.assign(new Error('EACCES: candidate inaccessible'), { code: 'EACCES' });
					}
					return respondAsWorktreeAt(args, candidate);
				});

				const result = (await invoke('git:scanWorktreeDirectory', parent)) as any;

				expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual([
					'before',
					'after',
				]);
				expect(result.unresolvedPaths).toEqual([broken]);
				expect(result.scanFailed).toBeFalsy();
			}
		);

		it.each(['--is-inside-work-tree', '--show-toplevel', '--git-dir', '--git-common-dir'])(
			'preserves an uncertain candidate after a nonzero identity probe: %s',
			async (probe) => {
				const parent = path.resolve('/parent');
				const broken = path.join(parent, 'broken');
				vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) =>
					String(dir) === parent ? dirEntries('broken', 'healthy') : []
				);
				vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
					const candidate = String(cwd);
					if (candidate === broken && args?.includes(probe)) {
						return fail('fatal: cannot read candidate Git metadata');
					}
					return respondAsWorktreeAt(args, candidate);
				});

				const result = (await invoke('git:scanWorktreeDirectory', parent)) as any;

				expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual(['healthy']);
				expect(result.unresolvedPaths).toEqual([broken]);
				expect(result.scanFailed).toBeFalsy();
			}
		);

		it('preserves the affected candidate after realpath failure while discovering its healthy sibling', async () => {
			const parent = path.resolve('/parent');
			const broken = path.join(parent, 'broken');
			vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) =>
				String(dir) === parent ? dirEntries('broken', 'healthy') : []
			);
			vi.mocked(fsPromises.realpath).mockRejectedValueOnce(
				Object.assign(new Error('EACCES: cannot canonicalize candidate'), { code: 'EACCES' })
			);
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) =>
				respondAsWorktreeAt(args, String(cwd))
			);

			const result = (await invoke('git:scanWorktreeDirectory', parent)) as any;

			expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual(['healthy']);
			expect(result.unresolvedPaths).toEqual([broken]);
			expect(result.scanFailed).toBeFalsy();
		});

		it('should find git repositories and worktrees in directory', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(
				dirEntries('main-repo', 'worktree-feature', 'regular-folder')
			);
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd);
				if (cwdStr.endsWith('main-repo')) {
					return respondAsWorktreeAt(args, path.join('/parent', 'main-repo'), { branch: 'main' });
				}
				if (cwdStr.endsWith('worktree-feature')) {
					return respondAsWorktreeAt(args, path.join('/parent', 'worktree-feature'), {
						branch: 'feature-branch',
						gitDir: path.join('/parent', 'main-repo', '.git', 'worktrees', 'worktree-feature'),
						gitCommonDir: path.join('/parent', 'main-repo', '.git'),
					});
				}
				if (cwdStr.endsWith('regular-folder') && args?.includes('--is-inside-work-tree')) {
					return fail('fatal: not a git repository');
				}
				return ok();
			});

			const result = await invoke('git:scanWorktreeDirectory', '/parent');

			expect(fsPromises.readdir).toHaveBeenCalledWith('/parent', { withFileTypes: true });
			expect(result).toEqual({
				success: true,
				gitSubdirs: [
					{
						path: path.join('/parent', 'main-repo'),
						name: 'main-repo',
						isWorktree: false,
						branch: 'main',
						repoRoot: path.join('/parent', 'main-repo'),
					},
					{
						path: path.join('/parent', 'worktree-feature'),
						name: 'worktree-feature',
						isWorktree: true,
						branch: 'feature-branch',
						repoRoot: path.join('/parent', 'main-repo'),
					},
				],
			});
		});

		it('does not spawn git for subdirectories without a .git entry', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('repo', 'plain-folder'));
			vi.mocked(fsPromises.stat).mockImplementation(async (p) => {
				if (String(p).replace(/\\/g, '/').endsWith('plain-folder/.git')) {
					throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
				}
				return {} as any;
			});
			mockWorktreeProbe({ toplevel: path.join('/parent', 'repo'), branch: 'main' });

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs.map((d: { name: string }) => d.name)).toEqual(['repo']);
			const gitCwds = vi
				.mocked(execFile.execFileNoThrow)
				.mock.calls.map((c) => String(c[2]).replace(/\\/g, '/'));
			expect(gitCwds.some((cwd) => cwd.endsWith('plain-folder'))).toBe(false);
		});

		it.each(['worktree gitfile', 'submodule gitfile', 'symlinked .git'])(
			'discovers a root with a real %s entry',
			async (kind) => {
				const actualFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');
				const os = await vi.importActual<typeof import('os')>('os');
				const parent = await actualFs.mkdtemp(path.join(os.tmpdir(), 'maestro-git-entry-'));
				const checkout = path.join(parent, 'checkout');
				try {
					await actualFs.mkdir(checkout);
					const gitDir = path.join(parent, 'git-dir');
					await actualFs.mkdir(gitDir);
					if (kind === 'symlinked .git') {
						await actualFs.symlink(
							gitDir,
							path.join(checkout, '.git'),
							process.platform === 'win32' ? 'junction' : 'dir'
						);
					} else {
						await actualFs.writeFile(path.join(checkout, '.git'), 'gitdir: ' + gitDir + '\n');
					}
					vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('checkout'));
					vi.mocked(fsPromises.stat).mockImplementation((p) => actualFs.stat(p) as any);
					mockWorktreeProbe({ gitDir, gitCommonDir: gitDir, branch: gitDir });
					const result = (await invoke('git:scanWorktreeDirectory', parent)) as any;
					expect(result.gitSubdirs).toHaveLength(1);
					expect(fsPromises.stat).toHaveBeenCalledWith(path.join(checkout, '.git'));
				} finally {
					vi.mocked(fsPromises.stat).mockResolvedValue({} as any);
					await actualFs.rm(parent, { recursive: true, force: true });
				}
			}
		);

		it('preserves readdir ordering when later inspections finish first', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('slow', 'fast'));
			vi.mocked(fsPromises.stat).mockResolvedValue({} as any);
			let releaseSlow!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseSlow = resolve;
			});
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				if (args?.includes('--is-inside-work-tree')) {
					if (String(cwd).endsWith('slow')) await gate;
					else releaseSlow();
				}
				return respondAsWorktreeAt(args, String(cwd));
			});
			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;
			expect(result.gitSubdirs.map((entry: { name: string }) => entry.name)).toEqual([
				'slow',
				'fast',
			]);
		});

		it('does not stat the host filesystem for a remote scan', async () => {
			mockSettingsStore.get.mockReturnValue([{ id: 'ssh-1', host: 'box', user: 'me' }]);
			vi.mocked(remoteGit.scanWorktreeDirectoryRemote).mockResolvedValueOnce({
				gitSubdirs: [
					{
						path: '/remote/checkout',
						name: 'checkout',
						isWorktree: true,
						branch: 'main',
						repoRoot: '/remote/repo',
					},
				],
			});
			const result = (await invoke('git:scanWorktreeDirectory', '/remote', 'ssh-1')) as any;
			expect(result.gitSubdirs).toHaveLength(1);
			expect(fsPromises.stat).not.toHaveBeenCalled();
			expect(fsPromises.readdir).not.toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should exclude hidden directories',
				entries: dirEntries('.git', '.hidden', 'visible-repo'),
				repoName: 'visible-repo',
				branch: 'main',
			},
			{
				label: 'should skip files (non-directories)',
				entries: [
					{ name: 'repo-dir', isDirectory: () => true },
					{ name: 'file.txt', isDirectory: () => false },
					{ name: 'README.md', isDirectory: () => false },
				] as any,
				repoName: 'repo-dir',
				branch: 'develop',
			},
			{
				label: 'should handle null branch when git branch command fails',
				entries: dirEntries('detached-repo'),
				repoName: 'detached-repo',
				branch: null as string | null,
			},
		])('$label', async ({ entries, repoName, branch }) => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(entries);
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				if (String(cwd).endsWith(repoName)) {
					return respondAsWorktreeAt(args, path.join('/parent', repoName), { branch });
				}
				return fail('fatal: not a git repository');
			});

			expect(await invoke('git:scanWorktreeDirectory', '/parent')).toEqual({
				success: true,
				gitSubdirs: [
					{
						path: path.join('/parent', repoName),
						name: repoName,
						isWorktree: false,
						branch,
						repoRoot: path.join('/parent', repoName),
					},
				],
			});
		});

		it('should return empty array when directory has no git repos', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('folder1', 'folder2'));
			mockGit(fail('fatal: not a git repository'));
			expect(await invoke('git:scanWorktreeDirectory', '/parent')).toEqual({
				success: true,
				gitSubdirs: [],
			});
		});

		it('should return empty array when directory is empty', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue([]);
			expect(await invoke('git:scanWorktreeDirectory', '/empty/parent')).toEqual({
				success: true,
				gitSubdirs: [],
			});
		});

		it('should handle readdir errors gracefully', async () => {
			vi.mocked(fsPromises.readdir).mockRejectedValue(
				new Error('ENOENT: no such file or directory')
			);
			expect(await invoke('git:scanWorktreeDirectory', '/nonexistent/path')).toEqual({
				success: true,
				gitSubdirs: [],
				scanFailed: true,
			});
		});

		it.each(['EPERM', 'EACCES'])(
			'reports scanFailed without a Sentry report when readdir fails with %s',
			async (code) => {
				vi.mocked(fsPromises.readdir).mockRejectedValue(
					Object.assign(new Error(`${code}: operation not permitted, scandir '/protected'`), {
						code,
					})
				);

				expect(await invoke('git:scanWorktreeDirectory', '/protected')).toEqual({
					success: true,
					gitSubdirs: [],
					scanFailed: true,
				});
				expect(captureException).not.toHaveBeenCalled();
			}
		);

		it('still reports an unexpected scan failure to Sentry', async () => {
			vi.mocked(fsPromises.readdir).mockRejectedValue(
				Object.assign(new Error('EIO: i/o error, scandir'), { code: 'EIO' })
			);

			expect(await invoke('git:scanWorktreeDirectory', '/failing/disk')).toEqual({
				success: true,
				gitSubdirs: [],
				scanFailed: true,
			});
			expect(captureException).toHaveBeenCalled();
		});

		it('should correctly calculate repo root for worktrees with relative git-common-dir', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('my-worktree'));
			mockWorktreeProbe({
				toplevel: path.join('/parent', 'my-worktree'),
				gitDir: '../main-repo/.git/worktrees/my-worktree',
				gitCommonDir: '../main-repo/.git',
				branch: 'feature-xyz',
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs[0].isWorktree).toBe(true);
			expect(result.gitSubdirs[0].branch).toBe('feature-xyz');
			expect(result.gitSubdirs[0].repoRoot).toMatch(/main-repo$/);
		});

		it('should exclude subdirectories that are inside a repo but not worktree roots', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(
				dirEntries('actual-worktree', 'build', 'src')
			);
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd).replace(/\\/g, '/');
				if (cwdStr.endsWith('actual-worktree')) {
					return respondAsWorktreeAt(args, path.join('/parent', 'actual-worktree'), {
						branch: 'feature-branch',
					});
				}
				if (['build', 'src'].includes(path.basename(cwdStr))) {
					return respondAsWorktreeAt(args, path.join('/parent', 'actual-worktree'), {
						branch: 'feature-branch',
					});
				}
				return fail('fatal: not a git repository');
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs).toHaveLength(1);
			expect(result.gitSubdirs[0].name).toBe('actual-worktree');
			expect(result.gitSubdirs[0].branch).toBe('feature-branch');
		});

		it('should exclude subdirectories where --show-toplevel fails', async () => {
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('good-worktree', 'broken-repo'));
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd).replace(/\\/g, '/');
				if (cwdStr.endsWith('good-worktree')) {
					return respondAsWorktreeAt(args, path.join('/parent', 'good-worktree'), {
						branch: 'main',
					});
				}
				if (path.basename(cwdStr) === 'broken-repo') {
					return fail('fatal: unable to read tree');
				}
				return fail('fatal: not a git repository');
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs).toHaveLength(1);
			expect(result.gitSubdirs[0].name).toBe('good-worktree');
			expect(result.unresolvedPaths).toEqual([path.join('/parent', 'broken-repo')]);
		});

		it('should accept worktrees on symlinked basePaths via realpath canonicalization', async () => {
			const aliasPath = path.join('/home/user/worktrees', 'feature-branch');
			const physicalPath = path.join('/data/worktrees', 'feature-branch');
			vi.mocked(fsPromises.readdir).mockResolvedValue(dirEntries('feature-branch'));
			vi.mocked(fsPromises.realpath).mockImplementation(async (p: any) =>
				String(p) === aliasPath || String(p) === physicalPath ? physicalPath : String(p)
			);
			mockWorktreeProbe({ toplevel: physicalPath, branch: 'feature-branch' });

			const result = (await invoke('git:scanWorktreeDirectory', '/home/user/worktrees')) as any;

			expect(result.gitSubdirs).toHaveLength(1);
			expect(result.gitSubdirs[0].branch).toBe('feature-branch');
			expect(result.scanFailed).toBeFalsy();
		});

		it('should discover nested worktrees from slash-named branches', async () => {
			vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) => {
				if (String(dir) === '/parent') return dirEntries('flat-branch', 'fix');
				if (String(dir) === path.join('/parent', 'fix')) {
					return dirEntries('worktree-removal', 'files-restart');
				}
				return [];
			});
			const worktreeBranches = new Map([
				[path.join('/parent', 'flat-branch'), 'flat-branch'],
				[path.join('/parent', 'fix', 'worktree-removal'), 'fix/worktree-removal'],
				[path.join('/parent', 'fix', 'files-restart'), 'fix/files-restart'],
			]);
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd);
				const branch = worktreeBranches.get(cwdStr);
				if (!branch) return fail('fatal: not a git repository');
				return respondAsWorktreeAt(args, cwdStr, {
					branch,
					gitDir: `/parent/main-repo/.git/worktrees/${branch}`,
					gitCommonDir: '/parent/main-repo/.git',
				});
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			const paths = (result.gitSubdirs as Array<{ path: string; branch: string }>)
				.map((e) => e.path)
				.sort();
			expect(paths).toEqual(Array.from(worktreeBranches.keys()).sort());
			const nested = (result.gitSubdirs as Array<{ path: string; branch: string }>).find(
				(e) => e.path === path.join('/parent', 'fix', 'worktree-removal')
			);
			expect(nested?.branch).toBe('fix/worktree-removal');
			expect(result.scanFailed).toBeFalsy();
		});

		it('should not recurse beyond one level', async () => {
			vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) => {
				const s = String(dir);
				if (s === '/parent') return dirEntries('a');
				if (s === path.join('/parent', 'a')) return dirEntries('b');
				if (s === path.join('/parent', 'a', 'b')) return dirEntries('c');
				return [];
			});
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd);
				if (cwdStr === path.join('/parent', 'a', 'b', 'c')) {
					return respondAsWorktreeAt(args, cwdStr, { branch: 'too-deep' });
				}
				return fail('fatal: not a git repository');
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs).toHaveLength(0);
			expect(result.scanFailed).toBeFalsy();
		});

		it('should set scanFailed when batched SSH scan fails at the top level', async () => {
			mockSettingsStore.get.mockReturnValue([
				{ id: 'ssh-1', host: 'remote.example.com', user: 'me' },
			]);
			vi.mocked(remoteGit.scanWorktreeDirectoryRemote).mockResolvedValueOnce({
				gitSubdirs: [],
				scanFailed: true,
			});

			const result = (await invoke(
				'git:scanWorktreeDirectory',
				'/remote/worktrees',
				'ssh-1'
			)) as any;

			expect(result.gitSubdirs).toEqual([]);
			expect(result.scanFailed).toBe(true);
		});

		it('delegates SSH scan to scanWorktreeDirectoryRemote in 1 batched call', async () => {
			const remotePath = '/remote/worktrees/feature';
			mockSettingsStore.get.mockReturnValue([
				{ id: 'ssh-1', host: 'remote.example.com', user: 'me' },
			]);
			vi.mocked(remoteGit.scanWorktreeDirectoryRemote).mockResolvedValueOnce({
				gitSubdirs: [
					{
						path: remotePath,
						name: 'feature',
						isWorktree: true,
						branch: 'feature',
						repoRoot: '/remote/repo',
					},
				],
			});

			const result = (await invoke(
				'git:scanWorktreeDirectory',
				'/remote/worktrees',
				'ssh-1'
			)) as any;

			expect(result.gitSubdirs).toEqual([
				{
					path: remotePath,
					name: 'feature',
					isWorktree: true,
					branch: 'feature',
					repoRoot: '/remote/repo',
				},
			]);
			expect(remoteGit.scanWorktreeDirectoryRemote).toHaveBeenCalledWith(
				'/remote/worktrees',
				expect.objectContaining({ id: 'ssh-1' })
			);
		});

		it('should swallow read errors on nested group directories', async () => {
			vi.mocked(fsPromises.readdir).mockImplementation(async (dir: any) => {
				const s = String(dir);
				if (s === '/parent') return dirEntries('good-flat', 'broken-group');
				if (s === path.join('/parent', 'broken-group')) {
					throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
				}
				return [];
			});
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				const cwdStr = String(cwd);
				if (cwdStr === path.join('/parent', 'good-flat')) {
					return respondAsWorktreeAt(args, cwdStr, { branch: 'good-flat' });
				}
				return fail('fatal: not a git repository');
			});

			const result = (await invoke('git:scanWorktreeDirectory', '/parent')) as any;

			expect(result.gitSubdirs).toHaveLength(1);
			expect((result.gitSubdirs as Array<{ name: string }>)[0].name).toBe('good-flat');
			expect(result.scanFailed).toBeFalsy();
			expect(result.unresolvedPaths).toEqual([path.join('/parent', 'broken-group')]);
		});
	});

	describe('git:watchWorktreeDirectory', () => {
		function setupWatchMocks(
			options: { withWindow?: boolean; sendImpl?: (...args: any[]) => void } = {}
		) {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			const { watcher, listeners } = makeMockWatcher();
			vi.mocked(chokidar.watch).mockReturnValue(watcher as any);
			const mockWindow = options.withWindow === false ? null : makeMockWindow(options.sendImpl);
			currentMockWindow = mockWindow;
			return { watcher, listeners, mockWindow };
		}

		it('contains a closing-window send race, broadcasts removals and delivers later events to the replacement window', async () => {
			const parent = path.resolve('/watched/trees');
			const removed = path.join(parent, 'removed');
			const later = path.join(parent, 'later');
			const { listeners } = setupWatchMocks({
				sendImpl: () => {
					throw new Error('Window destroyed during send');
				},
			});
			const liveWindow = makeMockWindow();
			await invoke('git:watchWorktreeDirectory', 'removal-send-race', parent);

			const outcomes = [removed, later].map((dir) => {
				try {
					if (dir === later) currentMockWindow = liveWindow;
					listeners.unlinkDir!(dir);
					return 'fulfilled';
				} catch {
					return 'rejected';
				}
			});

			expect(outcomes).toEqual(['fulfilled', 'fulfilled']);
			expect(mockBroadcastBridgeEvent.mock.calls).toEqual([
				['worktree:removed', [{ sessionId: 'removal-send-race', worktreePath: removed }]],
				['worktree:removed', [{ sessionId: 'removal-send-race', worktreePath: later }]],
			]);
			expect(liveWindow.webContents.send.mock.calls).toEqual([
				['worktree:removed', { sessionId: 'removal-send-race', worktreePath: later }],
			]);
		});

		it.each(['--is-inside-work-tree', '--show-toplevel', '--abbrev-ref', 'path-parse', 'send'])(
			'contains one failing watched worktree and still emits its healthy sibling: %s',
			async (failure) => {
				await withFakeTimers(async () => {
					const validationTimers: Array<() => unknown> = [];
					const timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback) => {
						validationTimers.push(callback as () => unknown);
						return validationTimers.length as unknown as ReturnType<typeof setTimeout>;
					});
					try {
						const parent = path.resolve('/watched/trees');
						const broken = path.join(parent, 'broken');
						const healthy = path.join(parent, 'healthy');
						const emittedPaths: string[] = [];
						const { listeners } = setupWatchMocks({
							sendImpl: (_channel: string, data: { worktree: { path: string } }) => {
								if (failure === 'send' && data.worktree.path === broken) {
									throw new Error('Window destroyed during send');
								}
								emittedPaths.push(data.worktree.path);
							},
						});
						vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
							if (String(cwd) === broken && args?.includes(failure)) {
								throw new Error('Candidate probe failed');
							}
							if (
								String(cwd) === broken &&
								failure === 'path-parse' &&
								args?.includes('--show-toplevel')
							) {
								return { stdout: null as any, stderr: '', exitCode: 0 };
							}
							return buildRevParseOutput(args, String(cwd), {
								toplevel: String(cwd),
								branch: path.basename(String(cwd)),
							});
						});
						await invoke('git:watchWorktreeDirectory', `watch-failure-${failure}`, parent);
						await listeners.addDir!(broken);
						await listeners.addDir!(healthy);

						const results = await Promise.allSettled(
							validationTimers.map((callback) => Promise.resolve().then(callback))
						);

						expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
						expect(emittedPaths).toEqual([healthy]);
						if (failure === 'send') {
							expect(logger.debug).toHaveBeenCalledWith(
								'Failed to send IPC message to renderer: worktree:discovered',
								'IPC',
								{ error: expect.stringContaining('Window destroyed during send') }
							);
						} else {
							expect(logger.warn).toHaveBeenCalledWith(
								expect.stringContaining(`Failed to inspect discovered worktree ${broken}`)
							);
						}
					} finally {
						timerSpy.mockRestore();
					}
				});
			}
		);

		it('should start watching a valid directory and return success', async () => {
			const { watcher } = setupWatchMocks({ withWindow: false });

			const result = await invoke('git:watchWorktreeDirectory', 'session-123', '/parent/worktrees');

			expect(fsPromises.access).toHaveBeenCalledWith('/parent/worktrees');
			expect(chokidar.watch).toHaveBeenCalledWith('/parent/worktrees', {
				ignored: [expect.any(Function), expect.any(RegExp)],
				persistent: true,
				ignoreInitial: true,
				depth: 1,
				useFsEvents: false,
				usePolling: false,
			});
			expect(watcher.on).toHaveBeenCalledWith('addDir', expect.any(Function));
			expect(watcher.on).toHaveBeenCalledWith('error', expect.any(Function));
			expect(result).toEqual({ success: true });
		});

		it('should close existing watcher before starting new one for same session', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			const w1 = makeMockWatcher().watcher;
			const w2 = makeMockWatcher().watcher;
			vi.mocked(chokidar.watch)
				.mockReturnValueOnce(w1 as any)
				.mockReturnValueOnce(w2 as any);

			await invoke('git:watchWorktreeDirectory', 'session-123', '/path/1');
			expect(w1.close).not.toHaveBeenCalled();

			await invoke('git:watchWorktreeDirectory', 'session-123', '/path/2');
			expect(w1.close).toHaveBeenCalled();
		});

		it('should return error when directory does not exist', async () => {
			vi.mocked(fsPromises.access).mockRejectedValue(
				new Error('ENOENT: no such file or directory')
			);

			expect(
				await invoke('git:watchWorktreeDirectory', 'session-456', '/nonexistent/path')
			).toEqual({
				success: false,
				error: 'Error: ENOENT: no such file or directory',
			});
			expect(chokidar.watch).not.toHaveBeenCalled();
		});

		it('should handle watcher setup errors', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			vi.mocked(chokidar.watch).mockImplementation(() => {
				throw new Error('Failed to initialize watcher');
			});

			expect(await invoke('git:watchWorktreeDirectory', 'session-789', '/some/path')).toEqual({
				success: false,
				error: 'Error: Failed to initialize watcher',
			});
		});

		it('should set up addDir event handler that emits worktree:discovered', async () => {
			await withFakeTimers(async () => {
				const { listeners, mockWindow } = setupWatchMocks();
				mockWorktreeProbe({
					toplevel: '/parent/worktrees/new-worktree',
					branch: 'feature-branch',
				});

				await invoke('git:watchWorktreeDirectory', 'session-emit', '/parent/worktrees');
				expect(listeners.addDir).toBeDefined();

				await listeners.addDir!('/parent/worktrees/new-worktree');
				await vi.advanceTimersByTimeAsync(600);

				expect(mockWindow!.webContents.send).toHaveBeenCalledWith('worktree:discovered', {
					sessionId: 'session-emit',
					worktree: {
						path: '/parent/worktrees/new-worktree',
						name: 'new-worktree',
						branch: 'feature-branch',
					},
				});
			});
		});

		it('does not emit worktree:discovered for a worktree Maestro just created', async () => {
			await withFakeTimers(async () => {
				const { listeners, mockWindow } = setupWatchMocks();
				mockWorktreeProbe({
					toplevel: '/parent/worktrees/new-worktree',
					branch: 'feature-branch',
				});
				markWorktreeCreatedByMaestro('/parent/worktrees/new-worktree');

				await invoke('git:watchWorktreeDirectory', 'session-marked', '/parent/worktrees');
				await listeners.addDir!('/parent/worktrees/new-worktree');
				await vi.advanceTimersByTimeAsync(600);

				expect(mockWindow!.webContents.send).not.toHaveBeenCalledWith(
					'worktree:discovered',
					expect.anything()
				);
				expect(mockBroadcastBridgeEvent).not.toHaveBeenCalledWith(
					'worktree:discovered',
					expect.anything()
				);
			});
		});

		it('suppresses a physical watcher path when setup used a symlinked base path', async () => {
			await withFakeTimers(async () => {
				const mainRepo = path.resolve('/main/repo');
				const linkedBase = path.resolve('/linked/worktrees');
				const physicalBase = path.resolve('/physical/worktrees');
				const requestedPath = path.join(linkedBase, 'new-worktree');
				const physicalPath = path.join(physicalBase, 'new-worktree');

				vi.mocked(fsPromises.access).mockRejectedValue(new Error('ENOENT'));
				vi.mocked(fsPromises.realpath).mockResolvedValueOnce(physicalBase);
				vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args) => {
					if (args?.includes('--verify')) return fail('missing branch');
					if (args?.[0] === 'worktree' && args?.[1] === 'add') {
						expect(isWorktreeCreatedByMaestro(physicalPath)).toBe(true);
						return ok('Preparing worktree');
					}
					return ok();
				});

				const setupResult = (await invoke(
					'git:worktreeSetup',
					mainRepo,
					requestedPath,
					'feature-branch'
				)) as any;
				expect(setupResult.success).toBe(true);
				expect(isWorktreeCreatedByMaestro(physicalPath)).toBe(true);

				const { listeners, mockWindow } = setupWatchMocks();
				vi.mocked(execFile.execFileNoThrow).mockClear();

				await invoke('git:watchWorktreeDirectory', 'session-symlink', physicalBase);
				await listeners.addDir!(physicalPath);
				await vi.advanceTimersByTimeAsync(600);

				expect(execFile.execFileNoThrow).not.toHaveBeenCalled();
				expect(mockWindow!.webContents.send).not.toHaveBeenCalledWith(
					'worktree:discovered',
					expect.anything()
				);
				expect(mockBroadcastBridgeEvent).not.toHaveBeenCalledWith(
					'worktree:discovered',
					expect.anything()
				);
			});
		});

		it('emits worktree:discovered again once the creation mark has expired', async () => {
			await withFakeTimers(async () => {
				const { listeners, mockWindow } = setupWatchMocks();
				mockWorktreeProbe({
					toplevel: '/parent/worktrees/new-worktree',
					branch: 'feature-branch',
				});
				markWorktreeCreatedByMaestro('/parent/worktrees/new-worktree', 100);

				await invoke('git:watchWorktreeDirectory', 'session-expired', '/parent/worktrees');
				await vi.advanceTimersByTimeAsync(200);
				await listeners.addDir!('/parent/worktrees/new-worktree');
				await vi.advanceTimersByTimeAsync(600);

				expect(mockWindow!.webContents.send).toHaveBeenCalledWith('worktree:discovered', {
					sessionId: 'session-expired',
					worktree: {
						path: '/parent/worktrees/new-worktree',
						name: 'new-worktree',
						branch: 'feature-branch',
					},
				});
			});
		});

		it('fans worktree:discovered out to the web-desktop bridge even when no desktop window exists', async () => {
			await withFakeTimers(async () => {
				const { listeners } = setupWatchMocks({ withWindow: false });
				mockWorktreeProbe({
					toplevel: '/parent/worktrees/new-worktree',
					branch: 'feature-branch',
				});

				await invoke('git:watchWorktreeDirectory', 'session-bridge', '/parent/worktrees');
				await listeners.addDir!('/parent/worktrees/new-worktree');
				await vi.advanceTimersByTimeAsync(600);

				expect(mockBroadcastBridgeEvent).toHaveBeenCalledWith('worktree:discovered', [
					{
						sessionId: 'session-bridge',
						worktree: {
							path: '/parent/worktrees/new-worktree',
							name: 'new-worktree',
							branch: 'feature-branch',
						},
					},
				]);
			});
		});

		it.each([
			{
				label: 'should skip emitting event when directory is the watched path itself',
				sessionId: 'session-skip',
				addedPath: '/parent/worktrees',
				probe: undefined,
			},
			{
				label: 'should skip emitting event for main/master/HEAD branches',
				sessionId: 'session-main',
				addedPath: '/parent/worktrees/main-clone',
				probe: { branch: 'main' },
			},
			{
				label: 'should skip non-git directories',
				sessionId: 'session-nongit',
				addedPath: '/parent/worktrees/regular-folder',
				probe: { isInside: false },
			},
		])('$label', async ({ sessionId, addedPath, probe }) => {
			await withFakeTimers(async () => {
				const { listeners, mockWindow } = setupWatchMocks();
				if (probe) mockWorktreeProbe(probe);

				await invoke('git:watchWorktreeDirectory', sessionId, '/parent/worktrees');
				await listeners.addDir!(addedPath);
				await vi.advanceTimersByTimeAsync(600);

				expect(mockWindow!.webContents.send).not.toHaveBeenCalled();
			});
		});

		it.each([
			{
				label: 'should use per-directory debounce so multiple worktrees are each detected',
				sessionId: 'session-debounce',
				dirs: ['/parent/worktrees/dir1', '/parent/worktrees/dir2', '/parent/worktrees/dir3'],
				expected: ['/parent/worktrees/dir1', '/parent/worktrees/dir2', '/parent/worktrees/dir3'],
			},
			{
				label: 'should debounce repeated addDir events for the same directory',
				sessionId: 'session-debounce-same',
				dirs: ['/parent/worktrees/dir1', '/parent/worktrees/dir1', '/parent/worktrees/dir1'],
				expected: ['/parent/worktrees/dir1'],
			},
		])('$label', async ({ sessionId, dirs, expected }) => {
			await withFakeTimers(async () => {
				const { listeners } = setupWatchMocks();
				const checkedPaths: string[] = [];
				mockWorktreeProbe({ onCheck: (cwd) => checkedPaths.push(cwd) });

				await invoke('git:watchWorktreeDirectory', sessionId, '/parent/worktrees');
				for (let i = 0; i < dirs.length; i++) {
					await listeners.addDir!(dirs[i]);
					if (i < dirs.length - 1) await vi.advanceTimersByTimeAsync(100);
				}
				await vi.advanceTimersByTimeAsync(600);

				expect(checkedPaths).toEqual(expected);
			});
		});
	});

	describe('git:unwatchWorktreeDirectory', () => {
		it('should close watcher and return success', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			const { watcher } = makeMockWatcher();
			vi.mocked(chokidar.watch).mockReturnValue(watcher as any);

			await invoke('git:watchWorktreeDirectory', 'session-unwatch', '/some/path');
			const result = await invoke('git:unwatchWorktreeDirectory', 'session-unwatch');

			expect(watcher.close).toHaveBeenCalled();
			expect(result).toEqual({ success: true });
		});

		it('should return success even when no watcher exists for session', async () => {
			expect(await invoke('git:unwatchWorktreeDirectory', 'nonexistent-session')).toEqual({
				success: true,
			});
		});

		it('should clear pending debounce timers', async () => {
			await withFakeTimers(async () => {
				vi.mocked(fsPromises.access).mockResolvedValue(undefined);
				const { watcher, listeners } = makeMockWatcher();
				vi.mocked(chokidar.watch).mockReturnValue(watcher as any);
				const mockWindow = makeMockWindow();
				currentMockWindow = mockWindow;
				mockWorktreeProbe();

				await invoke('git:watchWorktreeDirectory', 'session-timer', '/some/path');
				await listeners.addDir!('/some/path/new-dir');
				await vi.advanceTimersByTimeAsync(100);
				await invoke('git:unwatchWorktreeDirectory', 'session-timer');
				await vi.advanceTimersByTimeAsync(600);

				expect(mockWindow.webContents.send).not.toHaveBeenCalled();
			});
		});

		it('should not kill a new watcher when unwatch races with watch (StrictMode)', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			let closeResolveA: (() => void) | undefined;
			const mockWatcherA = {
				on: vi.fn().mockReturnThis(),
				close: vi.fn(
					() =>
						new Promise<void>((r) => {
							closeResolveA = r;
						})
				),
			};
			const mockWatcherB = makeMockWatcher().watcher;
			vi.mocked(chokidar.watch)
				.mockReturnValueOnce(mockWatcherA as any)
				.mockReturnValueOnce(mockWatcherB as any);

			await invoke('git:watchWorktreeDirectory', 'race-session', '/some/path');
			const unwatchPromise = invoke('git:unwatchWorktreeDirectory', 'race-session');
			const watchPromise = invoke('git:watchWorktreeDirectory', 'race-session', '/some/path');

			closeResolveA!();
			await unwatchPromise;
			await watchPromise;

			expect(mockWatcherB.close).not.toHaveBeenCalled();
			await invoke('git:unwatchWorktreeDirectory', 'race-session');
			expect(mockWatcherB.close).toHaveBeenCalled();
		});

		it('should handle multiple watch/unwatch cycles for same session', async () => {
			vi.mocked(fsPromises.access).mockResolvedValue(undefined);
			const mockWatchers = [
				makeMockWatcher().watcher,
				makeMockWatcher().watcher,
				makeMockWatcher().watcher,
			];
			for (const w of mockWatchers) vi.mocked(chokidar.watch).mockReturnValueOnce(w as any);

			for (let i = 0; i < mockWatchers.length; i++) {
				await invoke('git:watchWorktreeDirectory', 'session-cycle', `/path/${i + 1}`);
				await invoke('git:unwatchWorktreeDirectory', 'session-cycle');
				expect(mockWatchers[i].close).toHaveBeenCalled();
			}
		});
	});

	describe('git:statusSummaryBatch', () => {
		it('deduplicates targets and computes (branch, fileCount) in main without shipping statusStdout', async () => {
			vi.mocked(execFile.execFileNoThrow).mockImplementation(async (_cmd, args, cwd) => {
				expect(args).toEqual(['status', '--porcelain=v1', '-b', '--no-ahead-behind']);
				if (cwd === '/repo-a') {
					return ok('## main...origin/main\n M a.ts\n?? b.ts\n');
				}
				if (cwd === '/repo-not-git') {
					return fail('fatal: not a git repository (or any of the parent directories): .git');
				}
				return fail('ETIMEDOUT: process timed out after 20000ms', 'ETIMEDOUT');
			});

			const results = (await invoke('git:statusSummaryBatch', [
				{ cwd: '/repo-a' },
				{ cwd: '/repo-a' },
				{ cwd: '/repo-not-git' },
				{ cwd: '/repo-slow' },
			])) as Array<Record<string, unknown>>;

			expect(execFile.execFileNoThrow).toHaveBeenCalledTimes(3);
			expect(results).toEqual([
				{ branch: 'main', fileCount: 2 },
				{ branch: 'main', fileCount: 2 },
				{ fileCount: 0, notARepo: true },
				{ fileCount: 0, timedOut: true },
			]);
			for (const item of results) {
				expect(item).not.toHaveProperty('statusStdout');
			}
		});
	});
});
