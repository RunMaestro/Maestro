/**
 * Bundle and run one A Cappella harness: `scripts/acappella-<name>.ts`.
 *
 * The harnesses import main-process modules (the router, the prompt manager, the
 * providers), so each is bundled before it can run outside Electron. The only
 * thing standing in the way is `electron` itself, which some of those modules
 * import for `app.getPath()`; it is stubbed with the three answers they need.
 *
 * The output lands two directories below the repo root on purpose:
 * `prompt-manager.ts` resolves the bundled prompts as
 * `__dirname/../../src/prompts`, so that depth is what makes a harness read the
 * real `src/prompts/acappella-router.md` rather than the built-in fallback.
 */

import { spawn } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptsDir, '..');

/** Enough of `electron` for the bundled modules to resolve paths. */
function electronStub(userData) {
	return {
		name: 'electron-stub',
		setup(build) {
			build.onResolve({ filter: /^electron$/ }, () => ({
				path: 'electron',
				namespace: 'electron-stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
				contents: `
					exports.app = {
						isPackaged: false,
						getAppPath: () => ${JSON.stringify(rootDir)},
						getPath: () => ${JSON.stringify(userData)},
						getVersion: () => '0.0.0-harness',
						on: () => {},
						whenReady: () => Promise.resolve(),
					};
					exports.ipcMain = { on: () => {}, handle: () => {} };
					exports.BrowserWindow = { getAllWindows: () => [] };
				`,
				loader: 'js',
			}));
		},
	};
}

/** @param {string} name The harness, as in `acappella-<name>.ts`. */
export async function runHarness(name) {
	const outfile = path.join(rootDir, 'dist', 'acappella-eval', `${name}.cjs`);
	const userData = path.join(os.tmpdir(), `acappella-${name}`);

	await esbuild.build({
		entryPoints: [path.join(scriptsDir, `acappella-${name}.ts`)],
		bundle: true,
		platform: 'node',
		target: 'node20',
		format: 'cjs',
		outfile,
		sourcemap: 'inline',
		// Native modules the main process pulls in transitively. The harnesses never
		// reach them; node-llama-cpp is loaded dynamically by the local Brain, which
		// reports its own absence.
		external: [
			'fsevents',
			'node-pty',
			'node-llama-cpp',
			'@node-llama-cpp/*',
			'better-sqlite3',
			// Ships a .node binding esbuild cannot inline. Required at runtime instead,
			// which is harmless: a harness injects its own credential reader.
			'@napi-rs/keyring',
		],
		plugins: [electronStub(userData)],
		logLevel: 'warning',
	});

	fs.mkdirSync(userData, { recursive: true });

	const child = spawn(process.execPath, [outfile, ...process.argv.slice(2)], { stdio: 'inherit' });
	child.on('exit', (code) => process.exit(code ?? 1));
}
