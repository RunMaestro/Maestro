/**
 * Durable store for Auto Runs saved across an update restart. Runs against a
 * real temp directory so the read/write/delete cycle is the one that ships.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

import { ipcMain } from 'electron';
import {
	AUTO_RUN_RESTART_RESUME_FILE,
	AUTO_RUN_RESTART_STAGING_FILE,
	createAutoRunRestartResumeStore,
	registerAutoRunRestartResumeHandlers,
} from '../../main/autorun-restart-resume';

const entry = (sessionId: string, documentIndex = 0) => ({
	sessionId,
	folderPath: '/project/playbooks',
	config: { documents: [{ filename: 'tasks', resetOnCompletion: false }] },
	resumeFrom: { documentIndex, loopIteration: 0 },
	savedAt: 1_000,
});

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-autorun-restart-'));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('createAutoRunRestartResumeStore', () => {
	it('takes nothing when nothing was saved', async () => {
		expect(await createAutoRunRestartResumeStore(dir).take()).toEqual([]);
	});

	it('hands saved runs back once, then forgets them', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		expect(await store.save([entry('a'), entry('b')])).toBe(2);

		expect((await store.take()).map((e) => e.sessionId)).toEqual(['a', 'b']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
		expect(await store.take()).toEqual([]);
	});

	it('replaces an agent saved again and keeps the rest', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([entry('a', 0), entry('b', 0)]);
		await store.save([entry('a', 3)]);

		const taken = await store.take();
		expect(taken.find((e) => e.sessionId === 'a')?.resumeFrom.documentIndex).toBe(3);
		expect(taken.map((e) => e.sessionId).sort()).toEqual(['a', 'b']);
	});

	it('never saves an entry it would refuse to read back', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		const saved = await store.save([entry('a'), { ...entry('b'), folderPath: 7 } as never]);
		expect(saved).toBe(1);
		expect((await store.take()).map((e) => e.sessionId)).toEqual(['a']);
	});

	it('treats an unreadable file as empty and removes it', async () => {
		fs.writeFileSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE), '{ torn');
		const store = createAutoRunRestartResumeStore(dir);
		expect(await store.take()).toEqual([]);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
	});

	it('drops uncommitted entries on startup while keeping quit and old-format entries', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([
			{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false },
			{ ...entry('b'), reason: 'quit' as const },
			entry('c'),
		]);

		const taken = await store.take();
		expect(taken.map((e) => e.sessionId).sort()).toEqual(['b', 'c']);
	});

	it('commits only active runs for an attempt and drops finished runs', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([
			{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false },
			{ ...entry('b'), attemptId: 'att-1', runId: 'run-b', committed: false },
		]);

		await store.commitAttempt('att-1', ['run-a']);
		const taken = await store.take();
		expect(taken.map((e) => e.sessionId)).toEqual(['a']);
		expect(taken[0].committed).toBe(true);
	});

	it('discards only the canceled attempt and leaves a later attempt intact', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);
		await store.save([{ ...entry('b'), attemptId: 'att-2', runId: 'run-b', committed: false }]);

		await store.discardAttempt('att-1');
		await store.commitAttempt('att-2', ['run-b']);
		const taken = await store.take();
		expect(taken.map((e) => e.sessionId)).toEqual(['b']);
	});

	it('keeps uncommitted entries out of the resume file until commit so older builds never read them', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);

		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_STAGING_FILE))).toBe(true);

		await store.commitAttempt('att-1', ['run-a']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(true);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_STAGING_FILE))).toBe(false);

		const taken = await store.take();
		expect(taken.map((e) => e.sessionId)).toEqual(['a']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
	});
});

describe('registerAutoRunRestartResumeHandlers', () => {
	it('registers the save, take, commit, and discard channels', () => {
		registerAutoRunRestartResumeHandlers(dir);
		const channels = vi.mocked(ipcMain.handle).mock.calls.map(([channel]) => channel);
		expect(channels).toEqual([
			'autorun:saveRestartResume',
			'autorun:takeRestartResume',
			'autorun:commitRestartResume',
			'autorun:discardRestartResume',
		]);
	});
});
