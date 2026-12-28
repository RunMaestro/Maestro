/**
 * The parked-transcript channels of the persistence handlers, over real files (the main suite,
 * `persistence.test.ts`, fakes `fs/promises`).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcMain } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';

vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

import { registerPersistenceHandlers } from '../../../../main/ipc/handlers/persistence';
import { configureParkedTranscripts } from '../../../../main/storage/parked-transcript-store';
import { configureImageStore } from '../../../../main/storage/session-image-store';
import {
	noteAiTabRetryPending,
	resetAiTabRetryStateForTests,
} from '../../../../main/utils/ai-tab-retry-state';

const rows = [{ id: 'a', timestamp: 1, source: 'user', text: 'Question' }];
const desktop = {};
const bridge = { type: 'bridge', senderFrame: null };

describe('parked transcript channels', () => {
	const { handlers } = createIpcMainHarness(ipcMain);
	const running = new Set<string>();
	let dir: string;
	let sessions: unknown[];
	const call = (channel: string, event: unknown, ...args: unknown[]) =>
		handlers.get(channel)!(event as never, ...args) as Promise<any>;
	const parkTab = () => call('sessions:parkTranscript', desktop, 'agent', 'tab', rows);

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-ipc-'));
		configureParkedTranscripts(dir);
		configureImageStore(dir);
		running.clear();
		sessions = [];
		const store = (value: () => unknown) => ({ get: vi.fn(value), set: vi.fn(), store: {} });
		registerPersistenceHandlers({
			settingsStore: store(() => undefined),
			sessionsStore: { ...store(() => sessions), path: path.join(dir, 'maestro-sessions.json') },
			groupsStore: store(() => []),
			getWebServer: () => null,
			flushSessionWrites: async () => {},
			getProcessManager: () => ({ get: (id: string) => (running.has(id) ? {} : undefined) }),
		} as never);
	});
	afterEach(() => {
		resetAiTabRetryStateForTests();
		handlers.clear();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('writes a file, answers its marker, and reads the rows back', async () => {
		const parked = await parkTab();
		expect(parked).toMatchObject({ ok: true, marker: { rows: 1, lastId: 'a' } });
		expect(await call('sessions:readParkedTranscript', desktop, parked.marker)).toEqual({
			ok: true,
			rows,
		});
	});

	it('holds a tab with a pending retry', async () => {
		noteAiTabRetryPending('agent', 'tab', true);
		expect(await parkTab()).toEqual({ ok: false, held: 'a retry is pending' });
	});

	it('refuses an empty transcript and any bridge client', async () => {
		await expect(call('sessions:parkTranscript', desktop, 'agent', 'tab', [])).rejects.toThrow();
		await expect(call('sessions:parkTranscript', bridge, 'agent', 'tab', rows)).rejects.toThrow();
		await expect(call('sessions:readParkedTranscript', bridge, {})).rejects.toThrow();
	});

	it('hands a browser the rows of a parked tab, and an error when the file is gone', async () => {
		const { marker } = await parkTab();
		sessions = [
			{
				id: 'agent',
				toolType: 'claude-code',
				cwd: '/p',
				aiTabs: [{ id: 'tab', logs: [], parkedTranscript: marker }],
			},
		];
		const [whole] = await call('sessions:getAll', bridge);
		expect(whole.aiTabs[0].logs).toEqual(rows);
		const [own] = await call('sessions:getAll', desktop);
		expect(own.aiTabs[0]).toMatchObject({ logs: [], parkedTranscript: marker });

		fs.rmSync(path.join(dir, 'parked-transcripts'), { recursive: true });
		await expect(
			call('sessions:getDeferredContent', bridge, 'agent', 'tab', false)
		).rejects.toThrow();
	});
});
