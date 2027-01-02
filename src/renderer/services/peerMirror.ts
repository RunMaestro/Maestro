/**
 * The actions a window takes on a Federation peer it mirrors: reads (FED-SSH-05) and input
 * (FED-SSH-06).
 *
 * Every one goes through `window.maestro.federation` to the one main-process service, the same
 * one `maestro-cli federation` reaches. Input runs there through `runPeerAgentAction()`, the
 * function the CLI's `peer:agent` verbs run. None writes a local store: a transcript read lands in
 * `peerMirrorStore` only, a reconnect changes the main service's own memory, and an action's
 * effect comes back as the host's own events. Nothing is queued: a peer that is not connected
 * answers an error at once, shown as a toast.
 */

import {
	hostReportIsCurrent,
	type MirroredPeerAddress,
} from '../../shared/maestro-lib/client/peer-mirror';
import { useSettingsStore } from '../stores/settingsStore';
import {
	normalizeTurnOverrides,
	type QueuedTurnEdit,
	type TurnInput,
	type TurnOverrides,
	type TurnSendReceipt,
} from '../../shared/maestro-lib/client/types';
import type {
	HostStopAnswer,
	PeerAgentAction,
	PeerAgentActionKind,
	PeerAgentActionResult,
} from '../../shared/maestro-lib/client/peer-actions';
import type { QueueSteerResult } from '../../shared/chatSteering';
import type {
	SteeringCommandInput,
	SteeringCommandResult,
} from '../../shared/autoRunSteeringCommands';
import type { ClosedTabSummary, ClosedTabTarget } from '../../shared/closedTabCommands';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { notifyToast } from '../stores/notificationStore';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';

/** Newest entries a tab shows. The host keeps the rest; "load earlier" is a follow-up. */
export const MIRROR_TRANSCRIPT_TAIL = 500;

/**
 * Read a mirrored tab's transcript from its host into `peerMirrorStore`. A failure (the peer is
 * down, the tab is gone) is an expected state of a remote: it is kept on the slot and drawn as a
 * note in the tab (`hostTranscriptNoteId()`), not raised. A reconnect or the next stale mark reads
 * again.
 */
export async function readMirrorTranscript(
	peerId: string,
	agentId: string,
	tabId: string,
	address: MirroredPeerAddress = peerId
): Promise<void> {
	const api = window.maestro?.federation;
	const ownsSlot = () =>
		typeof address === 'string' ||
		usePeerMirrorStore.getState().peers[peerId]?.remoteId === address.remoteId;
	if (!api || !ownsSlot()) return;
	const staleVersion = usePeerMirrorStore.getState().beginTranscriptRead(peerId, agentId, tabId);
	try {
		const entries = await api.transcript(address, agentId, tabId, { tail: MIRROR_TRANSCRIPT_TAIL });
		if (!ownsSlot()) return;
		usePeerMirrorStore
			.getState()
			.finishTranscriptRead(peerId, agentId, tabId, entries, staleVersion);
	} catch (error) {
		if (!ownsSlot()) return;
		usePeerMirrorStore
			.getState()
			.failTranscriptRead(peerId, agentId, tabId, ipcErrorMessage(error));
	}
}

/**
 * Force the peer's forward or client back up and reload its agents (`federation reconnect`).
 * A failure raises a toast, unless `quiet`: a retry the user did not ask for (New Agent picking a
 * dropped host) says nothing. Resolves to whether the host answered.
 */
export async function reconnectPeer(
	peerId: string,
	options: { quiet?: boolean } = {}
): Promise<boolean> {
	const api = window.maestro?.federation;
	if (!api) return false;
	let error: string | undefined;
	try {
		const result = await api.reconnect(peerId);
		if (!result.ok) error = result.error ?? 'The host did not answer.';
	} catch (caught) {
		error = ipcErrorMessage(caught);
	}
	if (error && !options.quiet) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'red',
			title: `Could not reconnect to ${peerId}`,
			message: error,
		});
	}
	return !error;
}

/**
 * Ask the peer's host for its whole agent list again, quietly (`federation reconnect` with no
 * toast): for a decision that waits on the host's report since the link came back, when none came
 * on its own (a resumed attach sends no snapshot). A failure says nothing here: the caller keeps
 * waiting, and its own bound decides.
 */
async function requestPeerReport(peerId: string): Promise<void> {
	try {
		await window.maestro?.federation?.reconnect(peerId);
	} catch {
		// The connection state already says why; the caller's wait ends on its own bound.
	}
}

