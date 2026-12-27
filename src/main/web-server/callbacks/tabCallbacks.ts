import { randomUUID } from 'crypto';
import { ipcMain, type BrowserWindow } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { normalizeRenameTabResult, type OpenFileTabOptions, type RenameTabResult } from '../types';
import { requestFromRenderer } from './remoteRequest';
import { normalizeOpenSurfaceResult, type OpenSurfaceResult } from '../../../shared/uiSurfaces';
import {
	normalizeDraftCommandResult,
	type DraftCommandRequest,
	type DraftCommandResult,
} from '../../../shared/draftCommands';
import {
	ACCOUNT_COMMAND_TIMEOUT_MS,
	normalizeAccountCommandResult,
	type AccountCommandRequest,
	type AccountCommandResult,
} from '../../../shared/agentAccountCommands';
import {
	normalizeChatShellCommandResult,
	type ChatShellCommandRequest,
	type ChatShellCommandResult,
} from '../../../shared/chatShellCommands';
import {
	normalizeSnoozeCommandResult,
	type SnoozeCommandRequest,
	type SnoozeCommandResult,
} from '../../../shared/snoozeCommands';
import {
	normalizeReopenClosedTabResult,
	type ReopenClosedTabResult,
} from '../../../shared/reopenClosedTab';
import { normalizeStarTabResult, type StarTabResult } from '../../../shared/starTab';
import { normalizeReorderTabResult, type ReorderTabResult } from '../../../shared/reorderTab';

/**
 * How long a single remote rename may hold its per-tab queue slot without the
 * renderer confirming it. Deliberately far past any plausible persistence: this
 * releases the slot when the renderer is never going to answer at all, it is not
 * a budget for how long a rename may legitimately take.
 */
const RENAME_CONFIRMATION_RELEASE_MS = 60_000;

export function registerTabCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'getMainWindow' | 'getWindowForSession' | 'sessionsStore'
	>
): void {
	const { getMainWindow, getWindowForSession, sessionsStore } = deps;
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

	server.setNewTabCallback(async (sessionId: string, background?: boolean) => {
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
				background === true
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
		targetWindow.webContents.send('remote:closeTab', sessionId, tabId);
		return true;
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

	// Star is a round trip: only the renderer knows whether the tab exists and
	// has a provider session to star (the tab bar offers Star only then), so a
	// send that merely arrived is not a star that took.
	server.setStarTabCallback(async (sessionId: string, tabId: string, starred: boolean) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for starTab', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<StarTabResult>(targetWindow, 'remote:starTab', {
			fallback: { success: false, error: 'Maestro did not answer the star request' },
			parse: normalizeStarTabResult,
			args: [sessionId, tabId, starred],
		});
	});

	// Reopen is a round trip: the closed-tab history is renderer-only state, so
	// only the window holding the agent can say what came back.
	server.setReopenClosedTabCallback(async (sessionId: string, background: boolean) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for reopenClosedTab', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<ReopenClosedTabResult>(targetWindow, 'remote:reopenClosedTab', {
			fallback: { success: false, error: 'Maestro did not answer the reopen request' },
			parse: normalizeReopenClosedTabResult,
			args: [sessionId, background],
		});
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

	// Command mode from the CLI. The agent's own window answers: it holds both the
	// transcript card and the live process.
	server.setChatShellCommandCallback(async (request: ChatShellCommandRequest) => {
		const targetWindow = resolveSessionWindow(request.sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No window is available for chatShellCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<ChatShellCommandResult>(targetWindow, 'remote:chatShellCommand', {
			fallback: { success: false, error: 'Maestro did not answer the shell request' },
			parse: normalizeChatShellCommandResult,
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

	// Draft verbs: the same round trip as snooze. An unsent draft lives only in
	// the window that owns its agent (windows do not sync composer text), so a
	// request scoped to an agent goes to that window, and an unscoped `list` asks
	// every owning window and keeps from each only the agents it owns. A write has
	// to name its agent: the CLI sends one request per agent.
	server.setDraftCommandCallback(async (request: DraftCommandRequest) => {
		const askWindow = (targetWindow: BrowserWindow | null): Promise<DraftCommandResult> => {
			if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
				logger.warn('No window is available for draftCommand', 'WebServer');
				return Promise.resolve({ success: false, error: 'Maestro window is not available' });
			}
			return requestFromRenderer<DraftCommandResult>(targetWindow, 'remote:draftCommand', {
				// A timeout does not cancel the request: a stalled renderer still runs
				// it when it recovers, so a write must not be reported as not done.
				fallback: {
					success: false,
					error:
						request.action === 'list'
							? 'Maestro did not answer the draft request'
							: `Maestro did not confirm the draft ${request.action} in time. It may still apply: run \`maestro-cli drafts list\` before trying again.`,
				},
				parse: normalizeDraftCommandResult,
				args: [request],
			});
		};

		if (request.sessionId) return askWindow(resolveSessionWindow(request.sessionId));
		if (request.action !== 'list') {
			return { success: false, error: `draft ${request.action} requires a sessionId` };
		}

		const sessionIds = sessionsStore.get<{ id: string }[]>('sessions', []).map((s) => s.id);
		const windows = [...new Set([getMainWindow(), ...sessionIds.map(resolveSessionWindow)])];
		const results = await Promise.all(windows.map(askWindow));
		const failure = results.find((result) => !result.success);
		if (failure) return failure;
		return {
			success: true,
			drafts: results.flatMap((result, i) =>
				(result.drafts ?? []).filter((d) => resolveSessionWindow(d.agentId) === windows[i])
			),
		};
	});

	server.setReorderTabCallback(async (sessionId: string, tabId: string, toIndex: number) => {
		const targetWindow = resolveSessionWindow(sessionId);
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No owning window is available for reorderTab', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<ReorderTabResult>(targetWindow, 'remote:reorderTab', {
			fallback: { success: false, error: 'Maestro did not answer the move request' },
			parse: normalizeReorderTabResult,
			args: [sessionId, tabId, toIndex],
		});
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
				...(options.heading ? { heading: options.heading } : {}),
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
		if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
			logger.warn('No main window is available for openModal', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<OpenSurfaceResult>(mainWindow, 'remote:openModal', {
			// Longer than the renderer's own wait for the surface to mount.
			timeoutMs: 6000,
			fallback: {
				success: false,
				error: 'Maestro did not confirm in time that it opened. It may still appear.',
			},
			parse: normalizeOpenSurfaceResult,
			args: [params],
		});
	});
}
