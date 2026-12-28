import type { LogEntry } from '../../../types';

/**
 * Result of nesting subagent tool logs under their spawning parent.
 *
 * `logs` is the flat render list with adopted children removed; `childrenByParentId`
 * maps a parent tool log's `id` to the child entries the transcript should render
 * indented beneath it.
 */
export interface SubagentToolGrouping {
	logs: LogEntry[];
	childrenByParentId: Map<string, LogEntry[]>;
}

/**
 * The listener builds tool log ids as `tool-${toolCallId}`, so a child's
 * `metadata.parentToolUseId` maps to its parent entry's id by the same rule.
 */
export const parentLogIdFor = (parentToolUseId: string): string => `tool-${parentToolUseId}`;

/**
 * Nest subagent tool logs under the parent tool entry that spawned them:
 * claude-code's Task call, or the `Subagent` entry main emits for a Grok child
 * reported by session lineage (`subagentToolCallOf` in
 * `shared/maestro-lib/turns/turn-events.ts`). A Grok child has no spawning call,
 * so its tools name the entry keyed by the child session; one child's tools can
 * never attach to another's entry, and lineage the capture did not admit carries
 * no parent at all and stays flat.
 *
 * A tool entry carrying `metadata.parentToolUseId` is adopted by the tool entry
 * whose id is `tool-${parentToolUseId}`, and is dropped from the flat list so it
 * renders only once, indented under that parent.
 *
 * Orphans render flat exactly as before: an entry whose parent is not in the log
 * (transcript trimmed, parser started mid-stream) keeps its own top-level slot.
 * Entries without `parentToolUseId` - agents that report no subagents and every
 * log written before this field existed - are untouched.
 *
 * Nesting is one level deep: `LogItem` renders adopted children as flat badges
 * and does not recurse into their own children. claude-code subagents are not
 * given the Task tool, so a grandchild does not arise in practice; if one ever
 * did we must not adopt it under an already-adopted child, or it would be pulled
 * out of the flat list and never rendered. So adoption targets only top-level
 * tool entries: any deeper descendant keeps its own top-level slot (visible)
 * rather than vanishing. A Grok grandchild does arise (a child may spawn
 * children): its `Subagent` entry nests under its parent child's entry, and its
 * own tools keep their top-level slots by the same rule.
 *
 * Pure + exported so the grouping is unit-testable independent of the component.
 */
const EMPTY_CHILDREN_MAP = new Map<string, LogEntry[]>();

interface SubagentGroupCacheEntry {
	input: LogEntry[];
	inputLength: number;
	firstEntry: LogEntry;
	lastEntry: LogEntry;
	hasSubagent: boolean;
	result: SubagentToolGrouping;
}

/**
 * Caller-owned incremental cache passed to `groupSubagentToolLogs` by a
 * mounted transcript view (e.g. `TerminalOutput`). Avoids strongly retaining
 * closed transcripts at module scope.
 */
export interface SubagentToolLogsCache {
	last: SubagentGroupCacheEntry | null;
}

export function createSubagentToolLogsCache(): SubagentToolLogsCache {
	return { last: null };
}

const exactCache = new WeakMap<LogEntry[], SubagentGroupCacheEntry>();

function prefixMatches(logs: LogEntry[], prevInput: LogEntry[], prefixLen: number): boolean {
	if (prefixLen === 0) return true;
	if (logs[prefixLen - 1] !== prevInput[prefixLen - 1]) return false;
	if (logs[0] !== prevInput[0]) return false;
	for (let i = 1; i < prefixLen - 1; i++) {
		if (logs[i] !== prevInput[i]) return false;
	}
	return true;
}

function isSubagentOrTool(log: LogEntry): boolean {
	return log.source === 'tool' || Boolean(log.metadata?.parentToolUseId);
}

function recordCache(
	logs: LogEntry[],
	hasSubagent: boolean,
	result: SubagentToolGrouping,
	cache: SubagentToolLogsCache | undefined
): void {
	const entry: SubagentGroupCacheEntry = {
		input: logs,
		inputLength: logs.length,
		firstEntry: logs[0],
		lastEntry: logs[logs.length - 1],
		hasSubagent,
		result,
	};
	exactCache.set(logs, entry);
	if (cache) {
		cache.last = entry;
	}
}

