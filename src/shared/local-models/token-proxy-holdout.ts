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

import { formatCost, formatCount, formatCountNoun } from '../formatters';
import { calculateWithPricing, resolveModelPricing, TOKENS_PER_MILLION } from '../modelPricing';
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

/** The provider's counts over the requests of one conversation that one model answered. */
export interface ProxyHoldoutUsage {
	/** The model that answered, or null for requests recorded without one. */
	model: string | null;
	requests: number;
	/** Uncached input, for every provider: cached tokens are only in `cacheReadTokens`. */
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** The part of `cacheWriteTokens` with a 1-hour life. */
	cacheWrite1hTokens: number;
	outputTokens: number;
}

/** One conversation, from its first request with something to shorten: one usage per model. */
export interface ProxyHoldoutConversation {
	arm: ProxyHoldoutArm;
	usage: ProxyHoldoutUsage[];
}

/** One arm, summed. Means are null when the arm has no conversation to compare. */
export interface ProxyHoldoutArmTotals {
	/** Conversations assigned to the arm, with or without something to shorten. */
	enrolled: number;
	/** Of those, the ones compared: something in them was, or would have been, shortened. */
	conversations: number;
	requests: number;
	/** Of those, the ones recorded without a model, priced by fixed ratios. */
	unpricedRequests: number;
	/** Mean cost of a conversation in USD, at list price. The figure the verdict reads. */
	meanCostUsd: number | null;
	/** Mean cost of a request in USD. Said beside the verdict; it never decides it. */
	costPerRequestUsd: number | null;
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
 * The ratios for a request recorded without a model (before stats migration v30),
 * the same for both arms. Anthropic: a cache read is 0.1x and a one-hour cache
 * write, the kind Claude Code makes, 2x. OpenAI does not charge for a cache write.
 * They are wrong for a model with other ratios (Opus 5.6 reads its cache at 0.05x),
 * so a request that names its model never uses them, and the report counts the
 * ones that do.
 */
const ANTHROPIC_WEIGHTS: CostWeights = { cacheRead: 0.1, cacheWrite: 2, output: 5 };
const OPENAI_WEIGHTS: CostWeights = { cacheRead: 0.1, cacheWrite: 0, output: 6 };

/**
 * What some requests of one model cost in USD, at that model's list price. Without
 * a model it is the fixed ratios times the input price of an unknown model, so that
 * it can be added to the rest.
 */
export function holdoutUsageCost(route: string, usage: ProxyHoldoutUsage): number {
	const pricing = resolveModelPricing(usage.model);
	if (usage.model === null) {
		const weights = route === 'anthropic' ? ANTHROPIC_WEIGHTS : OPENAI_WEIGHTS;
		const inputEquivalents =
			usage.inputTokens +
			usage.cacheReadTokens * weights.cacheRead +
			usage.cacheWriteTokens * weights.cacheWrite +
			usage.outputTokens * weights.output;
		return (inputEquivalents / TOKENS_PER_MILLION) * pricing.INPUT_PER_MILLION;
	}
	return calculateWithPricing(
		{
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadTokens: usage.cacheReadTokens,
			cacheCreationTokens: usage.cacheWriteTokens,
			cacheCreation1hTokens: usage.cacheWrite1hTokens,
		},
		// The proxy already took OpenAI's cached tokens out of the input. Left on, the
		// flag would take them out a second time.
		{ ...pricing, CACHE_READ_SUBSET_OF_INPUT: false }
	);
}

interface ArmSample {
	totals: ProxyHoldoutArmTotals;
	mean: number;
	/** Squared standard error of the mean, as a fraction of the mean squared. */
	relativeError: number;
}

function sampleArm(route: string, arm: ProxyHoldoutConversation[], enrolled: number): ArmSample {
	const costs = arm.map(({ usage }) =>
		usage.reduce((sum, part) => sum + holdoutUsageCost(route, part), 0)
	);
	const usages = arm.flatMap(({ usage }) => usage);
	const countRequests = (parts: ProxyHoldoutUsage[]): number =>
		parts.reduce((sum, part) => sum + part.requests, 0);
	const requests = countRequests(usages);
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
			unpricedRequests: countRequests(usages.filter(({ model }) => model === null)),
			meanCostUsd: count > 0 ? mean : null,
			costPerRequestUsd: requests > 0 ? total / requests : null,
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
	'Compares conversations that had something to shorten, by what the provider counted, at the list price of the model that answered. The range is 99%. It says nothing about the quality of the answers.';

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
		totals.meanCostUsd === null ||
		totals.costPerRequestUsd === null ||
		totals.requestsPerConversation === null
	) {
		return head;
	}
	return `${head}, ${formatCost(totals.meanCostUsd)} each at list price (${totals.requestsPerConversation.toFixed(1)} requests at ${formatCost(totals.costPerRequestUsd)})`;
}

/** How many of the compared requests name no model, or null when all of them do. */
function describeUnpricedRequests({ arms }: ProxyHoldoutResult): string | null {
	const unpriced = arms.compressed.unpricedRequests + arms['held-out'].unpricedRequests;
	if (!(unpriced > 0)) return null;
	const requests = arms.compressed.requests + arms['held-out'].requests;
	return `${formatCount(unpriced)} of ${formatCountNoun(requests, 'compared request')}, recorded without a model and priced by fixed ratios`;
}

/**
 * One result as the lines of the token proxy report: the answer, each arm, and the
 * requests that no model prices when there are any.
 */
export function describeHoldoutResult(
	result: ProxyHoldoutResult
): Array<{ label: string; text: string }> {
	const unpriced = describeUnpricedRequests(result);
	return [
		{ label: 'Result', text: describeHoldoutVerdict(result) },
		{ label: 'Shortened', text: describeHoldoutArm(result.arms.compressed) },
		{ label: 'Held out', text: describeHoldoutArm(result.arms['held-out']) },
		...(unpriced ? [{ label: 'No model', text: unpriced }] : []),
	];
}
