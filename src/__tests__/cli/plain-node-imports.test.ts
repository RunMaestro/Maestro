/**
 * Ratchet: `maestro-cli` loads under plain Node.
 *
 * A headless server runs the CLI as `node maestro-cli.js`, not under the
 * Electron binary, and `better-sqlite3` in `node_modules` is rebuilt for
 * Electron's ABI (`postinstall` runs `electron-rebuild`). Under plain Node it
 * cannot load. The bundle keeps it external, so it is only `require`d when the
 * module importing it is evaluated - and esbuild evaluates every STATIC import
 * eagerly at startup. One static path from the entry point to a module that
 * imports `better-sqlite3` would make EVERY verb, including `send` and
 * `run-doc`, die before parsing its arguments.
 *
 * Code that genuinely needs SQLite (the standalone Cue engine's `cue.db`, the
 * stats database) must therefore stay behind a dynamic `import()`. This walks
 * the static graph the way esbuild does and fails on the first reachable
 * importer.
 */

import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import * as esbuild from 'esbuild';
import { formatChain, staticGraph, staticSpecifiers } from '../helpers/staticImportGraph';

const SRC = path.join(__dirname, '../..');
const ENTRY = path.join(SRC, 'cli/index.ts');
const LAZY_RUNTIME = path.join(SRC, 'cli/commands/lazy-runtime.ts');
// `electron` is aliased to the CLI's shim at build time (scripts/build-cli.mjs).
const SHIM = path.join(SRC, 'cli/electron-shim.cjs');
const cliGraph = (entry: string) =>
	staticGraph(entry, (specifier) => (specifier === 'electron' ? SHIM : null));

describe('maestro-cli under plain Node', () => {
	const entryGraph = cliGraph(ENTRY);
	const runtimeGraph = cliGraph(LAZY_RUNTIME);

	it('keeps the CLI entry static graph lightweight (lazy-loads command runtime)', () => {
		const rel = [...entryGraph.keys()].map((f) => path.relative(SRC, f).split(path.sep).join('/'));
		expect(rel).not.toContain('cli/services/agent-spawner.ts');
		expect(rel).not.toContain('cli/services/data-dir-option.ts');
		expect(rel).not.toContain('main/utils/logger.ts');
		// Budget, not a hard list: the 56th module is shared/throughputRate.ts, a
		// leaf whose only value import (agentConstants) is already in the graph.
		// `entry-meta` reaches it through the gauge's flag choices. On top of those, help
		// needs its examples and verb metadata before any command loads, which is six more:
		// command-examples, commands/reference, commands/system-one-verbs, exit-status,
		// services/stdin and shared/logSources.
		expect(entryGraph.size).toBeLessThanOrEqual(62);
	});

	it('walks a real command runtime graph (guards against a walker that silently finds nothing)', () => {
		const rel = [...runtimeGraph.keys()].map((f) =>
			path.relative(SRC, f).split(path.sep).join('/')
		);
		expect(rel).toContain('cli/services/agent-spawner.ts');
		expect(rel).toContain('cli/services/storage.ts');
		expect(runtimeGraph.size).toBeGreaterThan(100);
	});

	it('detects a static importer when one is reachable (positive control)', () => {
		const fromCueDb = cliGraph(path.join(SRC, 'main/cue/cue-db.ts'));
		const hit = [...fromCueDb.keys()].some((file) =>
			staticSpecifiers(fs.readFileSync(file, 'utf-8')).includes('better-sqlite3')
		);
		expect(hit).toBe(true);
	});

	it('never reaches better-sqlite3 through a static import in entry, lazy runtime, or any domain chunk', () => {
		const chunkNames = [
			'shared',
			'core',
			'peer',
			'extra',
			'cue',
			'host',
			'dataview',
			'pianola',
			'runners',
			'models',
		];
		const chunkGraphs = chunkNames.map((name) =>
			cliGraph(path.join(SRC, `cli/commands/chunks/${name}.ts`))
		);
		for (const graph of [entryGraph, runtimeGraph, ...chunkGraphs]) {
			const offenders = [...graph.entries()]
				.filter(([file]) =>
					staticSpecifiers(fs.readFileSync(file, 'utf-8')).includes('better-sqlite3')
				)
				.map(([, chain]) => formatChain(chain, SRC));
			expect(offenders, 'move the SQLite consumer behind a dynamic import()').toEqual([]);
		}
	});

	it('loads media settings validation without pulling in the Dictation runtime', () => {
		expect(runtimeGraph.has(path.join(SRC, 'main/plugins/plugin-media-tools.ts'))).toBe(true);
		for (const graph of [entryGraph, runtimeGraph]) {
			expect(graph.has(path.join(SRC, 'main/local-models/dictation.ts'))).toBe(false);
		}
	});

	it('keeps list-agents and the core domain chunk off heavy optional graphs', () => {
		const listAgentsGraph = cliGraph(path.join(SRC, 'cli/commands/list-agents.ts'));
		const listAgentsRel = [...listAgentsGraph.keys()].map((f) =>
			path.relative(SRC, f).split(path.sep).join('/')
		);
		expect(listAgentsRel).not.toContain('cli/services/peer-resolver.ts');

		const coreGraph = cliGraph(path.join(SRC, 'cli/commands/chunks/core.ts'));
		const coreRel = [...coreGraph.keys()].map((f) =>
			path.relative(SRC, f).split(path.sep).join('/')
		);
		expect(coreRel).not.toContain('cli/services/peer-resolver.ts');
		expect(coreRel).not.toContain('cli/services/agent-spawner.ts');
		expect(coreRel.some((f) => f.startsWith('main/cue/'))).toBe(false);
		expect(coreRel.some((f) => f.startsWith('shared/dataview/'))).toBe(false);
		expect(coreRel.some((f) => f.startsWith('shared/pianola/'))).toBe(false);
	});
});

