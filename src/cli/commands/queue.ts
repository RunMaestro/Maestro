// Queue commands - inspect and manage the desktop execution queue that
// `dispatch --queue` feeds. The queue lives authoritatively in the desktop
// renderer; these verbs proxy to it over the same WebSocket the `dispatch`
// verb uses, so they fail with MAESTRO_NOT_RUNNING when the app is down.
//
// With Federation on, `--agent <peer:agent>` names a peer's agent instead: list,
// remove, hold, resume, merge, steer, and edit act on that host's queue through the same shared
// action the desktop's mirrored queued cards run (`runPeerAgentAction`).

import { withMaestroClient } from '../services/maestro-client';
import { emitCodedError, exitIfMaestroNotRunning } from '../services/session-command';
import { resolveAgentId } from '../services/storage';
import { errorText } from '../../shared/serializeError';
import { matchesQueueFilter } from '../../shared/queueFilter';
import { splitFilterTerms } from '../../shared/stringUtils';
import {
	QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS,
	type QueueSteerOutcome,
	type QueueSteerResult,
} from '../../shared/chatSteering';
import type { MentionRouting } from '../../shared/crossAgentContext';
import { ExitCode, exitCodeForError } from '../exit-codes';
import {
	PeerResolveError,
	hostCallError,
	peerAgentRef,
	peerErrorCode,
	routeAgentTarget,
	withPeerAgent,
	type PeerTarget,
} from '../services/peer-resolver';
import {
	runPeerAgentAction,
	type PeerAgentAction,
	type PeerAgentActionResult,
} from '../../shared/maestro-lib/client/peer-actions';
import { queuedTurnsToWire } from '../../shared/maestro-lib/runtime/server-frames';
import type { QueuedTurnEdit } from '../../shared/maestro-lib/client/types';

interface QueueListItem {
	id: string;
	timestamp: number;
	tabId: string;
	type: string;
	text?: string;
	command?: string;
	commandArgs?: string;
	tabName?: string;
	paused?: boolean;
	/** The `@mention` routing picked for the item (strip or `dispatch --routing`). */
	mentionRouting?: MentionRouting;
	/** The model and effort it was queued with (a field left out: the agent's default). */
	turnSettings?: { model?: string; effort?: string };
}

interface QueueListSession {
	sessionId: string;
	name: string;
	state: string;
	items: QueueListItem[];
}

export interface QueueListOptions {
	agent?: string;
	filter?: string;
}

export interface QueueRemoveOptions {
	agent?: string;
}

export interface QueuePauseOptions {
	agent?: string;
}

export interface QueueSteerOptions {
	agent?: string;
}

export interface QueueMergeOptions {
	agent?: string;
}

export interface QueueEditOptions {
	agent?: string;
	text?: string;
	model?: string;
	effort?: string;
}

export interface QueueMoveOptions {
	agent?: string;
	to?: string;
	tab?: string;
}

export interface QueueSendNowOptions {
	agent?: string;
}

/**
 * Map a thrown queue-command error that is NOT an absent app (those exit 3
 * through `exitIfMaestroNotRunning` first) to the verb's generic failure code.
 */
function failQueueError(error: unknown, checkNotRunning = true): never {
	if (checkNotRunning) exitIfMaestroNotRunning(error, { json: true, indent: 2 });
	return emitCodedError(`Command failed: ${errorText(error)}`, 'COMMAND_FAILED', {
		exitCode: exitCodeForError(error),
	});
}

function resolveQueueAgent(agent: string): string | undefined {
	try {
		return resolveAgentId(agent);
	} catch (error) {
		return emitCodedError(
			error instanceof Error ? error.message : 'Unknown error',
			'AGENT_NOT_FOUND'
		);
	}
}

/**
 * Resolve a local agent and send one desktop queue WS command, handling
 * transport errors and `success === false` uniformly.
 */
