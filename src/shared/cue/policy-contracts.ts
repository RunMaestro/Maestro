/**
 * Shared Maestro Cue policy contracts, waiver records, audit events, and
 * canonical hash-input helpers.
 *
 * Pure TypeScript module: zero Node or Electron imports so `main/`,
 * `preload/`, `renderer/`, and `cli/` all share one authoritative contract.
 */

import { canonicalJson } from '../canonicalJson';

/** Risk tier for a Cue boundary policy rule. */
export type CuePolicyTier = 0 | 1 | 2 | 3;

/** All valid policy tier numbers in ascending severity order. */
export const CUE_POLICY_TIERS: readonly CuePolicyTier[] = [0, 1, 2, 3] as const;

/** Concrete (non-custom) host boundary presets ordered from strictest to loosest. */
export type CueConcreteBoundaryPreset = 'strict' | 'balanced' | 'power-user';

/** Host-level Cue boundary preset. */
export type CueBoundaryPreset = CueConcreteBoundaryPreset | 'custom';

/** All concrete presets in strictness order (index 0 is strictest). */
export const CUE_CONCRETE_BOUNDARY_PRESETS: readonly CueConcreteBoundaryPreset[] = [
	'strict',
	'balanced',
	'power-user',
] as const;

/** All valid host boundary preset values. */
export const CUE_BOUNDARY_PRESETS: readonly CueBoundaryPreset[] = [
	'strict',
	'balanced',
	'power-user',
	'custom',
] as const;

/** Scope over which a granted policy waiver applies. */
export type CueWaiverScope =
	| 'once'
	| 'duration'
	| 'subscription'
	| 'pipeline'
	| 'project'
	| 'global';

/** All valid waiver scope values. */
export const CUE_WAIVER_SCOPES: readonly CueWaiverScope[] = [
	'once',
	'duration',
	'subscription',
	'pipeline',
	'project',
	'global',
] as const;

/** Decision outcome emitted by policy evaluation. */
export type CuePolicyActionOutcome = 'allow' | 'warn' | 'escalate' | 'block';

/** Enforcement choke point where a policy evaluation occurred. */
export type CuePolicyChokePoint =
	| 'config-load'
	| 'config-save'
	| 'bundle-import'
	| 'backup-restore'
	| 'trigger-admit'
	| 'dispatch'
	| 'execute'
	| 'escalation-resolve';

/** Entry surface that initiated a policy action or waiver grant. */
export type CueActorSurface =
	| 'desktop-ui'
	| 'web-desktop'
	| 'cli-ws'
	| 'cli-offline'
	| 'standalone-engine'
	| 'system';

/** Cryptographic anchor backing the policy receipt ledger. */
export type CueReceiptAnchorKind = 'keyring' | 'managed-host' | 'local-file';

/** Execution permission level for Cue prompt runs, ordered strictest to loosest. */
export type CuePermissionMode = 'readonly' | 'standard' | 'full';

/** All valid permission mode values in strictness order (index 0 is strictest). */
export const CUE_PERMISSION_MODES: readonly CuePermissionMode[] = [
	'readonly',
	'standard',
	'full',
] as const;

const UNTRUSTED_EXTERNAL_TRIGGER_PREFIXES = ['github.', 'webhook.', 'plugin.'] as const;

/** True when `eventType` originates from an untrusted external trigger source. */
export function isUntrustedExternalTrigger(eventType: string): boolean {
	return UNTRUSTED_EXTERNAL_TRIGGER_PREFIXES.some((prefix) => eventType.startsWith(prefix));
}

/** Behavior when 0DIN SusFactor scanning is unreachable or unconfigured. */
export type CueSusFactorFailMode = 'open' | 'closed' | 'escalate';

/** All valid SusFactor fail-mode values. */
export const CUE_SUSFACTOR_FAIL_MODES: readonly CueSusFactorFailMode[] = [
	'closed',
	'escalate',
	'open',
] as const;

/**
 * How `{{CUE_*}}` template values are delivered to `action: command` (`mode: 'shell'`).
 * Default is `'env-only'` (Tier 0 `cue.floor.shell-arg-safety`): values travel in
 * sanitized environment variables and never as raw shell syntax. `'posix-quoted'`
 * applies strict POSIX single-quoting on POSIX shells and is forbidden on Windows `cmd.exe`.
 */
