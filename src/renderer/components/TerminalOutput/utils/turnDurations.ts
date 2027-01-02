import type { LogEntry } from '../../../types';
import { isSelfContainedCard } from '../../../utils/logEntries';

/**
 * How long the agent took on each turn, keyed by the id of the transcript row
 * that should carry the badge.
 *
 * "How long did the agent take on that?" is a property of a TURN, not of any one
 * entry: it runs from the user's message to the last thing the agent emitted
 * before the next one. Nothing on disk records it - the live `thinkingStartTime`
 * is cleared the moment a turn ends and never survives a reload - so it is
 * derived here from the timestamps the transcript already carries.
 *
 * The end mark is the last NON-user entry of the turn rather than the reply's own
 * timestamp: a response group keeps its FIRST entry's timestamp (see
 * `collapseAiResponseLogs`), and tool and thinking entries land between the send
 * and the answer. Taking the latest of them all is the closest the transcript
 * gets to "when the agent stopped working".
 *
 * The badge hangs on the LAST agent reply of the turn, so a turn broken up by
 * tool cards reports one elapsed time at the bottom instead of a climbing count
 * on every fragment.
 *
 * The branching here MIRRORS `collapseAiResponseLogs`: a response group renders
 * under its FIRST entry's id, and the kinds that stay standalone there stay
 * standalone here. Change one and this map points at rows that do not exist.
 */
const EMPTY_DURATIONS = new Map<string, number>();

interface TurnDurationState {
	turnStartedAt: number | null;
	turnEndedAt: number;
	turnReplyId: string | null;
	groupFirstId: string | null;
	/** The open group's owner: null is unattributed agent output, undefined is none yet. */
	groupProvider: LogEntry['turnProvider'] | null | undefined;
}

interface TurnDurationCacheEntry {
	input: LogEntry[];
	inputLength: number;
	firstEntry: LogEntry;
	lastEntry: LogEntry;
	/** Completed map including the flushed tail turn. */
	output: Map<string, number>;
	/** Final turn's (replyId, duration) written on top of closedDurations, if any. */
	tailReplyId: string | null;
	tailDuration: number | null;
	/** Turns closed strictly before the end of `input` (excluding the open tail turn). */
	closedDurations: Map<string, number>;
	tailState: TurnDurationState;
	/** Turns closed strictly before `input[inputLength - 1]`. */
	beforeLastClosedDurations: Map<string, number>;
	beforeLastState: TurnDurationState;
}

/**
 * Caller-owned incremental cache passed to `computeTurnDurations` by a
 * mounted transcript view (e.g. `TerminalOutput`). Avoids strongly retaining
 * closed transcripts at module scope.
 */
export interface TurnDurationsCache {
	last: TurnDurationCacheEntry | null;
}

export function createTurnDurationsCache(): TurnDurationsCache {
	return { last: null };
}

const exactCache = new WeakMap<LogEntry[], TurnDurationCacheEntry>();

function prefixMatches(logs: LogEntry[], prevInput: LogEntry[], prefixLen: number): boolean {
	if (prefixLen === 0) return true;
	if (logs[prefixLen - 1] !== prevInput[prefixLen - 1]) return false;
	if (logs[0] !== prevInput[0]) return false;
	for (let i = 1; i < prefixLen - 1; i++) {
		if (logs[i] !== prevInput[i]) return false;
	}
	return true;
}

function recordCache(
	logs: LogEntry[],
	entry: TurnDurationCacheEntry,
	cache: TurnDurationsCache | undefined
): void {
	exactCache.set(logs, entry);
	if (cache) {
		cache.last = entry;
	}
}

function stepTurnState(
	log: LogEntry,
	state: TurnDurationState,
	closedDurations: Map<string, number>,
	cowClosed: { cloned: boolean; map: Map<string, number> }
): void {
	const ensureMutable = (): Map<string, number> => {
		if (!cowClosed.cloned) {
			cowClosed.map = new Map(closedDurations);
			cowClosed.cloned = true;
		}
		return cowClosed.map;
	};

	const flushGroup = () => {
		if (state.groupFirstId !== null) {
			state.turnReplyId = state.groupFirstId;
			state.groupFirstId = null;
		}
		state.groupProvider = undefined;
	};

	const closeTurn = () => {
		if (
			state.turnReplyId !== null &&
			state.turnStartedAt !== null &&
			state.turnEndedAt >= state.turnStartedAt
		) {
			ensureMutable().set(state.turnReplyId, state.turnEndedAt - state.turnStartedAt);
		}
		state.turnReplyId = null;
	};

	if (log.source === 'user') {
		flushGroup();
		closeTurn();
		state.turnStartedAt = log.timestamp;
		state.turnEndedAt = log.timestamp;
	} else if (
		log.source === 'tool' ||
		log.source === 'thinking' ||
		log.source === 'stderr' ||
		log.source === 'error' ||
		isSelfContainedCard(log)
	) {
		// Standalone rows that are not the turn's answer: they move the end mark
		// without taking the badge.
		flushGroup();
		state.turnEndedAt = Math.max(state.turnEndedAt, log.timestamp);
	} else if (log.metadata?.crossAgent) {
		// A cross-agent reply is its own attributed bubble, and it IS an answer
		// for this turn, so it can take the badge.
		flushGroup();
		state.turnEndedAt = Math.max(state.turnEndedAt, log.timestamp);
		state.turnReplyId = log.id;
	} else {
		// A provider change splits the response group the same way
		// collapseAiResponseLogs splits the bubble, so the badge follows the row.
		const provider =
			log.turnProvider ?? (log.source === 'stdout' || log.source === 'ai' ? null : undefined);
		if (
			provider !== undefined &&
			state.groupProvider !== undefined &&
			provider !== state.groupProvider
		)
			flushGroup();
		if (provider !== undefined) state.groupProvider = provider;
		// Accumulate the local agent's own response entries.
		state.turnEndedAt = Math.max(state.turnEndedAt, log.timestamp);
		if (state.groupFirstId === null) state.groupFirstId = log.id;
	}
}

