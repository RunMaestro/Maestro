/**
 * Start context (pure): what a Claude Code session carried before any work.
 *
 * The first request of a session holds the instruction files, the system
 * prompts, the skill, subagent and MCP lists, and hook text. Every later request
 * reads that text again, so its cost follows the whole conversation. This module
 * reads it from the session's own transcript:
 *
 * - the SIZE is the provider's count: the input, cache-read and cache-write
 *   tokens of the first request;
 * - the PARTS are the attachments Claude Code records before that request, each
 *   sized by its text. The characters in one token are MEASURED, from how much
 *   the provider's count grew when a request added only tool output: current
 *   models come to about 2.4, and the usual estimate of 4 left half of the
 *   start unexplained. What the parts do not explain (built-in tool definitions, estimate
 *   error) is its own figure and is never spread over them;
 * - the COST SHARE prices the start context in every request against the whole
 *   conversation, at the list prices in `modelPricing.ts`. It is a share, never an
 *   amount: a subscription is not billed by the token;
 * - UNUSED names what was offered and never called in the sessions read. That is
 *   an observation, not a verdict: a session next week may need it.
 *
 * `createStartContextFold()` reads one transcript line by line;
 * `summarizeStartContext()` joins the sessions. Finding the files is
 * `collectStartContext()` in `src/main/start-context.ts`. The report belongs to
 * the context footprint audit (`contextFootprint.ts`), which sizes files on disk
 * and knows nothing about delivery; this is its measured half.
 */

import { formatCount, formatNameList } from './formatters';
import { calculateModelCost } from './modelPricing';
import { percentileOfSorted } from './percentiles';

export const START_CONTEXT_CATEGORIES = [
	'instructions',
	'maestro-prompt',
	'provider-prompt',
	'skills',
	'subagents',
	'mcp',
	'hooks',
	'first-message',
	'other',
] as const;
export type StartContextCategory = (typeof START_CONTEXT_CATEGORIES)[number];

export const START_CONTEXT_CATEGORY_LABELS: Record<StartContextCategory, string> = {
	instructions: 'Instruction files',
	'maestro-prompt': 'Maestro system prompt',
	'provider-prompt': 'Claude Code system prompt',
	skills: 'Skill list',
	subagents: 'Subagent list',
	mcp: 'MCP tool names and instructions',
	hooks: 'Hook text',
	'first-message': 'First message',
	other: 'Environment and other notes',
};

/** What can be offered to a session and never called. */
export const START_CONTEXT_OFFER_KINDS = ['skills', 'subagents', 'mcp'] as const;
export type StartContextOfferKind = (typeof START_CONTEXT_OFFER_KINDS)[number];

const OFFER_NOUNS: Record<StartContextOfferKind, readonly [string, string]> = {
	skills: ['skill', 'skills'],
	subagents: ['subagent type', 'subagent types'],
	mcp: ['MCP server', 'MCP servers'],
};

/** Where the Maestro system prompt begins in the prompt a turn carries. */
const MAESTRO_PROMPT_HEADING = '# Maestro System Context';

export interface StartContextPart {
	category: StartContextCategory;
	name: string;
	/** The length of its text. */
	chars: number;
}

/** One session, as its transcript records it. */
export interface StartContextSession {
	/** When the first request was made, epoch ms. */
	startedAt: number;
	/** The provider's own count for the first request. */
	startTokens: number;
	parts: StartContextPart[];
	/** What was called later, by the session or its subagents. */
	used: Record<StartContextOfferKind, string[]>;
	/** List price of the whole conversation, and of the start context inside it. */
	costUsd: number;
	startCostUsd: number;
	/** Characters in one token, once per request that added only tool output. */
	densities: number[];
}

/** What one transcript says about a start. */
export type StartContextParse =
	| { state: 'fresh'; session: StartContextSession }
	/** A fork or a continued conversation: its first request carries history, not a start. */
	| { state: 'continued' }
	/** No request was made. */
	| { state: 'empty' };

