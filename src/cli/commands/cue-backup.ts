/**
 * `maestro-cli cue backup create|list|inspect|diff|restore|delete` - manage
 * Cue configuration zip snapshots using the Electron-free `cue-backup-manager.ts`
 * engine shared with the desktop app's Cue Backup tab.
 */

import * as path from 'node:path';
import { formatSize } from '../../shared/formatters';
import {
	cueBackupStatusKey,
	type CueBackupDiffStatusMap,
	type CueBackupManifest,
	type CueBackupRestoreResult,
	type CueBackupSummary,
} from '../../shared/cue-backup-types';
import {
	createCueBackup,
	deleteCueBackup,
	getCueBackupDiffStatus,
	inspectCueBackup,
	listCueBackups,
	resolveCueBackupIdentifier,
	restoreCueBackupAll,
	restoreCueBackupFile,
} from '../../main/cue/backup/cue-backup-manager';
import { formatTextTable } from '../output/formatter';
import { readSessions } from '../services/storage';
import {
	callCueBridgeOrOffline,
	failUsage,
	resolvePolicyDataDir,
	runCueAction,
} from '../services/cue-policy-cli';

const WS_TIMEOUT_MS = 30_000;

export interface CueBackupCommonOptions {
	dataDir?: string;
	json?: boolean;
}

export interface CueBackupRestoreOptions extends CueBackupCommonOptions {
	file?: string;
	workspace?: string;
	all?: boolean;
}

interface InspectPayload {
	filePath: string;
	fileName: string;
	manifest: CueBackupManifest;
}

interface DiffPayload extends InspectPayload {
	diffStatus: CueBackupDiffStatusMap;
}

interface RestorePayload extends CueBackupRestoreResult {
	mode: 'file' | 'all';
	filePath: string;
	fileName: string;
	workspaceId?: string;
	relativePath?: string;
}

interface DeletePayload {
	deleted: boolean;
	filePath: string;
	fileName: string;
}

function backupsDirFor(options: CueBackupCommonOptions): string {
	const dataDir = resolvePolicyDataDir({
		dataDir: options.dataDir,
		createDataDir: options.dataDir === undefined,
		json: options.json,
	});
	return path.join(dataDir, 'cue-backups');
}

function callBackupBackend<T>(
	action:
		| 'cue_backup_create'
		| 'cue_backup_list'
		| 'cue_backup_inspect'
		| 'cue_backup_diff'
		| 'cue_backup_restore'
		| 'cue_backup_delete',
	wsPayload: Record<string, unknown>,
	offlineFn: (backupsDir: string) => Promise<T> | T,
	options: CueBackupCommonOptions
): Promise<{ data: T; via: 'app' | 'offline' }> {
	return callCueBridgeOrOffline(action, wsPayload, () => offlineFn(backupsDirFor(options)), {
		dataDir: options.dataDir,
		json: options.json,
		timeoutMs: WS_TIMEOUT_MS,
		fallbackError: `Cue backup action "${action}" failed`,
	});
}

/** `maestro-cli cue backup create [--data-dir <path>] [--json]` */
export async function cueBackupCreate(options: CueBackupCommonOptions): Promise<void> {
	await runCueAction(
		options,
		() =>
			callBackupBackend<CueBackupSummary>(
				'cue_backup_create',
				{},
				(backupsDir) => createCueBackup(readSessions(), { backupsDir }),
				options
			),
		{
			json: (summary, via) => ({ ok: true, via, backup: summary }),
			text: (summary) => {
				const totalFiles = summary.manifest.workspaces.reduce((acc, w) => acc + w.files.length, 0);
				console.log(
					`Created backup ${summary.fileName} (${formatSize(summary.size)}, ${summary.manifest.workspaces.length} workspace(s), ${totalFiles} file(s)).`
				);
			},
		}
	);
}

/** `maestro-cli cue backup list [--data-dir <path>] [--json]` */
export async function cueBackupList(options: CueBackupCommonOptions): Promise<void> {
	await runCueAction(
		options,
		() =>
			callBackupBackend<CueBackupSummary[]>(
				'cue_backup_list',
				{},
				(backupsDir) => listCueBackups({ backupsDir }),
				options
			),
		{
			json: (backups, via) => ({ ok: true, via, count: backups.length, backups }),
			text: (backups) => {
				if (backups.length === 0) {
					console.log('No Cue backups found.');
					return;
				}
				const rows = backups.map((b) => {
					const fileCount = b.manifest.workspaces.reduce((acc, w) => acc + w.files.length, 0);
					return [
						b.fileName,
						b.manifest.createdAt,
						formatSize(b.size),
						String(b.manifest.workspaces.length),
						String(fileCount),
					];
				});
				console.log(formatTextTable(['BACKUP', 'CREATED', 'SIZE', 'WORKSPACES', 'FILES'], rows));
			},
		}
	);
}

/** `maestro-cli cue backup inspect <id> [--data-dir <path>] [--json]` */
export async function cueBackupInspect(id: string, options: CueBackupCommonOptions): Promise<void> {
	await runCueAction(
		options,
		() =>
			callBackupBackend<InspectPayload>(
				'cue_backup_inspect',
				{ id },
				(backupsDir) => {
					const filePath = resolveCueBackupIdentifier(id, { backupsDir });
					const manifest = inspectCueBackup(filePath, { backupsDir });
					return { filePath, fileName: path.basename(filePath), manifest };
				},
				options
			),
		{
			json: (data, via) => ({ ok: true, via, ...data }),
			text: (data) => {
				console.log(`Backup: ${data.fileName}`);
				console.log(`Created: ${data.manifest.createdAt} (app ${data.manifest.appVersion})`);
				if (data.manifest.workspaces.length === 0) {
					console.log('Workspaces: 0 (empty backup)');
					return;
				}
				const rows = data.manifest.workspaces.flatMap((ws) =>
					ws.files.map((file) => [ws.id, ws.cwd, file.relativePath, formatSize(file.size)])
				);
				console.log(formatTextTable(['WORKSPACE', 'CWD', 'FILE', 'SIZE'], rows));
			},
		}
	);
}

