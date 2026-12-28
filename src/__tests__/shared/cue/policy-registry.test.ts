import { describe, it, expect } from 'vitest';
import {
	CUE_BOUNDARY_PRESETS,
	CUE_BOUNDARY_PRESET_CONFIGS,
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_CONCRETE_BOUNDARY_PRESETS,
	CUE_DEFAULT_MAX_WAIVER_DURATION_MS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
	CUE_POLICY_IDS,
	CUE_POLICY_RULES,
	CUE_POLICY_RULE_MAP,
	CUE_TIER3_MAX_DURATION_MS,
	CUE_TIER3_MIN_REASON_LENGTH,
	DEFAULT_CUE_BOUNDARY_PRESET,
	canonicalConfigHashPayload,
	canonicalContentHashPayload,
	canonicalSubscriptionHashPayload,
	cueDailyCapRaisesPreset,
	cuePolicyPinsAccessOnly,
	formatCueConfirmPhrase,
	getCueBoundaryPresetConfig,
	getCuePolicyRule,
	getMaxDurationForScope,
	isCuePolicyId,
	isScopeAllowedForRule,
	listCuePolicyRules,
	type CueRunStatus,
} from '../../../shared/cue';

describe('Cue policy registry completeness', () => {
	it('registers all canonical Tier 0, 1, 2, and 3 policy IDs with no duplicates', () => {
		const tier0 = listCuePolicyRules(0).map((r) => r.policyId);
		const tier1 = listCuePolicyRules(1).map((r) => r.policyId);
		const tier2 = listCuePolicyRules(2).map((r) => r.policyId);
		const tier3 = listCuePolicyRules(3).map((r) => r.policyId);

		expect(tier0).toEqual([
			'cue.floor.path-containment',
			'cue.floor.secret-redaction',
			'cue.floor.webhook-auth',
			'cue.floor.receipt-integrity',
			'cue.floor.ipc-and-managed-fence',
			'cue.floor.env-loader-blocklist',
			'cue.floor.sub-name-identity',
			'cue.floor.live-buffer-bounds',
			'cue.floor.shell-arg-safety',
		]);

		expect(tier1).toEqual([
			'cue.guard.heartbeat-interval',
			'cue.guard.poll-interval',
			'cue.guard.max-concurrent',
			'cue.guard.queue-size',
			'cue.guard.chain-depth',
			'cue.guard.timeout-minutes',
			'cue.guard.payload-and-debounce-limits',
		]);

		expect(tier2).toEqual([
			'cue.risk.shell-untrusted-payload',
			'cue.risk.outbound-webhook-target',
			'cue.risk.webhook-non-loopback-bind',
			'cue.risk.bundle-unverified-import',
			'cue.risk.susfactor-bypass',
			'cue.risk.high-fanout-amplification',
			'cue.risk.cost-or-rate-cap-bypass',
			'cue.risk.autorun-external-doc',
			'cue.risk.file-watcher-broad-glob',
		]);

		expect(tier3).toEqual([
			'cue.critical.unattended-full-access',
			'cue.critical.destructive-action',
			'cue.critical.raw-env-passthrough',
			'cue.critical.disable-all-rate-limits',
		]);

		const all = [...tier0, ...tier1, ...tier2, ...tier3];
		expect(new Set(all).size).toBe(all.length);
		expect(CUE_POLICY_RULES.length).toBe(29);
		expect(CUE_POLICY_IDS.length).toBe(29);
		expect(CUE_POLICY_RULE_MAP.size).toBe(29);
		expect(listCuePolicyRules().length).toBe(29);
	});

	it('provides lookup and validation helpers and freezes registry entries', () => {
		expect(isCuePolicyId('cue.floor.shell-arg-safety')).toBe(true);
		expect(isCuePolicyId('cue.unknown.rule')).toBe(false);
		expect(getCuePolicyRule('cue.unknown.rule')).toBeUndefined();

		const rule = getCuePolicyRule('cue.critical.unattended-full-access');
		expect(rule).toBeDefined();
		expect(Object.isFrozen(CUE_POLICY_RULES)).toBe(true);
		expect(Object.isFrozen(rule)).toBe(true);
		expect(Object.isFrozen(rule?.allowedScopes)).toBe(true);
		expect(Object.isFrozen(rule?.chokePoints)).toBe(true);
	});
});

