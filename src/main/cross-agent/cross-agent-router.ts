/**
 * @file cross-agent-router.ts
 * @description Main-process dispatch for cross-agent `@mention` requests
 * (Phase 03).
 *
 * When the user sends `@target ...` from a source agent, the renderer forwards
 * the (Phase-02-windowed) source transcript plus the user's prompt here. We
 * serialize that into a single consultation prompt, spawn an ephemeral batch
 * process for the target agent, buffer its stream-json output, and - once it
 * exits - parse the output to text and stream it back through `onChunk`.
 *
 * Design notes (why it looks like Group Chat):
 * - Spawning + SSH + maestro-p handling is delegated to
 *   {@link spawnGroupChatAgent}, the codebase's one consolidated agent-spawn
 *   helper. We deliberately DO NOT duplicate that SSH/token-mode logic.
 * - Output parsing reuses {@link extractTextFromStreamJson}, the same helper
 *   Group Chat's exit listener uses.
 * - We spawn a FRESH ephemeral PROCESS (process id `cross-agent-<requestId>`)
 *   rather than injecting into the target agent's live/main tab. That keeps the
 *   consultation off the user's own conversation with the target and lets
 *   `@` requests from different source tabs run concurrently. Requests that share
 *   a consult tab share one provider conversation, so those run one at a time.
 * - Continuity WITHOUT pollution: the answer is persisted to a dedicated consult
 *   tab on the target (one per source-tab -> target pairing, owned by the
 *   renderer). When that pairing has been consulted before, the renderer forwards
 *   the target's captured provider session id as `resumeAgentSessionId`, so the
 *   consult resumes (the target remembers prior consults from that source tab)
 *   while the forwarded transcript still supplies the source's latest context.
 *   We capture the target's provider session id off its output stream (the
 *   `session-id` event) and hand it back on the terminal chunk. When the provider
 *   no longer has that session (its transcript was pruned), the consult runs once
 *   more on a fresh one, whose id then replaces the dead one.
 * - Non-blocking by contract: `startCrossAgentRequest` returns once the spawn is
 *   initiated; the response arrives later via `onChunk`.
 */

import type { ProcessManager } from '../process-manager';
import type { AgentDetector } from '../agents';
import type { SshRemoteSettingsStore } from '../utils/ssh-remote-resolver';
import type { AgentError, AgentSshRemoteConfig, ToolType } from '../../shared/types';
import type {
	CrossAgentRequest,
	CrossAgentResponseChunk,
	CrossAgentTranscriptEntry,
} from '../../shared/crossAgentTypes';
import { CROSS_AGENT_SESSION_PREFIX } from '../../shared/crossAgentTypes';
import { spawnGroupChatAgent } from '../group-chat/spawnGroupChatAgent';
import { extractTextFromStreamJson } from '../group-chat/output-parser';
import { withEffortSupport } from '../agents/opencode-effort';
import { buildAgentArgs, applyAgentConfigOverrides, inheritedSpawnEnv } from '../utils/agent-args';
import { getClaudeTokenMode } from '../../shared/claudeTokenMode';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { createIdleWatchdog, type IdleWatchdog } from '../utils/idle-watchdog';
import { AGENT_LIVENESS_EVENTS } from '../utils/agent-liveness';
import { MAESTRO_P_WORKSPACE_UNTRUSTED_EXIT_CODE } from '../agents/claudeSpawnCore';

const LOG_CONTEXT = '[CrossAgentRouter]';

/**
 * Session-id prefix for the ephemeral processes cross-agent dispatch spawns.
 * Re-exported from `shared/crossAgentTypes` so the renderer's Process Monitor
 * can recognize a consult without importing from `src/main`.
 */
export { CROSS_AGENT_SESSION_PREFIX };

/**
 * How long a consulted agent may go SILENT before we give up on it. Reset on
 * every LIVENESS signal (see `LIVENESS_EVENTS`), so an agent that keeps working
 * - long tool runs, a subagent fan-out, extended thinking - is never killed
 * mid-answer. Guards against a hung target leaking the listeners we attach to
 * the shared ProcessManager.
 *
 * This was previously a single wall-clock budget armed at spawn, which killed
 * healthy consults that simply took longer than the budget to finish - the
 * failure mode that motivated the split.
 */
const CROSS_AGENT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The ProcessManager events that prove a consulted agent is still working.
 * Shared with Group Chat's supervision - see `AGENT_LIVENESS_EVENTS` for why
 * `data` alone is not enough.
 */
const LIVENESS_EVENTS = AGENT_LIVENESS_EVENTS;

/**
 * Absolute ceiling on a single consult, regardless of how chatty it is. A target
 * stuck in a tool loop can emit output forever and never satisfy the idle timer,
 * so the idle budget alone cannot bound the run.
 */