export interface StartContextItem {
	name: string;
	/** Average over the sessions that carried it. */
	tokens: number;
	sessions: number;
}

export interface StartContextCategoryTotal {
	category: StartContextCategory;
	/** Average over every session read. */
	tokens: number;
	/** The largest items first. */
	items: StartContextItem[];
}

export interface StartContextUnused {
	kind: StartContextOfferKind;
	/** Offered in enough sessions to judge. */
	offered: number;
	/** Offered and never called, the most expensive first. */
	unused: StartContextItem[];
	/** Estimated tokens of the unused ones, averaged over every session read. */
	unusedTokens: number;
}

export type StartContextReport =
	| {
			state: 'measured';
			days: number;
			sessions: number;
			/** Files the bound left out: older than the newest ones read. */
			omittedFiles: number;
			unreadableFiles: number;
			/** What the part sizes rest on, and whether these sessions measured it. */
			charsPerToken: number;
			charsPerTokenMeasured: boolean;
			startTokens: { median: number; smallest: number; largest: number; average: number };
			/** 0 to 1, or null when the sessions have no priced request. */
			costShare: number | null;
			categories: StartContextCategoryTotal[];
			/** Average tokens the parts do not explain. */
			unexplainedTokens: number;
			/** Null when there are too few sessions to call anything unused. */
			unused: StartContextUnused[] | null;
	  }
	| { state: 'unavailable'; reason: string };