async function runLocalQueueCommand<T extends { success?: boolean; error?: string }>(
	agent: string,
	buildCommand: (sessionId: string) => {
		message: Record<string, unknown>;
		replyType: string;
		timeoutMs?: number;
	},
	options: {
		failCode: string;
		failDefault: string;
		checkNotRunning?: boolean;
	}
): Promise<{ sessionId: string; result: T } | undefined> {
	const sessionId = resolveQueueAgent(agent);
	if (!sessionId) return undefined;
	const { message, replyType, timeoutMs } = buildCommand(sessionId);
	let result: T;
	try {
		result = await withMaestroClient((client) =>
			timeoutMs !== undefined
				? client.sendCommand<T>(message, replyType, timeoutMs)
				: client.sendCommand<T>(message, replyType)
		);
	} catch (error) {
		return failQueueError(error, options.checkNotRunning);
	}
	if (result.success === false) {
		return emitCodedError(result.error ?? options.failDefault, options.failCode);
	}
	return { sessionId, result };
}

/** Shared item-level queue mutation routing between peer agents and local desktop WS. */
async function runQueueItemCommand<T extends { success?: boolean; error?: string }>(spec: {
	verb: string;
	agent: string | undefined;
	itemId: string;
	peerAction: PeerAgentAction;
	peerReport: (result: PeerAgentActionResult) => Record<string, unknown> | null;
	peerRefused?: (agentRef: string) => { message: string; code: string };
	localMessage: (sessionId: string) => Record<string, unknown>;
	replyType: string;
	failCode: string;
	failDefault: string;
	checkNotRunning?: boolean;
	localReport: (result: T) => Record<string, unknown> | null;
	localRefused?: (sessionId: string) => { message: string; code: string };
}): Promise<void> {
	if (!spec.agent) {
		return emitCodedError(`queue ${spec.verb} requires --agent <id>`, 'INVALID_OPTIONS');
	}
	const peer = peerQueueTarget(spec.agent);
	if (peer) {
		return queueActPeer(peer, spec.itemId, spec.peerAction, spec.peerReport, spec.peerRefused);
	}
	const ran = await runLocalQueueCommand<T>(
		spec.agent,
		(sessionId) => ({ message: spec.localMessage(sessionId), replyType: spec.replyType }),
		{
			failCode: spec.failCode,
			failDefault: spec.failDefault,
			checkNotRunning: spec.checkNotRunning,
		}
	);
	if (!ran) return;
	const fields = spec.localReport(ran.result);
	if (!fields) {
		const refused = spec.localRefused?.(ran.sessionId) ?? {
			message: `No queued item with id ${spec.itemId} for agent ${ran.sessionId}`,
			code: 'ITEM_NOT_FOUND',
		};
		return emitCodedError(refused.message, refused.code);
	}
	console.log(
		JSON.stringify(
			{ success: true, agentId: ran.sessionId, itemId: spec.itemId, ...fields },
			null,
			2
		)
	);
}

/**
 * `maestro-cli queue list [--agent <id>] [--filter <text>]` - print the desktop execution queue
 * as JSON. With --agent, only that agent's queue is returned (even when empty);
 * without it, every agent that currently has queued items. --filter keeps the
 * items the Execution Queue's filter box would.
 */
export async function queueList(options: QueueListOptions): Promise<void> {
	const peer = peerQueueTarget(options.agent);
	if (peer) return queueListPeer(peer, options.filter);
	let sessionId: string | undefined;
	if (options.agent) {
		sessionId = resolveQueueAgent(options.agent);
		if (!sessionId) return;
	}

	try {
		const result = await withMaestroClient((client) =>
			client.sendCommand<{ success?: boolean; queues?: QueueListSession[]; error?: string }>(
				{ type: 'list_queue', ...(sessionId ? { sessionId } : {}) },
				'list_queue_result'
			)
		);
		if (result.success === false) {
			return emitCodedError(result.error ?? 'Failed to list queue', 'LIST_FAILED');
		}
		const queues = filterQueues(result.queues ?? [], options.filter, !sessionId);
		console.log(JSON.stringify({ success: true, queues, totalItems: countItems(queues) }, null, 2));
	} catch (error) {
		return failQueueError(error);
	}
}

/** `dropEmpty` leaves out agents with no hit; a named agent's queue is listed even when empty. */
function filterQueues(
	queues: QueueListSession[],
	filter: string | undefined,
	dropEmpty: boolean
): QueueListSession[] {
	const terms = splitFilterTerms(filter ?? '');
	if (terms.length === 0) return queues;
	const filtered = queues.map((q) => ({
		...q,
		items: q.items.filter((item) => matchesQueueFilter({ ...item, agentName: q.name }, terms)),
	}));
	return dropEmpty ? filtered.filter((q) => q.items.length > 0) : filtered;
}

