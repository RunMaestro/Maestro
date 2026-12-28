/**
 * Enterprise / managed Cue policy ceiling parser, readiness predicate, and
 * monotone ceiling composition (`INV-CUE-POL-03`, `PM-05`).
 *
 * Strictly Electron-free so desktop main, standalone headless Cue runner, and
 * `maestro-cli` evaluate identical enterprise ceilings. Designed to plug cleanly
 * into `src/main/enterprise/policy-status.ts` while remaining backward-compatible
 * with older signed enterprise projections that omit `raw.ceilings.cue`.
 */

import {
	CUE_CONCRETE_BOUNDARY_PRESETS,
	CUE_PERMISSION_MODES,
	CUE_POLICY_TIERS,
	type CueBoundaryPreset,
	type CueConcreteBoundaryPreset,
	type CuePermissionMode,
	type CuePolicyCeiling,
	type CuePolicyCeilingRuleOverride,
	type CuePolicyNumericBounds,
	type CuePolicyRule,
	type CuePolicyTier,
	type CueSusFactorFailMode,
	type CueWaiverScope,
} from '../../shared/cue/policy-contracts';
import {
	CUE_TIER3_MAX_DURATION_MS,
	CUE_TIER3_MIN_REASON_LENGTH,
	getCuePolicyRule,
	isCuePolicyId,
} from '../../shared/cue/policy-registry';

/**
 * Structural subset of `ManagedPolicyStatus` from `src/shared/maestro-lib/managed/host-adapter.ts`.
 * Kept structural so this module stays decoupled from Electron and compiles cleanly
 * both on standalone branches and when wired into `policy-status.ts`.
 */
export interface ManagedPolicyStatusLike {
	appliedRevision: number | null;
	installedRevision?: number | null;
	connectivity: string;
	management: string | null;
	admission: {
		possible: boolean;
		reasons?: readonly string[];
	};
}

/** Bounds enforced when parsing an enterprise Cue ceiling document. */
export const CUE_CEILING_LIMITS = {
	rules: 128,
} as const;

const CEILING_KEYS = [
	'policyRevision',
	'maxPreset',
	'rules',
	'maxExternalPermissionMode',
	'requireSusFactorFailClosed',
] as const;

const RULE_OVERRIDE_KEYS = [
	'minTier',
	'forbidWaiver',
	'maxValue',
	'minValue',
	'maxWaiverDurationMs',
] as const;

/**
 * Conservative default ceiling applied to enrolled hosts whose signed enterprise
 * projection omits `raw.ceilings.cue`. Never falls open or breaks enrollment.
 */
export const DEFAULT_MANAGED_STRICT_CEILING: Readonly<CuePolicyCeiling> = Object.freeze({
	policyRevision: 0,
	maxPreset: 'strict',
	rules: Object.freeze({}),
	maxExternalPermissionMode: 'readonly',
	requireSusFactorFailClosed: true,
});

/** Build a fresh conservative strict ceiling pinned to a specific `policyRevision`. */
export function defaultManagedStrictCeiling(policyRevision: number): CuePolicyCeiling {
	const safeRevision =
		Number.isSafeInteger(policyRevision) && policyRevision >= 0 ? policyRevision : 0;
	return {
		policyRevision: safeRevision,
		maxPreset: 'strict',
		rules: {},
		maxExternalPermissionMode: 'readonly',
		requireSusFactorFailClosed: true,
	};
}

export type CueCeilingParse =
	| { ok: true; ceiling: CuePolicyCeiling }
	| { ok: false; problems: readonly string[] };

export type OptionalCueCeilingProjectionParse =
	| { ok: true; ceiling: CuePolicyCeiling; defaulted: boolean }
	| { ok: false; problems: readonly string[] };

/** Effective rule produced after monotone composition against an enterprise ceiling. */
export interface ComposedCuePolicyRule extends CuePolicyRule {
	/** True when an enterprise ceiling tightened, capped, or forbade overriding this rule. */
	readonly enterpriseLocked: boolean;
	/** Human-readable explanation when `enterpriseLocked` is true. */
	readonly enterpriseReason?: string;
	/** True when contradictory managed bounds (`min > max`) leave no satisfiable value. */
	readonly boundsUnsatisfiable?: boolean;
}

