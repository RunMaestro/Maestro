/**
 * Parser for Pi's documented JSONL protocol (`pi --mode json -p ...`).
 *
 * @see https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/json.md
 */

import type { AgentError, ToolType } from '../../types';
import type { ParsedEvent } from './agent-output-parser';
import type { CallTimingSignal } from '../../tokenSpeed';
import { BaseOutputParser, extractNestedErrorMessage } from './base-output-parser';
import { stripAllAnsiCodes } from './terminal-filter';

interface PiUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: number | { total?: number };
}

interface PiContentBlock {
	type?: string;
	text?: string;
	thinking?: string;
}

interface PiMessage {
	responseId?: string;
	role?: string;
	content?: string | PiContentBlock[];
	usage?: PiUsage;
	model?: string;
	errorMessage?: string;
}

export interface PiMessageDelta {
	type?: string;
	delta?: string;
	content?: string;
	contentIndex?: number;
}

export interface PiRawEvent {
	type?: string;
	id?: string;
	sessionId?: string;
	session_id?: string;
	message?: PiMessage;
	messages?: PiMessage[];
	assistantMessageEvent?: PiMessageDelta;
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	partialResult?: unknown;
	result?: unknown;
	isError?: boolean;
	error?: unknown;
	messageText?: string;
	willRetry?: boolean;
}

/**
 * Per-call timing for token speed, shared by Pi and Oh My Pi (same JSON event
 * protocol). A call starts when a turn starts or a tool result is handed back
 * (`turn_start`, `tool_execution_end`, a user `message_end`) and ends at the
 * assistant `message_end`, whose `usage` is that one call's. Tools run AFTER
 * the assistant message ends, so tool time never lands inside a call window.
 */
export function piFamilyCallTiming(raw: unknown): CallTimingSignal | null {
	if (!raw || typeof raw !== 'object') return null;
	const event = raw as {
		type?: string;
		message?: { role?: string; usage?: PiUsage; model?: unknown };
	};
	switch (event.type) {
		case 'agent_start':
		case 'turn_start':
		case 'tool_execution_end':
			return { kind: 'start' };
		case 'message_end': {
			const message = event.message;
			if (message?.role === 'user') return { kind: 'start' };
			if (message?.role !== 'assistant' || !message.usage) return null;
			const usage = message.usage;
			return {
				kind: 'end',
				model: typeof message.model === 'string' ? message.model : undefined,
				inputTokens: (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0),
				outputTokens: usage.output || 0,
			};
		}
		default:
			return null;
	}
}

export class PiOutputParser extends BaseOutputParser {
	readonly agentId: ToolType = 'pi';

	protected override readonly exitAgentLabel: string = 'Pi';
	protected override readonly attachErrorLineToRaw = false;

	/** Whether `agent_end` with no text or no assistant message still emits a `result` event. */
	protected readonly allowEmptyAgentEndResult: boolean = true;

	/** Whether assistant `message_end` usage includes the resolved `model` identifier. */
	protected readonly includeUsageModel: boolean = false;

	/** Whether errors on events flagged `willRetry: true` are suppressed as transient retries. */
	protected readonly respectWillRetryOnErrors: boolean = false;

	parseJsonObject(parsed: unknown): ParsedEvent | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		const event = parsed as PiRawEvent;
		const sessionId =
			event.sessionId || event.session_id || (event.type === 'session' ? event.id : undefined);

		if (
			(event.error || event.message?.errorMessage) &&
			!(this.respectWillRetryOnErrors && event.willRetry)
		) {
			const errorText = this.extractErrorText(event);
			if (!this.shouldIgnoreErrorText(errorText)) {
				return {
					type: 'error',
					text: errorText,
					sessionId,
					raw: event,
				};
			}
		}

