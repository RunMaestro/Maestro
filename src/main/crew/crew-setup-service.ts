/**
 * Phase 2E: Electron-Free Enablement Readiness Probe & Host-Owned One-Click Installer
 * Service for Maestro Crew (`src/main/crew/crew-setup-service.ts`).
 *
 * Implements board.md Post #19 & Post #18 (EdgeLord Floors #2 & #4):
 * - 100% Electron-free (shared by Electron main and `maestro-cli crew setup ...`).
 * - `checkReadiness(detectedMaestroProviders)`: fast, zero-network, strictly read-only probe.
 *   Never downloads repos or mutates disk on enable.
 * - `previewInstall(opts)`: computes a deterministic host-owned dry-run install plan purely in
 *   TypeScript without executing any untrusted repository scripts or mutating disk.
 * - `install(opts, onProgress)` / `update(opts, onProgress)` / `cancelInstall()`:
 *   - Single-flight mutex (rejects concurrent operations cleanly) + `AbortController` cancel.
 *   - Strictly host-owned `execFile` with `shell: false`, fixed argv arrays, scrubbed child env
 *     (blocking loader/hook vars), ZERO `curl | sh`, ZERO shell interpolation.
 *   - Hardcoded HTTPS origin allowlist (`https://github.com/openasocket/CrewFlashMob.git`).
 *   - Validated `--repos-dir` rejecting symlinks (`lstatSync` segment walk) and system paths.
 *   - Defaults to `--antigravity-mode=skills` (1x skills-only default; flags 4x custom-agent drift).
 *   - Bounded output ring buffer (`<= 256 KB`), DLP-scrubbed via `dlp-redactor.ts`.
 * - `validate()`: runs `crew-flashmob doctor --json`, `crew-flashmob status --json`, deterministic
 *   `crew-flashmob plan --json` smoke check, and optional Maestro `chaos-drill`, returning
 *   `CrewSetupValidationReceipt`.
 */

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	CREW_FOUNDING_FIVE_IDS,
	CREW_PUBLIC_PERSONA_IDS,
	CREW_SUPPORTED_HARNESSES,
	isValidCrewPersonaId,
	MAX_SETUP_LOG_TAIL_BYTES,
	validateCrewAntigravityMode,
	validateCrewSetupPreset,
} from '../../shared/crew/constants';
import type { CrewSetupUpdateOptions } from '../../shared/crew/ipc';
import type {
	CrewAntigravityMode,
	CrewChaosDrillReport,
	CrewHarnessSyncStatus,
	CrewMissingComponent,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupPhase,
	CrewSetupPreset,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationCheck,
	CrewSetupValidationReceipt,
} from '../../shared/crew/types';
import { foldPathCase, isPathWithin } from '../utils/real-path-containment';
import { buildSpawnPath } from '../utils/spawnPath';
import { validateNonSymlinkBinary } from './crew-cli-bridge';
import { redactCrewText } from './dlp-redactor';
import { resolveCrewConfigDir } from './ingestors/crew-ledger-reader';
import { readCrewRegistry } from './ingestors/crew-registry-reader';
import {
	assertPathContainedInRoot,
	readBoundedJsonSync,
	validateSqliteDatabasePath,
} from './path-safety';

// ---------------------------------------------------------------------------
// Constants & Hardcoded Allowlists
// ---------------------------------------------------------------------------

/** Hardcoded HTTPS origin allowlist for CrewFlashMob (board.md Post #19). */
export const ALLOWED_CREW_FLASHMOB_ORIGIN =
	'https://github.com/openasocket/CrewFlashMob.git' as const;

export const ALLOWED_CREW_ORIGINS: readonly string[] = [ALLOWED_CREW_FLASHMOB_ORIGIN];

/** Persisted setup target selection file stored under `$CREW_CONFIG_DIR` (or explicit stateFilePath). */
export const CREW_SETUP_STATE_FILENAME = 'maestro-setup-state.json';
const MAX_SETUP_STATE_FILE_BYTES = 32 * 1024;

export interface PersistedCrewSetupState {
	version: 1;
	preset: CrewSetupPreset;
	expectedPersonaIds: string[];
	targetHarnesses?: string[];
	antigravityMode?: CrewAntigravityMode;
	reposDir?: string;
	updatedAtMs: number;
}

/** Explicit allowlist of environment variables forwarded to Crew setup child processes. */
const ALLOWED_CHILD_ENV_KEYS_COMMON: readonly string[] = [
	'PATH',
	'HOME',
	'USERPROFILE',
	'CREW_CONFIG_DIR',
	'LANG',
	'LC_ALL',
	'LC_CTYPE',
	'TMPDIR',
	'TEMP',
	'TMP',
	'SSL_CERT_FILE',
	'SSL_CERT_DIR',
];

/** Minimal additional Windows system environment variables needed by `git` and `node`. */
const ALLOWED_CHILD_ENV_KEYS_WIN32: readonly string[] = [
	'SYSTEMROOT',
	'COMSPEC',
	'WINDIR',
	'PATHEXT',
	'APPDATA',
	'LOCALAPPDATA',
];

/** Forbidden system root prefixes that `--repos-dir` must never target. */
const FORBIDDEN_SYSTEM_PREFIXES_POSIX = [
	'/etc',
	'/private/etc',
	'/private/var',
	'/var',
	'/usr',
	'/bin',
	'/sbin',
	'/lib',
	'/opt',
	'/applications',
	'/system',
	'/library',
	'/proc',
	'/sys',
	'/dev',
	'/boot',
];

const FORBIDDEN_SYSTEM_PREFIXES_WIN = [
	'c:\\windows',
	'c:\\program files',
	'c:\\program files (x86)',
	'c:\\programdata',
];

/** Maps Maestro agent provider IDs to Crew harness identifiers. */
const MAESTRO_PROVIDER_TO_HARNESS: Readonly<Record<string, string>> = {
	'claude-code': 'claude',
	claude: 'claude',
	codex: 'codex',
	antigravity: 'antigravity',
	opencode: 'opencode',
	grok: 'grok',
	copilot: 'copilot',
	'github-copilot': 'copilot',
	pi: 'pi',
	omp: 'pi',
	gemini: 'gemini',
	'gemini-cli': 'gemini',
};

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface CrewExecFileRequest {
	command: string;
	args: readonly string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
	/** ALWAYS strictly `false` (enforced by type and runtime). */
	shell: false;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Optional UTF-8 payload written to child stdin (then closed). */
	stdin?: string;
}

export interface CrewExecFileResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	cancelled?: boolean;
	timedOut?: boolean;
}

export type CrewCommandRunner = (request: CrewExecFileRequest) => Promise<CrewExecFileResult>;

export interface CrewSetupServiceOptions {
	homeDir?: string;
	configDirOverride?: string | null;
	reposDirOverride?: string | null;
	/** Optional override for persisted setup state file (`null` disables writing state). */
	stateFilePath?: string | null;
	/** When true, never writes persisted setup state (strictly read-only). */
	readOnly?: boolean;
	/** Optional override for CrewFlashMob origin URL (validated strictly against allowlist). */
	originUrl?: string;
	/** Optional injected command runner (defaults to safe `execFile` with `shell: false`). */
	commandRunner?: CrewCommandRunner;
	/** Optional callback returning Maestro's detected local provider IDs. */
	getDetectedProviders?: () => readonly string[];
	/** Optional callback executing Maestro's `chaos-drill` during `validate()`. */
	runChaosDrill?: () => Promise<CrewChaosDrillReport> | CrewChaosDrillReport;
	/** Optional timestamp provider for deterministic tests. */
	now?: () => number;
	/** Optional platform override for deterministic cross-platform tests. */
	platform?: NodeJS.Platform;
}

type PersistSetupStateResult =
	| { status: 'disabled' }
	| { status: 'saved' }
	| { status: 'failed'; reason: string };

const WINDOWS_CMD_SHIM_MAX_BYTES = 4096;

function resolveWindowsCmdShimTarget(
	cmdPath: string
):
	| { ok: true; command: string; prefixArgs: string[] }
	| { ok: false; reason: 'missing' | 'symlink' | 'invalid_shim' } {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(cmdPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'invalid_shim' };
	}
	if (st.isSymbolicLink()) {
		return { ok: false, reason: 'symlink' };
	}
	if (!st.isFile() || st.size <= 0 || st.size > WINDOWS_CMD_SHIM_MAX_BYTES) {
		return { ok: false, reason: 'invalid_shim' };
	}
	let raw: string;
	try {
		raw = fs.readFileSync(cmdPath, 'utf8');
	} catch {
		return { ok: false, reason: 'invalid_shim' };
	}
	const lines = raw
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	let nodeTargetLine: string | null = null;
	for (const line of lines) {
		const lower = line.toLowerCase();
		if (lower === '@echo off' || lower === 'setlocal' || lower.startsWith('setlocal ')) {
			continue;
		}
		if (nodeTargetLine !== null) {
			return { ok: false, reason: 'invalid_shim' };
		}
		nodeTargetLine = line;
	}
	if (!nodeTargetLine) {
		return { ok: false, reason: 'invalid_shim' };
	}
	const match = /^(?:node(?:\.exe)?)\s+"([^"\r\n\0]+)"\s+%\*$/i.exec(nodeTargetLine);
	if (!match) {
		return { ok: false, reason: 'invalid_shim' };
	}
	const rawEscaped = match[1];
	if (/(?<!%)%(?!%)/.test(rawEscaped)) {
		return { ok: false, reason: 'invalid_shim' };
	}
	const targetScript = rawEscaped.replace(/%%/g, '%');
	if (
		!targetScript ||
		/[\x00-\x1f\x7f]/.test(targetScript) ||
		(!path.isAbsolute(targetScript) && !path.win32.isAbsolute(targetScript)) ||
		!/\.(?:js|mjs|cjs)$/i.test(targetScript)
	) {
		return { ok: false, reason: 'invalid_shim' };
	}
	try {
		const targetStat = fs.lstatSync(targetScript);
		if (targetStat.isSymbolicLink()) {
			return { ok: false, reason: 'symlink' };
		}
		if (!targetStat.isFile()) {
			return { ok: false, reason: 'invalid_shim' };
		}
		const realTarget = fs.realpathSync(targetScript);
		return { ok: true, command: 'node', prefixArgs: [realTarget] };
	} catch {
		return { ok: false, reason: 'invalid_shim' };
	}
}

// ---------------------------------------------------------------------------
// Security & Validation Helpers
// ---------------------------------------------------------------------------

/**
 * Strictly validate that a repository origin URL belongs to the hardcoded HTTPS allowlist.
 */
export function assertAllowedCrewOriginUrl(url: string): string {
	const trimmed = url.trim();
	if (!ALLOWED_CREW_ORIGINS.includes(trimmed)) {
		throw new Error(
			`Refused non-allowlisted Crew repository origin URL. Only ${ALLOWED_CREW_FLASHMOB_ORIGIN} is permitted.`
		);
	}
	return trimmed;
}

