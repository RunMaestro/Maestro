import type { LogEntry } from '../../../types';
import { isSelfContainedCard } from '../../../utils/logEntries';

export const isHiddenProgressEntry = (log: LogEntry): boolean =>
	log.source === 'system' && log.id.startsWith('hidden-progress:');

const EMPTY_LOGS: LogEntry[] = [];

interface ResponseGroupAccum {
	first: LogEntry;
	lastSource: LogEntry['source'];
	text: string;
	hasTextStream: boolean;
	turnModel: string | undefined;
	turnEffort: string | undefined;
	turnRunOn: LogEntry['turnRunOn'];
	turnAuto: LogEntry['turnAuto'];
	/**
	 * The group's assistant owner. null is an explicitly unknown owner (agent
	 * output with no `turnProvider`); undefined is a banner-only group.
	 */
	provider: LogEntry['turnProvider'] | null | undefined;
}

interface CollapseCacheEntry {
	input: LogEntry[];
	inputLength: number;
	firstEntry: LogEntry;
	lastEntry: LogEntry;
	output: LogEntry[];
	/** Open response group at the end of `input`, or null if the last entry was standalone. */
	tailGroup: ResponseGroupAccum | null;
	/** Length of `output` before processing `input[inputLength - 1]` (excluding any open group). */
	beforeLastOutputLength: number;
	/** Open response group immediately before processing `input[inputLength - 1]`. */
	beforeLastGroup: ResponseGroupAccum | null;
}

/**
 * Caller-owned incremental cache passed to `collapseAiResponseLogs` by a
 * mounted transcript view (e.g. `TerminalOutput`). Keeps strong references to
 * only the active view's previous input/output so closed transcripts are never
 * retained at module scope.
 */
export interface CollapseAiLogsCache {
	last: CollapseCacheEntry | null;
}

export function createCollapseAiLogsCache(): CollapseAiLogsCache {
	return { last: null };
}

const exactCache = new WeakMap<LogEntry[], CollapseCacheEntry>();

function isStandaloneLog(log: LogEntry): boolean {
	return (
		log.source === 'user' ||
		log.source === 'tool' ||
		log.source === 'thinking' ||
		log.source === 'stderr' ||
		log.source === 'error' ||
		isSelfContainedCard(log) ||
		Boolean(log.metadata?.crossAgent)
	);
}

function finalizeResponseGroup(group: ResponseGroupAccum): LogEntry {
	// The token-source pill keys off `renderStyle === 'text-stream'`
	// (maestro-p TUI capture). A response group can lead with a non-stream
	// entry (e.g. the "Adaptive Mode: switched ..." system banner), and
	// basing the combined entry only on `[0]` would inherit that entry's
	// missing renderStyle and mislabel an interactive turn as "API".
	// Preserve text-stream if ANY grouped entry carries it.
	// Same trap for the model/effort pills: only streamed agent output
	// carries the turn's codified settings, so a group led by a system
	// banner would lose them if the combined entry took `[0]` alone.
	return {
		...group.first,
		text: group.text,
		...(group.hasTextStream ? { renderStyle: 'text-stream' as const } : {}),
		...(group.turnModel ? { turnModel: group.turnModel } : {}),
		...(group.provider ? { turnProvider: group.provider } : {}),
		...(group.turnEffort ? { turnEffort: group.turnEffort } : {}),
		...(group.turnRunOn ? { turnRunOn: group.turnRunOn } : {}),
		...(group.turnAuto ? { turnAuto: group.turnAuto } : {}),
	};
}

/** A response entry's owner: its provider, null for unattributed agent output, undefined for a banner. */
function responseProviderOf(log: LogEntry): LogEntry['turnProvider'] | null | undefined {
	return log.turnProvider ?? (log.source === 'stdout' || log.source === 'ai' ? null : undefined);
}

/**
 * Append a local response entry to the active response group. Streamed chunks
 * join as they arrived, but a `system` entry is a whole message of its own:
 * run straight into its neighbour, two errors read as one sentence
 * ("...retained.Error: ..."). It gets a paragraph break unless the text before
 * it already ends a line.
 */
