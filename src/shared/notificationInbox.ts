import type { ToastClickAction } from './toastClickAction';

/** Shared warning for failed history writes, including a clear that could not be saved. */
export const NOTIFICATION_HISTORY_PERSISTENCE_ERROR =
	'Notification history could not be saved. Changes may be lost after restart.';

/** Inbox verbs fail with this while the notification center is switched off. */
export const NOTIFICATION_CENTER_DISABLED_ERROR =
	'Notification Center is off. Enable it with: maestro-cli settings set notificationCenterEnabled true';

/** Operations on the desktop client's notification history, shared across the CLI bridge. */
export const NOTIFICATION_INBOX_ACTIONS = [
	'list',
	'open',
	'close',
	'read',
	'read-all',
	'clear',
	'dismiss',
	'activate',
	'link',
	'detail',
	'collapse',
] as const;
export type NotificationInboxAction = (typeof NOTIFICATION_INBOX_ACTIONS)[number];
export interface NotificationInboxRequest {
	action: NotificationInboxAction;
	id?: string;
	unread?: boolean;
}
/** Serializable snapshot, without renderer callbacks or transient toast settings. */
export interface NotificationInboxEntry {
	id: string;
	title: string;
	message: string;
	timestamp: number;
	read: boolean;
	project?: string;
	group?: string;
	tabName?: string;
	actionUrl?: string;
	/** An in-app action the inline link runs instead of a URL ("View programme"). */
	actionClick?: ToastClickAction;
	actionLabel?: string;
}
export interface NotificationInboxResult {
	success: boolean;
	error?: string;
	open?: boolean;
	expandedId?: string | null;
	unreadCount?: number;
	historyPersistenceFailed?: boolean;
	notifications?: NotificationInboxEntry[];
}
