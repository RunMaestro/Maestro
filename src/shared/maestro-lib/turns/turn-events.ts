/**
 * A provider's parsed events, as the turn events a client reads (`TurnEvent`, CH-2 to CH-5).
 *
 * The desktop's bridge sends `process:*` frames and `parseProcessFrame` folds them into turn events
 * on the client; here there is no desktop, so the runtime reads the parser's own events and states
 * the same vocabulary. The two must agree on what a client sees, so the tool status words and the
 * text rule below are the bridge's:
 *
 * - **Answer text is emitted once.** A provider that streams the answer in partial events (Claude
 *   Code sends each assistant message that way) is read from those, and its terminal `result` text
 *   is the same words again, so it is dropped. A provider that sends only a `result` (no partials)
 *   is read from the result. This is `TurnCapture`'s fallback order, applied as the events go by.
 * - **Reasoning is `thinking`, never answer text.** A partial event marked `isReasoning` is thought.
 *   Which partials are a thinking chunk is `partialTextRoute()`, the rule the desktop's
 *   `StdoutHandler` reads too, so a sticky tab keeps the same `thinking` entries in every mode. A
 *   partial that is a thinking chunk and answer text both (Claude) is said as thinking only, and
 *   the answer is read from the `result`, as the desktop draws it.
 * - **Usage is passed on as the provider reported it.** A client must not sum these (see `TurnEvent`).
 *
 * Stateful by design: one mapper per turn, because "has answer text been seen" is a fact about the
 * turn. It holds no process state and decides nothing about how the turn ended.
 */

import type { AgentError } from '../../types';
import { canonicalJson } from '../../canonicalJson';
import type { TurnEvent, TurnToolCall } from '../client/types';
import type { AgentOutputParser, ParsedEvent } from '../parsers/agent-output-parser';
import { parsedUsageToStats } from '../streaming/usage-totals';

/** Name of the transcript entry that stands for one reported child session. */
export const SUBAGENT_TOOL_NAME = 'Subagent';

/**
 * The tool-call id of the transcript entry standing for child session `childSessionId`.
 * A display key in its own namespace, never a provider tool-call id: a provider that
 * reports a child by session lineage alone (Grok ACP) gives no spawning call to nest under.
 */
export function subagentToolCallId(childSessionId: string): string {
	return `subagent:${canonicalJson([childSessionId])}`;
}

/** One reported child, as the tool entry the desktop and runtime transcripts already render. */
export interface SubagentToolCall {
	toolName: string;
	toolCallId: string;
	/** The entry of the child that spawned this one; absent for a child of the turn itself. */
	parentToolUseId?: string;
	state: {
		status: 'running' | 'completed' | 'failed';
		input: Record<string, unknown>;
		output?: string;
		/** The reported outcome, which `status` only summarizes (`unknown` is never success). */
		outcome: 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown';
		lifecycle: string;
		/** Details the provider did not report, so no consumer guesses them. */
		unavailable: string[];
	};
}

/** The admitted child lineage of an event, or undefined when it carries none. */
function admittedChild(event: ParsedEvent) {
	const relation = event.sessionRelation;
	return relation?.child && relation.childSessionId
		? { relation, child: relation.child, childSessionId: relation.childSessionId }
		: undefined;
}

/**
 * The display parent of an event's transcript entry: the provider's own spawning call when it
 * names one, else the entry of the admitted child that did the work (a nested tool), else the
 * entry of the child that spawned this child (a grandchild's lifecycle). Undefined for the
 * turn's own work and for lineage the capture did not admit, so nothing attaches to a guess.
 */
export function subagentDisplayParentOf(event: ParsedEvent): string | undefined {
	if (event.parentToolUseId) return event.parentToolUseId;
	const admitted = admittedChild(event);
	if (!admitted) return undefined;
	if (admitted.relation.nested) return subagentToolCallId(admitted.childSessionId);
	const parent = admitted.relation.parentSessionId;
	return parent && event.sessionId && parent !== event.sessionId
		? subagentToolCallId(parent)
		: undefined;
}

/**
 * A child lifecycle report (spawned, progress, finished, closed with the parent) as the tool
 * entry for that child. Nested work of the child is not an entry of its own here: its tools
 * keep their own ids and name this entry as display parent (`subagentDisplayParentOf`).
 * Persona, role and capability mode are recorded as behavior the provider applied, never as a
 * permission boundary; they sit under `behavior` and no status is derived from them.
 */
