/**
 * Agent Output Parser Interface
 *
 * This module defines the abstract interface for parsing AI agent output.
 * Different agents (Claude Code, OpenCode, etc.) have different JSON schemas
 * and output formats. This interface provides a common abstraction layer.
 *
 * Usage:
 * ```typescript
 * const parser = getOutputParser('claude-code');
 * for (const line of jsonLines) {
 *   const event = parser.parseJsonLine(line);
 *   if (event) {
 *     // Handle normalized event
 *   }
 * }
 * ```
 *
 * Error Detection:
 * ```typescript
 * const parser = getOutputParser('claude-code');
 * const error = parser.detectError(line);
 * if (error) {
 *   // Handle agent error (auth, rate limit, etc.)
 * }
 * ```
 */

import type { ToolType, AgentError, CallUsage, UsageStats } from '../../types';
import { isValidAgentId } from '../../agentIds';
import type { ClaudeCostState } from '../../claudeCostTracker';
import type { TurnRefusal } from '../../modelRefusal';
import type { CallTimingSignal } from '../../tokenSpeed';
import type { TurnTerminal } from '../streaming/turn-outcome';

// Re-export error types for convenience
export type { AgentError, AgentErrorType } from '../../types';

/**
 * Type guard to validate if a string is a valid ToolType.
 * Delegates to the single source of truth in shared/agentIds.ts.
 * @param id - The string to check
 * @returns True if the string is a valid ToolType
 */
function isValidToolType(id: string): id is ToolType {
	return isValidAgentId(id);
}

/** A reported plan item, using the existing update_plan input shape. */
export interface ParsedPlanEntry {
	/** Only a provider-supplied identity; position and wording are not identities. */
	id?: string;
	step: string;
	status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'unsupported';
	providerStatus?: unknown;
	priority?: string;
	providerMeta?: Record<string, unknown>;
}

/**
 * Plan snapshots travel through toolState and the existing tool-event consumer
 * port. The update operation is complete; that says nothing about its items.
 * Consumers replace the ordered list only within this owner's capture, and
 * must not turn unsupported/cancelled items into completed work.
 */
export interface ParsedPlanState {
	status: 'completed';
	input: { plan: ParsedPlanEntry[] };
	planUpdate: {
		reporting: 'snapshot';
		/** Monotonic arrival order within this capture, not a provider revision. */
		revision: number;
		providerSessionId: string;
		turnId: string;
		scopeId?: string;
		processGeneration?: string;
		requestId?: string | number;
		promptId?: string;
		eventId?: string;
	};
}

/**
 * A provider-reported child (subagent) as one capture observed it. Every field
 * is what the provider reported; nothing is derived from task prose. Fields the
 * provider did not report are named in `unavailable` instead of being guessed.
 * Persona, role and capability mode are behavioral configuration the provider
 * applied, never a permission boundary Maestro enforces.
 */
export interface ParsedSubagentState {
	/**
	 * `closed-with-parent` is the capture's own closure: the parent turn settled
	 * while the child had reported no finish, and the owned process ends with it.
	 */
	lifecycle: 'spawned' | 'progress' | 'finished' | 'closed-with-parent';
	/** Monotonic: a finished child never returns to running on a late progress report. */
	status: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
	providerStatus?: string;
	agentType?: string;
	description?: string;
	/** The child's reported model, which may differ from the parent's. */
	model?: string;
	persona?: string;
	role?: string;
	capabilityMode?: string;
	contextSource?: string;
	resumedFrom?: string;
	error?: string;
	output?: string;
	/** Counters the provider reported; contextTokens is window occupancy, not spend. */
	progress?: {
		durationMs?: number;
		turnCount?: number;
		toolCallCount?: number;
		contextTokens?: number;
		contextWindowTokens?: number;
		toolsUsed?: string[];
		errorCount?: number;
	};
	unavailable: string[];
}

/**
 * Normalized parsed event from agent output.
 * All agent-specific formats are transformed into this common structure.
 */
