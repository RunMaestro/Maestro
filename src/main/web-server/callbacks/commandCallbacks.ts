import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createRendererBridge } from './remoteRequest';
import type { ConsultAgentResult } from '../types';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import { snapshotAiTurnProcesses, waitForAiTurnsToExit } from '../../utils/agent-busy';
import {
	INTERRUPT_TURN_EXIT_WAIT_MS,
	INTERRUPT_TURN_RENDERER_TIMEOUT_MS,
	interruptTurnFailure,
	parseInterruptTurnResult,
} from '../../../shared/turnInterrupt';

/**
 * The renderer's answer to a `remote:executeCommand` send: did it accept the
 * command for execution? `timedOut` distinguishes "the renderer said no" from
 * "the renderer never answered" (a renderer too old to send a receipt, or a
 * wedged one) so the two can be logged apart.
 */
interface RemoteCommandReceipt {
	accepted: boolean;
	reason?: string;
	timedOut?: boolean;
	/** Accepted, and a hosted agent's host queued it behind the running turn. */
	queued?: { itemId: string; position: number };
}

/** The longest host queue item id a receipt may carry (ids are UUIDs; this bounds a bad one). */
const MAX_RECEIPT_ITEM_ID_CHARS = 200;

/** A receipt's `queued` field, checked: an item id and a 1-based position, or nothing. */
function parseReceiptQueued(raw: unknown): RemoteCommandReceipt['queued'] {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const { itemId, position } = raw as { itemId?: unknown; position?: unknown };
	if (typeof itemId !== 'string' || !itemId || itemId.length > MAX_RECEIPT_ITEM_ID_CHARS) {
		return undefined;
	}
	if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 1) {
		return undefined;
	}
	return { itemId, position };
}

/** How long to wait for the renderer's delivery receipt before giving up.
 *  Bounded so a hung renderer cannot wedge a CLI `dispatch` call. */
const REMOTE_COMMAND_RECEIPT_TIMEOUT_MS = 3000;

/**
 * Reduce a receipt reason to its leading code for logging.
 *
 * Reasons are shaped `code` or `code:detail`, and the detail half can carry
 * remote input or an error string with paths in it. This log line is persisted
 * at warn level, so only the code - a fixed vocabulary the renderer chooses
 * from - is written (CWE-532, review of PR #1357). The detail is dropped
 * rather than truncated: half a secret is still a secret.
 */
function receiptReasonCode(reason: string | undefined): string {
	if (!reason) return 'no reason given';
	const code = reason.split(':', 1)[0].trim();
	// Guard against a reason that is entirely detail (leading colon) or that
	// smuggles whitespace/punctuation in place of a code.
	return /^[a-z0-9-]+$/i.test(code) ? code : 'unrecognized-reason';
}

function parseRemoteCommandReceipt(raw: unknown): RemoteCommandReceipt {
	if (typeof raw === 'object' && raw !== null && 'accepted' in raw) {
		const receipt = raw as { accepted: unknown; reason?: unknown; queued?: unknown };
		if (typeof receipt.accepted === 'boolean') {
			const queued = receipt.accepted ? parseReceiptQueued(receipt.queued) : undefined;
			return {
				accepted: receipt.accepted,
				reason: typeof receipt.reason === 'string' ? receipt.reason : undefined,
				...(queued ? { queued } : {}),
			};
		}
	}
	return { accepted: false, reason: 'malformed-receipt' };
}

/**
 * Narrow the renderer's consult reply. An older renderer that does not know the
 * channel simply never answers and the timeout fallback applies; a malformed
 * answer is reported as a failure rather than passed through as a truthy object,
 * so the calling agent never treats "no answer" as an answer.
 */
export function parseConsultAgentResult(raw: unknown): ConsultAgentResult {
	if (typeof raw !== 'object' || raw === null) {
		return { success: false, error: 'malformed-consult-result' };
	}
	const r = raw as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
	return {
		success: r.success === true,
		answer: str(r.answer),
		error: str(r.error),
		canceled: r.canceled === true,
		targetAgentName: str(r.targetAgentName),
		targetTabId: str(r.targetTabId),
	};
}

