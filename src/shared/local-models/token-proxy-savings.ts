/**
 * What the Maestro token proxy saved in money, net of the cost it caused.
 *
 * "Tokens saved" is not that figure. A token that was not sent would mostly have
 * been a cache read, the cheapest kind, and shortening text the provider had
 * already cached makes it write the rest of the prompt again. So:
 *
 *   net = value of the tokens not sent - extra cost of the cache rewrites
 *
 * - **Value.** The first request a text is left out of would have written it to
 *   the prompt cache, and each later one would have read it from there. A request
 *   that wrote no cache bills new text as input, so that is its first price.
 * - **Rewrite.** A request that newly shortened text and read less from the cache
 *   than the request before it had made available, while that cache was alive, with
 *   the same model and no compaction. The tokens it did not read cost what new text
 *   costs in place of a cache read. The shortened text itself is among them and is
 *   also valued as new above, so the two entries cancel to the one cache read that
 *   leaving it out of an already cached prompt saves.
 *   A request that read nothing at all is not one: it also lost the system prompt and
 *   the tools, which come before any tool result, so shortening did not do it. Any other
 *   miss at such a request is charged, whatever caused it: the cost errs high.
 * - **Unknown is not zero.** Shortened requests without a conversation or without
 *   the provider's counts cannot show a rewrite. They are counted as not measured,
 *   and neither their value nor a cost of zero enters the net.
 *
 * Tokens not sent are an estimate (characters / 4). Every other count is the
 * provider's. Prices are list prices of the model that answered.
 *
 * This module is the arithmetic. `src/main/stats/proxy-net-savings.ts` reads the rows.
 */

import { holdoutUsageCost, type ProxyHoldoutUsage } from './token-proxy-holdout';

/** One request the provider counted, in a conversation the proxy could name. */
export interface ProxySavingsRequest {
	conversationKey: string;
	route: string;
	/** The model that answered, or null when the row names none. */
	model: string | null;
	startedAt: number;
	/** Uncached input, for every provider. */
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	/** The part of `cacheWriteTokens` with a 1-hour life, or null when unknown. */
	cacheWrite1hTokens: number | null;
	outputTokens: number;
	/** Estimate of the text left out of this request, whenever it was first shortened. */
	tokensNotSent: number;
	/** The part of it in blocks the proxy had never shortened before. */
	tokensInNewBlocks: number;
	/** False for a request before the range, which is only there to precede others. */
	counted: boolean;
}

/** Shortened requests that the net says nothing about. */
export interface ProxyUnmeasuredSavings {
	requests: number;
	/** Estimate of the text left out of them. */
	tokensNotSent: number;
}

export interface ProxyNetSavings {
	/** Value minus rewrite cost, in USD. Negative is a loss; null when no request was measured. */
	netUsd: number | null;
	/** Value of text at the first request it was left out of. */
	firstSendUsd: number;
	/** Value of the same text at every later request. */
	laterReadsUsd: number;
	/** Extra cost of the cache rewrites. A positive number is a cost. */
	rewriteCostUsd: number;
	rewrites: number;
	/** Tokens the provider had cached and did not read, over those rewrites. */
	rewriteTokens: number;
	/** What the measured requests cost, shortened or not: the net plus this is the cost without shortening. */
	spendUsd: number;
	measuredRequests: number;
	/** Of those, the ones that name no model, priced by the holdout test's fixed ratios. */
	unpricedRequests: number;
	notMeasured: ProxyUnmeasuredSavings;
}

const MINUTE_MS = 60_000;

/** The longest a provider keeps a prompt cache, and so how far back a request can matter. */
export const PROXY_MAX_CACHE_LIFETIME_MS = 60 * MINUTE_MS;
const ANTHROPIC_SHORT_CACHE_LIFETIME_MS = 5 * MINUTE_MS;
const OPENAI_CACHE_LIFETIME_MS = 30 * MINUTE_MS;

/** A prompt under this share of the one before it was compacted, not continued. */
const CONTINUED_PROMPT_SHARE = 0.9;

/** OpenAI matches its cache in steps of this size, so a shorter shortfall is rounding. */
const OPENAI_CACHE_STEP_TOKENS = 128;

