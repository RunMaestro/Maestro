/**
 * High-level actions for Studio's lightweight single conversations and
 * inline on-demand CLI switching.
 *
 * All mutations delegate to Maestro's canonical engines:
 * - `buildNewAgentRecord` + `newAgentClaudeInteractive` + `flushSessionPersistenceNow`
 * - `switchProviderWithoutConversion` for parking/restoring per-CLI sessions
 * - Typed, destination-bound `AITab.pendingProviderHandoff` (separate from
 *   `pendingMergedContext`) for seamless mid-thread context continuity across
 *   every affected tab, including intervening turns when returning to a parked CLI
 * - `withWorkingDirectory` for relocating an unstarted thread's folder inline
 */

import type { AgentConfig, AITab, Session, ToolType } from '../types';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useAgentStore } from '../stores/agentStore';
import { useUIStore } from '../stores/uiStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { notifyToast } from '../stores/notificationStore';
import { switchProviderWithoutConversion } from './providerTranslation';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { killAgentAiProcesses } from './process';
import { hostedTargetOf, interruptHostedTurn } from './hostedTurns';
import { cutHostedTurnTabs } from './hostedLinkLoss';
import { interruptTurn } from './turnInterrupt';
import { cancelContextCompaction, stopRetriesForAgent } from '../stores/retryStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { useBatchStore } from '../stores/batchStore';
import { isBridgeTransportReady } from '../../shared/bridgeError';
import { captureException } from '../utils/sentry';
import { gitService } from './git';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { isSessionRemote } from '../utils/sessionHelpers';
import { getTerminalSessionId } from '../utils/terminalTabHelpers';
import {
	buildProviderHandoffContext,
	effectiveSessionSshRemoteId,
	findReusableEmptyThread,
	isArchivedConversation,
	isConversationSession,
	makeUniqueConversationName,
	projectFolderKey,
	resolveDefaultConversationProvider,
} from '../utils/studioThreads';
import {
	withWorkingDirectory,
	workingDirectoryChangeBlocker,
} from '../utils/agentWorkingDirectory';

export interface InlineProviderSwitchResult {
	switched: boolean;
	resumedParkedSession: boolean;
	handedOffContext: boolean;
	notices: string[];
	blockedReason?: string;
}

