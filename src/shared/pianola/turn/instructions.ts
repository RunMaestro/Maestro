/**
 * What the person told Pianola in plain words. PURE.
 *
 * One text for all of Maestro, and one for an agent or a group where it differs.
 * Instructions only ever come from the person, in Pianola's own surfaces.
 */

import { stripMarkdown } from '../../markdown';
import { isRecord } from '../../typeGuards';
import type { PianolaDecisionRecord } from '../storage';
import type { PianolaScopeOwner } from '../pianola-scope';

export interface PianolaInstructions {
	/** Null until the person saved something. The starter text applies meanwhile. */
	everywhere: string | null;
	agents: Record<string, string>;
	groups: Record<string, string>;
}

export const NO_INSTRUCTIONS: PianolaInstructions = { everywhere: null, agents: {}, groups: {} };

export const MAX_INSTRUCTION_CHARS = 8000;

/**
 * Shown next to the button before it is pressed, line by line, so that pressing it
 * accepts what it says. Everything here can be edited or removed.
 */
export const STARTER_INSTRUCTIONS = [
	'When you recommend one option, take it.',
	'Choose the simplest option that can be undone.',
	'Run the tests before you call something done.',
	'Finish what I asked for, and leave extra ideas for later.',
	'Push feature branches and open pull requests when the work is done.',
].join('\n');

const texts = (raw: unknown): Record<string, string> =>
	Object.fromEntries(
		Object.entries(isRecord(raw) ? raw : {}).filter(
			(entry): entry is [string, string] =>
				!!entry[0].trim() && typeof entry[1] === 'string' && !!entry[1].trim()
		)
	);

export function readPianolaInstructions(raw: unknown): PianolaInstructions {
	if (!isRecord(raw)) return NO_INSTRUCTIONS;
	return {
		everywhere: typeof raw.everywhere === 'string' ? raw.everywhere : null,
		agents: texts(raw.agents),
		groups: texts(raw.groups),
	};
}

/** Everything that applies to one agent, the closest word last so that it wins. */
export function instructionsFor(
	instructions: PianolaInstructions,
	agentId: string,
	owners: ReadonlyMap<string, Pick<PianolaScopeOwner, 'id' | 'groupId' | 'parentSessionId'>>
): string {
	const chain: string[] = [];
	const seen = new Set<string>();
	for (let owner = owners.get(agentId); owner && !seen.has(owner.id); ) {
		seen.add(owner.id);
		const own = instructions.agents[owner.id];
		const group = owner.groupId ? instructions.groups[owner.groupId] : undefined;
		if (own) chain.push(own);
		if (group) chain.push(group);
		owner = owner.parentSessionId ? owners.get(owner.parentSessionId) : undefined;
	}
	return [instructions.everywhere ?? STARTER_INSTRUCTIONS, ...chain.reverse()]
		.map((text) => text.trim())
		.filter(Boolean)
		.join('\n');
}

/** How often an answer is worth drafting from, and how long a line may get. */
const DRAFT_LINES = 5;
const DRAFT_CHARS = 140;

/**
 * Lines the person could add, from answers they gave themselves. Only ever offered:
 * they count once the person saved them. High-risk answers are never a pattern.
 */
export function draftLines(
	decisions: readonly Pick<
		PianolaDecisionRecord,
		'classification' | 'decision' | 'lifecycle' | 'drive' | 'dryRun'
	>[],
	present: string
): string[] {
	const lines = new Map<string, string>();
	const flat = (text: string): string => stripMarkdown(text).replace(/\s+/g, ' ').trim();
	for (const { classification, decision, lifecycle, drive, dryRun } of decisions) {
		const answer =
			drive?.changed ??
			(decision.action === 'auto_answer' && lifecycle?.source.kind === 'human'
				? decision.answer
				: '');
		const question = flat(drive?.decided ?? classification.questionText ?? classification.topic);
		if (!answer.trim() || !question || dryRun || classification.risk === 'high') continue;
		const said = flat(answer);
		if (question.length > DRAFT_CHARS || said.length > DRAFT_CHARS) continue;
		lines.delete(question);
		lines.set(question, `When asked "${question}": ${said}`);
	}
	return [...lines.values()].filter((line) => !present.includes(line)).slice(-DRAFT_LINES);
}

const SHARES = /\b(?:push|open|create|raise)\b/i;
const SHARED_THING = /\b(?:feature branch(?:es)?|branch(?:es)?|pull requests?|prs?)\b/i;
const FORBIDS =
	/\b(?:never|do(?:n't| not)|not|no|without|leave|ask|only (?:i|me)|for me|unless|except|before)\b/i;

/**
 * Whether the person's words allow pushing a feature branch and opening its pull
 * request. A line has to say so plainly, and any line against it wins.
 */
export function allowsSharing(instructions: string): boolean {
	const lines = instructions
		.split(/\n|(?<=[.!?;])\s+|,?\s+but\s+/i)
		.filter((line) => SHARES.test(line) && SHARED_THING.test(line));
	return (
		lines.some((line) => !FORBIDS.test(line)) &&
		!lines.some((line) => FORBIDS.test(line)) &&
		lines.some((line) => /\bpush\b/i.test(line)) &&
		lines.some((line) => /\b(?:pull requests?|prs?)\b/i.test(line))
	);
}