/** Give the host time to send its full report before requesting it. */
export const HOST_REPORT_REQUEST_MS = 3_000;
const HOST_REPORT_REQUEST_EVERY_MS = 30_000;
const reportRequests = new Map<
	string,
	{ timer?: ReturnType<typeof setTimeout>; askedAt?: number }
>();

/**
 * A resumed attach sends no snapshot. Hosted turn recovery and linked stations (even empty
 * ones) share one throttled request per SSH remote to obtain a complete report.
 */
export function askForHostReport(peerId: string): void {
	const peer = usePeerMirrorStore.getState().peers[peerId];
	if (!peer || hostReportIsCurrent(peer)) return;
	const { remoteId } = peer;
	const request = reportRequests.get(remoteId) ?? {};
	if (request.timer) return;
	const nextAllowed = (request.askedAt ?? Number.NEGATIVE_INFINITY) + HOST_REPORT_REQUEST_EVERY_MS;
	request.timer = setTimeout(
		() => {
			request.timer = undefined;
			const current = Object.values(usePeerMirrorStore.getState().peers).find(
				(peer) => peer.remoteId === remoteId
			);
			if (!current || current.connection !== 'connected' || hostReportIsCurrent(current)) return;
			request.askedAt = Date.now();
			void requestPeerReport(current.peerId);
		},
		Math.max(HOST_REPORT_REQUEST_MS, nextAllowed - Date.now())
	);
	reportRequests.set(remoteId, request);
}

export function clearHostReportRequests(): void {
	for (const request of reportRequests.values()) clearTimeout(request.timer);
	reportRequests.clear();
}

/** The toast title for a failed action, by kind. */
const ACTION_FAILURE_TITLES: Record<PeerAgentActionKind, string> = {
	send: 'Message not sent',
	interrupt: 'Could not stop the turn',
	'new-tab': 'Could not open a tab',
	'rename-tab': 'Could not rename the tab',
	'star-tab': 'Could not change the star',
	'close-tab': 'Could not close the tab',
	'delete-message': 'Message was not deleted',
	// A `run` that fails says so on its card; only a Stop raises this.
	'chat-shell': 'Could not stop the command',
	'remove-queued': 'Could not remove the queued message',
	'pause-queued': 'Could not hold or resume the queued message',
	'merge-queued': 'Could not merge the queued message',
	'steer-queued': 'Could not steer this turn',
	'edit-queued': 'Could not edit the queued message',
	'move-queued': 'Could not move the queued message',
	'send-now-queued': 'Could not send the queued message now',
	'side-question': 'Could not ask the side question',
	consult: 'Could not consult the agent',
	'consult-cancel': 'Could not stop the consult',
	'agent-run': 'The host did not run the turn',
	'closed-tabs': 'Could not read the closed tabs',
	'reopen-tab': 'Could not reopen the tab',
	'update-agent': 'Could not change the agent on its host',
	'update-tab': 'Could not change the tab on its host',
	'auto-run': 'Auto Run did not start',
	'goal-run': 'Auto Run did not start',
	'auto-run-control': 'Auto Run control failed',
	'steer-auto-run': 'Could not steer the Auto Run',
};

/** What the main-process service answered for one action (`PeerMirrorService.act()`). */
export type MirroredActionAnswer = Awaited<
	ReturnType<NonNullable<typeof window.maestro.federation>['act']>
>;

/**
 * Run one action on a mirrored agent and hand back the service's answer as is, with no toast:
 * for a caller that decides itself what a failure means (the settings sync retries a peer that
 * is down). An IPC failure answers `{ ok: false }` with no `code`. Null without the API.
 */
export async function callMirroredAgentAction(
	peerId: MirroredPeerAddress,
	agentId: string,
	action: PeerAgentAction
): Promise<MirroredActionAnswer | null> {
	if (peerId === '') {
		return {
			ok: false,
			notSent: true,
			error: 'This agent’s Federation station could not be identified.',
		};
	}
	if (typeof peerId !== 'string' && useSettingsStore.getState().federationHostedAgents !== true) {
		return {
			ok: false,
			notSent: true,
			error: 'Enable hosted agents to use this linked Federation station.',
		};
	}
	const api = window.maestro?.federation;
	if (!api) return null;
	try {
		return await api.act(peerId, agentId, action);
	} catch (caught) {
		return { ok: false, error: ipcErrorMessage(caught) };
	}
}

