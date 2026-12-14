// Notify-toast command - show a toast notification in the Maestro desktop app.

import type { ToastClickAction } from '../../shared/toastClickAction';
import { errorText } from '../../shared/serializeError';
import {
	failPlain,
	resolveOptionalAgentOrFail,
	runDesktopCommand,
} from '../services/session-command';
import {
	parseNotificationColor,
	parseNotificationTimeoutSeconds,
	type NotificationColor,
} from '../utils/parse';

interface NotifyToastOptions {
	color?: string;
	timeout?: string;
	dismissible?: boolean;
	agent?: string;
	sourceAgent?: string;
	tab?: string;
	actionUrl?: string;
	actionLabel?: string;
	openFile?: string;
	openUrl?: string;
	openTerminal?: string | boolean;
	openBrowser?: string;
	openBrowserTab?: string;
	json?: boolean;
}

/** Toasts are corner notifications, so the cap is more generous than Center Flash. */
const MAX_TIMEOUT_SECONDS = 60;

export async function notifyToast(
	title: string,
	message: string,
	options: NotifyToastOptions
): Promise<void> {
	if (!title.trim()) {
		return failPlain('title cannot be empty');
	}

	const dismissible = options.dismissible === true;
	let color: NotificationColor;
	let duration: number | undefined;
	try {
		color = parseNotificationColor(options.color);
		if (options.timeout !== undefined && dismissible) {
			return failPlain(
				'--dismissible cannot be combined with --timeout (a sticky toast has no auto-dismiss)'
			);
		}
		// The WebSocket contract uses seconds; main normalizes to renderer milliseconds.
		duration = parseNotificationTimeoutSeconds(options.timeout, MAX_TIMEOUT_SECONDS, {
			positiveHint: '(use --dismissible for sticky toasts)',
			maxHint: '(use --dismissible to make the toast sticky)',
		});
	} catch (error) {
		return failPlain(errorText(error));
	}

	const sessionId = resolveOptionalAgentOrFail(options.agent);

	const sourceAgent =
		options.sourceAgent && options.sourceAgent.trim().length > 0
			? options.sourceAgent.trim()
			: undefined;

	const tabId = options.tab && options.tab.length > 0 ? options.tab : undefined;
	if (tabId && !sessionId) {
		return failPlain('--tab requires --agent (a tab is scoped to an agent)');
	}

	const actionUrl =
		options.actionUrl && options.actionUrl.length > 0 ? options.actionUrl : undefined;
	const actionLabel =
		options.actionLabel && options.actionLabel.length > 0 ? options.actionLabel : undefined;
	if (actionLabel && !actionUrl) {
		return failPlain('--action-label requires --action-url');
	}

	// Build the clickAction (data-driven click intent that survives the IPC
	// bridge). The --open-* flags are mutually exclusive; with none of them set
	// the toast falls back to the simpler --agent jump-session behavior.
	let clickAction: ToastClickAction | undefined;
	const openFile = options.openFile && options.openFile.length > 0 ? options.openFile : undefined;
	const openUrl = options.openUrl && options.openUrl.length > 0 ? options.openUrl : undefined;
	// `--open-terminal` takes an optional tab ref: bare means "the agent's active
	// terminal tab, or its only one", matching `send-terminal`'s --tab resolution.
	const openTerminal =
		options.openTerminal === undefined
			? undefined
			: typeof options.openTerminal === 'string' && options.openTerminal.length > 0
				? options.openTerminal
				: '';
	const openBrowser =
		options.openBrowser && options.openBrowser.length > 0 ? options.openBrowser : undefined;
	const openBrowserTab =
		options.openBrowserTab && options.openBrowserTab.length > 0
			? options.openBrowserTab
			: undefined;

	const chosen = [
		openFile !== undefined && '--open-file',
		openUrl !== undefined && '--open-url',
		openTerminal !== undefined && '--open-terminal',
		openBrowser !== undefined && '--open-browser',
		openBrowserTab !== undefined && '--open-browser-tab',
	].filter((flag): flag is string => typeof flag === 'string');
	if (chosen.length > 1) {
		return failPlain(`${chosen.join(', ')} are mutually exclusive`);
	}

	if (openFile) {
		if (!sessionId) {
			return failPlain('--open-file requires --agent (file preview is scoped to an agent)');
		}
		clickAction = { kind: 'open-file', sessionId, path: openFile };
	} else if (openTerminal !== undefined) {
		if (!sessionId) {
			return failPlain('--open-terminal requires --agent (a terminal tab is scoped to an agent)');
		}
		clickAction = {
			kind: 'open-terminal',
			sessionId,
			tabRef: openTerminal.length > 0 ? openTerminal : undefined,
		};
	} else if (openBrowser || openBrowserTab) {
		if (!sessionId) {
			const flag = openBrowser ? '--open-browser' : '--open-browser-tab';
			return failPlain(`${flag} requires --agent (a browser tab is scoped to an agent)`);
		}
		// A tab id (what `open-browser` hands back) focuses that tab; a URL opens
		// a new in-app browser tab. Kept as two flags so neither has to be guessed
		// from the value's shape.
		clickAction = { kind: 'open-browser', sessionId, url: openBrowser, tabId: openBrowserTab };
	} else if (openUrl) {
		clickAction = { kind: 'open-url', url: openUrl };
	}

	await runDesktopCommand({
		payload: {
			type: 'notify_toast',
			title,
			message,
			color,
			duration,
			dismissible,
			sessionId,
			sourceAgent,
			tabId,
			actionUrl,
			actionLabel,
			clickAction,
		},
		responseType: 'notify_toast_result',
		json: options.json,
		fallbackError: 'Failed to send toast',
		onSuccess: () => {
			if (options.json) {
				console.log(JSON.stringify({ success: true, color, dismissible }));
			} else {
				console.log(dismissible ? 'Toast sent (sticky - click to dismiss)' : 'Toast sent');
			}
		},
	});
}
