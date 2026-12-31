/**
 * Preload API for Auto Run operations
 *
 * Provides the window.maestro.autorun, playbooks, and marketplace namespaces for:
 * - Auto Run document management
 * - Playbook CRUD operations
 * - Marketplace playbook browsing and importing
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { PlaybookStatus } from '../../shared/types';
import { AUTORUN_DELEGATION_CHANNEL } from '../../shared/autoRunDelegation';
import type { AutoRunRestartEntry } from '../../shared/autorunRestartResume';
import type { GoalVerifyResult, GoalVerifyRunRequest } from '../../shared/goalDriven/types';

/**
 * Playbook document configuration
 */
export interface PlaybookDocument {
	filename: string;
	resetOnCompletion: boolean;
}

/**
 * Worktree settings for playbook
 */
export interface WorktreeSettings {
	branchNameTemplate: string;
	createPROnCompletion: boolean;
	prTargetBranch?: string;
}

/**
 * Playbook definition
 */
export interface Playbook {
	name: string;
	documents: PlaybookDocument[];
	loopEnabled: boolean;
	maxLoops?: number | null;
	prompt: string;
	taskSelectionMode?: 'task' | 'document';
	worktreeSettings?: WorktreeSettings;
}

/**
 * Creates the Auto Run API object for preload exposure
 */
