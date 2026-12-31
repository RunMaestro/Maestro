/**
 * Transcript parse tasks: read one session transcript from disk and derive the
 * numbers a stats cache stores for it.
 *
 * These are the bodies the worker pool runs (`transcript-parse-pool.ts`). They
 * live in their own module, apart from the IPC handlers and storage classes
 * that used to inline them, for one reason: a worker thread has no `electron`,
 * so nothing reachable from here may import it. Keep it that way - `import
 * type` is fine, a value import of anything that touches `electron`, the
 * logger, or Sentry breaks the worker at load.
 *
 * Each task READS ITS OWN FILE rather than being handed the content, and reads
 * it as a STREAM, one line at a time. A transcript can run to hundreds of MB.
 * Reading one whole held it as one string (two bytes a character once it has
 * any non-Latin-1 text), then a second copy as the line array. A worker thread
 * that cannot fit one allocation does not just stop: V8's out-of-memory handler
 * aborts the whole process, so a single large transcript took the app down
 * (MAESTRO-183, MAESTRO-184, MAESTRO-186). Every result is therefore a FOLD fed
 * line by line; the cost is bounded by the longest line, not by the file.
 * Errors propagate to the caller unchanged in kind (see the pool's rehydration),
 * so the `RangeError` / unreadable-file carve-outs at each call site still apply.
 *
 * `parseClaudeSessionInfo` keeps a content form for transcripts already in hand
 * (an SSH read). It runs the SAME fold, so the two paths cannot disagree.
 */

import { CLAUDE_SESSION_PARSE_LIMITS } from '../constants';
import { fileContainsAny } from '../utils/file-contains';
import { forEachJsonlLine } from '../utils/jsonl-stream';
import {
	CLAUDE_REFUSAL_MARKS,
	createClaudeRefusalScan,
	type RefusedTranscriptTurn,
} from '../../shared/claudeRefusalScan';
import type { HistoryEntryType } from '../../shared/types';
import {
	isAbsentTranscriptError,
	listClaudeSubagentTranscriptPaths,
} from '../../shared/claudeSessionUsage';
import { createClaudeMessageCounter } from '../../shared/claudeTranscriptMessages';
import { createClaudeUsageAccumulator, modelTokenSplit } from '../../shared/modelPricing';
import { claudeModelUsage, repriceableSplits } from '../../shared/modelUsage';
import {
	createClaudeSpeedSampler,
	TokenSpeedBucketer,
	type ClaudeSpeedSampler,
} from '../../shared/tokenSpeed';
import { createStartContextFold, type StartContextParse } from '../../shared/startContext';
import type { CachedSessionStats } from '../utils/statsCache';
import type { AgentSessionInfo } from '../agents/session-storage';
import { codexSessionInfoFold } from './codex-session-info';

/** What the global stats cache stores per transcript, minus its fingerprint. */
export type UsageStatsParse = Omit<CachedSessionStats, 'fileMtimeMs'>;

/** What the per-project stats cache stores per transcript, minus its fingerprint. */
export interface ProjectSessionStatsParse {
	messages: number;
	costUsd: number;
	sizeBytes: number;
	tokens: number;
	tokenSplit: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheCreationTokens: number;
	};
	oldestTimestamp: string | null;
}

export type TranscriptParseTask =
	| { kind: 'claude-usage-stats'; filePath: string; sizeBytes: number }
	| { kind: 'codex-usage-stats'; filePath: string; sizeBytes: number }
	| { kind: 'claude-project-stats'; filePath: string; sizeBytes: number }
	| {
			kind: 'claude-session-info';
			filePath: string;
			sessionId: string;
			projectPath: string;
			sizeBytes: number;
			mtimeMs: number;
	  }
	| {
			kind: 'codex-session-info';
			filePath: string;
			sessionId: string;
			sizeBytes: number;
			mtimeMs: number;
	  }
	| { kind: 'claude-start-context'; filePath: string }
	| { kind: 'claude-refusals'; filePath: string }
	/** `filePath` is an agent's History, not a transcript: which of these sessions it ran. */
	| { kind: 'history-session-types'; filePath: string; sessionIds: readonly string[] };

/** A provider session found in an agent's History, with the kind of turn that ran in it. */
export type HistorySessionTypes = Array<[providerSessionId: string, type: HistoryEntryType]>;

interface TranscriptParseResults {
	'claude-usage-stats': UsageStatsParse;
	'codex-usage-stats': UsageStatsParse;
	'claude-project-stats': ProjectSessionStatsParse;
	'claude-session-info': AgentSessionInfo;
	'codex-session-info': AgentSessionInfo | null;
	'claude-start-context': StartContextParse;
	'claude-refusals': RefusedTranscriptTurn[];
	'history-session-types': HistorySessionTypes;
}

