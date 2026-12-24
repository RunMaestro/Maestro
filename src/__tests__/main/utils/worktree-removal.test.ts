/**
 * Worktree deletion against real git: what it reports, what it refuses, and
 * that only `force` destroys work. The remote path runs its real script in a
 * local `sh`, in place of ssh.
 */

import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/utils/ssh-command-builder')>()),
	buildSshCommand: vi.fn(async (_remote: unknown, options: Record<string, unknown>) => ({
		command: options.command,
		args: options.args,
		cwd: options.cwd,
	})),
	execSshCommand: vi.fn(
		async (_remote: unknown, ssh: { command: string; args: string[]; cwd?: string }) => {
			const run = spawnSync(ssh.command, ssh.args, { cwd: ssh.cwd, encoding: 'utf8' });
			return {
				stdout: run.stdout ?? '',
				stderr: run.error ? String(run.error.message) : run.stderr,
				exitCode: run.status ?? 1,
			};
		}
	),
}));

import { getWorktreeRemovalStatus, removeWorktree } from '../../../main/utils/worktree-removal';
import type { SshRemoteConfig } from '../../../shared/types';

const REMOTE = { id: 'remote-1', host: 'example.test', enabled: true } as SshRemoteConfig;

let root: string;
let repo: string;
let worktree: string;

function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		'git',
		['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args],
		{ cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
	);
}

function commit(cwd: string, file: string): void {
	fs.writeFileSync(path.join(cwd, file), file);
	git(cwd, 'add', file);
	git(cwd, 'commit', '-q', '-m', file);
}

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-wt-removal-')));
	repo = path.join(root, 'repo');
	worktree = path.join(root, 'wt');
	fs.mkdirSync(repo);
	git(repo, 'init', '-q', '-b', 'main');
	commit(repo, 'base.txt');
	git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

// The remote script is POSIX sh, as every SSH remote runs it.
const targets = process.platform === 'win32' ? (['local'] as const) : (['local', 'ssh'] as const);

describe.each(targets)('worktree removal (%s)', (target) => {
	const remote = target === 'ssh' ? REMOTE : undefined;

	it('removes a clean, merged worktree without force', async () => {
		expect(await getWorktreeRemovalStatus(worktree, remote)).toEqual({
			isLinkedWorktree: true,
			branch: 'feature',
			uncommittedChanges: 0,
			unmergedCommits: 0,
		});
		expect(await removeWorktree(worktree, false, remote)).toEqual({ success: true });
		expect(fs.existsSync(worktree)).toBe(false);
		expect(git(repo, 'worktree', 'list')).not.toContain(worktree);
	});

	it('keeps uncommitted work unless forced', async () => {
		fs.writeFileSync(path.join(worktree, 'base.txt'), 'edited');
		fs.writeFileSync(path.join(worktree, 'new.txt'), 'untracked');
		expect(await getWorktreeRemovalStatus(worktree, remote)).toMatchObject({
			uncommittedChanges: 2,
		});

		expect(await removeWorktree(worktree, false, remote)).toMatchObject({
			success: false,
			hasUncommittedChanges: true,
		});
		expect(fs.readFileSync(path.join(worktree, 'new.txt'), 'utf8')).toBe('untracked');

		expect(await removeWorktree(worktree, true, remote)).toEqual({ success: true });
		expect(fs.existsSync(worktree)).toBe(false);
	});

	it('counts the commits no other branch has, and leaves their branch behind', async () => {
		commit(worktree, 'one.txt');
		commit(worktree, 'two.txt');
		expect(await getWorktreeRemovalStatus(worktree, remote)).toMatchObject({
			branch: 'feature',
			unmergedCommits: 2,
		});
		expect(await removeWorktree(worktree, false, remote)).toEqual({ success: true });
		expect(git(repo, 'log', '--format=%s', 'feature')).toContain('two.txt');
	});

	it('keeps commits that are on no branch unless forced', async () => {
		git(worktree, 'checkout', '-q', '--detach');
		commit(worktree, 'loose.txt');
		expect(await getWorktreeRemovalStatus(worktree, remote)).toMatchObject({
			branch: null,
			unmergedCommits: 1,
		});
		expect(await removeWorktree(worktree, false, remote)).toMatchObject({ success: false });
		expect(fs.existsSync(worktree)).toBe(true);
	});

	it('never deletes a folder git cannot check unless forced', async () => {
		const folder = path.join(root, 'not-git');
		fs.mkdirSync(folder);
		fs.writeFileSync(path.join(folder, 'notes.txt'), 'only copy');

		expect((await getWorktreeRemovalStatus(folder, remote)).error).toBeTruthy();
		expect(await removeWorktree(folder, false, remote)).toMatchObject({ success: false });
		expect(fs.existsSync(path.join(folder, 'notes.txt'))).toBe(true);

		expect(await removeWorktree(folder, true, remote)).toEqual({ success: true });
		expect(fs.existsSync(folder)).toBe(false);
	});

	it('treats a repository of its own as work that dies with the folder', async () => {
		expect(await getWorktreeRemovalStatus(repo, remote)).toMatchObject({
			isLinkedWorktree: false,
			unmergedCommits: 1,
		});
		expect(await removeWorktree(repo, false, remote)).toMatchObject({ success: false });
		expect(fs.existsSync(path.join(repo, '.git'))).toBe(true);
	});
});
