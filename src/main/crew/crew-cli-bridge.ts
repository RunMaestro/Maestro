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

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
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
import { resolveCrewConfigDir } from './ingestors/crew-ledger-reader';
import { sanitizeUntrustedText } from './path-safety';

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
	notFound: boolean;
	errorMessage?: string;
}

export type CrewCliExecRunner = (
	binaryPath: string,
	argv: string[],
	options: CrewCliExecOptions
) => Promise<CrewCliExecResult>;

export interface CrewCliBridgeOptions {
	cacheDb: CrewCacheDB;
	configDir?: string;
	/** Explicit non-symlink path to the `crew` binary (optional; auto-probed from PATH otherwise). */
	crewBinaryPath?: string | null;
	/** Timeout cap in ms (clamped strictly to `<= 15_000`). */
	timeoutMs?: number;
	/** Optional lookup for live pushback metadata (severity, safeGateHardBlock, current status). */
	resolvePushbackMeta?: (pushbackId: string) => CrewPushbackItem | null;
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
	const env: NodeJS.ProcessEnv = {
		CREW_CONFIG_DIR: configDir,
	};

	const pathValue = baseEnv.PATH ?? baseEnv.Path;
	if (typeof pathValue === 'string' && pathValue.length > 0) {
		env.PATH = pathValue;
	}

	const homeValue =
		platform === 'win32'
			? (baseEnv.USERPROFILE ?? baseEnv.HOME ?? os.homedir())
			: (baseEnv.HOME ?? os.homedir());
	if (typeof homeValue === 'string' && homeValue.length > 0) {
		env.HOME = homeValue;
		if (platform === 'win32') {
			env.USERPROFILE = homeValue;
		}
	}

	if (platform === 'win32') {
		if (baseEnv.SYSTEMROOT) env.SYSTEMROOT = baseEnv.SYSTEMROOT;
		if (baseEnv.COMSPEC) env.COMSPEC = baseEnv.COMSPEC;
		if (baseEnv.PATHEXT) env.PATHEXT = baseEnv.PATHEXT;
	}

