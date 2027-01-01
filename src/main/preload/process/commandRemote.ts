import { ipcRenderer } from 'electron';
import { subscribeIpc } from '../ipc-helpers';
import type { AgentDelegationNotice } from '../../../shared/agentDelegation';
import type { ConsultChain } from '../../../shared/consultBudget';
import type { InterruptTurnResult } from '../../../shared/turnInterrupt';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import { REMOTE_COMMAND_CLAIM_CHANNEL } from '../../../shared/remoteCommandReceipt';
import type { RemoteAskerContext } from '../../../shared/crossAgentTypes';
import type {
	GetSessionHistoryOptions,
	LiveTabHistory,
} from '../../../shared/sessionHistoryMessages';

/** Helper to log via the main process logger. */
const log = (message: string, data?: unknown) => {
	ipcRenderer.invoke('logger:log', 'debug', message, 'Preload', data);
};

const logCallbackError = (label: string, error: unknown) => {
	ipcRenderer.invoke('logger:log', 'error', `Error invoking ${label} callback`, 'Preload', {
		error: String(error),
	});
};

export function createCommandRemoteApi() {
	return {
		/**
		 * Subscribe to remote command execution from web interface
		 * This allows web commands to go through the same code path as desktop commands
		 * inputMode is optional - if provided, renderer should use it instead of session state
		 *
		 * `receiptChannel` is the reply channel main mints per command; the
		 * renderer MUST answer it via `sendRemoteCommandReceipt` so the sender's
		 * `success` reflects delivery rather than "an IPC send was issued". A
		 * command with one is claimed from main before the callback runs, and
		 * dropped when main has stopped waiting for it. It is undefined for
		 * senders that do not wait for a receipt (main's own
		 * `remote:executeCommand` sends), so the renderer must tolerate that.
		 *
		 * `consultChain` is the place in a consult chain the turn this command
		 * starts takes, set only when a `maestro-cli dispatch` admitted it. The
		 * renderer hands it to the spawn as it is.
		 */
		onRemoteCommand: (
			callback: (
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				receiptChannel?: string,
				pianolaDispatchId?: string,
				ifLastMessageId?: string
			) => void
		): (() => void) => {
			log('Registering onRemoteCommand listener');
			return subscribeIpc<
				[
					sessionId: string,
					command: string,
					inputMode?: 'ai' | 'terminal',
					tabId?: string,
					force?: boolean,
					images?: string[],
					background?: boolean,
					consultChain?: ConsultChain,
					mentionRouting?: MentionRouting,
					pianolaDispatchId?: string,
					ifLastMessageId?: string,
					receiptChannel?: string,
				]
			>(
				'remote:executeCommand',
				(
					sessionId,
					command,
					inputMode,
					tabId,
					force,
					images,
					background,
					consultChain,
					mentionRouting,
					pianolaDispatchId,
					ifLastMessageId,
					receiptChannel
				) => {
					log('Received remote:executeCommand IPC', {
						sessionId,
						commandPreview: command?.substring(0, 50),
						inputMode,
						tabId,
						force,
						imageCount: images?.length ?? 0,
						background,
						mentionRouting,
						receiptChannel,
					});
					const run = () => {
						try {
							callback(
								sessionId,
								command,
								inputMode,
								tabId,
								force,
								images,
								background,
								consultChain,
								mentionRouting,
								receiptChannel,
								pianolaDispatchId,
								ifLastMessageId
							);
						} catch (error) {
							logCallbackError('remote command', error);
						}
					};
					// A sender that does not wait for a receipt has nothing to claim.
					if (!receiptChannel) {
						run();
						return;
					}
					// Claim the command before running any of it. Main refuses a claim
					// it has stopped waiting for, so a command this renderer picks up
					// late (it was frozen past the claim window) is dropped here
					// instead of running after its sender was told it failed. The
					// contract is in `src/shared/remoteCommandReceipt.ts`.
					ipcRenderer.invoke(REMOTE_COMMAND_CLAIM_CHANNEL, receiptChannel).then(
						(claimed) => {
							if (claimed === true) run();
							else log('Dropping remote command its sender stopped waiting for', { sessionId });
						},
						(error) => {
							ipcRenderer.invoke(
								'logger:log',
								'error',
								'Could not claim remote command',
								'Preload',
								{
									error: String(error),
								}
							);
						}
					);
				}
			);
		},

		/**
		 * Answer a `remote:executeCommand` receipt channel with the command's
		 * outcome. `accepted: true` means the turn started or the prompt was
		 * queued - NOT that it finished.
		 * `reason` names the branch that dropped it (session-not-found,
		 * tab-not-found, session-busy, unsupported-agent, ...) so the CLI can say
		 * why instead of reporting a meaningless `success: true`. `queued` says an accepted
		 * command waits in a hosted agent's host queue instead of running now.
		 */
		sendRemoteCommandReceipt: (
			receiptChannel: string,
			accepted: boolean,
			reason?: string,
			queued?: { itemId: string; position: number }
		): void => {
			log('Sending remote command receipt', { receiptChannel, accepted, reason, queued });
			ipcRenderer.send(receiptChannel, { accepted, reason, ...(queued ? { queued } : {}) });
		},

		/**
		 * Subscribe to live transcript reads from the CLI (`session show`). Answer
		 * with null for a tab this renderer does not hold.
		 */
		onRemoteReadTabHistory: (
			callback: (tabId: string, options: GetSessionHistoryOptions) => LiveTabHistory | null
		): (() => void) =>
			subscribeIpc<[tabId: string, options: GetSessionHistoryOptions, responseChannel: string]>(
				'remote:readTabHistory',
				(tabId, options, responseChannel) => {
					let history: LiveTabHistory | null = null;
					try {
						history = callback(tabId, options);
					} finally {
						ipcRenderer.send(responseChannel, history);
					}
				}
			),

		/**
		 * Subscribe to cross-agent consults asked for over the CLI
		 * (`maestro-cli ask`). Unlike `remote:executeCommand`, the reply is the
		 * ANSWER, not a delivery receipt - the caller is an agent blocked on a tool
		 * result - so the renderer answers `responseChannel` when the consulted
		 * agent finishes, which can be minutes later.
		 */
		onRemoteCrossAgentAsk: (
			callback: (
				request: {
					targetSessionId: string;
					question: string;
					fromSessionId?: string;
					fromTabId?: string;
					withContext?: boolean;
					consultChain?: ConsultChain;
					sideQuestion?: boolean;
					targetTabId?: string;
					startBefore?: number;
				} & RemoteAskerContext,
				responseChannel: string
			) => void
		): (() => void) => {
			log('Registering onRemoteCrossAgentAsk listener');
			return subscribeIpc<Parameters<typeof callback>>(
				'remote:crossAgentAsk',
				(request, responseChannel) => {
					log('Received remote:crossAgentAsk IPC', {
						targetSessionId: request?.targetSessionId,
						fromSessionId: request?.fromSessionId,
						withContext: request?.withContext,
						responseChannel,
					});
					try {
						callback(request, responseChannel);
					} catch (error) {
						logCallbackError('remote cross-agent ask', error);
					}
				}
			);
		},

		/** Answer a `remote:crossAgentAsk` channel with the consult's outcome. */
		sendRemoteCrossAgentAskResponse: (
			responseChannel: string,
			result: {
				success: boolean;
				answer?: string;
				error?: string;
				canceled?: boolean;
				targetAgentName?: string;
				targetTabId?: string;
			}
		): void => {
			log('Sending cross-agent ask response', {
				responseChannel,
				success: result?.success,
				answerLength: result?.answer?.length ?? 0,
			});
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to delegations an agent made from its own shell
		 * (`maestro-cli dispatch`), delivered to the window that owns the CALLER so
		 * the hand-off can be marked in its transcript. Fire-and-forget: there is
		 * no reply channel, because the dispatch already succeeded.
		 */
		onRemoteAgentDelegation: (callback: (notice: AgentDelegationNotice) => void): (() => void) =>
			subscribeIpc<[AgentDelegationNotice]>('remote:agentDelegation', (notice) => {
				try {
					callback(notice);
				} catch (error) {
					logCallbackError('remote agent delegation', error);
				}
			}),

		/**
		 * Subscribe to remote mode switch from web interface
		 * Forwards to desktop's toggleInputMode logic
		 */
		onRemoteSwitchMode: (
			callback: (sessionId: string, mode: 'ai' | 'terminal', background?: boolean) => void
		): (() => void) => {
			log('Registering onRemoteSwitchMode listener');
			return subscribeIpc<Parameters<typeof callback>>(
				'remote:switchMode',
				(sessionId, mode, background) => {
					log('Received remote:switchMode IPC', { sessionId, mode, background });
					callback(sessionId, mode, background === true);
				}
			);
		},

		/**
		 * Subscribe to remote stops (REST interrupt route, `maestro-cli interrupt`).
		 * Forwards to `interruptTurn()`, the function the desktop Stop runs.
		 * `tabId` narrows the stop to one tab; absent, the whole agent stops.
		 * `responseChannel` is the reply channel main mints per request; answer it
		 * with `sendRemoteInterruptResponse`.
		 */
		onRemoteInterrupt: (
			callback: (sessionId: string, tabId?: string, responseChannel?: string) => void
		): (() => void) =>
			subscribeIpc<[string, unknown?, unknown?]>(
				'remote:interrupt',
				(sessionId, tabId, responseChannel) =>
					callback(
						sessionId,
						typeof tabId === 'string' ? tabId : undefined,
						typeof responseChannel === 'string' ? responseChannel : undefined
					)
			),

		/** Answer a `remote:interrupt` channel with what the stop did. */
		sendRemoteInterruptResponse: (responseChannel: string, result: InterruptTurnResult): void => {
			log('Sending remote interrupt response', {
				responseChannel,
				success: result?.success,
				wasBusy: result?.wasBusy,
			});
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote session selection from web interface
		 * Forwards to desktop's setActiveSessionId logic
		 * Optional tabId to also switch to a specific tab within the session
		 */
		onRemoteSelectSession: (
			callback: (sessionId: string, tabId?: string) => void
		): (() => void) => {
			log('Registering onRemoteSelectSession listener');
			return subscribeIpc<Parameters<typeof callback>>(
				'remote:selectSession',
				(sessionId, tabId) => {
					log('Received remote:selectSession IPC', { sessionId, tabId });
					callback(sessionId, tabId);
				}
			);
		},
	};
}
