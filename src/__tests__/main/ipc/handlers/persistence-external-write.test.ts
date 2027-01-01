/**
 * The heal on load, when something other than the persistence handlers wrote the agents (an import,
 * a plugin): over the real deferred sessions store, whose `onDidChange` never calls back.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

import { registerPersistenceHandlers } from '../../../../main/ipc/handlers/persistence';
import { configureImageStore } from '../../../../main/storage/session-image-store';
import { makeDeferredSessionsStore } from '../../../helpers/deferredSessionsStore';

const agent = (id: string) => ({ id, name: id, toolType: 'claude-code', cwd: '/p', aiTabs: [] });

const { handlers } = createIpcMainHarness(ipcMain);
let sessions: ReturnType<typeof makeDeferredSessionsStore>;
const call = (channel: string, ...args: unknown[]) =>
	handlers.get(channel)!({} as never, ...args) as Promise<any>;

beforeEach(() => {
	sessions = makeDeferredSessionsStore([agent('a')]);
	configureImageStore(sessions.dir);
	const store = (value: unknown) => ({ get: () => value, set: vi.fn(), store: {} });
	registerPersistenceHandlers({
		settingsStore: store(undefined),
		sessionsStore: sessions.store,
		groupsStore: store([]),
		getWebServer: () => null,
		flushSessionWrites: async () => {},
		getProcessManager: () => null,
	} as never);
});

afterEach(async () => {
	handlers.clear();
	await sessions.cleanup();
});

it('heals a record written from outside, also when a save lands before the next load', async () => {
	await call('sessions:getAll');

	// A record in the old form: the legacy closed-tab key the load removes.
	const imported = { ...agent('b'), closedTabHistory: [] };
	sessions.store.set('sessions', [...(sessions.store.get('sessions') as unknown[]), imported]);
	await call('sessions:editEnvVars', 'a', 'claude-code', [
		{ key: 'MODE', value: 'x', enabled: true },
	]);

	const loaded = (await call('sessions:getAll')) as Array<Record<string, unknown>>;
	expect(loaded.map((record) => record.id)).toEqual(['a', 'b']);
	expect(loaded[0].customEnvVars).toEqual({ MODE: 'x' });
	expect(loaded[1]).not.toHaveProperty('closedTabHistory');
});
