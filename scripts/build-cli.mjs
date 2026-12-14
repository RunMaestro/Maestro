#!/usr/bin/env node
/**
 * Build script for the Maestro CLI using esbuild.
 *
 * Bundles the CLI into a single JavaScript file that can be run with Node.js.
 * Users of this CLI already have Node.js installed (required for Claude Code),
 * so we don't need standalone binaries.
 */

import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const outfile = path.join(rootDir, 'dist/cli/maestro-cli.js');
const commandsChunkFilename = 'maestro-cli-commands.cjs';
const commandsChunkOutfile = path.join(path.dirname(outfile), commandsChunkFilename);

const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const cliVersion = pkgJson.version;
if (typeof cliVersion !== 'string' || cliVersion.length === 0) {
	throw new Error('Cannot build CLI: package.json is missing a valid "version" field');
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
 * Redirects the entry's dynamic import of `./commands/lazy-runtime` to the
 * sibling CJS chunk emitted beside `maestro-cli.js`, keeping startup
 * (`--version`, `--help`, `reference`) off the heavy command dependency graph.
 */
const lazyRuntimeExternalPlugin = {
	name: 'lazy-runtime-external',
	setup(build) {
		build.onResolve({ filter: /^\.\/commands\/lazy-runtime$/ }, () => ({
			path: `./${commandsChunkFilename}`,
			external: true,
		}));
	},
};

async function build() {
	console.log('Building CLI with esbuild...');

	const sharedBuildOptions = {
		bundle: true,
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
		// 'electron' and 'electron-store' are external for a different reason:
		// the `electron` npm package's own index.js resolves its binary path
		// relative to ITS OWN file location (a `path.txt` sibling under
		// node_modules/electron/), and esbuild inlining it breaks that
		// resolution - bundled, it throws "Electron failed to install
		// correctly" the moment anything requires it, even though
		// `require('electron')` under plain Node works fine unbundled (it
		// resolves to the binary path string, not the Electron API surface).
		// `standalone Cue engine` (`cue engine start`) is the first CLI
		// command whose import graph reaches an electron-store-backed module
		// (`claude-usage-startup.ts`, via `resolveClaudeSpawnMode.ts`), so
		// this was a latent bug no prior command tripped.
		//
		// 'better-sqlite3' is a native addon, and its `bindings` resolver
		// locates the compiled `.node` file by walking up from ITS OWN package
		// directory, so it cannot be inlined. It is aliased below to
		// src/cli/better-sqlite3-shim.ts, which loads the real package at
		// runtime with Node's own require: the installed app's Electron-built
		// copy (`app.asar.unpacked`, already shipped via `asarUnpack`) when
		// `maestro-cli` runs on Maestro's runtime, ordinary resolution
		// otherwise, and a clear error instead of a dlopen stack when no copy
		// fits this runtime. See src/cli/utils/native-sqlite.ts.
		//
		// Superseded for 'electron' / 'electron-store' by the alias below: both
		// are now bundled, and 'electron' resolves to a shim that answers
		// app.getPath('userData') with Maestro's real data directory. See
		// src/cli/electron-shim.cjs for why (the standalone Cue engine could
		// not start on a host without Electron installed).
		//
		// '@napi-rs/keyring' is a native addon (.node) that the standalone Cue
		// engine's import graph now reaches. src/main/utils/keyring.ts requires
		// it lazily inside a try/catch and degrades to null, so like fsevents it
		// stays external and resolves at runtime when installed.
		external: ['fsevents', '@napi-rs/keyring'],
		alias: {
			electron: path.join(rootDir, 'src/cli/electron-shim.cjs'),
			'better-sqlite3': path.join(rootDir, 'src/cli/better-sqlite3-shim.ts'),
		},
		define: {
			__MAESTRO_CLI_VERSION__: JSON.stringify(cliVersion),
			'import.meta.url': JSON.stringify(pathToFileURL(outfile).href),
			'import.meta.filename': JSON.stringify(outfile),
			'import.meta.dirname': JSON.stringify(path.dirname(outfile)),
		},
	};

	try {
		await Promise.all([
			esbuild.build({
				...sharedBuildOptions,
				// Note: shebang is already in src/cli/index.ts, no banner needed
				entryPoints: [path.join(rootDir, 'src/cli/index.ts')],
				outfile,
				plugins: [lazyRuntimeExternalPlugin, rawMdPlugin],
			}),
			esbuild.build({
				...sharedBuildOptions,
				entryPoints: [path.join(rootDir, 'src/cli/commands/lazy-runtime.ts')],
				outfile: commandsChunkOutfile,
				plugins: [rawMdPlugin],
			}),
		]);

		// Make the output executable
		fs.chmodSync(outfile, 0o755);

		// The Pianola validation runner is a Python script the CLI launches by path;
		// ship it beside the bundle so a packaged install resolves it without the
		// repository checkout (the CLI looks here first, then at the repo root).
		const runnerSrc = path.join(rootDir, 'scripts/pianola-sandbox/sandbox_runner.py');
		const runnerDest = path.join(
			path.dirname(outfile),
			'scripts/pianola-sandbox/sandbox_runner.py'
		);
		fs.mkdirSync(path.dirname(runnerDest), { recursive: true });
		fs.copyFileSync(runnerSrc, runnerDest);

		const entryStats = fs.statSync(outfile);
		const chunkStats = fs.statSync(commandsChunkOutfile);
		const entrySizeKB = (entryStats.size / 1024).toFixed(1);
		const chunkSizeKB = (chunkStats.size / 1024).toFixed(1);
		console.log(`✓ Built ${outfile} (${entrySizeKB} KB)`);
		console.log(`✓ Built ${commandsChunkOutfile} (${chunkSizeKB} KB)`);
	} catch (error) {
		console.error('Build failed:', error);
		process.exit(1);
	}
}

build();