function countItems(queues: QueueListSession[]): number {
	return queues.reduce((sum, q) => sum + (q.items?.length ?? 0), 0);
}

/** `--agent` as a peer target, or null for a local agent (and always null while Federation is off). */
function peerQueueTarget(agent: string | undefined): PeerTarget | null {
	if (!agent) return null;
	const route = routeAgentTarget(agent);
	return route.kind === 'peer' ? route.target : null;
}

/** A failed peer call, in the queue verbs' JSON shape, with the `PEER_*` code and its exit code. */
function failPeer(error: unknown): never {
	const peerError = error instanceof PeerResolveError ? error : undefined;
	return emitCodedError(
		errorText(error),
		peerError ? peerErrorCode(peerError.code) : 'COMMAND_FAILED',
		{
			...(peerError ? { extra: { peer: peerError.peer } } : {}),
			exitCode: peerError?.exitCode ?? ExitCode.GeneralError,
		}
	);
}

/** `queue list --agent <peer:agent>`: the host's queue, in the local verb's shape plus `peer`. */
async function queueListPeer(target: PeerTarget, filter: string | undefined): Promise<void> {
	let read: { peer: string; queue: QueueListSession };
	try {
		read = await withPeerAgent(target, async ({ agent, client, peer }) => {
			const listed = await client.turns.queue.list(agent.id);
			if (!listed.ok) throw hostCallError(peer, listed.error);
			return {
				peer,
				queue: {
					sessionId: peerAgentRef(peer, agent.id),
					name: agent.name,
					state: agent.state ?? 'idle',
					// Without the images, as the local verb lists them: data URLs are not for a terminal.
					items: queuedTurnsToWire(listed.value.map(({ images: _images, ...turn }) => turn)),
				},
			};
		});
	} catch (error) {
		failPeer(error);
		return;
	}
	const queues = filterQueues([read.queue], filter, false);
	console.log(
		JSON.stringify(
			{ success: true, queues, totalItems: countItems(queues), peer: read.peer },
			null,
			2
		)
	);
}

/**
 * One queue action on a peer's agent. `report` reads the host's answer into the fields the JSON
 * reply adds, or null when the action did not take: by default the message no longer waits there
 * (it started, or another client took it out), the local verbs' ITEM_NOT_FOUND. `refused` names a
 * verb's own failure instead (merge's NOT_MERGEABLE).
 */
async function queueActPeer(
	target: PeerTarget,
	itemId: string,
	action: PeerAgentAction,
	report: (result: PeerAgentActionResult) => Record<string, unknown> | null,
	refused: (agentRef: string) => { message: string; code: string } = (agentRef) => ({
		message: `No queued item with id ${itemId} for agent ${agentRef}`,
		code: 'ITEM_NOT_FOUND',
	})
): Promise<void> {
	let done: { peer: string; agentId: string; result: PeerAgentActionResult };
	try {
		done = await withPeerAgent(target, async ({ agent, client, peer }) => {
			const ran = await runPeerAgentAction(client, agent, action);
			if (!ran.ok) throw hostCallError(peer, ran.error);
			return { peer, agentId: agent.id, result: ran.value };
		});
	} catch (error) {
		failPeer(error);
		return;
	}
	const agentRef = peerAgentRef(done.peer, done.agentId);
	const fields = report(done.result);
	if (!fields) {
		const failure = refused(agentRef);
		return emitCodedError(failure.message, failure.code);
	}
	console.log(
		JSON.stringify(
			{ success: true, agentId: agentRef, itemId, ...fields, peer: done.peer },
			null,
			2
		)
	);
}

/**
 * `maestro-cli queue remove <item-id> --agent <id>` - drop a queued item by id
 * from the desktop execution queue. Fails with ITEM_NOT_FOUND when no item with
 * that id exists for the agent.
 */