/** The window a report covers unless the caller asks for another. */
export const START_CONTEXT_DEFAULT_DAYS = 7;
/** Fewer sessions than this say nothing about what an agent does not need. */
export const START_CONTEXT_MIN_SESSIONS_FOR_UNUSED = 5;
/** The usual estimate, for sessions that added too little text to measure. */
const DEFAULT_CHARS_PER_TOKEN = 4;
/** Less added text than this, and message framing decides the figure. */
const DENSITY_MIN_CHARS = 8_000;
const DENSITY_MIN_SAMPLES = 5;
/** The items a surface lists under one category. */
export const START_CONTEXT_ITEMS_SHOWN = 3;
/** The unused names a surface spells out. */
export const START_CONTEXT_UNUSED_NAMES_SHOWN = 8;

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as JsonRecord)
		: null;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function count(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The text of a message or a hook's content: a string, a list of strings, or text blocks. */
function textOf(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	return value
		.map((block) => {
			if (typeof block === 'string') return block;
			const text = asRecord(block)?.text;
			return typeof text === 'string' ? text : '';
		})
		.join('\n');
}

/**
 * One name for a server however it is written: a tool name spells
 * `claude_ai_Claude_Docs` where the instructions say `claude.ai Claude Docs`.
 */
function mcpServerKey(name: string): string {
	return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** The server of an `mcp__<server>__<tool>` name, or null for any other tool. */
function mcpServerOfTool(toolName: string): string | null {
	if (!toolName.startsWith('mcp__')) return null;
	const end = toolName.indexOf('__', 5);
	return end > 5 ? mcpServerKey(toolName.slice(5, end)) : null;
}

/** Which offered name a list line introduces: the longest that fits, so `a` never claims `a-b`. */
function listedName(line: string, names: readonly string[]): string | undefined {
	if (!line.startsWith('- ')) return undefined;
	const text = line.slice(2);
	let found: string | undefined;
	for (const name of names) {
		if (!text.startsWith(name) || (found && name.length <= found.length)) continue;
		if (/^(?:$|:| \()/.test(text.slice(name.length))) found = name;
	}
	return found;
}

/** Split a skill list into its entries. An entry may run over several lines. */
function skillParts(content: string, names: readonly string[]): StartContextPart[] {
	const lines = new Map<string, string[]>();
	let current: string | undefined;
	for (const line of content.split('\n')) {
		current = listedName(line, names) ?? current;
		if (current === undefined) continue;
		const entry = lines.get(current);
		if (entry) entry.push(line);
		else lines.set(current, [line]);
	}
	return [...lines].map(([name, entry]) => ({
		category: 'skills',
		name,
		chars: entry.join('\n').length,
	}));
}

function namedParts(
	category: StartContextCategory,
	names: readonly string[],
	texts: readonly string[]
): StartContextPart[] {
	return names.map((name, index) => ({
		category,
		name,
		chars: (texts[index] ?? name).length,
	}));
}

/** The parts one recorded attachment put in front of the model. */
function partsOfAttachment(attachment: JsonRecord): StartContextPart[] {
	switch (attachment.type) {
		case 'instructions': {
			const files = Array.isArray(attachment.files) ? attachment.files : [];
			return files.flatMap((entry): StartContextPart[] => {
				const file = asRecord(entry);
				if (!file || typeof file.path !== 'string' || typeof file.content !== 'string') return [];
				return [{ category: 'instructions', name: file.path, chars: file.content.length }];
			});
		}
		case 'prompt_snapshot':
			return strings(attachment.systemPrompt).flatMap((section): StartContextPart[] => {
				const at = section.indexOf(MAESTRO_PROMPT_HEADING);
				const own = at < 0 ? section : section.slice(0, at);
				const parts: StartContextPart[] = [];
				if (own.trim()) {
					parts.push({
						category: 'provider-prompt',
						name: 'Claude Code system prompt',
						chars: own.length,
					});
				}
				if (at >= 0) {
					parts.push({
						category: 'maestro-prompt',
						name: 'Maestro system prompt',
						chars: section.slice(at).length,
					});
				}
				return parts;
			});
		case 'skill_listing':
			return typeof attachment.content === 'string'
				? skillParts(attachment.content, strings(attachment.names))
				: [];
		case 'agent_listing_delta':
			return namedParts(
				'subagents',
				strings(attachment.addedTypes),
				strings(attachment.addedLines)
			);
		case 'mcp_instructions_delta':
			return namedParts(
				'mcp',
				strings(attachment.addedNames).map(mcpServerKey),
				strings(attachment.addedBlocks)
			);
		case 'deferred_tools_delta': {
			const lines = strings(attachment.addedLines);
			return strings(attachment.addedNames).map((name, index): StartContextPart => {
				const server = mcpServerOfTool(name);
				const chars = (lines[index] ?? name).length;
				return server
					? { category: 'mcp', name: server, chars }
					: { category: 'other', name: 'Built-in tool names', chars };
			});
		}
		case 'hook_additional_context':
		case 'hook_success': {
			const text = textOf(attachment.content);
			const name = typeof attachment.hookName === 'string' ? attachment.hookName : 'Hook';
			return text ? [{ category: 'hooks', name, chars: text.length }] : [];
		}
		case 'session_context': {
			const context = asRecord(attachment.context) ?? {};
			return Object.entries(context).flatMap(([name, text]): StartContextPart[] =>
				typeof text === 'string' ? [{ category: 'other', name, chars: text.length }] : []
			);
		}
		default:
			return [];
	}
}

/** Add up the parts that share a name, so a server's tools and its instructions are one item. */
function mergeParts(parts: readonly StartContextPart[]): StartContextPart[] {
	const merged = new Map<string, StartContextPart>();
	for (const part of parts) {
		const key = `${part.category}\n${part.name}`;
		const known = merged.get(key);
		if (known) known.chars += part.chars;
		else merged.set(key, { ...part });
	}
	return [...merged.values()];
}

export interface StartContextFold {
	/** One non-blank line of the session's transcript. */
	line(line: string): void;
	/** One line of a subagent's transcript: only what it called counts. */
	subagentLine(line: string): void;
	finish(): StartContextParse;
}

/** The token counts of one request. */
interface RequestUsage {
	key: string;
	model: string | undefined;
	at: number;
	input: number;
	output: number;
	read: number;
	written: number;
	written1h: number;
}

function requestUsage(entry: JsonRecord, message: JsonRecord): RequestUsage | null {
	const usage = asRecord(message.usage);
	const model = typeof message.model === 'string' ? message.model : undefined;
	// `<synthetic>` marks a line Claude Code wrote itself: no request was made.
	if (!usage || model?.startsWith('<')) return null;
	const written = count(usage.cache_creation_input_tokens);
	const written1h = count(asRecord(usage.cache_creation)?.ephemeral_1h_input_tokens);
	return {
		key: `${String(message.id)}:${String(entry.requestId)}`,
		model,
		at: Date.parse(String(entry.timestamp)) || 0,
		input: count(usage.input_tokens),
		output: count(usage.output_tokens),
		read: count(usage.cache_read_input_tokens),
		written,
		written1h: Math.min(written, written1h),
	};
}

const promptTokens = (usage: RequestUsage) => usage.input + usage.read + usage.written;

/** The length of a user line that holds nothing but text tool results, or null. */
function toolResultChars(content: unknown): number | null {
	if (!Array.isArray(content)) return null;
	let chars = 0;
	for (const entry of content) {
		const block = asRecord(entry);
		if (block?.type !== 'tool_result') return null;
		if (Array.isArray(block.content) && block.content.some((b) => asRecord(b)?.type !== 'text')) {
			return null;
		}
		chars += textOf(block.content).length;
	}
	return chars;
}

export function createStartContextFold(): StartContextFold {
	const parts: StartContextPart[] = [];
	const used: Record<StartContextOfferKind, Set<string>> = {
		skills: new Set(),
		subagents: new Set(),
		mcp: new Set(),
	};
	const seen = new Set<string>();
	const densities: number[] = [];
	let continued = false;
	let startedAt = 0;
	let startTokens: number | null = null;
	let costUsd = 0;
	let startCostUsd = 0;
	/** The newest request. A response is one line per block, and the last has the full count. */
	let current: RequestUsage | null = null;
	/** Tool output since `current`, or null once anything else joined it. */
	let addedChars: number | null = null;

	const noteCalls = (content: unknown) => {
		if (!Array.isArray(content)) return;
		for (const entry of content) {
			const block = asRecord(entry);
			if (block?.type !== 'tool_use' || typeof block.name !== 'string') continue;
			const input = asRecord(block.input);
			if (block.name === 'Skill' && typeof input?.skill === 'string') used.skills.add(input.skill);
			if (block.name === 'Agent' || block.name === 'Task') {
				used.subagents.add(
					typeof input?.subagent_type === 'string' ? input.subagent_type : 'general-purpose'
				);
			}
			const server = mcpServerOfTool(block.name);
			if (server) used.mcp.add(server);
		}
	};

	/** A skill the person started: `/name` is recorded as a command, not a Skill call. */
	const noteCommands = (text: string) => {
		for (const match of text.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) {
			used.skills.add(match[1]);
		}
	};

	/** Price the request that just ended. */
	const settle = () => {
		if (!current || startTokens === null) return;
		const { model, input, output, read, written, written1h } = current;
		costUsd += calculateModelCost(
			{
				inputTokens: input,
				outputTokens: output,
				cacheReadTokens: read,
				cacheCreationTokens: written,
				cacheCreation1hTokens: written1h,
			},
			model
		);
		// The start context is the front of every prompt: read from the cache
		// first, then written again when the cache was lost, then sent fresh.
		const startRead = Math.min(startTokens, read);
		const startWritten = Math.min(startTokens - startRead, written);
		startCostUsd += calculateModelCost(
			{
				inputTokens: Math.min(startTokens - startRead - startWritten, input),
				outputTokens: 0,
				cacheReadTokens: startRead,
				cacheCreationTokens: startWritten,
				cacheCreation1hTokens: written > 0 ? (startWritten * written1h) / written : 0,
			},
			model
		);
	};

	const noteRequest = (next: RequestUsage) => {
		if (next.key === current?.key) {
			current = next;
			return;
		}
		if (seen.has(next.key) || promptTokens(next) === 0) return;
		seen.add(next.key);
		settle();
		if (startTokens === null) {
			startTokens = promptTokens(next);
			startedAt = next.at;
		} else if (current && addedChars !== null && addedChars >= DENSITY_MIN_CHARS) {
			const added = promptTokens(next) - promptTokens(current) - current.output;
			if (added > 0) densities.push(addedChars / added);
		}
		current = next;
		addedChars = 0;
	};

	const read = (line: string, subagent: boolean) => {
		let entry: JsonRecord | null;
		try {
			entry = asRecord(JSON.parse(line));
		} catch {
			// A line cut short by a crash or a write in progress.
			return;
		}
		if (!entry) return;
		const message = asRecord(entry.message);
		if (entry.type === 'assistant' && message) {
			noteCalls(message.content);
			if (subagent) return;
			const usage = requestUsage(entry, message);
			if (usage) noteRequest(usage);
			return;
		}
		if (subagent) return;
		if (startTokens === null && (entry.forkedFrom || entry.isCompactSummary)) continued = true;
		if (entry.type === 'user' && message) {
			const text = textOf(message.content);
			noteCommands(text);
			const chars = toolResultChars(message.content);
			addedChars = addedChars === null || chars === null ? null : addedChars + chars;
			if (startTokens === null && text) {
				parts.push({ category: 'first-message', name: 'First message', chars: text.length });
			}
			return;
		}
		if (entry.type === 'system' && entry.subtype === 'compact_boundary') addedChars = null;
		if (entry.type === 'attachment') {
			addedChars = null;
			const attachment = startTokens === null ? asRecord(entry.attachment) : null;
			if (attachment) parts.push(...partsOfAttachment(attachment));
		}
	};

	return {
		line: (line) => read(line, false),
		subagentLine: (line) => read(line, true),
		finish() {
			if (startTokens === null) return { state: 'empty' };
			if (continued) return { state: 'continued' };
			settle();
			current = null;
			return {
				state: 'fresh',
				session: {
					startedAt,
					startTokens,
					parts: mergeParts(parts),
					used: {
						skills: [...used.skills],
						subagents: [...used.subagents],
						mcp: [...used.mcp],
					},
					costUsd,
					startCostUsd,
					densities,
				},
			};
		},
	};
}

/** Characters in one token over these sessions, or the usual estimate when they do not say. */
function measureDensity(sessions: readonly StartContextSession[]): {
	charsPerToken: number;
	measured: boolean;
} {
	const samples = sessions.flatMap((session) => session.densities).sort((a, b) => a - b);
	return samples.length < DENSITY_MIN_SAMPLES
		? { charsPerToken: DEFAULT_CHARS_PER_TOKEN, measured: false }
		: { charsPerToken: percentileOfSorted(samples, 50), measured: true };
}

function byTokens(a: StartContextItem, b: StartContextItem): number {
	return b.tokens - a.tokens || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** The items of one category over every session, each averaged over the sessions that carried it. */
function itemsOf(
	sessions: readonly StartContextSession[],
	category: StartContextCategory,
	charsPerToken: number
): StartContextItem[] {
	const sums = new Map<string, { chars: number; sessions: number }>();
	for (const session of sessions) {
		for (const part of session.parts) {
			if (part.category !== category) continue;
			const sum = sums.get(part.name) ?? { chars: 0, sessions: 0 };
			sum.chars += part.chars;
			sum.sessions += 1;
			sums.set(part.name, sum);
		}
	}
	return [...sums]
		.map(([name, sum]) => ({
			name,
			tokens: Math.round(sum.chars / sum.sessions / charsPerToken),
			sessions: sum.sessions,
		}))
		.sort(byTokens);
}

/** Whether a call names an offered item. A plugin's skill may be called without its prefix. */
function isUsed(name: string, used: ReadonlySet<string>): boolean {
	return used.has(name) || used.has(name.slice(name.lastIndexOf(':') + 1));
}

function unusedOf(
	sessions: readonly StartContextSession[],
	kind: StartContextOfferKind,
	charsPerToken: number
): StartContextUnused {
	// An item a few sessions carried has had no fair chance to be used.
	const offered = itemsOf(sessions, kind, charsPerToken).filter(
		(item) => item.sessions >= START_CONTEXT_MIN_SESSIONS_FOR_UNUSED
	);
	const used = new Set(sessions.flatMap((session) => session.used[kind]));
	const unused = offered.filter((item) => !isUsed(item.name, used));
	return {
		kind,
		offered: offered.length,
		unused,
		// Over every session, so it can never exceed the average of its own list.
		unusedTokens: Math.round(
			unused.reduce((sum, item) => sum + item.tokens * item.sessions, 0) / sessions.length
		),
	};
}

export function summarizeStartContext(
	sessions: readonly StartContextSession[],
	bounds: { days: number; omittedFiles: number; unreadableFiles: number }
): StartContextReport {
	if (sessions.length === 0) {
		const unread =
			bounds.unreadableFiles > 0 ? ` ${bounds.unreadableFiles} could not be read.` : '';
		return {
			state: 'unavailable',
			reason: `No Claude Code session started in this agent's folder in the last ${bounds.days} days.${unread}`,
		};
	}
	const { charsPerToken, measured } = measureDensity(sessions);
	const sizes = sessions.map((session) => session.startTokens).sort((a, b) => a - b);
	const average = sizes.reduce((sum, size) => sum + size, 0) / sizes.length;
	const categories = START_CONTEXT_CATEGORIES.flatMap((category): StartContextCategoryTotal[] => {
		const items = itemsOf(sessions, category, charsPerToken);
		const total = items.reduce((sum, item) => sum + item.tokens * item.sessions, 0);
		return total > 0 ? [{ category, tokens: Math.round(total / sessions.length), items }] : [];
	}).sort((a, b) => b.tokens - a.tokens);
	const explained = categories.reduce((sum, entry) => sum + entry.tokens, 0);
	const cost = sessions.reduce((sum, session) => sum + session.costUsd, 0);
	const startCost = sessions.reduce((sum, session) => sum + session.startCostUsd, 0);
	return {
		state: 'measured',
		days: bounds.days,
		sessions: sessions.length,
		omittedFiles: bounds.omittedFiles,
		unreadableFiles: bounds.unreadableFiles,
		charsPerToken,
		charsPerTokenMeasured: measured,
		startTokens: {
			median: Math.round(percentileOfSorted(sizes, 50)),
			smallest: sizes[0],
			largest: sizes[sizes.length - 1],
			average: Math.round(average),
		},
		costShare: cost > 0 ? startCost / cost : null,
		categories,
		unexplainedTokens: Math.max(0, Math.round(average) - explained),
		unused:
			sessions.length < START_CONTEXT_MIN_SESSIONS_FOR_UNUSED
				? null
				: START_CONTEXT_OFFER_KINDS.map((kind) => unusedOf(sessions, kind, charsPerToken)).filter(
						(entry) => entry.unused.length > 0
					),
	};
}

export type MeasuredStartContext = Extract<StartContextReport, { state: 'measured' }>;

export const START_CONTEXT_UNEXPLAINED_LABEL = 'Not itemised';
export const START_CONTEXT_UNEXPLAINED_NOTE =
	'Built-in tool definitions, which a transcript does not record, and the error of the estimates.';

/** What the figures rest on, and whose sessions they cover. */
export function startContextBasis(report: MeasuredStartContext): string {
	const density = `${report.charsPerToken.toFixed(1)} characters a token, ${report.charsPerTokenMeasured ? 'measured in these sessions' : 'the usual estimate'}`;
	return `The start size is the provider's count. Part sizes are estimates (${density}). Every fresh Claude Code session recorded for this folder counts, whichever agent started it; forks and continued conversations do not.`;
}

function percent(fraction: number): string {
	const value = fraction * 100;
	return value > 0 && value < 1 ? '<1%' : `${Math.round(value)}%`;
}

/** A part's share of the average start, as the surfaces print it. */
export function startContextShare(report: MeasuredStartContext, tokens: number): string {
	return percent(report.startTokens.average > 0 ? tokens / report.startTokens.average : 0);
}

/** The headline: how big a start is, and what reading it again costs. */
export function describeStartContext(report: MeasuredStartContext): string[] {
	const { startTokens, sessions, days, costShare } = report;
	const lines = [
		`Median start: ${formatCount(startTokens.median)} tokens over ${formatCount(sessions)} session${sessions === 1 ? '' : 's'} in the last ${days} days (${formatCount(startTokens.smallest)} to ${formatCount(startTokens.largest)}).`,
	];
	if (costShare !== null) {
		lines.push(
			`Sending and re-reading it was ${percent(costShare)} of the cost of these sessions at list prices, subagents not counted.`
		);
	}
	const gaps: string[] = [];
	if (report.omittedFiles > 0) gaps.push(`${formatCount(report.omittedFiles)} older were not read`);
	if (report.unreadableFiles > 0) {
		gaps.push(`${formatCount(report.unreadableFiles)} could not be read`);
	}
	if (gaps.length > 0) lines.push(`Transcripts left out: ${gaps.join(', ')}.`);
	return lines;
}

/** The single files, prompts and list entries that weigh most, across every source. */
export function largestStartContextItems(
	report: MeasuredStartContext,
	limit = START_CONTEXT_ITEMS_SHOWN
): StartContextItem[] {
	return report.categories
		.flatMap((entry) => entry.items)
		.sort(byTokens)
		.slice(0, limit);
}

/** What was offered and never called, one sentence per kind. */
export function describeStartContextUnused(report: MeasuredStartContext): string[] {
	if (report.unused === null) {
		return [
			`Too few sessions to say what goes unused (${START_CONTEXT_MIN_SESSIONS_FOR_UNUSED} are needed).`,
		];
	}
	return report.unused.map((entry) => {
		const shown = entry.unused.slice(0, START_CONTEXT_UNUSED_NAMES_SHOWN).map((item) => item.name);
		const more = entry.unused.length - shown.length;
		const names = more > 0 ? [...shown, `${formatCount(more)} more`] : shown;
		const noun = OFFER_NOUNS[entry.kind][entry.offered === 1 ? 0 : 1];
		return `${formatCount(entry.unused.length)} of ${formatCount(entry.offered)} ${noun}, about ${formatCount(entry.unusedTokens)} tokens a session: ${formatNameList(names)}.`;
	});
}

/** The report as plain text, for `maestro-cli agent footprint`. */
export function formatStartContext(report: StartContextReport): string[] {
	const heading = "MEASURED START CONTEXT: read from Claude Code's own transcripts";
	if (report.state === 'unavailable') return [heading, `  ${report.reason}`];
	const lines = [heading, ...describeStartContext(report).map((line) => `  ${line}`)];
	lines.push('', '  Average session, by source');
	for (const entry of report.categories) {
		lines.push(
			`  ${START_CONTEXT_CATEGORY_LABELS[entry.category]}  ${formatCount(entry.tokens)} tokens  ${startContextShare(report, entry.tokens)}`
		);
		if (entry.items.length < 2 && entry.category !== 'instructions') continue;
		for (const item of entry.items.slice(0, START_CONTEXT_ITEMS_SHOWN)) {
			lines.push(`    ${item.name}  ${formatCount(item.tokens)}`);
		}
	}
	lines.push(
		`  ${START_CONTEXT_UNEXPLAINED_LABEL}  ${formatCount(report.unexplainedTokens)} tokens  ${startContextShare(report, report.unexplainedTokens)}`,
		`    ${START_CONTEXT_UNEXPLAINED_NOTE}`,
		'',
		'  Offered and never called in these sessions'
	);
	const unused = describeStartContextUnused(report);
	lines.push(...(unused.length > 0 ? unused : ['Nothing.']).map((line) => `  ${line}`));
	lines.push('', `  ${startContextBasis(report)}`);
	return lines;
}
