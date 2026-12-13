/**
 * Shared CLI helper for Maestro Cue boundary policy commands and inline
 * policy flags (`--override`, `--acknowledge-risk`, `--scope`, `--ttl`,
 * `--reason`, `--confirm-phrase`).
 *
 * Routes live desktop requests over the authenticated local WebSocket bridge
 * when Maestro Desktop is running (and no explicit `--data-dir` /
 * `--policy-key-file` was supplied), and otherwise instantiates the
 * Electron-free `CuePolicyService` directly in-process against the resolved
 * data directory.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import type { Command } from 'commander';
import {
	CUE_WAIVER_SCOPES,
	CuePolicyError,
	type CueActorSurface,
	type CuePolicyBlockedCliPayload,
	type CuePolicyErrorCode,
	type CuePolicyEvaluation,
	type CuePolicyViolation,
	type CueWaiverRecord,
	type CueWaiverScope,
} from '../../shared/cue/policy-contracts';
import { isCliServerRunning } from '../../shared/cli-server-discovery';
import { resolveUserDataDir } from '../../shared/userDataDir';
import type {
	CueEscalationGateAdapter,
	CueSusFactorAdapter,
} from '../../main/cue/policy/cue-policy-runtime';
import type { CuePolicyReceiptBackend } from '../../main/cue/policy/cue-policy-receipt-store';
import type {
	CuePolicyService,
	CueEvaluateConfigInput,
	CueGrantWaiverRequest,
} from '../../main/cue/policy/cue-policy-service';
import { ExitCode, PolicyBlockedError, isPolicyBlockedError } from '../exit-codes';
import { applyDataDirOption, requireDataDirOrExit } from './data-dir-option';
import {
	CommandTimeoutError,
	MaestroNotRunningError,
	UnsupportedCommandError,
	withMaestroClient,
} from './maestro-client';
import { ConnectionClosedError } from '../../shared/maestro-lib/client/bridge-connection';
import { resolveCliPath } from '../utils/parse';

/** Timeout for desktop policy WS calls (ms). */
const POLICY_WS_TIMEOUT_MS = 15_000;

/** Inline policy flags accepted by `cue engine start`, `cue schedule`, `cue trigger`, and `bundle import`. */
export interface InlineCuePolicyOptions {
	override?: string[];
	acknowledgeRisk?: string[];
	scope?: string;
	ttl?: string;
	reason?: string;
	confirmPhrase?: string;
	policyKeyFile?: string;
	dataDir?: string;
	json?: boolean;
}

export interface PolicyTransportOptions {
	dataDir?: string;
	policyKeyFile?: string;
	/** Skip creating a missing dataDir (used by read-only dry-runs before provisioning). */
	createDataDir?: boolean;
	/** Force offline in-process execution even when the desktop WS bridge is up. */
	forceOffline?: boolean;
	json?: boolean;
}

export interface ParsedInlineOverride {
	policyId: string;
	value: unknown;
}

const VALID_POLICY_ERROR_CODES: ReadonlySet<string> = new Set<CuePolicyErrorCode>([
	'CUE_SAFETY_FLOOR_VIOLATION',
	'CUE_POLICY_BLOCKED',
	'CUE_POLICY_WARNING',
	'CUE_MANAGED_CEILING_EXCEEDED',
	'CUE_ANCHOR_UNAVAILABLE',
	'CUE_WAIVER_INVALID',
	'CUE_ESCALATION_CONFLICT',
	'CUE_ESCALATION_EXPIRED',
	'CUE_REMOTE_ACTOR_FORBIDDEN',
]);

/** Register the canonical inline policy flags on a Commander subcommand. */
export function addInlinePolicyOptions(command: Command): Command {
	return command
		.option(
			'--override <policy-id=value>',
			'Explicitly override a Tier 1/2 Cue guardrail (repeatable, e.g. cue.guard.max-concurrent=8)',
			(val: string, prev: string[]) => [...prev, val],
			[] as string[]
		)
		.option(
			'--acknowledge-risk <policy-id>',
			'Explicitly acknowledge a Tier 2/3 Cue boundary risk (repeatable; --force never satisfies this)',
			(val: string, prev: string[]) => [...prev, val],
			[] as string[]
		)
		.option(
			'--scope <scope>',
			'Waiver scope for inline policy overrides: once, duration, subscription, pipeline, project, global (default: once)'
		)
		.option(
			'--ttl <duration>',
			'Waiver duration for --scope duration or Tier 3 subscription (e.g. 15m, 1h, 24h, 7d)'
		)
		.option(
			'--reason <text>',
			'Reason recorded in the policy audit trail (required >= 8 chars for Tier 3)'
		)
		.option(
			'--confirm-phrase <exact>',
			'Exact confirmation phrase required for Tier 3 critical rules (printed in violation output)'
		)
		.option(
			'--policy-key-file <path>',
			'Explicit 0400/0600 key file for headless Tier 3 policy receipts when OS keyring is unavailable'
		);
}

