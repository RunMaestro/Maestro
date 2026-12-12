/**
 * Factory Droid Output Parser
 *
 * Parses JSON output from Factory Droid CLI (`droid exec -o stream-json`).
 *
 * Factory Droid outputs JSONL with the following format:
 *
 * 1. Init event:
 *    {"type":"system","subtype":"init","session_id":"...","model":"...","tools":[...],...}
 *
 * 2. User message:
 *    {"type":"message","role":"user","id":"...","text":"...","timestamp":...,"session_id":"..."}
 *
 * 3. Assistant message:
 *    {"type":"message","role":"assistant","id":"...","text":"...","timestamp":...,"session_id":"..."}
 *
 * 4. Completion event:
 *    {"type":"completion","finalText":"...","numTurns":...,"durationMs":...,"session_id":"..."}
 *
 * Verified against Factory Droid CLI output (2026-01-22)
 * @see https://docs.factory.ai/cli
 */

import type { ToolType, AgentError } from '../../types';
import type { ParsedEvent } from './agent-output-parser';
import { BaseOutputParser, extractNestedErrorMessage } from './base-output-parser';

/**
 * Raw message structure from Factory Droid stream-json output
 */
interface FactoryStreamMessage {
	type: 'system' | 'message' | 'completion' | 'error';
	subtype?: 'init'; // For system events
	role?: 'user' | 'assistant';
	id?: string;
	text?: string;
	finalText?: string;
	timestamp?: number;
	session_id?: string;
	// Init event fields
	cwd?: string;
	tools?: string[];
	model?: string;
	reasoning_effort?: string;
	// Completion event fields
	numTurns?: number;
	durationMs?: number;
	// Error fields
	error?: string | { message?: string; data?: { message?: string } };
	// Usage stats (in completion event) - uses snake_case
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
		thinking_tokens?: number;
	};
}

/**
 * Type guard to validate parsed JSON matches FactoryStreamMessage structure
 */
function isFactoryStreamMessage(data: unknown): data is FactoryStreamMessage {
	if (typeof data !== 'object' || data === null) {
		return false;
	}
	const obj = data as Record<string, unknown>;
	// Must have a valid type field
	return (
		typeof obj.type === 'string' && ['system', 'message', 'completion', 'error'].includes(obj.type)
	);
}

/**
 * Factory Droid Output Parser Implementation
 *
 * Transforms Factory Droid's stream-json format into normalized ParsedEvents.
 */
export class FactoryDroidOutputParser extends BaseOutputParser {
	readonly agentId: ToolType = 'factory-droid';

	protected override readonly exitAgentLabel = 'Factory Droid';
	protected override readonly fallbackLineAsPartial = true;
	protected override readonly fallbackUnrecognizedObjectToText = true;
	protected override readonly includeExitStderrPreview = true;

	/**
	 * Parse a pre-parsed JSON object into a normalized event.
	 * Core logic extracted from parseJsonLine to avoid redundant JSON.parse calls.
	 */
	parseJsonObject(parsed: unknown): ParsedEvent | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		if (!isFactoryStreamMessage(parsed)) {
			return null;
		}

		const data = parsed;

		switch (data.type) {
			case 'system':
				return this.parseSystemEvent(data);

			case 'message':
				return this.parseMessageEvent(data);

			case 'completion':
				return this.parseCompletionEvent(data);

			case 'error':
				return this.parseErrorEvent(data);

			default:
				return {
					type: 'system',
					sessionId: data.session_id,
					raw: data,
				};
		}
	}

	/**
	 * Parse system events (init, etc.)
	 */
	private parseSystemEvent(data: FactoryStreamMessage): ParsedEvent {
		if (data.subtype === 'init') {
			return {
				type: 'init',
				sessionId: data.session_id,
				reportedModel: data.model,
				raw: data,
			};
		}

		return {
			type: 'system',
			sessionId: data.session_id,
			raw: data,
		};
	}

	/**
	 * Parse message events (user and assistant messages)
	 */
	private parseMessageEvent(data: FactoryStreamMessage): ParsedEvent | null {
		if (data.role === 'assistant' && data.text) {
			// Assistant message - emit as partial text for streaming
			return {
				type: 'text',
				text: data.text,
				isPartial: true,
				raw: data,
			};
		}

		if (data.role === 'user' && data.text) {
			// User message echo - just return as system info
			return {
				type: 'system',
				raw: data,
			};
		}

		return null;
	}

	/**
	 * Parse completion event (end of response)
	 */
	private parseCompletionEvent(data: FactoryStreamMessage): ParsedEvent {
		return {
			type: 'result',
			text: data.finalText || '',
			sessionId: data.session_id,
			usage: this.extractUsageFromData(data),
			raw: data,
		};
	}

	/**
	 * Parse error event
	 */
	private parseErrorEvent(data: FactoryStreamMessage): ParsedEvent {
		const errorText = data.error ? (extractNestedErrorMessage(data.error) ?? 'Unknown error') : '';
		return {
			type: 'error',
			text: errorText,
			raw: data,
		};
	}

	/**
	 * Extract usage statistics from completion data
	 */
	private extractUsageFromData(data: FactoryStreamMessage): ParsedEvent['usage'] | undefined {
		const usage = data.usage;
		if (!usage) return undefined;

		return {
			inputTokens: usage.input_tokens || 0,
			outputTokens: usage.output_tokens || 0,
			cacheReadTokens: usage.cache_read_input_tokens || 0,
			cacheCreationTokens: usage.cache_creation_input_tokens || 0,
			reasoningTokens: usage.thinking_tokens || 0,
		};
	}

	/**
	 * Check if an event is a final result message
	 */
	override isResultMessage(event: ParsedEvent): boolean {
		if (event.type === 'result') return true;
		const raw = event.raw as FactoryStreamMessage | undefined;
		return raw?.type === 'completion';
	}

	/**
	 * Extract session ID from an event
	 */
	override extractSessionId(event: ParsedEvent): string | null {
		if (event.sessionId) return event.sessionId;
		const raw = event.raw as FactoryStreamMessage | undefined;
		return raw?.session_id || null;
	}

	/**
	 * Detect an error from a pre-parsed JSON object.
	 * Core logic extracted from detectErrorFromLine to avoid redundant JSON.parse calls.
	 */
	detectErrorFromParsed(parsed: unknown): AgentError | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		const obj = parsed as FactoryStreamMessage;
		const errorText = obj.type === 'error' ? extractNestedErrorMessage(obj.error) : null;
		if (!errorText) {
			return null;
		}

		return this.classifyErrorText(errorText, { parsedJson: parsed });
	}
}
