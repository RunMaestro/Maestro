/**
 * Antigravity CLI Output Parser
 *
 * Parses the newline-delimited JSON emitted by `agy -p "..." --output-format stream-json`.
 *
 * Unlike the Claude-family agents, Antigravity discriminates on an `event` key and
 * nests the payload under a property of the same name:
 *
 * 1. Init event (once, at start). agy 1.5.16 also carries `conversation_id` at the
 *    top level, beside `init`:
 *    {"event":"init","conversation_id":"...","init":{"cwd":"...","tools":[...],"permission_mode":"...","model":"..."}}
 *
 * 2. Step update (many, during execution):
 *    {"event":"step_update","step_update":{"conversation_id":"...","step_index":0,"state":"ACTIVE",
 *      "step_type":"agent_response","text_delta":"...","tool_name":"...","tool_info":{...},"usage":{...}}}
 *
 * 3. Result (once, terminal) - same shape as the `--output-format json` envelope:
 *    {"event":"result","result":{"conversation_id":"...","status":"...","response":"...","error":"...",
 *      "duration_seconds":1.2,"num_turns":1,"usage":{...}}}
 *    `usage` here is the whole conversation's running total once a turn is resumed
 *    (`num_turns` > 1), so a turn's usage is the sum of its steps (`turnUsage`).
 *
 * Checked against captured agy 1.2.16 and 1.5.16 runs. The stream gives thinking only as a
 * token count and settles every tool step `DONE` with no exit code, so the
 * thinking summary and each command's exit status are read from agy's own
 * conversation store (read through `host.ts`; the desktop registers the reader in
 * src/main/parsers/antigravity-step-store.ts).
 * @see https://antigravity.google/docs/cli/headless
 */

import type { ToolType, AgentError } from '../../types';
import type { ParsedEvent } from './agent-output-parser';
import { BaseOutputParser, normalizeToolLifecycleStatus } from './base-output-parser';
import { cleanToolOutputText } from '../../toolOutput';
import {
	describeAntigravityUnknownModel,
	parseAntigravityUnknownModel,
} from '../../antigravityModels';
import { antigravityStepStore, type AntigravityStepStore } from '../host';

/** Token metrics reported on step_update and on the terminal result envelope. */
interface AntigravityUsage {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
}

/** The `result` payload, also used verbatim as the `--output-format json` envelope. */
interface AntigravityResult {
	conversation_id?: string;
	status?: string;
	response?: string;
	/** Present only on failure. */
	error?: string;
	duration_seconds?: number;
	num_turns?: number;
	usage?: AntigravityUsage;
	structured_output?: unknown;
}

interface AntigravityStepUpdate {
	conversation_id?: string;
	step_index?: number;
	/** 'ACTIVE' while the step runs, 'DONE' once it settles. */
	state?: string;
	/** e.g. 'user_input' | 'agent_response' | 'tool' | 'checkpoint'. */
	step_type?: string;
	tool_name?: string;
	text_delta?: string;
	duration_seconds?: number;
	usage?: AntigravityUsage;
	tool_info?: {
		name?: string;
		parameters?: unknown;
		output?: string;
		error?: { type?: string; message?: string };
	};
	subagent_info?: unknown;
}

interface AntigravityInit {
	cwd?: string;
	tools?: string[];
	permission_mode?: string;
	model?: string;
	agent?: string;
	json_schema?: unknown;
}

interface AntigravityStreamMessage {
	event: 'init' | 'step_update' | 'result';
	/**
	 * Not in the documented envelope, but read defensively: the docs only show
	 * conversation_id nested inside step_update/result, so a run that dies right
	 * after init would otherwise strand the conversation with no resumable id.
	 * If the CLI ever puts it at the top level, we pick it up for free.
	 */
	conversation_id?: string;
	init?: AntigravityInit;
	step_update?: AntigravityStepUpdate;
	result?: AntigravityResult;
}

const STREAM_EVENTS = ['init', 'step_update', 'result'];

