import type { PianolaQueueControl } from '../../../shared/pianola/pianola-dispatch';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { ConsultChain } from '../../../shared/consultBudget';
import { createRendererBridge } from './remoteRequest';
import {
	parseQueueSteerResult,
	QUEUE_STEER_RENDERER_TIMEOUT_MS,
	type QueueSteerResult,
} from '../../../shared/chatSteering';
import type {
	QueueSessionSnapshot,
	EnqueueCommandResult,
	EnqueueCommandFailureReason,
} from '../types';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import type { TurnAgentText, TurnOverrides } from '../../../shared/maestro-lib/client/types';

/** Known machine-readable enqueue failure causes, in the order the renderer's
 *  `remote:enqueueCommand` handler can produce them. */
const ENQUEUE_FAILURE_REASONS: readonly EnqueueCommandFailureReason[] = [
	'session-not-found',
	'tab-not-found',
	'no-ai-tabs',
];

/**
 * Narrow the renderer's `reason` field to a known cause. Anything else (an old
 * renderer that does not send one, or a value we do not recognise) becomes
 * `undefined` so callers fall back to their generic failure path rather than
 * acting on a reason they cannot interpret.
 */
function parseEnqueueFailureReason(raw: unknown): EnqueueCommandFailureReason | undefined {
	return ENQUEUE_FAILURE_REASONS.find((reason) => reason === raw);
}

/**
 * Wire renderer queue operations to the window owning each session. Keep native release and
 * durability confirmation callbacks on the main-process path; renderer replies describe
 * queue outcomes rather than native spawn proof.
 */
