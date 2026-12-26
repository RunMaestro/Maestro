import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFileNoThrow } from '../../../main/utils/execFile';
import * as remoteGit from '../../../main/utils/remote-git';
import {
	commitGitAll,
	commitGitPaths,
	getGitReviewDiff,
	runGitPathAction,
} from '../../../main/services/gitActions';

let cwd: string;
async function git(...args: string[]) {
	const result = await execFileNoThrow('git', args, cwd);
	expect(result.exitCode, result.stderr).toBe(0);
	return result.stdout;
}
beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-git-actions-'));
	await git('init');
	await git('config', 'user.email', 'tests@example.invalid');
	await git('config', 'user.name', 'Maestro Tests');
	await git('config', 'commit.gpgsign', 'false');
	// User-level autocrlf must not change the fixture's expected restored bytes.
	await git('config', 'core.autocrlf', 'false');
	await fs.writeFile(path.join(cwd, 'tracked.txt'), 'original\n');
	await git('add', '--', 'tracked.txt');
	await git('commit', '-m', 'initial');
});
afterEach(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

describe('shared git actions in a real repository', () => {
	it('stages and unstages paths without changing working files', async () => {
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'changed\n');
		expect(await runGitPathAction({ cwd }, 'stage', ['tracked.txt'])).toEqual({ success: true });
		expect(await git('diff', '--cached', '--name-only')).toContain('tracked.txt');
		expect(await runGitPathAction({ cwd }, 'unstage', ['tracked.txt'])).toEqual({ success: true });
		expect(await git('diff', '--cached', '--name-only')).toBe('');
		expect(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8')).toBe('changed\n');
	});

	it('reverts tracked changes, deletes selected staged and untracked new files, and preserves other files', async () => {
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'staged\n');
		await fs.writeFile(path.join(cwd, 'added.txt'), 'staged new\n');
		await git('add', '--', 'tracked.txt', 'added.txt');
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'unstaged\n');
		await fs.writeFile(path.join(cwd, 'new.txt'), 'untracked\n');
		await fs.writeFile(path.join(cwd, 'keep.txt'), 'keep\n');
		expect(
			await runGitPathAction({ cwd }, 'revert', ['tracked.txt', 'added.txt', 'new.txt'])
		).toEqual({ success: true });
		expect(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8')).toBe('original\n');
		await expect(fs.stat(path.join(cwd, 'added.txt'))).rejects.toThrow();
		await expect(fs.stat(path.join(cwd, 'new.txt'))).rejects.toThrow();
		expect(await fs.readFile(path.join(cwd, 'keep.txt'), 'utf8')).toBe('keep\n');
		expect(await git('diff', '--cached', '--name-only')).toBe('');
	});

	it('keeps staged and untracked files in the review diff after staging', async () => {
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'changed\n');
		await fs.writeFile(path.join(cwd, 'new.txt'), 'new\n');
		await git('add', '--', 'tracked.txt');
		const diff = await getGitReviewDiff({ cwd });
		expect(diff.error).toBeUndefined();
		expect(diff.stdout).toContain('diff --git a/tracked.txt b/tracked.txt');
		expect(diff.stdout).toContain('diff --git a/new.txt b/new.txt');
	});

	const committed = async () =>
		(await git('show', '--name-only', '--format=', '-m', '--first-parent', 'HEAD'))
			.split('\n')
			.filter(Boolean)
			.sort();

	it('commits exactly the listed files, not one that appeared since', async () => {
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'changed\n');
		await fs.writeFile(path.join(cwd, 'new.txt'), 'new\n');
		await fs.writeFile(path.join(cwd, 'another-agent.txt'), 'not on the list\n');
		await git('add', '--', 'another-agent.txt');
		expect(await commitGitPaths({ cwd }, 'Two files', ['tracked.txt', 'new.txt'])).toMatchObject({
			success: true,
			committed: true,
		});
		expect(await committed()).toEqual(['new.txt', 'tracked.txt']);
		expect(await git('status', '--porcelain')).toBe('A  another-agent.txt\n');
		expect(await commitGitPaths({ cwd }, 'Again', ['new.txt'])).toEqual({
			success: true,
			committed: false,
		});
	});

	it('commits both names of a rename', async () => {
		await git('mv', 'tracked.txt', 'renamed.txt');
		await commitGitPaths({ cwd }, 'Rename', ['tracked.txt', 'renamed.txt']);
		expect(await git('ls-files')).toBe('renamed.txt\n');
		expect(await git('status', '--porcelain')).toBe('');
	});

	it('commits a list too long for one command line', async () => {
		const files = Array.from({ length: 300 }, (_, i) => `${'long-name-'.repeat(12)}${i}.txt`);
		await Promise.all(files.map((file) => fs.writeFile(path.join(cwd, file), 'x\n')));
		await fs.writeFile(path.join(cwd, 'unlisted.txt'), 'x\n');
		expect(await commitGitPaths({ cwd }, 'Many', files)).toMatchObject({ committed: true });
		expect(await committed()).toHaveLength(300);
		expect(await git('status', '--porcelain')).toBe('?? unlisted.txt\n');
	});

	it('commits a merge only with all of it on the list, and nothing else', async () => {
		const main = (await git('branch', '--show-current')).trim();
		await git('checkout', '-b', 'side');
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'side\n');
		await fs.writeFile(path.join(cwd, 'side.txt'), 'side\n');
		await git('add', '-A');
		await git('commit', '-m', 'side');
		await git('checkout', main);
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'main\n');
		await git('commit', '-am', 'main');
		expect((await execFileNoThrow('git', ['merge', 'side'], cwd)).exitCode).not.toBe(0);
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'both\n');
		await fs.writeFile(path.join(cwd, 'another-agent.txt'), 'not on the list\n');

		// Another agent stages its file while this commit is being prepared.
		const real = remoteGit.execGit;
		const spy = vi.spyOn(remoteGit, 'execGit').mockImplementation(async (args, ...rest) => {
			const result = await real(args, ...rest);
			if (args.includes('add')) await real(['add', '--', 'another-agent.txt'], cwd);
			return result;
		});
		const raced = await commitGitPaths({ cwd }, 'Merge', ['tracked.txt', 'side.txt']);
		spy.mockRestore();
		expect(raced.error).toContain('Not selected: another-agent.txt');
		await git('reset', '-q', '--', 'another-agent.txt');

		const head = await git('rev-parse', 'HEAD');
		const partial = await commitGitPaths({ cwd }, 'Merge', ['tracked.txt']);
		expect(partial).toMatchObject({ success: false, committed: false });
		expect(partial.error).toContain('Not selected: side.txt');
		expect(await git('rev-parse', 'HEAD')).toBe(head);

		expect(await commitGitPaths({ cwd }, 'Merge', ['tracked.txt', 'side.txt'])).toMatchObject({
			committed: true,
		});
		expect((await git('rev-list', '--parents', '-1', 'HEAD')).trim().split(' ')).toHaveLength(3);
		expect(await git('status', '--porcelain')).toBe('?? another-agent.txt\n');
	});

	it('rejects outside paths without changing files or index', async () => {
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'changed\n');
		expect((await runGitPathAction({ cwd }, 'revert', ['../tracked.txt'])).success).toBe(false);
		expect(
			(await runGitPathAction({ cwd }, 'stage', [path.join(cwd, 'tracked.txt')])).success
		).toBe(false);
		expect(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8')).toBe('changed\n');
		expect(await git('diff', '--cached', '--name-only')).toBe('');
	});

	it('commits all changes and reports a clean-tree no-op honestly', async () => {
		await fs.writeFile(path.join(cwd, 'new.txt'), 'new\n');
		const result = await commitGitAll({ cwd }, 'Add new file');
		expect(result).toEqual({ success: true, committed: true, commitHash: expect.any(String) });
		expect(await git('status', '--porcelain')).toBe('');
		expect(await commitGitAll({ cwd }, 'No changes')).toEqual({ success: true, committed: false });
	});
	it('keeps paths relative to an agent working in a repository subdirectory', async () => {
		const nested = path.join(cwd, 'nested');
		await fs.mkdir(nested);
		await fs.writeFile(path.join(nested, 'file.txt'), 'original\n');
		await git('add', '--', 'nested/file.txt');
		await git('commit', '-m', 'nested');
		await fs.writeFile(path.join(nested, 'file.txt'), 'changed\n');
		expect((await getGitReviewDiff({ cwd: nested })).stdout).toContain(
			'diff --git a/file.txt b/file.txt'
		);
		expect(await runGitPathAction({ cwd: nested }, 'revert', ['file.txt'])).toEqual({
			success: true,
		});
		expect(await fs.readFile(path.join(nested, 'file.txt'), 'utf8')).toBe('original\n');

		// Refuses whole-repo commit-all from a subdirectory if unreviewed changes exist outside it.
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'outside-change\n');
		await fs.writeFile(path.join(nested, 'file.txt'), 'inside-change\n');
		const blocked = await commitGitAll({ cwd: nested }, 'Should block outside changes');
		expect(blocked.success).toBe(false);
		expect(blocked.committed).toBe(false);
		expect(blocked.error).toContain('outside');
	});

	it('reviews and explicitly reverts new files before the first commit', async () => {
		const empty = path.join(cwd, 'unborn');
		await fs.mkdir(empty);
		const init = await execFileNoThrow('git', ['init'], empty);
		expect(init.exitCode).toBe(0);
		await fs.writeFile(path.join(empty, 'new.txt'), 'new\n');
		expect((await getGitReviewDiff({ cwd: empty })).stdout).toContain('b/new.txt');
		expect(await runGitPathAction({ cwd: empty }, 'revert', ['new.txt'])).toEqual({
			success: true,
		});
		await expect(fs.stat(path.join(empty, 'new.txt'))).rejects.toThrow();
	});

	it('forces a/ and b/ prefixes and disables color in getGitReviewDiff even with diff.noprefix=true and color.diff=always', async () => {
		await git('config', 'diff.noprefix', 'true');
		await git('config', 'color.diff', 'always');
		await fs.writeFile(path.join(cwd, 'tracked.txt'), 'noprefix-change\n');
		await fs.writeFile(path.join(cwd, 'brand-new.txt'), 'hello\n');
		const diff = await getGitReviewDiff({ cwd });
		expect(diff.error).toBeUndefined();
		expect(diff.stdout).not.toContain('\x1b[');
		expect(diff.stdout).toContain('diff --git a/tracked.txt b/tracked.txt');
		expect(diff.stdout).toContain('diff --git a/brand-new.txt b/brand-new.txt');
	});

	it('ignores inherited GIT_DIR and GIT_WORK_TREE from a parent hook environment', async () => {
		const otherRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'maestro-git-hook-other-'));
		const prevGitDir = process.env.GIT_DIR;
		const prevWorkTree = process.env.GIT_WORK_TREE;
		try {
			const initOther = await execFileNoThrow('git', ['init'], otherRepo);
			expect(initOther.exitCode).toBe(0);
			await fs.writeFile(path.join(otherRepo, 'other.txt'), 'do-not-touch\n');
			await fs.writeFile(path.join(cwd, 'tracked.txt'), 'updated-in-target\n');

			process.env.GIT_DIR = path.join(otherRepo, '.git');
			process.env.GIT_WORK_TREE = otherRepo;

			const diff = await getGitReviewDiff({ cwd });
			expect(diff.error).toBeUndefined();
			expect(diff.stdout).toContain('diff --git a/tracked.txt b/tracked.txt');
			expect(diff.stdout).not.toContain('other.txt');

			expect(await runGitPathAction({ cwd }, 'revert', ['tracked.txt'])).toEqual({ success: true });
			expect(await fs.readFile(path.join(cwd, 'tracked.txt'), 'utf8')).toBe('original\n');
			expect(await fs.readFile(path.join(otherRepo, 'other.txt'), 'utf8')).toBe('do-not-touch\n');
		} finally {
			if (prevGitDir === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = prevGitDir;
			if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
			else process.env.GIT_WORK_TREE = prevWorkTree;
			await fs.rm(otherRepo, { recursive: true, force: true });
		}
	});

	it('batches remote untracked diffs without any predictable /tmp fallback when mktemp fails', async () => {
		const sshRemote = {
			id: 'ssh-1',
			name: 'devbox',
			host: 'devbox.example.com',
			port: 22,
			username: 'dev',
			enabled: true,
		};
		const execGitSpy = vi.spyOn(remoteGit, 'execGit').mockImplementation(async (args) => {
			if (args.includes('diff')) return { exitCode: 0, stdout: '', stderr: '' };
			if (args.includes('ls-files')) return { exitCode: 0, stdout: 'new.txt\0', stderr: '' };
			return { exitCode: 0, stdout: '', stderr: '' };
		});
		const execShellSpy = vi.spyOn(remoteGit, 'execShellRemote').mockResolvedValue({
			exitCode: 1,
			stdout: '',
			stderr: 'Failed to create temporary file for git diff\n',
		});
		try {
			const result = await getGitReviewDiff({ cwd: '/local', sshRemote, remoteCwd: '/remote' });
			expect(result.error).toContain('Failed to create temporary file for git diff');
			expect(execShellSpy).toHaveBeenCalledTimes(1);
			const [script, _remote, opts] = execShellSpy.mock.calls[0];
			expect(script).toContain('__err=$(mktemp) ||');
			expect(script).not.toContain('/tmp/maestro-git-diff-err');
			expect(opts).toEqual({
				cwd: '/remote',
				includeNodeVersionManagers: false,
				retryOnStale: true,
			});
		} finally {
			execGitSpy.mockRestore();
			execShellSpy.mockRestore();
		}
	});

	it('captures remote subdir git status once into a temp file and aborts on ERR:status without committing', async () => {
		const sshRemote = {
			id: 'ssh-1',
			name: 'devbox',
			host: 'devbox.example.com',
			port: 22,
			username: 'dev',
			enabled: true,
		};
		const execShellSpy = vi.spyOn(remoteGit, 'execShellRemote').mockResolvedValueOnce({
			exitCode: 0,
			stdout: '__MAESTRO_COMMIT_ALL__\nERR:status\nfatal: index.lock exists\n',
			stderr: '',
		});
		try {
			const res = await commitGitAll(
				{ cwd: '/local/sub', sshRemote, remoteCwd: '/remote/repo/sub' },
				'commit msg'
			);
			expect(res).toEqual({
				success: false,
				committed: false,
				error: 'fatal: index.lock exists',
			});
			expect(execShellSpy).toHaveBeenCalledTimes(1);
			const [script] = execShellSpy.mock.calls[0];
			// Runs `git status --porcelain -z` exactly once into `$__zout`, before emitting SUBDIR.
			const statusMatches = script.match(/git status --porcelain -z --untracked-files=all/g) ?? [];
			expect(statusMatches).toHaveLength(1);
			expect(script).toContain('>"$__zout" 2>"$__err"');
			expect(script).toContain('trap \'rm -f "$__err" ${__zout:+"$__zout"}\' EXIT');
			expect(script.indexOf('>"$__zout"')).toBeLessThan(script.indexOf('SUBDIR'));
			expect(script).toContain('cat "$__zout" || exit 1');
		} finally {
			execShellSpy.mockRestore();
		}
	});
});