export type CueShellArgMode = 'env-only' | 'posix-quoted' | 'raw-legacy';

/** All valid `shell_arg_mode` values. */
export const CUE_SHELL_ARG_MODES: readonly CueShellArgMode[] = [
	'env-only',
	'posix-quoted',
	'raw-legacy',
] as const;

/** Structured machine-readable violation codes returned by policy evaluation. */
export type CuePolicyViolationCode =
	| 'CUE_SAFETY_FLOOR_VIOLATION'
	| 'CUE_POLICY_BLOCKED'
	| 'CUE_POLICY_WARNING'
	| 'CUE_MANAGED_CEILING_EXCEEDED';

/** Extended error codes returned across policy, ledger, escalation, and IPC boundaries. */
export type CuePolicyErrorCode =
	| CuePolicyViolationCode
	| 'CUE_ANCHOR_UNAVAILABLE'
	| 'CUE_WAIVER_INVALID'
	| 'CUE_ESCALATION_CONFLICT'
	| 'CUE_ESCALATION_EXPIRED'
	| 'CUE_REMOTE_ACTOR_FORBIDDEN';

/** Numeric bounds metadata for guardrail rules. */
export interface CuePolicyNumericBounds {
	readonly recommended?: number;
	readonly defaultValue: number;
	readonly softWarnAbove?: number;
	readonly softWarnBelow?: number;
	readonly minAllowed: number;
	readonly maxAllowed: number;
	readonly unit: 'minutes' | 'ms' | 'hours' | 'count' | 'chars' | 'usd' | 'tokens';
}

/** Static rule entry in the canonical 4-tier Cue policy registry. */
export interface CuePolicyRule {
	readonly policyId: string;
	readonly tier: CuePolicyTier;
	readonly title: string;
	readonly summary: string;
	readonly overridable: boolean;
	readonly chokePoints: readonly CuePolicyChokePoint[];
	readonly allowedScopes: readonly CueWaiverScope[];
	/** Maximum TTL in ms for duration waivers (24h Tier 3, 7d Tier 1/2). */
	readonly maxDurationMs: number | null;
	/** Optional per-scope TTL cap override when a scope carries its own TTL ceiling. */
	readonly scopeMaxDurationMs?: Readonly<Partial<Record<CueWaiverScope, number>>>;
	/** Whether Tier 3 typed confirmation phrase is required. */
	readonly requireConfirmPhrase: boolean;
	/** Tier 3: true (>= 8 chars). Tier 1/2: false (defaults to actor transport label if omitted). */
	readonly requireReason: boolean;
	readonly minReasonLength?: number;
	/** Whether remote web-desktop clients may grant waivers for this rule (Tier 1 only). */
	readonly allowRemoteGrant: boolean;
	/**
	 * Pin approvals to the job's trigger and access fields instead of the whole
	 * subscription and config, so a prompt edit does not ask again.
	 */
	readonly pinsAccessOnly?: boolean;
	readonly bounds?: CuePolicyNumericBounds;
	/** Canonical phrase template resolved dynamically by CuePolicyService into violation.expectedConfirmPhrase. */
	readonly confirmPhraseTemplate?: string;
}

/** Concrete runtime defaults locked to a non-custom boundary preset. */
export interface CueBoundaryPresetConfig {
	readonly preset: CueConcreteBoundaryPreset;
	readonly label: string;
	readonly summary: string;
	readonly max_concurrent: number;
	readonly max_concurrent_soft_warn?: number;
	readonly max_global_concurrent: number;
	readonly max_chain_depth: number;
	readonly max_chain_runs: number;
	/**
	 * Runs per hour for one subscription. Balanced and Power User leave room
	 * above a 1-minute heartbeat (60 an hour), the shortest interval a preset
	 * allows without approval: manual runs and fan-out targets share the count.
	 */
	readonly max_runs_per_hour: number;
	/**
	 * Rolling 24h USD cap, or null for none. The cost Cue sees is an API
	 * list-price estimate (src/shared/modelPricing.ts), which a subscription plan
	 * never bills, so only presets meant for per-token billing ship one.
	 */
	readonly max_cost_usd_per_day: number | null;
	/** Rolling 24h token cap (cache reads included), or null for none. */
	readonly max_tokens_per_day: number | null;
	readonly circuit_breaker_failures: number;
	readonly external_trigger_permission_mode: CuePermissionMode;
	readonly susfactor_fail_mode_desktop: CueSusFactorFailMode;
	readonly susfactor_fail_mode_headless: CueSusFactorFailMode;
	readonly shell_arg_mode: CueShellArgMode;
}

