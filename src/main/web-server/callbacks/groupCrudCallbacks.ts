import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';

export function registerGroupCrudCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.registerCallbacks(
		createBridgeCallbacks(bridge, {
			createGroup: {
				mapArgs: (name, emoji, parentGroupId, appearance) => [
					name,
					emoji,
					parentGroupId,
					appearance ?? {},
				],
				fallback: null,
				parse: (r) => (r || null) as { id: string } | null,
				timeoutMs: 5000,
			},
			// Update a group's name, appearance, or parent; renderer answers `false`
			// when the group is gone or the reparent is illegal.
			updateGroup: { fallback: false },
			renameGroup: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutMs: 5000,
				timeoutLogDetail: (groupId) => `for group ${groupId}`,
			},
			deleteGroup: { send: true },
			moveSessionToGroup: {
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutMs: 5000,
				timeoutLogDetail: (sessionId) => `for session ${sessionId}`,
			},
		})
	);
}