function hasConversationalTurns(tab: AITab): boolean {
	return tab.logs.some(
		(entry) =>
			(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
			entry.text.trim().length > 0
	);
}

const REMOTE_AGENTS_CACHE_TTL_MS = 60_000;
const remoteAgentsCache = new Map<string, { agents: AgentConfig[]; fetchedAt: number }>();
const remoteAgentsInFlight = new Map<string, Promise<AgentConfig[]>>();

/** Clear cached SSH remote CLI detection results (test helper). */
export function clearRemoteProviderCache(): void {
	remoteAgentsCache.clear();
	remoteAgentsInFlight.clear();
}

/**
 * Stable key representing where a session executes its CLI (`local`,
 * `hosted:<peer>`, or `ssh:<remoteId>`). UI effects depend on this key instead
 * of the whole `Session` object so streaming output never restarts SSH scans.
 */
export function providerExecutionLocationKey(
	session: Pick<Session, 'sshRemoteId' | 'sessionSshRemoteConfig' | 'liftedTo'> | null | undefined
): string {
	if (!session) return 'none';
	if (session.liftedTo) return `hosted:${session.liftedTo.peer}`;
	const remoteId = effectiveSessionSshRemoteId(session);
	return remoteId ? `ssh:${remoteId}` : 'local';
}

/**
 * Detect available AI CLIs on a specific SSH remote host without mutating the
 * local `agentStore.availableAgents` list. Concurrent callers for the same
 * remote share a single in-flight IPC scan.
 */
export async function detectAgentsForSshRemote(sshRemoteId: string): Promise<AgentConfig[]> {
	const cached = remoteAgentsCache.get(sshRemoteId);
	if (cached && Date.now() - cached.fetchedAt < REMOTE_AGENTS_CACHE_TTL_MS) {
		return cached.agents;
	}
	const inFlight = remoteAgentsInFlight.get(sshRemoteId);
	if (inFlight) return inFlight;

	const request = (async () => {
		try {
			const detected = (await window.maestro?.agents?.detect?.(sshRemoteId)) ?? [];
			remoteAgentsCache.set(sshRemoteId, { agents: detected, fetchedAt: Date.now() });
			return detected;
		} catch (error) {
			logger.warn(
				'[studioProviderSwitch] Remote SSH agent detection failed',
				'StudioProviderSwitch',
				{ sshRemoteId, error }
			);
			return [];
		} finally {
			remoteAgentsInFlight.delete(sshRemoteId);
		}
	})();
	remoteAgentsInFlight.set(sshRemoteId, request);
	return request;
}

/**
 * Return the SSH host's detected CLIs when `session` runs over SSH, or `null`
 * for local/hosted sessions (which use the local store list).
 */
export async function detectProvidersForSession(
	session: Pick<Session, 'sshRemoteId' | 'sessionSshRemoteConfig' | 'liftedTo'> | null | undefined
): Promise<AgentConfig[] | null> {
	const key = providerExecutionLocationKey(session);
	if (!key.startsWith('ssh:')) return null;
	return detectAgentsForSshRemote(key.slice('ssh:'.length));
}

/**
 * Return a human-readable reason when inline CLI switching is unavailable for
 * `session`, or `null` when switching is allowed.
 *
 * Hosted mirrors are blocked because `sendHostedTurn` executes on the owning
 * peer host; mutating `session.toolType` locally would desync composer display
 * from the host's actual CLI.
 */
export function inlineProviderSwitchBlocker(
	session:
		| Pick<
				Session,
				'toolType' | 'state' | 'aiTabs' | 'liftedTo' | 'orphanedThinkingTabs' | 'executionQueue'
		  >
		| null
		| undefined
): string | null {
	if (!session) return 'Conversation not found';
	if (session.liftedTo) return 'Switch CLIs on the host machine for hosted agents';
	if (session.toolType === 'terminal') {
		return 'Inline CLI switching is available for AI sessions only';
	}
	const orphans = session.orphanedThinkingTabs ?? [];
	const isBusy =
		session.state === 'busy' ||
		session.state === 'connecting' ||
		session.aiTabs.some((t) => t.state === 'busy') ||
		orphans.some((t) => t.state === 'busy');
	if (isBusy) return 'Wait for the current reply to finish before switching CLIs';
	if (orphans.length > 0 && session.executionQueue?.length) {
		const orphanIds = new Set(orphans.map((t) => t.id));
		if (session.executionQueue.some((item) => item.tabId && orphanIds.has(item.tabId))) {
			return 'Finish or clear queued work on closed tabs before switching CLIs';
		}
	}
	return null;
}

/**
 * Swap an agent or thread's active CLI inline from the composer (or shared CLI path).
 *
 * - Before the first message: switches silently and refreshes available models/efforts.
 * - Mid-thread: parks every tab's outgoing CLI session (recording `parkedAtLogId`
 *   and `parkedAtTimestamp`) and prepares a typed, destination-bound `pendingProviderHandoff` for every tab
 *   that has turns the destination CLI has not seen yet (whether fresh or resumed
 *   after intervening turns on another CLI). Leaves `pendingMergedContext` untouched.
 */
export function switchSessionProviderInline(
	sessionId: string,
	destination: ToolType
): InlineProviderSwitchResult {
	const before = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!before) {
		return {
			switched: false,
			resumedParkedSession: false,
			handedOffContext: false,
			notices: [],
			blockedReason: 'Conversation not found',
		};
	}
	if (before.toolType === destination) {
		return {
			switched: false,
			resumedParkedSession: false,
			handedOffContext: false,
			notices: [],
		};
	}
	const blocker = inlineProviderSwitchBlocker(before);
	if (blocker) {
		return {
			switched: false,
			resumedParkedSession: false,
			handedOffContext: false,
			notices: [],
			blockedReason: blocker,
		};
	}

	const fromProvider = before.toolType;
	// Capture per-tab pre-switch state before switchProviderWithoutConversion mutates slots.
	const preSwitchByTabId = new Map(
		before.aiTabs.map((tab) => {
			const unconsumedVisit =
				tab.pendingProviderHandoff?.toProvider === fromProvider
					? tab.pendingProviderHandoff
					: undefined;
			const lastLog = tab.logs.length > 0 ? tab.logs[tab.logs.length - 1] : undefined;
			return [
				tab.id,
				{
					parkedTarget: tab.providerSessions?.[destination],
					priorHandoff: tab.pendingProviderHandoff,
					hasTurns: hasConversationalTurns(tab),
					parkedBoundary: unconsumedVisit
						? {
								...(unconsumedVisit.previousParkedAtLogId !== undefined
									? { parkedAtLogId: unconsumedVisit.previousParkedAtLogId }
									: {}),
								...(unconsumedVisit.previousParkedAtTimestamp !== undefined
									? { parkedAtTimestamp: unconsumedVisit.previousParkedAtTimestamp }
									: {}),
							}
						: {
								...(lastLog?.id ? { parkedAtLogId: lastLog.id } : {}),
								...(typeof lastLog?.timestamp === 'number'
									? { parkedAtTimestamp: lastLog.timestamp }
									: {}),
							},
				},
			];
		})
	);

	let notices: string[];
	try {
		notices = switchProviderWithoutConversion(sessionId, destination);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		notifyToast({ type: 'error', title: 'Could not switch CLI', message });
		return {
			switched: false,
			resumedParkedSession: false,
			handedOffContext: false,
			notices: [],
			blockedReason: message,
		};
	}

	let handedOffContext = false;
	const activeTabPre = preSwitchByTabId.get(before.activeTabId);
	const activeResumedParked = !!activeTabPre?.parkedTarget?.agentSessionId;

	updateSessionWith(sessionId, (session) => ({
		...session,
		aiTabs: session.aiTabs.map((tab) => {
			const pre = preSwitchByTabId.get(tab.id);
			if (!pre) return tab;
			// Stamp stable log boundary onto the just-parked outgoing provider slot so
			// switchTabProvider keeps its byte-exact default slot shape for non-inline callers.
			const parkedFrom = tab.providerSessions?.[fromProvider];
			const stampedSessions =
				parkedFrom &&
				(pre.parkedBoundary.parkedAtLogId !== undefined ||
					pre.parkedBoundary.parkedAtTimestamp !== undefined)
					? {
							...tab.providerSessions,
							[fromProvider]: {
								...parkedFrom,
								...pre.parkedBoundary,
							},
						}
					: tab.providerSessions;
			const tabWithBoundary =
				stampedSessions !== tab.providerSessions
					? { ...tab, providerSessions: stampedSessions }
					: tab;

			if (!pre.hasTurns) {
				return tabWithBoundary.pendingProviderHandoff
					? { ...tabWithBoundary, pendingProviderHandoff: undefined }
					: tabWithBoundary;
			}

			// Preserve original source provider across chained switches (A -> B -> C without sending).
			const sourceProvider = pre.priorHandoff?.fromProvider ?? fromProvider;
			const parked = pre.parkedTarget;

			if (parked?.agentSessionId) {
				// Returning to a parked native session: slice logs AFTER the stable boundary
				// recorded when `destination` was parked. Prefer matching `parkedAtLogId`; if
				// log trimming/compaction removed that row, fall back to `parkedAtTimestamp`,
				// and for legacy slots with no boundary, fall back to full logs (never empty).
				let interveningLogs: AITab['logs'];
				if (parked.parkedAtLogId) {
					const boundaryIndex = tabWithBoundary.logs.findIndex(
						(entry) => entry.id === parked.parkedAtLogId
					);
					if (boundaryIndex >= 0) {
						interveningLogs = tabWithBoundary.logs.slice(boundaryIndex + 1);
					} else if (parked.parkedAtTimestamp !== undefined) {
						interveningLogs = tabWithBoundary.logs.filter(
							(entry) => (entry.timestamp ?? 0) > parked.parkedAtTimestamp!
						);
					} else {
						interveningLogs = tabWithBoundary.logs;
					}
				} else if (parked.parkedAtTimestamp !== undefined) {
					interveningLogs = tabWithBoundary.logs.filter(
						(entry) => (entry.timestamp ?? 0) > parked.parkedAtTimestamp!
					);
				} else {
					interveningLogs = tabWithBoundary.logs;
				}
				const deltaContext = buildProviderHandoffContext(
					interveningLogs,
					sourceProvider,
					destination
				);
				if (deltaContext) {
					handedOffContext = true;
					return {
						...tabWithBoundary,
						pendingProviderHandoff: {
							fromProvider: sourceProvider,
							toProvider: destination,
							context: deltaContext,
							previousParkedAtLogId: parked.parkedAtLogId,
							previousParkedAtTimestamp: parked.parkedAtTimestamp,
						},
					};
				}
				return tabWithBoundary.pendingProviderHandoff
					? { ...tabWithBoundary, pendingProviderHandoff: undefined }
					: tabWithBoundary;
			}

			const context = buildProviderHandoffContext(
				tabWithBoundary.logs,
				sourceProvider,
				destination
			);
			if (!context) {
				return tabWithBoundary.pendingProviderHandoff
					? { ...tabWithBoundary, pendingProviderHandoff: undefined }
					: tabWithBoundary;
			}
			handedOffContext = true;
			return {
				...tabWithBoundary,
				pendingProviderHandoff: {
					fromProvider: sourceProvider,
					toProvider: destination,
					context,
				},
			};
		}),
	}));

	// Flush immediately so main/Pianola reads the updated toolType on the next spawn.
	void flushSessionPersistenceNow(useSessionStore.getState().sessions).catch((error) => {
		logger.warn(
			'[studioProviderSwitch] Failed to flush provider switch persistence',
			'StudioProviderSwitch',
			{ error }
		);
	});

	for (const message of notices) {
		notifyToast({ color: 'yellow', title: 'Queued message settings cleared', message });
	}

	// Avoid duplicating the handoff strip: only show a quiet toast when resuming cleanly with no strip.
	if (activeTabPre?.hasTurns && activeResumedParked && !handedOffContext) {
		notifyToast({
			type: 'info',
			title: `Resumed ${getAgentDisplayName(destination)}`,
			message: `Returned to your parked ${getAgentDisplayName(destination)} session.`,
		});
	}

	return {
		switched: true,
		resumedParkedSession: activeResumedParked,
		handedOffContext,
		notices,
	};
}