/** Parse a compact policy TTL string (`15m`, `1h`, `24h`, `7d`) into milliseconds. */
export function parsePolicyTtlMs(raw: string): number {
	const trimmed = raw.trim().toLowerCase();
	const match = /^(\d+)\s*([mhd])$/.exec(trimmed);
	if (!match) {
		throw new Error(`Invalid --ttl "${raw}" (expected <n>m, <n>h, or <n>d, e.g. 15m, 1h, 24h, 7d)`);
	}
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount <= 0) {
		throw new Error(`Invalid --ttl "${raw}": duration must be positive`);
	}
	const unit = match[2];
	const multiplier = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
	return amount * multiplier;
}

/** Parse a `--scope` argument strictly against `CUE_WAIVER_SCOPES`. */
export function parsePolicyScope(raw: string): CueWaiverScope {
	const trimmed = raw.trim().toLowerCase();
	if ((CUE_WAIVER_SCOPES as readonly string[]).includes(trimmed)) {
		return trimmed as CueWaiverScope;
	}
	throw new Error(`Invalid --scope "${raw}" (expected one of: ${CUE_WAIVER_SCOPES.join(', ')})`);
}

/** Parse `--override <policy-id>=<value>` into `{ policyId, value }`. */
export function parseOverrideFlag(raw: string): ParsedInlineOverride {
	const idx = raw.indexOf('=');
	if (idx <= 0 || idx === raw.length - 1) {
		throw new Error(`Invalid --override "${raw}" (expected <policy-id>=<value>)`);
	}
	const policyId = raw.slice(0, idx).trim();
	const rawValue = raw.slice(idx + 1).trim();
	if (!policyId || !rawValue) {
		throw new Error(`Invalid --override "${raw}" (expected <policy-id>=<value>)`);
	}
	return { policyId, value: parseCliJsonOrScalar(rawValue) };
}

/** Parse an optional JSON value (numbers, booleans, arrays, objects, quoted strings), falling back to raw string. */
export function parseCliJsonOrScalar(raw: string): unknown {
	const trimmed = raw.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		return trimmed;
	}
}

/** Build the Post #14 / Section 4.3 standardized JSON payload for `ExitCode.PolicyBlocked` (6). */
export function buildPolicyBlockedCliPayload(
	violation: CuePolicyViolation,
	allBlockingViolations?: readonly CuePolicyViolation[]
): CuePolicyBlockedCliPayload & { violations?: CuePolicyViolation[] } {
	const payload: CuePolicyBlockedCliPayload & { violations?: CuePolicyViolation[] } = {
		ok: false,
		code: violation.code,
		policyId: violation.policyId,
		tier: violation.tier,
		overridable: violation.overridable,
		enterpriseLocked: violation.enterpriseLocked,
		allowedScopes: [...violation.allowedScopes],
		maxDurationMs: violation.maxDurationMs,
		requireConfirmPhrase: violation.requireConfirmPhrase,
		...(violation.expectedConfirmPhrase !== undefined
			? { expectedConfirmPhrase: violation.expectedConfirmPhrase }
			: {}),
		requireReason: violation.requireReason,
		...(violation.minReasonLength !== undefined
			? { minReasonLength: violation.minReasonLength }
			: {}),
		...(violation.configHash !== undefined ? { configHash: violation.configHash } : {}),
		...(violation.subscriptionHash !== undefined
			? { subscriptionHash: violation.subscriptionHash }
			: {}),
		...(violation.bundleHash !== undefined ? { bundleHash: violation.bundleHash } : {}),
		...(violation.contentHash !== undefined ? { contentHash: violation.contentHash } : {}),
		blastRadius: violation.blastRadius,
		remediation: violation.remediation,
	};
	if (allBlockingViolations && allBlockingViolations.length > 1) {
		payload.violations = [...allBlockingViolations];
	}
	return payload;
}

