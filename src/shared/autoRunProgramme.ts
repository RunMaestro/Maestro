/**
 * The Auto Run programme: a finished run, set as a printed theatre programme.
 *
 * One record, one builder, three readers:
 *   - The run writes an `AutoRunProgrammeRecord` onto its final History entry
 *     (`HistoryEntry.autoRunProgramme`), fed by `createAutoRunProgrammeLedger()`
 *     while it works. Nothing else in History says which document a turn
 *     belonged to, so this is the only per-act source there is.
 *   - `buildAutoRunProgramme()` turns that entry into what the programme shows.
 *     The desktop modal, the "Save as image" canvas and
 *     `maestro-cli autorun programme --json` all print its output, so the three
 *     can never disagree about a number.
 *   - `findLatestProgrammeEntry()` picks the run "last programme" means.
 *
 * Pure: no Electron, React, IPC, or file system. The CLI imports it as is.
 */

import type { AutoRunKind, AutoRunSession } from './stats-types';
import type { HistoryEntry } from './types';
import { computeAutoRunMetrics } from './autoRunMetrics';
import { formatGoalRunDocumentPath } from './goalDriven/goalRunLabel';
import { getAgentDisplayName } from './agentMetadata';
import { formatCost, truncateAtWordBoundary } from './formatters';
import { formatDurationCompact } from './duration';

/** One act as the run recorded it: a document, or one pass of a goal run. */
export interface AutoRunProgrammeActRecord {
	/** Document name without `.md`, or `Pass N` for a goal run. */
	name: string;
	/** Active time spent on the act, sleep excluded. */
	elapsedMs: number;
	/** Checkboxes ticked (document), or progress 0-100 after the pass (goal). */
	tasksCompleted: number;
	/** Ticked plus still unchecked (document), or 100 (goal). */
	tasksTotal: number;
	/** Unchecked task text left in the document when the act ended, at most `MAX_UNDONE_TASKS`. */
	undoneTasks?: string[];
}

/** What a finished run stores on its final History entry. */
export interface AutoRunProgrammeRecord {
	kind: AutoRunKind;
	/** Playbook name, else the Auto Run folder name (document run); the goal (goal run). */
	title: string;
	/** Provider id of the agent that ran it, for the Conductor line. */
	agentType: string;
	/** Auto Run folder the documents live in (document runs). */
	folderPath?: string;
	acts: AutoRunProgrammeActRecord[];
	/** Acts past `MAX_PROGRAMME_ACTS` that were not stored. */
	omittedActs?: number;
}

/** Most acts one record keeps. A goal run can make hundreds of passes. */
export const MAX_PROGRAMME_ACTS = 100;
/** Most undone task lines one act keeps. Only the first is ever printed. */
export const MAX_UNDONE_TASKS = 5;
/** Longest undone task text kept, so one runaway checkbox cannot bloat History. */
const MAX_UNDONE_TASK_CHARS = 160;
/** Longest title printed. */
const MAX_TITLE_CHARS = 60;

// ============================================================================
// Recording (the run side)
// ============================================================================

export interface AutoRunProgrammeLedger {
	/**
	 * Record one pass over a document. A document worked again (a loop) merges
	 * into its act: time and ticks add up, and the total is everything ticked so
	 * far plus what this pass left unchecked.
	 */
	recordDocument(
		name: string,
		pass: { elapsedMs: number; tasksCompleted: number; undoneTasks: string[] }
	): void;
	/** Record one goal pass with the goal's progress after it (0-100). */
	recordGoalPass(pass: { elapsedMs: number; progress: number }): void;
	/** The record to store, or `undefined` when no act was performed. */
	toRecord(): AutoRunProgrammeRecord | undefined;
}

export function createAutoRunProgrammeLedger(meta: {
	kind: AutoRunKind;
	title: string;
	agentType: string;
	folderPath?: string;
}): AutoRunProgrammeLedger {
	const acts: AutoRunProgrammeActRecord[] = [];
	const byName = new Map<string, AutoRunProgrammeActRecord>();
	let omittedActs = 0;
	let passes = 0;

	const push = (act: AutoRunProgrammeActRecord): boolean => {
		if (acts.length >= MAX_PROGRAMME_ACTS) {
			omittedActs++;
			return false;
		}
		acts.push(act);
		return true;
	};

	return {
		recordDocument(name, pass) {
			const undoneTasks = pass.undoneTasks
				.slice(0, MAX_UNDONE_TASKS)
				.map((task) => truncateAtWordBoundary(task, MAX_UNDONE_TASK_CHARS));
			const left = pass.undoneTasks.length;
			const existing = byName.get(name);
			if (existing) {
				existing.elapsedMs += Math.max(0, pass.elapsedMs);
				existing.tasksCompleted += Math.max(0, pass.tasksCompleted);
				existing.tasksTotal = existing.tasksCompleted + left;
				existing.undoneTasks = undoneTasks.length > 0 ? undoneTasks : undefined;
				return;
			}
			const tasksCompleted = Math.max(0, pass.tasksCompleted);
			const act: AutoRunProgrammeActRecord = {
				name,
				elapsedMs: Math.max(0, pass.elapsedMs),
				tasksCompleted,
				tasksTotal: tasksCompleted + left,
				...(undoneTasks.length > 0 ? { undoneTasks } : {}),
			};
			if (push(act)) byName.set(name, act);
		},
		recordGoalPass(pass) {
			passes++;
			const progress = Math.round(Math.min(100, Math.max(0, pass.progress)));
			push({
				name: `Pass ${passes}`,
				elapsedMs: Math.max(0, pass.elapsedMs),
				tasksCompleted: progress,
				tasksTotal: 100,
			});
		},
		toRecord() {
			if (acts.length === 0) return undefined;
			return {
				kind: meta.kind,
				title: meta.title,
				agentType: meta.agentType,
				...(meta.folderPath ? { folderPath: meta.folderPath } : {}),
				acts: acts.map((act) => ({ ...act })),
				...(omittedActs > 0 ? { omittedActs } : {}),
			};
		},
	};
}