export interface CreateQuickConversationOptions {
	workingDir: string;
	provider?: ToolType;
	/** When starting a thread from an SSH project group, carry its remote host id. */
	sshRemoteId?: string;
	/** Optional project group key to expand in the sidebar (defaults to local folder key). */
	groupKey?: string;
	onFocusComposer?: () => void;
	/** Register the newly created thread as owned by the calling window (no-op in primary). */
	registerNewSession?: (sessionId: string) => void;
	/** Returns true when an existing session belongs to the calling window (for reuse). */
	isOwnedHere?: (sessionId: string) => boolean;
}

/**
 * Create (or reuse an existing unstarted) lightweight single-conversation thread in `workingDir`.
 * Picks the saved default CLI (or best available installed CLI), remembers local project folders,
 * preserves SSH remote placement when `sshRemoteId` is set, dismisses any open Group Chat,
 * flushes persistence so the first turn sees persisted routing, activates the thread immediately,
 * and focuses the composer.
 */
export async function createQuickConversation({
	workingDir,
	provider,
	sshRemoteId,
	groupKey,
	onFocusComposer,
	registerNewSession,
	isOwnedHere,
}: CreateQuickConversationOptions): Promise<Session | null> {
	if (!workingDir.trim()) return null;
	const targetDir = sshRemoteId ? workingDir : workingDir.trim();

	const preferred = provider ?? useStudioThreadsStore.getState().defaultCli;
	let toolType: ToolType | null;
	if (sshRemoteId) {
		// Detect CLIs on the target SSH host, keeping remote detection separate from local store state.
		const remoteAgents = await detectAgentsForSshRemote(sshRemoteId);
		toolType = resolveDefaultConversationProvider(preferred, remoteAgents, true);
	} else {
		const agentStore = useAgentStore.getState();
		if (!agentStore.agentsDetected && agentStore.availableAgents.length === 0) {
			try {
				await agentStore.refreshAgents();
			} catch (error) {
				logger.warn(
					'[studioProviderSwitch] Agent detection failed during quick thread create',
					'StudioProviderSwitch',
					{ error }
				);
			}
		}
		const latestAgentStore = useAgentStore.getState();
		toolType = resolveDefaultConversationProvider(
			preferred,
			latestAgentStore.availableAgents,
			latestAgentStore.agentsDetected
		);
	}
	if (!toolType) {
		notifyToast({
			type: 'error',
			title: 'No CLI available',
			message: sshRemoteId
				? 'No supported AI CLI was detected on this SSH host.'
				: 'Install and authenticate an AI CLI in Settings before starting a thread.',
		});
		return null;
	}

	const threadsStore = useStudioThreadsStore.getState();
	if (!sshRemoteId) {
		threadsStore.addProjectFolder(targetDir);
	}
	const projKey =
		groupKey ||
		(sshRemoteId
			? `ssh:${sshRemoteId}:${projectFolderKey(targetDir, true)}`
			: projectFolderKey(targetDir));
	if (projKey) threadsStore.setProjectCollapsed(projKey, false);

	const sessionStore = useSessionStore.getState();
	const settings = useSettingsStore.getState();
	// Reuse an existing empty unstarted thread in this window, folder, and execution location.
	const reusable = findReusableEmptyThread(
		sessionStore.sessions,
		targetDir,
		isOwnedHere,
		sshRemoteId
	);
	if (reusable) {
		if (reusable.toolType !== toolType) {
			switchSessionProviderInline(reusable.id, toolType);
		}
		// Keep an untouched empty stub aligned with the current defaultShowThinking setting.
		const stubTab = reusable.aiTabs[0];
		if (
			stubTab &&
			stubTab.logs.length === 0 &&
			!stubTab.agentSessionId &&
			stubTab.state === 'idle' &&
			(stubTab.showThinking ?? 'off') === 'off' &&
			settings.defaultShowThinking !== 'off'
		) {
			updateSessionWith(reusable.id, (s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) =>
					t.id === stubTab.id ? { ...t, showThinking: settings.defaultShowThinking } : t
				),
			}));
		}
		useGroupChatStore.getState().setActiveGroupChatId(null);
		sessionStore.setActiveSessionId(reusable.id);
		useUIStore.getState().setActiveFocus('main');
		setTimeout(() => onFocusComposer?.(), 40);
		return useSessionStore.getState().sessions.find((s) => s.id === reusable.id) ?? reusable;
	}

	const name = makeUniqueConversationName(sessionStore.sessions);
	const newId = generateId();

	// Create and focus the thread immediately (0ms perceived latency); probe git in the background.
	const newSession: Session = {
		...buildNewAgentRecord(
			{
				id: newId,
				name,
				toolType,
				cwd: targetDir,
				sessionKind: 'conversation',
				saveToHistory: settings.defaultSaveToHistory,
				showThinking: settings.defaultShowThinking,
			},
			{ generateId }
		),
		toolType,
		isGitRepo: false,
		aiPid: 0,
		claudeInteractive: newAgentClaudeInteractive(toolType),
		...(sshRemoteId
			? {
					sshRemoteId,
					sessionSshRemoteConfig: {
						enabled: true,
						remoteId: sshRemoteId,
						workingDirOverride: targetDir,
					},
				}
			: {}),
	};

	useGroupChatStore.getState().setActiveGroupChatId(null);
	sessionStore.setSessions((prev) => [...prev, newSession]);
	// Claim the thread for this window before activating so secondary windows own it cleanly.
	void Promise.resolve(registerNewSession?.(newId)).catch((error) => {
		logger.warn(
			'[studioProviderSwitch] Failed to register new thread with window',
			'StudioProviderSwitch',
			{ error }
		);
	});
	sessionStore.setActiveSessionId(newId);

	// Flush immediately so main's first-turn spawn sees the persisted agent record and routing.
	void flushSessionPersistenceNow(useSessionStore.getState().sessions).catch((error) => {
		logger.warn(
			'[studioProviderSwitch] Failed to flush new thread persistence',
			'StudioProviderSwitch',
			{ error }
		);
	});

	void (async () => {
		try {
			const isGitRepo = await gitService.isRepo(targetDir, sshRemoteId);
			if (!isGitRepo) return;
			const [gitBranches, gitTags] = await Promise.all([
				gitService.getBranches(targetDir, sshRemoteId),
				gitService.getTags(targetDir, sshRemoteId),
			]);
			updateSessionWith(newId, (s) =>
				s.cwd === targetDir
					? {
							...s,
							isGitRepo: true,
							gitBranches,
							gitTags,
							gitRefsCacheTime: Date.now(),
						}
					: s
			);
		} catch (error) {
			logger.debug(
				'[studioProviderSwitch] Background git probe failed for new thread',
				'StudioProviderSwitch',
				{ cwd: targetDir, sshRemoteId, error }
			);
		}
	})();

	try {
		window.maestro?.stats?.recordSessionCreated?.({
			sessionId: newId,
			agentType: toolType,
			projectPath: targetDir,
			createdAt: Date.now(),
			isRemote: !!sshRemoteId,
			isWorktree: false,
		});
	} catch (error) {
		logger.debug(
			'[studioProviderSwitch] Failed to record thread creation stat',
			'StudioProviderSwitch',
			{ error }
		);
	}

	useUIStore.getState().setActiveFocus('main');
	setTimeout(() => onFocusComposer?.(), 40);
	return newSession;
}