export function subagentToolCallOf(event: ParsedEvent): SubagentToolCall | undefined {
	const admitted = admittedChild(event);
	if (!admitted || admitted.relation.nested) return undefined;
	const { child, childSessionId } = admitted;
	const behavior = Object.fromEntries(
		(
			[
				['persona', child.persona],
				['role', child.role],
				['capabilityMode', child.capabilityMode],
			] as const
		).filter(([, value]) => value !== undefined)
	);
	const input: Record<string, unknown> = {
		...(child.description ? { description: child.description } : {}),
		...(child.agentType ? { agentType: child.agentType } : {}),
		...(child.model ? { model: child.model } : {}),
		...(child.contextSource ? { contextSource: child.contextSource } : {}),
		...(child.resumedFrom ? { resumedFrom: child.resumedFrom } : {}),
		...(child.progress?.turnCount !== undefined ? { turns: child.progress.turnCount } : {}),
		...(child.progress?.toolCallCount !== undefined
			? { toolCalls: child.progress.toolCallCount }
			: {}),
		...(Object.keys(behavior).length ? { behavior } : {}),
		childSessionId,
	};
	const status =
		child.status === 'running' ? 'running' : child.status === 'completed' ? 'completed' : 'failed';
	let output: string | undefined;
	if (child.status === 'completed') output = child.output;
	else if (child.status === 'failed') output = child.error ?? child.output ?? 'Subagent failed.';
	else if (child.status === 'cancelled')
		output = child.error ? `Subagent cancelled: ${child.error}` : 'Subagent cancelled.';
	else if (child.status === 'unknown')
		output =
			child.lifecycle === 'closed-with-parent'
				? 'Subagent closed with the parent turn; its outcome was not reported.'
				: `Subagent finished with an unrecognized status${
						child.providerStatus ? ` (${child.providerStatus})` : ''
					}.`;
	const parentToolUseId = subagentDisplayParentOf(event);
	return {
		toolName: SUBAGENT_TOOL_NAME,
		toolCallId: subagentToolCallId(childSessionId),
		...(parentToolUseId ? { parentToolUseId } : {}),
		state: {
			status,
			input,
			...(output !== undefined ? { output } : {}),
			outcome: child.status,
			lifecycle: child.lifecycle,
			unavailable: [...child.unavailable],
		},
	};
}

/** A turn event before the time is stamped on it. */
export type UnstampedTurnEvent = TurnEvent extends infer E
	? E extends { at: number }
		? Omit<E, 'at'>
		: never
	: never;

export interface TurnEventMapperOptions {
	/** The provider, for the error a stream event names. */
	agentId: string;
	/** The provider's parser: classifies an in-band error into a typed `AgentError`. */
	parser?: Pick<AgentOutputParser, 'detectErrorFromParsed'>;
	/** The provider session id the turn resumed, so a `session` event only reports a change. */
	resumedSessionId?: string;
	/** Clock for an error built here. */
	now?: () => number;
	/**
	 * Unique to this turn, for a caller that keeps the turn's tool rows: call ids a provider counts
	 * from the start of each run are said under it (`turnScopedCallId()`).
	 */
	toolCallScope?: string;
}

/** A call id that is only a counter: Codex's `item_0`, which starts again in every run. */
const COUNTER_CALL_ID = /^(?:[a-z]+[_-])?\d{1,6}$/i;

/**
 * A provider's call id as one turn says it. A counter repeats in the next turn, and a tool row is
 * kept in the tab as `tool-<call id>`, so two turns would share a row id: a merge would hide the
 * later row, and a delete would remove both. Any other id is unique already and stays as it is, so
 * a call can still name a parent from an earlier turn.
 */
function turnScopedCallId(id: string, scope: string): string {
	return COUNTER_CALL_ID.test(id) ? `${scope}:${id}` : id;
}

/** A tool event with its own and its parent's call id scoped alike, so subagent rows still nest. */
function withToolCallScope(event: UnstampedTurnEvent, scope: string): UnstampedTurnEvent {
	if (event.kind !== 'tool') return event;
	const { id, parentId } = event.tool;
	return {
		...event,
		tool: {
			...event.tool,
			...(id ? { id: turnScopedCallId(id, scope) } : {}),
			...(parentId ? { parentId: turnScopedCallId(parentId, scope) } : {}),
		},
	};
}

