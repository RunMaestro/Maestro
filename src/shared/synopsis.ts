/**
 * Synopsis parsing utilities for batch processing output.
 * Used by both renderer (useBatchProcessor hook) and CLI (batch-processor service).
 *
 * Functions:
 * - parseSynopsis: Parse AI-generated synopsis responses into structured format
 * - isFailedSynopsisResponse: Tell a provider error apart from a real synopsis
 * - turnDidMeaningfulWork, thinkingLogsRecorded: whether a finished turn is worth a per-turn
 *   synopsis (the desktop's exit listener and a headless host's turn recorder)
 */

import { stripAnsiCodes } from './stringUtils';
import { getErrorPatterns, matchErrorPattern } from './agentErrorPatterns';
import type { ThinkingMode, ToolType } from './types';

/**
 * Sentinel token that AI agents should return when there's nothing meaningful to report.
 * When detected, callers should skip creating a history entry.
 */
export const NOTHING_TO_REPORT = 'NOTHING_TO_REPORT';

/** The end of a long conversation is what a synopsis is about, and must fit any model. */
const MAX_TRANSCRIPT_CHARS = 200_000;

/**
 * A synopsis prompt that carries the conversation, for a turn that cannot resume it. An ACP
 * agent has no fork, so a resume would write into the user's own conversation.
 */
export function synopsisPromptWithTranscript(prompt: string, transcript: string): string {
	return [
		'This is the conversation so far, between the user and you:',
		`<conversation>\n${transcript.slice(-MAX_TRANSCRIPT_CHARS)}\n</conversation>`,
		'Do not continue it. Everything you need is above, so use no tools. Answer only this:',
		prompt,
	].join('\n\n');
}

interface ParsedSynopsis {
	shortSummary: string;
	fullSynopsis: string;
	/** True if the AI indicated there was nothing meaningful to report */
	nothingToReport: boolean;
}

/**
 * Check if text is a template placeholder that wasn't filled in.
 * These appear when the model outputs the format instructions literally.
 */
