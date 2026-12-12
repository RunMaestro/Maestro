import type { NotificationInboxResult } from '../../../shared/notificationInbox';
import { createRendererBridge } from './remoteRequest';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';

export function registerNotificationCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.setNotificationInboxCallback((request) =>
		bridge.request<NotificationInboxResult>('notificationInbox', 'remote:notificationInbox', {
			args: [request],
			fallback: { success: false, error: 'Notification inbox unavailable or timed out' },
		})
	);

	server.setNotifyToastCallback(async (params) =>
		bridge.send('notifyToast', 'remote:notifyToast', params)
	);

	server.setNotifyCenterFlashCallback(async (params) =>
		bridge.send('notifyCenterFlash', 'remote:notifyCenterFlash', params)
	);
}
