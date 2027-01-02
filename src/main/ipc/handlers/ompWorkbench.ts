import { execFile } from 'child_process';
import { BrowserWindow, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Store from 'electron-store';
import type { MaestroSettings, SessionsData } from '../../stores/types';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
} from '../../../shared/encoreFeatureDefaults';
import {
	checkWorkingDirectoryDeleteSafety,
	OMP_WORKBENCH_SETTINGS_KEY,
	resolveOmpWorkbenchSettings,
	type DirectoryDeleteGuardVerdict,
	type OmpBranchPrInfo,
	type OmpRecentSessionsRequest,
	type OmpRecentSessionsResult,
	type OmpRecentSessionTranscriptMessage,
	type OmpRefreshExternalSessionRequest,
	type OmpRefreshExternalSessionResult,
	type OmpScratchpadFolderCandidate,
	type OmpSessionSyncRequest,
	type OmpSessionSyncState,
	type OmpSessionTreeResult,
	type OmpSlashCommand,
	type OmpStackConfig,
} from '../../../shared/ompWorkbench';
import {
	getSessionDiskSyncState,
	readOmpLikeSessionTranscript,
	resolveOmpSessionJsonlPath,
	scanRecentExternalSessions,
} from '../../omp-workbench/recentSessionsScanner';
import {
	ompWorkbenchRuntime,
	type OmpWorkbenchSnapshot,
} from '../../omp-workbench/OmpWorkbenchRuntime';
import {
	listScratchpadFolderCandidates,
	normalizeRpcTreeResponse,
	readHarnessDiskCommands,
	readHarnessStackConfig,
	readOmpSessionTreeFromJsonl,
} from '../../omp-workbench/ompConfigReader';
import { ompRpcSessionManager } from '../../process-manager/spawners/OmpRpcSessionManager';
import { setLargeTranscriptStreamingPredicate } from '../../storage/omp-session-storage';
import { setUniversalWorkbenchObserver } from '../../process-manager/handlers/StdoutHandler';
import { warmAcpSessionManager } from '../../process-manager/spawners/WarmAcpSessionManager';
import { buildAntigravityAcpArgs } from '../../../shared/maestro-lib/providers/native-control';
import { logger } from '../../utils/logger';
import { foldPathCase } from '../../utils/real-path-containment';
import { resolveAgentAccountDir } from '../../agents/provider-account-dirs';
import { readOwnedAgentSessionMessages } from './agentSessions';
import { createSafeSend } from '../../utils/safe-send';
import { canonicalJson } from '../../../shared/canonicalJson';
import { mergeExternalTailLogs } from '../../../shared/externalTranscriptMerge';
import type { NativeSessionBinding } from '../../../shared/maestro-lib/agents/providerSwap';
import {
	stripSynopsisTurns,
	transcriptMessagesToLogEntries,
	type TranscriptMessage,
} from '../../../shared/transcriptMessages';
import type { SessionTranscriptPatch } from '../../../shared/sessionTranscript';
import { isTranscriptParked } from '../../../shared/parkedTranscript';

const LOG_CONTEXT = '[IPC:OmpWorkbench]';

const ALLOWED_LIVE_RPC_METHODS = new Set([
	'compact',
	'get_state',
	'get_session_stats',
	'set_model',
	'set_mode',
	'set_config_option',
	'set_thinking_level',
	'set_fast_mode',
	'set_slow_mode',
	'set_todos',
	'follow_up',
	'abort',
	'abort_bash',
	'get_tree',
	'navigate_tree',
	'fork',
	'get_subagents',
	'get_subagent_messages',
	'cancel_subagent',
]);

export interface OmpWorkbenchHandlerDependencies {
	settingsStore: Store<MaestroSettings>;
	sessionsStore: Store<SessionsData>;
	getAgentDetector?: () => {
		getAgent: (agentId: string) => Promise<{ path?: string; available?: boolean } | null>;
	} | null;
}

/**
 * Evaluate full host-side delete safety for a working directory (protected roots,
 * shared by other Maestro agents, or containing nested git repositories).
 * Shared by both `ompWorkbench:checkDeletePath` and `shell:trashItem`.
 */
