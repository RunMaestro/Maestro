/**
 * Base Output Parser
 *
 * Shared base class and pure helpers for AI agent output parsers.
 * Centralizes the common JSONL line parsing, event metadata extraction,
 * structured error classification, and process-exit error detection so
 * provider parsers only implement their protocol-specific deltas.
 */

import type { AgentError, AgentErrorType, ToolType } from '../../types';
import type { AgentOutputParser, AnnouncedSlashCommand, ParsedEvent } from './agent-output-parser';
import {
	getErrorPatterns,
	matchErrorPattern,
	stripJsonEventLines,
	type MatchErrorPatternOptions,
} from './error-patterns';

export interface BuildAgentErrorOptions {
	raw?: AgentError['raw'];
	parsedJson?: unknown;
	sessionId?: string;
	failureScreen?: string;
}

export interface ClassifyErrorTextOptions extends BuildAgentErrorOptions {
	fallbackType?: AgentErrorType;
	fallbackMessage?: string;
	fallbackRecoverable?: boolean;
	matchOptions?: MatchErrorPatternOptions;
}

function extractNestedErrorMessageAtDepth(value: unknown, depth: number): string | null {
	if (!value || depth > 3) {
		return null;
	}
	if (typeof value === 'string') {
		return value.trim() ? value : null;
	}
	if (typeof value !== 'object') {
		return null;
	}

	const obj = value as Record<string, unknown>;
	if (typeof obj.errorMessage === 'string' && obj.errorMessage.trim()) {
		return obj.errorMessage;
	}
	const data = obj.data as Record<string, unknown> | undefined;
	if (data && typeof data === 'object' && typeof data.message === 'string' && data.message.trim()) {
		return data.message;
	}
	if (typeof obj.message === 'string' && obj.message.trim()) {
		return obj.message;
	}
	if (obj.error !== undefined) {
		const nested = extractNestedErrorMessageAtDepth(obj.error, depth + 1);
		if (nested) {
			return nested;
		}
	}
	const responseBody = obj.responseBody as Record<string, unknown> | undefined;
	if (responseBody && typeof responseBody === 'object' && responseBody.error !== undefined) {
		const nested = extractNestedErrorMessageAtDepth(responseBody.error, depth + 1);
		if (nested) {
			return nested;
		}
	}
	return null;
}

/**
 * Extract a non-empty error message from a polymorphic error value.
 * Handles plain strings and nested provider error shapes:
 * `{ errorMessage }`, `{ data: { message } }`, `{ message }`,
 * `{ error: ... }`, and `{ responseBody: { error: ... } }`.
 */
export function extractNestedErrorMessage(value: unknown): string | null {
	return extractNestedErrorMessageAtDepth(value, 0);
}

/**
 * Normalize a provider-specific tool lifecycle status onto the status vocabulary
 * consumed by StdoutHandler and tool badges (`running` | `completed` | `failed`).
 *
 * A settled status paired with an explicit `errorMessage` resolves to `failed`.
 * Unrecognized or in-progress values stay `running` so a badge is never wrongly
 * settled before execution completes.
 */
export function normalizeToolLifecycleStatus(
	status: unknown,
	errorMessage?: string
): 'running' | 'completed' | 'failed' {
	const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
	if (
		value === 'done' ||
		value === 'completed' ||
		value === 'finished' ||
		value === 'success' ||
		value === 'succeeded'
	) {
		return errorMessage ? 'failed' : 'completed';
	}
	if (value === 'failed' || value === 'error' || value === 'cancelled' || value === 'canceled') {
		return 'failed';
	}
	return 'running';
}

/**
 * Abstract base class implementing the boilerplate portions of AgentOutputParser.
 * Subclasses provide `agentId`, `parseJsonObject`, and `detectErrorFromParsed`,
 * and customize shared behavior via protected hooks.
 */
export abstract class BaseOutputParser implements AgentOutputParser {
	abstract readonly agentId: ToolType;

	/** Human-readable label used in fallback non-zero exit crash messages. */
	protected readonly exitAgentLabel: string = 'Agent';

	/** Whether non-JSON / fallback text lines are emitted with `isPartial: true`. */
	protected readonly fallbackLineAsPartial: boolean = false;

	/** Whether valid JSON objects for which `parseJsonObject` returns null fall back to text. */
	protected readonly fallbackUnrecognizedObjectToText: boolean = false;

	/** Whether `detectErrorFromLine` attaches `{ errorLine: line }` onto `error.raw`. */
	protected readonly attachErrorLineToRaw: boolean = true;

	/** Whether fallback non-zero exit messages append the first line of stderr (up to 200 chars). */
	protected readonly includeExitStderrPreview: boolean = false;