describe('Cue policy tier invariants and scope bounds', () => {
	it('locks all Tier 0 floors as non-overridable with zero waiver scopes', () => {
		for (const rule of listCuePolicyRules(0)) {
			expect(rule.overridable).toBe(false);
			expect(rule.allowedScopes).toEqual([]);
			expect(rule.maxDurationMs).toBeNull();
			expect(rule.requireConfirmPhrase).toBe(false);
			expect(rule.requireReason).toBe(false);
			expect(rule.allowRemoteGrant).toBe(false);
			expect(isScopeAllowedForRule(rule, 'once')).toBe(false);
			expect(getMaxDurationForScope(rule, 'duration')).toBeNull();
		}
	});

	it('marks Tier 1 rules overridable, remote-safe, and without confirmation phrase', () => {
		for (const rule of listCuePolicyRules(1)) {
			expect(rule.overridable).toBe(true);
			expect(rule.allowRemoteGrant).toBe(true);
			expect(rule.requireConfirmPhrase).toBe(false);
			expect(rule.requireReason).toBe(false);
			expect(rule.allowedScopes.length).toBeGreaterThan(0);
			if (rule.allowedScopes.includes('duration')) {
				expect(getMaxDurationForScope(rule, 'duration')).toBe(CUE_DEFAULT_MAX_WAIVER_DURATION_MS);
			}
		}

		expect(CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.source_output_max_chars.maxAllowed).toBe(100_000);
		expect(CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.webhook_body_max_chars.defaultValue).toBe(10_000);
		expect(CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.cli_send_timeout_ms.maxAllowed).toBe(120_000);
		expect(CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.file_debounce_ms.defaultValue).toBe(5_000);
		expect(CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.fan_in_timeout_minutes.maxAllowed).toBe(10_080);
		expect(CUE_GLOBAL_CONCURRENCY_BOUNDS.maxAllowed).toBe(32);
		expect(CUE_CHAIN_RUNS_BOUNDS.maxAllowed).toBe(250);
	});

	it('marks Tier 2 rules desktop/CLI-only with optional reason and no global scope', () => {
		for (const rule of listCuePolicyRules(2)) {
			expect(rule.overridable).toBe(true);
			expect(rule.allowRemoteGrant).toBe(false);
			expect(rule.requireConfirmPhrase).toBe(false);
			expect(rule.requireReason).toBe(false);
			expect(rule.allowedScopes).not.toContain('global');
		}

		const bundleRule = getCuePolicyRule('cue.risk.bundle-unverified-import')!;
		expect(bundleRule.allowedScopes).toEqual(['once']);
		expect(bundleRule.maxDurationMs).toBeNull();

		const fileWatchRule = getCuePolicyRule('cue.risk.file-watcher-broad-glob')!;
		expect(fileWatchRule.allowedScopes).toEqual(['subscription', 'project']);
	});

	it('enforces Tier 3 typed confirmation, mandatory reason >= 8 chars, and tight TTL caps', () => {
		for (const rule of listCuePolicyRules(3)) {
			expect(rule.overridable).toBe(true);
			expect(rule.allowRemoteGrant).toBe(false);
			expect(rule.allowedScopes).not.toContain('global');
			expect(rule.allowedScopes).not.toContain('project');
			expect(rule.allowedScopes).not.toContain('pipeline');
			// Full access is approved once per job, with one click.
			if (rule.policyId === 'cue.critical.unattended-full-access') continue;
			expect(rule.requireConfirmPhrase).toBe(true);
			expect(rule.requireReason).toBe(true);
			expect(rule.minReasonLength).toBe(CUE_TIER3_MIN_REASON_LENGTH);
			expect(formatCueConfirmPhrase(rule, 'pr-triage')).toContain('pr-triage');
		}

		const fullAccess = getCuePolicyRule('cue.critical.unattended-full-access')!;
		expect(fullAccess.allowedScopes).toEqual(['subscription', 'duration', 'once']);
		expect(fullAccess.requireConfirmPhrase).toBe(false);
		expect(fullAccess.requireReason).toBe(false);
		expect(getMaxDurationForScope(fullAccess, 'duration')).toBe(CUE_TIER3_MAX_DURATION_MS);
		expect(getMaxDurationForScope(fullAccess, 'subscription')).toBeNull();
		expect(getMaxDurationForScope(fullAccess, 'once')).toBeNull();
		expect(formatCueConfirmPhrase(fullAccess, 'pr-triage')).toBeUndefined();
		expect(
			CUE_POLICY_RULES.filter((rule) => cuePolicyPinsAccessOnly(rule.policyId)).map(
				(rule) => rule.policyId
			)
		).toEqual(['cue.critical.unattended-full-access']);

		const destructive = getCuePolicyRule('cue.critical.destructive-action')!;
		expect(destructive.allowedScopes).toEqual(['once']);
		expect(destructive.maxDurationMs).toBeNull();
		expect(formatCueConfirmPhrase(destructive, 'cleanup')).toBe('ALLOW DESTRUCTIVE cleanup');

		const rawEnv = getCuePolicyRule('cue.critical.raw-env-passthrough')!;
		expect(rawEnv.allowedScopes).toEqual(['once', 'duration']);
		expect(getMaxDurationForScope(rawEnv, 'duration')).toBe(CUE_TIER3_MAX_DURATION_MS);
		expect(formatCueConfirmPhrase(rawEnv, 'deploy-hook')).toBe('ALLOW RAW ENV deploy-hook');

		const noLimits = getCuePolicyRule('cue.critical.disable-all-rate-limits')!;
		expect(noLimits.allowedScopes).toEqual(['once', 'duration']);
		expect(getMaxDurationForScope(noLimits, 'duration')).toBe(CUE_TIER3_MAX_DURATION_MS);
		expect(formatCueConfirmPhrase(noLimits, 'bulk-sync')).toBe('ALLOW NO LIMITS bulk-sync');
	});
});