export function evaluateHostDeletePathSafety(
	settingsStore: Store<MaestroSettings>,
	sessionsStore: Store<SessionsData> | undefined,
	request: {
		targetPath: string;
		sessionId?: string;
		isWorktreeChild?: boolean;
		/**
		 * When true (used by `shell:trashItem`), infer shared/worktree status from
		 * persisted sessions when the caller did not supply `sessionId` or
		 * `isWorktreeChild`, without blocking unrelated non-session folders/files.
		 */
		inferFromSessions?: boolean;
	}
): DirectoryDeleteGuardVerdict {
	const enabled = isEncoreFeatureEnabled(settingsStore, 'ompWorkbench');
	const wbSettings = resolveOmpWorkbenchSettings(settingsStore.get(OMP_WORKBENCH_SETTINGS_KEY));
	// Core host filesystem protections (roots, OS dirs, ~, ~/Projects, shared
	// agent directories, nested git repos) are ALWAYS enforced regardless of
	// whether the experimental Native Workbench plugin is enabled. Only the
	// stricter "only allow deleting worktree children" rule remains gated by
	// `ompWorkbench && deletePathGuards`.
	const enforceWorktreeOnly = enabled && wbSettings.deletePathGuards;
	const absTarget = path.resolve(request.targetPath);
	const normTarget = foldPathCase(absTarget.replace(/\\/g, '/'));
	const sessions = (sessionsStore?.get('sessions', []) ?? []) as Array<{
		id?: string;
		cwd?: string;
		projectRoot?: string;
		worktreeParentPath?: string;
	}>;
	const matchingSessions = sessions.filter((s) => {
		if (!s) return false;
		const otherCwd = foldPathCase((s.cwd ?? s.projectRoot ?? '').replace(/\\/g, '/'));
		if (!otherCwd) return false;
		return otherCwd === normTarget || otherCwd.startsWith(`${normTarget}/`);
	});
	const sharedByOtherSessions = request.sessionId
		? matchingSessions.some((s) => s.id !== request.sessionId)
		: request.inferFromSessions
			? matchingSessions.length > 1
			: matchingSessions.length > 0;
	let isWorktreeChild = request.isWorktreeChild;
	if (isWorktreeChild === undefined && request.inferFromSessions && matchingSessions.length === 1) {
		isWorktreeChild = Boolean(matchingSessions[0].worktreeParentPath);
	}
	const containsNestedRepos = directoryContainsNestedRepos(absTarget);
	return checkWorkingDirectoryDeleteSafety({
		targetPath: absTarget,
		homeDir: os.homedir(),
		isWorktreeChild: enforceWorktreeOnly ? isWorktreeChild : undefined,
		sharedByOtherSessions,
		containsNestedRepos,
	});
}

function extractBareOmpId(rawId: string): string {
	const base = path.basename(rawId).replace(/\.jsonl$/i, '');
	const idx = base.lastIndexOf('_');
	return idx >= 0 ? base.slice(idx + 1) : base;
}

/** Check whether `dirPath` directly contains at least one child subfolder with a `.git` entry. */
function directoryContainsNestedRepos(dirPath: string): boolean {
	try {
		const entries = fs.readdirSync(dirPath, { withFileTypes: true });
		let checked = 0;
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (entry.name.startsWith('.')) continue;
			checked += 1;
			if (checked > 120) break;
			if (fs.existsSync(path.join(dirPath, entry.name, '.git'))) {
				return true;
			}
		}
	} catch {
		return false;
	}
	return false;
}

const PR_CACHE_TTL_MS = 60_000;
const PR_CACHE_MAX_ENTRIES = 128;
const prCache = new Map<string, { value: OmpBranchPrInfo | null; expiresAt: number }>();
const prInflight = new Map<string, Promise<OmpBranchPrInfo | null>>();

function getPrCacheEntry(cacheKey: string, now: number): OmpBranchPrInfo | null | undefined {
	const cached = prCache.get(cacheKey);
	if (!cached) return undefined;
	if (cached.expiresAt <= now) {
		prCache.delete(cacheKey);
		return undefined;
	}
	// Refresh LRU recency
	prCache.delete(cacheKey);
	prCache.set(cacheKey, cached);
	return cached.value;
}

