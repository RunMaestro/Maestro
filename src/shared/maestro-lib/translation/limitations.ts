import { canonicalJson } from '../../canonicalJson';
import type { ProviderMigrationState, TranslationPlan, TranslationLimitation } from './types';

/**
 * Warnings the user is told about but cannot act on: no answer to a review changes what the
 * translation writes. They stay `severity: 'warning'` so every card, review and CLI listing
 * still shows them, but they never need consent, so they never hold a queued send.
 *
 * The first two ride on nearly every Codex <-> Claude swap and change with every CLI
 * auto-update, so gating on them re-held the first send after each swap and each upgrade.
 * Keyed by code (not by rewriting severity at the source) so a plan saved before this list
 * existed is released too.
 */
export const ADVISORY_LIMITATION_CODES: ReadonlySet<string> = new Set([
	// The installed CLI is newer than the versions we tested; the only alternative is not swapping.
	'untested-version',
	// Native resume of this direction is not yet verified; nothing in the review changes it.
	'unverified-native-resume',
	// Codex account memory is never exported; the remedy is an optional resource pick, not a gate.
	'native-project-memory-unavailable',
	// A linked resource is carried as the same link; its target is untouched and still resolves.
	'linked-resource-target',
	'linked-resource-directory',
	// Distinct project instructions are kept verbatim at their own paths; nothing is merged.
	'instruction-semantics-unverified',
]);

/** Warnings whose consent changes the outcome. Info is advisory and blocks cannot be accepted. */
export function limitationsNeedingAcceptance(
	limitations: readonly TranslationLimitation[]
): TranslationLimitation[] {
	return limitations.filter(
		(limitation) =>
			limitation.severity === 'warning' && !ADVISORY_LIMITATION_CODES.has(limitation.code)
	);
}

/** Consent never carries to a different direction, CLI version or changed warning. */
export function translationWarningsAccepted(
	plan: TranslationPlan,
	state?: ProviderMigrationState
): boolean {
	const accepted = state?.acceptedDirections?.find(
		(entry) =>
			entry.source === plan.source.provider &&
			entry.destination === plan.destination.provider &&
			entry.sourceVersion === plan.source.version &&
			entry.destinationVersion === plan.destination.version
	);
	return limitationsNeedingAcceptance(plan.limitations).every((warning) =>
		accepted?.warnings.includes(canonicalJson(warning))
	);
}