/**
 * Run one action on a mirrored agent through the main-process service. A failure (the peer is
 * disconnected, the host refused) is a red toast and answers null; nothing is retried or held for
 * a reconnect.
 */
export async function actOnMirroredAgent(
	peerId: MirroredPeerAddress,
	agentId: string,
	action: PeerAgentAction
): Promise<PeerAgentActionResult | null> {
	return settleMirroredAnswer(action, await callMirroredAgentAction(peerId, agentId, action));
}

/** An action's answer as `actOnMirroredAgent()` reports it: the result, or a red toast and null. */
export function settleMirroredAnswer(
	action: PeerAgentAction,
	answer: MirroredActionAnswer | null
): PeerAgentActionResult | null {
	if (!answer) return null;
	if (answer.ok) return answer.result;
	notifyToast({
		flashWhenToastsOff: true,
		color: 'red',
		// Its receipt was lost, not the message: "not sent" would invite a second copy.
		title:
			action.kind === 'send' && answer.unknown
				? 'Message not confirmed'
				: ACTION_FAILURE_TITLES[action.kind],
		message: mirroredActionError(answer),
	});
	return null;
}

/** Why an action on a hosted agent has no result: its host never answered. */
export const HOST_NO_ANSWER_REASON =
	"The agent's host did not answer. It may be offline: check the agent in Maestro.";

/**
 * `actOnMirroredAgent` with no toast, for a modal that shows the reason itself and keeps what the
 * person typed (Edit Queued Message, Rename Tab): the host's result, or why it did not take the
 * action (the host's own words, or `HOST_NO_ANSWER_REASON`).
 */
export async function actOnMirroredAgentQuietly(
	peerId: MirroredPeerAddress,
	agentId: string,
	action: PeerAgentAction
): Promise<{ result: PeerAgentActionResult } | { error: string }> {
	const answer = await callMirroredAgentAction(peerId, agentId, action);
	if (!answer) return { error: HOST_NO_ANSWER_REASON };
	return answer.ok ? { result: answer.result } : { error: mirroredActionError(answer) };
}

/** The words for an action the host did not take, as the red toast and a modal's own line say it. */
function mirroredActionError(answer: Extract<MirroredActionAnswer, { ok: false }>): string {
	return answer.unknown
		? `${answer.error} The host may have taken it: check the tab before sending again.`
		: answer.error;
}

/**
 * Whether an answer says the peer was not connected, so nothing reached the host: the one refusal
 * a caller may send again without any risk of the host running it twice. Only the service's own
 * refusal before it handed the action to the client counts (`notSent`); a send whose receipt was
 * lost (`unknown`), or a client closed while a send was pending, never does.
 */
export function isHostUnavailableAnswer(answer: MirroredActionAnswer | null): boolean {
	return (
		!!answer &&
		!answer.ok &&
		answer.notSent === true &&
		answer.code === 'host-unavailable' &&
		!answer.unknown
	);
}

/**
 * Send what the person typed to one mirrored tab, with this conductor's own tab choices for that
 * one turn. The host's receipt when it took it (ran, queued, or held), null when it did not.
 * `held` is Queue Held: the host queues it paused, even on an idle tab, as a local Queue Held does.
 * `agentText` is the agent-only context and notes an `@mention` adds to this one turn, and the
 * transcript entry the message already is (`entryId`, a resend drawn once).
 */
export async function sendToMirroredTab(
	peerId: MirroredPeerAddress,
	agentId: string,
	tabId: string,
	text: string,
	overrides?: TurnOverrides,
	images?: readonly string[],
	held?: boolean,
	agentText: Pick<
		TurnInput,
		'agentContext' | 'agentNotes' | 'entryId' | 'originHost' | 'automated' | 'consultChain'
	> = {},
	/**
	 * Takes a refusal that sent nothing because the peer is not connected
	 * (`isHostUnavailableAnswer()`), instead of the red toast: the caller keeps the message for a
	 * retry. Answers null, as any refusal does.
	 */
	onHostUnavailable?: (message: string) => void,
	/**
	 * Told why, beside the toast, for a caller that answers someone else (`maestro-cli dispatch`),
	 * with the answer itself, which says whether the host may have the message anyway.
	 */
	onRefused?: (message: string, answer: MirroredActionAnswer | null) => void
): Promise<TurnSendReceipt | null> {
	const clean = normalizeTurnOverrides(overrides);
	const action: PeerAgentAction = {
		kind: 'send',
		tabId,
		text,
		...(images && images.length > 0 ? { images: [...images] } : {}),
		...(clean ? { overrides: clean } : {}),
		...(held === true ? { held: true } : {}),
		...(agentText.agentContext ? { agentContext: agentText.agentContext } : {}),
		...(agentText.agentNotes ? { agentNotes: agentText.agentNotes } : {}),
		...(agentText.entryId ? { entryId: agentText.entryId } : {}),
		...(agentText.originHost ? { originHost: agentText.originHost } : {}),
		...(agentText.automated ? { automated: true } : {}),
		...(agentText.consultChain ? { consultChain: agentText.consultChain } : {}),
	};
	const answer = await callMirroredAgentAction(peerId, agentId, action);
	if (onHostUnavailable && answer && !answer.ok && isHostUnavailableAnswer(answer)) {
		onHostUnavailable(answer.error);
		return null;
	}
	if (!answer?.ok) {
		onRefused?.(answer ? mirroredActionError(answer) : HOST_NO_ANSWER_REASON, answer);
	}
	const result = settleMirroredAnswer(action, answer);
	return result?.kind === 'send' ? result.receipt : null;
}

