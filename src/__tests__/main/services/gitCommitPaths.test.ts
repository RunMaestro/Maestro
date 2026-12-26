import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitGitPaths } from '../../../main/services/gitActions';

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
const committed = () => git('show', '--name-status', '--format=', 'HEAD').trim().split('\n').sort();

beforeEach(() => {
	repo = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-commit-paths-'));
	git('init', '-q');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'user.name', 'Test');
	git('config', 'user.email', 'test@example.com');
	git('config', 'core.autocrlf', 'false');
	for (const file of ['edited.txt', 'other.txt', 'gone.txt']) write(file, 'before\n');
	git('add', '-A');
	git('commit', '-qm', 'Start');
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('commitGitPaths', () => {
	it('commits only the chosen files, new and deleted ones included', async () => {
		write('edited.txt', 'after\n');
		write('new file.txt', 'new\n');
		git('rm', '-q', 'gone.txt');
		write('other.txt', 'not this one\n');
		git('add', 'other.txt');

		const result = await commitGitPaths({ cwd: repo }, 'Chosen', [
			'edited.txt',
			'new file.txt',
			'gone.txt',
		]);

		expect(result).toMatchObject({ success: true, committed: true });
		expect(committed()).toEqual(['A\tnew file.txt', 'D\tgone.txt', 'M\tedited.txt']);
		// What was staged and not chosen is still staged.
		expect(git('status', '--porcelain')).toBe('M  other.txt\n');
	});

	it('refuses a path outside the repository and commits nothing', async () => {
		write('edited.txt', 'after\n');
		const head = git('rev-parse', 'HEAD');
		const result = await commitGitPaths({ cwd: repo }, 'Escape', ['../edited.txt']);
		expect(result).toMatchObject({ success: false, committed: false });
		expect(git('rev-parse', 'HEAD')).toBe(head);
	});
});
