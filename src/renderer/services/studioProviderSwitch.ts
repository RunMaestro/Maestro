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
import {
	isTranscriptParked,
	readParkedTranscript,
	tabHasTranscript,
} from '../../shared/parkedTranscript';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { useSessionStore, updateAiTab, updateSessionWith } from '../stores/sessionStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useAgentStore } from '../stores/agentStore';
import { useUIStore } from '../stores/uiStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { isThreadMoving, useThreadMoveStore } from '../stores/threadMoveStore';
import { useArchiveUndoStore } from '../stores/archiveUndoStore';
import { isPhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { notifyToast } from '../stores/notificationStore';
import { switchProviderWithoutConversion } from './providerTranslation';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { killAgentAiProcesses } from './process';
import { hostedTargetOf } from './hostedTurns';
import { interruptTurn } from './turnInterrupt';
import { cancelContextCompaction, stopRetriesForAgent } from '../stores/retryStore';
import { captureException } from '../utils/sentry';
import { gitService } from './git';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';
import { isSessionRemote } from '../utils/sessionHelpers';
import { getTerminalSessionId } from '../utils/terminalTabHelpers';
import { permissionModeFields } from '../utils/tabHelpers/focusFields';
import { ipcErrorMessage } from '../utils/ipcErrorMessage';
import { markWorktreePathAsRecentlyCreated } from '../utils/worktreeDedup';
import { runWorktreeSetupScript } from '../utils/worktreeSetupScript';
import { sanitizeGitBranchName } from '../../shared/gitUtils';
import {
	buildProviderHandoffContext,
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
	return (
		// Its rows are on disk. The hand-off that follows makes the tab load them.
		isTranscriptParked(tab) ||
		tab.logs.some(
			(entry) =>
				(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
				entry.text.trim().length > 0
		)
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
	const remoteId = session.sessionSshRemoteConfig?.enabled
		? session.sessionSshRemoteConfig.remoteId
		: session.sshRemoteId;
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
			const parked = readParkedTranscript(tab);
			const lastLog =
				tab.logs[tab.logs.length - 1] ??
				(parked ? { id: parked.lastId, timestamp: parked.lastAt } : undefined);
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

	// Inform the user clearly when switching CLIs on an existing multi-tab or resumed agent.
	if (activeTabPre?.hasTurns && activeResumedParked && !handedOffContext) {
		notifyToast({
			type: 'info',
			title: `Resumed ${getAgentDisplayName(destination)}`,
			message: `Returned to your parked ${getAgentDisplayName(destination)} session.`,
		});
	} else if (before.aiTabs.length > 1) {
		notifyToast({
			type: 'info',
			title: `Switched to ${getAgentDisplayName(destination)}`,
			message: `Parked ${before.aiTabs.length} ${getAgentDisplayName(fromProvider)} tabs (switch back anytime to restore).`,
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
	/** What the agent may do on the new thread. Left out, the usual default. */
	permissionMode?: 'full' | 'standard' | 'readonly';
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
	permissionMode,
}: CreateQuickConversationOptions): Promise<Session | null> {
	const trimmedDir = workingDir.trim();
	if (!trimmedDir) return null;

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
		threadsStore.addProjectFolder(trimmedDir);
	}
	const projKey = groupKey || projectFolderKey(trimmedDir);
	if (projKey) threadsStore.setProjectCollapsed(projKey, false);

	const sessionStore = useSessionStore.getState();
	const settings = useSettingsStore.getState();
	// Reuse an existing empty unstarted thread in this window, folder, and execution location.
	const reusable = findReusableEmptyThread(
		sessionStore.sessions,
		trimmedDir,
		// A thread on its way to a worktree is about to leave this folder.
		(id) => !isThreadMoving(id) && (isOwnedHere?.(id) ?? true),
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
			!tabHasTranscript(stubTab) &&
			!stubTab.agentSessionId &&
			stubTab.state === 'idle' &&
			(stubTab.showThinking ?? 'off') === 'off' &&
			settings.defaultShowThinking !== 'off'
		) {
			updateAiTab(reusable.id, stubTab.id, { showThinking: settings.defaultShowThinking });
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
				cwd: trimmedDir,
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
						workingDirOverride: trimmedDir,
					},
				}
			: {}),
	};
	if (permissionMode) {
		newSession.aiTabs = newSession.aiTabs.map((tab) => ({
			...tab,
			...permissionModeFields(permissionMode),
		}));
	}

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
			const isGitRepo = await gitService.isRepo(trimmedDir, sshRemoteId);
			if (!isGitRepo) return;
			const [gitBranches, gitTags] = await Promise.all([
				gitService.getBranches(trimmedDir, sshRemoteId),
				gitService.getTags(trimmedDir, sshRemoteId),
			]);
			updateSessionWith(newId, (s) =>
				s.cwd === trimmedDir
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
				{ cwd: trimmedDir, sshRemoteId, error }
			);
		}
	})();

	try {
		window.maestro?.stats?.recordSessionCreated?.({
			sessionId: newId,
			agentType: toolType,
			projectPath: trimmedDir,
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
		return 'It still has a worktree. Remove that first.';
	}
	return null;
}

async function stopConversationProcesses(session: Session): Promise<void> {
	// Route through the canonical interrupt path first: stops hosted turns on
	// their Federation host, cancels pending synopses and `@mention` consults,
	// and drops mention handoffs.
	try {
		await interruptTurn(session.id, { confirmForceKill: () => true });
	} catch (error) {
		captureException(error, {
			extra: { sessionId: session.id, operation: 'archive-interrupt-turn' },
		});
	}

	if (!hostedTargetOf(session)) {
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
	const store = useSessionStore.getState();
	const session = store.sessions.find((s) => s.id === sessionId);
	const blocker = archiveConversationBlocker(session, store.sessions);
	if (blocker || !session) {
		if (!options?.silent && blocker) {
			const worktree = store.sessions.find((s) => s.parentSessionId === sessionId);
			notifyToast({
				type: 'warning',
				title: session ? `"${session.name}" was not archived` : 'Thread not archived',
				message: blocker,
				...(worktree
					? {
							actions: [
								{
									label: `Open ${worktree.name}`,
									action: { kind: 'jump-session' as const, sessionId: worktree.id },
								},
							],
						}
					: {}),
			});
		}
		return { archived: false, blockedReason: blocker ?? 'Thread not found' };
	}
	if (isArchivedConversation(session)) {
		return { archived: true, alreadyArchived: true };
	}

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

	await stopConversationProcesses(session);

	// Re-check after awaiting cleanup in case the session was deleted or promoted meanwhile.
	const latest = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!latest || !isConversationSession(latest)) {
		return { archived: false, blockedReason: 'Thread is no longer available' };
	}

	const previousGroupId = latest.groupId;
	const previousBookmarked = latest.bookmarked;
	const previousActiveSessionId = useSessionStore.getState().activeSessionId;
	const now = Date.now();
	let archivedRef: Session | undefined;
	updateSessionWith(sessionId, (s) => {
		archivedRef = {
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
		};
		return archivedRef;
	});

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
			if (s !== archivedRef) return s;
			rolledBack = true;
			return {
				...s,
				archivedAt: undefined,
				groupId: previousGroupId,
				bookmarked: previousBookmarked,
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
		if (useUIStore.getState().leftSidebarOpen && !isPhoneLayout()) {
			// Said in the Left Bar, where the row just left, with the way back.
			useArchiveUndoStore.getState().offer({ id: sessionId, name: latest.name });
		} else {
			notifyToast({
				type: 'info',
				title: 'Thread archived',
				message: `"${latest.name}" moved to Archived threads.`,
			});
		}
	}
	return { archived: true };
}

/**
 * Restore an archived single-conversation thread back into its project folder and select it.
 */
export async function unarchiveConversation(
	sessionId: string,
	options?: { select?: boolean; silent?: boolean }
): Promise<boolean> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || !isArchivedConversation(session)) return false;

	const previousArchivedAt = session.archivedAt;
	let restoredRef: Session | undefined;

	updateSessionWith(sessionId, (s) => {
		restoredRef = {
			...s,
			archivedAt: undefined,
		};
		return restoredRef;
	});

	let saved = false;
	try {
		saved = await flushSessionPersistenceNow(useSessionStore.getState().sessions);
	} catch (error) {
		captureException(error, {
			extra: { sessionId, operation: 'unarchive-flush-persistence' },
		});
	}
	if (!saved) {
		// Only roll back if no concurrent turn/mutation superseded this restore
		// (e.g. the user already had the archived thread open and started a new
		// turn while persistence was in flight).
		updateSessionWith(sessionId, (s) =>
			s === restoredRef ? { ...s, archivedAt: previousArchivedAt } : s
		);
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
}

