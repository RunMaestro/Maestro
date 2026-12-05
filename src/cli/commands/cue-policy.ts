/**
 * `maestro-cli cue policy` - inspect and manage Maestro Cue boundary rules,
 * host presets, scoped waivers, parked escalations, and the hash-chained
 * policy audit trail.
 *
 * Uses the running desktop app's WebSocket bridge when available (and no
 * explicit `--data-dir` / `--policy-key-file` is set), and falls back cleanly
 * to the Electron-free in-process `CuePolicyService` when the app is closed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import {
	CUE_BOUNDARY_PRESETS,
	CUE_POLICY_TIERS,
	type CueBoundaryPreset,
	type CuePendingEscalationSummary,
	type CuePolicyAuditEventKind,
	type CuePolicyTier,
	type CueWaiverRecord,
	type CueWaiverScope,
} from '../../shared/cue/policy-contracts';
import { formatCueConfirmPhrase, getCuePolicyRule } from '../../shared/cue/policy-registry';
import type { ComposedCuePolicyRule } from '../../main/enterprise/cue-policy';
import type {
	CueAuditQueryOptions,
	CueAuditQueryResult,
	CueGrantWaiverRequest,
	CuePresetState,
	CueSubscriptionPolicyInput,
} from '../../main/cue/policy/cue-policy-service';
import type { CueEscalationResolveResult } from '../../main/cue/policy/cue-policy-runtime';
import { ExitCode } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import { resolveCliPath } from '../utils/parse';
import {
	callCuePolicyBackend,
	parseCliJsonOrScalar,
	parsePolicyScope,
	parsePolicyTtlMs,
	reportPolicyErrorAndExit,
} from '../services/cue-policy-cli';

export interface CuePolicyListOptions {
	tier?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyPresetOptions {
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyWaiversOptions {
	active?: boolean;
	all?: boolean;
	policy?: string;
	project?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyWaiveOptions {
	scope?: string;
	ttl?: string;
	subscription?: string;
	pipeline?: string;
	project?: string;
	overrideValue?: string;
	reason?: string;
	confirmPhrase?: string;
	policyKeyFile?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyRevokeOptions {
	all?: boolean;
	project?: string;
	tier?: string;
	reason?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyEscalationsOptions {
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyResolveOptions {
	approve?: boolean;
	abort?: boolean;
	token?: string;
	scope?: string;
	ttl?: string;
	overrideValue?: string;
	reason?: string;
	confirmPhrase?: string;
	policyKeyFile?: string;
	dataDir?: string;
	json?: boolean;
}

export interface CuePolicyAuditOptions {
	limit?: string;
	policy?: string;
	kind?: string;
	since?: string;
	dataDir?: string;
	json?: boolean;
}

function failUsage(message: string, options: { json?: boolean }): never {
	if (options.json) {
		console.log(JSON.stringify({ ok: false, code: 'INVALID_USAGE', error: message }, null, 2));
	} else {
		console.error(`Error: ${message}`);
	}
	process.exit(ExitCode.InvalidUsage);
}

function parseTierOption(
	raw: string | undefined,
	options: { json?: boolean }
): CuePolicyTier | undefined {
	if (raw === undefined) return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || !(CUE_POLICY_TIERS as readonly number[]).includes(n)) {
		failUsage(`Invalid --tier "${raw}" (expected 0, 1, 2, or 3)`, options);
	}
	return n as CuePolicyTier;
}

function formatTimestamp(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return '-';
	return new Date(ms).toISOString();
}

/**
 * Best-effort lookup of a subscription inside `<projectRoot>/.maestro/cue.yaml`
 * so `cue policy waive --subscription <name> --project <path>` automatically
 * binds `subscriptionHash` when the YAML file is present on disk.
 */
