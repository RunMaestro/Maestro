/**
 * Listeners of the sessions store, over the real deferred store. `store.onDidChange` never calls
 * back there, so everything subscribed through it heard nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	STORE_WATCH_COALESCE_MS,
	onStoreKeyWrite,
	watchStoreValue,
} from '../../../main/stores/store-watch';
import { HarnessRulesService } from '../../../main/harness-rules/harness-rules-service';
import {
	anyClaudeAgentUsesTui,
	type HarnessRulesAgentFields,
} from '../../../shared/harness-rules/status';
import { makeDeferredSessionsStore } from '../../helpers/deferredSessionsStore';

type Agent = Record<string, unknown>;

const apiAgent: Agent = { id: 'api', toolType: 'claude-code', aiTabs: [{ id: 't', logs: [] }] };
const tuiAgent: Agent = {
	id: 'tui',
	toolType: 'claude-code',
	enableMaestroP: true,
	maestroPMode: 'interactive',
	aiTabs: [],
};

let sessions: ReturnType<typeof makeDeferredSessionsStore>;
const agents = () => sessions.store.get('sessions') as Agent[];
/** A streaming flush: the first agent's tab gets one more row. */
const addRow = (row: number) => {
	const [first, ...rest] = agents();
	const [tab] = first.aiTabs as Array<{ id: string; logs: unknown[] }>;
	sessions.store.set('sessions', [
		{ ...first, aiTabs: [{ ...tab, logs: [...tab.logs, { id: `row-${row}` }] }] },
		...rest,
	]);
};

beforeEach(() => {
	sessions = makeDeferredSessionsStore([apiAgent]);
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
	vi.useRealTimers();
	await sessions.cleanup();
});

describe('onStoreKeyWrite()', () => {
	it('hears each write of its key in the deferred store, and no other key', () => {
		const listener = vi.fn();
		const off = onStoreKeyWrite(sessions.store, 'sessions', listener);

		sessions.store.set('sessions', [apiAgent, tuiAgent]);
		sessions.store.set({ sessions: [apiAgent] });
		expect(listener).toHaveBeenCalledTimes(2);

		sessions.store.set('activeSessionId', 'api');
		expect(listener).toHaveBeenCalledTimes(2);

		off();
		sessions.store.set('sessions', []);
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it('uses onDidChange of a store that is not deferred', () => {
		const off = vi.fn();
		const onDidChange = vi.fn((_key: string, callback: () => void) => {
			callback();
			return off;
		});
		const listener = vi.fn();
		onStoreKeyWrite({ onDidChange }, 'sessions', listener)();
		expect(onDidChange).toHaveBeenCalledWith('sessions', expect.any(Function));
		expect(listener).toHaveBeenCalledTimes(1);
		expect(off).toHaveBeenCalledTimes(1);
	});
});

describe('watchStoreValue()', () => {
	it('looks once per window while writes never pause, and drops a pending look on stop', () => {
		const read = vi.fn(() => agents().length);
		const onChange = vi.fn();
		const stop = watchStoreValue({
			store: sessions.store,
			key: 'sessions',
			read,
			onChange,
		});
		read.mockClear();

		sessions.store.set('sessions', [apiAgent, tuiAgent]);
		for (let row = 0; row < 40; row++) {
			addRow(row);
			vi.advanceTimersByTime(STORE_WATCH_COALESCE_MS / 10);
		}
		expect(read.mock.calls.length).toBeLessThanOrEqual(4);
		expect(onChange).toHaveBeenCalledTimes(1);

		sessions.store.set('sessions', []);
		stop();
		vi.advanceTimersByTime(STORE_WATCH_COALESCE_MS * 2);
		expect(onChange).toHaveBeenCalledTimes(1);
	});
});

describe('the harness rules check, wired to the sessions store as in src/main/index.ts', () => {
	let settingEnabled: boolean;
	let fetchPack: ReturnType<typeof vi.fn>;
	let service: HarnessRulesService;
	let noted: ReturnType<typeof vi.spyOn>;
	let stop: () => void;

	beforeEach(() => {
		settingEnabled = true;
		fetchPack = vi.fn(async () => {
			throw new Error('no network in tests');
		});
		const read = () => agents() as unknown as HarnessRulesAgentFields[];
		service = new HarnessRulesService({
			dir: sessions.dir,
			isSettingEnabled: () => settingEnabled,
			getAgents: read,
			maestroVersion: '1.2.0',
			readClaudeVersion: async () => null,
			fetch: fetchPack as never,
		});
		noted = vi.spyOn(service, 'noteAgentsChanged');
		stop = watchStoreValue({
			store: sessions.store,
			key: 'sessions',
			read: () => anyClaudeAgentUsesTui(read()),
			onChange: () => service.noteAgentsChanged(),
		});
	});

	afterEach(() => {
		stop();
		service.stop();
	});

	const nextCheckAt = async () => (await service.getStatus()).nextCheckAt;

	it('schedules a check when an agent turns to TUI mode', async () => {
		sessions.store.set('sessions', [apiAgent, tuiAgent]);
		vi.advanceTimersByTime(STORE_WATCH_COALESCE_MS);
		expect(noted).toHaveBeenCalledTimes(1);
		expect(await nextCheckAt()).not.toBeNull();
	});

	it('hears nothing of writes that only add tab rows', async () => {
		for (let row = 0; row < 20; row++) {
			addRow(row);
			vi.advanceTimersByTime(STORE_WATCH_COALESCE_MS);
		}
		expect(noted).not.toHaveBeenCalled();
		expect(await nextCheckAt()).toBeNull();
	});

	it('schedules and fetches nothing with the setting off', async () => {
		settingEnabled = false;
		sessions.store.set('sessions', [apiAgent, tuiAgent]);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await nextCheckAt()).toBeNull();
		expect(fetchPack).not.toHaveBeenCalled();
	});
});
