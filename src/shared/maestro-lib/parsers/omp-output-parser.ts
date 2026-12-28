/**
 * Parser for Oh My Pi's (`omp`) JSON event protocol (`omp -p --mode json ...`).
 *
 * Oh My Pi shares Pi's documented JSON event protocol (`PiOutputParser`), with
 * provider-specific handling for:
 *   - TTSR (Time-Traveling Stream Rules) in-loop interrupts
 *   - multi-block thinking paragraph separation and `thinking_end.content` fallback
 *   - unwrapping structured `{ content, details }` tool result envelopes
 *   - withholding empty `agent_end` transcripts so streamed fallback / silent-exit guards fire
 *   - attaching per-turn `model` onto `usage` and suppressing `willRetry` errors
 */

import type { ToolType } from '../../types';
import type { ParsedEvent } from './agent-output-parser';
import { PiOutputParser, type PiMessageDelta, type PiRawEvent } from './pi-output-parser';
import { stripAnsiCodes } from '../../stringUtils';
import { normalizeLiveToolOutputText } from '../../toolOutput';

/**
 * Oh My Pi's Time-Traveling Stream Rules (TTSR) deliberately abort the in-flight
 * turn when generated output matches a rule (e.g. `ts-no-any`), inject the rule
 * reminder, and let the agent re-iterate on its own. The aborted turn carries an
 * `errorMessage` of the form `TTSR matched rule: <names>` (see
 * `#formatTtsrAbortReason` in the agent). This is an in-loop interrupt, not a
 * failure, so it must never surface as an agent error - doing so aborts Auto Run
 * and Session runs on something omp resolves by itself. Anchored to the exact
 * label the agent emits so a real error that merely mentions a rule is unaffected.
 */
const TTSR_ABORT_REASON_PATTERN = /^TTSR matched rules?:/i;

export class OmpOutputParser extends PiOutputParser {
	override readonly agentId: ToolType = 'omp';

	protected override readonly exitAgentLabel = 'Oh My Pi';
	protected override readonly allowEmptyAgentEndResult = false;
	protected override readonly includeUsageModel = true;
	protected override readonly respectWillRetryOnErrors = true;

	/**
	 * Track multi-block reasoning within a process so consecutive thinking blocks
	 * (e.g. OpenAI Responses reasoning summaries emitted as separate
	 * `thinking_start`..`thinking_end` pairs) are separated by a paragraph break
	 * instead of colliding (`**A****B**`), and a block that arrives only on
	 * `thinking_end.content` without deltas is still surfaced.
	 */
	private needsThinkingBreak = false;
	private sawThinkingDeltaInBlock = false;

	protected override shouldIgnoreErrorText(errorText: string): boolean {
		return TTSR_ABORT_REASON_PATTERN.test(errorText.trim());
	}

	protected override onMessageStart(): void {
		this.sawThinkingDeltaInBlock = false;
	}

	protected override onToolExecutionStart(): void {
		this.needsThinkingBreak = false;
	}

	protected override parseThinkingUpdate(
		update: PiMessageDelta | undefined,
		event: PiRawEvent,
		sessionId: string | undefined
	): ParsedEvent | null {
		if (update?.type === 'thinking_start') {
			this.sawThinkingDeltaInBlock = false;
			return null;
		}
		if (update?.type === 'thinking_delta') {
			const delta = update.delta || '';
			if (!delta) {
				return null;
			}
			const prefix = this.needsThinkingBreak ? '\n\n' : '';
			this.needsThinkingBreak = false;
			this.sawThinkingDeltaInBlock = true;
			return {
				type: 'text',
				text: `${prefix}${delta}`,
				sessionId,
				isPartial: true,
				isReasoning: true,
				raw: event,
			};
		}
		if (update?.type === 'thinking_end') {
			const fallbackContent =
				!this.sawThinkingDeltaInBlock && typeof update.content === 'string'
					? update.content.trim()
					: '';
			this.sawThinkingDeltaInBlock = false;
			if (fallbackContent) {
				const prefix = this.needsThinkingBreak ? '\n\n' : '';
				this.needsThinkingBreak = true;
				return {
					type: 'text',
					text: `${prefix}${fallbackContent}`,
					sessionId,
					isPartial: true,
					isReasoning: true,
					raw: event,
				};
			}
			this.needsThinkingBreak = true;
			return null;
		}
		return null;
	}

	/**
	 * Unwrap OMP's structured tool result (`{ content: [{ type: 'text', text }], details }`)
	 * into clean readable text before storage and rendering. Otherwise the raw JSON wrapper
	 * and `details` metadata burn through the persisted tool-output char cap and render as
	 * escaped `\n` JSON instead of readable output.
	 */
	protected override formatToolResultOutput(raw: unknown): unknown {
		if (raw === undefined || raw === null) {
			return raw;
		}
		if (typeof raw === 'string') {
			return normalizeLiveToolOutputText(raw);
		}
		if (typeof raw !== 'object' || Array.isArray(raw)) {
			return raw;
		}
		const record = raw as {
			content?: unknown;
			details?: { displayContent?: { text?: unknown } };
		};
		if (Array.isArray(record.content)) {
			const texts = record.content
				.filter(
					(block): block is { type?: string; text: string } =>
						!!block &&
						typeof block === 'object' &&
						(block as { type?: unknown }).type === 'text' &&
						typeof (block as { text?: unknown }).text === 'string'
				)
				.map((block) => block.text)
				.filter((text) => text.length > 0);
			if (texts.length > 0) {
				return normalizeLiveToolOutputText(texts.join('\n'));
			}
		}
		const displayText = record.details?.displayContent?.text;
		if (typeof displayText === 'string' && displayText.length > 0) {
			return normalizeLiveToolOutputText(displayText);
		}
		return raw;
	}

	protected override cleanExitOutput(output: string): string {
		return stripAnsiCodes(output);
	}
}