export type TranscriptParseResult<T extends TranscriptParseTask> =
	TranscriptParseResults[T['kind']];

/** Run one task in the current thread. The worker calls this; so does the inline fallback. */
export async function runTranscriptParseTask<T extends TranscriptParseTask>(
	task: T
): Promise<TranscriptParseResult<T>> {
	switch (task.kind) {
		case 'claude-usage-stats':
			return (await foldClaudeSessionFiles(
				task.filePath,
				claudeUsageStatsFold(task.sizeBytes)
			)) as TranscriptParseResult<T>;
		case 'codex-usage-stats': {
			const fold = codexUsageStatsFold(task.sizeBytes);
			await forEachJsonlLine(task.filePath, fold.line);
			return fold.finish() as TranscriptParseResult<T>;
		}
		case 'claude-project-stats':
			return (await foldClaudeSessionFiles(
				task.filePath,
				claudeProjectStatsFold(task.sizeBytes)
			)) as TranscriptParseResult<T>;
		case 'claude-session-info':
			return (await foldClaudeSessionFiles(
				task.filePath,
				claudeSessionInfoFold(task.sessionId, task.projectPath, {
					size: task.sizeBytes,
					mtimeMs: task.mtimeMs,
				})
			)) as TranscriptParseResult<T>;
		case 'codex-session-info': {
			const fold = codexSessionInfoFold(task.sessionId, {
				size: task.sizeBytes,
				mtimeMs: task.mtimeMs,
			});
			await forEachJsonlLine(task.filePath, fold.line);
			return fold.finish() as TranscriptParseResult<T>;
		}
		case 'claude-start-context': {
			const fold = createStartContextFold();
			return (await foldClaudeSessionFiles(task.filePath, {
				parentLine: fold.line,
				beginSubagent: () => {},
				subagentLine: fold.subagentLine,
				finish: fold.finish,
			})) as TranscriptParseResult<T>;
		}
		case 'claude-refusals':
			return (await readClaudeRefusals(task.filePath)) as TranscriptParseResult<T>;
		case 'history-session-types':
			return (await readHistorySessionTypes(
				task.filePath,
				task.sessionIds
			)) as TranscriptParseResult<T>;
	}
}

/** Few transcripts hold a refusal, so the others are ruled out by their bytes and never parsed. */
async function readClaudeRefusals(filePath: string): Promise<RefusedTranscriptTurn[]> {
	if (!(await fileContainsAny(filePath, CLAUDE_REFUSAL_MARKS))) return [];
	const scan = createClaudeRefusalScan();
	await forEachJsonlLine(filePath, scan.line);
	return scan.finish();
}

async function readHistorySessionTypes(
	filePath: string,
	sessionIds: readonly string[]
): Promise<HistorySessionTypes> {
	const wanted = new Set(sessionIds);
	const found = new Map<string, HistoryEntryType>();
	await forEachJsonlLine(filePath, (line) => {
		const id = /"agentSessionId":"([^"]+)"/.exec(line)?.[1];
		if (!id || !wanted.has(id)) return;
		try {
			const entry = JSON.parse(line) as { agentSessionId?: unknown; type?: HistoryEntryType };
			// The text can quote another entry's id, so the field itself decides.
			if (entry.agentSessionId === id && entry.type) found.set(id, entry.type);
		} catch {
			// A line cut short is no entry.
		}
	});
	return [...found];
}

/**
 * A result derived from a Claude session: its own transcript, then each of its
 * subagent transcripts (Claude Code keeps those in separate files), fed one
 * non-blank line at a time.
 */
interface ClaudeSessionFold<R> {
	/** One line of the session's own transcript. */
	parentLine(line: string): void;
	/** The next subagent transcript starts. Every `subagentLine` after this belongs to it. */
	beginSubagent(): void;
	/** One line of the current subagent transcript. */
	subagentLine(line: string): void;
	/** Every line has been fed. Called once. */
	finish(): R;
}

/** Stream a session file and its subagent files through a fold. */
async function foldClaudeSessionFiles<R>(
	sessionFilePath: string,
	fold: ClaudeSessionFold<R>
): Promise<R> {
	await forEachJsonlLine(sessionFilePath, fold.parentLine);
	for (const subagentPath of await listClaudeSubagentTranscriptPaths(sessionFilePath)) {
		fold.beginSubagent();
		try {
			await forEachJsonlLine(subagentPath, fold.subagentLine);
		} catch (error) {
			// A subagent file that vanished between the listing and the read is
			// not an error, matching `iterateClaudeSubagentTranscripts`.
			if (!isAbsentTranscriptError(error)) throw error;
		}
	}
	return fold.finish();
}

