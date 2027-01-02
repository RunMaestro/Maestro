/**
 * Simple IPC forwarding listeners.
 * These listeners just forward events from ProcessManager to the renderer.
 */

import type { ProcessManager } from '../process-manager';
import type { ProcessListenerDependencies, ToolExecution } from './types';
import type { CallUsage } from '../../shared/types';
import type { SteeringResultFrame } from '../../shared/chatSteering';
import type { CodexTransport } from '../../shared/codexTransport';
import type { ModelRefusal } from '../../shared/modelRefusal';
import { isGroomerSessionId } from '../../shared/groomerSession';
import { turnScopedCallId } from '../../shared/toolCallIds';

/** Coalesce thinking chunks for this long before flushing to the renderer. */
const THINKING_CHUNK_FLUSH_INTERVAL_MS = 50;
/** Hard cap on buffered thinking chunk size - flush early if exceeded. */
const THINKING_CHUNK_FLUSH_SIZE = 8 * 1024;
/** Coalesce process:stderr chunks for one frame before flushing to the renderer. */
const STDERR_FLUSH_INTERVAL_MS = 16;
/** Hard cap on buffered process:stderr size - flush early if exceeded. */
const STDERR_FLUSH_SIZE = 64 * 1024;

/**
 * Best-effort lifecycle string for a tool execution (running / completed /
 * failed / ...), lifted defensively out of the provider-specific `state` blob.
 * Returns undefined unless `state` is a plain object carrying a string status,
 * so nothing content-bearing can ever reach the plugin event payload.
 */
function extractToolPhase(state: unknown): string | undefined {
	if (!state || typeof state !== 'object' || Array.isArray(state)) return undefined;
	const record = state as Record<string, unknown>;
	const candidate = record.status ?? record.phase;
	return typeof candidate === 'string' && candidate ? candidate : undefined;
}

/**
 * A tool event with its call ids unique to the run that sent them. A process is one run, and its
 * start time is the same for every event of it, in every window.
 */
function withTurnScopedCallIds(
	toolEvent: ToolExecution,
	processManager: ProcessManager,
	sessionId: string
): ToolExecution {
	const scope = () => processManager.get(sessionId)?.startTime.toString(36);
	const { toolCallId, parentToolUseId } = toolEvent;
	return {
		...toolEvent,
		...(toolCallId ? { toolCallId: turnScopedCallId(toolCallId, scope) } : {}),
		...(parentToolUseId ? { parentToolUseId: turnScopedCallId(parentToolUseId, scope) } : {}),
	};
}

/**
 * Sets up simple forwarding listeners that pass events directly to renderer.
 * These are lightweight handlers that don't require any processing logic.
 * Also broadcasts thinking chunks and tool-execution events to typed (non-bridge)
 * web clients for UX parity.
 */