/** Format a human-readable stderr explanation for a Cue policy violation. */
export function formatPolicyViolationText(
	violation: CuePolicyViolation,
	extraViolations?: readonly CuePolicyViolation[]
): string {
	const lines = [
		`Policy blocked (${violation.code}): [${violation.policyId}] Tier ${violation.tier}`,
		`  ${violation.message}`,
	];
	if (violation.blastRadius?.summary) {
		lines.push(`  Blast radius: ${violation.blastRadius.summary}`);
	}
	if (violation.overridable && !violation.enterpriseLocked && violation.allowedScopes.length > 0) {
		lines.push(`  Allowed scopes: ${violation.allowedScopes.join(', ')}`);
	}
	if (violation.requireConfirmPhrase && violation.expectedConfirmPhrase) {
		lines.push(`  Required confirmation phrase: "${violation.expectedConfirmPhrase}"`);
	}
	if (violation.remediation?.summary) {
		lines.push(`  Remediation: ${violation.remediation.summary}`);
	}
	if (violation.remediation?.cliCommand) {
		lines.push(`  CLI command: ${violation.remediation.cliCommand}`);
	}
	if (extraViolations && extraViolations.length > 1) {
		lines.push(`  (+${extraViolations.length - 1} additional policy violation(s))`);
	}
	return lines.join('\n');
}

/** Emit the canonical PolicyBlocked response (JSON or text) and exit with `ExitCode.PolicyBlocked` (6). */
export function emitPolicyBlockedAndExit(
	violation: CuePolicyViolation,
	options: { json?: boolean },
	allBlockingViolations?: readonly CuePolicyViolation[]
): never {
	if (options.json) {
		console.log(
			JSON.stringify(buildPolicyBlockedCliPayload(violation, allBlockingViolations), null, 2)
		);
	} else {
		console.error(formatPolicyViolationText(violation, allBlockingViolations));
	}
	process.exit(ExitCode.PolicyBlocked);
}

/** Report an invalid CLI usage error (JSON or stderr) and exit with `ExitCode.InvalidUsage` (2). */
export function failUsage(message: string, options: { json?: boolean }): never {
	if (options.json) {
		console.log(JSON.stringify({ ok: false, code: 'INVALID_USAGE', error: message }, null, 2));
	} else {
		console.error(`Error: ${message}`);
	}
	process.exit(ExitCode.InvalidUsage);
}

/** Report a policy or general error and exit with the appropriate standardized ExitCode. */
export function reportPolicyErrorAndExit(
	error: unknown,
	options: { json?: boolean },
	fallbackCode: ExitCode = ExitCode.GeneralError
): never {
	if (error instanceof PolicyBlockedError && error.violation) {
		emitPolicyBlockedAndExit(
			error.violation,
			options,
			error.evaluation?.violations.filter((v) => v.outcome !== 'warn')
		);
	}
	const message = error instanceof Error ? error.message : String(error);
	const code =
		error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
			? ((error as { code: string }).code as string)
			: undefined;
	const details =
		error &&
		typeof error === 'object' &&
		(error as { details?: unknown }).details &&
		typeof (error as { details?: unknown }).details === 'object'
			? ((error as { details: Record<string, unknown> }).details as Record<string, unknown>)
			: undefined;
	const exitCode = isPolicyBlockedError(error)
		? ExitCode.PolicyBlocked
		: error instanceof CommandTimeoutError && fallbackCode === ExitCode.GeneralError
			? ExitCode.Timeout
			: fallbackCode;

	if (options.json) {
		console.log(
			JSON.stringify(
				{
					ok: false,
					...(code ? { code } : {}),
					error: message,
					...(details && Object.keys(details).length > 0 ? { details } : {}),
				},
				null,
				2
			)
		);
	} else {
		console.error(`Error: ${message}`);
		if (details && typeof details.expectedConfirmPhrase === 'string') {
			console.error(`  Required confirmation phrase: "${details.expectedConfirmPhrase}"`);
		}
	}
	process.exit(exitCode);
}

/** Whether a CLI command should try the live Desktop WS bridge first. */
export function shouldUseDesktopPolicyBridge(options: PolicyTransportOptions): boolean {
	return (
		options.forceOffline !== true &&
		options.dataDir === undefined &&
		options.policyKeyFile === undefined &&
		isCliServerRunning()
	);
}

/** Resolve the data directory for offline policy operations, validating explicit `--data-dir` if requested. */
export function resolvePolicyDataDir(options: PolicyTransportOptions): string {
	if (options.dataDir !== undefined) {
		applyDataDirOption(options.dataDir);
		if (options.createDataDir !== true) {
			requireDataDirOrExit({ json: options.json });
		}
		return resolveCliPath(options.dataDir);
	}
	return resolveUserDataDir();
}

