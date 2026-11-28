import type { PianolaQueueControl } from '../../../shared/pianola/pianola-dispatch';
import { ipcRenderer } from 'electron';
import type { QueueSteerResult } from '../../../shared/chatSteering';
import type { ConsultChain } from '../../../shared/consultBudget';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import type {
	QueuedTurnEdit,
	TurnAgentText,
	TurnOverrides,
} from '../../../shared/maestro-lib/client/types';

export function createQueueRemoteApi() {
	return {
		/**
		 * Subscribe to remote "enqueue command" from the CLI (`dispatch --queue`).
		 * The renderer decides queue-vs-dispatch and must ack via
		 * sendRemoteEnqueueCommandResponse. Ack failure before rethrowing
		 * synchronous callback errors so the CLI doesn't wait for the timeout.
		 */
		onRemoteEnqueueCommand: (
			callback: (
				sessionId: string,
				command: string,
				responseChannel: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				images?: string[],
				background?: boolean,
				held?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				dispatchCallback?: boolean,
				control?: PianolaQueueControl,
				/** A Federation sender's own tab chips for this one message (`TurnInput.overrides`). */
				turnOverrides?: TurnOverrides,
				/** A Federation sender's agent-only text for this turn (`agentContext`, `agentNotes`). */
				agentText?: TurnAgentText,
				/** The id a Federation sender named for the message's entry (`TurnInput.entryId`). */
				entryId?: string,
				/** Sent over the client protocol: a hosted agent's turn (`MAESTRO_HOSTED_TURN`). */
				hostedTurn?: boolean
			) => void
		): (() => void) => {
			/**
			 * Forward queue IPC arguments including held state and admission control. On synchronous
			 * callback failure, send an explicit unsuccessful response and propagate the error.
			 */
			const handler = (
				_: unknown,
				sessionId: string,
				command: string,
				responseChannel: string,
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
				try {
					const args: Parameters<typeof callback> = [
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
						control,
					];
					if (turnOverrides || agentText || entryId || hostedTurn) args.push(turnOverrides);
					if (agentText || entryId || hostedTurn) args.push(agentText);
					if (entryId || hostedTurn) args.push(entryId);
					if (hostedTurn) args.push(true);
					callback(...args);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:enqueueCommand', handler);
			return () => ipcRenderer.removeListener('remote:enqueueCommand', handler);
		},

		/**
		 * Send response for remote "enqueue command". Carries the queue outcome
		 * (queued vs dispatched now, position, item id) so `maestro-cli dispatch
		 * --queue` can report status to its caller.
		 */
		sendRemoteEnqueueCommandResponse: (
			responseChannel: string,
			result: {
				success: boolean;
				tabId?: string;
				queued?: boolean;
				queuePosition?: number;
				queueLength?: number;
				itemId?: string;
				/** The text was one of Maestro's own commands, run for the tab: no turn started. */
				ran?: boolean;
				error?: string;
			}
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "list queue" from the CLI (`queue list`). Renderer
		 * replies via sendRemoteListQueueResponse.
		 */
		onRemoteListQueue: (
			callback: (sessionId: string | undefined, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string | undefined, responseChannel: string) => {
				try {
					callback(sessionId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, queues: [] });
					throw error;
				}
			};
			ipcRenderer.on('remote:listQueue', handler);
			return () => ipcRenderer.removeListener('remote:listQueue', handler);
		},

		sendRemoteListQueueResponse: (
			responseChannel: string,
			result: { success: boolean; queues: unknown[]; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "remove queue item" from the CLI (`queue remove`).
		 * Renderer replies via sendRemoteRemoveQueueItemResponse.
		 */
		onRemoteRemoveQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, itemId: string, responseChannel: string) => {
				try {
					callback(sessionId, itemId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, removed: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:removeQueueItem', handler);
			return () => ipcRenderer.removeListener('remote:removeQueueItem', handler);
		},

		sendRemoteRemoveQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; removed: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "set queue item paused" from the CLI (`queue hold`
		 * and `queue resume`). Renderer replies via sendRemoteSetQueueItemPausedResponse.
		 */
		onRemoteSetQueueItemPaused: (
			callback: (
				sessionId: string,
				itemId: string,
				paused: boolean,
				responseChannel: string
			) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				itemId: string,
				paused: boolean,
				responseChannel: string
			) => {
				try {
					callback(sessionId, itemId, paused, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, found: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:setQueueItemPaused', handler);
			return () => ipcRenderer.removeListener('remote:setQueueItemPaused', handler);
		},

		sendRemoteSetQueueItemPausedResponse: (
			responseChannel: string,
			result: { success: boolean; found: boolean; paused?: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "merge queue item" from the CLI (`queue merge`).
		 * Renderer replies via sendRemoteMergeQueueItemResponse.
		 */
		onRemoteMergeQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, itemId: string, responseChannel: string) => {
				try {
					callback(sessionId, itemId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, merged: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:mergeQueueItem', handler);
			return () => ipcRenderer.removeListener('remote:mergeQueueItem', handler);
		},

		sendRemoteMergeQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; merged: boolean; mergedIntoId?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "edit queue item" from the CLI (`queue edit`) or a
		 * client's hosted queued card. Renderer replies via sendRemoteEditQueueItemResponse.
		 */
		onRemoteEditQueueItem: (
			callback: (
				sessionId: string,
				itemId: string,
				edit: QueuedTurnEdit,
				responseChannel: string
			) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				itemId: string,
				edit: QueuedTurnEdit,
				responseChannel: string
			) => {
				try {
					callback(sessionId, itemId, edit, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, found: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:editQueueItem', handler);
			return () => ipcRenderer.removeListener('remote:editQueueItem', handler);
		},

		sendRemoteEditQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; found: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "move queue item" from the CLI (`queue move`) or a
		 * client's hosted queued card's drag. `tabId` is null for a whole-queue
		 * move. Renderer replies via sendRemoteMoveQueueItemResponse.
		 */
		onRemoteMoveQueueItem: (
			callback: (
				sessionId: string,
				itemId: string,
				toIndex: number,
				tabId: string | null,
				responseChannel: string
			) => void
		): (() => void) => {
			const handler = (
				_: unknown,
				sessionId: string,
				itemId: string,
				toIndex: number,
				tabId: string | null,
				responseChannel: string
			) => {
				try {
					callback(sessionId, itemId, toIndex, tabId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, moved: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:moveQueueItem', handler);
			return () => ipcRenderer.removeListener('remote:moveQueueItem', handler);
		},

		sendRemoteMoveQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; moved: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "send queue item now" from the CLI (`queue send-now`)
		 * or a client's hosted queued card's Force Send. Renderer replies via
		 * sendRemoteSendQueueItemNowResponse.
		 */
		onRemoteSendQueueItemNow: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, itemId: string, responseChannel: string) => {
				try {
					callback(sessionId, itemId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false, sent: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:sendQueueItemNow', handler);
			return () => ipcRenderer.removeListener('remote:sendQueueItemNow', handler);
		},

		sendRemoteSendQueueItemNowResponse: (
			responseChannel: string,
			result: { success: boolean; sent: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "steer queue item" from the CLI (`queue steer`).
		 * Renderer replies via sendRemoteSteerQueueItemResponse.
		 */
		onRemoteSteerQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) => {
			const handler = (_: unknown, sessionId: string, itemId: string, responseChannel: string) => {
				try {
					callback(sessionId, itemId, responseChannel);
				} catch (error) {
					ipcRenderer.send(responseChannel, { success: false });
					throw error;
				}
			};
			ipcRenderer.on('remote:steerQueueItem', handler);
			return () => ipcRenderer.removeListener('remote:steerQueueItem', handler);
		},

		sendRemoteSteerQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; result?: QueueSteerResult; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