/** Process-scoped provider supplying live managed policy status and installed Cue ceiling. */
export interface InstalledCueEnterprisePolicyProvider {
	getStatus: () => ManagedPolicyStatusLike | null | undefined;
	getInstalledCeiling?: () => CuePolicyCeiling | null | undefined;
}

let installedCueEnterpriseProvider: InstalledCueEnterprisePolicyProvider | null = null;

/**
 * Register (or clear with `null`) the host's installed managed Cue enterprise policy provider.
 * Used by desktop boot and standalone managed host adapters so `CuePolicyService`,
 * `cue-policy-runtime`, and `evaluateConfigReadOnlyInMemory` all enforce the active ceiling
 * by default unless a caller explicitly injects a custom `getEnterpriseCeiling`.
 */
export function setInstalledCueEnterprisePolicyProvider(
	provider: InstalledCueEnterprisePolicyProvider | null
): void {
	installedCueEnterpriseProvider = provider;
}

/** Return the currently registered installed managed Cue enterprise policy provider, if any. */
export function getInstalledCueEnterprisePolicyProvider(): InstalledCueEnterprisePolicyProvider | null {
	return installedCueEnterpriseProvider;
}

/**
 * Read the effective Cue enterprise ceiling from the installed managed policy provider.
 * Returns the unmanaged state when no managed policy provider is installed.
 */
export function readInstalledCueEnterpriseCeiling(): ResolvedCueEnterpriseCeiling {
	if (!installedCueEnterpriseProvider) {
		return resolveEffectiveCueCeiling({ status: null, installedCeiling: null });
	}
	return resolveEffectiveCueCeiling({
		status: installedCueEnterpriseProvider.getStatus(),
		installedCeiling: installedCueEnterpriseProvider.getInstalledCeiling?.() ?? null,
	});
}

