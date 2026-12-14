// Notify-flash command - show a center-screen flash in the Maestro desktop app.

import { failPlain, runDesktopCommand } from '../services/session-command';
import {
	parseNotificationColor,
	parseNotificationTimeoutSeconds,
	type NotificationColor,
} from '../utils/parse';
import { errorText } from '../../shared/serializeError';

interface NotifyFlashOptions {
	color?: string;
	detail?: string;
	timeout?: string;
	json?: boolean;
}

/** Hard cap for CLI-triggered flashes - keep external notifications brief. */
const MAX_TIMEOUT_SECONDS = 5;

export async function notifyFlash(message: string, options: NotifyFlashOptions): Promise<void> {
	if (!message.trim()) {
		return failPlain('message cannot be empty');
	}

	let color: NotificationColor;
	// `duration` is sent to the desktop in ms. CLI-triggered flashes are capped at
	// 5 s so external scripts can't stick a permanent overlay on the user.
	let duration: number | undefined;
	try {
		color = parseNotificationColor(options.color);
		const seconds = parseNotificationTimeoutSeconds(options.timeout, MAX_TIMEOUT_SECONDS);
		if (seconds !== undefined) duration = Math.round(seconds * 1000);
	} catch (error) {
		return failPlain(errorText(error));
	}

	await runDesktopCommand({
		payload: {
			type: 'notify_center_flash',
			message,
			detail: options.detail,
			color,
			duration,
		},
		responseType: 'notify_center_flash_result',
		json: options.json,
		fallbackError: 'Failed to send flash',
		onSuccess: () => {
			if (options.json) {
				console.log(JSON.stringify({ success: true, color }));
			} else {
				console.log('Flash sent');
			}
		},
	});
}