function setPrCacheEntry(cacheKey: string, value: OmpBranchPrInfo | null): void {
	prCache.delete(cacheKey);
	prCache.set(cacheKey, { value, expiresAt: Date.now() + PR_CACHE_TTL_MS });
	while (prCache.size > PR_CACHE_MAX_ENTRIES) {
		const oldestKey = prCache.keys().next().value;
		if (oldestKey === undefined) break;
		prCache.delete(oldestKey);
	}
}

function lookupBranchPr(cwd: string, branch: string): Promise<OmpBranchPrInfo | null> {
	const cacheKey = `${cwd}::${branch}`;
	const cached = getPrCacheEntry(cacheKey, Date.now());
	if (cached !== undefined) {
		return Promise.resolve(cached);
	}
	const pending = prInflight.get(cacheKey);
	if (pending) return pending;

	const promise = new Promise<OmpBranchPrInfo | null>((resolve) => {
		execFile(
			'gh',
			['pr', 'view', branch, '--json', 'number,url,state,isDraft'],
			{ cwd, timeout: 4_000, windowsHide: true, maxBuffer: 64 * 1024 },
			(error, stdout) => {
				if (error || !stdout) {
					setPrCacheEntry(cacheKey, null);
					resolve(null);
					return;
				}
				try {
					const parsed = JSON.parse(stdout) as {
						number?: unknown;
						url?: unknown;
						state?: unknown;
						isDraft?: unknown;
					};
					if (typeof parsed.number === 'number' && typeof parsed.url === 'string') {
						const info: OmpBranchPrInfo = {
							number: parsed.number,
							url: parsed.url,
							state: typeof parsed.state === 'string' ? parsed.state : 'OPEN',
							isDraft: parsed.isDraft === true,
						};
						setPrCacheEntry(cacheKey, info);
						resolve(info);
						return;
					}
				} catch {
					// Ignore malformed gh output
				}
				setPrCacheEntry(cacheKey, null);
				resolve(null);
			}
		);
	}).finally(() => {
		prInflight.delete(cacheKey);
	});

	prInflight.set(cacheKey, promise);
	return promise;
}

