import { formatCount, truncateAtWordBoundary } from '../../formatters';
import type { TranslationPlan, TranslationLimitation } from './types';

/**
 * Warnings the user is told about but cannot act on: no answer to a review changes what the
 * translation writes. They stay `severity: 'warning'` so every card, review and CLI listing
 * still shows them, but an explicit conversion (Edit Agent, `update-agent --provider`,
 * `tab translate --apply`) goes ahead without consent to them. A send never asks for consent.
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

/** Warnings an explicit conversion asks consent for. Info is advisory and blocks cannot be accepted. */
export function limitationsNeedingAcceptance(
	limitations: readonly TranslationLimitation[]
): TranslationLimitation[] {
	return limitations.filter(
		(limitation) =>
			limitation.severity === 'warning' && !ADVISORY_LIMITATION_CODES.has(limitation.code)
	);
}

/** One limitation's share of a summary, so a long message cannot crowd out the other codes. */
const LIMITATION_SUMMARY_MAX_CHARS = 200;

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