/** Run a fold over transcripts already in hand. Blank lines are skipped, as a stream skips them. */
function foldClaudeSessionContents<R>(
	fold: ClaudeSessionFold<R>,
	parentContent: string,
	subagentContents: readonly string[]
): R {
	for (const line of parentContent.split('\n')) if (line.trim()) fold.parentLine(line);
	for (const content of subagentContents) {
		fold.beginSubagent();
		for (const line of content.split('\n')) if (line.trim()) fold.subagentLine(line);
	}
	return fold.finish();
}

/**
 * Usage totals for one Claude transcript. Usage and cost include the session's
 * subagent transcripts; the message count is the session's own conversation.
 */
function claudeUsageStatsFold(sizeBytes: number): ClaudeSessionFold<UsageStatsParse> {
	const messages = createClaudeMessageCounter();
	const usage = createClaudeUsageAccumulator();
	return {
		parentLine(line) {
			messages.addLine(line);
			usage.addLine(line);
		},
		beginSubagent() {},
		subagentLine: usage.addLine,
		finish() {
			const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, byModel } =
				usage.finish();
			return {
				messages: messages.count(),
				inputTokens,
				outputTokens,
				cacheReadTokens,
				cacheCreationTokens,
				cachedInputTokens: 0,
				sizeBytes,
				costUsd,
				byModel: byModel.map(modelTokenSplit),
			};
		},
	};
}

/**
 * Usage totals for one Codex transcript, fed one line at a time. Derived from the
 * SAME fold the session list and the Usage Dashboard read a rollout with
 * (`codexSessionInfoFold`), so a lifetime total and a dashboard range count and
 * price one rollout identically: cost per model from `modelPricing`, and input
 * reduced to its fresh part (Codex counts cached input INSIDE `input_tokens`),
 * with the cached part in `cacheReadTokens`, as the dashboard's `withFreshInput`.
 * Cache writes are already outside that input (`splitCodexInput`).
 */
function codexUsageStatsFold(sizeBytes: number): {
	line(line: string): void;
	finish(): UsageStatsParse;
} {
	const fold = codexSessionInfoFold('', { size: sizeBytes, mtimeMs: 0 });
	return {
		line: fold.line,
		finish() {
			return codexUsageStatsFromInfo(fold.finish(), sizeBytes);
		},
	};
}

/** The global stats entry for one Codex rollout's session info (`null`: an empty file). */
export function codexUsageStatsFromInfo(
	info: AgentSessionInfo | null,
	sizeBytes: number
): UsageStatsParse {
	const cachedTokens = info?.cacheReadTokens ?? 0;
	// The split as Codex reported it (cached input inside input), priced at read time.
	const byModel = repriceableSplits(info?.byModel, false);
	return {
		messages: info?.messageCount ?? 0,
		inputTokens: Math.max(0, (info?.inputTokens ?? 0) - cachedTokens),
		outputTokens: info?.outputTokens ?? 0,
		cacheReadTokens: cachedTokens,
		cacheCreationTokens: info?.cacheCreationTokens ?? 0,
		cachedInputTokens: 0,
		sizeBytes,
		costUsd: (info?.byModel ?? []).reduce((sum, model) => sum + model.costUsd, 0),
		...(byModel ? { byModel } : {}),
	};
}

/** Per-project stats for one Claude transcript (the Agent Sessions browser totals). */
function claudeProjectStatsFold(sizeBytes: number): ClaudeSessionFold<ProjectSessionStatsParse> {
	const messages = createClaudeMessageCounter();
	// Per-model token + cost extraction (a session may mix models).
	const usage = createClaudeUsageAccumulator();
	let parentLines = 0;
	let oldestTimestamp: string | null = null;

	return {
		parentLine(line) {
			messages.addLine(line);
			usage.addLine(line);
			if (
				oldestTimestamp === null &&
				parentLines++ < CLAUDE_SESSION_PARSE_LIMITS.OLDEST_TIMESTAMP_SCAN_LINES
			) {
				oldestTimestamp = readTimestamp(line);
			}
		},
		beginSubagent() {},
		subagentLine: usage.addLine,
		finish() {
			const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd } =
				usage.finish();
			return {
				messages: messages.count(),
				costUsd,
				sizeBytes,
				tokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
				tokenSplit: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens },
				oldestTimestamp,
			};
		},
	};
}

/** A line's `timestamp`, or null when it has none or is not JSON. */
function readTimestamp(line: string): string | null {
	try {
		const entry = JSON.parse(line);
		return entry.timestamp || null;
	} catch {
		return null; // Skip malformed lines
	}
}

/**
 * Extract semantic text from a Claude message's content.
 * Skips images, tool_use, and tool_result - only returns actual text content.
 */
