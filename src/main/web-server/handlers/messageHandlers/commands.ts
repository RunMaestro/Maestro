/**
 * Commands domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: send_command, switch_mode,
 * select_session.
 */

import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { readBackgroundField } from '../../../../shared/focusPlacement';
import { LAST_MESSAGE_CHANGED_REASON } from '../../../../shared/sessionHistoryMessages';
import { getDispatchCallbackRegistry } from '../../../dispatch-callbacks';
import { armDispatchCallback } from './dispatchCallbacks';
import { noteDispatchDelegation } from './agentDelegation';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

/**
 * Timeout bounds for a cross-agent consult. A consult spawns a whole agent turn,
 * so the floor is generous and the ceiling is an hour - past that the caller has
 * almost certainly gone away and the process is better killed than awaited.
 */
const MIN_CONSULT_TIMEOUT_MS = 10_000;
const MAX_CONSULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_CONSULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Handle send_command message - execute command in session
 *
 * Also serves `send_command_if_last_message` (`dispatch --if-last-message`),
 * which must name the message it answers. The guard is its own message type, not
 * an optional field, so a desktop that predates it rejects the send as unknown
 * instead of ignoring the field and delivering unguarded.
 */
export function handleSendCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const command = message.command as string;
	// inputMode from web client - use this instead of server state to avoid sync issues
	const clientInputMode = message.inputMode as 'ai' | 'terminal' | undefined;
	// Optional explicit tab target. When omitted, the renderer falls back to
	// the active tab (legacy `send --live` behavior). Used by
	// `maestro-cli dispatch --session <tabId>` to address a specific tab.
	const requestedTabId = typeof message.tabId === 'string' ? message.tabId : undefined;
	// force=true lets the prompt land in a tab that is itself mid-turn
	// (`maestro-cli dispatch --force`, gated CLI-side by `allowConcurrentSend`).
	// The busy guard is per tab and lives in the renderer, the only place that
	// knows which tab is working.
	const force = message.force === true;
	// background=true suppresses the desktop's focus side effect (switching
	// to the target agent/tab). `maestro-cli dispatch` sets this by default;
	// passing `--focus` clears it to bring the target to the foreground.
	const background = message.background === true;
	// Optional base64 data URLs pasted from the web client. Threaded through
	// to the renderer so AI tabs can include them in the agent prompt.
	const images = Array.isArray(message.images)
		? (message.images as unknown[]).filter((v): v is string => typeof v === 'string')
		: undefined;

	logger.info(
		`[Web Command] Received: sessionId=${sessionId}, inputMode=${clientInputMode}, command=${command?.substring(0, 50)}, images=${images?.length ?? 0}`,
		LOG_CONTEXT
	);

	// Every refusal answers as `command_result` carrying the caller's
	// requestId. A bare `error` frame has no requestId and no matching type, so
	// the CLI never matched it and sat there until its own timeout.
	const reject = (error: string, code?: string) => {
		ctx.send(client, {
			type: 'command_result',
			success: false,
			sessionId,
			...(requestedTabId ? { tabId: requestedTabId } : {}),
			error,
			...(code ? { code } : {}),
			requestId: message.requestId,
		});
	};

	// Image-only sends are valid in AI mode (the composer lets users paste
	// images and submit without typing), so the guard accepts either a
	// non-empty command OR at least one image. Normalize a missing command
	// to '' so the renderer's downstream LogEntry.text stays a string.
	const hasImages = !!images && images.length > 0;
	if (!sessionId || (!command && !hasImages)) {
		logger.warn(
			`[Web Command] Missing sessionId or command/images: sessionId=${sessionId}, commandLen=${command?.length}, images=${images?.length ?? 0}`,
			LOG_CONTEXT
		);
		reject('Missing sessionId or command', 'INVALID_OPTIONS');
		return;
	}
	const effectiveCommand = command ?? '';

	const guarded = message.type === 'send_command_if_last_message';
	const ifLastMessageId =
		guarded && typeof message.ifLastMessageId === 'string' ? message.ifLastMessageId : undefined;
	if (guarded && (!ifLastMessageId || !requestedTabId)) {
		reject('A guarded send requires a tab id and a message id', 'INVALID_OPTIONS');
		return;
	}

	// Get session details to check state and determine how to handle
	const sessionDetail = ctx.callbacks.getSessionDetail?.(sessionId);
	if (!sessionDetail) {
		reject(`Session not found: ${sessionId}`, 'SESSION_NOT_FOUND');
		return;
	}

	// No agent-level busy guard here. A busy AGENT only means some tab of it
	// is working; an idle tab beside it takes its own turn in parallel, the way
	// the desktop's tabs do. Only a busy TARGET tab is refused, and the renderer
	// decides that (see handleRemoteCommand) because this snapshot has no
	// per-tab state.
	if (sessionDetail.state === 'busy' && force) {
		logger.info(`[Web Command] Force-dispatching to busy session ${sessionId}`, LOG_CONTEXT);
	}

	// Use client's inputMode if provided, otherwise fall back to server state
	const effectiveMode = clientInputMode || sessionDetail.inputMode;
	const isAiMode = effectiveMode === 'ai';
	const mode = isAiMode ? 'AI' : 'CLI';
	const claudeId = sessionDetail.agentSessionId || 'none';

	// Log all web interface commands prominently
	logger.info(
		`[Web Command] Mode: ${mode} | Session: ${sessionId}${isAiMode ? ` | Claude: ${claudeId}` : ''} | Message: ${effectiveCommand} | Images: ${images?.length ?? 0}`,
		LOG_CONTEXT
	);

	// Only echo a tabId in command_result when the caller passed one
	// explicitly. Returning the server's snapshot of `activeTabId` for the
	// no-tabId path would lie when the user switches active tabs between
	// the IPC send and IPC receive - callers chaining `dispatch --session
	// <returnedTabId>` would think they are continuing a conversation that
	// actually went to a different tab. For deterministic addressing,
	// callers should use `dispatch --new-tab` (returns the new tabId from
	// the renderer ack) and then `dispatch --session <tabId>` (echoes back
	// the caller-supplied authoritative tabId).
	const resolvedTabId = requestedTabId;

	// Arm a `--notify-on-complete` callback BEFORE handing the prompt to the
	// renderer: the renderer can spawn the agent process before this handler's
	// promise resolves, and an entry registered after that spawn would sit
	// unarmed until it timed out. Cancelled below if the dispatch is rejected.
	let sendCallbackId: string | undefined;
	if (typeof message.notifyOnComplete === 'string' && message.notifyOnComplete) {
		if (!requestedTabId) {
			reject('--notify-on-complete requires an explicit target tab', 'INVALID_OPTIONS');
			return;
		}
		const armed = armDispatchCallback(ctx, message, {
			agentId: sessionId,
			tabId: requestedTabId,
			prompt: effectiveCommand,
			isNewTab: false,
		});
		if (armed.error) {
			reject(armed.error, 'INVALID_OPTIONS');
			return;
		}
		sendCallbackId = armed.callbackId;
	}
	const cancelArmedCallback = () => {
		if (sendCallbackId) getDispatchCallbackRegistry()?.cancel(sendCallbackId);
	};

	// Route ALL commands through the renderer for consistent handling
	// The renderer handles both AI and terminal modes, updating UI and state
	// Pass clientInputMode so renderer uses the web's intended mode
	if (ctx.callbacks.executeCommand) {
		ctx.callbacks
			.executeCommand(
				sessionId,
				effectiveCommand,
				clientInputMode,
				requestedTabId,
				force,
				images,
				background,
				ifLastMessageId
			)
			.then(({ accepted: success, reason }) => {
				if (!success) cancelArmedCallback();
				ctx.send(client, {
					type: 'command_result',
					success,
					sessionId,
					...(resolvedTabId ? { tabId: resolvedTabId } : {}),
					...(success && sendCallbackId ? { callbackId: sendCallbackId } : {}),
					...(success
						? {}
						: reason === LAST_MESSAGE_CHANGED_REASON
							? {
									error: `Nothing was sent: the tab has moved on from message ${ifLastMessageId} (it has a newer message, or a turn is running)`,
									code: 'LAST_MESSAGE_CHANGED',
								}
							: {
									error:
										'Maestro declined the dispatch: the target tab is mid-turn (use --queue to wait, or --force with allowConcurrentSend), the tab no longer exists, or the agent cannot take a remote prompt',
									code: 'DISPATCH_REFUSED',
								}),
					requestId: message.requestId,
				});
				if (!success) {
					logger.warn(
						`[Web Command] ${mode} command rejected for session ${sessionId}`,
						LOG_CONTEXT
					);
				} else if (isAiMode) {
					noteDispatchDelegation(ctx, message, {
						targetSessionId: sessionId,
						targetTabId: requestedTabId,
						prompt: effectiveCommand,
					});
				}
			})
			.catch((error) => {
				cancelArmedCallback();
				// Report only. reportHandlerError would also send an error frame carrying this
				// requestId; the CLI client rejects on it, and the typed command_result below
				// would then complete the next pending request by type.
				captureException(error instanceof Error ? error : new Error(String(error)), {
					extra: {
						area: 'web-server',
						handler: 'send_command',
						sessionId,
						mode,
						requestId: message.requestId,
					},
				});
				reject(
					`Failed to execute command: ${error instanceof Error ? error.message : String(error)}`,
					'COMMAND_FAILED'
				);
			});
	} else {
		cancelArmedCallback();
		reject('Command execution not configured', 'COMMAND_FAILED');
	}
}