export interface ParsedEvent {
	/**
	 * Event type indicating the nature of the event
	 * - 'init': Agent initialization (may contain session ID, available commands)
	 * - 'text': Text content to display to user
	 * - 'tool_use': Agent is using a tool (file read, bash, etc.)
	 * - 'result': Final result/response from agent
	 * - 'error': Error occurred
	 * - 'warning': Nonfatal diagnostic to display separately from the answer
	 * - 'usage': Token usage statistics
	 * - 'system': System-level messages (not user-facing content)
	 */
	type: 'init' | 'text' | 'tool_use' | 'result' | 'error' | 'warning' | 'usage' | 'system';

	/**
	 * Session ID for conversation continuity (if available)
	 */
	sessionId?: string;

	/** Model named by this provider event, never a configuration fallback. */
	reportedModel?: string;

	/**
	 * The model the provider says this turn runs on, read from its own payload
	 * (Claude Code's `init`, the Codex thread). Never a configured or requested
	 * model: a turn sent on Auto with no model named shows this as what it ran on.
	 */
	servedModel?: string;

	/**
	 * Structured settlement, when supplied by the protocol/lifecycle adapter.
	 * A terminal envelope is not necessarily success; partial output and usage
	 * remain useful on refusal, cancellation, timeout and incomplete turns.
	 */
	terminal?: TurnTerminal;

	/**
	 * Text content (for 'text', 'result', 'error', 'warning' types)
	 */
	text?: string;

	/**
	 * Tool name being used (for 'tool_use' type)
	 */
	toolName?: string;

	/**
	 * Tool call identifier (for agents that provide stable tool call IDs)
	 */
	toolCallId?: string;

	/**
	 * Tool execution state (for 'tool_use' type)
	 * Format varies by agent, preserved for UI rendering
	 */
	toolState?: unknown;

	/**
	 * Id of the parent tool call that spawned the subagent producing this event.
	 * Set on every event a subagent emits (tool_use, text, thinking), and
	 * references the spawning tool_use id (claude-code's Task tool). Absent for
	 * main-transcript events. Only claude-code populates this today; other
	 * parsers leave it undefined.
	 */
	parentToolUseId?: string;

	/** Reported provider lineage when a child session has no parent tool-call ID. */
	sessionRelation?: {
		parentSessionId?: string;
		parentTurnId?: string;
		childSessionId?: string;
		subagentId?: string;
		attemptId?: string;
		/**
		 * True when the child session itself produced this event (its prose, tools
		 * or opaque updates) and the parent capture routed it. Child prose is never
		 * the parent's answer and child usage is never added to parent spend.
		 */
		nested?: boolean;
		/** The tracked child's state after this event; absent when lineage was not admitted. */
		child?: ParsedSubagentState;
	};

	/** Stable provider model-step identity; distinguishes equal per-step usage from replay. */
	usageEventId?: string;