const CROSS_AGENT_MAX_DURATION_MS = 30 * 60 * 1000;

/**
 * A consult that has been started and has not yet emitted its terminal chunk.
 *
 * Stop is an AGENT-level action, and a `@mention` fans the agent's turn out
 * across several processes: its own tab plus one ephemeral `cross-agent-*`
 * process per consulted target. Interrupting only the tab leaves those consults
 * running, streaming an answer into a conversation the user already stopped, so
 * the registry below is what gives Stop a handle on them.
 *
 * Keyed by `requestId`, but cancellation is addressed by SOURCE agent: the
 * renderer's in-flight map is only populated once `crossAgent.send` resolves, so
 * a Stop pressed in that window would miss a request the main process is already
 * spawning. Main holds the authoritative list, so it answers "what did this
 * agent fan out?" without that race.
 */
interface ActiveConsult {
	/** The agent the mention was typed in - what Stop is addressed to. */
	sourceSessionId: string;
	/** Terminate this consult and emit its terminal chunk. Idempotent. */
	cancel: () => void;
}

const activeConsults = new Map<string, ActiveConsult>();

/**
 * Stop every consult the given source agent still has in flight.
 *
 * Each cancelled consult settles exactly like a timeout does - the process is
 * killed and whatever the target already said is flushed as the terminal chunk -
 * except that it is stamped `canceled` rather than `error`, so the source
 * agent's bubble reports that the user stopped it instead of blaming the target
 * for failing to answer.
 *
 * @returns How many consults were cancelled.
 */
export function cancelCrossAgentRequestsForSource(sourceSessionId: string): number {
	// Snapshot first: `cancel()` deletes from the map it is iterating.
	const doomed = [...activeConsults.values()].filter((c) => c.sourceSessionId === sourceSessionId);
	for (const consult of doomed) consult.cancel();
	return doomed.length;
}

/**
 * The subset of a target agent's stored session config the router needs to
 * spawn a consultation. Resolved by the caller from the main-process session
 * store (see the `cross-agent` IPC handler).
 */
export interface CrossAgentTargetSession {
	id: string;
	name: string;
	toolType: ToolType;
	cwd: string;
	/**
	 * Per-agent binary override. Honored ahead of detection, exactly like the
	 * tab spawn and the Group Chat moderator: a consult that ignores it runs a
	 * DIFFERENT binary than the tab does (detection probes known install dirs
	 * before PATH, so a stale nvm stub wins over the codex the user picked).
	 */
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	/** Per-session reasoning/effort override (threaded through like model/args). */
	customEffort?: string;
	/** Codex Cyber access program (Daybreak); unset is Off. */
	cyberAccessProgram?: string;
	/** Per-session context-window override (folded into agentConfigValues.contextWindow). */
	customContextWindow?: number;
	/** Claude token-source opt-in (Claude Code targets only). */
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	sshRemoteConfig?: AgentSshRemoteConfig | null;
}

export interface StartCrossAgentRequestOptions {
	/** Concrete process manager (needed for both spawn and the data/exit events). */
	processManager: ProcessManager;
	/** Resolves an agent id to its executable config. */
	agentDetector: AgentDetector;
	/** SSH settings store; required only when the target opted into SSH. */
	sshStore: SshRemoteSettingsStore | null;
	/** Resolve the target agent's stored config from its session id. */
	getTargetSession: (sessionId: string) => CrossAgentTargetSession | null;
	/** Per-agent custom env vars (mirrors group chat's getCustomEnvVarsCallback). */
	getCustomEnvVars?: (toolType: string) => Record<string, string> | undefined;
	/** Per-agent config values (context window, model, effort, ...). */
	getAgentConfig?: (toolType: string) => Record<string, unknown> | undefined;
	/**
	 * When true, the user opted into read/write cross-agent mentions
	 * (`crossAgentMentionsWritable`), so the consult spawns with write access.
	 * Defaults to false: consults are read-only.
	 */
	writable?: boolean;
	/** Called with each response chunk; `done: true` marks completion/failure. */
	onChunk: (chunk: CrossAgentResponseChunk) => void;
}

/** Header prepended to a consult that forwards the source agent's transcript. */
const CONSULT_HEADER =
	'You are being consulted by another agent in Maestro. Below is the conversation transcript so far, followed by a question.';

/**
 * Header for a consult with no transcript behind it - `maestro-cli ask`, whose
 * whole point is a FRESH context: the calling agent writes a self-contained
 * question rather than relaying a conversation. Announcing a transcript that
 * isn't there sends the target hunting for context it will never find.
 */
const CONSULT_HEADER_NO_TRANSCRIPT =
	'You are being consulted by another agent in Maestro. There is no prior conversation to read - the question below is self-contained.';