export async function queueRemove(itemId: string, options: QueueRemoveOptions): Promise<void> {
	return runQueueItemCommand<{ success?: boolean; removed?: boolean; error?: string }>({
		verb: 'remove',
		agent: options.agent,
		itemId,
		peerAction: { kind: 'remove-queued', itemId },
		peerReport: (result) =>
			result.kind === 'remove-queued' && result.removed ? { removed: true } : null,
		localMessage: (sessionId) => ({ type: 'remove_queue_item', sessionId, itemId }),
		replyType: 'remove_queue_item_result',
		failCode: 'REMOVE_FAILED',
		failDefault: 'Remove failed',
		localReport: (result) => (result.removed ? { removed: true } : null),
	});
}

/**
 * Hold or resume one queued item: the queued card's Hold / Resume button. A held
 * item keeps its place in the queue, but nothing dispatches it until it is
 * resumed. Fails with ITEM_NOT_FOUND when no item with that id exists.
 */
async function setQueueItemPaused(
	verb: 'hold' | 'resume',
	itemId: string,
	options: QueuePauseOptions
): Promise<void> {
	const paused = verb === 'hold';
	return runQueueItemCommand<{
		success?: boolean;
		found?: boolean;
		paused?: boolean;
		error?: string;
	}>({
		verb,
		agent: options.agent,
		itemId,
		peerAction: { kind: 'pause-queued', itemId, paused },
		peerReport: (result) => (result.kind === 'pause-queued' && result.found ? { paused } : null),
		localMessage: (sessionId) => ({ type: 'set_queue_item_paused', sessionId, itemId, paused }),
		replyType: 'set_queue_item_paused_result',
		failCode: 'PAUSE_FAILED',
		failDefault: `Queue ${verb} failed`,
		checkNotRunning: false,
		localReport: (result) => (result.found ? { paused } : null),
	});
}

/** `maestro-cli queue hold <item-id> --agent <id>` - park a queued item. */
export function queueHold(itemId: string, options: QueuePauseOptions): Promise<void> {
	return setQueueItemPaused('hold', itemId, options);
}

/** `maestro-cli queue resume <item-id> --agent <id>` - release a held item. */
export function queueResume(itemId: string, options: QueuePauseOptions): Promise<void> {
	return setQueueItemPaused('resume', itemId, options);
}

/** Why `queue merge` did nothing, for a local agent and a peer's alike. */
function notMergeableMessage(itemId: string, agent: string): string {
	return `Queued item ${itemId} for agent ${agent} cannot be merged: it is gone, has no message above it on its tab, or one of the two is not a plain message`;
}

/**
 * `maestro-cli queue merge <item-id> --agent <id>` - fold a queued message into
 * the message above it on the same tab, like the Merge button on the queued
 * card. Fails with NOT_MERGEABLE when the item is gone, has no message above it,
 * or either side is not a plain message (a command, a leading-mention message,
 * or a turn waiting on a consult).
 */
export async function queueMerge(itemId: string, options: QueueMergeOptions): Promise<void> {
	const refused = (agentRef: string) => ({
		message: notMergeableMessage(itemId, agentRef),
		code: 'NOT_MERGEABLE',
	});
	return runQueueItemCommand<{
		success?: boolean;
		merged?: boolean;
		mergedIntoId?: string;
		error?: string;
	}>({
		verb: 'merge',
		agent: options.agent,
		itemId,
		peerAction: { kind: 'merge-queued', itemId },
		peerReport: (result) =>
			result.kind === 'merge-queued' && result.merged
				? { mergedIntoId: result.mergedIntoId }
				: null,
		peerRefused: refused,
		localMessage: (sessionId) => ({ type: 'merge_queue_item', sessionId, itemId }),
		replyType: 'merge_queue_item_result',
		failCode: 'MERGE_FAILED',
		failDefault: 'Queue merge failed',
		checkNotRunning: false,
		localReport: (result) => (result.merged ? { mergedIntoId: result.mergedIntoId } : null),
		localRefused: refused,
	});
}

/**
 * `maestro-cli queue edit <item-id> --agent <id> --text <text> [--model <m>] [--effort <e>]` -
 * rewrite a queued message in place, like the Edit button on its queued card. It keeps its place,
 * hold, and images. `--model` / `--effort` replace the item's own pair (one left out means the
 * agent's default); with neither, the item keeps them. `--model` also takes a message queued on a
 * Local Models source off it, as a pick in the card's Edit does: the source's model would replace
 * the one named here. Fails with ITEM_NOT_FOUND when it no
 * longer waits.
 */
