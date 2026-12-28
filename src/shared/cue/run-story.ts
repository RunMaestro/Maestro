/**
 * The story of a live Cue run: what the agent said it was doing, with the tool calls it made
 * folded under each statement.
 *
 * The live log answers "what bytes came out". This answers "what is it trying to do, and where is
 * it now". An agent narrates its own intent between tool calls, so each statement opens a chapter
 * and the calls that follow are that chapter's steps. No model reads the run: every word here is
 * the agent's own, or `describeToolIntent()`'s wording of a call it made.
 *
 * It is recorded as the run streams rather than read back from the live buffer: the buffer keeps
 * the last 64 KB, which one large file read fills, so a long run's earlier statements are gone
 * from it. What is kept is bounded below, because a run can last hours and clients poll this.
 */

import type { ParsedEvent } from '../maestro-lib/parsers/agent-output-parser';
import {
	createTurnEventMapper,
	subagentDisplayParentOf,
	toolStateOf,
} from '../maestro-lib/turns/turn-events';
import type { TurnToolCall } from '../maestro-lib/client/types';
import { streamsTokenDeltaText } from '../agentConstants';
import { truncateAtWordBoundary } from '../formatters';
import { stripMarkdown } from '../markdown';
import { collapseWhitespace } from '../stringUtils';
import {
	describeToolActivityStatus,
	describeToolIntent,
	type ToolActivityStatus,
	type ToolIntent,
} from '../toolActivityLabel';

/** Statements kept for one run. The oldest go first, and `droppedChapters` counts them. */
export const MAX_STORY_CHAPTERS = 200;
/** Tool calls kept across the whole run. A chapter keeps its `stepCount` when its steps go. */
export const MAX_STORY_STEPS = 400;
/** The longest statement kept. */
export const MAX_CHAPTER_CHARS = 1000;
/** The longest one-line status. */
const MAX_HEADLINE_CHARS = 200;

/** One tool call. */
export interface CueRunStep extends ToolIntent {
	id: string;
	status: ToolActivityStatus;
	startedAt: number;
	endedAt?: number;
}

/** One statement by the agent, and the tool calls that followed it. */
export interface CueRunChapter {
	id: number;
	/** What the agent said. Empty for calls made before it said anything. */
	text: string;
	startedAt: number;
	/** Every call made in this chapter, including those no longer in `steps`. */
	stepCount: number;
	failedCount: number;
	steps: CueRunStep[];
}

export interface CueRunStory {
	/** Oldest first. The last one is where the run is now. */
	chapters: CueRunChapter[];
	droppedChapters: number;
}

/** How long this subscription's completed runs usually take. */
export interface CueTypicalRuntime {
	medianMs: number;
	/** How many completed runs the median rests on. */
	runs: number;
}

/** Where one active run is, in one line. */
export interface CueRunProgress {
	runId: string;
	/** The agent's latest statement on one line, or null when it has made none. */
	headline: string | null;
	/** The call running now, else the last one made. Null when there is none. */
	step: CueRunStep | null;
	/** Null when too few runs have completed to say. */
	typical: CueTypicalRuntime | null;
}

export interface CueRunStoryRecorder {
	/** One parsed provider event, as it streams in. */
	handleEvent(event: ParsedEvent): void;
	/** A copy, safe to hand to another process. */
	story(): CueRunStory;
}