	return env;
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
	if (platform !== 'win32' && (lstat.mode & 0o111) === 0) {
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
	const candidates = platform === 'win32' ? ['crew.exe', 'crew.cmd', 'crew'] : ['crew'];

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

/** Default `execFile` runner enforcing `shell: false` and strict timeout/buffer caps. */
export const defaultCrewCliExecRunner: CrewCliExecRunner = (binaryPath, argv, options) => {
	return new Promise<CrewCliExecResult>((resolve) => {
		const clampedTimeout = Math.max(1, Math.min(options.timeoutMs, CREW_CLI_BRIDGE_TIMEOUT_MS));
		const clampedMaxBuffer = Math.max(
			1024,
			Math.min(options.maxBuffer, CREW_CLI_BRIDGE_MAX_STDOUT_BYTES)
		);

		execFile(
			binaryPath,
			argv,
			{
				cwd: options.cwd,
				env: options.env,
				timeout: clampedTimeout,
				maxBuffer: clampedMaxBuffer,
				shell: false,
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				const outText = typeof stdout === 'string' ? stdout : String(stdout ?? '');
				const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');

				if (!error) {
					resolve({
						exitCode: 0,
						stdout: outText,
						stderr: errText,
						timedOut: false,
						notFound: false,
					});
					return;
				}

				const errObj = error as NodeJS.ErrnoException & {
					killed?: boolean;
					signal?: string | null;
					code?: string | number;
				};
				const notFound = errObj.code === 'ENOENT';
				const timedOut =
					errObj.code === 'ETIMEDOUT' ||
					(Boolean(errObj.killed) && (errObj.signal === 'SIGTERM' || errObj.signal === 'SIGKILL'));
				const numericExit = typeof errObj.code === 'number' ? errObj.code : null;

				resolve({
					exitCode: numericExit,
					stdout: outText,
					stderr: errText,
					timedOut,
					notFound,
					errorMessage: errObj.message,
				});
			}
		);
	});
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

// ---------------------------------------------------------------------------
// CrewCliBridge
// ---------------------------------------------------------------------------

export class CrewCliBridge {
	private readonly cacheDb: CrewCacheDB;
	private readonly configDir: string;
	private readonly crewBinaryPath: string | null | undefined;
	private readonly timeoutMs: number;
	private readonly resolvePushbackMeta?: (pushbackId: string) => CrewPushbackItem | null;
	private readonly execRunner: CrewCliExecRunner;
	private readonly now: () => number;
	private readonly writeQueue: KeyedWriteQueue;
	private readonly platform: NodeJS.Platform;
	private readonly baseEnv: NodeJS.ProcessEnv;

	constructor(options: CrewCliBridgeOptions) {
		this.cacheDb = options.cacheDb;
		this.configDir = resolveCrewConfigDir(options.configDir);
		this.crewBinaryPath = options.crewBinaryPath;
		this.timeoutMs = Math.max(
			1,
			Math.min(options.timeoutMs ?? CREW_CLI_BRIDGE_TIMEOUT_MS, CREW_CLI_BRIDGE_TIMEOUT_MS)
		);
		this.resolvePushbackMeta = options.resolvePushbackMeta;
		this.execRunner = options.execRunner ?? defaultCrewCliExecRunner;
		this.now = options.now ?? (() => Date.now());
		this.writeQueue = options.writeQueue ?? createKeyedWriteQueue();
		this.platform = options.platform ?? process.platform;
		this.baseEnv = options.baseEnv ?? process.env;
	}

	/** Canonical lock key for `createKeyedWriteQueue`. */
	getLockKey(): string {
		return canonicalizeConfigDirKey(this.configDir);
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

		const liveMeta = this.resolvePushbackMeta?.(request.pushbackId) ?? null;
		const hasMetaResolver = typeof this.resolvePushbackMeta === 'function';
		// Fail closed on override when live pushback metadata cannot be verified and the caller omitted safeGateHardBlock.
		if (
			request.action === 'override' &&
			liveMeta === null &&
			request.safeGateHardBlock === undefined &&
			hasMetaResolver
		) {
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

		const workspaceId = request.workspaceHash ?? liveMeta?.workspaceHash ?? 'default';

		// 4. Serialize through keyed write queue keyed by canonical CREW_CONFIG_DIR
		return this.writeQueue.enqueue(this.getLockKey(), async () => {
			const resolvedAtMs = this.now();

			// Optimistic concurrency check inside the serialized critical section
			const existingJournal = this.cacheDb.getLatestDecisionForPushback(request.pushbackId);
			const refreshedMeta = this.resolvePushbackMeta?.(request.pushbackId) ?? liveMeta;
			if (existingJournal || (refreshedMeta && refreshedMeta.status !== 'open')) {
				return this.errorReceipt(
					request.pushbackId,
					request.action,
					safeActor,
					resolvedAtMs,
					'CONFLICT',
					`Pushback "${request.pushbackId}" has already been resolved.`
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

			if (binaryCheck.resolvedPath) {
				const argv = buildPushbackResolveArgv({
					pushbackId: request.pushbackId,
					action: request.action,
					personaId,
					severity,
					effortId,
					reasonRedacted,
					safeGateHardBlock,
				});
				const scrubbedEnv = buildScrubbedCrewCliEnv(this.configDir, this.baseEnv, this.platform);

				const execResult = await this.execRunner(binaryCheck.resolvedPath, argv, {
					env: scrubbedEnv,
					timeoutMs: this.timeoutMs,
					maxBuffer: CREW_CLI_BRIDGE_MAX_STDOUT_BYTES,
					shell: false,
				});

				if (execResult.timedOut) {
					return this.errorReceipt(
						request.pushbackId,
						request.action,
						safeActor,
						resolvedAtMs,
						'TIMEOUT',
						`crew CLI timed out after ${this.timeoutMs}ms.`
					);
				}

				if (execResult.notFound) {
					// Binary vanished between probe and exec: degrade cleanly to local journal
					persistedTo = 'maestro_local_journal';
					crewCliSynced = false;
					cliExitCode = null;
				} else if (execResult.exitCode !== 0) {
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
						item: refreshedMeta,
						errorCode: 'CLI_ERROR',
						error: errDetail,
					};
				} else {
					persistedTo = 'crew_cli';
					crewCliSynced = true;
					cliExitCode = 0;
				}
			}

			// Append immutable audit receipt into Maestro's crew_decision_journal
			const journalRow: CrewDecisionJournalRow = {
				id: `dec_${generateUUID()}`,
				pushbackId: request.pushbackId,
				workspaceId,
				actor: safeActor,
				action: request.action,
				reasonRedacted,
				cliExitCode,
				persistedTo,
				createdAtMs: resolvedAtMs,
			};
			this.cacheDb.appendDecisionJournal(journalRow);

			const updatedItem: CrewPushbackItem | null = refreshedMeta
				? {
						...refreshedMeta,
						status: nextStatus,
						resolutionReason: reasonRedacted,
						resolutionSource: persistedTo,
						resolvedAtMs,
					}
				: null;

			return {
				ok: true,
				journalId: journalRow.id,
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