function appendToResponseGroup(
	group: ResponseGroupAccum | null,
	log: LogEntry
): ResponseGroupAccum {
	if (!group) {
		return {
			first: log,
			lastSource: log.source,
			text: log.text,
			hasTextStream: log.renderStyle === 'text-stream',
			turnModel: log.turnModel || undefined,
			turnEffort: log.turnEffort || undefined,
			turnRunOn: log.turnRunOn || undefined,
			turnAuto: log.turnAuto || undefined,
			provider: responseProviderOf(log),
		};
	}
	const provider = responseProviderOf(log);
	const discrete = log.source === 'system' || group.lastSource === 'system';
	const sep = discrete && group.text && !group.text.endsWith('\n') ? '\n\n' : '';
	return {
		first: group.first,
		lastSource: log.source,
		text: group.text + sep + log.text,
		hasTextStream: group.hasTextStream || log.renderStyle === 'text-stream',
		turnModel: group.turnModel || log.turnModel || undefined,
		turnEffort: group.turnEffort || log.turnEffort || undefined,
		turnRunOn: group.turnRunOn || log.turnRunOn || undefined,
		turnAuto: group.turnAuto || log.turnAuto || undefined,
		provider: provider !== undefined ? provider : group.provider,
	};
}

function prefixMatches(logs: LogEntry[], prevInput: LogEntry[], prefixLen: number): boolean {
	if (prefixLen === 0) return true;
	// Check boundaries first so prepends/resets bail in O(1).
	if (logs[prefixLen - 1] !== prevInput[prefixLen - 1]) return false;
	if (logs[0] !== prevInput[0]) return false;
	for (let i = 1; i < prefixLen - 1; i++) {
		if (logs[i] !== prevInput[i]) return false;
	}
	return true;
}

function recordCacheEntry(
	logs: LogEntry[],
	entry: CollapseCacheEntry,
	cache: CollapseAiLogsCache | undefined
): void {
	exactCache.set(logs, entry);
	if (cache) {
		cache.last = entry;
	}
}

function collapseFromIndex(
	logs: LogEntry[],
	startIndex: number,
	result: LogEntry[],
	initialGroup: ResponseGroupAccum | null
): CollapseCacheEntry {
	let currentGroup = initialGroup;
	let beforeLastOutputLength = result.length;
	let beforeLastGroup = currentGroup;
	const lastIdx = logs.length - 1;

	for (let i = startIndex; i <= lastIdx; i++) {
		if (i === lastIdx) {
			beforeLastOutputLength = result.length;
			beforeLastGroup = currentGroup;
		}
		const log = logs[i];
		if (isStandaloneLog(log)) {
			// Flush the response group, then keep user, tool, thinking, diagnostic,
			// self-contained card, or cross-agent entries as their own entries.
			if (currentGroup) {
				result.push(finalizeResponseGroup(currentGroup));
				currentGroup = null;
			}
			result.push(log);
		} else {
			// A background/queued turn may change owners without a user row.
			// Never concatenate two providers into a bubble with one attribution.
			const provider = responseProviderOf(log);
			if (
				currentGroup &&
				provider !== undefined &&
				currentGroup.provider !== undefined &&
				provider !== currentGroup.provider
			) {
				result.push(finalizeResponseGroup(currentGroup));
				currentGroup = null;
			}
			// Accumulate the local agent's own response entries.
			currentGroup = appendToResponseGroup(currentGroup, log);
		}
	}

	const tailGroup = currentGroup;
	if (tailGroup) {
		result.push(finalizeResponseGroup(tailGroup));
	}

	return {
		input: logs,
		inputLength: logs.length,
		firstEntry: logs[0],
		lastEntry: logs[lastIdx],
		output: result,
		tailGroup,
		beforeLastOutputLength,
		beforeLastGroup,
	};
}

