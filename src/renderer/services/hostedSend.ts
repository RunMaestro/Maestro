/**
 * The one way a new message leaves this machine for a hosted agent's host: sent, or kept here until
 * the host is back. The send itself is `hostedTurns.ts`; what is kept is `hostedQueuedTurn.ts`.
 */

import type { QueuedItem, Session } from '../types';
import type { TurnSendReceipt } from '../../shared/maestro-lib/client/types';
import { notifyToast } from '../stores/notificationStore';
import { hasPendingRetry } from '../stores/retryStore';
import { hostedSendOnItsWay, inHostTabOrder, keepTurnForHost } from './hostedQueuedTurn';
import { sendHostedTurn } from './hostedTurns';

/** What became of a message sent with `sendHostedTurnOrKeep()`: at most one field is set. */
export interface HostedSendOutcome {
	/** The host took it. */
	receipt?: TurnSendReceipt;
	/** The host was not connected: it waits in this machine's queue and goes when the host is back. */
	kept?: QueuedItem;
	/** The host was not connected, and nothing kept it. Already shown. */
	unavailable?: string;
}

const sendOrderKey = (sessionId: string, tabId: string | undefined) =>
	`${sessionId}:${tabId ?? ''}`;

/** Whether an earlier message of this tab is still on its way to the host. */
export function isHostedSendPending(sessionId: string, tabId: string | undefined): boolean {
	return hostedSendOnItsWay(sendOrderKey(sessionId, tabId));
}

/**
 * Send a new message to a hosted agent's host, or keep it while the host is not connected, as an
 * SSH agent's message is kept while its link is down (`keepTurnForHost()`). Every sender of a new
 * message comes through here (the composer, `maestro-cli dispatch`), so none of them drops one in
 * an outage. In the tab's order, and behind a message that already waits for the host.
 *
 * `itemToKeep` builds the queue item to keep, or null where the sender cannot keep one (Queue Held,
 * no tab here): then it is refused with a toast. None set in the answer: refused for another
 * reason, already shown (`opts.onRefused` has the words).
 */
export function sendHostedTurnOrKeep(
	session: Session,
	tabId: string | undefined,
	text: string,
	images: readonly string[],
	itemToKeep: () => QueuedItem | null,
	opts: Omit<NonNullable<Parameters<typeof sendHostedTurn>[4]>, 'onHostUnavailable'> = {}
): Promise<HostedSendOutcome> {
	const keep = (reason: string, notKept = reason): HostedSendOutcome => {
		const item = itemToKeep();
		if (!item) {
			notifyToast({
				flashWhenToastsOff: true,
				color: 'red',
				title: 'Message not sent',
				message: notKept,
			});
			return { unavailable: notKept };
		}
		// Not kept (Agent Resilience off): the failure is drawn in the tab.
		return keepTurnForHost(session.id, item, reason) ? { kept: item } : { unavailable: notKept };
	};
	return inHostTabOrder(sendOrderKey(session.id, tabId), async () => {
		if (tabId && hasPendingRetry(session.id, tabId)) {
			const waiting = 'An earlier message on this tab is waiting for the host to come back.';
			return keep(waiting, `${waiting} Nothing was sent.`);
		}
		let unavailable: string | undefined;
		const receipt = await sendHostedTurn(session, tabId, text, images, {
			...opts,
			onHostUnavailable: (message) => {
				unavailable = message;
			},
		});
		if (receipt) return { receipt };
		return unavailable === undefined ? {} : keep(unavailable);
	});
}
