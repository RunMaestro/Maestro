/**
 * Which of the person's own words a plan was made from.
 *
 * The person types an outcome to Pianola, and Pianola's agent saves a plan for it over the
 * command line. Nothing it says about that counts. The link is what Maestro itself recorded:
 * the call that saved these very tasks stands in a turn of Pianola's chat, and that turn was
 * started by words with the mark of a person. A plan from anywhere else has none, and
 * neither has a task that somebody else changed since.
 */

import * as fs from 'fs';
import * as path from 'path';
import { planMarks } from '../../shared/pianola/plan-marks';
import type { PianolaPlan } from '../../shared/pianola/pianola-tasks';
import { isRecord, isStringArray } from '../../shared/typeGuards';
import { typedWordsOf } from '../../shared/typedWords';
import { atomicWriteJsonSync } from '../utils/atomic-json-store';

const FILENAME = 'maestro-pianola-outcomes.json';
/** Plans that are looked back at. */
const KEPT = 200;

/** A row of a chat as it is stored, oldest first. */
export interface OutcomeRow {
	id?: string;
	source?: string;
	text?: string;
	typed?: unknown;
	metadata?: unknown;
}

/** What is known about a plan: the person's words, and the marks of tasks Pianola saved. */
interface Outcome {
	words: string[];
	tasks: string[];
}

const isReply = ({ source }: OutcomeRow): boolean => source === 'ai' || source === 'stdout';
/** Asking for a missing part, at the end of a message. */
const ASKS_BACK = /[?\uFF1F]\s*["'”’)*_]*\s*$/;

/**
 * What the person typed for the turn that the message at `at` started: that message, and the
 * ones before it as long as Pianola had asked back in between. An older outcome in the same
 * chat is none of it.
 */
function wordsAt(rows: readonly OutcomeRow[], at: number): string[] {
	const words: string[] = [];
	for (let user = at; user >= 0; ) {
		const typed = typedWordsOf(rows[user]);
		if (typed === null) break;
		words.unshift(typed);
		const before = rows.slice(0, user);
		const asked = before.map(({ source }) => source).lastIndexOf('user');
		const said = before.slice(asked + 1).filter(isReply);
		if (!ASKS_BACK.test(said.at(-1)?.text ?? '')) break;
		user = asked;
	}
	return words;
}

const SAVES = /\bpianola\b[^\n]*\bplan\s+(?:set|revise)\b/;
const textOf = (value: unknown): string =>
	// Providers nest what a command printed, and each level escapes the quotes once more.
	(typeof value === 'string' ? value : JSON.stringify(value ?? '')).replace(/\\+(?=["\\])/g, '');
const markOf = (task: string, mark: string): string => `${JSON.stringify(task)}:"${mark}"`;

/** What one chat of Pianola's shows about a plan. */
export function outcomeIn(rows: readonly OutcomeRow[], plan: PianolaPlan): Outcome {
	const words = new Set<string>();
	const tasks = new Set<string>();
	const marks = Object.entries(planMarks(plan)).map(([task, mark]) => markOf(task, mark));
	rows.forEach(({ source, metadata }, index) => {
		const state = source === 'tool' && isRecord(metadata) ? metadata.toolState : undefined;
		if (!isRecord(state) || !SAVES.test(textOf(state.input))) return;
		const printed = textOf(state.output);
		if (!printed.includes(`"planId":${JSON.stringify(plan.id)}`)) return;
		for (const mark of marks) if (printed.includes(mark)) tasks.add(mark);
		const user = rows
			.slice(0, index)
			.map((row) => row.source)
			.lastIndexOf('user');
		for (const typed of wordsAt(rows, user)) words.add(typed);
	});
	return { words: [...words], tasks: [...tasks] };
}

function read(dir: string): Record<string, unknown> {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, FILENAME), 'utf-8'));
		return isRecord(raw) ? raw : {};
	} catch {
		// Without it only what the chats still show counts, and a step may ask once more.
		return {};
	}
}

/**
 * The person's words behind the task that a chat works on, or none. What was found is kept,
 * because Pianola's chat forgets its oldest rows long before a plan is over.
 */
export function outcomeFor(
	dir: string,
	plans: readonly PianolaPlan[],
	chat: { agentId: string; tabId: string },
	/** The first message of that chat. It has to be the task, as the plan has it. */
	opened: string,
	/** The chats of Pianola's own agent. */
	chats: () => readonly (readonly OutcomeRow[])[]
): string[] {
	for (const plan of plans)
		for (const task of plan.tasks) {
			if (task.tabId !== chat.tabId || task.agentId !== chat.agentId) continue;
			if (!opened.startsWith(task.prompt)) return [];
			const known = read(dir);
			const before = known[plan.id];
			const kept: Outcome =
				isRecord(before) && isStringArray(before.words) && isStringArray(before.tasks)
					? { words: before.words, tasks: before.tasks }
					: { words: [], tasks: [] };
			const found = chats().map((rows) => outcomeIn(rows, plan));
			const words = [...new Set([...kept.words, ...found.flatMap((entry) => entry.words)])];
			const tasks = [...new Set([...kept.tasks, ...found.flatMap((entry) => entry.tasks)])];
			if (words.length + tasks.length > kept.words.length + kept.tasks.length) {
				const { [plan.id]: _was, ...others } = known;
				atomicWriteJsonSync(
					path.join(dir, FILENAME),
					Object.fromEntries([...Object.entries(others), [plan.id, { words, tasks }]].slice(-KEPT))
				);
			}
			return tasks.includes(markOf(task.id, planMarks(plan)[task.id])) ? words : [];
		}
	return [];
}