export interface OfflinePolicyRuntimeContext {
	service: CuePolicyService;
	dataDir: string;
	escalations: CueEscalationGateAdapter;
	susFactor: CueSusFactorAdapter;
}

/** Execute a callback against an initialized in-process Electron-free `CuePolicyService`. */
export async function withOfflineCuePolicyService<T>(
	options: PolicyTransportOptions,
	fn: (ctx: OfflinePolicyRuntimeContext) => Promise<T>
): Promise<T> {
	const dataDir = resolvePolicyDataDir(options);
	const policyKeyFilePath = options.policyKeyFile
		? resolveCliPath(options.policyKeyFile)
		: undefined;
	const [
		{
			createCuePolicyServiceForDataDir,
			getExplicitCueEscalationGateAdapter,
			getCueSusFactorAdapter,
		},
		{ CueEscalationGate },
		{ getCueDbHandle },
	] = await Promise.all([
		import('../../main/cue/policy/cue-policy-runtime'),
		import('../../main/cue/policy/cue-escalation-gate'),
		import('../../main/cue/cue-db'),
	]);
	const runtime = await createCuePolicyServiceForDataDir({
		dataDir,
		policyKeyFilePath,
		useWorker: false,
		headless: true,
		initCueDb: fs.existsSync(path.join(dataDir, 'cue.db')) || options.createDataDir === true,
	});
	try {
		const escalations =
			getExplicitCueEscalationGateAdapter() ??
			new CueEscalationGate({
				policyService: runtime.service,
				getDb: getCueDbHandle,
				headless: false,
			});
		const susFactor = getCueSusFactorAdapter(async () => runtime.service);
		return await fn({
			service: runtime.service,
			dataDir: runtime.dataDir,
			escalations,
			susFactor,
		});
	} finally {
		await runtime.dispose();
	}
}

/**
 * Mutating desktop policy/SusFactor bridge actions that MUST NOT be blindly
 * replayed offline after a post-send timeout or dropped socket (because the
 * desktop app may already have committed the mutation).
 */
const MUTATING_POLICY_BRIDGE_ACTIONS: ReadonlySet<string> = new Set([
	'cue_policy_preset_set',
	'cue_policy_waive',
	'cue_policy_batch_waive',
	'cue_policy_revoke',
	'cue_policy_revoke_all',
	'cue_policy_escalation_approve',
	'cue_policy_escalation_abort',
	'cue_susfactor_allow',
	'cue_susfactor_dismiss',
]);

/**
 * True ONLY when the error proves the desktop bridge never accepted/executed
 * the request (desktop not running, connection refused before send, or command
 * echoed back unhandled by an older/headless peer). Post-send timeouts and
 * closed connections return false so mutating requests are never replayed.
 */
function isBridgeUnavailableBeforeExecutionError(error: unknown): boolean {
	if (error instanceof MaestroNotRunningError) return true;
	if (error instanceof UnsupportedCommandError) return true;
	if (error instanceof CommandTimeoutError) return false;
	if (error instanceof ConnectionClosedError) return false;
	if (error instanceof CuePolicyError) return false;
	const message = error instanceof Error ? error.message : String(error);
	if (/timed out|timeout|socket hang up|connection closed/i.test(message)) {
		return false;
	}
	return /unknown message type|unsupported|not supported|econnrefused|not connected/i.test(message);
}

function isBridgeUnavailableOrUnsupportedError(error: unknown): boolean {
	if (isBridgeUnavailableBeforeExecutionError(error)) return true;
	if (error instanceof CuePolicyError) return false;
	const message = error instanceof Error ? error.message : String(error);
	return /timed out|timeout|socket hang up|connection closed/i.test(message);
}

/**
 * Extract explicit `pipeline_name` metadata per subscription from a policy
 * evaluation input (`config.subscriptions` or `yamlText`) so `--scope pipeline`
 * waivers always bind to the violating pipeline.
 */
