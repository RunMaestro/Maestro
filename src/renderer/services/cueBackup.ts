/**
 * Cue backup IPC service.
 *
 * Wraps window.maestro.cueBackup.* with consistent error handling. Read
 * methods return safe defaults on failure; write methods rethrow so the UI
 * can surface failures via toast.
 */

import type {
	CueBackupDiffStatusMap,
	CueBackupManifest,
	CueBackupRestoreResult,
	CueBackupSummary,
} from '../../shared/cue-backup-types';
import { createIpcMethod } from './ipcWrapper';

function backupRead<T>(name: string, call: () => Promise<T>, defaultValue: T): Promise<T> {
	return createIpcMethod({ call, errorContext: `CueBackup ${name}`, defaultValue });
}

function backupWrite<T>(name: string, call: () => Promise<T>): Promise<T> {
	return createIpcMethod({ call, errorContext: `CueBackup ${name}`, rethrow: true });
}

export const cueBackupService = {
	create: (): Promise<CueBackupSummary> =>
		backupWrite('create', () => window.maestro.cueBackup.create()),
	list: (): Promise<CueBackupSummary[]> =>
		backupRead('list', () => window.maestro.cueBackup.list(), [] as CueBackupSummary[]),
	inspect: (filePath: string): Promise<CueBackupManifest | null> =>
		backupRead(
			'inspect',
			() => window.maestro.cueBackup.inspect(filePath),
			null as CueBackupManifest | null
		),
	readFile: (filePath: string, workspaceId: string, relativePath: string): Promise<string | null> =>
		backupRead(
			'readFile',
			() => window.maestro.cueBackup.readFile(filePath, workspaceId, relativePath),
			null
		),
	readLive: (cwd: string, relativePath: string): Promise<string | null> =>
		backupRead('readLive', () => window.maestro.cueBackup.readLive(cwd, relativePath), null),
	restoreFile: (filePath: string, workspaceId: string, relativePath: string): Promise<void> =>
		backupWrite('restoreFile', () =>
			window.maestro.cueBackup.restoreFile(filePath, workspaceId, relativePath)
		),
	restoreAll: (filePath: string): Promise<CueBackupRestoreResult> =>
		backupWrite('restoreAll', () => window.maestro.cueBackup.restoreAll(filePath)),
	getDiffStatus: (filePath: string): Promise<CueBackupDiffStatusMap> =>
		backupRead(
			'getDiffStatus',
			() => window.maestro.cueBackup.getDiffStatus(filePath),
			{} as CueBackupDiffStatusMap
		),
	delete: (filePath: string): Promise<void> =>
		backupWrite('delete', () => window.maestro.cueBackup.delete(filePath)),
};
