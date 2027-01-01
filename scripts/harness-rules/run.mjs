#!/usr/bin/env node
// Harness Rules publisher: keygen, build, sign, verify, publish, refresh, cycle.
// Bundles scripts/harness-rules/cli.ts with esbuild so every check is the app's
// own code (src/shared/harness-rules/). Contract: docs/agent-guides/HARNESS-RULES.md.
//
//   node scripts/harness-rules/run.mjs <command> [options]    (no command: usage)
import { build } from 'esbuild';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = await realpath(path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const directory = path.join(repoRoot, '.maestro', 'scratch', 'harness-rules');
await mkdir(directory, { recursive: true, mode: 0o700 });
const bundle = path.join(directory, 'cli.mjs');
await build({
	entryPoints: [path.join(repoRoot, 'scripts/harness-rules/cli.ts')],
	outfile: bundle,
	bundle: true,
	platform: 'node',
	target: 'node22',
	format: 'esm',
	packages: 'external',
	alias: { electron: path.join(repoRoot, 'scripts/harness-rules/electron-stand-in.ts') },
	logLevel: 'error',
});
const { main } = await import(pathToFileURL(bundle).href);
process.exitCode = await main(repoRoot, process.argv.slice(2));
