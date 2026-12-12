import { ipcRenderer } from 'electron';
import type {
	DirectoryDeleteGuardVerdict,
	OmpBranchPrInfo,
	OmpRecentSessionsRequest,
	OmpRecentSessionsResult,
	OmpRecentSessionTranscriptMessage,
	OmpRefreshExternalSessionRequest,
	OmpRefreshExternalSessionResult,
	OmpScratchpadFolderCandidate,
	OmpSessionSyncRequest,
	OmpSessionSyncState,
	OmpSessionTreeResult,
	OmpSlashCommand,
	OmpStackConfig,
	OmpWorkbenchRuntimeEvent,
} from '../../shared/ompWorkbench';
import type { OmpWorkbenchSnapshot } from '../omp-workbench/OmpWorkbenchRuntime';

export function createOmpWorkbenchApi() {
	return {
		getSnapshot: (): Promise<OmpWorkbenchSnapshot> =>
			ipcRenderer.invoke('ompWorkbench:getSnapshot'),
		preloadCommands: (request?: {
			provider?: string;
			cwd?: string;
			force?: boolean;
		}): Promise<OmpSlashCommand[]> => ipcRenderer.invoke('ompWorkbench:preloadCommands', request),
		getConfig: (toolType?: string): Promise<OmpStackConfig | null> =>
			ipcRenderer.invoke('ompWorkbench:getConfig', toolType),
		getBranchPr: (request: { cwd: string; branch: string }): Promise<OmpBranchPrInfo | null> =>
			ipcRenderer.invoke('ompWorkbench:getBranchPr', request),
		listScratchpadFolders: (request?: {
			currentCwd?: string;
		}): Promise<OmpScratchpadFolderCandidate[]> =>
			ipcRenderer.invoke('ompWorkbench:listScratchpadFolders', request),
		listRecentSessions: (request?: OmpRecentSessionsRequest): Promise<OmpRecentSessionsResult> =>
			ipcRenderer.invoke('ompWorkbench:listRecentSessions', request),
		readRecentTranscript: (request: {
			filePath: string;
			limit?: number;
		}): Promise<OmpRecentSessionTranscriptMessage[]> =>
			ipcRenderer.invoke('ompWorkbench:readRecentTranscript', request),
		getSessionSyncState: (request: OmpSessionSyncRequest): Promise<OmpSessionSyncState> =>
			ipcRenderer.invoke('ompWorkbench:getSessionSyncState', request),
		refreshExternalSession: (
			request: OmpRefreshExternalSessionRequest
		): Promise<OmpRefreshExternalSessionResult> =>
			ipcRenderer.invoke('ompWorkbench:refreshExternalSession', request),
		getSessionTree: (request: {
			sessionId: string;
			tabId?: string;
			sessionFilePath?: string;
		}): Promise<OmpSessionTreeResult> => ipcRenderer.invoke('ompWorkbench:getSessionTree', request),
		cancelJob: (sessionId: string, jobId: string): Promise<boolean> =>
			ipcRenderer.invoke('ompWorkbench:cancelJob', sessionId, jobId),
		cancelSubagent: (sessionId: string, subagentId: string): Promise<boolean> =>
			ipcRenderer.invoke('ompWorkbench:cancelSubagent', sessionId, subagentId),
		sendRpc: (request: {
			sessionId: string;
			tabId?: string;
			method: string;
			params?: Record<string, unknown>;
		}): Promise<unknown> => ipcRenderer.invoke('ompWorkbench:sendRpc', request),
		closeWarmSession: (tabId?: string, agentId?: string): Promise<boolean> =>
			ipcRenderer.invoke('ompWorkbench:closeWarmSession', tabId, agentId),
		checkDeletePath: (request: {
			targetPath: string;
			sessionId?: string;
			isWorktreeChild?: boolean;
		}): Promise<DirectoryDeleteGuardVerdict> =>
			ipcRenderer.invoke('ompWorkbench:checkDeletePath', request),
		onEvent: (callback: (event: OmpWorkbenchRuntimeEvent) => void): (() => void) => {
			const listener = (_event: Electron.IpcRendererEvent, payload: OmpWorkbenchRuntimeEvent) => {
				callback(payload);
			};
			ipcRenderer.on('omp-workbench:event', listener);
			return () => {
				ipcRenderer.removeListener('omp-workbench:event', listener);
			};
		},
	};
}

export type OmpWorkbenchApi = ReturnType<typeof createOmpWorkbenchApi>;
