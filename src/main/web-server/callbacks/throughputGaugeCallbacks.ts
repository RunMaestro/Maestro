import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';
import { normalizeThroughputGaugeCommandResult } from '../../../shared/throughputGaugeCommands';

/**
 * `maestro-cli throughput-gauge` is a ROUND TRIP to the PRIMARY window: it owns
 * the rate engine and the gauge store, so it is the one window whose answer is
 * the live reading. A renderer that never answers resolves to a failure after
 * the shared timeout rather than leaving the CLI hanging.
 */
export function registerThroughputGaugeCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			throughputGaugeCommand: {
				// `set` waits for the settings write to land on disk before it
				// answers, so allow more than the 3s default for a slow disk.
				timeoutMs: 10_000,
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				fallback: { success: false, error: 'Maestro did not answer the Throughput Gauge request' },
				parse: normalizeThroughputGaugeCommandResult,
			},
		})
	);
}