	/** Token usage statistics. */
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens?: number;
		cacheCreationTokens?: number;
		contextWindow?: number;
		/**
		 * Authority marker for `contextWindow`: true only when the window value
		 * came from the provider's own payload, never from a config value or a
		 * static-table fallback the parser injected. Parsers routinely seed
		 * `contextWindow` with a fallback (see `usage-aggregator.ts` and
		 * `codex-output-parser.ts`), so the presence of a window says nothing
		 * about its provenance - only this flag does. Downstream,
		 * `StdoutHandler.buildUsageStats` forwards it into
		 * `UsageStats.contextWindowResolved`, which the renderer ranks above a
		 * stored `customContextWindow` (finding P1).
		 */
		contextWindowReported?: boolean;
		/**
		 * Model identifier the provider reported for this turn (e.g.
		 * `claude-opus-4-8`). Enables downstream resolution of the model's real
		 * context window from the provider catalog. Set by providers whose window
		 * is model-dependent (Oh My Pi); omitted otherwise.
		 */
		model?: string;
		costUsd?: number;
		/** Exact cost, completeness and report scope before legacy numeric defaults. */
		accounting?: UsageStats['accounting'];
		/**
		 * Reasoning/thinking tokens (separate from outputTokens)
		 * Some models like OpenAI o3/o4-mini report reasoning tokens separately.
		 * These are already included in outputTokens but tracked separately for UI display.
		 */
		reasoningTokens?: number;
		/**
		 * Absolute context-occupancy snapshot for the turn, when the provider can
		 * report one. Distinct from the fields above, which for some providers are
		 * per-turn token SPEND (claude-code sums every internal API call of a turn,
		 * so a tool-heavy turn can exceed the context window). Set by the
		 * claude-code parser from the LAST internal API call's `message.usage`,
		 * which is real occupancy because a single call's input is what was
		 * physically sent to the model. Copied straight onto `UsageStats.absoluteUsage`
		 * by StdoutHandler.buildUsageStats.
		 */
		absoluteUsage?: UsageStats['absoluteUsage'];
	};

	/**
	 * Tokens one internal API call spent that no earlier event of this turn
	 * reported, for a live tokens-per-second reading. Set by the claude-code
	 * parser on `assistant` messages, whose `message.usage` is the usage of ONE
	 * call and repeats on every row of that call, so this is the DELTA against
	 * what earlier rows of the same message already carried (zero for a repeat,
	 * which then leaves the field unset). Never a replacement for `usage`: the
	 * turn's usage event still reports the turn, and the Throughput Gauge
	 * subtracts these from it.
	 */
	callUsage?: CallUsage;

	/**
	 * Available slash commands (for 'init' type)
	 * Array of command strings (e.g., ['/help', '/compact', '/clear'])
	 */
	slashCommands?: string[];

	/**
	 * Is this a streaming/partial event?
	 * If true, more content may follow for this message
	 */
	isPartial?: boolean;

	/** Transport retry progress, rather than evidence of model activity. */
	isRetryNotice?: boolean;

	/** Codex answer role when its JSON format supplies a phase (or omits one). */
	responsePhase?: 'commentary' | 'final' | 'candidate';

	/**
	 * Is this reasoning/thinking content?
	 * If true, this is internal agent reasoning that should not be included
	 * in the final response text (streamedText). Used by agents like Copilot
	 * where reasoning and answer deltas share the same event type.
	 */
	isReasoning?: boolean;

	/**
	 * Reasoning that arrived alongside this event rather than as its own line.
	 * StdoutHandler emits it as a thinking chunk BEFORE handling the event, so
	 * it reads in order. Antigravity uses it: its stream carries thinking only as
	 * a token count, and the text is read from its conversation store when a
	 * model step first appears - on a line that is already a text delta or a
	 * usage tick.
	 */
	reasoningText?: string;

	/**
	 * Tool use blocks extracted from the message (for agents with mixed content)
	 * When a message contains both text and tool_use, text goes in 'text' field
	 * and tool_use blocks are here. Process-manager emits tool-execution for each.
	 */
	toolUseBlocks?: Array<{
		name: string;
		id?: string;
		input?: unknown;
	}>;

	/**
	 * Additional terminal-state tool results carried alongside a primary
	 * 'tool_use' event when one message bundles several parallel tool_result
	 * blocks (Claude Code returns parallel tool calls this way). The primary
	 * result stays in the top-level toolName/toolCallId/toolState fields; the
	 * remaining results live here so no parallel call is left stuck 'running'.
	 * Process-manager emits a tool-execution for each.
	 */
	toolResultBlocks?: Array<{
		toolName: string;
		toolCallId: string;
		toolState: unknown;
		parentToolUseId?: string;
	}>;

	/**
	 * Original event data for debugging
	 * Preserved unchanged from agent output
	 * Optional - primarily used for debugging and not read in production
	 */
	raw?: unknown;
}

/**
 * Agent Output Parser Interface
 *
 * Provides an abstraction for parsing agent output.
 * Each agent (Claude Code, OpenCode, etc.) implements this interface
 * to transform their output format into normalized ParsedEvent objects.
 */
export interface AgentOutputParser {
	/**
	 * The agent ID this parser handles
	 */
	readonly agentId: ToolType;

