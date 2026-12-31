import { ipcRenderer } from 'electron';
import type { ConsultChain } from '../../../shared/consultBudget';
import { subscribeIpc, subscribeIpcSyncFallback } from '../ipc-helpers';
import type { MentionRouting } from '../../../shared/crossAgentContext';

export function createBrowserTabRemoteApi() {
	return {
		/**
		 * Subscribe to remote open browser tab from CLI/web interface.
		 * Renderer must ack success via sendRemoteOpenBrowserTabResponse.
		 * If the callback throws synchronously, ack false first so the CLI
		 * doesn't wait for the 5s response timeout, then rethrow for Sentry.
		 */
		onRemoteOpenBrowserTab: (
			callback: (
				sessionId: string,
				url: string,
				responseChannel: string,
				options: { background?: boolean }
			) => void
		): (() => void) =>
			subscribeIpc<
				[
					sessionId: string,
					url: string,
					responseChannel: string,
					options?: { background?: boolean },
				]
			>('remote:openBrowserTab', (sessionId, url, responseChannel, options) => {
				try {
					callback(sessionId, url, responseChannel, options ?? {});
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false });
					throw error;
				}
			}),

		/**
		 * Send response for remote open browser tab. The tab id lets the caller
		 * close the tab again later (see `sendRemoteCloseBrowserTabResponse`).
		 */
		sendRemoteOpenBrowserTabResponse: (
			responseChannel: string,
			success: boolean,
			tabId?: string
		): void => {
			ipcRenderer.send(responseChannel, { success, tabId });
		},

		/**
		 * Subscribe to remote close browser tab from CLI/web interface.
		 * Renderer must ack via sendRemoteCloseBrowserTabResponse.
		 */
		onRemoteCloseBrowserTab: (
			callback: (tabId: string, responseChannel: string) => void
		): (() => void) => subscribeIpcSyncFallback('remote:closeBrowserTab', false, callback),

		/** Send response for remote close browser tab */
		sendRemoteCloseBrowserTabResponse: (responseChannel: string, success: boolean): void => {
			ipcRenderer.send(responseChannel, success);
		},

		/**
		 * Subscribe to remote open terminal tab from CLI/web interface.
		 * Renderer must ack success via sendRemoteOpenTerminalTabResponse.
		 * Ack false before rethrowing synchronous callback errors so the CLI
		 * doesn't wait for the 5s response timeout.
		 */
		onRemoteOpenTerminalTab: (
			callback: (
				sessionId: string,
				config: { cwd?: string; shell?: string; name?: string | null; command?: string },
				responseChannel: string,
				options: { background?: boolean }
			) => void
		): (() => void) =>
			subscribeIpc<
				[
					sessionId: string,
					config: { cwd?: string; shell?: string; name?: string | null; command?: string },
					responseChannel: string,
					options?: { background?: boolean },
				]
			>('remote:openTerminalTab', (sessionId, config, responseChannel, options) => {
				try {
					callback(sessionId, config, responseChannel, {
						background: options?.background === true,
					});
				} catch (error) {
					ipcRenderer.send(responseChannel, false);
					throw error;
				}
			}),

		/** Send response for remote open terminal tab */
		sendRemoteOpenTerminalTabResponse: (
			responseChannel: string,
			success: boolean,
			tabId?: string,
			error?: string
		): void => {
			ipcRenderer.send(responseChannel, { success, tabId, ...(error && { error }) });
		},

		/**
		 * Subscribe to remote writes into an existing terminal tab from CLI/web
		 * interface. Renderer must ack via sendRemoteWriteTerminalTabResponse.
		 */
		onRemoteWriteTerminalTab: (
			callback: (
				sessionId: string,
				payload: { tabRef?: string; data: string },
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:writeTerminalTab',
				{ success: false, error: 'Renderer error' },
				callback
			),

		/**
		 * Send response for a remote terminal write. The resolved tab is echoed
		 * back so the CLI can report which terminal actually received the command.
		 */
		sendRemoteWriteTerminalTabResponse: (
			responseChannel: string,
			success: boolean,
			result?: { error?: string; tabId?: string; tabName?: string }
		): void => {
			ipcRenderer.send(responseChannel, { success, ...result });
		},

		/** Subscribe to remote terminal tab listing from CLI/web interface. */
		onRemoteListTerminalTabs: (
			callback: (sessionId: string | undefined, responseChannel: string) => void
		): (() => void) => subscribeIpcSyncFallback('remote:listTerminalTabs', [], callback),

		/** Send response for a remote terminal tab listing. */
		sendRemoteListTerminalTabsResponse: (responseChannel: string, tabs: unknown[]): void => {
			ipcRenderer.send(responseChannel, tabs);
		},

		/**
		 * Subscribe to remote terminal scrollback reads from CLI/web interface.
		 * Renderer must ack via sendRemoteReadTerminalTabResponse.
		 */
		onRemoteReadTerminalTab: (
			callback: (
				sessionId: string,
				payload: { tabRef?: string; tail?: number },
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:readTerminalTab',
				{ success: false, error: 'Renderer error' },
				callback
			),

		/**
		 * Send response for a remote terminal scrollback read. The resolved tab is
		 * echoed back so the CLI can report which terminal it actually read.
		 */
		sendRemoteReadTerminalTabResponse: (
			responseChannel: string,
			success: boolean,
			result?: {
				error?: string;
				tabId?: string;
				tabName?: string;
				cwd?: string;
				state?: string;
				content?: string;
				totalLines?: number;
			}
		): void => {
			ipcRenderer.send(responseChannel, { success, ...result });
		},

		/**
		 * Subscribe to remote "new AI tab with prompt" from CLI/web interface.
		 * Renderer must ack success via sendRemoteNewAITabWithPromptResponse.
		 * Ack false before rethrowing synchronous callback errors so the CLI
		 * doesn't wait for the 5s response timeout. `fromSessionId` is the agent
		 * that dispatched the prompt, when one did.
		 */
		onRemoteNewAITabWithPrompt: (
			callback: (
				sessionId: string,
				prompt: string,
				responseChannel: string,
				background?: boolean,
				hidden?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				control?: import('../../../shared/pianola/pianola-dispatch').PianolaNewTabControl,
				quietCompletion?: boolean,
				fromSessionId?: string
			) => void
		): (() => void) =>
			subscribeIpc<Parameters<typeof callback>>(
				'remote:newAITabWithPrompt',
				(
					sessionId,
					prompt,
					responseChannel,
					background,
					hidden,
					consultChain,
					mentionRouting,
					control,
					quietCompletion,
					fromSessionId
				) => {
					try {
						callback(
							sessionId,
							prompt,
							responseChannel,
							background,
							hidden,
							consultChain,
							mentionRouting,
							control,
							quietCompletion,
							fromSessionId
						);
					} catch (error) {
						ipcRenderer.send(responseChannel, false);
						throw error;
					}
				}
			),

		/**
		 * Send response for remote "new AI tab with prompt".
		 * `tabId` is the id of the freshly-created tab - surfaced so
		 * `maestro-cli dispatch --new-tab` can return an addressable id to its
		 * caller without owning a persistent channel. `queued` says the prompt is
		 * waiting behind the agent's current turn rather than running now, and
		 * `error` is the renderer's own reason for a refusal - without it the CLI
		 * can only see a missing tab id and has to guess why.
		 */
		sendRemoteNewAITabWithPromptResponse: (
			responseChannel: string,
			result: { success: boolean; tabId?: string; queued?: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