/**
 * Hardened `git -c` flags passed to every `git` invocation in `install()`/`update()`
 * so hostile pre-existing `.git/config` files cannot execute hooks, fsmonitor, ssh, or file:// fetches.
 */
export function buildHardenedGitFlags(platform: NodeJS.Platform = process.platform): string[] {
	const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
	return [
		'-c',
		'core.fsmonitor=false',
		'-c',
		`core.hooksPath=${nullDevice}`,
		'-c',
		'core.sshCommand=false',
		'-c',
		'protocol.file.allow=never',
	];
}

/**
 * Build a strictly allowlisted environment for child processes (`git`, `node`, `crew-flashmob`).
 * Only explicitly permitted vars are forwarded; host secrets, proxy/TLS overrides, loader hooks,
 * Electron vars, and ambient git config env vars are excluded, and git safety pins are forced.
 */
export function buildScrubbedChildEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extraEnv: Record<string, string> = {},
	platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
	const allowedKeys = new Set<string>(
		platform === 'win32'
			? [...ALLOWED_CHILD_ENV_KEYS_COMMON, ...ALLOWED_CHILD_ENV_KEYS_WIN32]
			: ALLOWED_CHILD_ENV_KEYS_COMMON
	);
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value !== 'string' || value.length === 0) continue;
		const upper = key.toUpperCase();
		if (!allowedKeys.has(upper)) continue;
		// Normalize `Path` -> `PATH` so callers and child processes see a single canonical entry
		const canonicalKey = upper === 'PATH' ? 'PATH' : upper;
		if (canonicalKey === 'PATH' && clean.PATH !== undefined) continue;
		clean[canonicalKey] = value;
	}
	// When inheriting the live Electron process env, expand PATH via Maestro's canonical
	// spawn-path builder so GUI launches find Node/Git/shims (nvm, fnm, volta, Homebrew, etc.).
	if (baseEnv === process.env && !('PATH' in extraEnv)) {
		clean.PATH = buildSpawnPath();
	}
	for (const [key, value] of Object.entries(extraEnv)) {
		clean[key] = value;
	}
	// Always pin git safety variables last so ambient or extra env cannot re-enable git hooks/prompts
	clean.GIT_TERMINAL_PROMPT = '0';
	clean.GIT_CONFIG_NOSYSTEM = '1';
	clean.GIT_CONFIG_GLOBAL = platform === 'win32' ? 'NUL' : '/dev/null';
	return clean;
}

/**
 * Check whether `candidate` is strictly inside macOS's per-user `$TMPDIR` (`/var/folders/...`
 * or `/private/var/folders/...`), which is the only `/var` subpath exempt from the `/var`
 * system-directory block (used by tests and sandboxed temp installs).
 */
function isInsideMacOsPerUserTmpDir(resolved: string, platform: NodeJS.Platform): boolean {
	if (platform === 'win32') return false;
	const rawTmp = path.resolve(os.tmpdir());
	const candidates = [rawTmp];
	try {
		candidates.push(fs.realpathSync(rawTmp));
	} catch {
		// Ignore missing tmpdir realpath
	}
	const foldedResolved = foldPathCase(resolved, platform);
	for (const tmpRoot of candidates) {
		const loweredRoot = tmpRoot.toLowerCase();
		if (
			!loweredRoot.startsWith('/var/folders/') &&
			!loweredRoot.startsWith('/private/var/folders/')
		) {
			continue;
		}
		if (
			foldedResolved !== foldPathCase(tmpRoot, platform) &&
			isPathWithin(foldedResolved, foldPathCase(tmpRoot, platform))
		) {
			return true;
		}
	}
	return false;
}

function findForbiddenSystemPrefix(resolved: string, platform: NodeJS.Platform): string | null {
	const lowered = resolved.toLowerCase();
	if (platform === 'win32') {
		for (const prefix of FORBIDDEN_SYSTEM_PREFIXES_WIN) {
			if (lowered === prefix || lowered.startsWith(`${prefix}\\`)) {
				return prefix;
			}
		}
		return null;
	}
	const allowPerUserTmpVar = isInsideMacOsPerUserTmpDir(resolved, platform);
	for (const prefix of FORBIDDEN_SYSTEM_PREFIXES_POSIX) {
		if (allowPerUserTmpVar && (prefix === '/var' || prefix === '/private/var')) {
			continue;
		}
		if (lowered === prefix || lowered.startsWith(`${prefix}/`)) {
			return prefix;
		}
	}
	return null;
}

function relativeSegmentsCaseAware(
	walkStart: string,
	resolved: string,
	platform: NodeJS.Platform
): string[] {
	const sep = platform === 'win32' ? '\\' : '/';
	const foldedStart = foldPathCase(walkStart, platform);
	const foldedResolved = foldPathCase(resolved, platform);
	if (foldedStart === foldedResolved) return [];
	const trimmedStart = walkStart.endsWith(sep) ? walkStart : `${walkStart}${sep}`;
	const trimmedFolded = foldedStart.endsWith(sep) ? foldedStart : `${foldedStart}${sep}`;
	if (foldedResolved.startsWith(trimmedFolded)) {
		return resolved
			.slice(trimmedStart.length)
			.split(sep)
			.filter((s) => s.length > 0 && s !== '.');
	}
	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const rel = pathApi.relative(walkStart, resolved);
	return rel ? rel.split(sep).filter((s) => s.length > 0 && s !== '.') : [];
}

/**
 * Validate a target `reposDir` path:
 * - Rejects null bytes, root `/` or drive roots, and forbidden system prefixes (case-folded).
 * - Walks every existing path segment with `lstatSync` to reject symlinks (O_NOFOLLOW semantics).
 * - Confirms realpath containment of existing ancestor via `foldPathCase()` + `isPathWithin()`.
 */
export function validateSafeReposDir(
	candidateDir: string,
	options: { homeDir?: string; platform?: NodeJS.Platform } = {}
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
	const platform = options.platform ?? process.platform;
	if (!candidateDir || candidateDir.includes('\0')) {
		return { ok: false, reason: 'reposDir is empty or contains null byte' };
	}

	const pathApi = platform === 'win32' ? path.win32 : path.posix;
	const resolved = pathApi.resolve(candidateDir);
	const parsed = pathApi.parse(resolved);
	if (resolved === parsed.root) {
		return { ok: false, reason: 'reposDir cannot be a filesystem root' };
	}

	const forbiddenPrefix = findForbiddenSystemPrefix(resolved, platform);
	if (forbiddenPrefix) {
		return { ok: false, reason: `reposDir targets forbidden system path (${forbiddenPrefix})` };
	}

	// Walk segments from homeDir (if under homeDir) or root down to resolved, rejecting symlinks.
	// Note: on macOS `/var` -> `/private/var` is a standard OS symlink above user/tmp dirs, so we
	// check the user-controlled suffix starting from the nearest existing realpath anchor or homeDir.
	const homeDir = path.resolve(options.homeDir ?? os.homedir());
	const tmpDir = path.resolve(os.tmpdir());

	let walkStart = parsed.root;
	let realAnchor: string | null = null;
	const foldedResolved = foldPathCase(resolved, platform);
	for (const anchor of [homeDir, tmpDir]) {
		try {
			const realA = fs.realpathSync(anchor);
			if (isPathWithin(foldedResolved, foldPathCase(anchor, platform))) {
				walkStart = anchor;
				realAnchor = realA;
				break;
			}
			if (isPathWithin(foldedResolved, foldPathCase(realA, platform))) {
				walkStart = realA;
				realAnchor = realA;
				break;
			}
		} catch {
			// Ignore missing anchor
		}
	}

	const segments = relativeSegmentsCaseAware(walkStart, resolved, platform);
	let cursor = walkStart;

	for (const seg of segments) {
		if (seg === '..') {
			return { ok: false, reason: 'reposDir contains parent traversal' };
		}
		cursor = path.join(cursor, seg);
		try {
			const st = fs.lstatSync(cursor);
			if (st.isSymbolicLink()) {
				return { ok: false, reason: `Refused symlink segment in reposDir: ${seg}` };
			}
			if (!st.isDirectory()) {
				return { ok: false, reason: `Path segment in reposDir is not a directory: ${seg}` };
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') {
				// Remaining tail segments do not exist yet; safe to create under verified ancestor
				break;
			}
			return { ok: false, reason: `Unable to stat reposDir segment: ${code ?? 'error'}` };
		}
	}

	// If target itself already exists, confirm its realpath stays inside realAnchor when anchored
	// and never resolves into a forbidden system path.
	try {
		const realTarget = fs.realpathSync(resolved);
		const realForbidden = findForbiddenSystemPrefix(realTarget, platform);
		if (realForbidden) {
			return {
				ok: false,
				reason: `Resolved reposDir targets forbidden system path (${realForbidden})`,
			};
		}
		if (
			realAnchor &&
			!isPathWithin(foldPathCase(realTarget, platform), foldPathCase(realAnchor, platform))
		) {
			return { ok: false, reason: 'Resolved reposDir escapes allowed base directory' };
		}
	} catch {
		// Target does not exist yet
	}

	return { ok: true, resolvedPath: resolved };
}

/**
 * Default safe host-owned command runner enforcing `shell: false`, `AbortSignal`,
 * independent deadline tracking, and bounded SIGTERM -> SIGKILL termination before settling.
 */