export function setupForwardingListeners(
	processManager: ProcessManager,
	deps: Pick<
		ProcessListenerDependencies,
		'safeSend' | 'getWebServer' | 'patterns' | 'emitPluginEvent'
	>
): void {
	const { safeSend, getWebServer, patterns, emitPluginEvent } = deps;
	const { REGEX_AI_SUFFIX, REGEX_AI_TAB_ID, REGEX_BATCH_SESSION, REGEX_SYNOPSIS_SESSION } =
		patterns;

	/**
	 * The web server when a typed (non-bridge) client may be listening, else null.
	 * Null for a background turn too: what it reads and says is its asker's alone.
	 */
	const getTypedClientServer = (sessionId: string) => {
		if (isGroomerSessionId(sessionId)) return null;
		const webServer = getWebServer();
		if (!webServer) return null;
		const hasListeners =
			typeof webServer.hasNonBridgeClients === 'function'
				? webServer.hasNonBridgeClients()
				: typeof webServer.getWebClientCount === 'function'
					? webServer.getWebClientCount() > 0
					: true;
		return hasListeners ? webServer : null;
	};

	/** Split a process id (`{agentId}-ai-{tabId}`) into the ids typed frames carry. */
	const toTypedFrameIds = (sessionId: string) => ({
		baseSessionId: sessionId.replace(REGEX_AI_SUFFIX, ''),
		tabId: sessionId.match(REGEX_AI_TAB_ID)?.[1] ?? '',
	});

	// Handle slash commands from Claude Code init message
	processManager.on('slash-commands', (sessionId: string, slashCommands: string[]) => {
		safeSend('process:slash-commands', sessionId, slashCommands);
	});

	// The model the provider reported the turn runs on
	processManager.on('served-model', (sessionId: string, model: string) => {
		safeSend('process:served-model', sessionId, model);
	});

	// The turn ended with the model refusing it
	processManager.on('model-refusal', (sessionId: string, refusal: ModelRefusal) => {
		safeSend('process:model-refusal', sessionId, refusal);
	});

	// Per-session thinking-chunk buffers. Streaming reasoning can arrive at
	// per-character granularity; coalescing them into ~50ms windows cuts IPC
	// volume dramatically without changing observable behavior - the renderer
	// already appends each chunk to a running buffer.
	// Answer text, reasoning and retry notices are buffered apart: a chunk of another kind flushes
	// the buffer first, so the flags sent with each batch are true for all of it (R58).
	const thinkingBuffers = new Map<
		string,
		{
			content: string;
			answer: boolean;
			retryNotice: boolean;
			timer: ReturnType<typeof setTimeout> | null;
		}
	>();

	const flushThinking = (sessionId: string) => {
		const entry = thinkingBuffers.get(sessionId);
		if (!entry) return;
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		const content = entry.content;
		thinkingBuffers.delete(sessionId);
		if (content) {
			if (entry.retryNotice) safeSend('process:thinking-chunk', sessionId, content, false, true);
			else if (entry.answer) safeSend('process:thinking-chunk', sessionId, content, true);
			else safeSend('process:thinking-chunk', sessionId, content);

			// Typed clients are not sent the `bridge.event` mirror of the IPC event above.
			// An Auto Run or synopsis id names no agent a client can subscribe to, so its chunks would
			// only push deliverable frames out of the replay.
			const background =
				REGEX_BATCH_SESSION.test(sessionId) || REGEX_SYNOPSIS_SESSION.test(sessionId);
			const webServer = background ? null : getTypedClientServer(sessionId);
			if (webServer) {
				const { baseSessionId, tabId } = toTypedFrameIds(sessionId);
				webServer.broadcastThinkingChunk(baseSessionId, tabId, content, entry.answer);
			}
		}
	};

	// Handle thinking/streaming content chunks from AI agents
	// Emitted when agents produce partial text events (isPartial: true)
	// Renderer decides whether to display based on tab's showThinking setting
	processManager.on(
		'thinking-chunk',
		(sessionId: string, content: string, answer?: boolean, retryNotice?: boolean) => {
			if (!content) return;
			const isAnswer = answer === true;
			const isRetryNotice = retryNotice === true;
			let entry = thinkingBuffers.get(sessionId);
			if (entry && (entry.answer !== isAnswer || entry.retryNotice !== isRetryNotice)) {
				flushThinking(sessionId);
				entry = undefined;
			}
			if (!entry) {
				entry = { content: '', answer: isAnswer, retryNotice: isRetryNotice, timer: null };
				thinkingBuffers.set(sessionId, entry);
			}
			entry.content += content;

			if (entry.content.length >= THINKING_CHUNK_FLUSH_SIZE) {
				flushThinking(sessionId);
				return;
			}

			if (!entry.timer) {
				entry.timer = setTimeout(() => flushThinking(sessionId), THINKING_CHUNK_FLUSH_INTERVAL_MS);
			}
		}
	);

	// Flush pending thinking content the moment the agent finishes a turn so
	// the final tail isn't held back by the 50ms timer.
	processManager.on('query-complete', (sessionId: string) => {
		flushThinking(sessionId);
		flushStderr(sessionId);
	});
	processManager.on('exit', (sessionId: string) => {
		flushThinking(sessionId);
		flushStderr(sessionId);
	});
	processManager.on('command-exit', (sessionId: string) => {
		flushStderr(sessionId);
	});
	processManager.on('agent-error', (sessionId: string) => {
		flushStderr(sessionId);
	});

	// Per-call usage feeds only the Throughput Gauge's live reading. Sent at once,
	// not coalesced like thinking chunks, so it reaches the renderer ahead of the
	// text of the same call.
	processManager.on('call-usage', (sessionId: string, usage: CallUsage) => {
		safeSend('process:call-usage', sessionId, usage);
	});

	// Handle tool execution events (OpenCode, Codex)
	processManager.on('tool-execution', (sessionId: string, toolEvent: ToolExecution) => {
		safeSend(
			'process:tool-execution',
			sessionId,
			withTurnScopedCallIds(toolEvent, processManager, sessionId)
		);

		// Metadata-only mirror for subscribed plugins: tool NAME and timing only.
		// `toolEvent.state` carries arguments/results and must never be forwarded;
		// only a best-effort lifecycle string is lifted out of it.
		if (emitPluginEvent) {
			const phase = extractToolPhase(toolEvent.state);
			emitPluginEvent({
				topic: 'tool.executed',
				at: new Date().toISOString(),
				payload: {
					sessionId,
					toolName: toolEvent.toolName,
					timestamp: toolEvent.timestamp,
					...(toolEvent.toolCallId ? { toolCallId: toolEvent.toolCallId } : {}),
					...(phase ? { phase } : {}),
				},
			});
		}

		// Broadcast to legacy non-bridge web clients for UX parity with desktop thinking stream
		const webServer = getTypedClientServer(sessionId);
		if (webServer) {
			const { baseSessionId, tabId } = toTypedFrameIds(sessionId);

			const toolState = toolEvent.state as Record<string, unknown> | undefined;
			webServer.broadcastToolEvent(baseSessionId, tabId, {
				id: `tool-${toolEvent.timestamp}-${toolEvent.toolName}`,
				timestamp: toolEvent.timestamp,
				source: 'tool',
				text: toolEvent.toolName,
				metadata: {
					toolState: {
						name: toolEvent.toolName,
						status: (toolState?.status as 'running' | 'completed' | 'error') ?? 'running',
						input: toolState?.input as Record<string, unknown> | undefined,
					},
					parentToolUseId: toolEvent.parentToolUseId,
				},
			});
		}
	});

	// Chat steering: the transcript-observed outcome of a steer (absorbed, queued,
	// dropped), which only arrives on maestro-p's stdout. The renderer holds the
	// message it took out of the queue until this settles it.
	processManager.on('steering-verdict', (sessionId: string, verdict: SteeringResultFrame) => {
		safeSend('process:steering-verdict', sessionId, verdict);
	});
	processManager.on('codex-transport', (sessionId: string, transport: CodexTransport) => {
		safeSend('process:codex-transport', sessionId, transport);
	});

	// Per-session stderr leading + trailing coalescing buffers (16ms / 64 KB).
	// The first chunk when no burst timer is active ships immediately (0ms latency),
	// while follow-up chunks within the 16ms window coalesce into a single trailing
	// send and flush early before `command-exit`, `exit`, `query-complete`, and
	// `agent-error` (this module registers ahead of data/error/exit listeners).
	const stderrBuffers = new Map<
		string,
		{ content: string; timer: ReturnType<typeof setTimeout> | null }
	>();

	const flushStderr = (sessionId: string) => {
		const entry = stderrBuffers.get(sessionId);
		if (!entry) return;
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = null;
		}
		const content = entry.content;
		stderrBuffers.delete(sessionId);
		if (content) {
			safeSend('process:stderr', sessionId, content);
		}
	};

	// Handle stderr separately from runCommand (for clean command execution)
	processManager.on('stderr', (sessionId: string, data: string) => {
		if (!data) return;
		const entry = stderrBuffers.get(sessionId);
		if (!entry) {
			// Leading edge: deliver the first stderr chunk immediately, then open a
			// 16ms trailing coalescing window so stderr storms collapse into one IPC.
			safeSend('process:stderr', sessionId, data);
			const nextEntry: { content: string; timer: ReturnType<typeof setTimeout> | null } = {
				content: '',
				timer: null,
			};
			nextEntry.timer = setTimeout(() => {
				nextEntry.timer = null;
				const trailing = nextEntry.content;
				stderrBuffers.delete(sessionId);
				if (trailing) {
					safeSend('process:stderr', sessionId, trailing);
				}
			}, STDERR_FLUSH_INTERVAL_MS);
			stderrBuffers.set(sessionId, nextEntry);
			return;
		}
		entry.content += data;
		if (entry.content.length >= STDERR_FLUSH_SIZE) {
			flushStderr(sessionId);
		}
	});

	// NOTE: `command-exit` is deliberately NOT forwarded here. It has to be sent
	// AFTER the coalesced process:data buffer is flushed, or a fast command's
	// output arrives after its own exit and gets dropped. It lives in
	// data-listener.ts next to that flush - see the comment there.
}
