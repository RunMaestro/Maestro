/**
 * Group chat steering, renderer side: ask main to steer a queued message into
 * the round that is running, and tell the user what happened.
 *
 * Main does the work (src/main/group-chat/group-chat-queue.ts steerQueuedItem):
 * the queue lives there, so the steer has to claim the same send latch the
 * drainer uses. This module only turns the answer into a toast. The transcript
 * marks the message itself when a turn takes it, and the queue updates from
 * main's broadcast.
 *
 * Every answer is the result of a click, and a refusal leaves no other trace:
 * the message just stays queued. So each toast falls back to a Center Flash
 * when in-app toasts are off, or a refused Steer looks like a dead button.
 */

import {
	GROUP_CHAT_STEER_BLOCKED_DETAILS,
	groupChatSteerBlockedReason,
	type GroupChatSteerBlockedReason,
	type GroupChatSteerResult,
} from '../../shared/groupChatSteering';
import { steerRefusalSentence } from '../../shared/chatSteering';
import { notifyToast } from '../stores/notificationStore';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useGroupChatStore } from '../stores/groupChatStore';

/** Toast one steer result. Exported for tests. */
export function notifyGroupChatSteerResult(result: GroupChatSteerResult): void {
	switch (result.outcome) {
		case 'delivered':
		case 'settled':
			notifyToast({
				flashWhenToastsOff: true,
				color: 'green',
				title: 'Sent to the running round',
				message: `Steered to ${(result.targets ?? []).join(', ')}.`,
			});
			return;
		case 'unconfirmed':
			notifyToast({
				flashWhenToastsOff: true,
				color: 'orange',
				title: 'Steering result unconfirmed',
				message:
					'The round may or may not have received the message, so the queue is paused rather than sending it twice. Resume it if nobody answered it.',
				dismissible: true,
			});
			return;
		case 'refused':
			notifyToast({
				flashWhenToastsOff: true,
				color: 'yellow',
				title: 'Could not steer this round',
				message: `${steerRefusalSentence(result, 'The running turn could not take the message right now.')} It stays queued.`,
			});
			return;
		default:
			notifyToast({
				flashWhenToastsOff: true,
				color: 'yellow',
				title: 'Could not steer this round',
				message: result.detail ?? 'The message stays queued and sends when the round ends.',
			});
	}
}

/** Steer one queued message into the running round of `groupChatId`. */
export async function steerGroupChatQueuedItem(
	groupChatId: string,
	itemId: string
): Promise<GroupChatSteerResult> {
	const result = await window.maestro.groupChat.queueSteer(groupChatId, itemId);
	notifyGroupChatSteerResult(result);
	return result;
}

/** Whether the room on screen has a round running (what every steer needs). */
function roomIsBusy(): boolean {
	return useGroupChatStore.getState().groupChatState !== 'idle';
}

/**
 * Say why a steer nobody clicked a button for did nothing. The Steer button is
 * dimmed with its reason, so it never needs this; a chord has no control to dim.
 */
export function notifyGroupChatSteerBlocked(reason: GroupChatSteerBlockedReason): void {
	notifyToast({
		flashWhenToastsOff: true,
		color: 'yellow',
		title: 'Could not steer this round',
		message: GROUP_CHAT_STEER_BLOCKED_DETAILS[reason],
	});
}

/**
 * Steer the newest steerable message queued in `groupChatId`: what Steer Running
 * Turn does in a room with an empty draft, and the keyboard equivalent of that
 * card's Steer button. Newest first, as in a tab: it is the one just queued.
 */
export async function steerNewestGroupChatQueuedItem(
	groupChatId: string
): Promise<GroupChatSteerResult> {
	const items = useGroupChatStore.getState().groupChatQueues[groupChatId]?.items ?? [];
	if (items.length === 0) {
		notifyCenterFlash({ message: 'Nothing queued to steer in this room', color: 'yellow' });
		return { outcome: 'not-found', detail: 'no queued message in this group chat' };
	}
	const busy = roomIsBusy();
	const reasonOf = (item: (typeof items)[number]) =>
		groupChatSteerBlockedReason({
			busy,
			text: item.text,
			images: item.images,
			sending: item.sending,
			failed: item.failed,
		});
	const steerable = [...items].reverse().find((item) => reasonOf(item) === null);
	if (steerable) return steerGroupChatQueuedItem(groupChatId, steerable.id);
	// Report the newest message's reason: it is the one the chord would have picked.
	const blockedReason = reasonOf(items[items.length - 1]) ?? 'room-idle';
	notifyGroupChatSteerBlocked(blockedReason);
	return {
		outcome: 'not-steerable',
		blockedReason,
		detail: GROUP_CHAT_STEER_BLOCKED_DETAILS[blockedReason],
	};
}

/** What the room composer hands {@link steerGroupChatDraft}. */
export interface GroupChatDraftSteer {
	groupChatId: string;
	text: string;
	images: readonly string[];
	readOnly: boolean;
	/** The composer's own send: queues behind a running round, sends to an idle one. */
	sendNormally(): void;
	/** Empty the composer: the text now belongs to the steer. */
	takeDraft(): void;
	/** Queue `text` after a steer the round refused, so the message is not lost. */
	queue(text: string): void;
	/** Put `text` back in the composer when nobody knows whether the round took it. */
	restoreDraft(text: string): void;
}

/**
 * Steer Running Turn with a draft in the room composer: type it into the running
 * round. A draft no turn can take (an idle room, images, a `/` command) sends the
 * normal way, which queues it behind a running round, as a tab does. A steer the
 * round refuses is queued instead. One the round may have taken goes back in the
 * draft rather than being sent twice.
 */
export async function steerGroupChatDraft(draft: GroupChatDraftSteer): Promise<void> {
	const text = draft.text.trim();
	const blocked = groupChatSteerBlockedReason({ busy: roomIsBusy(), text, images: draft.images });
	if (blocked) {
		draft.sendNormally();
		// An idle room just takes the message: nothing went wrong to report.
		if (blocked !== 'room-idle' && blocked !== 'nothing-to-type') {
			notifyGroupChatSteerBlocked(blocked);
		}
		return;
	}
	draft.takeDraft();
	let result: GroupChatSteerResult;
	try {
		result = await window.maestro.groupChat.steerNew(draft.groupChatId, text, draft.readOnly);
	} catch {
		// Main never ran the steer, so nothing was typed: queue it like a refusal.
		result = {
			outcome: 'unavailable',
			detail: 'The request did not reach the app. The message is queued instead.',
		};
	}
	switch (result.outcome) {
		case 'delivered':
		case 'settled':
			notifyGroupChatSteerResult(result);
			return;
		case 'unconfirmed':
			draft.restoreDraft(text);
			notifyToast({
				flashWhenToastsOff: true,
				color: 'orange',
				title: 'Steering result unconfirmed',
				message:
					'The round may or may not have received the message, so it is back in your draft rather than sent twice. Send it again if nobody answered it.',
				dismissible: true,
			});
			return;
		default:
			// Refused, not steerable, or unavailable: nothing was typed.
			draft.queue(text);
			notifyGroupChatSteerResult(result);
	}
}
