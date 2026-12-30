/**
 * Lifetime usage totals from the lifetime cache (`global-stats.json`): what
 * Global Statistics, the share image, the Usage Dashboard header and
 * `maestro-cli stats-lifetime` all show.
 *
 * Three kinds of record feed it, and one conversation is counted ONCE whichever
 * of them hold it:
 * - the scan of every transcript on this computer (`providers`), across every
 *   account's pool, with sessions whose transcript is gone kept as archived;
 * - sessions recovered from the older per-project caches (`backfilled`);
 * - the conversations the Usage Dashboard counted (`observed`): agents on other
 *   computers, and providers the scan does not read itself.
 * Beside them, Claude Code's own usage counters (`claudeCounters`) estimate the
 * Claude usage whose transcripts are gone, counted only above what the records
 * hold for the same months (`claude-usage-counters.ts`).
 * A record that keeps its per-model split is priced at TODAY's rate table, so a
 * price correction reaches it; one that does not keeps the price it was parsed at.
 * A conversation is identified by its provider and its own session ID (a Grok
 * one also by where it lives, since its IDs are not unique), so a copy in two
 * account pools, or on this computer and a host, adds up once: the larger
 * reading of each number wins, so the total never drops below any view of it.
 *
 * Pure: no file system, no Electron.
 */

import { canonicalJson } from '../../../shared/canonicalJson';
import {
	calculateModelCost,
	inputForPricing,
	priceModelSplits,
	providerDefaultModel,
	resolveModelPricing,
	type ModelTokenSplit,
} from '../../../shared/modelPricing';
import type { ProviderTokenTotals } from '../../../shared/leaderboardActivity';
import { usageCostUsd } from '../../../shared/maestro-lib/streaming/usage-totals';
import type {
	GlobalAgentStats,
	LifetimeUncounted,
	LifetimeUsageSource,
	ProviderStats,
} from '../../../shared/types';
import {
	GLOBAL_STATS_DERIVATION_VERSIONS,
	GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS,
	isDerivationStale,
	mergeStatsCostCoverage,
	summarizeCachedSessionCost,
	type CachedSessionStats,
	type GlobalStatsCache,
	type ObservedSessionStats,
} from '../../utils/statsCache';
import { estimateFromClaudeCounters } from './claude-usage-counters';

/** Providers that record no cost and whose tokens are never priced here. */
const UNPRICED_PROVIDERS = new Set(['antigravity']);

/** Providers whose lifetime cost is always derived, so a $0 total is still a total. */
const PRICED_PROVIDERS = new Set(['claude-code', 'codex']);

/** Providers whose native session IDs are not unique on their own. */
const SCOPED_ID_PROVIDERS = new Set(['grok', 'antigravity']);

/** Display order of the providers this computer scans; any other follows by name. */
const PROVIDER_ORDER = ['claude-code', 'codex', 'grok', 'antigravity'];

const UUID_AT_END = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * The conversation a scanned cache key stands for. A Claude key is
 * `<project folder>/<session id>` and a Codex key `<yyyy>/<mm>/<dd>/<rollout>`,
 * whose name ends in the session ID; both reduce to that ID, which the dashboard
 * counts the same conversation by. A name that ends in no UUID is not a session
 * ID the provider wrote, so it stays scoped by its whole key. Grok and
 * Antigravity keys are already scoped.
 */
export function scannedConversationId(provider: string, key: string): string {
	if (provider === 'claude-code' || provider === 'codex') {
		const name = key.slice(key.lastIndexOf('/') + 1);
		const id = UUID_AT_END.exec(name)?.[1]?.toLowerCase();
		return id ? `${provider}\u0000${id}` : `${provider}\u0000scan\u0000${key}`;
	}
	return `${provider}\u0000scan\u0000${key}`;
}

/** The conversation an observed dashboard record stands for (see `observedSessionKey`). */
export function observedConversationId(observed: ObservedSessionStats): string {
	if (SCOPED_ID_PROVIDERS.has(observed.provider)) {
		return `${observed.provider}\u0000seen\u0000${canonicalJson([
			observed.origin,
			observed.remoteId ?? '',
			observed.accountKey,
			observed.projectPath,
			observed.sessionId,
		])}`;
	}
	// Claude Code and Codex IDs are UUIDs, matched the way `scannedConversationId` reads them.
	const id = PRICED_PROVIDERS.has(observed.provider)
		? observed.sessionId.toLowerCase()
		: observed.sessionId;
	return `${observed.provider}\u0000${id}`;
}

