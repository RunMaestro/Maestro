/**
 * Canonical 4-tier Maestro Cue boundary policy registry and locked presets.
 *
 * Pure TypeScript module (zero Node/Electron imports). This file is the single
 * source of truth for policy IDs, tier classifications, waiver scope eligibility,
 * TTL ceilings, confirmation phrase templates, and canonical preset defaults.
 */

import type {
	CueBoundaryPresetConfig,
	CueConcreteBoundaryPreset,
	CuePolicyRule,
	CuePolicyTier,
	CueWaiverScope,
} from './policy-contracts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

/** Maximum duration waiver TTL for Tier 1 and Tier 2 rules (7 days). */
export const CUE_DEFAULT_MAX_WAIVER_DURATION_MS = WEEK_MS;

/** Maximum duration waiver TTL for Tier 3 `duration` scope (24 hours). */
export const CUE_TIER3_MAX_DURATION_MS = DAY_MS;

/**
 * How long an item that waits for the user stays in the list (7 days). After
 * that it leaves the list and stays blocked.
 */
export const CUE_HELD_ITEM_TTL_MS = WEEK_MS;

/** Minimum reason length for a waiver whose rule requires a reason. */
export const CUE_TIER3_MIN_REASON_LENGTH = 8;

/** Default boundary preset for standalone Maestro installations. */
export const DEFAULT_CUE_BOUNDARY_PRESET: CueConcreteBoundaryPreset = 'balanced';

/**
 * Detailed numeric bounds for `cue.guard.payload-and-debounce-limits` sub-settings
 * (which govern five distinct tunable payload/timing knobs under one Tier 1 policy ID).
 */
export const CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS = Object.freeze({
	source_output_max_chars: Object.freeze({
		defaultValue: 5_000,
		minAllowed: 500,
		maxAllowed: 100_000,
		unit: 'chars' as const,
	}),
	webhook_body_max_chars: Object.freeze({
		defaultValue: 10_000,
		minAllowed: 1_000,
		maxAllowed: 100_000,
		unit: 'chars' as const,
	}),
	cli_send_timeout_ms: Object.freeze({
		defaultValue: 30_000,
		minAllowed: 5_000,
		maxAllowed: 120_000,
		unit: 'ms' as const,
	}),
	file_debounce_ms: Object.freeze({
		defaultValue: 5_000,
		minAllowed: 500,
		maxAllowed: 60_000,
		unit: 'ms' as const,
	}),
	fan_in_timeout_minutes: Object.freeze({
		defaultValue: 1_440,
		softWarnAbove: 1_440,
		minAllowed: 1,
		maxAllowed: 10_080,
		unit: 'minutes' as const,
	}),
});

/** Global concurrency and chain-run guardrail bounds paired with Tier 1/2 rules. */
export const CUE_GLOBAL_CONCURRENCY_BOUNDS = Object.freeze({
	defaultValue: 6,
	minAllowed: 1,
	maxAllowed: 32,
	unit: 'count' as const,
});

export const CUE_CHAIN_RUNS_BOUNDS = Object.freeze({
	defaultValue: 25,
	minAllowed: 1,
	maxAllowed: 250,
	unit: 'count' as const,
});

/*
 * Bounds of the numeric guardrail rules below. These are the ONE set of
 * numbers for each knob: the policy rules carry them, and the cue.yaml
 * validator, the settings parsers, and the Settings inputs import them, so a
 * value the validator accepts is never one the policy refuses outright.
 */

/** `time.heartbeat` `interval_minutes` (`cue.guard.heartbeat-interval`). */
export const CUE_HEARTBEAT_INTERVAL_BOUNDS = Object.freeze({
	recommended: 5,
	defaultValue: 5,
	minAllowed: 0.25,
	maxAllowed: 10_080,
	unit: 'minutes' as const,
});