/**
 * Access grant appended to the header when the source agent forwards its working
 * directory. The consult runs in the TARGET agent's own cwd, so this is the only
 * pointer it has to the user's project.
 *
 * Consults only; a hand-off uses `handoffGrant`. Two modes, gated by the
 * `crossAgentMentionsWritable` setting (default off).
 * The user-facing names for them are CONSULT and DELEGATION, so the grant text
 * uses those words rather than only "read-only" / "read/write":
 * - Consult (read-only, default): grant read but not write. This is advisory text
 *   ONLY; the real enforcement is `readOnlyMode: true` on the spawn below
 *   (`--permission-mode plan` for Claude Code, `--sandbox read-only` for Codex,
 *   ...). Both must stay in agreement: consults used to spawn read-write while
 *   saying this, and targets took the write path anyway. We also tell the target
 *   how the user can lift the restriction, so a "make this change" request gets a
 *   useful answer instead of a silent no-op.
 * - Delegation (read/write): the user opted in, so we drop the write prohibition
 *   and let the target edit files (spawns with `readOnlyMode: false`).
 */
function cwdGrant(sourceCwd: string, writable: boolean): string {
	if (writable) {
		return (
			`The user is working in the directory \`${sourceCwd}\`. ` +
			'You have permission to READ and MODIFY files under that directory to answer. ' +
			'The user has enabled read/write cross-agent mentions, so this is a DELEGATION rather ' +
			'than a consult: you may apply changes directly.'
		);
	}
	return (
		`The user is working in the directory \`${sourceCwd}\`. ` +
		'You have permission to READ files under that directory to inform your answer. ' +
		'Do NOT modify or create files: this is a one-shot READ-ONLY consultation, so if changes ' +
		'are needed, describe them in your reply and let the user apply them. If the user is asking ' +
		'you to make changes directly, tell them cross-agent mentions are consults (read-only) by ' +
		'default and they can turn them into delegations in Settings > General > Cross-Agent ' +
		'Mentions (set Consult or Delegate to Read/Write).'
	);
}

/**
 * The error a failed consult reports. maestro-p's exit 7 gets its own message:
 * it names the folder claude has not trusted and how to fix it, where the
 * generic "no visible output" left the caller guessing (#1872). A resume whose
 * session is gone says so for the same reason (#2487).
 */
function consultExitError(
	target: CrossAgentTargetSession,
	code: number,
	text: string,
	sessionLost: boolean
): string {
	if (sessionLost) {
		return `${target.name} could not resume its consult session: the saved conversation transcript no longer exists (exit code ${code}).`;
	}
	if (target.toolType === 'claude-code' && code === MAESTRO_P_WORKSPACE_UNTRUSTED_EXIT_CODE) {
		return `${target.name} could not start: Claude Code has not trusted the folder ${target.cwd} (exit code ${code}). Open claude in that folder once and choose "Yes, I trust this folder".`;
	}
	return text
		? `${target.name} exited with code ${code}.`
		: `${target.name} produced no visible output (exit code ${code}).`;
}

/**
 * Access grant for a HAND-OFF. Not `cwdGrant`: that text calls the request a
 * consultation and points at the SOURCE directory as the place to change, while
 * a hand-off asks the target to act on a result in its OWN workspace (where it
 * runs). Gated by `crossAgentHandoffsWritable` (default on), separately from
 * consults, because passing work on is the point of a hand-off. Same contract as
 * `cwdGrant`: the text must agree with `permissionMode` on the spawn below.
 */
function handoffGrant(sourceCwd: string | undefined, writable: boolean): string {
	const source = sourceCwd
		? `The source agent worked in \`${sourceCwd}\`; you may READ files there for context. `
		: '';
	if (writable) {
		return (
			source +
			'You may READ and MODIFY files in your own workspace to act on the result: save what ' +
			"you learn, update notes, apply changes. Do not modify the source agent's files."
		);
	}
	return (
		source +
		'This hand-off is READ-ONLY: do not modify or create files. Describe what you would ' +
		'change, and tell the user hand-offs can write when Settings > General > Cross-Agent ' +
		'Mentions > Hand-offs is set to Read/Write.'
	);
}

/** Prefix for the relayed user question, appended after the transcript. */
const QUESTION_PREFIX = '**Question from the user (relayed via the source agent):**';

/**
 * Header for a HAND-OFF: the source agent already did the work, and the user
 * asked for its result to come to this agent. Saying so up front matters - the
 * consult header reads as "answer this question", and a target that thinks it
 * is being asked will redo the work instead of acting on the result.
 */
function handoffHeader(sourceAgentName: string | undefined, hasTranscript: boolean): string {
	const source = sourceAgentName ? `the agent "${sourceAgentName}"` : 'another agent';
	const context = hasTranscript
		? "Below is the conversation that led up to it, then the user's instruction, then the result."
		: "Below is the user's instruction, then the result.";
	return (
		`You are receiving a hand-off in Maestro. The user asked ${source} to do some work and ` +
		`forward the result to you. ${context} Act on the result as the instruction asks; do not ` +
		'redo the work it describes.'
	);
}

