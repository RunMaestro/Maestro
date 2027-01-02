import type { PianolaQueueControl } from '../../../shared/pianola/pianola-dispatch';
import { ipcRenderer } from 'electron';
import { subscribeIpc, subscribeIpcSyncFallback } from '../ipc-helpers';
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
				/** The computer the person sent it from (`TurnInput.originHost`). */
				originHost?: string,
				/** No person typed it (`TurnInput.automated`). Said only beside `originHost`. */
				automated?: boolean,
				/** Sent over the client protocol: a hosted agent's turn (`MAESTRO_HOSTED_TURN`). */
				hostedTurn?: boolean
			) => void
		): (() => void) =>
			subscribeIpc<Parameters<typeof callback>>(
				'remote:enqueueCommand',
				(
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
					turnOverrides,
					agentText,
					entryId,
					originHost,
					automated,
					hostedTurn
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
						if (turnOverrides || agentText || entryId || originHost || hostedTurn)
							args.push(turnOverrides);
						if (agentText || entryId || originHost || hostedTurn) args.push(agentText);
						if (entryId || originHost || hostedTurn) args.push(entryId);
						if (originHost || hostedTurn) args.push(originHost);
						if ((originHost && automated) || hostedTurn) {
							args.push(originHost && automated ? true : undefined);
						}
						if (hostedTurn) args.push(true);
						callback(...args);
					} catch (error) {
						ipcRenderer.send(responseChannel, { success: false });
						throw error;
					}
				}
			),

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
				/** The tab already ran this message (a resend of its id): no turn started. */
				answered?: boolean;
				error?: string;
			}
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "list queue" from the CLI (`queue list`). */
		onRemoteListQueue: (
			callback: (sessionId: string | undefined, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcSyncFallback('remote:listQueue', { success: false, queues: [] }, callback),

		sendRemoteListQueueResponse: (
			responseChannel: string,
			result: { success: boolean; queues: unknown[]; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "remove queue item" from the CLI (`queue remove`). */
		onRemoteRemoveQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:removeQueueItem',
				{ success: false, removed: false },
				callback
			),

		sendRemoteRemoveQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; removed: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "set queue item paused" from the CLI (`queue hold` and `queue resume`). */
		onRemoteSetQueueItemPaused: (
			callback: (
				sessionId: string,
				itemId: string,
				paused: boolean,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:setQueueItemPaused',
				{ success: false, found: false },
				callback
			),

		sendRemoteSetQueueItemPausedResponse: (
			responseChannel: string,
			result: { success: boolean; found: boolean; paused?: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "merge queue item" from the CLI (`queue merge`). */
		onRemoteMergeQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:mergeQueueItem',
				{ success: false, merged: false },
				callback
			),

		sendRemoteMergeQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; merged: boolean; mergedIntoId?: string; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "edit queue item" from the CLI (`queue edit`) or a client's hosted queued card. */
		onRemoteEditQueueItem: (
			callback: (
				sessionId: string,
				itemId: string,
				edit: QueuedTurnEdit,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback('remote:editQueueItem', { success: false, found: false }, callback),

		sendRemoteEditQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; found: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/**
		 * Subscribe to remote "move queue item" from the CLI (`queue move`) or a
		 * client's hosted queued card's drag. `tabId` is null for a whole-queue move.
		 */
		onRemoteMoveQueueItem: (
			callback: (
				sessionId: string,
				itemId: string,
				toIndex: number,
				tabId: string | null,
				responseChannel: string
			) => void
		): (() => void) =>
			subscribeIpcSyncFallback('remote:moveQueueItem', { success: false, moved: false }, callback),

		sendRemoteMoveQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; moved: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "send queue item now" from the CLI (`queue send-now`) or a client's hosted queued card's Force Send. */
		onRemoteSendQueueItemNow: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcSyncFallback(
				'remote:sendQueueItemNow',
				{ success: false, sent: false },
				callback
			),

		sendRemoteSendQueueItemNowResponse: (
			responseChannel: string,
			result: { success: boolean; sent: boolean; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},

		/** Subscribe to remote "steer queue item" from the CLI (`queue steer`). */
		onRemoteSteerQueueItem: (
			callback: (sessionId: string, itemId: string, responseChannel: string) => void
		): (() => void) =>
			subscribeIpcSyncFallback('remote:steerQueueItem', { success: false }, callback),

		sendRemoteSteerQueueItemResponse: (
			responseChannel: string,
			result: { success: boolean; result?: QueueSteerResult; error?: string }
		): void => {
			ipcRenderer.send(responseChannel, result);
		},
	};
}