export function extractClaudeTextFromContent(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		const textParts = content
			.filter((part: { type?: string }) => part.type === 'text')
			.map((part: { type?: string; text?: string }) => part.text || '')
			.filter((text: string) => text.trim());
		return textParts.join(' ');
	}
	return '';
}

/**
 * Session-list metadata for one Claude transcript (preview, usage, cost,
 * duration, token speed), from content already in hand. Throws on a transcript
 * it cannot make sense of; the storage layer decides how that is reported. A
 * local file goes through the worker pool, which streams the same fold.
 */
export function parseClaudeSessionInfo(
	content: string,
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number },
	subagentContents: readonly string[] = []
): AgentSessionInfo {
	return foldClaudeSessionContents(
		claudeSessionInfoFold(sessionId, projectPath, stats),
		content,
		subagentContents
	);
}

function claudeSessionInfoFold(
	sessionId: string,
	projectPath: string,
	stats: { size: number; mtimeMs: number }
): ClaudeSessionFold<AgentSessionInfo> {
	const messages = createClaudeMessageCounter();
	// Per-model token + cost extraction (a session may mix models).
	const usage = createClaudeUsageAccumulator();
	// Timed per transcript: a subagent's first call must not be timed from the
	// parent's last line, so each transcript gets its own sampler.
	const speed = new TokenSpeedBucketer();
	let sampler: ClaudeSpeedSampler = createClaudeSpeedSampler((sample) => speed.add(sample));

	let parentLines = 0;
	let firstAssistantMessage = '';
	let firstUserMessage = '';
	let firstUserTimestamp: string | undefined;
	// The session's last few lines, for its end time. A ring of raw lines: only
	// the tail is ever parsed, so a long transcript is not parsed twice.
	const tail: string[] = [];

	return {
		parentLine(line) {
			messages.addLine(line);
			usage.addLine(line);
			sampler.addLine(line);

			// Extract first meaningful message content. Prefer the first assistant
			// response as preview (more meaningful than system context); fall back
			// to the first user message if no assistant response exists.
			if (
				!firstAssistantMessage &&
				parentLines < CLAUDE_SESSION_PARSE_LIMITS.FIRST_MESSAGE_SCAN_LINES
			) {
				try {
					const entry = JSON.parse(line);
					// Capture first user message as fallback
					if (!firstUserMessage && entry.type === 'user' && entry.message?.content) {
						const textContent = extractClaudeTextFromContent(entry.message.content);
						if (textContent.trim()) {
							firstUserMessage = textContent;
							firstUserTimestamp = entry.timestamp;
						}
					}
					// Capture first assistant message as preferred preview
					if (entry.type === 'assistant' && entry.message?.content) {
						const textContent = extractClaudeTextFromContent(entry.message.content);
						if (textContent.trim()) firstAssistantMessage = textContent;
					}
				} catch {
					// Skip malformed lines
				}
			}
			parentLines++;

			tail.push(line);
			if (tail.length > CLAUDE_SESSION_PARSE_LIMITS.LAST_TIMESTAMP_SCAN_LINES) tail.shift();
		},
		beginSubagent() {
			sampler.finish();
			sampler = createClaudeSpeedSampler((sample) => speed.add(sample));
		},
		subagentLine(line) {
			usage.addLine(line);
			sampler.addLine(line);
		},
		finish() {
			sampler.finish();

			const timestamp = firstUserTimestamp || new Date(stats.mtimeMs).toISOString();
			// Use assistant response as preview if available, otherwise fall back to user message
			const previewMessage = firstAssistantMessage || firstUserMessage;

			// Extract last timestamp for duration
			let lastTimestamp = timestamp;
			for (let i = tail.length - 1; i >= 0; i--) {
				const found = readTimestamp(tail[i]);
				if (found) {
					lastTimestamp = found;
					break;
				}
			}

			const startTime = new Date(timestamp).getTime();
			const endTime = new Date(lastTimestamp).getTime();
			const durationSeconds = Math.max(0, Math.floor((endTime - startTime) / 1000));

			const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costUsd, byModel } =
				usage.finish();

			return {
				sessionId,
				projectPath,
				timestamp,
				modifiedAt: new Date(stats.mtimeMs).toISOString(),
				firstMessage: previewMessage.slice(
					0,
					CLAUDE_SESSION_PARSE_LIMITS.FIRST_MESSAGE_PREVIEW_LENGTH
				),
				messageCount: messages.count(),
				sizeBytes: stats.size,
				costUsd,
				inputTokens,
				outputTokens,
				cacheReadTokens,
				cacheCreationTokens,
				byModel: claudeModelUsage(byModel),
				speed: speed.result(),
				durationSeconds,
			};
		},
	};
}