function readProjectSubscription(
	projectRoot: string,
	subscriptionName: string
): CueSubscriptionPolicyInput | null {
	const candidates = [
		path.join(projectRoot, '.maestro', 'cue.yaml'),
		path.join(projectRoot, 'maestro-cue.yaml'),
	];
	for (const filePath of candidates) {
		if (!fs.existsSync(filePath)) continue;
		try {
			const parsed = yaml.load(fs.readFileSync(filePath, 'utf8'));
			if (!parsed || typeof parsed !== 'object') continue;
			const subs = (parsed as { subscriptions?: unknown }).subscriptions;
			if (!Array.isArray(subs)) continue;
			const match = subs.find(
				(item) =>
					item && typeof item === 'object' && (item as { name?: unknown }).name === subscriptionName
			);
			if (match && typeof match === 'object') {
				return match as CueSubscriptionPolicyInput;
			}
		} catch {
			// Ignore malformed YAML here; waiver can still be created without a pre-hash.
		}
	}
	return null;
}

/** `maestro-cli cue policy list [--tier 0|1|2|3] [--json]` */
export async function cuePolicyList(options: CuePolicyListOptions): Promise<void> {
	const tier = parseTierOption(options.tier, options);
	try {
		const { data: rules, via } = await callCuePolicyBackend<ComposedCuePolicyRule[]>(
			'cue_policy_list',
			tier !== undefined ? { tier } : {},
			async ({ service }) => service.listRules(tier),
			{ dataDir: options.dataDir, json: options.json }
		);

		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, count: rules.length, rules }, null, 2));
			return;
		}

		if (rules.length === 0) {
			console.log('No Cue policy rules matched.');
			return;
		}

		const rows = rules.map((r) => [
			r.policyId,
			`Tier ${r.tier}`,
			r.overridable && !r.enterpriseLocked ? 'yes' : 'no',
			r.allowedScopes.length > 0 ? r.allowedScopes.join(',') : '-',
			r.title,
		]);
		console.log(formatTextTable(['POLICY ID', 'TIER', 'OVERRIDABLE', 'SCOPES', 'TITLE'], rows));
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue policy preset [get|set <strict|balanced|power-user|custom>] [--json]` */
export async function cuePolicyPreset(
	action: string | undefined,
	value: string | undefined,
	options: CuePolicyPresetOptions
): Promise<void> {
	const normalizedAction = (action ?? 'get').trim().toLowerCase();
	if (normalizedAction !== 'get' && normalizedAction !== 'set') {
		failUsage(
			`Unknown preset action "${action}" (expected "get" or "set <strict|balanced|power-user|custom>")`,
			options
		);
	}

	if (normalizedAction === 'get') {
		if (value !== undefined) {
			failUsage(`Unexpected argument "${value}" for "cue policy preset get"`, options);
		}
		try {
			const { data: state, via } = await callCuePolicyBackend<CuePresetState>(
				'cue_policy_preset_get',
				{},
				async ({ service }) => service.getPreset(),
				{ dataDir: options.dataDir, json: options.json }
			);
			if (options.json) {
				console.log(JSON.stringify({ ok: true, via, ...state }, null, 2));
				return;
			}
			console.log(
				`Active preset: ${state.preset}${state.clamped ? ` (clamped from ${state.requestedPreset} by enterprise max ${state.enterpriseMaxPreset})` : ''}`
			);
			console.log(`  max_concurrent:        ${state.config.max_concurrent}`);
			console.log(`  max_global_concurrent: ${state.config.max_global_concurrent}`);
			console.log(`  max_chain_depth:       ${state.config.max_chain_depth}`);
			console.log(`  max_chain_runs:        ${state.config.max_chain_runs}`);
			console.log(`  max_runs_per_hour:     ${state.config.max_runs_per_hour}`);
			console.log(`  max_cost_usd_per_day:  $${state.config.max_cost_usd_per_day}`);
			console.log(`  max_tokens_per_day:    ${state.config.max_tokens_per_day}`);
			console.log(
				`  susfactor_fail_mode:   desktop=${state.config.susfactor_fail_mode_desktop}, headless=${state.config.susfactor_fail_mode_headless}`
			);
		} catch (error) {
			reportPolicyErrorAndExit(error, options);
		}
		return;
	}

	if (!value) {
		failUsage(
			`Missing preset name for "cue policy preset set" (expected: ${CUE_BOUNDARY_PRESETS.join(', ')})`,
			options
		);
	}
	const targetPreset = value.trim().toLowerCase();
	if (!(CUE_BOUNDARY_PRESETS as readonly string[]).includes(targetPreset)) {
		failUsage(
			`Invalid preset "${value}" (expected one of: ${CUE_BOUNDARY_PRESETS.join(', ')})`,
			options
		);
	}

	try {
		const { data: state, via } = await callCuePolicyBackend<CuePresetState>(
			'cue_policy_preset_set',
			{ preset: targetPreset },
			async ({ service }) =>
				service.setPreset(targetPreset as CueBoundaryPreset, { actorSurface: 'cli-offline' }),
			{ dataDir: options.dataDir, json: options.json }
		);
		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, ...state }, null, 2));
			return;
		}
		console.log(`Cue boundary preset set to "${state.preset}".`);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue policy waivers [--active|--all] [--policy <id>] [--project <path>] [--json]` */
