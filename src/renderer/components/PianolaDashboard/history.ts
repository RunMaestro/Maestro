/**
 * The decision log as rows a person can read: who asked, what came of it, why,
 * and which rule was involved. PURE.
 */

import {
	explainDecision,
	type PianolaDecisionExplanation,
	type PianolaOutcome,
} from '../../../shared/pianola/decision-explain';
import type { PianolaProgram } from '../../../shared/pianola/pianola-programs';
import type { PianolaDecisionRecord } from '../../../shared/pianola/storage';
import type { PianolaRule } from '../../../shared/pianola/types';
import type { Session } from '../../types';
import { logLeavesOpen } from './needs';
import { ruleTitle } from './ruleText';

/** A program-loop tick: which program, and what the loop did. */
export interface ProgramLoopEntry {
	programTitle: string;
	action: string;
}

export interface HistoryRow extends PianolaDecisionExplanation {
	id: string;
	record: PianolaDecisionRecord;
	agentName: string;
	/** The agent and chat still exist, so the row can open them. */
	canOpen: boolean;
	/** The matched rule, while it still exists. */
	rule?: PianolaRule;
	/** Epoch ms of the decision. */
	at: number;
	/** The reply as a person reads it: who said what, or that nobody did. */
	reply?: string;
	/** High risk, and neither the log nor the chat shows an answer. */
	unaccounted: boolean;
	/** The chat went on without it, so sending it now would answer something else. */
	movedOn: boolean;
	/** Set for a program-loop tick, which is not about a question. */
	loop?: ProgramLoopEntry;
}

export type HistoryFilter = 'all' | 'yours' | 'answered' | 'undelivered' | 'ignored';

export const HISTORY_FILTER_OUTCOMES: Record<
	Exclude<HistoryFilter, 'all'>,
	readonly PianolaOutcome[]
> = {
	yours: ['waiting', 'unconfirmed', 'answered-by-you', 'moved-on', 'dismissed', 'deciding'],
	answered: ['answered-by-rule', 'answered-by-pianola', 'answered-by-you'],
	undelivered: ['failed', 'unconfirmed'],
	ignored: ['ignored'],
};

const FILTERS = HISTORY_FILTER_OUTCOMES;

/** Reason prefix of the program loop's per-tick decision records. */
const PROGRAM_LOOP_PREFIX = 'program-loop:';

/**
 * The program and action of a program-loop record. Its reason reads
 * `program-loop: <programId> <action>`; the program is matched by the record's
 * `projectPath` (the program root) first, then by that id.
 */
function describeProgramLoop(
	record: PianolaDecisionRecord,
	programs: readonly PianolaProgram[]
): ProgramLoopEntry {
	const text = record.decision.reason.slice(PROGRAM_LOOP_PREFIX.length).trim();
	const token = text.split(/\s/, 1)[0] ?? '';
	const afterToken = text.slice(token.length).trim();
	const program =
		(record.projectPath ? programs.find((p) => p.root === record.projectPath) : undefined) ??
		programs.find((p) => p.id === token);
	if (program)
		return {
			programTitle: program.title,
			action: token === program.id && afterToken ? afterToken : text,
		};
	return afterToken
		? { programTitle: token, action: afterToken }
		: { programTitle: 'Program loop', action: text };
}

/** The second line of a row: what was said, by whom. */
function describeReply(
	outcome: PianolaOutcome,
	{ sent, unsent }: PianolaDecisionExplanation,
	rule: PianolaRule | undefined,
	typed: string | undefined
): string | undefined {
	const by = rule ? `"${ruleTitle(rule)}"` : 'A deleted rule';
	switch (outcome) {
		case 'answered-by-you':
			return `You answered: ${sent}`;
		case 'answered-by-rule':
			return `${by} answered: ${sent}`;
		case 'answered-by-pianola':
			return `Judged from your decision profile. Answered: ${sent}`;
		case 'failed':
			return typed
				? `Not delivered: ${unsent}. Answered in the chat later: ${typed}`
				: `${by} tried to answer: ${unsent}`;
		case 'unconfirmed':
			return sent ? `Sent, but nobody knows whether it arrived: ${sent}` : undefined;
		case 'dismissed':
			return 'You closed it without a reply.';
		case 'ignored':
			return `${by} does nothing with these. The agent was not answered.`;
		case 'moved-on':
			return typed
				? `Answered in the chat: ${typed}`
				: 'No answer on record. The chat has moved on.';
		default:
			return undefined;
	}
}