/**
 * The key an observed conversation is stored under: the same as its identity, so
 * a second sighting (another account pool, the same conversation on a host)
 * merges into the first instead of adding to it.
 */
export function observedSessionKey(observed: ObservedSessionStats): string {
	return observedConversationId(observed);
}

/**
 * Whether a Codex entry predates per-model pricing and fresh input (v8): its
 * input still holds the cached part (`cachedInputTokens`) and it has no cost.
 */
export function isLegacyCodexEntry(entry: CachedSessionStats, cacheVersion: number): boolean {
	return isDerivationStale(entry, cacheVersion, GLOBAL_STATS_TOKEN_DERIVATION_VERSIONS.codex);
}

/**
 * A pre-v8 Codex entry in the current derivation, for one whose rollout can no
 * longer be re-parsed. Its model was never stored, so it is priced at Codex's
 * default model, the same rule the dashboard prices a Codex turn with no model
 * by (`resolveAgentPricing`): its split names that model, so the price follows
 * the table. Input becomes fresh input and the cached part moves to
 * `cacheReadTokens`, as a re-parse gives.
 */
export function upgradeLegacyCodexEntry(entry: CachedSessionStats): CachedSessionStats {
	const cached = Math.max(0, entry.cachedInputTokens ?? 0);
	const inclusiveInput = Math.max(entry.inputTokens, cached);
	const byModel: ModelTokenSplit[] = [
		{
			model: providerDefaultModel('codex') ?? '',
			inputTokens: inclusiveInput,
			outputTokens: entry.outputTokens,
			cacheReadTokens: cached,
			cacheCreationTokens: 0,
			cacheCreation1hTokens: 0,
		},
	];
	return {
		...entry,
		inputTokens: inclusiveInput - cached,
		cacheReadTokens: cached,
		cachedInputTokens: 0,
		byModel,
		costUsd: priceModelSplits(byModel),
		derivedVersion: GLOBAL_STATS_DERIVATION_VERSIONS.codex,
	};
}

/** Whether a Copilot reading still holds its cache reads and writes inside the input. */
function isLegacyCopilotSighting(observed: ObservedSessionStats): boolean {
	return observed.provider === 'copilot-cli' && !observed.freshInput;
}

/**
 * A legacy Copilot reading with fresh input, as a new one has it. Its cost follows
 * the corrected split when it has one. Without a split the model is unknown, so
 * the stored cost stands until the conversation is seen again.
 */
export function upgradeCopilotSighting(observed: ObservedSessionStats): ObservedSessionStats {
	if (!isLegacyCopilotSighting(observed)) return observed;
	const freshInput = (
		t: Pick<TokenReading, 'inputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'>
	) => Math.max(0, t.inputTokens - t.cacheReadTokens - t.cacheCreationTokens);
	const byModel = observed.byModel?.map((split) => ({
		...split,
		inputTokens: inputForPricing(
			freshInput(split),
			split.cacheReadTokens,
			resolveModelPricing(split.model)
		),
	}));
	return {
		...observed,
		inputTokens: freshInput(observed),
		...(byModel ? { byModel, costUsd: priceModelSplits(byModel) } : {}),
		freshInput: true,
	};
}

/** An observed dashboard record as a lifetime entry. The dashboard keeps no message count. */
export function observedAsEntry(observed: ObservedSessionStats): CachedSessionStats {
	return {
		messages: 0,
		inputTokens: observed.inputTokens,
		outputTokens: observed.outputTokens,
		cacheReadTokens: observed.cacheReadTokens,
		cacheCreationTokens: observed.cacheCreationTokens,
		cachedInputTokens: 0,
		sizeBytes: 0,
		costUsd: observed.costUsd,
		...(observed.byModel ? { byModel: observed.byModel } : {}),
		...(observed.cost ? { cost: observed.cost } : {}),
		fileMtimeMs: observed.lastActiveMs,
	};
}

