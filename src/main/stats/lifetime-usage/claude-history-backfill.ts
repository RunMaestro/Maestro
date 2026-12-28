/**
 * Recover the Claude sessions the lifetime cache lost.
 *
 * An older global cache version was once discarded instead of upgraded, and
 * Claude Code deletes old transcripts, so sessions from before that are gone
 * from `global-stats.json` with nothing left on disk to re-parse. The
 * per-project caches (`stats-cache/<project folder>.json`, the session browser's
 * totals) kept archived copies of many of them. This copies each session the
 * lifetime cache does not hold into it, ARCHIVED, under the key the scan would
 * have used (`<project folder>/<session id>`).
 *
 * The numbers are trusted only as far as their derivation allows:
 * - v6 and later share the current Claude derivation: cost and messages are
 *   taken as they are; the token split when stored, else the stored total is
 *   split in the proportions the same version's overlapping sessions show.
 * - Older versions priced every JSONL line (a response repeats its usage on each
 *   content block) and counted tokens differently, so every number is rescaled
 *   by how far that version's readings sit from the current one on the sessions
 *   BOTH caches hold (`accumulateUpgradeBaseline`, the overlap approach a
 *   derivation upgrade uses for archived sessions). A version with no overlap
 *   (v1) uses the pooled ratios of the older versions that have one.
 * With no baseline at all, the cost and messages stay as stored (unscaled, as a
 * derivation upgrade leaves them) and a token split that cannot be derived stays
 * zero rather than guessed.
 *
 * Pure: the caller reads the files and saves the result.
 */

import {
	accumulateUpgradeBaseline,
	GLOBAL_STATS_DERIVATION_VERSIONS,
	type CachedSessionStats,
	type DerivationUpgradeBaseline,
	type PerProjectSessionStats,
	type ProjectStatsCacheFile,
} from '../../utils/statsCache';

/** The first per-project cache version derived the way the lifetime cache is now. */
export const CURRENT_PROJECT_DERIVATION_VERSION = 6;

/** The fields a rescale moves, in lifetime-entry terms. */
const RESCALED_FIELDS = [
	'inputTokens',
	'outputTokens',
	'cacheReadTokens',
	'cacheCreationTokens',
	'costUsd',
	'messages',
] as const;

type RescaledField = (typeof RESCALED_FIELDS)[number];
type Reading = Record<RescaledField, number>;

/** A per-project file's scope suffix (another account pool): `--` and 12 hex. */
const SCOPE_SUFFIX = /--[0-9a-f]{12}$/;

/** What a backfill added, per source cache version. */
export interface ClaudeHistoryBackfillReport {
	added: number;
	byVersion: Record<number, { sessions: number; costUsd: number }>;
}

/**
 * A per-project reading in lifetime-entry terms. Without a stored split, every
 * token field reads the session's one stored total, so a baseline built from it
 * gives each field its own share of that total.
 */
function reading(entry: Partial<PerProjectSessionStats>): Reading {
	const split = entry.tokenSplit;
	const total = typeof entry.tokens === 'number' ? entry.tokens : 0;
	return {
		inputTokens: split?.inputTokens ?? total,
		outputTokens: split?.outputTokens ?? total,
		cacheReadTokens: split?.cacheReadTokens ?? total,
		cacheCreationTokens: split?.cacheCreationTokens ?? total,
		costUsd: typeof entry.costUsd === 'number' ? entry.costUsd : 0,
		messages: typeof entry.messages === 'number' ? entry.messages : 0,
	};
}

function liveReading(entry: CachedSessionStats): Reading {
	return {
		inputTokens: entry.inputTokens,
		outputTokens: entry.outputTokens,
		cacheReadTokens: entry.cacheReadTokens,
		cacheCreationTokens: entry.cacheCreationTokens,
		costUsd: entry.costUsd ?? 0,
		messages: entry.messages,
	};
}

/** `value` scaled by the baseline's ratio for `field`, or undefined when it has none. */
function scaled(
	value: number,
	field: RescaledField,
	baseline: DerivationUpgradeBaseline | undefined
): number | undefined {
	const sums = baseline?.[field];
	if (!sums || sums.oldSum <= 0) return undefined;
	const next = (value * sums.newSum) / sums.oldSum;
	return field === 'costUsd' ? next : Math.round(next);
}

