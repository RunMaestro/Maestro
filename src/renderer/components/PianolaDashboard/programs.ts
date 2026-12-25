/**
 * Programs and task plans: what they ask of the user, what is running, and what
 * has been verified. PURE projection of the portfolio brief.
 */

import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import type {
	PianolaAsk,
	PianolaAskSeverity,
	PianolaBrief,
	PianolaBriefItem,
	PianolaBriefProgram,
	PianolaBriefVerified,
	PianolaProgram,
} from '../../../shared/pianola/pianola-programs';
import type { Session } from '../../types';

export interface PortfolioSnapshot {
	brief: PianolaBrief | null;
	asks: readonly PianolaAsk[];
	programs: readonly PianolaProgram[];
}

/** An open founder ask, with what Pianola needs the user to decide. */
export interface AskRow {
	id: string;
	title: string;
	detail: string;
	severity: PianolaAskSeverity;
	requestedAction?: string;
	programTitle?: string;
	/** Epoch ms the ask was opened. */
	since: number;
}

/** A plan task that stopped and needs the user. */
export interface StuckTaskRow {
	key: string;
	kind: 'needs_review' | 'failed';
	title: string;
	detail?: string;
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
}

/** Rows of one program. `programTitle` is absent for rows outside any program. */
export interface ProgramGroup<T> {
	key: string;
	programTitle?: string;
	rows: T[];
}

export interface PortfolioData {
	programs: PianolaBriefProgram[];
	/** Open founder asks, most severe first, then oldest first. */
	asks: AskRow[];
	stuckTasks: StuckTaskRow[];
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
		},
		programId: entry.programId,
		programTitle: entry.programTitle,
	}));
	rows.sort((a, b) => b.row.completedAt - a.row.completedAt);
	return groupByProgram(rows, titleById);
}

export function derivePortfolio(
	snapshot: PortfolioSnapshot,
	sessions: readonly Session[]
): PortfolioData {
	const { brief } = snapshot;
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
			programTitle: ask.programId ? (titleById.get(ask.programId) ?? ask.programId) : undefined,
			since: Date.parse(ask.createdAt),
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
		asks,
		stuckTasks,
		running: groupByProgram(running, titleById),
		results: deriveResults(brief?.verified ?? [], titleById),
	};
}