/** The cost one entry contributes, by the rule its provider is totalled by. */
export function entryCostUsd(provider: string, entry: CachedSessionStats): number {
	if (entry.cost) return usageCostUsd(entry.cost) ?? 0;
	if (UNPRICED_PROVIDERS.has(provider)) return 0;
	// Today's price of the per-model split; else the cost stored at parse time;
	// flat-rate pricing for entries written before per-model cost was tracked.
	if (entry.byModel) return priceModelSplits(entry.byModel);
	return (
		entry.costUsd ??
		calculateModelCost({
			inputTokens: entry.inputTokens,
			outputTokens: entry.outputTokens,
			cacheReadTokens: entry.cacheReadTokens,
			cacheCreationTokens: entry.cacheCreationTokens,
		})
	);
}

/** The four token fields of a reading. */
interface TokenReading {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	byModel?: ModelTokenSplit[];
}

/** The two fields a conversation's input and cache writes are counted in. */
type InputReading = Pick<TokenReading, 'inputTokens' | 'cacheCreationTokens'>;

/**
 * The input of two merged readings: the larger one. A Codex reading from before
 * v10 holds its cache writes inside the input, so next to the write count of a
 * later reading they would be counted twice. For Codex the larger input and
 * writes TOGETHER are kept, less the writes the merged reading names.
 */
function mergedInputTokens(a: InputReading, b: InputReading, provider: string): number {
	if (provider !== 'codex') return Math.max(a.inputTokens, b.inputTokens);
	return (
		Math.max(a.inputTokens + a.cacheCreationTokens, b.inputTokens + b.cacheCreationTokens) -
		Math.max(a.cacheCreationTokens, b.cacheCreationTokens)
	);
}

/** Whether `a` holds at least every token `b` does. */
function coversTokens(a: TokenReading, b: TokenReading, provider: string): boolean {
	return (
		a.inputTokens >= mergedInputTokens(a, b, provider) &&
		a.outputTokens >= b.outputTokens &&
		a.cacheReadTokens >= b.cacheReadTokens &&
		a.cacheCreationTokens >= b.cacheCreationTokens
	);
}

/**
 * The split two readings of one conversation are priced by: per model, each
 * number at its larger reading. A reading without a split is covered by one with
 * a split only when that one holds every token it does; otherwise there is no
 * split to price the merged reading by (undefined), and the larger cost stands.
 */
export function mergeModelSplits(
	a: TokenReading,
	b: TokenReading,
	provider: string
): ModelTokenSplit[] | undefined {
	if (a.byModel && b.byModel) {
		const byModel = new Map<string, ModelTokenSplit>();
		for (const split of [...a.byModel, ...b.byModel]) {
			const kept = byModel.get(split.model);
			byModel.set(
				split.model,
				kept
					? {
							model: split.model,
							inputTokens: mergedInputTokens(kept, split, provider),
							outputTokens: Math.max(kept.outputTokens, split.outputTokens),
							cacheReadTokens: Math.max(kept.cacheReadTokens, split.cacheReadTokens),
							cacheCreationTokens: Math.max(kept.cacheCreationTokens, split.cacheCreationTokens),
							cacheCreation1hTokens: Math.max(
								kept.cacheCreation1hTokens,
								split.cacheCreation1hTokens
							),
						}
					: { ...split }
			);
		}
		return [...byModel.values()];
	}
	if (a.byModel) return coversTokens(a, b, provider) ? a.byModel : undefined;
	if (b.byModel) return coversTokens(b, a, provider) ? b.byModel : undefined;
	return undefined;
}

/**
 * Two readings of one conversation, as one: every token count at its larger
 * reading, so a lifetime total is never below either, and the cost derived from
 * the merged split at today's prices when there is one (the larger TOKENS are
 * kept and re-priced, never a larger cost that only an old price made larger).
 * The cost observation of the first (the scan's) is kept.
 */
export function mergeEntryReadings(
	a: CachedSessionStats,
	b: CachedSessionStats,
	provider: string
): CachedSessionStats {
	const costA = entryCostUsd(provider, a);
	const costB = entryCostUsd(provider, b);
	const byModel = a.cost || b.cost ? undefined : mergeModelSplits(a, b, provider);
	const { byModel: _byModel, ...rest } = a;
	return {
		...rest,
		messages: Math.max(a.messages, b.messages),
		inputTokens: mergedInputTokens(a, b, provider),
		outputTokens: Math.max(a.outputTokens, b.outputTokens),
		cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
		cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
		cachedInputTokens: Math.max(a.cachedInputTokens ?? 0, b.cachedInputTokens ?? 0),
		sizeBytes: Math.max(a.sizeBytes, b.sizeBytes),
		fileMtimeMs: Math.max(a.fileMtimeMs, b.fileMtimeMs),
		...(a.cost || b.cost
			? { cost: a.cost ?? b.cost }
			: byModel
				? { byModel, costUsd: priceModelSplits(byModel) }
				: { costUsd: Math.max(costA, costB) }),
	};
}

