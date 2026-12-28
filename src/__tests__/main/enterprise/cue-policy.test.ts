import { describe, it, expect, afterEach } from 'vitest';
import {
	DEFAULT_MANAGED_STRICT_CEILING,
	clampPermissionModeToCeiling,
	clampPresetToCeiling,
	composeCuePolicyCeiling,
	defaultManagedStrictCeiling,
	effectiveSusFactorFailMode,
	getInstalledCueEnterprisePolicyProvider,
	isManagedOnlineReady,
	mergeCuePolicyCeilings,
	parseCuePolicyCeiling,
	parseOptionalCueCeilingFromProjection,
	readInstalledCueEnterpriseCeiling,
	resolveEffectiveCueCeiling,
	setInstalledCueEnterprisePolicyProvider,
	type ManagedPolicyStatusLike,
} from '../../../main/enterprise/cue-policy';
import {
	CUE_TIER3_MAX_DURATION_MS,
	CUE_TIER3_MIN_REASON_LENGTH,
	getCuePolicyRule,
	getMaxDurationForScope,
	type CuePolicyCeiling,
} from '../../../shared/cue';

function makeStatus(overrides: Partial<ManagedPolicyStatusLike> = {}): ManagedPolicyStatusLike {
	return {
		appliedRevision: 7,
		installedRevision: 7,
		connectivity: 'online',
		management: 'managed',
		admission: { possible: true, reasons: [] },
		...overrides,
	};
}

function makeCeiling(overrides: Partial<CuePolicyCeiling> = {}): CuePolicyCeiling {
	return {
		policyRevision: 7,
		maxPreset: 'balanced',
		rules: {},
		maxExternalPermissionMode: 'standard',
		requireSusFactorFailClosed: false,
		...overrides,
	};
}

describe('parseCuePolicyCeiling', () => {
	it('parses a valid closed-schema ceiling and returns a fresh deep copy', () => {
		const input = {
			policyRevision: 12,
			maxPreset: 'balanced',
			rules: {
				'cue.guard.max-concurrent': {
					minTier: 2,
					maxValue: 4,
					maxWaiverDurationMs: 3_600_000,
				},
				'cue.critical.unattended-full-access': {
					forbidWaiver: true,
				},
			},
			maxExternalPermissionMode: 'standard',
			requireSusFactorFailClosed: true,
		};
		const parsed = parseCuePolicyCeiling(input);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		expect(parsed.ceiling).toEqual(input);

		// Mutating original input does not mutate parsed ceiling.
		input.rules['cue.guard.max-concurrent'].maxValue = 999;
		expect(parsed.ceiling.rules['cue.guard.max-concurrent'].maxValue).toBe(4);
	});

	it('rejects unknown keys, invalid preset, invalid policy IDs, and Tier 0 weakening', () => {
		expect(parseCuePolicyCeiling(null).ok).toBe(false);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), extra: true }).ok).toBe(false);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), policyRevision: -1 }).ok).toBe(false);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), policyRevision: 1.5 }).ok).toBe(false);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), maxPreset: 'custom' }).ok).toBe(false);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), maxExternalPermissionMode: 'yolo' }).ok).toBe(
			false
		);
		expect(parseCuePolicyCeiling({ ...makeCeiling(), requireSusFactorFailClosed: 'yes' }).ok).toBe(
			false
		);

		const unknownRule = parseCuePolicyCeiling({
			...makeCeiling(),
			rules: { 'cue.risk.not-real': { forbidWaiver: true } },
		});
		expect(unknownRule.ok).toBe(false);

		const invertedBounds = parseCuePolicyCeiling({
			...makeCeiling(),
			rules: { 'cue.guard.max-concurrent': { minValue: 8, maxValue: 4 } },
		});
		expect(invertedBounds.ok).toBe(false);

		const weakenTier0 = parseCuePolicyCeiling({
			...makeCeiling(),
			rules: { 'cue.floor.shell-arg-safety': { forbidWaiver: false } },
		});
		expect(weakenTier0.ok).toBe(false);
	});
});