/** `maestro-cli cue backup diff <id> [--data-dir <path>] [--json]` */
export async function cueBackupDiff(id: string, options: CueBackupCommonOptions): Promise<void> {
	await runCueAction(
		options,
		() =>
			callBackupBackend<DiffPayload>(
				'cue_backup_diff',
				{ id },
				(backupsDir) => {
					const filePath = resolveCueBackupIdentifier(id, { backupsDir });
					const manifest = inspectCueBackup(filePath, { backupsDir });
					const diffStatus = getCueBackupDiffStatus(filePath, { backupsDir });
					return { filePath, fileName: path.basename(filePath), manifest, diffStatus };
				},
				options
			),
		{
			json: (data, via) => ({ ok: true, via, ...data }),
			text: (data) => {
				const rows = data.manifest.workspaces.flatMap((ws) =>
					ws.files.map((file) => [
						ws.id,
						file.relativePath,
						data.diffStatus[cueBackupStatusKey(ws.id, file.relativePath)] ?? 'unknown',
						ws.cwd,
					])
				);
				if (rows.length === 0) {
					console.log(`Backup ${data.fileName} contains no files.`);
					return;
				}
				console.log(formatTextTable(['WORKSPACE', 'FILE', 'STATUS', 'CWD'], rows));
			},
		}
	);
}

/** `maestro-cli cue backup restore <id> [--file <rel>|--all] [--workspace <id>] [--data-dir <path>] [--json]` */
export async function cueBackupRestore(
	id: string,
	options: CueBackupRestoreOptions
): Promise<void> {
	if (options.file && options.all) {
		failUsage('Pass either --file <rel> or --all, not both', options);
	}
	const relativePath = options.file?.trim();
	if (options.file !== undefined && !relativePath) {
		failUsage(
			'--file requires a non-empty relative path (e.g. cue.yaml or prompts/foo.md)',
			options
		);
	}

	await runCueAction(
		options,
		() =>
			callBackupBackend<RestorePayload>(
				'cue_backup_restore',
				{
					id,
					...(relativePath ? { relativePath } : {}),
					...(options.workspace ? { workspaceId: options.workspace.trim() } : {}),
				},
				async (backupsDir) => {
					const filePath = resolveCueBackupIdentifier(id, { backupsDir });
					if (relativePath) {
						const manifest = inspectCueBackup(filePath, { backupsDir });
						let workspaceId = options.workspace?.trim();
						if (!workspaceId) {
							const matching = manifest.workspaces.filter((ws) =>
								ws.files.some((f) => f.relativePath === relativePath)
							);
							if (matching.length === 0) {
								throw new Error(
									`File "${relativePath}" not found in backup ${path.basename(filePath)}`
								);
							}
							if (matching.length > 1) {
								const ids = matching.map((ws) => `${ws.id} (${ws.cwd})`).join(', ');
								throw new Error(
									`File "${relativePath}" exists in multiple workspaces (${ids}); pass --workspace <id>`
								);
							}
							workspaceId = matching[0].id;
						}
						await restoreCueBackupFile(filePath, workspaceId, relativePath, { backupsDir });
						return {
							mode: 'file' as const,
							filePath,
							fileName: path.basename(filePath),
							workspaceId,
							relativePath,
							written: 1,
							skipped: [],
						};
					}
					const restored = await restoreCueBackupAll(filePath, { backupsDir });
					return {
						mode: 'all' as const,
						filePath,
						fileName: path.basename(filePath),
						...restored,
					};
				},
				options
			),
		{
			json: (data, via) => ({ ok: true, via, ...data }),
			text: (data) => {
				if (data.mode === 'file') {
					console.log(
						`Restored ${data.relativePath} (workspace ${data.workspaceId}) from ${data.fileName}.`
					);
					return;
				}
				console.log(
					`Restored ${data.written} file(s) from ${data.fileName}${data.skipped.length > 0 ? ` (${data.skipped.length} skipped)` : ''}.`
				);
				for (const skip of data.skipped) {
					console.log(`  skipped ${skip.workspaceId}/${skip.relativePath}: ${skip.reason}`);
				}
			},
		}
	);
}

/** `maestro-cli cue backup delete <id> [--data-dir <path>] [--json]` */
export async function cueBackupDelete(id: string, options: CueBackupCommonOptions): Promise<void> {
	await runCueAction(
		options,
		() =>
			callBackupBackend<DeletePayload>(
				'cue_backup_delete',
				{ id },
				(backupsDir) => {
					const filePath = resolveCueBackupIdentifier(id, { backupsDir });
					deleteCueBackup(filePath, { backupsDir });
					return { deleted: true, filePath, fileName: path.basename(filePath) };
				},
				options
			),
		{
			json: (data, via) => ({ ok: true, via, ...data }),
			text: (data) => console.log(`Deleted backup ${data.fileName}.`),
		}
	);
}
