import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { normalizeRenameTabResult, type OpenFileTabOptions, type RenameTabResult } from '../types';
import { requestFromRenderer } from './remoteRequest';
import {
	ACCOUNT_COMMAND_TIMEOUT_MS,
	normalizeAccountCommandResult,
	type AccountCommandRequest,
	type AccountCommandResult,
} from '../../../shared/agentAccountCommands';
import {
	normalizeSnoozeCommandResult,
	type SnoozeCommandRequest,
	type SnoozeCommandResult,
} from '../../../shared/snoozeCommands';
import {
	normalizeClosedTabCommandResult,
	type ClosedTabCommandRequest,
	type ClosedTabCommandResult,
} from '../../../shared/closedTabCommands';
import {
	normalizeRecallCommandResult,
	type RecallCommandRequest,
	type RecallCommandResult,
} from '../../../shared/recallCommands';
import {
	normalizeMessagePinCommandResult,
	type MessagePinCommandRequest,
	type MessagePinCommandResult,
} from '../../../shared/messagePinCommands';

/**
 * How long main waits for the renderer to answer a `tab reopen`. Past the
 * renderer's own content budget plus a flush, inside the CLI's 10 s deadline.
 */
const CLOSED_TAB_REOPEN_REPLY_MS = 9_000;

/**
 * How long main waits for the renderer to answer a `recall search` or `recall
 * open`. A search reads every agent's messages, and an open may reopen a closed
 * tab first, so both get longer than a plain read. The CLI waits past this
 * (`RECALL_CLI_REPLY_MS` in `src/cli/commands/recall.ts`) so this fallback is
 * what it reports.
 */
const RECALL_REPLY_MS = 15_000;

/**
 * How long a single remote rename may hold its per-tab queue slot without the
 * renderer confirming it. Deliberately far past any plausible persistence: this
 * releases the slot when the renderer is never going to answer at all, it is not
 * a budget for how long a rename may legitimately take.
 */
const RENAME_CONFIRMATION_RELEASE_MS = 60_000;