function computeFromIndex(
	logs: LogEntry[],
	startIndex: number,
	initialClosed: Map<string, number>,
	initialState: TurnDurationState,
	prevSlot: TurnDurationCacheEntry | null
): TurnDurationCacheEntry {
	const state: TurnDurationState = { ...initialState };
	const cowClosed = { cloned: startIndex === 0, map: initialClosed };
	let beforeLastClosedDurations = initialClosed;
	let beforeLastState: TurnDurationState = { ...initialState };
	const lastIdx = logs.length - 1;

	for (let i = startIndex; i <= lastIdx; i++) {
		if (i === lastIdx) {
			beforeLastClosedDurations = cowClosed.map;
			beforeLastState = { ...state };
			// Reset COW flag before processing the last entry so if logs[lastIdx]
			// closes a turn, it clones rather than mutating beforeLastClosedDurations.
			cowClosed.cloned = false;
		}
		stepTurnState(logs[i], state, cowClosed.map, cowClosed);
	}

	const closedDurations = cowClosed.map;
	const tailReplyId = state.groupFirstId ?? state.turnReplyId;
	const tailDuration =
		tailReplyId !== null && state.turnStartedAt !== null && state.turnEndedAt >= state.turnStartedAt
			? state.turnEndedAt - state.turnStartedAt
			: null;

	// If no turn closed and the tail turn's (replyId, duration) matches the
	// previous output (the common case when streaming appends text to the last
	// chunk without changing its timestamp), reuse the exact Map reference!
	let output: Map<string, number>;
	if (
		prevSlot &&
		!cowClosed.cloned &&
		closedDurations === prevSlot.closedDurations &&
		tailReplyId === prevSlot.tailReplyId &&
		tailDuration === prevSlot.tailDuration
	) {
		output = prevSlot.output;
	} else if (tailReplyId !== null && tailDuration !== null) {
		output = new Map(closedDurations);
		output.set(tailReplyId, tailDuration);
	} else {
		output = closedDurations;
	}

	return {
		input: logs,
		inputLength: logs.length,
		firstEntry: logs[0],
		lastEntry: logs[lastIdx],
		output,
		tailReplyId,
		tailDuration,
		closedDurations,
		tailState: state,
		beforeLastClosedDurations,
		beforeLastState,
	};
}

export function computeTurnDurations(
	logs: LogEntry[],
	cache?: TurnDurationsCache
): Map<string, number> {
	const len = logs.length;
	if (len === 0) {
		if (cache) cache.last = null;
		return EMPTY_DURATIONS;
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
			const canMatchSingle = len !== 1 || logs[0].id === slot.firstEntry.id;
			if (canMatchSingle && prefixMatches(logs, prevInput, len - 1)) {
				if (logs[len - 1] === slot.lastEntry) {
					exactCache.set(logs, slot);
					return slot.output;
				}
				const nextEntry = computeFromIndex(
					logs,
					len - 1,
					slot.beforeLastClosedDurations,
					slot.beforeLastState,
					slot
				);
				recordCache(logs, nextEntry, cache);
				return nextEntry.output;
			}
		} else if (len > slot.inputLength && prefixMatches(logs, prevInput, slot.inputLength)) {
			const nextEntry = computeFromIndex(
				logs,
				slot.inputLength,
				slot.closedDurations,
				slot.tailState,
				slot
			);
			recordCache(logs, nextEntry, cache);
			return nextEntry.output;
		}
	}

	const entry = computeFromIndex(
		logs,
		0,
		new Map<string, number>(),
		{
			turnStartedAt: null,
			turnEndedAt: 0,
			turnReplyId: null,
			groupFirstId: null,
			groupProvider: undefined,
		},
		null
	);
	recordCache(logs, entry, cache);
	return entry.output;
}
