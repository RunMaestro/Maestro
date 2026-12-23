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
import { formatCost, getBasename, truncateAtWordBoundary } from './formatters';
import { formatDurationCompact } from './duration';
import { stripMarkdown } from './markdown';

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
	/** The document's first heading when the act ended (document runs). */
	heading?: string;
	/**
	 * The agent's one-line summaries of the tasks it finished in this act (a
	 * goal pass: its synopsis), as written. At most `MAX_ACT_HIGHLIGHTS`: the
	 * first ones and the latest ones when there were more.
	 */
	highlights?: string[];
}

/** What a finished run stores on its final History entry. */
export interface AutoRunProgrammeRecord {
	kind: AutoRunKind;
	/** Playbook name, else the Auto Run folder name (document run); the goal (goal run). */
	title: string;
	/** Provider id of the agent that ran it, printed under the Conductor. */
	agentType: string;
	/** The agent's Left Bar name when the run ended: the Conductor. */
	agentName?: string;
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
/** Most task summaries one act keeps for the programme notes. */
export const MAX_ACT_HIGHLIGHTS = 4;
/** Longest task summary kept as written. */
const MAX_HIGHLIGHT_CHARS = 240;
/** Longest act name (a document heading) printed. */
const MAX_ACT_NAME_CHARS = 80;
/** Longest summary sentence printed in the notes. */
const MAX_NOTE_SENTENCE_CHARS = 140;
/** Longest undone task printed on the undone line. */
const MAX_UNDONE_PRINT_CHARS = 72;
/** Summaries the notes print for one act: its first and its last. */
const NOTE_SENTENCES_PER_ACT = 2;
/** Acts the notes speak about; the act list carries the rest. */
const MAX_NOTE_ACTS = 4;
/** Summaries the notes print for a run with no per-act record of them. */
const RUN_NOTE_SENTENCES = 3;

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
		pass: {
			elapsedMs: number;
			tasksCompleted: number;
			undoneTasks: string[];
			/** The document's first heading after the pass. */
			heading?: string;
			/** Summaries of the tasks this pass finished, in order. */
			highlights?: string[];
		}
	): void;
	/** Record one goal pass with the goal's progress after it (0-100), and its synopsis. */
	recordGoalPass(pass: { elapsedMs: number; progress: number; highlight?: string }): void;
	/** The record to store, or `undefined` when no act was performed. */
	toRecord(): AutoRunProgrammeRecord | undefined;
}