export function groupSubagentToolLogs(
	logs: LogEntry[],
	cache?: SubagentToolLogsCache
): SubagentToolGrouping {
	const len = logs.length;
	if (len === 0) {
		if (cache) cache.last = null;
		return { logs, childrenByParentId: EMPTY_CHILDREN_MAP };
	}

	const exact = exactCache.get(logs);
	if (
		exact &&
		exact.inputLength === len &&
		exact.firstEntry === logs[0] &&
		exact.lastEntry === logs[len - 1]
	) {
		if (cache) cache.last = exact;
		return exact.result;
	}

	// Incremental fast path for tail streaming updates that do not add or mutate
	// tool/subagent entries: preserves `childrenByParentId` Map and child array
	// references so parent tool LogItems keep React.memo intact during streaming.
	const slot = cache?.last ?? null;
	if (slot) {
		const prevInput = slot.input;
		if (prevInput.length !== slot.inputLength) {
			cache!.last = null;
		} else if (len === slot.inputLength) {
			const canMatchSingle = len !== 1 || logs[0].id === slot.firstEntry.id;
			if (canMatchSingle && prefixMatches(logs, prevInput, len - 1)) {
				if (logs[len - 1] === slot.lastEntry) {
					exactCache.set(logs, slot);
					return slot.result;
				}
				if (!isSubagentOrTool(slot.lastEntry) && !isSubagentOrTool(logs[len - 1])) {
					const nextLogs = slot.hasSubagent
						? [...slot.result.logs.slice(0, -1), logs[len - 1]]
						: logs;
					const nextResult: SubagentToolGrouping = {
						logs: nextLogs,
						childrenByParentId: slot.result.childrenByParentId,
					};
					recordCache(logs, slot.hasSubagent, nextResult, cache);
					return nextResult;
				}
			}
		} else if (len > slot.inputLength && prefixMatches(logs, prevInput, slot.inputLength)) {
			let tailHasSubagentOrTool = false;
			for (let i = slot.inputLength; i < len; i++) {
				if (isSubagentOrTool(logs[i])) {
					tailHasSubagentOrTool = true;
					break;
				}
			}
			if (!tailHasSubagentOrTool) {
				const nextLogs = slot.hasSubagent
					? slot.result.logs.concat(logs.slice(slot.inputLength))
					: logs;
				const nextResult: SubagentToolGrouping = {
					logs: nextLogs,
					childrenByParentId: slot.result.childrenByParentId,
				};
				recordCache(logs, slot.hasSubagent, nextResult, cache);
				return nextResult;
			}
		}
	}

	// Fast path: no subagent activity in this transcript (the common case for
	// every non-claude agent), so skip the second pass and the allocations.
	const hasSubagentEntry = logs.some((log) => log.metadata?.parentToolUseId);
	if (!hasSubagentEntry) {
		const result: SubagentToolGrouping = { logs, childrenByParentId: EMPTY_CHILDREN_MAP };
		recordCache(logs, false, result, cache);
		return result;
	}

	const toolLogIds = new Set<string>();
	for (const log of logs) {
		if (log.source === 'tool') {
			toolLogIds.add(log.id);
		}
	}

	const childrenByParentId = new Map<string, LogEntry[]>();
	const adoptedIds = new Set<string>();
	const result: LogEntry[] = [];

	for (const log of logs) {
		const parentToolUseId = log.metadata?.parentToolUseId;
		const parentLogId = parentToolUseId ? parentLogIdFor(parentToolUseId) : undefined;

		// Adopt only when the parent is a real, top-level tool entry in this log
		// AND is not the entry itself (a self-referential id would otherwise
		// vanish). Refusing to adopt under an already-adopted child keeps deeper
		// descendants in the flat list instead of dropping them (see note above);
		// logs are chronological, so a child is always seen before its own child.
		if (
			parentLogId &&
			parentLogId !== log.id &&
			toolLogIds.has(parentLogId) &&
			!adoptedIds.has(parentLogId)
		) {
			adoptedIds.add(log.id);
			const siblings = childrenByParentId.get(parentLogId);
			if (siblings) {
				siblings.push(log);
			} else {
				childrenByParentId.set(parentLogId, [log]);
			}
			continue;
		}

		result.push(log);
	}

	const grouping: SubagentToolGrouping = { logs: result, childrenByParentId };
	recordCache(logs, true, grouping, cache);
	return grouping;
}
