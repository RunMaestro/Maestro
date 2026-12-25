/**
 * @vitest-environment node
 *
 * The desktop's store files with several real processes on them at once: `maestro-cli` runs that
 * write, and a reader that does what the desktop does when it loads a store.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bundleForChildProcess, runChildren } from '../../helpers/childProcessBundle';

const WRITERS = 3;
const WRITES_EACH = 8;

describe('store files shared with the desktop', () => {
	let root: string;
	let dir: string;
	let storage: string;

	beforeAll(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-storage-')));
		storage = bundleForChildProcess('cli/services/storage.ts', root, 'storage');
	});
	afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(root, 'data-'));
	});

	/** Runs `write` in every writer child while one more child reads `file` until they are done. */
	async function contend(file: string, write: string): Promise<{ torn: number; stored: unknown }> {
		const target = path.join(dir, file);
		const results = await runChildren(
			`
			const fs = require('fs');
			const storage = require(${JSON.stringify(storage)});
			const dir = ${JSON.stringify(dir)};
			const target = ${JSON.stringify(target)};
			const id = Number(process.env.CHILD_INDEX);
			const doneFile = (n) => dir + '/../done-' + ${JSON.stringify(path.basename(dir))} + '-' + n;
			if (id < ${WRITERS}) {
				try { for (let i = 0; i < ${WRITES_EACH}; i++) { ${write} } }
				finally { fs.writeFileSync(doneFile(id), ''); }
			} else {
				let torn = 0;
				const running = () => [...Array(${WRITERS}).keys()].some((n) => !fs.existsSync(doneFile(n)));
				while (running()) {
					try { JSON.parse(fs.readFileSync(target, 'utf-8')); } catch { torn++; }
				}
				process.stdout.write(String(torn));
			}
			`,
			WRITERS + 1,
			{ dir: root, env: { MAESTRO_USER_DATA: dir } }
		);
		for (const result of results) expect(result).toMatchObject({ code: 0, stderr: '' });
		return {
			torn: Number(results[WRITERS].stdout),
			stored: JSON.parse(fs.readFileSync(target, 'utf-8')),
		};
	}

	/** Large enough that a plain write takes several system calls. */
	const filler = 'x'.repeat(400_000);
	const expectedKeys = Array.from({ length: WRITERS }, (_, id) =>
		Array.from({ length: WRITES_EACH }, (_, i) => `k${id}_${i}`)
	).flat();

	it('keeps every setting and never shows a reader half a file', async () => {
		fs.writeFileSync(path.join(dir, 'maestro-settings.json'), JSON.stringify({ filler }));
		const { torn, stored } = await contend(
			'maestro-settings.json',
			"storage.writeSettingValueIn(dir, 'k' + id + '_' + i, i);"
		);
		expect(torn).toBe(0);
		expect(Object.keys(stored as object)).toEqual(expect.arrayContaining(expectedKeys));
	});

	it('does the same for the agent configs', async () => {
		fs.writeFileSync(
			path.join(dir, 'maestro-agent-configs.json'),
			JSON.stringify({ configs: { codex: { filler } } })
		);
		const { torn, stored } = await contend(
			'maestro-agent-configs.json',
			"storage.writeAgentConfigValue('codex', 'k' + id + '_' + i, i);"
		);
		expect(torn).toBe(0);
		const { configs } = stored as { configs: { codex: object } };
		expect(Object.keys(configs.codex)).toEqual(expect.arrayContaining(expectedKeys));
	});
});
