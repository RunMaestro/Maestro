import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createBridgeCallbacks, createRendererBridge } from './remoteRequest';
import type { GroupSettingsUpdateResult } from '../../../shared/groupSettingsUpdate';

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
			// Write a group's Group Settings profile and pill label. The renderer
			// owns the group list and the validator the dialog saves with, so the
			// request goes there; its reply is a result object (what was stored, and
			// what a publish reached), not a boolean.
			updateGroupSettings: {
				fallback: { success: false, error: 'Renderer did not respond in time' },
				parse: (r) =>
					(r ?? {
						success: false,
						error: 'Renderer did not respond in time',
					}) as GroupSettingsUpdateResult,
				// A publish writes every member and flushes each to the main store.
				timeoutMs: 30000,
				timeoutLogDetail: (groupId) => `for group ${groupId}`,
			},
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
