import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { normalizeRenameTabResult, type OpenFileTabOptions, type RenameTabResult } from '../types';
import { createRendererBridge, requestFromRenderer } from './remoteRequest';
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
	const sessionBridge = (sessionId?: string) =>
		createRendererBridge(() => (sessionId ? resolveSessionWindow(sessionId) : getMainWindow()));

	// Renames for ONE tab run strictly one at a time so overlapping renames
	// cannot race and leave the tab named after an older request. Different tabs
	// still run concurrently: the key is per tab.
	const renameQueue = createKeyedWriteQueue();

	// Tab operation callbacks
	server.setSelectTabCallback(async (sessionId: string, tabId: string) => {
		logger.info(
			`[Web→Desktop] Tab select callback invoked: session=${sessionId}, tab=${tabId}`,
			'WebServer'
		);
		return sessionBridge(sessionId).send('selectTab', 'remote:selectTab', sessionId, tabId);
	});

	server.setNewTabCallback((sessionId: string, background?: boolean, tabId?: string) => {
		logger.info(
			`[Web→Desktop] New tab callback invoked: session=${sessionId}, background=${background === true}`,
			'WebServer'
		);
		return sessionBridge(sessionId).request<{ tabId: string } | null>('newTab', 'remote:newTab', {
			fallback: null,
			parse: (r) => r as { tabId: string } | null,
			timeoutMs: 5000,
			timeoutLogDetail: `for session ${sessionId}`,
			send: (win, responseChannel) =>
				win.webContents.send(
					'remote:newTab',
					sessionId,
					responseChannel,
					background === true,
					...(tabId ? [tabId] : [])
				),
		});
	});

	server.setCloseTabCallback((sessionId: string, tabId: string) => {
		logger.info(
			`[Web→Desktop] Close tab callback invoked: session=${sessionId}, tab=${tabId}`,
			'WebServer'
		);
		return sessionBridge(sessionId).request<boolean>('closeTab', 'remote:closeTab', {
			args: [sessionId, tabId],
			fallback: false,
			parse: (raw) => raw === true,
			timeoutMs: 3000,
		});
	});

	server.setReopenTabCallback((sessionId: string, tabId: string) =>
		sessionBridge(sessionId).request<{ tabId: string } | null>('reopenTab', 'remote:reopenTab', {
			args: [sessionId, tabId],
			fallback: null,
			parse: (raw) =>
				raw && typeof raw === 'object' && 'tabId' in raw && typeof raw.tabId === 'string'
					? { tabId: raw.tabId }
					: null,
			timeoutMs: 3000,
		})
	);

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

	server.setStarTabCallback(async (sessionId: string, tabId: string, starred: boolean) =>
		sessionBridge(sessionId).send('starTab', 'remote:starTab', sessionId, tabId, starred)
	);

	server.setAccountCommandCallback((request: AccountCommandRequest) =>
		// A switch copies every open conversation's transcript before it commits,
		// so the window covers the copies.
		sessionBridge(request.sessionId).request<AccountCommandResult>(
			'accountCommand',
			'remote:accountCommand',
			{
				args: [request],
				fallback: {
					success: false,
					error:
						'Maestro did not answer the account request in time. The switch may still finish; check `account list`.',
				},
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeAccountCommandResult,
				timeoutMs: ACCOUNT_COMMAND_TIMEOUT_MS,
			}
		)
	);

	// Snooze verbs: `list` and `history` are app-wide reads (main window);
	// agent-scoped verbs route to the owning window.
	server.setSnoozeCommandCallback((request: SnoozeCommandRequest) =>
		sessionBridge(request.sessionId).request<SnoozeCommandResult>(
			'snoozeCommand',
			'remote:snoozeCommand',
			{
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the snooze request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeSnoozeCommandResult,
				timeoutMs: 3000,
			}
		)
	);

	// Cmd+Shift+T from the CLI. Reopen gets a longer deadline than a plain read.
	server.setClosedTabCommandCallback((request: ClosedTabCommandRequest) =>
		sessionBridge(request.sessionId).request<ClosedTabCommandResult>(
			'closedTabCommand',
			'remote:closedTabCommand',
			{
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the closed-tab request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeClosedTabCommandResult,
				timeoutMs: request.action === 'reopen' ? CLOSED_TAB_REOPEN_REPLY_MS : 3000,
			}
		)
	);

	// `maestro-cli recall`. Search spans every agent (main window); open goes to
	// the agent's owning window. Uses `requestFromRenderer` directly so existing
	// unit tests mocking `requestFromRenderer` keep observing the exact contract.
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

	// `maestro-cli tab pins`. Answered by the agent's owning window.
	server.setMessagePinCommandCallback((request: MessagePinCommandRequest) =>
		sessionBridge(request.sessionId).request<MessagePinCommandResult>(
			'messagePinCommand',
			'remote:messagePinCommand',
			{
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the pin request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeMessagePinCommandResult,
				timeoutMs: 3000,
			}
		)
	);

	server.setReorderTabCallback(async (sessionId: string, fromIndex: number, toIndex: number) =>
		sessionBridge(sessionId).send('reorderTab', 'remote:reorderTab', sessionId, fromIndex, toIndex)
	);

	server.setToggleBookmarkCallback(async (sessionId: string) =>
		sessionBridge(sessionId).send('toggleBookmark', 'remote:toggleBookmark', sessionId)
	);

	server.setOpenFileTabCallback(
		async (sessionId: string, filePath: string, options: OpenFileTabOptions) =>
			sessionBridge(sessionId).send('openFileTab', 'remote:openFileTab', sessionId, filePath, {
				background: options.background,
				switchToAgent: options.switchToAgent,
				mediaMode: options.mediaMode,
			})
	);

	server.setOpenDocumentGraphCallback(async (params) =>
		sessionBridge(params.sessionId).send('openDocumentGraph', 'remote:openDocumentGraph', params)
	);

	server.setRefreshFileTreeCallback(async (sessionId: string) =>
		sessionBridge(sessionId).send('refreshFileTree', 'remote:refreshFileTree', sessionId)
	);

	server.setOpenModalCallback(async (params) =>
		sessionBridge().send('openModal', 'remote:openModal', params)
	);
}