/** GitHub trigger `poll_minutes` (`cue.guard.poll-interval`). */
export const CUE_POLL_INTERVAL_BOUNDS = Object.freeze({
	recommended: 5,
	defaultValue: 5,
	softWarnBelow: 5,
	minAllowed: 1,
	maxAllowed: 1_440,
	unit: 'minutes' as const,
});

/** `settings.max_concurrent` (`cue.guard.max-concurrent`). */
export const CUE_MAX_CONCURRENT_BOUNDS = Object.freeze({
	recommended: 2,
	defaultValue: 2,
	softWarnAbove: 4,
	minAllowed: 1,
	maxAllowed: 16,
	unit: 'count' as const,
});

/** `settings.queue_size` (`cue.guard.queue-size`). */
export const CUE_QUEUE_SIZE_BOUNDS = Object.freeze({
	recommended: 512,
	defaultValue: 512,
	softWarnAbove: 1_000,
	minAllowed: 0,
	maxAllowed: 5_000,
	unit: 'count' as const,
});

/** `settings.max_chain_depth` (`cue.guard.chain-depth`). */
export const CUE_CHAIN_DEPTH_BOUNDS = Object.freeze({
	recommended: 10,
	defaultValue: 10,
	minAllowed: 1,
	maxAllowed: 15,
	unit: 'count' as const,
});

/** `settings.timeout_minutes` (`cue.guard.timeout-minutes`). */
export const CUE_TIMEOUT_MINUTES_BOUNDS = Object.freeze({
	recommended: 30,
	defaultValue: 30,
	softWarnAbove: 120,
	minAllowed: 1,
	maxAllowed: 480,
	unit: 'minutes' as const,
});

/**
 * `settings.circuit_breaker_cooldown_minutes`: how long the circuit breaker
 * keeps a subscription paused after it trips. Not a policy rule of its own.
 */
export const CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS = Object.freeze({
	defaultValue: 15,
	minAllowed: 1,
	maxAllowed: 1_440,
	unit: 'minutes' as const,
});

