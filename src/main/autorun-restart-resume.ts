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
const QUEUE_KEY = 'entries';

export interface AutoRunRestartResumeStore {
	save(entries: AutoRunRestartEntry[]): Promise<number>;
	take(): Promise<AutoRunRestartEntry[]>;
	commitAttempt(attemptId: string, activeRunIds?: string[]): Promise<void>;
	discardAttempt(attemptId: string): Promise<void>;
}

export function createAutoRunRestartResumeStore(userDataDir: string): AutoRunRestartResumeStore {
	const filePath = path.join(userDataDir, AUTO_RUN_RESTART_RESUME_FILE);
	const queue = createKeyedWriteQueue();

	async function read(): Promise<AutoRunRestartEntry[]> {
		let text: string;
		try {
			text = await fs.readFile(filePath, 'utf-8');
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

	async function remove(): Promise<void> {
		await fs.rm(filePath, { force: true });
	}

	return {
		save: (incoming) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const valid = parseRestartEntries(incoming);
				const merged = mergeRestartEntries(await read(), valid);
				await atomicWriteJson(filePath, merged);
				logger.info(`Saved ${valid.length} Auto Run(s) to resume after restart`, LOG_CONTEXT, {
					sessionIds: valid.map((e) => e.sessionId),
				});
				return valid.length;
			}),
		take: () =>
			queue.enqueue(QUEUE_KEY, async () => {
				const entries = await read();
				await remove();
				const committed = entries.filter(isRestartEntryCommitted);
				const dropped = entries.length - committed.length;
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
				const existing = await read();
				const activeSet = activeRunIds ? new Set(activeRunIds) : null;
				const next: AutoRunRestartEntry[] = [];
				for (const entry of existing) {
					if (entry.attemptId !== attemptId) {
						next.push(entry);
						continue;
					}
					if (activeSet && (!entry.runId || !activeSet.has(entry.runId))) {
						continue;
					}
					next.push({ ...entry, committed: true });
				}
				if (next.length === 0) {
					await remove();
				} else {
					await atomicWriteJson(filePath, next);
				}
			}),
		discardAttempt: (attemptId) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const existing = await read();
				const next = existing.filter((entry) => entry.attemptId !== attemptId);
				if (next.length === 0) {
					await remove();
				} else if (next.length !== existing.length) {
					await atomicWriteJson(filePath, next);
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
