/**
 * An agent's own Auto Drive filter: patterns a model writes from the user's
 * instructions, saying which finished replies those instructions act on.
 *
 * The built-in patterns in `autoDrivePrefilter.ts` know that a reply asks
 * something. They cannot know that this user only answers questions about cost,
 * or acts on a pull request nobody asked about. So when instructions are saved,
 * the agent's model reads them once and writes patterns for both, with replies
 * each pattern set must and must not let through to the Auto Drive model.
 *
 * The patterns are untrusted text. `readAutoDriveFilter()` is the one way in,
 * from a model's answer and from the stored file alike: it bounds the count and
 * the size, refuses a pattern that could hang (`boundedRegex.ts`), and runs the
 * patterns against their own examples. A filter that fails any of it does not
 * exist, and replies are sorted by the built-in patterns alone.
 *
 * Pure. Writing and storing filters is `src/main/auto-drive/filter-store.ts`.
 */

import { AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH } from './autoDrive';
import { scanReply } from './replyPrefilter';
import {
	coversAllFinishedWork,
	sortByOwnPatterns,
	type AutoDriveOwnPattern,
} from './autoDrivePrefilter';
import { compileBoundedRegex } from './boundedRegex';

/**
 * Part of a filter's key. Raise it when the prompt or these rules change enough
 * that a stored filter should be written again.
 */
export const AUTO_DRIVE_FILTER_VERSION = 2;

export const AUTO_DRIVE_FILTER_MAX_PATTERNS = 12;
const MAX_ID_LENGTH = 40;
const MIN_EXAMPLES = 4;
const MAX_EXAMPLES = 12;
const MAX_EXAMPLE_LENGTH = 600;

/**
 * Ordinary ends of a turn: they ask nothing, and use the words reports are full
 * of ("but", "next", "can", "left", an old failure). `always` patterns that catch
 * many of them would send nearly every turn to the model, which is what a filter
 * is there to prevent. Written for this check, not taken from a conversation.
 */
const ORDINARY_REPORTS: readonly string[] = [
	'The menu now opens on the left, and the old one is gone. You can see it on the settings page.',
	'I changed the date parser so that it reads both formats. The old format still works.',
	'The report covers March to June. June is lower than May, but higher than the year before.',
	'The list has 40 names. Three were there twice, so I kept the newer row of each.',
	'It was the cache. The page read an old copy, and now it reads the new one after each save.',
	'The import failed last week because of a missing column. That column is there now.',
	'Two readers can open the file at the same time. Only one of them can write to it.',
	'The new header is live. It is smaller on a phone and the logo is on the left.',
	'I moved the notes into one folder and updated the links that pointed at the old place.',
	'The answer is in the second chapter: the author changed his mind after the trip.',
	'The job runs every hour and writes a short log. The next run is at noon.',
	'I read all twelve pages. The strongest argument is on page four, and the weakest is the last.',
	'The chart shows sales by region. I left out the regions with no data.',
	'The search is faster now because it reads the index first. A typical query takes 20 ms.',
	'I did not change the login page. The only file I touched is the one for the footer.',
	'Your meeting moved to Tuesday at three. The room is the same.',
	'The function returns early when the list is empty, so the loop below never sees a null.',
	'The letter is shorter now, and it opens with the date of the event.',
	'I compared the two plans. The first is simpler, and the second covers more cases.',
	'The photo is cropped to a square, and the colors are a little warmer.',
];
const MAX_ORDINARY_REPORTS_CAUGHT = 5;

/** One pattern as it is stored and shown. */
export interface AutoDriveFilterPattern {
	/** Names the pattern in the log and in the settings form. */
	id: string;
	/** The regular expression, without delimiters. Always case-insensitive. */
	regex: string;
	/** `asked`: counts in a reply that asks something. `always`: in any reply. */
	when: AutoDriveOwnPattern['when'];
}

/** What a model writes, and what is stored. */
export interface AutoDriveFilter {
	patterns: AutoDriveFilterPattern[];
	/** Replies the instructions act on. Every one reaches the model. */
	match: string[];
	/** Replies they do not act on. None does. */
	skip: string[];
}