interface BuildCliModule {
	buildCli: (options?: {
		outDir?: string;
		silent?: boolean;
		esbuild?: { build: typeof esbuild.build };
	}) => Promise<{ outDir: string; outfile: string; chunkOutfiles: string[] }>;
	createDomainExternalPlugin: (options: { externalizePeerResolver: boolean }) => esbuild.Plugin;
}

describe('CLI chunk shared constructor identity and safe rebuilds', () => {
	const ROOT = path.resolve(SRC, '..');
	const BUILD_SCRIPT_URL = pathToFileURL(path.join(ROOT, 'scripts/build-cli.mjs')).href;
	let buildMod: BuildCliModule;
	let tmpDir: string;

	beforeAll(async () => {
		buildMod = (await import(BUILD_SCRIPT_URL)) as BuildCliModule;
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cli-chunks-'));
		await buildMod.buildCli({ outDir: tmpDir, silent: true });
	}, 60_000);

	afterAll(() => {
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('shares exact MaestroNotRunningError and bridge error constructor identity across shared, core, and cue chunks', async () => {
		const req = createRequire(import.meta.url);
		const sharedPath = path.join(tmpDir, 'maestro-cli-shared.cjs');
		const corePath = path.join(tmpDir, 'maestro-cli-core.cjs');
		const cuePath = path.join(tmpDir, 'maestro-cli-cue.cjs');

		const sharedChunk = req(sharedPath) as {
			__sharedModules: {
				maestroClient: {
					MaestroNotRunningError: new (reason: string) => Error;
					MaestroClient: unknown;
					CommandTimeoutError: unknown;
					UnsupportedCommandError: unknown;
				};
				notRunning: {
					MaestroNotRunningError: new (reason: string) => Error;
				};
				bridgeConnection: {
					BridgeConnection: unknown;
					CommandTimeoutError: unknown;
					UnsupportedCommandError: unknown;
					ConnectionClosedError: new (opts: { closedByCaller: boolean }) => Error;
				};
			};
		};

		// Within shared chunk, direct not-running/bridge-connection exports and the
		// maestro-client facade expose the exact same constructors.
		expect(sharedChunk.__sharedModules.notRunning.MaestroNotRunningError).toBe(
			sharedChunk.__sharedModules.maestroClient.MaestroNotRunningError
		);
		expect(sharedChunk.__sharedModules.bridgeConnection.BridgeConnection).toBe(
			sharedChunk.__sharedModules.maestroClient.MaestroClient
		);
		expect(sharedChunk.__sharedModules.bridgeConnection.CommandTimeoutError).toBe(
			sharedChunk.__sharedModules.maestroClient.CommandTimeoutError
		);
		expect(sharedChunk.__sharedModules.bridgeConnection.UnsupportedCommandError).toBe(
			sharedChunk.__sharedModules.maestroClient.UnsupportedCommandError
		);

		// Neither core nor cue bundles its own copy of not-running or bridge-connection.
		const coreSource = fs.readFileSync(corePath, 'utf-8');
		const cueSource = fs.readFileSync(cuePath, 'utf-8');
		expect(coreSource).toContain('maestro-cli-shared.cjs');
		expect(cueSource).toContain('maestro-cli-shared.cjs');
		expect(coreSource).not.toContain('Maestro desktop app is not running or not reachable');
		expect(cueSource).not.toContain('Maestro desktop app is not running or not reachable');
		expect(cueSource).not.toContain('Client disconnected');

		// Bundle domain-style probes mirroring core (maestro-not-running + maestro-client)
		// and cue (maestro-not-running + bridge-connection) with the exact domain plugin
		// and verify runtime constructor identity and instanceof checks against shared.
		const plugin = buildMod.createDomainExternalPlugin({ externalizePeerResolver: true });
		const buildProbe = async (name: string, contents: string) => {
			const probeOut = path.join(tmpDir, `probe-${name}.cjs`);
			await esbuild.build({
				bundle: true,
				platform: 'node',
				target: 'node20',
				format: 'cjs',
				outfile: probeOut,
				plugins: [plugin],
				stdin: {
					contents,
					resolveDir: path.join(SRC, 'cli/commands'),
					loader: 'ts',
				},
			});
			return req(probeOut) as {
				fromNotRunning: new (reason: string) => Error;
				fromClient?: new (reason: string) => Error;
				ConnectionClosedError?: new (opts: { closedByCaller: boolean }) => Error;
			};
		};

		const coreProbe = await buildProbe(
			'core',
			`
			export { MaestroNotRunningError as fromNotRunning } from '../services/maestro-not-running';
			export { MaestroNotRunningError as fromClient } from '../services/maestro-client';
			`
		);
		const cueProbe = await buildProbe(
			'cue',
			`
			export { MaestroNotRunningError as fromNotRunning } from '../services/maestro-not-running';
			export { ConnectionClosedError } from '../../shared/maestro-lib/client/bridge-connection';
			`
		);

		const SharedNotRunning = sharedChunk.__sharedModules.maestroClient.MaestroNotRunningError;
		expect(coreProbe.fromNotRunning).toBe(SharedNotRunning);
		expect(coreProbe.fromClient).toBe(SharedNotRunning);
		expect(cueProbe.fromNotRunning).toBe(SharedNotRunning);
		expect(cueProbe.ConnectionClosedError).toBe(
			sharedChunk.__sharedModules.bridgeConnection.ConnectionClosedError
		);

		const errFromShared = new SharedNotRunning('connect-failed');
		expect(errFromShared instanceof coreProbe.fromNotRunning).toBe(true);
		expect(errFromShared instanceof cueProbe.fromNotRunning).toBe(true);
	});

	it('preserves existing chunks on a failed rebuild and removes obsolete chunks only after success', async () => {
		const staleChunk = path.join(tmpDir, 'maestro-cli-obsolete.cjs');
		fs.writeFileSync(staleChunk, '// obsolete chunk from older build');
		const coreBefore = fs.readFileSync(path.join(tmpDir, 'maestro-cli-core.cjs'), 'utf-8');

		await expect(
			buildMod.buildCli({
				outDir: tmpDir,
				silent: true,
				esbuild: {
					build: () => Promise.reject(new Error('synthetic esbuild failure')),
				},
			})
		).rejects.toThrow('synthetic esbuild failure');

		// Previously working chunks and even the stale chunk remain untouched after failure.
		expect(fs.existsSync(path.join(tmpDir, 'maestro-cli.js'))).toBe(true);
		expect(fs.existsSync(path.join(tmpDir, 'maestro-cli-shared.cjs'))).toBe(true);
		expect(fs.readFileSync(path.join(tmpDir, 'maestro-cli-core.cjs'), 'utf-8')).toBe(coreBefore);
		expect(fs.existsSync(staleChunk)).toBe(true);

		// A subsequent successful build writes new outputs and deletes obsolete chunks.
		await buildMod.buildCli({ outDir: tmpDir, silent: true });
		expect(fs.existsSync(staleChunk)).toBe(false);
		expect(fs.existsSync(path.join(tmpDir, 'maestro-cli-core.cjs'))).toBe(true);
		expect(fs.existsSync(path.join(tmpDir, 'maestro-cli-cue.cjs'))).toBe(true);
	}, 60_000);
});
