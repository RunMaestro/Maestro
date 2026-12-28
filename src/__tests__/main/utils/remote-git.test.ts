/**
 * Tests for src/main/utils/remote-git.ts
 *
 * Tests cover remote git execution utilities that execute git commands
 * on remote hosts via SSH, including worktree management and parsing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ExecResult } from '../../../main/utils/execFile';
import type { SshRemoteConfig } from '../../../shared/types';

// Mock dependencies
vi.mock('../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

vi.mock('../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	// The real execSshCommand runs the mocked execFileNoThrow.
	...(await importOriginal<typeof import('../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn(),
}));

// Import mocked modules
import { execFileNoThrow } from '../../../main/utils/execFile';
import { buildSshCommand } from '../../../main/utils/ssh-command-builder';

// Import functions under test
import {
	execGitRemote,
	execGit,
	execGitReadOnly,
	execShellRemote,
	isGitTimeout,
	listWorktreesRemote,
	listWorktreesWithPathsRemote,
	scanWorktreeDirectoryRemote,
	resolveWorktreePathsRemote,
	worktreeInfoRemote,
	worktreeCheckoutRemote,
	worktreeSetupRemote,
	parseWorktreeSetupPreFlightOutput,
	WORKTREE_SETUP_STATUS_MARKER,
	WORKTREE_SETUP_BRANCH_MARKER,
	WORKTREE_SETUP_BRANCH_EXISTS_MARKER,
	pollGitStatusRemote,
	buildRemoteGitPollScript,
	parseRemoteGitPollOutput,
	REMOTE_GIT_POLL_MARKER,
	getRepoRootRemote,
} from '../../../main/utils/remote-git';

// Typed mock references
const mockExecFileNoThrow = vi.mocked(execFileNoThrow);
const mockBuildSshCommand = vi.mocked(buildSshCommand);

/**
 * Helper to create an SshRemoteConfig for tests.
 */
function createSshRemote(overrides?: Partial<SshRemoteConfig>): SshRemoteConfig {
	return {
		id: 'test-remote',
		name: 'Test Remote',
		host: 'test-host.example.com',
		port: 22,
		username: 'testuser',
		privateKeyPath: '/home/testuser/.ssh/id_rsa',
		enabled: true,
		...overrides,
	};
}

/**
 * Helper to create a successful ExecResult.
 */
function successResult(stdout: string, stderr = ''): ExecResult {
	return { stdout, stderr, exitCode: 0 };
}

/**
 * Helper to create a failed ExecResult.
 */
function failResult(stderr: string, exitCode = 1, stdout = ''): ExecResult {
	return { stdout, stderr, exitCode };
}