/** What a host answered to Stop, as this machine reads it. */
export interface MirroredStopAnswer extends HostStopAnswer {
	/** The tabs Stop asked the host to end that it said had no turn to end. */
	notStoppedTabIds: string[];
}

/** Stop a mirrored tab's turn, or every busy tab of the agent without `tabId` (the Stop pill). */

export async function interruptMirroredAgent(
	peerId: MirroredPeerAddress,
	agentId: string,
	tabId?: string
): Promise<MirroredStopAnswer | undefined> {
	const result = await actOnMirroredAgent(
		peerId,
		agentId,
		tabId ? { kind: 'interrupt', tabId } : { kind: 'interrupt' }
	);
	if (result?.kind !== 'interrupt') return undefined;
	// What the host said of its queue at the Stop (M25, M27), for the consults it may have ended.
	const { waitingAtStop, stoppedItemIds, queueFramesTrail } = result;
	// Over IPC, unchecked: an answer that names no tabs says nothing was left running.
	const stopped = new Set(result.stoppedTabIds ?? []);
	return {
		notStoppedTabIds: (result.targetTabIds ?? []).filter((id) => !stopped.has(id)),
		...(waitingAtStop ? { waitingAtStop } : {}),
		...(stoppedItemIds ? { stoppedItemIds } : {}),
		...(queueFramesTrail ? { queueFramesTrail } : {}),
	};
}

/** Rename a mirrored tab on its host. An empty name clears it. */
export async function renameMirrorTab(
	peerId: MirroredPeerAddress,
	agentId: string,
	tabId: string,
	name: string
): Promise<void> {
	await actOnMirroredAgent(peerId, agentId, { kind: 'rename-tab', tabId, name });
}

/**
 * What a host said to an action on one of its waiting messages: `true` it did it, `false` it
 * refused (the message no longer waits, or its tab is mid-turn; a notice is already shown), and
 * `null` it did not answer (the red toast is already shown). A caller that reports the outcome,
 * such as `maestro-cli queue`, reads this instead of assuming success.
 */
export type HostQueueAnswer = boolean | null;

/**
 * Take a waiting message out of a mirrored agent's host queue (the queued card's remove button).
 * The host's `queue.changed` then updates every window. A message that already started is not an
 * error to fix, so it is a notice, not a red toast.
 */
export async function removeMirrorQueuedItem(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string
): Promise<HostQueueAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, { kind: 'remove-queued', itemId });
	if (result?.kind !== 'remove-queued') return null;
	if (!result.removed) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: 'Message not removed',
			message: 'It no longer waits on the host: it may have started already.',
		});
	}
	return result.removed;
}

/**
 * Hold a waiting message on its host, or release it (the queued card's Hold / Resume). A message
 * that already started is a notice, not a red toast.
 */
export async function setMirrorQueuedItemPaused(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string,
	paused: boolean
): Promise<HostQueueAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, {
		kind: 'pause-queued',
		itemId,
		paused,
	});
	if (result?.kind !== 'pause-queued') return null;
	if (!result.found) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: paused ? 'Message not held' : 'Message not resumed',
			message: 'It no longer waits on the host: it may have started already.',
		});
	}
	return result.found;
}

/**
 * What a host said to a Merge: the id of the message it folded into (the host picks the one
 * above in its own order, which can differ from the one this machine saw), `true` when it merged
 * but named no target, `false` it refused, `null` it did not answer.
 */
