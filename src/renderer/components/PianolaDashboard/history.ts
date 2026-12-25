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
	/** Set for a program-loop tick, which is not about an ask. */
	loop?: ProgramLoopEntry;
}

export type HistoryFilter = 'all' | 'yours' | 'answered' | 'ignored';

const FILTERS: Record<Exclude<HistoryFilter, 'all'>, readonly PianolaOutcome[]> = {
	yours: [
		'waiting',
		'unconfirmed',
		'answered-by-you',
		'moved-on',
		'dismissed',
		'failed',
		'deciding',
	],
	answered: ['answered-by-rule', 'answered-by-pianola'],
	ignored: ['ignored'],
};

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
		/** Decisions "Needs you" still lists. A record alone cannot tell: a reply typed in the chat is not written back to every kind of record. */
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
		rows.push({
			id: record.id,
			record,
			agentName: session?.name ?? 'Closed agent',
			canOpen: !!session,
			...(rule ? { rule } : {}),
			at: Date.parse(record.timestamp),
			...explained,
			outcome: openIds.has(record.id)
				? explained.outcome === 'deciding'
					? 'waiting'
					: explained.outcome
				: explained.outcome === 'waiting'
					? 'moved-on'
					: explained.outcome,
			...(loop ? { loop } : {}),
		});
	}
	return rows;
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
			row.sent,
			row.loop?.programTitle,
		].some((text) => text?.toLowerCase().includes(needle));
	});
}
