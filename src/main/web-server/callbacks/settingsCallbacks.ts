import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { Group } from '../../../shared/types';
import type { StoredSession } from '../../stores/types';
import { buildWebSettingsSnapshot } from '../web-settings-snapshot';
import { createRendererBridge } from './remoteRequest';

export function registerSettingsCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'settingsStore' | 'getMainWindow' | 'groupsStore' | 'sessionsStore'
	>
): void {
	const { settingsStore, getMainWindow, groupsStore, sessionsStore } = deps;
	const bridge = createRendererBridge(getMainWindow);

	server.registerCallbacks({
		// Share the exact field mapping the broadcast path uses below, so the two
		// can't silently drift out of sync.
		getSettings: () => buildWebSettingsSnapshot(settingsStore),

		// Forward setting changes to the renderer; on success, re-read settings and
		// broadcast the update to all web clients.
		setSetting: async (key: string, value: unknown) => {
			const success = await bridge.request<boolean>('setSetting', 'remote:setSetting', {
				args: [key, value],
				fallback: false,
				parse: (r) => (r ?? false) as boolean,
				timeoutMs: 5000,
				timeoutLogDetail: `for key ${key}`,
			});
			if (success) {
				server.broadcastSettingsChanged(buildWebSettingsSnapshot(settingsStore));
			}
			return success;
		},

		// Direct read from groupsStore, derive sessionIds from sessions
		getGroups: () => {
			const groups = groupsStore.get<Group[]>('groups', []);
			const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
			return groups.map((g) => ({
				id: g.id,
				name: g.name,
				emoji: g.emoji || null,
				parentGroupId: g.parentGroupId,
				sessionIds: sessions.filter((s) => s.groupId === g.id).map((s) => s.id),
			}));
		},
	});
}