export function runSafeExecFile(request: CrewExecFileRequest): Promise<CrewExecFileResult> {
	return new Promise((resolvePromise) => {
		if (request.signal?.aborted === true) {
			resolvePromise({
				exitCode: 1,
				stdout: '',
				stderr: 'Operation cancelled',
				cancelled: true,
				timedOut: false,
			});
			return;
		}

		const timeoutMs = Math.max(1, request.timeoutMs ?? 120_000);
		const maxBuffer = MAX_SETUP_LOG_TAIL_BYTES * 2;
		const killGraceMs = Math.min(2_000, Math.max(100, Math.floor(timeoutMs / 2)));
		const forceSettleMs = 500;

		let settled = false;
		let timedOut = false;
		let cancelled = false;
		let overflowed = false;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		let killTimer: ReturnType<typeof setTimeout> | null = null;
		let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

		const cleanup = (): void => {
			if (deadlineTimer !== null) {
				clearTimeout(deadlineTimer);
				deadlineTimer = null;
			}
			if (killTimer !== null) {
				clearTimeout(killTimer);
				killTimer = null;
			}
			if (forceSettleTimer !== null) {
				clearTimeout(forceSettleTimer);
				forceSettleTimer = null;
			}
			request.signal?.removeEventListener('abort', onAbort);
		};

		const finish = (result: CrewExecFileResult): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolvePromise(result);
		};

		let child: ReturnType<typeof spawn>;
		const onAbort = (): void => {
			cancelled = true;
			terminateChild();
		};

		const terminateChild = (): void => {
			if (settled) return;
			try {
				child.kill('SIGTERM');
			} catch {
				// Ignore if child already exited
			}
			if (killTimer !== null) return;
			killTimer = setTimeout(() => {
				if (settled) return;
				try {
					child.kill('SIGKILL');
				} catch {
					// Ignore if child already exited
				}
				forceSettleTimer = setTimeout(() => {
					const outStr = Buffer.concat(stdoutChunks).toString('utf8');
					const errStr = Buffer.concat(stderrChunks).toString('utf8');
					finish({
						exitCode: 1,
						stdout: outStr,
						stderr: timedOut
							? errStr || `Command timed out after ${timeoutMs}ms`
							: cancelled
								? errStr || 'Operation cancelled'
								: errStr || `Command output exceeded maxBuffer (${maxBuffer} bytes)`,
						cancelled: !timedOut && cancelled,
						timedOut,
					});
				}, forceSettleMs);
			}, killGraceMs);
		};

		try {
			child = spawn(request.command, [...request.args], {
				cwd: request.cwd,
				env: request.env,
				shell: false,
				windowsHide: true,
				stdio: [request.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
			});
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			finish({
				exitCode: 1,
				stdout: '',
				stderr: e?.message ?? String(err),
				cancelled: Boolean(request.signal?.aborted),
				timedOut: false,
			});
			return;
		}

		const appendChunk = (
			chunk: Buffer | string,
			target: Buffer[],
			currentBytes: number
		): number => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
			if (currentBytes + buf.byteLength > maxBuffer) {
				const remaining = Math.max(0, maxBuffer - currentBytes);
				if (remaining > 0) target.push(buf.subarray(0, remaining));
				overflowed = true;
				terminateChild();
				return maxBuffer;
			}
			target.push(buf);
			return currentBytes + buf.byteLength;
		};

		child.stdout?.on('data', (chunk: Buffer | string) => {
			stdoutBytes = appendChunk(chunk, stdoutChunks, stdoutBytes);
		});
		child.stderr?.on('data', (chunk: Buffer | string) => {
			stderrBytes = appendChunk(chunk, stderrChunks, stderrBytes);
		});

		request.signal?.addEventListener('abort', onAbort, { once: true });

		deadlineTimer = setTimeout(() => {
			timedOut = true;
			terminateChild();
		}, timeoutMs);

		if (request.stdin !== undefined && child.stdin) {
			child.stdin.on('error', () => {
				// Ignore EPIPE if child exits before consuming stdin
			});
			child.stdin.end(request.stdin, 'utf8');
		}

		child.on('error', (err: NodeJS.ErrnoException) => {
			const outStr = Buffer.concat(stdoutChunks).toString('utf8');
			const errStr = Buffer.concat(stderrChunks).toString('utf8');
			finish({
				exitCode: 1,
				stdout: outStr,
				stderr: errStr || err.message,
				cancelled: !timedOut && (cancelled || request.signal?.aborted === true),
				timedOut,
			});
		});

		child.on('close', (code, signal) => {
			const outStr = Buffer.concat(stdoutChunks).toString('utf8');
			const errStr = Buffer.concat(stderrChunks).toString('utf8');
			if (timedOut) {
				finish({
					exitCode: typeof code === 'number' && code !== 0 ? code : 1,
					stdout: outStr,
					stderr: errStr || `Command timed out after ${timeoutMs}ms`,
					cancelled: false,
					timedOut: true,
				});
				return;
			}
			if (cancelled || request.signal?.aborted === true) {
				finish({
					exitCode: typeof code === 'number' && code !== 0 ? code : 1,
					stdout: outStr,
					stderr: errStr || 'Operation cancelled',
					cancelled: true,
					timedOut: false,
				});
				return;
			}
			if (overflowed) {
				finish({
					exitCode: typeof code === 'number' && code !== 0 ? code : 1,
					stdout: outStr,
					stderr: errStr || `Command output exceeded maxBuffer (${maxBuffer} bytes)`,
					cancelled: false,
					timedOut: false,
				});
				return;
			}
			if (code === 0) {
				finish({
					exitCode: 0,
					stdout: outStr,
					stderr: errStr,
					cancelled: false,
					timedOut: false,
				});
				return;
			}
			finish({
				exitCode: typeof code === 'number' ? code : 1,
				stdout: outStr,
				stderr:
					errStr ||
					(signal ? `Process terminated by ${signal}` : `Process exited with code ${code ?? 1}`),
				cancelled: false,
				timedOut: false,
			});
		});
	});
}

// ---------------------------------------------------------------------------
// Bounded DLP-Scrubbed Log Ring Buffer (<= 256 KB)
// ---------------------------------------------------------------------------

class BoundedSetupLogBuffer {
	private lines: string[] = [];
	private byteSize = 0;

	append(raw: string): void {
		if (!raw) return;
		const scrubbed = redactCrewText(raw, { preserveNewlines: true, redactPaths: false }).text;
		for (const line of scrubbed.split(/\r?\n/)) {
			const trimmed = line.trimEnd();
			if (!trimmed) continue;
			const bytes = Buffer.byteLength(trimmed, 'utf8') + 1;
			this.lines.push(trimmed);
			this.byteSize += bytes;
		}
		while (this.byteSize > MAX_SETUP_LOG_TAIL_BYTES && this.lines.length > 1) {
			const dropped = this.lines.shift()!;
			this.byteSize -= Buffer.byteLength(dropped, 'utf8') + 1;
		}
	}

	tail(maxLines = 40): string[] {
		return this.lines.slice(-maxLines);
	}
}

// ---------------------------------------------------------------------------
// Preset, Harness & Version Helpers
// ---------------------------------------------------------------------------

function resolvePersonasForPreset(
	preset: CrewSetupPreset,
	customPersonas?: readonly string[]
): string[] {
	if (preset === 'all') return [...CREW_PUBLIC_PERSONA_IDS];
	if (preset === 'founding-5') return [...CREW_FOUNDING_FIVE_IDS];
	if (preset === 'executive') {
		return CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === 'governance').map((p) => p.id);
	}
	if (preset === 'build' || preset === 'ops' || preset === 'growth') {
		return CREW_BUILTIN_PERSONA_CATALOG.filter((p) => p.squad === preset).map((p) => p.id);
	}
	// Custom preset: validate open persona IDs
	const valid = (customPersonas ?? [])
		.map((p) => p.trim().toLowerCase())
		.filter((p) => isValidCrewPersonaId(p));
	return valid.length > 0 ? Array.from(new Set(valid)) : [...CREW_FOUNDING_FIVE_IDS];
}

function normalizeDetectedHarnesses(detectedProviders?: readonly string[]): Set<string> {
	const set = new Set<string>();
	for (const raw of detectedProviders ?? []) {
		const key = raw.trim().toLowerCase();
		const mapped = MAESTRO_PROVIDER_TO_HARNESS[key];
		if (mapped) set.add(mapped);
	}
	return set;
}

function parseNodeMajor(versionOutput: string): { major: number; version: string | null } {
	const match = versionOutput.match(/v?(\d+)\.(\d+)\.(\d+)/);
	if (!match) return { major: 0, version: null };
	return { major: Number(match[1]), version: `${match[1]}.${match[2]}.${match[3]}` };
}

/**
 * Candidate directories where CrewFlashMob installs persona plugins or skills per harness.
 * Includes both real plugin-only install targets (default `--mirror-skills` off in
 * `CrewFlashMob/scripts/install-all.js`) and legacy/mirrored `skills/` directories.
 */
function harnessInstallDirs(homeDir: string, harnessId: string): string[] {
	switch (harnessId) {
		case 'claude':
			return [
				path.join(homeDir, '.claude', 'plugins', 'cache'),
				path.join(homeDir, '.claude', 'plugins', 'marketplaces'),
				path.join(homeDir, '.claude', 'skills'),
			];
		case 'codex':
			return [
				path.join(homeDir, '.codex', 'plugins', 'cache'),
				path.join(homeDir, '.codex', 'skills'),
			];
		case 'antigravity':
			return [
				path.join(homeDir, '.gemini', 'config', 'plugins'),
				path.join(homeDir, '.gemini', 'antigravity', 'skills'),
			];
		case 'opencode':
			return [path.join(homeDir, '.config', 'opencode', 'skills')];
		case 'grok':
			return [
				path.join(homeDir, '.grok', 'installed-plugins'),
				path.join(homeDir, '.grok', 'skills'),
			];
		case 'copilot':
			return [path.join(homeDir, '.copilot', 'plugins'), path.join(homeDir, '.copilot', 'skills')];
		case 'pi':
			return [path.join(homeDir, '.pi', 'agent', 'skills'), path.join(homeDir, '.pi', 'skills')];
		case 'gemini':
			return [path.join(homeDir, '.gemini', 'extensions'), path.join(homeDir, '.gemini', 'skills')];
		case 'cursor':
			return [path.join(homeDir, '.cursor', 'plugins'), path.join(homeDir, '.cursor', 'skills')];
		default:
			return [path.join(homeDir, `.${harnessId}`, 'skills')];
	}
}

const KNOWN_CREW_INSTALL_PREFIXES: readonly string[] = [
	...CREW_PUBLIC_PERSONA_IDS,
	'crew-flashmob',
	'crew',
	'edgelord-redteam',
	'hipster-verify',
	'propellerhead-postmortem',
];
const KNOWN_CREW_INSTALL_NAMES = new Set(KNOWN_CREW_INSTALL_PREFIXES);

function directoryHasCrewSkillEntries(dirPath: string): boolean {
	try {
		const st = fs.lstatSync(dirPath);
		if (!st.isDirectory() || st.isSymbolicLink()) return false;
		const entries = fs.readdirSync(dirPath);
		return entries.some((name) => {
			const stem = name.replace(/\.(md|json)$/i, '').toLowerCase();
			if (KNOWN_CREW_INSTALL_NAMES.has(stem) || stem.startsWith('crew-')) {
				return true;
			}
			// Match suffixed plugin installs such as Grok's `<persona>-local` or `<persona>-<hash>`
			return KNOWN_CREW_INSTALL_PREFIXES.some((id) => stem.startsWith(`${id}-`));
		});
	} catch {
		return false;
	}
}

function harnessHasCrewInstall(homeDir: string, harnessId: string): boolean {
	return harnessInstallDirs(homeDir, harnessId).some((dirPath) =>
		directoryHasCrewSkillEntries(dirPath)
	);
}

function readRepoPackageVersion(repoDir: string): string | null {
	try {
		const pkgPath = path.join(repoDir, 'package.json');
		const st = fs.lstatSync(pkgPath);
		if (!st.isFile() || st.isSymbolicLink() || st.size > 65_536) return null;
		const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
		return typeof parsed.version === 'string' && parsed.version.trim()
			? parsed.version.trim()
			: null;
	} catch {
		return null;
	}
}