describe('remote-git.ts', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		// Default: buildSshCommand returns a mock SSH command
		mockBuildSshCommand.mockResolvedValue({
			command: 'ssh',
			args: ['mock-args'],
		});
	});

	// =========================================================================
	// execGitRemote
	// =========================================================================
	describe('execGitRemote', () => {
		it('should call buildSshCommand with correct remote command options', async () => {
			const sshRemote = createSshRemote({ remoteEnv: { GIT_AUTHOR_NAME: 'Test' } });
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitRemote(['status', '--porcelain'], {
				sshRemote,
				remoteCwd: '/remote/repo',
			});

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['status', '--porcelain'],
					cwd: '/remote/repo',
					env: { GIT_AUTHOR_NAME: 'Test' },
					includeNodeVersionManagers: false,
				})
			);
		});

		it('should pass buildSshCommand result to execFileNoThrow', async () => {
			const sshRemote = createSshRemote();
			mockBuildSshCommand.mockResolvedValue({
				command: '/usr/bin/ssh',
				args: ['-p', '2222', 'user@host', 'git status'],
			});
			mockExecFileNoThrow.mockResolvedValue(successResult('clean'));

			await execGitRemote(['status'], { sshRemote, remoteCwd: '/repo' });

			expect(mockExecFileNoThrow).toHaveBeenCalledWith('/usr/bin/ssh', [
				'-p',
				'2222',
				'user@host',
				'git status',
			]);
		});

		it('should return the result from execFileNoThrow', async () => {
			const sshRemote = createSshRemote();
			const expectedResult = successResult('M file.txt\n');
			mockExecFileNoThrow.mockResolvedValue(expectedResult);

			const result = await execGitRemote(['status', '--porcelain'], {
				sshRemote,
				remoteCwd: '/repo',
			});

			expect(result).toEqual(expectedResult);
		});

		it('should pass undefined remoteCwd when not specified', async () => {
			const sshRemote = createSshRemote();
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitRemote(['version'], { sshRemote });

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['version'],
					cwd: undefined,
					env: undefined,
					includeNodeVersionManagers: false,
				})
			);
		});

		it('should pass remoteEnv from sshRemote config', async () => {
			const sshRemote = createSshRemote({
				remoteEnv: { PATH: '/custom/bin', HOME: '/remote/home' },
			});
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitRemote(['log'], { sshRemote, remoteCwd: '/repo' });

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					env: { PATH: '/custom/bin', HOME: '/remote/home' },
				})
			);
		});

		it('should return failed result when command fails', async () => {
			const sshRemote = createSshRemote();
			const failedResult = failResult('fatal: not a git repository', 128);
			mockExecFileNoThrow.mockResolvedValue(failedResult);

			const result = await execGitRemote(['status'], {
				sshRemote,
				remoteCwd: '/not-a-repo',
			});

			expect(result).toEqual(failedResult);
		});
	});

	// =========================================================================
	// execShellRemote
	// =========================================================================
	describe('execShellRemote', () => {
		it('preserves includeNodeVersionManagers: true by default so user scripts keep nvm/fnm on PATH', async () => {
			const sshRemote = createSshRemote();
			mockExecFileNoThrow.mockResolvedValue(successResult('ok'));

			await execShellRemote('npm ci', sshRemote, { cwd: '/remote/worktree' });

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'sh',
					args: ['-c', 'npm ci'],
					cwd: '/remote/worktree',
					includeNodeVersionManagers: true,
				})
			);
		});

		it('allows system-only probe callers to opt out via includeNodeVersionManagers: false', async () => {
			const sshRemote = createSshRemote();
			mockExecFileNoThrow.mockResolvedValue(successResult('ok'));

			await execShellRemote('test -d /repo', sshRemote, {
				includeNodeVersionManagers: false,
				retryOnStale: true,
			});

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'sh',
					args: ['-c', 'test -d /repo'],
					includeNodeVersionManagers: false,
				})
			);
		});
	});

	// =========================================================================
	// execGit
	// =========================================================================
	describe('execGit', () => {
		it('should dispatch to local execution when sshRemote is not provided', async () => {
			const expectedResult = successResult('On branch main\n');
			mockExecFileNoThrow.mockResolvedValue(expectedResult);

			const result = await execGit(['status'], '/local/repo');

			expect(mockExecFileNoThrow).toHaveBeenCalledWith('git', ['status'], '/local/repo');
			expect(mockBuildSshCommand).not.toHaveBeenCalled();
			expect(result).toEqual(expectedResult);
		});

		it('should dispatch to local execution when sshRemote is null', async () => {
			const expectedResult = successResult('');
			mockExecFileNoThrow.mockResolvedValue(expectedResult);

			const result = await execGit(['log'], '/local/repo', null);

			expect(mockExecFileNoThrow).toHaveBeenCalledWith('git', ['log'], '/local/repo');
			expect(mockBuildSshCommand).not.toHaveBeenCalled();
			expect(result).toEqual(expectedResult);
		});

		it('should dispatch to remote execution when sshRemote is provided', async () => {
			const sshRemote = createSshRemote();
			const expectedResult = successResult('abc1234\n');
			mockExecFileNoThrow.mockResolvedValue(expectedResult);

			const result = await execGit(['rev-parse', 'HEAD'], '/local/repo', sshRemote, '/remote/repo');

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['rev-parse', 'HEAD'],
					cwd: '/remote/repo',
					env: undefined,
					includeNodeVersionManagers: false,
				})
			);
			expect(result).toEqual(expectedResult);
		});

		it('should pass remoteCwd to remote execution', async () => {
			const sshRemote = createSshRemote();
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGit(['status'], '/local', sshRemote, '/remote/cwd');

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({ cwd: '/remote/cwd' })
			);
		});
	});

	// =========================================================================
	// execGitReadOnly (background polls: locks flag, timeout, single-flight)
	// =========================================================================
	describe('execGitReadOnly', () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		/** An exec that stays running until the test resolves it. */
		function hangingExec() {
			let finish!: (result: ExecResult) => void;
			const pending = new Promise<ExecResult>((resolve) => {
				finish = resolve;
			});
			mockExecFileNoThrow.mockImplementationOnce(() => pending);
			return (result: ExecResult) => finish(result);
		}

		it('lets an input callback run between background process starts without waiting for git IO', async () => {
			const finishes: Array<(result: ExecResult) => void> = [];
			let startsAtInput = -1;
			mockExecFileNoThrow.mockImplementation(() => {
				if (finishes.length === 0) {
					setImmediate(() => {
						startsAtInput = finishes.length;
					});
				}
				return new Promise<ExecResult>((resolve) => finishes.push(resolve));
			});
			const reads = Array.from({ length: 6 }, (_, i) =>
				execGitReadOnly(['status', '--porcelain'], `/fairness-${i}`)
			);
			// All six starts must happen even while the first process has no result.
			for (let turn = 0; turn < 30 && (finishes.length < 6 || startsAtInput === -1); turn++) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			const concurrentStarts = finishes.length;
			mockExecFileNoThrow.mockResolvedValue(successResult(' M a.ts\n'));
			finishes.forEach((finish) => finish(successResult(' M a.ts\n')));
			const results = await Promise.all(reads);
			expect(results).toHaveLength(6);
			expect(concurrentStarts).toBe(6);
			expect(startsAtInput).toBe(1);
		});

		it('single-flights queued reads and preserves the arguments captured before yielding', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(' M a.ts\n'));
			const args = ['status', '--porcelain'];
			const first = execGitReadOnly(args, '/queued');
			const second = execGitReadOnly([...args], '/queued');
			args[0] = 'reset';
			await Promise.all([first, second]);
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(mockExecFileNoThrow.mock.calls[0][1]).toEqual(['status', '--porcelain']);
		});

		it('skips optional locks and passes a timeout to the child', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(' M a.ts\n'));

			const result = await execGitReadOnly(
				['status', '--porcelain'],
				'/repo',
				null,
				undefined,
				5000
			);

			// The env var, not `--no-optional-locks`: the flag is a hard error
			// before git 2.15, which would read as an empty (clean) status.
			expect(mockExecFileNoThrow).toHaveBeenCalledWith(
				'git',
				['status', '--porcelain'],
				'/repo',
				expect.objectContaining({
					timeout: 5000,
					env: expect.objectContaining({ GIT_OPTIONAL_LOCKS: '0' }),
				})
			);
			expect(result.stdout).toBe(' M a.ts\n');
			expect(isGitTimeout(result)).toBe(false);
		});

		it("keeps this process's environment when adding the lock variable locally", async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitReadOnly(['status', '--porcelain'], '/repo');

			const options = mockExecFileNoThrow.mock.calls[0][3] as { env: NodeJS.ProcessEnv };
			expect(options.env.PATH).toBe(process.env.PATH);
		});

		it('passes the timeout to the SSH invocation and the lock variable to the remote git', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitReadOnly(
				['status', '--porcelain'],
				'/repo',
				createSshRemote({ remoteEnv: { FOO: 'bar' } }),
				'/remote',
				5000
			);

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					args: ['status', '--porcelain'],
					cwd: '/remote',
					env: { FOO: 'bar', GIT_OPTIONAL_LOCKS: '0' },
				})
			);
			expect(mockExecFileNoThrow).toHaveBeenCalledWith('ssh', ['mock-args'], undefined, {
				timeout: 5000,
			});
		});

		it('keys a remote query by SSH remote, so two hosts with the same path do not share', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await Promise.all([
				execGitReadOnly(['status', '--porcelain'], '/x', createSshRemote({ id: 'a' }), '/srv/repo'),
				execGitReadOnly(['status', '--porcelain'], '/x', createSshRemote({ id: 'b' }), '/srv/repo'),
				execGitReadOnly(['status', '--porcelain'], '/srv/repo'),
			]);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(3);
		});

		it('drops the in-flight entry once git exits, so the next poll spawns afresh', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await execGitReadOnly(['status', '--porcelain'], '/repo');
			await execGitReadOnly(['status', '--porcelain'], '/repo');

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it('joins a running query for the same folder instead of spawning another', async () => {
			const finish = hangingExec();

			const first = execGitReadOnly(['status', '--porcelain'], '/repo');
			const second = execGitReadOnly(['status', '--porcelain'], '/repo');
			await Promise.resolve();
			finish(successResult('?? new.ts\n'));

			expect((await first).stdout).toBe('?? new.ts\n');
			expect((await second).stdout).toBe('?? new.ts\n');
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
		});

		it('runs separate queries for different folders or commands', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await Promise.all([
				execGitReadOnly(['status', '--porcelain'], '/repo-a'),
				execGitReadOnly(['status', '--porcelain'], '/repo-b'),
				execGitReadOnly(['diff', '--numstat'], '/repo-a'),
			]);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(3);
		});

		it('times out a caller while git hangs, and spawns nothing new until git exits', async () => {
			vi.useFakeTimers();
			const finish = hangingExec();

			const first = execGitReadOnly(['status', '--porcelain'], '/icloud', null, undefined, 1000);
			await vi.advanceTimersByTimeAsync(1000);
			const timedOut = await first;
			expect(isGitTimeout(timedOut)).toBe(true);
			expect(timedOut.stdout).toBe('');

			// The stuck child is still alive: a later poll must join it, not pile on.
			const second = execGitReadOnly(['status', '--porcelain'], '/icloud', null, undefined, 1000);
			await vi.advanceTimersByTimeAsync(1000);
			expect(isGitTimeout(await second)).toBe(true);
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);

			// Once it finally exits, the next poll starts a fresh process.
			finish(failResult('ETIMEDOUT', 'ETIMEDOUT'));
			await vi.advanceTimersByTimeAsync(0);
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(''));
			const fresh = execGitReadOnly(['status', '--porcelain'], '/icloud', null, undefined, 1000);
			await vi.advanceTimersByTimeAsync(1);
			await fresh;
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
		});
	});

	// =========================================================================
	// Resolving paths before registry reconciliation
	// =========================================================================
	describe('resolveWorktreePathsRemote', () => {
		const sshRemote = createSshRemote();

		it('resolves home aliases independently on the remote host', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/data/repo\n/data/worktrees\n'));

			const result = await resolveWorktreePathsRemote('~/repo', '$HOME/worktrees', sshRemote);

			expect(result).toEqual({
				success: true,
				data: { resolvedCwd: '/data/repo', resolvedBasePath: '/data/worktrees' },
			});
			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'sh',
					args: [
						'-c',
						'(cd -P -- "$HOME/repo" && pwd -P) && (cd -P -- "$HOME/worktrees" && pwd -P)',
					],
					cwd: undefined,
				})
			);
		});

		it('uses physical paths for symlink and dot-segment aliases', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/data/repo\n/data/worktrees\n'));

			const result = await resolveWorktreePathsRemote(
				'/alias/repo',
				'/alias/worktrees/../worktrees',
				sshRemote
			);

			expect(result.data).toEqual({
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/worktrees',
			});
			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					args: [
						'-c',
						"(cd -P -- '/alias/repo' && pwd -P) && (cd -P -- '/alias/worktrees/../worktrees' && pwd -P)",
					],
				})
			);
		});

		it('keeps shell metacharacters literal in home-relative paths', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/data/repo\n/data/worktrees\n'));

			await resolveWorktreePathsRemote('~/repo', '~/trees$(touch marker)', sshRemote);

			const options = mockBuildSshCommand.mock.calls[0][1];
			expect(options.args[1]).toContain('"$HOME/trees\\$(touch marker)"');
		});

		it.each([
			{ kind: 'leaf', child: '/trees/review' },
			{ kind: 'leaf', child: '/data/worktrees/review' },
			{ kind: 'group', child: '/trees/group/review' },
			{ kind: 'group', child: '/data/worktrees/group/review' },
		])(
			'resolves a current-prefix $kind alias outside the canonical base: $child',
			async ({ child }) => {
				mockExecFileNoThrow
					.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
					.mockResolvedValueOnce(successResult('resolved\0/elsewhere/review\0'));

				const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [child]);

				expect(result).toEqual({
					success: true,
					data: {
						resolvedCwd: '/data/repo',
						resolvedBasePath: '/data/worktrees',
						resolvedSessionPaths: { [child]: '/elsewhere/review' },
					},
				});
				expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
				expect(mockBuildSshCommand.mock.calls[1][1].args[1]).toContain(`'${child}'`);
			}
		);

		it('records a physical missing candidate for a current-prefix child without aborting resolution', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(successResult('missing\0/data/worktrees/removed\0'));

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/trees/removed',
			]);

			expect(result).toEqual({
				success: true,
				data: {
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/worktrees',
					resolvedSessionPaths: { '/trees/removed': '/data/worktrees/removed' },
					missingSessionPaths: ['/trees/removed'],
				},
			});
		});

		it('isolates an unreachable current-prefix group while resolving its healthy siblings', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(
					successResult(
						'resolved\0/data/worktrees/before\0unresolved\0-\0resolved\0/data/worktrees/after\0'
					)
				);

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/trees/before',
				'/trees/unreachable/review',
				'/trees/after',
			]);

			expect(result).toEqual({
				success: true,
				data: {
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/worktrees',
					resolvedSessionPaths: {
						'/trees/before': '/data/worktrees/before',
						'/trees/after': '/data/worktrees/after',
					},
					unresolvedSessionPaths: ['/trees/unreachable/review'],
				},
			});
		});

		it('resolves deduplicated old and current-prefix children including a deleted home-relative alias', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(
					successResult(
						'resolved\0/data/worktrees/review\0resolved\0/data/worktrees/feature\0missing\0/data/worktrees/deleted\0'
					)
				);

			const result = await resolveWorktreePathsRemote('~/repo', '~/worktrees', sshRemote, [
				'/old-alias/worktrees/review',
				'/old-alias/worktrees/review',
				'/data/worktrees/feature',
				'~/worktrees/deleted',
			]);

			expect(result.data).toEqual({
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/worktrees',
				resolvedSessionPaths: {
					'/old-alias/worktrees/review': '/data/worktrees/review',
					'/data/worktrees/feature': '/data/worktrees/feature',
					'~/worktrees/deleted': '/data/worktrees/deleted',
				},
				missingSessionPaths: ['~/worktrees/deleted'],
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
			const probe = mockBuildSshCommand.mock.calls[1][1].args[1];
			expect(probe).toContain(
				"for p in '/old-alias/worktrees/review' '/data/worktrees/feature' \"$HOME/worktrees/deleted\"; do"
			);
		});

		it('resolves home-relative child aliases with different case independently', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/Worktrees\n'))
				.mockResolvedValueOnce(successResult('resolved\0/data/worktrees/review\0'));

			const result = await resolveWorktreePathsRemote('~/repo', '~/Worktrees', sshRemote, [
				'~/worktrees/review',
			]);

			expect(result.data?.resolvedSessionPaths).toEqual({
				'~/worktrees/review': '/data/worktrees/review',
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it('preserves an unresolvable alias without failing the whole resolution', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(successResult('unresolved\0-\0'));

			expect(
				await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, ['/old-alias/review'])
			).toEqual({
				success: true,
				data: {
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/worktrees',
					unresolvedSessionPaths: ['/old-alias/review'],
				},
			});
		});

		it.each([
			['/alias//worktrees/', '/alias/worktrees/deleted'],
			['/alias/worktrees/', '/alias//worktrees/deleted/'],
			['~/worktrees//', '~/worktrees/deleted'],
			['$HOME//worktrees/', '$HOME/worktrees/deleted'],
		])('resolves a deleted child under a normalized current prefix: %s', async (base, child) => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees/\n'))
				.mockResolvedValueOnce(successResult('missing\0/data/worktrees/deleted\0'));

			const result = await resolveWorktreePathsRemote('/repo', base, sshRemote, [child]);

			expect(result.success).toBe(true);
			expect(result.data).toEqual({
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/worktrees/',
				resolvedSessionPaths: { [child]: '/data/worktrees/deleted' },
				missingSessionPaths: [child],
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it('resolves aliases after a missing child and records physical candidates for registry comparison', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(
					successResult(
						'resolved\0/data/worktrees/live\0missing\0/data/worktrees/gone\0resolved\0/data/worktrees/after\0'
					)
				);

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/old/live',
				'/old/gone',
				'/old/after',
				'/old/gone',
			]);

			expect(result).toEqual({
				success: true,
				data: {
					resolvedCwd: '/data/repo',
					resolvedBasePath: '/data/worktrees',
					resolvedSessionPaths: {
						'/old/live': '/data/worktrees/live',
						'/old/gone': '/data/worktrees/gone',
						'/old/after': '/data/worktrees/after',
					},
					missingSessionPaths: ['/old/gone'],
				},
			});
		});

		it('preserves whitespace and literal backslashes in missing physical candidates', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(successResult('missing\0/data/worktrees/name\\literal \0'));

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/old/name\\literal ',
			]);

			expect(result.data?.resolvedSessionPaths).toEqual({
				'/old/name\\literal ': '/data/worktrees/name\\literal ',
			});
			expect(result.data).toHaveProperty('missingSessionPaths', ['/old/name\\literal ']);
		});

		it.each([
			'',
			'missing\n',
			'missing\nrelative/path\n',
			'missing\n/data/path\nnoise\n',
			'missing\r\n/data/path\n',
			'unknown\n/data/path\n',
			'resolved\n/data/path\nmissing\n/data/extra\n',
		])(
			'rejects malformed alias status output without publishing removal metadata: %j',
			async (stdout) => {
				mockExecFileNoThrow
					.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
					.mockResolvedValueOnce(successResult(stdout));

				const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
					'/old/path',
				]);

				expect(result.success).toBe(false);
				expect(result.data).toBeUndefined();
			}
		);

		it('rejects an interrupted SSH probe even when it emitted a missing status', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(failResult('Connection lost', 255, 'missing\0/data/path\0'));

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, ['/old/path']);

			expect(result).toEqual({ success: false, error: 'Connection lost' });
		});

		it('physically resolves dot segments in children even when they share the current prefix', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(successResult('resolved\0/elsewhere/review\0'));

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/trees/nested/../review',
			]);

			expect(result.data?.resolvedSessionPaths).toEqual({
				'/trees/nested/../review': '/elsewhere/review',
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
		});

		it.each([
			{ cwd: '/repo\n', base: '/trees', children: [] },
			{ cwd: '/repo', base: '/trees\r', children: [] },
		])(
			'rejects control characters before path resolution can lose their identity: %j',
			async ({ cwd, base, children }) => {
				mockExecFileNoThrow
					.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
					.mockResolvedValueOnce(successResult('resolved\0/data/review\0'));

				const result = await resolveWorktreePathsRemote(cwd, base, sshRemote, children);

				expect(result.success).toBe(false);
				expect(result.data).toBeUndefined();
				expect(mockExecFileNoThrow).not.toHaveBeenCalled();
			}
		);

		it.each(['/old/review\n', '/old/review\r', '/old/review\0', ''])(
			'isolates an unsafe child path while resolving healthy aliases: %j',
			async (bad) => {
				mockExecFileNoThrow
					.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
					.mockResolvedValueOnce(successResult('resolved\0/data/worktrees/live\0'));

				const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
					bad,
					'/old/live',
				]);

				expect(result).toEqual({
					success: true,
					data: {
						resolvedCwd: '/data/repo',
						resolvedBasePath: '/data/worktrees',
						resolvedSessionPaths: { '/old/live': '/data/worktrees/live' },
						unresolvedSessionPaths: [bad],
					},
				});
			}
		);

		it.each(['', 'relative/path', '/bad\npath', '/bad\rpath'])(
			'isolates malformed physical output for an individual alias: %j',
			async (bad) => {
				mockExecFileNoThrow
					.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
					.mockResolvedValueOnce(
						successResult(`resolved\0${bad}\0resolved\0/data/worktrees/live\0unresolved\0-\0`)
					);

				const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
					'/old/bad',
					'/old/live',
					'/old/inaccessible',
				]);

				expect(result).toEqual({
					success: true,
					data: {
						resolvedCwd: '/data/repo',
						resolvedBasePath: '/data/worktrees',
						resolvedSessionPaths: { '/old/live': '/data/worktrees/live' },
						unresolvedSessionPaths: ['/old/bad', '/old/inaccessible'],
					},
				});
			}
		);

		it('contains an unknown per-alias status without losing healthy sibling results', async () => {
			mockExecFileNoThrow
				.mockResolvedValueOnce(successResult('/data/repo\n/data/worktrees\n'))
				.mockResolvedValueOnce(successResult('unexpected\0-\0resolved\0/data/worktrees/live\0'));

			const result = await resolveWorktreePathsRemote('/repo', '/trees', sshRemote, [
				'/old/error',
				'/old/live',
			]);

			expect(result.data).toEqual({
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/worktrees',
				resolvedSessionPaths: { '/old/live': '/data/worktrees/live' },
				unresolvedSessionPaths: ['/old/error'],
			});
		});

		it('preserves whitespace in resolved directory names', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/data/repo \n/data/worktrees \n'));
			expect((await resolveWorktreePathsRemote('/repo', '/trees', sshRemote)).data).toEqual({
				resolvedCwd: '/data/repo ',
				resolvedBasePath: '/data/worktrees ',
			});
		});

		it('fails when either remote directory cannot be resolved', async () => {
			mockExecFileNoThrow.mockResolvedValue(failResult('cd: Permission denied', 1, '/data/repo\n'));
			expect(await resolveWorktreePathsRemote('/repo', '/trees', sshRemote)).toEqual({
				success: false,
				error: 'cd: Permission denied',
			});
		});

		it.each([
			'',
			'/repo\n',
			'repo\n/trees\n',
			'/repo\ntrees\n',
			'/repo\n/trees\nnoise\n',
			'/repo\r\n/trees\r\n',
		])('rejects ambiguous or nonabsolute resolution output %j', async (stdout) => {
			mockExecFileNoThrow.mockResolvedValue(successResult(stdout));
			expect((await resolveWorktreePathsRemote('/repo', '/trees', sshRemote)).success).toBe(false);
		});
	});

	describe('listWorktreesRemote', () => {
		const sshRemote = createSshRemote();

		it('should parse standard worktree list output with multiple entries', async () => {
			const porcelainOutput = [
				'worktree /home/user/project',
				'HEAD abc1234def5678901234567890abcdef12345678',
				'branch refs/heads/main',
				'',
				'worktree /home/user/project-feature',
				'HEAD 1234567890abcdef1234567890abcdef12345678',
				'branch refs/heads/feature-branch',
				'',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(2);
			expect(result.data![0]).toEqual({
				path: '/home/user/project',
				head: 'abc1234def5678901234567890abcdef12345678',
				branch: 'main',
				isBare: false,
			});
			expect(result.data![1]).toEqual({
				path: '/home/user/project-feature',
				head: '1234567890abcdef1234567890abcdef12345678',
				branch: 'feature-branch',
				isBare: false,
			});
		});

		it('should handle bare worktrees', async () => {
			const porcelainOutput = [
				'worktree /home/user/bare-repo.git',
				'HEAD abc1234def5678901234567890abcdef12345678',
				'bare',
				'',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/bare-repo.git', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(1);
			expect(result.data![0]).toEqual({
				path: '/home/user/bare-repo.git',
				head: 'abc1234def5678901234567890abcdef12345678',
				branch: null,
				isBare: true,
			});
		});

		it('should handle detached HEAD (branch = null)', async () => {
			const porcelainOutput = [
				'worktree /home/user/project',
				'HEAD abc1234def5678901234567890abcdef12345678',
				'branch refs/heads/main',
				'',
				'worktree /home/user/project-detached',
				'HEAD fedcba9876543210fedcba9876543210fedcba98',
				'detached',
				'',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(2);
			expect(result.data![1]).toEqual({
				path: '/home/user/project-detached',
				head: 'fedcba9876543210fedcba9876543210fedcba98',
				branch: null,
				isBare: false,
			});
		});

		it('should strip refs/heads/ prefix from branch names', async () => {
			const porcelainOutput = [
				'worktree /repo',
				'HEAD aaaa',
				'branch refs/heads/feature/nested/branch-name',
				'',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/repo', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data![0].branch).toBe('feature/nested/branch-name');
		});

		it('should handle trailing entry without final newline', async () => {
			// No trailing newline after last entry
			const porcelainOutput = [
				'worktree /home/user/project',
				'HEAD abc123',
				'branch refs/heads/main',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(1);
			expect(result.data![0]).toEqual({
				path: '/home/user/project',
				head: 'abc123',
				branch: 'main',
				isBare: false,
			});
		});

		it.each([
			{
				termination: 'blank-delimited',
				marker: 'prunable gitdir file points to non-existent location',
				ending: '\n\n',
			},
			{ termination: 'EOF', marker: 'prunable', ending: '' },
		])(
			'retains $termination prunable registry entries for session retention',
			async ({ marker, ending }) => {
				const porcelainOutput =
					[
						'worktree /repo',
						'HEAD abc123',
						'branch refs/heads/main',
						'',
						'worktree /worktrees/deleted',
						'HEAD def456',
						'branch refs/heads/deleted',
						marker,
					].join('\n') + ending;
				mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

				const result = await listWorktreesRemote('/repo', sshRemote);

				expect(result.success).toBe(true);
				expect(result.data).toEqual([
					{ path: '/repo', head: 'abc123', branch: 'main', isBare: false },
					{
						path: '/worktrees/deleted',
						head: 'def456',
						branch: 'deleted',
						isBare: false,
						isPrunable: true,
					},
				]);
			}
		);

		it('should reject empty output instead of treating it as a complete listing', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			const result = await listWorktreesRemote('/repo', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toContain('worktree list');
		});

		it('should report command failure instead of treating it as a complete listing', async () => {
			mockExecFileNoThrow.mockResolvedValue(failResult('fatal: not a git repository', 128));

			const result = await listWorktreesRemote('/not-a-repo', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toContain('fatal: not a git repository');
		});

		it('should handle single worktree entry with trailing blank line', async () => {
			const porcelainOutput = [
				'worktree /home/user/project',
				'HEAD abc123',
				'branch refs/heads/develop',
				'',
				'', // extra trailing blank line
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(1);
		});

		it('should handle multiple worktrees including bare and detached', async () => {
			const porcelainOutput = [
				'worktree /home/user/main-repo',
				'HEAD aaaa1111',
				'branch refs/heads/main',
				'',
				'worktree /home/user/feature-wt',
				'HEAD bbbb2222',
				'branch refs/heads/feature-x',
				'',
				'worktree /home/user/detached-wt',
				'HEAD cccc3333',
				'detached',
				'',
			].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/home/user/main-repo', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(3);
			expect(result.data![0].branch).toBe('main');
			expect(result.data![1].branch).toBe('feature-x');
			expect(result.data![2].branch).toBeNull();
			expect(result.data![2].isBare).toBe(false);
		});

		it('should default head to empty string when HEAD line is missing', async () => {
			// Unusual but handle gracefully: no HEAD line
			const porcelainOutput = ['worktree /repo', 'branch refs/heads/main', ''].join('\n');

			mockExecFileNoThrow.mockResolvedValue(successResult(porcelainOutput));

			const result = await listWorktreesRemote('/repo', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toHaveLength(1);
			expect(result.data![0].head).toBe('');
		});

		it('should pass correct arguments to execGitRemote', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult(''));

			await listWorktreesRemote('/remote/repo', sshRemote);

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['worktree', 'list', '--porcelain'],
					cwd: '/remote/repo',
					env: undefined,
					includeNodeVersionManagers: false,
				})
			);
		});
	});

	// =========================================================================
	// worktreeInfoRemote
	// =========================================================================
	describe('worktreeInfoRemote', () => {
		const sshRemote = createSshRemote();

		it('should return exists:false when path does not exist', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('NOT_EXISTS\n'));

			const result = await worktreeInfoRemote('/nonexistent', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toEqual({ exists: false, isWorktree: false });
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
		});

		it('should return exists:true, isWorktree:false when path exists but is not git', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('NOT_GIT\n'));

			const result = await worktreeInfoRemote('/some/directory', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toEqual({ exists: true, isWorktree: false });
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
		});

		it('should return isWorktree:false for regular git repo (gitDir == gitCommonDir) in one SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult('OK\n.git\n.git\nmain\n/home/user/project\n')
			);

			const result = await worktreeInfoRemote('/home/user/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toEqual({
				exists: true,
				isWorktree: false,
				currentBranch: 'main',
				repoRoot: '/home/user/project',
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
		});

		it('should return isWorktree:true when gitDir != gitCommonDir in one SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					'OK\n/home/user/project/.git/worktrees/feature\n/home/user/project/.git\nfeature\n/home/user/project\n'
				)
			);

			const result = await worktreeInfoRemote('/home/user/project-feature', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toEqual({
				exists: true,
				isWorktree: true,
				currentBranch: 'feature',
				repoRoot: '/home/user/project',
			});
			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
		});

		it('should return error when path existence check fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(failResult('SSH connection refused', 255));

			const result = await worktreeInfoRemote('/some/path', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toBe('SSH connection refused');
		});

		it('should handle branch being undefined when rev-parse fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('OK\n.git\n.git\n\n/repo\n'));

			const result = await worktreeInfoRemote('/repo', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.currentBranch).toBeUndefined();
			expect(result.data!.repoRoot).toBe('/repo');
		});

		it('should return error when git-dir check fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('GIT_DIR_ERR\n'));

			const result = await worktreeInfoRemote('/broken-repo', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Failed to get git directory');
		});

		it('should fall back to gitDir when git-common-dir is empty', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('OK\n.git\n\ndevelop\n/project\n'));

			const result = await worktreeInfoRemote('/project', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.isWorktree).toBe(false);
			expect(result.data!.currentBranch).toBe('develop');
		});
	});

	// =========================================================================
	// worktreeCheckoutRemote
	// =========================================================================
	describe('worktreeCheckoutRemote', () => {
		const sshRemote = createSshRemote();
		const CHECKOUT_MARKER = '__MAESTRO_WT_CHECKOUT__';

		it('should return error with hasUncommittedChanges when status shows changes', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(`${CHECKOUT_MARKER}\nDIRTY\n`));

			const result = await worktreeCheckoutRemote('/worktree', 'feature', false, sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.hasUncommittedChanges).toBe(true);
			expect(result.data!.error).toContain('uncommitted changes');
		});

		it('should checkout existing branch in a single batched SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(`${CHECKOUT_MARKER}\nOK\n`));

			const result = await worktreeCheckoutRemote('/worktree', 'feature', false, sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.hasUncommittedChanges).toBe(false);
		});

		it('should create branch when it does not exist and createIfMissing is true', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(`${CHECKOUT_MARKER}\nOK\n`));

			const result = await worktreeCheckoutRemote('/worktree', 'new-feature', true, sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
		});

		it('should return error when branch does not exist and createIfMissing is false', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(`${CHECKOUT_MARKER}\nNO_BRANCH\n`));

			const result = await worktreeCheckoutRemote('/worktree', 'nonexistent', false, sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.hasUncommittedChanges).toBe(false);
			expect(result.data!.error).toContain("'nonexistent'");
			expect(result.data!.error).toContain('does not exist');
		});

		it('should return error when git status check fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(failResult('connection error', 255));

			const result = await worktreeCheckoutRemote('/worktree', 'main', false, sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.hasUncommittedChanges).toBe(false);
			expect(result.data!.error).toBe('Failed to check git status');
		});

		it('should return error when checkout fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(`${CHECKOUT_MARKER}\nCHECKOUT_ERR\nerror: pathspec did not match\n`)
			);

			const result = await worktreeCheckoutRemote('/worktree', 'broken-branch', false, sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('pathspec');
		});

		it('should treat clean working tree without uncommitted changes', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(`${CHECKOUT_MARKER}\nNO_BRANCH\n`));

			const result = await worktreeCheckoutRemote('/worktree', 'new-branch', false, sshRemote);

			expect(result.data!.hasUncommittedChanges).toBe(false);
		});
	});

	// =========================================================================
	// worktreeSetupRemote
	// =========================================================================
	describe('worktreeSetupRemote', () => {
		const sshRemote = createSshRemote();

		const preFlight = (status: string, extra?: string): ExecResult =>
			successResult(
				extra
					? `${WORKTREE_SETUP_STATUS_MARKER}\n${status}\n${extra}\n`
					: `${WORKTREE_SETUP_STATUS_MARKER}\n${status}\n`
			);

		it('parses every worktreeSetupRemote pre-flight section variant cleanly', () => {
			expect(
				parseWorktreeSetupPreFlightOutput(`${WORKTREE_SETUP_STATUS_MARKER}\nNESTED\n`)
			).toEqual({
				kind: 'nested',
			});
			expect(
				parseWorktreeSetupPreFlightOutput(`${WORKTREE_SETUP_STATUS_MARKER}\nDIFFERENT_REPO\n`)
			).toEqual({ kind: 'different-repo' });
			expect(
				parseWorktreeSetupPreFlightOutput(`${WORKTREE_SETUP_STATUS_MARKER}\nNON_EMPTY_NON_GIT\n`)
			).toEqual({ kind: 'non-empty-non-git' });
			expect(
				parseWorktreeSetupPreFlightOutput(
					`${WORKTREE_SETUP_STATUS_MARKER}\nEXISTING_WORKTREE\n${WORKTREE_SETUP_BRANCH_MARKER}\nfeat/abc\n`
				)
			).toEqual({ kind: 'existing-worktree', currentBranch: 'feat/abc' });
			expect(
				parseWorktreeSetupPreFlightOutput(
					`${WORKTREE_SETUP_STATUS_MARKER}\nEMPTY_DIR\n${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1\n`
				)
			).toEqual({ kind: 'empty-dir', branchExists: true });
			expect(
				parseWorktreeSetupPreFlightOutput(
					`${WORKTREE_SETUP_STATUS_MARKER}\nCREATE\n${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n0\n`
				)
			).toEqual({ kind: 'create', branchExists: false });
			expect(parseWorktreeSetupPreFlightOutput('garbage')).toBeNull();
		});

		it('preserves a branch literally named __MAESTRO_WT_BRANCH__ or another marker string', async () => {
			for (const literalBranch of [
				WORKTREE_SETUP_BRANCH_MARKER,
				WORKTREE_SETUP_STATUS_MARKER,
				WORKTREE_SETUP_BRANCH_EXISTS_MARKER,
			]) {
				expect(
					parseWorktreeSetupPreFlightOutput(
						`${WORKTREE_SETUP_STATUS_MARKER}\nEXISTING_WORKTREE\n${WORKTREE_SETUP_BRANCH_MARKER}\n${literalBranch}\n`
					)
				).toEqual({ kind: 'existing-worktree', currentBranch: literalBranch });
			}

			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight(
					'EXISTING_WORKTREE',
					`${WORKTREE_SETUP_BRANCH_MARKER}\n${WORKTREE_SETUP_BRANCH_MARKER}`
				)
			);
			const result = await worktreeSetupRemote(
				'/home/user/project',
				'/home/user/project-wt',
				WORKTREE_SETUP_BRANCH_MARKER,
				sshRemote
			);
			expect(result.success).toBe(true);
			expect(result.data!.currentBranch).toBe(WORKTREE_SETUP_BRANCH_MARKER);
			expect(result.data!.branchMismatch).toBe(false);
		});

		it('should reject nested worktree in one SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(preFlight('NESTED'));

			const result = await worktreeSetupRemote(
				'/home/user/project',
				'/home/user/project/worktree',
				'feature',
				sshRemote
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('cannot be inside the main repository');
		});

		it('should safely shell-escape paths and branch names with quotes and spaces', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(preFlight('NESTED'));

			await worktreeSetupRemote(
				"/home/user/my 'repo'",
				"/home/user/my 'repo'/wt",
				"feat/it's-quoted",
				sshRemote
			);

			const script = mockBuildSshCommand.mock.calls[0][1].args![1];
			expect(script).toContain("'\\''repo'\\''");
			expect(script).toContain("feat/it'\\''s-quoted");
		});

		it('should create new worktree in 2 SSH calls when path does not exist and branch exists', async () => {
			// 1. Batched pre-flight probe -> CREATE, branch exists
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			// 2. git worktree add
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(''));

			const result = await worktreeSetupRemote(
				'/home/user/project',
				'/home/user/project-wt',
				'feature',
				sshRemote
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.created).toBe(true);
			expect(result.data!.currentBranch).toBe('feature');
			expect(result.data!.branchMismatch).toBe(false);
		});

		it('should create new worktree with new branch when branch does not exist', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n0`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(''));

			const result = await worktreeSetupRemote(
				'/home/user/project',
				'/home/user/project-wt',
				'new-feature',
				sshRemote
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(2);
			expect(mockBuildSshCommand).toHaveBeenNthCalledWith(
				2,
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['worktree', 'add', '-b', 'new-feature', '/home/user/project-wt'],
				})
			);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.created).toBe(true);
		});

		it('should reuse existing worktree and report branch mismatch in 1 single SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('EXISTING_WORKTREE', `${WORKTREE_SETUP_BRANCH_MARKER}\nother-branch`)
			);

			const result = await worktreeSetupRemote(
				'/home/user/project',
				'/home/user/project-wt',
				'feature',
				sshRemote
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.created).toBe(false);
			expect(result.data!.currentBranch).toBe('other-branch');
			expect(result.data!.requestedBranch).toBe('feature');
			expect(result.data!.branchMismatch).toBe(true);
		});

		it('should return error when pre-flight SSH call fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(failResult('SSH error', 255));

			const result = await worktreeSetupRemote('/a', '/b', 'branch', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toBe('SSH error');
		});

		it('should return error when worktree creation fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(failResult('fatal: already exists'));

			const result = await worktreeSetupRemote('/a', '/b', 'branch', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('already exists');
		});

		it('should handle existing non-empty non-git directory in 1 SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(preFlight('NON_EMPTY_NON_GIT'));

			const result = await worktreeSetupRemote('/a', '/b', 'branch', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('not a git worktree');
		});

		it('should remove empty non-git directory and create worktree', async () => {
			// 1. Batched pre-flight -> EMPTY_DIR + branch exists
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('EMPTY_DIR', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			// 2. rmdir
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(''));
			// 3. git worktree add
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(''));

			const result = await worktreeSetupRemote('/a', '/b', 'branch', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(3);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.created).toBe(true);
		});

		it('should detect worktree belonging to different repository in 1 SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(preFlight('DIFFERENT_REPO'));

			const result = await worktreeSetupRemote('/a', '/b', 'branch', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('different repository');
		});

		it('should not report branch mismatch when requested branch is empty', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('EXISTING_WORKTREE', `${WORKTREE_SETUP_BRANCH_MARKER}\nsome-branch`)
			);

			const result = await worktreeSetupRemote('/a', '/b', '', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data!.branchMismatch).toBe(false);
		});

		it('should recover when remote branch is already checked out at another worktree (batched lookup)', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				failResult("fatal: 'feature' is already checked out at '/existing/wt/feature'", 128)
			);
			// Batched findRemoteWorktreeForBranch: porcelain + existence check in 1 SSH call
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					[
						'worktree /a',
						'HEAD aaa',
						'branch refs/heads/main',
						'',
						'worktree /existing/wt/feature',
						'HEAD bbb',
						'branch refs/heads/feature',
						'',
						'__MAESTRO_WT_EXISTS__',
						'1\t/a',
						'1\t/existing/wt/feature',
						'',
					].join('\n')
				)
			);

			const result = await worktreeSetupRemote('/a', '/b', 'feature', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(3);
			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(true);
			expect(result.data!.created).toBe(false);
			expect(result.data!.alreadyExisted).toBe(true);
			expect(result.data!.existingPath).toBe('/existing/wt/feature');
			expect(result.data!.currentBranch).toBe('feature');
			expect(result.data!.branchMismatch).toBe(false);
		});

		it('should fail when the remote branch is checked out in the main repository itself (#2189)', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				failResult("fatal: 'feature' is already checked out at '/a'", 128)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					[
						'worktree /a',
						'HEAD aaa',
						'branch refs/heads/feature',
						'',
						'__MAESTRO_WT_EXISTS__',
						'1\t/a',
						'',
					].join('\n')
				)
			);

			const result = await worktreeSetupRemote('/a', '/b', 'feature', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.alreadyExisted).toBeUndefined();
			expect(result.data!.error).toContain('already checked out');
		});

		it('should fall through to error when porcelain returns a stale remote worktree path', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				failResult("fatal: 'feature' is already checked out at '/stale'", 128)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					[
						'worktree /a',
						'HEAD aaa',
						'branch refs/heads/main',
						'',
						'worktree /stale',
						'HEAD bbb',
						'branch refs/heads/feature',
						'',
						'__MAESTRO_WT_EXISTS__',
						'1\t/a',
						'0\t/stale',
						'',
					].join('\n')
				)
			);

			const result = await worktreeSetupRemote('/a', '/b', 'feature', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('already checked out');
		});

		it('should still report error when "already used" but porcelain has no match', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				preFlight('CREATE', `${WORKTREE_SETUP_BRANCH_EXISTS_MARKER}\n1`)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				failResult("fatal: 'feature' is already used by worktree at '/gone'", 128)
			);
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					[
						'worktree /a',
						'HEAD aaa',
						'branch refs/heads/main',
						'__MAESTRO_WT_EXISTS__',
						'1\t/a',
					].join('\n')
				)
			);

			const result = await worktreeSetupRemote('/a', '/b', 'feature', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data!.success).toBe(false);
			expect(result.data!.error).toContain('already used');
		});
	});

	// =========================================================================
	// pollGitStatusRemote (batched single-SSH-call poll)
	// =========================================================================
	describe('pollGitStatusRemote', () => {
		const sshRemote = createSshRemote();

		const makePollStdout = (opts: {
			statusStdout: string;
			statusRc: number;
			statusStderr?: string;
			remoteStdout: string;
			remoteRc: number;
			numstatStdout?: string;
			numstatRc?: number;
		}): string => {
			let out =
				`${opts.statusStdout}\n${REMOTE_GIT_POLL_MARKER}:STATUS_RC:${opts.statusRc}\n` +
				`${opts.statusStderr ?? ''}\n${REMOTE_GIT_POLL_MARKER}:REMOTE\n` +
				`${opts.remoteStdout}\n${REMOTE_GIT_POLL_MARKER}:REMOTE_RC:${opts.remoteRc}\n`;
			if (opts.numstatStdout !== undefined) {
				out +=
					`\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT\n` +
					`${opts.numstatStdout}\n${REMOTE_GIT_POLL_MARKER}:NUMSTAT_RC:${opts.numstatRc ?? 0}\n`;
			}
			return out;
		};

		it('fetches status, branch/tracking, remote URL, and numstat in 1 single SSH call', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					makePollStdout({
						statusStdout: '## main...origin/main [ahead 2, behind 1]\n M src/app.ts\n',
						statusRc: 0,
						remoteStdout: 'git@github.com:org/repo.git\n',
						remoteRc: 0,
						numstatStdout: '10\t3\tsrc/app.ts\n',
						numstatRc: 0,
					})
				)
			);

			const res = await pollGitStatusRemote('/remote/repo', sshRemote, { includeNumstat: true });

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'sh',
					cwd: '/remote/repo',
					env: expect.objectContaining({ GIT_OPTIONAL_LOCKS: '0' }),
					includeNodeVersionManagers: false,
				})
			);
			expect(res).toEqual({
				statusStdout: '## main...origin/main [ahead 2, behind 1]\n M src/app.ts\n',
				statusStderr: '',
				statusExitCode: 0,
				remoteStdout: 'git@github.com:org/repo.git\n',
				remoteExitCode: 0,
				numstatStdout: '10\t3\tsrc/app.ts\n',
				numstatExitCode: 0,
			});
		});

		it('captures not-a-git-repository stderr when status fails', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					makePollStdout({
						statusStdout: '',
						statusRc: 128,
						statusStderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
						remoteStdout: '',
						remoteRc: 128,
						numstatStdout: '',
						numstatRc: 128,
					})
				)
			);

			const res = await pollGitStatusRemote('/remote/plain', sshRemote, { includeNumstat: true });

			expect(res.statusExitCode).toBe(128);
			expect(res.statusStderr).toContain('not a git repository');
		});

		it('handles empty status and empty numstat sections cleanly', () => {
			const parsed = parseRemoteGitPollOutput(
				makePollStdout({
					statusStdout: '## main\n',
					statusRc: 0,
					remoteStdout: '',
					remoteRc: 2,
					numstatStdout: '',
					numstatRc: 0,
				}),
				true
			);
			expect(parsed).toEqual({
				statusStdout: '## main\n',
				statusStderr: '',
				statusExitCode: 0,
				remoteStdout: '',
				remoteExitCode: 2,
				numstatStdout: '',
				numstatExitCode: 0,
			});
		});

		it('single-flights concurrent identical remote polls', async () => {
			mockExecFileNoThrow.mockResolvedValue(
				successResult(
					makePollStdout({
						statusStdout: '## main\n',
						statusRc: 0,
						remoteStdout: 'git@github.com:org/repo.git\n',
						remoteRc: 0,
						numstatStdout: '',
						numstatRc: 0,
					})
				)
			);

			const [a, b] = await Promise.all([
				pollGitStatusRemote('/remote/coalesced', sshRemote, { includeNumstat: true }),
				pollGitStatusRemote('/remote/coalesced', sshRemote, { includeNumstat: true }),
			]);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(a).toEqual(b);
		});

		it('runs status, origin, and numstat concurrently in background subshells with trap cleanup', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(
				successResult(
					makePollStdout({
						statusStdout: '## main\n',
						statusRc: 0,
						remoteStdout: 'git@github.com:org/repo.git\n',
						remoteRc: 0,
						numstatStdout: '4\t1\tsrc/index.ts\n',
						numstatRc: 0,
					})
				)
			);

			const res = await pollGitStatusRemote('/remote/parallel', sshRemote, {
				includeNumstat: true,
			});
			const script = mockBuildSshCommand.mock.calls[0][1].args![1];

			// Temp dir + POSIX EXIT/signal cleanup traps
			expect(script).toContain('mktemp -d');
			expect(script).toContain('trap \'rm -rf "$__d"\' EXIT');

			// All three subcommands launched concurrently in background subshells before `wait`
			const statusIdx = script.indexOf('( git status --porcelain=v1 -b');
			const remoteIdx = script.indexOf('( git remote get-url origin');
			const numstatIdx = script.indexOf('( git diff --numstat');
			const waitIdx = script.indexOf('\nwait\n');
			expect(statusIdx).toBeGreaterThan(-1);
			expect(remoteIdx).toBeGreaterThan(-1);
			expect(numstatIdx).toBeGreaterThan(-1);
			expect(waitIdx).toBeGreaterThan(statusIdx);
			expect(waitIdx).toBeGreaterThan(remoteIdx);
			expect(waitIdx).toBeGreaterThan(numstatIdx);
			expect(script).toMatch(/\( git status --porcelain=v1 -b[^\n]*\) &/);
			expect(script).toMatch(/\( git remote get-url origin[^\n]*\) &/);
			expect(script).toMatch(/\( git diff --numstat[^\n]*\) &/);

			// Parsed output matches identically
			expect(res).toEqual({
				statusStdout: '## main\n',
				statusStderr: '',
				statusExitCode: 0,
				remoteStdout: 'git@github.com:org/repo.git\n',
				remoteExitCode: 0,
				numstatStdout: '4\t1\tsrc/index.ts\n',
				numstatExitCode: 0,
			});

			// Without numstat, script omits git diff --numstat completely
			const scriptNoNumstat = buildRemoteGitPollScript(false);
			expect(scriptNoNumstat).toMatch(/\( git status --porcelain=v1 -b[^\n]*\) &/);
			expect(scriptNoNumstat).toMatch(/\( git remote get-url origin[^\n]*\) &/);
			expect(scriptNoNumstat).not.toContain('git diff --numstat');
			expect(scriptNoNumstat).toContain('\nwait\n');
		});
	});

	// =========================================================================
	// getRepoRootRemote
	// =========================================================================
	describe('getRepoRootRemote', () => {
		const sshRemote = createSshRemote();

		it('should return trimmed repo root on success', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/home/user/project\n'));

			const result = await getRepoRootRemote('/home/user/project/sub', sshRemote);

			expect(result.success).toBe(true);
			expect(result.data).toBe('/home/user/project');
		});

		it('should return error on failure', async () => {
			mockExecFileNoThrow.mockResolvedValue(failResult('fatal: not a git repository', 128));

			const result = await getRepoRootRemote('/not-a-repo', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toBe('fatal: not a git repository');
		});

		it('should return default error message when stderr is empty', async () => {
			mockExecFileNoThrow.mockResolvedValue(failResult('', 128));

			const result = await getRepoRootRemote('/not-a-repo', sshRemote);

			expect(result.success).toBe(false);
			expect(result.error).toBe('Not a git repository');
		});

		it('should pass correct args to execGitRemote', async () => {
			mockExecFileNoThrow.mockResolvedValue(successResult('/repo\n'));

			await getRepoRootRemote('/repo/subdir', sshRemote);

			expect(mockBuildSshCommand).toHaveBeenCalledWith(
				sshRemote,
				expect.objectContaining({
					command: 'git',
					args: ['rev-parse', '--show-toplevel'],
					cwd: '/repo/subdir',
					env: undefined,
					includeNodeVersionManagers: false,
				})
			);
		});
	});

	describe('listWorktreesWithPathsRemote', () => {
		const sshRemote = createSshRemote();

		it('resolves cwd, basePath, porcelain worktrees, and aliases in 1 SSH call', async () => {
			const porcelain = [
				'worktree /data/repo',
				'HEAD aaa111',
				'branch refs/heads/main',
				'',
				'worktree /data/trees/feat',
				'HEAD bbb222',
				'branch refs/heads/feat',
				'',
			].join('\n');
			const framed = [
				'HEADER',
				'/data/repo',
				'/data/trees',
				porcelain,
				'SESSION',
				'0',
				'resolved',
				'/data/trees/feat',
				'SESSION',
				'1',
				'missing',
				'/data/trees/gone',
				'ALIAS',
				'/data/repo',
				'resolved',
				'/data/repo',
				'ALIAS',
				'/data/trees/feat',
				'resolved',
				'/data/trees/feat',
				'END',
				'',
			].join('\0');
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(framed));

			const result = await listWorktreesWithPathsRemote(
				'~/repo',
				'~/trees',
				['/old-alias/feat', '/old-alias/gone'],
				sshRemote
			);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result.success).toBe(true);
			expect(result.data).toEqual({
				resolvedCwd: '/data/repo',
				resolvedBasePath: '/data/trees',
				resolvedSessionPaths: {
					'/old-alias/feat': '/data/trees/feat',
					'/old-alias/gone': '/data/trees/gone',
				},
				missingSessionPaths: ['/old-alias/gone'],
				worktrees: [
					{
						path: '/data/repo',
						head: 'aaa111',
						branch: 'main',
						isBare: false,
						resolvedPath: '/data/repo',
					},
					{
						path: '/data/trees/feat',
						head: 'bbb222',
						branch: 'feat',
						isBare: false,
						resolvedPath: '/data/trees/feat',
					},
				],
			});
		});

		it('preserves original ~/... and $HOME/... session path keys via request indices separate from registry aliases', async () => {
			const porcelain = [
				'worktree /home/alice/repo',
				'HEAD aaa111',
				'branch refs/heads/main',
				'',
			].join('\n');
			const framed = [
				'HEADER',
				'/home/alice/repo',
				'/home/alice/trees',
				porcelain,
				'SESSION',
				'0',
				'resolved',
				'/home/alice/trees/wt-tilde',
				'SESSION',
				'1',
				'missing',
				'/home/alice/trees/wt-home',
				'ALIAS',
				'/home/alice/repo',
				'resolved',
				'/home/alice/repo',
				'END',
				'',
			].join('\0');
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(framed));

			const result = await listWorktreesWithPathsRemote(
				'~/repo',
				'~/trees',
				['~/trees/wt-tilde', '$HOME/trees/wt-home'],
				sshRemote
			);

			expect(result.success).toBe(true);
			expect(result.data?.resolvedSessionPaths).toEqual({
				'~/trees/wt-tilde': '/home/alice/trees/wt-tilde',
				'$HOME/trees/wt-home': '/home/alice/trees/wt-home',
			});
			expect(result.data?.missingSessionPaths).toEqual(['$HOME/trees/wt-home']);
		});
	});

	describe('scanWorktreeDirectoryRemote', () => {
		const sshRemote = createSshRemote();

		it('parses NUL-framed probes and unresolvedPaths in 1 SSH call', async () => {
			const probeStdout =
				'true\n/remote/trees/feat\n/remote/repo/.git/worktrees/feat\n/remote/repo/.git\nfeat\n';
			const framed = [
				'PROBE',
				'/remote/trees/feat',
				'feat',
				'0',
				probeStdout,
				'',
				'/remote/trees/feat',
				'UNRESOLVED',
				'/remote/trees/locked-group',
				'DONE',
				'',
			].join('\0');
			mockExecFileNoThrow.mockResolvedValueOnce(successResult(framed));

			const result = await scanWorktreeDirectoryRemote('/remote/trees', sshRemote);

			expect(mockExecFileNoThrow).toHaveBeenCalledTimes(1);
			expect(result).toEqual({
				gitSubdirs: [
					{
						path: '/remote/trees/feat',
						name: 'feat',
						isWorktree: true,
						branch: 'feat',
						repoRoot: '/remote/repo',
					},
				],
				unresolvedPaths: ['/remote/trees/locked-group'],
			});
		});

		it('reports scanFailed on truncated remote scan output without DONE marker', async () => {
			mockExecFileNoThrow.mockResolvedValueOnce(successResult('PROBE\0/remote/trees/feat\0'));
			const result = await scanWorktreeDirectoryRemote('/remote/trees', sshRemote);
			expect(result).toEqual({ gitSubdirs: [], scanFailed: true });
		});
	});
});