// ============================================================================
// Reading (the programme side)
// ============================================================================

/** One printed act. */
export interface AutoRunProgrammeAct {
	/** `I`, `II`, `III`... */
	numeral: string;
	name: string;
	elapsedMs: number;
	/** `38m`, `1h 42m`. */
	time: string;
	tasksCompleted: number;
	tasksTotal: number;
	/** `12 of 12` (document) or `80%` (goal). */
	tally: string;
	/** Every task done (document), or the goal reached 100% on this pass. */
	finished: boolean;
}

/** Everything the programme prints, and the facts its actions need. */
export interface AutoRunProgramme {
	/** History entry the programme was built from (the run's id on the CLI). */
	entryId: string;
	/** Agent that ran it. */
	sessionId?: string;
	kind: AutoRunKind;
	title: string;
	/** `An Auto Run in three acts`. */
	subtitle: string;
	acts: AutoRunProgrammeAct[];
	/** Acts the record could not store. */
	omittedActs: number;
	/** The one italic line about what was left undone, when anything was. */
	undoneLine?: string;
	/** Provider display name. */
	conductor: string;
	runningTimeMs: number;
	runningTime: string;
	costUsd?: number;
	/** `formatCost()` of `costUsd`; absent when the cost is unknown. */
	boxOffice?: string;
	/** Ticked over total across document acts (goal: final progress over 100). */
	tasksCompleted: number;
	tasksTotal: number;
	/** Document run with unchecked tasks left: "Finish the last task" applies. */
	tasksRemain: boolean;
	/** Documents with tasks left, in run order, for "Finish the last task". */
	remainingDocuments: string[];
	folderPath?: string;
	/** When the run ended (the entry's timestamp). */
	finishedAt: number;
}

const ROMAN: ReadonlyArray<[number, string]> = [
	[100, 'C'],
	[90, 'XC'],
	[50, 'L'],
	[40, 'XL'],
	[10, 'X'],
	[9, 'IX'],
	[5, 'V'],
	[4, 'IV'],
	[1, 'I'],
];

/** 1 to `I`, 14 to `XIV`. Covers every act a record can hold. */
export function toRomanNumeral(value: number): string {
	let rest = Math.max(0, Math.floor(value));
	let out = '';
	for (const [amount, glyph] of ROMAN) {
		while (rest >= amount) {
			out += glyph;
			rest -= amount;
		}
	}
	return out;
}

const COUNT_WORDS = [
	'no',
	'one',
	'two',
	'three',
	'four',
	'five',
	'six',
	'seven',
	'eight',
	'nine',
	'ten',
	'eleven',
	'twelve',
];

/** `three acts`, `one act`, `21 acts`. */
function countWords(count: number, noun: string): string {
	const word = count < COUNT_WORDS.length ? COUNT_WORDS[count] : String(count);
	return `${word} ${noun}${count === 1 ? '' : 's'}`;
}