function isTemplatePlaceholder(text: string): boolean {
	const placeholderPatterns = [
		/^\[.*sentences.*\]$/i, // [1-2 sentences describing...]
		/^\[.*paragraph.*\]$/i, // [A paragraph with...]
		/^\.\.\.\s*\(/, // ... (1-2 sentences)
		/^\.\.\.\s*then\s+blank/i, // ... then blank line
		/^then\s+blank/i, // then blank line
		/^\(1-2\s+sentences\)/i, // (1-2 sentences)
	];
	return placeholderPatterns.some((pattern) => pattern.test(text.trim()));
}

/**
 * Check if text is a conversational filler that should be stripped.
 * These are words/phrases that add no information value to a scientific log.
 */
function isConversationalFiller(text: string): boolean {
	const fillerPatterns = [
		/^(excellent|perfect|great|awesome|wonderful|fantastic|good|nice|cool|done|ok|okay|alright|sure|yes|yeah|yep|absolutely|certainly|definitely|indeed|affirmative)[\s!.]*$/i,
		/^(that's|that is|this is|it's|it is)\s+(great|good|perfect|excellent|done|complete|finished)[\s!.]*$/i,
		/^(all\s+)?(set|done|ready|complete|finished|good\s+to\s+go)[\s!.]*$/i,
		/^(looks?\s+)?(good|great|perfect)[\s!.]*$/i,
		/^(here\s+you\s+go|there\s+you\s+go|there\s+we\s+go|here\s+it\s+is)[\s!.]*$/i,
		/^(got\s+it|understood|will\s+do|on\s+it|right\s+away)[\s!.]*$/i,
		/^(no\s+problem|no\s+worries|happy\s+to\s+help)[\s!.]*$/i,
	];
	return fillerPatterns.some((pattern) => pattern.test(text.trim()));
}

/**
 * Check if text is a wrap-up / housekeeping status that should not stand alone
 * as a History list-view headline. Distinct from conversational filler - these
 * are statements about completion / process state rather than reactions.
 *
 * The prompt forbids these in Summary, but models still emit them. When the
 * Summary reduces to one of these, parseSynopsis tries to recover by promoting
 * the Details headline.
 */
function isWrapUpStatus(text: string): boolean {
	const trimmed = text.trim();
	const wholeLinePatterns = [
		/^task\s+(complete|completed|done|finished)[\s!.]*$/i,
		/^pushed(\s+(cleanly|to\s+remote|successfully|the\s+changes?))?[\s!.]*$/i,
		/^all\s+set[\s!.]*$/i,
		/^ready\s+to\s+ship[\s!.]*$/i,
		/^checkbox\s+flipped\s+to\s+\[x?\][\s!.,].*$/i,
		/^no\s+commit\s+needed[\s!.,]*.*$/i,
		/^nothing\s+to\s+commit[\s!.,]*.*$/i,
	];
	if (wholeLinePatterns.some((pattern) => pattern.test(trimmed))) return true;

	// Trailing wrap-up sentence: catches Summary lines that bury a banal
	// housekeeping note as the closer, e.g. "The playbook file is gitignored -
	// no commit needed for that. Task complete."
	const trailingPatterns = [
		/[.!?\s]task\s+(complete|completed|done|finished)[\s!.]*$/i,
		/\bper\s+playbook\s+instructions\b/i,
		/[.!?\s]no\s+commit\s+needed[\s!.]*$/i,
		/[.!?\s]nothing\s+to\s+commit[\s!.]*$/i,
	];
	return trailingPatterns.some((pattern) => pattern.test(trimmed));
}

/**
 * If Details leads with a markdown heading (`#`/`##`/`###`) or a bolded span
 * at the start of the first line (`**Title** ...` or `**Title**`), return the
 * unwrapped title text.
 *
 * The prompt now forbids leading Details with a heading, but models still do
 * it - they put the real lede here while leaving Summary as a status note.
 * When that happens we promote the headline to Summary so the History list
 * view reads correctly. Details is left as-is; the body view continues to
 * show the heading as the model wrote it.
 *
 * Short bold spans like `**Note:**` or `**Warning:**` are filtered out - they
 * are labels, not headlines.
 */
function extractDetailsHeadline(details: string): string | null {
	const firstLine = details
		.split('\n')
		.find((line) => line.trim())
		?.trim();
	if (!firstLine) return null;

	const headingMatch = firstLine.match(/^#{1,6}\s+(.+?)\s*$/);
	if (headingMatch) return headingMatch[1].trim();

	const boldLeadingMatch = firstLine.match(/^\*\*([^*\n]+?)\*\*/);
	if (boldLeadingMatch) {
		const candidate = boldLeadingMatch[1].trim();
		// Skip short labels like "Note:" / "Warning:" - not real headlines.
		if (candidate.length >= 15 && !candidate.endsWith(':')) {
			return candidate;
		}
	}

	return null;
}

/**
 * Parse a synopsis response into short summary and full synopsis.
 *
 * Expected AI response format:
 *   **Summary:** Short 1-2 sentence summary
 *   **Details:** Detailed paragraph...
 *
 * Falls back to using the first line as summary if format not detected.
 * Filters out template placeholders that models sometimes output literally
 * (especially common with thinking/reasoning models).
 *
 * If the response contains NOTHING_TO_REPORT, returns nothingToReport: true
 * and callers should skip creating a history entry.
 *
 * @param response - Raw AI response string (may contain ANSI codes, box drawing chars)
 * @returns Parsed synopsis with shortSummary, fullSynopsis, and nothingToReport flag
 */
export function parseSynopsis(response: string): ParsedSynopsis {
	// Clean up ANSI codes and box drawing characters
	const clean = stripAnsiCodes(response)
		.replace(/─+/g, '')
		.replace(/[│┌┐└┘├┤┬┴┼]/g, '')
		.trim();

	// Check for the sentinel token first
	if (clean.includes(NOTHING_TO_REPORT)) {
		return {
			shortSummary: '',
			fullSynopsis: '',
			nothingToReport: true,
		};
	}

	// Try to extract Summary and Details sections
	const summaryMatch = clean.match(/\*\*Summary:\*\*\s*(.+?)(?=\*\*Details:\*\*|$)/is);
	const detailsMatch = clean.match(/\*\*Details:\*\*\s*(.+?)$/is);

	let shortSummary = summaryMatch?.[1]?.trim() || '';
	let details = detailsMatch?.[1]?.trim() || '';

	// Rescue case: model put a status/wrap-up note in Summary but the real
	// headline as a markdown heading or bold title at the top of Details.
	// Promote the headline and strip it from Details so the body view doesn't
	// restate the lede.
	const summaryIsWeak =
		!shortSummary ||
		isTemplatePlaceholder(shortSummary) ||
		isConversationalFiller(shortSummary) ||
		isWrapUpStatus(shortSummary);
	if (summaryIsWeak) {
		const headline = extractDetailsHeadline(details);
		if (headline) {
			shortSummary = headline;
			// Intentionally leave `details` untouched - the body view continues
			// to show the model's original content. Only the list-view lede
			// (shortSummary) changes.
		}
	}

	// Check if summary is a template placeholder or conversational filler
	// (NOTE: deliberately excludes isWrapUpStatus here - when there's no
	// rescue headline available, a weak wrap-up Summary is still more useful
	// than the generic "Task completed" default. The rescue block above is
	// where wrap-up status triggers replacement; this block handles the
	// stricter case of *no usable content at all*.)
	if (
		!shortSummary ||
		isTemplatePlaceholder(shortSummary) ||
		isConversationalFiller(shortSummary)
	) {
		// Try to find actual content by looking for non-placeholder, non-filler lines
		const lines = clean.split('\n').filter((line) => {
			const trimmed = line.trim();
			return (
				trimmed &&
				!trimmed.startsWith('**') &&
				!isTemplatePlaceholder(trimmed) &&
				!isConversationalFiller(trimmed) &&
				!trimmed.match(/^Rules:/i) &&
				!trimmed.match(/^-\s+Be specific/i) &&
				!trimmed.match(/^-\s+Focus only/i) &&
				!trimmed.match(/^-\s+If nothing/i) &&
				!trimmed.match(/^Provide a brief synopsis/i)
			);
		});
		shortSummary = lines[0]?.trim() || 'Task completed';
	}

	// Check if details is a template placeholder
	if (isTemplatePlaceholder(details)) {
		details = '';
	}

	// Full synopsis includes both parts
	const fullSynopsis = details ? `${shortSummary}\n\n${details}` : shortSummary;

	return { shortSummary, fullSynopsis, nothingToReport: false };
}

/**
 * Longest response still treated as a bare provider error rather than prose.
 *
 * A provider error arrives alone on the stream ("Prompt is too long",
 * "API Error: 529 Overloaded"), while a real synopsis is a summary plus a
 * details paragraph. The length guard is what keeps a synopsis that DESCRIBES
 * an error ("Fixed the prompt-is-too-long failure in ...") from being read as
 * one - the error bank matches on phrases that legitimately appear in prose.
 */
export const SYNOPSIS_ERROR_MAX_LENGTH = 300;

/**
 * Whether a synopsis run's output is a provider error rather than a synopsis.
 *
 * `claude -p` prints the API's error text and exits, so a synopsis that failed
 * (most often "Prompt is too long" when the resumed transcript no longer fits
 * the model's context window) still produces stdout. Without this check that
 * text is parsed as a summary and written to History as if the run succeeded,
 * which both fabricates the entry and stamps `lastSynopsisTime` - hiding every
 * turn done before the failure from the NEXT synopsis.
 *
 * @param response - Raw synopsis output
 * @param agentId - Agent whose error bank to match against
 * @returns True when the output is empty or a bare error line
 */
export function isFailedSynopsisResponse(
	response: string,
	agentId: ToolType | string = 'claude-code'
): boolean {
	const clean = stripAnsiCodes(response).trim();
	if (!clean) return true;
	if (clean.length > SYNOPSIS_ERROR_MAX_LENGTH) return false;
	return matchErrorPattern(getErrorPatterns(agentId), clean) !== null;
}

/**
 * Whether a tab's per-turn thinking and tool log entries are actually recorded.
 *
 * `useAgentToolExecutionListener` and `useAgentThinkingListener` drop tool and
 * thinking logs when a tab's thinking display is off, to keep memory bounded on
 * tabs the user isn't watching. The synopsis activity gate
 * (`turnDidMeaningfulWork`) keys off those same tool logs, so it MUST consult
 * this predicate: an absent tool log means "no work happened" only when thinking
 * is visible. When thinking is off the log was never written, so absence proves
 * nothing and the gate must not suppress the synopsis (and its History entry).
 *
 * Keep all three call sites in lockstep by routing them through this one
 * predicate. Tolerates the legacy persisted shapes (`boolean` / `undefined`)
 * that predate the `ThinkingMode` string union.
 */
export function thinkingLogsRecorded(showThinking: ThinkingMode | boolean | undefined): boolean {
	return !!showThinking && showThinking !== 'off';
}

/**
 * Activity gate: did the just-completed turn do work worth synopsizing?
 *
 * A synopsis is a full session-resume spawn (a second agent round-trip), so a
 * turn that only exchanged text - a plain question answered with prose, no tool
 * use - isn't worth the cost or a History entry. We treat "ran at least one
 * tool" as the bar for meaningful work: edits, writes, file reads, searches, and
 * shell commands all surface as `source: 'tool'` log entries (including in
 * maestro-p text-stream turns), so research-only turns still qualify.
 *
 * The "turn" is everything after the last user message in the tab's logs. A
 * custom AI command (`/commit` and friends) always counts as work - it was an
 * explicit action, and its `pendingAICommandForSynopsis` path may not leave a
 * tool log of its own.
 *
 * @param logs The completed tab's full log history.
 * @param isCustomCommand True when this exit was driven by a pending custom AI command.
 * @param toolLogsObservable Whether this tab actually records tool logs. Tabs with
 *   thinking display off never emit `source: 'tool'` entries (see
 *   `thinkingLogsRecorded`), so the scan below cannot distinguish a genuine no-op
 *   turn from a tool-heavy one. When false we record the turn rather than risk
 *   silently dropping its History entry - the pre-activity-gate behavior.
 */
export function turnDidMeaningfulWork(
	logs: ReadonlyArray<{ source: string }>,
	isCustomCommand = false,
	toolLogsObservable = true
): boolean {
	if (isCustomCommand) return true;
	if (!toolLogsObservable) return true;
	let lastUserIdx = -1;
	for (let i = logs.length - 1; i >= 0; i--) {
		if (logs[i].source === 'user') {
			lastUserIdx = i;
			break;
		}
	}
	for (let i = lastUserIdx + 1; i < logs.length; i++) {
		if (logs[i].source === 'tool') return true;
	}
	return false;
}