const RAW_POLICY_RULES = [
	// -------------------------------------------------------------------------
	// Tier 0: Immutable Safety Floors (never overridable)
	// -------------------------------------------------------------------------
	{
		policyId: 'cue.floor.path-containment',
		tier: 0,
		title: 'Path & Archive Containment',
		summary:
			'Enforce realpath root containment, reject traversal and symlink escapes, and enforce finite zip archive limits across backups, bundles, watchers, and prompt files.',
		overridable: false,
		chokePoints: ['config-load', 'config-save', 'bundle-import', 'backup-restore', 'trigger-admit'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.secret-redaction',
		tier: 0,
		title: 'Secret Redaction & Minimum Entropy',
		summary:
			'Redact sensitive authorization/signature/API headers from webhook logs and payloads, and require webhook secrets of at least 16 characters.',
		overridable: false,
		chokePoints: ['config-load', 'config-save', 'trigger-admit'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.webhook-auth',
		tier: 0,
		title: 'Webhook Pre-Auth & Transport Bounds',
		summary:
			'Enforce pre-auth 64 KB body cap, HTTP request/header timeouts, per-IP rate limiting, and authenticated secret or HMAC verification on inbound webhooks.',
		overridable: false,
		chokePoints: ['trigger-admit'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.receipt-integrity',
		tier: 0,
		title: 'Receipt Ledger & Atomic Write Integrity',
		summary:
			'Enforce Merkle-authenticated policy receipts, guarded SQLite waiver views, anti-downgrade anchor verification, and locked atomic cue.yaml writes.',
		overridable: false,
		chokePoints: ['config-save', 'execute', 'escalation-resolve'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.ipc-and-managed-fence',
		tier: 0,
		title: 'IPC Actor, Ownership & Managed Fence',
		summary:
			'Enforce Cue feature gating, local actor verification, shared-root ownership checks, CLI option separation (--), prototype-safe filters, and managed workflow fences.',
		overridable: false,
		chokePoints: ['config-load', 'config-save', 'trigger-admit', 'dispatch', 'execute'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.env-loader-blocklist',
		tier: 0,
		title: 'Environment Loader & Hook Blocklist',
		summary:
			'Strip dangerous user custom environment variables and inherited dynamic-loader/runtime-hook variables (LD_*, DYLD_*, NODE_OPTIONS, BASH_ENV, etc.) across all Cue executors.',
		overridable: false,
		chokePoints: ['execute'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.sub-name-identity',
		tier: 0,
		title: 'Subscription Name Identity Safety',
		summary:
			'Reject colons, NUL bytes, and control characters in subscription names so internal fan-in and output phase keys cannot collide or spoof.',
		overridable: false,
		chokePoints: ['config-load', 'config-save'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.live-buffer-bounds',
		tier: 0,
		title: 'Live Output Ring Buffer Bounds',
		summary:
			'Cap in-memory live stdout/stderr capture per run and IPC live-output tails with bounded ring buffers so noisy processes cannot exhaust host memory.',
		overridable: false,
		chokePoints: ['execute'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.floor.shell-arg-safety',
		tier: 0,
		title: 'Shell Argument Delivery Safety',
		summary:
			'Deliver CUE_* trigger fields via sanitized environment variables (env-only default) and forbid posix-quoted mode on Windows cmd.exe.',
		overridable: false,
		chokePoints: ['config-load', 'config-save', 'execute'],
		allowedScopes: [],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},

	// -------------------------------------------------------------------------
	// Tier 1: Advisable Soft Guardrails (low-friction flex)
	// -------------------------------------------------------------------------
	{
		policyId: 'cue.guard.heartbeat-interval',
		tier: 1,
		title: 'Heartbeat Interval Guardrail',
		summary:
			'Keep time.heartbeat intervals at >= 5m recommended (>= 1m integer default); sub-minute intervals down to 0.25m require a Tier 1 waiver.',
		overridable: true,
		chokePoints: ['config-load', 'config-save'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project', 'global'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_HEARTBEAT_INTERVAL_BOUNDS,
	},
	{
		policyId: 'cue.guard.poll-interval',
		tier: 1,
		title: 'GitHub Poll Interval Guardrail',
		summary:
			'Keep GitHub polling intervals at >= 5m recommended (>= 1m default) to avoid API rate exhaustion.',
		overridable: true,
		chokePoints: ['config-load', 'config-save'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project', 'global'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_POLL_INTERVAL_BOUNDS,
	},
	{
		policyId: 'cue.guard.max-concurrent',
		tier: 1,
		title: 'Concurrency Cap Guardrail',
		summary:
			'Bound per-session concurrency (balanced default 2, soft warn > 4, flex 1..16) and global concurrency (balanced default 6, flex 1..32).',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'execute'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project', 'global'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_MAX_CONCURRENT_BOUNDS,
	},
	{
		policyId: 'cue.guard.queue-size',
		tier: 1,
		title: 'Run Queue Size Guardrail',
		summary:
			'Bound per-session persisted queue capacity (default 512, warn > 1000 or 0, flex 0..5000).',
		overridable: true,
		chokePoints: ['config-load', 'config-save'],
		allowedScopes: ['once', 'duration', 'project', 'global'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_QUEUE_SIZE_BOUNDS,
	},
	{
		policyId: 'cue.guard.chain-depth',
		tier: 1,
		title: 'Chain Depth & Tree Run Guardrail',
		summary:
			'Bound agent.completed chain hop depth (default 10, soft warn > 4, flex 1..15) paired with max_chain_runs (default 25, flex 1..250).',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'dispatch'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_CHAIN_DEPTH_BOUNDS,
	},
	{
		policyId: 'cue.guard.timeout-minutes',
		tier: 1,
		title: 'Run Timeout Guardrail',
		summary:
			'Bound per-run execution timeout (default 30m, warn > 120m, flex 1m..480m) so stalled agents release slots.',
		overridable: true,
		chokePoints: ['config-load', 'config-save'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project', 'global'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: CUE_TIMEOUT_MINUTES_BOUNDS,
	},
	{
		policyId: 'cue.guard.payload-and-debounce-limits',
		tier: 1,
		title: 'Payload, Timeout & Debounce Limits',
		summary:
			'Tune source_output_max_chars (5k..100k), webhook_body_max_chars (10k..100k), cli_send_timeout_ms (5s..120s), file_debounce_ms (500ms..60s), and fan_in_timeout_minutes (up to 168h).',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'trigger-admit', 'execute'],
		allowedScopes: ['subscription', 'pipeline', 'project'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: true,
		bounds: {
			recommended: 5_000,
			defaultValue: 5_000,
			minAllowed: 500,
			maxAllowed: 100_000,
			unit: 'chars',
		},
	},

	// -------------------------------------------------------------------------
	// Tier 2: High-Risk Advisories (explicit blast-radius consent, Desktop/CLI only)
	// -------------------------------------------------------------------------
	{
		policyId: 'cue.risk.shell-untrusted-payload',
		tier: 2,
		title: 'Shell Action on External Trigger or Legacy Interpolation',
		summary:
			'Gate shell command actions triggered by untrusted external payloads (github.*, webhook.received) and legacy raw shell template interpolation.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'dispatch', 'execute'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.outbound-webhook-target',
		tier: 2,
		title: 'Outbound Notify Webhook Private/Local Target',
		summary:
			'Block outbound notify webhooks targeting loopback, RFC1918, link-local, metadata, or ULA addresses and enforce DNS IP pinning, redirect refusal, and HTTPS for Basic auth.',
		overridable: true,
		chokePoints: ['execute'],
		allowedScopes: ['duration', 'project'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.webhook-non-loopback-bind',
		tier: 2,
		title: 'Non-Loopback Webhook Listener Bind',
		summary:
			'Keep the inbound Cue webhook listener bound to loopback (127.0.0.1 / ::1) unless waived with mandatory HMAC signature verification.',
		overridable: true,
		chokePoints: ['trigger-admit'],
		allowedScopes: ['duration', 'project'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.bundle-unverified-import',
		tier: 2,
		title: 'Unverified Bundle Import Capabilities',
		summary:
			'Require bundle-hash-pinned approval before importing bundles with shell commands, .mcp.json servers, executable files, useLocal workspace binding, or auto-started triggers.',
		overridable: true,
		chokePoints: ['bundle-import'],
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.susfactor-bypass',
		tier: 2,
		title: 'Prompt-Injection Quarantine Override',
		summary:
			'Require explicit scoped approval to allow an event the prompt-injection screen quarantined (pinned to subscription and content hash) or weaken SusFactor protection.',
		overridable: true,
		chokePoints: ['config-save', 'trigger-admit', 'escalation-resolve'],
		allowedScopes: ['once', 'subscription'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.high-fanout-amplification',
		tier: 2,
		title: 'High Fan-Out or Chain Amplification',
		summary:
			'Gate fan-out > 5 targets per subscription, max_chain_runs > 25, or cyclic agent.completed graphs that risk multiplicative run amplification.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'dispatch'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
		bounds: {
			recommended: 5,
			defaultValue: 5,
			softWarnAbove: 5,
			minAllowed: 1,
			maxAllowed: 25,
			unit: 'count',
		},
	},
	{
		policyId: 'cue.risk.cost-or-rate-cap-bypass',
		tier: 2,
		title: 'Rate Limit, Budget Cap, or Unlimited Notifications Override',
		summary:
			'Gate raising hourly run limits, circuit-breaker thresholds, daily USD/token spend ceilings, or setting standalone max_notifications: 0.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'trigger-admit', 'dispatch', 'execute'],
		allowedScopes: ['once', 'duration', 'subscription', 'pipeline', 'project'],
		maxDurationMs: CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
		bounds: {
			defaultValue: 120,
			minAllowed: 1,
			maxAllowed: 1_000,
			unit: 'count',
		},
	},
	{
		policyId: 'cue.risk.autorun-external-doc',
		tier: 2,
		title: 'External Auto Run Document Path',
		summary:
			'Gate action: autorun subscriptions referencing markdown documents outside projectRoot and the agent autoRunFolderPath.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'execute'],
		allowedScopes: ['once', 'subscription'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},
	{
		policyId: 'cue.risk.file-watcher-broad-glob',
		tier: 2,
		title: 'Broad File Watcher Glob or Reduced Self-Edit Cooldown',
		summary:
			'Gate overriding default file-watcher ignores (.git, node_modules, .maestro, build dirs), enabling self-retrigger, or reducing self-edit cooldown below 2000 ms.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'trigger-admit'],
		allowedScopes: ['subscription', 'project'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
	},

	// -------------------------------------------------------------------------
	// Tier 3: Critical / Irreversible (typed confirmation + mandatory reason >= 8 chars + TTL/once).
	// Unattended full access is the exception: one plain approval per job, which
	// lasts until that job's trigger or access changes.
	// -------------------------------------------------------------------------
	{
		policyId: 'cue.critical.unattended-full-access',
		tier: 3,
		title: 'Unattended Full-Access Permission Mode',
		summary:
			'Ask once before an external trigger (github.*, webhook.received) runs with permission_mode: full or unattended create_pr: true. The approval lasts until the trigger or access of the job changes.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'dispatch', 'execute'],
		allowedScopes: ['subscription', 'duration', 'once'],
		maxDurationMs: CUE_TIER3_MAX_DURATION_MS,
		requireConfirmPhrase: false,
		requireReason: false,
		allowRemoteGrant: false,
		pinsAccessOnly: true,
	},
	{
		policyId: 'cue.critical.destructive-action',
		tier: 3,
		title: 'Unattended Destructive Action',
		summary:
			'Block destructive operations (force-push, branch delete, bulk delete) on unattended triggers unless approved single-use with typed confirmation and reason.',
		overridable: true,
		chokePoints: ['dispatch', 'execute'],
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: true,
		requireReason: true,
		minReasonLength: CUE_TIER3_MIN_REASON_LENGTH,
		allowRemoteGrant: false,
		confirmPhraseTemplate: 'ALLOW DESTRUCTIVE {target}',
	},
	{
		policyId: 'cue.critical.raw-env-passthrough',
		tier: 3,
		title: 'Raw Non-Loader Environment Passthrough',
		summary:
			'Require typed confirmation and <= 24h TTL before permitting raw non-loader environment passthrough outside the server-mode allowlist.',
		overridable: true,
		chokePoints: ['config-save', 'execute'],
		allowedScopes: ['once', 'duration'],
		maxDurationMs: CUE_TIER3_MAX_DURATION_MS,
		requireConfirmPhrase: true,
		requireReason: true,
		minReasonLength: CUE_TIER3_MIN_REASON_LENGTH,
		allowRemoteGrant: false,
		confirmPhraseTemplate: 'ALLOW RAW ENV {target}',
	},
	{
		policyId: 'cue.critical.disable-all-rate-limits',
		tier: 3,
		title: 'Disable Combined Rate, Budget & Notification Caps',
		summary:
			'Require typed confirmation and <= 24h TTL before lifting combined rate/budget caps or combining max_notifications: 0 with waived caps or max_concurrent >= 8.',
		overridable: true,
		chokePoints: ['config-load', 'config-save', 'dispatch', 'execute'],
		allowedScopes: ['once', 'duration'],
		maxDurationMs: CUE_TIER3_MAX_DURATION_MS,
		requireConfirmPhrase: true,
		requireReason: true,
		minReasonLength: CUE_TIER3_MIN_REASON_LENGTH,
		allowRemoteGrant: false,
		confirmPhraseTemplate: 'ALLOW NO LIMITS {target}',
	},
] as const satisfies readonly CuePolicyRule[];

/** Exact union of all canonical Cue policy IDs. */
export type CuePolicyId = (typeof RAW_POLICY_RULES)[number]['policyId'];

function deepFreezeRule<T extends CuePolicyRule>(rule: T): T {
	Object.freeze(rule.chokePoints);
	Object.freeze(rule.allowedScopes);
	if (rule.scopeMaxDurationMs) Object.freeze(rule.scopeMaxDurationMs);
	if (rule.bounds) Object.freeze(rule.bounds);
	return Object.freeze(rule);
}

/** Frozen ordered catalog of all Tier 0-3 Cue policy rules. */
export const CUE_POLICY_RULES: readonly CuePolicyRule[] = Object.freeze(
	RAW_POLICY_RULES.map((rule) =>
		deepFreezeRule({
			...rule,
			chokePoints: [...rule.chokePoints],
			allowedScopes: [...rule.allowedScopes],
			...('scopeMaxDurationMs' in rule && rule.scopeMaxDurationMs
				? { scopeMaxDurationMs: { ...rule.scopeMaxDurationMs } }
				: {}),
			...('bounds' in rule && rule.bounds ? { bounds: { ...rule.bounds } } : {}),
		})
	)
);

/** Frozen list of every canonical policy ID. */
export const CUE_POLICY_IDS: readonly CuePolicyId[] = Object.freeze(
	RAW_POLICY_RULES.map((rule) => rule.policyId)
);

/** Fast O(1) lookup table from `policyId` to frozen `CuePolicyRule`. */
export const CUE_POLICY_RULE_MAP: ReadonlyMap<CuePolicyId, CuePolicyRule> = new Map(
	CUE_POLICY_RULES.map((rule) => [rule.policyId as CuePolicyId, rule])
);

/** Locked canonical preset table (Post #14 Canonical Contract). */
export const CUE_BOUNDARY_PRESET_CONFIGS: Readonly<
	Record<CueConcreteBoundaryPreset, CueBoundaryPresetConfig>
> = Object.freeze({
	strict: Object.freeze({
		preset: 'strict',
		label: 'Strict',
		summary:
			'Tight concurrency, chain, rate, and daily spend caps; read-only external triggers and fail-closed when SusFactor is on and gives no verdict.',
		max_concurrent: 1,
		max_global_concurrent: 3,
		max_chain_depth: 5,
		max_chain_runs: 10,
		max_runs_per_hour: 20,
		max_cost_usd_per_day: 10,
		max_tokens_per_day: 500_000,
		circuit_breaker_failures: 3,
		external_trigger_permission_mode: 'readonly',
		susfactor_fail_mode_desktop: 'closed',
		susfactor_fail_mode_headless: 'closed',
		shell_arg_mode: 'env-only',
	}),
	balanced: Object.freeze({
		preset: 'balanced',
		label: 'Balanced',
		summary:
			'Recommended default: sensible runaway caps (concurrency, chain, hourly rate, circuit breaker), standard external trigger permissions, and a retry on desktop when SusFactor is on and gives no verdict (fail-closed headless). No daily spend cap: set settings.max_cost_usd_per_day if you pay per token.',
		max_concurrent: 2,
		max_concurrent_soft_warn: 4,
		max_global_concurrent: 6,
		max_chain_depth: 10,
		max_chain_runs: 25,
		max_runs_per_hour: 120,
		max_cost_usd_per_day: null,
		max_tokens_per_day: null,
		circuit_breaker_failures: 5,
		external_trigger_permission_mode: 'standard',
		susfactor_fail_mode_desktop: 'escalate',
		susfactor_fail_mode_headless: 'closed',
		shell_arg_mode: 'env-only',
	}),
	'power-user': Object.freeze({
		preset: 'power-user',
		label: 'Power User',
		summary:
			'Higher concurrency, chain, and rate caps and no daily spend cap; when SusFactor is on and gives no verdict, the event runs; external triggers stay standard unless you approve full access for a job.',
		max_concurrent: 4,
		max_concurrent_soft_warn: 8,
		max_global_concurrent: 12,
		max_chain_depth: 12,
		max_chain_runs: 60,
		max_runs_per_hour: 300,
		max_cost_usd_per_day: null,
		max_tokens_per_day: null,
		circuit_breaker_failures: 10,
		external_trigger_permission_mode: 'standard',
		susfactor_fail_mode_desktop: 'open',
		susfactor_fail_mode_headless: 'open',
		shell_arg_mode: 'env-only',
	}),
});

/**
 * Whether a configured daily cap asks for more than the preset allows: null
 * (unlimited) or a larger number against a capped preset. Against an uncapped
 * preset every number is a tightening, so nothing raises it.
 */
export function cueDailyCapRaisesPreset(
	value: number | null | undefined,
	presetCap: number | null
): boolean {
	if (presetCap === null || value === undefined) return false;
	return value === null || value > presetCap;
}

/** A preset's daily USD cap as text: `$25/day`, or `no daily spend cap`. */
export function formatCueDailyUsdCap(cap: number | null): string {
	return cap === null ? 'no daily spend cap' : `$${cap}/day`;
}

/** A preset's daily token cap as text: `500,000 tokens/day`, or `no daily token cap`. */
export function formatCueDailyTokenCap(cap: number | null): string {
	return cap === null ? 'no daily token cap' : `${cap.toLocaleString('en-US')} tokens/day`;
}

/** Type guard verifying whether a string is a registered canonical policy ID. */
export function isCuePolicyId(value: string): value is CuePolicyId {
	return CUE_POLICY_RULE_MAP.has(value as CuePolicyId);
}

/** Look up a policy rule by ID. Returns undefined for unknown IDs. */
export function getCuePolicyRule(policyId: string): CuePolicyRule | undefined {
	return CUE_POLICY_RULE_MAP.get(policyId as CuePolicyId);
}

/** Return all policy rules, optionally filtered to a single tier. */
export function listCuePolicyRules(tier?: CuePolicyTier): readonly CuePolicyRule[] {
	if (tier === undefined) return CUE_POLICY_RULES;
	return CUE_POLICY_RULES.filter((rule) => rule.tier === tier);
}

/**
 * Whether an approval for this rule is pinned to a job's trigger and access
 * only, so an edited prompt or another job's change does not revoke it.
 */
export function cuePolicyPinsAccessOnly(policyId: string): boolean {
	return getCuePolicyRule(policyId)?.pinsAccessOnly === true;
}

/** Look up the locked configuration for a concrete preset. */
export function getCueBoundaryPresetConfig(
	preset: CueConcreteBoundaryPreset
): CueBoundaryPresetConfig {
	return CUE_BOUNDARY_PRESET_CONFIGS[preset];
}

/** Check whether a waiver scope is permitted for a rule. */
export function isScopeAllowedForRule(rule: CuePolicyRule, scope: CueWaiverScope): boolean {
	return rule.overridable && rule.allowedScopes.includes(scope);
}

/**
 * Resolve the maximum allowed waiver TTL in milliseconds for `(rule, scope)`.
 * Returns `null` when the scope does not carry a TTL cap (e.g. `'once'` or non-duration Tier 1/2 scopes).
 */
export function getMaxDurationForScope(rule: CuePolicyRule, scope: CueWaiverScope): number | null {
	if (!isScopeAllowedForRule(rule, scope)) return null;
	if (rule.scopeMaxDurationMs && rule.scopeMaxDurationMs[scope] !== undefined) {
		return rule.scopeMaxDurationMs[scope] ?? null;
	}
	if (scope === 'duration') {
		return rule.maxDurationMs;
	}
	return null;
}

/**
 * Resolve the dynamic confirmation phrase for a Tier 3 rule from its canonical template.
 * Returns undefined for rules that do not require typed confirmation.
 */
export function formatCueConfirmPhrase(rule: CuePolicyRule, target: string): string | undefined {
	if (!rule.requireConfirmPhrase || !rule.confirmPhraseTemplate) return undefined;
	const cleanTarget = target.trim().replace(/\s+/g, ' ') || 'cue';
	return rule.confirmPhraseTemplate.replace('{target}', cleanTarget);
}
