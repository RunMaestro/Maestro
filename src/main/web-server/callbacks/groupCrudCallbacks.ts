import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';
import type { GroupAppearance, GroupUpdateRequest } from '../../../shared/groupAppearance';

export function registerGroupCrudCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	const bridge = createRendererBridge(deps.getMainWindow);

	server.setCreateGroupCallback(
		(name: string, emoji?: string, parentGroupId?: string, appearance?: GroupAppearance) =>
			bridge.request<{ id: string } | null>('createGroup', 'remote:createGroup', {
				args: [name, emoji, parentGroupId, appearance ?? {}],
				fallback: null,
				parse: (r) => (r || null) as { id: string } | null,
				timeoutMs: 5000,
			})
	);

	// Update a group's name, appearance, or parent; renderer answers `false`
	// when the group is gone or the reparent is illegal.
	server.setUpdateGroupCallback((groupId: string, update: GroupUpdateRequest) =>
		bridge.request<boolean>('updateGroup', 'remote:updateGroup', {
			args: [groupId, update],
			fallback: false,
		})
	);

	server.setRenameGroupCallback((groupId: string, name: string) =>
		bridge.request<boolean>('renameGroup', 'remote:renameGroup', {
			args: [groupId, name],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutMs: 5000,
			timeoutLogDetail: `for group ${groupId}`,
		})
	);

	server.setDeleteGroupCallback(async (groupId: string) =>
		bridge.send('deleteGroup', 'remote:deleteGroup', groupId)
	);

	server.setMoveSessionToGroupCallback((sessionId: string, groupId: string | null) =>
		bridge.request<boolean>('moveSessionToGroup', 'remote:moveSessionToGroup', {
			args: [sessionId, groupId],
			fallback: false,
			parse: (r) => (r ?? false) as boolean,
			timeoutMs: 5000,
			timeoutLogDetail: `for session ${sessionId}`,
		})
	);
}
