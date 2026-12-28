/**
 * OpenCode Output Parser
 *
 * Parses JSON output from OpenCode CLI (`opencode run --format json`).
 * OpenCode outputs JSONL with the following message types:
 *
 * - step_start: Beginning of an agent step (contains sessionID, part.type="step-start")
 * - reasoning: Model reasoning (contains part.text). Only emitted when `run` is
 *   given `--thinking`; without it OpenCode drops reasoning parts entirely.
 * - text: Text content (contains part.text, streaming response chunks)
 * - tool_use: Tool execution (contains part.tool, part.state with status/input/output)
 * - step_finish: End of step (contains part.reason, part.tokens with usage stats)
 *
 * Key schema details:
 * - Each message has: type, timestamp, sessionID, part
 * - Session IDs use camelCase: sessionID (not snake_case like Claude)
 * - Text is in part.text, not directly on message
 * - Token stats are in part.tokens: { input, output, reasoning, cache: { read, write } }
 * - Tool state has: status, input, output, title, metadata
 * - step_finish reason values: "stop" (complete), "tool-calls" (more work), "error"
 *
 * Verified against OpenCode CLI output (2025-12-16)
 * @see https://github.com/opencode-ai/opencode
 */

import type { ToolType, AgentError } from '../../types';
import type { ParsedEvent } from './agent-output-parser';
import type { CallTimingSignal } from '../../tokenSpeed';
import { BaseOutputParser, extractNestedErrorMessage } from './base-output-parser';
import { getErrorPatterns, matchErrorPattern } from './error-patterns';
import { stripAllAnsiCodes } from './terminal-filter';

/**
 * Error object structure from OpenCode
 * Can be a simple string or a complex object with nested error details
 */