export interface TurnEventMapper {
	/** The turn events one parsed event amounts to, in order. Often none. */
	map(event: ParsedEvent): UnstampedTurnEvent[];
	/** The provider session id announced so far, if any. */
	sessionId(): string | undefined;
}

/** `failed` is the error spelling some providers use; a missing status is a call still running. */
export function toolCallStatus(state: unknown): TurnToolCall['status'] {
	const status =
		typeof state === 'object' && state !== null ? (state as Record<string, unknown>).status : null;
	if (status === 'completed') return 'completed';
	if (status === 'error' || status === 'failed') return 'error';
	return 'running';
}

/**
 * A tool call in the desktop's own `process:tool-execution` state shape (`{ status, input }`).
 * A provider's own state already has it; a call announced in an assistant message carries only its
 * raw arguments, which go under `input` so the call's line still names its file or command.
 */
export function toolStateOf(tool: TurnToolCall): Record<string, unknown> {
	const detail = tool.detail;
	if (
		typeof detail === 'object' &&
		detail !== null &&
		!Array.isArray(detail) &&
		('status' in detail || 'input' in detail)
	) {
		return detail as Record<string, unknown>;
	}
	return { status: tool.status, ...(detail !== undefined ? { input: detail } : {}) };
}

function toolCall(
	name: string,
	id: string | undefined,
	state: unknown,
	parentId: string | undefined,
	status?: TurnToolCall['status']
): UnstampedTurnEvent {
	const tool: TurnToolCall = {
		name,
		status: status ?? toolCallStatus(state),
		...(id ? { id } : {}),
		...(state !== undefined ? { detail: state } : {}),
		...(parentId ? { parentId } : {}),
	};
	return { kind: 'tool', tool };
}

/**
 * Providers that stream the final answer as partial `text` WITHOUT `isReasoning`: only a delta
 * tagged `isReasoning` is a thinking chunk. Sending their answer to the thinking display makes a
 * turn look finished while tools still run (Grok emits no tool events on the stream), and a sticky
 * tab printed every Antigravity answer twice. Antigravity's real thinking rides in as
 * `reasoningText` instead.
 */
const REASONING_TAGGED_PROVIDERS: ReadonlySet<string> = new Set([
	'grok',
	'codex',
	'opencode',
	'kilo',
	'omp',
	'antigravity',
	'acp',
]);

/** What one partial `text` event is: a thinking chunk, answer text, or both. */
export interface PartialTextRoute {
	thinking: boolean;
	answer: boolean;
}

/**
 * The one rule for a partial `text` event, read by the desktop's `StdoutHandler` (a local and an
 * SSH turn) and by `createTurnEventMapper()` (a Federation host's turn).
 *
 * - Copilot: never a thinking chunk (its deltas accumulate and flush once at exit).
 * - The `REASONING_TAGGED_PROVIDERS`: a thinking chunk only when tagged `isReasoning`, or when it
 *   is Codex narration labeled `commentary` (see `isLabeledCommentary()`).
 * - Claude Code, Factory Droid and the rest: EVERY partial is a thinking chunk. Claude's assistant
 *   text arrives as partials with `isReasoning` unset, and that live preview is what drives the
 *   thinking display during a turn; a sticky tab keeps it after the turn.
 *
 * Reasoning is never answer text.
 */
export function partialTextRoute(
	provider: string,
	isReasoning: boolean | undefined,
	responsePhase?: ParsedEvent['responsePhase']
): PartialTextRoute {
	return {
		thinking:
			provider !== 'copilot-cli' &&
			(!REASONING_TAGGED_PROVIDERS.has(provider) ||
				!!isReasoning ||
				isLabeledCommentary(provider, responsePhase)),
		answer: !isReasoning,
	};
}

/**
 * Codex's progress narration ("I'll check X", "the cause is confirmed"), which Codex itself
 * labels `phase: "commentary"` on the app-server transport. It is a thinking chunk as well as
 * answer text, the same as a Claude preview: it streams to the thinking display, the turn's
 * `final_answer` replaces it, and a turn cut before that answer keeps it as the reply. Without
 * this the app-server default left every commentary message unseen on a normal turn. `codex
 * exec --json` sends no phase, so its unlabeled messages are answer candidates and stay as they
 * were.
 */
function isLabeledCommentary(
	provider: string,
	responsePhase: ParsedEvent['responsePhase'] | undefined
): boolean {
	return provider === 'codex' && responsePhase === 'commentary';
}