export async function queueEdit(itemId: string, options: QueueEditOptions): Promise<void> {
	if (!options.agent) {
		return emitCodedError('queue edit requires --agent <id>', 'INVALID_OPTIONS');
	}
	if (typeof options.text !== 'string' || !options.text.trim()) {
		return emitCodedError('queue edit requires --text <text>', 'INVALID_OPTIONS');
	}
	const turnSettings =
		options.model !== undefined || options.effort !== undefined
			? {
					...(options.model ? { model: options.model } : {}),
					...(options.effort ? { effort: options.effort } : {}),
					...(options.model !== undefined ? { runOn: { type: 'provider' as const } } : {}),
				}
			: undefined;
	const edit: QueuedTurnEdit = { text: options.text, ...(turnSettings ? { turnSettings } : {}) };
	return runQueueItemCommand<{ success?: boolean; found?: boolean; error?: string }>({
		verb: 'edit',
		agent: options.agent,
		itemId,
		peerAction: { kind: 'edit-queued', itemId, edit },
		peerReport: (result) => (result.kind === 'edit-queued' && result.found ? {} : null),
		localMessage: (sessionId) => ({ type: 'edit_queue_item', sessionId, itemId, ...edit }),
		replyType: 'edit_queue_item_result',
		failCode: 'EDIT_FAILED',
		failDefault: 'Queue edit failed',
		localReport: (result) => (result.found ? {} : null),
	});
}

/**
 * `maestro-cli queue move <item-id> --agent <id> --to <position> [--tab <tab-id>]` - move a queued
 * item to another place, like dragging its queued card. `--to` counts from 0 (the first item that
 * waits); with `--tab` it counts only that tab's items, as the tab's queue list draws them. A
 * hosted agent's item moves on its host.
 */
export async function queueMove(itemId: string, options: QueueMoveOptions): Promise<void> {
	if (!options.agent) {
		return emitCodedError('queue move requires --agent <id>', 'INVALID_OPTIONS');
	}
	const toIndex = options.to !== undefined && /^\d+$/.test(options.to) ? Number(options.to) : NaN;
	if (!Number.isInteger(toIndex)) {
		return emitCodedError(
			'queue move requires --to <position> (0 is the first item)',
			'INVALID_OPTIONS'
		);
	}
	const tabId = options.tab?.trim() || undefined;
	return runQueueItemCommand<{ success?: boolean; moved?: boolean; error?: string }>({
		verb: 'move',
		agent: options.agent,
		itemId,
		peerAction: { kind: 'move-queued', itemId, toIndex, ...(tabId ? { tabId } : {}) },
		peerReport: (result) => (result.kind === 'move-queued' && result.moved ? { toIndex } : null),
		localMessage: (sessionId) => ({
			type: 'move_queue_item',
			sessionId,
			itemId,
			toIndex,
			...(tabId ? { tabId } : {}),
		}),
		replyType: 'move_queue_item_result',
		failCode: 'MOVE_FAILED',
		failDefault: 'Queue move failed',
		localReport: (result) => (result.moved ? { toIndex } : null),
		localRefused: (sessionId) => ({
			message: `No queued item with id ${itemId} for agent ${sessionId} can move to position ${toIndex}`,
			code: 'ITEM_NOT_FOUND',
		}),
	});
}

/**
 * `maestro-cli queue send-now <item-id> --agent <id>` - run a queued item now instead of in its
 * turn, like the Force Send button on its queued card. Never over a turn on its own tab; beside
 * another tab's turn it runs in parallel only when Forced Parallel Execution is on, as the button
 * does. A hosted agent's item runs on its host.
 */
export async function queueSendNow(itemId: string, options: QueueSendNowOptions): Promise<void> {
	const refused = (agentRef: string) => ({
		message: `Queued item ${itemId} for agent ${agentRef} did not start: it is gone, its tab is mid-turn, or another tab is busy and Forced Parallel Execution is off`,
		code: 'NOT_SENT',
	});
	return runQueueItemCommand<{ success?: boolean; sent?: boolean; error?: string }>({
		verb: 'send-now',
		agent: options.agent,
		itemId,
		peerAction: { kind: 'send-now-queued', itemId },
		peerReport: (result) => (result.kind === 'send-now-queued' && result.sent ? {} : null),
		peerRefused: refused,
		localMessage: (sessionId) => ({ type: 'send_queue_item_now', sessionId, itemId }),
		replyType: 'send_queue_item_now_result',
		failCode: 'SEND_FAILED',
		failDefault: 'Queue send-now failed',
		localReport: (result) => (result.sent ? {} : null),
		localRefused: refused,
	});
}

