import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { sharePermission, startsOnAnyBranch } from '../../../main/pianola/pianola-driver';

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
const allowed = (owner = { since }, saved = true) => sharePermission(saved, cwd, owner);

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
		expect(await allowed({ since }, false)).toBeNull();
		expect(await sharePermission(true, null, { since })).toBeNull();
	}, 20_000);

	it('is not for a branch that was there before the chat, unless Maestro made it', async () => {
		const later = Date.now() + 3_600_000;
		expect(await allowed({ since: later })).toBeNull();
		expect(
			await sharePermission(true, cwd, { since: later, worktreeBranch: 'feat/x' })
		).not.toBeNull();
	}, 20_000);

	it('is not when a plain push would go somewhere else', async () => {
		for (const [key, value] of [
			['branch.feat/x.merge', 'refs/heads/main'],
			['branch.feat/x.pushRemote', 'other'],
			['remote.origin.pushurl', 'https://elsewhere.example/x.git'],
			['push.default', 'matching'],
			['push.followTags', 'true'],
			['remote.origin.mirror', 'true'],
			['url.https://elsewhere.example/.pushInsteadOf', path.join(root, 'remote.git')],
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

	it('is not for a branch somebody else made, however fresh the copy here is', async () => {
		git('checkout', '-q', '-b', 'lena/export', 'main');
		commit('hers');
		git('push', '-q', 'origin', 'lena/export');
		git('checkout', '-q', 'main');
		git('branch', '-q', '-D', 'lena/export');
		git('checkout', '-q', 'lena/export');
		expect(await allowed()).toBeNull();
	}, 30_000);

	it('is only with workflows that are followed to their end and only check', async () => {
		git('checkout', '-q', '-b', 'feat/ci', 'main');
		const put = (name: string, text: string): void => {
			fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
			fs.writeFileSync(path.join(cwd, name), text);
		};
		const flow = (steps: string, more = ''): void =>
			put('.github/workflows/x.yml', `on: [push]\njobs:\n  a:\n${more}    steps:\n${steps}`);
		put('package.json', '{"scripts":{"test":"vitest run"}}');
		flow('      - uses: actions/checkout@v4\n      - run: npm ci && npm test\n');
		expect(await allowed()).not.toBeNull();
		put('ci/go.sh', 'rsync -az dist/ www@shop:/srv/www\n');
		for (const [steps, more] of [
			['      - run: ./ci/go.sh\n'],
			['      - run: ./ci/gone.sh\n'],
			['      - uses: somebody/something@v1\n'],
			['      - run: npm test\n', '    environment: shop\n'],
			['      - run: npm test\n', '    permissions:\n      contents: write\n'],
		]) {
			flow(steps, more);
			expect(await allowed(), steps).toBeNull();
		}
		fs.rmSync(path.join(cwd, '.github'), { recursive: true });
		expect(await allowed()).not.toBeNull();
		put('.github/mergify.yml', 'pull_request_rules: []\n');
		expect(await allowed()).toBeNull();
		fs.rmSync(path.join(cwd, '.github'), { recursive: true });
	}, 60_000);

	it('is only with hooks that are followed to their end and only check, wherever they are', async () => {
		const hooks = path.join(cwd, 'tools', 'hooks');
		fs.mkdirSync(hooks, { recursive: true });
		git('config', 'core.hooksPath', 'tools/hooks');
		const hook = (text: string) => fs.writeFileSync(path.join(hooks, 'pre-push'), text);
		hook('#!/bin/sh\nnpm test\n');
		expect(await allowed()).not.toBeNull();
		for (const line of [
			'rsync -az dist/ www@shop:/srv/www',
			'lefthook run pre-push',
			'./gone.sh',
		]) {
			hook(`#!/bin/sh\n${line}\n`);
			expect(await allowed(), line).toBeNull();
		}
		git('config', '--unset', 'core.hooksPath');
		expect(await allowed()).not.toBeNull();
	}, 60_000);

	it('reads when a workflow starts, and takes a pattern for a match', () => {
		expect(startsOnAnyBranch('on:\n  workflow_dispatch:\n')).toBe(false);
		expect(startsOnAnyBranch('on:\n  push:\n    tags: [v*]\n')).toBe(false);
		expect(startsOnAnyBranch("on:\n  push:\n    branches: ['feat/**']\n")).toBe(true);
		expect(startsOnAnyBranch('name: x\n')).toBe(true);
	});
});