		switch (event.type) {
			case 'session':
				return { type: 'init', sessionId, raw: event };

			case 'message_start':
				this.onMessageStart();
				return { type: 'system', sessionId, raw: event };

			case 'message_update': {
				const update = event.assistantMessageEvent;
				if (update?.type === 'text_delta') {
					return {
						type: 'text',
						text: update.delta || '',
						sessionId,
						isPartial: true,
						raw: event,
					};
				}
				const thinkingEvent = this.parseThinkingUpdate(update, event, sessionId);
				if (thinkingEvent) {
					return thinkingEvent;
				}
				return { type: 'system', sessionId, raw: event };
			}

			case 'message_end':
				if (event.message?.role === 'assistant') {
					const usageEventId = event.message.responseId || event.id;
					return {
						type: 'usage',
						sessionId,
						...(usageEventId ? { usageEventId } : {}),
						reportedModel: event.message.model,
						usage: this.extractUsageFromMessage(event.message),
						raw: event,
					};
				}
				return { type: 'system', sessionId, raw: event };

			case 'agent_end': {
				if (event.willRetry) {
					return { type: 'system', sessionId, raw: event };
				}
				const finalMessage = this.findFinalAssistantMessage(event.messages);
				if (finalMessage?.errorMessage) {
					if (this.shouldIgnoreErrorText(finalMessage.errorMessage)) {
						return { type: 'system', sessionId, raw: event };
					}
					return {
						type: 'error',
						text: finalMessage.errorMessage,
						sessionId,
						raw: event,
					};
				}
				if (!this.allowEmptyAgentEndResult) {
					if (!finalMessage) {
						return { type: 'system', sessionId, raw: event };
					}
					const resultText = this.extractMessageText(finalMessage);
					if (!resultText.trim()) {
						return { type: 'system', sessionId, raw: event };
					}
					return {
						type: 'result',
						text: resultText,
						sessionId,
						raw: event,
					};
				}
				return {
					type: 'result',
					text: finalMessage ? this.extractMessageText(finalMessage) : '',
					sessionId,
					raw: event,
				};
			}

			case 'tool_execution_start':
				this.onToolExecutionStart();
				return {
					type: 'tool_use',
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					toolState: { status: 'running', input: event.args },
					sessionId,
					raw: event,
				};

			case 'tool_execution_update':
				return {
					type: 'tool_use',
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					toolState: {
						status: 'running',
						output: this.formatToolResultOutput(event.partialResult),
					},
					sessionId,
					raw: event,
				};

			case 'tool_execution_end':
				return {
					type: 'tool_use',
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					toolState: {
						status: event.isError ? 'failed' : 'completed',
						output: this.formatToolResultOutput(event.result),
					},
					sessionId,
					raw: event,
				};

			default:
				return { type: 'system', sessionId, raw: event };
		}
	}

	extractCallTiming(raw: unknown): CallTimingSignal | null {
		return piFamilyCallTiming(raw);
	}

	detectErrorFromParsed(parsed: unknown): AgentError | null {
		if (!parsed || typeof parsed !== 'object') {
			return null;
		}

		const event = parsed as PiRawEvent;
		if (this.respectWillRetryOnErrors && event.willRetry) {
			return null;
		}
		const errorText = this.extractErrorText(event);
		if (!errorText || this.shouldIgnoreErrorText(errorText)) {
			return null;
		}

		return this.classifyErrorText(errorText, {
			parsedJson: parsed,
			matchOptions: { minLength: 0 },
		});
	}

	override detectErrorFromExit(
		exitCode: number,
		stderr: string,
		stdout: string
	): AgentError | null {
		if (exitCode === 0) {
			return null;
		}

		const cleanedOutput = this.cleanExitOutput(`${stderr}\n${stdout}`).trim();
		const fallbackMessage = `${this.exitAgentLabel} exited with code ${exitCode}${cleanedOutput ? `: ${cleanedOutput.split('\n')[0]}` : ''}`;
		return this.classifyErrorText(cleanedOutput, {
			fallbackType: 'agent_crashed',
			fallbackMessage,
			raw: { exitCode, stderr, stdout },
			matchOptions: { minLength: 0 },
		});
	}

	protected shouldIgnoreErrorText(_errorText: string): boolean {
		return false;
	}

	protected onMessageStart(): void {}

	protected onToolExecutionStart(): void {}

	protected parseThinkingUpdate(
		update: PiMessageDelta | undefined,
		event: PiRawEvent,
		sessionId: string | undefined
	): ParsedEvent | null {
		if (update?.type === 'thinking_delta') {
			return {
				type: 'text',
				text: update.delta || '',
				sessionId,
				isPartial: true,
				isReasoning: true,
				raw: event,
			};
		}
		return null;
	}

	protected formatToolResultOutput(raw: unknown): unknown {
		return raw;
	}

	protected cleanExitOutput(output: string): string {
		return stripAllAnsiCodes(output);
	}

	private extractMessageText(message: PiMessage): string {
		if (typeof message.content === 'string') {
			return message.content;
		}
		if (!Array.isArray(message.content)) {
			return '';
		}
		return message.content
			.filter((block) => block.type === 'text')
			.map((block) => block.text || '')
			.join('');
	}

	private findFinalAssistantMessage(messages?: PiMessage[]): PiMessage | undefined {
		if (!messages) {
			return undefined;
		}
		for (let index = messages.length - 1; index >= 0; index--) {
			if (messages[index].role === 'assistant') {
				return messages[index];
			}
		}
		return undefined;
	}

	private extractUsageFromMessage(message: PiMessage): ParsedEvent['usage'] | undefined {
		const usage = message.usage;
		if (!usage) {
			return undefined;
		}
		return {
			inputTokens: usage.input || 0,
			outputTokens: usage.output || 0,
			cacheReadTokens: usage.cacheRead || 0,
			cacheCreationTokens: usage.cacheWrite || 0,
			costUsd: typeof usage.cost === 'number' ? usage.cost : usage.cost?.total || 0,
			...(this.includeUsageModel && message.model ? { model: message.model } : {}),
		};
	}

	private extractErrorText(event: PiRawEvent): string {
		if (event.message?.errorMessage) {
			return event.message.errorMessage;
		}
		const finalMessage = this.findFinalAssistantMessage(event.messages);
		if (finalMessage?.errorMessage) {
			return finalMessage.errorMessage;
		}
		const nestedError = extractNestedErrorMessage(event.error);
		if (nestedError) {
			return nestedError;
		}
		return event.messageText || '';
	}
}
