import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';

export function registerNotificationCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			notificationInbox: {
				fallback: { success: false, error: 'Notification inbox unavailable or timed out' },
			},
			notifyToast: { send: true },
			notifyCenterFlash: { send: true },
		})
	);
}
