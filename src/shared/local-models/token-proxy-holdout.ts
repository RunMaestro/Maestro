/**
 * The Maestro token proxy's holdout test: does shortening tool results lower
 * what the provider counts?
 *
 * The proxy's own figures cannot answer that. "Tokens saved" is an estimate of
 * text removed; it does not see a prompt cache that had to be rewritten, or the
 * extra requests of an agent that went back for what it was not given. So while
 * the test is on, half of the new conversations are held out: they go to the
 * provider as the agent sent them, and what the provider counted for the two
 * halves is compared.
 *
 * Rules that make the comparison fair:
 *
 * - **A conversation is one unit, and keeps its arm.** Changing arm midway would
 *   rewrite the provider's prompt cache, which is the cost being measured. The arm
 *   comes from a hash of the conversation's id, so nothing about the work picks it.
 * - **Only conversations that open while the test is on join it.** One already
 *   under way has a cached history in one form or the other.
 * - **Both arms run the compressor.** The held-out arm throws the result away, so
 *   the time a request is held is the same in both, and Maestro knows which
 *   held-out conversations it WOULD have shortened. Only those are compared, from
 *   the first request with something to shorten: up to there the arms are
 *   identical, and a conversation with nothing to shorten can only add noise.
 * - **The verdict is the cost of a conversation, not of a request.** Shortening
 *   that makes the agent ask again lowers the cost of a request and raises the
 *   cost of the work.
 *
 * This module is the arithmetic and the words. The proxy assigns the arms
 * (`src/main/local-models/proxy/holdout.ts`) and the stats database sums them
 * (`src/main/stats/proxy-holdout.ts`).
 */

import { formatCount, formatCountNoun, formatTokensCompact } from '../formatters';
import type { ProxyEffectiveMode } from '../stats-types';

/** The setting that turns the test on (`settings set tokenProxyHoldout true`). */
export const TOKEN_PROXY_HOLDOUT_SETTING_KEY = 'tokenProxyHoldout';

/** What happens to a conversation in the test. `held-out` goes out whole. */
export const PROXY_HOLDOUT_ARMS = ['compressed', 'held-out'] as const;
export type ProxyHoldoutArm = (typeof PROXY_HOLDOUT_ARMS)[number];

export function asProxyHoldoutArm(value: unknown): ProxyHoldoutArm | null {
	return (PROXY_HOLDOUT_ARMS as readonly unknown[]).includes(value)
		? (value as ProxyHoldoutArm)
		: null;
}

/** The provider's counts of one conversation, from its first request with something to shorten. */
export interface ProxyHoldoutConversation {
	arm: ProxyHoldoutArm;
	requests: number;
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
}

/** One arm, summed. Means are null when the arm has no conversation to compare. */
export interface ProxyHoldoutArmTotals {
	/** Conversations assigned to the arm, with or without something to shorten. */
	enrolled: number;
	/** Of those, the ones compared: something in them was, or would have been, shortened. */
	conversations: number;
	requests: number;
	/** Mean cost of a conversation, in input-token equivalents. The figure the verdict reads. */
	meanCost: number | null;
	/** Mean cost of a request. Said beside the verdict; it never decides it. */
	costPerRequest: number | null;
	requestsPerConversation: number | null;
}

/**
 * - `collecting`: an arm has fewer than {@link PROXY_HOLDOUT_MIN_CONVERSATIONS}.
 * - `cheaper` / `dearer`: the whole range is on one side of zero.
 * - `no-clear-difference`: the range includes zero.
 */
export type ProxyHoldoutVerdict = 'collecting' | 'cheaper' | 'dearer' | 'no-clear-difference';

/** The change in cost that shortening made, as fractions of the held-out cost (-0.05 is 5% less). */
export interface ProxyHoldoutChange {
	estimate: number;
	low: number;
	high: number;
}

/**
 * The test for one provider route and one compress mode. Neither is ever summed
 * with another: the modes treat the prompt cache differently, and the routes
 * price it differently.
 */