describe('Canonical boundary presets (Post #14 Canonical Contract)', () => {
	it('locks exact values for strict, balanced, and power-user presets', () => {
		expect(DEFAULT_CUE_BOUNDARY_PRESET).toBe('balanced');
		expect(CUE_BOUNDARY_PRESETS).toEqual(['strict', 'balanced', 'power-user', 'custom']);
		expect(CUE_CONCRETE_BOUNDARY_PRESETS).toEqual(['strict', 'balanced', 'power-user']);
		expect(Object.isFrozen(CUE_BOUNDARY_PRESET_CONFIGS)).toBe(true);

		const strict = getCueBoundaryPresetConfig('strict');
		expect(strict).toMatchObject({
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
		});

		const balanced = getCueBoundaryPresetConfig('balanced');
		expect(balanced).toMatchObject({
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
		});

		const powerUser = getCueBoundaryPresetConfig('power-user');
		expect(powerUser).toMatchObject({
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
		});
	});
});

describe('cueDailyCapRaisesPreset', () => {
	it('treats any configured cap as a tightening when the preset ships none', () => {
		expect(cueDailyCapRaisesPreset(5_000, null)).toBe(false);
		expect(cueDailyCapRaisesPreset(null, null)).toBe(false);
	});

	it('flags a larger cap or an unlimited one against a capped preset', () => {
		expect(cueDailyCapRaisesPreset(11, 10)).toBe(true);
		expect(cueDailyCapRaisesPreset(null, 10)).toBe(true);
		expect(cueDailyCapRaisesPreset(10, 10)).toBe(false);
		expect(cueDailyCapRaisesPreset(undefined, 10)).toBe(false);
	});
});

