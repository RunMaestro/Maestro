/** Shared entry activation and CLI history operations over the live notification store. */
import {
	NOTIFICATION_CENTER_DISABLED_ERROR,
	NOTIFICATION_HISTORY_PERSISTENCE_ERROR,
} from '../../shared/notificationInbox';
import type {
	NotificationInboxRequest,
	NotificationInboxResult,
} from '../../shared/notificationInbox';
import {
	flushNotificationHistoryWrites,
	notifyToast,
	selectUnreadNotificationCount,
	useNotificationStore,
	type NotificationRecord,
} from '../stores/notificationStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useSessionStore } from '../stores/sessionStore';
import { useModalStore } from '../stores/modalStore';
import { isWebDesktop } from '../utils/runtimeContext';
import { logger } from '../utils/logger';
import { jumpToAgent } from './agentNavigation';
import { dispatchToastClickAction, runToastClick } from './toastClickActions';
import { openUrl } from '../utils/openUrl';
import { areToastsEnabled } from '../../shared/toastDuration';

/** Report a stale source even when the user has disabled floating toasts. */
function jumpToNotificationSource(sessionId: string, tabId?: string): boolean {
	if (jumpToAgent(sessionId, { tabId })) return true;
	notifyToast({
		color: 'yellow',
		title: 'Agent Not Found',
		message: 'The agent this notification came from no longer exists.',
		skipHistory: areToastsEnabled(useNotificationStore.getState().config.defaultDuration),
	});
	return false;
}

