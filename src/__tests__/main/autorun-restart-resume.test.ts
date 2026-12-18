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
	vi.clearAllMocks();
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
		// Simulate next launch with a fresh store instance.
		const taken = await createAutoRunRestartResumeStore(dir).take();
		expect(taken.map((e) => e.sessionId)).toEqual(['a']);
		expect(taken[0].committed).toBe(true);
	});

	it('preserves entries committed by this process when delayed startup take() runs before hand-off', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);
		await store.commitAttempt('att-1', ['run-a']);

		// Delayed startup take() in the same process must NOT consume this process's committed entry.
		expect(await store.take()).toEqual([]);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(true);

		// A fresh process on the next launch still receives it.
		const nextLaunch = await createAutoRunRestartResumeStore(dir).take();
		expect(nextLaunch.map((e) => e.sessionId)).toEqual(['a']);
	});

	it('keeps a committed attempt protected in this process when discarding it fails', async () => {
		let failResumeRemove = false;
		const store = createAutoRunRestartResumeStore(dir, {
			remove: async (targetPath) => {
				if (failResumeRemove && targetPath.endsWith(AUTO_RUN_RESTART_RESUME_FILE)) {
					throw new Error('EIO removing resume file');
				}
				await fs.promises.rm(targetPath, { force: true });
			},
		});
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);
		await store.commitAttempt('att-1', ['run-a']);

		failResumeRemove = true;
		await expect(store.discardAttempt('att-1')).rejects.toThrow('EIO removing resume file');
		failResumeRemove = false;

		// The checkpoint is still on disk. A later take() in this same process (a
		// reload after a renderer crash) must not resume it as a prior launch's run.
		expect(await store.take()).toEqual([]);
	});

	it('discards only the canceled attempt and leaves a later attempt intact', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);
		await store.save([{ ...entry('b'), attemptId: 'att-2', runId: 'run-b', committed: false }]);

		await store.discardAttempt('att-1');
		// Trying to commit the discarded attempt must promote nothing (fails if discard is a no-op).
		expect(await store.commitAttempt('att-1', ['run-a'])).toEqual([]);
		expect(await store.commitAttempt('att-2', ['run-b'])).toEqual(['run-b']);
		const taken = await createAutoRunRestartResumeStore(dir).take();
		expect(taken.map((e) => e.sessionId)).toEqual(['b']);
	});

	it('take() does not delete a live attempt staging file and does not fail on staging errors', async () => {
		const store = createAutoRunRestartResumeStore(dir, {
			remove: async (targetPath) => {
				if (targetPath.endsWith(AUTO_RUN_RESTART_STAGING_FILE)) {
					throw new Error('EACCES on staging');
				}
				await fs.promises.rm(targetPath, { force: true });
			},
		});
		await store.save([
			{ ...entry('committed-run'), reason: 'quit' as const },
			{ ...entry('live-run'), attemptId: 'att-live', runId: 'run-live', committed: false },
		]);

		// Delayed startup take() returns the committed entry without touching live staging.
		const taken = await store.take();
		expect(taken.map((e) => e.sessionId)).toEqual(['committed-run']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_STAGING_FILE))).toBe(true);
	});

	it('commitAttempt() leaves no resumable checkpoint when staging cleanup fails', async () => {
		const store = createAutoRunRestartResumeStore(dir, {
			remove: async (targetPath) => {
				if (targetPath.endsWith(AUTO_RUN_RESTART_STAGING_FILE)) {
					throw new Error('EACCES removing staging');
				}
				await fs.promises.rm(targetPath, { force: true });
			},
		});
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);

		await expect(store.commitAttempt('att-1', ['run-a'])).rejects.toThrow(
			'EACCES removing staging'
		);
		// Resume file was never published, so a later startup cannot take the failed attempt.
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
		expect(await store.take()).toEqual([]);
	});

	it('clears leftover staging from a prior process once when handlers register at startup', async () => {
		const stagingPath = path.join(dir, AUTO_RUN_RESTART_STAGING_FILE);
		fs.writeFileSync(
			stagingPath,
			JSON.stringify([{ ...entry('stale'), attemptId: 'old', runId: 'run-old', committed: false }])
		);
		expect(fs.existsSync(stagingPath)).toBe(true);

		registerAutoRunRestartResumeHandlers(dir);
		await vi.waitFor(() => expect(fs.existsSync(stagingPath)).toBe(false), { interval: 5 });
	});

	it('keeps uncommitted entries out of the resume file until commit so older builds never read them', async () => {
		const store = createAutoRunRestartResumeStore(dir);
		await store.save([{ ...entry('a'), attemptId: 'att-1', runId: 'run-a', committed: false }]);

		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_STAGING_FILE))).toBe(true);

		await store.commitAttempt('att-1', ['run-a']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(true);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_STAGING_FILE))).toBe(false);

		const taken = await createAutoRunRestartResumeStore(dir).take();
		expect(taken.map((e) => e.sessionId)).toEqual(['a']);
		expect(fs.existsSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE))).toBe(false);
	});

	it('refuses committed saves and commits while an install is pending and preserves the pending attempt checkpoint', async () => {
		let installPending = false;
		const store = createAutoRunRestartResumeStore(dir, {
			isInstallPending: () => installPending,
		});

		await store.save([{ ...entry('a', 1), attemptId: 'att-A', runId: 'run-a', committed: true }]);
		installPending = true;

		// Immediate Restart Now path: committed save is refused before overwriting att-A.
		await expect(
			store.save([{ ...entry('a', 5), attemptId: 'att-B', runId: 'run-b', committed: true }])
		).rejects.toThrow('An update installation is already in progress.');

		// Deferred path: staged save cannot touch resumeFilePath, and commitAttempt is refused.
		await store.save([{ ...entry('a', 6), attemptId: 'att-C', runId: 'run-c', committed: false }]);
		await expect(store.commitAttempt('att-C', ['run-c'])).rejects.toThrow(
			'An update installation is already in progress.'
		);
		await store.discardAttempt('att-C');

		// att-A's checkpoint is still intact in the resume file.
		const onDisk = JSON.parse(
			fs.readFileSync(path.join(dir, AUTO_RUN_RESTART_RESUME_FILE), 'utf8')
		) as Array<{ sessionId: string; attemptId?: string; resumeFrom: { documentIndex: number } }>;
		expect(onDisk).toHaveLength(1);
		expect(onDisk[0]).toMatchObject({
			sessionId: 'a',
			attemptId: 'att-A',
			resumeFrom: { documentIndex: 1 },
		});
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
