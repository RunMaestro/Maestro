/**
 * Durable home for Auto Runs saved across an update restart.
 *
 * The renderer that owns a run writes its resume point here right before the
 * app quits to install an update; the next launch takes the entries once and
 * starts the runs again. The format and the rules about what is resumable live
 * in `src/shared/autorunRestartResume.ts`; this module only stores the list.
 *
 * "Take" reads and deletes in one step. An entry that survived its own resume
 * would start the same run again on every later launch.
 */

import { ipcMain } from 'electron';
import fs from 'fs/promises';
import path from 'path';
import { atomicWriteJson, createKeyedWriteQueue } from './utils/atomic-json-store';
import { logger } from './utils/logger';
import {
	isRestartEntryCommitted,
	mergeRestartEntries,
	parseRestartEntries,
	type AutoRunRestartEntry,
} from '../shared/autorunRestartResume';

const LOG_CONTEXT = '[AutoRunRestartResume]';
export const AUTO_RUN_RESTART_RESUME_FILE = 'autorun-restart-resume.json';
/**
 * Separate staging file for uncommitted deferred-restart entries so an older
 * build reading {@link AUTO_RUN_RESTART_RESUME_FILE} can never resume an
 * uncommitted checkpoint.
 */
export const AUTO_RUN_RESTART_STAGING_FILE = 'autorun-restart-staging.json';
const QUEUE_KEY = 'entries';

export interface AutoRunRestartResumeStore {
	save(entries: AutoRunRestartEntry[]): Promise<number>;
	take(): Promise<AutoRunRestartEntry[]>;
	commitAttempt(attemptId: string, activeRunIds?: string[]): Promise<void>;
	discardAttempt(attemptId: string): Promise<void>;
}

export function createAutoRunRestartResumeStore(userDataDir: string): AutoRunRestartResumeStore {
	const resumeFilePath = path.join(userDataDir, AUTO_RUN_RESTART_RESUME_FILE);
	const stagingFilePath = path.join(userDataDir, AUTO_RUN_RESTART_STAGING_FILE);
	const queue = createKeyedWriteQueue();

	async function read(targetPath: string): Promise<AutoRunRestartEntry[]> {
		let text: string;
		try {
			text = await fs.readFile(targetPath, 'utf-8');
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw err;
		}
		try {
			return parseRestartEntries(JSON.parse(text));
		} catch {
			// A torn or hand-edited file holds nothing we can safely run.
			logger.warn('Discarding unreadable Auto Run restart file', LOG_CONTEXT);
			return [];
		}
	}

	async function remove(targetPath: string): Promise<void> {
		await fs.rm(targetPath, { force: true });
	}

	async function writeOrRemove(targetPath: string, entries: AutoRunRestartEntry[]): Promise<void> {
		if (entries.length === 0) {
			await remove(targetPath);
		} else {
			await atomicWriteJson(targetPath, entries);
		}
	}

	return {
		save: (incoming) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const valid = parseRestartEntries(incoming);
				const committedIncoming = valid.filter(isRestartEntryCommitted);
				const stagedIncoming = valid.filter((entry) => !isRestartEntryCommitted(entry));
				if (committedIncoming.length > 0) {
					const merged = mergeRestartEntries(await read(resumeFilePath), committedIncoming);
					await atomicWriteJson(resumeFilePath, merged);
				}
				if (stagedIncoming.length > 0) {
					const merged = mergeRestartEntries(await read(stagingFilePath), stagedIncoming);
					await atomicWriteJson(stagingFilePath, merged);
				}
				logger.info(`Saved ${valid.length} Auto Run(s) to resume after restart`, LOG_CONTEXT, {
					sessionIds: valid.map((e) => e.sessionId),
				});
				return valid.length;
			}),
		take: () =>
			queue.enqueue(QUEUE_KEY, async () => {
				const entries = await read(resumeFilePath);
				const staged = await read(stagingFilePath);
				await remove(resumeFilePath);
				await remove(stagingFilePath);
				const committed = entries.filter(isRestartEntryCommitted);
				const dropped = entries.length - committed.length + staged.length;
				if (dropped > 0) {
					logger.info(
						`Dropped ${dropped} uncommitted Auto Run restart entry(s) on startup`,
						LOG_CONTEXT
					);
				}
				return committed;
			}),
		commitAttempt: (attemptId, activeRunIds) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const staged = await read(stagingFilePath);
				const existingResume = await read(resumeFilePath);
				const activeSet = activeRunIds ? new Set(activeRunIds) : null;
				const remainingStaged: AutoRunRestartEntry[] = [];
				const promoted: AutoRunRestartEntry[] = [];
				for (const entry of staged) {
					if (entry.attemptId !== attemptId) {
						remainingStaged.push(entry);
						continue;
					}
					if (activeSet && (!entry.runId || !activeSet.has(entry.runId))) {
						continue;
					}
					promoted.push({ ...entry, committed: true });
				}
				const nextResume =
					promoted.length > 0 ? mergeRestartEntries(existingResume, promoted) : existingResume;
				await writeOrRemove(resumeFilePath, nextResume);
				await writeOrRemove(stagingFilePath, remainingStaged);
			}),
		discardAttempt: (attemptId) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const existingResume = await read(resumeFilePath);
				const nextResume = existingResume.filter((entry) => entry.attemptId !== attemptId);
				if (nextResume.length !== existingResume.length) {
					await writeOrRemove(resumeFilePath, nextResume);
				}
				const existingStaged = await read(stagingFilePath);
				const nextStaged = existingStaged.filter((entry) => entry.attemptId !== attemptId);
				if (nextStaged.length !== existingStaged.length) {
					await writeOrRemove(stagingFilePath, nextStaged);
				}
			}),
	};
}

export function registerAutoRunRestartResumeHandlers(userDataDir: string): void {
	const store = createAutoRunRestartResumeStore(userDataDir);
	ipcMain.handle('autorun:saveRestartResume', (_event, entries: AutoRunRestartEntry[]) =>
		store.save(entries)
	);
	ipcMain.handle('autorun:takeRestartResume', () => store.take());
	ipcMain.handle(
		'autorun:commitRestartResume',
		(_event, attemptId: string, activeRunIds?: string[]) =>
			store.commitAttempt(attemptId, activeRunIds)
	);
	ipcMain.handle('autorun:discardRestartResume', (_event, attemptId: string) =>
		store.discardAttempt(attemptId)
	);
}
