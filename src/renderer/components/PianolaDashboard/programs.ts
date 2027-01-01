/**
 * Programs and task plans: what they ask of the user, what is running, and what
 * has been verified. PURE projection of the portfolio brief.
 */

import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import type {
	PianolaAsk,
	PianolaAskOption,
	PianolaAskSeverity,
	PianolaBrief,
	PianolaBriefGoal,
	PianolaBriefItem,
	PianolaBriefProgram,
	PianolaBriefVerified,
	PianolaBriefWaiting,
	PianolaProgram,
} from '../../../shared/pianola/pianola-programs';
import { stripMarkdown } from '../../../shared/markdown';
import type { LogEntry, Session } from '../../types';
import { isTranscriptElsewhere } from '../../utils/transcriptParking';
import { isReply, type UnreadChat } from './needs';

export interface PortfolioSnapshot {
	brief: PianolaBrief | null;
	asks: readonly PianolaAsk[];
	programs: readonly PianolaProgram[];
}

/** `paused` by the user, or `stopped` because nothing moves it along. */
export type ProgramHalt = 'paused' | 'stopped';

/** An open founder ask, with what Pianola needs the user to decide. */
export interface AskRow {
	id: string;
	title: string;
	detail: string;
	severity: PianolaAskSeverity;
	requestedAction?: string;
	/** Ready-made answers, in the order the agent gave them. */
	options?: PianolaAskOption[];
	programId?: string;
	programTitle?: string;
	halt?: ProgramHalt;
	/** Who asked, while that agent still exists. */
	agentId?: string;
	tabId?: string;
	/** Epoch ms the ask was opened. */
	since: number;
	/** The version shown, sent with the answer so it cannot settle a newer question. */
	updatedAt: string;
}

/** A plan task that stopped and needs the user. */
export interface StuckTaskRow {
	key: string;
	kind: 'needs_review' | 'failed';
	title: string;
	/** Why it stopped. */
	detail?: string;
	/** The agent's last word on it, as plain text. */
	result?: string;
	/** Named checks that still have to pass. While set, nobody can accept it by hand. */
	awaitingChecks?: string[];
	/** The instructions it ran with. */
	prompt?: string;
	/** Set while the agent still exists. */
	agentId?: string;
	tabId?: string;
	agentName?: string;
	programId?: string;
	halt?: ProgramHalt;
	programTitle?: string;
	planId?: string;
	taskId?: string;
	since: number;
}

/** A plan task in flight on an agent. */
export interface RunningTaskRow {
	key: string;
	title: string;
	planTitle: string;
	fixing: boolean;
	/** Set while the agent still exists, for opening its chat. */
	agentId?: string;
	tabId?: string;
	agentName?: string;
}

/** A verified plan task: done, with a passed independent-validation check. */
export interface ResultRow {
	key: string;
	taskTitle: string;
	planTitle: string;
	checkName: string;
	/** Epoch ms the proving check completed. */
	completedAt: number;
	runId?: string;
	canMergeReviewed?: boolean;
	merged?: boolean;
	reviewedCommit?: string;
	branch?: string;
	baseBranch?: string;
}

/** Rows of one program. `programTitle` is absent for rows outside any program. */
export interface ProgramGroup<T> {
	key: string;
	programTitle?: string;
	rows: T[];
}

export interface PortfolioData {
	programs: PianolaBriefProgram[];
	/** Active and recently completed multi-step plans rendered as live Goal DAG cards on Now. */
	goals: PianolaBriefGoal[];
	/** Open founder asks, most severe first, then oldest first. */
	asks: AskRow[];
	stuckTasks: StuckTaskRow[];
	/** Planned tasks that have not started. */
	waiting: PianolaBriefWaiting[];
	/** Browser only: chats of stopped tasks whose text must be fetched first. */
	unread: UnreadChat[];
	running: ProgramGroup<RunningTaskRow>[];
	results: ProgramGroup<ResultRow>[];
}

const SEVERITY_RANK: Record<PianolaAskSeverity, number> = {
	critical: 0,
	high: 1,
	medium: 2,
	low: 3,
};

/** A row tagged with the program it belongs to, ready for `groupByProgram`. */
interface ProgramTagged<T> {
	row: T;
	programId?: string;
	/** Title carried by the source item, used when no program record names it. */
	programTitle?: string;
}

/**
 * Bucket rows by program: one group per program (ordered by title, ignoring
 * leading emojis), then rows outside any program last, untitled. Input order is
 * kept within each group.
 */
function groupByProgram<T>(
	items: readonly ProgramTagged<T>[],
	titleById: ReadonlyMap<string, string>
): ProgramGroup<T>[] {
	const byProgram = new Map<string, ProgramGroup<T>>();
	const loose: T[] = [];
	for (const { row, programId, programTitle } of items) {
		if (programId === undefined) {
			loose.push(row);
			continue;
		}
		const group = byProgram.get(programId);
		if (group) group.rows.push(row);
		else
			byProgram.set(programId, {
				key: programId,
				programTitle: titleById.get(programId) ?? programTitle ?? programId,
				rows: [row],
			});
	}
	const groups = [...byProgram.values()].sort((a, b) =>
		compareNamesIgnoringEmojis(a.programTitle ?? '', b.programTitle ?? '')
	);
	if (loose.length > 0) groups.push({ key: 'no-program', rows: loose });
	return groups;
}

/**
 * Verified tasks grouped by program, newest first within each program. Reads
 * only the brief's `verified` list: a task counts as verified when the backend
 * says so (done + passed independent-validation check), never from plan status.
 */