/**
 * Handle switch_mode message - switch between AI and terminal mode
 *
 * When switching to terminal mode, spawns a dedicated PTY process for the web client
 * (session ID: {sessionId}-terminal). When switching back to AI, kills it.
 */
export function handleSwitchMode(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const mode = message.mode as 'ai' | 'terminal';
	const background = readBackgroundField(message);
	logger.info(
		`[Web] Received switch_mode message: session=${sessionId}, mode=${mode}, background=${background}`,
		LOG_CONTEXT
	);

	if (!sessionId || !mode) {
		ctx.sendError(client, 'Missing sessionId or mode');
		return;
	}

	if (!ctx.callbacks.switchMode) {
		logger.warn(`[Web] switchModeCallback is not set!`, LOG_CONTEXT);
		ctx.sendError(client, 'Mode switching not configured');
		return;
	}

	// Forward to desktop's mode switching logic
	// This ensures single source of truth - desktop handles state updates and broadcasts
	logger.info(`[Web] Calling switchModeCallback for session ${sessionId}: ${mode}`, LOG_CONTEXT);
	ctx.callbacks
		.switchMode(sessionId, mode, background)
		.then(async (success) => {
			// Spawn or kill the web terminal PTY based on mode
			if (success && mode === 'terminal') {
				// Look up session CWD for the terminal working directory
				const sessionDetail = ctx.callbacks.getSessionDetail?.(sessionId);
				const cwd = sessionDetail?.cwd || process.cwd();
				try {
					const spawnResult = await ctx.callbacks.spawnTerminalForWeb?.(sessionId, { cwd });
					logger.info(
						`[Web] Terminal PTY spawn for ${sessionId}: success=${spawnResult?.success}`,
						LOG_CONTEXT
					);
					if (spawnResult?.success) {
						// Notify the web client that the PTY is ready so it can re-send
						// its current dimensions (the initial resize fired before the PTY existed)
						ctx.send(client, {
							type: 'terminal_ready',
							sessionId,
						});
					} else {
						// PTY failed to spawn - report failure so the client can roll back
						ctx.send(client, {
							type: 'mode_switch_result',
							success: false,
							sessionId,
							mode,
							error: 'Failed to spawn terminal PTY',
							requestId: message.requestId,
						});
						return;
					}
				} catch (err) {
					logger.error(`[Web] Failed to spawn terminal PTY for ${sessionId}: ${err}`, LOG_CONTEXT);
					ctx.send(client, {
						type: 'mode_switch_result',
						success: false,
						sessionId,
						mode,
						error: `Failed to spawn terminal: ${err instanceof Error ? err.message : String(err)}`,
						requestId: message.requestId,
					});
					return;
				}
			}
			// When switching back to AI, keep the terminal PTY alive so the user
			// can return to a running process (e.g. npm run dev). The PTY is only
			// killed when the session itself is removed.

			ctx.send(client, {
				type: 'mode_switch_result',
				success,
				sessionId,
				mode,
				requestId: message.requestId,
			});
			logger.debug(
				`Mode switch for session ${sessionId} to ${mode}: ${success ? 'success' : 'failed'}`,
				LOG_CONTEXT
			);
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to switch mode: ${error.message}`);
		});
}

/**
 * Handle select_session message - select/switch to a session in desktop
 */
export function handleSelectSession(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string | undefined;
	const focus = message.focus as boolean | undefined;
	logger.info(
		`[Web] Received select_session message: session=${sessionId}, tab=${tabId || 'none'}, focus=${focus || false}`,
		LOG_CONTEXT
	);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	if (!ctx.callbacks.selectSession) {
		logger.warn(`[Web] selectSessionCallback is not set!`, LOG_CONTEXT);
		ctx.sendError(client, 'Session selection not configured');
		return;
	}

	// Forward to desktop's session selection logic (include tabId if provided)
	logger.info(
		`[Web] Calling selectSessionCallback for session ${sessionId}${tabId ? `, tab ${tabId}` : ''}`,
		LOG_CONTEXT
	);
	ctx.callbacks
		.selectSession(sessionId, tabId, focus)
		.then((success) => {
			if (success) {
				// Subscribe client to this session's output so they receive session_output messages
				client.subscribedSessionId = sessionId;
				logger.debug(`Session ${sessionId} selected in desktop, client subscribed`, LOG_CONTEXT);
			} else {
				logger.warn(`Failed to select session ${sessionId} in desktop`, LOG_CONTEXT);
			}
			ctx.send(client, {
				type: 'select_session_result',
				success,
				sessionId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to select session: ${error.message}`);
		});
}