/** Prefixes for the two halves of a hand-off. */
const HANDOFF_INSTRUCTION_PREFIX = "**The user's instruction (relayed via the source agent):**";
const handoffResultPrefix = (sourceAgentName: string | undefined) =>
	`**Result from ${sourceAgentName ? sourceAgentName : 'the source agent'}:**`;

/** Human-readable role label for a transcript entry's source. */
function roleLabel(source: string): string {
	switch (source) {
		case 'user':
			return '**User:**';
		case 'ai':
			return '**Assistant:**';
		case 'system':
			return '**System:**';
		default:
			// tool / thinking / stdout / stderr / error - only surfaced when they
			// carry visible text (see serializeTranscript), labelled generically.
			return '**Note:**';
	}
}

/**
 * Serialize a windowed transcript into a single human-readable block.
 * Entries with no visible text are dropped; tool/thinking entries only survive
 * if they carry visible text.
 */
export function serializeTranscript(transcript: CrossAgentTranscriptEntry[]): string {
	const parts: string[] = [];
	for (const entry of transcript) {
		const text = entry.text?.trim();
		if (!text) continue;
		parts.push(`${roleLabel(entry.source)} ${text}`);
	}
	return parts.join('\n');
}

/**
 * Build the full outgoing prompt: header + serialized transcript + the relayed
 * user question. Exported for unit testing.
 */
export function buildCrossAgentPrompt(request: CrossAgentRequest, writable = false): string {
	const transcriptBlock = serializeTranscript(request.transcript);
	if (request.handoffAnswer !== undefined) {
		const intro = handoffHeader(request.sourceAgentName, !!transcriptBlock);
		const header = `${intro}\n\n${handoffGrant(request.sourceCwd, writable)}`;
		return [
			header,
			...(transcriptBlock ? [transcriptBlock] : []),
			`${HANDOFF_INSTRUCTION_PREFIX}\n${request.userPrompt}`,
			`${handoffResultPrefix(request.sourceAgentName)}\n${request.handoffAnswer}`,
		].join('\n\n');
	}
	const intro = transcriptBlock ? CONSULT_HEADER : CONSULT_HEADER_NO_TRANSCRIPT;
	const header = request.sourceCwd ? `${intro}\n\n${cwdGrant(request.sourceCwd, writable)}` : intro;
	const sections = [header];
	if (transcriptBlock) {
		sections.push(transcriptBlock);
	}
	sections.push(`${QUESTION_PREFIX}\n${request.userPrompt}`);
	return sections.join('\n\n');
}

/** A chunk for this request with the fields every chunk shares filled in. */
function buildChunk(
	request: CrossAgentRequest,
	target: CrossAgentTargetSession | null,
	overrides: Partial<CrossAgentResponseChunk>
): CrossAgentResponseChunk {
	return {
		requestId: request.requestId,
		sourceSessionId: request.sourceSessionId,
		sourceTabId: request.sourceTabId,
		targetSessionId: request.targetSessionId,
		targetTabId: request.targetTabId,
		// Fall back to the raw id when the session can't be resolved.
		targetAgentName: target?.name ?? request.targetSessionId,
		targetToolType: (target?.toolType ?? 'claude-code') as ToolType,
		chunk: '',
		done: false,
		...overrides,
	};
}

/**
 * The unfinished consults on one consult tab. They all resume the same provider
 * conversation, so running them side by side loads that conversation once per
 * process (six of them took 15 GB in #2540) and lets each run write to it blind
 * to the others.
 */
interface ConsultThread {
	/** Resolves once every consult that joined so far has finished. */
	tail: Promise<void>;
	/** Consults running or waiting. */
	unfinished: number;
	/** The provider session the last successful consult here ended on. */
	agentSessionId?: string;
}

const consultThreads = new Map<string, ConsultThread>();

/**
 * Wait behind the earlier consults on this tab. Resolves true when it is this
 * request's turn, or false when Stop or `startBefore` ended it first, after
 * emitting its terminal chunk.
 */
