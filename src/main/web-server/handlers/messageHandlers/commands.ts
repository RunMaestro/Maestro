/**
 * Commands domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: send_command, switch_mode,
 * interrupt_turn, select_session, cross_agent_ask, cross_agent_cancel.
 */

import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { readBackgroundField } from '../../../../shared/focusPlacement';
import { parseConsultChain } from '../../../../shared/consultBudget';
import { getDispatchCallbackRegistry } from '../../../dispatch-callbacks';
import {
	armDispatchCallback,
	dispatchCallbackAckFields,
	hasNotifyOnComplete,
	wantsDispatchCallback,
} from './dispatchCallbacks';
import { noteDispatchDelegation } from './agentDelegation';
import {
	getSessionMetadata,
	hostRequestRefusal,
	LOG_CONTEXT,
	type MessageHandlerFn,
} from './shared';
import { interruptTurnFailure } from '../../../../shared/turnInterrupt';
import { parseMentionRoutingField } from '../../../../shared/crossAgentContext';
import {
	HOST_CANNOT_GUARD_REASON,
	hostRefusalMessage,
} from '../../../../shared/federationCommands';
import { LAST_MESSAGE_CHANGED_REASON } from '../../../../shared/sessionHistoryMessages';
import {
	parseWireAgentName,
	parseWireAskerKey,
	parseWireHandoffAnswer,
	parseWireTranscript,
	remoteAskerConsultKey,
} from '../../../../shared/crossAgentTypes';
import { isAgentRunAskerKey } from '../../../../shared/maestro-lib/client/agent-run';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';

import { getSettingsStore } from '../../../stores';
import * as pianolaStore from '../../../pianola/pianola-store-main';
import {
	deliverPianolaScopeDecision,
	requireJudgeAnswers,
	resolvePianolaDecision,
} from '../../../pianola/pianola-decisions';
import { driveHandedTurn } from '../../../pianola/pianola-driver-host';
import { updatePianolaDecision } from '../../../../shared/pianola/pianola-decision-lifecycle';
import { readCallerMessageFields } from '../../../../shared/agentDelegation';
import { dispatchSupervision } from './dispatchSupervision';
import { isPianolaScopeId } from '../../../../shared/pianola/pianola-scope';
import { newTabAdmission } from './tabs';
import { generateUUID } from '../../../../shared/uuid';

/** Scope delivery never falls back to unguarded send_command on older hosts. */
export async function handlePianolaScopeReply(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	let result;
	try {
		if (!client.cli) throw new Error('Scope admission requires the native CLI');
		const flags = getSettingsStore().get('encoreFeatures', {}) as Record<string, boolean>;
		if (flags.pianola !== true) throw new Error('Pianola disabled');
		if (typeof message.answer !== 'string' || !message.answer.trim())
			throw new Error('Decision message unavailable');
		const raw = message.guard as Record<string, unknown> | undefined;
		if (!raw || raw.agentId !== message.sessionId || raw.tabId !== message.tabId)
			throw new Error('Scope recipient mismatch');
		result = await deliverPianolaScopeDecision(
			ctx.callbacks,
			raw,
			message.answer,
			message.judgment === true
		);
		const { decisionId } = raw;
		if (
			result.status === 'accepted' &&
			typeof decisionId === 'string' &&
			pianolaStore.readDecisions().some((record) => record.id === decisionId && !!record.drive)
		)
			driveHandedTurn(ctx.callbacks, decisionId);
	} catch (error) {
		result = {
			status: 'rejected',
			error: error instanceof Error ? error.message : 'Scope admission failed',
		};
		const raw = message.guard as Record<string, unknown> | undefined;
		const record =
			client.cli && raw
				? pianolaStore
						.readDecisions()
						.find(
							(candidate) =>
								candidate.id === raw.decisionId &&
								candidate.agentId === message.sessionId &&
								candidate.tabId === message.tabId
						)
				: undefined;
		if (record?.lifecycle?.delivery === 'intent') {
			if (record.deliveryStatus === 'admitted')
				result = {
					status: 'unknown',
					error: 'Native admission was recorded; reconcile before retrying',
				};
			await pianolaStore.appendDecisionAsync(
				updatePianolaDecision(
					record,
					{
						delivery: result.status === 'unknown' ? 'unknown' : 'rejected',
						status:
							result.status !== 'unknown' && record.lifecycle.phase === 'judgment'
								? 'waiting_human'
								: 'blocked',
						nextActor:
							result.status !== 'unknown' && record.lifecycle.phase === 'judgment'
								? 'human'
								: 'operator',
						nextAction: result.error,
					},
					new Date().toISOString()
				)
			);
		}
	}
	ctx.send(client, { type: 'pianola_scope_reply_result', ...result, requestId: message.requestId });
}