function capitalize(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Whether a History entry carries a programme a reader can build. */
export function hasAutoRunProgramme(
	entry: Pick<HistoryEntry, 'autoRunProgramme'> | null | undefined
): boolean {
	const record = entry?.autoRunProgramme;
	return Boolean(record && Array.isArray(record.acts) && record.acts.length > 0);
}

/** The newest entry with a programme, or `undefined`. Order of `entries` does not matter. */
export function findLatestProgrammeEntry<T extends HistoryEntry>(
	entries: readonly T[]
): T | undefined {
	let latest: T | undefined;
	for (const entry of entries) {
		if (!hasAutoRunProgramme(entry)) continue;
		if (!latest || entry.timestamp > latest.timestamp) latest = entry;
	}
	return latest;
}

/** The one line naming what was left undone. */
function undoneLineFor(
	record: AutoRunProgrammeRecord,
	acts: AutoRunProgrammeAct[],
	tasksLeft: number
): string | undefined {
	if (record.kind === 'goal-driven') {
		const last = record.acts[record.acts.length - 1];
		if (!last || last.tasksCompleted >= 100) return undefined;
		return `The goal stopped at ${last.tasksCompleted}%.`;
	}
	if (tasksLeft <= 0) return undefined;
	const index = record.acts.findIndex((act) => act.tasksTotal > act.tasksCompleted);
	const act = record.acts[index];
	const numeral = acts[index]?.numeral ?? '';
	const firstTask = act?.undoneTasks?.[0];
	if (tasksLeft === 1) {
		return firstTask
			? `One task in Act ${numeral} was left undone: "${firstTask}".`
			: `One task in Act ${numeral} was left undone.`;
	}
	const count = capitalize(countWords(tasksLeft, 'task'));
	return firstTask
		? `${count} were left undone, the first in Act ${numeral}: "${firstTask}".`
		: `${count} were left undone, the first in Act ${numeral}.`;
}

/**
 * Build the programme for a History entry, or `null` when the entry carries
 * none (a run from before programmes, or not an Auto Run summary at all).
 */
export function buildAutoRunProgramme(entry: HistoryEntry): AutoRunProgramme | null {
	const record = entry.autoRunProgramme;
	if (!record || !Array.isArray(record.acts) || record.acts.length === 0) return null;
	const isGoal = record.kind === 'goal-driven';

	const acts: AutoRunProgrammeAct[] = record.acts.map((act, index) => {
		const finished = act.tasksCompleted >= act.tasksTotal;
		return {
			numeral: toRomanNumeral(index + 1),
			name: act.name,
			elapsedMs: act.elapsedMs,
			time: formatDurationCompact(act.elapsedMs),
			tasksCompleted: act.tasksCompleted,
			tasksTotal: act.tasksTotal,
			tally: isGoal ? `${act.tasksCompleted}%` : `${act.tasksCompleted} of ${act.tasksTotal}`,
			finished,
		};
	});

	// The run's totals come from the same math as the Usage Dashboard's Auto Run
	// tab, fed one row per act. A goal pass is labelled as a goal run there, so
	// it lands in `goalRuns` and stays out of the task sums.
	const metrics = computeAutoRunMetrics(
		record.acts.map(
			(act, index): AutoRunSession => ({
				id: `${entry.id}:${index}`,
				sessionId: entry.sessionId ?? '',
				agentType: record.agentType,
				documentPath: isGoal ? formatGoalRunDocumentPath(record.title) : act.name,
				startTime: entry.timestamp,
				// A recorded act always ran at least one turn; the floor keeps a
				// sub-millisecond act from reading as an unfinished run.
				duration: Math.max(1, act.elapsedMs),
				tasksTotal: act.tasksTotal,
				tasksCompleted: act.tasksCompleted,
				kind: record.kind,
			})
		)
	);
	const lastProgress = record.acts[record.acts.length - 1]?.tasksCompleted ?? 0;
	const tasksCompleted = isGoal ? lastProgress : metrics.totalTasksCompleted;
	const tasksTotal = isGoal ? 100 : metrics.totalTasksAttempted;
	const tasksLeft = Math.max(0, tasksTotal - tasksCompleted);

	const runningTimeMs = entry.elapsedTimeMs ?? metrics.totalDuration;
	const cost = entry.usageStats?.totalCostUsd;
	const costUsd = typeof cost === 'number' && cost > 0 ? cost : undefined;
	const actCount = acts.length + (record.omittedActs ?? 0);

	return {
		entryId: entry.id,
		...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
		kind: record.kind,
		title: truncateAtWordBoundary(record.title.trim() || 'Auto Run', MAX_TITLE_CHARS),
		subtitle: `An Auto Run in ${countWords(actCount, 'act')}`,
		acts,
		omittedActs: record.omittedActs ?? 0,
		...(() => {
			const line = undoneLineFor(record, acts, tasksLeft);
			return line ? { undoneLine: line } : {};
		})(),
		conductor: getAgentDisplayName(record.agentType),
		runningTimeMs,
		runningTime: formatDurationCompact(runningTimeMs),
		...(costUsd !== undefined ? { costUsd, boxOffice: formatCost(costUsd) } : {}),
		tasksCompleted,
		tasksTotal,
		tasksRemain: !isGoal && tasksLeft > 0,
		remainingDocuments: isGoal
			? []
			: record.acts.filter((act) => act.tasksTotal > act.tasksCompleted).map((act) => act.name),
		...(record.folderPath ? { folderPath: record.folderPath } : {}),
		finishedAt: entry.timestamp,
	};
}

/** A file name for the saved image: `maestro-programme-ship-the-billing-api.png`. */
export function programmeImageFileName(programme: Pick<AutoRunProgramme, 'title'>): string {
	const slug = programme.title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48);
	return `maestro-programme${slug ? `-${slug}` : ''}.png`;
}
