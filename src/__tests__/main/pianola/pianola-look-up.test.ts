import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { lookUp } from '../../../main/pianola/pianola-look-up';

const roots: string[] = [];
function project(files: Record<string, string>): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'look-up-'));
	roots.push(root);
	const cwd = path.join(root, 'project');
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
		fs.writeFileSync(path.join(cwd, name), content);
	}
	return cwd;
}
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const pkg = (name: string, scripts: Record<string, string>): string =>
	JSON.stringify({ name, scripts });
const look = async (files: Record<string, string>, text: string) => {
	const { shown, unclear } = await lookUp(project(files), text);
	return {
		text: shown.map(({ content }) => content).join('\n'),
		files: shown.map((e) => e.file),
		unclear,
	};
};

describe('following a command to what it really runs', () => {
	const workspace = {
		'package.json': pkg('root', { sync: 'echo root' }),
		'packages/api/package.json': pkg('@acme/api', { sync: 'changeset publish' }),
		'packages/web/package.json': pkg('@acme/web', { build: 'vite build && node ship.js' }),
		'packages/web/ship.js': 'upload();',
	};

	it.each([
		'Shall I run `cd packages/api && npm run sync`?',
		'Shall I run `npm run sync --prefix packages/api`?',
		'Shall I run `npm run sync -w packages/api`?',
		'Shall I run `npm --workspace=@acme/api run sync`?',
		'Shall I run `pnpm --filter @acme/api sync`?',
		'Shall I run `pnpm -C packages/api run sync`?',
		'Shall I run `yarn workspace @acme/api sync`?',
	])('goes to the folder it names: %s', async (text) => {
		const found = await look(workspace, text);
		expect(found.text).toBe('changeset publish');
		expect(found.files[0]).toContain('packages/api/package.json');
		expect(found.unclear).toEqual([]);
	});

	it.each([
		['the same script in two packages', 'Shall I run `npm run sync`?'],
		['every package', 'Run `pnpm -r sync`?'],
		['a pattern', 'Run `pnpm --filter "./packages/*" sync`?'],
		['a workspace that is not there', 'Run `npm run sync -w packages/nope`?'],
		['a script that is not there', 'Run `npm run wrapup`?'],
		['a file that is not there', 'Run `./tools/wrapup`?'],
		['a tool that picks its own', 'Run `turbo run sync`?'],
		['a folder from a variable', 'Run `cd $DIR && npm run sync`?'],
	])('is not certain about %s', async (_what, text) => {
		expect((await look(workspace, text)).unclear.length).toBe(1);
	});

	it('follows what a script calls, step by step, and names what it could not read', async () => {
		const found = await look(
			{
				'package.json': pkg('a', { presync: 'echo hi', sync: 'bash tools/sync.sh' }),
				'tools/sync.sh': '#!/bin/bash\nsource tools/env.sh\nnode tools/push.js > cfg.out\n',
				'tools/env.sh': 'export TARGET=live',
				'tools/push.js': "const send = require('./lib/send');\nsend();",
				'tools/lib/send.js': 'mailEveryone();',
			},
			'Run `npm run sync`?'
		);
		expect(found.text).toContain('echo hi');
		expect(found.text).toContain('TARGET=live');
		expect(found.text).toContain('mailEveryone();');
		expect(found.unclear).toEqual([]);
	});

	it('includes what a make target needs, its includes and its variables', async () => {
		const files = {
			Makefile:
				'include deploy.mk\nCMD = terraform\nrefresh: generate tables\n\t@echo done\ngenerate:\n\ttrue\n',
			'deploy.mk': 'tables:\n\t$(CMD) apply\n',
			'infra/Makefile': 'plan:\n\ttrue\n',
		};
		const found = await look(files, 'Run `make refresh`?');
		expect(found.text).toContain('terraform apply');
		expect(found.unclear).toEqual([]);
		expect((await look(files, 'Run `make -C infra plan`?')).files[0]).toContain('infra/Makefile');
		expect((await look(files, 'Run `make gone`?')).unclear.length).toBe(1);
		const unset = { Makefile: 'x:\n\t$(TOOL) run\n' };
		expect((await look(unset, 'Run `make x`?')).unclear.length).toBe(1);
		const missing = { Makefile: 'include gone.mk\nx:\n\ttrue\n' };
		expect((await look(missing, 'Run `make x`?')).unclear.length).toBe(1);
	});

	it('reads the justfile for just, not the makefile', async () => {
		const found = await look(
			{ Makefile: 'clean:\n\trm -rf dist\n', justfile: 'clean:\n    aws s3 rm s3://cache\n' },
			'Run `just clean`?'
		);
		expect(found.text).toContain('aws s3 rm');
		expect(found.text).not.toContain('rm -rf dist');
	});

	it('never reads outside the folder, not even through a script of the project', async () => {
		const cwd = project({ 'package.json': pkg('a', { x: 'sh ../secret.sh' }) });
		fs.writeFileSync(path.join(cwd, '..', 'secret.sh'), 'TOKEN=1');
		const { shown, unclear } = await lookUp(cwd, 'Run `npm run x`?');
		expect(JSON.stringify(shown)).not.toContain('TOKEN');
		expect(unclear.length).toBe(1);
	});

	it('is certain of nothing that runs from files on another computer', async () => {
		const { unclear } = await lookUp(null, 'Run `npm run sync`, `npm test` or `git status`?');
		expect(unclear.map(({ command }) => command)).toEqual(['npm run sync']);
	});

	it('does not take a file or a folder that is only mentioned for a command', async () => {
		const files = { 'deploy.sh': 'kubectl apply -f live.yml' };
		for (const text of [
			'I quoted the path in `deploy.sh`.',
			'Shall I remove `dist/` and `src/old`?',
		])
			expect(await look(files, text)).toMatchObject({ files: [], unclear: [] });
		expect((await look(files, 'Shall I run `deploy.sh`?')).text).toContain('kubectl');
		expect((await look(files, 'Next is `deploy.sh`?')).text).toContain('kubectl');
	});
});
