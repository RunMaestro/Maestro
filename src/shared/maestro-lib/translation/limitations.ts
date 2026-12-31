import { canonicalJson } from '../../canonicalJson';
import { formatCount, truncateAtWordBoundary } from '../../formatters';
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
	// Rides on every skill. Accepting it changes no write; real gaps and conflicts have their own codes.
	'skill-runtime-bindings',
]);

/** Blocks that say the pair has no converter: no review of the plan can ever clear them. */
const NO_CONVERTER_CODES: ReadonlySet<string> = new Set([
	'unsupported-provider',
	'unsupported-direction',
]);

/** Whether a plan is refused because nothing converts between its two providers. */
export function translationHasNoConverter(plan: Pick<TranslationPlan, 'limitations'>): boolean {
	return plan.limitations.some((limitation) => NO_CONVERTER_CODES.has(limitation.code));
}

/** The blocks of a plan with no converter that say more than that (a version to update, say). */
export function blocksBesideNoConverter(
	plan: Pick<TranslationPlan, 'limitations'>
): TranslationLimitation[] {
	return plan.limitations.filter(
		(limitation) => limitation.severity === 'block' && !NO_CONVERTER_CODES.has(limitation.code)
	);
}

/** Warnings whose consent changes the outcome. Info is advisory and blocks cannot be accepted. */
export function limitationsNeedingAcceptance(
	limitations: readonly TranslationLimitation[]
): TranslationLimitation[] {
	return limitations.filter(
		(limitation) =>
			limitation.severity === 'warning' && !ADVISORY_LIMITATION_CODES.has(limitation.code)
	);
}

/** The most text a hold reason carries. The plan behind the review holds every limitation. */
export const TRANSLATION_HOLD_REASON_MAX_CHARS = 1000;

/** One limitation's share of a hold reason, so a long message cannot crowd out the other codes. */
const LIMITATION_SUMMARY_MAX_CHARS = 200;

/** A hold reason cut to a readable size, whoever built it and whenever it was stored. */
export function boundTranslationHoldReason(reason: string): string {
	return truncateAtWordBoundary(reason, TRANSLATION_HOLD_REASON_MAX_CHARS);
}

/**
 * Limitations as one line per code: its first message, and how many there are when it repeats.
 * A plan can carry one limitation per native record, so never join them into a message whole.
 */
export function summarizeLimitations(limitations: readonly TranslationLimitation[]): string {
	const byCode = new Map<string, { message: string; count: number }>();
	for (const { code, message } of limitations) {
		const group = byCode.get(code);
		if (group) group.count += 1;
		else byCode.set(code, { message, count: 1 });
	}
	return [...byCode]
		.map(
			([code, { message, count }]) =>
				`${code}${count > 1 ? ` (${formatCount(count)})` : ''}: ${truncateAtWordBoundary(message, LIMITATION_SUMMARY_MAX_CHARS)}`
		)
		.join('\n');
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
