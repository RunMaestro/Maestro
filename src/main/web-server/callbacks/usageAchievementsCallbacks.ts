import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

export function registerUsageAchievementsCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	// No usage dashboard callback: clients read the dashboard through
	// `maestro-cli stats` and the web-desktop bridge instead.
	// Get achievements data - aggregates from settings store via IPC.
	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			getAchievements: {
				fallback: [],
				parse: (result) => (result ?? []) as any,
			},
		})
	);
}