/** Pool several baselines into one (sums add). */
function pooled(baselines: readonly DerivationUpgradeBaseline[]): DerivationUpgradeBaseline {
	const out: DerivationUpgradeBaseline = {};
	for (const baseline of baselines) {
		for (const [field, sums] of Object.entries(baseline)) {
			const into = (out[field] ??= { oldSum: 0, newSum: 0 });
			into.oldSum += sums.oldSum;
			into.newSum += sums.newSum;
		}
	}
	return out;
}

/**
 * Add to `claudeSessions` every session the per-project `files` hold that it
 * does not (by session ID, under any project folder). Mutates `claudeSessions`.
 */
export function backfillClaudeHistory(
	claudeSessions: Record<string, CachedSessionStats>,
	files: readonly ProjectStatsCacheFile[]
): ClaudeHistoryBackfillReport {
	const report: ClaudeHistoryBackfillReport = { added: 0, byVersion: {} };
	const live = new Map<string, CachedSessionStats>();
	for (const [key, entry] of Object.entries(claudeSessions)) {
		// Only a reading this cache derived itself anchors a rescale.
		if (!entry.backfilled) live.set(key.slice(key.lastIndexOf('/') + 1), entry);
	}

	// Per version: the overlap baseline, and the best candidate per missing session.
	const baselines = new Map<number, DerivationUpgradeBaseline>();
	const candidates = new Map<
		string,
		{ key: string; version: number; entry: Partial<PerProjectSessionStats> }
	>();
	for (const file of files) {
		const folder = file.stem.replace(SCOPE_SUFFIX, '');
		for (const [sessionId, entry] of Object.entries(file.sessions)) {
			if (!entry || typeof entry !== 'object') continue;
			const current = live.get(sessionId);
			if (current) {
				const baseline = baselines.get(file.version) ?? {};
				baselines.set(file.version, baseline);
				accumulateUpgradeBaseline(baseline, reading(entry), liveReading(current), RESCALED_FIELDS);
				continue;
			}
			if (claudeSessions[`${folder}/${sessionId}`]) continue;
			const previous = candidates.get(sessionId);
			// The newest derivation wins; between equals, the larger (later) reading.
			if (
				!previous ||
				file.version > previous.version ||
				(file.version === previous.version && (entry.costUsd ?? 0) > (previous.entry.costUsd ?? 0))
			) {
				candidates.set(sessionId, { key: `${folder}/${sessionId}`, version: file.version, entry });
			}
		}
	}

	const legacyPool = pooled(
		[...baselines]
			.filter(([version]) => version < CURRENT_PROJECT_DERIVATION_VERSION)
			.map(([, b]) => b)
	);
	const baselineFor = (version: number): DerivationUpgradeBaseline | undefined => {
		const own = baselines.get(version);
		if (own && Object.values(own).some((sums) => sums.oldSum > 0)) return own;
		return version < CURRENT_PROJECT_DERIVATION_VERSION ? legacyPool : undefined;
	};

	for (const { key, version, entry } of candidates.values()) {
		const raw = reading(entry);
		const baseline = baselineFor(version);
		const current = version >= CURRENT_PROJECT_DERIVATION_VERSION;
		const value = (field: RescaledField): number => {
			// A current-derivation amount, or a stored split, is taken as it is.
			if (current && (field === 'costUsd' || field === 'messages' || entry.tokenSplit)) {
				return raw[field];
			}
			const moved = scaled(raw[field], field, baseline);
			if (moved !== undefined) return moved;
			return field === 'costUsd' || field === 'messages' || entry.tokenSplit ? raw[field] : 0;
		};
		const next: CachedSessionStats = {
			messages: value('messages'),
			inputTokens: value('inputTokens'),
			outputTokens: value('outputTokens'),
			cacheReadTokens: value('cacheReadTokens'),
			cacheCreationTokens: value('cacheCreationTokens'),
			cachedInputTokens: 0,
			sizeBytes: typeof entry.sizeBytes === 'number' ? entry.sizeBytes : 0,
			costUsd: value('costUsd'),
			fileMtimeMs: typeof entry.fileMtimeMs === 'number' ? entry.fileMtimeMs : 0,
			archived: true,
			derivedVersion: GLOBAL_STATS_DERIVATION_VERSIONS['claude-code'],
			backfilled: true,
		};
		claudeSessions[key] = next;
		report.added++;
		const tally = (report.byVersion[version] ??= { sessions: 0, costUsd: 0 });
		tally.sessions++;
		tally.costUsd += next.costUsd ?? 0;
	}
	return report;
}