/**
 * agy's stderr line for an expired `--print-timeout`:
 * `[agy] print timeout after 30m0s with turn in progress; returning partial output`.
 * Multiline because stderr arrives in chunks that can hold several lines.
 */
const PRINT_TIMEOUT_WARNING = /^\[agy\] print timeout after \S+ with turn in progress/m;

/** Field-by-field sum of per-step usage records. */
function sumAntigravityUsage(usages: AntigravityUsage[]): AntigravityUsage {
	const sum = (key: keyof AntigravityUsage) =>
		usages.reduce((total, usage) => total + (usage[key] || 0), 0);
	return {
		input_tokens: sum('input_tokens'),
		output_tokens: sum('output_tokens'),
		thinking_tokens: sum('thinking_tokens'),
		cache_read_tokens: sum('cache_read_tokens'),
		total_tokens: sum('total_tokens'),
	};
}

/** Narrow an unknown payload to an Antigravity stream-json envelope. */
function isAntigravityStreamMessage(data: unknown): data is AntigravityStreamMessage {
	if (typeof data !== 'object' || data === null) {
		return false;
	}
	const obj = data as Record<string, unknown>;
	return typeof obj.event === 'string' && STREAM_EVENTS.includes(obj.event);
}

/**
 * agy's status line, which opens every run_command result (all 5,203 in one
 * real store set, after a leading newline). Anchored, because a file that
 * merely contains this sentence must not read as a failed command. Two wordings:
 * "The command exited with code N." up to agy 1.5, and "Command exited with code
 * N." from 1.6, where a slow command has a "Duration: 20s" line above it.
 */
const COMMAND_STATUS =
	/^\s*(?:Duration: [^\n]*\n\s*)?((?:The command|Command) exited with code (-?\d+)\.)/;

/**
 * The status line at the top of a STREAMED result. Only agy 1.6 puts one there; before, the
 * stream held just what the command printed, so the older wording is the command's own text.
 */
const STREAMED_COMMAND_STATUS = /^\s*(?:Duration: [^\n]*\n\s*)?Command exited with code -?\d+\./;

/** The label between the status line and what the command printed. */
const COMMAND_OUTPUT_LABEL = /^\s*\n(Output|Stdout|Command output):\n/;

/** Exit code from a run_command result agy fed back to the model; other tools have none. */
export function commandExitCode(toolName: string | undefined, result: string): number | undefined {
	if (toolName !== 'run_command') return undefined;
	const match = COMMAND_STATUS.exec(result);
	return match ? Number(match[2]) : undefined;
}

/**
 * Badge text from a stored tool result: the diff an edit applied, else what a
 * command printed, else the result's first line ("Created file ...", "The
 * command exited with code 1."). The rest of a result is instructions to the
 * model ("Don't ask for permission"), not output.
 */
export function storedResultSummary(result: string): string {
	// CRLF separators would miss the LF-only patterns below and fall through to the status line.
	result = result.replace(/\r\n/g, '\n');
	// run_command: the status line, then "Output:\n<out>", "Stdout:\n<out>\nStderr:\n<err>", or
	// (agy 1.6) "Command output:\n<both streams>". Anchored to the status line so a file that
	// contains "Output:" is not mistaken for it.
	const status = COMMAND_STATUS.exec(result);
	if (status) {
		const rest = result.slice(status[0].length);
		const label = COMMAND_OUTPUT_LABEL.exec(rest);
		const printed = label ? rest.slice(label[0].length) : '';
		// Only the older wording has a Stderr section; in 1.6 that line is the command's own text.
		const streams =
			label?.[1] === 'Command output'
				? [printed]
				: (/^([\s\S]*?)(?:\nStderr:\n([\s\S]*))?$/.exec(printed)?.slice(1) ?? []);
		const body = streams.map((part) => part?.trim()).filter(Boolean);
		return cleanToolOutputText(body.length > 0 ? body.join('\n') : status[1]);
	}
	// An edit. Looked for only after the status line, because a command can print these markers.
	const diffs = [...result.matchAll(/\[diff_block_start\]\n?([\s\S]*?)\n?\[diff_block_end\]/g)].map(
		(match) => match[1].trimEnd()
	);
	if (diffs.length > 0) return cleanToolOutputText(diffs.join('\n'));
	return cleanToolOutputText(result.split('\n').find((line) => line.trim()) ?? '');
}