export function createAutorunApi() {
	return {
		listDocs: (folderPath: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:listDocs', folderPath, sshRemoteId),

		countTasks: (
			folderPath: string,
			documents: string[],
			sshRemoteId?: string,
			captureContentFor?: string
		): Promise<{
			success: boolean;
			counts?: Record<string, { completed: number; total: number }>;
			unreadable?: string[];
			capturedContent?: string;
			error?: string;
		}> =>
			ipcRenderer.invoke(
				'autorun:countTasks',
				folderPath,
				documents,
				sshRemoteId,
				captureContentFor
			),

		hasDocuments: (folderPath: string): Promise<{ hasDocuments: boolean }> =>
			ipcRenderer.invoke('autorun:hasDocuments', folderPath),

		readDoc: (folderPath: string, filename: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:readDoc', folderPath, filename, sshRemoteId),

		writeDoc: (folderPath: string, filename: string, content: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:writeDoc', folderPath, filename, content, sshRemoteId),

		saveImage: (
			folderPath: string,
			docName: string,
			base64Data: string,
			extension: string,
			sshRemoteId?: string
		): Promise<{ success: boolean; relativePath?: string; error?: string }> =>
			ipcRenderer.invoke(
				'autorun:saveImage',
				folderPath,
				docName,
				base64Data,
				extension,
				sshRemoteId
			),

		deleteImage: (folderPath: string, relativePath: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:deleteImage', folderPath, relativePath, sshRemoteId),

		replaceImage: (
			folderPath: string,
			relativePath: string,
			base64Data: string,
			sshRemoteId?: string
		) =>
			ipcRenderer.invoke('autorun:replaceImage', folderPath, relativePath, base64Data, sshRemoteId),

		listImages: (folderPath: string, docName: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:listImages', folderPath, docName, sshRemoteId),

		deleteFolder: (projectPath: string) => ipcRenderer.invoke('autorun:deleteFolder', projectPath),

		watchFolder: (
			folderPath: string,
			sshRemoteId?: string
		): Promise<{ success: boolean; isRemote?: boolean; message?: string; error?: string }> =>
			ipcRenderer.invoke('autorun:watchFolder', folderPath, sshRemoteId),

		unwatchFolder: (folderPath: string) => ipcRenderer.invoke('autorun:unwatchFolder', folderPath),

		onFileChanged: (
			handler: (data: { folderPath: string; filename: string; eventType: string }) => void
		) => subscribeIpc('autorun:fileChanged', handler),

		createBackup: (folderPath: string, filename: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:createBackup', folderPath, filename, sshRemoteId),

		restoreBackup: (folderPath: string, filename: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:restoreBackup', folderPath, filename, sshRemoteId),

		deleteBackups: (folderPath: string, sshRemoteId?: string) =>
			ipcRenderer.invoke('autorun:deleteBackups', folderPath, sshRemoteId),

		createWorkingCopy: (
			folderPath: string,
			filename: string,
			loopNumber: number,
			sshRemoteId?: string
		): Promise<{ workingCopyPath: string; originalPath: string }> =>
			ipcRenderer.invoke(
				'autorun:createWorkingCopy',
				folderPath,
				filename,
				loopNumber,
				sshRemoteId
			),

		// Watch .maestro/STATUS.json for live playbook progress. Returns the
		// current status (if the file already exists) so the panel can populate
		// immediately; subsequent updates arrive via onStatusChanged.
		watchStatus: (
			projectPath: string,
			subscriberId: string,
			isRemote?: boolean
		): Promise<{
			status: PlaybookStatus | null;
			watching: boolean;
			isRemote?: boolean;
			message?: string;
		}> => ipcRenderer.invoke('autorun:watchStatus', projectPath, subscriberId, isRemote),

		unwatchStatus: (projectPath: string, subscriberId: string): Promise<Record<string, never>> =>
			ipcRenderer.invoke('autorun:unwatchStatus', projectPath, subscriberId),

		// Auto Runs saved across an update restart (src/main/autorun-restart-resume.ts).
		// Save merges by agent; take reads and deletes in one step.
		saveRestartResume: (entries: AutoRunRestartEntry[]): Promise<number> =>
			ipcRenderer.invoke('autorun:saveRestartResume', entries),

		takeRestartResume: (): Promise<AutoRunRestartEntry[]> =>
			ipcRenderer.invoke('autorun:takeRestartResume'),
		commitRestartResume: (attemptId: string, activeRunIds?: string[]): Promise<string[]> =>
			ipcRenderer.invoke('autorun:commitRestartResume', attemptId, activeRunIds),
		discardRestartResume: (attemptId: string): Promise<void> =>
			ipcRenderer.invoke('autorun:discardRestartResume', attemptId),

		// Runs a goal run's verify command as the agent would, on the agent's own
		// host. Resolves with null when `cancelVerifyCommand` stopped it.
		runVerifyCommand: (request: GoalVerifyRunRequest): Promise<GoalVerifyResult | null> =>
			ipcRenderer.invoke('autorun:runVerifyCommand', request),

		cancelVerifyCommand: (id: string): Promise<boolean> =>
			ipcRenderer.invoke('autorun:cancelVerifyCommand', id),

		onStatusChanged: (
			handler: (data: { projectPath: string; status: PlaybookStatus | null }) => void
		) => subscribeIpc('autorun:statusChanged', handler),

		/**
		 * Lifecycle of work an Auto Run task handed to another agent with
		 * `maestro-cli dispatch`. Broadcast to every client; the one whose run loop
		 * owns the event's `autoRunId` acts on it. The payload is untrusted over
		 * the bridge, so callers narrow it with `parseAutoRunDelegationEvent`.
		 */
		onDelegation: (handler: (event: unknown) => void) =>
			subscribeIpc(AUTORUN_DELEGATION_CHANNEL, handler),
	};
}

/**
 * Creates the Playbooks API object for preload exposure
 */
export function createPlaybooksApi() {
	return {
		list: (sessionId: string) => ipcRenderer.invoke('playbooks:list', sessionId),

		create: (sessionId: string, playbook: Playbook) =>
			ipcRenderer.invoke('playbooks:create', sessionId, playbook),

		update: (
			sessionId: string,
			playbookId: string,
			updates: Partial<Playbook & { updatedAt: number }>
		) => ipcRenderer.invoke('playbooks:update', sessionId, playbookId, updates),

		delete: (sessionId: string, playbookId: string) =>
			ipcRenderer.invoke('playbooks:delete', sessionId, playbookId),

		deleteAll: (sessionId: string) => ipcRenderer.invoke('playbooks:deleteAll', sessionId),

		export: (sessionId: string, playbookId: string, autoRunFolderPath: string) =>
			ipcRenderer.invoke('playbooks:export', sessionId, playbookId, autoRunFolderPath),

		import: (sessionId: string, autoRunFolderPath: string) =>
			ipcRenderer.invoke('playbooks:import', sessionId, autoRunFolderPath),
	};
}

/**
 * Creates the Marketplace API object for preload exposure
 */
export function createMarketplaceApi() {
	return {
		getManifest: () => ipcRenderer.invoke('marketplace:getManifest'),

		refreshManifest: () => ipcRenderer.invoke('marketplace:refreshManifest'),

		getDocument: (playbookPath: string, filename: string) =>
			ipcRenderer.invoke('marketplace:getDocument', playbookPath, filename),

		getReadme: (playbookPath: string) => ipcRenderer.invoke('marketplace:getReadme', playbookPath),

		importPlaybook: (
			playbookId: string,
			targetFolderName: string,
			autoRunFolderPath: string,
			sessionId: string,
			sshRemoteId?: string
		) =>
			ipcRenderer.invoke(
				'marketplace:importPlaybook',
				playbookId,
				targetFolderName,
				autoRunFolderPath,
				sessionId,
				sshRemoteId
			),

		onManifestChanged: (handler: () => void) =>
			subscribeIpc('marketplace:manifestChanged', () => handler()),
	};
}

export type AutorunApi = ReturnType<typeof createAutorunApi>;
export type PlaybooksApi = ReturnType<typeof createPlaybooksApi>;
export type MarketplaceApi = ReturnType<typeof createMarketplaceApi>;