	/**
	 * Parse a single JSON line from agent output
	 *
	 * @param line - A single line of JSON output from the agent
	 * @returns ParsedEvent if the line is valid and should be processed, null otherwise
	 */
	parseJsonLine(line: string): ParsedEvent | null;

	/**
	 * Check if an event is a final result message
	 * Result messages indicate the agent has completed its response
	 *
	 * @param event - The parsed event to check
	 * @returns true if this is a final result event
	 */
	isResultMessage(event: ParsedEvent): boolean;

	/**
	 * Extract session ID from an event (if present)
	 * Session IDs are used for conversation continuity
	 *
	 * @param event - The parsed event
	 * @returns The session ID string or null if not present
	 */
	extractSessionId(event: ParsedEvent): string | null;

	/**
	 * Extract usage statistics from an event (if present)
	 * Usage stats include token counts, cost, etc.
	 *
	 * @param event - The parsed event
	 * @returns Usage stats or null if not present
	 */
	extractUsage(event: ParsedEvent): ParsedEvent['usage'] | null;

	/**
	 * Read one per-call timing mark off a raw stream event, for providers whose
	 * `AgentCapabilities.tokenSpeedMeasurement` is `'stream'` (and transcript
	 * providers running on an SSH host). The main process stamps each mark with
	 * its arrival time and turns them into timed calls with `StreamCallTimer`
	 * (`src/shared/tokenSpeed.ts`).
	 *
	 * Optional: a parser without it reports no token speed from the stream.
	 * Return `null` for every event that is not a call boundary. An `end` must
	 * carry THAT call's usage (never a running session total), with input
	 * counting every prompt token the call processed (fresh, cache writes and
	 * cache reads) and output including reasoning.
	 *
	 * @param raw - The raw JSON object as the provider emitted it
	 */
	extractCallTiming?(raw: unknown): CallTimingSignal | null;

	/**
	 * A nonfatal notice the user must see that rides on an event the parser
	 * otherwise turns into something else (e.g. Claude's assistant message that
	 * ended in a cyber-safeguard refusal: the event is still the assistant's
	 * text, and the refusal would be silent). The main process shows it on the
	 * same channel as a `warning` event. Runs before `parseJsonObject`.
	 *
	 * Optional. Return `null` for every event without a notice, and return a
	 * given notice once (a provider can repeat one message across events).
	 *
	 * @param raw - The raw JSON object as the provider emitted it
	 */
	extractNotice?(raw: unknown): string | null;

	/**
	 * What the model's refusals came to in a turn, returned once, on the event that
	 * ends the turn. Stateful: the host passes it every raw event exactly once,
	 * before `detectErrorFromParsed`, because a provider can also report a refused
	 * turn as a failed one. Check `recovered` before acting: a refusal the provider
	 * recovered from by itself is reported too, for the statistics.
	 *
	 * Optional. Implement it only from the provider's structured evidence.
	 *
	 * @param raw - The raw JSON object as the provider emitted it
	 */
	extractRefusal?(raw: unknown): TurnRefusal | null;

	/**
	 * The refusal of a turn whose process went away before it wrote its ending.
	 * Called once, after the last event.
	 */
	endRefusal?(): TurnRefusal | null;

	/**
	 * Extract slash commands from an event (if present)
	 * Slash commands are typically sent in init messages
	 *
	 * @param event - The parsed event
	 * @returns Array of slash command strings or null if not present
	 */
	extractSlashCommands(event: ParsedEvent): string[] | null;

	/**
	 * Parse a pre-parsed JSON object into a normalized event.
	 * Like parseJsonLine but accepts an already-parsed object to avoid redundant JSON.parse calls.
	 * StdoutHandler parses JSON once and passes the object to this method.
	 *
	 * @param parsed - A pre-parsed JSON object from agent output
	 * @returns ParsedEvent if the object is valid and should be processed, null otherwise
	 */
	parseJsonObject(parsed: unknown): ParsedEvent | null;

