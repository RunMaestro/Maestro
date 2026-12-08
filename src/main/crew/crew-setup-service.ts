/**
 * Phase 2E: Electron-Free Enablement Readiness Probe & Host-Owned One-Click Installer
 * Service for Maestro Crew (`src/main/crew/crew-setup-service.ts`).
 *
 * Implements board.md Post #19 & Post #18 (EdgeLord Floors #2 & #4):
 * - 100% Electron-free (shared by Electron main and `maestro-cli crew setup ...`).
 * - `checkReadiness(detectedMaestroProviders)`: fast, zero-network, strictly read-only probe.
 *   Never downloads repos or mutates disk on enable.
 * - `previewInstall(opts)`: invokes `node scripts/install-all.js --dry-run --json` (or computes
 *   pre-clone preview when CrewFlashMob is not cloned yet) without mutating disk.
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

import { execFile } from 'child_process';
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
import { redactCrewText } from './dlp-redactor';
import { resolveCrewConfigDir } from './ingestors/crew-ledger-reader';
import { readCrewRegistry } from './ingestors/crew-registry-reader';
import { validateSqliteDatabasePath } from './path-safety';

// ---------------------------------------------------------------------------
// Constants & Hardcoded Allowlists
// ---------------------------------------------------------------------------

/** Hardcoded HTTPS origin allowlist for CrewFlashMob (board.md Post #19). */
export const ALLOWED_CREW_FLASHMOB_ORIGIN =
	'https://github.com/openasocket/CrewFlashMob.git' as const;

export const ALLOWED_CREW_ORIGINS: readonly string[] = [ALLOWED_CREW_FLASHMOB_ORIGIN];

/** Environment variables stripped from every child process to block loader/hook injection. */
const DANGEROUS_CHILD_ENV_VARS = new Set([
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	'DYLD_INSERT_LIBRARIES',
	'DYLD_LIBRARY_PATH',
	'DYLD_FRAMEWORK_PATH',
	'NODE_OPTIONS',
	'NODE_EXTRA_CA_CERTS',
	'BASH_ENV',
	'ENV',
	'PROMPT_COMMAND',
	'CDPATH',
	'GIT_SSH_COMMAND',
	'GIT_PROXY_COMMAND',
	'GIT_EXEC_PATH',
	'GIT_TEMPLATE_DIR',
	'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT',
	'GIT_ASKPASS',
	'SSH_ASKPASS',
]);

/** Forbidden system root prefixes that `--repos-dir` must never target. */
const FORBIDDEN_SYSTEM_PREFIXES_POSIX = [
	'/etc',
	'/usr',
	'/bin',
	'/sbin',
	'/lib',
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
}

export type CrewCommandRunner = (request: CrewExecFileRequest) => Promise<CrewExecFileResult>;

export interface CrewSetupServiceOptions {
	homeDir?: string;
	configDirOverride?: string | null;
	reposDirOverride?: string | null;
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
 * Build a scrubbed environment for child processes (`git`, `node`, `crew-flashmob`),
 * stripping dynamic linker, Node loader, shell hook, and git hook/config injection vars.
 */
export function buildScrubbedChildEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	extraEnv: Record<string, string> = {}
): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (DANGEROUS_CHILD_ENV_VARS.has(upper)) continue;
		if (upper.startsWith('GIT_CONFIG_KEY_') || upper.startsWith('GIT_CONFIG_VALUE_')) continue;
		clean[key] = value;
	}
	clean.GIT_TERMINAL_PROMPT = '0';
	for (const [key, value] of Object.entries(extraEnv)) {
		clean[key] = value;
	}
	return clean;
}

