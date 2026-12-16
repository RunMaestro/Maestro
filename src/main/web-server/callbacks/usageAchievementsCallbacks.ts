import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';
import {
	normalizeAchievementCardCommandResult,
	type AchievementCardCommandRequest,
	type AchievementCardCommandResult,
} from '../../../shared/achievementCardCommands';

export function registerUsageAchievementsCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	// No usage dashboard callback: clients read the dashboard through
	// `maestro-cli stats` and the web-desktop bridge instead.
	// Get achievements data - aggregates from settings store via IPC.
	server.registerCallbacks({
		...createBridgeCallbacks(bridge, {
			getAchievements: {
				fallback: [],
				parse: (result) => (result ?? []) as any,
			},
		}),

		// The share card is drawn on a canvas, which only a renderer has. A draw
		// waits up to 20 s for the cross-provider stats scan, plus the avatar fetch.
		achievementCardCommand: (request: AchievementCardCommandRequest) =>
			bridge.request<AchievementCardCommandResult>(
				'achievementCardCommand',
				'remote:achievementCardCommand',
				{
					args: [request],
					fallback: {
						success: false,
						error: 'Maestro did not answer the achievement card request',
					},
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					parse: normalizeAchievementCardCommandResult,
					timeoutMs: 45_000,
				}
			),
	});
}