export function registerOmpWorkbenchHandlers(deps: OmpWorkbenchHandlerDependencies): void {
	const { settingsStore, sessionsStore, getAgentDetector } = deps;
	const safeSend = createSafeSend(() => BrowserWindow.getAllWindows());
	const isWorkbenchEnabled = (): boolean => isEncoreFeatureEnabled(settingsStore, 'ompWorkbench');

	// Wire Electron-side callbacks into Electron-free worker-shared modules.
	setLargeTranscriptStreamingPredicate(
		() =>
			isWorkbenchEnabled() &&
			resolveOmpWorkbenchSettings(settingsStore.get(OMP_WORKBENCH_SETTINGS_KEY))
				.largeTranscriptStreaming
	);
	setUniversalWorkbenchObserver({
		isEnabled: isWorkbenchEnabled,
		isWarmAcpSession: (sessionId, tabId) =>
			warmAcpSessionManager.getLeaseBySessionOrTab(sessionId, tabId)?.feedsWorkbench === true,
		emit: (event) => {
			if (!isWorkbenchEnabled()) return;
			ompWorkbenchRuntime.emit(event);
		},
	});
	// Clear accumulated workbench runtime state when the feature is toggled off.
	settingsStore.onDidChange?.('encoreFeatures', () => {
		if (!isWorkbenchEnabled()) {
			ompWorkbenchRuntime.clearAll();
		}
	});

	const resolveProviderCommand = async (provider: string): Promise<string | null> => {
		try {
			const detector = getAgentDetector?.();
			const agent = await detector?.getAgent(provider);
			if (agent?.available && agent.path) return agent.path;
			if (agent?.path) return agent.path;
		} catch {
			// Fall back to default binary name below
		}
		if (provider === 'omp') return 'omp';
		if (provider === 'pi') return 'pi';
		if (provider === 'antigravity') return 'agy';
		if (provider === 'qwen3-coder') return 'qwen';
		if (provider === 'factory-droid') return 'droid';
		return null;
	};

	const triggerBackgroundCommandPreload = async (
		provider = 'omp',
		cwd?: string,
		force = false
	): Promise<OmpSlashCommand[]> => {
		if (provider === 'claude-code') {
			const diskCommands = readHarnessDiskCommands('claude-code');
			if (diskCommands.length > 0) {
				ompWorkbenchRuntime.setGlobalCommands(diskCommands, 'claude-code');
			}
			return diskCommands;
		}
		const command = await resolveProviderCommand(provider);
		if (!command) return [];
		if (provider === 'omp' || provider === 'pi') {
			return ompRpcSessionManager.preloadCommands({ command, provider, cwd, force });
		}
		if (provider === 'antigravity') {
			return warmAcpSessionManager.preloadCommands({
				provider: 'antigravity',
				command,
				args: buildAntigravityAcpArgs('full'),
				cwd,
				force,
			});
		}
		if (provider === 'qwen3-coder') {
			return warmAcpSessionManager.preloadCommands({
				provider,
				command,
				args: ['--acp'],
				cwd,
				force,
			});
		}
		if (provider === 'factory-droid') {
			return warmAcpSessionManager.preloadCommands({
				provider,
				command,
				args: ['exec', '--output-format', 'acp'],
				cwd,
				force,
			});
		}
		return [];
	};

	ipcMain.handle('ompWorkbench:getSnapshot', async (): Promise<OmpWorkbenchSnapshot> => {
		if (!isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
			return { sessions: [], globalCommands: [], commandsByProvider: {} };
		}
		if (ompWorkbenchRuntime.getGlobalCommands('omp').length === 0) {
			void triggerBackgroundCommandPreload('omp');
		}
		if (ompWorkbenchRuntime.getGlobalCommands('antigravity').length === 0) {
			void triggerBackgroundCommandPreload('antigravity');
		}
		return ompWorkbenchRuntime.getSnapshot();
	});

	ipcMain.handle(
		'ompWorkbench:preloadCommands',
		async (
			_event,
			request?: { provider?: string; cwd?: string; force?: boolean }
		): Promise<OmpSlashCommand[]> => {
			if (!isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
				return [];
			}
			return triggerBackgroundCommandPreload(
				request?.provider ?? 'omp',
				request?.cwd,
				request?.force === true
			);
		}
	);

	ipcMain.handle(
		'ompWorkbench:cancelJob',
		async (_event, sessionId: string, jobId: string): Promise<boolean> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			if (!sessionId || !jobId) return false;
			return ompWorkbenchRuntime.cancelJob(sessionId, jobId);
		}
	);

	ipcMain.handle(
		'ompWorkbench:cancelSubagent',
		async (_event, sessionId: string, subagentId: string): Promise<boolean> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			if (!sessionId || !subagentId) return false;
			return ompWorkbenchRuntime.cancelSubagent(sessionId, subagentId);
		}
	);

	ipcMain.handle(
		'ompWorkbench:getConfig',
		async (_event, toolType?: string): Promise<OmpStackConfig | null> => {
			if (!isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
				return null;
			}
			return readHarnessStackConfig(toolType ?? 'omp');
		}
	);

	ipcMain.handle(
		'ompWorkbench:getBranchPr',
		async (_event, request: { cwd: string; branch: string }): Promise<OmpBranchPrInfo | null> => {
			if (!isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
				return null;
			}
			if (!request?.cwd || !request?.branch) return null;
			const normalizedBranch = request.branch.trim();
			if (
				!normalizedBranch ||
				normalizedBranch === 'main' ||
				normalizedBranch === 'master' ||
				normalizedBranch === 'HEAD'
			) {
				return null;
			}
			return lookupBranchPr(request.cwd, normalizedBranch);
		}
	);

	ipcMain.handle(
		'ompWorkbench:listScratchpadFolders',
		async (_event, request?: { currentCwd?: string }): Promise<OmpScratchpadFolderCandidate[]> => {
			if (!isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
				return [];
			}
			const sessions = (sessionsStore.get('sessions', []) ?? []) as Array<{
				cwd?: string;
				projectRoot?: string;
			}>;
			const recentPaths = sessions
				.map((s) => s?.cwd ?? s?.projectRoot)
				.filter((p): p is string => typeof p === 'string' && p.length > 0);
			return listScratchpadFolderCandidates({
				currentCwd: request?.currentCwd,
				recentPaths,
			});
		}
	);

	ipcMain.handle(
		'ompWorkbench:getSessionTree',
		async (
			_event,
			request: {
				sessionId: string;
				tabId?: string;
				sessionFilePath?: string;
			}
		): Promise<OmpSessionTreeResult> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			const lease = ompRpcSessionManager.getLeaseBySessionOrTab(request.sessionId, request.tabId);
			if (lease && !lease.closed) {
				try {
					const raw = await lease.connection.request('get_tree');
					return normalizeRpcTreeResponse(raw);
				} catch {
					// Fall back to JSONL tree below
				}
			}
			const filePathOrId = request.sessionFilePath ?? lease?.providerSessionId;
			if (filePathOrId) {
				const resolvedPath = filePathOrId.toLowerCase().endsWith('.jsonl')
					? filePathOrId
					: await resolveOmpSessionJsonlPath(filePathOrId);
				if (resolvedPath) {
					return readOmpSessionTreeFromJsonl(resolvedPath);
				}
			}
			return { source: 'jsonl', leafId: null, roots: [] };
		}
	);

	ipcMain.handle(
		'ompWorkbench:sendRpc',
		async (
			_event,
			request: {
				sessionId: string;
				tabId?: string;
				method: string;
				params?: Record<string, unknown>;
			}
		): Promise<unknown> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			if (
				!request ||
				typeof request.method !== 'string' ||
				!ALLOWED_LIVE_RPC_METHODS.has(request.method)
			) {
				throw new Error(`Unsupported OMP Workbench RPC method: ${String(request?.method)}`);
			}
			const acpLease = warmAcpSessionManager.getLeaseBySessionOrTab(
				request.sessionId,
				request.tabId
			);
			if (acpLease && !acpLease.closed) {
				return warmAcpSessionManager.sendCommand(
					request.sessionId,
					request.tabId,
					request.method,
					request.params
				);
			}
			return ompRpcSessionManager.sendRpcCommand(
				request.sessionId,
				request.tabId,
				request.method,
				request.params
			);
		}
	);

	ipcMain.handle(
		'ompWorkbench:closeWarmSession',
		async (_event, tabId?: string, agentId?: string): Promise<boolean> => {
			if (tabId) {
				await Promise.all([
					ompRpcSessionManager.closeTab(tabId),
					warmAcpSessionManager.closeTab(tabId),
				]);
				return true;
			}
			if (agentId) {
				await Promise.all([
					ompRpcSessionManager.closeAgent(agentId),
					warmAcpSessionManager.closeAgent(agentId),
				]);
				return true;
			}
			await Promise.all([
				ompRpcSessionManager.closeAll(),
				warmAcpSessionManager.closeWorkbenchSessions(),
			]);
			return true;
		}
	);

	ipcMain.handle(
		'ompWorkbench:checkDeletePath',
		async (
			_event,
			request: {
				targetPath: string;
				sessionId?: string;
				isWorktreeChild?: boolean;
			}
		): Promise<DirectoryDeleteGuardVerdict> =>
			evaluateHostDeletePathSafety(settingsStore, sessionsStore, request)
	);

	ipcMain.handle(
		'ompWorkbench:listRecentSessions',
		async (_event, request?: OmpRecentSessionsRequest): Promise<OmpRecentSessionsResult> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			return scanRecentExternalSessions({
				sinceHours: request?.sinceHours,
				providers: request?.providers,
				limit: request?.limit,
			});
		}
	);

	ipcMain.handle(
		'ompWorkbench:readRecentTranscript',
		async (
			_event,
			request: { filePath: string; limit?: number }
		): Promise<OmpRecentSessionTranscriptMessage[]> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			return readOmpLikeSessionTranscript(request.filePath, request.limit);
		}
	);

	ipcMain.handle(
		'ompWorkbench:getSessionSyncState',
		async (_event, request: OmpSessionSyncRequest): Promise<OmpSessionSyncState> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			if (!request?.provider || !request?.sessionId) {
				return { found: false, fingerprint: null, modifiedAt: 0, sizeBytes: 0 };
			}
			let configDir: string | undefined;
			if (request.ownerAgentId) {
				const storedSessions = (sessionsStore.get('sessions', []) ?? []) as Array<
					Record<string, unknown>
				>;
				const owner = storedSessions.find((s) => s?.id === request.ownerAgentId);
				const sshConfig = owner?.sessionSshRemoteConfig as { enabled?: boolean } | undefined;
				const isSshEnabled =
					sshConfig !== undefined ? Boolean(sshConfig.enabled) : Boolean(owner?.sshRemoteId);
				if (isSshEnabled) {
					return { found: false, fingerprint: null, modifiedAt: 0, sizeBytes: 0 };
				}
				configDir = resolveAgentAccountDir(request.ownerAgentId, { sessions: storedSessions });
			}
			return getSessionDiskSyncState({ ...request, configDir });
		}
	);

	// Host-authoritative external session refresh: reads verified provider history
	// directly on the host, reconciles safely without truncating history, persists
	// directly into sessionsStore (bypassing browser keepHostTabLogs drop), and
	// broadcasts a transcript snapshot to every desktop window and web/mobile client.
	ipcMain.handle(
		'ompWorkbench:refreshExternalSession',
		async (
			_event,
			request: OmpRefreshExternalSessionRequest
		): Promise<OmpRefreshExternalSessionResult> => {
			requireEncoreFeature(settingsStore, 'ompWorkbench', 'OmpWorkbenchDisabled');
			if (!request?.sessionId || !request?.tabId) {
				return { ok: false, changed: false, ambiguous: false, messageCount: 0, reason: 'invalid' };
			}
			type PersistedLog = {
				id: string;
				timestamp: number;
				source: string;
				text: string;
				images?: string[];
				metadata?: Record<string, unknown>;
			};
			type PersistedTab = {
				id: string;
				agentSessionId?: string | null;
				nativeSessionBinding?: NativeSessionBinding;
				state?: string;
				logs?: PersistedLog[];
			};
			type PersistedSession = {
				id: string;
				toolType?: string;
				cwd?: string;
				projectRoot?: string;
				remoteCwd?: string;
				sshRemoteId?: string;
				sessionSshRemoteConfig?: {
					enabled?: boolean;
					remoteId?: string | null;
					workingDirOverride?: string;
				};
				customEnvVars?: Record<string, string>;
				aiTabs?: PersistedTab[];
			};

			const sessions = (sessionsStore.get('sessions', []) ?? []) as PersistedSession[];
			const session = sessions.find((s) => s.id === request.sessionId);
			const tab = session?.aiTabs?.find((t) => t.id === request.tabId);
			if (!session || !tab || !tab.agentSessionId || !session.toolType) {
				return {
					ok: false,
					changed: false,
					ambiguous: false,
					messageCount: 0,
					reason: 'not-found',
				};
			}
			if (tab.state === 'busy') {
				return { ok: false, changed: false, ambiguous: false, messageCount: 0, reason: 'busy' };
			}

			const provider = session.toolType;
			const expectedAgentSessionId = tab.agentSessionId;
			const expectedBindingKey =
				provider === 'grok' ? canonicalJson(tab.nativeSessionBinding ?? null) : null;
			const cwd = session.cwd ?? '';
			const sshEnabled =
				session.sessionSshRemoteConfig !== undefined
					? Boolean(session.sessionSshRemoteConfig.enabled)
					: Boolean(session.sshRemoteId);
			const readProjectPath =
				(sshEnabled
					? session.remoteCwd ||
						session.sessionSshRemoteConfig?.workingDirOverride ||
						session.projectRoot
					: session.projectRoot) || cwd;
			const accountConfigDir = sshEnabled
				? undefined
				: resolveAgentAccountDir(request.sessionId, {
						sessions: sessions as unknown as Array<Record<string, unknown>>,
					});
			const diskState =
				request.prefetchedDiskState ??
				(sshEnabled
					? { found: false, fingerprint: null, modifiedAt: 0, sizeBytes: 0 }
					: await getSessionDiskSyncState({
							provider,
							sessionId: expectedAgentSessionId,
							cwd,
							ownerAgentId: request.sessionId,
							configDir: accountConfigDir,
						}));

			const lookupId =
				provider === 'omp' ? extractBareOmpId(expectedAgentSessionId) : expectedAgentSessionId;
			const sourceFilePath =
				diskState?.sourceFilePath ??
				(expectedAgentSessionId.toLowerCase().endsWith('.jsonl')
					? expectedAgentSessionId
					: undefined);

			let freshLogs: PersistedLog[] = [];
			if (sourceFilePath && (provider === 'omp' || provider === 'pi')) {
				const msgs = await readOmpLikeSessionTranscript(sourceFilePath, 160);
				if (msgs.length > 0) {
					freshLogs = msgs.map((msg, idx) => ({
						id:
							msg.uuid ??
							`imported-${lookupId}-${msg.timestamp}-${msg.role}-${msg.content.length}-${idx}`,
						timestamp: msg.timestamp,
						source: msg.role === 'user' ? 'user' : 'stdout',
						text: msg.content,
					}));
				}
			}

			if (freshLogs.length === 0 && provider !== 'pi') {
				const retainedBinding =
					provider === 'grok' && tab.nativeSessionBinding !== undefined
						? structuredClone(tab.nativeSessionBinding)
						: undefined;
				const res = await readOwnedAgentSessionMessages(provider, readProjectPath, lookupId, {
					offset: 0,
					limit: 120,
					ownerAgentId: request.sessionId,
					...(retainedBinding !== undefined ? { nativeSessionBinding: retainedBinding } : {}),
				});
				if (res?.source?.provider === 'grok' && res.source.status !== 'available') {
					return {
						ok: false,
						changed: false,
						ambiguous: false,
						messageCount: 0,
						diskState,
						reason: res.source.reason ?? 'unavailable',
					};
				}
				if (res?.messages && res.messages.length > 0) {
					freshLogs = transcriptMessagesToLogEntries(
						stripSynopsisTurns(res.messages as TranscriptMessage[])
					) as PersistedLog[];
				}
			}

			// Re-read authoritative store right before committing so we never overwrite a
			// turn or delete that happened while awaiting disk I/O.
			const latestSessions = (sessionsStore.get('sessions', []) ?? []) as PersistedSession[];
			const latestIdx = latestSessions.findIndex((s) => s.id === request.sessionId);
			const latestSession = latestIdx >= 0 ? latestSessions[latestIdx] : undefined;
			const latestTab = latestSession?.aiTabs?.find((t) => t.id === request.tabId);
			if (
				!latestSession ||
				!latestTab ||
				latestTab.agentSessionId !== expectedAgentSessionId ||
				latestTab.state === 'busy' ||
				// Its rows are in a file of their own until the tab is opened again. Merging into
				// an empty list here would replace the conversation with the provider's tail.
				isTranscriptParked(latestTab) ||
				(expectedBindingKey !== null &&
					canonicalJson(latestTab.nativeSessionBinding ?? null) !== expectedBindingKey)
			) {
				return {
					ok: false,
					changed: false,
					ambiguous: false,
					messageCount: freshLogs.length,
					diskState,
					reason: 'stale',
				};
			}

			const prevLogs = latestTab.logs ?? [];
			const mergeResult = mergeExternalTailLogs(prevLogs, freshLogs);
			if (mergeResult.ambiguous) {
				return {
					ok: false,
					changed: false,
					ambiguous: true,
					messageCount: freshLogs.length,
					diskState,
					reason: 'ambiguous-overlap',
				};
			}

			if (mergeResult.changed) {
				const updatedSession: PersistedSession = {
					...latestSession,
					aiTabs: (latestSession.aiTabs ?? []).map((t) =>
						t.id === request.tabId ? { ...t, logs: mergeResult.merged } : t
					),
				};
				const nextSessions = latestSessions.slice();
				nextSessions[latestIdx] = updatedSession;
				sessionsStore.set('sessions', nextSessions as unknown as SessionsData['sessions']);

				const patch: SessionTranscriptPatch = {
					sessionId: request.sessionId,
					tabId: request.tabId,
					field: 'aiLogs',
					snapshot: true,
					orderIds: mergeResult.merged.map((entry) => entry.id),
					upserts: mergeResult.merged as unknown as SessionTranscriptPatch['upserts'],
					removedIds: [],
				};
				safeSend('sessions:transcriptSync', patch);
			}

			return {
				ok: freshLogs.length > 0 || prevLogs.length === 0,
				changed: mergeResult.changed,
				ambiguous: false,
				messageCount: freshLogs.length,
				logs: mergeResult.merged,
				diskState,
			};
		}
	);

	if (isEncoreFeatureEnabled(settingsStore, 'ompWorkbench')) {
		void triggerBackgroundCommandPreload('omp');
		void triggerBackgroundCommandPreload('antigravity');
	}

	logger.info('OMP Workbench IPC handlers registered', LOG_CONTEXT);
}
