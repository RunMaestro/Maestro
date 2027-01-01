import { asRecord } from '../../../typeGuards';
import type { ToolType, AgentError } from '../../../types';
import type {
	AgentOutputParser,
	AnnouncedSlashCommand,
	ParsedEvent,
} from '../../parsers/agent-output-parser';
import { BaseOutputParser } from '../../parsers/base-output-parser';
import type { TurnTerminal } from '../../streaming/turn-outcome';

function isAnnouncedCommand(command: unknown): command is AnnouncedSlashCommand {
	return typeof command === 'string' || typeof asRecord(command)?.name === 'string';
}

/** Normalized parser for ACP's translated JSONL, independent of the underlying harness. */
export class AcpOutputParser implements AgentOutputParser {
	constructor(
		readonly agentId: ToolType,
		private readonly delegate?: AgentOutputParser
	) {}

	/** Parse one translated JSONL line, ignoring blank or malformed provider output. */
	parseJsonLine(line: string): ParsedEvent | null {
		if (!line.trim()) return null;
		try {
			return this.parseJsonObject(JSON.parse(line));
		} catch {
			return null;
		}
	}

	/** Normalize ACP text, tools, commands, usage, results, and errors into Maestro events. */
	parseJsonObject(raw: unknown): ParsedEvent | null {
		if (!raw || typeof raw !== 'object') return null;
		const event = raw as Record<string, unknown>;
		const sessionId = typeof event.sessionId === 'string' ? event.sessionId : undefined;
		switch (event.type) {
			case 'acp.init':
				return { type: 'init', sessionId, raw };
			case 'acp.text':
				return {
					type: 'text',
					sessionId,
					text: typeof event.text === 'string' ? event.text : '',
					isPartial: true,
					isReasoning: event.reasoning === true,
					raw,
				};
			case 'acp.tool':
				return {
					type: 'tool_use',
					sessionId,
					toolCallId: typeof event.toolCallId === 'string' ? event.toolCallId : undefined,
					toolName: typeof event.toolName === 'string' ? event.toolName : 'tool',
					toolState: event.state,
					...(event.changed === true ? { toolStateChanged: true } : {}),
					raw,
				};
			case 'acp.commands':
				return {
					type: 'init',
					sessionId,
					slashCommands: Array.isArray(event.commands)
						? event.commands.filter(isAnnouncedCommand)
						: [],
					raw,
				};
			case 'acp.usage': {
				const usage = (event.usage ?? {}) as Record<string, unknown>;
				return {
					type: 'usage',
					sessionId,
					usage: {
						inputTokens: typeof usage.inputTokens === 'number' ? usage.inputTokens : 0,
						outputTokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : 0,
						cacheReadTokens: typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0,
						cacheCreationTokens:
							typeof usage.cacheCreationTokens === 'number' ? usage.cacheCreationTokens : 0,
						...(typeof usage.inputCacheWriteTokens === 'number'
							? { inputCacheWriteTokens: usage.inputCacheWriteTokens }
							: {}),
						reasoningTokens: typeof usage.reasoningTokens === 'number' ? usage.reasoningTokens : 0,
						// Only the `acp` provider can speak for an agent whose reports are unknown.
						...(this.agentId === 'acp' && typeof usage.inputTokens !== 'number'
							? { tokensReported: false as const }
							: {}),
						contextWindow:
							typeof usage.contextWindow === 'number' ? usage.contextWindow : undefined,
						contextWindowReported: typeof usage.contextWindow === 'number',
						costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : undefined,
						...(typeof usage.contextUsed === 'number'
							? {
									absoluteUsage: {
										inputTokens: usage.contextUsed,
										outputTokens: 0,
										cacheReadInputTokens: 0,
										cacheCreationInputTokens: 0,
										reasoningTokens: 0,
									},
								}
							: {}),
					},
					raw,
				};
			}
			case 'acp.result': {
				// Set for `acp` only. It says how the turn ended, so a turn that stopped early is
				// still a result and keeps the answer it has.
				const terminal = event.terminal as TurnTerminal | undefined;
				return {
					type:
						terminal || event.stopReason === 'end_turn' || event.stopReason === 'cancelled'
							? 'result'
							: 'error',
					sessionId,
					text: typeof event.text === 'string' ? event.text : '',
					...(terminal ? { terminal } : {}),
					raw,
				};
			}
			case 'acp.error':
				return {
					type: 'error',
					sessionId,
					text: typeof event.message === 'string' ? event.message : 'ACP transport failed',
					raw,
				};
			// Maestro's own word to the user, such as a conversation that had to start over.
			case 'acp.notice':
				return {
					type: 'warning',
					sessionId,
					text: typeof event.text === 'string' ? event.text : '',
					raw,
				};
			case 'acp.system':
				return { type: 'system', sessionId, raw };
			default:
				return null;
		}
	}

	/** Identify terminal result events without treating provider errors as successful results. */
	isResultMessage(event: ParsedEvent): boolean {
		return event.type === 'result';
	}

	/** Extract the provider session identifier when the event carries one. */
	extractSessionId(event: ParsedEvent): string | null {
		return event.sessionId ?? null;
	}

	/** Extract normalized token, context, and cost usage from an event. */
	extractUsage(event: ParsedEvent): ParsedEvent['usage'] | null {
		return event.usage ?? null;
	}

	/** Extract dynamically discovered slash commands from an ACP init event. */
	extractSlashCommands(event: ParsedEvent): AnnouncedSlashCommand[] | null {
		return event.slashCommands ?? null;
	}

	/** Delegate provider-specific stderr heuristics to the fallback parser when present. */
	detectErrorFromLine(line: string): AgentError | null {
		return this.delegate?.detectErrorFromLine(line) ?? null;
	}

	/** Delegate provider-specific structured error detection to the fallback parser. */
	detectErrorFromParsed(parsed: unknown): AgentError | null {
		return this.delegate?.detectErrorFromParsed(parsed) ?? null;
	}

	/** Delegate exit-code classification to the fallback parser when present. */
	detectErrorFromExit(exitCode: number, stderr: string, stdout: string): AgentError | null {
		return this.delegate?.detectErrorFromExit(exitCode, stderr, stdout) ?? null;
	}
}

/**
 * The `acp` provider's parser. The events are the same translated JSONL, but no
 * CLI parser exists to delegate to, so it classifies the agent's errors itself
 * with the provider's own patterns.
 */
export class AcpAgentOutputParser extends BaseOutputParser {
	readonly agentId = 'acp' as const;
	protected override readonly exitAgentLabel = 'ACP agent';
	private readonly events = new AcpOutputParser(this.agentId);

	/** Malformed output is dropped, never shown as answer text. */
	override parseJsonLine(line: string): ParsedEvent | null {
		return this.events.parseJsonLine(line);
	}

	parseJsonObject(raw: unknown): ParsedEvent | null {
		return this.events.parseJsonObject(raw);
	}

	/** Only an `acp.error` event is an error: answer and tool text is never scanned. */
	detectErrorFromParsed(parsed: unknown): AgentError | null {
		const event = this.events.parseJsonObject(parsed);
		if ((parsed as { type?: unknown } | null)?.type !== 'acp.error' || !event?.text) return null;
		return this.classifyErrorText(event.text, {
			parsedJson: parsed,
			matchOptions: { minLength: 0 },
		});
	}
}
