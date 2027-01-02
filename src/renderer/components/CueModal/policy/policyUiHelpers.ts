/**
 * Shared helpers for Cue policy consent modals and escalation drawer.
 *
 * Zero policy rule duplication: scope eligibility, TTL ceilings, CLI commands,
 * and Tier 3 confirmation phrases all come directly from `CuePolicyViolation`
 * (computed by `CuePolicyService`) and `src/shared/cue/policy-registry.ts`.
 */

import type { CuePolicyViolation, CueWaiverScope } from '../../../../shared/cue/policy-contracts';
import {
	cuePolicyPinsAccessOnly,
	getCuePolicyRule,
	getMaxDurationForScope,
} from '../../../../shared/cue/policy-registry';
import { DURATION_MS, humanizeDuration } from '../../../../shared/duration';
import { safeClipboardWrite } from '../../../utils/clipboard';
import { notifyToast } from '../../../stores/notificationStore';

export interface ScopeChoice {
	/** Unique radio/segment key (e.g. 'once', 'duration:3600000', 'subscription'). */
	key: string;
	scope: CueWaiverScope;
	durationMs?: number;
	label: string;
	shortLabel?: string;
	helperNote: string;
}

const DURATION_PRESETS: ReadonlyArray<{ ms: number; label: string; shortLabel: string }> = [
	{ ms: 15 * DURATION_MS.minute, label: '15 min', shortLabel: '15m' },
	{ ms: DURATION_MS.hour, label: '1 hour', shortLabel: '1h' },
	{ ms: DURATION_MS.day, label: '24 hours', shortLabel: '24h' },
	{ ms: DURATION_MS.week, label: '7 days', shortLabel: '7d' },
];

/** The rule's plain title, falling back to its id for a rule this build does not know. */
export function cuePolicyTitle(policyId: string): string {
	return getCuePolicyRule(policyId)?.title ?? policyId;
}

/**
 * Truncate a SHA-256 hex digest for human display (e.g. `a3f9c2d1...`).
 */
export function shortHash(hash: string | undefined): string | null {
	if (!hash) return null;
	const clean = hash.trim();
	if (clean.length <= 10) return clean;
	return `${clean.slice(0, 8)}...`;
}

/**
 * Extract the primary content/config hash carried on a violation for display
 * in the scope auto-invalidation hint.
 */
export function primaryViolationHash(violation: CuePolicyViolation): string | null {
	return (
		shortHash(violation.subscriptionHash) ??
		shortHash(violation.configHash) ??
		shortHash(violation.bundleHash) ??
		shortHash(violation.contentHash)
	);
}

/**
 * Compute the allowed scope choices for one or more violations, strictly
 * adhering to `violation.allowedScopes` and `violation.maxDurationMs`.
 *
 * When multiple violations are batched together, computes the intersection of
 * `allowedScopes` and the tightest `maxDurationMs` ceiling so a single choice
 * is valid for every violation in the batch.
 */