export function registerQueueCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'getMainWindow' | 'getWindowForSession' | 'confirmQueueItem' | 'releaseQueueItem'
	>
): void {
	const { getMainWindow, getWindowForSession } = deps;
	// Only callable from main; this is not registered in CallbackRegistry or a
	// network message handler. Admission integration will consume it separately.
	server.setReleaseQueueItemCallback(deps.releaseQueueItem);
	server.setConfirmQueueItemCallback(
		deps.confirmQueueItem ?? (async () => ({ durable: false, reason: 'store-unavailable' }))
	);

	// Each window owns its own agents' queues, so a request about ONE agent has to
	// reach the window that owns it.
	const mainBridge = createRendererBridge(getMainWindow);
	const sessionBridge = (sessionId: string) =>
		createRendererBridge(() => getWindowForSession?.(sessionId) ?? getMainWindow());

	server.registerCallbacks({
		// Round-trip the CLI's `dispatch --queue` into the renderer, which owns the
		// authoritative execution queue.
		enqueueCommand: (
			sessionId: string,
			command: string,
			inputMode?: 'ai' | 'terminal',
			tabId?: string,
			images?: string[],
			background?: boolean,
			held?: boolean,
			consultChain?: ConsultChain,
			mentionRouting?: MentionRouting,
			dispatchCallback?: boolean,
			control?: PianolaQueueControl,
			turnOverrides?: TurnOverrides,
			agentText?: TurnAgentText,
			entryId?: string,
			originHost?: string,
			automated?: boolean,
			hostedTurn?: boolean
		) =>
			sessionBridge(sessionId).request<EnqueueCommandResult>(
				'enqueueCommand',
				'remote:enqueueCommand',
				{
					fallback: { success: false },
					unavailableFallback: { success: false, error: 'Desktop window unavailable' },
					timeoutFallback: { success: false, unknown: true, error: 'Renderer did not respond' },
					timeoutMs: 5000,
					timeoutLogDetail: `for session ${sessionId}`,
					parse: (result) => {
						if (typeof result !== 'object' || result === null) return { success: false };
						const r = result as Record<string, unknown>;
						return {
							success: r.success === true,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							queued: typeof r.queued === 'boolean' ? r.queued : undefined,
							queuePosition: typeof r.queuePosition === 'number' ? r.queuePosition : undefined,
							queueLength: typeof r.queueLength === 'number' ? r.queueLength : undefined,
							itemId: typeof r.itemId === 'string' ? r.itemId : undefined,
							...(r.ran === true ? { ran: true } : {}),
							...(r.answered === true ? { answered: true } : {}),
							error: typeof r.error === 'string' ? r.error : undefined,
							reason: parseEnqueueFailureReason(r.reason),
						};
					},
					send: (win, responseChannel) =>
						win.webContents.send(
							'remote:enqueueCommand',
							sessionId,
							command,
							responseChannel,
							inputMode,
							tabId,
							images,
							background,
							held,
							consultChain,
							mentionRouting,
							dispatchCallback,
							// Positional: overrides follow `control`, agent-only text follows
							// overrides, entry id follows agent-only text, then the sender's
							// computer, its automated mark, and the hosted-turn mark; a slot before a sent
							// one is sent as undefined.
							...(control || turnOverrides || agentText || entryId || originHost || hostedTurn
								? [control]
								: []),
							...(turnOverrides || agentText || entryId || originHost || hostedTurn
								? [turnOverrides]
								: []),
							...(agentText || entryId || originHost || hostedTurn ? [agentText] : []),
							...(entryId || originHost || hostedTurn ? [entryId] : []),
							...(originHost || hostedTurn ? [originHost] : []),
							...((originHost && automated) || hostedTurn
								? [originHost && automated ? true : undefined]
								: []),
							...(hostedTurn ? [true] : [])
						),
				}
			),

		// Round-trip `maestro-cli queue list` into the renderer.
		listQueue: (sessionId?: string) =>
			mainBridge.request<{ success: boolean; queues: QueueSessionSnapshot[]; error?: string }>(
				'listQueue',
				'remote:listQueue',
				{
					args: [sessionId],
					fallback: { success: false, queues: [] },
					unavailableFallback: { success: false, queues: [], error: 'Desktop window unavailable' },
					timeoutFallback: { success: false, queues: [], error: 'Renderer did not respond' },
					timeoutMs: 5000,
					parse: (result) => {
						if (typeof result !== 'object' || result === null)
							return { success: false, queues: [] };
						const r = result as Record<string, unknown>;
						const queues = (Array.isArray(r.queues) ? r.queues : []) as QueueSessionSnapshot[];
						return {
							success: r.success === true,
							queues,
							error: typeof r.error === 'string' ? r.error : undefined,
						};
					},
				}
			),

		// Round-trip `maestro-cli queue remove <itemId>` into the renderer.
		removeQueueItem: (sessionId: string, itemId: string) =>
			sessionBridge(sessionId).request<{ success: boolean; removed: boolean; error?: string }>(
				'removeQueueItem',
				'remote:removeQueueItem',
				{
					args: [sessionId, itemId],
					fallback: { success: false, removed: false },
					unavailableFallback: {
						success: false,
						removed: false,
						error: 'Desktop window unavailable',
					},
					timeoutFallback: { success: false, removed: false, error: 'Renderer did not respond' },
					timeoutMs: 5000,
					parse: (result) => {
						if (typeof result !== 'object' || result === null)
							return { success: false, removed: false };
						const r = result as Record<string, unknown>;
						return {
							success: r.success === true,
							removed: r.removed === true,
							error: typeof r.error === 'string' ? r.error : undefined,
						};
					},
				}
			),

		// Round-trip `maestro-cli queue hold|resume <itemId>` into the renderer.
		setQueueItemPaused: (sessionId: string, itemId: string, paused: boolean) =>
			sessionBridge(sessionId).request<{
				success: boolean;
				found: boolean;
				paused?: boolean;
				error?: string;
			}>('setQueueItemPaused', 'remote:setQueueItemPaused', {
				args: [sessionId, itemId, paused],
				fallback: { success: false, found: false },
				unavailableFallback: { success: false, found: false, error: 'Desktop window unavailable' },
				timeoutFallback: { success: false, found: false, error: 'Renderer did not respond' },
				timeoutMs: 5000,
				parse: (result) => {
					if (typeof result !== 'object' || result === null)
						return { success: false, found: false };
					const r = result as Record<string, unknown>;
					return {
						success: r.success === true,
						found: r.found === true,
						paused: typeof r.paused === 'boolean' ? r.paused : undefined,
						error: typeof r.error === 'string' ? r.error : undefined,
					};
				},
			}),

		// Round-trip `maestro-cli queue edit <itemId>` into the renderer.
		editQueueItem: (sessionId, itemId, edit) =>
			sessionBridge(sessionId).request('editQueueItem', 'remote:editQueueItem', {
				args: [sessionId, itemId, edit],
				fallback: { success: false, found: false, error: 'Renderer did not respond' },
				unavailableFallback: { success: false, found: false, error: 'Desktop window unavailable' },
				timeoutMs: 5000,
				parse: (raw) => {
					const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
					return {
						success: r.success === true,
						found: r.found === true,
						...(typeof r.error === 'string' ? { error: r.error } : {}),
					};
				},
			}),

		// Round-trip `maestro-cli queue move <itemId>` into the renderer.
		moveQueueItem: (sessionId, itemId, toIndex, tabId) =>
			sessionBridge(sessionId).request('moveQueueItem', 'remote:moveQueueItem', {
				args: [sessionId, itemId, toIndex, tabId ?? null],
				fallback: { success: false, moved: false, error: 'Renderer did not respond' },
				unavailableFallback: { success: false, moved: false, error: 'Desktop window unavailable' },
				timeoutMs: 5000,
				parse: (raw) => {
					const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
					return {
						success: r.success === true,
						moved: r.moved === true,
						...(typeof r.error === 'string' ? { error: r.error } : {}),
					};
				},
			}),

		// Round-trip `maestro-cli queue send-now <itemId>` into the renderer.
		sendQueueItemNow: (sessionId, itemId) =>
			sessionBridge(sessionId).request('sendQueueItemNow', 'remote:sendQueueItemNow', {
				args: [sessionId, itemId],
				fallback: { success: false, sent: false, error: 'Renderer did not respond' },
				unavailableFallback: { success: false, sent: false, error: 'Desktop window unavailable' },
				timeoutMs: 5000,
				parse: (raw) => {
					const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
					return {
						success: r.success === true,
						sent: r.sent === true,
						...(typeof r.error === 'string' ? { error: r.error } : {}),
					};
				},
			}),

		// Round-trip `maestro-cli queue merge <itemId>` into the renderer.
		mergeQueueItem: (sessionId: string, itemId: string) =>
			sessionBridge(sessionId).request<{
				success: boolean;
				merged: boolean;
				mergedIntoId?: string;
				error?: string;
			}>('mergeQueueItem', 'remote:mergeQueueItem', {
				args: [sessionId, itemId],
				fallback: { success: false, merged: false },
				unavailableFallback: { success: false, merged: false, error: 'Desktop window unavailable' },
				timeoutFallback: { success: false, merged: false, error: 'Renderer did not respond' },
				timeoutMs: 5000,
				parse: (result) => {
					if (typeof result !== 'object' || result === null)
						return { success: false, merged: false };
					const r = result as Record<string, unknown>;
					return {
						success: r.success === true,
						merged: r.merged === true,
						mergedIntoId: typeof r.mergedIntoId === 'string' ? r.mergedIntoId : undefined,
						error: typeof r.error === 'string' ? r.error : undefined,
					};
				},
			}),

		// Round-trip `maestro-cli queue steer <itemId>` into the renderer. Waits
		// longer than remove because the renderer waits on maestro-p's socket.
		steerQueueItem: (sessionId: string, itemId: string) =>
			sessionBridge(sessionId).request<{
				success: boolean;
				result?: QueueSteerResult;
				error?: string;
			}>('steerQueueItem', 'remote:steerQueueItem', {
				args: [sessionId, itemId],
				fallback: { success: false, error: 'Renderer did not respond' },
				unavailableFallback: { success: false, error: 'Desktop window unavailable' },
				timeoutMs: QUEUE_STEER_RENDERER_TIMEOUT_MS,
				parse: (raw) => {
					const r = (raw ?? {}) as Record<string, unknown>;
					const result = parseQueueSteerResult(r.result);
					if (r.success === true && result) {
						return { success: true, result };
					}
					return {
						success: false,
						error: typeof r.error === 'string' ? r.error : 'Renderer returned no steer result',
					};
				},
			}),
	});
}