export function createCueRunStoryRecorder(
	provider: string,
	now: () => number = Date.now
): CueRunStoryRecorder {
	const mapper = createTurnEventMapper({ agentId: provider, now });
	const deltas = streamsTokenDeltaText(provider);
	const chapters: CueRunChapter[] = [];
	let droppedChapters = 0;
	let keptSteps = 0;
	let nextId = 1;

	const openChapter = (text: string): CueRunChapter => {
		const chapter: CueRunChapter = {
			id: nextId++,
			text,
			startedAt: now(),
			stepCount: 0,
			failedCount: 0,
			steps: [],
		};
		chapters.push(chapter);
		if (chapters.length > MAX_STORY_CHAPTERS) {
			keptSteps -= chapters.shift()?.steps.length ?? 0;
			droppedChapters++;
		}
		return chapter;
	};

	const say = (text: string): void => {
		const current = chapters[chapters.length - 1];
		// Prose with no call in between is still one statement: a provider that streams it in
		// pieces would otherwise open a chapter per word.
		if (current?.text && current.stepCount === 0) {
			if (!deltas && current.text.startsWith(text.trim().slice(0, MAX_CHAPTER_CHARS))) return;
			if (current.text.length >= MAX_CHAPTER_CHARS) return;
			current.text = (current.text + (deltas ? '' : '\n') + text).slice(0, MAX_CHAPTER_CHARS);
			return;
		}
		if (!text.trim()) return;
		openChapter(text.trimStart().slice(0, MAX_CHAPTER_CHARS));
	};

	const findStep = (
		tool: TurnToolCall
	): { chapter: CueRunChapter; step: CueRunStep } | undefined => {
		for (let i = chapters.length - 1; i >= 0; i--) {
			const chapter = chapters[i];
			const step = chapter.steps.find((candidate) => candidate.id === tool.id);
			if (step) return { chapter, step };
		}
		return undefined;
	};

	const dropOldestStep = (): void => {
		const oldest = chapters.find((chapter) => chapter.steps.length > 0);
		if (!oldest) return;
		oldest.steps.shift();
		keptSteps--;
	};

	const call = (tool: TurnToolCall): void => {
		const state = toolStateOf(tool);
		const status = describeToolActivityStatus(state);
		const known = tool.id ? findStep(tool) : undefined;
		if (known) {
			if (known.step.status === 'running' && status !== 'running') {
				known.step.status = status;
				known.step.endedAt = now();
				if (status === 'failed') known.chapter.failedCount++;
			}
			return;
		}
		const chapter = chapters[chapters.length - 1] ?? openChapter('');
		const at = now();
		chapter.steps.push({
			id: tool.id ?? `step-${nextId++}`,
			...describeToolIntent(tool.name, state.input),
			status,
			startedAt: at,
			...(status === 'running' ? {} : { endedAt: at }),
		});
		chapter.stepCount++;
		if (status === 'failed') chapter.failedCount++;
		keptSteps++;
		if (keptSteps > MAX_STORY_STEPS) dropOldestStep();
	};

	return {
		handleEvent(event) {
			// A subagent's words and calls are its own. The call that started it stays as one step.
			if (subagentDisplayParentOf(event)) return;
			for (const mapped of mapper.map(event)) {
				if (mapped.kind === 'text') say(mapped.text);
				else if (mapped.kind === 'thinking' && mapped.answer) say(mapped.text);
				else if (mapped.kind === 'tool') call(mapped.tool);
			}
		},
		story: () => ({
			chapters: chapters.map((chapter) => ({
				...chapter,
				steps: chapter.steps.map((step) => ({ ...step })),
			})),
			droppedChapters,
		}),
	};
}

/** Where a run is, read off its story. Both parts are null for a run with no story. */
export function summarizeCueRunStory(
	story: CueRunStory | null
): Pick<CueRunProgress, 'headline' | 'step'> {
	const newestFirst = [...(story?.chapters ?? [])].reverse();
	const said = newestFirst.find((chapter) => chapter.text.trim());
	const steps = newestFirst.flatMap((chapter) => [...chapter.steps].reverse());
	return {
		headline: said ? cueRunHeadline(said.text) : null,
		step: steps.find((step) => step.status === 'running') ?? steps[0] ?? null,
	};
}

/** A statement as one line of plain text: its first paragraph, so a heading is not run into the body. */
export function cueRunHeadline(text: string): string {
	const [opening] = text.trim().split(/\n\s*\n/, 1);
	return truncateAtWordBoundary(collapseWhitespace(stripMarkdown(opening)), MAX_HEADLINE_CHARS);
}