/**
 * Promote a lightweight single-conversation thread into a full long-lasting Agent
 * (revealing full multi-tab chrome and moving it into the Agents section).
 */
export function promoteConversationToAgent(sessionId: string): boolean {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || !isConversationSession(session)) return false;
	archiveStateOwner.set(sessionId, ++nextArchiveMutationSeq);
	updateSessionWith(sessionId, (s) => ({
		...s,
		sessionKind: undefined,
		archivedAt: undefined,
	}));
	void flushSessionPersistenceNow(useSessionStore.getState().sessions).catch((error) => {
		logger.warn(
			'[studioProviderSwitch] Failed to flush promoted agent persistence',
			'StudioProviderSwitch',
			{ error }
		);
	});
	notifyToast({
		type: 'info',
		title: 'Promoted to Agent',
		message: `"${session.name}" is now a long-lasting agent with full tabs and settings.`,
	});
	return true;
}

/**
 * Pick the best fallback active session when the currently selected thread is
 * archived or permanently removed: another active thread in the same folder first,
 * then any other active thread, then any non-archived session.
 */
function pickNextActiveSessionId(sessions: ReadonlyArray<Session>, removed: Session): string {
	const candidates = sessions.filter((s) => s.id !== removed.id && !isArchivedConversation(s));
	if (candidates.length === 0) return '';
	const targetProjectKey = projectFolderKey(removed.projectRoot || removed.cwd || '');
	const sameProjectThread = candidates.find(
		(s) =>
			isConversationSession(s) &&
			targetProjectKey &&
			projectFolderKey(s.projectRoot || s.cwd || '') === targetProjectKey
	);
	if (sameProjectThread) return sameProjectThread.id;
	const anyThread = candidates.find((s) => isConversationSession(s));
	if (anyThread) return anyThread.id;
	return candidates[0].id;
}

