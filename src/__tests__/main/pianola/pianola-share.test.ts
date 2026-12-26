import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sharePermission, startsOnAnyBranch } from '../../../main/pianola/pianola-driver';
import { STARTER_INSTRUCTIONS } from '../../../shared/pianola/turn/instructions';

let root = '';
let cwd = '';
const since = Date.now() - 60_000;
const git = (...args: string[]): string =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const commit = (name: string): void => {
	fs.writeFileSync(path.join(cwd, name), name);
	git('add', '.');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', name);
};
const allowed = (owner = { since }, words = STARTER_INSTRUCTIONS) =>
	sharePermission(words, cwd, owner);

beforeAll(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'share-'));
	cwd = path.join(root, 'work');
	fs.mkdirSync(cwd);
	git('init', '-q', '-b', 'main');
	commit('a');
	git('init', '-q', '--bare', path.join(root, 'remote.git'));
	git('remote', 'add', 'origin', path.join(root, 'remote.git'));
	git('push', '-q', '-u', 'origin', 'main');
	git('remote', 'set-head', 'origin', 'main');
	git('checkout', '-q', '-b', 'feat/x');
	commit('b');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('pushing the branch a chat made for itself', () => {
	it('is allowed for that branch, by saved words, on this computer', async () => {
		expect(await allowed()).toEqual({ branch: 'feat/x', remote: 'origin' });
		expect(await allowed({ since }, '')).toBeNull();
		expect(await sharePermission(STARTER_INSTRUCTIONS, null, { since })).toBeNull();
	}, 20_000);

	it('is not for a branch that was there before the chat, unless Maestro made it', async () => {
		const later = Date.now() + 3_600_000;
		expect(await allowed({ since: later })).toBeNull();
		expect(
			await sharePermission(STARTER_INSTRUCTIONS, cwd, { since: later, worktreeBranch: 'feat/x' })
		).not.toBeNull();
	}, 20_000);

	it('is not when a plain push would go somewhere else', async () => {
		for (const [key, value] of [
			['branch.feat/x.merge', 'refs/heads/main'],
			['branch.feat/x.pushRemote', 'other'],
			['remote.origin.pushurl', 'https://elsewhere.example/x.git'],
			['push.default', 'matching'],
		]) {
			git('config', key, value);
			expect(await allowed(), key).toBeNull();
			git('config', '--unset', key);
		}
		git('remote', 'add', 'second', path.join(root, 'second.git'));
		expect(await allowed()).toBeNull();
		git('remote', 'remove', 'second');
		expect(await allowed()).not.toBeNull();
	}, 60_000);

	it('is not once the remote branch holds work of others', async () => {
		git('push', '-q', 'origin', 'feat/x');
		expect(await allowed()).not.toBeNull();
		commit('theirs');
		git('push', '-q', 'origin', 'feat/x');
		git('reset', '-q', '--hard', 'HEAD~1');
		expect(await allowed()).toBeNull();
	}, 30_000);

	it('is not when a push or a pull request sets off more', async () => {
		git('checkout', '-q', '-b', 'feat/y');
		const flows = path.join(cwd, '.github', 'workflows');
		fs.mkdirSync(flows, { recursive: true });
		const file = path.join(flows, 'x.yml');
		fs.writeFileSync(file, 'on:\n  push:\n    branches: [main]\njobs:\n  a: npx vercel deploy\n');
		expect(await allowed()).not.toBeNull();
		fs.writeFileSync(file, 'on: [push]\njobs:\n  a: npx vercel deploy\n');
		expect(await allowed()).toBeNull();
		fs.writeFileSync(file, 'on:\n  pull_request:\njobs:\n  a: gh pr merge --auto\n');
		expect(await allowed()).toBeNull();
	}, 30_000);

	it('reads when a workflow starts, and takes a pattern for a match', () => {
		expect(startsOnAnyBranch('on:\n  workflow_dispatch:\n')).toBe(false);
		expect(startsOnAnyBranch('on:\n  push:\n    tags: [v*]\n')).toBe(false);
		expect(startsOnAnyBranch("on:\n  push:\n    branches: ['feat/**']\n")).toBe(true);
		expect(startsOnAnyBranch('name: x\n')).toBe(true);
	});
});
