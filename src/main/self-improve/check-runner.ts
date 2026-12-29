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
 */
export function detectWorkspaceChecks(cwd: string): DetectedCheckCommand[] {
	if (!cwd || !fs.existsSync(cwd)) return [];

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
	sinceTimestampMs: number
): Promise<boolean> {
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
	checks?: readonly DetectedCheckCommand[]
): Promise<ObjectiveCheckResult[]> {
	const toRun = checks ?? detectWorkspaceChecks(cwd);
	if (toRun.length === 0) return [];

	const results: ObjectiveCheckResult[] = [];
	for (const check of toRun) {
		const startedAt = Date.now();
		try {
			await execFileAsync(check.bin, check.args, {
				cwd,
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
