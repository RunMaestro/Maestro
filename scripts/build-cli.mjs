#!/usr/bin/env node
/**
 * Build script for the Maestro CLI using esbuild.
 *
 * Bundles the CLI into a lightweight entry (`dist/cli/maestro-cli.js`) plus
 * lazy sibling CJS chunks (`dist/cli/maestro-cli-*.cjs`):
 * - `maestro-cli-shared.cjs`: process-wide singletons (`logger`, `verbosity`,
 *   `harnessRulesDir`, `storage` caches, `maestro-client`, `store/io`, etc.),
 *   externalized from every domain chunk so singletons never split-brain.
 * - `maestro-cli-core.cjs`: fast everyday commands (`status`, `version`,
 *   `completions`, `list`, `open`, `settings`, `window`, `snooze`, `focus`,
 *   `doctor`, `lite`, `git`, `notify`).
 * - `maestro-cli-peer.cjs`: peer-aware commands (`dispatch`, `ask`, `queue`,
 *   `tab`, `interrupt`, `show agent`, `update-agent`, `remove-agent`) and the
 *   single shared copy of `peer-resolver` (`ws-client.ts`).
 * - `maestro-cli-extra.cjs`, `maestro-cli-cue.cjs`, `maestro-cli-host.cjs`,
 *   `maestro-cli-dataview.cjs`, `maestro-cli-pianola.cjs`, `maestro-cli-runners.cjs`:
 *   lazy domain chunks loaded only when a verb in that domain runs.
 */

import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const outfile = path.join(rootDir, 'dist/cli/maestro-cli.js');
const outDir = path.dirname(outfile);

export const CHUNK_NAMES = [
	'shared',
	'core',
	'peer',
	'extra',
	'cue',
	'crew',
	'host',
	'dataview',
	'pianola',
	'runners',
];

const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const cliVersion = pkgJson.version;
if (typeof cliVersion !== 'string' || cliVersion.length === 0) {
	throw new Error('Cannot build CLI: package.json is missing a valid "version" field');
}

function normalizeFsKey(filePath) {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export const SHARED_MODULES = new Map([
	[normalizeFsKey(path.join(rootDir, 'src/main/utils/logger.ts')), 'logger'],
	[normalizeFsKey(path.join(rootDir, 'src/cli/output/verbosity.ts')), 'verbosity'],
	[normalizeFsKey(path.join(rootDir, 'src/shared/harness-rules/handoff.ts')), 'harnessHandoff'],
	[normalizeFsKey(path.join(rootDir, 'src/cli/services/storage.ts')), 'storage'],
	[normalizeFsKey(path.join(rootDir, 'src/cli/services/maestro-client.ts')), 'maestroClient'],
	[
		normalizeFsKey(path.join(rootDir, 'src/shared/maestro-lib/client/not-running.ts')),
		'notRunning',
	],
	[
		normalizeFsKey(path.join(rootDir, 'src/shared/maestro-lib/client/caller-run-unavailable.ts')),
		'callerRunUnavailable',
	],
	[
		normalizeFsKey(path.join(rootDir, 'src/shared/maestro-lib/client/bridge-connection.ts')),
		'bridgeConnection',
	],
	[normalizeFsKey(path.join(rootDir, 'src/shared/maestro-lib/host.ts')), 'maestroLibHost'],
	[normalizeFsKey(path.join(rootDir, 'src/shared/maestro-lib/store/io.ts')), 'storeIo'],
	[normalizeFsKey(path.join(rootDir, 'src/shared/acp/capabilities.ts')), 'acpCapabilities'],
	[normalizeFsKey(path.join(rootDir, 'src/cli/output/formatter.ts')), 'formatter'],
	[normalizeFsKey(path.join(rootDir, 'src/cli/exit-codes.ts')), 'exitCodes'],
]);

const PEER_RESOLVER_KEY = normalizeFsKey(path.join(rootDir, 'src/cli/services/peer-resolver.ts'));

function matchNormalizedTarget(resolveDir, importer, specifier, matchFn) {
	if (!specifier.startsWith('.')) return null;
	const baseDir = resolveDir || path.dirname(importer);
	const base = path.resolve(baseDir, specifier);
	const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, path.join(base, 'index.ts')];
	for (const candidate of candidates) {
		const hit = matchFn(normalizeFsKey(candidate));
		if (hit) return hit;
	}
	return null;
}

/**
 * esbuild plugin to handle .md?raw imports (Vite-style raw imports)
 * Converts the file contents to a string export
 */