export function registerCommandCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'getMainWindow' | 'getWindowForSession' | 'sessionsStore' | 'getProcessManager'
	>
): void {
	const { getMainWindow, getWindowForSession, sessionsStore, getProcessManager } = deps;
	const resolveSessionWindow = (sessionId: string) =>
		getWindowForSession?.(sessionId) ?? getMainWindow();
	const sessionBridge = (sessionId: string) =>
		createRendererBridge(() => resolveSessionWindow(sessionId));

	server.registerCallbacks({
		// Forward AI commands to the renderer, ensuring single source of truth.
		executeCommand: async (
			sessionId: string,
			command: string,
			inputMode?: 'ai' | 'terminal',
			tabId?: string,
			force?: boolean,
			images?: string[],
			background?: boolean,
			mentionRouting?: MentionRouting,
			requireDeliveryReceipt?: boolean,
			pianolaDispatchId?: string,
			ifLastMessageId?: string
		) => {
			const targetWindow = resolveSessionWindow(sessionId);
			if (!targetWindow) {
				logger.warn('No owning window is available for executeCommand', 'WebServer');
				return { accepted: false, reason: 'window-unavailable' };
			}

			const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
			const session = sessions.find((s) => s.id === sessionId);
			const agentSessionId = session?.agentSessionId || 'none';

			// Log metadata only at info level; full prompt goes to debug only.
			logger.info(
				`[Web → Renderer] Forwarding command | Maestro: ${sessionId} | Claude: ${agentSessionId} | Mode: ${inputMode || 'auto'} | Tab: ${tabId || 'active'} | Force: ${force ? 'yes' : 'no'} | Focus: ${background ? 'no' : 'yes'} | Images: ${images?.length ?? 0} | CommandLength: ${command.length}`,
				'WebServer'
			);
			logger.debug(
				`[Web → Renderer] Command preview (truncated): ${command.substring(0, 100)}`,
				'WebServer'
			);
			if (!isWebContentsAvailable(targetWindow)) {
				logger.warn('webContents is not available for executeCommand', 'WebServer');
				return { accepted: false, reason: 'window-unavailable' };
			}
			const receipt = await sessionBridge(sessionId).request<RemoteCommandReceipt>(
				'executeCommand',
				'remote:executeCommand',
				{
					fallback: { accepted: false, reason: 'renderer-timeout', timedOut: true },
					timeoutMs: REMOTE_COMMAND_RECEIPT_TIMEOUT_MS,
					parse: parseRemoteCommandReceipt,
					args: [
						sessionId,
						command,
						inputMode,
						tabId,
						force,
						images,
						background,
						mentionRouting,
						pianolaDispatchId,
						ifLastMessageId,
					],
				}
			);
			if (!receipt.accepted) {
				logger.warn(
					receipt.timedOut
						? `[Web → Renderer] No delivery receipt within ${REMOTE_COMMAND_RECEIPT_TIMEOUT_MS}ms for session ${sessionId} - reporting dispatch as failed`
						: `[Web → Renderer] Renderer rejected command for session ${sessionId}: ${receiptReasonCode(receipt.reason)}`,
					'WebServer'
				);
			}
			// A missing/malformed receipt says nothing about delivery. Scoped
			// callers preserve the durable intent when this throws.
			if (requireDeliveryReceipt && (receipt.timedOut || receipt.reason === 'malformed-receipt')) {
				throw new Error('Renderer delivery outcome unknown');
			}
			return {
				accepted: receipt.accepted,
				reason: receipt.reason,
				...(receipt.queued
					? {
							queued: { itemId: receipt.queued.itemId, queuePosition: receipt.queued.position },
						}
					: {}),
			};
		},

		// Cross-agent consult (`maestro-cli ask`).
		consultAgent: async (params) => {
			logger.info(
				`[Web \u2192 Renderer] Forwarding consult | Target: ${params.targetSessionId} | From: ${params.fromSessionId ?? 'unattributed'} | QuestionLength: ${params.question.length}`,
				'WebServer'
			);
			return sessionBridge(params.targetSessionId).request<ConsultAgentResult>(
				'consultAgent',
				'remote:crossAgentAsk',
				{
					unavailableFallback: { success: false, error: 'No Maestro window is available' },
					fallback: {
						success: false,
						error: `The consulted agent did not answer within ${Math.round(params.timeoutMs / 1000)}s`,
					},
					timeoutMs: params.timeoutMs,
					parse: parseConsultAgentResult,
					args: [
						{
							targetSessionId: params.targetSessionId,
							question: params.question,
							fromSessionId: params.fromSessionId,
							fromTabId: params.fromTabId,
							withContext: params.withContext,
							sideQuestion: params.sideQuestion,
							targetTabId: params.targetTabId,
							// The same moment this wait gives up, so a consult still queued behind
							// another one cannot start for a caller that has gone.
							startBefore: Date.now() + params.timeoutMs,
							transcript: params.transcript,
							fromAgentName: params.fromAgentName,
							askerKey: params.askerKey,
							handoffAnswer: params.handoffAnswer,
						},
					],
				}
			);
		},

		// A dispatch run from an agent's own shell names its caller.
		noteAgentDelegation: (notice) => {
			sessionBridge(notice.fromSessionId).send(
				'noteAgentDelegation',
				'remote:agentDelegation',
				notice
			);
		},

		// Stop a running turn through the desktop's own Stop (`interruptTurn()`).
		interruptSession: async (sessionId: string, tabId?: string) => {
			const scopeTabId = tabId ?? null;
			const processManager = getProcessManager();
			const liveBefore = snapshotAiTurnProcesses(processManager, sessionId, scopeTabId);
			logger.debug(
				`Forwarding interrupt to renderer | session=${sessionId} | tab=${tabId ?? 'all'}`,
				'WebServer'
			);
			const result = await sessionBridge(sessionId).request('interrupt', 'remote:interrupt', {
				args: [sessionId, scopeTabId],
				parse: (raw) => parseInterruptTurnResult(raw, sessionId, scopeTabId),
				unavailableFallback: interruptTurnFailure(
					sessionId,
					scopeTabId,
					'RENDERER_UNAVAILABLE',
					'No Maestro window owns this agent'
				),
				fallback: interruptTurnFailure(
					sessionId,
					scopeTabId,
					'RENDERER_TIMEOUT',
					'The Maestro window did not answer the interrupt in time'
				),
				timeoutMs: INTERRUPT_TURN_RENDERER_TIMEOUT_MS,
			});
			if (!result.success) return result;
			return {
				...result,
				exited: await waitForAiTurnsToExit(processManager, liveBefore, INTERRUPT_TURN_EXIT_WAIT_MS),
			};
		},

		switchMode: async (sessionId: string, mode: 'ai' | 'terminal', background?: boolean) => {
			logger.info(
				`[Web→Desktop] Mode switch callback invoked: session=${sessionId}, mode=${mode}`,
				'WebServer'
			);
			return sessionBridge(sessionId).send(
				'switchMode',
				'remote:switchMode',
				sessionId,
				mode,
				background === true
			);
		},

		selectSession: async (sessionId: string, tabId?: string, focus?: boolean) => {
			logger.info(
				`[Web→Desktop] Session select callback invoked: session=${sessionId}, tab=${tabId || 'none'}, focus=${focus || false}`,
				'WebServer'
			);
			const targetWindow = resolveSessionWindow(sessionId);
			if (!targetWindow) {
				logger.warn('No owning window is available for selectSession', 'WebServer');
				return false;
			}
			if (!isWebContentsAvailable(targetWindow)) {
				logger.warn('webContents is not available for selectSession', 'WebServer');
				return false;
			}
			if (focus) {
				targetWindow.show();
				targetWindow.focus();
			}
			targetWindow.webContents.send('remote:selectSession', sessionId, tabId);
			return true;
		},
	});
}