/** One counted conversation, and where it was counted. */
interface Counted {
	provider: string;
	entry: CachedSessionStats;
	source: LifetimeUsageSource;
}

/** Every conversation the cache holds, one per identity, with its provider and source. */
export function collectLifetimeConversations(cache: GlobalStatsCache): Map<string, Counted> {
	const counted = new Map<string, Counted>();
	for (const [provider, { sessions }] of Object.entries(cache.providers)) {
		for (const [key, stored] of Object.entries(sessions ?? {})) {
			const entry =
				provider === 'codex' && isLegacyCodexEntry(stored, cache.version)
					? upgradeLegacyCodexEntry(stored)
					: stored;
			const id = scannedConversationId(provider, key);
			const source: LifetimeUsageSource = entry.backfilled ? 'recovered' : 'local';
			const previous = counted.get(id);
			counted.set(
				id,
				previous
					? {
							provider,
							entry: mergeEntryReadings(previous.entry, entry, provider),
							// A transcript on disk outranks a recovered reading.
							source: previous.source === 'local' || source === 'local' ? 'local' : source,
						}
					: { provider, entry, source }
			);
		}
	}
	for (const stored of Object.values(cache.observed ?? {})) {
		const observed = upgradeCopilotSighting(stored);
		const id = observedConversationId(observed);
		const entry = observedAsEntry(observed);
		const source: LifetimeUsageSource = observed.origin === 'remote' ? 'remote' : 'local';
		const previous = counted.get(id);
		counted.set(
			id,
			previous
				? {
						provider: previous.provider,
						entry: mergeEntryReadings(previous.entry, entry, previous.provider),
						source: previous.source,
					}
				: { provider: observed.provider, entry, source }
		);
	}
	return counted;
}

/**
 * Token and cost totals of the Claude Code and Codex conversations named in
 * `sessionIds` (lowercase), one row per provider that has any. The cache holds
 * every conversation on this computer; the IDs pick the ones a caller means.
 */
export function sumConversationTokens(
	cache: GlobalStatsCache,
	sessionIds: ReadonlySet<string>
): ProviderTokenTotals[] {
	const byProvider = new Map<string, ProviderTokenTotals>();
	for (const [id, { provider, entry }] of collectLifetimeConversations(cache)) {
		if (!PRICED_PROVIDERS.has(provider)) continue;
		// The identity is `<provider>\u0000<session id>`; see `scannedConversationId`.
		if (!sessionIds.has(id.slice(provider.length + 1))) continue;
		let totals = byProvider.get(provider);
		if (!totals) {
			totals = {
				agentType: provider,
				inputTokens: 0,
				outputTokens: 0,
				cacheReadTokens: 0,
				cacheCreationTokens: 0,
				costUsd: 0,
			};
			byProvider.set(provider, totals);
		}
		totals.inputTokens += entry.inputTokens;
		totals.outputTokens += entry.outputTokens;
		totals.cacheReadTokens += entry.cacheReadTokens + (entry.cachedInputTokens ?? 0);
		totals.cacheCreationTokens += entry.cacheCreationTokens;
		totals.costUsd += entryCostUsd(provider, entry);
	}
	return [...byProvider.values()];
}

/** Whether a conversation was last active before Maestro's first use here (an unknown time stays in). */
export function predatesFirstUse(
	entry: CachedSessionStats,
	firstUsedMs: number | undefined
): boolean {
	return (
		firstUsedMs !== undefined &&
		Number.isFinite(entry.fileMtimeMs) &&
		entry.fileMtimeMs > 0 &&
		entry.fileMtimeMs < firstUsedMs
	);
}