/**
 * Extract concrete human-readable failure details from `scripts/install-all.js --json`
 * (which writes structured failure details to stdout with exit code 1) or fallback stderr/stdout.
 */
export function summarizeInstallFailure(res: CrewExecFileResult): string | null {
	const rawStdout = res.stdout.trim();
	if (rawStdout) {
		try {
			const parsed = JSON.parse(rawStdout) as {
				total?: unknown;
				succeeded?: unknown;
				failed?: unknown;
				error?: unknown;
				results?: Array<{
					id?: unknown;
					handle?: unknown;
					ok?: unknown;
					error?: unknown;
					installAction?: unknown;
				}>;
			};
			if (Array.isArray(parsed.results)) {
				const failures = parsed.results.filter((r) => r && r.ok === false);
				if (failures.length > 0) {
					const items = failures.slice(0, 3).map((item) => {
						const name =
							typeof item.handle === 'string' && item.handle
								? item.handle
								: typeof item.id === 'string' && item.id
									? item.id
									: 'persona';
						const reason =
							typeof item.error === 'string' && item.error.trim()
								? item.error.trim()
								: typeof item.installAction === 'string' && item.installAction.trim()
									? item.installAction.trim()
									: 'install failed';
						return `${name}: ${reason}`;
					});
					const extra = failures.length > 3 ? ` (+${failures.length - 3} more)` : '';
					const counts =
						typeof parsed.succeeded === 'number' && typeof parsed.total === 'number'
							? `${parsed.succeeded}/${parsed.total} succeeded, ${failures.length} failed - `
							: '';
					return redactCrewText(`${counts}${items.join('; ')}${extra}`, {
						preserveNewlines: false,
						redactPaths: false,
					}).text;
				}
			}
			if (typeof parsed.error === 'string' && parsed.error.trim()) {
				return redactCrewText(parsed.error.trim(), {
					preserveNewlines: false,
					redactPaths: false,
				}).text;
			}
		} catch {
			// Not JSON; fall through to raw stderr/stdout tail
		}
	}

	const fallback = (res.stderr.trim() || rawStdout)
		.split(/\r?\n/)
		.filter(Boolean)
		.slice(-3)
		.join(' | ');
	if (!fallback) return null;
	return redactCrewText(fallback.slice(0, 400), {
		preserveNewlines: false,
		redactPaths: false,
	}).text;
}

/** Valid minimal deterministic FlashmobRequest piped to `crew-flashmob plan --json` on stdin. */
const PLAN_SMOKE_REQUEST_JSON = JSON.stringify({
	name: 'setup-smoke',
	host: 'crew',
	slices: [
		{
			id: 'worker-a',
			lane: 'implement',
			summary: 'Validate CrewFlashMob deterministic planning smoke check',
			owns: ['src/example.ts'],
			writes: true,
			doneWhen: 'Plan JSON emitted',
		},
	],
});

function detectAntigravity4xDrift(homeDir: string): boolean {
	const legacyAgentDirs = [
		path.join(homeDir, '.gemini', 'antigravity', 'agents'),
		path.join(homeDir, '.gemini', 'agents'),
	];
	const knownSet = new Set(CREW_PUBLIC_PERSONA_IDS);
	for (const dir of legacyAgentDirs) {
		try {
			const st = fs.lstatSync(dir);
			if (!st.isDirectory() || st.isSymbolicLink()) continue;
			const entries = fs.readdirSync(dir);
			const hasCrewCustomAgent = entries.some((name) => {
				const stem = name.replace(/\.(md|json|yaml|yml)$/i, '').toLowerCase();
				return knownSet.has(stem) || stem.startsWith('crew-');
			});
			if (hasCrewCustomAgent) return true;
		} catch {
			// Absent directory = no drift
		}
	}
	return false;
}

// ---------------------------------------------------------------------------
// CrewSetupService
// ---------------------------------------------------------------------------

export class CrewSetupService {
	private readonly homeDir: string;
	private readonly configDir: string;
	private readonly defaultReposDir: string;
	private readonly stateFilePath: string | null;
	private readonly readOnly: boolean;
	private readonly originUrl: string;
	private readonly runCommand: CrewCommandRunner;
	private readonly getDetectedProviders?: () => readonly string[];
	private readonly runChaosDrill?: () => Promise<CrewChaosDrillReport> | CrewChaosDrillReport;
	private readonly now: () => number;
	private readonly platform: NodeJS.Platform;

	/** Single-flight mutex + AbortController for active install/update. */
	private activeAbortController: AbortController | null = null;
	/** Settlement promise for the active install/update, kept alive until child cleanup completes. */
	private activeInstallPromise: Promise<void> | null = null;
	/** True once `cancelInstall()` has been requested and the active child is winding down. */
	private installCancelling = false;
	/** In-memory pending targets when `persistSetupState` fails, enabling retry without reinstalling. */
	private pendingUnsavedSetupState: PersistedCrewSetupState | null = null;

	constructor(options: CrewSetupServiceOptions = {}) {
		this.homeDir = path.resolve(options.homeDir ?? os.homedir());
		this.configDir = resolveCrewConfigDir(options.configDirOverride);
		this.defaultReposDir = options.reposDirOverride
			? path.resolve(options.reposDirOverride)
			: path.join(this.homeDir, '.local', 'share', 'crew-flashmob', 'repos');
		this.readOnly = options.readOnly === true;
		this.stateFilePath =
			options.stateFilePath === null
				? null
				: typeof options.stateFilePath === 'string' && options.stateFilePath.trim().length > 0
					? path.resolve(options.stateFilePath.trim())
					: path.join(this.configDir, CREW_SETUP_STATE_FILENAME);
		this.originUrl = assertAllowedCrewOriginUrl(options.originUrl ?? ALLOWED_CREW_FLASHMOB_ORIGIN);
		this.runCommand = options.commandRunner ?? runSafeExecFile;
		this.getDetectedProviders = options.getDetectedProviders;
		this.runChaosDrill = options.runChaosDrill;
		this.now = options.now ?? (() => Date.now());
		this.platform = options.platform ?? process.platform;
	}

	/** Path of the persisted setup target state file (or null when disabled). */
	getSetupStateFilePath(): string | null {
		return this.stateFilePath;
	}

	/**
	 * Read persisted setup target selection (preset, expected persona IDs, target harnesses,
	 * Antigravity mode, reposDir) strictly read-only with symlink refusal.
	 */
	readPersistedSetupState(): PersistedCrewSetupState | null {
		if (!this.stateFilePath) {
			return null;
		}
		const res = readBoundedJsonSync<unknown>(this.stateFilePath, {
			allowedRoot: path.dirname(this.stateFilePath),
			maxBytes: MAX_SETUP_STATE_FILE_BYTES,
		});
		if (!res.ok || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
			return null;
		}
		const raw = res.value as Record<string, unknown>;
		if (raw.version !== 1) return null;

		let preset: CrewSetupPreset;
		try {
			preset = validateCrewSetupPreset(raw.preset);
		} catch {
			return null;
		}

		const rawPersonas = Array.isArray(raw.expectedPersonaIds) ? raw.expectedPersonaIds : [];
		const expectedPersonaIds: string[] = [];
		for (const item of rawPersonas) {
			if (typeof item !== 'string') continue;
			const clean = item.trim().toLowerCase();
			if (isValidCrewPersonaId(clean) && !expectedPersonaIds.includes(clean)) {
				expectedPersonaIds.push(clean);
			}
		}
		if (expectedPersonaIds.length === 0) {
			return null;
		}

		let targetHarnesses: string[] | undefined;
		if (Array.isArray(raw.targetHarnesses)) {
			const supported = new Set<string>(CREW_SUPPORTED_HARNESSES);
			const cleanHarnesses: string[] = [];
			for (const h of raw.targetHarnesses) {
				if (typeof h !== 'string') continue;
				const clean = h.trim().toLowerCase();
				if (supported.has(clean) && !cleanHarnesses.includes(clean)) {
					cleanHarnesses.push(clean);
				}
			}
			if (cleanHarnesses.length > 0) {
				targetHarnesses = cleanHarnesses;
			}
		}

		let antigravityMode: CrewAntigravityMode | undefined;
		if (raw.antigravityMode !== undefined) {
			try {
				antigravityMode = validateCrewAntigravityMode(raw.antigravityMode);
			} catch {
				antigravityMode = undefined;
			}
		}

		let reposDir: string | undefined;
		if (typeof raw.reposDir === 'string' && raw.reposDir.trim().length > 0) {
			const check = validateSafeReposDir(raw.reposDir.trim(), { homeDir: this.homeDir });
			if (check.ok) {
				reposDir = check.resolvedPath;
			}
		}

		const updatedAtMs =
			typeof raw.updatedAtMs === 'number' &&
			Number.isFinite(raw.updatedAtMs) &&
			raw.updatedAtMs >= 0
				? raw.updatedAtMs
				: 0;

		return {
			version: 1,
			preset,
			expectedPersonaIds,
			...(targetHarnesses ? { targetHarnesses } : {}),
			...(antigravityMode ? { antigravityMode } : {}),
			...(reposDir ? { reposDir } : {}),
			updatedAtMs,
		};
	}

	/**
	 * Retry persisting selected setup targets from a prior install whose state-file write failed,
	 * without re-running the installer.
	 */
	retryPersistSetupState(): { ok: boolean; saved: boolean; reason?: string } {
		if (!this.pendingUnsavedSetupState) {
			return { ok: true, saved: false };
		}
		const res = this.persistSetupState({
			...this.pendingUnsavedSetupState,
			updatedAtMs: this.now(),
		});
		if (res.status === 'failed') {
			return { ok: false, saved: false, reason: res.reason };
		}
		this.pendingUnsavedSetupState = null;
		return { ok: true, saved: res.status === 'saved' };
	}

