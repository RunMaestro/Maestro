/**
 * Phase 6 Single-Writer Crew CLI Mutation Bridge & Posture Store (`src/main/crew/crew-cli-bridge.ts`).
 *
 * 100% Electron-free (shared by Electron main and `maestro-cli`).
 *
 * Security & Concurrency Invariants (INV-CREW-01, INV-CREW-07, EdgeLord Floor #6):
 * - NEVER opens `$CREW_CONFIG_DIR/ledger.db` read-write or edits `.crew.json`.
 * - Pushback resolution executes strictly via `execFile` with `shell: false`, validated
 *   non-symlink `crew` binary, fixed argv (`['--json', 'mission', 'resolve', ..., '--']`),
 *   `=`-bound option values (immune to `--force` flag injection), scrubbed child env
 *   (`PATH`, `HOME`/`USERPROFILE`, `CREW_CONFIG_DIR` only), and hard `<= 15_000 ms` timeout.
 * - Serializes all mutations through `createKeyedWriteQueue()` keyed by canonical `CREW_CONFIG_DIR`.
 * - Hard-block / SafeGate pushbacks are strictly non-overridable (`SAFEGATE_NON_OVERRIDABLE`).
 * - Optimistic concurrency (`expectedStatus: 'open'`) prevents duplicate/racing resolutions (`CONFLICT`).
 * - Strips bidi/control chars and applies `dlp-redactor.ts` BEFORE CLI dispatch and journal writes.
 * - Records every accepted resolution in Maestro's append-only `crew_decision_journal`, degrading
 *   cleanly to local journal persistence when the `crew` CLI binary is absent.
 * - Rigor and Autonomy posture overrides persist strictly in Maestro's `crew_posture_overrides`
 *   table inside `crew-cache.sqlite` v2.
 */

import * as fs from 'fs';
import * as path from 'path';
import { generateUUID } from '../../shared/uuid';
import {
	CREW_CLI_BRIDGE_MAX_STDOUT_BYTES,
	CREW_CLI_BRIDGE_TIMEOUT_MS,
	CREW_PUSHBACK_ACTIONS,
	CREW_PUSHBACK_SEVERITIES,
	isCrewPostureAutonomyLevel,
	isCrewRigorLevel,
	isValidCrewEffortId,
	isValidCrewPersonaId,
	isValidCrewPushbackId,
	MAX_PUSHBACK_REASON_CHARS,
	normalizeCrewPostureAutonomy,
} from '../../shared/crew/constants';
import type {
	CrewPostureAutonomyLevel,
	CrewPostureConfig,
	CrewPushbackAction,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewPushbackSeverity,
	CrewPushbackStatus,
	CrewRigorLevel,
} from '../../shared/crew/types';
import { createKeyedWriteQueue, type KeyedWriteQueue } from '../../shared/keyedWriteQueue';
import type { CrewCacheDB, CrewDecisionJournalRow } from './crew-cache-db';
import { redactCrewText } from './dlp-redactor';
import { resolveCrewConfigDir } from './crew-ledger-types';
import { withFileLock, writeFileAtomicNoFollow } from './lockfile';
import {
	assertPathContainedInRoot,
	readBoundedJsonSync,
	sanitizeUntrustedText,
} from './path-safety';
import { buildScrubbedSubprocessEnv, runBoundedSubprocess } from './subprocess-runner';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CrewCliExecOptions {
	cwd?: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	maxBuffer: number;
	shell: false;
}

export interface CrewCliExecResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	overflowed?: boolean;
	notFound: boolean;
	errorMessage?: string;
}

export type CrewCliExecRunner = (
	binaryPath: string,
	argv: string[],
	options: CrewCliExecOptions
) => Promise<CrewCliExecResult>;

export type CrewCliTimeoutReconcileStatus = 'not_committed' | 'committed' | 'unknown';

export type CrewCliTimeoutReconcileOutcome =
	| CrewCliTimeoutReconcileStatus
	| { status: 'not_committed' | 'unknown' }
	| { status: 'committed'; action?: CrewPushbackAction | null };

export type CrewCliTimeoutReconciler = (
	pushbackId: string,
	timedOutAtMs: number,
	workspaceId?: string
) => Promise<CrewCliTimeoutReconcileOutcome> | CrewCliTimeoutReconcileOutcome;

export interface CrewCliTimeoutReconcileResult {
	pushbackId: string;
	status:
		| 'no_pending_timeout'
		| 'released_uncommitted'
		| 'confirmed_committed'
		| 'still_unresolved';
}

export interface CrewCliBridgeOptions {
	cacheDb: CrewCacheDB;
	configDir?: string;
	/** Explicit non-symlink path to the `crew` binary (optional; auto-probed from PATH otherwise). */
	crewBinaryPath?: string | null;
	/**
	 * Optional path for durable pending-audit recovery file surviving restarts/bridge replacement.
	 * Defaults to `<dirname(cacheDb.path)>/crew-pending-audit.json` when `cacheDb` is file-backed.
	 * Pass `null` to disable disk persistence (e.g. read-only mode or `:memory:` DB).
	 */
	pendingAuditRecoveryPath?: string | null;
	/**
	 * Optional path for durable unresolved-timeout markers surviving restarts/bridge replacement.
	 * Defaults to `<dirname(cacheDb.path)>/crew-unresolved-timeouts.json` when `cacheDb` is file-backed.
	 * Pass `null` to disable disk persistence (e.g. read-only mode or `:memory:` DB).
	 */
	unresolvedTimeoutsPath?: string | null;
	/** Timeout cap in ms (clamped strictly to `<= 15_000`). */
	timeoutMs?: number;
	/** Optional lookup for live pushback metadata (severity, safeGateHardBlock, current status). */
	resolvePushbackMeta?: (
		pushbackId: string,
		workspaceHash?: string | null
	) => CrewPushbackItem | null;
	/**
	 * Optional multi-workspace lookup for live pushback metadata. When provided, allows the bridge
	 * to match by `(workspaceHash, pushbackId)` and fail closed with `CONFLICT` if an older caller
	 * omits `workspaceHash` and multiple workspaces have a matching `pushbackId`.
	 */
	resolvePushbackMatches?: (
		pushbackId: string,
		workspaceHash?: string | null
	) => readonly CrewPushbackItem[];
	/**
	 * Optional authoritative reconciliation check for timed-out pushback dispatches.
	 * Must return `'not_committed'` ONLY when an authoritative check confirms the prior
	 * timed-out command did not commit.
	 */
	reconcileTimeoutStatus?: CrewCliTimeoutReconciler;
	/** Optional injectable exec runner for deterministic unit testing. */
	execRunner?: CrewCliExecRunner;
	/** Optional clock override for deterministic tests. */
	now?: () => number;
	/** Optional shared write queue (defaults to a dedicated `createKeyedWriteQueue`). */
	writeQueue?: KeyedWriteQueue;
	/** Optional platform override for cross-platform tests. */
	platform?: NodeJS.Platform;
	/** Optional env override for deterministic scrubbed-env tests. */
	baseEnv?: NodeJS.ProcessEnv;
}

export interface CrewPostureDefaults {
	rigor?: CrewRigorLevel;
	autonomy?: CrewPostureAutonomyLevel;
	source?: 'crew_workspace_policy' | 'default';
}

export interface CrewPostureSetInput {
	workspaceId: string;
	personaId?: string;
	rigor?: CrewRigorLevel;
	autonomy?: CrewPostureAutonomyLevel;
	clearOverride?: boolean;
	actor?: string;
}

// ---------------------------------------------------------------------------
// Scrubbed Env, Binary Validation & Fixed Argv Builders
// ---------------------------------------------------------------------------

