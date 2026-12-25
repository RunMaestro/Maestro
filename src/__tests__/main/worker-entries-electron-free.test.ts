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
import { transformSync } from 'esbuild';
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

/** The worker graphs overlap, so each file is transpiled once for the whole suite. */
const requiresByFile = new Map<string, string[]>();

/**
 * Module specifiers a file requires at load time, as the CommonJS build emits it.
 * esbuild, not `ts.transpileModule`: that one builds a whole program per file,
 * which took 7 to 10 s for the largest graph on Windows CI.
 */
function loadTimeRequires(file: string): string[] {
	const known = requiresByFile.get(file);
	if (known) return known;
	const { code } = transformSync(fs.readFileSync(file, 'utf8'), {
		sourcefile: file,
		loader: file.endsWith('x') ? 'tsx' : 'ts',
		format: 'cjs',
		target: 'es2020',
		// Emit `import()` as a `require`, as tsc does, so one at the top level counts.
		supported: { 'dynamic-import': false },
	});
	// A load-time require sits in a statement at column 0; a lazy one is
	// indented inside a function body.
	const requires = [...code.matchAll(/^\S.*?\brequire\("([^"]+)"\)/gm)].map((match) => match[1]);
	requiresByFile.set(file, requires);
	return requires;
}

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

/**
 * Each import chain from `entry` that ends in an Electron-bound package.
 * `entry` is relative to `src/`, or absolute. `path.resolve` keeps an absolute
 * entry as given: `path.join` would glue a temp dir on another drive (C: vs
 * the D: checkout on Windows CI) under `src/`.
 */
function electronChains(entry: string): string[] {
	const chains: string[] = [];
	const seen = new Set<string>();
	const visit = (file: string, chain: string[]) => {
		if (seen.has(file)) return;
		seen.add(file);
		const here = [...chain, path.relative(SRC, file)];
		for (const specifier of loadTimeRequires(file)) {
			if (ELECTRON_BOUND.test(specifier)) {
				chains.push([...here, specifier].join(' -> '));
			} else if (specifier.startsWith('.')) {
				const resolved = resolveRelative(file, specifier);
				if (resolved) visit(resolved, here);
			}
		}
	};
	visit(path.resolve(SRC, entry), []);
	return chains;
}

describe('worker thread entries never load electron', () => {
	it.each(WORKER_ENTRIES)('%s', (entry) => {
		expect(fs.existsSync(path.join(SRC, entry))).toBe(true);
		expect(electronChains(entry)).toEqual([]);
	});

	it('flags a load-time electron import but not a lazy one', () => {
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
			const chains = electronChains(path.join(dir, 'entry.ts'));
			expect(chains).toHaveLength(1);
			expect(chains[0]).toMatch(/eager\.ts -> electron$/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