/**
 * How many conversations' last answers are kept. Cue shares one parser across its runs, so
 * the map has to be bounded; a conversation pushed out only falls back to the whole response.
 */
const MAX_TRACKED_ANSWERS = 32;

/**
 * Antigravity CLI Output Parser Implementation
 *
 * Transforms Antigravity's stream-json events into normalized ParsedEvents.
 */
export class AntigravityOutputParser extends BaseOutputParser {
	readonly agentId: ToolType = 'antigravity';

	protected override readonly exitAgentLabel = 'Antigravity CLI';
	protected override readonly fallbackLineAsPartial = true;
	protected override readonly fallbackUnrecognizedObjectToText = true;
	protected override readonly includeExitStderrPreview = true;

	/**
	 * The model step whose thinking was last looked up, per conversation. An
	 * answer step streams many lines, and the store is read once for it (twice
	 * when its first line found nothing, since DONE is the last chance). Only
	 * the current step is kept and a result drops the entry, so this stays one
	 * small record per live conversation.
	 */
	private readonly thinkingChecked = new Map<string, { step: number; final: boolean }>();

	/**
	 * The last model call's usage per conversation. agy reports usage per model
	 * step and again as the turn total on `result` (the sum of the steps), and
	 * every usage event Maestro sees is ADDED to the session totals, so emitting
	 * both counted each turn twice. Only the result now carries usage; this
	 * remembers the last step so the result can attach it as `absoluteUsage`, the
	 * real context occupancy (a sum across calls is not, and overran the window).
	 * One entry per conversation, overwritten by every model step.
	 */
	private readonly lastStepUsage = new Map<string, AntigravityUsage>();

	/**
	 * This turn's model-step usage per conversation, keyed by `step_index`.
	 * `result.usage` is the turn total only on a conversation's FIRST turn: on a
	 * resumed turn (`--conversation`, argv or stdin input) agy reports the running
	 * total of the whole conversation (verified agy 1.5.16: turn 3 reported the
	 * sum of turns 1-3, `num_turns: 3`). Each model step reports its own usage
	 * once, on DONE, and their sum is the turn's usage in both cases. Kept across
	 * a repeated parse of the same result line; a conversation's next step after
	 * its result starts a fresh turn.
	 */
	private readonly turnStepUsage = new Map<string, Map<number, AntigravityUsage>>();
	/** Conversations whose result was parsed; their next step starts a new turn. */
	private readonly settledTurns = new Set<string>();

	/**
	 * Tool steps still ACTIVE in this turn, per conversation, keyed by tool call id.
	 * A turn cut off mid-tool never settles them: on SIGINT or SIGTERM agy
	 * (verified 1.5.25) ends the running command, writes an interrupted ERROR
	 * result and exits, with no closing step for the tool. A failed result settles
	 * what is left here; otherwise a tab that keeps its tool rows (Thinking
	 * sticky) shows the badge running after a failed turn, and saves it that way.
	 * A Stop the user pressed removes the rows itself, so StdoutHandler sends
	 * these only with a turn's error. Kept across a repeated parse of the same
	 * result line, cleared with the turn's usage.
	 */
	private readonly openToolSteps = new Map<
		string,
		Map<string, { toolName: string; input?: unknown }>
	>();

	/**
	 * The text of the newest model step that wrote any, per conversation. agy ends
	 * a step with a status note each time it waits on a background task, and
	 * `result.response` is every one of those notes joined ahead of the answer
	 * (verified agy 1.6.7). Only the last step is the reply. One entry per
	 * conversation, overwritten by every step that writes text, oldest dropped
	 * past MAX_TRACKED_ANSWERS.
	 */
	private readonly lastAnswer = new Map<string, { step: number | undefined; text: string }>();

