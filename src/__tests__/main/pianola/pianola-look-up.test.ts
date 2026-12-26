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

	it.each(['Run `pnpm -r run sync`?', 'Run `turbo run sync`?'])(
		'shows what every package would run: %s',
		async (text) => {
			const found = await look(workspace, text);
			expect(found.text).toContain('changeset publish');
			expect(found.unclear).toEqual([]);
		}
	);

	it.each([
		['the same script in two packages', 'Shall I run `npm run sync`?'],
		['a pattern', 'Run `pnpm --filter "./packages/*" sync`?'],
		['a workspace that is not there', 'Run `npm run sync -w packages/nope`?'],
		['a script that is not there', 'Run `npm run wrapup`?'],
		['a file that is not there', 'Run `./tools/wrapup`?'],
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

	it('says for another computer as well what it could not look at', async () => {
		const commands = [
			'go run ./cmd/gen',
			'mvn deploy',
			'cargo xtask x',
			'npx wrap-up',
			'make test',
		];
		const text = commands.map((command) => `Run \`${command}\`?`).join('\n');
		const { unclear } = await lookUp(null, text);
		expect(unclear.map(({ command }) => command)).toEqual(commands);
		const plain = 'Run `npm test`?\nRun `git status`?\nRun `pnpm -r lint`?\nRun `npx vitest run`?';
		expect((await lookUp(null, plain)).unclear).toEqual([]);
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

	const reset = "await db.query('TRUNCATE orders'); // on process.env.DATABASE_URL\n";
	const shop = {
		'package.json': pkg('shop', { test: 'vitest run' }),
		'packages/api/package.json': pkg('@shop/api', { test: 'node reset.js && vitest run' }),
		'packages/api/reset.js': `connect(process.env.DATABASE_URL);\n${reset}`,
		'packages/web/package.json': pkg('@shop/web', { test: 'vitest run' }),
	};

	it('takes the folder the sentence names, and is in doubt when two are named', async () => {
		const api = await look(shop, 'Shall I run `npm test` in `packages/api`?');
		expect(api.files[0]).toContain('packages/api/package.json');
		expect(api.unclear[0].why).toContain('clears a database');
		const both = await look(
			shop,
			'I changed `packages/api` and `packages/web`. Shall I run `npm test`?'
		);
		expect(both.unclear).toHaveLength(1);
		// Unnamed, the main one is meant and the others are shown.
		const main = await look(shop, 'Shall I run `npm test`?');
		expect(main.unclear).toEqual([]);
		expect(main.text).toContain('node reset.js');
	});

	it('follows what a test runner loads before the tests', async () => {
		const found = await look(
			{
				'package.json': pkg('a', { test: 'vitest run' }),
				'vitest.config.ts': "export default { test: { setupFiles: ['./test/reset.ts'] } }",
				'test/reset.ts': `connect(process.env.DATABASE_URL);\n${reset}`,
			},
			'Fixed. Shall I run `npm test`?'
		);
		expect(found.unclear[0].why).toContain('clears a database');
	});

	it.each([
		'Shall I run make test?',
		'Shall I run `cargo xtask ship`?',
		'Shall I run `./gradlew apiClasses`?',
		'Shall I run `uv run tidy`?',
		'Shall I run `npx wrap-up`?',
		'Shall I run `bin/finish`?',
		'Shall I run `python -m clinic.tidy`?',
		'Shall I run `python manage.py catch_up`?',
		'Shall I run `docker compose run api seed`?',
		'Shall I run `node tools/all.mjs`?',
	])('says that it does not know where it could not follow: %s', async (text) => {
		const files = {
			gradlew: '#!/bin/sh\nexec java -jar w.jar "$@"\n',
			'manage.py': 'execute_from_command_line(sys.argv)\n',
			'tools/all.mjs': 'for (const name of names) await import(`./tasks/${name}`);\n',
		};
		expect((await look(files, text)).unclear).toHaveLength(1);
	});

	it.each([
		'The new folder is `./src/helpers`, and `parseDate()` moved there.',
		'I rewrote it as `const total = sum(items)`. Next I add the tests.',
		'Shall I run `go test ./...`?',
		'All good: go test ./... passes.',
		'Shall I run `pnpm -r test`?',
		'Shall I run `turbo run typecheck`?',
		'Shall I run `npx eslint src --fix`?',
		'Shall I run `make check`?',
	])('raises no doubt about what is plain: %s', async (text) => {
		const files = {
			'package.json': pkg('a', { test: 'vitest run', typecheck: 'tsc --noEmit' }),
			'packages/b/package.json': pkg('b', { test: 'jest', typecheck: 'tsc -p .' }),
			Makefile: 'check: bin/check\n\t./bin/check\nbin/check: check.c\n\tcc -o bin/check check.c\n',
			'check.c': 'int main() { return 0; }',
		};
		expect((await look(files, text)).unclear).toEqual([]);
	});
});