/** A request that later ones may continue. */
interface Turn {
	request: ProxySavingsRequest;
	promptTokens: number;
	/** What the provider holds in its cache once this request is done. */
	cachedTokens: number;
	/** When that cache was last written or read, which is when its life starts again. */
	lastUsedAt: number;
	lifetimeMs: number;
}

const isAnthropic = (request: ProxySavingsRequest): boolean => request.route === 'anthropic';

function promptTokensOf(request: ProxySavingsRequest): number {
	return request.inputTokens + request.cacheReadTokens + request.cacheWriteTokens;
}

/** Only Anthropic names what it wrote. The others cache the whole prompt and do not say so. */
function cachedTokensOf(request: ProxySavingsRequest): number {
	return isAnthropic(request)
		? request.cacheReadTokens + request.cacheWriteTokens
		: promptTokensOf(request);
}

/** A write the answer did not split counts as a 1-hour one, the kind Claude Code makes. */
function oneHourWriteOf(request: ProxySavingsRequest): number {
	return request.cacheWrite1hTokens ?? request.cacheWriteTokens;
}

function cacheLifetimeOf(request: ProxySavingsRequest): number {
	if (!isAnthropic(request)) return OPENAI_CACHE_LIFETIME_MS;
	return oneHourWriteOf(request) > 0
		? PROXY_MAX_CACHE_LIFETIME_MS
		: ANTHROPIC_SHORT_CACHE_LIFETIME_MS;
}

function isCacheAlive(turn: Turn, at: number): boolean {
	return at - turn.lastUsedAt < turn.lifetimeMs;
}

/** An unnamed model is not evidence of a change. */
function mayBeSameModel(a: string | null, b: string | null): boolean {
	return a === null || b === null || a === b;
}

/**
 * The turns of one conversation. A client gives its subagents the conversation's own
 * id, so the request before this one in time is often another thread's, and comparing
 * with it would both invent rewrites and hide real ones.
 */
class ConversationTurns {
	/** The latest turn for each size of cache. */
	private readonly byCachedTokens = new Map<number, Turn>();
	/** Turns nothing has continued yet. */
	private readonly open = new Set<Turn>();

	/**
	 * Place a request in the conversation. Returns the turn it continues, or null for a
	 * new thread, a compaction or another model.
	 */
	follow(request: ProxySavingsRequest): Turn | null {
		const previous = this.exactMatch(request) ?? this.closestMatch(request);
		if (isAnthropic(request) && request.cacheWriteTokens === 0) {
			// A side request: it renews the cache it read and leaves nothing to continue.
			return previous && this.renew(previous, request.startedAt);
		}
		if (previous) this.open.delete(previous);
		const turn: Turn = {
			request,
			promptTokens: promptTokensOf(request),
			cachedTokens: cachedTokensOf(request),
			lastUsedAt: request.startedAt,
			lifetimeMs: cacheLifetimeOf(request),
		};
		this.byCachedTokens.set(turn.cachedTokens, turn);
		this.open.add(turn);
		return previous;
	}

	/** Renew a turn's cache, if it still lived. Returns the turn as it was before. */
	private renew(turn: Turn, at: number): Turn {
		const before = { ...turn };
		if (isCacheAlive(turn, at)) turn.lastUsedAt = at;
		return before;
	}

	/** An intact cache is read to the token, which names the thread. */
	private exactMatch(request: ProxySavingsRequest): Turn | null {
		if (request.cacheReadTokens === 0) return null;
		const turn = this.byCachedTokens.get(request.cacheReadTokens);
		return turn && mayBeSameModel(turn.request.model, request.model) ? turn : null;
	}