/**
 * Validate a target `reposDir` path:
 * - Rejects null bytes, root `/` or drive roots, and forbidden system prefixes.
 * - Walks every existing path segment with `lstatSync` to reject symlinks (O_NOFOLLOW semantics).
 * - Confirms realpath containment of existing ancestor.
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

	const lowered = resolved.toLowerCase();
	if (platform === 'win32') {
		for (const prefix of FORBIDDEN_SYSTEM_PREFIXES_WIN) {
			if (lowered === prefix || lowered.startsWith(`${prefix}\\`)) {
				return { ok: false, reason: `reposDir targets forbidden system path (${prefix})` };
			}
		}
	} else {
		for (const prefix of FORBIDDEN_SYSTEM_PREFIXES_POSIX) {
			if (lowered === prefix || lowered.startsWith(`${prefix}/`)) {
				return { ok: false, reason: `reposDir targets forbidden system path (${prefix})` };
			}
		}
	}

	// Walk segments from homeDir (if under homeDir) or root down to resolved, rejecting symlinks
	// Note: on macOS `/var` -> `/private/var` is a standard OS symlink above user/tmp dirs, so we
	// check the user-controlled suffix starting from the nearest existing realpath anchor or homeDir.
	const homeDir = path.resolve(options.homeDir ?? os.homedir());
	const tmpDir = path.resolve(os.tmpdir());

	let walkStart = parsed.root;
	let realAnchor: string | null = null;
	for (const anchor of [homeDir, tmpDir]) {
		try {
			const realA = fs.realpathSync(anchor);
			if (resolved === anchor || resolved.startsWith(`${anchor}${path.sep}`)) {
				walkStart = anchor;
				realAnchor = realA;
				break;
			}
			if (resolved === realA || resolved.startsWith(`${realA}${path.sep}`)) {
				walkStart = realA;
				realAnchor = realA;
				break;
			}
		} catch {
			// Ignore missing anchor
		}
	}

	const rel = path.relative(walkStart, resolved);
	const segments = rel ? rel.split(path.sep).filter((s) => s.length > 0 && s !== '.') : [];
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
	if (realAnchor) {
		try {
			const realTarget = fs.realpathSync(resolved);
			if (realTarget !== realAnchor && !realTarget.startsWith(`${realAnchor}${path.sep}`)) {
				return { ok: false, reason: 'Resolved reposDir escapes allowed base directory' };
			}
		} catch {
			// Target does not exist yet
		}
	}

	return { ok: true, resolvedPath: resolved };
}

/**
 * Default safe host-owned `execFile` runner enforcing `shell: false` and `AbortSignal`.
 */
