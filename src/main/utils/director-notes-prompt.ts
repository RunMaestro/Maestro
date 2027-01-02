/**
 * Director's Notes synopsis prompt builder.
 *
 * Shared by the desktop IPC handler (`ipc/handlers/director-notes.ts`) and the
 * web/CLI command callback (`web-server/web-server-factory.ts`). Both previously
 * carried their own copy of this logic - and the same bug: they listed EVERY
 * history file in the manifest and only applied the lookback window to the stat
 * counters. With a large history corpus (e.g. 160+ files / tens of MB) the
 * batch grooming agent burned its entire timeout reading multi-MB JSON files
 * that were out of range, never emitting synopsis text - surfacing to the user
 * as "Grooming timed out with no response".
 *
 * The manifest is now scoped to sessions that actually have at least one entry
 * inside the lookback window, so the agent only opens files it needs.
 *
 * The optional Ideal End State (see `shared/directorNotesEndState`) is folded in
 * here too: blank leaves the prompt untouched, set adds a reading-priority and
 * `progress`-section block between the base prompt and the manifest. So are the
 * opt-in Computer History digests (see `shared/directorNotesComputerHistory`).
 */

import { buildComputerHistoryBlock } from '../../shared/directorNotesComputerHistory';
import {
	buildIdealEndStateBlock,
	normalizeIdealEndState,
} from '../../shared/directorNotesEndState';
import { truncateAtWordBoundary } from '../../shared/formatters';
import { toLocalYmd } from '../../shared/localDay';
import { collapseWhitespace } from '../../shared/stringUtils';
import type { HistoryEntry } from '../../shared/types';

/** lookbackDays <= 0 means "all time" (no timestamp cutoff). */
const LOOKBACK_ALL_TIME = 0;

/** Minimal history source surface needed to build the manifest. */
export interface DirectorNotesHistorySource {
	listSessionsWithHistory(): Promise<string[]>;
	getHistoryFilePath(sessionId: string): Promise<string | null>;
	getEntries(sessionId: string): Promise<Array<{ timestamp: number }>>;
}

export interface DirectorNotesSynopsisPromptResult {
	/** Fully assembled prompt, or '' when no sessions qualify for the window. */
	prompt: string;
	/** Number of agents (sessions) with entries inside the lookback window. */
	agentCount: number;
	/** Total entries inside the lookback window. */
	entryCount: number;
}

/**
 * A merged corpus of runs performed by OTHER Maestro instances against the same
 * project (see `director-notes-shared-history.ts`). Materialized to a local
 * file by the caller, because the synopsis agent runs on this machine and
 * cannot open a path on the host that produced those runs.
 */
export interface DirectorNotesSharedHistoryFile {
	/** Absolute local path to the JSON file holding the entries. */
	filePath: string;
	/** Hostnames the entries came from. */
	hosts: string[];
	/** Entries inside the lookback window. */
	entryCount: number;
}

/**
 * Sanitize a session display name for safe embedding in AI prompts.
 * Strips markdown formatting characters and control sequences that could be
 * interpreted as prompt instructions by the AI agent.
 */
