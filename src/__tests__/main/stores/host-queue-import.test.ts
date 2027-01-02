import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importHostQueue } from '../../../main/stores/host-queue-import';
import type { StoredSession } from '../../../main/stores/types';
import { WAITING_TURNS_FILENAME } from '../../../shared/maestro-lib/runtime/waiting-turns-store';

describe('messages a headless host left waiting', () => {
	let dir: string;
	let sessions: StoredSession[];
	let log: ReturnType<typeof vi.fn>;

	const file = () => path.join(dir, WAITING_TURNS_FILENAME);
	const item = (id: string, extra: Record<string, unknown> = {}) => ({
		id,
		tabId: 't1',
		text: `text ${id}`,
		queuedAt: 5,
		turnSettings: { model: 'opus' },
		settingsProvider: 'claude-code',
		...extra,
	});
	const leave = (rows: unknown[], agentId = 'a1') =>
		fs.writeFileSync(file(), JSON.stringify({ version: 1, agents: { [agentId]: rows } }));
	const run = () =>
		importHostQueue({
			userDataDir: dir,
			readSessions: () => sessions,
			writeSessions: (next) => {
				// The records must be on disk before the file goes.
				expect(fs.existsSync(file())).toBe(true);
				sessions = next;
			},
			customCommands: [{ command: '/ship', prompt: 'Ship it', description: 'Ships' }],
			log,
		});
	const queue = () => sessions[0].executionQueue as Array<Record<string, unknown>>;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-host-queue-'));
		log = vi.fn();
		sessions = [
			{
				id: 'a1',
				toolType: 'claude-code',
				executionQueue: [{ id: 'mine' }],
				aiTabs: [
					{
						id: 't1',
						logs: [{ id: 'e1', timestamp: 1, source: 'user', text: 'ran', queuedItemId: 'ran' }],
					},
				],
			} as unknown as StoredSession,
		];
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('go behind what the agent already has queued, and the file goes', () => {
		leave([
			{ item: item('m1', { originHost: 'laptop', automated: true }) },
			{ item: item('m2', { text: '/ship now' }) },
		]);
		run();
		expect(queue().map((entry) => entry.id)).toEqual(['mine', 'm1', 'm2']);
		expect(queue()[1]).toMatchObject({
			type: 'message',
			text: 'text m1',
			timestamp: 5,
			originHost: 'laptop',
			automated: true,
			turnSettings: { model: 'opus' },
		});
		expect(queue()[2]).toMatchObject({ type: 'command', command: '/ship', commandArgs: 'now' });
		expect(queue()[2]).not.toHaveProperty('automated');
		expect(fs.existsSync(file())).toBe(false);
	});

	it('keep the model source they were to run on', () => {
		const runOn = { type: 'source', endpointId: 'local', model: 'qwen3:latest' };
		leave([{ item: item('m1', { turnSettings: { model: 'opus', runOn } }) }]);
		run();
		expect(queue()[1]).toMatchObject({ turnSettings: { model: 'opus', runOn } });
	});

	it('are never sent twice: one that ran, one already here, and one that may have been sent', () => {
		leave([
			{ item: item('ran') },
			{ item: item('mine') },
			{ item: item('unsure'), starting: true },
			{ item: item('ran', { resend: true }) },
		]);
		run();
		expect(queue()).toHaveLength(3);
		expect(queue()[1]).toMatchObject({ id: 'unsure', paused: true });
		// A failed turn the host was to retry: it runs again as the entry the tab already shows.
		expect(queue()[2]).toMatchObject({ id: 'ran', entryId: 'e1' });
	});

	it('say what had no tab left, and drop the settings of another provider', () => {
		leave([
			{ item: item('lost', { tabId: 'closed' }) },
			{ item: item('m1', { settingsProvider: 'codex' }) },
		]);
		run();
		expect(queue()).toHaveLength(2);
		expect(queue()[1]).not.toHaveProperty('turnSettings');
		expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('1 had no agent or tab'));
	});

	it('stay in their file when the records could not be written', () => {
		leave([{ item: item('m1') }]);
		importHostQueue({
			userDataDir: dir,
			readSessions: () => sessions,
			writeSessions: () => {
				throw new Error('disk full');
			},
			customCommands: [],
			log,
		});
		expect(fs.existsSync(file())).toBe(true);
		expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('disk full'));
	});
});