function resolveSubscriptionPipelineMap(input: CueEvaluateConfigInput): {
	bySubscription: Map<string, string>;
	singlePipelineName?: string;
} {
	const bySubscription = new Map<string, string>();
	const distinctPipelines = new Set<string>();
	const collect = (subs: readonly unknown[]) => {
		for (const raw of subs) {
			if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
			const sub = raw as { name?: unknown; pipeline_name?: unknown };
			if (typeof sub.pipeline_name === 'string' && sub.pipeline_name.trim().length > 0) {
				const pipelineName = sub.pipeline_name.trim();
				distinctPipelines.add(pipelineName);
				if (typeof sub.name === 'string' && sub.name.length > 0) {
					bySubscription.set(sub.name, pipelineName);
				}
			}
		}
	};
	if (Array.isArray(input.config?.subscriptions)) {
		collect(input.config.subscriptions);
	}
	if (bySubscription.size === 0 && typeof input.yamlText === 'string' && input.yamlText.trim()) {
		try {
			const parsed = yaml.load(input.yamlText);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				const subs = (parsed as { subscriptions?: unknown }).subscriptions;
				if (Array.isArray(subs)) collect(subs);
			}
		} catch {
			// Malformed YAML is handled by CuePolicyService.
		}
	}
	return {
		bySubscription,
		singlePipelineName: distinctPipelines.size === 1 ? [...distinctPipelines][0] : undefined,
	};
}

/**
 * Send a typed `cue_*` bridge command and unwrap its `{ ok, data, code, error }`
 * envelope. Throws `CuePolicyError` for recognized policy error codes.
 */
export async function callCueBridge<T>(
	action: string,
	wsPayload: Record<string, unknown>,
	options: { timeoutMs?: number; fallbackError?: string } = {}
): Promise<T> {
	const response = await withMaestroClient((client) =>
		client.sendCommand<{
			type: string;
			ok: boolean;
			data?: T;
			code?: string;
			details?: Record<string, unknown>;
			error?: string;
		}>(
			{ type: action, ...wsPayload },
			`${action}_result`,
			options.timeoutMs ?? POLICY_WS_TIMEOUT_MS
		)
	);
	if (!response.ok) {
		const message = response.error || options.fallbackError || `Cue action "${action}" failed`;
		if (response.code && VALID_POLICY_ERROR_CODES.has(response.code)) {
			throw new CuePolicyError(response.code as CuePolicyErrorCode, message, response.details);
		}
		throw new Error(message);
	}
	return response.data as T;
}

/**
 * Call a `cue_*` desktop bridge command when the desktop is reachable (and no
 * `--data-dir` / `--policy-key-file` / `forceOffline` override is active),
 * falling back to `offlineFn` when the desktop is not running.
 */
export async function callCueBridgeOrOffline<T>(
	action: string,
	wsPayload: Record<string, unknown>,
	offlineFn: () => Promise<T> | T,
	options: PolicyTransportOptions & { timeoutMs?: number; fallbackError?: string } = {}
): Promise<{ data: T; via: 'app' | 'offline' }> {
	if (shouldUseDesktopPolicyBridge(options)) {
		try {
			const data = await callCueBridge<T>(action, wsPayload, {
				timeoutMs: options.timeoutMs,
				fallbackError: options.fallbackError,
			});
			return { data, via: 'app' };
		} catch (error) {
			if (!(error instanceof MaestroNotRunningError)) {
				throw error;
			}
		}
	}
	const data = await offlineFn();
	return { data, via: 'offline' };
}

/**
 * Execute a Cue CLI command action, rendering JSON or text output, optionally
 * exiting with a non-zero code, and routing thrown errors through
 * `reportPolicyErrorAndExit`.
 */