export function sanitizeDisplayName(name: string): string {
	return (
		name
			// Strip markdown headers, bold, italic, links, images
			.replace(/[#*_`~\[\]()!|>]/g, '')
			// Collapse multiple whitespace/newlines into single space
			.replace(/\s+/g, ' ')
			.trim()
	);
}

/** The lookback window: its timestamp cutoff (0 for all time) and how a person reads it. */
function synopsisWindow(lookbackDays: number): { cutoffTime: number; windowLabel: string } {
	const cutoffTime =
		lookbackDays > LOOKBACK_ALL_TIME ? Date.now() - lookbackDays * 24 * 60 * 60 * 1000 : 0;
	const nowDate = new Date().toLocaleDateString('en-US', {
		month: 'short',
		day: 'numeric',
		year: 'numeric',
	});
	const windowLabel =
		cutoffTime === 0
			? 'all time'
			: `${lookbackDays} days (${new Date(cutoffTime).toLocaleDateString('en-US', {
					month: 'short',
					day: 'numeric',
					year: 'numeric',
				})} - ${nowDate})`;
	return { cutoffTime, windowLabel };
}

/**
 * The end-state block of a synopsis prompt, and the closing reminder.
 *
 * The base prompt's output contract is its closing section, and the history
 * (plus any end-state or Computer History block) sits after it. The reminder
 * restates it last so the JSON rule is still the final thing read - free-form
 * user prose landing between the contract and the response is exactly how a
 * model talks itself into a preamble. Both are empty when there is nothing to add.
 */
function referenceSections(
	endState: string,
	hasDigests = false
): { endStateBlock: string[]; contractReminder: string[] } {
	const endStateBlock = endState ? ['---', '', buildIdealEndStateBlock(endState), ''] : [];
	const reference = [
		...(endState ? ['the Ideal End State'] : []),
		...(hasDigests ? ['the Computer History digests'] : []),
	];
	if (reference.length === 0) return { endStateBlock, contractReminder: [] };
	const sections = [
		'accomplishments',
		'challenges',
		'nextSteps',
		...(endState ? ['progress'] : []),
	];
	return {
		endStateBlock,
		contractReminder: [
			'',
			'---',
			'',
			`Reminder: ${reference.join(' and ')} above ${hasDigests ? 'are' : 'is'} reference material. Your final`,
			`message is still a single JSON object and nothing else, ${endState ? 'now carrying four' : 'carrying three'}`,
			`sections: ${sections.join(', ')}.`,
		],
	};
}

/**
 * Build the batch-grooming prompt for a Director's Notes synopsis.
 *
 * Returns the prompt plus the in-window agent/entry counts. When no session has
 * activity inside the lookback window, `prompt` is an empty string so callers
 * can short-circuit with their own "no history" response.
 */
export async function buildDirectorNotesSynopsisPrompt(params: {
	historyManager: DirectorNotesHistorySource;
	sessionNameMap: Map<string, string>;
	lookbackDays: number;
	/** The base `director-notes` system prompt text. */
	basePrompt: string;
	/**
	 * Optional Ideal End State from settings. Blank/absent leaves the prompt
	 * exactly as it was before the setting existed.
	 */
	idealEndState?: string;
	/**
	 * Optional cross-host corpus. Absent (the all-local case) leaves the prompt
	 * byte-for-byte what it was before shared history was folded in.
	 */
	sharedHistoryFile?: DirectorNotesSharedHistoryFile | null;
	/**
	 * Absolute paths of the Computer History digests of the window, when the
	 * user lets the synopsis read them. Empty or absent leaves the prompt as it was.
	 */
	computerHistoryDigests?: readonly string[];
	/**
	 * Agents whose history must stay out of the synopsis: dormant ones (a
	 * Pianola whose Encore flag is off). Their files stay on disk.
	 */
	excludeSessionIds?: ReadonlySet<string>;
}): Promise<DirectorNotesSynopsisPromptResult> {
	const { historyManager, sessionNameMap, lookbackDays, basePrompt } = params;
	const sharedHistoryFile = params.sharedHistoryFile ?? null;
	const endState = normalizeIdealEndState(params.idealEndState);

	const { cutoffTime, windowLabel } = synopsisWindow(lookbackDays);

	const sessionIds = await historyManager.listSessionsWithHistory();

	const sessionManifest: Array<{
		sessionId: string;
		displayName: string;
		historyFilePath: string;
	}> = [];
	let agentCount = 0;
	let entryCount = 0;

	for (const sessionId of sessionIds) {
		if (params.excludeSessionIds?.has(sessionId)) continue;
		const filePath = await historyManager.getHistoryFilePath(sessionId);
		if (!filePath) continue;

		const entries = await historyManager.getEntries(sessionId);
		let entriesInWindow = 0;
		for (const entry of entries) {
			if (entry.timestamp >= cutoffTime) entriesInWindow++;
		}

		// Only hand the agent files that have activity in the lookback window.
		// Listing the entire corpus forces it to open out-of-range multi-MB files
		// and exhausts the grooming timeout before it can synthesize anything.
		if (entriesInWindow === 0) continue;

		const displayName = sessionNameMap.get(sessionId) || sessionId;
		sessionManifest.push({ sessionId, displayName, historyFilePath: filePath });
		agentCount++;
		entryCount += entriesInWindow;
	}

	if (sessionManifest.length === 0 && !sharedHistoryFile) {
		return { prompt: '', agentCount: 0, entryCount: 0 };
	}

	const manifestLines = sessionManifest
		.map(
			(s) =>
				`- Session "${sanitizeDisplayName(s.displayName)}" (ID: ${s.sessionId}): ${s.historyFilePath}`
		)
		.join('\n');

	// Every `''` below is a blank line in the assembled prompt; the end-state
	// sections collapse to nothing when no end state is configured, so the
	// prompt for an unset end state is byte-for-byte the pre-feature prompt.
	const digests = params.computerHistoryDigests ?? [];
	const computerHistoryBlock =
		digests.length > 0 ? ['', '---', '', buildComputerHistoryBlock(digests)] : [];
	const { endStateBlock, contractReminder } = referenceSections(endState, digests.length > 0);

	// Runs performed by another Maestro instance against the same project (an
	// agent living on the remote box, rather than one this machine drives over
	// SSH). They are one file of pre-merged entries, so they are listed apart
	// from the per-agent manifest and labeled with the hosts they came from.
	const sharedHistoryBlock = sharedHistoryFile
		? [
				'',
				'## Other Hosts',
				'',
				`Work done by Maestro on ${sharedHistoryFile.hosts.join(', ') || 'other hosts'} against`,
				'the same projects, merged into one file. Same entry shape as the files',
				'above; treat it as part of the same body of work.',
				'',
				`- ${sharedHistoryFile.entryCount} entries: ${sharedHistoryFile.filePath}`,
			]
		: [];

	const prompt = [
		basePrompt,
		'',
		...endStateBlock,
		'---',
		'',
		'## Session History Files',
		'',
		`Lookback period: ${windowLabel}`,
		`Timestamp cutoff: ${cutoffTime} (only consider entries with timestamp >= this value)`,
		`${agentCount} agents had ${entryCount} qualifying entries.`,
		'',
		manifestLines,
		...sharedHistoryBlock,
		...computerHistoryBlock,
		...contractReminder,
	].join('\n');

	return {
		prompt,
		agentCount,
		entryCount: entryCount + (sharedHistoryFile?.entryCount ?? 0),
	};
}

/** What the local builder reads of one history entry. */
export type DirectorNotesInlineEntry = Pick<HistoryEntry, 'timestamp' | 'summary'> &
	Partial<Pick<HistoryEntry, 'type' | 'success'>>;

/** The history source the local builder reads entries from. */
export interface DirectorNotesInlineHistorySource {
	listSessionsWithHistory(): Promise<string[]>;
	getEntries(sessionId: string): Promise<DirectorNotesInlineEntry[]>;
}

/** Entries run on other Maestro hosts, each already named for a person. */
export interface DirectorNotesInlineSharedEntries {
	hosts: string[];
	entries: Array<DirectorNotesInlineEntry & { agentName: string }>;
}

/**
 * The most of one summary a local synopsis reads. A summary is a line or two;
 * a longer one is an agent's whole reply copied in, and the rest of the window
 * matters more than its tail.
 */
export const INLINE_SUMMARY_MAX_CHARS = 400;

export interface DirectorNotesLocalSynopsisPromptResult {
	/** The history and the window facts, or '' when nothing is in the window. */
	prompt: string;
	agentCount: number;
	entryCount: number;
	/** In-window entries left out to fit `historyChars`, oldest first. */
	omittedCount: number;
}

/**
 * Build the user message for a synopsis written by a local model.
 *
 * A local model has no file tools, so the history is handed over inline
 * instead of as a manifest of paths: one line per in-window entry, grouped
 * under its agent, busiest agent first. The newest entries win when the window
 * holds more than `historyChars`; the count left out is stated, so the model
 * never reads a cut history as the whole one. The instructions are the system
 * prompt (`director-notes-local`), so they are not repeated here.
 */
export async function buildDirectorNotesLocalSynopsisPrompt(params: {
	historyManager: DirectorNotesInlineHistorySource;
	sessionNameMap: Map<string, string>;
	lookbackDays: number;
	/** The most characters of history lines the prompt may carry. */
	historyChars: number;
	idealEndState?: string;
	sharedEntries?: DirectorNotesInlineSharedEntries | null;
	excludeSessionIds?: ReadonlySet<string>;
}): Promise<DirectorNotesLocalSynopsisPromptResult> {
	const { historyManager, sessionNameMap, lookbackDays } = params;
	const endState = normalizeIdealEndState(params.idealEndState);
	const { cutoffTime, windowLabel } = synopsisWindow(lookbackDays);

	const inWindow: Array<{ agentName: string; entry: DirectorNotesInlineEntry }> = [];
	for (const sessionId of await historyManager.listSessionsWithHistory()) {
		if (params.excludeSessionIds?.has(sessionId)) continue;
		const agentName = sanitizeDisplayName(sessionNameMap.get(sessionId) || sessionId);
		for (const entry of await historyManager.getEntries(sessionId)) {
			if (entry.timestamp >= cutoffTime) inWindow.push({ agentName, entry });
		}
	}
	for (const entry of params.sharedEntries?.entries ?? []) {
		if (entry.timestamp >= cutoffTime) {
			inWindow.push({ agentName: sanitizeDisplayName(entry.agentName), entry });
		}
	}
	if (inWindow.length === 0) {
		return { prompt: '', agentCount: 0, entryCount: 0, omittedCount: 0 };
	}

	// Newest first, so the budget keeps the most recent work.
	inWindow.sort((a, b) => b.entry.timestamp - a.entry.timestamp);
	const kept = new Map<string, string[]>();
	let used = 0;
	let keptCount = 0;
	for (const { agentName, entry } of inWindow) {
		const line = inlineEntryLine(entry);
		if (used + line.length + 1 > params.historyChars) break;
		used += line.length + 1;
		keptCount++;
		const lines = kept.get(agentName);
		if (lines) lines.push(line);
		else kept.set(agentName, [line]);
	}

	const agentCount = new Set(inWindow.map((item) => item.agentName)).size;
	const omittedCount = inWindow.length - keptCount;
	// Busiest agent first: the order the output contract asks the items in.
	const agentBlocks = [...kept.entries()]
		.sort((a, b) => b[1].length - a[1].length)
		.flatMap(([agentName, lines]) => ['', `### Session "${agentName}"`, '', ...lines]);
	const { endStateBlock, contractReminder } = referenceSections(endState);
	const otherHosts = params.sharedEntries?.hosts.length
		? [`Entries from other hosts (${params.sharedEntries.hosts.join(', ')}) are included.`]
		: [];
	const omitted =
		omittedCount > 0
			? [
					`The ${omittedCount} oldest entries are left out to fit; the entries below are the newest.`,
				]
			: [];

	const prompt = [
		...endStateBlock,
		'## Session History',
		'',
		`Lookback period: ${windowLabel}`,
		`${agentCount} agents had ${inWindow.length} entries in the period.`,
		...otherHosts,
		...omitted,
		'Each line is: date | entry type | outcome | summary.',
		...agentBlocks,
		...contractReminder,
	].join('\n');

	return { prompt, agentCount, entryCount: inWindow.length, omittedCount };
}

/** One entry as one line: date, type, outcome, and the summary on a single line. */
function inlineEntryLine(entry: DirectorNotesInlineEntry): string {
	const outcome = entry.success === false ? 'failed' : entry.success === true ? 'ok' : '-';
	const summary = truncateAtWordBoundary(
		collapseWhitespace(entry.summary || '(no summary)'),
		INLINE_SUMMARY_MAX_CHARS
	);
	return `- ${toLocalYmd(entry.timestamp)} | ${entry.type ?? '-'} | ${outcome} | ${summary}`;
}
