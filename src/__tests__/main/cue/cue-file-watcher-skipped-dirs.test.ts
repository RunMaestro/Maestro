/**
 * Real-filesystem tests for the folders a `file.changed` glob watcher skips.
 *
 * chokidar walks, stats and watches every folder a glob could match, so a
 * `**\/*.py` glob over a project with a Cargo `target/` or a `node_modules`
 * held a watch on every file in them and fired an event for each one a build
 * rewrote. `cueGlobIgnored` keeps those trees out of the walk unless the glob
 * names them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as chokidar from 'chokidar';

import { createCueFileWatcher, cueGlobIgnored } from '../../../main/cue/cue-file-watcher';
import type { CueEvent } from '../../../main/cue/cue-types';

const DEBOUNCE_MS = 50;
const SETTLE_MS = 400;
/**
 * How long the fixtures sit before the watch starts. A busy macOS `fseventsd`
 * delivers writes late, so a watch opened right after them reports them as changes.
 */
const FIXTURE_SETTLE_MS = 2000;
const WAIT_TIMEOUT_MS = 8000;
const TEST_TIMEOUT_MS = 30000;
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 } as const;

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('waitFor timed out');
		await delay(25);
	}
}

function writeFile(root: string, relativePath: string, content = 'x'): void {
	const filePath = path.join(root, ...relativePath.split('/'));
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
}

/** Every path a glob watcher reports as present once its initial walk is done. */
async function initialAdds(root: string, glob: string): Promise<string[]> {
	const added: string[] = [];
	const watcher = chokidar.watch(glob, {
		cwd: root,
		ignored: cueGlobIgnored(glob, root),
		ignoreInitial: false,
		persistent: true,
	});
	watcher.on('add', (filePath: string) => added.push(filePath.split(path.sep).join('/')));
	await new Promise<void>((resolve) => watcher.on('ready', () => resolve()));
	await watcher.close();
	return added.sort();
}

describe('cue-file-watcher skipped folders (real filesystem)', () => {
	let root: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-skip-'));
		writeFile(root, 'src/app.py');
		writeFile(root, 'src/pkg/mod.py');
		writeFile(root, 'node_modules/dep/setup.py');
		writeFile(root, '__pycache__/cached.py');
		writeFile(root, '.git/hooks/hook.py');
		writeFile(root, '.next/cache.py');
		// Cargo tags its build tree, and its registry wherever CARGO_HOME points.
		writeFile(root, 'target/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55');
		writeFile(root, 'target/debug/build/gen.py');
		writeFile(root, 'target/doc/page.py');
		writeFile(
			root,
			'cargo-home/registry/CACHEDIR.TAG',
			'Signature: 8a477f597d28d172789f06886806bc55'
		);
		writeFile(root, 'cargo-home/registry/src/crate-1.0/build.py');
	});

	afterEach(() => {
		fs.rmSync(root, RM_OPTIONS);
	});

	it(
		'skips dependency, cache and .git folders a recursive glob would walk',
		async () => {
			expect(await initialAdds(root, '**/*.py')).toEqual(['src/app.py', 'src/pkg/mod.py']);
		},
		TEST_TIMEOUT_MS
	);

	it(
		'keeps a skipped folder the glob names, or that holds its static folder',
		async () => {
			expect(await initialAdds(root, 'node_modules/dep/*.py')).toEqual([
				'node_modules/dep/setup.py',
			]);
			expect(await initialAdds(root, 'target/doc/*.py')).toEqual(['target/doc/page.py']);
			expect(await initialAdds(root, '.git/hooks/*.py')).toEqual(['.git/hooks/hook.py']);
		},
		TEST_TIMEOUT_MS
	);

	it(
		'keeps a tagged folder named after ** in the glob',
		async () => {
			expect(await initialAdds(root, '**/target/**/*.py')).toEqual([
				'target/debug/build/gen.py',
				'target/doc/page.py',
			]);
		},
		TEST_TIMEOUT_MS
	);

	it('keeps .next when the glob names it after **', async () => {
		writeFile(root, 'app/.next/nested.py');
		expect(await initialAdds(root, '**/.next/*.py')).toEqual([
			'.next/cache.py',
			'app/.next/nested.py',
		]);
	});

	it('prunes .next for a broad watcher glob', () => {
		expect(cueGlobIgnored('**/*.py', root)(path.join(root, '.next'), { isFile: () => false })).toBe(
			true
		);
	});

	it(
		'fires for a change in the project but not for one inside a cache folder',
		async () => {
			await delay(FIXTURE_SETTLE_MS);
			const events: CueEvent[] = [];
			const cleanup = createCueFileWatcher({
				watchGlob: '**/*.py',
				projectRoot: root,
				debounceMs: DEBOUNCE_MS,
				onEvent: (event) => events.push(event),
				triggerName: 'skip-test',
			});
			try {
				await delay(SETTLE_MS);
				writeFile(root, 'target/debug/build/fresh.py');
				writeFile(root, 'node_modules/dep/fresh.py');
				writeFile(root, 'src/fresh.py');
				await waitFor(() => events.length > 0);
				await delay(SETTLE_MS);
				const paths = new Set(events.map((event) => path.basename(String(event.payload.path))));
				const dirs = new Set(
					events.map((event) => path.relative(root, String(event.payload.path)).split(path.sep)[0])
				);
				expect(paths).toEqual(new Set(['fresh.py']));
				expect(dirs).toEqual(new Set(['src']));
			} finally {
				cleanup();
			}
		},
		TEST_TIMEOUT_MS
	);
});
