/**
 * Queue domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: enqueue_command,
 * list_queue, remove_queue_item, steer_queue_item, set_queue_item_paused,
 * merge_queue_item, edit_queue_item, move_queue_item, send_queue_item_now.
 */

import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { parseConsultChain } from '../../../../shared/consultBudget';
import { getDispatchCallbackRegistry } from '../../../dispatch-callbacks';
import { isAiTabRetryPending } from '../../../utils/ai-tab-retry-state';
import {
	armDispatchCallback,
	dispatchCallbackAckFields,
	hasNotifyOnComplete,
	wantsDispatchCallback,
} from './dispatchCallbacks';
import { noteDispatchDelegation } from './agentDelegation';
import {
	getSessionMetadata,
	invokeCallbackReply,
	LOG_CONTEXT,
	type MessageHandlerFn,
} from './shared';
import { parseMentionRoutingField } from '../../../../shared/crossAgentContext';
import type {
	WebClient,
	WebClientMessage,
	MessageHandlerCallbacks,
	MessageHandlerContext,
} from './types';
import { dispatchSupervision } from './dispatchSupervision';
import { generateUUID } from '../../../../shared/uuid';
import { newTabAdmission } from './tabs';
import * as pianolaStore from '../../../pianola/pianola-store-main';
import {
	normalizeOriginHost,
	normalizeTurnOverrides,
	parseQueuedTurnEdit,
	readTurnAgentText,
	readTurnEntryId,
	type TurnAgentText,
} from '../../../../shared/maestro-lib/client/types';
import {
	isSameUserEntry,
	userTurnSpan,
	tabRunsUserEntry,
	userEntryAnswered,
	type SentUserEntry,
} from '../../../../shared/maestro-lib/agents/rules';
import { invokeAsBridge } from '../bridgeHandlers';
import { resolveToDataUrl } from '../../../storage/session-image-store';
import type { QueuedItemSnapshot, QueueSessionSnapshot } from '../../types';
import { queueChangesSeqs } from '../../queue-change-frames';

/**
 * Handle enqueue_command message - hand a CLI prompt to the renderer's
 * authoritative execution queue. When the target session is busy the prompt
 * is appended to `session.executionQueue` (FIFO); when idle it is dispatched
 * immediately through the same path as a plain send. Used by
 * `maestro-cli dispatch --queue`. Unlike `send_command`, this never rejects a
 * busy target: waiting in line is the whole point of the mode.
 */