	private persistSetupState(state: PersistedCrewSetupState): PersistSetupStateResult {
		if (this.readOnly || !this.stateFilePath) {
			return { status: 'disabled' };
		}
		const targetPath = this.stateFilePath;
		const dir = path.dirname(targetPath);
		let realDir: string;
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			realDir = fs.realpathSync(dir);
		} catch (err) {
			return {
				status: 'failed',
				reason: `Failed to prepare setup state directory: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
		const targetContained = assertPathContainedInRoot(targetPath, dir, { allowMissing: true });
		if (!targetContained.ok) {
			return {
				status: 'failed',
				reason: `Refused unsafe setup state path (${targetContained.reason}): ${targetContained.detail}`,
			};
		}
		try {
			const st = fs.lstatSync(targetContained.realPath);
			if (st.isSymbolicLink() || !st.isFile()) {
				return {
					status: 'failed',
					reason: 'Refused to overwrite symlinked or non-regular setup state file',
				};
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'ENOENT') {
				return {
					status: 'failed',
					reason: `Unable to inspect existing setup state file: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}

		const payload = Buffer.from(JSON.stringify(state, null, 2), 'utf8');
		if (payload.length > MAX_SETUP_STATE_FILE_BYTES) {
			return {
				status: 'failed',
				reason: `Serialized setup state exceeds ${MAX_SETUP_STATE_FILE_BYTES} byte limit`,
			};
		}
		const tmpPath = path.join(
			realDir,
			`${path.basename(targetContained.realPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
		);
		let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
		if (typeof fs.constants.O_NOFOLLOW === 'number') {
			flags |= fs.constants.O_NOFOLLOW;
		}
		let fd: number | null = null;
		try {
			fd = fs.openSync(tmpPath, flags, 0o600);
			const fstat = fs.fstatSync(fd);
			if (!fstat.isFile()) {
				throw new Error('Setup state temp descriptor is not a regular file');
			}
			let written = 0;
			while (written < payload.length) {
				const n = fs.writeSync(fd, payload, written, payload.length - written);
				if (n <= 0) break;
				written += n;
			}
			fs.fsyncSync(fd);
			fs.closeSync(fd);
			fd = null;
			fs.renameSync(tmpPath, targetContained.realPath);
			if (process.platform !== 'win32') {
				try {
					fs.chmodSync(targetContained.realPath, 0o600);
				} catch {
					// Best-effort permission hardening
				}
			}
			return { status: 'saved' };
		} catch (err) {
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error
				}
			}
			try {
				fs.unlinkSync(tmpPath);
			} catch {
				// Best-effort temp cleanup
			}
			return {
				status: 'failed',
				reason: `Failed to persist setup state file: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	isInstallInFlight(): boolean {
		return this.activeAbortController !== null || this.activeInstallPromise !== null;
	}

	/** True when cancellation was requested and the active setup child is still cleaning up. */
	isInstallStopping(): boolean {
		return this.installCancelling && this.isInstallInFlight();
	}

	/** Resolves immediately when idle, or once the in-flight setup operation and child cleanup settle. */
	waitForInstallCleanup(): Promise<void> {
		return this.activeInstallPromise ?? Promise.resolve();
	}

	/** Cancel any active install/update cleanly via `AbortController` (`stopAll()` safe). */
	cancelInstall(): { cancelled: boolean } {
		if (!this.isInstallInFlight()) {
			return { cancelled: false };
		}
		this.installCancelling = true;
		this.activeAbortController?.abort();
		return { cancelled: true };
	}

	private resolveShimPath(
		env: NodeJS.ProcessEnv,
		platform: NodeJS.Platform = this.platform
	): { ok: true; command: string; prefixArgs: string[] } | { ok: false; reason: string } {
		// On Windows, `install-all.js` writes `crew-flashmob.cmd` (wrapping `node "<script>" %*`).
		// Keep `shell: false`: support native `.exe` executables directly, and for `.cmd` shims
		// validate the wrapper + non-symlink `.js` target and invoke via `node <target>`.
		const shimNames =
			platform === 'win32' ? ['crew-flashmob.exe', 'crew-flashmob.cmd'] : ['crew-flashmob'];
		const localBinDir = path.join(this.homeDir, '.local', 'bin');

		for (const name of shimNames) {
			const localBin = path.join(localBinDir, name);
			const containment = assertPathContainedInRoot(localBin, this.homeDir, {
				allowMissing: true,
			});
			if (!containment.ok) {
				return {
					ok: false,
					reason: `Refused unsafe crew-flashmob shim (${containment.reason}): ${containment.detail}`,
				};
			}
			if (platform === 'win32' && name.endsWith('.cmd')) {
				const cmdRes = resolveWindowsCmdShimTarget(localBin);
				if (cmdRes.ok) {
					return cmdRes;
				}
				if (cmdRes.reason === 'symlink') {
					return {
						ok: false,
						reason: 'Refused symlinked crew-flashmob.cmd shim or target in ~/.local/bin',
					};
				}
				if (cmdRes.reason === 'invalid_shim') {
					return {
						ok: false,
						reason: 'Refused invalid crew-flashmob.cmd shim in ~/.local/bin',
					};
				}
				continue;
			}
			const checked = validateNonSymlinkBinary(localBin, platform);
			if (checked.ok && checked.resolvedPath) {
				return { ok: true, command: checked.resolvedPath, prefixArgs: [] };
			}
			if (checked.reason === 'symlink') {
				return {
					ok: false,
					reason: 'Refused symlinked crew-flashmob shim in ~/.local/bin',
				};
			}
			if (checked.reason === 'not_executable' || checked.reason === 'invalid_path') {
				return {
					ok: false,
					reason: `Refused non-executable or invalid crew-flashmob shim (${checked.reason})`,
				};
			}
		}

		// Probe absolute PATH entries for a regular non-symlink executable (or validated `.cmd` on win32)
		const rawPath = env.PATH ?? env.Path ?? '';
		const delimiter = platform === 'win32' ? ';' : ':';
		let sawSymlinkOnPath = false;
		for (const dir of rawPath.split(delimiter)) {
			if (
				!dir ||
				(!path.isAbsolute(dir) && !(platform === 'win32' && path.win32.isAbsolute(dir)))
			) {
				continue;
			}
			for (const name of shimNames) {
				const candidate = path.join(dir, name);
				if (platform === 'win32' && name.endsWith('.cmd')) {
					const cmdRes = resolveWindowsCmdShimTarget(candidate);
					if (cmdRes.ok) {
						return cmdRes;
					}
					if (cmdRes.reason === 'symlink') {
						sawSymlinkOnPath = true;
					}
					continue;
				}
				const checked = validateNonSymlinkBinary(candidate, platform);
				if (checked.ok && checked.resolvedPath) {
					return { ok: true, command: checked.resolvedPath, prefixArgs: [] };
				}
				if (checked.reason === 'symlink') {
					sawSymlinkOnPath = true;
				}
			}
		}

		// Allow mocked test commandRunners to exercise readiness/validate without planting a real binary,
		// unless an explicit symlink was encountered.
		if (this.runCommand !== runSafeExecFile && !sawSymlinkOnPath) {
			return { ok: true, command: 'crew-flashmob', prefixArgs: [] };
		}

		return {
			ok: false,
			reason: sawSymlinkOnPath
				? 'Refused symlinked crew-flashmob shim on PATH'
				: 'crew-flashmob shim not found in ~/.local/bin or PATH',
		};
	}

	private validateRepoSubpaths(
		reposBase: string,
		repoDir: string,
		options: { requireInstallScript: boolean }
	): void {
		const pathsToCheck: Array<{ label: string; target: string; allowMissing: boolean }> = [
			{ label: 'CrewFlashMob', target: repoDir, allowMissing: !options.requireInstallScript },
			{
				label: 'CrewFlashMob/.git',
				target: path.join(repoDir, '.git'),
				allowMissing: true,
			},
			{
				label: 'CrewFlashMob/scripts',
				target: path.join(repoDir, 'scripts'),
				allowMissing: !options.requireInstallScript,
			},
			{
				label: 'CrewFlashMob/scripts/install-all.js',
				target: path.join(repoDir, 'scripts', 'install-all.js'),
				allowMissing: !options.requireInstallScript,
			},
		];
		for (const item of pathsToCheck) {
			const res = assertPathContainedInRoot(item.target, reposBase, {
				allowMissing: item.allowMissing,
			});
			if (!res.ok) {
				throw new Error(
					`Refused unsafe Crew repository path (${item.label}): ${res.reason} - ${res.detail}`
				);
			}
		}
		const installScript = path.join(repoDir, 'scripts', 'install-all.js');
		try {
			const st = fs.lstatSync(installScript);
			if (st.isSymbolicLink() || !st.isFile()) {
				throw new Error(
					'Refused unsafe Crew repository path (CrewFlashMob/scripts/install-all.js): must be a regular non-symlink file'
				);
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code !== 'ENOENT') {
				throw err;
			}
			if (options.requireInstallScript) {
				throw new Error(
					'Crew repository path missing CrewFlashMob/scripts/install-all.js after git sync'
				);
			}
		}
	}

	private resolveRepoDir(reposDirOverride?: string): string {
		const base = reposDirOverride ? path.resolve(reposDirOverride) : this.defaultReposDir;
		return path.join(base, 'CrewFlashMob');
	}

	/**
	 * Fast, zero-network, strictly read-only readiness probe (board.md Post #19).
	 * Checks prerequisites (`git`, `node >= 18`), `crew-flashmob` CLI & repo checkout,
	 * `$CREW_CONFIG_DIR/registry.json` + installed personas, Maestro-detected harness
	 * sync coverage, Antigravity `1x` skills-only compliance, and informational `ledger.db`.
	 */
	async checkReadiness(
		detectedMaestroProviders?: readonly string[],
		targetOptions?: {
			reposDir?: string;
			expectedPersonaIds?: readonly string[];
			targetHarnesses?: readonly string[];
			antigravityMode?: CrewAntigravityMode;
			signal?: AbortSignal;
		}
	): Promise<CrewSetupReadiness> {
		const checkedAtMs = this.now();
		const env = buildScrubbedChildEnv(process.env, { CREW_CONFIG_DIR: this.configDir });
		const missingComponents: CrewMissingComponent[] = [];

		// 1. Check `git` availability
		const gitCheck = await this.runCommand({
			command: 'git',
			args: ['--version'],
			env,
			shell: false,
			signal: targetOptions?.signal,
			timeoutMs: 5_000,
		});
		const hasGit = gitCheck.exitCode === 0;
		if (!hasGit) {
			missingComponents.push({
				id: 'prereq-git',
				kind: 'prereq',
				label: 'Git CLI',
				detail: 'git was not found on PATH. Install git before running One-Click Crew Setup.',
				required: true,
			});
		}

		// 2. Check standalone `node >= 18` availability (never fall back to embedded Electron Node)
		const nodeCheck = await this.runCommand({
			command: 'node',
			args: ['--version'],
			env,
			shell: false,
			signal: targetOptions?.signal,
			timeoutMs: 5_000,
		});
		const parsedNode =
			nodeCheck.exitCode === 0 ? parseNodeMajor(nodeCheck.stdout) : { major: 0, version: null };
		const hasNode18Plus = nodeCheck.exitCode === 0 && parsedNode.major >= 18;
		if (!hasNode18Plus) {
			missingComponents.push({
				id: 'prereq-node',
				kind: 'prereq',
				label: 'Node.js >= 18',
				detail: `Node.js 18+ is required (detected: ${parsedNode.version ?? 'none'}).`,
				required: true,
			});
		}

		// 3. Check `crew-flashmob` CLI shim (validate non-symlink binary or Windows .cmd target first)
		const persistedState = this.readPersistedSetupState();
		const shimResolution = this.resolveShimPath(env, this.platform);
		const repoDir = this.resolveRepoDir(targetOptions?.reposDir ?? persistedState?.reposDir);
		let cliVersion: string | null = null;
		let cliInstalled = false;
		if (shimResolution.ok) {
			const shimCmd = shimResolution.command;
			const shimPrefixArgs = shimResolution.prefixArgs;
			let cliCheck = await this.runCommand({
				command: shimCmd,
				args: [...shimPrefixArgs, '--version'],
				env,
				shell: false,
				signal: targetOptions?.signal,
				timeoutMs: 5_000,
			});
			cliInstalled = cliCheck.exitCode === 0;
			if (cliInstalled) {
				cliVersion =
					redactCrewText(cliCheck.stdout.trim().split(/\r?\n/)[0] ?? '', {
						preserveNewlines: false,
						redactPaths: false,
					}).text || 'installed';
			} else {
				cliCheck = await this.runCommand({
					command: shimCmd,
					args: [...shimPrefixArgs, '--help'],
					env,
					shell: false,
					signal: targetOptions?.signal,
					timeoutMs: 5_000,
				});
				cliInstalled = cliCheck.exitCode === 0;
				if (cliInstalled) {
					cliVersion = readRepoPackageVersion(repoDir) ?? 'installed';
				}
			}
		}
		if (!cliInstalled) {
			missingComponents.push({
				id: 'missing-cli',
				kind: 'cli',
				label: 'crew-flashmob CLI',
				detail: shimResolution.ok
					? 'crew-flashmob shim not found in ~/.local/bin or PATH.'
					: shimResolution.reason,
				required: true,
			});
		}

		// 4. Check local `CrewFlashMob` repo checkout
		const installAllScript = path.join(repoDir, 'scripts', 'install-all.js');
		const repoInstalled =
			fs.existsSync(installAllScript) || fs.existsSync(path.join(repoDir, 'package.json'));
		if (!repoInstalled) {
			missingComponents.push({
				id: 'missing-repo',
				kind: 'repo',
				label: 'CrewFlashMob Repository',
				detail: `Local CrewFlashMob checkout not found under ${repoDir}.`,
				required: true,
			});
		}

		// 5. Check `$CREW_CONFIG_DIR/registry.json` & installed personas
		const registry = readCrewRegistry({ configDirOverride: this.configDir });
		const installedSet = new Set(registry.installedPersonaIds);
		const expectedPersonaIds =
			targetOptions?.expectedPersonaIds && targetOptions.expectedPersonaIds.length > 0
				? targetOptions.expectedPersonaIds
				: persistedState && persistedState.expectedPersonaIds.length > 0
					? persistedState.expectedPersonaIds
					: CREW_PUBLIC_PERSONA_IDS;
		const missingExpectedPersonas = expectedPersonaIds.filter((id) => !installedSet.has(id));
		const missingFoundingFive = CREW_FOUNDING_FIVE_IDS.filter(
			(id) => expectedPersonaIds.includes(id) && !installedSet.has(id)
		);

		if (!registry.registryJsonPresent && registry.installedPersonaIds.length === 0) {
			missingComponents.push({
				id: 'missing-personas-all',
				kind: 'persona',
				label: `Crew Personas (0/${expectedPersonaIds.length} installed)`,
				detail: `No Crew persona registry found. Missing ${expectedPersonaIds.length} expected persona(s).`,
				required: true,
			});
		} else if (missingExpectedPersonas.length > 0) {
			missingComponents.push({
				id: 'missing-personas-partial',
				kind: 'persona',
				label: `Missing Personas (${missingExpectedPersonas.length}/${expectedPersonaIds.length})`,
				detail: `Missing personas: ${missingExpectedPersonas.join(', ')}${missingFoundingFive.length > 0 ? ` (Founding 5 missing: ${missingFoundingFive.join(', ')})` : ''}.`,
				required: true,
			});
		}

		// 6. Check per-harness sync coverage across targeted/saved/detected providers + Antigravity 1x check
		const detectedProviders = detectedMaestroProviders ?? this.getDetectedProviders?.() ?? [];
		const detectedHarnesses = normalizeDetectedHarnesses(detectedProviders);
		const requiredHarnesses =
			targetOptions?.targetHarnesses && targetOptions.targetHarnesses.length > 0
				? new Set(targetOptions.targetHarnesses.map((h) => h.trim().toLowerCase()))
				: persistedState?.targetHarnesses && persistedState.targetHarnesses.length > 0
					? new Set(persistedState.targetHarnesses.map((h) => h.trim().toLowerCase()))
					: detectedHarnesses;
		const effectiveAntigravityMode =
			targetOptions?.antigravityMode ?? persistedState?.antigravityMode ?? 'skills';
		const antigravityDriftDetected = detectAntigravity4xDrift(this.homeDir);

		const harnesses: CrewHarnessSyncStatus[] = [];
		for (const harnessId of CREW_SUPPORTED_HARNESSES) {
			const detected = detectedHarnesses.has(harnessId);
			const synced = harnessHasCrewInstall(this.homeDir, harnessId);
			const status: CrewHarnessSyncStatus = {
				harnessId,
				detected,
				synced,
				...(harnessId === 'antigravity'
					? { mode: antigravityDriftDetected ? 'agents' : 'skills' }
					: {}),
			};
			harnesses.push(status);

			if (requiredHarnesses.has(harnessId) && !synced) {
				missingComponents.push({
					id: `missing-harness-${harnessId}`,
					kind: 'harness',
					label: `${harnessId} Harness Skills Sync`,
					detail: `Target harness "${harnessId}" does not have Crew persona skills synced.`,
					required: true,
				});
			}
		}

		if (antigravityDriftDetected && effectiveAntigravityMode !== 'agents') {
			missingComponents.push({
				id: 'antigravity-4x-drift',
				kind: 'antigravity_drift',
				label: 'Antigravity 4x Custom-Agent Drift',
				detail:
					'Legacy Crew custom-agent definitions detected under ~/.gemini/antigravity/agents (4x token footprint). Re-sync with --antigravity-mode=skills (1x default).',
				required: true,
			});
		}

		// 7. Optional Crew Desktop ledger.db (informational ONLY; never marks setup incomplete)
		const ledgerPath = path.join(this.configDir, 'ledger.db');
		const ledgerDbPresent = validateSqliteDatabasePath(ledgerPath, {
			allowedRoot: this.configDir,
			mustExist: true,
		}).ok;

		const ready = missingComponents.every((m) => !m.required);

		return {
			ready,
			checkedAtMs,
			hasGit,
			hasNode18Plus,
			nodeVersion: parsedNode.version,
			cliInstalled,
			cliVersion,
			repoInstalled,
			installedPersonaIds: registry.installedPersonaIds,
			expectedPersonaCount: expectedPersonaIds.length,
			harnesses,
			antigravityDriftDetected,
			ledgerDbPresent,
			missingComponents,
		};
	}

	/**
	 * Build the exact fixed `argv` array for `node scripts/install-all.js` (no shell interpolation).
	 */
	buildInstallScriptArgs(
		opts: CrewSetupInstallOptions,
		validatedReposDir: string,
		dryRun: boolean,
		resolvedHarnesses?: readonly string[]
	): string[] {
		const preset = validateCrewSetupPreset(opts.preset);
		const antigravityMode = validateCrewAntigravityMode(opts.antigravityMode ?? 'skills');
		const args: string[] = ['scripts/install-all.js'];

		if (preset === 'founding-5') {
			args.push('--with-personas', '--founding-5');
		} else if (preset === 'custom' && opts.personas && opts.personas.length > 0) {
			const cleanPersonas = opts.personas
				.map((p) => p.trim().toLowerCase())
				.filter((p) => isValidCrewPersonaId(p));
			args.push('--with-personas', '--persona', cleanPersonas.join(','));
		} else if (preset === 'all') {
			args.push('--with-personas');
		} else {
			args.push('--with-personas', '--preset', preset);
		}

		if (!opts.allHarnesses) {
			const targetHarnesses = resolvedHarnesses ?? this.resolveTargetHarnesses(opts);
			if (targetHarnesses.length > 0) {
				args.push('--harness', targetHarnesses.join(','));
			}
		}

		args.push(`--antigravity-mode=${antigravityMode}`);
		args.push('--repos-dir', validatedReposDir);
		args.push('--no-pull');
		if (dryRun) {
			args.push('--dry-run');
		}
		args.push('--json');
		return args;
	}

	private resolveTargetHarnesses(opts: {
		harnesses?: readonly string[];
		allHarnesses?: boolean;
	}): string[] {
		if (opts.allHarnesses) return [...CREW_SUPPORTED_HARNESSES];
		if (opts.harnesses && opts.harnesses.length > 0) {
			const supported = new Set<string>(CREW_SUPPORTED_HARNESSES);
			const validated: string[] = [];
			const unknown: string[] = [];
			for (const raw of opts.harnesses) {
				const h = raw.trim().toLowerCase();
				if (!h || !supported.has(h)) {
					unknown.push(raw);
				} else if (!validated.includes(h)) {
					validated.push(h);
				}
			}
			if (unknown.length > 0) {
				throw new Error(
					`Unknown harness ID(s): ${unknown.join(', ')}. Supported harnesses: ${CREW_SUPPORTED_HARNESSES.join(', ')}`
				);
			}
			return validated;
		}
		const detected = Array.from(normalizeDetectedHarnesses(this.getDetectedProviders?.() ?? []));
		return detected.length > 0 ? detected : ['claude', 'codex', 'antigravity'];
	}

	/**
	 * Pure host-owned dry-run preview returning exact target repos, personas, and harnesses
	 * without executing any untrusted repository scripts or mutating disk.
	 */
	async previewInstall(opts: CrewSetupInstallOptions): Promise<CrewSetupInstallPlan> {
		const preset = validateCrewSetupPreset(opts.preset);
		const antigravityMode = validateCrewAntigravityMode(opts.antigravityMode ?? 'skills');
		const harnessesToConfigure = this.resolveTargetHarnesses(opts);
		const normalizedOpts: CrewSetupInstallOptions = {
			...opts,
			preset,
			antigravityMode,
			...(opts.allHarnesses ? {} : { harnesses: harnessesToConfigure }),
			dryRun: true,
		};

		const reposBase = opts.reposDir ? path.resolve(opts.reposDir) : this.defaultReposDir;
		const dirValidation = validateSafeReposDir(reposBase, { homeDir: this.homeDir });
		if (!dirValidation.ok) {
			throw new Error(`Invalid reposDir: ${dirValidation.reason}`);
		}

		const repoDir = path.join(dirValidation.resolvedPath, 'CrewFlashMob');
		const personasToInstall = resolvePersonasForPreset(preset, opts.personas);
		const shimTarget = path.join(this.homeDir, '.local', 'bin', 'crew-flashmob');

		let repoAlreadyPresent = false;
		try {
			const gitDirStat = fs.lstatSync(path.join(repoDir, '.git'));
			repoAlreadyPresent = !gitDirStat.isSymbolicLink() && gitDirStat.isDirectory();
		} catch {
			repoAlreadyPresent = false;
		}

		const syncStep = repoAlreadyPresent
			? `Fast-forward update ${this.originUrl} in ${repoDir} via hardened git pull --ff-only`
			: `Clone ${this.originUrl} into ${repoDir} via hardened git clone --depth 1`;

		return {
			options: normalizedOpts,
			repoTargetLabel: path.basename(repoDir),
			personasToInstall,
			harnessesToConfigure,
			steps: [
				syncStep,
				`Install ${personasToInstall.length} Crew persona(s) (preset: ${preset}) into ${dirValidation.resolvedPath} (--antigravity-mode=${antigravityMode})`,
				`Install or verify CLI shim at ${shimTarget} and sync skills for harness(es): ${harnessesToConfigure.join(', ')}`,
				'Run crew-flashmob doctor, status, deterministic plan smoke check, and Maestro chaos-drill',
			],
			dryRun: true,
		};
	}

	/**
	 * Host-owned One-Click Installer with single-flight mutex, `AbortController` cancel,
	 * `shell: false`, scrubbed env, hardcoded origin allowlist, and automatic validation.
	 */
	async install(
		opts: CrewSetupInstallOptions,
		onProgress?: (event: CrewSetupProgressEvent) => void
	): Promise<CrewSetupValidationReceipt> {
		if (this.activeAbortController || this.activeInstallPromise) {
			throw new Error(
				this.installCancelling
					? 'Previous Crew setup operation is still stopping; wait for cleanup to complete'
					: 'A Crew setup operation is already in progress'
			);
		}

		assertAllowedCrewOriginUrl(this.originUrl);

		const preset = validateCrewSetupPreset(opts.preset);
		const antigravityMode = validateCrewAntigravityMode(opts.antigravityMode ?? 'skills');
		const targetHarnesses = this.resolveTargetHarnesses(opts);

		const reposBase = opts.reposDir ? path.resolve(opts.reposDir) : this.defaultReposDir;
		const dirValidation = validateSafeReposDir(reposBase, { homeDir: this.homeDir });
		if (!dirValidation.ok) {
			throw new Error(`Refused unsafe reposDir: ${dirValidation.reason}`);
		}

		const effectiveOpts: CrewSetupInstallOptions = {
			...opts,
			preset,
			antigravityMode,
			...(opts.allHarnesses ? {} : { harnesses: targetHarnesses }),
		};

		if (effectiveOpts.dryRun) {
			const plan = await this.previewInstall(effectiveOpts);
			return this.validate({
				reposDir: dirValidation.resolvedPath,
				expectedPersonaIds: plan.personasToInstall,
				targetHarnesses,
				antigravityMode,
			});
		}

		const controller = new AbortController();
		let settleActiveInstall!: () => void;
		const activeInstallPromise = new Promise<void>((resolvePromise) => {
			settleActiveInstall = resolvePromise;
		});
		this.activeAbortController = controller;
		this.activeInstallPromise = activeInstallPromise;
		this.installCancelling = false;
		const logBuffer = new BoundedSetupLogBuffer();
		const env = buildScrubbedChildEnv(process.env, { CREW_CONFIG_DIR: this.configDir });

		const emit = (
			phase: CrewSetupPhase,
			percent: number,
			stepLabel: string,
			error?: string
		): void => {
			onProgress?.({
				phase,
				percent,
				stepLabel,
				logTail: logBuffer.tail(),
				timestampMs: this.now(),
				...(error
					? { error: redactCrewText(error, { preserveNewlines: false, redactPaths: false }).text }
					: {}),
			});
		};

		try {
			emit('checking', 5, 'Checking prerequisites and target paths');
			const repoDir = path.join(dirValidation.resolvedPath, 'CrewFlashMob');

			if (controller.signal.aborted) {
				emit('cancelled', 0, 'Setup cancelled');
				throw new Error('Crew setup cancelled by user');
			}

			// Step 1: Validate target subpaths, then clone or fast-forward update CrewFlashMob
			emit('downloading', 20, 'Downloading CrewFlashMob from allowlisted HTTPS origin');
			fs.mkdirSync(dirValidation.resolvedPath, { recursive: true });
			const postMkdirValidation = validateSafeReposDir(dirValidation.resolvedPath, {
				homeDir: this.homeDir,
			});
			if (!postMkdirValidation.ok) {
				throw new Error(`Refused unsafe reposDir: ${postMkdirValidation.reason}`);
			}
			this.validateRepoSubpaths(dirValidation.resolvedPath, repoDir, {
				requireInstallScript: false,
			});

			let repoExists = false;
			try {
				const gitStat = fs.lstatSync(path.join(repoDir, '.git'));
				repoExists = !gitStat.isSymbolicLink() && gitStat.isDirectory();
			} catch {
				repoExists = false;
			}

			const hardenedGitFlags = buildHardenedGitFlags();
			const gitArgs = repoExists
				? [...hardenedGitFlags, '-C', repoDir, 'pull', '--ff-only', this.originUrl]
				: [...hardenedGitFlags, 'clone', '--depth', '1', this.originUrl, repoDir];

			const gitRes = await this.runCommand({
				command: 'git',
				args: gitArgs,
				env,
				shell: false,
				signal: controller.signal,
				timeoutMs: 120_000,
			});
			logBuffer.append(gitRes.stdout);
			logBuffer.append(gitRes.stderr);

			if (gitRes.cancelled || controller.signal.aborted) {
				emit('cancelled', 20, 'Setup cancelled during download');
				throw new Error('Crew setup cancelled by user');
			}
			if (gitRes.exitCode !== 0) {
				const detail = summarizeInstallFailure(gitRes);
				const baseMsg = `git ${repoExists ? 'pull' : 'clone'} failed (exit ${gitRes.exitCode})`;
				const errMsg = detail ? `${baseMsg}: ${detail}` : baseMsg;
				emit('failed', 20, baseMsg, errMsg);
				throw new Error(errMsg);
			}

			// Verify existing checkouts match the fetched allowlisted revision with no local
			// divergence or working-tree modifications before executing repository installer code.
			if (repoExists) {
				const ancestorRes = await this.runCommand({
					command: 'git',
					args: [
						...hardenedGitFlags,
						'-C',
						repoDir,
						'merge-base',
						'--is-ancestor',
						'HEAD',
						'FETCH_HEAD',
					],
					env,
					shell: false,
					signal: controller.signal,
					timeoutMs: 30_000,
				});
				if (ancestorRes.cancelled || controller.signal.aborted) {
					emit('cancelled', 25, 'Setup cancelled during revision verification');
					throw new Error('Crew setup cancelled by user');
				}
				if (ancestorRes.exitCode !== 0) {
					const errMsg =
						'Refused to run installer from diverged local CrewFlashMob checkout (HEAD is ahead of or diverged from allowlisted FETCH_HEAD).';
					emit('failed', 25, 'Checkout revision mismatch', errMsg);
					throw new Error(errMsg);
				}

				const diffRes = await this.runCommand({
					command: 'git',
					args: [...hardenedGitFlags, '-C', repoDir, 'diff', '--quiet', 'FETCH_HEAD', '--'],
					env,
					shell: false,
					signal: controller.signal,
					timeoutMs: 30_000,
				});
				if (diffRes.cancelled || controller.signal.aborted) {
					emit('cancelled', 25, 'Setup cancelled during working-tree verification');
					throw new Error('Crew setup cancelled by user');
				}
				if (diffRes.exitCode !== 0) {
					const errMsg =
						'Refused to run installer from modified CrewFlashMob working tree (local changes detected against fetched revision).';
					emit('failed', 25, 'Working tree modified', errMsg);
					throw new Error(errMsg);
				}

				const statusRes = await this.runCommand({
					command: 'git',
					args: [
						...hardenedGitFlags,
						'-C',
						repoDir,
						'status',
						'--porcelain',
						'--untracked-files=normal',
					],
					env,
					shell: false,
					signal: controller.signal,
					timeoutMs: 30_000,
				});
				if (statusRes.cancelled || controller.signal.aborted) {
					emit('cancelled', 25, 'Setup cancelled during working-tree verification');
					throw new Error('Crew setup cancelled by user');
				}
				const hasDirtyStatus =
					statusRes.exitCode !== 0 || /^[ MADRCU?!]{2} /m.test(statusRes.stdout);
				if (hasDirtyStatus) {
					const errMsg =
						'Refused to run installer from unclean CrewFlashMob working tree (local or untracked files detected).';
					emit('failed', 25, 'Working tree unclean', errMsg);
					throw new Error(errMsg);
				}
			}

			// Re-verify all repository subpaths after git sync before invoking node
			this.validateRepoSubpaths(dirValidation.resolvedPath, repoDir, {
				requireInstallScript: this.runCommand === runSafeExecFile,
			});

			// Step 2: Run host-owned `node scripts/install-all.js` with fixed argv (`shell: false`)
			emit('installing_personas', 50, 'Installing Crew personas and CLI shim');
			const installArgs = this.buildInstallScriptArgs(
				effectiveOpts,
				dirValidation.resolvedPath,
				false,
				targetHarnesses
			);
			const installRes = await this.runCommand({
				command: 'node',
				args: installArgs,
				cwd: repoDir,
				env,
				shell: false,
				signal: controller.signal,
				timeoutMs: 180_000,
			});
			logBuffer.append(installRes.stdout);
			logBuffer.append(installRes.stderr);

			if (installRes.cancelled || controller.signal.aborted) {
				emit('cancelled', 50, 'Setup cancelled during persona install');
				throw new Error('Crew setup cancelled by user');
			}
			if (installRes.exitCode !== 0) {
				const detail = summarizeInstallFailure(installRes);
				const baseMsg = `Crew installer script failed (exit ${installRes.exitCode})`;
				const errMsg = detail ? `${baseMsg}: ${detail}` : baseMsg;
				if (detail) {
					logBuffer.append(`ERROR: ${detail}`);
				}
				emit('failed', 50, baseMsg, errMsg);
				throw new Error(errMsg);
			}

			emit('configuring_harnesses', 75, 'Configured harness skills and verified shims');

			// Step 3: Post-install end-to-end validation scoped to the targets the user chose
			emit('validating', 88, 'Running crew-flashmob doctor, status, plan, and chaos-drill');
			const expectedPersonaIds = resolvePersonasForPreset(preset, effectiveOpts.personas);
			const receipt = await this.validate({
				signal: controller.signal,
				reposDir: dirValidation.resolvedPath,
				expectedPersonaIds,
				targetHarnesses,
				antigravityMode,
			});
			if (controller.signal.aborted) {
				emit('cancelled', 88, 'Setup cancelled during validation');
				throw new Error('Crew setup cancelled by user');
			}

			// Persist installed setup targets so subsequent mount probes, Re-check, and restarts
			// validate against the exact preset/personas the user installed (e.g. Founding 5).
			if (receipt.passed || receipt.readiness.ready) {
				const pendingState: PersistedCrewSetupState = {
					version: 1,
					preset,
					expectedPersonaIds: [...expectedPersonaIds],
					targetHarnesses: [...targetHarnesses],
					antigravityMode,
					reposDir: dirValidation.resolvedPath,
					updatedAtMs: this.now(),
				};
				const persistRes = this.persistSetupState(pendingState);
				if (persistRes.status === 'failed') {
					this.pendingUnsavedSetupState = pendingState;
					const persistCheck: CrewSetupValidationCheck = {
						id: 'setup_state_persist',
						label: 'Persist Crew setup targets',
						passed: false,
						detail: persistRes.reason,
					};
					const failedReceipt: CrewSetupValidationReceipt = {
						...receipt,
						passed: false,
						checks: [...receipt.checks, persistCheck],
						readiness: {
							...receipt.readiness,
							ready: false,
							missingComponents: [
								...receipt.readiness.missingComponents,
								{
									id: 'setup-state-persist-failed',
									kind: 'prereq',
									label: 'Save Selected Setup Targets',
									detail: persistRes.reason,
									required: true,
								},
							],
						},
						summary: `Crew installed, but saving selected setup targets failed: ${persistRes.reason}`,
					};
					emit(
						'failed',
						100,
						'Crew installed, but saving selected setup targets failed',
						failedReceipt.summary
					);
					return failedReceipt;
				}
				this.pendingUnsavedSetupState = null;
			}

			emit(
				receipt.passed ? 'ready' : 'failed',
				100,
				receipt.passed ? 'Crew setup verified ready' : 'Crew setup finished with validation issues',
				receipt.passed ? undefined : receipt.summary
			);
			return receipt;
		} finally {
			this.activeAbortController = null;
			this.installCancelling = false;
			this.activeInstallPromise = null;
			settleActiveInstall();
		}
	}

	/**
	 * Fast-forward update an existing CrewFlashMob installation and re-sync harnesses.
	 */
	async update(
		opts: CrewSetupUpdateOptions = {},
		onProgress?: (event: CrewSetupProgressEvent) => void
	): Promise<CrewSetupValidationReceipt> {
		const persistedState = this.readPersistedSetupState();
		const preservedPreset = persistedState?.preset ?? 'all';
		return this.install(
			{
				preset: preservedPreset,
				...(preservedPreset === 'custom' && persistedState?.expectedPersonaIds
					? { personas: persistedState.expectedPersonaIds }
					: {}),
				harnesses: opts.harnesses ?? persistedState?.targetHarnesses,
				allHarnesses: opts.allHarnesses,
				antigravityMode: opts.antigravityMode ?? persistedState?.antigravityMode ?? 'skills',
				reposDir: opts.reposDir ?? persistedState?.reposDir,
				dryRun: opts.dryRun,
			},
			onProgress
		);
	}

	/**
	 * End-to-end validation: runs `crew-flashmob doctor --json`, `crew-flashmob status --json`,
	 * deterministic `crew-flashmob plan --json` smoke check, and Maestro's `chaos-drill`.
	 */
	async validate(
		options: {
			signal?: AbortSignal;
			reposDir?: string;
			expectedPersonaIds?: readonly string[];
			targetHarnesses?: readonly string[];
			antigravityMode?: CrewAntigravityMode;
		} = {}
	): Promise<CrewSetupValidationReceipt> {
		const validatedAtMs = this.now();
		const env = buildScrubbedChildEnv(process.env, { CREW_CONFIG_DIR: this.configDir });
		const shimResolution = this.resolveShimPath(env, this.platform);
		const checks: CrewSetupValidationCheck[] = [];

		// If a prior install failed to save selected targets, retry saving them without reinstalling.
		let pendingPersistFailure: string | null = null;
		if (this.pendingUnsavedSetupState) {
			const retryRes = this.retryPersistSetupState();
			if (!retryRes.ok) {
				pendingPersistFailure = retryRes.reason ?? 'Failed to persist setup state file';
				checks.push({
					id: 'setup_state_persist',
					label: 'Persist Crew setup targets',
					passed: false,
					detail: pendingPersistFailure,
				});
			} else if (retryRes.saved) {
				checks.push({
					id: 'setup_state_persist',
					label: 'Persist Crew setup targets',
					passed: true,
					detail: 'Saved selected setup targets on retry',
				});
			}
		}

		if (!shimResolution.ok) {
			checks.push(
				{
					id: 'doctor',
					label: 'crew-flashmob doctor',
					passed: false,
					detail: shimResolution.reason,
				},
				{
					id: 'status',
					label: 'crew-flashmob status',
					passed: false,
					detail: shimResolution.reason,
				},
				{
					id: 'plan_smoke',
					label: 'crew-flashmob plan smoke check',
					passed: false,
					detail: shimResolution.reason,
				}
			);
		} else {
			const shimCmd = shimResolution.command;
			const shimPrefixArgs = shimResolution.prefixArgs;
			// 1. `crew-flashmob doctor --json`
			const doctorRes = await this.runCommand({
				command: shimCmd,
				args: [...shimPrefixArgs, 'doctor', '--json'],
				env,
				shell: false,
				signal: options.signal,
				timeoutMs: 30_000,
			});
			checks.push(parseValidationJsonCheck('doctor', 'crew-flashmob doctor', doctorRes));

			// 2. `crew-flashmob status --json`
			const statusRes = await this.runCommand({
				command: shimCmd,
				args: [...shimPrefixArgs, 'status', '--json'],
				env,
				shell: false,
				signal: options.signal,
				timeoutMs: 30_000,
			});
			checks.push(parseValidationJsonCheck('status', 'crew-flashmob status', statusRes));

			// 3. Deterministic `crew-flashmob plan --json` smoke check via valid stdin FlashmobRequest
			const planRes = await this.runCommand({
				command: shimCmd,
				args: [...shimPrefixArgs, 'plan', '--json'],
				stdin: PLAN_SMOKE_REQUEST_JSON,
				env,
				shell: false,
				signal: options.signal,
				timeoutMs: 30_000,
			});
			checks.push(
				parseValidationJsonCheck('plan_smoke', 'crew-flashmob plan smoke check', planRes)
			);
		}

		// 4. Optional Maestro `chaos-drill`
		let chaosDrill: CrewChaosDrillReport | null = null;
		if (this.runChaosDrill) {
			chaosDrill = await this.runChaosDrill();
			checks.push({
				id: 'chaos_drill',
				label: 'Maestro Crew Chaos Drill',
				passed: chaosDrill.passed,
				detail: redactCrewText(chaosDrill.summary, {
					preserveNewlines: false,
					redactPaths: false,
				}).text,
			});
		}

		const readiness = await this.checkReadiness(undefined, {
			reposDir: options.reposDir,
			expectedPersonaIds: options.expectedPersonaIds,
			targetHarnesses: options.targetHarnesses,
			antigravityMode: options.antigravityMode,
			signal: options.signal,
		});
		if (pendingPersistFailure) {
			readiness.ready = false;
			readiness.missingComponents.push({
				id: 'setup-state-persist-failed',
				kind: 'prereq',
				label: 'Save Selected Setup Targets',
				detail: pendingPersistFailure,
				required: true,
			});
		}
		const allChecksPassed = checks.every((c) => c.passed);
		const passed = allChecksPassed && readiness.ready;
		const passedCount = checks.filter((c) => c.passed).length;
		const summary = passed
			? `Verified Ready (${passedCount}/${checks.length} validation checks passed).`
			: `Validation incomplete (${passedCount}/${checks.length} checks passed; ${readiness.missingComponents.length} missing component(s)).`;

		return {
			passed,
			validatedAtMs,
			checks,
			readiness,
			chaosDrill,
			summary,
		};
	}
}

function parseValidationJsonCheck(
	id: string,
	label: string,
	res: CrewExecFileResult
): CrewSetupValidationCheck {
	const requireStructuredPlan = id === 'plan_smoke';
	if (res.exitCode !== 0) {
		const errDetail = redactCrewText((res.stderr || res.stdout || `exit ${res.exitCode}`).trim(), {
			preserveNewlines: false,
			redactPaths: false,
		}).text.slice(0, 200);
		return { id, label, passed: false, detail: errDetail || `Failed (exit ${res.exitCode})` };
	}
	const trimmedStdout = res.stdout.trim();
	if (requireStructuredPlan && trimmedStdout.length === 0) {
		return {
			id,
			label,
			passed: false,
			detail: 'crew-flashmob plan --json exited 0 without producing plan output',
		};
	}
	try {
		const parsed = JSON.parse(trimmedStdout) as unknown;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			if (requireStructuredPlan) {
				return {
					id,
					label,
					passed: false,
					detail: 'crew-flashmob plan --json did not return a JSON object',
				};
			}
			return { id, label, passed: true, detail: 'ok' };
		}
		const rec = parsed as Record<string, unknown>;
		const explicitOk = rec.ok ?? rec.passed ?? rec.ready;
		const hasPlanShape =
			Array.isArray(rec.members) ||
			Array.isArray(rec.waves) ||
			Array.isArray(rec.slices) ||
			Array.isArray(rec.personas) ||
			explicitOk === true;
		if (requireStructuredPlan && !hasPlanShape) {
			return {
				id,
				label,
				passed: false,
				detail: 'crew-flashmob plan --json output missing expected plan fields',
			};
		}
		const passed = explicitOk === undefined ? true : Boolean(explicitOk);
		const rawSummary =
			typeof rec.summary === 'string'
				? rec.summary
				: typeof rec.status === 'string'
					? rec.status
					: Array.isArray(rec.personas)
						? `${rec.personas.length} persona(s) registered`
						: Array.isArray(rec.members)
							? `${rec.members.length} member(s) planned`
							: passed
								? 'ok'
								: 'check reported failure';
		return {
			id,
			label,
			passed,
			detail: redactCrewText(rawSummary, {
				preserveNewlines: false,
				redactPaths: false,
			}).text.slice(0, 200),
		};
	} catch {
		if (requireStructuredPlan) {
			return {
				id,
				label,
				passed: false,
				detail: 'crew-flashmob plan --json did not return valid JSON plan output',
			};
		}
		return {
			id,
			label,
			passed: true,
			detail: redactCrewText(trimmedStdout || 'ok', {
				preserveNewlines: false,
				redactPaths: false,
			}).text.slice(0, 200),
		};
	}
}