	constructor(private readonly stepStore: AntigravityStepStore = antigravityStepStore) {
		super();
	}

	parseJsonObject(parsed: unknown): ParsedEvent | null {
		if (!isAntigravityStreamMessage(parsed)) {
			return null;
		}

		switch (parsed.event) {
			case 'init':
				return this.parseInitEvent(parsed);
			case 'step_update':
				return this.parseStepUpdate(parsed.step_update, parsed);
			case 'result':
				return this.parseResult(parsed.result, parsed);
			default:
				return { type: 'system', raw: parsed };
		}
	}

	/**
	 * Init carries the run's configuration (cwd, model, tools, permission mode).
	 * The documented payload has no conversation_id - that first appears on
	 * step_update - but a top-level one is honored if the CLI provides it, so a run
	 * that dies immediately after init still yields a resumable id.
	 */
	private parseInitEvent(raw: AntigravityStreamMessage): ParsedEvent {
		return {
			type: 'init',
			sessionId: raw.conversation_id,
			reportedModel: raw.init?.model,
			raw: raw.init ?? {},
		};
	}

	private parseStepUpdate(
		step: AntigravityStepUpdate | undefined,
		raw: AntigravityStreamMessage
	): ParsedEvent | null {
		if (!step) {
			return null;
		}

		const sessionId = step.conversation_id;
		if (sessionId && this.settledTurns.delete(sessionId)) {
			this.turnStepUsage.delete(sessionId);
			this.openToolSteps.delete(sessionId);
		}
		if (step.usage && sessionId) {
			this.lastStepUsage.set(sessionId, step.usage);
			let steps = this.turnStepUsage.get(sessionId);
			if (!steps) this.turnStepUsage.set(sessionId, (steps = new Map()));
			// A step without an index still counts, once, under a key no index uses.
			steps.set(
				typeof step.step_index === 'number' ? step.step_index : -1 - steps.size,
				step.usage
			);
		}

		// Tool steps: surface the tool name and its lifecycle state so the UI can
		// render an in-progress / settled tool card.
		if (step.step_type === 'tool' || step.tool_name || step.tool_info) {
			const toolInfo = step.tool_info;
			const errorMessage = toolInfo?.error?.message || toolInfo?.error?.type;
			let status = normalizeToolLifecycleStatus(step.state, errorMessage);
			// agy settles a failed command as plain DONE; its exit code only exists
			// in the result text it stored for the model (read once, at the settle)
			// and, from agy 1.6, in the streamed output, which is all an SSH remote
			// has: its store is on the other machine.
			const stored =
				status !== 'running' && sessionId && typeof step.step_index === 'number'
					? this.stepStore.readToolResult(sessionId, step.step_index)
					: '';
			const calledTool = toolInfo?.name || step.tool_name;
			const streamed = typeof toolInfo?.output === 'string' ? toolInfo.output : '';
			const streamedExitCode = STREAMED_COMMAND_STATUS.test(streamed)
				? commandExitCode(calledTool, streamed)
				: undefined;
			const exitCode =
				status === 'running'
					? undefined
					: (commandExitCode(calledTool, stored) ?? streamedExitCode);
			if (exitCode !== undefined && exitCode !== 0) status = 'failed';
			const streamOutput =
				streamedExitCode === undefined
					? cleanToolOutputText(streamed)
					: storedResultSummary(streamed);
			// The stream's own output wins (run_command's text, view_file's "4 lines,
			// 20 bytes"); edits and silent failures fall back to what was stored.
			// A failing step's message goes in `output` rather than a field of its
			// own: `LogEntry.metadata.toolState` is {status,input,output}, so an
			// `error` key would round-trip through the merge and render nowhere.
			const output =
				status === 'running'
					? ''
					: streamOutput || errorMessage || (stored ? storedResultSummary(stored) : '');
			const toolName = calledTool || 'tool';
			// `step_index` is stable for the life of a step, but it is scoped to the
			// CONVERSATION and restarts at 0 in the next one. The renderer keys tool
			// entries `tool-${toolCallId}` across the whole tab and sticky tool logs
			// outlive an exit, so a bare index lets a fresh conversation's step 0
			// merge into the previous conversation's step 0 - one badge, two runs.
			// Qualifying with `conversation_id` makes the id unique where it is used.
			const toolCallId =
				typeof step.step_index === 'number'
					? sessionId
						? `${sessionId}:${step.step_index}`
						: String(step.step_index)
					: undefined;
			if (sessionId && toolCallId)
				this.trackToolStep(sessionId, toolCallId, status, toolName, toolInfo);
			return {
				type: 'tool_use',
				sessionId,
				toolName,
				toolCallId,
				toolState: {
					status,
					// The parameters and output were being dropped on the floor: the
					// badge is what shows the user WHICH command ran and what it
					// printed, and a badge with neither is a name and a spinner.
					...(toolInfo?.parameters !== undefined ? { input: toolInfo.parameters } : {}),
					...(output ? { output } : {}),
					...(exitCode !== undefined ? { exitCode } : {}),
				},
				raw,
			};
		}

		// A model step's thinking rides on whatever this line already is, so it
		// lands in the transcript before the step's own text.
		const reasoning =
			step.step_type === 'agent_response' ? this.readStepThinking(sessionId, step) : '';
		const withReasoning = reasoning ? { reasoningText: `${reasoning}\n\n` } : {};

		// Assistant prose arrives as deltas; emit each one as partial text so the
		// renderer appends rather than replaces.
		if (step.text_delta) {
			if (step.step_type === 'agent_response') this.trackAnswer(step, step.text_delta);
			return {
				type: 'text',
				sessionId,
				text: step.text_delta,
				isPartial: true,
				...withReasoning,
				raw,
			};
		}

		// Usage-only ticks and bookkeeping steps (user_input echo, checkpoint) are
		// not user-facing content. Usage is reported once, on the result.
		return { type: 'system', sessionId, ...withReasoning, raw };
	}