export interface ArchiveConversationResult {
	archived: boolean;
	alreadyArchived?: boolean;
	blockedReason?: string;
}

/** Threads currently stopping processes for archiving (blocks new composer sends). */
const archivingSessionIds = new Set<string>();
/** Threads currently restoring from archive (prevents concurrent sends overtaking the first). */
const restoringSessionIds = new Set<string>();
/** Archived threads currently being permanently deleted (blocks concurrent restore). */
const deletingSessionIds = new Set<string>();
/**
 * Monotonic ownership token per session for `archivedAt` mutations. Tracks who
 * owns the archive-state field independently of Session object identity so an
 * unrelated draft/tab update during persistence still rolls back a failed
 * archive/restore without dropping the newer draft.
 */
let nextArchiveMutationSeq = 0;
const archiveStateOwner = new Map<string, number>();

/** True while a thread is mid-archive (between stopping work and persisting `archivedAt`). */
export function isConversationArchiving(sessionId: string): boolean {
	return archivingSessionIds.has(sessionId);
}

/** True while an archived thread is mid-restore awaiting disk persistence. */
export function isConversationRestoring(sessionId: string): boolean {
	return restoringSessionIds.has(sessionId);
}

/**
 * Return a human-readable reason why a session cannot be archived, or `null` when
 * archiving is allowed.
 *
 * Worktree parents are blocked so archiving can never strand their child worktree
 * sessions without a reachable parent row.
 */
export function archiveConversationBlocker(
	session: Session | null | undefined,
	sessions: ReadonlyArray<Pick<Session, 'id' | 'parentSessionId'>>
): string | null {
	if (!session) return 'Thread not found';
	if (!isConversationSession(session)) {
		return 'Only single-conversation threads can be archived';
	}
	if (sessions.some((s) => s.parentSessionId === session.id)) {
		return 'Remove worktree children before archiving this thread';
	}
	return null;
}

function hasRunningHostedWork(session: Session): boolean {
	const localTerminalOnly = session.state === 'busy' && session.busySource === 'terminal';
	return (
		(!localTerminalOnly && session.state === 'busy') ||
		session.aiTabs.some((t) => t.state === 'busy') ||
		useBatchStore.getState().batchRunStates[session.id]?.isRunning === true ||
		cutHostedTurnTabs(session.id).length > 0
	);
}