/** CLI answers are attributable only to the configured manager and its bound tab. */
export async function handlePianolaDecisionResolve(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	try {
		if (!client.cli) throw new Error('Manager resolution requires the native CLI');
		const flags = getSettingsStore().get('encoreFeatures', {}) as Record<string, boolean>;
		if (flags.pianola !== true) throw new Error('Pianola disabled');
		const caller = readCallerMessageFields(message);
		if (!caller?.fromTabId) throw new Error('Manager agent and tab identity required');
		// A question handed over before the switch went off must not still be answered.
		if (message.answer !== undefined) requireJudgeAnswers();
		const result = await resolvePianolaDecision(ctx.callbacks, message, {
			kind: 'manager',
			agentId: caller.fromSessionId,
			tabId: caller.fromTabId,
		});
		ctx.send(client, {
			type: 'pianola_decision_resolve_result',
			...result,
			success: result.status === 'accepted',
			requestId: message.requestId,
		});
	} catch (error) {
		const record = pianolaStore
			.readDecisions()
			.find((candidate) => candidate.id === message.decisionId);
		const uncertain =
			record?.deliveryStatus === 'admitted' &&
			record.lifecycle?.phase === 'answer' &&
			(record.lifecycle.delivery === 'intent' || record.lifecycle.delivery === 'unknown');
		ctx.send(client, {
			type: 'pianola_decision_resolve_result',
			success: false,
			status: uncertain ? 'unknown' : 'rejected',
			error: error instanceof Error ? error.message : 'Decision resolution failed',
			requestId: message.requestId,
		});
	}
}

/**
 * Timeout bounds for a cross-agent consult. A consult spawns a whole agent turn,
 * so the floor is generous and the ceiling is an hour - past that the caller has
 * almost certainly gone away and the process is better killed than awaited.
 */
const MIN_CONSULT_TIMEOUT_MS = 10_000;
const MAX_CONSULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_CONSULT_TIMEOUT_MS = 10 * 60 * 1000;