interface OpenCodeErrorObject {
	name?: string;
	message?: string;
	data?: {
		message?: string;
		[key: string]: unknown;
	};
	responseBody?: {
		error?: {
			type?: string;
			message?: string;
		};
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

/**
 * Raw message structure from OpenCode output
 * Verified from actual OpenCode CLI output (2025-12-16)
 */
interface OpenCodeRawMessage {
	type?: 'step_start' | 'reasoning' | 'text' | 'tool_use' | 'step_finish' | 'error';
	timestamp?: number;
	sessionID?: string;
	part?: OpenCodePart;
	error?: string | OpenCodeErrorObject;
}

/**
 * Part structure embedded in OpenCode messages
 * Different message types have different part structures
 */
interface OpenCodePart {
	id?: string;
	sessionID?: string;
	messageID?: string;
	type?: 'step-start' | 'reasoning' | 'text' | 'tool' | 'step-finish';

	// For reasoning and text types
	text?: string;
	time?: {
		start?: number;
		end?: number;
	};

	// For tool type
	callID?: string;
	tool?: string;
	state?: {
		status?: 'pending' | 'running' | 'completed' | 'error';
		input?: Record<string, unknown>;
		output?: string;
		title?: string;
		metadata?: Record<string, unknown>;
		time?: {
			start?: number;
			end?: number;
		};
	};

	// For step-finish type
	reason?: 'stop' | 'tool-calls' | 'error';
	cost?: number;
	tokens?: {
		input?: number;
		output?: number;
		reasoning?: number;
		cache?: {
			read?: number;
			write?: number;
		};
	};
}

/**
 * OpenCode Output Parser Implementation
 *
 * Transforms OpenCode's JSON format into normalized ParsedEvents.
 * Verified against actual OpenCode CLI output (2025-12-16).
 */
export class OpenCodeOutputParser extends BaseOutputParser {
	readonly agentId: ToolType = 'opencode';

	protected override readonly includeExitStderrPreview = true;

	/**
	 * Parse a pre-parsed JSON object into a normalized event.
	 * Core logic extracted from parseJsonLine to avoid redundant JSON.parse calls.
	 */
	parseJsonObject(parsed: unknown): ParsedEvent | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		return this.transformMessage(parsed as OpenCodeRawMessage);
	}

	/**
	 * Transform a parsed OpenCode message into a normalized ParsedEvent
	 */
	private transformMessage(msg: OpenCodeRawMessage): ParsedEvent {
		// Handle step_start messages (session initialization)
		if (msg.type === 'step_start') {
			return {
				type: 'init',
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Handle reasoning messages (model thinking). Forwarded as a partial text
		// event tagged isReasoning, which StdoutHandler routes to the Thinking
		// stream and keeps out of streamedText (the final answer). Like `text`,
		// OpenCode sends each reasoning part as one complete event.
		if (msg.type === 'reasoning') {
			const text = msg.part?.text;
			if (!text) {
				return { type: 'system', sessionId: msg.sessionID, raw: msg };
			}
			return {
				type: 'text',
				text,
				isPartial: true,
				isReasoning: true,
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Handle text messages (final response content)
		// OpenCode sends text as a single complete event (not streamed chunks) -
		// time.start === time.end in practice. Emitting as 'result' ensures it flows
		// through the result path and does NOT appear as thinking-stream content.
		if (msg.type === 'text') {
			return {
				type: 'result',
				text: msg.part?.text || '',
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Handle tool_use messages
		// Tool info is in part.tool (tool name) and part.state (execution state)
		if (msg.type === 'tool_use') {
			return {
				type: 'tool_use',
				toolName: msg.part?.tool,
				...(msg.part?.callID ? { toolCallId: msg.part.callID } : {}),
				toolState: msg.part?.state,
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Handle step_finish messages (step completion with token stats)
		// part.reason indicates: "stop" (final), "tool-calls" (more work), "error"
		// NOTE: The actual response text arrives in a 'text' event (type: 'result') BEFORE
		// step_finish. step_finish is used only for usage stats, not for result emission.
		if (msg.type === 'step_finish') {
			const event: ParsedEvent = {
				type: 'system',
				sessionId: msg.sessionID,
				raw: msg,
			};

			// Extract usage stats if present
			const usage = this.extractUsageFromRaw(msg);
			if (usage) {
				event.usage = usage;
				if (msg.part?.id) event.usageEventId = msg.part.id;
			}

			return event;
		}

		// Handle error messages (e.g., { type: "error", error: { name: "APIError", data: { message: "..." } } })
		// These should NOT emit text data - they're handled by detectErrorFromLine
		if (msg.type === 'error' || msg.error) {
			return {
				type: 'error',
				text: extractNestedErrorMessage(msg.error) ?? '',
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Handle messages with only session info or other types
		if (msg.sessionID) {
			return {
				type: 'system',
				sessionId: msg.sessionID,
				raw: msg,
			};
		}

		// Default: preserve as system event
		return {
			type: 'system',
			raw: msg,
		};
	}

	/**
	 * Extract usage statistics from raw OpenCode message
	 * OpenCode tokens structure: { input, output, reasoning, cache: { read, write } }
	 */
	private extractUsageFromRaw(msg: OpenCodeRawMessage): ParsedEvent['usage'] | null {
		if (!msg.part?.tokens) {
			return null;
		}

		const tokens = msg.part.tokens;
		return {
			inputTokens: tokens.input || 0,
			outputTokens: tokens.output || 0,
			cacheReadTokens: tokens.cache?.read || 0,
			cacheCreationTokens: tokens.cache?.write || 0,
			// OpenCode provides cost per step in part.cost (in dollars)
			costUsd: msg.part.cost || 0,
		};
	}

	/**
	 * Per-call timing for token speed. One OpenCode step is one model call:
	 * `step_start` opens it and `step_finish` carries its tokens. A step that
	 * ran a tool reports its tokens only after the tool finished, so its window
	 * includes tool time; such a step is discarded rather than reported slow.
	 */
	extractCallTiming(raw: unknown): CallTimingSignal | null {
		if (!raw || typeof raw !== 'object') return null;
		const msg = raw as OpenCodeRawMessage;
		if (msg.type === 'step_start') return { kind: 'start' };
		if (msg.type === 'tool_use') return { kind: 'discard' };
		if (msg.type !== 'step_finish' || msg.part?.reason === 'error') return null;
		const tokens = msg.part?.tokens;
		if (!tokens) return null;
		return {
			kind: 'end',
			inputTokens: (tokens.input || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0),
			outputTokens: (tokens.output || 0) + (tokens.reasoning || 0),
		};
	}

	/**
	 * Detect an error from a pre-parsed JSON object.
	 * Core logic extracted from detectErrorFromLine to avoid redundant JSON.parse calls.
	 */
	detectErrorFromParsed(parsed: unknown): AgentError | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		const obj = parsed as Record<string, unknown>;
		let errorText: string | null = null;

		// OpenCode error format: { type: "error", error: { name: "APIError", data: { message: "..." }, ... } }
		if (obj.type === 'error' && obj.error) {
			errorText = extractNestedErrorMessage(obj.error);
		}
		// Simple error format: { error: "message" }
		else if (typeof obj.error === 'string' && obj.error.trim()) {
			errorText = obj.error;
		}
		// Alternative format: { type: "error", message: "..." }
		else if (obj.type === 'error' && typeof obj.message === 'string' && obj.message.trim()) {
			errorText = obj.message;
		}

		if (!errorText) {
			return null;
		}

		return this.classifyErrorText(errorText, { parsedJson: parsed });
	}

	/**
	 * Detect an error from process exit information
	 */
	override detectErrorFromExit(
		exitCode: number,
		stderr: string,
		stdout: string
	): AgentError | null {
		// OpenCode quirk: sometimes exits with code 0 even on errors (e.g., invalid provider)
		// If exit code is 0 but there's stderr content and no stdout, treat as error
		const hasStderr = stderr?.trim().length > 0;
		const hasStdout = stdout?.trim().length > 0;

		if (exitCode === 0 && hasStderr && !hasStdout) {
			// Check stderr for known error patterns (strip ANSI codes first)
			const cleanedStderr = stripAllAnsiCodes(stderr);
			const match = matchErrorPattern(getErrorPatterns(this.agentId), cleanedStderr);
			const raw = { exitCode, stderr, stdout };

			if (match) {
				return this.buildAgentError(match.type, match.message, match.recoverable, { raw });
			}

			// No pattern matched but stderr with no stdout is suspicious
			// Strip ANSI codes and extract the actual error message from stderr
			const stderrLines = cleanedStderr.trim().split('\n');

			// Look for actual error messages, skipping:
			// - Source code lines (e.g., "847 |     const provider = ...")
			// - Empty lines
			// - Lines that are just variable assignments or code
			const meaningfulLine =
				stderrLines.find((line) => {
					const trimmed = line.trim();
					// Skip empty or very short lines
					if (trimmed.length < 10) return false;
					// Skip source code context lines (numbered lines like "847 |")
					if (trimmed.match(/^\d+\s*\|/)) return false;
					// Skip lines that look like code (assignments, function calls without error keywords)
					if (trimmed.match(/^(const|let|var|if|for|while|return|function)\s+/)) return false;
					// Skip lines that are just variable references
					if (trimmed.match(/^[a-zA-Z_][a-zA-Z0-9_]*\s*(=|\.)/)) return false;
					// Prefer lines with error-like keywords
					if (trimmed.match(/error|fail|invalid|not found|unknown|cannot|unable/i)) return true;
					// Accept other non-code looking lines
					return !trimmed.match(/^\s*[{}\[\]();,]\s*$/);
				}) ||
				stderrLines.find(
					(line) =>
						// Fallback: find any line that's not obviously code
						line.trim().length > 10 && !line.match(/^\s*\d+\s*\|/)
				) ||
				'Unknown error (check stderr)';

			return this.buildAgentError(
				'agent_crashed',
				`OpenCode failed: ${meaningfulLine.trim().substring(0, 200)}`,
				true,
				{ raw }
			);
		}

		return super.detectErrorFromExit(exitCode, stderr, stdout);
	}
}