/** Concrete blast-radius summary surfaced in risk modals, banners, and CLI JSON. */
export interface CueBlastRadiusPreview {
	summary: string;
	affectedAgents: string[];
	affectedSubscriptions: string[];
	triggerSource?: string;
	estimatedMaxParallelRuns?: number;
	estimatedMaxChainRuns?: number;
	estimatedMaxDailyUsd?: number;
	estimatedMaxDailyTokens?: number;
	externalDestinations?: string[];
	shellCommands?: string[];
	mcpServers?: string[];
	executables?: string[];
	pausedTriggers?: string[];
	permissionMode?: CuePermissionMode;
}

/** 1-click safe alternative fix for Tier 0/1/2 authoring surfaces. */
export interface CuePolicySafeFix {
	/** Human-readable button label (e.g. "Switch to env-only ($CUE_PR_TITLE)"). */
	label: string;
	/** Structured YAML/settings patch the editor or CLI can apply cleanly. */
	patch: Record<string, unknown>;
}

/** Actionable remediation metadata attached to every violation. */
export interface CuePolicyRemediation {
	summary: string;
	/** Exact copyable maestro-cli command generated by CuePolicyService (absent for unwaivable Tier 0 floors). */
	cliCommand?: string;
}

/** Individual policy violation produced by CuePolicyService. */
export interface CuePolicyViolation {
	policyId: string;
	tier: CuePolicyTier;
	outcome: Exclude<CuePolicyActionOutcome, 'allow'>;
	code: CuePolicyViolationCode;
	message: string;
	overridable: boolean;
	allowedScopes: CueWaiverScope[];
	maxDurationMs: number | null;
	requireConfirmPhrase: boolean;
	/** Dynamically generated by CuePolicyService (e.g. "ALLOW FULL ACCESS pr-triage"). Single source of truth for UI and CLI. */
	expectedConfirmPhrase?: string;
	requireReason: boolean;
	minReasonLength?: number;
	currentValue?: unknown;
	limitValue?: unknown;
	enterpriseLocked: boolean;
	enterpriseReason?: string;
	/** Optional 1-based line number in cue.yaml for YAML editor inline markers. */
	line?: number;
	/** Optional Pipeline Editor canvas node key for inline badges. */
	nodeKey?: string;
	/** Optional owning session/agent ID associated with this violation. */
	sessionId?: string;
	/** Optional 1-click safe alternative fix for Tier 0/1/2 authoring surfaces. */
	safeFix?: CuePolicySafeFix;
	configHash?: string;
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	blastRadius: CueBlastRadiusPreview;
	remediation: CuePolicyRemediation;
}

/** Summary of an active waiver applied during evaluation. */
export interface CueAppliedWaiverSummary {
	waiverId: string;
	policyId: string;
	receiptId: string;
	scope: CueWaiverScope;
	expiresAt: number | null;
}

/** Aggregate evaluation result returned by CuePolicyService. */
export interface CuePolicyEvaluation {
	ok: boolean;
	outcome: CuePolicyActionOutcome;
	chokePoint: CuePolicyChokePoint;
	preset: CueBoundaryPreset;
	managedPolicyRevision: number | null;
	violations: CuePolicyViolation[];
	appliedWaivers: CueAppliedWaiverSummary[];
	evaluatedAt: number;
}

/** Status of a parked runtime escalation in `cue_pending_escalations`. */
export type CuePendingEscalationStatus =
	| 'pending'
	| 'approving'
	| 'approved'
	| 'aborted'
	| 'expired';

/** Summary of a parked escalation surfaced to UI and CLI. */
export interface CuePendingEscalationSummary {
	escalationId: string;
	correlationToken: string;
	policyId: string;
	tier: 1 | 2 | 3;
	chokePoint: CuePolicyChokePoint;
	sessionId: string;
	subscriptionName: string;
	pipelineName?: string;
	status: CuePendingEscalationStatus;
	violation: CuePolicyViolation;
	createdAt: number;
	expiresAt: number;
}