function waitForTurn(
	request: CrossAgentRequest,
	opts: StartCrossAgentRequestOptions,
	earlier: Promise<void>
): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = (isTurn: boolean): boolean => {
			if (settled) return false;
			settled = true;
			clearTimeout(timer);
			activeConsults.delete(request.requestId);
			resolve(isTurn);
			return true;
		};
		const giveUp = (reason: (targetName: string) => Partial<CrossAgentResponseChunk>): void => {
			if (!settle(false)) return;
			const target = opts.getTargetSession(request.targetSessionId);
			const name = target?.name ?? request.targetSessionId;
			opts.onChunk(buildChunk(request, target, { done: true, ...reason(name) }));
		};

		activeConsults.set(request.requestId, {
			sourceSessionId: request.sourceSessionId,
			cancel: () => giveUp(() => ({ canceled: true })),
		});
		const { startBefore } = request;
		const expire = (): void =>
			giveUp((name) => ({
				error: `${name} was not asked: an earlier consult ran past the time limit of this one.`,
			}));
		if (startBefore !== undefined) {
			timer = setTimeout(expire, Math.max(0, startBefore - Date.now()));
		}
		// The deadline is checked again here: on a busy event loop the earlier consult
		// can settle after it, but before the timer has run.
		void earlier.then(() => {
			if (startBefore !== undefined && Date.now() >= startBefore) expire();
			else settle(true);
		});
	});
}

/**
 * Dispatch a cross-agent request, one at a time per consult tab. The promise
 * resolves once the consult was started or ended without starting, which for a
 * request that has to wait is after the earlier consults on its tab finished.
 */
export async function startCrossAgentRequest(
	request: CrossAgentRequest,
	opts: StartCrossAgentRequestOptions
): Promise<void> {
	if (!request.targetTabId) return runConsult(request, opts);

	const key = `${request.targetSessionId}\u0000${request.targetTabId}`;
	const thread = consultThreads.get(key) ?? { tail: Promise.resolve(), unfinished: 0 };
	consultThreads.set(key, thread);

	const earlier = thread.tail;
	const mustWait = thread.unfinished > 0;
	let markFinished!: () => void;
	const finished = new Promise<void>((resolve) => {
		markFinished = resolve;
	});
	thread.tail = earlier.then(() => finished);
	thread.unfinished += 1;

	let left = false;
	const leave = (): void => {
		if (left) return;
		left = true;
		thread.unfinished -= 1;
		if (thread.unfinished === 0) consultThreads.delete(key);
		markFinished();
	};

	try {
		if (mustWait) {
			logger.info(`${LOG_CONTEXT} Waiting for an earlier consult on the same tab`, LOG_CONTEXT, {
				requestId: request.requestId,
				targetSessionId: request.targetSessionId,
				unfinished: thread.unfinished,
			});
			if (!(await waitForTurn(request, opts, earlier))) {
				leave();
				return;
			}
		}
		await runConsult(
			{
				...request,
				// The renderer chose the resume id when it sent this. A consult that
				// finished during the wait may have opened or replaced the session.
				resumeAgentSessionId: thread.agentSessionId ?? request.resumeAgentSessionId,
			},
			{
				...opts,
				onChunk: (chunk) => {
					if (chunk.done && chunk.targetAgentSessionId) {
						thread.agentSessionId = chunk.targetAgentSessionId;
					}
					try {
						opts.onChunk(chunk);
					} finally {
						if (chunk.done) leave();
					}
				},
			}
		);
	} catch (err) {
		leave();
		throw err;
	}
}

/**
 * Run one consult now. Response text is streamed back via `opts.onChunk`; the promise
 * resolves once the spawn has been initiated (or an error chunk emitted).
 *
 * MUST honor SSH: if the target opted into SSH but the config can't be
 * resolved, we surface an error chunk instead of silently running locally
 * (enforced in CLAUDE.md).
 */
