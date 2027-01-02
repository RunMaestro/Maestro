import { randomUUID } from 'crypto';
import { ipcMain, type BrowserWindow } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createKeyedWriteQueue } from '../../utils/atomic-json-store';
import { holdShellRunEnv } from '../../utils/shell-run-env';
import { normalizeRenameTabResult, type OpenFileTabOptions, type RenameTabResult } from '../types';
import { createRendererBridge } from './remoteRequest';
import { requestCloseAiTab } from './tabSurfaceRequests';
import { normalizeOpenSurfaceResult, type OpenSurfaceResult } from '../../../shared/uiSurfaces';
import { normalizeStarTabResult, type StarTabResult } from '../../../shared/starTab';
import { normalizeReorderTabResult, type ReorderTabResult } from '../../../shared/reorderTab';
import { STATION_ATTACHMENT_TIMEOUT_MS } from '../../../shared/stationChatAttachments';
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
	MESSAGE_DELETE_REPLY_MS,
	normalizeMessageDeleteResult,
	type MessageDeleteRequest,
	type MessageDeleteResult,
} from '../../../shared/messageDeletion';
import {
	normalizeAgentErrorClearResult,
	type AgentErrorClearRequest,
	type AgentErrorClearResult,
} from '../../../shared/agentErrorClear';
import {
	SESSION_REFRESH_REPLY_MS,
	normalizeSessionRefreshResult,
	type SessionRefreshRequest,
	type SessionRefreshResult,
} from '../../../shared/sessionRefresh';
import {
	normalizeMessagePinCommandResult,
	type MessagePinCommandRequest,
	type MessagePinCommandResult,
} from '../../../shared/messagePinCommands';
import {
	normalizeAutoDriveFilterCommandResult,
	type AutoDriveFilterCommandRequest,
	type AutoDriveFilterCommandResult,
} from '../../../shared/autoDriveFilterCommand';
import {
	normalizeDeclinedStepCommandResult,
	type DeclinedStepCommandRequest,
	type DeclinedStepCommandResult,
} from '../../../shared/declinedStepCommands';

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
	deps: Pick<
		WebServerFactoryDependencies,
		'getMainWindow' | 'getWindowForSession' | 'sessionsStore'
	>
): void {
	const { getMainWindow, getWindowForSession, sessionsStore } = deps;
	const resolveSessionWindow = (sessionId: string) =>
		getWindowForSession?.(sessionId) ?? getMainWindow();
	const sessionBridge = (sessionId?: string) =>
		createRendererBridge(() => (sessionId ? resolveSessionWindow(sessionId) : getMainWindow()));

	// Renames for ONE tab run strictly one at a time so overlapping renames
	// cannot race and leave the tab named after an older request. Different tabs
	// still run concurrently: the key is per tab.
	const renameQueue = createKeyedWriteQueue();

	server.registerCallbacks({
		selectTab: async (sessionId: string, tabId: string) => {
			logger.info(
				`[Web→Desktop] Tab select callback invoked: session=${sessionId}, tab=${tabId}`,
				'WebServer'
			);
			return sessionBridge(sessionId).send('selectTab', 'remote:selectTab', sessionId, tabId);
		},

		newTab: (sessionId: string, background?: boolean, tabId?: string) => {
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
		},

		closeTab: (sessionId: string, tabId: string) => {
			logger.info(
				`[Web→Desktop] Close tab callback invoked: session=${sessionId}, tab=${tabId}`,
				'WebServer'
			);
			return requestCloseAiTab(sessionBridge(sessionId), sessionId, tabId);
		},

		reopenTab: (sessionId: string, tabId: string) =>
			sessionBridge(sessionId).request<{ tabId: string } | null>('reopenTab', 'remote:reopenTab', {
				args: [sessionId, tabId],
				fallback: null,
				parse: (raw) =>
					raw && typeof raw === 'object' && 'tabId' in raw && typeof raw.tabId === 'string'
						? { tabId: raw.tabId }
						: null,
				timeoutMs: 3000,
			}),

		renameTab: async (sessionId: string, tabId: string, newName: string) => {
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
					// Only report failure when the renderer is definitely gone; a timeout
					// merely releases the queue slot as `unconfirmed: true`.
					function settle(result: RenameTabResult) {
						if (settled) return;
						settled = true;
						clearTimeout(releaseTimer);
						ipcMain.removeListener(responseChannel, onResponse);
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
		},

		starTab: async (sessionId: string, tabId: string, starred: boolean) =>
			// A round trip: only the renderer knows whether the tab exists and has a
			// provider session to star (the tab bar offers Star only then), so a send
			// that merely arrived is not a star that took.
			sessionBridge(sessionId).request<StarTabResult>('starTab', 'remote:starTab', {
				args: [sessionId, tabId, starred],
				fallback: { success: false, error: 'Maestro did not answer the star request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeStarTabResult,
				timeoutMs: 3000,
			}),

		accountCommand: (request: AccountCommandRequest) =>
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
			),

		// Snooze verbs: `list` and `history` are app-wide reads (main window);
		// agent-scoped verbs route to the owning window.
		snoozeCommand: (request: SnoozeCommandRequest) =>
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
			),

		// Cmd+Shift+T from the CLI. Reopen gets a longer deadline than a plain read.
		closedTabCommand: (request: ClosedTabCommandRequest) =>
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
			),

		// `maestro-cli recall`. Search spans every agent (main window); open goes to
		// the agent's owning window.
		recallCommand: (request: RecallCommandRequest) =>
			sessionBridge(
				request.action === 'open' ? request.agentId : undefined
			).request<RecallCommandResult>('recallCommand', 'remote:recallCommand', {
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the Recall request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeRecallCommandResult,
				timeoutMs: RECALL_REPLY_MS,
			}),

		// Command mode from the CLI (`dispatch --shell`, `shell`). The agent's own
		// window answers: it holds both the transcript card and the live process. Variables
		// another computer sent may be secrets, so they wait here and never reach the window.
		chatShellCommand: ({ env, ...request }: ChatShellCommandRequest) => {
			const runId = request.runId ?? (env ? randomUUID() : undefined);
			if (env && runId) holdShellRunEnv(runId, env);
			return sessionBridge(request.sessionId).request<ChatShellCommandResult>(
				'chatShellCommand',
				'remote:chatShellCommand',
				{
					args: [runId ? { ...request, runId } : request],
					fallback: {
						success: false,
						error: 'Maestro did not answer the shell request',
						code: 'NO_ANSWER',
					},
					// Never sent to a window: a caller may say that nothing ran.
					unavailableFallback: {
						success: false,
						error: 'Maestro window is not available',
						code: 'DISPATCH_REFUSED',
					},
					parse: normalizeChatShellCommandResult,
				}
			);
		},

		// A message's Delete (`maestro-cli tab delete-message`, a Federation client). The renderer
		// edits the provider transcript first, so it gets most of the caller's own deadline.
		deleteMessage: (request: MessageDeleteRequest) =>
			sessionBridge(request.sessionId).request<MessageDeleteResult>(
				'deleteMessage',
				'remote:deleteMessage',
				{
					args: [request],
					fallback: {
						success: false,
						error: 'Maestro did not answer the delete in time. It may still finish: check the tab.',
					},
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeMessageDeleteResult,
					timeoutMs: MESSAGE_DELETE_REPLY_MS - 2_000,
				}
			),

		// Refresh Session from Disk (`maestro-cli tab refresh`). The renderer reads the provider
		// transcript first, so it gets most of the caller's own deadline.
		refreshSession: (request: SessionRefreshRequest) =>
			sessionBridge(request.sessionId).request<SessionRefreshResult>(
				'refreshSession',
				'remote:refreshSession',
				{
					args: [request],
					fallback: {
						success: false,
						error:
							'Maestro did not answer the refresh in time. It may still finish: check the tab.',
					},
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeSessionRefreshResult,
					timeoutMs: SESSION_REFRESH_REPLY_MS - 2_000,
				}
			),

		// Clear Error (`maestro-cli clear-error`). The errors live in the agent's owning window.
		clearAgentErrors: (request: AgentErrorClearRequest) =>
			sessionBridge(request.sessionId).request<AgentErrorClearResult>(
				'clearAgentErrors',
				'remote:clearAgentErrors',
				{
					args: [request],
					fallback: { success: false, error: 'Maestro did not answer the clear-error request' },
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeAgentErrorClearResult,
					timeoutMs: 3000,
				}
			),

		// Draft verbs (`maestro-cli drafts`). An unsent draft lives only in the window
		// that owns its agent (windows do not sync composer text), so a request scoped
		// to an agent goes to that window, and an unscoped `list` asks every owning
		// window and keeps from each only the agents it owns. A write has to name its
		// agent: the CLI sends one request per agent.
		draftCommand: async (request: DraftCommandRequest): Promise<DraftCommandResult> => {
			const askWindow = (targetWindow: BrowserWindow | null) =>
				createRendererBridge(() => targetWindow).request<DraftCommandResult>(
					'draftCommand',
					'remote:draftCommand',
					{
						args: [request],
						// A timeout does not cancel the request: a stalled renderer still runs
						// it when it recovers, so a write must not be reported as not done.
						fallback: {
							success: false,
							error:
								request.action === 'list'
									? 'Maestro did not answer the draft request'
									: `Maestro did not confirm the draft ${request.action} in time. It may still apply: run \`maestro-cli drafts list\` before trying again.`,
						},
						unavailableFallback: { success: false, error: 'Maestro window is not available' },
						parse: normalizeDraftCommandResult,
						timeoutMs: request.action === 'attach' ? STATION_ATTACHMENT_TIMEOUT_MS : 3000,
					}
				);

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
		},

		// `maestro-cli tab pins`. Answered by the agent's owning window.
		messagePinCommand: (request: MessagePinCommandRequest) =>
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
			),

		// `maestro-cli tab refusals`. Answered by the agent's owning window.
		declinedStepCommand: (request: DeclinedStepCommandRequest) =>
			sessionBridge(request.sessionId).request<DeclinedStepCommandResult>(
				'declinedStepCommand',
				'remote:declinedStepCommand',
				{
					args: [request],
					fallback: { success: false, error: 'Maestro did not answer the declined-step request' },
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeDeclinedStepCommandResult,
					timeoutMs: 3000,
				}
			),

		// `maestro-cli auto-drive filter`. The agent's window knows how it launches.
		autoDriveFilterCommand: (request: AutoDriveFilterCommandRequest) =>
			sessionBridge(request.sessionId).request<AutoDriveFilterCommandResult>(
				'autoDriveFilterCommand',
				'remote:autoDriveFilterCommand',
				{
					args: [request],
					fallback: { success: false, error: 'Maestro did not answer the Auto Drive request' },
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeAutoDriveFilterCommandResult,
					timeoutMs: 5000,
				}
			),

		reorderTab: async (sessionId: string, tabId: string, toIndex: number) =>
			sessionBridge(sessionId).request<ReorderTabResult>('reorderTab', 'remote:reorderTab', {
				args: [sessionId, tabId, toIndex],
				fallback: { success: false, error: 'Maestro did not answer the move request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeReorderTabResult,
				timeoutMs: 3000,
			}),

		toggleBookmark: async (sessionId: string) =>
			sessionBridge(sessionId).send('toggleBookmark', 'remote:toggleBookmark', sessionId),

		openFileTab: async (sessionId: string, filePath: string, options: OpenFileTabOptions) =>
			sessionBridge(sessionId).send('openFileTab', 'remote:openFileTab', sessionId, filePath, {
				background: options.background,
				switchToAgent: options.switchToAgent,
				mediaMode: options.mediaMode,
				...(options.heading ? { heading: options.heading } : {}),
				...(options.documentChat ? { documentChat: true } : {}),
			}),

		openDocumentGraph: async (params) =>
			sessionBridge(params.sessionId).send('openDocumentGraph', 'remote:openDocumentGraph', params),

		refreshFileTree: async (sessionId: string) =>
			sessionBridge(sessionId).send('refreshFileTree', 'remote:refreshFileTree', sessionId),

		openModal: async (params) =>
			sessionBridge().request<OpenSurfaceResult>('openModal', 'remote:openModal', {
				args: [params],
				// Longer than the renderer's own wait for the surface to mount.
				timeoutMs: 6000,
				fallback: {
					success: false,
					error: 'Maestro did not confirm in time that it opened. It may still appear.',
				},
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeOpenSurfaceResult,
			}),
	});
}