/** Enforcement decision returned to runtime choke points. */
export interface CueBoundaryDecision {
	allowed: boolean;
	outcome: CuePolicyActionOutcome;
	evaluation: CuePolicyEvaluation;
	policyReceiptId?: string;
	escalation?: CuePendingEscalationSummary;
}

/** Durable tamper-evident waiver record stored in `policy-receipts.sqlite` and mirrored in `cue.db`. */
export interface CueWaiverRecord {
	waiverId: string;
	receiptId: string;
	policyId: string;
	tier: 1 | 2 | 3;
	scope: CueWaiverScope;
	/** Optional value override for numeric/enum rules (e.g. max_concurrent=8). */
	overrideValue?: unknown;
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	/** Canonical SHA-256 hashes for automatic drift invalidation. */
	configHash?: string;
	/** Includes inline prompt, resolved prompt_file bytes, and auto_run.documents bytes. */
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	targetOrigin?: string;
	/** Enterprise ceiling revision at grant time; null on standalone hosts. */
	managedPolicyRevision: number | null;
	actorSurface: CueActorSurface;
	actorId?: string;
	reason: string;
	confirmPhraseVerified: boolean;
	anchorKind: CueReceiptAnchorKind;
	createdAt: number;
	expiresAt: number | null;
	/** `1` for `'once'`, `null` for reusable scopes. */
	remainingUses: number | null;
	revokedAt: number | null;
	revokedBy?: string;
	revokeReason?: string;
}

/** Audit event categories recorded in the hash-chained policy audit trail. */
export type CuePolicyAuditEventKind =
	| 'waiver_granted'
	| 'waiver_consumed'
	| 'waiver_revoked'
	| 'waiver_invalidated_drift'
	| 'policy_blocked'
	| 'floor_violation'
	| 'escalation_opened'
	| 'escalation_approved'
	| 'escalation_aborted'
	| 'escalation_expired'
	| 'preset_changed'
	| 'susfactor_allowed'
	| 'susfactor_dismissed';

/** Append-only hash-chained policy audit event. */
export interface CuePolicyAuditEvent {
	seq: number;
	eventId: string;
	receiptId: string;
	prevHash: string;
	timestamp: number;
	kind: CuePolicyAuditEventKind;
	policyId: string;
	tier: CuePolicyTier;
	chokePoint: CuePolicyChokePoint;
	actorSurface: CueActorSurface;
	waiverId?: string;
	escalationId?: string;
	runId?: string;
	sessionId?: string;
	subscriptionName?: string;
	managedPolicyRevision: number | null;
	anchorKind: CueReceiptAnchorKind;
	/** Metadata only - never contains raw prompts, secrets, or webhook bodies. */
	details: Record<string, string | number | boolean | null>;
}

/** Per-rule tightening override inside an enterprise Cue ceiling. */
export interface CuePolicyCeilingRuleOverride {
	minTier?: CuePolicyTier;
	forbidWaiver?: boolean;
	maxValue?: number;
	minValue?: number;
	maxWaiverDurationMs?: number;
}

/** Enterprise/managed ceiling bounding Cue presets, waivers, and external trigger posture. */
export interface CuePolicyCeiling {
	/** Required integer >= 0 matching ManagedPolicyStatus applied revision. */
	policyRevision: number;
	/** Maximum allowed preset ('strict' | 'balanced' | 'power-user'). */
	maxPreset: CueConcreteBoundaryPreset;
	/** Per-rule tightening overrides: can tighten tier or caps, never loosen Tier 0. */
	rules: Record<string, CuePolicyCeilingRuleOverride>;
	/** Ceiling on external-trigger permission mode ('readonly' | 'standard' | 'full'). */
	maxExternalPermissionMode: CuePermissionMode;
	/** Force SusFactor fail-closed when managed policy requires scanning. */
	requireSusFactorFailClosed: boolean;
}