export function runSafeExecFile(request: CrewExecFileRequest): Promise<CrewExecFileResult> {
	return new Promise((resolvePromise) => {
		const child = execFile(
			request.command,
			[...request.args],
			{
				cwd: request.cwd,
				env: request.env,
				shell: false,
				signal: request.signal,
				timeout: request.timeoutMs ?? 120_000,
				maxBuffer: MAX_SETUP_LOG_TAIL_BYTES * 2,
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
				const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
				if (!error) {
					resolvePromise({ exitCode: 0, stdout: outStr, stderr: errStr });
					return;
				}
				const errObj = error as NodeJS.ErrnoException & {
					code?: number | string;
					killed?: boolean;
				};
				const cancelled =
					request.signal?.aborted === true ||
					errObj.name === 'AbortError' ||
					errObj.code === 'ABORT_ERR';
				const exitCode = typeof errObj.code === 'number' ? errObj.code : 1;
				resolvePromise({
					exitCode,
					stdout: outStr,
					stderr: errStr || error.message,
					cancelled,
				});
			}
		);
		if (request.stdin !== undefined && child.stdin) {
			child.stdin.end(request.stdin, 'utf8');
		}
		child.on('error', () => {
			// Handled via execFile callback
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
	private readonly originUrl: string;
	private readonly runCommand: CrewCommandRunner;
	private readonly getDetectedProviders?: () => readonly string[];
	private readonly runChaosDrill?: () => Promise<CrewChaosDrillReport> | CrewChaosDrillReport;
	private readonly now: () => number;

	/** Single-flight mutex + AbortController for active install/update. */
	private activeAbortController: AbortController | null = null;

	constructor(options: CrewSetupServiceOptions = {}) {
		this.homeDir = path.resolve(options.homeDir ?? os.homedir());
		this.configDir = resolveCrewConfigDir(options.configDirOverride);
		this.defaultReposDir = options.reposDirOverride
			? path.resolve(options.reposDirOverride)
			: path.join(this.homeDir, '.local', 'share', 'crew-flashmob', 'repos');
		this.originUrl = assertAllowedCrewOriginUrl(options.originUrl ?? ALLOWED_CREW_FLASHMOB_ORIGIN);
		this.runCommand = options.commandRunner ?? runSafeExecFile;
		this.getDetectedProviders = options.getDetectedProviders;
		this.runChaosDrill = options.runChaosDrill;
		this.now = options.now ?? (() => Date.now());
	}

	isInstallInFlight(): boolean {
		return this.activeAbortController !== null;
	}

	/** Cancel any active install/update cleanly via `AbortController` (`stopAll()` safe). */
	cancelInstall(): { cancelled: boolean } {
		if (!this.activeAbortController) {
			return { cancelled: false };
		}
		this.activeAbortController.abort();
		return { cancelled: true };
	}

	private resolveShimPath(): string {
		const localBin = path.join(this.homeDir, '.local', 'bin', 'crew-flashmob');
		if (fs.existsSync(localBin)) return localBin;
		return 'crew-flashmob';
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
	async checkReadiness(detectedMaestroProviders?: readonly string[]): Promise<CrewSetupReadiness> {
		const checkedAtMs = this.now();
		const env = buildScrubbedChildEnv();
		const missingComponents: CrewMissingComponent[] = [];

		// 1. Check `git` availability
		const gitCheck = await this.runCommand({
			command: 'git',
			args: ['--version'],
			env,
			shell: false,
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

		// 2. Check `node >= 18` availability
		const nodeCheck = await this.runCommand({
			command: 'node',
			args: ['--version'],
			env,
			shell: false,
			timeoutMs: 5_000,
		});
		const parsedNode =
			nodeCheck.exitCode === 0
				? parseNodeMajor(nodeCheck.stdout)
				: parseNodeMajor(process.versions.node ?? '');
		const hasNode18Plus = parsedNode.major >= 18;
		if (!hasNode18Plus) {
			missingComponents.push({
				id: 'prereq-node',
				kind: 'prereq',
				label: 'Node.js >= 18',
				detail: `Node.js 18+ is required (detected: ${parsedNode.version ?? 'none'}).`,
				required: true,
			});
		}

		// 3. Check `crew-flashmob` CLI shim (try `--version`; real CLI uses `--help` and exits 1 on `--version`)
		const shimCmd = this.resolveShimPath();
		const repoDir = this.resolveRepoDir();
		let cliCheck = await this.runCommand({
			command: shimCmd,
			args: ['--version'],
			env,
			shell: false,
			timeoutMs: 5_000,
		});
		let cliVersion: string | null = null;
		let cliInstalled = cliCheck.exitCode === 0;
		if (cliInstalled) {
			cliVersion =
				redactCrewText(cliCheck.stdout.trim().split(/\r?\n/)[0] ?? '', {
					preserveNewlines: false,
					redactPaths: false,
				}).text || 'installed';
		} else {
			cliCheck = await this.runCommand({
				command: shimCmd,
				args: ['--help'],
				env,
				shell: false,
				timeoutMs: 5_000,
			});
			cliInstalled = cliCheck.exitCode === 0;
			if (cliInstalled) {
				cliVersion = readRepoPackageVersion(repoDir) ?? 'installed';
			}
		}
		if (!cliInstalled) {
			missingComponents.push({
				id: 'missing-cli',
				kind: 'cli',
				label: 'crew-flashmob CLI',
				detail: 'crew-flashmob shim not found in ~/.local/bin or PATH.',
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
				detail:
					'Local CrewFlashMob checkout not found under ~/.local/share/crew-flashmob/repos/CrewFlashMob.',
				required: true,
			});
		}

		// 5. Check `$CREW_CONFIG_DIR/registry.json` & installed personas
		const registry = readCrewRegistry({ configDirOverride: this.configDir });
		const installedSet = new Set(registry.installedPersonaIds);
		const missingPublicPersonas = CREW_PUBLIC_PERSONA_IDS.filter((id) => !installedSet.has(id));
		const missingFoundingFive = CREW_FOUNDING_FIVE_IDS.filter((id) => !installedSet.has(id));

		if (!registry.registryJsonPresent && registry.installedPersonaIds.length === 0) {
			missingComponents.push({
				id: 'missing-personas-all',
				kind: 'persona',
				label: `Crew Personas (0/${CREW_PUBLIC_PERSONA_IDS.length} installed)`,
				detail: `No Crew persona registry found. Missing Founding 5 (${CREW_FOUNDING_FIVE_IDS.join(', ')}) and all ${CREW_PUBLIC_PERSONA_IDS.length} public personas.`,
				required: true,
			});
		} else if (missingPublicPersonas.length > 0) {
			missingComponents.push({
				id: 'missing-personas-partial',
				kind: 'persona',
				label: `Missing Personas (${missingPublicPersonas.length}/${CREW_PUBLIC_PERSONA_IDS.length})`,
				detail: `Missing personas: ${missingPublicPersonas.join(', ')}${missingFoundingFive.length > 0 ? ` (Founding 5 missing: ${missingFoundingFive.join(', ')})` : ''}.`,
				required: true,
			});
		}

		// 6. Check per-harness sync coverage across Maestro-detected providers + Antigravity 1x check
		const detectedProviders = detectedMaestroProviders ?? this.getDetectedProviders?.() ?? [];
		const detectedHarnesses = normalizeDetectedHarnesses(detectedProviders);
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

			if (detected && !synced) {
				missingComponents.push({
					id: `missing-harness-${harnessId}`,
					kind: 'harness',
					label: `${harnessId} Harness Skills Sync`,
					detail: `Detected local harness "${harnessId}" does not have Crew persona skills synced.`,
					required: true,
				});
			}
		}

		if (antigravityDriftDetected) {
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
		const ledgerDbPresent = validateSqliteDatabasePath(ledgerPath, { mustExist: true }).ok;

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
			expectedPersonaCount: CREW_PUBLIC_PERSONA_IDS.length,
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
		dryRun: boolean
	): string[] {
		const args: string[] = ['scripts/install-all.js'];
		const antigravityMode: CrewAntigravityMode = opts.antigravityMode ?? 'skills';

		if (opts.preset === 'founding-5') {
			args.push('--with-personas', '--founding-5');
		} else if (opts.preset === 'custom' && opts.personas && opts.personas.length > 0) {
			const cleanPersonas = opts.personas
				.map((p) => p.trim().toLowerCase())
				.filter((p) => isValidCrewPersonaId(p));
			args.push('--with-personas', '--persona', cleanPersonas.join(','));
		} else if (opts.preset === 'all') {
			args.push('--with-personas');
		} else {
			args.push('--with-personas', '--preset', opts.preset);
		}

		if (!opts.allHarnesses) {
			const targetHarnesses = this.resolveTargetHarnesses(opts);
			if (targetHarnesses.length > 0) {
				args.push('--harness', targetHarnesses.join(','));
			}
		}

		args.push(`--antigravity-mode=${antigravityMode}`);
		args.push('--repos-dir', validatedReposDir);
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
			return opts.harnesses
				.map((h) => h.trim().toLowerCase())
				.filter((h) => (CREW_SUPPORTED_HARNESSES as readonly string[]).includes(h));
		}
		const detected = Array.from(normalizeDetectedHarnesses(this.getDetectedProviders?.() ?? []));
		return detected.length > 0 ? detected : ['claude', 'codex', 'antigravity'];
	}

	/**
	 * Dry-run preview returning exact target repos, personas, and harnesses without mutating disk.
	 */
	async previewInstall(opts: CrewSetupInstallOptions): Promise<CrewSetupInstallPlan> {
		const antigravityMode: CrewAntigravityMode = opts.antigravityMode ?? 'skills';
		const normalizedOpts: CrewSetupInstallOptions = {
			...opts,
			antigravityMode,
			dryRun: true,
		};

		const reposBase = opts.reposDir ? path.resolve(opts.reposDir) : this.defaultReposDir;
		const dirValidation = validateSafeReposDir(reposBase, { homeDir: this.homeDir });
		if (!dirValidation.ok) {
			throw new Error(`Invalid reposDir: ${dirValidation.reason}`);
		}

		const repoDir = path.join(dirValidation.resolvedPath, 'CrewFlashMob');
		const personasToInstall = resolvePersonasForPreset(opts.preset, opts.personas);
		const harnessesToConfigure = this.resolveTargetHarnesses(opts);
		const installScript = path.join(repoDir, 'scripts', 'install-all.js');

		if (fs.existsSync(installScript)) {
			const argv = this.buildInstallScriptArgs(normalizedOpts, dirValidation.resolvedPath, true);
			const res = await this.runCommand({
				command: 'node',
				args: argv,
				cwd: repoDir,
				env: buildScrubbedChildEnv(),
				shell: false,
				timeoutMs: 30_000,
			});
			if (res.exitCode === 0 && res.stdout.trim()) {
				try {
					const parsed = JSON.parse(res.stdout) as {
						personas?: string[];
						harnesses?: string[];
						selectedHarnesses?: string[];
						steps?: string[];
						flashmob?: {
							cliBin?: { action?: string };
							registry?: { action?: string };
							results?: Array<{ harness?: string; action?: string }>;
						};
						results?: Array<{
							id?: string;
							handle?: string;
							localPath?: string;
							gitAction?: string;
							installAction?: string;
						}>;
					};
					const parsedPersonas =
						Array.isArray(parsed.personas) && parsed.personas.length > 0
							? parsed.personas
							: Array.isArray(parsed.results) && parsed.results.length > 0
								? parsed.results.map((r) => (typeof r.id === 'string' ? r.id : '')).filter(Boolean)
								: personasToInstall;
					const parsedHarnesses =
						Array.isArray(parsed.harnesses) && parsed.harnesses.length > 0
							? parsed.harnesses
							: Array.isArray(parsed.selectedHarnesses) && parsed.selectedHarnesses.length > 0
								? parsed.selectedHarnesses
								: harnessesToConfigure;
					let parsedSteps: string[];
					if (Array.isArray(parsed.steps) && parsed.steps.length > 0) {
						parsedSteps = parsed.steps.map(
							(s) => redactCrewText(String(s), { redactPaths: false }).text
						);
					} else if (Array.isArray(parsed.results) && parsed.results.length > 0) {
						const derived: string[] = [];
						if (parsed.flashmob?.cliBin?.action) {
							derived.push(parsed.flashmob.cliBin.action);
						}
						if (Array.isArray(parsed.flashmob?.results)) {
							for (const h of parsed.flashmob.results) {
								if (h.harness && h.action) {
									derived.push(`${h.harness}: ${h.action}`);
								}
							}
						}
						derived.push(
							`Sync ${parsed.results.length} Crew persona repo(s) in ${dirValidation.resolvedPath} (--antigravity-mode=${antigravityMode})`
						);
						parsedSteps = derived.map((s) => redactCrewText(s, { redactPaths: false }).text);
					} else {
						parsedSteps = [
							`Update ${repoDir} via git pull --ff-only`,
							`Dry-run scripts/install-all.js (${personasToInstall.length} personas, --antigravity-mode=${antigravityMode})`,
						];
					}
					return {
						options: normalizedOpts,
						repoTargetLabel: path.basename(repoDir),
						personasToInstall: parsedPersonas,
						harnessesToConfigure: parsedHarnesses,
						steps: parsedSteps,
						dryRun: true,
					};
				} catch {
					// Fall through to deterministic plan
				}
			}
		}

		return {
			options: normalizedOpts,
			repoTargetLabel: path.basename(repoDir),
			personasToInstall,
			harnessesToConfigure,
			steps: [
				`Clone or fast-forward update ${this.originUrl} into ${repoDir}`,
				`Install ${personasToInstall.length} Crew persona(s) via node scripts/install-all.js (--antigravity-mode=${antigravityMode})`,
				`Sync skills for harness(es): ${harnessesToConfigure.join(', ')}`,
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
		if (this.activeAbortController) {
			throw new Error('A Crew setup operation is already in progress');
		}

		assertAllowedCrewOriginUrl(this.originUrl);

		const reposBase = opts.reposDir ? path.resolve(opts.reposDir) : this.defaultReposDir;
		const dirValidation = validateSafeReposDir(reposBase, { homeDir: this.homeDir });
		if (!dirValidation.ok) {
			throw new Error(`Refused unsafe reposDir: ${dirValidation.reason}`);
		}

		const antigravityMode: CrewAntigravityMode = opts.antigravityMode ?? 'skills';
		const effectiveOpts: CrewSetupInstallOptions = { ...opts, antigravityMode };

		if (effectiveOpts.dryRun) {
			await this.previewInstall(effectiveOpts);
			return this.validate();
		}

		const controller = new AbortController();
		this.activeAbortController = controller;
		const logBuffer = new BoundedSetupLogBuffer();
		const env = buildScrubbedChildEnv();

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

			// Step 1: Clone or fast-forward update CrewFlashMob from allowlisted HTTPS origin
			emit('downloading', 20, 'Downloading CrewFlashMob from allowlisted HTTPS origin');
			const repoExists = fs.existsSync(path.join(repoDir, '.git'));
			if (!repoExists) {
				fs.mkdirSync(dirValidation.resolvedPath, { recursive: true });
			}

			const gitArgs = repoExists
				? ['-C', repoDir, 'pull', '--ff-only', this.originUrl]
				: ['clone', '--depth', '1', this.originUrl, repoDir];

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

			// Step 2: Run host-owned `node scripts/install-all.js` with fixed argv (`shell: false`)
			emit('installing_personas', 50, 'Installing Crew personas and CLI shim');
			const installArgs = this.buildInstallScriptArgs(
				effectiveOpts,
				dirValidation.resolvedPath,
				false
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

			// Step 3: Post-install end-to-end validation
			emit('validating', 88, 'Running crew-flashmob doctor, status, plan, and chaos-drill');
			const receipt = await this.validate({ signal: controller.signal });
			if (controller.signal.aborted) {
				emit('cancelled', 88, 'Setup cancelled during validation');
				throw new Error('Crew setup cancelled by user');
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
		}
	}

	/**
	 * Fast-forward update an existing CrewFlashMob installation and re-sync harnesses.
	 */
	async update(
		opts: CrewSetupUpdateOptions = {},
		onProgress?: (event: CrewSetupProgressEvent) => void
	): Promise<CrewSetupValidationReceipt> {
		return this.install(
			{
				preset: 'all',
				harnesses: opts.harnesses,
				allHarnesses: opts.allHarnesses,
				antigravityMode: opts.antigravityMode ?? 'skills',
				reposDir: opts.reposDir,
				dryRun: opts.dryRun,
			},
			onProgress
		);
	}

	/**
	 * End-to-end validation: runs `crew-flashmob doctor --json`, `crew-flashmob status --json`,
	 * deterministic `crew-flashmob plan --json` smoke check, and Maestro's `chaos-drill`.
	 */
	async validate(options: { signal?: AbortSignal } = {}): Promise<CrewSetupValidationReceipt> {
		const validatedAtMs = this.now();
		const env = buildScrubbedChildEnv();
		const shimCmd = this.resolveShimPath();
		const checks: CrewSetupValidationCheck[] = [];

		// 1. `crew-flashmob doctor --json`
		const doctorRes = await this.runCommand({
			command: shimCmd,
			args: ['doctor', '--json'],
			env,
			shell: false,
			signal: options.signal,
			timeoutMs: 30_000,
		});
		checks.push(parseValidationJsonCheck('doctor', 'crew-flashmob doctor', doctorRes));

		// 2. `crew-flashmob status --json`
		const statusRes = await this.runCommand({
			command: shimCmd,
			args: ['status', '--json'],
			env,
			shell: false,
			signal: options.signal,
			timeoutMs: 30_000,
		});
		checks.push(parseValidationJsonCheck('status', 'crew-flashmob status', statusRes));

		// 3. Deterministic `crew-flashmob plan --json` smoke check via valid stdin FlashmobRequest
		const planRes = await this.runCommand({
			command: shimCmd,
			args: ['plan', '--json'],
			stdin: PLAN_SMOKE_REQUEST_JSON,
			env,
			shell: false,
			signal: options.signal,
			timeoutMs: 30_000,
		});
		checks.push(parseValidationJsonCheck('plan_smoke', 'crew-flashmob plan smoke check', planRes));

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

		const readiness = await this.checkReadiness();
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
	if (res.exitCode !== 0) {
		const errDetail = redactCrewText((res.stderr || res.stdout || `exit ${res.exitCode}`).trim(), {
			preserveNewlines: false,
			redactPaths: false,
		}).text.slice(0, 200);
		return { id, label, passed: false, detail: errDetail || `Failed (exit ${res.exitCode})` };
	}
	try {
		const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
		const explicitOk = parsed.ok ?? parsed.passed ?? parsed.ready;
		const passed = explicitOk === undefined ? true : Boolean(explicitOk);
		const rawSummary =
			typeof parsed.summary === 'string'
				? parsed.summary
				: typeof parsed.status === 'string'
					? parsed.status
					: Array.isArray(parsed.personas)
						? `${parsed.personas.length} persona(s) registered`
						: Array.isArray(parsed.members)
							? `${parsed.members.length} member(s) planned`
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
		return {
			id,
			label,
			passed: true,
			detail: redactCrewText(res.stdout.trim() || 'ok', {
				preserveNewlines: false,
				redactPaths: false,
			}).text.slice(0, 200),
		};
	}
}