const CREW_STAGE_URL_RE = /^maestro:\/\/crew\/stage(?:$|[/?#])/i;

function isCrewStageActionUrl(actionUrl: string | undefined): actionUrl is string {
	return typeof actionUrl === 'string' && CREW_STAGE_URL_RE.test(actionUrl.trim());
}

/**
 * Open Crew HQ directly to the Stage tab when a notification links to `maestro://crew/stage`.
 * Returns:
 * - `'not_crew'` when `actionUrl` is not a Crew Stage deep link.
 * - `'refused'` when `actionUrl` IS a Crew Stage deep link but Encore Crew is disabled (or malformed)
 *   so callers refuse cleanly without mutating `crewStore`, opening `crewHq`, closing the inbox, or
 *   falling through to `openUrl`.
 * - `'handled'` when Crew is enabled and Crew HQ Stage was opened.
 */
async function tryOpenCrewStageNotification(
	actionUrl: string | undefined
): Promise<'handled' | 'refused' | 'not_crew'> {
	if (!isCrewStageActionUrl(actionUrl)) return 'not_crew';
	if (useSettingsStore.getState().encoreFeatures?.crew !== true) return 'refused';
	try {
		const parsed = new URL(actionUrl.trim());
		const pushbackId = parsed.searchParams.get('pushback');
		const { useCrewStore } = await import('../stores/crewStore');
		// Re-check feature gate after async module resolution in case Crew was toggled off in flight.
		if (useSettingsStore.getState().encoreFeatures?.crew !== true) return 'refused';
		const crew = useCrewStore.getState();
		crew.setActiveTab('stage');
		if (pushbackId) {
			crew.setFocusedPushbackId(pushbackId);
		}
		useNotificationStore.getState().setNotificationCenterOpen(false);
		useModalStore.getState().openModal('crewHq');
		return 'handled';
	} catch {
		return 'refused';
	}
}

/**
 * Mark the entry read and run the same body action as its floating toast.
 * @returns Whether activation succeeded; a failed source keeps the inbox open.
 */
export async function activateNotification(record: NotificationRecord): Promise<boolean> {
	const store = useNotificationStore.getState();
	store.markNotificationRead(record.id);
	if (!record.onClick && !record.clickAction) {
		const crewOutcome = await tryOpenCrewStageNotification(record.actionUrl);
		if (crewOutcome === 'handled') return true;
		if (crewOutcome === 'refused') return false;
	}
	const action = record.clickAction;
	const sessionId =
		action && 'sessionId' in action ? action.sessionId : !action ? record.sessionId : undefined;
	if (
		!record.onClick &&
		sessionId &&
		!isWebDesktop() &&
		window.maestro.notification.navigateToSource &&
		useSessionStore.getState().sessions.some((s) => s.id === sessionId)
	) {
		try {
			const result = await window.maestro.notification.navigateToSource(
				sessionId,
				action?.kind === 'jump-session' ? action.tabId : record.tabId,
				action
			);
			if (!result.success) throw new Error('Notification source could not be focused');
			store.setNotificationCenterOpen(false);
			return true;
		} catch (error) {
			logger.error('Notification source could not be focused', 'NotificationInbox', error);
			notifyToast({
				color: 'yellow',
				title: 'Notification source unavailable',
				message: 'The originating window or tab could not be opened.',
			});
			return false;
		}
	}

	let sourceAvailable = true;
	const dispatched = runToastClick(record, {
		onSessionClick: (sourceId, tabId) => {
			sourceAvailable = jumpToNotificationSource(sourceId, tabId);
		},
	});
	const activated = dispatched && sourceAvailable;
	if (activated) store.setNotificationCenterOpen(false);
	return activated;
}

/** Whether a notification has an inline link (a URL or an in-app action). */
export function hasNotificationLink(
	record: Pick<NotificationRecord, 'actionUrl' | 'actionClick' | 'actionLabel'>
): boolean {
	return Boolean(record.actionUrl || (record.actionClick && record.actionLabel));
}

/** Inline links are independent of the notification's body action. */
export function openNotificationLink(
	record: Pick<NotificationRecord, 'id' | 'actionUrl' | 'actionClick' | 'actionLabel'>
): boolean {
	if (!hasNotificationLink(record)) return false;
	useNotificationStore.getState().markNotificationRead(record.id);
	if (record.actionUrl) {
		if (isCrewStageActionUrl(record.actionUrl)) {
			if (useSettingsStore.getState().encoreFeatures?.crew !== true) {
				return false;
			}
			void tryOpenCrewStageNotification(record.actionUrl);
			return true;
		}
		openUrl(record.actionUrl);
		return true;
	}
	if (record.actionClick) {
		dispatchToastClickAction(record.actionClick);
		return true;
	}
	return false;
}

/** Execute against the UI's store and return the resulting state, rather than delivery acknowledgement. */
export async function performNotificationInboxAction(
	request: NotificationInboxRequest
): Promise<NotificationInboxResult> {
	// Dismissing every visible toast is a toast operation, not an inbox one, so
	// it still works with the inbox off. Everything else needs the inbox.
	const toastOnly = request.action === 'dismiss' && request.id === undefined;
	if (!toastOnly && !useSettingsStore.getState().notificationCenterEnabled)
		return { success: false, error: NOTIFICATION_CENTER_DISABLED_ERROR };
	const store = useNotificationStore.getState();
	const record = request.id ? store.history.find((n) => n.id === request.id) : undefined;
	if (
		(['read', 'activate', 'link', 'detail'].includes(request.action) ||
			(request.action === 'dismiss' && request.id !== undefined)) &&
		!record
	)
		return { success: false, error: 'Notification not found' };
	let activationSucceeded = true;
	switch (request.action) {
		case 'open':
			store.setNotificationCenterOpen(true);
			break;
		case 'close':
			store.setNotificationCenterOpen(false);
			break;
		case 'read':
			store.markNotificationRead(record!.id);
			break;
		case 'read-all':
			store.markAllNotificationsRead();
			break;
		case 'clear':
			store.clearNotificationHistory();
			break;
		case 'dismiss':
			if (record) {
				store.markNotificationRead(record.id);
				store.removeToast(record.id);
			} else {
				store.clearToasts();
			}
			break;
		case 'detail':
			if (!useSettingsStore.getState().notificationCenterDetails)
				return {
					success: false,
					error: 'Enable notificationCenterDetails to expand entries in the inbox',
				};
			store.setNotificationCenterExpandedId(record!.id);
			store.setNotificationCenterOpen(true);
			break;
		case 'collapse':
			store.setNotificationCenterExpandedId(null);
			break;
		case 'activate':
			activationSucceeded = await activateNotification(record!);
			break;
		case 'link':
			if (!hasNotificationLink(record!))
				return { success: false, error: 'Notification has no inline link' };
			if (record!.actionUrl && isCrewStageActionUrl(record!.actionUrl)) {
				store.markNotificationRead(record!.id);
				activationSucceeded = (await tryOpenCrewStageNotification(record!.actionUrl)) === 'handled';
			} else {
				activationSucceeded = openNotificationLink(record!);
			}
			break;
		case 'list':
			break;
		default:
			return { success: false, error: 'Unknown notification action' };
	}
	await flushNotificationHistoryWrites();
	const current = useNotificationStore.getState();
	const persistenceFailed =
		current.historyPersistenceFailed &&
		['read', 'read-all', 'clear', 'dismiss', 'activate', 'link'].includes(request.action);
	return {
		success: !persistenceFailed && activationSucceeded,
		error: persistenceFailed
			? NOTIFICATION_HISTORY_PERSISTENCE_ERROR
			: !activationSucceeded
				? 'Notification activation failed'
				: undefined,
		historyPersistenceFailed: current.historyPersistenceFailed,
		open: current.notificationCenterOpen,
		expandedId: current.notificationCenterExpandedId,
		unreadCount: selectUnreadNotificationCount(current),
		notifications: current.history
			.filter((n) => !request.unread || !n.read)
			.map(
				({
					id,
					title,
					message,
					timestamp,
					read,
					project,
					group,
					tabName,
					actionUrl,
					actionClick,
					actionLabel,
				}) => ({
					id,
					title,
					message,
					timestamp,
					read,
					project,
					group,
					tabName,
					actionUrl,
					actionClick,
					actionLabel,
				})
			),
	};
}
