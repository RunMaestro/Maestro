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
import { INSTALL_PENDING_ERROR, isUpdateInstallPending } from './auto-updater';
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
	/**
	 * Promote matching staged entries for `attemptId` into the resume file.
	 * Returns the `runId`s actually promoted so callers can verify every saved
	 * run made it to disk before handing off the restart.
	 */
	commitAttempt(attemptId: string, activeRunIds?: string[]): Promise<string[]>;
	discardAttempt(attemptId: string): Promise<void>;
	/**
	 * Remove any leftover staging file from a previous process. Called once at
	 * main-process startup before any renderer can save a live attempt.
	 */
	clearStaleStaging(): Promise<void>;
}

export interface AutoRunRestartResumeStoreFsOps {
	writeJson?: (filePath: string, data: unknown) => Promise<void>;
	remove?: (filePath: string) => Promise<void>;
	isInstallPending?: () => boolean;
}

let activeStore: AutoRunRestartResumeStore | null = null;

/**
 * Best-effort discard of a specific attempt's checkpoints from main (used when
 * a late asynchronous installer error arrives after `updates:install` returned).
 */
export async function discardAutoRunRestartAttempt(attemptId: string): Promise<void> {
	if (!activeStore) return;
	await activeStore.discardAttempt(attemptId);
}

export function createAutoRunRestartResumeStore(
	userDataDir: string,
	fsOps?: AutoRunRestartResumeStoreFsOps
): AutoRunRestartResumeStore {
	const resumeFilePath = path.join(userDataDir, AUTO_RUN_RESTART_RESUME_FILE);
	const stagingFilePath = path.join(userDataDir, AUTO_RUN_RESTART_STAGING_FILE);
	const queue = createKeyedWriteQueue();
	/** Attempt IDs committed by THIS process; startup `take()` must leave them on disk. */
	const committedByThisProcess = new Set<string>();
	const writeJson = fsOps?.writeJson ?? atomicWriteJson;
	const removeFile = fsOps?.remove ?? ((targetPath: string) => fs.rm(targetPath, { force: true }));
	const isInstallPending = fsOps?.isInstallPending ?? isUpdateInstallPending;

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
		await removeFile(targetPath);
	}

	async function writeOrRemove(targetPath: string, entries: AutoRunRestartEntry[]): Promise<void> {
		if (entries.length === 0) {
			await remove(targetPath);
		} else {
			await writeJson(targetPath, entries);
		}
	}

	return {
		save: (incoming) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const valid = parseRestartEntries(incoming);
				const committedIncoming = valid.filter(isRestartEntryCommitted);
				const stagedIncoming = valid.filter((entry) => !isRestartEntryCommitted(entry));
				if (committedIncoming.length > 0 && isInstallPending()) {
					throw new Error(INSTALL_PENDING_ERROR);
				}
				if (committedIncoming.length > 0) {
					const merged = mergeRestartEntries(await read(resumeFilePath), committedIncoming);
					await writeJson(resumeFilePath, merged);
					for (const entry of committedIncoming) {
						if (entry.attemptId) committedByThisProcess.add(entry.attemptId);
					}
				}
				if (stagedIncoming.length > 0) {
					const merged = mergeRestartEntries(await read(stagingFilePath), stagedIncoming);
					await writeJson(stagingFilePath, merged);
				}
				logger.info(`Saved ${valid.length} Auto Run(s) to resume after restart`, LOG_CONTEXT, {
					sessionIds: valid.map((e) => e.sessionId),
				});
				return valid.length;
			}),
		take: () =>
			queue.enqueue(QUEUE_KEY, async () => {
				// Never touch staging here: startup recovery runs 5 s after sessions
				// load, so a live restart attempt may already have staged entries, and
				// a staging removal failure must never discard committed checkpoints.
				// Also preserve entries committed by THIS process so delayed startup
				// recovery cannot consume an in-flight restart's checkpoints.
				const entries = await read(resumeFilePath);
				const ownEntries: AutoRunRestartEntry[] = [];
				const priorEntries: AutoRunRestartEntry[] = [];
				for (const entry of entries) {
					if (entry.attemptId && committedByThisProcess.has(entry.attemptId)) {
						ownEntries.push(entry);
					} else {
						priorEntries.push(entry);
					}
				}
				await writeOrRemove(resumeFilePath, ownEntries);
				const committed = priorEntries.filter(isRestartEntryCommitted);
				const dropped = priorEntries.length - committed.length;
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
				if (isInstallPending()) {
					throw new Error(INSTALL_PENDING_ERROR);
				}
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
				// Rewrite or remove staging FIRST so a staging I/O failure never leaves
				// a published checkpoint in the resume file. Publishing the resume file
				// is the last fallible step (atomic rename).
				if (staged.length > 0) {
					await writeOrRemove(stagingFilePath, remainingStaged);
				}
				if (promoted.length > 0) {
					const nextResume = mergeRestartEntries(existingResume, promoted);
					await writeOrRemove(resumeFilePath, nextResume);
					committedByThisProcess.add(attemptId);
				}
				return promoted.map((entry) => entry.runId).filter((id): id is string => Boolean(id));
			}),
		discardAttempt: (attemptId) =>
			queue.enqueue(QUEUE_KEY, async () => {
				const existingResume = await read(resumeFilePath);
				const nextResume = existingResume.filter((entry) => entry.attemptId !== attemptId);
				if (nextResume.length !== existingResume.length) {
					await writeOrRemove(resumeFilePath, nextResume);
				}
				// Only now is the attempt gone from the resume file. Dropping the marker
				// before a write that then failed would let a later take() in this
				// process (a reload after a renderer crash) hand the checkpoint back
				// as if a previous launch had left it.
				committedByThisProcess.delete(attemptId);
				const existingStaged = await read(stagingFilePath);
				const nextStaged = existingStaged.filter((entry) => entry.attemptId !== attemptId);
				if (nextStaged.length !== existingStaged.length) {
					await writeOrRemove(stagingFilePath, nextStaged);
				}
			}),
		clearStaleStaging: () =>
			queue.enqueue(QUEUE_KEY, async () => {
				try {
					await remove(stagingFilePath);
				} catch (err) {
					logger.warn('Could not clear stale Auto Run restart staging file', LOG_CONTEXT, {
						error: String(err),
					});
				}
			}),
	};
}

export function registerAutoRunRestartResumeHandlers(userDataDir: string): void {
	const store = createAutoRunRestartResumeStore(userDataDir);
	activeStore = store;
	// Clear any staging file left behind by a previous process before any
	// renderer can save a new attempt (serialized on the store's keyed queue).
	void store.clearStaleStaging();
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
