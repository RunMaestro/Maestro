/**
 * Pianola policy engine - PURE functions.
 *
 * Given a classification and the user's rules, decide the action. Safety-first,
 * in this exact precedence:
 *   1. kind 'none'                  -> ignore
 *   2. risk 'high'                  -> ALWAYS escalate (no rule can suppress it)
 *   3. matched auto_answer rule     -> auto-answer, but ONLY when Auto Drive does
 *                                      not answer for the agent, confidence is
 *                                      not 'low' and the rule narrows its scope
 *                                      and carries answer text; else escalate
 *   4. matched escalate/ignore rule -> as the rule says
 *   5. no matching rule             -> escalate (we never auto-answer without an explicit rule)
 *
 * The high-risk guard runs before rule actions so an `ignore` rule can never
 * silence a high-risk prompt. No I/O, no Electron, no app state.
 *
 * Trust boundary: the rules file and the Settings consent toggle are
 * LOCAL-TRUST inputs - Pianola trusts whoever can write them to the same degree
 * as the user's own shell. Transcript content is NOT trusted: it may echo
 * attacker- or tool-authored text, which is why risk is rated over the full
 * message and a high-risk read always escalates.
 */

import type { PianolaClassification, PianolaDecision, PianolaRule } from './types';
import { riskAtMost } from './pianola-risk';
import { isWindows } from '../platformDetection';

/** Context needed to scope-filter rules to the current tab/project. */
export interface PianolaPolicyContext {
	projectPath?: string;
	tabId?: string;
	agentId?: string;
	groupId?: string | null;
	/** Auto Drive answers this agent's finished turns, so Pianola must not reply to them. */
	autoDrive?: boolean;
}

/** Why Pianola watched an ask and sent nothing. */
export const AUTO_DRIVE_ANSWERS_REASON =
	'Auto Drive answers for this agent; Pianola does not reply';

/**
 * Whether Auto Drive, not Pianola, answers an ask of this agent. One agent has one
 * answerer, or a question gets two replies. A native question is the exception: it
 * is asked while the turn still runs, and Auto Drive reads only finished turns.
 */
export function autoDriveOwnsAsk(
	owner: { autoDrive?: boolean } | undefined,
	nativeQuestion?: unknown
): boolean {
	return owner?.autoDrive === true && !nativeQuestion;
}

/**
 * Normalize a scope identifier for comparison: trim, unify path separators, and
 * drop a trailing slash. Case is folded ONLY on Windows, whose filesystem is
 * case-insensitive; on Linux (and case-sensitive macOS volumes) /repo/App and
 * /repo/app are DIFFERENT projects, so lowercasing here would let a rule scoped
 * to one fire in the other - a scope bleed across distinct projects. Tab ids
 * (uuids) are case-stable either way.
 */
function normalizeScopeId(value: string | undefined): string {
	if (!value) return '';
	const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
	return isWindows() ? normalized.toLowerCase() : normalized;
}

/** True if a rule's scope applies in the given context. */
export function ruleAppliesToScope(rule: PianolaRule, ctx: PianolaPolicyContext): boolean {
	if (rule.match.groupId !== undefined && rule.match.groupId !== ctx.groupId) return false;
	switch (rule.scope) {
		case 'global':
			return true;
		case 'project':
			return !!rule.scopeId && normalizeScopeId(rule.scopeId) === normalizeScopeId(ctx.projectPath);
		case 'agent':
			return !!rule.scopeId && rule.scopeId === ctx.agentId;
		case 'group':
			return !!rule.scopeId && rule.scopeId === ctx.groupId;
		case 'tab':
			return !!rule.scopeId && normalizeScopeId(rule.scopeId) === normalizeScopeId(ctx.tabId);
		default:
			return false;
	}
}

/**
 * True if a match block constrains what it matches (vs matching everything).
 * Exported on its own so the desktop rule editor can apply the exact same
 * safety check the policy uses, without first constructing a full rule.
 */
export function matchHasNarrowingPredicate(match: PianolaRule['match']): boolean {
	return (
		!!match.exactQuestion ||
		!!match.maxRisk ||
		(!!match.kinds && match.kinds.length > 0) ||
		(!!match.topicIncludes && match.topicIncludes.length > 0)
	);
}