const rawMdPlugin = {
	name: 'raw-md',
	setup(build) {
		// Handle imports ending with .md?raw
		build.onResolve({ filter: /\.md\?raw$/ }, (args) => {
			// Remove the ?raw suffix and resolve the path
			const cleanPath = args.path.replace(/\?raw$/, '');
			const resolvedPath = path.resolve(path.dirname(args.importer), cleanPath);
			return { path: resolvedPath, namespace: 'raw-md' };
		});

		// Load the file contents as a string
		build.onLoad({ filter: /.*/, namespace: 'raw-md' }, async (args) => {
			const content = await fs.promises.readFile(args.path, 'utf8');
			return {
				contents: `export default ${JSON.stringify(content)};`,
				loader: 'js',
			};
		});
	},
};

/**
 * Redirects the entry's dynamic imports of `./commands/chunks/<name>` to the
 * sibling CJS chunks emitted beside `maestro-cli.js`, keeping startup
 * (`--version`, `--help`, `reference`) off the heavy command dependency graph.
 */
const lazyChunksExternalPlugin = {
	name: 'lazy-chunks-external',
	setup(build) {
		build.onResolve({ filter: /^(?:\.\/commands|\.\.)\/chunks\/([a-z-]+)$/ }, (args) => {
			const match = /^(?:\.\/commands|\.\.)\/chunks\/([a-z-]+)$/.exec(args.path);
			if (!match || !CHUNK_NAMES.includes(match[1])) return null;
			return {
				path: `./maestro-cli-${match[1]}.cjs`,
				external: true,
			};
		});
	},
};

/**
 * Redirects shared singleton/service modules inside domain chunks to the single
 * `maestro-cli-shared.cjs` runtime chunk (and optionally `peer-resolver` to
 * `maestro-cli-peer.cjs`) so process state never split-brains and heavy shared
 * clients are never duplicated across domain chunks.
 */
export function createDomainExternalPlugin({ externalizePeerResolver }) {
	return {
		name: 'cli-domain-externals',
		setup(build) {
			build.onResolve({ filter: /^\.\/maestro-cli-(shared|peer)\.cjs$/ }, (args) => ({
				path: args.path,
				external: true,
			}));

			build.onResolve({ filter: /^\./ }, (args) => {
				if (args.namespace === 'cli-shared-proxy' || args.namespace === 'cli-peer-proxy') {
					return null;
				}
				const sharedHit = matchNormalizedTarget(args.resolveDir, args.importer, args.path, (key) =>
					SHARED_MODULES.get(key)
				);
				if (sharedHit) {
					return { path: sharedHit, namespace: 'cli-shared-proxy' };
				}
				if (externalizePeerResolver) {
					const peerHit = matchNormalizedTarget(args.resolveDir, args.importer, args.path, (key) =>
						key === PEER_RESOLVER_KEY ? 'peer-resolver' : null
					);
					if (peerHit) {
						return { path: peerHit, namespace: 'cli-peer-proxy' };
					}
				}
				return null;
			});

			build.onLoad({ filter: /.*/, namespace: 'cli-shared-proxy' }, (args) => ({
				contents: `module.exports = require('./maestro-cli-shared.cjs').__sharedModules[${JSON.stringify(args.path)}];`,
				loader: 'js',
			}));

			build.onLoad({ filter: /.*/, namespace: 'cli-peer-proxy' }, () => ({
				contents: `module.exports = require('./maestro-cli-peer.cjs').__peerResolver;`,
				loader: 'js',
			}));
		},
	};
}

