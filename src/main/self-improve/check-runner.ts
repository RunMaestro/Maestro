/**
 * Zero-config objective workspace check detector and runner for Maestro's
 * inner verify-and-refine loop.
 *
 * Automatically detects fast, non-interactive checks (typecheck, lint, test,
 * cargo check, go test, pytest) and runs them ONLY when the workspace actually
 * has code modifications, with strict per-check timeouts so turns never hang.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { ObjectiveCheckResult } from '../../shared/selfImprove';
import { getExpandedEnv } from '../agents/path-prober';

const execFileAsync = promisify(execFile);

const CHECK_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_SNIPPET_CHARS = 1800;
const WATCH_FLAG_RE = /(?:^|\s)(--watch\b|-w\b|watch\b|dev\b|start\b|serve\b)/i;

export interface DetectedCheckCommand {
	name: string;
	command: string;
	bin: string;
	args: string[];
	/** Optional subdirectory in which to execute the check (e.g. `<cwd>/preview`). */
	cwd?: string;
}

const NESTED_CHECK_SUBDIRS = [
	'preview',
	'web',
	'frontend',
	'client',
	'app',
	'ui',
	'site',
	'backend',
	'server',
	'api',
] as const;

const CONFIG_FILES_FOR_LINKED_DIRS = [
	'vite.config.ts',
	'vite.config.mts',
	'vite.config.js',
	'vite.config.mjs',
	'tsconfig.json',
] as const;

const PROJECT_MANIFEST_FILES = [
	'package.json',
	'Cargo.toml',
	'go.mod',
	'pytest.ini',
	'pyproject.toml',
] as const;

const MAX_LINKED_DIRS = 3;

