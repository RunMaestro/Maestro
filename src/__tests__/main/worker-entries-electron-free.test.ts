/**
 * A worker thread has no `electron`. In a packaged app the module does not even
 * resolve there, so a value import of it anywhere in a worker's load-time import
 * graph throws before the worker runs a line. Dev and the rest of the suite hide
 * that: `node_modules/electron` resolves in a checkout, and suites mock it.
 * Pianola's memory worker shipped broken this way (it reached `electron` through
 * the session storage readers it shares with main).
 *
 * This walks each worker entry as the CommonJS build emits it (imports used only
 * as types dropped) and follows every top-level `require` of a relative
 * module. A `require` inside a function body is lazy and does not run at load,
 * so it is allowed; that is how main-only code such as `getAppUserDataDir()`
 * reaches Electron without loading it in a worker.
 */

import * as fs from 'fs';
import * as path from 'path';
import { transform } from 'esbuild';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');

const WORKER_ENTRIES = [
	'main/pianola/memory-worker.ts',
	'main/transcript-parse/transcript-parse-worker.ts',
	'main/cue/cue-receipt-worker.ts',
	'main/cue/policy/cue-policy-receipt-worker.ts',
	'main/plugins/plugin-scan-worker.ts',
	'main/plugins/relay-ledger-worker.ts',
	'main/dataview/dataview-query-worker.ts',
	'main/utils/directory-size-worker.ts',
	// A child process run as Node, not a thread, but just as electron-free.
	'main/sqlite/sqlite-worker.ts',
];

/** Packages that load `electron` the moment they are required. */
const ELECTRON_BOUND = /^(electron|electron-store|electron-updater|@sentry\/electron)(\/|$)/;

/** A file the walker transpiles. A data module (`.json`) requires nothing, so it is a leaf. */
const CODE_FILE = /\.[cm]?[jt]sx?$/;

function resolveRelative(fromFile: string, specifier: string): string | null {
	const base = path.resolve(path.dirname(fromFile), specifier);
	for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base]) {
		if (!CODE_FILE.test(candidate)) continue;
		if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
	}
	return null;
}

interface LoadTimeImport {
	specifier: string;
	/** The code file a relative specifier names; null for a package or a data module. */
	file: string | null;
}

/** The worker graphs overlap, so each file is transpiled once for the whole suite. */
const importsByFile = new Map<string, Promise<LoadTimeImport[]>>();

/** What a file requires at load time, as the CommonJS build emits it. */
function loadTimeImports(file: string): Promise<LoadTimeImport[]> {
	let imports = importsByFile.get(file);
	if (!imports) {
		imports = readLoadTimeImports(file);
		importsByFile.set(file, imports);
	}
	return imports;
}

async function readLoadTimeImports(file: string): Promise<LoadTimeImport[]> {
	const { code } = await transform(await fs.promises.readFile(file, 'utf8'), {
		sourcefile: file,
		loader: file.endsWith('x') ? 'tsx' : 'ts',
		format: 'cjs',
		target: 'es2020',
		// Emit `import()` as a `require`, as tsc does, so one at the top level counts.
		supported: { 'dynamic-import': false },
	});
	// A load-time require sits in a statement at column 0; a lazy one is
	// indented inside a function body.
	return [...code.matchAll(/^\S.*?\brequire\("([^"]+)"\)/gm)].map(([, specifier]) => ({
		specifier,
		file: specifier.startsWith('.') ? resolveRelative(file, specifier) : null,
	}));
}

/**
 * Every file `entry` loads, with its imports. Files are transpiled in parallel: one
 * blocking `transformSync` after another took 1.5 to 11 s for the largest graph
 * (180 files) on Windows CI, past the test timeout on a busy runner.
 */
async function loadGraph(entry: string): Promise<Map<string, LoadTimeImport[]>> {
	const graph = new Map<string, LoadTimeImport[]>();
	const load = async (file: string): Promise<void> => {
		if (graph.has(file)) return;
		graph.set(file, []);
		const imports = await loadTimeImports(file);
		graph.set(file, imports);
		await Promise.all(imports.map((imported) => imported.file && load(imported.file)));
	};
	await load(entry);
	return graph;
}

/**
 * Each import chain from `entry` that ends in an Electron-bound package.
 * `entry` is relative to `src/`, or absolute. `path.resolve` keeps an absolute
 * entry as given: `path.join` would glue a temp dir on another drive (C: vs
 * the D: checkout on Windows CI) under `src/`.
 */
async function electronChains(entry: string): Promise<string[]> {
	const root = path.resolve(SRC, entry);
	const graph = await loadGraph(root);
	const chains: string[] = [];
	const seen = new Set<string>();
	const visit = (file: string, chain: string[]) => {
		if (seen.has(file)) return;
		seen.add(file);
		const here = [...chain, path.relative(SRC, file)];
		for (const imported of graph.get(file) ?? []) {
			if (ELECTRON_BOUND.test(imported.specifier)) {
				chains.push([...here, imported.specifier].join(' -> '));
			} else if (imported.file) {
				visit(imported.file, here);
			}
		}
	};
	visit(root, []);
	return chains;
}

describe('worker thread entries never load electron', () => {
	it.each(WORKER_ENTRIES)('%s', async (entry) => {
		expect(fs.existsSync(path.join(SRC, entry))).toBe(true);
		expect(await electronChains(entry)).toEqual([]);
	});

	it('flags a load-time electron import but not a lazy one', async () => {
		const dir = fs.mkdtempSync(path.join(fs.realpathSync(require('os').tmpdir()), 'worker-graph-'));
		try {
			fs.writeFileSync(
				path.join(dir, 'lazy.ts'),
				"export function f() { const { app } = require('electron'); return app; }\n"
			);
			fs.writeFileSync(
				path.join(dir, 'typeonly.ts'),
				"import type Store from 'electron-store';\nexport let s: Store | undefined;\n"
			);
			fs.writeFileSync(
				path.join(dir, 'eager.ts'),
				"import { app } from 'electron';\nexport const p = () => app.getPath('userData');\n"
			);
			// A JSON import (a price snapshot) is data: never transpiled, never a chain.
			fs.writeFileSync(path.join(dir, 'prices.json'), '{ "electron": "not a module" }\n');
			fs.writeFileSync(
				path.join(dir, 'entry.ts'),
				"import { f } from './lazy';\nimport { s } from './typeonly';\nimport { p } from './eager';\nimport prices from './prices.json';\nexport default [f, s, p, prices];\n"
			);
			const chains = await electronChains(path.join(dir, 'entry.ts'));
			expect(chains).toHaveLength(1);
			expect(chains[0]).toMatch(/eager\.ts -> electron$/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