async function runConsult(
	request: CrossAgentRequest,
	opts: StartCrossAgentRequestOptions
): Promise<void> {
	const { processManager, agentDetector, sshStore, getTargetSession, onChunk } = opts;
	const writable = opts.writable ?? false;

	const target = getTargetSession(request.targetSessionId);

	const baseChunk = (overrides: Partial<CrossAgentResponseChunk>): CrossAgentResponseChunk =>
		buildChunk(request, target, overrides);

	const emitError = (message: string): void => {
		logger.warn(`${LOG_CONTEXT} ${message}`, LOG_CONTEXT, {
			requestId: request.requestId,
			targetSessionId: request.targetSessionId,
		});
		activeConsults.delete(request.requestId);
		onChunk(baseChunk({ chunk: '', done: true, error: message }));
	};

	/**
	 * Stop can land before the process exists: resolving the target agent's binary
	 * is async, and the spawn itself is awaited. Register a cancel that only raises
	 * this flag now (it is swapped for the real terminal path once the listeners
	 * are attached), and re-check it around the spawn so a consult cancelled in
	 * that window is never left running.
	 */
	let cancelRequested = false;
	const registration: ActiveConsult = {
		sourceSessionId: request.sourceSessionId,
		cancel: () => {
			cancelRequested = true;
		},
	};
	activeConsults.set(request.requestId, registration);

	if (!target) {
		emitError(`Target agent not found for session ${request.targetSessionId}`);
		return;
	}

	// SSH awareness: fail loudly rather than leak the prompt to the local machine.
	if (target.sshRemoteConfig?.enabled && !sshStore) {
		emitError(
			`${target.name} is configured to run over SSH, but the SSH remote could not be resolved.`
		);
		return;
	}

	const agent = await agentDetector.getAgent(target.toolType);
	if (!agent || !agent.available) {
		emitError(`${getAgentDisplayName(target.toolType)} is not available.`);
		return;
	}

	const fullPrompt = buildCrossAgentPrompt(request, writable);
	const command = target.customPath || agent.path || agent.command;
	// Honor a per-session context-window override the same way model/effort/args
	// are honored: getContextWindowValue (inside spawnGroupChatAgent) reads
	// `agentConfigValues.contextWindow`, so fold the session value in here on a
	// COPY rather than mutating the shared agent-config object.
	const baseAgentConfig = opts.getAgentConfig?.(target.toolType) ?? {};
	const agentConfigValues =
		typeof target.customContextWindow === 'number' && target.customContextWindow > 0
			? { ...baseAgentConfig, contextWindow: target.customContextWindow }
			: baseAgentConfig;

	// Resolved once: a retry on a fresh session runs the same model and effort.
	const overrides = await withEffortSupport(
		agent.id,
		{ command, remote: !!target.sshRemoteConfig?.enabled },
		{
			agentConfigValues,
			sessionCustomModel: target.customModel,
			sessionCustomEffort: target.customEffort,
			sessionCustomArgs: target.customArgs,
			sessionCustomEnvVars: target.customEnvVars,
			sessionCyberAccessProgram: target.cyberAccessProgram,
			readOnlyMode: !writable,
			inheritedEnv: inheritedSpawnEnv({ remote: !!target.sshRemoteConfig?.enabled }),
		}
	);

	// Build args exactly like Group Chat: base args -> batch/json/cwd args ->
	// custom-config overrides. Read-only (readOnlyMode: true), matching the Group
	// Chat moderator: a consult answers a question, it does not edit the user's
	// project. The moderator proves this path doesn't stall a batch `--print` run
	// on an approval prompt.
	//
	// Continuity: when the source tab has consulted this target before, the
	// renderer forwards the target's captured provider session id here. Passing it
	// as `agentSessionId` makes buildAgentArgs append the agent's resume flag
	// (`--resume <id>` etc.), so the target keeps memory of prior consults from the
	// same source tab. Absent on the first mention (fresh session), exactly like a
	// Group Chat participant's first turn.
	const resolveConfig = (resumeAgentSessionId: string | undefined) => {
		const baseArgs = buildAgentArgs(agent, {
			baseArgs: [...agent.args],
			prompt: fullPrompt,
			cwd: target.cwd,
			// A DELEGATION must ask for full access, never merely "not read-only".
			//
			// `readOnlyMode: false` selects `buildAgentArgs`' STANDARD branch, which
			// emits no permission flags at all and leaves the agent on its interactive
			// default. There is no approver in a `--print` run, so the first write tool
			// call blocks forever: no output, no exit, no child process, and nothing on
			// screen until the 10-minute idle watchdog kills it and throws the work
			// away. That is strictly worse than read-only, which at least declines
			// promptly - and the prompt has meanwhile TOLD the agent it "may apply
			// changes directly", so it is guaranteed to try.
			//
			// `permissionMode` is therefore stated explicitly at both ends, keeping the
			// args in agreement with the cwdGrant text above.
			permissionMode: writable ? 'full' : 'readonly',
			agentSessionId: resumeAgentSessionId,
		});
		return applyAgentConfigOverrides(agent, baseArgs, overrides);
	};

	const sessionId = `${CROSS_AGENT_SESSION_PREFIX}${request.requestId}`;

	// Buffer the target's stream-json output; parse + emit once it exits. Each
	// 'data' event carries a delta (the ProcessManager clears its buffer after
	// every flush), so we append. handleExit flushes the final delta BEFORE
	// emitting 'exit', so by the time onExit fires our buffer is complete.
	let buffer = '';
	let settled = false;
	// The target's own provider session id, captured from its output stream (the
	// same `session-id` event the desktop/group-chat listeners consume). Forwarded
	// on the terminal chunk so the renderer stores it on the consult tab and
	// resumes it on the next mention from this source tab.
	let capturedAgentSessionId: string | undefined = request.resumeAgentSessionId;
	// Assigned once the consult is actually under way (see below). Held on a const
	// object so `cleanup` can close over it without a `let` that trips prefer-const.
	const watch: { dog?: IdleWatchdog } = {};

	const onData = (sid: string, data: string): void => {
		if (sid !== sessionId) return;
		buffer += data;
	};

	/**
	 * Any liveness signal for THIS consult restarts the silence budget. Separate
	 * from `onData` because most of these events carry no text we want to buffer -
	 * they only prove the target is still working.
	 */
	const onLiveness = (sid: string): void => {
		if (sid !== sessionId) return;
		watch.dog?.touch();
	};

	// Whether the current attempt resumed a session the provider no longer has, and
	// whether the target ran a tool, after which the consult must not be repeated.
	let resumedSessionId = request.resumeAgentSessionId;
	let sessionLost = false;
	// Sticky once a lost session was seen, so a failed fresh retry still names it.
	let recoveredFromLostSession = false;
	let ranTool = false;

	const onAgentError = (sid: string, error: AgentError): void => {
		if (sid === sessionId && resumedSessionId && error.type === 'session_not_found') {
			sessionLost = true;
		}
	};

	const onToolExecution = (sid: string): void => {
		if (sid === sessionId) ranTool = true;
	};

	const onSessionId = (sid: string, agentSessionId: string): void => {
		if (sid === sessionId && agentSessionId) capturedAgentSessionId = agentSessionId;
	};

	const cleanup = (): void => {
		activeConsults.delete(request.requestId);
		processManager.off('data', onData);
		for (const evt of LIVENESS_EVENTS) processManager.off(evt, onLiveness);
		processManager.off('exit', onExit);
		processManager.off('session-id', onSessionId);
		processManager.off('agent-error', onAgentError);
		processManager.off('tool-execution', onToolExecution);
		watch.dog?.disarm();
	};

	const onExit = (sid: string, code: number): void => {
		if (sid !== sessionId || settled) return;
		// The saved session is gone, so every later resume of it fails too. Nothing
		// ran yet: start over on a fresh session. The listeners and the watchdog stay
		// on, and `resumedSessionId` is now unset, so this happens at most once.
		if (code !== 0 && sessionLost && !ranTool) {
			logger.info(
				`${LOG_CONTEXT} Consult session of ${target.name} no longer exists, starting a fresh one`,
				LOG_CONTEXT,
				{ requestId: request.requestId, targetSessionId: request.targetSessionId }
			);
			buffer = '';
			resumedSessionId = undefined;
			capturedAgentSessionId = undefined;
			sessionLost = false;
			recoveredFromLostSession = true;
			watch.dog?.touch();
			void launch();
			return;
		}
		settled = true;
		cleanup();
		try {
			const text = extractTextFromStreamJson(buffer, target.toolType).trim();
			// Only forward a captured provider session id on a SUCCESSFUL consult, so
			// the renderer never persists (and later resumes) a session id from a run
			// that auth/usage/CLI-errored - matching Group Chat's recovery, which
			// clears the id on failure to force a fresh session next time.
			const continuity =
				code === 0 && capturedAgentSessionId
					? { targetAgentSessionId: capturedAgentSessionId }
					: {};
			if (code !== 0) {
				// Non-zero exit is a failed consult (auth/usage/CLI error), even if the
				// process printed something. Keep any text so the user still sees what
				// the agent said, but stamp the error so it renders as a failure rather
				// than a success-styled answer.
				onChunk(
					baseChunk({
						chunk: text,
						done: true,
						error: consultExitError(target, code, text, sessionLost || recoveredFromLostSession),
					})
				);
			} else if (text) {
				onChunk(baseChunk({ chunk: text, done: true, ...continuity }));
			} else {
				onChunk(
					baseChunk({
						chunk: '',
						done: true,
						error: `${target.name} produced no visible output (exit code ${code}).`,
					})
				);
			}
		} catch (err) {
			captureException(err, {
				operation: 'crossAgent:parseResponse',
				requestId: request.requestId,
				targetSessionId: request.targetSessionId,
			});
			onChunk(
				baseChunk({
					chunk: '',
					done: true,
					error: err instanceof Error ? err.message : String(err),
				})
			);
		}
	};

	/**
	 * Terminal path shared by both timers and by Stop: kill the process, then
	 * flush whatever the target managed to say before we pulled the plug. Emitting
	 * the partial keeps a long consult's real work visible instead of replacing it
	 * with a bare warning. We deliberately do NOT forward `targetAgentSessionId` -
	 * matching the non-zero-exit policy, a killed run starts fresh next time rather
	 * than resuming a session we interrupted mid-turn.
	 *
	 * `canceled` splits the two callers apart at the chunk level: a timeout is a
	 * failure of the target, while Stop is the user's own decision and must not be
	 * reported as the target failing to answer.
	 */
	const settleTerminated = (message: string, canceled = false): void => {
		if (settled) return;
		settled = true;
		cleanup();
		try {
			processManager.kill(sessionId);
		} catch {
			// Process may already be gone - nothing to kill.
		}
		let partial = '';
		try {
			partial = extractTextFromStreamJson(buffer, target.toolType).trim();
		} catch {
			// A stream truncated mid-object may not parse; the error still lands.
		}
		logger.warn(`${LOG_CONTEXT} ${message}`, LOG_CONTEXT, {
			requestId: request.requestId,
			targetSessionId: request.targetSessionId,
			partialChars: partial.length,
		});
		onChunk(
			canceled
				? baseChunk({ chunk: partial, done: true, canceled: true })
				: baseChunk({ chunk: partial, done: true, error: message })
		);
	};

	/** Spawn the target, resuming `resumedSessionId` when it is set. Never rejects. */
	const launch = async (): Promise<void> => {
		try {
			const configResolution = resolveConfig(resumedSessionId);
			const spawnResult = await spawnGroupChatAgent({
				sessionId,
				agentId: target.toolType,
				agent,
				command,
				args: configResolution.args,
				cwd: target.cwd,
				prompt: fullPrompt,
				customEnvVars:
					configResolution.effectiveCustomEnvVars ?? opts.getCustomEnvVars?.(target.toolType),
				agentConfigValues,
				sshRemoteConfig: target.sshRemoteConfig,
				sshStore,
				tokenMode: getClaudeTokenMode(target, {
					sshEnabled: !!target.sshRemoteConfig?.enabled,
				}),
				maestroPPath: target.maestroPPath,
				processManager,
				readOnlyMode: !writable,
				// Background/orchestrated caller: maestro-p otherwise applies its own 300s
				// idle default and kills a still-working consult long before our budget.
				maxWaitSeconds: Math.ceil(CROSS_AGENT_IDLE_TIMEOUT_MS / 1000),
				// The consult runs in the target agent's own cwd, so a TUI target may
				// accept claude's folder-trust prompt there (#1872).
				acceptWorkspaceTrust: true,
				debugLabel: `cross-agent:${target.name}`,
			});
			// The spawners CATCH their own failures and return `{ pid: -1, success: false }`
			// rather than throwing (see ChildProcessSpawner). Such a process emits no
			// 'exit' event, so without this check the only listener that ever fires is the
			// timeout - the user waits the full budget for a process that never existed.
			if (!spawnResult.success) {
				if (!settled) {
					settled = true;
					cleanup();
					emitError(`${target.name} could not be started.`);
				}
				return;
			}
			// Stop can land between `registration.cancel` going live and the spawn
			// resolving. `settleTerminated` already killed a process id that did not
			// exist yet, so the one we just created has to be killed here or it survives
			// the Stop that was meant to end it.
			if (settled) {
				try {
					processManager.kill(sessionId);
				} catch {
					// Already gone - nothing to kill.
				}
				return;
			}
			logger.info(`${LOG_CONTEXT} Dispatched to ${target.name}`, LOG_CONTEXT, {
				requestId: request.requestId,
				targetToolType: target.toolType,
				transcriptEntries: request.transcript.length,
			});
		} catch (err) {
			// Spawn failed - tear down listeners and surface a single error chunk.
			if (!settled) {
				settled = true;
				cleanup();
				captureException(err, {
					operation: 'crossAgent:spawn',
					requestId: request.requestId,
					targetSessionId: request.targetSessionId,
				});
				emitError(err instanceof Error ? err.message : String(err));
			}
		}
	};

	processManager.on('data', onData);
	// Re-arm the silence budget on every proof-of-life, not just `data` - a
	// claude-code consult emits `data` only once, at the very end.
	for (const evt of LIVENESS_EVENTS) processManager.on(evt, onLiveness);
	processManager.on('exit', onExit);
	processManager.on('session-id', onSessionId);
	processManager.on('agent-error', onAgentError);
	processManager.on('tool-execution', onToolExecution);

	// Safety net: never leave the listeners attached forever. The idle budget covers
	// a wedged target; the hard ceiling covers one that chatters without finishing.
	watch.dog = createIdleWatchdog({
		idleMs: CROSS_AGENT_IDLE_TIMEOUT_MS,
		maxMs: CROSS_AGENT_MAX_DURATION_MS,
		onIdle: () =>
			settleTerminated(
				`${target.name} went silent for ${CROSS_AGENT_IDLE_TIMEOUT_MS / 60000} minutes and was stopped.`
			),
		onMax: () =>
			settleTerminated(
				`${target.name} exceeded the ${CROSS_AGENT_MAX_DURATION_MS / 60000}-minute limit for a single consult and was stopped.`
			),
	});

	// The real Stop path, now that there is something to tear down. A cancel that
	// arrived while the target's binary was being resolved is settled here instead
	// of spawning a process only to kill it a moment later.
	registration.cancel = () => settleTerminated(`${target.name} was stopped by the user.`, true);
	if (cancelRequested) {
		registration.cancel();
		return;
	}

	await launch();
}
