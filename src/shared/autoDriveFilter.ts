/**
 * An agent's own Auto Drive filter: patterns a model writes from the user's
 * instructions, saying which finished replies those instructions act on.
 *
 * The built-in signals in `autoDrivePrefilter.ts` know a question or a failure
 * in any reply. They cannot know that this user cares about a pull request, or a
 * cost. So when instructions are saved, the agent's model reads them once and
 * writes patterns, with replies each pattern set must and must not catch. A
 * reply the patterns hit goes to the Auto Drive model.
 *
 * The patterns are untrusted text. `readAutoDriveFilter()` is the one way in,
 * from a model's answer and from the stored file alike: it bounds the count and
 * the size, refuses a pattern that could hang (`boundedRegex.ts`), and runs the
 * patterns against their own examples. A filter that fails any of it does not
 * exist, and replies are sorted by the built-in signals alone.
 *
 * Pure. Writing and storing filters is `src/main/auto-drive/filter-store.ts`.
 */

import { AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH } from './autoDrive';
import { coversAllFinishedWork } from './autoDrivePrefilter';
import { compileBoundedRegex } from './boundedRegex';
import { scanReply, type ReplyPattern } from './replyPrefilter';

/**
 * Part of a filter's key. Raise it when the prompt or these rules change enough
 * that a stored filter should be written again.
 */
export const AUTO_DRIVE_FILTER_VERSION = 1;

export const AUTO_DRIVE_FILTER_MAX_PATTERNS = 12;
const MAX_ID_LENGTH = 40;
const MIN_EXAMPLES = 4;
const MAX_EXAMPLES = 12;
const MAX_EXAMPLE_LENGTH = 600;

/** One pattern as it is stored and shown. */
export interface AutoDriveFilterPattern {
	/** Names the pattern in the log and in the settings form. */
	id: string;
	/** The regular expression, without delimiters. Always case-insensitive. */
	regex: string;
}

/** What a model writes, and what is stored. */
export interface AutoDriveFilter {
	patterns: AutoDriveFilterPattern[];
	/** Replies the instructions act on. The patterns catch every one. */
	match: string[];
	/** Replies they do not act on. The patterns catch none. */
	skip: string[];
}

/** A filter that passed its checks, ready to sort replies. */
export interface CompiledAutoDriveFilter {
	filter: AutoDriveFilter;
	patterns: readonly ReplyPattern[];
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
				properties: { id: { type: 'string' }, regex: { type: 'string' } },
				required: ['id', 'regex'],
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

	const compiled: ReplyPattern[] = [];
	for (const { id, regex } of patterns) {
		const result = compileBoundedRegex(regex);
		if (result.ok) compiled.push({ id, pattern: result.pattern });
		else problems.push(`The pattern "${id}" was refused: ${result.problem}.`);
	}
	// An example is only worth running against the whole set.
	if (problems.length > 0) return { ok: false, problems };

	for (const reply of match) {
		if (scanReply(reply, compiled).length === 0) {
			problems.push(`No pattern catches this "match" reply: ${JSON.stringify(reply)}`);
		}
	}
	for (const reply of skip) {
		const hits = scanReply(reply, compiled);
		if (hits.length > 0) {
			problems.push(
				`The pattern "${hits[0].id}" catches this "skip" reply: ${JSON.stringify(reply)}`
			);
		}
	}
	if (problems.length > 0) return { ok: false, problems };
	return { ok: true, filter: { patterns, match, skip }, patterns: compiled };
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
	if (list.length === 0 || list.length > AUTO_DRIVE_FILTER_MAX_PATTERNS) {
		problems.push(`"patterns" needs 1 to ${AUTO_DRIVE_FILTER_MAX_PATTERNS} patterns.`);
		return [];
	}
	return list.flatMap((item, index) => {
		const { id, regex } = (item ?? {}) as Record<string, unknown>;
		if (typeof regex !== 'string' || !regex.trim()) {
			problems.push(`Pattern ${index + 1} has no "regex".`);
			return [];
		}
		// The id is written to the log, so it is a plain word whatever the model sent.
		const name = typeof id === 'string' ? id.toLowerCase().replace(/[^a-z0-9]+/g, '-') : '';
		return [
			{
				id: name.replace(/^-|-$/g, '').slice(0, MAX_ID_LENGTH) || `pattern-${index + 1}`,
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

/** Where the filter for one set of instructions stands. */
export interface AutoDriveFilterState {
	/** The filter in use. Absent: replies are sorted by the built-in signals alone. */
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
		: 'Until there is one, replies are sorted by the built-in signals only.';
	if (writing) return `The agent is writing a filter. ${now}`;
	if (problem) return `The last filter was not written. ${problem} ${now}`;
	if (!filter) return `These instructions have no filter yet. ${now}`;
	const reading = readAutoDriveFilter(filter);
	const all =
		reading.ok && coversAllFinishedWork(reading.patterns)
			? ' It is about finished work in general, so no reply is skipped.'
			: '';
	return `In use. Tested on ${filter.match.length} replies it must catch and ${filter.skip.length} it must not.${all}`;
}