function isExistingDirectory(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function hasProjectManifest(dirPath: string): boolean {
	return PROJECT_MANIFEST_FILES.some((file) => fs.existsSync(path.join(dirPath, file)));
}

function findNearestProjectRoot(candidatePath: string): string | null {
	let current: string;
	try {
		const stat = fs.statSync(candidatePath);
		current = stat.isDirectory() ? candidatePath : path.dirname(candidatePath);
	} catch {
		return null;
	}

	for (let depth = 0; depth < 6; depth++) {
		if (hasProjectManifest(current)) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return null;
}

function isIgnoredExternalPath(p: string): boolean {
	const lower = p.toLowerCase();
	return (
		lower.includes('/node_modules/') ||
		lower.includes('/.git/') ||
		lower.includes('/.maestro/') ||
		lower.startsWith('/system/') ||
		lower.startsWith('/usr/') ||
		lower.startsWith('/bin/') ||
		lower.startsWith('/sbin/') ||
		lower.startsWith('/etc/')
	);
}

/**
 * Discover external/linked project directories referenced by workspace configs
 * (e.g. a `preview/vite.config.ts` pointing at a monorepo app outside `cwd`)
 * or edited paths mentioned in the agent's turn output.
 */
export function discoverLinkedProjectDirs(cwd: string, agentOutput?: string): string[] {
	if (!cwd || !isExistingDirectory(cwd)) return [];
	const normalizedCwd = path.resolve(cwd);
	const found = new Set<string>();

	const tryAddPath = (rawPath: string) => {
		if (found.size >= MAX_LINKED_DIRS) return;
		const cleaned = rawPath.trim().replace(/[),;:'"`]+$/, '');
		if (!cleaned || !path.isAbsolute(cleaned) || isIgnoredExternalPath(cleaned)) return;
		const root = findNearestProjectRoot(cleaned);
		if (!root) return;
		const resolved = path.resolve(root);
		if (resolved === normalizedCwd) return;
		found.add(resolved);
	};

	// 1. Scan workspace root and common nested subdirs for Vite/TS config references.
	const configDirs = [
		normalizedCwd,
		...NESTED_CHECK_SUBDIRS.map((sub) => path.join(normalizedCwd, sub)),
	];
	const absPathRe = /(?:\/[A-Za-z0-9._@-]+){3,}/g;

	for (const dir of configDirs) {
		if (!isExistingDirectory(dir)) continue;
		for (const cfgFile of CONFIG_FILES_FOR_LINKED_DIRS) {
			const cfgPath = path.join(dir, cfgFile);
			if (!fs.existsSync(cfgPath)) continue;
			try {
				const content = fs.readFileSync(cfgPath, 'utf-8').slice(0, 32_768);
				const matches = content.match(absPathRe);
				if (matches) {
					for (const match of matches) {
						tryAddPath(match);
					}
				}
			} catch {
				// Ignore unreadable config files.
			}
		}
	}

	// 2. Scan recent agent output for absolute file paths edited outside cwd.
	if (agentOutput && found.size < MAX_LINKED_DIRS) {
		const matches = agentOutput.slice(-8000).match(absPathRe);
		if (matches) {
			for (const match of matches) {
				tryAddPath(match);
				if (found.size >= MAX_LINKED_DIRS) break;
			}
		}
	}

	return Array.from(found);
}

function detectNodePackageManager(cwd: string): 'pnpm' | 'yarn' | 'bun' | 'npm' {
	if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
	if (fs.existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn';
	if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) {
		return 'bun';
	}
	return 'npm';
}

function buildPmRunArgs(pm: 'pnpm' | 'yarn' | 'bun' | 'npm', script: string): string[] {
	if (pm === 'yarn') return [script];
	return ['run', script];
}

/**
 * Detect up to 2 fast, non-interactive verification checks for a workspace.
 * Prefers typecheck/lint over full test suites when both exist so feedback stays quick.
 * Falls back to common nested project subdirectories (e.g. `preview/`, `web/`, `frontend/`)
 * when the workspace root has no runnable check manifest.
 */
export function detectWorkspaceChecks(
	cwd: string,
	extraDirs?: readonly string[]
): DetectedCheckCommand[] {
	if (!cwd || !isExistingDirectory(cwd)) return [];

	const detected: DetectedCheckCommand[] = [];
	const rootChecks = detectWorkspaceChecksInDir(cwd);
	detected.push(...rootChecks);

	if (detected.length === 0) {
		for (const sub of NESTED_CHECK_SUBDIRS) {
			const subDir = path.join(cwd, sub);
			if (!isExistingDirectory(subDir)) continue;
			const nested = detectWorkspaceChecksInDir(subDir);
			if (nested.length > 0) {
				detected.push(
					...nested.map((check) => ({
						...check,
						name: `${sub}/${check.name}`,
						command: `(${sub}) ${check.command}`,
						cwd: subDir,
					}))
				);
				break;
			}
		}
	}

	if (extraDirs && extraDirs.length > 0 && detected.length < 3) {
		const seenDirs = new Set<string>([path.resolve(cwd)]);
		for (const check of detected) {
			if (check.cwd) seenDirs.add(path.resolve(check.cwd));
		}
		for (const extraDir of extraDirs) {
			if (detected.length >= 3) break;
			if (!extraDir || !isExistingDirectory(extraDir)) continue;
			const resolved = path.resolve(extraDir);
			if (seenDirs.has(resolved)) continue;
			seenDirs.add(resolved);
			const label = path.basename(resolved) || 'linked';
			const linked = detectWorkspaceChecksInDir(resolved);
			for (const check of linked) {
				if (detected.length >= 3) break;
				detected.push({
					...check,
					name: `${label}/${check.name}`,
					command: `(${label}) ${check.command}`,
					cwd: resolved,
				});
			}
		}
	}

	return detected.slice(0, 3);
}

function detectWorkspaceChecksInDir(cwd: string): DetectedCheckCommand[] {
	const checks: DetectedCheckCommand[] = [];
	const pkgPath = path.join(cwd, 'package.json');

	if (fs.existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
				scripts?: Record<string, string>;
			};
			const scripts = pkg.scripts ?? {};
			const pm = detectNodePackageManager(cwd);

			// 1. Prefer typecheck / lint script if non-interactive.
			const typecheckCandidates = ['typecheck', 'type-check', 'check:types', 'lint'];
			for (const name of typecheckCandidates) {
				const body = scripts[name];
				if (body && !WATCH_FLAG_RE.test(body)) {
					checks.push({
						name,
						command: `${pm} ${buildPmRunArgs(pm, name).join(' ')}`,
						bin: pm,
						args: buildPmRunArgs(pm, name),
					});
					break;
				}
			}

			// 2. Include a non-watch unit test script if present and not placeholder.
			const testCandidates = ['test:unit', 'test:ci', 'test'];
			for (const name of testCandidates) {
				const body = scripts[name];
				if (
					body &&
					!WATCH_FLAG_RE.test(body) &&
					!/no test specified/i.test(body) &&
					!/playwright|cypress|e2e/i.test(body)
				) {
					checks.push({
						name,
						command: `${pm} ${buildPmRunArgs(pm, name).join(' ')}`,
						bin: pm,
						args: buildPmRunArgs(pm, name),
					});
					break;
				}
			}

			// 3. Fall back to a non-watch build script when neither typecheck nor tests exist.
			if (checks.length === 0) {
				const buildBody = scripts['build'];
				if (buildBody && !WATCH_FLAG_RE.test(buildBody)) {
					checks.push({
						name: 'build',
						command: `${pm} ${buildPmRunArgs(pm, 'build').join(' ')}`,
						bin: pm,
						args: buildPmRunArgs(pm, 'build'),
					});
				}
			}

			// 4. Last-resort TypeScript check when tsconfig.json + local tsc binary exist.
			if (checks.length === 0 && fs.existsSync(path.join(cwd, 'tsconfig.json'))) {
				const localTsc = path.join(
					cwd,
					'node_modules',
					'.bin',
					process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
				);
				if (fs.existsSync(localTsc)) {
					checks.push({
						name: 'tsc',
						command: 'tsc --noEmit',
						bin: localTsc,
						args: ['--noEmit'],
					});
				}
			}
		} catch {
			// Malformed package.json - skip Node check detection.
		}
		return checks.slice(0, 2);
	}

	if (fs.existsSync(path.join(cwd, 'Cargo.toml'))) {
		return [
			{
				name: 'cargo check',
				command: 'cargo check --quiet',
				bin: 'cargo',
				args: ['check', '--quiet'],
			},
		];
	}

	if (fs.existsSync(path.join(cwd, 'go.mod'))) {
		return [
			{
				name: 'go test',
				command: 'go test ./...',
				bin: 'go',
				args: ['test', './...'],
			},
		];
	}

	if (
		fs.existsSync(path.join(cwd, 'pytest.ini')) ||
		fs.existsSync(path.join(cwd, 'pyproject.toml'))
	) {
		return [
			{
				name: 'pytest',
				command: 'pytest -q --maxfail=3',
				bin: 'pytest',
				args: ['-q', '--maxfail=3'],
			},
		];
	}

	return [];
}

/**
 * Determine whether the workspace currently has uncommitted changes (git) or
 * code files modified recently (non-git). Prevents running build/test checks
 * after pure Q&A turns that never touched code.
 */
export async function hasRecentWorkspaceCodeChanges(
	cwd: string,
	sinceTimestampMs: number,
	extraDirs?: readonly string[]
): Promise<boolean> {
	const dirsToCheck = [cwd, ...(extraDirs ?? [])].filter((d) => Boolean(d && fs.existsSync(d)));
	for (const dir of dirsToCheck) {
		if (await hasRecentDirCodeChanges(dir, sinceTimestampMs)) {
			return true;
		}
	}
	return false;
}

async function hasRecentDirCodeChanges(cwd: string, sinceTimestampMs: number): Promise<boolean> {
	if (!cwd || !fs.existsSync(cwd)) return false;

	if (fs.existsSync(path.join(cwd, '.git'))) {
		try {
			const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
				cwd,
				timeout: 4_000,
				env: getExpandedEnv(),
			});
			const changedPaths = stdout
				.split('\n')
				.map((l) => l.trimEnd())
				.filter((l) => l.length > 3 && !l.includes('.maestro/'))
				.map((l) => {
					const rawPath = l.slice(3).trim();
					const arrowIdx = rawPath.lastIndexOf(' -> ');
					return (arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath).replace(/^"|"$/g, '');
				});
			for (const relPath of changedPaths) {
				try {
					const stat = fs.statSync(path.join(cwd, relPath));
					if (stat.mtimeMs >= sinceTimestampMs - 1000) {
						return true;
					}
				} catch {
					// File was deleted during this turn or is unreadable; ignore pre-existing deletions.
				}
			}

			// Also check if a commit was created during this turn.
			const { stdout: logOut } = await execFileAsync('git', ['log', '-1', '--format=%ct'], {
				cwd,
				timeout: 4_000,
				env: getExpandedEnv(),
			});
			const commitSec = Number.parseInt(logOut.trim(), 10);
			if (Number.isFinite(commitSec) && commitSec * 1000 >= sinceTimestampMs - 2000) {
				return true;
			}
			return false;
		} catch {
			return false;
		}
	}

	// Non-git workspace: scan top 2 directory levels for files modified during this turn.
	const scan = (dir: string, depth: number): boolean => {
		if (depth > 2) return false;
		try {
			const entries = fs.readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				if (
					entry.name === 'node_modules' ||
					entry.name === '.maestro' ||
					entry.name === '.git' ||
					entry.name === 'dist' ||
					entry.name === 'build'
				) {
					continue;
				}
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					if (scan(full, depth + 1)) return true;
				} else if (entry.isFile()) {
					const stat = fs.statSync(full);
					if (stat.mtimeMs >= sinceTimestampMs - 1000) {
						return true;
					}
				}
			}
		} catch {
			// Ignore unreadable dirs.
		}
		return false;
	};

	return scan(cwd, 0);
}