export function handleEnqueueCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const command = typeof message.command === 'string' ? message.command : '';
	const clientInputMode = message.inputMode as 'ai' | 'terminal' | undefined;
	const requestedTabId = typeof message.tabId === 'string' ? message.tabId : undefined;
	const background = message.background === true;
	// Queue Held (`dispatch --queue --held`): queue it paused, even on an idle agent.
	const held = message.held === true;
	const images = Array.isArray(message.images)
		? (message.images as unknown[]).filter((v): v is string => typeof v === 'string')
		: undefined;
	// The queued turn's place in a consult chain, admitted and paid for by
	// `maestro-cli dispatch --queue` (see handleSendCommand). It rides the queue
	// item, so the turn takes it whenever the queue reaches it.
	const consultChain = parseConsultChain(message.consultChain);
	// A Federation client's own tab chips for this one message (`TurnInput.overrides`).
	const turnOverrides = normalizeTurnOverrides(message.turnOverrides);
	// Sent over the client protocol (`turns.send`): the turn is a hosted agent's, so it runs with
	// `MAESTRO_HOSTED_TURN` the way a `maestro-cli host` turn does.
	const hostedTurn = message.hostedTurn === true;

	logger.info(
		`[Web] Received enqueue_command: session=${sessionId}, tab=${requestedTabId ?? 'active'}, commandLen=${command.length}, images=${images?.length ?? 0}`,
		LOG_CONTEXT
	);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'enqueue_command_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	const hasImages = !!images && images.length > 0;
	if (!sessionId || (!command && !hasImages)) {
		sendErrorResult('Missing sessionId or command');
		return;
	}

	// A Federation client's agent-only text for this turn (a consult's replies ahead, the
	// `@mention` notes behind), read as the headless host reads it: one this host cannot take
	// refuses the send, never a turn that answers without it.
	const agentContext = readTurnAgentText(message.agentContext, 'agentContext');
	if (!agentContext.ok) {
		sendErrorResult(agentContext.error);
		return;
	}
	const agentNotes = readTurnAgentText(message.agentNotes, 'agentNotes');
	if (!agentNotes.ok) {
		sendErrorResult(agentNotes.error);
		return;
	}
	const agentText: TurnAgentText | undefined =
		agentContext.value || agentNotes.value
			? {
					...(agentContext.value ? { agentContext: agentContext.value } : {}),
					...(agentNotes.value ? { agentNotes: agentNotes.value } : {}),
				}
			: undefined;

	const dispatchId = typeof message.dispatchId === 'string' ? message.dispatchId : generateUUID();
	const coverage = dispatchSupervision(ctx, client, sessionId, dispatchId, requestedTabId);
	if (coverage.managed) {
		const routing = parseMentionRoutingField(message.mentionRouting);
		if (coverage.error || !routing.ok || clientInputMode === 'terminal' || agentText) {
			ctx.send(client, {
				type: 'enqueue_command_result',
				success: false,
				sessionId,
				dispatchId,
				admission: coverage.receipt ? { ...coverage.receipt, outcome: 'rejected' } : undefined,
				error:
					coverage.error ??
					(!routing.ok
						? routing.error
						: agentText
							? 'A supervised dispatch cannot carry agent-only text.'
							: 'Managed queue requires a local AI turn'),
				requestId: message.requestId,
			});
			return;
		}
		// A retry without --tab must retain the original binding even after active-tab changes.
		const targetTabId =
			requestedTabId ??
			pianolaStore.readDispatchAdmission(dispatchId)?.targetTabId ??
			getSessionMetadata(ctx, sessionId)?.activeTabId;
		if (!targetTabId) {
			sendErrorResult('DispatchTargetUnavailable');
			return;
		}
		void newTabAdmission(ctx)
			.runQueue(
				client,
				{
					dispatchId,
					targetAgentId: sessionId,
					targetTabId,
					prompt: command,
					background,
					hidden: false,
					held,
					images,
					consultChain,
					mentionRouting: routing.routing,
					callbackIntent: {
						notifyOnComplete: message.notifyOnComplete,
						callbackTab: message.callbackTab,
						callbackTimeout: message.callbackTimeout,
						callbackPrompt: message.callbackPrompt,
					},
				},
				(tabId) => {
					const armed = armDispatchCallback(ctx, message, {
						agentId: sessionId,
						tabId,
						prompt: command,
						isNewTab: false,
						pendingAdmissionId: dispatchId,
					});
					if (armed.error) throw new Error(armed.error);
					return armed.callbackId;
				}
			)
			.then(({ receipt, callbackId, durable }) => {
				ctx.send(client, {
					type: 'enqueue_command_result',
					success: durable,
					durable,
					queuedAccepted: durable,
					queued: durable,
					unknown: !durable,
					sessionId,
					tabId: receipt.targetTabId,
					itemId: receipt.queueItemId,
					dispatchId,
					admission: receipt,
					...dispatchCallbackAckFields(callbackId),
					...(!durable
						? {
								error:
									'Queue admission unknown; reconcile with the same dispatchId. Do not resend.',
							}
						: {}),
					requestId: message.requestId,
				});
			})
			.catch((error) => {
				ctx.send(client, {
					type: 'enqueue_command_result',
					success: false,
					sessionId,
					tabId: targetTabId,
					itemId: dispatchId,
					dispatchId,
					unknown:
						!/Dispatch(Intent|Caller|Target)Mismatch|CallerRunUnavailable|InvalidDispatchId|Pianola/.test(
							String(error)
						),
					admission: coverage.receipt
						? {
								...coverage.receipt,
								targetTabId,
								queueItemId: dispatchId,
								outcome:
									/Dispatch(Intent|Caller|Target)Mismatch|CallerRunUnavailable|InvalidDispatchId|Pianola/.test(
										String(error)
									)
										? 'rejected'
										: 'unknown',
							}
						: undefined,
					error: error instanceof Error ? error.message : String(error),
					requestId: message.requestId,
				});
			});
		return;
	}

	if (!getSessionMetadata(ctx, sessionId)) {
		sendErrorResult('Session not found');
		return;
	}

	const enqueueCommand = ctx.callbacks.enqueueCommand;
	if (!enqueueCommand) {
		sendErrorResult('Enqueue not configured');
		return;
	}

	// `dispatch --queue --routing`: refuse a routing that is not one rather than
	// queue the prompt on the wording's routing.
	const routingField = parseMentionRoutingField(message.mentionRouting);
	if (!routingField.ok) {
		sendErrorResult(routingField.error);
		return;
	}
	const routing = routingField.routing;

	// The id a Federation client named for the message's entry (`TurnInput.entryId`).
	const entryId = readTurnEntryId(message.entryId);
	// The computer the person sent it from (`TurnInput.originHost`).
	const originHost = normalizeOriginHost(message.originHost);

	const enqueue = (): void => {
		// Same pre-arm rationale as send_command. A queued prompt can sit behind a
		// predecessor turn for minutes; the entry stays `pending` until OUR
		// process spawns, so the predecessor's exit cannot fire it.
		let enqueueCallbackId: string | undefined;
		// An Auto Run task's dispatch is tracked the same way, but only with a tab
		// to correlate on: without one it is handed over untracked, never refused.
		if (wantsDispatchCallback(message) && (requestedTabId || hasNotifyOnComplete(message))) {
			if (!requestedTabId) {
				sendErrorResult('--notify-on-complete requires an explicit target tab');
				return;
			}
			const armed = armDispatchCallback(ctx, message, {
				agentId: sessionId,
				tabId: requestedTabId,
				prompt: command ?? '',
				isNewTab: false,
			});
			if (armed.error) {
				sendErrorResult(armed.error);
				return;
			}
			enqueueCallbackId = armed.callbackId;
		}
		const cancelArmedCallback = () => {
			if (enqueueCallbackId) getDispatchCallbackRegistry()?.cancel(enqueueCallbackId);
		};

		const enqueueArgs: Parameters<MessageHandlerCallbacks['enqueueCommand']> = [
			sessionId,
			command ?? '',
			clientInputMode,
			requestedTabId,
			images,
			background,
			held,
			consultChain,
			routing,
		];
		// The overrides ride after the dispatch-callback and admission slots, which this path leaves
		// empty; the agent-only text rides after the overrides, then the id the client named for the
		// message's entry (the host writes the message under it, as a headless host does, so the
		// client's kept bubble and the host's copy are one entry), then the sender's computer, then
		// the hosted-turn mark.
		if (turnOverrides || agentText || entryId || originHost || hostedTurn) {
			enqueueArgs.push(undefined, undefined, turnOverrides);
		}
		if (agentText || entryId || originHost || hostedTurn) enqueueArgs.push(agentText);
		if (entryId || originHost || hostedTurn) enqueueArgs.push(entryId);
		if (originHost || hostedTurn) enqueueArgs.push(originHost);
		if ((originHost && message.automated === true) || hostedTurn) {
			enqueueArgs.push(originHost && message.automated === true ? true : undefined);
		}
		if (hostedTurn) enqueueArgs.push(true);

		enqueueCommand(...enqueueArgs)
			.then((result) => {
				if (!result.success) cancelArmedCallback();
				else if (enqueueCallbackId && result.queued && result.itemId) {
					getDispatchCallbackRegistry()?.bindQueuedItem(enqueueCallbackId, result.itemId);
				}
				ctx.send(client, {
					type: 'enqueue_command_result',
					success: result.success,
					sessionId,
					...(coverage.receipt
						? {
								dispatchId,
								admission: {
									...coverage.receipt,
									targetTabId: result.tabId,
									queueItemId: result.itemId,
									outcome: result.success ? (result.queued ? 'queued' : 'accepted') : 'rejected',
								},
							}
						: {}),
					...(result.success ? dispatchCallbackAckFields(enqueueCallbackId) : {}),
					...(result.tabId ? { tabId: result.tabId } : {}),
					...(result.queued !== undefined ? { queued: result.queued } : {}),
					...(result.queuePosition !== undefined ? { queuePosition: result.queuePosition } : {}),
					...(result.queueLength !== undefined ? { queueLength: result.queueLength } : {}),
					...(result.itemId ? { itemId: result.itemId } : {}),
					...(result.ran ? { ran: true } : {}),
					...(result.answered ? { answered: true } : {}),
					...(result.unknown ? { unknown: true } : {}),
					...(result.error ? { error: result.error } : {}),
					requestId: message.requestId,
				});
				if (result.success && clientInputMode !== 'terminal') {
					noteDispatchDelegation(ctx, message, {
						targetSessionId: sessionId,
						targetTabId: result.tabId ?? requestedTabId,
						prompt: command ?? '',
						queued: result.queued === true,
					});
				}
			})
			.catch((error) => {
				cancelArmedCallback();
				captureException(error instanceof Error ? error : new Error(String(error)), {
					extra: { area: 'web-server', handler: 'enqueue_command', sessionId },
				});
				sendErrorResult(`Failed to enqueue command: ${error.message}`);
			});
	};

	// The resend of a message this tab already answered (a Federation client lost track of the turn:
	// a cut link, a restart): it ran once and never runs again, and the client is told it already
	// ran (`TurnSendReceipt` `answered`), as a headless host answers it.
	if (entryId && requestedTabId) {
		void desktopTabAnswered(sessionId, requestedTabId, {
			id: entryId,
			text: command,
			images,
		}).then((answered) => {
			if (!answered) {
				enqueue();
				return;
			}
			ctx.send(client, {
				type: 'enqueue_command_result',
				success: true,
				sessionId,
				tabId: requestedTabId,
				queued: false,
				// `retrying`: this desktop's own Agent Resilience holds the message and sends it
				// (`TurnSendReceipt` `retrying`). `answered` too, for a client too old to know it.
				answered: true,
				...(answered === 'retrying' ? { retrying: true } : {}),
				requestId: message.requestId,
			});
		});
		return;
	}
	enqueue();
}