function disconnectedHostedWorkBlocker(session: Session): string | null {
	const hosted = hostedTargetOf(session);
	if (!hosted || !hasRunningHostedWork(session)) return null;
	const peer = usePeerMirrorStore.getState().peers[hosted.peerId];
	if (!peer || peer.connection !== 'connected') {
		return 'Cannot archive a running hosted thread while disconnected from its host';
	}
	return null;
}

async function stopConversationProcesses(
	session: Session
): Promise<{ ok: boolean; error?: string }> {
	const hosted = hostedTargetOf(session);
	if (hosted && hasRunningHostedWork(session)) {
		const disconnectedReason = disconnectedHostedWorkBlocker(session);
		if (disconnectedReason) {
			return { ok: false, error: disconnectedReason };
		}
		try {
			const hostAck = await interruptHostedTurn(session);
			if (!hostAck) {
				return {
					ok: false,
					error: 'Host did not confirm stopping this running thread',
				};
			}
		} catch (error) {
			captureException(error, {
				extra: { sessionId: session.id, operation: 'archive-interrupt-hosted-turn' },
			});
			return {
				ok: false,
				error: 'Failed to stop running hosted thread on its host',
			};
		}
	}

	// Route through the canonical interrupt path: cancels pending synopses and
	// `@mention` consults, drops mention handoffs, and stops local turns.
	try {
		await interruptTurn(session.id, { confirmForceKill: () => true });
	} catch (error) {
		captureException(error, {
			extra: { sessionId: session.id, operation: 'archive-interrupt-turn' },
		});
	}

	if (!hosted) {
		try {
			await killAgentAiProcesses(session.id);
		} catch (error) {
			captureException(error, {
				extra: { sessionId: session.id, operation: 'archive-kill-ai' },
			});
		}
	}

	try {
		await window.maestro?.process?.kill?.(`${session.id}-terminal`);
	} catch (error) {
		captureException(error, {
			extra: { sessionId: session.id, operation: 'archive-kill-terminal' },
		});
	}

	for (const tab of session.terminalTabs || []) {
		try {
			await window.maestro?.process?.kill?.(getTerminalSessionId(session.id, tab.id));
		} catch (error) {
			captureException(error, {
				extra: {
					sessionId: session.id,
					tabId: tab.id,
					operation: 'archive-kill-terminal-tab',
				},
			});
		}
	}
	return { ok: true };
}

/**
 * Archive a lightweight single-conversation thread instead of destroying it.
 * Cancels pending retries/compactions and pauses queued work synchronously before
 * stopping local or hosted turns, hides it from active sidebar lists, and keeps
 * its full history restorable.
 */
export async function archiveConversation(
	sessionId: string,
	options?: { silent?: boolean }
): Promise<ArchiveConversationResult> {
	if (
		archivingSessionIds.has(sessionId) ||
		restoringSessionIds.has(sessionId) ||
		deletingSessionIds.has(sessionId)
	) {
		return { archived: false, blockedReason: 'Thread archive or deletion is already in progress' };
	}
	const store = useSessionStore.getState();
	const session = store.sessions.find((s) => s.id === sessionId);
	const blocker =
		archiveConversationBlocker(session, store.sessions) ??
		(session ? disconnectedHostedWorkBlocker(session) : null);
	if (blocker || !session) {
		if (!options?.silent && blocker) {
			notifyToast({
				type: 'warning',
				title: 'Cannot archive thread',
				message: blocker,
			});
		}
		return { archived: false, blockedReason: blocker ?? 'Thread not found' };
	}
	if (isArchivedConversation(session)) {
		return { archived: true, alreadyArchived: true };
	}

	archivingSessionIds.add(sessionId);
	try {
		// Cancel retries and pause queued items synchronously BEFORE awaiting process
		// cleanup so neither an Agent Resilience timer nor interruptTurn's settle pass
		// can start another turn on a thread being archived.
		cancelContextCompaction(sessionId);
		stopRetriesForAgent(sessionId);
		updateSessionWith(sessionId, (s) =>
			s.executionQueue?.some((item) => !item.paused)
				? {
						...s,
						executionQueue: s.executionQueue.map((item) =>
							item.paused ? item : { ...item, paused: true }
						),
					}
				: s
		);

		const stopResult = await stopConversationProcesses(session);
		if (!stopResult.ok) {
			const reason = stopResult.error ?? 'Could not stop running work before archiving';
			if (!options?.silent) {
				notifyToast({
					type: 'warning',
					title: 'Cannot archive thread',
					message: reason,
				});
			}
			return { archived: false, blockedReason: reason };
		}

		// Re-check after awaiting cleanup in case the session was deleted or promoted meanwhile.
		const latest = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
		if (!latest || !isConversationSession(latest)) {
			return { archived: false, blockedReason: 'Thread is no longer available' };
		}

		const previousGroupId = latest.groupId;
		const previousBookmarked = latest.bookmarked;
		const previousActiveSessionId = useSessionStore.getState().activeSessionId;
		const now = Date.now();
		const mutationToken = ++nextArchiveMutationSeq;
		archiveStateOwner.set(sessionId, mutationToken);
		updateSessionWith(sessionId, (s) => ({
			...s,
			archivedAt: now,
			groupId: undefined,
			bookmarked: false,
			state: 'idle',
			thinkingStartTime: undefined,
			executionQueue: s.executionQueue.map((item) =>
				item.paused ? item : { ...item, paused: true }
			),
			aiTabs: s.aiTabs.map((t) =>
				t.state === 'busy' ? { ...t, state: 'idle', thinkingStartTime: undefined } : t
			),
		}));

		const { sessions, activeSessionId, setActiveSessionId } = useSessionStore.getState();
		const nextActiveId =
			activeSessionId === sessionId ? pickNextActiveSessionId(sessions, latest) : activeSessionId;
		if (activeSessionId === sessionId) {
			setActiveSessionId(nextActiveId);
		}

		let saved = false;
		try {
			saved = await flushSessionPersistenceNow(useSessionStore.getState().sessions);
		} catch (error) {
			captureException(error, {
				extra: { sessionId, operation: 'archive-flush-persistence' },
			});
		}
		if (!saved) {
			let rolledBack = false;
			updateSessionWith(sessionId, (s) => {
				if (
					archiveStateOwner.get(sessionId) !== mutationToken ||
					!isConversationSession(s) ||
					s.archivedAt !== now
				) {
					return s;
				}
				rolledBack = true;
				return {
					...s,
					archivedAt: undefined,
					groupId: s.groupId === undefined ? previousGroupId : s.groupId,
					bookmarked: s.bookmarked === false ? previousBookmarked : s.bookmarked,
				};
			});
			if (
				rolledBack &&
				previousActiveSessionId === sessionId &&
				useSessionStore.getState().activeSessionId === nextActiveId
			) {
				setActiveSessionId(previousActiveSessionId);
			}
			if (!options?.silent) {
				notifyToast({
					type: 'error',
					title: 'Failed to archive thread',
					message: `Could not save archived state for "${latest.name}".`,
				});
			}
			return { archived: false, blockedReason: 'Failed to save archived thread state' };
		}
		if (!options?.silent) {
			notifyToast({
				type: 'info',
				title: 'Thread archived',
				message: `"${latest.name}" moved to Archived threads.`,
			});
		}
		return { archived: true };
	} finally {
		archivingSessionIds.delete(sessionId);
	}
}