/** Standardized JSON payload emitted by `maestro-cli` on `ExitCode.PolicyBlocked` (6). */
export interface CuePolicyBlockedCliPayload {
	ok: false;
	code: CuePolicyViolationCode;
	policyId: string;
	tier: CuePolicyTier;
	overridable: boolean;
	enterpriseLocked: boolean;
	allowedScopes: CueWaiverScope[];
	maxDurationMs: number | null;
	requireConfirmPhrase: boolean;
	expectedConfirmPhrase?: string;
	requireReason: boolean;
	minReasonLength?: number;
	configHash?: string;
	subscriptionHash?: string;
	bundleHash?: string;
	contentHash?: string;
	blastRadius: CueBlastRadiusPreview;
	remediation: CuePolicyRemediation;
}

/** Input fields covered by canonical `subscriptionHash` (visual-only fields excluded). */
export interface CueSubscriptionHashInput {
	name: string;
	event: string;
	action?: string;
	command?: unknown;
	prompt?: string;
	output_prompt?: string;
	/** SHA-256 digests of `prompt_file`, `output_prompt_file`, and `fan_out_prompt_files` bytes on disk. */
	promptFileHashes?: Record<string, string>;
	/** SHA-256 digests of every `.md` path in `auto_run.documents` bytes on disk. */
	autoRunDocHashes?: Record<string, string>;
	agent_id?: string;
	fan_out?: string[];
	fan_out_ids?: string[];
	fan_out_prompts?: string[];
	auto_run?: unknown;
	webhook?: unknown;
	watch?: string;
	watch_ignore?: string[];
	permission_mode?: CuePermissionMode;
	shell_arg_mode?: CueShellArgMode;
	filter?: Record<string, string | number | boolean>;
}

/**
 * Build the deterministic RFC 8785 canonical JSON payload hashed for `subscriptionHash`.
 * Visual-only fields (`pipeline_color`, `target_node_key`, `fan_out_node_keys`) are
 * intentionally omitted so canvas edits do not break security waivers, while stable
 * execution targets (`agent_id`, `fan_out_ids`, `fan_out_prompts`) and external
 * prompt / Auto Run document digests are included so target or file edits invalidate waivers.
 */
export function canonicalSubscriptionHashPayload(input: CueSubscriptionHashInput): string {
	return canonicalJson({
		name: input.name,
		event: input.event,
		action: input.action ?? 'prompt',
		command: input.command ?? null,
		prompt: input.prompt ?? '',
		output_prompt: input.output_prompt ?? null,
		promptFileHashes: input.promptFileHashes ?? {},
		autoRunDocHashes: input.autoRunDocHashes ?? {},
		agent_id: input.agent_id ?? null,
		fan_out: input.fan_out ?? null,
		fan_out_ids: input.fan_out_ids ?? null,
		fan_out_prompts: input.fan_out_prompts ?? null,
		auto_run: input.auto_run ?? null,
		webhook: input.webhook ?? null,
		watch: input.watch ?? null,
		watch_ignore: input.watch_ignore ?? null,
		permission_mode: input.permission_mode ?? null,
		shell_arg_mode: input.shell_arg_mode ?? null,
		filter: input.filter ?? null,
	});
}

/**
 * Build the deterministic canonical JSON payload hashed for `configHash`.
 * Subscriptions are sorted by name so YAML key/item reordering does not alter the digest.
 */
export function canonicalConfigHashPayload(input: {
	settings: Record<string, unknown>;
	subscriptionHashes: ReadonlyArray<{ name: string; hash: string }>;
}): string {
	const sorted = [...input.subscriptionHashes].sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0
	);
	return canonicalJson({
		settings: input.settings,
		subscriptions: sorted,
	});
}

/**
 * Align external text to `maxChars` before both SusFactor scoring and `contentHash`
 * computation so scored bytes and injected bytes always match.
 */
export function canonicalContentHashPayload(text: string, maxChars: number): string {
	const boundedMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;
	return text.slice(0, boundedMax);
}

/** Structured policy error carrying a canonical `CuePolicyErrorCode`. */
export class CuePolicyError extends Error {
	readonly code: CuePolicyErrorCode;
	readonly details?: Record<string, unknown>;

	constructor(code: CuePolicyErrorCode, message: string, details?: Record<string, unknown>) {
		super(message);
		this.name = 'CuePolicyError';
		this.code = code;
		this.details = details;
	}
}