export function createAutoRunProgrammeLedger(meta: {
	kind: AutoRunKind;
	title: string;
	agentType: string;
	agentName?: string;
	folderPath?: string;
}): AutoRunProgrammeLedger {
	const acts: AutoRunProgrammeActRecord[] = [];
	const byName = new Map<string, AutoRunProgrammeActRecord>();
	let omittedActs = 0;
	let passes = 0;

	/**
	 * Keep an act's summaries within `MAX_ACT_HIGHLIGHTS`: the first half and the
	 * latest half, so a long act still says how it opened and how it ended.
	 */
	const keepHighlights = (earlier: string[] | undefined, added: string[] | undefined) => {
		const all = [...(earlier ?? []), ...(added ?? [])]
			.map((text) => text.trim())
			.filter(Boolean)
			.map((text) => truncateAtWordBoundary(text, MAX_HIGHLIGHT_CHARS));
		if (all.length <= MAX_ACT_HIGHLIGHTS) return all;
		const head = Math.ceil(MAX_ACT_HIGHLIGHTS / 2);
		return [...all.slice(0, head), ...all.slice(all.length - (MAX_ACT_HIGHLIGHTS - head))];
	};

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
			const heading = pass.heading?.trim() || undefined;
			const existing = byName.get(name);
			if (existing) {
				existing.elapsedMs += Math.max(0, pass.elapsedMs);
				existing.tasksCompleted += Math.max(0, pass.tasksCompleted);
				existing.tasksTotal = existing.tasksCompleted + left;
				existing.undoneTasks = undoneTasks.length > 0 ? undoneTasks : undefined;
				if (heading) existing.heading = heading;
				const highlights = keepHighlights(existing.highlights, pass.highlights);
				existing.highlights = highlights.length > 0 ? highlights : undefined;
				return;
			}
			const tasksCompleted = Math.max(0, pass.tasksCompleted);
			const highlights = keepHighlights(undefined, pass.highlights);
			const act: AutoRunProgrammeActRecord = {
				name,
				elapsedMs: Math.max(0, pass.elapsedMs),
				tasksCompleted,
				tasksTotal: tasksCompleted + left,
				...(undoneTasks.length > 0 ? { undoneTasks } : {}),
				...(heading ? { heading } : {}),
				...(highlights.length > 0 ? { highlights } : {}),
			};
			if (push(act)) byName.set(name, act);
		},
		recordGoalPass(pass) {
			passes++;
			const progress = Math.round(Math.min(100, Math.max(0, pass.progress)));
			const highlights = keepHighlights(undefined, pass.highlight ? [pass.highlight] : undefined);
			push({
				name: `Pass ${passes}`,
				elapsedMs: Math.max(0, pass.elapsedMs),
				tasksCompleted: progress,
				tasksTotal: 100,
				...(highlights.length > 0 ? { highlights } : {}),
			});
		},
		toRecord() {
			if (acts.length === 0) return undefined;
			return {
				kind: meta.kind,
				title: meta.title,
				agentType: meta.agentType,
				...(meta.agentName?.trim() ? { agentName: meta.agentName.trim() } : {}),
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

/**
 * How a run ended, for the banner over the programme:
 *   - `complete`: it ended on its own with nothing left to do.
 *   - `incomplete`: it ended on its own with unchecked tasks left.
 *   - `failed`: an error or a Stop ended it.
 */
export type AutoRunProgrammeOutcome = 'complete' | 'incomplete' | 'failed';

/** One printed act. */
export interface AutoRunProgrammeAct {
	/** `I`, `II`, `III`... */
	numeral: string;
	/** What the act is billed as: the document's heading, else its file name. */
	name: string;
	/** The document as the run recorded it (folder-relative, no `.md`), or `Pass N`. */
	document: string;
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

/** One passage of the programme notes. */
export interface AutoRunProgrammeNote {
	/** `Act II` when the passage is about one act; absent for the run as a whole. */
	act?: string;
	/** Plain sentences: no markdown, paths cut to file names, hashes shortened. */
	text: string;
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
	/** What the run did, from the agent's own task summaries. Empty when none were kept. */
	notes: AutoRunProgrammeNote[];
	/** The one short line about what was left undone, when anything was. */
	undoneLine?: string;
	/** The agent's Left Bar name, else the provider's name when no agent name is known. */
	conductor: string;
	/** Provider display name (`Claude Code`), printed under the Conductor. */
	provider: string;
	/** The agent's Left Bar name, when the record or the caller knows it. */
	agentName?: string;
	/**
	 * How the run ended: every task done, stopped with tasks left, or ended by
	 * an error or a Stop (`HistoryEntry.success === false`).
	 */
	outcome: AutoRunProgrammeOutcome;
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

// ============================================================================
// Programme prose: titles, act names and notes from what the run recorded
// ============================================================================

/** A path written into a sentence: `/Users/me/repo/notes/B012.md`, `~/x/y`, `./a/b`. */
const PATH_IN_TEXT = /(?<![\w.])(?:~|\.{1,2})?\/(?:[\w.@+-]+\/)+[\w.@+-]*/g;
/** A git hash or digest: twelve or more hex digits with at least one letter and one digit. */
const HASH_IN_TEXT = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{12,64}\b/gi;
/** The closing clause every Auto Run summary repeats: "and checked off its playbook task". */
const CHECK_OFF_CLAUSE =
	/(?:,\s*|\s+)(?:and\s+|then\s+)+(?:checked|ticked|marked)\b(?:[^.;]|\.(?=\S))*?\b(?:tasks?|checkbox(?:es)?|items?|boxes?)\b(?:[^.;]|\.(?=\S))*?(?=[.;]?\s*$)/i;
/** Summaries that say nothing: the fallback lines a turn without a synopsis gets. */
const EMPTY_SUMMARY =
	/^(?:\[[^\]]*\]\s+Task (?:completed|failed)|Iteration \d+ (?:completed|failed))\.?$/i;
/** A goal pass's History headline: `Goal progress: 40% - <rationale or synopsis>`. */
const GOAL_SUMMARY_PREFIX = /^Goal progress: \d+% - /;
/** A dated folder or file: `2026-12-14-Bench-Coverage-Deepening`. */
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:[-_ T]\d{2}[-:]?\d{2})?[-_ ]*/;
/** How far before the run's end its turns can lie beyond its running time. */
const RUN_WINDOW_SLACK_MS = 10 * 60 * 1000;

/**
 * Text a run wrote (a task line, a summary, a heading) as plain programme
 * prose: markdown dropped, paths cut to their file name, long hashes cut to
 * seven characters, whitespace collapsed, and the length capped at a word.
 */
export function programmeProse(text: string, maxChars: number): string {
	const plain = stripMarkdown(text)
		.replace(PATH_IN_TEXT, (path) => getBasename(path) || path)
		.replace(HASH_IN_TEXT, (hash) => hash.slice(0, 7))
		.replace(/\s+/g, ' ')
		.trim();
	const cut = truncateAtWordBoundary(plain, maxChars);
	if (cut === plain) return cut;
	// A cut inside an aside leaves it open: end before the aside instead.
	const open = cut.lastIndexOf('(');
	return open > 0 && cut.indexOf(')', open) === -1 ? `${cut.slice(0, open).trimEnd()}…` : cut;
}

/** One summary as a sentence of the notes, or `''` when it says nothing. */
function noteSentence(summary: string): string {
	const prose = programmeProse(summary, MAX_HIGHLIGHT_CHARS);
	if (!prose || EMPTY_SUMMARY.test(prose)) return '';
	const trimmed = prose.replace(CHECK_OFF_CLAUSE, '').trim() || prose;
	const sentence = truncateAtWordBoundary(trimmed, MAX_NOTE_SENTENCE_CHARS);
	return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** Distinct sentences, at most `count`: the first ones and the last. */
function pickSentences(summaries: readonly string[], count: number): string[] {
	const sentences = [...new Set(summaries.map(noteSentence).filter(Boolean))];
	if (sentences.length <= count) return sentences;
	return [...sentences.slice(0, count - 1), sentences[sentences.length - 1]];
}

/** `` when nothing is left over, else `Twenty more tasks besides.`-style tail. */
function besidesTail(rest: number): string {
	if (rest <= 0) return '';
	return ` ${capitalize(countWords(rest, 'further task'))} besides.`;
}

/** A folder or file name as words: `2026-12-14-BENCH-COVERAGE-01` to `Bench Coverage 01`. */
function humanizeName(name: string): string {
	return name
		.replace(/\.md$/i, '')
		.replace(DATE_PREFIX, '')
		.split(/[-_\s]+/)
		.filter(Boolean)
		.map((word) =>
			// SHOUTED words read as names; short ones (SEO, API) are acronyms.
			/^[A-Z0-9]+$/.test(word) && /[A-Z]{4,}/.test(word)
				? word.charAt(0) + word.slice(1).toLowerCase()
				: word
		)
		.join(' ');
}

/** The folder part of a recorded document name, `''` at the top of the Auto Run folder. */
function documentFolder(name: string): string {
	const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
	return cut > 0 ? name.slice(0, cut) : '';
}

/** The act's billing: its heading as prose, else its file name. */
function actName(act: AutoRunProgrammeActRecord): string {
	const heading = act.heading ? programmeProse(act.heading, MAX_ACT_NAME_CHARS) : '';
	return heading || getBasename(act.name) || act.name;
}

/** `A, B and C`. */
function joinNames(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? '';
	return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * A name for a run nobody named, from the documents it worked: one document's
 * heading; else the subfolder they share; else the name their files share
 * (`BENCH-COVERAGE-01..03` to `Bench Coverage`); else the acts themselves.
 */
function titleFromDocuments(acts: readonly AutoRunProgrammeActRecord[]): string {
	if (acts.length === 0) return '';
	if (acts.length === 1 && acts[0].heading) {
		const heading = programmeProse(acts[0].heading, MAX_TITLE_CHARS);
		if (heading) return heading;
	}

	const folder = documentFolder(acts[0].name);
	if (folder && acts.every((act) => documentFolder(act.name) === folder)) {
		const name = humanizeName(getBasename(folder));
		if (name) return name;
	}

	const stems = acts.map((act) => humanizeName(getBasename(act.name)).split(' '));
	const shared: string[] = [];
	for (let i = 0; i < stems[0].length; i++) {
		const word = stems[0][i];
		if (!stems.every((stem) => stem[i]?.toLowerCase() === word.toLowerCase())) break;
		shared.push(word);
	}
	// A shared stem minus its running number: `Groundwork 01` to `Groundwork`.
	while (shared.length > 0 && /^\d+$/.test(shared[shared.length - 1])) shared.pop();
	if (shared.length > 0) return shared.join(' ');

	const names = acts.map(actName);
	const all = joinNames(names);
	return all.length <= MAX_TITLE_CHARS
		? all
		: `${names[0]} and ${countWords(names.length - 1, 'other')}`;
}

/**
 * The programme's title. A playbook name or a goal is the title as given; a
 * run that only knew its Auto Run folder (`playbooks`) is named from its
 * documents instead, so the bill says what was performed.
 */
function programmeTitle(record: AutoRunProgrammeRecord): string {
	const given = record.title.trim();
	const folder = record.folderPath ? getBasename(record.folderPath) : '';
	const onlyTheFolder = !given || (folder !== '' && given.toLowerCase() === folder.toLowerCase());
	const title =
		record.kind !== 'goal-driven' && onlyTheFolder
			? titleFromDocuments(record.acts) || given
			: given;
	return truncateAtWordBoundary(title || 'Auto Run', MAX_TITLE_CHARS);
}

/** Notes from the summaries the run kept per act. */
function notesFromRecord(
	record: AutoRunProgrammeRecord,
	acts: readonly AutoRunProgrammeAct[]
): AutoRunProgrammeNote[] {
	if (record.kind === 'goal-driven') {
		const summaries = record.acts.flatMap((act) => act.highlights ?? []);
		const sentences = pickSentences(summaries, RUN_NOTE_SENTENCES);
		return sentences.length > 0 ? [{ text: sentences.join(' ') }] : [];
	}
	const notes: AutoRunProgrammeNote[] = [];
	record.acts.forEach((act, index) => {
		if (notes.length >= MAX_NOTE_ACTS) return;
		const sentences = pickSentences(act.highlights ?? [], NOTE_SENTENCES_PER_ACT);
		if (sentences.length === 0) return;
		const rest = Math.max(0, act.tasksCompleted - sentences.length);
		notes.push({
			act: `Act ${acts[index]?.numeral ?? toRomanNumeral(index + 1)}`,
			text: sentences.join(' ') + besidesTail(rest),
		});
	});
	return notes;
}

/**
 * The time window a run's own turns fall in: from its start (its running time,
 * or its acts' time when larger, plus slack for sleep and the tail of a turn)
 * up to its final entry. `null` for an entry with no programme.
 */
export function programmeRunWindow(
	entry: Pick<HistoryEntry, 'timestamp' | 'elapsedTimeMs' | 'autoRunProgramme'>
): { sinceMs: number; untilMs: number } | null {
	const record = entry.autoRunProgramme;
	if (!record || !Array.isArray(record.acts)) return null;
	const actsMs = record.acts.reduce((sum, act) => sum + Math.max(0, act.elapsedMs || 0), 0);
	const span = Math.max(entry.elapsedTimeMs ?? 0, actsMs);
	return { sinceMs: entry.timestamp - span - RUN_WINDOW_SLACK_MS, untilMs: entry.timestamp };
}

/**
 * Task summaries for a run that kept none of its own (runs from before notes):
 * the run's turn entries in History, between its start and its final entry and
 * after any earlier run of the same agent.
 */
function summariesFromHistory(
	entry: HistoryEntry,
	record: AutoRunProgrammeRecord,
	runEntries: readonly HistoryEntry[]
): string[] {
	const runWindow = programmeRunWindow(entry);
	if (!runWindow) return [];
	const sameAgent = (other: HistoryEntry) =>
		!entry.sessionId || !other.sessionId || other.sessionId === entry.sessionId;
	let since = runWindow.sinceMs;
	for (const other of runEntries) {
		if (other.id === entry.id || !sameAgent(other) || !hasAutoRunProgramme(other)) continue;
		if (other.timestamp < entry.timestamp) since = Math.max(since, other.timestamp + 1);
	}
	const isGoal = record.kind === 'goal-driven';
	return runEntries
		.filter(
			(other) =>
				other.id !== entry.id &&
				other.type === 'AUTO' &&
				sameAgent(other) &&
				other.timestamp >= since &&
				other.timestamp < runWindow.untilMs &&
				other.success !== false &&
				!hasAutoRunProgramme(other) &&
				typeof other.summary === 'string' &&
				// A document task's entry carries its tick count; a goal pass leads with its progress.
				(isGoal
					? GOAL_SUMMARY_PREFIX.test(other.summary)
					: typeof other.completedTaskCount === 'number')
		)
		.sort((a, b) => a.timestamp - b.timestamp)
		.map((other) => other.summary.replace(GOAL_SUMMARY_PREFIX, ''));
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
	const firstTask = act?.undoneTasks?.[0]
		? programmeProse(act.undoneTasks[0], MAX_UNDONE_PRINT_CHARS)
		: undefined;
	if (tasksLeft === 1) {
		return firstTask
			? `One task in Act ${numeral} was left undone: “${firstTask}”`
			: `One task in Act ${numeral} was left undone.`;
	}
	const count = capitalize(countWords(tasksLeft, 'task'));
	return firstTask
		? `${count} were left undone, the first in Act ${numeral}: “${firstTask}”`
		: `${count} were left undone, the first in Act ${numeral}.`;
}

/**
 * Each act's time, fitted inside the run's running time. Acts are disjoint
 * parts of the run, so their sum can never exceed it; a run recorded before
 * acts read the run's own clock counted the hours it sat parked on an error
 * (a usage limit) into the act it parked in. When the recorded acts outgrow
 * the run, every act is held under one common ceiling, set so the acts sum to
 * the running time: the short acts keep their recorded time and only the
 * swollen ones come down. Acts that already fit come back unchanged.
 */
function fitActTimesToRunningTime(
	actsMs: readonly number[],
	runningTimeMs: number | undefined
): number[] {
	const times = actsMs.map((ms) => Math.max(0, Number.isFinite(ms) ? ms : 0));
	if (typeof runningTimeMs !== 'number' || !Number.isFinite(runningTimeMs) || runningTimeMs <= 0) {
		return times;
	}
	const sum = times.reduce((total, ms) => total + ms, 0);
	if (sum <= runningTimeMs) return times;
	// Lowest acts first: each one that fits under an even share of what is left
	// keeps its time; the first that does not sets the ceiling for the rest.
	const ascending = [...times].sort((a, b) => a - b);
	let left = runningTimeMs;
	let ceiling = 0;
	for (let i = 0; i < ascending.length; i++) {
		const share = left / (ascending.length - i);
		if (ascending[i] > share) {
			ceiling = Math.floor(share);
			break;
		}
		left -= ascending[i];
	}
	return times.map((ms) => Math.min(ms, ceiling));
}

/**
 * Build the programme for a History entry, or `null` when the entry carries
 * none (a run from before programmes, or not an Auto Run summary at all).
 *
 * `runEntries` is the same agent's History around the run (any order, the
 * final entry may be among them). It feeds the programme notes of a run that
 * kept no task summaries of its own; read it with `programmeRunWindow()`.
 *
 * `agentName` is the caller's name for the agent (its Left Bar name), used
 * when the record did not keep one (runs from before it did).
 */
export function buildAutoRunProgramme(
	entry: HistoryEntry,
	runEntries: readonly HistoryEntry[] = [],
	options: { agentName?: string } = {}
): AutoRunProgramme | null {
	const record = entry.autoRunProgramme;
	if (!record || !Array.isArray(record.acts) || record.acts.length === 0) return null;
	const isGoal = record.kind === 'goal-driven';

	const actTimesMs = fitActTimesToRunningTime(
		record.acts.map((act) => act.elapsedMs),
		entry.elapsedTimeMs
	);
	const acts: AutoRunProgrammeAct[] = record.acts.map((act, index) => {
		const finished = act.tasksCompleted >= act.tasksTotal;
		return {
			numeral: toRomanNumeral(index + 1),
			name: actName(act),
			document: act.name,
			elapsedMs: actTimesMs[index],
			time: formatDurationCompact(actTimesMs[index]),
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
				duration: Math.max(1, actTimesMs[index]),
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
	const provider = getAgentDisplayName(record.agentType);
	const agentName = record.agentName?.trim() || options.agentName?.trim() || undefined;

	let notes = notesFromRecord(record, acts);
	if (notes.length === 0 && runEntries.length > 0) {
		const sentences = pickSentences(
			summariesFromHistory(entry, record, runEntries),
			RUN_NOTE_SENTENCES
		);
		if (sentences.length > 0) {
			const rest = isGoal ? 0 : Math.max(0, tasksCompleted - sentences.length);
			notes = [{ text: sentences.join(' ') + besidesTail(rest) }];
		}
	}

	return {
		entryId: entry.id,
		...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
		kind: record.kind,
		title: programmeTitle(record),
		subtitle: `An Auto Run in ${countWords(actCount, 'act')}`,
		acts,
		omittedActs: record.omittedActs ?? 0,
		notes,
		...(() => {
			const line = undoneLineFor(record, acts, tasksLeft);
			return line ? { undoneLine: line } : {};
		})(),
		conductor: agentName ?? provider,
		provider,
		...(agentName ? { agentName } : {}),
		outcome: entry.success === false ? 'failed' : tasksLeft > 0 ? 'incomplete' : 'complete',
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

/**
 * The banner over the programme, in sentence case (the sheet sets it in
 * capitals): `Auto Run complete`, `Auto Run stopped - 3 tasks left`,
 * `Auto Run aborted - goal at 60%`. The tone follows `outcome`.
 */
export function programmeHeadline(
	programme: Pick<AutoRunProgramme, 'outcome' | 'kind' | 'tasksCompleted' | 'tasksTotal'>
): string {
	if (programme.outcome === 'complete') return 'Auto Run complete';
	const verb = programme.outcome === 'failed' ? 'aborted' : 'stopped';
	const left = Math.max(0, programme.tasksTotal - programme.tasksCompleted);
	if (left === 0) return `Auto Run ${verb}`;
	const tail =
		programme.kind === 'goal-driven'
			? `goal at ${programme.tasksCompleted}%`
			: `${left} ${left === 1 ? 'task' : 'tasks'} left`;
	return `Auto Run ${verb} - ${tail}`;
}

/** The line under the banner naming the agent (`on Ped-Proxmox`), or `null` when its name is unknown. */
export function programmeAgentLine(programme: Pick<AutoRunProgramme, 'agentName'>): string | null {
	return programme.agentName ? `on ${programme.agentName}` : null;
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