export interface LifetimeSummaryOptions {
	/** Whether the scan behind the cache has finished (progressive updates). */
	isComplete: boolean;
	/** Conversations last active before this are left out; see `first-used.ts`. */
	firstUsedMs?: number;
	/** Agents on other computers the totals leave out or hold only in part. */
	uncounted?: LifetimeUncounted;
	/**
	 * Cost the user set for history before Maestro tracked it
	 * (`lifetimeCostAdjustmentUsd`). Folded into the total cost only: no source,
	 * provider, session, or token reports it. Ignored unless a finite amount
	 * above zero.
	 */
	costAdjustmentUsd?: number;
}

/** The lifetime totals of a cache: per provider, per source, and overall. */
export function summarizeLifetimeUsage(
	cache: GlobalStatsCache,
	options: LifetimeSummaryOptions
): GlobalAgentStats {
	const result: GlobalAgentStats = {
		totalSessions: 0,
		totalMessages: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheCreationTokens: 0,
		totalCostUsd: 0,
		hasCostData: false,
		totalSizeBytes: 0,
		isComplete: options.isComplete,
		byProvider: {},
	};

	const byProvider = new Map<string, Record<string, CachedSessionStats>>();
	const bySource: NonNullable<GlobalAgentStats['bySource']> = {};
	// This computer's Claude conversations: what Claude Code's counters are held against.
	const claudeHere: Array<{ entry: CachedSessionStats; costUsd: number }> = [];
	for (const [id, { provider, entry, source }] of collectLifetimeConversations(cache)) {
		if (predatesFirstUse(entry, options.firstUsedMs)) continue;
		let sessions = byProvider.get(provider);
		if (!sessions) {
			sessions = {};
			byProvider.set(provider, sessions);
		}
		sessions[id] = entry;
		const costUsd = entryCostUsd(provider, entry);
		const tally = (bySource[source] ??= { sessions: 0, costUsd: 0 });
		tally.sessions++;
		tally.costUsd += costUsd;
		if (provider === 'claude-code' && source !== 'remote') claudeHere.push({ entry, costUsd });
	}
	const estimate = cache.claudeCounters
		? estimateFromClaudeCounters(cache.claudeCounters, claudeHere, options.firstUsedMs)
		: null;
	if (estimate && !byProvider.has('claude-code')) byProvider.set('claude-code', {});

	const providers = [...byProvider.keys()].sort((a, b) => {
		const ia = PROVIDER_ORDER.indexOf(a);
		const ib = PROVIDER_ORDER.indexOf(b);
		return (
			(ia === -1 ? PROVIDER_ORDER.length : ia) - (ib === -1 ? PROVIDER_ORDER.length : ib) ||
			a.localeCompare(b)
		);
	});
	for (const provider of providers) {
		const sessions = byProvider.get(provider)!;
		const stats = summarizeProvider(provider, sessions);
		if (provider === 'claude-code' && estimate) {
			stats.provider.sessions += estimate.sessions;
			stats.provider.inputTokens += estimate.inputTokens;
			stats.provider.outputTokens += estimate.outputTokens;
			stats.provider.costUsd += estimate.costUsd;
			stats.provider.hasCostData = true;
			// Exact ticks no longer sum to an amount with an estimate in it.
			if (estimate.costUsd > 0) delete stats.provider.costUsdTicks;
			stats.cacheReadTokens += estimate.cacheReadTokens;
			stats.cacheCreationTokens += estimate.cacheCreationTokens;
			if (estimate.costUsd > 0 || estimate.sessions > 0) {
				bySource.estimated = { sessions: estimate.sessions, costUsd: estimate.costUsd };
			}
		}
		result.byProvider[provider] = stats.provider;
		result.totalSessions += stats.provider.sessions;
		result.totalMessages += stats.provider.messages;
		result.totalInputTokens += stats.provider.inputTokens;
		result.totalOutputTokens += stats.provider.outputTokens;
		result.totalCacheReadTokens += stats.cacheReadTokens;
		result.totalCacheCreationTokens += stats.cacheCreationTokens;
		result.totalCostUsd += stats.provider.costUsd;
		result.totalSizeBytes += stats.sizeBytes;
		if (stats.provider.hasCostData) result.hasCostData = true;
	}

	// Once any provider reports coverage, the total's coverage counts every
	// provider: a legacy one with cost data as covered, one without as unknown,
	// so a total missing a provider's cost is never complete. Payloads with no
	// reporting provider keep the legacy shape.
	const reported = Object.values(result.byProvider);
	if (reported.some((provider) => provider.costCoverage !== undefined)) {
		result.costCoverage = mergeStatsCostCoverage(
			reported.map(
				(provider) => provider.costCoverage ?? (provider.hasCostData ? 'complete' : 'unknown')
			)
		);
	}

	const adjustment = options.costAdjustmentUsd;
	if (adjustment !== undefined && Number.isFinite(adjustment) && adjustment > 0) {
		result.totalCostUsd += adjustment;
		result.hasCostData = true;
	}

	if (Object.keys(bySource).length > 0) result.bySource = bySource;
	if (options.firstUsedMs !== undefined) result.firstUsedMs = options.firstUsedMs;
	const uncounted = options.uncounted;
	if (
		uncounted &&
		(uncounted.notCounted.length > 0 ||
			uncounted.lastKnown.length > 0 ||
			uncounted.pending.length > 0)
	) {
		result.uncounted = uncounted;
	}
	return result;
}