export async function buildCli(options = {}) {
	const targetOutDir = options.outDir ?? outDir;
	const targetOutfile = path.join(targetOutDir, 'maestro-cli.js');
	const esbuildApi = options.esbuild ?? esbuild;
	const log = options.silent ? () => {} : console.log;

	log('Building CLI with esbuild...');

	const sharedBuildOptions = {
		bundle: true,
		write: false,
		platform: 'node',
		target: 'node20',
		format: 'cjs',
		sourcemap: process.env.MAESTRO_CLI_SOURCEMAPS === '1',
		minify: true,
		keepNames: true,
		// fsevents is an optional native module (.node) pulled in transitively
		// by chokidar on macOS. esbuild can't bundle .node files, and chokidar
		// guards its require() in a try/catch, so mark it external.
		//
		// 'better-sqlite3' is a native addon, and its `bindings` resolver
		// locates the compiled `.node` file by walking up from ITS OWN package
		// directory, so it cannot be inlined. It is aliased below to
		// src/cli/better-sqlite3-shim.ts, which loads the real package at
		// runtime with Node's own require. See src/cli/utils/native-sqlite.ts.
		//
		// 'electron' resolves to src/cli/electron-shim.cjs (answers
		// app.getPath('userData') with Maestro's real data directory).
		//
		// '@sentry/electron/main' resolves to src/cli/sentry-shim.cjs: the CLI
		// runs under plain Node with electron-shim where Sentry never initializes,
		// eliminating ~925 KB of dead @sentry/* and @opentelemetry/* code.
		//
		// '@napi-rs/keyring' is a native addon (.node) that the standalone Cue
		// engine's import graph reaches lazily inside a try/catch and degrades to
		// null, so like fsevents it stays external.
		external: ['fsevents', '@napi-rs/keyring'],
		alias: {
			electron: path.join(rootDir, 'src/cli/electron-shim.cjs'),
			'better-sqlite3': path.join(rootDir, 'src/cli/better-sqlite3-shim.ts'),
			'@sentry/electron/main': path.join(rootDir, 'src/cli/sentry-shim.cjs'),
		},
		define: {
			__MAESTRO_CLI_VERSION__: JSON.stringify(cliVersion),
			'import.meta.url': JSON.stringify(pathToFileURL(targetOutfile).href),
			'import.meta.filename': JSON.stringify(targetOutfile),
			'import.meta.dirname': JSON.stringify(targetOutDir),
		},
	};

	const chunkJobs = CHUNK_NAMES.map((name) => {
		const chunkOutfile = path.join(targetOutDir, `maestro-cli-${name}.cjs`);
		const plugins =
			name === 'shared'
				? [rawMdPlugin]
				: [createDomainExternalPlugin({ externalizePeerResolver: name !== 'peer' }), rawMdPlugin];
		return {
			name,
			outfile: chunkOutfile,
			promise: esbuildApi.build({
				...sharedBuildOptions,
				entryPoints: [path.join(rootDir, `src/cli/commands/chunks/${name}.ts`)],
				outfile: chunkOutfile,
				plugins,
			}),
		};
	});

	// Build every target in memory first (`write: false`) so a failed rebuild
	// never deletes or corrupts previously working chunks in `dist/cli/`.
	const [entryResult, ...chunkResults] = await Promise.all([
		esbuildApi.build({
			...sharedBuildOptions,
			// Note: shebang is already in src/cli/index.ts, no banner needed
			entryPoints: [path.join(rootDir, 'src/cli/index.ts')],
			outfile: targetOutfile,
			plugins: [lazyChunksExternalPlugin, rawMdPlugin],
		}),
		...chunkJobs.map((job) => job.promise),
	]);

	fs.mkdirSync(targetOutDir, { recursive: true });

	const writtenPaths = new Set();
	for (const result of [entryResult, ...chunkResults]) {
		for (const file of result.outputFiles ?? []) {
			fs.mkdirSync(path.dirname(file.path), { recursive: true });
			fs.writeFileSync(file.path, file.contents);
			writtenPaths.add(normalizeFsKey(file.path));
		}
	}

	// Make the output executable
	fs.chmodSync(targetOutfile, 0o755);

	// The Pianola validation runner is a Python script the CLI launches by path;
	// ship it beside the bundle so a packaged install resolves it without the
	// repository checkout (the CLI looks here first, then at the repo root).
	const runnerSrc = path.join(rootDir, 'scripts/pianola-sandbox/sandbox_runner.py');
	const runnerDest = path.join(targetOutDir, 'scripts/pianola-sandbox/sandbox_runner.py');
	fs.mkdirSync(path.dirname(runnerDest), { recursive: true });
	fs.copyFileSync(runnerSrc, runnerDest);

	// Only after every build succeeded and all new outputs are on disk, remove
	// obsolete `maestro-cli-*.cjs` files not in the new set (such as the legacy
	// monolithic `maestro-cli-commands.cjs`).
	for (const entry of fs.readdirSync(targetOutDir, { withFileTypes: true })) {
		if (entry.isFile() && /^maestro-cli-.+\.cjs(?:\.map)?$/.test(entry.name)) {
			const fullPath = path.join(targetOutDir, entry.name);
			if (!writtenPaths.has(normalizeFsKey(fullPath))) {
				fs.rmSync(fullPath, { force: true });
			}
		}
	}

	const entryStats = fs.statSync(targetOutfile);
	log(`✓ Built ${targetOutfile} (${(entryStats.size / 1024).toFixed(1)} KB)`);
	let totalChunkBytes = 0;
	for (const job of chunkJobs) {
		const stats = fs.statSync(job.outfile);
		totalChunkBytes += stats.size;
		log(`✓ Built ${job.outfile} (${(stats.size / 1024).toFixed(1)} KB)`);
	}
	log(`  Total CLI chunks: ${chunkJobs.length} files (${(totalChunkBytes / 1024).toFixed(1)} KB)`);

	return {
		outDir: targetOutDir,
		outfile: targetOutfile,
		chunkOutfiles: chunkJobs.map((job) => job.outfile),
	};
}

const isMainModule =
	Boolean(process.argv[1]) &&
	normalizeFsKey(process.argv[1]) === normalizeFsKey(fileURLToPath(import.meta.url));

if (isMainModule) {
	buildCli().catch((error) => {
		console.error('Build failed:', error);
		process.exit(1);
	});
}