export function deriveResults(
	verified: readonly PianolaBriefVerified[],
	titleById: ReadonlyMap<string, string> = new Map()
): ProgramGroup<ResultRow>[] {
	const rows = verified.map((entry) => ({
		row: {
			key: `${entry.planId}:${entry.taskId}`,
			taskTitle: entry.taskTitle,
			planTitle: entry.planTitle,
			checkName: entry.checkName,
			completedAt: Date.parse(entry.completedAt),
			...(entry.runId ? { runId: entry.runId } : {}),
			...(entry.canMergeReviewed ? { canMergeReviewed: true } : {}),
			...(entry.merged ? { merged: true } : {}),
			...(entry.reviewedCommit ? { reviewedCommit: entry.reviewedCommit } : {}),
			...(entry.branch ? { branch: entry.branch } : {}),
			...(entry.baseBranch ? { baseBranch: entry.baseBranch } : {}),
		},
		programId: entry.programId,
		programTitle: entry.programTitle,
	}));
	rows.sort((a, b) => b.row.completedAt - a.row.completedAt);
	return groupByProgram(rows, titleById);
}

/** Why nothing follows after a card of this program is settled, or undefined while it runs. */
const haltOf = (
	programs: readonly PianolaBriefProgram[] | undefined,
	id: string | undefined
): ProgramHalt | undefined => {
	const program = programs?.find((entry) => entry.id === id);
	if (!program) return undefined;
	if (program.status !== 'active') return 'paused';
	return program.loop.supervised ? undefined : 'stopped';
};

/** How many of a program's cards wait on the user, counted the way "Only you" lists them. */
export const programNeeds = (
	{ asks, stuckTasks }: Pick<PortfolioData, 'asks' | 'stuckTasks'>,
	programId: string
): number => [...asks, ...stuckTasks].filter((row) => row.programId === programId).length;

export function derivePortfolio(
	snapshot: PortfolioSnapshot,
	sessions: readonly Session[],
	transcripts: ReadonlyMap<string, LogEntry[]> = new Map()
): PortfolioData {
	const { brief } = snapshot;
	const unread: UnreadChat[] = [];
	const lastWord = (agentId?: string, tabId?: string): string | undefined => {
		const session = sessions.find((entry) => entry.id === agentId);
		const tab = session?.aiTabs?.find((entry) => entry.id === tabId);
		if (!session || !tab) return undefined;
		const deferred = isTranscriptElsewhere(session, tab);
		const stored = deferred ? transcripts.get(tab.id) : [];
		if (!stored) {
			unread.push({ agentId: session.id, tabId: tab.id });
			return undefined;
		}
		const text = [...stored, ...tab.logs].filter(isReply).at(-1)?.text;
		return text ? stripMarkdown(text).trim() : undefined;
	};
	const titleById = new Map<string, string>();
	for (const program of brief?.programs ?? []) titleById.set(program.id, program.title);
	for (const program of snapshot.programs) titleById.set(program.id, program.title);
	const nameById = new Map(sessions.map((session) => [session.id, session.name]));

	const asks = snapshot.asks
		.filter((ask) => ask.status === 'open')
		.map((ask) => ({
			id: ask.id,
			title: ask.title,
			detail: ask.detail,
			severity: ask.severity,
			requestedAction: ask.requestedAction,
			options: ask.options,
			programId: ask.programId,
			halt: haltOf(brief?.programs, ask.programId),
			...(ask.agentId && nameById.has(ask.agentId)
				? { agentId: ask.agentId, tabId: ask.tabId }
				: {}),
			programTitle: ask.programId ? (titleById.get(ask.programId) ?? ask.programId) : undefined,
			since: Date.parse(ask.createdAt),
			updatedAt: ask.updatedAt,
		}))
		.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.since - b.since);

	const stuckTasks = (brief?.needsMe ?? [])
		.filter(
			(item): item is PianolaBriefItem & { kind: StuckTaskRow['kind'] } =>
				item.kind === 'failed' || item.kind === 'needs_review'
		)
		.map((item) => ({
			key: `${item.kind}:${item.id}`,
			kind: item.kind,
			title: item.title,
			detail: item.detail,
			planId: item.planId,
			taskId: item.taskId,
			prompt: item.prompt,
			awaitingChecks: item.awaitingChecks,
			result: lastWord(item.agentId, item.tabId),
			...(item.agentId && nameById.has(item.agentId)
				? { agentId: item.agentId, tabId: item.tabId, agentName: nameById.get(item.agentId) }
				: {}),
			programId: item.programId,
			halt: haltOf(brief?.programs, item.programId),
			programTitle: item.programId
				? (titleById.get(item.programId) ?? item.programTitle ?? item.programId)
				: undefined,
			since: Date.parse(item.since),
		}))
		.sort((a, b) => a.since - b.since);

	const running = (brief?.inFlight ?? []).map((task) => {
		const agentName = task.agentId ? nameById.get(task.agentId) : undefined;
		return {
			row: {
				key: `${task.planId}:${task.taskId}`,
				title: task.taskTitle,
				planTitle: task.planTitle,
				fixing: task.status === 'fixing',
				...(agentName ? { agentId: task.agentId, tabId: task.tabId, agentName } : {}),
			},
			programId: task.programId,
			programTitle: task.programTitle,
		};
	});

	return {
		programs: brief?.programs ?? [],
		goals: brief?.goals ?? [],
		asks,
		stuckTasks,
		waiting: brief?.waiting ?? [],
		unread,
		running: groupByProgram(running, titleById),
		results: deriveResults(brief?.verified ?? [], titleById),
	};
}