/** One provider's totals, by the cost rule its records carry. */
function summarizeProvider(
	provider: string,
	sessions: Record<string, CachedSessionStats>
): {
	provider: ProviderStats;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	sizeBytes: number;
} {
	let messages = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheCreationTokens = 0;
	let sizeBytes = 0;
	let plainCostUsd = 0;
	let plainCount = 0;
	const costed: Record<string, CachedSessionStats> = {};
	for (const [id, entry] of Object.entries(sessions)) {
		messages += entry.messages;
		inputTokens += entry.inputTokens;
		outputTokens += entry.outputTokens;
		// `cachedInputTokens` is only set on an entry not yet in the v8 shape.
		cacheReadTokens += entry.cacheReadTokens + (entry.cachedInputTokens ?? 0);
		cacheCreationTokens += entry.cacheCreationTokens;
		sizeBytes += entry.sizeBytes;
		if (entry.cost) costed[id] = entry;
		else {
			plainCount++;
			plainCostUsd += entryCostUsd(provider, entry);
		}
	}

	const count = Object.keys(sessions).length;
	const base = { sessions: count, messages, inputTokens, outputTokens };
	const costedSummary = summarizeCachedSessionCost(costed);
	let stats: ProviderStats;
	if (costedSummary) {
		// The amount only from each session's own cost observation (Grok's ledger),
		// so an unknown cost stays unknown and a partial one keeps a floor.
		const costCoverage =
			plainCount > 0 && plainCostUsd > 0
				? (mergeStatsCostCoverage([costedSummary.coverage, 'complete']) ?? costedSummary.coverage)
				: costedSummary.coverage;
		stats = {
			...base,
			costUsd: costedSummary.costUsd + plainCostUsd,
			hasCostData: costCoverage !== 'unknown',
			costCoverage,
			...(costedSummary.costUsdTicks !== undefined && plainCostUsd === 0
				? { costUsdTicks: costedSummary.costUsdTicks }
				: {}),
		};
	} else if (UNPRICED_PROVIDERS.has(provider)) {
		stats = { ...base, costUsd: 0, hasCostData: false };
	} else {
		stats = {
			...base,
			costUsd: plainCostUsd,
			hasCostData: PRICED_PROVIDERS.has(provider) || plainCostUsd > 0,
		};
	}
	return { provider: stats, cacheReadTokens, cacheCreationTokens, sizeBytes };
}

/** Providers the scan reads whose conversations the dashboard names by the same ID. */
const SCANNED_BY_SESSION_ID = new Set(['claude-code', 'codex']);

/** Whether `reading` holds no number above `kept`. */
function holdsNoMore(
	kept: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheCreationTokens: number;
	},
	keptCostUsd: number,
	reading: ObservedSessionStats
): boolean {
	// A cent of float noise between two pricings of the same conversation is no news.
	return (
		reading.inputTokens <= kept.inputTokens &&
		reading.outputTokens <= kept.outputTokens &&
		reading.cacheReadTokens <= kept.cacheReadTokens &&
		reading.cacheCreationTokens <= kept.cacheCreationTokens &&
		reading.costUsd <= keptCostUsd + 0.005
	);
}

/**
 * Merge observed records into a cache. A local Claude Code or Codex reading the
 * scan already holds in full is not kept twice; any other is kept at the larger
 * reading of each number. Returns whether anything changed.
 */