export async function cuePolicyWaivers(options: CuePolicyWaiversOptions): Promise<void> {
	const includeInactive = options.all === true && options.active !== true;
	const filter = {
		activeOnly: !includeInactive,
		...(options.policy ? { policyId: options.policy } : {}),
		...(options.project ? { projectRoot: resolveCliPath(options.project) } : {}),
	};
	try {
		const { data: waivers, via } = await callCuePolicyBackend<CueWaiverRecord[]>(
			'cue_policy_waivers_list',
			{ filter },
			async ({ service }) => service.listWaivers(filter),
			{ dataDir: options.dataDir, json: options.json }
		);

		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, count: waivers.length, waivers }, null, 2));
			return;
		}

		if (waivers.length === 0) {
			console.log(
				includeInactive ? 'No Cue policy waivers recorded.' : 'No active Cue policy waivers.'
			);
			return;
		}

		const now = Date.now();
		const rows = waivers.map((w) => {
			const status = w.revokedAt
				? 'revoked'
				: w.expiresAt !== null && w.expiresAt <= now
					? 'expired'
					: w.remainingUses !== null && w.remainingUses <= 0
						? 'consumed'
						: 'active';
			const target = w.subscriptionName ?? w.pipelineName ?? w.projectRoot ?? 'global';
			return [
				w.waiverId,
				w.policyId,
				`T${w.tier}`,
				w.scope,
				target,
				status,
				formatTimestamp(w.expiresAt),
			];
		});
		console.log(
			formatTextTable(
				['WAIVER ID', 'POLICY ID', 'TIER', 'SCOPE', 'TARGET', 'STATUS', 'EXPIRES'],
				rows
			)
		);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/**
 * `maestro-cli cue policy waive <policy-id> --scope <...> [--ttl <...>] [--subscription <name>]
 * [--project <path>] [--reason "<text>"] [--confirm-phrase "<exact>"] [--json]`
 */
