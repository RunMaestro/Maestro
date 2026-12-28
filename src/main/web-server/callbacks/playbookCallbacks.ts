import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

export function registerPlaybookCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	// Playbook CRUD callbacks - list / create / update / delete.
	// All forward to the renderer which calls window.maestro.playbooks.* IPC.
	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			listPlaybooks: { fallback: [] },
			createPlaybook: { fallback: null },
			updatePlaybook: { fallback: null },
			deletePlaybook: { fallback: false },
		})
	);
}