/**
 * A queue snapshot's images for the client that reads it. A Federation client asks for them
 * (`inlineImages`): each store ref becomes the data URL it names, since the client cannot read this
 * machine's store, and a ref whose file is gone is dropped, as a spawn drops it. Any other reader
 * (`maestro-cli queue list`) gets the items without them, as before.
 */
export async function withQueueImages(
	queues: QueueSessionSnapshot[],
	inline: boolean
): Promise<QueueSessionSnapshot[]> {
	return Promise.all(
		queues.map(async (queue) => ({
			...queue,
			items: await withQueueItemImages(queue.items, inline),
		}))
	);
}

/** One agent's queued items with their images for the client (`withQueueImages()`). */
export async function withQueueItemImages(
	items: QueuedItemSnapshot[],
	inline: boolean
): Promise<QueuedItemSnapshot[]> {
	return Promise.all(
		items.map(async ({ images, ...item }) => {
			if (!inline || !images?.length) return item;
			const resolved = await Promise.all(images.map((image) => resolveToDataUrl(image)));
			const inlined = resolved.filter((image): image is string => image !== null);
			return inlined.length > 0 ? { ...item, images: inlined } : item;
		})
	);
}

/**
 * Handle list_queue message - return a snapshot of the renderer's execution
 * queue(s). Used by `maestro-cli queue list` and a Federation client's queue
 * read. When sessionId is omitted, every session with queued items is returned.
 */