describe('parseOptionalCueCeilingFromProjection (backward compatibility)', () => {
	it('defaults enrolled hosts to DEFAULT_MANAGED_STRICT_CEILING when raw.ceilings.cue is omitted', () => {
		const rawCeilings = {
			browser: { policyRevision: 9 },
			shell: { policyRevision: 9 },
		};
		const parsed = parseOptionalCueCeilingFromProjection(rawCeilings, 9);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;

		expect(parsed.defaulted).toBe(true);
		expect(parsed.ceiling).toEqual({
			...DEFAULT_MANAGED_STRICT_CEILING,
			policyRevision: 9,
			rules: {},
		});
	});

	it('accepts a valid raw.ceilings.cue matching expectedPolicyRevision and rejects mismatch', () => {
		const valid = parseOptionalCueCeilingFromProjection(
			{ cue: makeCeiling({ policyRevision: 11, maxPreset: 'power-user' }) },
			11
		);
		expect(valid.ok).toBe(true);
		if (valid.ok) {
			expect(valid.defaulted).toBe(false);
			expect(valid.ceiling.maxPreset).toBe('power-user');
		}

		const mismatched = parseOptionalCueCeilingFromProjection(
			{ cue: makeCeiling({ policyRevision: 10 }) },
			11
		);
		expect(mismatched.ok).toBe(false);
	});
});

describe('isManagedOnlineReady and resolveEffectiveCueCeiling', () => {
	it('evaluates live ManagedPolicyStatus readiness accurately', () => {
		expect(isManagedOnlineReady(null)).toBe(false);
		expect(isManagedOnlineReady(makeStatus())).toBe(true);
		expect(isManagedOnlineReady(makeStatus({ management: 'standalone' }))).toBe(false);
		expect(isManagedOnlineReady(makeStatus({ connectivity: 'offline' }))).toBe(false);
		expect(isManagedOnlineReady(makeStatus({ connectivity: 'detached' }))).toBe(false);
		expect(isManagedOnlineReady(makeStatus({ admission: { possible: false } }))).toBe(false);
	});

	it('resolves standalone, online managed, offline managed, missing ceiling, and revision mismatch', () => {
		const standalone = resolveEffectiveCueCeiling({
			status: makeStatus({ management: 'standalone' }),
			installedCeiling: makeCeiling(),
		});
		expect(standalone.managed).toBe(false);
		expect(standalone.ceiling).toBeNull();
		expect(standalone.failClosedForNewElevatedWaivers).toBe(false);

		const onlineMatch = resolveEffectiveCueCeiling({
			status: makeStatus({ appliedRevision: 7 }),
			installedCeiling: makeCeiling({ policyRevision: 7 }),
		});
		expect(onlineMatch.managed).toBe(true);
		expect(onlineMatch.onlineReady).toBe(true);
		expect(onlineMatch.defaultedToStrict).toBe(false);
		expect(onlineMatch.failClosedForNewElevatedWaivers).toBe(false);

		const offlineManaged = resolveEffectiveCueCeiling({
			status: makeStatus({ appliedRevision: 7, connectivity: 'offline' }),
			installedCeiling: makeCeiling({ policyRevision: 7 }),
		});
		expect(offlineManaged.managed).toBe(true);
		expect(offlineManaged.onlineReady).toBe(false);
		expect(offlineManaged.ceiling?.policyRevision).toBe(7);
		expect(offlineManaged.failClosedForNewElevatedWaivers).toBe(true);
		expect(offlineManaged.reason).toBe('managed-host-not-online-ready');

		const absentCeiling = resolveEffectiveCueCeiling({
			status: makeStatus({ appliedRevision: 5 }),
			installedCeiling: null,
		});
		expect(absentCeiling.defaultedToStrict).toBe(true);
		expect(absentCeiling.ceiling).toEqual(defaultManagedStrictCeiling(5));
		expect(absentCeiling.failClosedForNewElevatedWaivers).toBe(false);

		const revMismatch = resolveEffectiveCueCeiling({
			status: makeStatus({ appliedRevision: 8 }),
			installedCeiling: makeCeiling({ policyRevision: 7 }),
		});
		expect(revMismatch.defaultedToStrict).toBe(true);
		expect(revMismatch.ceiling).toEqual(defaultManagedStrictCeiling(8));
		expect(revMismatch.failClosedForNewElevatedWaivers).toBe(true);
		expect(revMismatch.reason).toBe('policy-revision-mismatch');
	});
});