/**
 * Restore an archived single-conversation thread back into its project folder and select it.
 */
export async function unarchiveConversation(
	sessionId: string,
	options?: { select?: boolean; silent?: boolean }
): Promise<boolean> {
	if (
		deletingSessionIds.has(sessionId) ||
		archivingSessionIds.has(sessionId) ||
		restoringSessionIds.has(sessionId)
	) {
		return false;
	}
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || !isArchivedConversation(session)) return false;

	restoringSessionIds.add(sessionId);
	try {
		const previousArchivedAt = session.archivedAt;
		const previousQueueIds = new Set((session.executionQueue ?? []).map((item) => item.id));
		const previousPausedQueueIds = new Set(
			(session.executionQueue ?? []).filter((item) => item.paused).map((item) => item.id)
		);
		const mutationToken = ++nextArchiveMutationSeq;
		archiveStateOwner.set(sessionId, mutationToken);

		updateSessionWith(sessionId, (s) => ({
			...s,
			archivedAt: undefined,
		}));

		let saved = false;
		try {
			saved = await flushSessionPersistenceNow(useSessionStore.getState().sessions);
		} catch (error) {
			captureException(error, {
				extra: { sessionId, operation: 'unarchive-flush-persistence' },
			});
		}
		if (!saved) {
			// Roll back `archivedAt` on the latest record when this restore still owns
			// the archive-state field and no active work started in the meantime.
			// Pre-existing paused queue items preserved by archiving do not count as
			// newly started work, so failed restores still return the thread to Archived.
			updateSessionWith(sessionId, (s) => {
				const queueStartedNewWork = (s.executionQueue ?? []).some(
					(item) =>
						!previousQueueIds.has(item.id) || (previousPausedQueueIds.has(item.id) && !item.paused)
				);
				if (
					archiveStateOwner.get(sessionId) !== mutationToken ||
					!isConversationSession(s) ||
					s.archivedAt !== undefined ||
					s.state === 'busy' ||
					s.aiTabs.some((t) => t.state === 'busy') ||
					queueStartedNewWork
				) {
					return s;
				}
				return { ...s, archivedAt: previousArchivedAt };
			});
			if (!options?.silent) {
				notifyToast({
					type: 'error',
					title: 'Failed to restore thread',
					message: `Could not save restored state for "${session.name}".`,
				});
			}
			return false;
		}
		// Select the thread only after the restore has reached disk so a failed save
		// never hands focus to an unsaved restore and then pulls the user away.
		if (options?.select !== false) {
			useGroupChatStore.getState().setActiveGroupChatId(null);
			useSessionStore.getState().setActiveSessionId(sessionId);
		}
		if (!options?.silent) {
			notifyToast({
				type: 'info',
				title: 'Thread restored',
				message: `"${session.name}" is back in Threads.`,
			});
		}
		return true;
	} finally {
		restoringSessionIds.delete(sessionId);
	}
}

/**
 * Permanently remove an archived single-conversation thread record without
 * touching the user's working directory or files on disk.
 *
 * Persists the explicit tombstone (`sessions:setMany([], [sessionId])`) BEFORE
 * mutating the store, pruning context timeline captures, or deleting playbooks
 * so a failed save loses zero thread data and concurrent streaming updates on
 * other agents can never overwrite the deletion intent.
 */