/**
 * Collapse a tab's logs into render groups for the AI transcript.
 *
 * Consecutive LOCAL response entries (the active agent's own stdout/ai/system
 * output for one turn) fold into ONE bubble per user message, so a turn made of
 * several streamed entries reads as a single reply. These kinds stay standalone:
 *   - `user` messages,
 *   - `tool` / `thinking` entries and `stderr` / `error` diagnostics,
 *   - self-contained cards (`isSelfContainedCard`): `!` command output, Agent
 *     Resilience outage markers, recovery prompts, tool-call cards. Each owns
 *     its own body and must not fold into a text group,
 *   - cross-agent (`@mention`) replies. Each cross-agent reply already streams
 *     into its own single entry and carries its own attribution header, so it
 *     must never fold into the local response group OR into a sibling
 *     cross-agent reply.
 *
 * Uses a WeakMap exact-input cache at module scope plus an optional
 * caller-owned incremental cache (`createCollapseAiLogsCache`) so tail-only
 * streaming updates (appending to or updating the last log entry while the
 * prefix is unchanged) perform incremental tail work and preserve object
 * references for all prior collapsed entries (keeping React.memo intact on
 * earlier LogItems) without strongly retaining closed transcripts at module
 * scope. Any non-tail mutation (delete, filter, prepend, clear, mid-list edit)
 * falls back cleanly to a full rebuild.
 *
 * Pure + exported so the grouping is unit-testable independent of the component.
 */
export function collapseAiResponseLogs(logs: LogEntry[], cache?: CollapseAiLogsCache): LogEntry[] {
	const len = logs.length;
	if (len === 0) {
		if (cache) cache.last = null;
		return EMPTY_LOGS;
	}

	const exact = exactCache.get(logs);
	if (
		exact &&
		exact.inputLength === len &&
		exact.firstEntry === logs[0] &&
		exact.lastEntry === logs[len - 1]
	) {
		if (cache) cache.last = exact;
		return exact.output;
	}

	const slot = cache?.last ?? null;
	if (slot) {
		const prevInput = slot.input;
		if (prevInput.length !== slot.inputLength) {
			cache!.last = null;
		} else if (len === slot.inputLength) {
			// Case 1: Tail-replace (same length, unchanged 0..len-2 prefix).
			const canMatchSingle = len !== 1 || logs[0].id === slot.firstEntry.id;
			if (canMatchSingle && prefixMatches(logs, prevInput, len - 1)) {
				if (logs[len - 1] === slot.lastEntry) {
					exactCache.set(logs, slot);
					return slot.output;
				}
				const prefixResult = slot.output.slice(0, slot.beforeLastOutputLength);
				const nextEntry = collapseFromIndex(logs, len - 1, prefixResult, slot.beforeLastGroup);
				recordCacheEntry(logs, nextEntry, cache);
				return nextEntry.output;
			}
		} else if (len > slot.inputLength && prefixMatches(logs, prevInput, slot.inputLength)) {
			// Case 2: Tail-append (longer array, unchanged 0..prevLen-1 prefix).
			// If the first appended entry is standalone (e.g. tool, thinking, user),
			// it flushes slot.tailGroup unmodified - keep the already-finalized tail
			// bubble in slot.output so its object reference stays === for React.memo.
			const firstAppendedIsStandalone = isStandaloneLog(logs[slot.inputLength]);
			if (slot.tailGroup !== null && firstAppendedIsStandalone && len === slot.inputLength + 1) {
				const lastLog = logs[slot.inputLength];
				const nextEntry: CollapseCacheEntry = {
					input: logs,
					inputLength: len,
					firstEntry: logs[0],
					lastEntry: lastLog,
					output: [...slot.output, lastLog],
					tailGroup: null,
					beforeLastOutputLength: slot.output.length - 1,
					beforeLastGroup: slot.tailGroup,
				};
				recordCacheEntry(logs, nextEntry, cache);
				return nextEntry.output;
			}
			const reopenTail = slot.tailGroup !== null && !firstAppendedIsStandalone;
			const prefixLen = reopenTail ? slot.output.length - 1 : slot.output.length;
			const prefixResult = slot.output.slice(0, prefixLen);
			const nextEntry = collapseFromIndex(
				logs,
				slot.inputLength,
				prefixResult,
				reopenTail ? slot.tailGroup : null
			);
			recordCacheEntry(logs, nextEntry, cache);
			return nextEntry.output;
		}
	}

	// Fallback: full rebuild (first call, clear/delete, prepend, or mid-list edit).
	const entry = collapseFromIndex(logs, 0, [], null);
	recordCacheEntry(logs, entry, cache);
	return entry.output;
}