/**
 * Permanently remove a single-conversation thread record without touching the
 * user's working directory or files on disk.
 */
export async function deleteConversationRecord(sessionId: string): Promise<boolean> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || !isConversationSession(session)) return false;

	cancelContextCompaction(sessionId);
	stopRetriesForAgent(sessionId);

	try {
		window.maestro?.stats?.recordSessionClosed?.(sessionId, Date.now());
	} catch (error) {
		captureException(error, {
			extra: { sessionId, operation: 'delete-thread-record-stats' },
		});
	}

	await stopConversationProcesses(session);

	try {
		await window.maestro?.playbooks?.deleteAll?.(sessionId);
	} catch (error) {
		captureException(error, {
			extra: { sessionId, operation: 'delete-thread-playbooks' },
		});
	}

	const { sessions, activeSessionId, setSessions, setActiveSessionId } = useSessionStore.getState();
	const removedIndex = sessions.findIndex((s) => s.id === sessionId);
	const removedSession = removedIndex >= 0 ? sessions[removedIndex] : null;
	if (!removedSession) return false;
	const previousActiveSessionId = activeSessionId;
	const nextSessions = sessions.filter((s) => s.id !== sessionId);
	const nextActiveId =
		activeSessionId === sessionId
			? pickNextActiveSessionId(nextSessions, removedSession)
			: activeSessionId;
	setSessions(nextSessions);
	if (activeSessionId === sessionId) {
		setActiveSessionId(nextActiveId);
	}

	let saved = false;
	try {
		saved = await flushSessionPersistenceNow(nextSessions);
	} catch (error) {
		captureException(error, {
			extra: { sessionId, operation: 'delete-thread-flush-persistence' },
		});
	}
	if (!saved) {
		setSessions((prev) => {
			if (prev.some((s) => s.id === sessionId)) return prev;
			const restored = [...prev];
			restored.splice(Math.min(removedIndex, restored.length), 0, removedSession);
			return restored;
		});
		if (
			previousActiveSessionId === sessionId &&
			useSessionStore.getState().activeSessionId === nextActiveId
		) {
			setActiveSessionId(previousActiveSessionId);
		}
		notifyToast({
			type: 'error',
			title: 'Failed to delete thread',
			message: `Could not persist deletion for "${removedSession.name}".`,
		});
		return false;
	}
	return true;
}