export function createTurnEventMapper(options: TurnEventMapperOptions): TurnEventMapper {
	const now = options.now ?? Date.now;
	let answerTextSeen = false;
	let announced: string | undefined;

	const errorFor = (event: ParsedEvent): AgentError => {
		const classified = options.parser?.detectErrorFromParsed(event.raw ?? event) ?? undefined;
		if (classified) return classified;
		return {
			type: 'unknown',
			message: event.text?.trim() || 'The agent reported an error.',
			recoverable: false,
			agentId: options.agentId,
			timestamp: now(),
		};
	};

	return {
		sessionId: () => announced,
		map(event) {
			const out: UnstampedTurnEvent[] = [];

			if (event.sessionId && event.sessionId !== announced) {
				const first = announced === undefined;
				announced = event.sessionId;
				// A resumed turn re-announcing the id it resumed is not news.
				if (!first || event.sessionId !== options.resumedSessionId) {
					out.push({ kind: 'session', providerSessionId: event.sessionId });
				}
			}

			const parentId = subagentDisplayParentOf(event);

			// Reasoning that rode in on another event (Antigravity reads a model step's thinking from
			// its conversation store), ahead of the step's own text, as the desktop emits it.
			if (event.reasoningText) out.push({ kind: 'thinking', text: event.reasoningText });

			switch (event.type) {
				case 'text': {
					if (event.isPartial) {
						if (event.text) {
							const route = partialTextRoute(
								options.agentId,
								event.isReasoning,
								event.responsePhase
							);
							if (route.thinking) {
								// A partial that is a thinking chunk is said once, as thinking, even when it is
								// also answer text (Claude's assistant messages): the desktop streams it to the
								// thinking display and draws the answer from the `result`, which this mapper then
								// says, so a client never gets the same words twice.
								out.push({
									kind: 'thinking',
									text: event.text,
									// Also answer text: a client draws it as the reply if the turn is cut (R58).
									...(route.answer ? { answer: true } : {}),
								});
							} else if (route.answer) {
								answerTextSeen = true;
								out.push({ kind: 'text', text: event.text });
							}
						}
					} else if (event.text && !answerTextSeen) {
						// A text event that is not partial and arrives before any answer text is the
						// whole answer from a provider that does not stream; one after streaming is a repeat.
						answerTextSeen = true;
						out.push({ kind: 'text', text: event.text });
					}
					for (const block of event.toolUseBlocks ?? []) {
						out.push(toolCall(block.name, block.id, block.input, parentId, 'running'));
					}
					break;
				}
				case 'tool_use': {
					if (event.toolName) {
						out.push(toolCall(event.toolName, event.toolCallId, event.toolState, parentId));
					}
					for (const block of event.toolResultBlocks ?? []) {
						out.push(
							toolCall(
								block.toolName,
								block.toolCallId,
								block.toolState,
								block.parentToolUseId ?? parentId
							)
						);
					}
					break;
				}
				case 'result': {
					if (event.text && !answerTextSeen) {
						answerTextSeen = true;
						out.push({ kind: 'text', text: event.text });
					}
					break;
				}
				case 'error':
					// A failed result can settle the tools its turn left running (Antigravity's do):
					// said ahead of the error, as the desktop's StdoutHandler does, so a hosted or CLI
					// tab never keeps a running badge for a turn that already failed.
					for (const block of event.toolResultBlocks ?? []) {
						out.push(
							toolCall(
								block.toolName,
								block.toolCallId,
								block.toolState,
								block.parentToolUseId ?? parentId
							)
						);
					}
					out.push({ kind: 'error', error: errorFor(event) });
					break;
				case 'system': {
					// A child's lifecycle is its tool entry; the child's own prose stays out of the
					// answer and out of the transcript (it is never the parent's reply).
					const subagent = subagentToolCallOf(event);
					if (subagent) {
						out.push(
							toolCall(
								subagent.toolName,
								subagent.toolCallId,
								subagent.state,
								subagent.parentToolUseId
							)
						);
					}
					break;
				}
				default:
					break;
			}

			if (event.usage) out.push({ kind: 'usage', usage: parsedUsageToStats(event.usage) });
			const scope = options.toolCallScope;
			return scope ? out.map((said) => withToolCallScope(said, scope)) : out;
		},
	};
}
