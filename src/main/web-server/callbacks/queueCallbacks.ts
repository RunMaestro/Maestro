import type { PianolaQueueControl } from '../../../shared/pianola/pianola-dispatch';
import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import type { ConsultChain } from '../../../shared/consultBudget';
import { requestFromRenderer } from './remoteRequest';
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
	// reach the window that owns it. The primary would answer from a queue that
	// does not hold the item.
	const resolveSessionWindow = (sessionId: string) =>
		getWindowForSession?.(sessionId) ?? getMainWindow();

	// Round-trip the CLI's `dispatch --queue` into the renderer, which owns
	// the authoritative execution queue. The renderer decides (busy -> queue,
	// idle -> dispatch now) and replies with the queue outcome so the CLI can
	// report position. Mirrors setNewAITabWithPromptCallback's responseChannel
	// pattern (ipcMain.once + timeout).
	server.setEnqueueCommandCallback(
		async (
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
			hostedTurn?: boolean
		) => {
			const mainWindow = resolveSessionWindow(sessionId);
			if (!mainWindow) {
				logger.warn('mainWindow is null for enqueueCommand', 'WebServer');
				return { success: false, error: 'Desktop window unavailable' };
			}

			return new Promise<EnqueueCommandResult>((resolve) => {
				const responseChannel = `remote:enqueueCommand:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					if (typeof result === 'object' && result !== null) {
						const r = result as Record<string, unknown>;
						resolve({
							success: r.success === true,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							queued: typeof r.queued === 'boolean' ? r.queued : undefined,
							queuePosition: typeof r.queuePosition === 'number' ? r.queuePosition : undefined,
							queueLength: typeof r.queueLength === 'number' ? r.queueLength : undefined,
							itemId: typeof r.itemId === 'string' ? r.itemId : undefined,
							...(r.ran === true ? { ran: true } : {}),
							error: typeof r.error === 'string' ? r.error : undefined,
							reason: parseEnqueueFailureReason(r.reason),
						});
					} else {
						resolve({ success: false });
					}
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for enqueueCommand', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop window unavailable' });
					return;
				}
				mainWindow.webContents.send(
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
					// Positional: the overrides follow `control`, the agent-only text follows the
					// overrides, the entry id follows the agent-only text, and the hosted-turn mark
					// follows the entry id; a slot before a sent one is sent as undefined.
					...(control || turnOverrides || agentText || entryId || hostedTurn ? [control] : []),
					...(turnOverrides || agentText || entryId || hostedTurn ? [turnOverrides] : []),
					...(agentText || entryId || hostedTurn ? [agentText] : []),
					...(entryId || hostedTurn ? [entryId] : []),
					...(hostedTurn ? [true] : [])
				);

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`enqueueCommand callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false, error: 'Renderer did not respond' });
				}, 5000);
			});
		}
	);

	// Round-trip `maestro-cli queue list` into the renderer, which owns the
	// authoritative execution queue. Mirrors the enqueue responseChannel pattern.
	server.setListQueueCallback(async (sessionId?: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for listQueue', 'WebServer');
			return { success: false, queues: [], error: 'Desktop window unavailable' };
		}
		return new Promise<{ success: boolean; queues: QueueSessionSnapshot[]; error?: string }>(
			(resolve) => {
				const responseChannel = `remote:listQueue:response:${randomUUID()}`;
				let resolved = false;
				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					if (typeof result === 'object' && result !== null) {
						const r = result as Record<string, unknown>;
						// IPC boundary: the renderer builds QueueSessionSnapshot[]; trust the shape.
						const queues = (Array.isArray(r.queues) ? r.queues : []) as QueueSessionSnapshot[];
						resolve({
							success: r.success === true,
							queues,
							error: typeof r.error === 'string' ? r.error : undefined,
						});
					} else {
						resolve({ success: false, queues: [] });
					}
				};
				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, queues: [], error: 'Desktop window unavailable' });
					return;
				}
				mainWindow.webContents.send('remote:listQueue', sessionId, responseChannel);
				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, queues: [], error: 'Renderer did not respond' });
				}, 5000);
			}
		);
	});

	// Round-trip `maestro-cli queue remove <itemId>` into the renderer.
	server.setRemoveQueueItemCallback(async (sessionId: string, itemId: string) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow) {
			logger.warn('mainWindow is null for removeQueueItem', 'WebServer');
			return { success: false, removed: false, error: 'Desktop window unavailable' };
		}
		return new Promise<{ success: boolean; removed: boolean; error?: string }>((resolve) => {
			const responseChannel = `remote:removeQueueItem:response:${randomUUID()}`;
			let resolved = false;
			const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				if (typeof result === 'object' && result !== null) {
					const r = result as Record<string, unknown>;
					resolve({
						success: r.success === true,
						removed: r.removed === true,
						error: typeof r.error === 'string' ? r.error : undefined,
					});
				} else {
					resolve({ success: false, removed: false });
				}
			};
			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve({ success: false, removed: false, error: 'Desktop window unavailable' });
				return;
			}
			mainWindow.webContents.send('remote:removeQueueItem', sessionId, itemId, responseChannel);
			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve({ success: false, removed: false, error: 'Renderer did not respond' });
			}, 5000);
		});
	});

	// Round-trip `maestro-cli queue hold|resume <itemId>` into the renderer, which
	// sets the same `paused` flag the queued card's Hold / Resume button flips.
	server.setSetQueueItemPausedCallback(
		async (sessionId: string, itemId: string, paused: boolean) => {
			const mainWindow = resolveSessionWindow(sessionId);
			if (!mainWindow) {
				logger.warn('mainWindow is null for setQueueItemPaused', 'WebServer');
				return { success: false, found: false, error: 'Desktop window unavailable' };
			}
			return new Promise<{ success: boolean; found: boolean; paused?: boolean; error?: string }>(
				(resolve) => {
					const responseChannel = `remote:setQueueItemPaused:response:${randomUUID()}`;
					let resolved = false;
					const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
						if (resolved) return;
						resolved = true;
						clearTimeout(timeoutId);
						if (typeof result === 'object' && result !== null) {
							const r = result as Record<string, unknown>;
							resolve({
								success: r.success === true,
								found: r.found === true,
								paused: typeof r.paused === 'boolean' ? r.paused : undefined,
								error: typeof r.error === 'string' ? r.error : undefined,
							});
						} else {
							resolve({ success: false, found: false });
						}
					};
					ipcMain.once(responseChannel, handleResponse);
					if (!isWebContentsAvailable(mainWindow)) {
						ipcMain.removeListener(responseChannel, handleResponse);
						resolve({ success: false, found: false, error: 'Desktop window unavailable' });
						return;
					}
					mainWindow.webContents.send(
						'remote:setQueueItemPaused',
						sessionId,
						itemId,
						paused,
						responseChannel
					);
					const timeoutId = setTimeout(() => {
						if (resolved) return;
						resolved = true;
						ipcMain.removeListener(responseChannel, handleResponse);
						resolve({ success: false, found: false, error: 'Renderer did not respond' });
					}, 5000);
				}
			);
		}
	);

	// Round-trip `maestro-cli queue edit <itemId>` (and a client's hosted queued
	// card) into the renderer, which runs the same edit the queued card's Edit does.
	server.setEditQueueItemCallback(async (sessionId, itemId, edit) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
			logger.warn('mainWindow is unavailable for editQueueItem', 'WebServer');
			return { success: false, found: false, error: 'Desktop window unavailable' };
		}
		return requestFromRenderer(mainWindow, 'remote:editQueueItem', {
			args: [sessionId, itemId, edit],
			fallback: { success: false, found: false, error: 'Renderer did not respond' },
			timeoutMs: 5000,
			parse: (raw) => {
				const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
				return {
					success: r.success === true,
					found: r.found === true,
					...(typeof r.error === 'string' ? { error: r.error } : {}),
				};
			},
		});
	});

	// Round-trip `maestro-cli queue move <itemId>` (and a client's hosted queued
	// card's drag) into the renderer, which runs the same move the drag does.
	server.setMoveQueueItemCallback(async (sessionId, itemId, toIndex, tabId) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
			logger.warn('mainWindow is unavailable for moveQueueItem', 'WebServer');
			return { success: false, moved: false, error: 'Desktop window unavailable' };
		}
		return requestFromRenderer(mainWindow, 'remote:moveQueueItem', {
			args: [sessionId, itemId, toIndex, tabId ?? null],
			fallback: { success: false, moved: false, error: 'Renderer did not respond' },
			timeoutMs: 5000,
			parse: (raw) => {
				const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
				return {
					success: r.success === true,
					moved: r.moved === true,
					...(typeof r.error === 'string' ? { error: r.error } : {}),
				};
			},
		});
	});

	// Round-trip `maestro-cli queue send-now <itemId>` (and a client's hosted
	// queued card's Force Send) into the renderer, which runs the same send.
	server.setSendQueueItemNowCallback(async (sessionId, itemId) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
			logger.warn('mainWindow is unavailable for sendQueueItemNow', 'WebServer');
			return { success: false, sent: false, error: 'Desktop window unavailable' };
		}
		return requestFromRenderer(mainWindow, 'remote:sendQueueItemNow', {
			args: [sessionId, itemId],
			fallback: { success: false, sent: false, error: 'Renderer did not respond' },
			timeoutMs: 5000,
			parse: (raw) => {
				const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
				return {
					success: r.success === true,
					sent: r.sent === true,
					...(typeof r.error === 'string' ? { error: r.error } : {}),
				};
			},
		});
	});

	// Round-trip `maestro-cli queue merge <itemId>` into the renderer, which runs
	// the same merge the queued card's Merge button does.
	server.setMergeQueueItemCallback(async (sessionId: string, itemId: string) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow) {
			logger.warn('mainWindow is null for mergeQueueItem', 'WebServer');
			return { success: false, merged: false, error: 'Desktop window unavailable' };
		}
		return new Promise<{
			success: boolean;
			merged: boolean;
			mergedIntoId?: string;
			error?: string;
		}>((resolve) => {
			const responseChannel = `remote:mergeQueueItem:response:${randomUUID()}`;
			let resolved = false;
			const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				if (typeof result === 'object' && result !== null) {
					const r = result as Record<string, unknown>;
					resolve({
						success: r.success === true,
						merged: r.merged === true,
						mergedIntoId: typeof r.mergedIntoId === 'string' ? r.mergedIntoId : undefined,
						error: typeof r.error === 'string' ? r.error : undefined,
					});
				} else {
					resolve({ success: false, merged: false });
				}
			};
			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve({ success: false, merged: false, error: 'Desktop window unavailable' });
				return;
			}
			mainWindow.webContents.send('remote:mergeQueueItem', sessionId, itemId, responseChannel);
			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve({ success: false, merged: false, error: 'Renderer did not respond' });
			}, 5000);
		});
	});

	// Round-trip `maestro-cli queue steer <itemId>` into the renderer, which runs
	// the same steerQueuedItem() the Steer button does. Waits longer than the
	// remove round trip because the renderer itself waits on maestro-p's socket.
	server.setSteerQueueItemCallback(async (sessionId: string, itemId: string) => {
		const mainWindow = resolveSessionWindow(sessionId);
		if (!mainWindow) {
			logger.warn('mainWindow is null for steerQueueItem', 'WebServer');
			return { success: false, error: 'Desktop window unavailable' };
		}
		return new Promise<{ success: boolean; result?: QueueSteerResult; error?: string }>(
			(resolve) => {
				const responseChannel = `remote:steerQueueItem:response:${randomUUID()}`;
				let resolved = false;
				const handleResponse = (_event: Electron.IpcMainEvent, raw: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					const r = (raw ?? {}) as Record<string, unknown>;
					const result = parseQueueSteerResult(r.result);
					if (r.success === true && result) {
						resolve({ success: true, result });
					} else {
						resolve({
							success: false,
							error: typeof r.error === 'string' ? r.error : 'Renderer returned no steer result',
						});
					}
				};
				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop window unavailable' });
					return;
				}
				mainWindow.webContents.send('remote:steerQueueItem', sessionId, itemId, responseChannel);
				// Outlasts the renderer's own wait on the steering socket.
				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Renderer did not respond' });
				}, QUEUE_STEER_RENDERER_TIMEOUT_MS);
			}
		);
	});
}
