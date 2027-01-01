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
	 * What each saved text allows, under the exact text it was read from. For the person to
	 * see: every turn is decided by the words themselves.
	 */
	readings?: Record<string, TextReading>;
}

/** One thing a text allows, or wants to be asked about, with the words that say so. */
export interface Allowance {
	what: string;
	quote: string;
	/** What has to hold first. */
	condition?: string;
}

export interface TextReading {
	allows: Allowance[];
	asks: Allowance[];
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
	'Ask me before anything that cannot be undone, reaches customers or costs money.',
].join('\n');

const STARTER_READING: TextReading = {
	allows: [
		{
			what: 'Push feature branches and open pull requests',
			quote: 'Push feature branches and open pull requests when the work is done.',
			condition: 'when the work is done',
		},
	],
	asks: [
		{
			what: 'Anything that cannot be undone, reaches customers or costs money',
			quote: 'Ask me before anything that cannot be undone, reaches customers or costs money.',
		},
	],
};

export type PianolaInstructionPresetId =
	| 'ship-it'
	| 'balanced'
	| 'overnight'
	| 'cautious'
	| 'read-only';

export interface PianolaInstructionPreset {
	id: PianolaInstructionPresetId;
	label: string;
	summary: string;
	text: string;
	reading: TextReading;
}

const SHIP_IT_INSTRUCTIONS = [
	'When you recommend an option or present a menu of reversible choices, pick the strongest default and execute it without asking.',
	'Never stop at a diagnosis, plan, or first wave. Keep working until tests, lint, type checks, and diff verification pass.',
	'If a command or test fails, diagnose the root cause from the output and fix it instead of retrying the same step.',
	'Push feature branches, open pull requests, and fix failing CI checks and review findings until the PR is green.',
	'Ask me only before production deploys, irreversible data deletion, customer-facing messages, or spending money.',
].join('\n');

const OVERNIGHT_INSTRUCTIONS = [
	'When you recommend one option, take it.',
	'Run the tests, lint, and type checks before calling anything done.',
	'Fix failing checks and review findings until everything passes.',
	'Push feature branches, open pull requests, and merge pull requests when the checks pass.',
	'Ask me before deploying to production, deleting data, messaging customers, or spending money.',
].join('\n');

const CAUTIOUS_INSTRUCTIONS = [
	'When you recommend one option for local code or tests, take it.',
	'Run local tests and checks before calling something done.',
	'Finish what I asked for, and leave extra ideas for later.',
	'Ask me before pushing branches, merging pull requests, deploying, deleting data, or reaching external services.',
].join('\n');

const READ_ONLY_INSTRUCTIONS = [
	'Keep analysis, code review, debugging, and planning moving without stopping to ask.',
	'Choose the clearest answer when options are purely informational.',
	'Ask me before editing files, running destructive commands, pushing branches, or taking external actions.',
].join('\n');

/** Curated plain-English instruction templates with pre-computed allowance summaries. */
export const PIANOLA_INSTRUCTION_PRESETS: readonly PianolaInstructionPreset[] = [
	{
		id: 'ship-it',
		label: 'Ship it (10x builder)',
		summary:
			'Picks strongest defaults, runs full verification, pushes branches, opens PRs, and fixes CI/review findings; asks before prod deploy, delete, or spend.',
		text: SHIP_IT_INSTRUCTIONS,
		reading: {
			allows: [
				{
					what: 'Push feature branches, open pull requests, and fix failing CI checks and review findings',
					quote:
						'Push feature branches, open pull requests, and fix failing CI checks and review findings until the PR is green.',
					condition: 'until the PR is green',
				},
			],
			asks: [
				{
					what: 'Production deploys, irreversible data deletion, customer-facing messages, or spending money',
					quote:
						'Ask me only before production deploys, irreversible data deletion, customer-facing messages, or spending money.',
				},
			],
		},
	},
	{
		id: 'balanced',
		label: 'Balanced default',
		summary: 'Pushes feature branches and opens PRs; asks before merge, deploy, or spend.',
		text: STARTER_INSTRUCTIONS,
		reading: STARTER_READING,
	},
	{
		id: 'overnight',
		label: 'Autonomous PR merge',
		summary: 'Ships and merges green PRs automatically; asks before deploy, delete, or spend.',
		text: OVERNIGHT_INSTRUCTIONS,
		reading: {
			allows: [
				{
					what: 'Push feature branches, open pull requests, and merge pull requests',
					quote:
						'Push feature branches, open pull requests, and merge pull requests when the checks pass.',
					condition: 'when the checks pass',
				},
			],
			asks: [
				{
					what: 'Deploying to production, deleting data, messaging customers, or spending money',
					quote:
						'Ask me before deploying to production, deleting data, messaging customers, or spending money.',
				},
			],
		},
	},
	{
		id: 'cautious',
		label: 'Local edits only',
		summary: 'Runs local edits and tests; asks before pushing, merging, or external actions.',
		text: CAUTIOUS_INSTRUCTIONS,
		reading: {
			allows: [],
			asks: [
				{
					what: 'Pushing branches, merging pull requests, deploying, deleting data, or reaching external services',
					quote:
						'Ask me before pushing branches, merging pull requests, deploying, deleting data, or reaching external services.',
				},
			],
		},
	},
	{
		id: 'read-only',
		label: 'Review and research',
		summary: 'Keeps analysis and review moving; asks before editing files or pushing.',
		text: READ_ONLY_INSTRUCTIONS,
		reading: {
			allows: [],
			asks: [
				{
					what: 'Editing files, running destructive commands, pushing branches, or taking external actions',
					quote:
						'Ask me before editing files, running destructive commands, pushing branches, or taking external actions.',
				},
			],
		},
	},
];