export interface ProxyHoldoutResult {
	route: string;
	mode: ProxyEffectiveMode;
	arms: Record<ProxyHoldoutArm, ProxyHoldoutArmTotals>;
	verdict: ProxyHoldoutVerdict;
	/** Null while `collecting`: a range drawn from a few conversations reads as a result. */
	change: ProxyHoldoutChange | null;
}

/**
 * The fewest compared conversations per arm before a change is shown. The cost of
 * a conversation is very uneven (a few long ones carry most of it), so the range
 * below is not to be trusted on a small sample.
 */
export const PROXY_HOLDOUT_MIN_CONVERSATIONS = 200;

/**
 * Two-sided 99%, not the usual 95%: the report is looked at again and again while
 * it fills, and each look is another chance for noise to pass for a result.
 */
const Z_99 = 2.576;

/** The price of each class of tokens, as a multiple of uncached input. */
interface CostWeights {
	cacheRead: number;
	cacheWrite: number;
	output: number;
}

/**
 * List-price ratios, the same for both arms. Anthropic: a cache read is 0.1x and
 * a one-hour cache write, the kind Claude Code makes, 2x. OpenAI does not charge
 * for a cache write. They turn four counts into one figure to compare. They are
 * not a bill: a subscription has none, and models differ a little.
 */
const ANTHROPIC_WEIGHTS: CostWeights = { cacheRead: 0.1, cacheWrite: 2, output: 5 };
const OPENAI_WEIGHTS: CostWeights = { cacheRead: 0.1, cacheWrite: 0, output: 6 };

/** What one conversation cost, in input-token equivalents. */
export function holdoutConversationCost(
	route: string,
	conversation: Omit<ProxyHoldoutConversation, 'arm' | 'requests'>
): number {
	const weights = route === 'anthropic' ? ANTHROPIC_WEIGHTS : OPENAI_WEIGHTS;
	return (
		conversation.inputTokens +
		conversation.cacheReadTokens * weights.cacheRead +
		conversation.cacheWriteTokens * weights.cacheWrite +
		conversation.outputTokens * weights.output
	);
}

interface ArmSample {
	totals: ProxyHoldoutArmTotals;
	mean: number;
	/** Squared standard error of the mean, as a fraction of the mean squared. */
	relativeError: number;
}

function sampleArm(route: string, arm: ProxyHoldoutConversation[], enrolled: number): ArmSample {
	const costs = arm.map((conversation) => holdoutConversationCost(route, conversation));
	const requests = arm.reduce((sum, conversation) => sum + conversation.requests, 0);
	const total = costs.reduce((sum, cost) => sum + cost, 0);
	const count = arm.length;
	const mean = count > 0 ? total / count : 0;
	const variance =
		count > 1 ? costs.reduce((sum, cost) => sum + (cost - mean) ** 2, 0) / (count - 1) : 0;
	return {
		totals: {
			enrolled,
			conversations: count,
			requests,
			meanCost: count > 0 ? mean : null,
			costPerRequest: requests > 0 ? total / requests : null,
			requestsPerConversation: count > 0 ? requests / count : null,
		},
		mean,
		relativeError: mean > 0 ? variance / count / mean ** 2 : 0,
	};
}

/**
 * Compare the arms of one route and mode. The range is the one of a ratio of two
 * independent means (the delta method on its logarithm), so it needs no resampling
 * and the same rows always give the same answer.
 */
export function compareProxyHoldout(input: {
	route: string;
	mode: ProxyEffectiveMode;
	enrolled: Record<ProxyHoldoutArm, number>;
	conversations: ProxyHoldoutConversation[];
}): ProxyHoldoutResult {
	const { route, mode, enrolled, conversations } = input;
	const sample = (arm: ProxyHoldoutArm): ArmSample =>
		sampleArm(
			route,
			conversations.filter((conversation) => conversation.arm === arm),
			enrolled[arm]
		);
	const compressed = sample('compressed');
	const heldOut = sample('held-out');
	const base = { route, mode, arms: { compressed: compressed.totals, 'held-out': heldOut.totals } };

	const smallest = Math.min(compressed.totals.conversations, heldOut.totals.conversations);
	if (smallest < PROXY_HOLDOUT_MIN_CONVERSATIONS || !(compressed.mean > 0) || !(heldOut.mean > 0)) {
		return { ...base, verdict: 'collecting', change: null };
	}
	const logRatio = Math.log(compressed.mean / heldOut.mean);
	const margin = Z_99 * Math.sqrt(compressed.relativeError + heldOut.relativeError);
	const change: ProxyHoldoutChange = {
		estimate: Math.expm1(logRatio),
		low: Math.expm1(logRatio - margin),
		high: Math.expm1(logRatio + margin),
	};
	const verdict = change.high < 0 ? 'cheaper' : change.low > 0 ? 'dearer' : 'no-clear-difference';
	return { ...base, verdict, change };
}