export async function deleteConversationRecord(sessionId: string): Promise<boolean> {
	if (
		deletingSessionIds.has(sessionId) ||
		archivingSessionIds.has(sessionId) ||
		restoringSessionIds.has(sessionId)
	) {
		return false;
	}
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || !isArchivedConversation(session)) return false;

	deletingSessionIds.add(sessionId);
	try {
		cancelContextCompaction(sessionId);
		stopRetriesForAgent(sessionId);

		await stopConversationProcesses(session);

		// Re-verify the thread is still archived after async cleanup before persisting deletion.
		const latestSessions = useSessionStore.getState().sessions;
		const liveSession = latestSessions.find((s) => s.id === sessionId);
		if (!liveSession || !isArchivedConversation(liveSession)) return false;

		let saved = false;
		try {
			if (window.maestro?.sessions?.setMany) {
				if (!isBridgeTransportReady()) {
					saved = false;
				} else {
					const writeResult = await window.maestro.sessions.setMany([], [sessionId]);
					saved = writeResult !== false;
				}
			} else {
				saved = await flushSessionPersistenceNow(latestSessions.filter((s) => s.id !== sessionId));
			}
		} catch (error) {
			captureException(error, {
				extra: { sessionId, operation: 'delete-thread-flush-persistence' },
			});
		}
		if (!saved) {
			notifyToast({
				type: 'error',
				title: 'Failed to delete thread',
				message: `Could not persist deletion for "${liveSession.name}".`,
			});
			return false;
		}

		// Commit store removal (which prunes context timeline captures) and delete
		// saved playbooks only AFTER the tombstone reached disk.
		archiveStateOwner.delete(sessionId);
		const { activeSessionId, setSessions, setActiveSessionId } = useSessionStore.getState();
		const finalSessions = useSessionStore.getState().sessions.filter((s) => s.id !== sessionId);
		setSessions(finalSessions);
		if (activeSessionId === sessionId) {
			setActiveSessionId(pickNextActiveSessionId(finalSessions, liveSession));
		}
		void flushSessionPersistenceNow(finalSessions).catch((error) => {
			captureException(error, {
				extra: { sessionId, operation: 'delete-thread-sync-baseline' },
			});
		});

		try {
			window.maestro?.stats?.recordSessionClosed?.(sessionId, Date.now());
		} catch (error) {
			captureException(error, {
				extra: { sessionId, operation: 'delete-thread-record-stats' },
			});
		}

		try {
			await window.maestro?.playbooks?.deleteAll?.(sessionId);
		} catch (error) {
			captureException(error, {
				extra: { sessionId, operation: 'delete-thread-playbooks' },
			});
		}

		return true;
	} finally {
		deletingSessionIds.delete(sessionId);
	}
}

/**
 * Relocate an unstarted local thread's working folder inline (e.g. from the empty-state
 * folder chip). Commits the move synchronously before probing git so a concurrent send
 * can never start in the old folder while the thread moves to the new one.
 */
export async function changeConversationFolder(
	sessionId: string,
	nextWorkingDir: string
): Promise<boolean> {
	const trimmed = nextWorkingDir.trim();
	if (!trimmed) return false;
	const current = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!current) return false;
	const hasStarted = current.aiTabs.some((t) => t.logs.length > 0 || !!t.agentSessionId);
	if (hasStarted) {
		notifyToast({
			color: 'yellow',
			title: 'Folder locked',
			message: 'Start a new thread to work in a different folder.',
		});
		return false;
	}
	const blocker = workingDirectoryChangeBlocker(current);
	if (blocker) {
		notifyToast({ color: 'yellow', title: 'Folder not changed', message: blocker });
		return false;
	}

	let moved = false;
	updateSessionWith(sessionId, (s) => {
		if (
			workingDirectoryChangeBlocker(s) ||
			s.aiTabs.some((t) => t.logs.length > 0 || !!t.agentSessionId)
		) {
			return s;
		}
		const relocated = withWorkingDirectory(s, trimmed);
		if (relocated === s) return s;
		moved = true;
		return { ...relocated, isGitRepo: false };
	});
	if (!moved) return false;

	if (!isSessionRemote(current)) {
		useStudioThreadsStore.getState().addProjectFolder(trimmed);
	}
	void flushSessionPersistenceNow(useSessionStore.getState().sessions).catch((error) => {
		logger.warn(
			'[studioProviderSwitch] Failed to flush relocated thread persistence',
			'StudioProviderSwitch',
			{ error }
		);
	});

	if (!isSessionRemote(current)) {
		void (async () => {
			try {
				const isGitRepo = await gitService.isRepo(trimmed);
				if (!isGitRepo) return;
				const [gitBranches, gitTags] = await Promise.all([
					gitService.getBranches(trimmed),
					gitService.getTags(trimmed),
				]);
				updateSessionWith(sessionId, (s) =>
					s.cwd === trimmed
						? {
								...s,
								isGitRepo: true,
								gitBranches,
								gitTags,
								gitRefsCacheTime: Date.now(),
							}
						: s
				);
			} catch (error) {
				logger.debug(
					'[studioProviderSwitch] Background git probe failed after folder change',
					'StudioProviderSwitch',
					{ cwd: trimmed, error }
				);
			}
		})();
	}

	return true;
}
