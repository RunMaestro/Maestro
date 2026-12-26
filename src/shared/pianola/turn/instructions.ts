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
	/**
	 * What each saved text says about pushing, under the exact text it was read from. It is
	 * read once, when the person saves, and a text that is not in here allows nothing.
	 */
	sharing?: Record<string, SharingVerdict>;
}

/** Whether a text lets Pianola push a chat's own branch and open its pull request. */
export interface SharingVerdict {
	/** `silent`: it is not about pushing at all. */
	allows: 'yes' | 'no' | 'silent';
	/** The words that decide it, as they stand in the text. */
	quote: string;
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

function verdicts(raw: unknown): Record<string, SharingVerdict> {
	const found: Record<string, SharingVerdict> = {};
	for (const [text, entry] of Object.entries(isRecord(raw) ? raw : {}))
		if (
			isRecord(entry) &&
			(entry.allows === 'yes' || entry.allows === 'no' || entry.allows === 'silent')
		)
			found[text] = {
				allows: entry.allows,
				quote: typeof entry.quote === 'string' ? entry.quote : '',
			};
	return found;
}

export function readPianolaInstructions(raw: unknown): PianolaInstructions {
	if (!isRecord(raw)) return NO_INSTRUCTIONS;
	return {
		everywhere: typeof raw.everywhere === 'string' ? raw.everywhere : null,
		agents: texts(raw.agents),
		groups: texts(raw.groups),
		sharing: verdicts(raw.sharing),
	};
}

type Owners = ReadonlyMap<string, Pick<PianolaScopeOwner, 'id' | 'groupId' | 'parentSessionId'>>;

/** The texts that apply to one agent, the closest last. */
function textsFor(instructions: PianolaInstructions, agentId: string, owners: Owners): string[] {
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
	return [instructions.everywhere ?? STARTER_INSTRUCTIONS, ...chain.reverse()];
}

/** Everything that applies to one agent, the closest word last so that it wins. */
export const instructionsFor = (
	instructions: PianolaInstructions,
	agentId: string,
	owners: Owners
): string =>
	textsFor(instructions, agentId, owners)
		.map((text) => text.trim())
		.filter(Boolean)
		.join('\n');

/** What a text says about pushing, or null while nobody has read it. */
export function sharingVerdict(
	{ sharing }: PianolaInstructions,
	text: string
): SharingVerdict | null {
	const known = sharing?.[text];
	if (known) return known;
	if (!text.trim()) return { allows: 'silent', quote: '' };
	return text === STARTER_INSTRUCTIONS
		? { allows: 'yes', quote: STARTER_INSTRUCTIONS.split('\n').at(-1)! }
		: null;
}

/**
 * Whether Pianola may push for one agent. The closest text that says something about it
 * decides, and one that nobody has read yet keeps the answer at no.
 */
export function allowsSharing(
	instructions: PianolaInstructions,
	agentId: string,
	owners: Owners
): boolean {
	// The starter text allows nothing before the person accepted it.
	if (instructions.everywhere === null) return false;
	const read = textsFor(instructions, agentId, owners).map((text) =>
		sharingVerdict(instructions, text)
	);
	const said = read.filter((entry) => entry?.allows !== 'silent');
	return !read.includes(null) && said.at(-1)?.allows === 'yes';
}

/** The saved texts that nobody has read for pushing yet. */
export const unreadTexts = (instructions: PianolaInstructions): string[] => [
	...new Set(
		[
			instructions.everywhere ?? '',
			...Object.values(instructions.agents),
			...Object.values(instructions.groups),
		].filter((text) => sharingVerdict(instructions, text) === null)
	),
];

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

export const SHARING_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: ['quote', 'condition', 'allows'],
	properties: {
		quote: { type: 'string' },
		condition: { type: 'string' },
		allows: { type: 'string', enum: ['yes', 'no', 'silent'] },
	},
};

/** Read a model's reply about one text. A yes needs its words to stand in the text. */
export function parseSharing(raw: string, text: string): SharingVerdict | null {
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const { allows, condition } = value;
	if (allows !== 'yes' && allows !== 'no' && allows !== 'silent') return null;
	const flat = (words: unknown): string =>
		typeof words === 'string' ? words.replace(/\s+/g, ' ').trim() : '';
	const quote = flat(value.quote);
	const stands = !!quote && flat(text).toLowerCase().includes(quote.toLowerCase());
	if (allows === 'yes' && (!stands || flat(condition)))
		return { allows: 'no', quote: stands ? quote : '' };
	return { allows, quote: stands ? quote.slice(0, 200) : '' };
}