export type HostMergeAnswer = string | boolean | null;

/**
 * Fold a waiting message into the one above it on its host (the queued card's Merge). The host's
 * queue update redraws both cards; a message that no longer waits is a notice, not a red toast.
 */
export async function mergeMirrorQueuedItem(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string
): Promise<HostMergeAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, { kind: 'merge-queued', itemId });
	if (result?.kind !== 'merge-queued') return null;
	if (!result.merged) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: 'Messages not merged',
			message: 'They no longer both wait on the host: one may have started already.',
		});
		return false;
	}
	return result.mergedIntoId || true;
}

/**
 * Rewrite a waiting message on its host (the queued card's Edit). The host's queue update redraws
 * the card; a message that no longer waits is a notice, not a red toast.
 */
export async function editMirrorQueuedItem(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string,
	edit: QueuedTurnEdit
): Promise<HostQueueAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, { kind: 'edit-queued', itemId, edit });
	if (result?.kind !== 'edit-queued') return null;
	if (!result.found) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: 'Message not edited',
			message: 'It no longer waits on the host: it may have started already.',
		});
	}
	return result.found;
}

/**
 * Move a waiting message on its host (the queued card's drag). `toIndex` counts the host's waiting
 * messages, of `tabId` only when given. The host's queue update redraws the list; a message that
 * no longer waits is a notice, not a red toast.
 */
export async function moveMirrorQueuedItem(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string,
	toIndex: number,
	tabId?: string
): Promise<HostQueueAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, {
		kind: 'move-queued',
		itemId,
		toIndex,
		...(tabId ? { tabId } : {}),
	});
	if (result?.kind !== 'move-queued') return null;
	if (!result.moved) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: 'Message not moved',
			message: 'It no longer waits on the host: it may have started already.',
		});
	}
	return result.moved;
}

/**
 * Run a waiting message on its host now instead of in its turn (the queued card's Force Send).
 * The host decides as a local Force Send does; a message it cannot start is a notice.
 */
export async function sendMirrorQueuedItemNow(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string
): Promise<HostQueueAnswer> {
	const result = await actOnMirroredAgent(peerId, agentId, { kind: 'send-now-queued', itemId });
	if (result?.kind !== 'send-now-queued') return null;
	if (!result.sent) {
		notifyToast({
			flashWhenToastsOff: true,
			color: 'yellow',
			title: 'Message not sent now',
			message: 'Its tab on the host is mid-turn, or it already started.',
		});
	}
	return result.sent;
}

/**
 * Hand a waiting message to the turn running on its host tab (the queued card's Steer). The host
 * runs its own steer and answers with the outcome; the caller reports it. Null when the host could
 * not be reached (already a red toast): the message still waits there.
 */
export async function steerMirrorQueuedItem(
	peerId: MirroredPeerAddress,
	agentId: string,
	itemId: string
): Promise<QueueSteerResult | null> {
	const result = await actOnMirroredAgent(peerId, agentId, { kind: 'steer-queued', itemId });
	return result?.kind === 'steer-queued' ? result.result : null;
}

/**
 * What a host said to one steering command: its result (a refusal is `success: false` in it), or
 * why it gave none. `unsupported`: the host does not know the op (an older host), so asking it
 * again cannot help. `unknown`: the command may have reached the host before the answer was lost.
 */
export type MirrorSteeringAnswer =
	| { ok: true; result: SteeringCommandResult }
	| { ok: false; error: string; unsupported: boolean; unknown?: boolean };

/**
 * The Thought Stream's Steer on a mirrored agent's run (send, list, cancel, dismiss), with no
 * toast: the caller says a failure where the user looked, and keeps what the user typed.
 */
export async function steerMirrorAutoRun(
	peerId: MirroredPeerAddress,
	agentId: string,
	input: SteeringCommandInput
): Promise<MirrorSteeringAnswer> {
	const answer = await callMirroredAgentAction(peerId, agentId, { kind: 'steer-auto-run', input });
	if (!answer) return { ok: false, error: HOST_NO_ANSWER_REASON, unsupported: false };
	if (!answer.ok) {
		return {
			ok: false,
			error: mirroredActionError(answer),
			unsupported: answer.code === 'unsupported',
			// A connection lost, or a call timed out, after the command left: the host may have it.
			...(answer.unknown || answer.code === 'host-lost' || answer.code === 'timeout'
				? { unknown: true }
				: {}),
		};
	}
	if (answer.result.kind !== 'steer-auto-run' || !answer.result.result) {
		return { ok: false, error: HOST_NO_ANSWER_REASON, unsupported: false };
	}
	return { ok: true, result: answer.result.result };
}

