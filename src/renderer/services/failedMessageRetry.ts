/**
 * Sending a failed message again, in the tab where it failed. The notice at the message box and
 * the failure's details both offer it, and the details can show a failure of another tab or agent
 * than the open one, so the target is always named.
 */
import { notifyToast } from '../stores/notificationStore';
import type { TypedMark } from '../../shared/typedWords';
import { selectSessionById, useSessionStore } from '../stores/sessionStore';

type Resend = (
	text: string,
	images: string[] | undefined,
	target: { sessionId: string; tabId: string; typed?: TypedMark }
) => void;

let resend: Resend | null = null;

/** Called by the composer's owner, which has the one way to send. */
export function registerMessageResend(fn: Resend | null): void {
	resend = fn;
}

export function resendFailedMessage(sessionId: string, tabId: string): void {
	const tab = selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
		(candidate) => candidate.id === tabId
	);
	const failed = tab?.logs.filter((log) => log.source === 'user').pop();
	if (!failed || !resend) {
		notifyToast({
			color: 'yellow',
			title: 'Nothing to resend',
			message: 'Open the thread where the message failed and send it again.',
		});
		return;
	}
	// The failure stays until the message is on its way: the send clears it, and may be refused.
	resend(failed.text, failed.images, {
		sessionId,
		tabId,
		...(failed.typed && { typed: failed.typed }),
	});
}