export async function runCueAction<T>(
	options: { json?: boolean },
	run: () => Promise<{ data: T; via: 'app' | 'offline' }>,
	format: {
		json: (data: T, via: 'app' | 'offline') => unknown;
		text: (data: T, via: 'app' | 'offline') => void;
		exitCode?: (data: T) => ExitCode | undefined;
	}
): Promise<void> {
	let result: { data: T; via: 'app' | 'offline' };
	try {
		result = await run();
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
	if (options.json) {
		console.log(JSON.stringify(format.json(result.data, result.via), null, 2));
	} else {
		format.text(result.data, result.via);
	}
	const code = format.exitCode?.(result.data);
	if (code !== undefined) process.exit(code);
}

/**
 * Call a `cue_policy_*` or `cue_susfactor_*` action through the live Desktop
 * WebSocket bridge when running, transparently falling back to the Electron-free
 * in-process `CuePolicyService` when the desktop app is closed, older than the
 * CLI, or `--data-dir` is set.
 *
 * For mutating actions, post-send timeouts and dropped connections do NOT fall
 * back offline, preventing duplicate waiver grants or conflicting mutations.
 */
export async function callCuePolicyBackend<T>(
	action: string,
	wsPayload: Record<string, unknown>,
	offlineFn: (ctx: OfflinePolicyRuntimeContext) => Promise<T>,
	options: PolicyTransportOptions = {}
): Promise<{ data: T; via: 'app' | 'offline' }> {
	if (shouldUseDesktopPolicyBridge(options)) {
		try {
			const data = await callCueBridge<T>(action, wsPayload, {
				fallbackError: `Cue policy action "${action}" failed`,
			});
			return { data, via: 'app' };
		} catch (error) {
			const canFallback = MUTATING_POLICY_BRIDGE_ACTIONS.has(action)
				? isBridgeUnavailableBeforeExecutionError(error)
				: isBridgeUnavailableOrUnsupportedError(error);
			if (!canFallback) {
				throw error;
			}
			// App exited before accepting the request, or is an older/headless build
			// without this `cue_policy_*` WS handler; fall through to offline mode.
		}
	}

	const data = await withOfflineCuePolicyService(options, offlineFn);
	return { data, via: 'offline' };
}

/** Check whether any inline policy waiver flags were explicitly supplied on the command line. */
export function hasInlinePolicyFlags(options: InlineCuePolicyOptions): boolean {
	return (
		(options.override?.length ?? 0) > 0 ||
		(options.acknowledgeRisk?.length ?? 0) > 0 ||
		options.scope !== undefined ||
		options.ttl !== undefined ||
		options.reason !== undefined ||
		options.confirmPhrase !== undefined
	);
}

const READONLY_EMPTY_RECEIPT_BACKEND: CuePolicyReceiptBackend = {
	async anchorInfo() {
		return {
			anchorKind: 'local-file',
			keyFingerprint: 'readonly-none',
			allowsTier3: false,
			explicitPolicyKeyFile: false,
		};
	},
	async putWaiver() {
		throw new Error('Read-only policy pre-check cannot persist waivers');
	},
	async getWaiver() {
		return null;
	},
	async casWaiver() {
		throw new Error('Read-only policy pre-check cannot mutate waivers');
	},
	async appendAudit() {
		throw new Error('Read-only policy pre-check cannot write audit events');
	},
	async listByPrefix() {
		return { items: [], nextCursor: null };
	},
	async installReaderFloor() {
		// No-op for in-memory pre-check.
	},
	async verifyIntegrity() {
		return {
			ok: true,
			epoch: 0,
			root: '',
			anchorKind: 'local-file',
			keyFingerprint: 'readonly-none',
			auditHeadSeq: 0,
			waiverCount: 0,
			auditCount: 0,
		};
	},
	async dispose() {
		// No-op.
	},
};

/**
 * Evaluate a Cue configuration in-memory without creating `dataDir` or opening
 * `policy-receipts.sqlite`. Used before touching disk when `dataDir` does not
 * exist yet (e.g. fresh `bundle import` or dry-runs) or when no policy ledger
 * exists on disk.
 */
export async function evaluateConfigReadOnlyInMemory(
	input: CueEvaluateConfigInput,
	dataDir?: string
): Promise<CuePolicyEvaluation> {
	const [{ createSettingsFilePresetStore }, { CuePolicyService }] = await Promise.all([
		import('../../main/cue/policy/cue-policy-runtime'),
		import('../../main/cue/policy/cue-policy-service'),
	]);
	const presetStore = dataDir ? createSettingsFilePresetStore(dataDir) : undefined;
	const service = new CuePolicyService({
		receipts: READONLY_EMPTY_RECEIPT_BACKEND,
		presetStore,
		headless: true,
	});
	return service.evaluateConfig({
		...input,
		actorSurface: input.actorSurface ?? 'cli-offline',
	});
}

/**
 * Evaluate a Cue configuration against `CuePolicyService` and, when blocking
 * violations exist, apply explicit inline `--override` / `--acknowledge-risk`
 * waivers (never `--force`) or fail closed with `ExitCode.PolicyBlocked` (6).
 *
 * Returns the final passing evaluation and any waivers granted in this call.
 */
export async function enforceConfigPolicyWithInlineFlags(
	input: CueEvaluateConfigInput,
	options: InlineCuePolicyOptions & {
		actorSurface?: CueActorSurface;
		forceOffline?: boolean;
		createDataDir?: boolean;
	}
): Promise<{ evaluation: CuePolicyEvaluation; grantedWaivers: CueWaiverRecord[] }> {
	// Parse inline flags upfront so malformed usage reports ExitCode.InvalidUsage cleanly.
	let scope: CueWaiverScope = 'once';
	let durationMs: number | undefined;
	const overrides = new Map<string, unknown>();
	const acknowledged = new Set<string>();

	try {
		if (options.scope !== undefined) {
			scope = parsePolicyScope(options.scope);
		}
		if (options.ttl !== undefined) {
			durationMs = parsePolicyTtlMs(options.ttl);
		}
		for (const raw of options.override ?? []) {
			const parsed = parseOverrideFlag(raw);
			overrides.set(parsed.policyId, parsed.value);
		}
		for (const raw of options.acknowledgeRisk ?? []) {
			const trimmed = raw.trim();
			if (!trimmed) {
				throw new Error('--acknowledge-risk requires a non-empty policy ID');
			}
			acknowledged.add(trimmed);
		}
	} catch (error) {
		reportPolicyErrorAndExit(error, options, ExitCode.InvalidUsage);
	}

	const actorSurface: CueActorSurface = options.actorSurface ?? 'cli-offline';
	const transportOpts: PolicyTransportOptions = {
		dataDir: options.dataDir,
		policyKeyFile: options.policyKeyFile,
		createDataDir: options.createDataDir,
		forceOffline: options.forceOffline,
		json: options.json,
	};

	const useDesktopBridge = shouldUseDesktopPolicyBridge(transportOpts);
	const resolvedOfflineDir = useDesktopBridge
		? undefined
		: options.dataDir !== undefined
			? resolveCliPath(options.dataDir)
			: resolveUserDataDir();
	const ledgerExistsOnDisk =
		resolvedOfflineDir !== undefined &&
		fs.existsSync(path.join(resolvedOfflineDir, 'policy-receipts'));

	// When running offline against a data directory that has no policy ledger yet,
	// evaluate in-memory first so clean configs and rejected requests never create
	// `dataDir` or `policy-receipts.sqlite` as a side effect.
	if (!useDesktopBridge && !ledgerExistsOnDisk) {
		const precheck = await evaluateConfigReadOnlyInMemory(
			{ ...input, actorSurface },
			resolvedOfflineDir && fs.existsSync(resolvedOfflineDir) ? resolvedOfflineDir : undefined
		);
		const preBlocking = precheck.violations.filter((v) => v.outcome !== 'warn');
		if (preBlocking.length === 0) {
			return { evaluation: precheck, grantedWaivers: [] };
		}
		const unwaivable = preBlocking.find((v) => !v.overridable || v.enterpriseLocked);
		if (unwaivable) {
			emitPolicyBlockedAndExit(unwaivable, options, preBlocking);
		}
		const unmatched = preBlocking.find(
			(v) => !overrides.has(v.policyId) && !acknowledged.has(v.policyId)
		);
		if (unmatched) {
			emitPolicyBlockedAndExit(unmatched, options, preBlocking);
		}
		// Inline flags match every waivable violation -> fall through to persist the
		// verified waiver receipt into `policy-receipts.sqlite` and re-evaluate.
	}

	type RunResult =
		| {
				blocked: false;
				evaluation: CuePolicyEvaluation;
				grantedWaivers: CueWaiverRecord[];
		  }
		| {
				blocked: true;
				primary: CuePolicyViolation;
				allBlocking: CuePolicyViolation[];
		  };

	const pipelineMap = resolveSubscriptionPipelineMap(input);

	const runAgainstService = async (
		evaluateFn: () => Promise<CuePolicyEvaluation>,
		batchGrantFn: (
			requests: Array<Omit<CueGrantWaiverRequest, 'actorSurface'>>
		) => Promise<CueWaiverRecord[]>
	): Promise<RunResult> => {
		const initial = await evaluateFn();
		const blocking = initial.violations.filter((v) => v.outcome !== 'warn');
		if (blocking.length === 0) {
			return { blocked: false, evaluation: initial, grantedWaivers: [] };
		}

		// Tier 0 floors and enterprise-locked violations are NEVER waivable.
		const unwaivable = blocking.find((v) => !v.overridable || v.enterpriseLocked);
		if (unwaivable) {
			return { blocked: true, primary: unwaivable, allBlocking: blocking };
		}

		// Every blocking violation must be explicitly matched by --override or --acknowledge-risk.
		// --force NEVER satisfies Tier 2/3 risk acknowledgements.
		const unmatched = blocking.find(
			(v) => !overrides.has(v.policyId) && !acknowledged.has(v.policyId)
		);
		if (unmatched) {
			return { blocked: true, primary: unmatched, allBlocking: blocking };
		}

		const requests: Array<Omit<CueGrantWaiverRequest, 'actorSurface'>> = [];
		for (const v of blocking) {
			const subscriptionName = v.blastRadius.affectedSubscriptions[0];
			const pipelineName =
				(subscriptionName ? pipelineMap.bySubscription.get(subscriptionName) : undefined) ??
				pipelineMap.singlePipelineName;
			if (scope === 'pipeline' && !pipelineName) {
				return {
					blocked: true,
					primary: {
						...v,
						message: `Scope "pipeline" requires a pipeline_name on the violating subscription${subscriptionName ? ` "${subscriptionName}"` : ''}.`,
					},
					allBlocking: blocking,
				};
			}
			const overrideValue = overrides.has(v.policyId) ? overrides.get(v.policyId) : undefined;
			requests.push({
				policyId: v.policyId,
				scope,
				...(durationMs !== undefined ? { durationMs } : {}),
				...(overrideValue !== undefined ? { overrideValue } : {}),
				...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
				...(pipelineName ? { pipelineName } : {}),
				...(subscriptionName
					? { subscriptionName, targetLabel: subscriptionName }
					: pipelineName
						? { targetLabel: pipelineName }
						: {}),
				...(v.configHash ? { configHash: v.configHash } : {}),
				...(v.subscriptionHash ? { subscriptionHash: v.subscriptionHash } : {}),
				...(v.bundleHash ? { bundleHash: v.bundleHash } : {}),
				...(v.contentHash ? { contentHash: v.contentHash } : {}),
				...(options.reason !== undefined ? { reason: options.reason } : {}),
				...(options.confirmPhrase !== undefined ? { confirmPhrase: options.confirmPhrase } : {}),
				chokePoint: input.chokePoint ?? 'config-save',
			});
		}

		let grantedWaivers: CueWaiverRecord[];
		try {
			grantedWaivers = await batchGrantFn(requests);
		} catch (error) {
			// When a Tier 3 confirm phrase / reason / scope / TTL check fails, attach the
			// structured violation payload when available so callers get expectedConfirmPhrase + ExitCode 6.
			if (isPolicyBlockedError(error)) {
				const primary = blocking[0];
				const errMsg = error instanceof Error ? error.message : String(error);
				return {
					blocked: true,
					primary: { ...primary, message: errMsg },
					allBlocking: blocking,
				};
			}
			throw error;
		}

		const recheck = await evaluateFn();
		const remaining = recheck.violations.filter((v) => v.outcome !== 'warn');
		if (remaining.length > 0) {
			return { blocked: true, primary: remaining[0], allBlocking: remaining };
		}
		return { blocked: false, evaluation: recheck, grantedWaivers };
	};

	const callBridgeActionStrict = <T>(action: string, wsPayload: Record<string, unknown>) =>
		callCueBridge<T>(action, wsPayload, { fallbackError: `Cue policy action "${action}" failed` });

	let result: RunResult;
	try {
		if (useDesktopBridge) {
			let grantDispatchedOnBridge = false;
			let grantCommittedOnBridge = false;
			try {
				result = await runAgainstService(
					async () =>
						callBridgeActionStrict<CuePolicyEvaluation>('cue_policy_evaluate_config', {
							input: { ...input, actorSurface: 'cli-ws' },
						}),
					async (requests) => {
						grantDispatchedOnBridge = true;
						const granted = await callBridgeActionStrict<CueWaiverRecord[]>(
							'cue_policy_batch_waive',
							{ requests }
						);
						grantCommittedOnBridge = true;
						return granted;
					}
				);
			} catch (error) {
				// Never replay a mutating batch grant offline after the request may have
				// reached the desktop app (e.g. post-send timeout or closed socket), or
				// after the batch grant already committed on the desktop.
				const canFallbackOffline =
					!grantCommittedOnBridge &&
					(grantDispatchedOnBridge
						? isBridgeUnavailableBeforeExecutionError(error)
						: isBridgeUnavailableOrUnsupportedError(error));
				if (!canFallbackOffline) {
					throw error;
				}
				result = await withOfflineCuePolicyService(transportOpts, async ({ service }) =>
					runAgainstService(
						() => service.evaluateConfig({ ...input, actorSurface }),
						(requests) => service.batchGrantWaivers(requests.map((r) => ({ ...r, actorSurface })))
					)
				);
			}
		} else {
			result = await withOfflineCuePolicyService(transportOpts, async ({ service }) =>
				runAgainstService(
					() => service.evaluateConfig({ ...input, actorSurface }),
					(requests) => service.batchGrantWaivers(requests.map((r) => ({ ...r, actorSurface })))
				)
			);
		}
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
		return undefined as never;
	}

	if (result.blocked) {
		emitPolicyBlockedAndExit(result.primary, options, result.allBlocking);
		return undefined as never;
	}
	return { evaluation: result.evaluation, grantedWaivers: result.grantedWaivers };
}