/** True if a rule constrains what it matches (vs matching everything). */
export function hasNarrowingPredicate(rule: PianolaRule): boolean {
	return matchHasNarrowingPredicate(rule.match);
}

/** True if a rule's match conditions are satisfied by the classification. */
export function ruleMatchesClassification(
	rule: PianolaRule,
	classification: PianolaClassification
): boolean {
	const { match } = rule;
	if (match.exactQuestion !== undefined && classification.questionText !== match.exactQuestion)
		return false;

	if (match.maxRisk && !riskAtMost(classification.risk, match.maxRisk)) {
		return false;
	}

	if (match.kinds && match.kinds.length > 0 && !match.kinds.includes(classification.kind)) {
		return false;
	}

	if (match.topicIncludes && match.topicIncludes.length > 0) {
		const topic = classification.topic.toLowerCase();
		const anyHit = match.topicIncludes.some((needle) => topic.includes(needle.toLowerCase()));
		if (!anyHit) return false;
	}

	return true;
}

/**
 * Select the highest-precedence enabled rule that applies to scope and matches
 * the classification. Lower `priority` wins; ties break by earlier `createdAt`.
 */
export function selectRule(
	classification: PianolaClassification,
	rules: readonly PianolaRule[],
	ctx: PianolaPolicyContext = {}
): PianolaRule | null {
	const candidates = rules
		.filter((r) => r.enabled)
		.filter((r) => ruleAppliesToScope(r, ctx))
		.filter((r) => ruleMatchesClassification(r, classification))
		.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
	return candidates[0] ?? null;
}

/** Decide what Pianola should do about a classified prompt. */
export function decide(
	classification: PianolaClassification,
	rules: readonly PianolaRule[],
	ctx: PianolaPolicyContext = {}
): PianolaDecision {
	if (classification.kind === 'none') {
		return { action: 'ignore', matchedRuleId: null, reason: 'nothing actionable' };
	}

	const rule = selectRule(classification, rules, ctx);

	// High risk always escalates, before any rule action is applied. An ignore or
	// auto_answer rule must never be able to suppress a high-risk prompt.
	if (classification.risk === 'high') {
		return {
			action: 'escalate',
			matchedRuleId: rule?.id ?? null,
			reason: 'high-risk prompt always escalates',
		};
	}

	if (!rule) {
		return {
			action: 'escalate',
			matchedRuleId: null,
			reason: 'no matching rule; escalating by default',
		};
	}

	if (rule.action === 'ignore') {
		return { action: 'ignore', matchedRuleId: rule.id, reason: 'rule says ignore' };
	}

	if (rule.action === 'escalate') {
		return { action: 'escalate', matchedRuleId: rule.id, reason: 'rule says escalate' };
	}

	// rule.action === 'auto_answer'
	if (ctx.autoDrive) {
		return { action: 'escalate', matchedRuleId: rule.id, reason: AUTO_DRIVE_ANSWERS_REASON };
	}
	// A low-confidence read (e.g. a stray trailing '?') is too weak to act on
	// automatically: escalate to the user rather than auto-answering on a guess.
	if (classification.confidence === 'low') {
		return {
			action: 'escalate',
			matchedRuleId: rule.id,
			reason: 'low-confidence classification; escalating instead of auto-answering',
		};
	}
	if (!hasNarrowingPredicate(rule)) {
		return {
			action: 'escalate',
			matchedRuleId: rule.id,
			reason: 'auto-answer rule has no narrowing predicate; too broad to auto-answer',
		};
	}

	if (!rule.answer || rule.answer.trim().length === 0) {
		return {
			action: 'escalate',
			matchedRuleId: rule.id,
			reason: 'auto-answer rule matched but has no answer text; escalating',
		};
	}

	return {
		action: 'auto_answer',
		answer: rule.answer,
		matchedRuleId: rule.id,
		reason: 'matched auto-answer rule',
	};
}

/** Conservative semantic mapping. Unknown wording/commands require human judgment.
 * Conditions retain the entire question byte-for-byte; no synonym inference.
 */
export function learnableDecisionAction(question: string): string | null {
	const match =
		/^(?:May I|Can I|Should I) run `(git status|git diff --stat|git log -5 --oneline)`\?$/.exec(
			question
		);
	return match ? `inspect:${match[1]}` : null;
}