export function mergeObservedSessions(
	cache: GlobalStatsCache,
	records: readonly ObservedSessionStats[]
): boolean {
	let scanned: Map<string, CachedSessionStats> | null = null;
	const scannedEntry = (record: ObservedSessionStats): CachedSessionStats | undefined => {
		if (!scanned) {
			scanned = new Map();
			for (const scannedProvider of SCANNED_BY_SESSION_ID) {
				for (const [key, entry] of Object.entries(
					cache.providers[scannedProvider]?.sessions ?? {}
				)) {
					const id = scannedConversationId(scannedProvider, key);
					const normalized =
						scannedProvider === 'codex' && isLegacyCodexEntry(entry, cache.version)
							? upgradeLegacyCodexEntry(entry)
							: entry;
					const previous = scanned.get(id);
					if (
						!previous ||
						entryCostUsd(scannedProvider, normalized) > entryCostUsd(scannedProvider, previous)
					) {
						scanned.set(id, normalized);
					}
				}
			}
		}
		return scanned.get(observedConversationId(record));
	};

	let changed = false;
	const observed = (cache.observed ??= {});
	for (const record of records) {
		if (record.origin === 'local' && SCANNED_BY_SESSION_ID.has(record.provider)) {
			const kept = scannedEntry(record);
			if (kept && holdsNoMore(kept, entryCostUsd(record.provider, kept), record)) continue;
		}
		const key = observedSessionKey(record);
		const previous = observed[key];
		if (!previous) {
			observed[key] = record;
			changed = true;
			continue;
		}
		const upgraded = upgradeCopilotSighting(previous);
		const merged = mergeObservedReadings(upgraded, record);
		// A legacy reading with no split was priced with its cache tokens counted twice.
		if (
			isLegacyCopilotSighting(previous) &&
			!merged.byModel &&
			coversTokens(record, upgraded, record.provider)
		) {
			merged.costUsd = record.costUsd;
		}
		if (sameObservedReading(previous, merged)) {
			// Nothing new; still note when it was last seen, without a write.
			previous.observedAt = Math.max(previous.observedAt, record.observedAt);
			continue;
		}
		observed[key] = merged;
		changed = true;
	}
	return changed;
}

/**
 * Two sightings of one conversation, as one: each token count at its larger
 * reading and, when a split covers them, the cost of that split at today's table
 * (a cost an old price made larger is not kept). Without a split the larger cost
 * stands, as before.
 */
function mergeObservedReadings(
	previous: ObservedSessionStats,
	record: ObservedSessionStats
): ObservedSessionStats {
	const byModel = mergeModelSplits(previous, record, record.provider);
	const { byModel: _byModel, ...rest } = record;
	return {
		...rest,
		inputTokens: mergedInputTokens(previous, record, record.provider),
		outputTokens: Math.max(previous.outputTokens, record.outputTokens),
		cacheReadTokens: Math.max(previous.cacheReadTokens, record.cacheReadTokens),
		cacheCreationTokens: Math.max(previous.cacheCreationTokens, record.cacheCreationTokens),
		...(byModel
			? { byModel, costUsd: priceModelSplits(byModel) }
			: { costUsd: Math.max(previous.costUsd, record.costUsd) }),
		...(record.cost || previous.cost ? { cost: record.cost ?? previous.cost } : {}),
		lastActiveMs: Math.max(previous.lastActiveMs, record.lastActiveMs),
	};
}

/** Whether a merged sighting says nothing the kept one did not. */
function sameObservedReading(kept: ObservedSessionStats, merged: ObservedSessionStats): boolean {
	return (
		merged.inputTokens === kept.inputTokens &&
		merged.outputTokens === kept.outputTokens &&
		merged.cacheReadTokens === kept.cacheReadTokens &&
		merged.cacheCreationTokens === kept.cacheCreationTokens &&
		// A cent of float noise between two pricings of the same conversation is no news.
		Math.abs(merged.costUsd - kept.costUsd) <= 0.005 &&
		merged.lastActiveMs === kept.lastActiveMs &&
		merged.freshInput === kept.freshInput &&
		canonicalJson(merged.byModel ?? null) === canonicalJson(kept.byModel ?? null) &&
		canonicalJson(merged.cost ?? null) === canonicalJson(kept.cost ?? null)
	);
}