export function handleListQueue(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined;
	// Capture queue seqs BEFORE reading so a client applying incremental queue
	// changes knows the exact baseline seq this snapshot reflects.
	const seqsAtRead = queueChangesSeqs();
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'listQueue',
		notConfigured: 'List queue not configured',
		replyType: 'list_queue_result',
		invoke: async (cb) => {
			const result = await cb(sessionId);
			const queues = (await withQueueImages(result.queues, message.inlineImages === true)).map(
				(queue) => ({ ...queue, queueSeq: seqsAtRead.get(queue.sessionId) ?? 0 })
			);
			return { ...result, queues };
		},
		formatReply: (result) => ({
			success: result.success,
			queues: result.queues,
			...(!sessionId && seqsAtRead.size > 0 ? { queueSeqs: Object.fromEntries(seqsAtRead) } : {}),
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'list_queue',
		errorExtra: { sessionId },
		typedFailureExtra: { queues: [] },
		errorPrefix: 'Failed to list queue',
	});
}

export function handleRemoveQueueItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'remove_queue_item_result',
			success: false,
			removed: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'removeQueueItem',
		notConfigured: 'Remove queue item not configured',
		replyType: 'remove_queue_item_result',
		invoke: (cb) => cb(sessionId, itemId),
		formatReply: (result) => ({
			success: result.success,
			removed: result.removed,
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'remove_queue_item',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { removed: false },
		errorPrefix: 'Failed to remove queue item',
	});
}