	/** Remember a tool step while it runs; forget it once it settles. */
	private trackToolStep(
		conversationId: string,
		toolCallId: string,
		status: 'running' | 'completed' | 'failed',
		toolName: string,
		toolInfo: AntigravityStepUpdate['tool_info']
	): void {
		let open = this.openToolSteps.get(conversationId);
		if (status !== 'running') {
			open?.delete(toolCallId);
			return;
		}
		if (!open) this.openToolSteps.set(conversationId, (open = new Map()));
		open.set(toolCallId, {
			toolName,
			...(toolInfo?.parameters !== undefined ? { input: toolInfo.parameters } : {}),
		});
	}

	/** The tool steps a failed turn left running, settled as failed with its error. */
	private settleOpenToolSteps(
		conversationId: string | undefined,
		errorText: string
	): ParsedEvent['toolResultBlocks'] {
		const open = conversationId ? this.openToolSteps.get(conversationId) : undefined;
		if (!open?.size) return undefined;
		return [...open].map(([toolCallId, tool]) => ({
			toolName: tool.toolName,
			toolCallId,
			toolState: {
				status: 'failed',
				...(tool.input !== undefined ? { input: tool.input } : {}),
				output: errorText,
			},
		}));
	}

	/**
	 * The stored thinking for a model step, the first time a line for that step
	 * is seen (and once more at DONE if the first look found nothing).
	 */
	private readStepThinking(
		conversationId: string | undefined,
		step: AntigravityStepUpdate
	): string {
		if (!conversationId || typeof step.step_index !== 'number') return '';
		const done = step.state === 'DONE';
		const checked = this.thinkingChecked.get(conversationId);
		if (checked?.step === step.step_index && (checked.final || !done)) return '';
		const thinking = this.stepStore.readThinking(conversationId, step.step_index);
		this.thinkingChecked.set(conversationId, {
			step: step.step_index,
			final: done || thinking.length > 0,
		});
		return thinking;
	}