/**
 * Relocate an unstarted local thread's working folder inline (e.g. from the empty-state
 * folder chip). Commits the move synchronously before probing git so a concurrent send
 * can never start in the old folder while the thread moves to the new one.
 */
export async function changeConversationFolder(
	sessionId: string,
	nextWorkingDir: string,
	/** Set when the new folder is a worktree made from the thread's old one. */
	worktree?: { checkout: string; branch: string }
): Promise<boolean> {
	const trimmed = nextWorkingDir.trim();
	if (!trimmed) return false;
	const current = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!current) return false;
	const hasStarted = current.aiTabs.some((t) => tabHasTranscript(t) || !!t.agentSessionId);
	if (hasStarted) {
		notifyToast({
			color: 'yellow',
			title: worktree ? 'Worktree not used' : 'Folder locked',
			message: worktree
				? 'The thread started before its worktree was ready, so it stays in the current checkout.'
				: 'Start a new thread to work in a different folder.',
		});
		return false;
	}
	if (!worktree && isThreadMoving(sessionId)) {
		notifyToast({
			color: 'yellow',
			title: 'Folder not changed',
			message: 'This thread is moving to its own worktree.',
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
			s.aiTabs.some((t) => tabHasTranscript(t) || !!t.agentSessionId)
		) {
			return s;
		}
		const relocated = withWorkingDirectory(s, trimmed);
		if (relocated === s) return s;
		moved = true;
		return {
			...relocated,
			isGitRepo: !!worktree,
			worktreeOf: worktree?.checkout,
			worktreeBranch: worktree?.branch,
		};
	});
	if (!moved) return false;

	if (!isSessionRemote(current) && !worktree) {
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

/** Remove the worktree a move made and did not use. Git keeps one that has work in it. */
async function discardUnusedWorktree(worktreePath: string, sshRemoteId?: string): Promise<void> {
	let reason: string | undefined;
	try {
		const removed = await window.maestro.git.removeWorktree(worktreePath, false, sshRemoteId);
		if (removed.success) return;
		reason = removed.error;
	} catch (error) {
		reason = ipcErrorMessage(error);
	}
	notifyToast({
		color: 'yellow',
		title: 'Unused worktree kept',
		message: `${worktreePath}${reason ? `: ${reason}` : ''}`,
	});
}

/**
 * Give an unstarted thread its own copy of the repository on a new branch, next
 * to the checkout it came from. The thread stays listed under that project.
 * Nothing can be sent in it until the move is done or has failed, and a worktree
 * made for a move that failed goes away again.
 */
export async function moveConversationToWorktree(
	sessionId: string,
	branchInput: string
): Promise<boolean> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!session || isThreadMoving(sessionId)) return false;
	const { setMoving } = useThreadMoveStore.getState();
	const branch = sanitizeGitBranchName(branchInput);
	const fail = (message: string) => {
		notifyToast({ color: 'red', title: 'Worktree not created', message });
		return false;
	};
	if (!branch) return fail(`"${branchInput}" cannot be a branch name.`);
	const checkout = session.cwd;
	const sshRemoteId = session.sshRemoteId || session.sessionSshRemoteConfig?.remoteId || undefined;
	const requestedPath = `${checkout.replace(/[\\/][^\\/]+[\\/]?$/, '')}/worktrees/${branch}`;
	// The worktree watcher must not adopt this folder as a new agent.
	markWorktreePathAsRecentlyCreated(requestedPath, 60_000);
	let createdPath: string | undefined;
	let moved = false;
	setMoving(sessionId, true);
	try {
		const result = await window.maestro.git.worktreeSetup(
			checkout,
			requestedPath,
			branch,
			sshRemoteId
		);
		if (!result.success) return fail(result.error || 'Git could not create the worktree.');
		const worktreePath = result.existingPath ?? requestedPath;
		if (result.branchMismatch) {
			return fail(`${worktreePath} already exists, on ${result.currentBranch || 'no branch'}.`);
		}
		markWorktreePathAsRecentlyCreated(worktreePath, 60_000);
		if (result.created) {
			createdPath = worktreePath;
			await runWorktreeSetupScript({
				parentSession: session,
				mainRepoPath: checkout,
				worktreePath,
				branchName: branch,
				sshRemoteId,
			});
		}
		moved = await changeConversationFolder(sessionId, worktreePath, { checkout, branch });
		return moved;
	} catch (error) {
		return fail(ipcErrorMessage(error));
	} finally {
		setMoving(sessionId, false);
		// Another thread that asked for the same branch works there now.
		const adopted = useSessionStore.getState().sessions.some((s) => s.cwd === createdPath);
		if (createdPath && !moved && !adopted) await discardUnusedWorktree(createdPath, sshRemoteId);
	}
}