export function handleSteerQueueItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'steer_queue_item_result',
			success: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'steerQueueItem',
		notConfigured: 'Steer queue item not configured',
		replyType: 'steer_queue_item_result',
		invoke: (cb) => cb(sessionId, itemId),
		formatReply: (result) => ({
			success: result.success,
			...(result.result ? { result: result.result } : {}),
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'steer_queue_item',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: {},
		errorPrefix: 'Failed to steer queue item',
	});
}

export function handleSetQueueItemPaused(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId || typeof message.paused !== 'boolean') {
		ctx.send(client, {
			type: 'set_queue_item_paused_result',
			success: false,
			found: false,
			error: 'Missing sessionId, itemId, or paused',
			requestId: message.requestId,
		});
		return;
	}
	const paused = message.paused;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'setQueueItemPaused',
		notConfigured: 'Set queue item paused not configured',
		replyType: 'set_queue_item_paused_result',
		invoke: (cb) => cb(sessionId, itemId, paused),
		formatReply: (result) => ({
			success: result.success,
			found: result.found,
			...(result.paused !== undefined ? { paused: result.paused } : {}),
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'set_queue_item_paused',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { found: false },
		errorPrefix: 'Failed to set queue item paused',
	});
}

export function handleMergeQueueItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'merge_queue_item_result',
			success: false,
			merged: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'mergeQueueItem',
		notConfigured: 'Merge queue item not configured',
		replyType: 'merge_queue_item_result',
		invoke: (cb) => cb(sessionId, itemId),
		formatReply: (result) => ({
			success: result.success,
			merged: result.merged,
			...(result.mergedIntoId ? { mergedIntoId: result.mergedIntoId } : {}),
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'merge_queue_item',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { merged: false },
		errorPrefix: 'Failed to merge queue item',
	});
}

export function handleEditQueueItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'edit_queue_item_result',
			success: false,
			found: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	const parsed = parseQueuedTurnEdit(message);
	if ('error' in parsed) {
		ctx.send(client, {
			type: 'edit_queue_item_result',
			success: false,
			found: false,
			error: parsed.error,
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'editQueueItem',
		notConfigured: 'Edit queue item not configured',
		replyType: 'edit_queue_item_result',
		invoke: (cb) => cb(sessionId, itemId, parsed.edit),
		formatReply: (result) => ({ ...result }),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'edit_queue_item',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { found: false },
		errorPrefix: 'Failed to edit queue item',
	});
}