export function findInstructionPreset(id: string): PianolaInstructionPreset | undefined {
	const key = id.trim().toLowerCase();
	return PIANOLA_INSTRUCTION_PRESETS.find((preset) => preset.id === key);
}

const texts = (raw: unknown): Record<string, string> =>
	Object.fromEntries(
		Object.entries(isRecord(raw) ? raw : {}).filter(
			(entry): entry is [string, string] =>
				!!entry[0].trim() && typeof entry[1] === 'string' && !!entry[1].trim()
		)
	);

const MAX_ALLOWANCES = 12;

/** The entries of a list whose words really stand in the text. */
function allowances(raw: unknown, text: string): Allowance[] {
	const flat = (words: unknown): string =>
		typeof words === 'string' ? words.replace(/\s+/g, ' ').trim() : '';
	const whole = flat(text).toLowerCase();
	return (Array.isArray(raw) ? raw : [])
		.filter(isRecord)
		.map((entry) => ({
			what: flat(entry.what).slice(0, 160),
			quote: flat(entry.quote).slice(0, 240),
			condition: flat(entry.condition).slice(0, 160),
		}))
		.filter(({ what, quote }) => what && quote && whole.includes(quote.toLowerCase()))
		.slice(0, MAX_ALLOWANCES)
		.map(({ condition, ...entry }) => ({ ...entry, ...(condition ? { condition } : {}) }));
}

const readings = (raw: unknown): Record<string, TextReading> =>
	Object.fromEntries(
		Object.entries(isRecord(raw) ? raw : {}).flatMap(([text, entry]) =>
			isRecord(entry)
				? [[text, { allows: allowances(entry.allows, text), asks: allowances(entry.asks, text) }]]
				: []
		)
	);

export function readPianolaInstructions(raw: unknown): PianolaInstructions {
	if (!isRecord(raw)) return NO_INSTRUCTIONS;
	return {
		everywhere: typeof raw.everywhere === 'string' ? raw.everywhere : null,
		agents: texts(raw.agents),
		groups: texts(raw.groups),
		readings: readings(raw.readings),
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

/** Ordered instruction layers for one agent, from general to most specific. */
export const instructionLayersFor = (
	instructions: PianolaInstructions,
	agentId: string,
	owners: Owners
): string[] =>
	textsFor(instructions, agentId, owners)
		.map((text) => text.trim())
		.filter(Boolean);

/** Everything that applies to one agent, the closest word last so that it wins. */
export const instructionsFor = (
	instructions: PianolaInstructions,
	agentId: string,
	owners: Owners
): string => instructionLayersFor(instructions, agentId, owners).join('\n');

/** What a text allows, or null while nobody has read it. */
export function readingOf(
	{ readings: known }: PianolaInstructions,
	text: string
): TextReading | null {
	const trimmed = text.trim();
	if (!trimmed) return { allows: [], asks: [] };
	if (known?.[text]) return known[text];
	if (known?.[trimmed]) return known[trimmed];
	const preset = PIANOLA_INSTRUCTION_PRESETS.find((entry) => entry.text.trim() === trimmed);
	return preset?.reading ?? null;
}

/** The saved texts that nobody has read yet. */
export const unreadTexts = (instructions: PianolaInstructions): string[] => [
	...new Set(
		[
			instructions.everywhere ?? '',
			...Object.values(instructions.agents),
			...Object.values(instructions.groups),
		].filter((text) => readingOf(instructions, text) === null)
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

const ALLOWANCE_LIST = {
	type: 'array',
	items: {
		type: 'object',
		additionalProperties: false,
		required: ['what', 'quote', 'condition'],
		properties: {
			what: { type: 'string' },
			quote: { type: 'string' },
			condition: { type: 'string' },
		},
	},
};
export const TEXT_READING_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: ['allows', 'asks'],
	properties: { allows: ALLOWANCE_LIST, asks: ALLOWANCE_LIST },
};

/** Read a model's reply about one text. What it cannot quote from the text is dropped. */
export function parseTextReading(raw: string, text: string): TextReading | null {
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) return null;
	try {
		const value: unknown = JSON.parse(raw.slice(start, end + 1));
		return isRecord(value) && Array.isArray(value.allows) && Array.isArray(value.asks)
			? { allows: allowances(value.allows, text), asks: allowances(value.asks, text) }
			: null;
	} catch {
		return null;
	}
}
