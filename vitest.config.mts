import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import os from 'os';
import path from 'path';
import { rendererJsdomTs } from './vitest.node-renderer.mts';

// Directories and heavy POSIX qualification suites excluded from the default unit-test
// run (on Ubuntu they run in `test:integration:grok` inside the `integration` CI job;
// on Windows they stay in unit shards so Windows-only cleanup assertions still run in CI).
const sharedExclude = [
	'node_modules',
	'dist',
	'release',
	'src/__tests__/integration/**',
	'src/__tests__/e2e/**',
	'src/__tests__/performance/**',
	...(process.platform === 'win32'
		? []
		: [
				'src/__tests__/scripts/grok-qualification-harness.test.ts',
				'src/__tests__/scripts/grok-qualification-spend.test.ts',
			]),
];

// Renderer/web .ts test globs. By default these run in the fast `node-renderer`
// project (Node environment, worker_threads, lightweight `window.maestro` shim)
// with zero jsdom startup cost. Only the opt-out list in `vitest.node-renderer.mts`
// (`rendererJsdomTs`) and all `.tsx` suites pay for jsdom.
const rendererTestTs = [
	'src/__tests__/renderer/**/*.{test,spec}.ts',
	'src/__tests__/web/**/*.{test,spec}.ts',
	'src/renderer/**/*.{test,spec}.ts',
	'src/__tests__/web-desktop/**/*.{test,spec}.ts',
];

// Variables that tell git WHERE the repository is. Git exports them to hooks and
// to `rebase --exec`, so a suite launched from either inherits them, and a test
// that runs `git init` / `git commit` in a temp directory then operates on the
// host repository instead (see the note in .husky/pre-push for what that cost).
// Dropped here, in the main process before any worker is forked, so no launch
// path can hand them to a test. Mirrors `git rev-parse --local-env-vars`.
const GIT_REPOSITORY_ENV_VARS = [
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_COMMON_DIR',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_NAMESPACE',
	'GIT_PREFIX',
	'GIT_CONFIG',
	'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT',
	'GIT_GRAFT_FILE',
	'GIT_SHALLOW_FILE',
	'GIT_IMPLICIT_WORK_TREE',
	'GIT_REPLACE_REF_BASE',
	'GIT_NO_REPLACE_OBJECTS',
	'GIT_INTERNAL_SUPER_PREFIX',
];
// Variables a host Maestro hands the agent it spawned. A suite run from inside
// that agent's shell (a pre-push hook, an agent running the tests) inherits
// them, and code under test that reads them then behaves as if it were the
// host's spawn: `MAESTRO_CLAUDE_BIN` made a turn look like it ran under
// maestro-p and broke run-agent-turn's API-fallback case. The caller identity
// (`MAESTRO_CALLER_*`) made `ask` attach the agent's own caller fields and broke
// peer-targets' "no local caller fields" case; `MAESTRO_USER_DATA` would point a
// suite at the user's live data directory.
const HOST_AGENT_ENV_VARS = [
	'MAESTRO_CLAUDE_BIN',
	'MAESTRO_CALLER_AGENT_ID',
	'MAESTRO_CALLER_TAB_ID',
	'MAESTRO_CALLER_AUTORUN_ID',
	'MAESTRO_CALLER_RUN_PROOF_FILE',
	'MAESTRO_CONSULT_CHAIN',
	'MAESTRO_CONSULT_DEPTH',
	'MAESTRO_QUERY_SOURCE',
	'MAESTRO_USER_DATA',
];
for (const name of [...GIT_REPOSITORY_ENV_VARS, ...HOST_AGENT_ENV_VARS]) {
	delete process.env[name];
}

// Knobs maestro-p exports to the claude it drives, so they reach any shell an
// agent on a TUI turn runs - including a pre-push hook. Spawn builders copy
// process.env into the env they build, so an inherited value makes every
// "does not opt in" assertion fail on a machine where nothing is wrong.
const MAESTRO_P_ENV_VARS = ['MAESTRO_P_ACCEPT_WORKSPACE_TRUST'];
for (const name of MAESTRO_P_ENV_VARS) {
	delete process.env[name];
}

// On CI (4-vCPU runners) keep 4 workers; locally scale with available CPU cores
// (capped at 10 on Windows and 12 on macOS/Linux so forked workers do not trigger
// worker-start timeouts under antivirus scanning or saturate Vite's transform server).
// Override via VITEST_MAX_WORKERS.
const envWorkers = Number(process.env.VITEST_MAX_WORKERS);
const localWorkerCap = process.platform === 'win32' ? 10 : 12;
const maxWorkers =
	Number.isFinite(envWorkers) && envWorkers > 0
		? envWorkers
		: process.env.CI
			? 4
			: Math.max(4, Math.min(localWorkerCap, Math.floor(os.cpus().length / 2)));

export default defineConfig({
	test: {
		globals: true,
		// forks (not threads): suites mutate process.platform / process.env (shared
		// under threads), and native addons loaded from multiple worker threads in
		// one process can segfault the whole run.
		pool: 'forks',
		maxWorkers,
		testTimeout: 10000,
		hookTimeout: 10000,
		teardownTimeout: 5000,
		// Split across dedicated projects so backend and pure-logic renderer suites
		// skip the expensive jsdom environment and React plugin transform; only
		// DOM-dependent suites pay for jsdom.
		projects: [
			{
				extends: true,
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				plugins: [react() as any],
				test: {
					name: 'jsdom',
					environment: 'jsdom',
					setupFiles: ['./src/__tests__/setup.ts', './src/__tests__/setup-folder-trust.ts'],
					// NOTE: stays on the forks pool. threads is ~19% faster here but
					// intermittently SEGFAULTS the run (native addons loaded from
					// multiple worker threads in one process are not context-aware) and
					// some DOM suites mutate process.env.
					include: [
						'src/**/*.{test,spec}.tsx',
						'src/__tests__/main/stats/integration.test.ts',
						...rendererJsdomTs,
					],
					exclude: sharedExclude,
				},
			},
			{
				extends: true,
				test: {
					name: 'node',
					environment: 'node',
					setupFiles: ['./src/__tests__/setup-node.ts', './src/__tests__/setup-folder-trust.ts'],
					// include matches .ts only, so .tsx files can never land here.
					include: ['src/**/*.{test,spec}.ts'],
					exclude: [
						...sharedExclude,
						...rendererTestTs,
						'src/__tests__/main/stats/integration.test.ts',
					],
				},
			},
			{
				extends: true,
				test: {
					name: 'node-renderer',
					// DOM-free renderer .test.ts suites default here (zero jsdom boot,
					// faster worker_threads transform/import). Files needing DOM or
					// process.env mutation opt out via `rendererJsdomTs`.
					pool: 'threads',
					environment: 'node',
					setupFiles: [
						'./src/__tests__/setup-node-renderer.ts',
						'./src/__tests__/setup-folder-trust.ts',
					],
					include: rendererTestTs,
					exclude: [...sharedExclude, ...rendererJsdomTs],
				},
			},
		],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'text-summary', 'json', 'html'],
			reportsDirectory: './coverage',
			include: ['src/**/*.{ts,tsx}'],
			exclude: [
				'node_modules',
				'dist',
				'src/__tests__/**',
				'**/*.d.ts',
				'src/main/preload.ts', // Electron preload script
			],
		},
	},
	resolve: {
		alias: {
			'@': path.resolve(import.meta.dirname, './src'),
		},
	},
});