export function handleMoveQueueItem(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	const tabId = typeof message.tabId === 'string' && message.tabId ? message.tabId : undefined;
	const toIndex = message.toIndex;
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'move_queue_item_result',
			success: false,
			moved: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	if (typeof toIndex !== 'number' || !Number.isInteger(toIndex) || toIndex < 0) {
		ctx.send(client, {
			type: 'move_queue_item_result',
			success: false,
			moved: false,
			error: 'toIndex must be a whole number, 0 or more',
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'moveQueueItem',
		notConfigured: 'Move queue item not configured',
		replyType: 'move_queue_item_result',
		invoke: (cb) => cb(sessionId, itemId, toIndex, tabId),
		formatReply: (result) => ({ ...result }),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'move_queue_item',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { moved: false },
		errorPrefix: 'Failed to move queue item',
	});
}

export function handleSendQueueItemNow(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const itemId = typeof message.itemId === 'string' ? message.itemId : '';
	if (!sessionId || !itemId) {
		ctx.send(client, {
			type: 'send_queue_item_now_result',
			success: false,
			sent: false,
			error: 'Missing sessionId or itemId',
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'sendQueueItemNow',
		notConfigured: 'Send queue item now not configured',
		replyType: 'send_queue_item_now_result',
		invoke: (cb) => cb(sessionId, itemId),
		formatReply: (result) => ({ ...result }),
		errorMode: 'typed',
		captureRejection: true,
		handlerName: 'send_queue_item_now',
		errorExtra: { sessionId, itemId },
		typedFailureExtra: { sent: false },
		errorPrefix: 'Failed to send queue item now',
	});
}

export const QUEUE_HANDLERS: Record<string, MessageHandlerFn> = {
	enqueue_command: handleEnqueueCommand,
	list_queue: handleListQueue,
	remove_queue_item: handleRemoveQueueItem,
	steer_queue_item: handleSteerQueueItem,
	set_queue_item_paused: handleSetQueueItemPaused,
	merge_queue_item: handleMergeQueueItem,
	edit_queue_item: handleEditQueueItem,
	move_queue_item: handleMoveQueueItem,
	send_queue_item_now: handleSendQueueItemNow,
};

/**
 * Whether this desktop's tab holds the user message `entry` that already ran: its turn answered or
 * stopped, or running right now (`tabRunsUserEntry()`, as a headless host refuses it: a resend that
 * arrives while the turn still runs would otherwise queue and run it a second time). `retrying`:
 * its turn ended on an error this desktop's own Agent Resilience holds for a resend
 * (`isAiTabRetryPending()`, the tab's newest message): that retry sends it, so a client's resend
 * would run it twice. One side owns a retry, and here it is this desktop. Read as a
 * bridge client reads the tab (the owning window's live transcript and its runtime state). Images
 * are compared as data URLs: the tab keeps its own as store refs, the client sends the bytes. A
 * read that fails answers false: the client already read the host's tab before it sent, and a
 * message is never dropped on a read error.
 */
async function desktopTabAnswered(
	sessionId: string,
	tabId: string,
	entry: SentUserEntry
): Promise<boolean | 'retrying'> {
	try {
		const read = (await invokeAsBridge('sessions:getDeferredContent', sessionId, tabId, false)) as
			| {
					logs?: unknown;
					transcriptSnapshots?: Array<{
						tabId?: string;
						runtime?: { state?: unknown; thinkingStartTime?: unknown };
					}>;
			  }
			| undefined;
		const logs: unknown[] = Array.isArray(read?.logs) ? read.logs : [];
		const asDataUrls = (images: readonly unknown[]) =>
			Promise.all(
				images.map((image) => (typeof image === 'string' ? resolveToDataUrl(image) : null))
			);
		const at = logs.findIndex(
			(candidate) => (candidate as { id?: unknown } | null)?.id === entry.id
		);
		if (at === -1) return false;
		const held = logs[at] as { images?: unknown };
		const comparable = [...logs];
		if (Array.isArray(held.images)) {
			comparable[at] = { ...held, images: await asDataUrls(held.images) };
		}
		const sent = entry.images?.length ? await asDataUrls(entry.images) : undefined;
		const asSent: SentUserEntry = {
			...entry,
			...(sent ? { images: sent.filter((image): image is string => image !== null) } : {}),
		};
		const runtime = read?.transcriptSnapshots?.find(
			(snapshot) => snapshot.tabId === tabId
		)?.runtime;
		const startedAt = runtime?.thinkingStartTime;
		if (
			isAiTabRetryPending(sessionId, tabId) &&
			isSameUserEntry(comparable[at], asSent) &&
			userTurnSpan(comparable, at)?.to === comparable.length
		) {
			return 'retrying';
		}
		// This desktop writes streamed text as it arrives: only its end stamp says the turn ended.
		return (
			userEntryAnswered(comparable, asSent, 'desktop') ||
			tabRunsUserEntry(comparable, asSent, {
				busy: runtime?.state === 'busy',
				...(typeof startedAt === 'number' ? { startedAt } : {}),
			})
		);
	} catch (error) {
		logger.warn(`Could not read tab ${tabId} to check a resend: ${String(error)}`, LOG_CONTEXT);
		return false;
	}
}