	/**
	 * The terminal envelope. `error` is documented as present only on failure, so
	 * its presence - not the free-form `status` string - is what reclassifies the
	 * result as an error event.
	 */
	private parseResult(
		result: AntigravityResult | undefined,
		raw: AntigravityStreamMessage
	): ParsedEvent {
		if (result?.conversation_id) this.thinkingChecked.delete(result.conversation_id);
		const usage = this.turnUsage(result);
		const errorText = this.extractErrorText(result);
		if (errorText) {
			const toolResultBlocks = this.settleOpenToolSteps(result?.conversation_id, errorText);
			return {
				type: 'error',
				sessionId: result?.conversation_id,
				text: errorText,
				usage,
				...(toolResultBlocks ? { toolResultBlocks } : {}),
				raw,
			};
		}

		return {
			type: 'result',
			sessionId: result?.conversation_id,
			text: this.finalAnswer(result),
			usage,
			raw,
		};
	}

	/** Collect the newest model step's text; a later step replaces an earlier one. */
	private trackAnswer(step: AntigravityStepUpdate, delta: string): void {
		const conversationId = step.conversation_id;
		if (!conversationId) return;
		const current = this.lastAnswer.get(conversationId);
		if (current && current.step === step.step_index) {
			current.text += delta;
		} else if (delta.trim()) {
			// Delete first, so the map's order is oldest-written first.
			this.lastAnswer.delete(conversationId);
			if (this.lastAnswer.size >= MAX_TRACKED_ANSWERS) {
				const [oldest] = this.lastAnswer.keys();
				this.lastAnswer.delete(oldest);
			}
			this.lastAnswer.set(conversationId, { step: step.step_index, text: delta });
		}
	}

	/**
	 * The turn's reply: the last model step's text, without the status notes agy
	 * joined ahead of it. The whole `response` stands when it does not end with the
	 * tracked text (no deltas this turn, or a reshaped envelope), so nothing is lost.
	 * Read, never consumed: the same result line can be parsed more than once.
	 */
	private finalAnswer(result: AntigravityResult | undefined): string {
		const response = result?.response ?? '';
		const answer = result?.conversation_id
			? this.lastAnswer.get(result.conversation_id)?.text.trimEnd()
			: undefined;
		return answer && response.trimEnd().endsWith(answer) ? answer : response;
	}

	/**
	 * The turn's usage: the sum of this turn's model steps (see `turnStepUsage`),
	 * plus the last model call as occupancy. `result.usage` stands in only when
	 * no step reported usage and this is the conversation's first turn; on a
	 * resumed turn it is the whole conversation's total, so it is never used.
	 */
	private turnUsage(result: AntigravityResult | undefined): ParsedEvent['usage'] | undefined {
		const conversationId = result?.conversation_id;
		if (conversationId) this.settledTurns.add(conversationId);
		const steps = conversationId ? this.turnStepUsage.get(conversationId) : undefined;
		const resumed = (result?.num_turns ?? 1) > 1;
		const totals =
			steps && steps.size > 0
				? this.normalizeUsage(sumAntigravityUsage([...steps.values()]))
				: resumed
					? undefined
					: this.normalizeUsage(result?.usage);
		// Read, never consumed: StdoutHandler can parse the same result line twice
		// (once to settle a held error notice) and only the second parse is used.
		// With no step this turn, `last` would be an earlier turn's call; report nothing.
		if (!totals) return undefined;
		const last = steps?.size && conversationId ? this.lastStepUsage.get(conversationId) : undefined;
		if (!last) return totals;
		return {
			...totals,
			absoluteUsage: {
				inputTokens: last.input_tokens || 0,
				outputTokens: last.output_tokens || 0,
				cacheReadInputTokens: last.cache_read_tokens || 0,
				cacheCreationInputTokens: 0,
				reasoningTokens: last.thinking_tokens || 0,
			},
		};
	}