export async function cuePolicyWaive(
	policyId: string,
	options: CuePolicyWaiveOptions
): Promise<void> {
	if (!options.scope) {
		failUsage('--scope <once|duration|subscription|pipeline|project|global> is required', options);
	}
	let scope: CueWaiverScope;
	let durationMs: number | undefined;
	try {
		scope = parsePolicyScope(options.scope);
		if (options.ttl !== undefined) {
			durationMs = parsePolicyTtlMs(options.ttl);
		}
	} catch (error) {
		failUsage(error instanceof Error ? error.message : String(error), options);
	}

	const projectRoot = options.project ? resolveCliPath(options.project) : undefined;
	const overrideValue =
		options.overrideValue !== undefined ? parseCliJsonOrScalar(options.overrideValue) : undefined;
	const targetLabel = options.subscription ?? options.pipeline ?? projectRoot ?? 'cue';

	let precomputedSubscriptionHash: string | undefined;
	if (projectRoot && options.subscription) {
		const sub = readProjectSubscription(projectRoot, options.subscription);
		if (sub) {
			const { computeSubscriptionHash } = await import('../../main/cue/policy/cue-policy-service');
			precomputedSubscriptionHash = computeSubscriptionHash(sub, { projectRoot });
		}
	}

	const request: Omit<CueGrantWaiverRequest, 'actorSurface'> = {
		policyId,
		scope,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(overrideValue !== undefined ? { overrideValue } : {}),
		...(projectRoot !== undefined ? { projectRoot } : {}),
		...(options.subscription !== undefined ? { subscriptionName: options.subscription } : {}),
		...(precomputedSubscriptionHash !== undefined
			? { subscriptionHash: precomputedSubscriptionHash }
			: {}),
		...(options.pipeline !== undefined ? { pipelineName: options.pipeline } : {}),
		targetLabel,
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		...(options.confirmPhrase !== undefined ? { confirmPhrase: options.confirmPhrase } : {}),
	};

	try {
		const { data: waiver, via } = await callCuePolicyBackend<CueWaiverRecord>(
			'cue_policy_waive',
			{ request },
			async ({ service }) => {
				let subscriptionHash = precomputedSubscriptionHash;
				if (!subscriptionHash && projectRoot && options.subscription) {
					const sub = readProjectSubscription(projectRoot, options.subscription);
					if (sub) {
						subscriptionHash = service.computeSubscriptionHash(sub, { projectRoot });
					}
				}
				return service.grantWaiver({
					...request,
					...(subscriptionHash ? { subscriptionHash } : {}),
					actorSurface: 'cli-offline',
				});
			},
			{
				dataDir: options.dataDir,
				policyKeyFile: options.policyKeyFile,
				createDataDir: options.dataDir !== undefined ? false : true,
				json: options.json,
			}
		);

		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, waiver }, null, 2));
			return;
		}
		console.log(
			`Granted waiver ${waiver.waiverId} for ${waiver.policyId} (scope: ${waiver.scope}, receipt: ${waiver.receiptId}).`
		);
	} catch (error) {
		// Enrich policy-blocked errors with rule metadata matching the Section 4.3 CLI contract.
		const rule = getCuePolicyRule(policyId);
		const errCode =
			error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
				? (error as { code: string }).code
				: undefined;
		if (rule && errCode && options.json) {
			const expectedConfirmPhrase = rule.requireConfirmPhrase
				? formatCueConfirmPhrase(rule, targetLabel)
				: undefined;
			const message = error instanceof Error ? error.message : String(error);
			console.log(
				JSON.stringify(
					{
						ok: false,
						code: errCode,
						policyId: rule.policyId,
						tier: rule.tier,
						overridable: rule.overridable,
						allowedScopes: [...rule.allowedScopes],
						maxDurationMs: rule.maxDurationMs,
						requireConfirmPhrase: rule.requireConfirmPhrase,
						...(expectedConfirmPhrase ? { expectedConfirmPhrase } : {}),
						requireReason: rule.requireReason,
						...(rule.minReasonLength !== undefined
							? { minReasonLength: rule.minReasonLength }
							: {}),
						blastRadius: {
							summary: message,
							affectedAgents: [],
							affectedSubscriptions: options.subscription ? [options.subscription] : [],
						},
						remediation: {
							summary: message,
						},
						error: message,
					},
					null,
					2
				)
			);
			process.exit(ExitCode.PolicyBlocked);
		}
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue policy revoke <waiver-id>|--all [--project <path>] [--tier <1|2|3>] [--reason "<text>"] [--json]` */
export async function cuePolicyRevoke(
	waiverId: string | undefined,
	options: CuePolicyRevokeOptions
): Promise<void> {
	if (Boolean(waiverId) === Boolean(options.all)) {
		failUsage('Pass either <waiver-id> or --all (not both)', options);
	}

	if (options.all) {
		let tier: 1 | 2 | 3 | undefined;
		if (options.tier !== undefined) {
			const parsed = Number(options.tier);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3) {
				failUsage(`Invalid --tier "${options.tier}" (expected 1, 2, or 3)`, options);
			}
			tier = parsed as 1 | 2 | 3;
		}
		const projectRoot = options.project ? resolveCliPath(options.project) : undefined;
		try {
			const { data: revoked, via } = await callCuePolicyBackend<CueWaiverRecord[]>(
				'cue_policy_revoke_all',
				{ projectRoot, tier, reason: options.reason },
				async ({ service }) =>
					service.revokeAllWaivers({
						actorSurface: 'cli-offline',
						projectRoot,
						tier,
						reason: options.reason,
					}),
				{ dataDir: options.dataDir, json: options.json }
			);
			if (options.json) {
				console.log(JSON.stringify({ ok: true, via, count: revoked.length, revoked }, null, 2));
				return;
			}
			console.log(`Revoked ${revoked.length} Cue policy waiver(s).`);
		} catch (error) {
			reportPolicyErrorAndExit(error, options);
		}
		return;
	}

	try {
		const { data: revoked, via } = await callCuePolicyBackend<CueWaiverRecord | null>(
			'cue_policy_revoke',
			{ waiverId, reason: options.reason },
			async ({ service }) =>
				service.revokeWaiver(waiverId!, {
					actorSurface: 'cli-offline',
					reason: options.reason,
				}),
			{ dataDir: options.dataDir, json: options.json }
		);
		if (!revoked) {
			if (options.json) {
				console.log(
					JSON.stringify(
						{ ok: false, code: 'WAIVER_NOT_FOUND', error: `Waiver "${waiverId}" was not found` },
						null,
						2
					)
				);
			} else {
				console.error(`Error: Waiver "${waiverId}" was not found.`);
			}
			process.exit(ExitCode.GeneralError);
		}
		if (options.json) {
			console.log(JSON.stringify({ ok: true, via, waiver: revoked }, null, 2));
			return;
		}
		console.log(`Revoked waiver ${revoked.waiverId} (${revoked.policyId}).`);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue policy escalations [--json]` */
export async function cuePolicyEscalations(options: CuePolicyEscalationsOptions): Promise<void> {
	try {
		const { data: escalations, via } = await callCuePolicyBackend<CuePendingEscalationSummary[]>(
			'cue_policy_escalations_list',
			{},
			async ({ escalations: gate }) => gate.listPending(),
			{ dataDir: options.dataDir, json: options.json }
		);

		if (options.json) {
			console.log(
				JSON.stringify({ ok: true, via, count: escalations.length, escalations }, null, 2)
			);
			return;
		}

		if (escalations.length === 0) {
			console.log('No pending Cue policy escalations.');
			return;
		}

		const rows = escalations.map((e) => [
			e.escalationId,
			e.policyId,
			`T${e.tier}`,
			e.subscriptionName,
			e.correlationToken,
			formatTimestamp(e.expiresAt),
		]);
		console.log(
			formatTextTable(
				['ESCALATION ID', 'POLICY ID', 'TIER', 'SUBSCRIPTION', 'TOKEN', 'EXPIRES'],
				rows
			)
		);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/**
 * `maestro-cli cue policy resolve <escalation-id> --approve|--abort --token <tok>
 * [--scope <...>] [--ttl <...>] [--override-value <json>] [--reason "<text>"]
 * [--confirm-phrase "<exact>"] [--json]`
 */
export async function cuePolicyResolve(
	escalationId: string,
	options: CuePolicyResolveOptions
): Promise<void> {
	if (Boolean(options.approve) === Boolean(options.abort)) {
		failUsage('Pass exactly one of --approve or --abort', options);
	}
	if (!options.token || !options.token.trim()) {
		failUsage('--token <correlation-token> is required', options);
	}

	if (options.abort) {
		const input = {
			escalationId,
			correlationToken: options.token.trim(),
			...(options.reason !== undefined ? { reason: options.reason } : {}),
		};
		try {
			const { data: result, via } = await callCuePolicyBackend<CueEscalationResolveResult>(
				'cue_policy_escalation_abort',
				{ input },
				async ({ escalations }) =>
					escalations.abortEscalation({ ...input, actorSurface: 'cli-offline' }),
				{ dataDir: options.dataDir, policyKeyFile: options.policyKeyFile, json: options.json }
			);
			if (options.json) {
				console.log(JSON.stringify({ ...result, via }, null, 2));
				return;
			}
			console.log(`Aborted escalation ${result.escalationId}.`);
		} catch (error) {
			reportPolicyErrorAndExit(error, options);
		}
		return;
	}

	let scope: CueWaiverScope = 'once';
	let durationMs: number | undefined;
	try {
		if (options.scope !== undefined) scope = parsePolicyScope(options.scope);
		if (options.ttl !== undefined) durationMs = parsePolicyTtlMs(options.ttl);
	} catch (error) {
		failUsage(error instanceof Error ? error.message : String(error), options);
	}
	const overrideValue =
		options.overrideValue !== undefined ? parseCliJsonOrScalar(options.overrideValue) : undefined;

	const input = {
		escalationId,
		correlationToken: options.token.trim(),
		scope,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(overrideValue !== undefined ? { overrideValue } : {}),
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		...(options.confirmPhrase !== undefined ? { confirmPhrase: options.confirmPhrase } : {}),
	};

	try {
		const { data: result, via } = await callCuePolicyBackend<CueEscalationResolveResult>(
			'cue_policy_escalation_approve',
			{ input },
			async ({ escalations }) =>
				escalations.approveEscalation({ ...input, actorSurface: 'cli-offline' }),
			{ dataDir: options.dataDir, policyKeyFile: options.policyKeyFile, json: options.json }
		);
		if (options.json) {
			console.log(JSON.stringify({ ...result, via }, null, 2));
			return;
		}
		console.log(
			`Approved escalation ${result.escalationId}${result.policyReceiptId ? ` (receipt: ${result.policyReceiptId})` : ''}.`
		);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}

/** `maestro-cli cue policy audit [--limit N] [--policy <id>] [--kind <kind>] [--since <iso>] [--json]` */
export async function cuePolicyAudit(options: CuePolicyAuditOptions): Promise<void> {
	const query: CueAuditQueryOptions = {};
	if (options.limit !== undefined) {
		const limit = Number(options.limit);
		if (!Number.isInteger(limit) || limit <= 0) {
			failUsage(`Invalid --limit "${options.limit}" (expected a positive integer)`, options);
		}
		query.limit = limit;
	}
	if (options.policy) query.policyId = options.policy;
	if (options.kind) query.kind = options.kind as CuePolicyAuditEventKind;
	if (options.since) {
		const asNum = Number(options.since);
		const parsedMs = Number.isFinite(asNum) ? asNum : Date.parse(options.since);
		if (!Number.isFinite(parsedMs)) {
			failUsage(
				`Invalid --since "${options.since}" (expected ISO-8601 timestamp or epoch ms)`,
				options
			);
		}
		query.since = parsedMs;
	}

	try {
		const { data: result, via } = await callCuePolicyBackend<CueAuditQueryResult>(
			'cue_policy_audit',
			{ options: query },
			async ({ service }) => service.listAudit(query),
			{ dataDir: options.dataDir, json: options.json }
		);

		if (options.json) {
			console.log(
				JSON.stringify(
					{
						ok: true,
						via,
						count: result.events.length,
						events: result.events,
						nextCursor: result.nextCursor,
					},
					null,
					2
				)
			);
			return;
		}

		if (result.events.length === 0) {
			console.log('No Cue policy audit events found.');
			return;
		}

		const rows = result.events.map((e) => [
			String(e.seq),
			formatTimestamp(e.timestamp),
			e.kind,
			e.policyId,
			`T${e.tier}`,
			e.actorSurface,
			e.receiptId,
		]);
		console.log(
			formatTextTable(['SEQ', 'TIMESTAMP', 'KIND', 'POLICY ID', 'TIER', 'SURFACE', 'RECEIPT'], rows)
		);
	} catch (error) {
		reportPolicyErrorAndExit(error, options);
	}
}
