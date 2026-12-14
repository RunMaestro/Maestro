/**
 * Cue Backup IPC Handlers
 *
 * Thin transport layer over `cue-backup-manager` - every handler is a
 * one-line delegation. Reads and writes to the user-data `cue-backups/`
 * directory. Used by the Cue modal's Backup tab.
 */

import * as path from 'path';
import { app, ipcMain } from 'electron';
import type Store from 'electron-store';
import { withIpcErrorLogging, createHandlerOpts } from '../../utils/ipcHandler';
import type { SessionsData } from '../../stores/types';
import type {
	CueBackupDiffStatusMap,
	CueBackupManifest,
	CueBackupRestoreResult,
	CueBackupSummary,
} from '../../../shared/cue-backup-types';

const LOG_CONTEXT = '[CueBackup]';

const handlerOpts = createHandlerOpts(LOG_CONTEXT);

type CueBackupManagerModule = typeof import('../../cue/backup/cue-backup-manager');
let cueBackupManagerPromise: Promise<CueBackupManagerModule> | null = null;
function loadCueBackupManager(): Promise<CueBackupManagerModule> {
	if (!cueBackupManagerPromise) {
		cueBackupManagerPromise = import('../../cue/backup/cue-backup-manager').catch((err) => {
			cueBackupManagerPromise = null;
			throw err;
		});
	}
	return cueBackupManagerPromise;
}

export interface CueBackupHandlerDependencies {
	sessionsStore: Store<SessionsData>;
	/** Optional override for backup zip directory; defaults to `<userData>/cue-backups`. */
	backupsDir?: string;
}

export function registerCueBackupHandlers(deps: CueBackupHandlerDependencies): void {
	const { sessionsStore } = deps;
	const backupOpts = () => ({
		backupsDir: deps.backupsDir ?? path.join(app.getPath('userData'), 'cue-backups'),
	});

	ipcMain.handle(
		'cueBackup:create',
		withIpcErrorLogging(handlerOpts('create'), async (): Promise<CueBackupSummary> => {
			const { createCueBackup } = await loadCueBackupManager();
			const sessions = sessionsStore.get('sessions', []);
			return createCueBackup(sessions, {
				...backupOpts(),
				appVersion: app.getVersion(),
			});
		})
	);

	ipcMain.handle(
		'cueBackup:list',
		withIpcErrorLogging(handlerOpts('list'), async (): Promise<CueBackupSummary[]> => {
			const { listCueBackups } = await loadCueBackupManager();
			return listCueBackups(backupOpts());
		})
	);

	ipcMain.handle(
		'cueBackup:inspect',
		withIpcErrorLogging(
			handlerOpts('inspect'),
			async (args: { filePath: string }): Promise<CueBackupManifest> => {
				const { inspectCueBackup } = await loadCueBackupManager();
				return inspectCueBackup(args.filePath, backupOpts());
			}
		)
	);

	ipcMain.handle(
		'cueBackup:readFile',
		withIpcErrorLogging(
			handlerOpts('readFile'),
			async (args: {
				filePath: string;
				workspaceId: string;
				relativePath: string;
			}): Promise<string | null> => {
				const { readCueBackupFile } = await loadCueBackupManager();
				return readCueBackupFile(args.filePath, args.workspaceId, args.relativePath, backupOpts());
			}
		)
	);

	ipcMain.handle(
		'cueBackup:readLive',
		withIpcErrorLogging(
			handlerOpts('readLive'),
			async (args: { cwd: string; relativePath: string }): Promise<string | null> => {
				const { readLiveCueFile } = await loadCueBackupManager();
				return readLiveCueFile(args.cwd, args.relativePath);
			}
		)
	);

	ipcMain.handle(
		'cueBackup:restoreFile',
		withIpcErrorLogging(
			handlerOpts('restoreFile'),
			async (args: {
				filePath: string;
				workspaceId: string;
				relativePath: string;
			}): Promise<void> => {
				const { restoreCueBackupFile } = await loadCueBackupManager();
				await restoreCueBackupFile(
					args.filePath,
					args.workspaceId,
					args.relativePath,
					backupOpts()
				);
			}
		)
	);

	ipcMain.handle(
		'cueBackup:restoreAll',
		withIpcErrorLogging(
			handlerOpts('restoreAll'),
			async (args: { filePath: string }): Promise<CueBackupRestoreResult> => {
				const { restoreCueBackupAll } = await loadCueBackupManager();
				return restoreCueBackupAll(args.filePath, backupOpts());
			}
		)
	);

	ipcMain.handle(
		'cueBackup:getDiffStatus',
		withIpcErrorLogging(
			handlerOpts('getDiffStatus'),
			async (args: { filePath: string }): Promise<CueBackupDiffStatusMap> => {
				const { getCueBackupDiffStatus } = await loadCueBackupManager();
				return getCueBackupDiffStatus(args.filePath, backupOpts());
			}
		)
	);

	ipcMain.handle(
		'cueBackup:delete',
		withIpcErrorLogging(
			handlerOpts('delete'),
			async (args: { filePath: string }): Promise<void> => {
				const { deleteCueBackup } = await loadCueBackupManager();
				deleteCueBackup(args.filePath, backupOpts());
			}
		)
	);
}