/** The same for a turn Pianola decided while it keeps the agents moving. */
function describeDriven(
	{ drive, decision }: PianolaDecisionRecord,
	outcome: PianolaOutcome
): string | undefined {
	if (outcome === 'finished') return drive?.proof?.replace(/`/g, '') ?? drive?.reason;
	return drive && outcome === 'answered-by-pianola' && decision.action === 'auto_answer'
		? `Told it: ${decision.answer}`
		: undefined;
}

/** Newest first. Consecutive identical ticks of one program loop fold into the newest. */
export function deriveHistory(
	decisions: readonly PianolaDecisionRecord[],
	sessions: readonly Session[],
	{
		rules = [],
		programs = [],
		openIds = new Set(),
	}: {
		rules?: readonly PianolaRule[];
		programs?: readonly PianolaProgram[];
		/** Decisions "Only you" still lists. A record alone cannot tell: a reply typed in the chat is not written back to every kind of record. */
		openIds?: ReadonlySet<string>;
	} = {}
): HistoryRow[] {
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
	const lastLoopAction = new Map<string, string>();
	const rows: HistoryRow[] = [];
	const newestFirst = [...decisions].sort(
		(a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)
	);
	for (const record of newestFirst) {
		const session = byId.get(record.agentId);
		if (session?.isPianola) continue;
		const loop = record.decision.reason.startsWith(PROGRAM_LOOP_PREFIX)
			? describeProgramLoop(record, programs)
			: undefined;
		if (loop) {
			if (lastLoopAction.get(loop.programTitle) === loop.action) continue;
			lastLoopAction.set(loop.programTitle, loop.action);
		}
		const rule = record.decision.matchedRuleId
			? ruleById.get(record.decision.matchedRuleId)
			: undefined;
		const explained = explainDecision(record, rule ? ruleTitle(rule) : undefined);
		const open = openIds.has(record.id);
		const outcome: PianolaOutcome = open
			? explained.outcome === 'deciding'
				? 'waiting'
				: explained.outcome
			: explained.outcome === 'waiting'
				? 'moved-on'
				: explained.outcome;
		const at = Date.parse(record.timestamp);
		// The log does not see a reply typed in the chat, but the chat does.
		const typed =
			outcome === 'moved-on' || outcome === 'failed'
				? session?.aiTabs
						?.find((tab) => tab.id === record.tabId)
						?.logs.find((log) => log.source === 'user' && log.timestamp >= at)?.text
				: undefined;
		rows.push({
			id: record.id,
			record,
			agentName: session?.name ?? 'Closed agent',
			canOpen: !!session,
			...(rule ? { rule } : {}),
			at,
			...explained,
			outcome,
			...(loop
				? {}
				: {
						reply:
							describeDriven(record, outcome) ?? describeReply(outcome, explained, rule, typed),
					}),
			unaccounted: outcome === 'moved-on' && !typed && logLeavesOpen(record),
			movedOn: !open && (outcome === 'moved-on' || outcome === 'failed'),
			...(loop ? { loop } : {}),
		});
	}
	return rows;
}

/** What Pianola did on its own lately, for the line under the headline. */
export function recentActivity(
	rows: readonly HistoryRow[],
	since: number
): { byRules: number; judged: number; undelivered: number; ignored: number } {
	const recent = rows.filter((row) => !row.loop && row.at >= since);
	const having = (...outcomes: PianolaOutcome[]): number =>
		recent.filter((row) => outcomes.includes(row.outcome)).length;
	return {
		byRules: having('answered-by-rule'),
		judged: having('answered-by-pianola'),
		undelivered: having('failed', 'unconfirmed'),
		ignored: having('ignored'),
	};
}

export function filterHistory(
	rows: readonly HistoryRow[],
	filter: HistoryFilter,
	query: string
): HistoryRow[] {
	const needle = query.trim().toLowerCase();
	return rows.filter((row) => {
		if (filter !== 'all' && (row.loop || !FILTERS[filter].includes(row.outcome))) return false;
		if (!needle) return true;
		const { classification } = row.record;
		return [
			row.agentName,
			classification.questionText ?? classification.topic,
			row.reply,
			row.loop?.programTitle,
		].some((text) => text?.toLowerCase().includes(needle));
	});
}