/** Resolved enterprise standing + effective Cue ceiling for a host. */
export interface ResolvedCueEnterpriseCeiling {
	readonly managed: boolean;
	readonly onlineReady: boolean;
	readonly policyRevision: number | null;
	readonly ceiling: CuePolicyCeiling | null;
	readonly defaultedToStrict: boolean;
	/**
	 * True when new Tier 2/3 waiver grants and runtime escalations must fail closed
	 * (e.g. managed host offline `installed-policy-only` or policy revision mismatch).
	 */
	readonly failClosedForNewElevatedWaivers: boolean;
	readonly reason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

function unknownKeys(value: object, known: readonly string[], at: string): string[] {
	return Object.keys(value)
		.filter((key) => !known.includes(key))
		.map((key) => `${at}${key} is not a known key`);
}

function parseRuleOverride(
	policyId: string,
	raw: unknown,
	at: string,
	problems: string[]
): CuePolicyCeilingRuleOverride | null {
	if (!isPlainObject(raw)) {
		problems.push(`${at} is not an object`);
		return null;
	}
	problems.push(...unknownKeys(raw, RULE_OVERRIDE_KEYS, `${at}.`));
	const before = problems.length;
	const rule = getCuePolicyRule(policyId);
	const override: CuePolicyCeilingRuleOverride = {};

	if (raw.minTier !== undefined) {
		if (
			typeof raw.minTier !== 'number' ||
			!(CUE_POLICY_TIERS as readonly number[]).includes(raw.minTier)
		) {
			problems.push(`${at}.minTier is not a valid policy tier (0..3)`);
		} else {
			override.minTier = raw.minTier as CuePolicyTier;
		}
	}

	if (raw.forbidWaiver !== undefined) {
		if (typeof raw.forbidWaiver !== 'boolean') {
			problems.push(`${at}.forbidWaiver is not a boolean`);
		} else if (rule?.tier === 0 && raw.forbidWaiver === false) {
			problems.push(`${at}.forbidWaiver cannot weaken immutable Tier 0 floor ${policyId}`);
		} else {
			override.forbidWaiver = raw.forbidWaiver;
		}
	}

	if (raw.maxValue !== undefined) {
		if (typeof raw.maxValue !== 'number' || !Number.isFinite(raw.maxValue)) {
			problems.push(`${at}.maxValue is not a finite number`);
		} else {
			override.maxValue = raw.maxValue;
		}
	}

	if (raw.minValue !== undefined) {
		if (typeof raw.minValue !== 'number' || !Number.isFinite(raw.minValue)) {
			problems.push(`${at}.minValue is not a finite number`);
		} else {
			override.minValue = raw.minValue;
		}
	}

	if (
		override.minValue !== undefined &&
		override.maxValue !== undefined &&
		override.minValue > override.maxValue
	) {
		problems.push(`${at}.minValue cannot exceed ${at}.maxValue`);
	}

	if (raw.maxWaiverDurationMs !== undefined) {
		if (
			typeof raw.maxWaiverDurationMs !== 'number' ||
			!Number.isFinite(raw.maxWaiverDurationMs) ||
			raw.maxWaiverDurationMs < 0
		) {
			problems.push(`${at}.maxWaiverDurationMs is not a non-negative finite number`);
		} else {
			override.maxWaiverDurationMs = raw.maxWaiverDurationMs;
		}
	}

	if (problems.length !== before) return null;
	return override;
}

/**
 * Validate a Cue enterprise ceiling document against a closed, bounded schema.
 * Returns a fresh deep-copied ceiling on success so caller mutation cannot affect
 * installed policy state.
 */
export function parseCuePolicyCeiling(raw: unknown): CueCeilingParse {
	if (!isPlainObject(raw)) {
		return { ok: false, problems: ['the cue ceiling is not an object'] };
	}
	const problems = unknownKeys(raw, CEILING_KEYS, '');

	if (!Number.isSafeInteger(raw.policyRevision) || (raw.policyRevision as number) < 0) {
		problems.push('policyRevision is not a non-negative integer policy revision');
	}

	if (
		typeof raw.maxPreset !== 'string' ||
		!(CUE_CONCRETE_BOUNDARY_PRESETS as readonly string[]).includes(raw.maxPreset)
	) {
		problems.push('maxPreset must be one of strict, balanced, power-user');
	}

	if (
		typeof raw.maxExternalPermissionMode !== 'string' ||
		!(CUE_PERMISSION_MODES as readonly string[]).includes(raw.maxExternalPermissionMode)
	) {
		problems.push('maxExternalPermissionMode must be one of readonly, standard, full');
	}

	if (typeof raw.requireSusFactorFailClosed !== 'boolean') {
		problems.push('requireSusFactorFailClosed is not a boolean');
	}

	const rules: Record<string, CuePolicyCeilingRuleOverride> = {};
	if (!isPlainObject(raw.rules)) {
		problems.push('rules is not an object');
	} else {
		const entries = Object.entries(raw.rules);
		if (entries.length > CUE_CEILING_LIMITS.rules) {
			problems.push(`rules exceeds ${CUE_CEILING_LIMITS.rules} entries`);
		} else {
			for (const [policyId, overrideRaw] of entries) {
				if (!isCuePolicyId(policyId)) {
					problems.push(`rules.${policyId} is not a registered Cue policy ID`);
					continue;
				}
				const parsed = parseRuleOverride(policyId, overrideRaw, `rules.${policyId}`, problems);
				if (parsed) {
					rules[policyId] = parsed;
				}
			}
		}
	}

	if (problems.length > 0) {
		return { ok: false, problems };
	}

	return {
		ok: true,
		ceiling: {
			policyRevision: raw.policyRevision as number,
			maxPreset: raw.maxPreset as CueConcreteBoundaryPreset,
			rules,
			maxExternalPermissionMode: raw.maxExternalPermissionMode as CuePermissionMode,
			requireSusFactorFailClosed: raw.requireSusFactorFailClosed as boolean,
		},
	};
}

/**
 * Backward-compatible projection helper for `src/main/enterprise/policy-status.ts`:
 * - When `rawCeilings.cue` is omitted (older signed enterprise projections), returns
 *   `defaultManagedStrictCeiling(expectedPolicyRevision)` with `defaulted: true` so
 *   enrolled hosts stay operational and fail-safe strict rather than failing parse.
 * - When `rawCeilings.cue` is present, validates the schema AND enforces exact
 *   `policyRevision === expectedPolicyRevision`.
 */
export function parseOptionalCueCeilingFromProjection(
	rawCeilings: Record<string, unknown>,
	expectedPolicyRevision: number
): OptionalCueCeilingProjectionParse {
	if (!Number.isSafeInteger(expectedPolicyRevision) || expectedPolicyRevision < 0) {
		return { ok: false, problems: ['expectedPolicyRevision is not a non-negative integer'] };
	}
	if (!Object.prototype.hasOwnProperty.call(rawCeilings, 'cue') || rawCeilings.cue === undefined) {
		return {
			ok: true,
			ceiling: defaultManagedStrictCeiling(expectedPolicyRevision),
			defaulted: true,
		};
	}
	const parsed = parseCuePolicyCeiling(rawCeilings.cue);
	if (!parsed.ok) {
		return parsed;
	}
	if (parsed.ceiling.policyRevision !== expectedPolicyRevision) {
		return {
			ok: false,
			problems: [
				`cue ceiling policyRevision (${parsed.ceiling.policyRevision}) does not match projection revision (${expectedPolicyRevision})`,
			],
		};
	}
	return { ok: true, ceiling: parsed.ceiling, defaulted: false };
}

/** True when an enrolled host is managed, online, and admission-ready (`PM-05`). */
export function isManagedOnlineReady(status: ManagedPolicyStatusLike | null | undefined): boolean {
	return (
		status != null &&
		status.management === 'managed' &&
		status.admission.possible === true &&
		status.connectivity === 'online'
	);
}

/**
 * Resolve the effective Cue enterprise ceiling and elevated-waiver gate from live
 * `ManagedPolicyStatus` and the last installed `CuePolicyCeiling`.
 */
export function resolveEffectiveCueCeiling(input: {
	status: ManagedPolicyStatusLike | null | undefined;
	installedCeiling?: CuePolicyCeiling | null;
}): ResolvedCueEnterpriseCeiling {
	const { status, installedCeiling } = input;
	if (!status || status.management !== 'managed') {
		return {
			managed: false,
			onlineReady: false,
			policyRevision: null,
			ceiling: null,
			defaultedToStrict: false,
			failClosedForNewElevatedWaivers: false,
		};
	}

	const activeRevision = status.appliedRevision ?? status.installedRevision ?? null;
	const onlineReady = isManagedOnlineReady(status);

	if (!installedCeiling) {
		return {
			managed: true,
			onlineReady,
			policyRevision: activeRevision,
			ceiling: defaultManagedStrictCeiling(activeRevision ?? 0),
			defaultedToStrict: true,
			failClosedForNewElevatedWaivers: !onlineReady,
			reason: !onlineReady ? 'managed-host-not-online-ready' : undefined,
		};
	}

	if (activeRevision !== null && installedCeiling.policyRevision !== activeRevision) {
		return {
			managed: true,
			onlineReady,
			policyRevision: activeRevision,
			ceiling: defaultManagedStrictCeiling(activeRevision),
			defaultedToStrict: true,
			failClosedForNewElevatedWaivers: true,
			reason: 'policy-revision-mismatch',
		};
	}

	return {
		managed: true,
		onlineReady,
		policyRevision: activeRevision ?? installedCeiling.policyRevision,
		ceiling: installedCeiling,
		defaultedToStrict: false,
		failClosedForNewElevatedWaivers: !onlineReady,
		reason: !onlineReady ? 'managed-host-not-online-ready' : undefined,
	};
}

/**
 * Pure monotone composition of a single `CuePolicyRule` with an optional enterprise
 * `CuePolicyCeiling`. An enterprise ceiling can only tighten tier, bounds, scopes,
 * or waiver TTLs - it can never weaken a Tier 0 floor or widen a rule's envelope.
 */
export function composeCuePolicyCeiling(
	rule: CuePolicyRule,
	ceiling: CuePolicyCeiling | null | undefined
): ComposedCuePolicyRule {
	// Tier 0 floors are immutable regardless of any ceiling override.
	if (rule.tier === 0) {
		return {
			...rule,
			tier: 0,
			overridable: false,
			allowedScopes: [],
			maxDurationMs: null,
			requireConfirmPhrase: false,
			requireReason: false,
			allowRemoteGrant: false,
			enterpriseLocked: false,
		};
	}

	if (!ceiling) {
		return {
			...rule,
			enterpriseLocked: false,
		};
	}

	const override = ceiling.rules[rule.policyId];
	if (!override) {
		return {
			...rule,
			enterpriseLocked: false,
		};
	}

	const reasons: string[] = [];
	const effectiveTier = Math.max(rule.tier, override.minTier ?? 0) as CuePolicyTier;
	if (effectiveTier > rule.tier) {
		reasons.push(`elevated to Tier ${effectiveTier}`);
	}

	let overridable = rule.overridable && override.forbidWaiver !== true;
	if (override.forbidWaiver === true && rule.overridable) {
		reasons.push('waivers forbidden by managed policy');
	}

	// Narrow bounds monotonically.
	let composedBounds: CuePolicyNumericBounds | undefined = rule.bounds;
	let boundsUnsatisfiable = false;
	if (rule.bounds) {
		const minAllowed = Math.max(rule.bounds.minAllowed, override.minValue ?? -Infinity);
		const maxAllowed = Math.min(rule.bounds.maxAllowed, override.maxValue ?? Infinity);
		if (minAllowed > rule.bounds.minAllowed) {
			reasons.push(`minimum tightened to ${minAllowed}`);
		}
		if (maxAllowed < rule.bounds.maxAllowed) {
			reasons.push(`maximum capped at ${maxAllowed}`);
		}
		if (minAllowed > maxAllowed) {
			// Contradictory range fails closed: preserve the inverted bounds and flag
			// `boundsUnsatisfiable` so no value or waiver can silently satisfy an endpoint.
			overridable = false;
			boundsUnsatisfiable = true;
			reasons.push(`managed bounds are contradictory (${minAllowed} > ${maxAllowed})`);
			composedBounds = {
				...rule.bounds,
				minAllowed,
				maxAllowed,
			};
		} else {
			composedBounds = {
				...rule.bounds,
				minAllowed,
				maxAllowed,
			};
		}
	}

	// Narrow allowed scopes monotonically when tier is elevated or waiver forbidden.
	let allowedScopes: CueWaiverScope[] = overridable ? [...rule.allowedScopes] : [];
	if (overridable && effectiveTier > rule.tier) {
		if (effectiveTier === 3) {
			allowedScopes = allowedScopes.filter((scope) => scope === 'once' || scope === 'duration');
		} else if (effectiveTier === 2) {
			allowedScopes = allowedScopes.filter((scope) => scope !== 'global');
		}
	}

	// Narrow duration TTL monotonically.
	let maxDurationMs: number | null = null;
	if (overridable && allowedScopes.includes('duration')) {
		const candidates: number[] = [];
		if (rule.maxDurationMs !== null) candidates.push(rule.maxDurationMs);
		if (effectiveTier === 3) candidates.push(CUE_TIER3_MAX_DURATION_MS);
		if (override.maxWaiverDurationMs !== undefined) candidates.push(override.maxWaiverDurationMs);

		if (candidates.length > 0) {
			const minTtl = Math.min(...candidates);
			if (minTtl <= 0) {
				allowedScopes = allowedScopes.filter((scope) => scope !== 'duration');
				maxDurationMs = null;
				reasons.push('duration waivers disabled by managed policy');
			} else {
				maxDurationMs = minTtl;
				if (rule.maxDurationMs === null || minTtl < rule.maxDurationMs) {
					reasons.push(`waiver TTL capped at ${minTtl}ms`);
				}
			}
		}
	}

	// Narrow any per-scope TTL caps monotonically too.
	let scopeMaxDurationMs: Partial<Record<CueWaiverScope, number>> | undefined;
	if (overridable && rule.scopeMaxDurationMs) {
		const narrowed: Partial<Record<CueWaiverScope, number>> = {};
		for (const scope of allowedScopes) {
			const baseCap = rule.scopeMaxDurationMs[scope];
			if (baseCap !== undefined) {
				const capped =
					override.maxWaiverDurationMs !== undefined
						? Math.min(baseCap, override.maxWaiverDurationMs)
						: baseCap;
				narrowed[scope] = capped;
				if (capped < baseCap) {
					reasons.push(`${scope} waiver TTL capped at ${capped}ms`);
				}
			}
		}
		if (Object.keys(narrowed).length > 0) {
			scopeMaxDurationMs = narrowed;
		}
	}
	// A Tier 3 approval for one job has no end by default, so a managed TTL limit
	// has to put one on it.
	if (
		overridable &&
		effectiveTier === 3 &&
		allowedScopes.includes('subscription') &&
		override.maxWaiverDurationMs !== undefined &&
		scopeMaxDurationMs?.subscription === undefined
	) {
		if (override.maxWaiverDurationMs <= 0) {
			allowedScopes = allowedScopes.filter((scope) => scope !== 'subscription');
			reasons.push('subscription waivers disabled by managed policy');
		} else {
			scopeMaxDurationMs = {
				...scopeMaxDurationMs,
				subscription: override.maxWaiverDurationMs,
			};
			reasons.push(`subscription waiver TTL capped at ${override.maxWaiverDurationMs}ms`);
		}
	}

	// A rule that managed policy lifts to Tier 3 takes the strict approval form.
	// A rule registered at Tier 3 states its own.
	const elevatedToTier3 = effectiveTier === 3 && rule.tier < 3;
	const requireConfirmPhrase = rule.requireConfirmPhrase || elevatedToTier3;
	const requireReason = rule.requireReason || elevatedToTier3;
	const minReasonLength = requireReason
		? Math.max(rule.minReasonLength ?? CUE_TIER3_MIN_REASON_LENGTH, CUE_TIER3_MIN_REASON_LENGTH)
		: rule.minReasonLength;
	const allowRemoteGrant = overridable && effectiveTier <= 1 && rule.allowRemoteGrant;
	const confirmPhraseTemplate =
		rule.confirmPhraseTemplate ?? (elevatedToTier3 ? 'ALLOW POLICY {target}' : undefined);

	const enterpriseLocked = reasons.length > 0;

	return {
		...rule,
		tier: effectiveTier,
		overridable,
		allowedScopes,
		maxDurationMs,
		...(scopeMaxDurationMs ? { scopeMaxDurationMs } : { scopeMaxDurationMs: undefined }),
		requireConfirmPhrase,
		requireReason,
		...(minReasonLength !== undefined ? { minReasonLength } : {}),
		allowRemoteGrant,
		...(composedBounds ? { bounds: composedBounds } : {}),
		...(boundsUnsatisfiable ? { boundsUnsatisfiable: true } : {}),
		...(confirmPhraseTemplate ? { confirmPhraseTemplate } : {}),
		enterpriseLocked,
		...(enterpriseLocked
			? { enterpriseReason: `Managed policy rev ${ceiling.policyRevision}: ${reasons.join('; ')}` }
			: {}),
	};
}

/** Return the stricter of two concrete boundary presets (`strict < balanced < power-user`). */
export function stricterConcretePreset(
	a: CueConcreteBoundaryPreset,
	b: CueConcreteBoundaryPreset
): CueConcreteBoundaryPreset {
	const indexA = CUE_CONCRETE_BOUNDARY_PRESETS.indexOf(a);
	const indexB = CUE_CONCRETE_BOUNDARY_PRESETS.indexOf(b);
	return indexA <= indexB ? a : b;
}

/** Clamp a requested boundary preset to an optional enterprise ceiling. */
export function clampPresetToCeiling(
	requested: CueBoundaryPreset,
	ceiling: CuePolicyCeiling | null | undefined
): {
	effectivePreset: CueBoundaryPreset;
	clamped: boolean;
	maxConcretePreset: CueConcreteBoundaryPreset;
} {
	if (!ceiling) {
		return {
			effectivePreset: requested,
			clamped: false,
			maxConcretePreset: 'power-user',
		};
	}
	if (requested === 'custom') {
		return {
			effectivePreset: 'custom',
			clamped: false,
			maxConcretePreset: ceiling.maxPreset,
		};
	}
	const effectivePreset = stricterConcretePreset(requested, ceiling.maxPreset);
	return {
		effectivePreset,
		clamped: effectivePreset !== requested,
		maxConcretePreset: ceiling.maxPreset,
	};
}

/** Return the stricter of two permission modes (`readonly < standard < full`). */
export function stricterPermissionMode(
	a: CuePermissionMode,
	b: CuePermissionMode
): CuePermissionMode {
	const indexA = CUE_PERMISSION_MODES.indexOf(a);
	const indexB = CUE_PERMISSION_MODES.indexOf(b);
	return indexA <= indexB ? a : b;
}

/** Clamp a requested external-trigger permission mode to an optional enterprise ceiling. */
export function clampPermissionModeToCeiling(
	requested: CuePermissionMode,
	ceiling: CuePolicyCeiling | null | undefined
): { effectiveMode: CuePermissionMode; clamped: boolean } {
	if (!ceiling) {
		return { effectiveMode: requested, clamped: false };
	}
	const effectiveMode = stricterPermissionMode(requested, ceiling.maxExternalPermissionMode);
	return { effectiveMode, clamped: effectiveMode !== requested };
}

/** Resolve effective SusFactor fail-mode when an enterprise ceiling may force fail-closed. */
export function effectiveSusFactorFailMode(
	requested: CueSusFactorFailMode,
	ceiling: CuePolicyCeiling | null | undefined
): CueSusFactorFailMode {
	if (ceiling?.requireSusFactorFailClosed) {
		return 'closed';
	}
	return requested;
}

/**
 * Pure monotone meet of two `CuePolicyCeiling` layers (e.g. org + tenant or
 * baseline + override). The result is always at least as strict as both inputs.
 */
export function mergeCuePolicyCeilings(
	base: CuePolicyCeiling,
	overlay: CuePolicyCeiling
): CuePolicyCeiling {
	const allIds = new Set([...Object.keys(base.rules), ...Object.keys(overlay.rules)]);
	const mergedRules: Record<string, CuePolicyCeilingRuleOverride> = {};

	for (const policyId of allIds) {
		const a = base.rules[policyId];
		const b = overlay.rules[policyId];
		if (!a && b) {
			mergedRules[policyId] = { ...b };
			continue;
		}
		if (a && !b) {
			mergedRules[policyId] = { ...a };
			continue;
		}
		if (a && b) {
			const merged: CuePolicyCeilingRuleOverride = {};
			if (a.minTier !== undefined || b.minTier !== undefined) {
				merged.minTier = Math.max(a.minTier ?? 0, b.minTier ?? 0) as CuePolicyTier;
			}
			if (a.forbidWaiver !== undefined || b.forbidWaiver !== undefined) {
				merged.forbidWaiver = Boolean(a.forbidWaiver || b.forbidWaiver);
			}
			if (a.maxValue !== undefined || b.maxValue !== undefined) {
				merged.maxValue = Math.min(a.maxValue ?? Infinity, b.maxValue ?? Infinity);
			}
			if (a.minValue !== undefined || b.minValue !== undefined) {
				merged.minValue = Math.max(a.minValue ?? -Infinity, b.minValue ?? -Infinity);
			}
			if (a.maxWaiverDurationMs !== undefined || b.maxWaiverDurationMs !== undefined) {
				merged.maxWaiverDurationMs = Math.min(
					a.maxWaiverDurationMs ?? Infinity,
					b.maxWaiverDurationMs ?? Infinity
				);
			}
			mergedRules[policyId] = merged;
		}
	}

	return {
		policyRevision: Math.max(base.policyRevision, overlay.policyRevision),
		maxPreset: stricterConcretePreset(base.maxPreset, overlay.maxPreset),
		rules: mergedRules,
		maxExternalPermissionMode: stricterPermissionMode(
			base.maxExternalPermissionMode,
			overlay.maxExternalPermissionMode
		),
		requireSusFactorFailClosed:
			base.requireSusFactorFailClosed || overlay.requireSusFactorFailClosed,
	};
}