/** Characters that must never appear in a resolved executable path. */
const UNSAFE_BINARY_CHARS_RE = /[\u0000-\u001F\u007F;|&`$><!]/;

/**
 * Build a minimal, scrubbed child environment retaining ONLY `PATH`,
 * `HOME`/`USERPROFILE`, and `CREW_CONFIG_DIR` (plus required Windows system vars
 * on `win32`). Strips all API keys, tokens, Electron vars, and loader hooks.
 */
export function buildScrubbedCrewCliEnv(
	configDir: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
	return buildScrubbedSubprocessEnv({
		baseEnv,
		platform,
		allowedCommonKeys: ['PATH'],
		allowedWin32Keys: ['SYSTEMROOT', 'COMSPEC', 'PATHEXT'],
		ensureHome: true,
		extraEnv: { CREW_CONFIG_DIR: configDir },
	});
}

export interface BinaryValidationResult {
	ok: boolean;
	resolvedPath: string | null;
	reason?: 'missing' | 'symlink' | 'not_executable' | 'invalid_path';
}

/**
 * Validate that a candidate `crew` binary path is an existing, regular, non-symlink
 * executable file without unsafe shell/control characters.
 */
export function validateNonSymlinkBinary(
	candidatePath: string,
	platform: NodeJS.Platform = process.platform
): BinaryValidationResult {
	if (
		typeof candidatePath !== 'string' ||
		candidatePath.trim().length === 0 ||
		UNSAFE_BINARY_CHARS_RE.test(candidatePath)
	) {
		return { ok: false, resolvedPath: null, reason: 'invalid_path' };
	}

	const normalized = path.resolve(candidatePath);
	let lstat: fs.Stats;
	try {
		lstat = fs.lstatSync(normalized);
	} catch {
		return { ok: false, resolvedPath: null, reason: 'missing' };
	}

	if (lstat.isSymbolicLink()) {
		return { ok: false, resolvedPath: null, reason: 'symlink' };
	}
	if (!lstat.isFile()) {
		return { ok: false, resolvedPath: null, reason: 'not_executable' };
	}
	if (platform === 'win32') {
		if (!normalized.toLowerCase().endsWith('.exe')) {
			return { ok: false, resolvedPath: null, reason: 'not_executable' };
		}
	} else if (process.platform !== 'win32' && (lstat.mode & 0o111) === 0) {
		return { ok: false, resolvedPath: null, reason: 'not_executable' };
	}

	return { ok: true, resolvedPath: normalized };
}

/**
 * Locate a validated non-symlink `crew` binary from an explicit override or `PATH`.
 * - If an explicit override is supplied and is a symlink or invalid, returns `ok: false`.
 * - If searching `PATH` and no valid non-symlink binary exists, returns `{ ok: true, resolvedPath: null, reason: 'missing' }`
 *   so callers can fall back cleanly to local `crew_decision_journal`.
 */
export function resolveCrewBinary(
	overridePath?: string | null,
	baseEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform
): BinaryValidationResult {
	if (typeof overridePath === 'string' && overridePath.trim().length > 0) {
		return validateNonSymlinkBinary(overridePath, platform);
	}

	const rawPath = baseEnv.PATH ?? baseEnv.Path ?? '';
	const delimiter = platform === 'win32' ? ';' : ':';
	// On win32 with shell: false, only .exe binaries are directly launchable on Node 22.4+
	// (skipping .cmd/.bat/extensionless POSIX shims preserves clean fallback to local journal).
	const candidates = platform === 'win32' ? ['crew.exe'] : ['crew'];

	for (const dir of rawPath.split(delimiter)) {
		const trimmed = dir.trim();
		if (!trimmed) continue;
		for (const name of candidates) {
			const candidate = path.join(trimmed, name);
			const checked = validateNonSymlinkBinary(candidate, platform);
			if (checked.ok && checked.resolvedPath) {
				return checked;
			}
		}
	}

	return { ok: true, resolvedPath: null, reason: 'missing' };
}

/**
 * Build fixed argv for `crew --json mission resolve` using `=`-bound flags plus
 * a terminating `--` option separator so user-supplied values like `reason = "--force"`
 * can NEVER be parsed as standalone CLI flags.
 */
export function buildPushbackResolveArgv(params: {
	pushbackId: string;
	action: CrewPushbackAction;
	personaId: string;
	severity: CrewPushbackSeverity;
	effortId?: string | null;
	reasonRedacted?: string | null;
	safeGateHardBlock?: boolean;
}): string[] {
	const argv: string[] = [
		'--json',
		'mission',
		'resolve',
		`--card=${params.pushbackId}`,
		`--decision=${params.action}`,
		`--from=${params.personaId}`,
		`--severity=${params.severity}`,
	];

	if (params.effortId) {
		argv.push(`--effort=${params.effortId}`);
	}
	if (params.reasonRedacted && params.reasonRedacted.length > 0) {
		argv.push(`--note=${params.reasonRedacted}`);
	}
	if (params.safeGateHardBlock) {
		argv.push('--safe-gate');
	}

	// Explicit end-of-options sentinel so nothing appended can ever be parsed as a flag.
	argv.push('--');
	return argv;
}

/**
 * Build fixed read-only argv for querying authoritative pushback status during timeout reconciliation.
 */
export function buildPushbackStatusArgv(pushbackId: string, workspaceId?: string): string[] {
	const argv = ['--json', 'mission', 'status', `--card=${pushbackId}`];
	const trimmedWs = typeof workspaceId === 'string' ? workspaceId.trim() : '';
	if (
		trimmedWs.length > 0 &&
		trimmedWs !== 'default' &&
		trimmedWs.length <= MAX_WORKSPACE_ID_CHARS &&
		/^[A-Za-z0-9._-]+$/.test(trimmedWs) &&
		!trimmedWs.startsWith('-')
	) {
		argv.push(`--workspace=${trimmedWs}`);
	}
	argv.push('--');
	return argv;
}

/**
 * Default child-process runner enforcing `shell: false`, strict buffer caps, and canonical
 * Maestro `stopProcess()` termination (`SIGTERM` -> grace -> `SIGKILL` / Windows `taskkill /t /f`).
 */
export const defaultCrewCliExecRunner: CrewCliExecRunner = async (binaryPath, argv, options) => {
	const clampedTimeout = Math.max(1, Math.min(options.timeoutMs, CREW_CLI_BRIDGE_TIMEOUT_MS));
	const clampedMaxBuffer = Math.max(
		1024,
		Math.min(options.maxBuffer, CREW_CLI_BRIDGE_MAX_STDOUT_BYTES)
	);
	const killGraceMs = Math.min(1_000, Math.max(150, Math.floor(clampedTimeout / 4)));

	const res = await runBoundedSubprocess({
		command: binaryPath,
		args: argv,
		cwd: options.cwd,
		env: options.env,
		timeoutMs: clampedTimeout,
		maxBufferBytes: clampedMaxBuffer,
		killGraceMs,
		forceSettleMs: 500,
		label: 'crew-cli',
	});

	if (res.timedOut) {
		return {
			exitCode: null,
			stdout: res.stdout,
			stderr: res.stderr,
			timedOut: true,
			notFound: false,
			errorMessage: res.terminationUnconfirmed
				? `crew CLI did not exit within bounded termination deadline (${clampedTimeout}ms).`
				: `crew CLI timed out after ${clampedTimeout}ms.`,
		};
	}
	if (res.overflowed) {
		return {
			exitCode: res.exitCode,
			stdout: res.stdout,
			stderr: res.stderr,
			timedOut: false,
			overflowed: true,
			notFound: false,
			errorMessage: `crew CLI output exceeded maxBuffer (${clampedMaxBuffer} bytes).`,
		};
	}
	return {
		exitCode: res.exitCode,
		stdout: res.stdout,
		stderr: res.stderr,
		timedOut: false,
		notFound: res.notFound,
		errorMessage:
			res.errorMessage ??
			(res.exitCode === 0 ? undefined : res.signal ? `Terminated by ${res.signal}` : undefined),
	};
};

function canonicalizeConfigDirKey(configDir: string): string {
	try {
		return fs.realpathSync(configDir);
	} catch {
		return path.resolve(configDir);
	}
}

function actionToPushbackStatus(action: CrewPushbackAction): CrewPushbackStatus {
	if (action === 'approve') return 'approved';
	if (action === 'override') return 'overridden';
	return 'guidance_sent';
}

function parseTimeoutReconcileOutcome(raw: unknown): {
	status: CrewCliTimeoutReconcileStatus;
	committedAction: CrewPushbackAction | null;
} {
	if (raw === 'not_committed' || raw === 'committed' || raw === 'unknown') {
		return { status: raw, committedAction: null };
	}
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		const rec = raw as { status?: unknown; action?: unknown };
		if (rec.status === 'not_committed' || rec.status === 'committed' || rec.status === 'unknown') {
			const committedAction =
				rec.status === 'committed' &&
				typeof rec.action === 'string' &&
				(CREW_PUSHBACK_ACTIONS as readonly string[]).includes(rec.action)
					? (rec.action as CrewPushbackAction)
					: null;
			return { status: rec.status, committedAction };
		}
	}
	return { status: 'unknown', committedAction: null };
}

export const CREW_PENDING_AUDIT_FILENAME = 'crew-pending-audit.json';
export const CREW_UNRESOLVED_TIMEOUTS_FILENAME = 'crew-unresolved-timeouts.json';
const MAX_PENDING_AUDIT_FILE_BYTES = 256 * 1024;
const MAX_WORKSPACE_ID_CHARS = 128;

function withTimeoutRecoveryFileLock<T>(
	targetPath: string,
	platform: NodeJS.Platform,
	fn: () => T
): T {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const realDir = fs.realpathSync(dir);
	const baseName = path.basename(targetPath);
	return withFileLock(
		{
			realDir,
			lockFilename: `.${baseName}.lock`,
			reclaimLockFilename: `.${baseName}.lock.reclaim`,
			label: 'timeout recovery',
			platform,
		},
		fn
	);
}

function pushbackStateKey(workspaceId: string, pushbackId: string): string {
	return `${workspaceId}\0${pushbackId}`;
}

function normalizeWorkspaceId(raw: unknown): string | null {
	if (typeof raw !== 'string') {
		return null;
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_WORKSPACE_ID_CHARS) {
		return null;
	}
	return trimmed;
}

interface PersistedPendingAuditFile {
	version: 1;
	entries: CrewDecisionJournalRow[];
}

interface UnresolvedTimeoutMarker {
	timedOutAtMs: number;
	/**
	 * Original action dispatched before timeout. `undefined` only for legacy or
	 * incomplete markers on disk (never defaulted to `'approve'`).
	 */
	action?: CrewPushbackAction;
}

interface PersistedUnresolvedTimeoutEntry {
	configKey: string;
	workspaceId: string;
	pushbackId: string;
	timedOutAtMs: number;
	action?: CrewPushbackAction;
}

interface PersistedUnresolvedTimeoutsFile {
	version: 1;
	entries: PersistedUnresolvedTimeoutEntry[];
}

function resolveSidecarRecoveryPath(
	explicitPath: string | null | undefined,
	cacheDb: CrewCacheDB,
	defaultFilename: string
): string | null {
	if (explicitPath === null) {
		return null;
	}
	if (typeof explicitPath === 'string') {
		const trimmed = explicitPath.trim();
		if (!trimmed || trimmed === ':memory:' || trimmed.startsWith('file::memory:')) {
			return null;
		}
		return path.resolve(trimmed);
	}
	const maybeGetDbPath = (cacheDb as { getDbPath?: () => string }).getDbPath;
	const rawDbPath =
		typeof cacheDb.path === 'string'
			? cacheDb.path
			: typeof maybeGetDbPath === 'function'
				? maybeGetDbPath.call(cacheDb)
				: '';
	const dbPath = typeof rawDbPath === 'string' ? rawDbPath.trim() : '';
	if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) {
		return null;
	}
	return path.join(path.dirname(path.resolve(dbPath)), defaultFilename);
}

function resolvePendingAuditRecoveryPath(
	explicitPath: string | null | undefined,
	cacheDb: CrewCacheDB
): string | null {
	return resolveSidecarRecoveryPath(explicitPath, cacheDb, CREW_PENDING_AUDIT_FILENAME);
}

function resolveUnresolvedTimeoutsPath(
	explicitPath: string | null | undefined,
	cacheDb: CrewCacheDB
): string | null {
	return resolveSidecarRecoveryPath(explicitPath, cacheDb, CREW_UNRESOLVED_TIMEOUTS_FILENAME);
}

function parsePersistedUnresolvedTimeoutEntry(
	raw: unknown
): PersistedUnresolvedTimeoutEntry | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const r = raw as Record<string, unknown>;
	if (
		typeof r.configKey !== 'string' ||
		r.configKey.trim().length === 0 ||
		r.configKey.length > 1024
	) {
		return null;
	}
	const workspaceId = normalizeWorkspaceId(r.workspaceId);
	if (workspaceId === null) {
		return null;
	}
	if (typeof r.pushbackId !== 'string' || !isValidCrewPushbackId(r.pushbackId)) {
		return null;
	}
	if (
		typeof r.timedOutAtMs !== 'number' ||
		!Number.isFinite(r.timedOutAtMs) ||
		r.timedOutAtMs < 0
	) {
		return null;
	}
	const parsedAction =
		typeof r.action === 'string' && (CREW_PUSHBACK_ACTIONS as readonly string[]).includes(r.action)
			? (r.action as CrewPushbackAction)
			: undefined;
	return {
		configKey: r.configKey,
		workspaceId,
		pushbackId: r.pushbackId,
		timedOutAtMs: r.timedOutAtMs,
		...(parsedAction ? { action: parsedAction } : {}),
	};
}

function parsePersistedPendingAuditRow(raw: unknown): CrewDecisionJournalRow | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== 'string' || r.id.trim().length === 0 || r.id.length > 128) {
		return null;
	}
	if (typeof r.pushbackId !== 'string' || !isValidCrewPushbackId(r.pushbackId)) {
		return null;
	}
	const normalizedWorkspaceId = normalizeWorkspaceId(r.workspaceId);
	if (normalizedWorkspaceId === null) {
		return null;
	}
	if (typeof r.actor !== 'string' || r.actor.trim().length === 0 || r.actor.length > 64) {
		return null;
	}
	if (!(CREW_PUSHBACK_ACTIONS as readonly string[]).includes(String(r.action))) {
		return null;
	}
	if (
		r.reasonRedacted !== null &&
		(typeof r.reasonRedacted !== 'string' ||
			r.reasonRedacted.length > MAX_PUSHBACK_REASON_CHARS * 2)
	) {
		return null;
	}
	if (
		r.cliExitCode !== null &&
		(typeof r.cliExitCode !== 'number' || !Number.isFinite(r.cliExitCode))
	) {
		return null;
	}
	if (r.persistedTo !== 'crew_cli' && r.persistedTo !== 'maestro_local_journal') {
		return null;
	}
	if (typeof r.createdAtMs !== 'number' || !Number.isFinite(r.createdAtMs) || r.createdAtMs < 0) {
		return null;
	}

	return {
		id: r.id,
		pushbackId: r.pushbackId,
		workspaceId: normalizedWorkspaceId,
		actor: r.actor,
		action: r.action as CrewPushbackAction,
		reasonRedacted: r.reasonRedacted as string | null,
		cliExitCode: r.cliExitCode as number | null,
		persistedTo: r.persistedTo,
		createdAtMs: r.createdAtMs,
	};
}

function writePendingAuditAtomicNoFollow(
	targetPath: string,
	payload: string,
	platform: NodeJS.Platform
): void {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const realDir = fs.realpathSync(dir);

	const targetContained = assertPathContainedInRoot(targetPath, dir, {
		allowMissing: true,
		platform,
	});
	if (!targetContained.ok) {
		throw new Error(`Unsafe pending audit recovery path: ${targetContained.detail}`);
	}

	try {
		const existingStat = fs.lstatSync(targetContained.realPath);
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
			throw new Error('Pending audit recovery target is a symlink or non-regular file');
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') throw err;
	}

	writeFileAtomicNoFollow({
		realDir,
		targetPath: targetContained.realPath,
		filename: path.basename(targetContained.realPath),
		data: payload,
		maxBytes: MAX_PENDING_AUDIT_FILE_BYTES,
		platform,
		prefixDot: false,
	});
}

function removePendingAuditFileNoFollow(targetPath: string, platform: NodeJS.Platform): void {
	let targetStat: fs.Stats;
	try {
		targetStat = fs.lstatSync(targetPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === 'ENOENT') {
			return;
		}
		throw err;
	}
	if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
		throw new Error('Refusing to unlink unsafe pending audit recovery target');
	}
	const contained = assertPathContainedInRoot(targetPath, path.dirname(targetPath), { platform });
	if (!contained.ok) {
		throw new Error(`Unsafe pending audit recovery target: ${contained.detail}`);
	}
	try {
		fs.unlinkSync(contained.realPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') throw err;
	}
}

// ---------------------------------------------------------------------------
// CrewCliBridge
// ---------------------------------------------------------------------------

export class CrewCliBridge {
	private readonly cacheDb: CrewCacheDB;
	private readonly configDir: string;
	private readonly crewBinaryPath: string | null | undefined;
	private readonly timeoutMs: number;
	private readonly resolvePushbackMeta?: (
		pushbackId: string,
		workspaceHash?: string | null
	) => CrewPushbackItem | null;
	private readonly resolvePushbackMatches?: (
		pushbackId: string,
		workspaceHash?: string | null
	) => readonly CrewPushbackItem[];
	private readonly reconcileTimeoutStatus?: CrewCliTimeoutReconciler;
	private readonly execRunner: CrewCliExecRunner;
	private readonly now: () => number;
	private readonly writeQueue: KeyedWriteQueue;
	private readonly platform: NodeJS.Platform;
	private readonly baseEnv: NodeJS.ProcessEnv;
	private readonly pendingAuditRecoveryPath: string | null;
	private readonly unresolvedTimeoutsPath: string | null;
	/**
	 * Tracks external `crew` CLI resolutions whose local audit journal write failed, keyed by
	 * `(workspaceId, pushbackId)`, so retries reconcile instead of dispatching a duplicate mutation.
	 */
	private readonly pendingAuditByPushback = new Map<string, CrewDecisionJournalRow>();
	/** Keys in `pendingAuditByPushback` that have NOT been durably persisted to disk yet. */
	private readonly inMemoryOnlyPendingAuditKeys = new Set<string>();
	/**
	 * Tracks timed-out external dispatches keyed by `(workspaceId, pushbackId)` for this config dir,
	 * durably mirrored to `crew-unresolved-timeouts.json` so restarts cannot bypass reconciliation.
	 */
	private readonly unresolvedTimeoutsByPushback = new Map<string, UnresolvedTimeoutMarker>();
	/** Keys whose timeout marker could only be stored in memory (e.g., persistence failed after dispatch). */
	private readonly inMemoryOnlyTimeoutKeys = new Set<string>();

	constructor(options: CrewCliBridgeOptions) {
		this.cacheDb = options.cacheDb;
		this.configDir = resolveCrewConfigDir(options.configDir);
		this.crewBinaryPath = options.crewBinaryPath;
		this.timeoutMs = Math.max(
			1,
			Math.min(options.timeoutMs ?? CREW_CLI_BRIDGE_TIMEOUT_MS, CREW_CLI_BRIDGE_TIMEOUT_MS)
		);
		this.resolvePushbackMeta = options.resolvePushbackMeta;
		this.resolvePushbackMatches = options.resolvePushbackMatches;
		this.reconcileTimeoutStatus = options.reconcileTimeoutStatus;
		this.execRunner = options.execRunner ?? defaultCrewCliExecRunner;
		this.now = options.now ?? (() => Date.now());
		this.writeQueue = options.writeQueue ?? createKeyedWriteQueue();
		this.platform = options.platform ?? process.platform;
		this.baseEnv = options.baseEnv ?? process.env;
		this.pendingAuditRecoveryPath = resolvePendingAuditRecoveryPath(
			options.pendingAuditRecoveryPath,
			options.cacheDb
		);
		this.unresolvedTimeoutsPath = resolveUnresolvedTimeoutsPath(
			options.unresolvedTimeoutsPath,
			options.cacheDb
		);
		this.loadPendingAuditJournal();
		this.loadUnresolvedTimeouts();
	}

	/** Canonical lock key for `createKeyedWriteQueue`. */
	getLockKey(): string {
		return canonicalizeConfigDirKey(this.configDir);
	}

	/** Path of the durable pending audit recovery file (or null when disabled / in-memory). */
	getPendingAuditRecoveryPath(): string | null {
		return this.pendingAuditRecoveryPath;
	}

	/** Path of the durable unresolved-timeouts recovery file (or null when disabled / in-memory). */
	getUnresolvedTimeoutsPath(): string | null {
		return this.unresolvedTimeoutsPath;
	}

	private hasMetaResolver(): boolean {
		return (
			typeof this.resolvePushbackMatches === 'function' ||
			typeof this.resolvePushbackMeta === 'function'
		);
	}

	private lookupPushbackMeta(
		pushbackId: string,
		requestedWorkspaceHash: string | null
	):
		| { status: 'found'; item: CrewPushbackItem }
		| { status: 'not_found'; item: null }
		| { status: 'ambiguous'; workspaces: string[] }
		| { status: 'no_resolver'; item: null } {
		if (typeof this.resolvePushbackMatches === 'function') {
			const rawMatches = this.resolvePushbackMatches(pushbackId, requestedWorkspaceHash);
			const matches = Array.isArray(rawMatches)
				? rawMatches.filter((m) => m && m.pushbackId === pushbackId)
				: [];
			if (requestedWorkspaceHash !== null) {
				const wsFiltered = matches.filter(
					(m) => normalizeWorkspaceId(m.workspaceHash) === requestedWorkspaceHash
				);
				if (wsFiltered.length === 1) {
					return { status: 'found', item: wsFiltered[0] };
				}
				if (wsFiltered.length > 1) {
					return { status: 'ambiguous', workspaces: [requestedWorkspaceHash] };
				}
				return { status: 'not_found', item: null };
			}
			if (matches.length === 0) {
				return { status: 'not_found', item: null };
			}
			const distinctWorkspaces = Array.from(
				new Set(matches.map((m) => normalizeWorkspaceId(m.workspaceHash) ?? 'default'))
			);
			if (distinctWorkspaces.length > 1 || matches.length > 1) {
				return { status: 'ambiguous', workspaces: distinctWorkspaces };
			}
			return { status: 'found', item: matches[0] };
		}
		if (typeof this.resolvePushbackMeta === 'function') {
			const item = this.resolvePushbackMeta(pushbackId, requestedWorkspaceHash) ?? null;
			return item ? { status: 'found', item } : { status: 'not_found', item: null };
		}
		return { status: 'no_resolver', item: null };
	}

	/**
	 * Load any durably persisted pending audit rows from disk into memory without throwing
	 * on missing, corrupt, or unsafe files.
	 */
	private loadPendingAuditJournal(): void {
		if (!this.pendingAuditRecoveryPath) {
			return;
		}
		const result = readBoundedJsonSync<unknown>(this.pendingAuditRecoveryPath, {
			allowedRoot: path.dirname(this.pendingAuditRecoveryPath),
			maxBytes: MAX_PENDING_AUDIT_FILE_BYTES,
			platform: this.platform,
		});
		if (!result.ok) {
			return;
		}
		const rawEntries = Array.isArray(result.value)
			? result.value
			: result.value &&
				  typeof result.value === 'object' &&
				  Array.isArray((result.value as { entries?: unknown }).entries)
				? (result.value as { entries: unknown[] }).entries
				: [];
		for (const item of rawEntries) {
			const parsed = parsePersistedPendingAuditRow(item);
			if (parsed) {
				const key = pushbackStateKey(parsed.workspaceId, parsed.pushbackId);
				if (!this.pendingAuditByPushback.has(key)) {
					this.pendingAuditByPushback.set(key, parsed);
				}
				this.inMemoryOnlyPendingAuditKeys.delete(key);
			}
		}
	}

	/**
	 * Atomically persist (or remove when empty) the pending audit recovery file with `0o600`
	 * permissions and symlink refusal.
	 */
	private persistPendingAuditJournal(): void {
		if (!this.pendingAuditRecoveryPath) {
			return;
		}
		if (this.pendingAuditByPushback.size === 0) {
			removePendingAuditFileNoFollow(this.pendingAuditRecoveryPath, this.platform);
			return;
		}
		const doc: PersistedPendingAuditFile = {
			version: 1,
			entries: Array.from(this.pendingAuditByPushback.values()),
		};
		writePendingAuditAtomicNoFollow(
			this.pendingAuditRecoveryPath,
			JSON.stringify(doc, null, 2),
			this.platform
		);
		this.inMemoryOnlyPendingAuditKeys.clear();
	}

	/**
	 * Load durably persisted unresolved timeout markers for this Crew config dir from disk.
	 */
	private loadUnresolvedTimeouts(): void {
		if (!this.unresolvedTimeoutsPath) {
			return;
		}
		const result = readBoundedJsonSync<unknown>(this.unresolvedTimeoutsPath, {
			allowedRoot: path.dirname(this.unresolvedTimeoutsPath),
			maxBytes: MAX_PENDING_AUDIT_FILE_BYTES,
			platform: this.platform,
		});
		if (!result.ok) {
			if (result.reason === 'missing') {
				for (const key of Array.from(this.unresolvedTimeoutsByPushback.keys())) {
					if (!this.inMemoryOnlyTimeoutKeys.has(key)) {
						this.unresolvedTimeoutsByPushback.delete(key);
					}
				}
			}
			return;
		}
		const rawEntries = Array.isArray(result.value)
			? result.value
			: result.value &&
				  typeof result.value === 'object' &&
				  Array.isArray((result.value as { entries?: unknown }).entries)
				? (result.value as { entries: unknown[] }).entries
				: [];
		const currentConfigKey = this.getLockKey();
		const diskCurrent = new Map<string, UnresolvedTimeoutMarker>();
		for (const raw of rawEntries) {
			const parsed = parsePersistedUnresolvedTimeoutEntry(raw);
			if (!parsed) continue;
			if (parsed.configKey === currentConfigKey) {
				const key = pushbackStateKey(parsed.workspaceId, parsed.pushbackId);
				diskCurrent.set(key, {
					timedOutAtMs: parsed.timedOutAtMs,
					...(parsed.action ? { action: parsed.action } : {}),
				});
			}
		}
		for (const key of Array.from(this.unresolvedTimeoutsByPushback.keys())) {
			if (!diskCurrent.has(key) && !this.inMemoryOnlyTimeoutKeys.has(key)) {
				this.unresolvedTimeoutsByPushback.delete(key);
			}
		}
		for (const [key, marker] of diskCurrent.entries()) {
			this.unresolvedTimeoutsByPushback.set(key, marker);
			this.inMemoryOnlyTimeoutKeys.delete(key);
		}
	}

	/**
	 * Coordinate read-merge-write of `crew-unresolved-timeouts.json` under a cross-process
	 * file lock so concurrent bridges sharing a config directory never drop each other's markers.
	 */
	private mutatePersistedUnresolvedTimeout(
		op:
			| {
					type: 'set';
					workspaceId: string;
					pushbackId: string;
					timedOutAtMs: number;
					action: CrewPushbackAction;
			  }
			| { type: 'clear'; workspaceId: string; pushbackId: string }
	): void {
		if (!this.unresolvedTimeoutsPath) {
			return;
		}
		const targetPath = this.unresolvedTimeoutsPath;
		const currentConfigKey = this.getLockKey();

		withTimeoutRecoveryFileLock(targetPath, this.platform, () => {
			const existingRes = readBoundedJsonSync<unknown>(targetPath, {
				allowedRoot: path.dirname(targetPath),
				maxBytes: MAX_PENDING_AUDIT_FILE_BYTES,
				platform: this.platform,
			});
			if (!existingRes.ok && existingRes.reason !== 'missing') {
				throw new Error(
					`Failed to read existing unresolved timeouts recovery file (${existingRes.reason}): ${existingRes.detail}`
				);
			}
			const rawEntries =
				existingRes.ok && Array.isArray(existingRes.value)
					? existingRes.value
					: existingRes.ok &&
						  existingRes.value &&
						  typeof existingRes.value === 'object' &&
						  Array.isArray((existingRes.value as { entries?: unknown }).entries)
						? (existingRes.value as { entries: unknown[] }).entries
						: [];

			const mergedMap = new Map<string, PersistedUnresolvedTimeoutEntry>();
			for (const raw of rawEntries) {
				const parsed = parsePersistedUnresolvedTimeoutEntry(raw);
				if (!parsed) continue;
				const fullKey = `${parsed.configKey}\0${parsed.workspaceId}\0${parsed.pushbackId}`;
				mergedMap.set(fullKey, parsed);
			}

			const opFullKey = `${currentConfigKey}\0${op.workspaceId}\0${op.pushbackId}`;
			if (op.type === 'set') {
				mergedMap.set(opFullKey, {
					configKey: currentConfigKey,
					workspaceId: op.workspaceId,
					pushbackId: op.pushbackId,
					timedOutAtMs: op.timedOutAtMs,
					action: op.action,
				});
			} else {
				mergedMap.delete(opFullKey);
			}

			const entries = Array.from(mergedMap.values());
			if (entries.length === 0) {
				removePendingAuditFileNoFollow(targetPath, this.platform);
			} else {
				const doc: PersistedUnresolvedTimeoutsFile = {
					version: 1,
					entries,
				};
				writePendingAuditAtomicNoFollow(targetPath, JSON.stringify(doc, null, 2), this.platform);
			}

			// Refresh in-memory snapshot from the newly written state (preserving any in-memory-only keys)
			const nextCurrent = new Map<string, UnresolvedTimeoutMarker>();
			for (const entry of entries) {
				if (entry.configKey === currentConfigKey) {
					nextCurrent.set(pushbackStateKey(entry.workspaceId, entry.pushbackId), {
						timedOutAtMs: entry.timedOutAtMs,
						...(entry.action ? { action: entry.action } : {}),
					});
				}
			}
			for (const key of Array.from(this.unresolvedTimeoutsByPushback.keys())) {
				if (!nextCurrent.has(key) && !this.inMemoryOnlyTimeoutKeys.has(key)) {
					this.unresolvedTimeoutsByPushback.delete(key);
				}
			}
			for (const [key, marker] of nextCurrent.entries()) {
				this.unresolvedTimeoutsByPushback.set(key, marker);
				this.inMemoryOnlyTimeoutKeys.delete(key);
			}
		});
	}

	private setUnresolvedTimeout(
		workspaceId: string,
		pushbackId: string,
		timedOutAtMs: number,
		action: CrewPushbackAction
	): { ok: true; persisted: boolean } | { ok: false; error: string } {
		const key = pushbackStateKey(workspaceId, pushbackId);
		this.unresolvedTimeoutsByPushback.set(key, { timedOutAtMs, action });
		if (!this.unresolvedTimeoutsPath) {
			return { ok: true, persisted: false };
		}
		try {
			this.mutatePersistedUnresolvedTimeout({
				type: 'set',
				workspaceId,
				pushbackId,
				timedOutAtMs,
				action,
			});
			this.inMemoryOnlyTimeoutKeys.delete(key);
			return { ok: true, persisted: true };
		} catch (err) {
			this.inMemoryOnlyTimeoutKeys.add(key);
			const errMsg = redactCrewText(
				sanitizeUntrustedText(err instanceof Error ? err.message : String(err), {
					preserveNewlines: false,
					maxChars: 180,
				})
			).text;
			return { ok: false, error: errMsg || 'Failed to persist timeout recovery marker' };
		}
	}

	private clearUnresolvedTimeout(workspaceId: string, pushbackId: string): void {
		const key = pushbackStateKey(workspaceId, pushbackId);
		const hadLocal = this.unresolvedTimeoutsByPushback.delete(key);
		this.inMemoryOnlyTimeoutKeys.delete(key);
		if (!this.unresolvedTimeoutsPath) {
			return;
		}
		if (!hadLocal) {
			// Still check if disk has it before skipping
			this.loadUnresolvedTimeouts();
			if (!this.unresolvedTimeoutsByPushback.delete(key)) {
				return;
			}
		}
		try {
			this.mutatePersistedUnresolvedTimeout({
				type: 'clear',
				workspaceId,
				pushbackId,
			});
		} catch {
			// Best-effort durable cleanup
		}
	}

	/**
	 * Attempt to flush any pending local audit journal rows recorded after external CLI success.
	 */
	reconcilePendingAuditJournal(): { reconciled: number; remaining: number } {
		this.loadPendingAuditJournal();
		if (this.pendingAuditByPushback.size === 0) {
			return { reconciled: 0, remaining: 0 };
		}
		if (typeof this.cacheDb.isOpen === 'function' && !this.cacheDb.isOpen()) {
			return { reconciled: 0, remaining: this.pendingAuditByPushback.size };
		}
		let reconciled = 0;
		for (const [stateKey, row] of Array.from(this.pendingAuditByPushback.entries())) {
			try {
				if (!this.cacheDb.getLatestDecisionForPushback(row.pushbackId, row.workspaceId)) {
					this.cacheDb.appendDecisionJournal(row);
				}
				this.pendingAuditByPushback.delete(stateKey);
				this.inMemoryOnlyPendingAuditKeys.delete(stateKey);
				this.clearUnresolvedTimeout(row.workspaceId, row.pushbackId);
				reconciled += 1;
			} catch {
				// Leave pending for next reconciliation attempt
			}
		}
		if (reconciled > 0) {
			try {
				this.persistPendingAuditJournal();
			} catch {
				// Journal rows are already safely persisted in SQLite; retry recovery cleanup next time
			}
		}
		return { reconciled, remaining: this.pendingAuditByPushback.size };
	}

	/** Whether the given pushback (optionally scoped to workspaceId) has an unresolved timeout. */
	hasUnresolvedTimeout(pushbackId: string, workspaceId?: string | null): boolean {
		this.loadUnresolvedTimeouts();
		const normalizedWs = workspaceId ? normalizeWorkspaceId(workspaceId) : null;
		if (normalizedWs !== null) {
			return this.unresolvedTimeoutsByPushback.has(pushbackStateKey(normalizedWs, pushbackId));
		}
		const suffix = `\0${pushbackId}`;
		for (const key of this.unresolvedTimeoutsByPushback.keys()) {
			if (key.endsWith(suffix)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Persist a durable local non-retryable journal record when timeout reconciliation
	 * confirms that the prior timed-out CLI command committed externally.
	 * Returns `true` only once a durable local record exists (in `cacheDb` or the durable
	 * pending-audit recovery file) so callers never clear a timeout marker without a
	 * restart-safe retry guard in place.
	 */
	private recordCommittedTimeoutReconciliation(
		workspaceId: string,
		pushbackId: string,
		action: CrewPushbackAction
	): boolean {
		if (!(CREW_PUSHBACK_ACTIONS as readonly string[]).includes(action)) {
			return false;
		}
		const stateKey = pushbackStateKey(workspaceId, pushbackId);
		if (
			(this.pendingAuditByPushback.has(stateKey) &&
				!this.inMemoryOnlyPendingAuditKeys.has(stateKey)) ||
			this.cacheDb.getLatestDecisionForPushback(pushbackId, workspaceId)
		) {
			return true;
		}
		const journalRow: CrewDecisionJournalRow = {
			id: `dec_${generateUUID()}`,
			pushbackId,
			workspaceId,
			actor: 'timeout-reconciler',
			action,
			reasonRedacted: 'Confirmed committed externally during timeout reconciliation.',
			cliExitCode: null,
			persistedTo: 'crew_cli',
			createdAtMs: this.now(),
		};
		try {
			this.cacheDb.appendDecisionJournal(journalRow);
			return true;
		} catch {
			if (!this.pendingAuditRecoveryPath) {
				return false;
			}
			this.pendingAuditByPushback.set(stateKey, journalRow);
			try {
				this.persistPendingAuditJournal();
				return true;
			} catch {
				this.pendingAuditByPushback.delete(stateKey);
				return false;
			}
		}
	}

	/**
	 * Authoritatively reconcile a timed-out pushback dispatch inside the serialized write queue.
	 * Releases the timeout marker ONLY when an authoritative check confirms the prior timed-out
	 * command did not commit and the pushback is still open. Remains fail-closed while ambiguous.
	 */
	async reconcileUnresolvedTimeout(
		pushbackId: string,
		checker?: CrewCliTimeoutReconciler,
		workspaceId?: string | null
	): Promise<CrewCliTimeoutReconcileResult> {
		if (!isValidCrewPushbackId(pushbackId)) {
			return { pushbackId: String(pushbackId ?? ''), status: 'no_pending_timeout' };
		}
		const normalizedRequestedWs = workspaceId ? normalizeWorkspaceId(workspaceId) : null;
		return this.writeQueue.enqueue(this.getLockKey(), async () => {
			this.loadUnresolvedTimeouts();
			this.loadPendingAuditJournal();

			let targetWorkspaceId: string | null = normalizedRequestedWs;
			let pendingMarker: UnresolvedTimeoutMarker | undefined;
			if (targetWorkspaceId !== null) {
				pendingMarker = this.unresolvedTimeoutsByPushback.get(
					pushbackStateKey(targetWorkspaceId, pushbackId)
				);
			} else {
				const suffix = `\0${pushbackId}`;
				const matchingEntries: Array<{ ws: string; marker: UnresolvedTimeoutMarker }> = [];
				for (const [key, marker] of this.unresolvedTimeoutsByPushback.entries()) {
					if (key.endsWith(suffix)) {
						matchingEntries.push({ ws: key.slice(0, key.length - suffix.length), marker });
					}
				}
				if (matchingEntries.length > 1) {
					return { pushbackId, status: 'still_unresolved' };
				}
				if (matchingEntries.length === 1) {
					targetWorkspaceId = matchingEntries[0].ws;
					pendingMarker = matchingEntries[0].marker;
				}
			}

			if (pendingMarker === undefined || targetWorkspaceId === null) {
				return { pushbackId, status: 'no_pending_timeout' };
			}

			const lookup = this.lookupPushbackMeta(pushbackId, targetWorkspaceId);
			if (lookup.status === 'ambiguous') {
				return { pushbackId, status: 'still_unresolved' };
			}
			const refreshedMeta = lookup.status === 'found' ? lookup.item : null;
			const metaWorkspaceId =
				normalizeWorkspaceId(refreshedMeta?.workspaceHash) ?? targetWorkspaceId;
			const stateKey = pushbackStateKey(targetWorkspaceId, pushbackId);
			if (this.pendingAuditByPushback.has(stateKey)) {
				this.reconcilePendingAuditJournal();
			}
			const existingJournal = this.cacheDb.getLatestDecisionForPushback(
				pushbackId,
				metaWorkspaceId
			);
			const hasDurablePendingAudit =
				this.pendingAuditByPushback.has(stateKey) &&
				!this.inMemoryOnlyPendingAuditKeys.has(stateKey);
			if (
				existingJournal ||
				hasDurablePendingAudit ||
				(refreshedMeta && refreshedMeta.status !== 'open')
			) {
				this.clearUnresolvedTimeout(targetWorkspaceId, pushbackId);
				return { pushbackId, status: 'confirmed_committed' };
			}
			if (this.pendingAuditByPushback.has(stateKey)) {
				// Decision succeeded externally, but neither SQLite nor durable pending-audit has
				// persisted it yet - keep the durable retry guard active.
				return { pushbackId, status: 'still_unresolved' };
			}

			const effectiveChecker = checker ?? this.reconcileTimeoutStatus;
			if (!effectiveChecker) {
				return { pushbackId, status: 'still_unresolved' };
			}

			let outcome: {
				status: CrewCliTimeoutReconcileStatus;
				committedAction: CrewPushbackAction | null;
			} = { status: 'unknown', committedAction: null };
			try {
				outcome = parseTimeoutReconcileOutcome(
					await effectiveChecker(pushbackId, pendingMarker.timedOutAtMs, targetWorkspaceId)
				);
			} catch {
				outcome = { status: 'unknown', committedAction: null };
			}

			if (outcome.status === 'not_committed') {
				const recheckedLookup = this.lookupPushbackMeta(pushbackId, targetWorkspaceId);
				if (recheckedLookup.status === 'ambiguous') {
					return { pushbackId, status: 'still_unresolved' };
				}
				const recheckedMeta = recheckedLookup.status === 'found' ? recheckedLookup.item : null;
				if (recheckedMeta && recheckedMeta.status !== 'open') {
					this.clearUnresolvedTimeout(targetWorkspaceId, pushbackId);
					return { pushbackId, status: 'confirmed_committed' };
				}
				this.clearUnresolvedTimeout(targetWorkspaceId, pushbackId);
				return { pushbackId, status: 'released_uncommitted' };
			}
			if (outcome.status === 'committed') {
				const committedAction = outcome.committedAction ?? pendingMarker.action ?? null;
				if (!committedAction) {
					// Legacy or incomplete timeout marker without an identified committed action:
					// keep the retry guard blocked without inventing 'approve'.
					return { pushbackId, status: 'still_unresolved' };
				}
				const recorded = this.recordCommittedTimeoutReconciliation(
					targetWorkspaceId,
					pushbackId,
					committedAction
				);
				if (!recorded) {
					return { pushbackId, status: 'still_unresolved' };
				}
				this.clearUnresolvedTimeout(targetWorkspaceId, pushbackId);
				return { pushbackId, status: 'confirmed_committed' };
			}
			return { pushbackId, status: 'still_unresolved' };
		});
	}

	/**
	 * Resolve a `[CREW-PUSHBACK]` card through the single-writer serialized bridge.
	 * Enforces regex validation, SafeGate non-overridability, DLP scrubbing,
	 * optimistic `expectedStatus: 'open'`, `<= 15s` timeout, and append-only journaling.
	 */
	async resolvePushback(
		request: CrewPushbackResolveRequest,
		actor = 'human-desktop'
	): Promise<CrewPushbackReceipt> {
		const timestampMs = this.now();
		const safeActor =
			sanitizeUntrustedText(actor, { preserveNewlines: false, maxChars: 64 }) || 'human';

		// 1. Validate inputs strictly before queueing or spawning
		if (!request || typeof request !== 'object') {
			return this.errorReceipt(
				'',
				'approve',
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				'Missing pushback resolution request.'
			);
		}
		if (!isValidCrewPushbackId(request.pushbackId)) {
			return this.errorReceipt(
				String(request.pushbackId ?? ''),
				'approve',
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				'Invalid pushbackId: must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.'
			);
		}
		if (!(CREW_PUSHBACK_ACTIONS as readonly string[]).includes(request.action)) {
			return this.errorReceipt(
				request.pushbackId,
				'approve',
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Invalid pushback action: ${String(request.action)}`
			);
		}
		if (request.expectedStatus !== 'open') {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				'Optimistic expectedStatus must be "open".'
			);
		}

		const hasExplicitRequestWs =
			request.workspaceHash !== undefined && request.workspaceHash !== null;
		const normalizedRequestWs = hasExplicitRequestWs
			? normalizeWorkspaceId(request.workspaceHash)
			: null;
		if (hasExplicitRequestWs && normalizedRequestWs === null) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Invalid workspaceHash: must be a non-empty string of at most ${MAX_WORKSPACE_ID_CHARS} characters.`
			);
		}

		const initialLookup = this.lookupPushbackMeta(request.pushbackId, normalizedRequestWs);
		if (initialLookup.status === 'ambiguous') {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'CONFLICT',
				`Pushback "${request.pushbackId}" is ambiguous across multiple workspaces (${initialLookup.workspaces.join(', ')}). Specify workspaceHash to resolve the intended card.`
			);
		}
		const liveMeta = initialLookup.status === 'found' ? initialLookup.item : null;
		const hasMetaResolver = this.hasMetaResolver();
		// Fail closed on override when live pushback metadata cannot be verified.
		// A caller-supplied `safeGateHardBlock: false` must never substitute for verified policy.
		if (request.action === 'override' && liveMeta === null && hasMetaResolver) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'SAFEGATE_NON_OVERRIDABLE',
				`Cannot override pushback "${request.pushbackId}" because live SafeGate metadata could not be verified (fail-closed).`
			);
		}
		const personaId = request.personaId ?? liveMeta?.personaId ?? 'rainmaker';
		if (!isValidCrewPersonaId(personaId)) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Invalid personaId: ${String(personaId)}`
			);
		}

		const effortId = request.effortId ?? liveMeta?.effortId ?? null;
		if (effortId !== null && effortId !== '' && !isValidCrewEffortId(effortId)) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Invalid effortId: ${String(effortId)}`
			);
		}

		const severity: CrewPushbackSeverity =
			request.severity && (CREW_PUSHBACK_SEVERITIES as readonly string[]).includes(request.severity)
				? request.severity
				: (liveMeta?.severity ?? 'critical');

		const safeGateHardBlock = Boolean(
			request.safeGateHardBlock ||
			liveMeta?.safeGateHardBlock ||
			severity === 'hard-block' ||
			liveMeta?.severity === 'hard-block'
		);

		// 2. Floor #6 Hard Block: SafeGate pushbacks are strictly non-overridable
		if (safeGateHardBlock && request.action === 'override') {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'SAFEGATE_NON_OVERRIDABLE',
				'SafeGate hard-block pushbacks cannot be overridden.'
			);
		}

		// 3. Sanitize, length-check, and DLP-scrub reason text BEFORE dispatch & persistence
		const rawReason = typeof request.reason === 'string' ? request.reason : '';
		const sanitizedReason = sanitizeUntrustedText(rawReason, { preserveNewlines: false }).trim();
		if (sanitizedReason.length > MAX_PUSHBACK_REASON_CHARS) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Pushback reason exceeds maximum length of ${MAX_PUSHBACK_REASON_CHARS} characters.`
			);
		}
		if (
			(request.action === 'override' || request.action === 'guidance') &&
			sanitizedReason.length === 0
		) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`A non-empty reason is required for pushback action "${request.action}".`
			);
		}

		const reasonRedacted = sanitizedReason.length > 0 ? redactCrewText(sanitizedReason).text : null;

		const hasLiveWs = liveMeta?.workspaceHash !== undefined && liveMeta?.workspaceHash !== null;
		const normalizedLiveWs = hasLiveWs ? normalizeWorkspaceId(liveMeta!.workspaceHash) : null;
		if (hasLiveWs && normalizedLiveWs === null) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'INVALID_INPUT',
				`Live pushback metadata has an invalid workspaceHash (must be non-empty and at most ${MAX_WORKSPACE_ID_CHARS} characters).`
			);
		}
		if (
			normalizedRequestWs !== null &&
			normalizedLiveWs !== null &&
			normalizedRequestWs !== normalizedLiveWs
		) {
			return this.errorReceipt(
				request.pushbackId,
				request.action,
				safeActor,
				timestampMs,
				'CONFLICT',
				`Requested workspaceHash "${normalizedRequestWs}" conflicts with live pushback workspace "${normalizedLiveWs}".`
			);
		}

		const workspaceId = normalizedLiveWs ?? normalizedRequestWs ?? 'default';

		// 4. Serialize through keyed write queue keyed by canonical CREW_CONFIG_DIR
		return this.writeQueue.enqueue(this.getLockKey(), async () => {
			const resolvedAtMs = this.now();

			// First reload durable recovery entries and unresolved timeout markers before dispatch.
			this.loadPendingAuditJournal();
			this.loadUnresolvedTimeouts();

			// Refresh authoritative metadata first so workspace selection, journal lookup, pending-state
			// keys, and writes all use the exact same validated normalized workspace hash.
			const refreshedLookup = hasMetaResolver
				? this.lookupPushbackMeta(request.pushbackId, normalizedRequestWs)
				: initialLookup;
			if (refreshedLookup.status === 'ambiguous') {
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'CONFLICT',
					`Pushback "${request.pushbackId}" is ambiguous across multiple workspaces (${refreshedLookup.workspaces.join(', ')}). Specify workspaceHash to resolve the intended card.`
				);
			}
			const refreshedMeta = refreshedLookup.status === 'found' ? refreshedLookup.item : null;
			let effectiveWorkspaceId = workspaceId;
			if (refreshedMeta?.workspaceHash !== undefined && refreshedMeta?.workspaceHash !== null) {
				const normalizedRefreshedWs = normalizeWorkspaceId(refreshedMeta.workspaceHash);
				if (normalizedRefreshedWs === null) {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'INVALID_INPUT',
						`Refreshed pushback metadata has an invalid workspaceHash (must be non-empty and at most ${MAX_WORKSPACE_ID_CHARS} characters).`
					);
				}
				if (normalizedRequestWs !== null && normalizedRequestWs !== normalizedRefreshedWs) {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'CONFLICT',
						`Requested workspaceHash "${normalizedRequestWs}" conflicts with live pushback workspace "${normalizedRefreshedWs}".`
					);
				}
				effectiveWorkspaceId = normalizedRefreshedWs;
			}

			const stateKey = pushbackStateKey(effectiveWorkspaceId, request.pushbackId);
			const pendingAudit = this.pendingAuditByPushback.get(stateKey);
			if (pendingAudit) {
				let flushedNow = false;
				let recoveryCleanupFailed = false;
				try {
					if (
						!this.cacheDb.getLatestDecisionForPushback(request.pushbackId, pendingAudit.workspaceId)
					) {
						this.cacheDb.appendDecisionJournal(pendingAudit);
					}
					this.pendingAuditByPushback.delete(stateKey);
					this.inMemoryOnlyPendingAuditKeys.delete(stateKey);
					this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
					flushedNow = true;
					try {
						this.persistPendingAuditJournal();
					} catch {
						recoveryCleanupFailed = true;
					}
				} catch {
					flushedNow = false;
				}
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'CONFLICT',
					flushedNow
						? recoveryCleanupFailed
							? `Pushback "${request.pushbackId}" was already resolved via crew CLI and reconciled to the local audit journal, but updating the durable recovery file failed.`
							: `Pushback "${request.pushbackId}" was already resolved via crew CLI and has been reconciled to the local audit journal.`
						: `Pushback "${request.pushbackId}" already succeeded in crew CLI; local audit journal reconciliation is still pending.`
				);
			}
			if (this.pendingAuditByPushback.size > 0) {
				this.reconcilePendingAuditJournal();
			}

			// Optimistic concurrency check & authoritative SafeGate policy recheck INSIDE the write queue.
			const existingJournal = this.cacheDb.getLatestDecisionForPushback(
				request.pushbackId,
				effectiveWorkspaceId
			);

			if (existingJournal || (refreshedMeta && refreshedMeta.status !== 'open')) {
				this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'CONFLICT',
					`Pushback "${request.pushbackId}" has already been resolved.`
				);
			}

			let activeMeta: CrewPushbackItem | null = refreshedMeta;
			const pendingTimeout = this.unresolvedTimeoutsByPushback.get(stateKey);
			if (pendingTimeout !== undefined) {
				let releasedUncommitted = false;
				let confirmedCommitted = false;
				let committedActionUnresolved = false;
				if (this.reconcileTimeoutStatus) {
					try {
						const outcome = parseTimeoutReconcileOutcome(
							await this.reconcileTimeoutStatus(
								request.pushbackId,
								pendingTimeout.timedOutAtMs,
								effectiveWorkspaceId
							)
						);
						if (outcome.status === 'not_committed') {
							this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
							releasedUncommitted = true;
						} else if (outcome.status === 'committed') {
							const committedAction = outcome.committedAction ?? pendingTimeout.action ?? null;
							if (!committedAction) {
								// Legacy or incomplete timeout marker without an identified committed action:
								// keep retry blocked without inventing 'approve' or substituting request.action.
								committedActionUnresolved = true;
							} else {
								confirmedCommitted = true;
								const recorded = this.recordCommittedTimeoutReconciliation(
									effectiveWorkspaceId,
									request.pushbackId,
									committedAction
								);
								if (recorded) {
									this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
								}
							}
						}
					} catch {
						releasedUncommitted = false;
					}
				}
				if (!releasedUncommitted) {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'CONFLICT',
						committedActionUnresolved
							? `Previous resolution attempt for pushback "${request.pushbackId}" committed externally during timeout reconciliation, but the committed action could not be determined from the timeout marker or reconciler; retry remains blocked.`
							: confirmedCommitted
								? `Pushback "${request.pushbackId}" was confirmed committed externally during timeout reconciliation and cannot be re-dispatched.`
								: `Previous resolution attempt for pushback "${request.pushbackId}" timed out and its external state is unresolved. Reconcile or verify authoritative pushback state before retrying.`
					);
				}

				// Re-check pending audit, local decision journal, and live card metadata AFTER the
				// async reconciliation wait so state/policy changes during the wait are never bypassed.
				this.loadPendingAuditJournal();
				if (
					this.pendingAuditByPushback.has(stateKey) ||
					this.cacheDb.getLatestDecisionForPushback(request.pushbackId, effectiveWorkspaceId)
				) {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'CONFLICT',
						`Pushback "${request.pushbackId}" has already been resolved.`
					);
				}
				if (hasMetaResolver) {
					const lookupWs =
						normalizedRequestWs ?? (refreshedMeta?.workspaceHash ? effectiveWorkspaceId : null);
					const postWaitLookup = this.lookupPushbackMeta(request.pushbackId, lookupWs);
					if (postWaitLookup.status === 'ambiguous') {
						return this.errorReceipt(
							request.pushbackId,
							request.action,
							safeActor,
							resolvedAtMs,
							'CONFLICT',
							`Pushback "${request.pushbackId}" is ambiguous across multiple workspaces (${postWaitLookup.workspaces.join(', ')}). Specify workspaceHash to resolve the intended card.`
						);
					}
					activeMeta = postWaitLookup.status === 'found' ? postWaitLookup.item : null;
					if (activeMeta && activeMeta.status !== 'open') {
						return this.errorReceipt(
							request.pushbackId,
							request.action,
							safeActor,
							resolvedAtMs,
							'CONFLICT',
							`Pushback "${request.pushbackId}" has already been resolved.`
						);
					}
				}
			}

			// Recheck SafeGate policy against fresh authoritative metadata right before mutation.
			if (request.action === 'override' && hasMetaResolver && activeMeta === null) {
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'SAFEGATE_NON_OVERRIDABLE',
					`Cannot override pushback "${request.pushbackId}" because authoritative SafeGate metadata is missing inside the write queue (fail-closed).`
				);
			}
			const effectiveSeverity: CrewPushbackSeverity = activeMeta?.severity ?? severity;
			const effectiveSafeGateHardBlock = Boolean(
				request.safeGateHardBlock ||
				activeMeta?.safeGateHardBlock ||
				severity === 'hard-block' ||
				effectiveSeverity === 'hard-block'
			);
			if (effectiveSafeGateHardBlock && request.action === 'override') {
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'SAFEGATE_NON_OVERRIDABLE',
					'SafeGate hard-block pushbacks cannot be overridden.'
				);
			}

			// Validate binary (explicit symlink override fails closed; missing PATH falls back to journal)
			const binaryCheck = resolveCrewBinary(this.crewBinaryPath, this.baseEnv, this.platform);
			if (!binaryCheck.ok) {
				if (binaryCheck.reason === 'symlink') {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'INVALID_INPUT',
						'Refused to execute symlinked crew binary.'
					);
				}
				if (this.crewBinaryPath && binaryCheck.reason !== 'missing') {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'INVALID_INPUT',
						`Invalid crew binary (${binaryCheck.reason ?? 'unknown'}).`
					);
				}
			}

			const nextStatus = actionToPushbackStatus(request.action);
			let persistedTo: 'crew_cli' | 'maestro_local_journal' = 'maestro_local_journal';
			let crewCliSynced = false;
			let cliExitCode: number | null = null;
			let clearGuardAfterDurableAudit = false;

			if (binaryCheck.resolvedPath) {
				// Record durable in-flight guard BEFORE dispatching the external CLI mutation so
				// restarts or failed post-timeout writes cannot lose the retry block (fail-closed).
				const preGuard = this.setUnresolvedTimeout(
					effectiveWorkspaceId,
					request.pushbackId,
					resolvedAtMs,
					request.action
				);
				if (!preGuard.ok) {
					// No CLI mutation was dispatched; release temporary in-memory guard and fail closed.
					this.unresolvedTimeoutsByPushback.delete(stateKey);
					this.inMemoryOnlyTimeoutKeys.delete(stateKey);
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'CLI_ERROR',
						`Failed to persist durable pre-dispatch timeout guard (${preGuard.error}); refusing to dispatch crew CLI (fail-closed).`
					);
				}

				const argv = buildPushbackResolveArgv({
					pushbackId: request.pushbackId,
					action: request.action,
					personaId,
					severity: effectiveSeverity,
					effortId,
					reasonRedacted,
					safeGateHardBlock: effectiveSafeGateHardBlock,
				});
				const scrubbedEnv = buildScrubbedCrewCliEnv(this.configDir, this.baseEnv, this.platform);

				const execResult = await this.execRunner(binaryCheck.resolvedPath, argv, {
					env: scrubbedEnv,
					timeoutMs: this.timeoutMs,
					maxBuffer: CREW_CLI_BRIDGE_MAX_STDOUT_BYTES,
					shell: false,
				});

				const outputCapUncertain =
					execResult.overflowed === true && execResult.exitCode !== 0 && !execResult.notFound;
				if (execResult.timedOut || outputCapUncertain) {
					const persistCheck = this.setUnresolvedTimeout(
						effectiveWorkspaceId,
						request.pushbackId,
						resolvedAtMs,
						request.action
					);
					const baseMsg = execResult.timedOut
						? `crew CLI timed out after ${this.timeoutMs}ms; mutation state is unresolved until reconciled.`
						: `crew CLI output exceeded maxBuffer (${CREW_CLI_BRIDGE_MAX_STDOUT_BYTES} bytes) and terminated with exit code ${String(execResult.exitCode)}; mutation state is unresolved until reconciled.`;
					const fullMsg = persistCheck.ok
						? baseMsg
						: `${baseMsg} Durable timeout recovery persistence failed (${persistCheck.error}); in-memory retry block remains active.`;
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						execResult.timedOut ? 'TIMEOUT' : 'CLI_ERROR',
						fullMsg
					);
				}

				if (execResult.notFound) {
					// Binary vanished before spawning: no mutation started, clear in-flight guard and degrade cleanly
					this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
					persistedTo = 'maestro_local_journal';
					crewCliSynced = false;
					cliExitCode = null;
				} else if (execResult.exitCode !== 0) {
					this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
					const errDetail = redactCrewText(
						sanitizeUntrustedText(
							execResult.stderr || execResult.errorMessage || 'crew CLI error',
							{
								preserveNewlines: false,
								maxChars: 240,
							}
						)
					).text;
					return {
						ok: false,
						journalId: null,
						pushbackId: request.pushbackId,
						action: request.action,
						status: 'open',
						persistedTo: 'none',
						crewCliSynced: false,
						cliExitCode: execResult.exitCode,
						reasonRedacted,
						actor: safeActor,
						resolvedAtMs,
						item: activeMeta,
						errorCode: 'CLI_ERROR',
						error: errDetail,
					};
				} else {
					// Keep the durable retry guard in place until either SQLite crew_decision_journal
					// or the durable pending-audit fallback file succeeds.
					clearGuardAfterDurableAudit = true;
					persistedTo = 'crew_cli';
					crewCliSynced = true;
					cliExitCode = 0;
				}
			}

			// Append immutable audit receipt into Maestro's crew_decision_journal.
			// If external CLI mutation already succeeded and local audit append fails, keep the
			// external success recoverable (do not falsely claim CLI failure or allow duplicate
			// re-dispatch on retry).
			const journalRow: CrewDecisionJournalRow = {
				id: `dec_${generateUUID()}`,
				pushbackId: request.pushbackId,
				workspaceId: effectiveWorkspaceId,
				actor: safeActor,
				action: request.action,
				reasonRedacted,
				cliExitCode,
				persistedTo,
				createdAtMs: resolvedAtMs,
			};

			let journalId: string | null = journalRow.id;
			let auditWarning: string | undefined;
			let durableAuditRecorded = false;
			try {
				this.cacheDb.appendDecisionJournal(journalRow);
				durableAuditRecorded = true;
			} catch (err) {
				const errMsg = redactCrewText(
					sanitizeUntrustedText(err instanceof Error ? err.message : String(err), {
						preserveNewlines: false,
						maxChars: 200,
					})
				).text;
				if (crewCliSynced) {
					this.pendingAuditByPushback.set(stateKey, journalRow);
					journalId = null;
					if (this.pendingAuditRecoveryPath) {
						try {
							this.persistPendingAuditJournal();
							durableAuditRecorded = true;
							this.inMemoryOnlyPendingAuditKeys.delete(stateKey);
							auditWarning = `External crew CLI succeeded, but local audit journal append failed (${errMsg}). Pending audit reconciliation persisted for durable recovery.`;
						} catch (persistErr) {
							this.inMemoryOnlyPendingAuditKeys.add(stateKey);
							const persistErrMsg = redactCrewText(
								sanitizeUntrustedText(
									persistErr instanceof Error ? persistErr.message : String(persistErr),
									{
										preserveNewlines: false,
										maxChars: 160,
									}
								)
							).text;
							auditWarning = `External crew CLI succeeded, but local audit journal append failed (${errMsg}) and durable recovery persistence failed (${persistErrMsg}). Pending audit row is kept in memory and the durable retry guard remains active to prevent duplicate dispatch.`;
						}
					} else {
						this.inMemoryOnlyPendingAuditKeys.add(stateKey);
						auditWarning = `External crew CLI succeeded, but local audit journal append failed (${errMsg}). Pending audit reconciliation recorded in memory only and the retry guard remains active.`;
					}
				} else {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'CLI_ERROR',
						`Failed to persist local decision journal: ${errMsg}`
					);
				}
			}

			if (clearGuardAfterDurableAudit && durableAuditRecorded) {
				this.clearUnresolvedTimeout(effectiveWorkspaceId, request.pushbackId);
			}

			const updatedItem: CrewPushbackItem | null = activeMeta
				? {
						...activeMeta,
						status: nextStatus,
						resolutionReason: reasonRedacted,
						resolutionSource: persistedTo,
						resolvedAtMs,
					}
				: null;

			return {
				ok: true,
				journalId,
				pushbackId: request.pushbackId,
				action: request.action,
				status: nextStatus,
				persistedTo,
				crewCliSynced,
				cliExitCode,
				reasonRedacted,
				actor: safeActor,
				resolvedAtMs,
				item: updatedItem,
				...(auditWarning ? { error: auditWarning } : {}),
			};
		});
	}

	/**
	 * Read effective workspace Rigor & Autonomy posture from Maestro's `crew_posture_overrides`
	 * combined with read-only defaults (INV-CREW-01: never mutates external `.crew.json` or `ledger.db`).
	 */
	getPosture(workspaceId: string, defaults: CrewPostureDefaults = {}): CrewPostureConfig {
		const scope = workspaceId.trim() || 'default';
		const rows = this.cacheDb.listPostureOverrides(scope);
		const workspaceRow = rows.find((r) => r.personaId === '') ?? null;

		const personaRigorOverrides: Record<string, CrewRigorLevel> = {};
		for (const row of rows) {
			if (row.personaId && row.rigor) {
				personaRigorOverrides[row.personaId] = row.rigor;
			}
		}

		const rigor: CrewRigorLevel = workspaceRow?.rigor ?? defaults.rigor ?? 'full';
		const autonomy: CrewPostureAutonomyLevel =
			workspaceRow?.autonomy ?? defaults.autonomy ?? 'critical-only';

		const hasOverride = workspaceRow !== null || Object.keys(personaRigorOverrides).length > 0;

		return {
			workspaceId: scope,
			rigor,
			autonomy,
			personaRigorOverrides,
			persistenceTarget: 'maestro-cache',
			source: hasOverride ? 'maestro_override' : (defaults.source ?? 'default'),
			updatedAtMs: workspaceRow?.updatedAtMs ?? null,
			updatedBy: workspaceRow?.updatedBy ?? null,
		};
	}

	/**
	 * Persist workspace or per-persona Rigor/Autonomy overrides strictly in Maestro's
	 * `crew-cache.sqlite` (`crew_posture_overrides`), serialized through `createKeyedWriteQueue`.
	 */
	async setPosture(
		input: CrewPostureSetInput,
		defaults: CrewPostureDefaults = {}
	): Promise<CrewPostureConfig> {
		const scope = (input.workspaceId ?? '').trim() || 'default';
		const personaKey = input.personaId ? input.personaId.trim() : '';

		if (personaKey.length > 0 && !isValidCrewPersonaId(personaKey)) {
			throw new Error(`Invalid personaId for posture override: ${personaKey}`);
		}
		if (input.rigor !== undefined && !isCrewRigorLevel(input.rigor)) {
			throw new Error(`Invalid rigor level: ${String(input.rigor)}`);
		}
		if (input.autonomy !== undefined) {
			const normalized = normalizeCrewPostureAutonomy(input.autonomy, 'critical-only');
			if (
				!isCrewPostureAutonomyLevel(input.autonomy) &&
				String(input.autonomy).replace(/_/g, '-') !== normalized
			) {
				throw new Error(`Invalid autonomy level: ${String(input.autonomy)}`);
			}
		}

		const safeActor =
			sanitizeUntrustedText(input.actor ?? 'human-desktop', {
				preserveNewlines: false,
				maxChars: 64,
			}) || 'human';

		return this.writeQueue.enqueue(this.getLockKey(), async () => {
			if (input.clearOverride) {
				this.cacheDb.deletePostureOverride(scope, personaKey);
				return this.getPosture(scope, defaults);
			}

			const existing = this.cacheDb.getPostureOverride(scope, personaKey);
			const nextRigor = input.rigor !== undefined ? input.rigor : (existing?.rigor ?? null);
			const nextAutonomy =
				personaKey === ''
					? input.autonomy !== undefined
						? normalizeCrewPostureAutonomy(input.autonomy)
						: (existing?.autonomy ?? null)
					: null;

			this.cacheDb.upsertPostureOverride({
				workspaceId: scope,
				personaId: personaKey,
				rigor: nextRigor,
				autonomy: nextAutonomy,
				updatedAtMs: this.now(),
				updatedBy: safeActor,
			});

			return this.getPosture(scope, defaults);
		});
	}

	private errorReceipt(
		pushbackId: string,
		action: CrewPushbackAction,
		actor: string,
		resolvedAtMs: number,
		errorCode: NonNullable<CrewPushbackReceipt['errorCode']>,
		error: string
	): CrewPushbackReceipt {
		return {
			ok: false,
			journalId: null,
			pushbackId,
			action,
			status: 'open',
			persistedTo: 'none',
			crewCliSynced: false,
			cliExitCode: null,
			reasonRedacted: null,
			actor,
			resolvedAtMs,
			item: null,
			errorCode,
			error,
		};
	}
}