	/**
	 * Detect an error from a line of agent output
	 * Checks for error patterns in the output and returns structured error info
	 *
	 * @param line - A single line of output from the agent (may be JSON or plain text)
	 * @returns AgentError if an error was detected, null otherwise
	 */
	detectErrorFromLine(line: string): AgentError | null;

	/**
	 * Detect an error from a pre-parsed JSON object.
	 * Like detectErrorFromLine but accepts an already-parsed object to avoid redundant JSON.parse calls.
	 * StdoutHandler parses JSON once and passes the object to this method.
	 *
	 * @param parsed - A pre-parsed JSON object from agent output
	 * @returns AgentError if an error was detected, null otherwise
	 */
	detectErrorFromParsed(parsed: unknown): AgentError | null;

	/**
	 * Is this detected error a notice the CLI may still recover from inside the
	 * same turn? Optional: a parser without it treats every detected error as final.
	 *
	 * When true, StdoutHandler holds the error instead of emitting it. More model
	 * output from the same process drops it; the end of the turn (a result message,
	 * or process exit) emits it. Emitting it at once put the agent into the
	 * blocking error state while the turn kept running out of sight, and the next
	 * message then queued behind a process that was still busy.
	 *
	 * @param parsed - The pre-parsed JSON object detectErrorFromParsed flagged
	 * @returns true if the error must wait for the turn to show whether it recovered
	 */
	isProvisionalErrorNotice?(parsed: unknown): boolean;

	/**
	 * Tell a parser whose agent reports running SESSION totals which session this
	 * process resumes, and the session's tracker as it stood when the turn
	 * spawned, so the usage it emits is this turn's alone. Optional: only Claude
	 * Code reports that way (see src/shared/claudeCostTracker.ts).
	 *
	 * @param resumeSessionId - The provider session this process resumes
	 * @param baseline - The tracker at spawn: `null` for none, `undefined` for unknown
	 */
	primeResumedSession?(resumeSessionId: string, baseline: ClaudeCostState | null | undefined): void;

	/**
	 * Detect an error from process exit information
	 * Called when the agent process exits to determine if there was an error
	 *
	 * @param exitCode - The process exit code
	 * @param stderr - The stderr output (may be empty)
	 * @param stdout - The stdout output (may be empty)
	 * @returns AgentError if an error was detected, null otherwise
	 */
	detectErrorFromExit(exitCode: number, stderr: string, stdout: string): AgentError | null;
}

/**
 * Registry of output parser implementations
 * Maps agent IDs to their parser implementations
 */
const parserRegistry = new Map<ToolType, AgentOutputParser>();

/**
 * Register an output parser implementation
 * @param parser - The parser implementation to register
 */
export function registerOutputParser(parser: AgentOutputParser): void {
	parserRegistry.set(parser.agentId, parser);
}

/**
 * Get the output parser implementation for an agent
 * @param agentId - The agent ID (must be a valid ToolType)
 * @returns The parser implementation or null if not available or invalid agent ID
 */
export function getOutputParser(agentId: ToolType | string): AgentOutputParser | null {
	if (!isValidToolType(agentId)) {
		return null;
	}
	return parserRegistry.get(agentId) || null;
}

/**
 * Check if an agent has output parser support
 * @internal Primarily used for testing - consider using getOutputParser() !== null instead
 * @param agentId - The agent ID (must be a valid ToolType)
 * @returns True if the agent has a registered parser, false for invalid agent IDs
 */
export function hasOutputParser(agentId: ToolType | string): boolean {
	if (!isValidToolType(agentId)) {
		return false;
	}
	return parserRegistry.has(agentId);
}

/**
 * Get all registered parser implementations
 * @internal Primarily used for logging and testing - not intended for production use
 * @returns Array of all registered parser implementations
 */
export function getAllOutputParsers(): AgentOutputParser[] {
	return Array.from(parserRegistry.values());
}

/**
 * Clear the parser registry
 * @internal Exposed for testing only - do not use in production code
 */
export function clearParserRegistry(): void {
	parserRegistry.clear();
}