/** What a refused dispatch tells its caller, from the renderer's receipt reason. */
function dispatchRefusal(
	reason: string | undefined,
	ifLastMessageId: string | undefined
): { error: string; code: string } {
	if (reason === LAST_MESSAGE_CHANGED_REASON) {
		return {
			error: `Nothing was sent: the tab has moved on from message ${ifLastMessageId} (it has a newer message, or a turn is running)`,
			code: 'LAST_MESSAGE_CHANGED',
		};
	}
	if (reason === HOST_CANNOT_GUARD_REASON) {
		return {
			error:
				"Nothing was sent: this agent is hosted, and its host cannot check the tab's last message, so --if-last-message is not available for it",
			code: 'UNSUPPORTED',
		};
	}
	const hostSaid = hostRefusalMessage(reason);
	if (hostSaid) return { error: `Nothing was sent: ${hostSaid}`, code: 'DISPATCH_REFUSED' };
	return {
		error:
			'Maestro declined the dispatch: the target tab is mid-turn (use --queue to wait, or --force with allowConcurrentSend), the tab no longer exists, or the agent cannot take a remote prompt',
		code: 'DISPATCH_REFUSED',
	};
}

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
	// The place in a consult chain `maestro-cli dispatch` admitted this prompt
	// at. The CLI has already spent for it; here it only has to reach the turn
	// the prompt starts, which the renderer spawns. Anything that is not a chain
	// reads as none.
	const consultChain = parseConsultChain(message.consultChain);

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

	// `dispatch --routing`: a routing the caller named but that is not one is
	// refused, never dropped, so the prompt cannot run on the wording's routing
	// behind a caller who asked for another.
	const routingField = parseMentionRoutingField(message.mentionRouting);
	if (!routingField.ok) {
		reject(routingField.error, 'INVALID_OPTIONS');
		return;
	}
	const mentionRouting = routingField.routing;

	const guarded = message.type === 'send_command_if_last_message';
	const ifLastMessageId =
		guarded && typeof message.ifLastMessageId === 'string' ? message.ifLastMessageId : undefined;
	if (guarded && (!ifLastMessageId || !requestedTabId)) {
		reject('A guarded send requires a tab id and a message id', 'INVALID_OPTIONS');
		return;
	}

	// Get session details to check state and determine how to handle
	const sessionDetail = getSessionMetadata(ctx, sessionId);
	if (!sessionDetail) {
		reject(`Session not found: ${sessionId}`, 'SESSION_NOT_FOUND');
		return;
	}

	const dispatchId = typeof message.dispatchId === 'string' ? message.dispatchId : generateUUID();
	const priorDispatch = isPianolaScopeId(dispatchId)
		? pianolaStore.readDispatchAdmission(dispatchId)
		: undefined;

	// Use client's inputMode if provided, otherwise fall back to server state
	const effectiveMode = clientInputMode || sessionDetail.inputMode;
	const isAiMode = effectiveMode === 'ai';
	const coverage =
		clientInputMode === 'terminal'
			? { managed: false, receipt: undefined, error: undefined }
			: dispatchSupervision(
					ctx,
					client,
					sessionId,
					dispatchId,
					requestedTabId ?? priorDispatch?.targetTabId ?? sessionDetail.activeTabId
				);
	// No agent-level busy guard here. A busy AGENT only means some tab of it
	// is working; an idle tab beside it takes its own turn in parallel, the way
	// the desktop's tabs do. Only a busy TARGET tab is refused, and the renderer
	// decides that (see handleRemoteCommand) because this snapshot has no
	// per-tab state.
	//
	// Supervised (Pianola-managed) dispatch is the exception: its admission
	// enrolls the target before the renderer sees the prompt, and the release
	// step refuses a busy agent anyway, so a busy agent is refused here, before
	// anything is enrolled. A reconcile of an admission already on record
	// (`priorDispatch`) is never refused: it answers with the recorded outcome.
	if (coverage.managed && !priorDispatch && sessionDetail.state === 'busy' && !force) {
		reject('Session is busy - please wait for the current operation to complete', 'SESSION_BUSY');
		logger.debug(`Supervised command rejected - session ${sessionId} is busy`, LOG_CONTEXT);
		return;
	}
	if (sessionDetail.state === 'busy' && force) {
		logger.info(`[Web Command] Force-dispatching to busy session ${sessionId}`, LOG_CONTEXT);
	}

	if (coverage.managed) {
		const targetTabId = requestedTabId ?? priorDispatch?.targetTabId ?? sessionDetail.activeTabId;
		if (coverage.error || !targetTabId || !isAiMode) {
			ctx.send(client, {
				type: 'command_result',
				success: false,
				sessionId,
				dispatchId,
				admission: coverage.receipt,
				error: coverage.error ?? 'DispatchTargetUnavailable',
				requestId: message.requestId,
			});
			return;
		}
		void newTabAdmission(ctx)
			.runExisting(
				client,
				{
					dispatchId,
					targetAgentId: sessionId,
					targetTabId,
					prompt: effectiveCommand,
					background,
					hidden: false,
					images,
					consultChain,
					mentionRouting,
					...(ifLastMessageId ? { ifLastMessageId } : {}),
				},
				(tabId) => {
					const armed = armDispatchCallback(ctx, message, {
						agentId: sessionId,
						tabId,
						prompt: effectiveCommand,
						isNewTab: false,
					});
					if (armed.error) throw new Error(armed.error);
					return armed.callbackId;
				}
			)
			.then(({ receipt, callbackId, refusal }) => {
				ctx.send(client, {
					type: 'command_result',
					success: receipt.outcome === 'accepted',
					sessionId,
					tabId: receipt.targetTabId,
					dispatchId,
					admission: receipt,
					unknown: receipt.outcome === 'unknown',
					...(refusal && ifLastMessageId ? dispatchRefusal(refusal, ifLastMessageId) : {}),
					...dispatchCallbackAckFields(callbackId),
					requestId: message.requestId,
				});
				if (receipt.outcome === 'rejected' && callbackId)
					getDispatchCallbackRegistry()?.cancel(callbackId);
				if (receipt.outcome === 'accepted')
					noteDispatchDelegation(ctx, message, {
						targetSessionId: sessionId,
						targetTabId: receipt.targetTabId,
						prompt: effectiveCommand,
					});
			})
			.catch((error) =>
				ctx.send(client, {
					type: 'command_result',
					success: false,
					sessionId,
					dispatchId,
					error: error instanceof Error ? error.message : 'DispatchAdmissionFailed',
					requestId: message.requestId,
				})
			);
		return;
	}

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
	// An Auto Run task's dispatch is tracked the same way, but only with a tab
	// to correlate on: without one it is handed over untracked, never refused.
	if (wantsDispatchCallback(message) && (requestedTabId || hasNotifyOnComplete(message))) {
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
				consultChain,
				mentionRouting,
				...((ifLastMessageId ? [undefined, undefined, ifLastMessageId] : []) as [
					undefined?,
					undefined?,
					string?,
				])
			)
			.then(({ accepted: success, reason, queued }) => {
				if (!success) cancelArmedCallback();
				// A hosted agent's host queued it behind the running turn: say so, as a headless
				// host's own reply does, so the CLI prints what happened.
				ctx.send(client, {
					type: 'command_result',
					success,
					sessionId,
					...(queued
						? { queued: true, itemId: queued.itemId, queuePosition: queued.queuePosition }
						: {}),
					...(coverage.receipt
						? {
								dispatchId,
								admission: { ...coverage.receipt, outcome: success ? 'accepted' : 'rejected' },
							}
						: {}),
					...(resolvedTabId ? { tabId: resolvedTabId } : {}),
					...(success ? dispatchCallbackAckFields(sendCallbackId) : {}),
					...(success ? {} : dispatchRefusal(reason, ifLastMessageId)),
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
				const sessionDetail = getSessionMetadata(ctx, sessionId);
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
 * Handle interrupt_turn message - stop a running turn (`maestro-cli interrupt`).
 *
 * No `tabId` is the agent-level Stop the desktop pill runs (every busy tab);
 * a `tabId` narrows it to that tab. The reply is the renderer's
 * `InterruptTurnResult` plus main's `exited` read of the process table, so the
 * caller knows whether anything ran and whether it has stopped. A call with
 * nothing to stop succeeds with `wasBusy: false`.
 */
export function handleInterruptTurn(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const tabId = typeof message.tabId === 'string' && message.tabId ? message.tabId : undefined;

	const reply = (payload: Record<string, unknown>) => {
		ctx.send(client, { type: 'interrupt_turn_result', ...payload, requestId: message.requestId });
	};

	if (!sessionId) {
		reply({ success: false, error: 'Missing sessionId' });
		return;
	}
	if (!ctx.callbacks.interruptSession) {
		reply({
			...interruptTurnFailure(
				sessionId,
				tabId ?? null,
				'RENDERER_UNAVAILABLE',
				'Interrupting a turn is not configured'
			),
		});
		return;
	}

	logger.info(
		`[Web] Received interrupt_turn: session=${sessionId}, tab=${tabId ?? 'all'}`,
		LOG_CONTEXT
	);
	ctx.callbacks
		.interruptSession(sessionId, tabId)
		.then((result) => reply({ ...result }))
		.catch((error) => {
			ctx.reportHandlerError(
				client,
				error,
				'interrupt_turn',
				{ sessionId, tabId, requestId: message.requestId },
				'Failed to interrupt turn'
			);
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
	// The consulted agent's place in a consult chain, admitted and paid for by
	// `maestro-cli ask`. Anything that is not a chain reads as none.
	const consultChain = parseConsultChain(message.consultChain);
	// `ask --btw`: answer from a throwaway fork of the target's tab instead.
	const sideQuestion = message.sideQuestion === true;
	const targetTabId = typeof message.targetTabId === 'string' ? message.targetTabId : undefined;
	// An asker on another machine (a consult of a hosted agent): its own context, name, and hand-off.
	const transcript = parseWireTranscript(message.transcript);
	const fromAgentName = parseWireAgentName(message.fromAgentName);
	const handoffAnswer = parseWireHandoffAnswer(message.handoffAnswer);
	const askerKey = parseWireAskerKey(message.askerKey);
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
	if (!getSessionMetadata(ctx, targetSessionId)) {
		reply({ success: false, error: 'Agent not found' });
		return;
	}
	// One unattended turn for another machine, not a consult: no tab, and its own permission.
	if (message.agentRun !== undefined && message.agentRun !== null) {
		const refusal = hostRequestRefusal(client);
		if (refusal) {
			reply({ success: false, error: refusal });
			return;
		}
		void import('../../../federation/host-agent-runs')
			.then(({ answerAgentRunAsk }) => answerAgentRunAsk(message))
			.then(reply)
			.catch((error) => {
				ctx.reportHandlerError(
					client,
					error,
					'cross_agent_ask',
					{ sessionId: targetSessionId, requestId: message.requestId },
					'Failed to run the agent'
				);
			});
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
			...(transcript ? { transcript } : {}),
			...(fromAgentName ? { fromAgentName } : {}),
			...(askerKey ? { askerKey } : {}),
			...(handoffAnswer !== undefined ? { handoffAnswer } : {}),
			timeoutMs,
			...(consultChain ? { consultChain } : {}),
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

/**
 * Handle cross_agent_cancel - Stop on an asker on another machine (a consult of a hosted agent).
 *
 * Its consults run here keyed on its asker key (`remoteAskerConsultKey`), so only those stop: a key
 * that is not one stops nothing, never the stand-in tab other askers share. Each ends as a stopped
 * consult on its consult tab and in History, as Stop on a local asker ends the consults it started.
 */
export async function handleCrossAgentCancel(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (payload: Record<string, unknown>) =>
		ctx.send(client, {
			type: 'cross_agent_cancel_result',
			requestId: message.requestId,
			...payload,
		});
	const askerKey = parseWireAskerKey(message.askerKey);
	if (!askerKey) {
		reply({ success: false, error: 'The asker key is not valid.' });
		return;
	}
	try {
		if (isAgentRunAskerKey(askerKey)) {
			const { cancelAgentRunAsk } = await import('../../../federation/host-agent-runs');
			reply({ success: true, canceled: cancelAgentRunAsk(askerKey) });
			return;
		}
		const { cancelCrossAgentRequestsForSource } =
			await import('../../../cross-agent/cross-agent-router');
		const canceled = cancelCrossAgentRequestsForSource(
			remoteAskerConsultKey(askerKey).sourceSessionId
		);
		reply({ success: true, canceled });
	} catch (error) {
		ctx.reportHandlerError(
			client,
			error,
			'cross_agent_cancel',
			{ requestId: message.requestId },
			'Failed to stop the consult'
		);
	}
}

export const COMMANDS_HANDLERS: Record<string, MessageHandlerFn> = {
	pianola_decision_resolve: handlePianolaDecisionResolve,
	pianola_scope_reply: handlePianolaScopeReply,
	send_command: handleSendCommand,
	send_command_if_last_message: handleSendCommand,
	cross_agent_ask: handleCrossAgentAsk,
	cross_agent_cancel: handleCrossAgentCancel,
	switch_mode: handleSwitchMode,
	interrupt_turn: handleInterruptTurn,
	select_session: handleSelectSession,
};