/** Register remote tab operations against each session's owning desktop window. */
export function registerTabCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'getWindowForSession'>
): void {
	const { getMainWindow, getWindowForSession } = deps;
	const resolveSessionWindow = (sessionId: string) =>
		getWindowForSession?.(sessionId) ?? getMainWindow();

	// Renames for ONE tab run strictly one at a time. A rename is a round trip
	// through the renderer that persists the name to the provider's session
	// metadata and to every matching history entry before it answers, so two
	// overlapping renames race: the request that started FIRST can finish LAST
	// and leave the tab named after the older request in both the persisted
	// metadata and the UI. Serializing makes the LATEST rename authoritative,
	// and it also puts the results back on the wire in request order, so a
	// client applying them as they arrive cannot regress to an older name.
	// It lives here rather than in the renderer because this callback is the
	// single path every remote rename takes (CLI, web client, any future
	// caller). Different tabs still run concurrently: the key is per tab.
	const renameQueue = createKeyedWriteQueue();

	// Tab operation callbacks
	server.setSelectTabCallback(async (sessionId: string, tabId: string) => {
		logger.info(
			`[Web→Desktop] Tab select callback invoked: session=${sessionId}, tab=${tabId}`,
			'WebServer'
		);
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for selectTab', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for selectTab', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:selectTab', sessionId, tabId);
		return true;
	});

	server.setNewTabCallback(async (sessionId: string, background?: boolean, tabId?: string) => {
		logger.info(
			`[Web→Desktop] New tab callback invoked: session=${sessionId}, background=${background === true}`,
			'WebServer'
		);
		const targetWindow = resolveSessionWindow(sessionId);
		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for newTab', 'WebServer');
			return null;
		}

		// Use invoke for synchronous response with tab ID
		return new Promise((resolve) => {
			const responseChannel = `remote:newTab:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: any) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result);
			};

			ipcMain.once(responseChannel, handleResponse);
			targetWindow.webContents.send(
				'remote:newTab',
				sessionId,
				responseChannel,
				background === true,
				...(tabId ? [tabId] : [])
			);

			// Timeout after 5 seconds - clean up the listener to prevent memory leak
			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`newTab callback timed out for session ${sessionId}`, 'WebServer');
				resolve(null);
			}, 5000);
		});
	});

	server.setCloseTabCallback(async (sessionId: string, tabId: string) => {
		logger.info(
			`[Web→Desktop] Close tab callback invoked: session=${sessionId}, tab=${tabId}`,
			'WebServer'
		);
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for closeTab', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for closeTab', 'WebServer');
			return false;
		}
		return requestFromRenderer(targetWindow, 'remote:closeTab', {
			args: [sessionId, tabId],
			fallback: false,
			parse: (raw) => raw === true,
		});
	});

	server.setReopenTabCallback(async (sessionId: string, tabId: string) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!isWebContentsAvailable(targetWindow)) return null;
		return requestFromRenderer<{ tabId: string } | null>(targetWindow, 'remote:reopenTab', {
			args: [sessionId, tabId],
			fallback: null,
			parse: (raw) =>
				raw && typeof raw === 'object' && 'tabId' in raw && typeof raw.tabId === 'string'
					? { tabId: raw.tabId }
					: null,
		});
	});

	server.setRenameTabCallback(async (sessionId: string, tabId: string, newName: string) => {
		logger.info(
			`[Web→Desktop] Rename tab callback invoked: session=${sessionId}, tab=${tabId}, newName=${newName}`,
			'WebServer'
		);

		// The window is resolved INSIDE the queued unit, not before it: a rename
		// waiting behind another one can be handed a window that has since closed.
		return renameQueue.enqueue(`${sessionId}:${tabId}`, async (): Promise<RenameTabResult> => {
			const targetWindow = resolveSessionWindow(sessionId);
			if (!targetWindow) {
				logger.warn('No owning window is available for renameTab', 'WebServer');
				return { success: false, error: 'No owning window is available for renameTab' };
			}

			if (!isWebContentsAvailable(targetWindow)) {
				logger.warn('webContents is not available for renameTab', 'WebServer');
				return { success: false, error: 'webContents is not available for renameTab' };
			}

			const { webContents } = targetWindow;

			return new Promise<RenameTabResult>((resolve) => {
				const responseChannel = `remote:renameTab:response:${randomUUID()}`;
				let settled = false;

				// The renderer answers on EVERY path, including its own catch, so the
				// ordinary outcomes are its reply and the renderer going away.
				//
				// A five second deadline used to sit here and resolve a FAILURE on
				// expiry. Persisting the name walks every history file for the agent
				// session, which outruns any fixed budget on a large history, and the
				// renderer then finished the rename anyway: the caller was told the
				// rename failed while the desktop went on to persist it and repaint
				// the tab with the new name. So a failure is now only ever reported
				// when it is definitely true, which is when the renderer is gone: that
				// is also the only moment nothing can still mutate, so a reported
				// failure can never be contradicted afterwards.
				//
				// A wrong label on a remote client is not permanent either way: in
				// LIVE mode `useRemoteIntegration` rebroadcasts each agent's tab
				// inventory, `name` included, on a 500ms hash-diffed interval, so a
				// client reconciles to desktop truth shortly after. That backstop is
				// why a brief disagreement is survivable, and it is NOT a licence to
				// report an outcome we do not have: it does not run outside LIVE mode,
				// and it never reaches the caller blocked on this promise.
				function settle(result: RenameTabResult) {
					if (settled) return;
					settled = true;
					clearTimeout(releaseTimer);
					ipcMain.removeListener(responseChannel, onResponse);
					// Touching a destroyed webContents throws, and its listeners die
					// with it, so only detach while it is still alive.
					if (isWebContentsAvailable(targetWindow)) {
						webContents.removeListener('destroyed', onRendererGone);
						webContents.removeListener('render-process-gone', onRendererGone);
					}
					resolve(result);
				}

				function onResponse(_event: Electron.IpcMainEvent, result: unknown) {
					settle(normalizeRenameTabResult(result));
				}

				function onRendererGone() {
					logger.warn(
						`renameTab lost its renderer before confirmation for session ${sessionId}`,
						'WebServer'
					);
					settle({
						success: false,
						error: 'The desktop renderer went away before the rename was confirmed',
					});
				}

				ipcMain.once(responseChannel, onResponse);
				webContents.once('destroyed', onRendererGone);
				webContents.once('render-process-gone', onRendererGone);
				webContents.send('remote:renameTab', sessionId, tabId, newName, responseChannel);

				// A rename delivered while the renderer is mid-reload has no listener
				// on the other end and no `destroyed` event to end the wait, so without
				// this every later rename for the tab would queue behind it forever.
				// The bound exists to RELEASE THE QUEUE SLOT and the listener, not to
				// answer the caller, so it sits far past any plausible persistence and
				// it reports only what it knows: the rename was not confirmed. It must
				// never claim the rename failed, because the renderer may still be
				// finishing one, and a claim of failure is exactly what the late
				// mutation would go on to contradict.
				const releaseTimer = setTimeout(() => {
					logger.warn(
						`renameTab was not confirmed within ${RENAME_CONFIRMATION_RELEASE_MS}ms for session ${sessionId}`,
						'WebServer'
					);
					settle({
						success: false,
						error: 'The desktop did not confirm the rename; it may still be applying',
						unconfirmed: true,
					});
				}, RENAME_CONFIRMATION_RELEASE_MS);
			});
		});
	});

	server.setStarTabCallback(async (sessionId: string, tabId: string, starred: boolean) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for starTab', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for starTab', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:starTab', sessionId, tabId, starred);
		return true;
	});

	server.setAccountCommandCallback(async (request: AccountCommandRequest) => {
		const targetWindow = resolveSessionWindow(request.sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No window is available for accountCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		// A switch copies every open conversation's transcript before it commits, so
		// the renderer can take well past the default reply window. A reply that
		// arrives after the window closes would report failure for a switch that
		// still completes, so the window covers the copies.
		return requestFromRenderer<AccountCommandResult>(targetWindow, 'remote:accountCommand', {
			fallback: {
				success: false,
				error:
					'Maestro did not answer the account request in time. The switch may still finish; check `account list`.',
			},
			parse: normalizeAccountCommandResult,
			timeoutMs: ACCOUNT_COMMAND_TIMEOUT_MS,
			args: [request],
		});
	});

	// Snooze verbs are a ROUND TRIP, not a fire-and-forget send: the CLI's caller
	// is waiting to be told what was parked, what came back, or what is on the
	// list. The window is resolved from the request's own agent so a snooze
	// driven at an agent living in a second window is applied by that window,
	// which is the one holding its tabs.
	server.setSnoozeCommandCallback(async (request: SnoozeCommandRequest) => {
		// `list` and `history` are app-wide reads with no agent of their own.
		const targetWindow = request.sessionId
			? resolveSessionWindow(request.sessionId)
			: getMainWindow();
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No window is available for snoozeCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<SnoozeCommandResult>(targetWindow, 'remote:snoozeCommand', {
			// A miss RESOLVES rather than rejecting: the caller is a CLI process
			// reporting to a human, and a thrown error there reads as a broken
			// command rather than as the renderer never answering.
			fallback: { success: false, error: 'Maestro did not answer the snooze request' },
			parse: normalizeSnoozeCommandResult,
			args: [request],
		});
	});

	// Cmd+Shift+T from the CLI. Answered by the agent's owning window, which
	// holds the live stack. A reopen waits for the tab's content and a tracked
	// flush before it answers (both bounded renderer-side so the reply fits the
	// CLI's 10 s request budget), hence the longer deadline than a plain read.
	server.setClosedTabCommandCallback(async (request: ClosedTabCommandRequest) => {
		const targetWindow = resolveSessionWindow(request.sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for closedTabCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<ClosedTabCommandResult>(targetWindow, 'remote:closedTabCommand', {
			fallback: { success: false, error: 'Maestro did not answer the closed-tab request' },
			parse: normalizeClosedTabCommandResult,
			timeoutMs: request.action === 'reopen' ? CLOSED_TAB_REOPEN_REPLY_MS : undefined,
			args: [request],
		});
	});

	// `maestro-cli recall`. The corpus is the renderer's. A search spans every
	// agent and names none, so the main window answers it; an open is answered
	// by the window that owns the agent, which is the one that can show it.
	server.setRecallCommandCallback(async (request: RecallCommandRequest) => {
		const targetWindow =
			request.action === 'open' ? resolveSessionWindow(request.agentId) : getMainWindow();
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No window is available for recallCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<RecallCommandResult>(targetWindow, 'remote:recallCommand', {
			fallback: { success: false, error: 'Maestro did not answer the Recall request' },
			parse: normalizeRecallCommandResult,
			timeoutMs: RECALL_REPLY_MS,
			args: [request],
		});
	});

	// `maestro-cli tab pins`. Answered by the agent's owning window: the pins
	// live on its tab, and the pin button and panel change them there too.
	server.setMessagePinCommandCallback(async (request: MessagePinCommandRequest) => {
		const targetWindow = resolveSessionWindow(request.sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for messagePinCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<MessagePinCommandResult>(targetWindow, 'remote:messagePinCommand', {
			fallback: { success: false, error: 'Maestro did not answer the pin request' },
			parse: normalizeMessagePinCommandResult,
			args: [request],
		});
	});

	server.setReorderTabCallback(async (sessionId: string, fromIndex: number, toIndex: number) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for reorderTab', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for reorderTab', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:reorderTab', sessionId, fromIndex, toIndex);
		return true;
	});

	server.setToggleBookmarkCallback(async (sessionId: string) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for toggleBookmark', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for toggleBookmark', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:toggleBookmark', sessionId);
		return true;
	});

	server.setOpenFileTabCallback(
		async (sessionId: string, filePath: string, options: OpenFileTabOptions) => {
			const targetWindow = resolveSessionWindow(sessionId);
			if (!targetWindow) {
				logger.warn('No owning window is available for openFileTab', 'WebServer');
				return false;
			}

			if (!isWebContentsAvailable(targetWindow)) {
				logger.warn('webContents is not available for openFileTab', 'WebServer');
				return false;
			}
			targetWindow.webContents.send('remote:openFileTab', sessionId, filePath, {
				background: options.background,
				switchToAgent: options.switchToAgent,
				mediaMode: options.mediaMode,
			});
			return true;
		}
	);

	server.setOpenDocumentGraphCallback(async (params) => {
		const targetWindow = resolveSessionWindow(params.sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for openDocumentGraph', 'WebServer');
			return false;
		}
		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for openDocumentGraph', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:openDocumentGraph', params);
		return true;
	});

	server.setRefreshFileTreeCallback(async (sessionId: string) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow) {
			logger.warn('No owning window is available for refreshFileTree', 'WebServer');
			return false;
		}

		if (!isWebContentsAvailable(targetWindow)) {
			logger.warn('webContents is not available for refreshFileTree', 'WebServer');
			return false;
		}
		targetWindow.webContents.send('remote:refreshFileTree', sessionId);
		return true;
	});

	server.setOpenModalCallback(async (params) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for openModal', 'WebServer');
			return false;
		}
		if (!isWebContentsAvailable(mainWindow)) {
			logger.warn('webContents is not available for openModal', 'WebServer');
			return false;
		}
		mainWindow.webContents.send('remote:openModal', params);
		return true;
	});
}