// ---------------------------------------------------------------------------
// The words. Settings and `maestro-cli models proxy status` both say these.
// ---------------------------------------------------------------------------

export const TOKEN_PROXY_HOLDOUT_TITLE = 'Holdout test';

export const TOKEN_PROXY_HOLDOUT_DESCRIPTION =
	'Finds out whether shortening pays. Half of new conversations go to the provider unshortened, and Maestro compares what the provider counted for each half.';

/** Said under a result. The rest of the method is in the docs. */
export const TOKEN_PROXY_HOLDOUT_NOTE =
	'Compares conversations that had something to shorten, by what the provider counted, weighted by list-price ratios. The range is 99%. It says nothing about the quality of the answers.';

/** Said while the test is on and no conversation has joined. */
export const TOKEN_PROXY_HOLDOUT_WAITING =
	'On. No conversation has joined yet: only ones that start now, on an agent in a compress mode, do.';

/** Why the test, while on, cannot enroll anything. */
export const TOKEN_PROXY_HOLDOUT_NEEDS_STATS =
	'The test needs usage statistics, which are off. No conversation joins it.';

/** `4.2% less`, `0.3% more`. */
function changeWords(fraction: number): string {
	return `${Math.abs(fraction * 100).toFixed(1)}% ${fraction <= 0 ? 'less' : 'more'}`;
}

/** The answer in one sentence, sample size first when there is no answer yet. */
export function describeHoldoutVerdict({ verdict, change, arms }: ProxyHoldoutResult): string {
	if (verdict === 'collecting' || change === null) {
		return `Collecting: ${formatCount(arms.compressed.conversations)} shortened and ${formatCount(arms['held-out'].conversations)} held-out conversations so far, ${formatCount(PROXY_HOLDOUT_MIN_CONVERSATIONS)} of each needed.`;
	}
	const range = `${changeWords(change.low)} to ${changeWords(change.high)}`;
	if (verdict === 'no-clear-difference') {
		return `No clear difference yet: shortened conversations cost ${changeWords(change.estimate)}, but the range is ${range}.`;
	}
	return `Shortening ${verdict === 'cheaper' ? 'pays' : 'costs more than it saves'}: conversations cost ${changeWords(change.estimate)} (range ${range}).`;
}

/** One arm in one line, so the verdict can be checked against its sample. */
export function describeHoldoutArm(totals: ProxyHoldoutArmTotals): string {
	const head = `${formatCount(totals.conversations)} of ${formatCountNoun(totals.enrolled, 'conversation')} compared`;
	if (
		totals.meanCost === null ||
		totals.costPerRequest === null ||
		totals.requestsPerConversation === null
	) {
		return head;
	}
	return `${head}, ${formatTokensCompact(Math.round(totals.meanCost))} input-token equivalents each (${totals.requestsPerConversation.toFixed(1)} requests at ${formatTokensCompact(Math.round(totals.costPerRequest))})`;
}

/** One result as the lines of the token proxy report: the answer, then each arm. */
export function describeHoldoutResult(
	result: ProxyHoldoutResult
): Array<{ label: string; text: string }> {
	return [
		{ label: 'Result', text: describeHoldoutVerdict(result) },
		{ label: 'Shortened', text: describeHoldoutArm(result.arms.compressed) },
		{ label: 'Held out', text: describeHoldoutArm(result.arms['held-out']) },
	];
}