/**
 * Execute detected workspace checks sequentially and return bounded results.
 */
export async function runWorkspaceChecks(
	cwd: string,
	checks?: readonly DetectedCheckCommand[],
	extraDirs?: readonly string[]
): Promise<ObjectiveCheckResult[]> {
	const toRun = checks ?? detectWorkspaceChecks(cwd, extraDirs);
	if (toRun.length === 0) return [];

	const results: ObjectiveCheckResult[] = [];
	for (const check of toRun) {
		const startedAt = Date.now();
		try {
			await execFileAsync(check.bin, check.args, {
				cwd: check.cwd ?? cwd,
				timeout: CHECK_TIMEOUT_MS,
				maxBuffer: 2 * 1024 * 1024,
				shell: process.platform === 'win32',
				env: {
					...getExpandedEnv(),
					CI: 'true',
					FORCE_COLOR: '0',
				},
			});
			results.push({
				name: check.name,
				command: check.command,
				passed: true,
				durationMs: Date.now() - startedAt,
			});
		} catch (err) {
			const execErr = err as NodeJS.ErrnoException & {
				stdout?: string;
				stderr?: string;
				killed?: boolean;
				signal?: string;
			};
			// If the binary itself isn't installed on PATH, skip silently rather than
			// falsely failing the turn.
			if (execErr.code === 'ENOENT') {
				continue;
			}
			const combined = [execErr.stderr ?? '', execErr.stdout ?? '']
				.filter(Boolean)
				.join('\n')
				.trim();
			const timedOut = Boolean(execErr.killed || execErr.signal === 'SIGTERM');
			results.push({
				name: check.name,
				command: check.command,
				passed: false,
				durationMs: Date.now() - startedAt,
				timedOut,
				outputSnippet: combined.slice(-MAX_OUTPUT_SNIPPET_CHARS),
			});
		}
	}

	return results;
}