	/**
	 * Otherwise the open turn whose prompt is nearest in length, if this one can be a
	 * continuation of it. Only a request with something left out asks: for any other the
	 * answer changes nothing.
	 */
	private closestMatch(request: ProxySavingsRequest): Turn | null {
		if (request.tokensNotSent <= 0) return null;
		let closest: Turn | null = null;
		let closestDistance = Infinity;
		for (const turn of this.open) {
			if (!mayBeSameModel(turn.request.model, request.model)) continue;
			// Text left out since then made the prompt shorter without a compaction.
			const removed = Math.max(0, request.tokensNotSent - turn.request.tokensNotSent);
			const promptTokens = promptTokensOf(request) + removed;
			if (promptTokens < turn.promptTokens * CONTINUED_PROMPT_SHARE) continue;
			const distance = Math.abs(promptTokens - turn.promptTokens);
			// The later of two equals: turns are kept in the order they came.
			if (distance > closestDistance) continue;
			closest = turn;
			closestDistance = distance;
		}
		return closest;
	}
}

/** Tokens the provider had cached for `request` and did not read, or 0 when that was no loss. */
function lostCacheTokens(request: ProxySavingsRequest, previous: Turn): number {
	if (request.cacheReadTokens === 0 || !isCacheAlive(previous, request.startedAt)) return 0;
	const lost = previous.cachedTokens - request.cacheReadTokens;
	return lost > (isAnthropic(request) ? 0 : OPENAI_CACHE_STEP_TOKENS) ? lost : 0;
}

function costOf(request: ProxySavingsRequest, tokens: Partial<ProxyHoldoutUsage>): number {
	return holdoutUsageCost(request.route, {
		model: request.model,
		requests: 1,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		cacheWrite1hTokens: 0,
		outputTokens: 0,
		...tokens,
	});
}

/** What `tokens` more of new text would have cost this request. */
function newTextCost(request: ProxySavingsRequest, tokens: number): number {
	if (request.cacheWriteTokens === 0) return costOf(request, { inputTokens: tokens });
	const oneHourShare = oneHourWriteOf(request) / request.cacheWriteTokens;
	return costOf(request, {
		cacheWriteTokens: tokens,
		cacheWrite1hTokens: tokens * oneHourShare,
	});
}

/**
 * The net savings of `requests`, which must come one conversation after another and
 * oldest first within each.
 */
export function sumProxyNetSavings(
	requests: Iterable<ProxySavingsRequest>,
	notMeasured: ProxyUnmeasuredSavings
): ProxyNetSavings {
	const sums = {
		firstSendUsd: 0,
		laterReadsUsd: 0,
		rewriteCostUsd: 0,
		rewrites: 0,
		rewriteTokens: 0,
		spendUsd: 0,
		measuredRequests: 0,
		unpricedRequests: 0,
	};
	let conversationKey: string | null = null;
	let turns = new ConversationTurns();

	for (const request of requests) {
		if (request.conversationKey !== conversationKey) {
			conversationKey = request.conversationKey;
			turns = new ConversationTurns();
		}
		const previous = turns.follow(request);
		if (!request.counted) continue;

		sums.measuredRequests += 1;
		if (request.model === null) sums.unpricedRequests += 1;
		sums.spendUsd += costOf(request, {
			inputTokens: request.inputTokens,
			cacheReadTokens: request.cacheReadTokens,
			cacheWriteTokens: request.cacheWriteTokens,
			cacheWrite1hTokens: oneHourWriteOf(request),
			outputTokens: request.outputTokens,
		});

		// A block shortened before, in another conversation, is still new to this one.
		const firstTokens = previous
			? Math.max(0, request.tokensNotSent - previous.request.tokensNotSent)
			: Math.min(request.tokensInNewBlocks, request.tokensNotSent);
		sums.firstSendUsd += newTextCost(request, firstTokens);
		sums.laterReadsUsd += costOf(request, {
			cacheReadTokens: request.tokensNotSent - firstTokens,
		});

		const lost = previous && firstTokens > 0 ? lostCacheTokens(request, previous) : 0;
		if (lost > 0) {
			sums.rewrites += 1;
			sums.rewriteTokens += lost;
			sums.rewriteCostUsd +=
				newTextCost(request, lost) - costOf(request, { cacheReadTokens: lost });
		}
	}

	return {
		netUsd:
			sums.measuredRequests > 0
				? sums.firstSendUsd + sums.laterReadsUsd - sums.rewriteCostUsd
				: null,
		...sums,
		notMeasured,
	};
}