describe('Monotone ceiling composition (INV-CUE-POL-03)', () => {
	it('never weakens immutable Tier 0 floors even with hostile overrides', () => {
		const floor = getCuePolicyRule('cue.floor.shell-arg-safety')!;
		const hostile = makeCeiling({
			rules: {
				'cue.floor.shell-arg-safety': {
					minTier: 1,
					forbidWaiver: false,
					maxWaiverDurationMs: 86_400_000,
				},
			},
		});
		const composed = composeCuePolicyCeiling(floor, hostile);
		expect(composed.tier).toBe(0);
		expect(composed.overridable).toBe(false);
		expect(composed.allowedScopes).toEqual([]);
		expect(composed.maxDurationMs).toBeNull();
		expect(composed.allowRemoteGrant).toBe(false);
	});

	it('tightens Tier 1 rules monotonically when elevated to Tier 2 or Tier 3', () => {
		const maxConcurrent = getCuePolicyRule('cue.guard.max-concurrent')!;

		// Elevate Tier 1 -> Tier 2: strips global scope and disables remote grant, caps maxValue at 4
		const tier2Ceiling = makeCeiling({
			rules: {
				'cue.guard.max-concurrent': {
					minTier: 2,
					maxValue: 4,
					minValue: 2,
					maxWaiverDurationMs: 3_600_000,
				},
			},
		});
		const asTier2 = composeCuePolicyCeiling(maxConcurrent, tier2Ceiling);
		expect(asTier2.tier).toBe(2);
		expect(asTier2.allowRemoteGrant).toBe(false);
		expect(asTier2.allowedScopes).not.toContain('global');
		expect(asTier2.bounds?.maxAllowed).toBe(4);
		expect(asTier2.bounds?.minAllowed).toBe(2);
		expect(asTier2.maxDurationMs).toBe(3_600_000);
		expect(asTier2.enterpriseLocked).toBe(true);

		// Elevate Tier 1 -> Tier 3: narrows scopes to once/duration, forces confirm + reason >= 8, caps TTL <= 24h
		const tier3Ceiling = makeCeiling({
			rules: {
				'cue.guard.max-concurrent': {
					minTier: 3,
				},
			},
		});
		const asTier3 = composeCuePolicyCeiling(maxConcurrent, tier3Ceiling);
		expect(asTier3.tier).toBe(3);
		expect(asTier3.allowedScopes).toEqual(['once', 'duration']);
		expect(asTier3.maxDurationMs).toBe(CUE_TIER3_MAX_DURATION_MS);
		expect(asTier3.requireConfirmPhrase).toBe(true);
		expect(asTier3.requireReason).toBe(true);
		expect(asTier3.minReasonLength).toBe(CUE_TIER3_MIN_REASON_LENGTH);
		expect(asTier3.allowRemoteGrant).toBe(false);
	});

	it('never widens bounds or TTL and fails closed when forbidWaiver or contradictory range is set', () => {
		const maxConcurrent = getCuePolicyRule('cue.guard.max-concurrent')!;
		const attemptWiden = makeCeiling({
			rules: {
				'cue.guard.max-concurrent': {
					minTier: 0,
					maxValue: 999,
					minValue: -5,
					maxWaiverDurationMs: 365 * 24 * 60 * 60 * 1000,
				},
			},
		});
		const widened = composeCuePolicyCeiling(maxConcurrent, attemptWiden);
		expect(widened.tier).toBe(1);
		expect(widened.bounds?.maxAllowed).toBe(16);
		expect(widened.bounds?.minAllowed).toBe(1);
		expect(widened.maxDurationMs).toBe(maxConcurrent.maxDurationMs);
		expect(widened.enterpriseLocked).toBe(false);

		const forbidden = composeCuePolicyCeiling(
			maxConcurrent,
			makeCeiling({ rules: { 'cue.guard.max-concurrent': { forbidWaiver: true } } })
		);
		expect(forbidden.overridable).toBe(false);
		expect(forbidden.allowedScopes).toEqual([]);
		expect(forbidden.maxDurationMs).toBeNull();
		expect(forbidden.enterpriseLocked).toBe(true);

		const contradictory = composeCuePolicyCeiling(
			maxConcurrent,
			makeCeiling({ rules: { 'cue.guard.max-concurrent': { minValue: 50 } } })
		);
		expect(contradictory.overridable).toBe(false);
		expect(contradictory.allowedScopes).toEqual([]);
		expect(contradictory.enterpriseLocked).toBe(true);
		expect(contradictory.boundsUnsatisfiable).toBe(true);
		expect(contradictory.bounds?.minAllowed).toBe(50);
		expect(contradictory.bounds?.maxAllowed).toBe(16);

		// Contradictory minValue: 8 > maxValue: 4 MUST NOT collapse to [4, 4] and admit 4.
		const contradictoryPair = composeCuePolicyCeiling(
			maxConcurrent,
			makeCeiling({ rules: { 'cue.guard.max-concurrent': { minValue: 8, maxValue: 4 } } })
		);
		expect(contradictoryPair.overridable).toBe(false);
		expect(contradictoryPair.boundsUnsatisfiable).toBe(true);
		expect(contradictoryPair.bounds?.minAllowed).toBe(8);
		expect(contradictoryPair.bounds?.maxAllowed).toBe(4);
	});

	it('puts a managed TTL on a full-access approval, and forbids it when maxWaiverDurationMs is 0', () => {
		const fullAccess = getCuePolicyRule('cue.critical.unattended-full-access')!;
		expect(getMaxDurationForScope(fullAccess, 'subscription')).toBeNull();
		const capped = composeCuePolicyCeiling(
			fullAccess,
			makeCeiling({
				rules: { 'cue.critical.unattended-full-access': { maxWaiverDurationMs: 3_600_000 } },
			})
		);
		expect(capped.maxDurationMs).toBe(3_600_000);
		expect(capped.scopeMaxDurationMs?.subscription).toBe(3_600_000);

		const zeroDuration = composeCuePolicyCeiling(
			fullAccess,
			makeCeiling({
				rules: { 'cue.critical.unattended-full-access': { maxWaiverDurationMs: 0 } },
			})
		);
		expect(zeroDuration.allowedScopes).toEqual(['once']);
		expect(zeroDuration.maxDurationMs).toBeNull();
	});

	it('merges two ceilings and clamps presets, permission modes, and SusFactor fail mode monotonically', () => {
		const base = makeCeiling({
			policyRevision: 4,
			maxPreset: 'power-user',
			maxExternalPermissionMode: 'full',
			requireSusFactorFailClosed: false,
			rules: {
				'cue.guard.max-concurrent': { maxValue: 8, minTier: 1 },
			},
		});
		const overlay = makeCeiling({
			policyRevision: 6,
			maxPreset: 'balanced',
			maxExternalPermissionMode: 'readonly',
			requireSusFactorFailClosed: true,
			rules: {
				'cue.guard.max-concurrent': { maxValue: 4, minTier: 2, maxWaiverDurationMs: 60_000 },
			},
		});
		const merged = mergeCuePolicyCeilings(base, overlay);
		expect(merged.policyRevision).toBe(6);
		expect(merged.maxPreset).toBe('balanced');
		expect(merged.maxExternalPermissionMode).toBe('readonly');
		expect(merged.requireSusFactorFailClosed).toBe(true);
		expect(merged.rules['cue.guard.max-concurrent']).toEqual({
			minTier: 2,
			maxValue: 4,
			maxWaiverDurationMs: 60_000,
		});

		expect(clampPresetToCeiling('power-user', merged)).toEqual({
			effectivePreset: 'balanced',
			clamped: true,
			maxConcretePreset: 'balanced',
		});
		expect(clampPresetToCeiling('strict', merged)).toEqual({
			effectivePreset: 'strict',
			clamped: false,
			maxConcretePreset: 'balanced',
		});
		expect(clampPresetToCeiling('custom', merged)).toEqual({
			effectivePreset: 'custom',
			clamped: false,
			maxConcretePreset: 'balanced',
		});

		expect(clampPermissionModeToCeiling('full', merged)).toEqual({
			effectiveMode: 'readonly',
			clamped: true,
		});
		expect(clampPermissionModeToCeiling('readonly', merged)).toEqual({
			effectiveMode: 'readonly',
			clamped: false,
		});

		expect(effectiveSusFactorFailMode('open', merged)).toBe('closed');
		expect(effectiveSusFactorFailMode('escalate', base)).toBe('escalate');
	});
});

describe('Installed managed Cue enterprise policy provider', () => {
	afterEach(() => {
		setInstalledCueEnterprisePolicyProvider(null);
	});

	it('returns unmanaged by default and resolves the installed provider when registered', () => {
		expect(getInstalledCueEnterprisePolicyProvider()).toBeNull();
		expect(readInstalledCueEnterpriseCeiling().managed).toBe(false);
		expect(readInstalledCueEnterpriseCeiling().ceiling).toBeNull();

		const installed = makeCeiling({ policyRevision: 14, maxPreset: 'strict' });
		setInstalledCueEnterprisePolicyProvider({
			getStatus: () => makeStatus({ appliedRevision: 14 }),
			getInstalledCeiling: () => installed,
		});

		const resolved = readInstalledCueEnterpriseCeiling();
		expect(resolved.managed).toBe(true);
		expect(resolved.policyRevision).toBe(14);
		expect(resolved.ceiling?.maxPreset).toBe('strict');
	});
});