	/** Map Antigravity's snake_case token metrics onto Maestro's usage shape. */
	private normalizeUsage(usage: AntigravityUsage | undefined): ParsedEvent['usage'] | undefined {
		if (!usage) {
			return undefined;
		}
		return {
			inputTokens: usage.input_tokens || 0,
			outputTokens: usage.output_tokens || 0,
			cacheReadTokens: usage.cache_read_tokens || 0,
			reasoningTokens: usage.thinking_tokens || 0,
			// No contextWindow is reported; leaving it unset lets the configured
			// window (agentConstants / configOptions) drive the context meter.
		};
	}

	/** Non-empty failure text from a result envelope, or null when it succeeded. */
	private extractErrorText(result: AntigravityResult | undefined): string | null {
		const error = result?.error;
		return typeof error === 'string' && error.trim() ? error : null;
	}

	override extractSessionId(event: ParsedEvent): string | null {
		if (event.sessionId) {
			return event.sessionId;
		}
		const raw = event.raw as AntigravityStreamMessage | undefined;
		return (
			raw?.conversation_id ||
			raw?.step_update?.conversation_id ||
			raw?.result?.conversation_id ||
			null
		);
	}

	override detectErrorFromLine(line: string): AgentError | null {
		if (!line.trim()) {
			return null;
		}

		// agy's own stderr warning when `--print-timeout` expires mid-turn. Since
		// agy 1.2.x the run then returns the PARTIAL answer and exits 0, so neither
		// the result event nor the exit code says the turn was cut off, and the
		// bank's `print timeout` pattern - reachable only through a non-zero exit -
		// never fired: a truncated answer read as a finished one. Anchored to agy's
		// prefix so text that merely mentions the flag is never classified. Typed
		// `unknown`, not `network_error`, because resending the same prompt under
		// the same timeout repeats the partial work and is cut off again.
		if (PRINT_TIMEOUT_WARNING.test(line)) {
			return this.printTimeoutError({ errorLine: line });
		}

		return super.detectErrorFromLine(line);
	}

	/** agy's --print-timeout expired mid-turn; see detectErrorFromLine. */
	private printTimeoutError(raw: AgentError['raw']): AgentError {
		return this.buildAgentError(
			'unknown',
			'The headless run hit its timeout and returned a partial answer. Raise the "Headless Timeout" option in the agent settings.',
			true,
			{ raw }
		);
	}

	detectErrorFromParsed(parsed: unknown): AgentError | null {
		if (!isAntigravityStreamMessage(parsed) || parsed.event !== 'result') {
			return null;
		}

		const errorText = this.extractErrorText(parsed.result);
		if (!errorText) {
			return null;
		}

		// Keep the conversation association on the failure. A recoverable error
		// that loses its id cannot be retried with `--conversation`, so the retry
		// would silently start a fresh conversation instead of resuming this one.
		// The ExitHandler flush overwrites this with the Maestro session id, but
		// mid-stream callers see the provider's id.
		const options = { sessionId: parsed.result?.conversation_id, parsedJson: parsed };
		return this.unknownModelError(errorText, options) ?? this.classifyErrorText(errorText, options);
	}

	/**
	 * agy refused the model. Typed `unknown`, as before: `agent_crashed` would offer a
	 * restart, and the same launch is refused again.
	 */
	private unknownModelError(
		text: string,
		options: Parameters<BaseOutputParser['buildAgentError']>[3]
	): AgentError | null {
		const model = parseAntigravityUnknownModel(text);
		if (!model) return null;
		return this.buildAgentError(
			'unknown',
			describeAntigravityUnknownModel(model, text),
			true,
			options
		);
	}

	override detectErrorFromExit(
		exitCode: number,
		stderr: string,
		stdout: string
	): AgentError | null {
		if (exitCode === 0) {
			// The stderr handler checks each chunk as it arrives, so a warning split
			// across two chunks matches neither. The exit sees all of stderr, and
			// only runs when nothing was raised mid-stream, so this cannot double up.
			return PRINT_TIMEOUT_WARNING.test(stderr)
				? this.printTimeoutError({ exitCode, stderr })
				: null;
		}

		return (
			this.unknownModelError(stderr, { raw: { exitCode, stderr, stdout } }) ??
			super.detectErrorFromExit(exitCode, stderr, stdout)
		);
	}
}