/** A filter that passed its checks, ready to sort replies. */
export interface CompiledAutoDriveFilter {
	filter: AutoDriveFilter;
	patterns: readonly AutoDriveOwnPattern[];
}

/** The text a filter belongs to. The caller hashes it: any change is another filter. */
export function autoDriveFilterKeyText(instructions: string): string {
	const text = instructions.trim().slice(0, AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH);
	return `${AUTO_DRIVE_FILTER_VERSION}\n${text}`;
}

/**
 * The shape the model is held to, where the model takes one. The limits are
 * `readAutoDriveFilter()`'s to check. Examples first, so the patterns are written
 * for them.
 */
export const AUTO_DRIVE_FILTER_SCHEMA: Record<string, unknown> = {
	type: 'object',
	properties: {
		match: { type: 'array', items: { type: 'string' } },
		skip: { type: 'array', items: { type: 'string' } },
		patterns: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					id: { type: 'string' },
					when: { type: 'string', enum: ['asked', 'always'] },
					regex: { type: 'string' },
				},
				required: ['id', 'when', 'regex'],
				additionalProperties: false,
			},
		},
	},
	required: ['match', 'skip', 'patterns'],
	additionalProperties: false,
};

export type AutoDriveFilterReading =
	| ({ ok: true } & CompiledAutoDriveFilter)
	/** Every reason found, written so the model that wrote the filter can correct it. */
	| { ok: false; problems: string[] };

/** Check a filter and compile it. The only way a pattern Maestro did not write is ever run. */
export function readAutoDriveFilter(value: unknown): AutoDriveFilterReading {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return { ok: false, problems: ['The answer is not a JSON object.'] };
	}
	const raw = value as Record<string, unknown>;
	const problems: string[] = [];
	const match = readExamples('match', raw.match, problems);
	const skip = readExamples('skip', raw.skip, problems);
	const patterns = readPatterns(raw.patterns, problems);
	if (problems.length > 0) return { ok: false, problems };

	const compiled: AutoDriveOwnPattern[] = [];
	for (const { id, regex, when } of patterns) {
		const result = compileBoundedRegex(regex);
		if (result.ok) compiled.push({ id, when, pattern: result.pattern });
		else problems.push(`The pattern "${id}" was refused: ${result.problem}.`);
	}
	// An example is only worth running against the whole set.
	if (problems.length > 0) return { ok: false, problems };

	for (const reply of match) {
		const { send, class: sorted } = sortByOwnPatterns(reply, compiled);
		if (send) continue;
		const why =
			sorted === 'off-topic'
				? 'It asks something, and no "asked" pattern catches it'
				: 'It asks nothing, and no "always" pattern catches it';
		problems.push(`This "match" reply is skipped. ${why}: ${JSON.stringify(reply)}`);
	}
	for (const reply of skip) {
		const { send, patterns: hits } = sortByOwnPatterns(reply, compiled);
		if (!send) continue;
		const own = hits.filter((id) => id.startsWith('own:')).map((id) => `"${id.slice(4)}"`);
		const why =
			own.length > 0
				? `The pattern ${own.join(', ')} catches it`
				: 'It asks something, and with no "asked" pattern every question is read';
		problems.push(`This "skip" reply is not skipped. ${why}: ${JSON.stringify(reply)}`);
	}
	if (!coversAllFinishedWork(compiled)) problems.push(...tooWide(compiled));
	if (problems.length > 0) return { ok: false, problems };
	return { ok: true, filter: { patterns, match, skip }, patterns: compiled };
}

/** `always` patterns that let through plain reports, named with one they caught. */
function tooWide(patterns: readonly AutoDriveOwnPattern[]): string[] {
	const always = patterns.filter(({ when }) => when === 'always');
	const caught = ORDINARY_REPORTS.flatMap((report) => {
		const [hit] = scanReply(report, always);
		return hit ? [{ id: hit.id, report }] : [];
	});
	if (caught.length <= MAX_ORDINARY_REPORTS_CAUGHT) return [];
	return [
		`The "always" patterns are too wide: they catch ${caught.length} of ${ORDINARY_REPORTS.length} plain reports that ask nothing. Narrow or remove them:`,
		...caught.map(({ id, report }) => `"${id}" catches ${JSON.stringify(report)}`),
	];
}

