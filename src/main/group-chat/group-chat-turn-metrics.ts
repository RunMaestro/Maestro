/**
 * @file group-chat-turn-metrics.ts
 * @description Measures one group chat turn: how long it ran, how many tokens
 * it burned, what it cost.
 *
 * Group chat turns never touch the renderer's agent pipeline - they are batch
 * processes spawned and reaped in the main process - so none of them reach the
 * per-turn stats row that ordinary AI tabs record. Without this, the only
 * timing a chat can report is the wall clock between its first and last
 * message, which counts every night the room sat idle as work.
 *
 * The lifecycle is one turn wide:
 *
 *   spawnGroupChatAgent()  -> beginGroupChatTurn(sessionId)
 *   process 'usage' event  -> recordGroupChatTurnUsage(sessionId, usage)
 *   history entry written  -> finishGroupChatTurn(groupChatId, participantName)
 *
 * Tokens accumulate in the shared `turnUsageLedger` keyed by the raw session
 * id, exactly as the renderer does for ordinary turns - `process.onUsage`
 * events are per-turn deltas, so they are summed, never max'd or overwritten.
 *
 * The finish side keys by participant instead, because the history entry knows
 * who answered and not which batch session did it. Participants run in
 * parallel, so a single "current turn" would hand one agent's tokens to
 * whichever finished first.
 */

import { REGEX_MODERATOR_SESSION } from '../constants';
import {
	beginSleepAwareSpan,
	sleepAwareElapsedMs,
	type SleepAwareSpan,
} from '../utils/sleep-tracker';
import { parseParticipantSessionId } from './session-parser';
import { recordTurnUsage, drainTurnUsage, type TurnUsage } from '../../shared/turnUsageLedger';
import type { UsageStats } from '../../shared/types';
import { resolveSessionRangeUsage, type AgentModelRef } from '../../shared/usageStats';
import { recordActivityCounter } from '../stats/record-activity';

/**
 * Name the router stamps on moderator history entries. The metrics key has to
 * match it byte for byte or a moderator turn is measured and then never claimed.
 */
export const GROUP_CHAT_MODERATOR_NAME = 'Moderator';

/** Tokens and dollars. A field is omitted when nothing measured it. */
interface GroupChatTurnSpend {
	tokenCount?: number;
	cost?: number;
	/** True when `cost` includes a rate-table estimate because a provider reported none. */
	costEstimated?: boolean;
}

/** What one finished turn contributes to its history entry. */
export interface GroupChatTurnMetrics extends GroupChatTurnSpend {
	elapsedTimeMs?: number;
}

interface InFlightTurn {
	sessionId: string;
	/** Who runs the turn. Decides its pricing and how its token counts are read. */
	agent?: AgentModelRef;
	/**
	 * Sleep-aware, not a bare `Date.now()`: a turn running when the machine
	 * suspends would otherwise bill the whole night to the agent, and the chat's
	 * working time is exactly the number that must not include it.
	 */
	span: SleepAwareSpan;
	/**
	 * Spend of earlier turns this one replaced before any history entry claimed
	 * it: a reply with no text, a routing retry, a recovery. Already priced, since
	 * the replaced turn may have run on another provider or model.
	 */
	carried?: GroupChatTurnSpend;
}

/**
 * Hard cap on tracked turns. Every entry is normally claimed by the history
 * entry that follows the turn, but a process that dies without producing one
 * (a crash, a timeout, a killed chat) would otherwise leak for the life of the
 * app. Map preserves insertion order, so the oldest entry is the one least
 * likely to still be running.
 */
const MAX_TRACKED_TURNS = 200;

/** turnKey -> the turn currently running for that participant. */
const inFlight = new Map<string, InFlightTurn>();

function turnKey(groupChatId: string, participantName: string): string {
	return `${groupChatId}::${participantName}`;
}

/**
 * Resolve a group chat session id to the participant it belongs to.
 *
 * Returns null for anything that is not a group chat turn, so callers can pass
 * raw session ids without pre-filtering.
 */
export function resolveGroupChatTurnKey(
	sessionId: string
): { groupChatId: string; participantName: string } | null {
	const participant = parseParticipantSessionId(sessionId);
	if (participant) return participant;

	const moderator = sessionId.match(REGEX_MODERATOR_SESSION);
	if (moderator) {
		return { groupChatId: moderator[1], participantName: GROUP_CHAT_MODERATOR_NAME };
	}

	return null;
}

/**
 * Start measuring a turn. Called from the single spawn choke point, so every
 * turn shape (moderator, participant, synthesis, recovery) is covered without
 * each site remembering to opt in.
 */
