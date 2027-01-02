/**
 * "Disconnect Everyone" in the Remote Control modal: ask, then cut off everyone who has the
 * web link. The work is in the Live mode controller, which `maestro-cli live
 * disconnect-all` also calls.
 */

import { getModalActions } from '../stores/modalStore';
import { notifyToast } from '../stores/notificationStore';

const CONFIRM_MESSAGE =
	'Disconnect everyone from the web interface? Every browser, phone and voice device is cut off now, and your saved web links stop working. To come back, each device needs the new link, and voice devices must pair again.';

async function disconnectEveryone(): Promise<void> {
	let error: string | undefined;
	try {
		const result = await window.maestro.live.disconnectAll();
		if (!result.success) error = result.error ?? 'The web interface did not answer.';
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
	}
	if (error) {
		notifyToast({
			color: 'red',
			title: 'Disconnect Everyone had a problem',
			message: error,
			dismissible: true,
			showWhenToastsOff: true,
		});
		return;
	}
	notifyToast({
		color: 'green',
		title: 'Everyone is disconnected',
		message: 'The old web link no longer works. Remote Control has the new one.',
		showWhenToastsOff: true,
	});
}

/** Ask first: it also cuts off the user's own phone and tablet. */
export function confirmDisconnectEveryone(): void {
	getModalActions().showConfirmation(CONFIRM_MESSAGE, () => void disconnectEveryone());
}
