import { bindInvoke, subscribeIpc } from './ipc-helpers';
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

const invoke = bindInvoke('ompWorkbench');

export function createOmpWorkbenchApi() {
	return {
		getSnapshot: invoke<[], OmpWorkbenchSnapshot>('getSnapshot'),
		preloadCommands: invoke<
			[request?: { provider?: string; cwd?: string; force?: boolean }],
			OmpSlashCommand[]
		>('preloadCommands'),
		getConfig: invoke<[toolType?: string], OmpStackConfig | null>('getConfig'),
		getBranchPr: invoke<[request: { cwd: string; branch: string }], OmpBranchPrInfo | null>(
			'getBranchPr'
		),
		listScratchpadFolders: invoke<
			[request?: { currentCwd?: string }],
			OmpScratchpadFolderCandidate[]
		>('listScratchpadFolders'),
		listRecentSessions: invoke<[request?: OmpRecentSessionsRequest], OmpRecentSessionsResult>(
			'listRecentSessions'
		),
		readRecentTranscript: invoke<
			[request: { filePath: string; limit?: number }],
			OmpRecentSessionTranscriptMessage[]
		>('readRecentTranscript'),
		getSessionSyncState: invoke<[request: OmpSessionSyncRequest], OmpSessionSyncState>(
			'getSessionSyncState'
		),
		refreshExternalSession: invoke<
			[request: OmpRefreshExternalSessionRequest],
			OmpRefreshExternalSessionResult
		>('refreshExternalSession'),
		getSessionTree: invoke<
			[request: { sessionId: string; tabId?: string; sessionFilePath?: string }],
			OmpSessionTreeResult
		>('getSessionTree'),
		cancelJob: invoke<[sessionId: string, jobId: string], boolean>('cancelJob'),
		cancelSubagent: invoke<[sessionId: string, subagentId: string], boolean>('cancelSubagent'),
		sendRpc: invoke<
			[
				request: {
					sessionId: string;
					tabId?: string;
					method: string;
					params?: Record<string, unknown>;
				},
			],
			unknown
		>('sendRpc'),
		closeWarmSession: invoke<[tabId?: string, agentId?: string], boolean>('closeWarmSession'),
		checkDeletePath: invoke<
			[request: { targetPath: string; sessionId?: string; isWorktreeChild?: boolean }],
			DirectoryDeleteGuardVerdict
		>('checkDeletePath'),
		onEvent: (callback: (event: OmpWorkbenchRuntimeEvent) => void): (() => void) =>
			subscribeIpc('omp-workbench:event', callback),
	};
}

export type OmpWorkbenchApi = ReturnType<typeof createOmpWorkbenchApi>;
