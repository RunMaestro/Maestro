/**
 * The session cache across an append, on real files: the byte counts and file
 * stamps are what decide whether the cached copy is kept.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const state = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({ app: { getPath: () => state.userData } }));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	return { ...actual, watch: vi.fn() };
});

vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		readFile: vi.fn(actual.readFile),
		appendFile: vi.fn(actual.appendFile),
	};
});

import { HistoryManager } from '../../main/history-manager';
import { serializeHistoryEntryLine } from '../../shared/history';
import type { HistoryEntry } from '../../shared/types';

const SESSION = 'session-1';
const PROJECT = '/test/project';

function entry(id: string, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
	return {
		id,
		type: 'USER',
		timestamp: 1_700_000_000_000,
		summary: `Summary ${id}`,
		projectPath: PROJECT,
		sessionId: SESSION,
		...overrides,
	};
}

describe('HistoryManager session cache across appends', () => {
	let manager: HistoryManager;
	let sessionFile: string;

	const readsOfSessionFile = () =>
		vi.mocked(fsp.readFile).mock.calls.filter(([target]) => target === sessionFile).length;
	const ids = (entries: HistoryEntry[]) => entries.map((e) => e.id);
	const coldRead = () => new HistoryManager().getEntries(SESSION);

	beforeEach(async () => {
		state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-history-cache-'));
		const historyDir = path.join(state.userData, 'history');
		fs.mkdirSync(historyDir);
		sessionFile = path.join(historyDir, `${SESSION}.jsonl`);
		manager = new HistoryManager();
		// The first append of a run always reads the file for its rotation check.
		// Take it here so the tests count only the reads they cause.
		await manager.addEntry(SESSION, PROJECT, entry('e1'));
		await manager.getEntries(SESSION);
		vi.mocked(fsp.readFile).mockClear();
	});

	afterEach(() => {
		fs.rmSync(state.userData, { recursive: true, force: true });
	});

	it('serves the appended entry without reading the file again', async () => {
		// Multi-byte text (bytes, not characters), a legacy consult that a read
		// re-types, and a missing projectPath that the write fills in.
		await manager.addEntry(SESSION, PROJECT, entry('e2', { summary: 'café \u{1F3B5}' }));
		await manager.addEntry(
			SESSION,
			PROJECT,
			entry('e3', { type: 'AUTO', sourceAgentName: 'Peer', projectPath: '' })
		);

		const warm = await manager.getEntries(SESSION);
		expect(readsOfSessionFile()).toBe(0);
		expect(ids(warm)).toEqual(['e3', 'e2', 'e1']);
		expect(warm).toEqual(await coldRead());
	});

	it('does not change an array it already handed out', async () => {
		const held = await manager.getEntries(SESSION);
		await manager.addEntry(SESSION, PROJECT, entry('e2'));
		expect(ids(held)).toEqual(['e1']);
	});

	it('matches projects on the entry just appended', async () => {
		await manager.addEntry(SESSION, '/moved', entry('e2', { projectPath: '/moved' }));

		expect(ids(await manager.getEntriesByProjectPath('/moved'))).toEqual(['e2', 'e1']);
		expect(await manager.getEntriesByProjectPath(PROJECT)).toEqual([]);
		expect(readsOfSessionFile()).toBe(0);
	});

	it('keeps the cached copy when the directory watcher reports our own append', async () => {
		let onChange: (event: string, filename: string) => void = () => {};
		vi.mocked(fs.watch).mockImplementation(((_dir: string, listener: typeof onChange) => {
			onChange = listener;
			return { on: vi.fn(), close: vi.fn() };
		}) as unknown as typeof fs.watch);
		const notified = vi.fn();
		manager.startWatching(notified);

		await manager.addEntry(SESSION, PROJECT, entry('e2'));
		onChange('change', `${SESSION}.jsonl`);

		expect(notified).toHaveBeenCalledWith(SESSION);
		expect(ids(await manager.getEntries(SESSION))).toEqual(['e2', 'e1']);
		expect(readsOfSessionFile()).toBe(0);
	});

	it.each(['before', 'after'] as const)(
		'reads the file again when another process appends just %s our write',
		async (when) => {
			const { appendFile } = await vi.importActual<typeof import('fs/promises')>('fs/promises');
			vi.mocked(fsp.appendFile).mockImplementationOnce(async (...args) => {
				const outside = () => fs.appendFileSync(sessionFile, serializeHistoryEntryLine(entry('x')));
				if (when === 'before') outside();
				await appendFile(...args);
				if (when === 'after') outside();
			});

			await manager.addEntry(SESSION, PROJECT, entry('e2'));

			expect(ids(await manager.getEntries(SESSION))).toEqual(
				when === 'before' ? ['e2', 'x', 'e1'] : ['x', 'e2', 'e1']
			);
			expect(readsOfSessionFile()).toBe(1);
		}
	);

	it('reads the file again when it changed before the append began', async () => {
		fs.appendFileSync(sessionFile, serializeHistoryEntryLine(entry('x')));
		await manager.addEntry(SESSION, PROJECT, entry('e2'));

		expect(ids(await manager.getEntries(SESSION))).toEqual(['e2', 'x', 'e1']);
		expect(readsOfSessionFile()).toBe(1);
	});

	it('agrees with the disk when the append lands on a torn last line', async () => {
		fs.appendFileSync(sessionFile, '{"id":"torn"');
		await manager.getEntries(SESSION);
		await manager.addEntry(SESSION, PROJECT, entry('e2'));

		expect(await manager.getEntries(SESSION)).toEqual(await coldRead());
	});

	it('drops the cached copy on rotation, update and delete', async () => {
		await manager.updateEntry(SESSION, 'e1', { summary: 'edited' });
		expect((await manager.getEntries(SESSION))[0].summary).toBe('edited');

		await manager.addEntry(SESSION, PROJECT, entry('e2'));
		await manager.deleteEntry(SESSION, 'e1');
		expect(ids(await manager.getEntries(SESSION))).toEqual(['e2']);

		// A fresh manager checks the cap on its first append, with a warm cache.
		const rotating = new HistoryManager();
		await rotating.getEntries(SESSION);
		await rotating.addEntry(SESSION, PROJECT, entry('e3'), 1);
		expect(ids(await rotating.getEntries(SESSION))).toEqual(['e3']);
	});
});