/**
 * Ask a `/btw` side question of a mirrored tab: the host forks its own tab and answers. Answers
 * the reply text, or `{ error }` with no toast: the side-question card shows the failure where
 * the answer would have gone, as it does for a local agent.
 */
export async function askMirrorSideQuestion(
	peerId: MirroredPeerAddress,
	agentId: string,
	tabId: string,
	question: string
): Promise<{ answer: string } | { error: string }> {
	const answer = await callMirroredAgentAction(peerId, agentId, {
		kind: 'side-question',
		tabId,
		question,
	});
	if (!answer) return { error: 'Federation is not available in this window.' };
	if (!answer.ok) return { error: answer.error };
	return answer.result.kind === 'side-question'
		? { answer: answer.result.answer }
		: { error: 'The host answered something else.' };
}

/**
 * Consult a mirrored agent for an agent on this machine (`@mention`, `maestro-cli ask`): the host
 * runs the consult in its own hidden consult tab and History, as a local target does here.
 * Answers the reply and the name the host reports, or `{ error }` with no toast: the consult's
 * bubble shows the failure where the answer would have gone, as it does for a local target.
 */
export async function askMirrorConsult(
	peerId: MirroredPeerAddress,
	agentId: string,
	consult: Omit<Extract<PeerAgentAction, { kind: 'consult' }>, 'kind'>
): Promise<{ answer: string; agentName?: string } | { error: string }> {
	const answer = await callMirroredAgentAction(peerId, agentId, { kind: 'consult', ...consult });
	if (!answer) return { error: 'Federation is not available in this window.' };
	if (!answer.ok) return { error: answer.error };
	return answer.result.kind === 'consult'
		? {
				answer: answer.result.answer,
				...(answer.result.agentName ? { agentName: answer.result.agentName } : {}),
			}
		: { error: 'The host answered something else.' };
}

/**
 * Stop on the asking tab, carried to the host: end the consults that tab has running there, which
 * end as stopped ones in the host's consult tab and History, as main ends a local target's. The
 * bubble already shows the consult stopped; a Stop that did not reach the host is a red toast,
 * since the host may still finish that consult. Answers whether the host took it.
 */
export async function cancelMirrorConsult(
	peerId: MirroredPeerAddress,
	agentId: string,
	asker: { agentId: string; tabId: string }
): Promise<boolean> {
	const answer = await callMirroredAgentAction(peerId, agentId, { kind: 'consult-cancel', asker });
	if (answer?.ok) return true;
	notifyToast({
		flashWhenToastsOff: true,
		color: 'red',
		title: ACTION_FAILURE_TITLES['consult-cancel'],
		message: `${answer?.error ?? 'Federation is not available in this window.'} The host may still finish the consult.`,
	});
	return false;
}

/**
 * The closed-tab stack of a mirrored agent, read from its host, newest first and bounded.
 * Null means the host could not report its stack.
 */
export async function readMirrorClosedTabs(
	peerId: MirroredPeerAddress,
	agentId: string
): Promise<ClosedTabSummary[] | null> {
	const answer = await callMirroredAgentAction(peerId, agentId, { kind: 'closed-tabs' });
	return answer?.ok && answer.result.kind === 'closed-tabs' ? answer.result.closedTabs : null;
}

/**
 * Reopen a closed tab of a mirrored agent on its host, in the background: the newest, or the one
 * closed as `tabId`. The tab open there now, or null after a red toast when the host refused.
 */
export async function reopenMirrorClosedTab(
	peerId: MirroredPeerAddress,
	agentId: string,
	target: ClosedTabTarget,
	onRefused?: (message: string) => void
): Promise<{ tabId: string; wasDuplicate?: boolean } | null> {
	const action = { kind: 'reopen-tab' as const, ...target };
	const answer = await callMirroredAgentAction(peerId, agentId, action);
	if (onRefused && !answer?.ok) {
		onRefused(answer ? mirroredActionError(answer) : HOST_NO_ANSWER_REASON);
		return null;
	}
	const result = settleMirroredAnswer(action, answer);
	return result?.kind === 'reopen-tab'
		? { tabId: result.tabId, ...(result.wasDuplicate ? { wasDuplicate: true } : {}) }
		: null;
}