/**
 * The error code each non-success steer outcome exits with, so a script can tell
 * "still queued, try later" from "may have been typed" without parsing prose.
 */
const STEER_FAILURE_CODES: Record<Exclude<QueueSteerOutcome, 'delivered' | 'settled'>, string> = {
	refused: 'STEER_REFUSED',
	unconfirmed: 'STEER_UNCONFIRMED',
	'not-found': 'ITEM_NOT_FOUND',
	'not-steerable': 'NOT_STEERABLE',
	unavailable: 'STEER_UNAVAILABLE',
};

/** A steer's outcome in the verb's JSON shape; exits 1 with its code unless it delivered or settled. */
function reportSteerResult(
	agentId: string,
	itemId: string,
	result: QueueSteerResult,
	extra: Record<string, unknown> = {}
): void {
	const ok = result.outcome === 'delivered' || result.outcome === 'settled';
	const payload = {
		success: ok,
		agentId,
		itemId,
		...result,
		...(ok
			? {}
			: { code: STEER_FAILURE_CODES[result.outcome as keyof typeof STEER_FAILURE_CODES] }),
		...extra,
	};
	console.log(JSON.stringify(payload, null, 2));
	if (!ok) process.exit(1);
}

/**
 * `queue steer --agent <peer:agent>`: the host runs its own steer on its queue (a desktop host's
 * renderer runs the same steerQueuedItem() its Steer button does) and answers with the outcome.
 */
async function queueSteerPeer(target: PeerTarget, itemId: string): Promise<void> {
	let done: { peer: string; agentId: string; result: QueueSteerResult };
	try {
		done = await withPeerAgent(target, async ({ agent, client, peer }) => {
			const ran = await runPeerAgentAction(client, agent, { kind: 'steer-queued', itemId });
			if (!ran.ok) throw hostCallError(peer, ran.error);
			if (ran.value.kind !== 'steer-queued') {
				throw new Error(`The host answered the steer with ${ran.value.kind}.`);
			}
			return { peer, agentId: agent.id, result: ran.value.result };
		});
	} catch (error) {
		failPeer(error);
		return;
	}
	reportSteerResult(peerAgentRef(done.peer, done.agentId), itemId, done.result, {
		peer: done.peer,
	});
}

/**
 * `maestro-cli queue steer <item-id> --agent <id>` - hand a queued message to the
 * turn already running on its tab, exactly like the Steer button on the queued
 * card: the desktop renderer runs the same steerQueuedItem(), so the item leaves
 * the queue only once claude has it and returns if claude never takes it.
 *
 * Exits 0 on `delivered` (typed and submitted; the transcript verdict follows
 * asynchronously) and `settled`; every other outcome exits 1 with a code.
 */
export async function queueSteer(itemId: string, options: QueueSteerOptions): Promise<void> {
	if (!options.agent) {
		return emitCodedError('queue steer requires --agent <id>', 'INVALID_OPTIONS');
	}
	const peer = peerQueueTarget(options.agent);
	if (peer) return queueSteerPeer(peer, itemId);

	const ran = await runLocalQueueCommand<{
		success?: boolean;
		result?: QueueSteerResult;
		error?: string;
	}>(
		options.agent,
		(sessionId) => ({
			message: { type: 'steer_queue_item', sessionId, itemId },
			replyType: 'steer_queue_item_result',
			timeoutMs: QUEUE_STEER_ROUND_TRIP_TIMEOUT_MS,
		}),
		{ failCode: 'STEER_FAILED', failDefault: 'Steer failed', checkNotRunning: false }
	);
	if (!ran) return;
	if (!ran.result.result) {
		return emitCodedError(ran.result.error ?? 'Steer failed', 'STEER_FAILED');
	}
	reportSteerResult(ran.sessionId, itemId, ran.result.result);
}