export function buildScopeChoices(violations: readonly CuePolicyViolation[]): ScopeChoice[] {
	if (violations.length === 0) return [];

	const primary = violations[0];
	let scopes: CueWaiverScope[] = [...primary.allowedScopes];
	let maxDurationMs: number | null = primary.maxDurationMs;

	for (let i = 1; i < violations.length; i++) {
		const next = violations[i];
		scopes = scopes.filter((scope) => next.allowedScopes.includes(scope));
		if (next.maxDurationMs !== null) {
			maxDurationMs =
				maxDurationMs === null ? next.maxDurationMs : Math.min(maxDurationMs, next.maxDurationMs);
		}
	}

	// Fallback if a heterogeneous batch has no exact scope intersection:
	// prefer 'once' when available on the primary, otherwise primary's allowedScopes.
	if (scopes.length === 0) {
		scopes = primary.allowedScopes.includes('once') ? ['once'] : [...primary.allowedScopes];
	}

	const isTier3 = violations.some((v) => v.tier === 3);
	const hashTag = primaryViolationHash(primary);
	const hashSuffix = hashTag ? ` (SHA-256 ${hashTag})` : '';
	const choices: ScopeChoice[] = [];

	for (const scope of scopes) {
		if (scope === 'once') {
			choices.push({
				key: 'once',
				scope: 'once',
				label: scopes.length === 1 ? 'Just Once (only scope allowed)' : 'Just Once',
				shortLabel: 'Once',
				helperNote: 'Applies to a single execution only and is consumed immediately.',
			});
		} else if (scope === 'duration') {
			const effectiveMax = maxDurationMs ?? DURATION_MS.day;
			const matchingPresets = DURATION_PRESETS.filter((preset) => preset.ms <= effectiveMax);
			if (matchingPresets.length === 0 && effectiveMax > 0) {
				const formatted = humanizeDuration(effectiveMax, { style: 'short' });
				choices.push({
					key: `duration:${effectiveMax}`,
					scope: 'duration',
					durationMs: effectiveMax,
					label: `${formatted} (max)`,
					shortLabel: formatted,
					helperNote: `Automatically revokes when the ${formatted} TTL expires.`,
				});
			} else {
				for (const preset of matchingPresets) {
					const isMax = isTier3 && preset.ms === effectiveMax;
					choices.push({
						key: `duration:${preset.ms}`,
						scope: 'duration',
						durationMs: preset.ms,
						label: isMax ? `${preset.label} (max)` : preset.label,
						shortLabel: preset.shortLabel,
						helperNote: `Automatically revokes when the ${preset.label} TTL expires.`,
					});
				}
			}
		} else if (scope === 'subscription') {
			const rule = getCuePolicyRule(primary.policyId);
			const subMaxMs = rule ? getMaxDurationForScope(rule, 'subscription') : null;
			if (violations.every((v) => cuePolicyPinsAccessOnly(v.policyId))) {
				choices.push({
					key: 'subscription',
					scope: 'subscription',
					label: 'This Subscription',
					shortLabel: 'Subscription',
					helperNote:
						'Stays on until the trigger or access of this subscription changes. A prompt edit does not end it.',
				});
				continue;
			}
			const tier3Suffix = subMaxMs
				? ` (YAML+prompt hash-pinned, max ${humanizeDuration(subMaxMs, { style: 'short' })})`
				: ' (Hash-pinned)';
			choices.push({
				key: 'subscription',
				scope: 'subscription',
				durationMs: subMaxMs ?? undefined,
				label: `This Subscription${tier3Suffix}`,
				shortLabel: 'Subscription',
				helperNote: subMaxMs
					? `Automatically revokes if cue.yaml or referenced prompts change${hashSuffix} or after ${humanizeDuration(subMaxMs, { style: 'long' })}.`
					: `Automatically revokes if cue.yaml or referenced prompts change${hashSuffix}.`,
			});
		} else if (scope === 'pipeline') {
			choices.push({
				key: 'pipeline',
				scope: 'pipeline',
				label: 'This Pipeline (Hash-pinned)',
				shortLabel: 'Pipeline',
				helperNote: `Automatically revokes if pipeline cue.yaml or referenced prompts change${hashSuffix}.`,
			});
		} else if (scope === 'project') {
			choices.push({
				key: 'project',
				scope: 'project',
				label: 'This Project',
				shortLabel: 'Project',
				helperNote: `Scoped to this project root${hashSuffix}. Revocable anytime from Cue Safety.`,
			});
		} else if (scope === 'global' && !isTier3) {
			choices.push({
				key: 'global',
				scope: 'global',
				label: 'Global',
				shortLabel: 'Global',
				helperNote: 'Applies across Maestro Cue projects. Revocable anytime from Cue Safety.',
			});
		}
	}

	return choices;
}

/**
 * Format a remaining TTL countdown from `expiresAt` relative to `nowMs`.
 */
export function formatRemainingTtl(expiresAt: number | null, nowMs: number): string {
	if (expiresAt === null) return 'No time limit';
	const remaining = expiresAt - nowMs;
	if (remaining <= 0) return 'Expired';
	return humanizeDuration(remaining, {
		style: 'short',
		maxUnits: 2,
		round: 'ceil',
		fallback: '<1s',
	});
}

/**
 * Copy a CLI remediation command to the clipboard and emit a confirmation toast.
 */
export async function copyCliRemediation(cliCommand: string): Promise<boolean> {
	const copied = await safeClipboardWrite(cliCommand);
	if (copied) {
		notifyToast({
			color: 'green',
			title: 'CLI command copied',
			message: 'Paste into your local terminal to apply this policy decision.',
		});
	} else {
		notifyToast({
			color: 'red',
			title: 'Copy failed',
			message: 'Could not write the CLI command to your clipboard.',
		});
	}
	return copied;
}

/**
 * A quarantined event's score as a crisp `NN / 100` readout, from either
 * detector. Null means nothing scored it (the event was held).
 * Scores <= 1.0 are treated as 0..1 probabilities; scores > 1 are treated as 0..100.
 */
export function formatSusFactorScore(score: number | null): string {
	if (score === null) return 'Not scored';
	if (!Number.isFinite(score)) return '0 / 100';
	const normalized = score <= 1 ? Math.round(score * 100) : Math.round(score);
	return `${Math.max(0, Math.min(100, normalized))} / 100`;
}