function readExamples(name: 'match' | 'skip', value: unknown, problems: string[]): string[] {
	const list = Array.isArray(value) ? value : [];
	const examples = list
		.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
		.map((item) => item.trim());
	if (examples.length !== list.length || examples.length < MIN_EXAMPLES) {
		problems.push(`"${name}" needs at least ${MIN_EXAMPLES} replies, each one text.`);
	} else if (examples.length > MAX_EXAMPLES) {
		problems.push(`"${name}" has more than ${MAX_EXAMPLES} replies.`);
	} else if (examples.some((item) => item.length > MAX_EXAMPLE_LENGTH)) {
		problems.push(`"${name}" has a reply longer than ${MAX_EXAMPLE_LENGTH} characters.`);
	}
	return examples;
}

function readPatterns(value: unknown, problems: string[]): AutoDriveFilterPattern[] {
	const list = Array.isArray(value) ? value : [];
	// None is an answer: these instructions cover questions of any kind, and nothing else.
	if (!Array.isArray(value) || list.length > AUTO_DRIVE_FILTER_MAX_PATTERNS) {
		problems.push(`"patterns" must be a list of 0 to ${AUTO_DRIVE_FILTER_MAX_PATTERNS} patterns.`);
		return [];
	}
	return list.flatMap((item, index) => {
		const { id, regex, when } = (item ?? {}) as Record<string, unknown>;
		if (typeof regex !== 'string' || !regex.trim()) {
			problems.push(`Pattern ${index + 1} has no "regex".`);
			return [];
		}
		if (when !== 'asked' && when !== 'always') {
			problems.push(`Pattern ${index + 1} needs "when": "asked" or "always".`);
			return [];
		}
		// The id is written to the log, so it is a plain word whatever the model sent.
		const name = typeof id === 'string' ? id.toLowerCase().replace(/[^a-z0-9]+/g, '-') : '';
		return [
			{
				id: name.replace(/^-|-$/g, '').slice(0, MAX_ID_LENGTH) || `pattern-${index + 1}`,
				when,
				regex: regex.trim(),
			},
		];
	});
}

/**
 * What the model reads to write a filter. After a refused answer it is shown that
 * answer and what was wrong with it.
 */
export function formatAutoDriveFilterInput(
	instructions: string,
	refused?: { answer: string; problems: readonly string[] }
): string {
	return [
		`<instructions>\n${instructions.trim()}\n</instructions>`,
		...(refused
			? [
					`<refused>\n${refused.answer.trim()}\n</refused>`,
					`<problems>\n${refused.problems.map((problem) => `- ${problem}`).join('\n')}\n</problems>`,
				]
			: []),
	].join('\n\n');
}

/** One pattern in words, for the settings form and the CLI. */
export function autoDrivePatternLabel({ id, when }: AutoDriveFilterPattern): string {
	return when === 'asked' ? `${id} (in a question)` : id;
}

/** Where the filter for one set of instructions stands. */
export interface AutoDriveFilterState {
	/** The filter in use. Absent: replies are sorted by the built-in patterns alone. */
	filter?: AutoDriveFilter;
	createdAt?: number;
	/** The agent is writing one now. A filter already in use stays in use. */
	writing: boolean;
	/** Why the last try gave no filter. */
	problem?: string;
}

/** The state in words, for the settings form and the CLI. */
export function describeAutoDriveFilterState({
	filter,
	writing,
	problem,
}: AutoDriveFilterState): string {
	const now = filter
		? 'The filter in use stays until the new one passes.'
		: 'Until there is one, every question and every failure goes to the model.';
	if (writing) return `The agent is writing a filter. ${now}`;
	if (problem) return `The last filter was not written. ${problem} ${now}`;
	if (!filter) return `These instructions have no filter yet. ${now}`;
	const reading = readAutoDriveFilter(filter);
	const scope =
		reading.ok && coversAllFinishedWork(reading.patterns)
			? 'It is about finished work in general, so no reply is skipped.'
			: filter.patterns.some(({ when }) => when === 'asked')
				? 'A question that matches no pattern is skipped.'
				: 'Every question goes to the model.';
	return `In use. ${scope} Tested on ${filter.match.length} replies it must let through and ${filter.skip.length} it must not.`;
}