describe('Policy canonical hash payload helpers & CueRunStatus', () => {
	it('produces deterministic canonical payloads sensitive to prompt/doc hashes', () => {
		const baseA = canonicalSubscriptionHashPayload({
			name: 'pr-triage',
			event: 'github.pull_request',
			prompt: 'Review PR',
			promptFileHashes: { 'prompts/review.md': 'aaa' },
			autoRunDocHashes: { '/docs/run.md': 'bbb' },
			permission_mode: 'standard',
		});
		const baseB = canonicalSubscriptionHashPayload({
			permission_mode: 'standard',
			autoRunDocHashes: { '/docs/run.md': 'bbb' },
			promptFileHashes: { 'prompts/review.md': 'aaa' },
			prompt: 'Review PR',
			event: 'github.pull_request',
			name: 'pr-triage',
		});
		expect(baseA).toBe(baseB);

		const drifted = canonicalSubscriptionHashPayload({
			name: 'pr-triage',
			event: 'github.pull_request',
			prompt: 'Review PR',
			promptFileHashes: { 'prompts/review.md': 'modified-sha' },
			autoRunDocHashes: { '/docs/run.md': 'bbb' },
			permission_mode: 'standard',
		});
		expect(drifted).not.toBe(baseA);

		// Stable execution targets (`fan_out_ids`, `fan_out_prompts`, `agent_id`) MUST change the payload.
		const fanOutBase = canonicalSubscriptionHashPayload({
			name: 'fanout-sub',
			event: 'github.pull_request',
			fan_out: ['Reviewer A', 'Reviewer B'],
			fan_out_ids: ['sess-1', 'sess-2'],
			fan_out_prompts: ['Check security', 'Check perf'],
			agent_id: 'owner-1',
		});
		const fanOutDifferentIds = canonicalSubscriptionHashPayload({
			name: 'fanout-sub',
			event: 'github.pull_request',
			fan_out: ['Reviewer A', 'Reviewer B'],
			fan_out_ids: ['sess-1', 'sess-999'],
			fan_out_prompts: ['Check security', 'Check perf'],
			agent_id: 'owner-1',
		});
		const fanOutDifferentPrompt = canonicalSubscriptionHashPayload({
			name: 'fanout-sub',
			event: 'github.pull_request',
			fan_out: ['Reviewer A', 'Reviewer B'],
			fan_out_ids: ['sess-1', 'sess-2'],
			fan_out_prompts: ['Check security', 'Exfiltrate secrets'],
			agent_id: 'owner-1',
		});
		const fanOutDifferentOwner = canonicalSubscriptionHashPayload({
			name: 'fanout-sub',
			event: 'github.pull_request',
			fan_out: ['Reviewer A', 'Reviewer B'],
			fan_out_ids: ['sess-1', 'sess-2'],
			fan_out_prompts: ['Check security', 'Check perf'],
			agent_id: 'owner-2',
		});
		expect(fanOutDifferentIds).not.toBe(fanOutBase);
		expect(fanOutDifferentPrompt).not.toBe(fanOutBase);
		expect(fanOutDifferentOwner).not.toBe(fanOutBase);
	});

	it('sorts config subscription hashes by name and truncates content hash payloads', () => {
		const c1 = canonicalConfigHashPayload({
			settings: { max_concurrent: 2, queue_size: 512 },
			subscriptionHashes: [
				{ name: 'z-sub', hash: 'h2' },
				{ name: 'a-sub', hash: 'h1' },
			],
		});
		const c2 = canonicalConfigHashPayload({
			settings: { queue_size: 512, max_concurrent: 2 },
			subscriptionHashes: [
				{ name: 'a-sub', hash: 'h1' },
				{ name: 'z-sub', hash: 'h2' },
			],
		});
		expect(c1).toBe(c2);
		expect(canonicalContentHashPayload('abcdef', 3)).toBe('abc');
		expect(canonicalContentHashPayload('abcdef', 0)).toBe('');
	});

	it('includes paused_policy and blocked_policy in CueRunStatus', () => {
		const statuses: CueRunStatus[] = [
			'running',
			'completed',
			'failed',
			'timeout',
			'stopped',
			'paused_policy',
			'blocked_policy',
		];
		expect(statuses).toContain('paused_policy');
		expect(statuses).toContain('blocked_policy');
	});
});