export function beginGroupChatTurn(sessionId: string, agent?: AgentModelRef): void {
	const key = resolveGroupChatTurnKey(sessionId);
	if (!key) return;

	// A respawn (recovery) replaces the turn in flight for that participant. The
	// abandoned one can no longer produce a history entry to claim its spend, so
	// the new turn takes it over: the money is gone whether or not a reply came.
	const mapKey = turnKey(key.groupChatId, key.participantName);
	const previous = inFlight.get(mapKey);
	const carried = previous ? drainTurnSpend(previous) : undefined;
	if (!previous && key.participantName === GROUP_CHAT_MODERATOR_NAME) {
		// A moderator turn is one round of the chat (leaderboard delegation
		// stats). A respawn retries the same round, so it is not counted again.
		recordActivityCounter('groupChatRounds');
	}

	if (inFlight.size >= MAX_TRACKED_TURNS) {
		const oldest = inFlight.keys().next();
		if (!oldest.done) {
			const stale = inFlight.get(oldest.value);
			if (stale) drainTurnUsage(stale.sessionId);
			inFlight.delete(oldest.value);
		}
	}

	inFlight.set(mapKey, { sessionId, agent, span: beginSleepAwareSpan(), carried });
}

/** The turn `sessionId` is running, or null when it is not the one in flight. */
function findTurn(sessionId: string): InFlightTurn | null {
	const key = resolveGroupChatTurnKey(sessionId);
	if (!key) return null;
	const turn = inFlight.get(turnKey(key.groupChatId, key.participantName));
	return turn?.sessionId === sessionId ? turn : null;
}

/** Provider running this session's turn, for reading its usage events. */
export function getGroupChatTurnAgentType(sessionId: string): string | undefined {
	return findTurn(sessionId)?.agent?.toolType ?? undefined;
}

/**
 * Fold one usage event into the turn's running total.
 *
 * Safe to call for every group chat usage event - a session with no turn in
 * flight is ignored rather than opening one, so a late event from an abandoned
 * process cannot resurrect it.
 */
export function recordGroupChatTurnUsage(sessionId: string, usage: UsageStats): void {
	if (!findTurn(sessionId)) return;

	recordTurnUsage(sessionId, usage);
}

/**
 * Tokens and cost of a finished turn, read the way the Usage Dashboard reads
 * them. Codex and Antigravity report tokens but no cost, so theirs comes from
 * the rate table; Codex also counts cache reads inside input, which a plain sum
 * of the buckets would count twice.
 */
function priceTurn(usage: TurnUsage, agent: AgentModelRef | undefined) {
	return resolveSessionRangeUsage(
		{ ...usage, pricedQueries: 1, agentType: agent?.toolType ?? undefined },
		agent
	);
}

/** Take a turn's spend off the ledger, with whatever it carried from turns it replaced. */
function drainTurnSpend(turn: InFlightTurn): GroupChatTurnSpend {
	const spend: GroupChatTurnSpend = { ...turn.carried };
	const usage = drainTurnUsage(turn.sessionId);
	if (!usage) return spend;

	const { totalTokens, costUsd, estimated } = priceTurn(usage, turn.agent);
	if (totalTokens > 0) spend.tokenCount = (spend.tokenCount ?? 0) + totalTokens;
	if (costUsd > 0) spend.cost = (spend.cost ?? 0) + costUsd;
	if (estimated) spend.costEstimated = true;
	return spend;
}

/**
 * Close out a participant's turn and report what it cost.
 *
 * Fields are omitted rather than zeroed when nothing was measured: a turn that
 * reported no usage is UNKNOWN, and a zero would make it look free forever.
 * Returns an empty object when there is no turn in flight, so a caller can
 * spread it unconditionally.
 */
export function finishGroupChatTurn(
	groupChatId: string,
	participantName: string
): GroupChatTurnMetrics {
	const mapKey = turnKey(groupChatId, participantName);
	const turn = inFlight.get(mapKey);
	if (!turn) return {};
	inFlight.delete(mapKey);

	return { elapsedTimeMs: sleepAwareElapsedMs(turn.span), ...drainTurnSpend(turn) };
}

/** Number of turns being measured. Test/diagnostic helper. */
export function getGroupChatTurnCount(): number {
	return inFlight.size;
}

/** Reset in-flight turns. Tests only. */
export function resetGroupChatTurnMetricsForTests(): void {
	for (const turn of inFlight.values()) drainTurnUsage(turn.sessionId);
	inFlight.clear();
}