/**
 * Handle cross_agent_ask - consult another agent and return its answer
 * (`maestro-cli ask`).
 *
 * Deliberately NOT a variant of `send_command`. A dispatch writes into the
 * target's active tab, which is whatever conversation the human has open there;
 * a consult opens a hidden tab of its own and answers the caller. The busy
 * guard `send_command` applies is also absent on purpose: a consult spawns its
 * own ephemeral process, so a target mid-turn can answer without either turn
 * disturbing the other.
 */
export function handleCrossAgentAsk(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const targetSessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const question = typeof message.question === 'string' ? message.question : '';
	const fromSessionId =
		typeof message.fromSessionId === 'string' ? message.fromSessionId : undefined;
	// The asking agent's own tab, stamped into its shell at spawn. Lets the
	// renderer put the consult pill in the conversation that asked.
	const fromTabId = typeof message.fromTabId === 'string' ? message.fromTabId : undefined;
	const withContext = message.withContext === true;
	// `ask --btw`: answer from a throwaway fork of the target's tab instead.
	const sideQuestion = message.sideQuestion === true;
	const targetTabId = typeof message.targetTabId === 'string' ? message.targetTabId : undefined;
	const timeoutMs =
		typeof message.timeoutMs === 'number' && Number.isFinite(message.timeoutMs)
			? Math.min(Math.max(message.timeoutMs, MIN_CONSULT_TIMEOUT_MS), MAX_CONSULT_TIMEOUT_MS)
			: DEFAULT_CONSULT_TIMEOUT_MS;

	const reply = (payload: Record<string, unknown>) => {
		ctx.send(client, {
			type: 'cross_agent_ask_result',
			sessionId: targetSessionId,
			requestId: message.requestId,
			...payload,
		});
	};

	if (!targetSessionId || !question.trim()) {
		reply({ success: false, error: 'Missing target agent or question' });
		return;
	}
	if (!ctx.callbacks.getSessionDetail?.(targetSessionId)) {
		reply({ success: false, error: 'Agent not found' });
		return;
	}
	if (!ctx.callbacks.consultAgent) {
		reply({ success: false, error: 'Cross-agent consults are not configured' });
		return;
	}

	// Metadata only at info level: a consult question can carry proprietary code
	// or secrets, exactly like a dispatched prompt.
	logger.info(
		`[Web Ask] ${sideQuestion ? 'Side question' : 'Consult'} | Target: ${targetSessionId} | From: ${fromSessionId ?? 'unattributed'} | Context: ${withContext ? 'yes' : 'no'} | Timeout: ${timeoutMs}ms | QuestionLength: ${question.length}`,
		LOG_CONTEXT
	);

	ctx.callbacks
		.consultAgent({
			targetSessionId,
			question,
			fromSessionId,
			...(fromTabId ? { fromTabId } : {}),
			withContext,
			...(sideQuestion ? { sideQuestion } : {}),
			...(targetTabId ? { targetTabId } : {}),
			timeoutMs,
		})
		.then((result) => reply({ ...result }))
		.catch((error) => {
			ctx.reportHandlerError(
				client,
				error,
				'cross_agent_ask',
				{ sessionId: targetSessionId, requestId: message.requestId },
				'Failed to consult agent'
			);
		});
}