	abstract parseJsonObject(parsed: unknown): ParsedEvent | null;
	abstract detectErrorFromParsed(parsed: unknown): AgentError | null;

	parseJsonLine(line: string): ParsedEvent | null {
		if (!line.trim()) {
			return null;
		}

		try {
			const parsed: unknown = JSON.parse(line);
			const event = this.parseJsonObject(parsed);
			if (event || !this.fallbackUnrecognizedObjectToText) {
				return event;
			}
			return {
				type: 'text',
				text: line,
				...(this.fallbackLineAsPartial ? { isPartial: true } : {}),
				raw: parsed,
			};
		} catch {
			return {
				type: 'text',
				text: line,
				...(this.fallbackLineAsPartial ? { isPartial: true } : {}),
				raw: line,
			};
		}
	}

	isResultMessage(event: ParsedEvent): boolean {
		return event.type === 'result';
	}

	extractSessionId(event: ParsedEvent): string | null {
		return event.sessionId || null;
	}

	extractUsage(event: ParsedEvent): ParsedEvent['usage'] | null {
		return event.usage || null;
	}

	extractSlashCommands(event: ParsedEvent): AnnouncedSlashCommand[] | null {
		return event.slashCommands || null;
	}

	detectErrorFromLine(line: string): AgentError | null {
		if (!line.trim()) {
			return null;
		}

		try {
			const error = this.detectErrorFromParsed(JSON.parse(line));
			if (error && this.attachErrorLineToRaw) {
				error.raw = { ...(error.raw as Record<string, unknown>), errorLine: line };
			}
			return error;
		} catch {
			return this.detectErrorFromNonJsonLine(line);
		}
	}

	detectErrorFromExit(exitCode: number, stderr: string, stdout: string): AgentError | null {
		if (exitCode === 0) {
			return null;
		}

		const matched = this.matchExitError(exitCode, stderr, stdout);
		if (matched) {
			return matched;
		}

		const stderrPreview =
			this.includeExitStderrPreview && stderr?.trim()
				? `: ${stderr.trim().split('\n')[0].substring(0, 200)}`
				: '';

		return this.buildAgentError(
			'agent_crashed',
			`${this.exitAgentLabel} exited with code ${exitCode}${stderrPreview}`,
			true,
			{ raw: { exitCode, stderr, stdout } }
		);
	}

	/**
	 * Hook for handling non-JSON lines in `detectErrorFromLine`.
	 * Default returns null so conversational or stray plain text is not pattern-matched.
	 */
	protected detectErrorFromNonJsonLine(_line: string): AgentError | null {
		return null;
	}

	/** Construct a normalized AgentError stamped with this parser's agentId and current timestamp. */
	protected buildAgentError(
		type: AgentErrorType,
		message: string,
		recoverable: boolean,
		options: BuildAgentErrorOptions = {}
	): AgentError {
		return {
			type,
			message,
			recoverable,
			agentId: this.agentId,
			timestamp: Date.now(),
			...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
			...(options.failureScreen !== undefined ? { failureScreen: options.failureScreen } : {}),
			...(options.raw !== undefined ? { raw: options.raw } : {}),
			...(options.parsedJson !== undefined ? { parsedJson: options.parsedJson } : {}),
		};
	}

	/**
	 * Classify an error string against this agent's error pattern bank and build an AgentError.
	 * Falls back to `fallbackType` (default `'unknown'`), `fallbackMessage` (default `errorText`),
	 * and `fallbackRecoverable` (default `true`) when no pattern matches.
	 */
	protected classifyErrorText(
		errorText: string,
		options: ClassifyErrorTextOptions = {}
	): AgentError {
		const match = matchErrorPattern(
			getErrorPatterns(this.agentId),
			errorText,
			options.matchOptions
		);
		return this.buildAgentError(
			match?.type ?? options.fallbackType ?? 'unknown',
			match?.message ?? options.fallbackMessage ?? errorText,
			match?.recoverable ?? options.fallbackRecoverable ?? true,
			options
		);
	}

	/**
	 * Match combined stderr and non-JSON stdout against this agent's error pattern bank.
	 * JSON event lines are stripped from stdout because they were already classified mid-stream.
	 */
	protected matchExitError(
		exitCode: number,
		stderr: string,
		stdout: string,
		options: { includeCombinedAsErrorLine?: boolean } = {}
	): AgentError | null {
		const combined = `${stderr}\n${stripJsonEventLines(stdout)}`;
		const match = matchErrorPattern(getErrorPatterns(this.agentId), combined);
		if (!match) {
			return null;
		}
		return this.buildAgentError(match.type, match.message, match.recoverable, {
			raw: {
				exitCode,
				stderr,
				stdout,
				...(options.includeCombinedAsErrorLine ? { errorLine: combined } : {}),
			},
		});
	}
}
