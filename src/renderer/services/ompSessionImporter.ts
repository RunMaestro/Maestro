/**
 * Imports external CLI sessions discovered by `recentSessionsScanner` into
 * Maestro as lightweight Studio conversation threads (`sessionKind: 'conversation'`),
 * binding `agentSessionId` so the next prompt resumes natively and hydrating
 * recent transcript messages into the tab's logs.
 */

import type { LogEntry, Session, ToolType } from '../types';
import { tabHasTranscript } from '../../shared/parkedTranscript';
import type { OmpSessionSyncState, OmpRecentSessionCandidate } from '../../shared/ompWorkbench';
import {
	formatUserFacingBridgeError,
	isBridgeRecoverableReadError,
	withBridgeReadRecovery,
} from '../../shared/bridgeError';
import { writeCachedTabTail } from './webTranscriptCache';
import type { SessionRefreshRequest, SessionRefreshResult } from '../../shared/sessionRefresh';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { updateAiTab, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import {
	externalSyncTabKey,
	selectOmpRuntimeForTab,
	useOmpWorkbenchStore,
} from '../stores/ompWorkbenchStore';
import { notifyToast } from '../stores/notificationStore';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { generateId } from '../utils/ids';
import { focusAiTabInSession } from '../utils/tabHelpers';
import { makeUniqueConversationName, projectFolderDisplayName } from '../utils/studioThreads';
import {
	TRANSCRIPT_RESUME_READ_LIMIT,
	stripSynopsisTurns,
	transcriptMessagesToLogEntries,
	type TranscriptMessage,
} from '../utils/transcriptMessages';
import { gitService } from './git';
import { isWebDesktop } from '../utils/runtimeContext';

/** Smaller initial page over the web-desktop bridge so large external sessions load fast on mobile. */
const WEB_DESKTOP_HYDRATE_READ_LIMIT = 60;
const WEB_DESKTOP_WIDENED_READ_LIMIT = 240;

/** Single-flight deduplication per tabKey so concurrent callers never race or double-read disk. */
const refreshInflightByTab = new Map<string, Promise<SessionRefreshResult>>();

// Deliberately excludes `claude-code` so Claude subscriptions remain on stock CLI/PTY.
const NATIVE_IMPORT_HARNESSES = new Set<string>([
	'omp',
	'pi',
	'antigravity',
	'grok',
	'qwen3-coder',
	'factory-droid',
]);

export interface ExistingImportedMatch {
	maestroSessionId: string;
	tabId: string;
}

export interface ImportRecentSessionsSummary {
	importedIds: string[];
	skippedCount: number;
	focusedSessionId: string | null;
}

/**
 * Find an existing Maestro session + AI tab already bound to this provider session.
 */
export function findExistingThreadForCandidate(
	sessions: ReadonlyArray<Session>,
	candidate: Pick<OmpRecentSessionCandidate, 'provider' | 'sessionId' | 'sourceFilePath'>
): ExistingImportedMatch | null {
	const normSource = candidate.sourceFilePath?.replace(/\\/g, '/').toLowerCase();
	for (const session of sessions) {
		if (session.toolType !== candidate.provider) continue;
		for (const tab of session.aiTabs ?? []) {
			if (!tab.agentSessionId) continue;
			if (tab.agentSessionId === candidate.sessionId) {
				return { maestroSessionId: session.id, tabId: tab.id };
			}
			// Warm OMP/Pi RPC tabs bind `agentSessionId` to the `.jsonl` file path.
			if (normSource && tab.agentSessionId.replace(/\\/g, '/').toLowerCase() === normSource) {
				return { maestroSessionId: session.id, tabId: tab.id };
			}
		}
	}
	return null;
}

/**
 * Focus an already-imported Maestro thread and its matching AI tab.
 */
export function focusExistingImportedThread(match: ExistingImportedMatch): void {
	const store = useSessionStore.getState();
	store.setSessions((prev) =>
		prev.map((s) => (s.id === match.maestroSessionId ? focusAiTabInSession(s, match.tabId) : s))
	);
	useGroupChatStore.getState().setActiveGroupChatId(null);
	store.setActiveSessionId(match.maestroSessionId);
	useUIStore.getState().setActiveFocus('main');
	const targetSession = store.sessions.find((s) => s.id === match.maestroSessionId);
	const targetTab = targetSession?.aiTabs?.find((t) => t.id === match.tabId);
	const isDeferred = Boolean(targetSession?.deferredContent?.tabIds.includes(match.tabId));
	if (targetTab && !isDeferred && !tabHasTranscript(targetTab) && targetTab.agentSessionId) {
		void refreshTabFromExternalSession(match.maestroSessionId, match.tabId, { silent: true });
	}
}

async function hydrateCandidateLogs(candidate: OmpRecentSessionCandidate): Promise<LogEntry[]> {
	const readLimit = isWebDesktop() ? WEB_DESKTOP_HYDRATE_READ_LIMIT : TRANSCRIPT_RESUME_READ_LIMIT;

	// 1. Fast tail reader for OMP and Pi when we already know the exact `.jsonl` file path.
	if (candidate.sourceFilePath && (candidate.provider === 'pi' || candidate.provider === 'omp')) {
		try {
			const raw = await window.maestro?.ompWorkbench?.readRecentTranscript({
				filePath: candidate.sourceFilePath,
				limit: readLimit,
			});
			if (raw && raw.length > 0) {
				return raw.map((msg, idx) => ({
					id:
						msg.uuid ||
						`imported-${candidate.sessionId}-${msg.timestamp}-${msg.role}-${msg.content.length}-${idx}`,
					timestamp: msg.timestamp,
					source: msg.role === 'user' ? ('user' as const) : ('stdout' as const),
					text: msg.content,
				}));
			}
		} catch (err) {
			// Propagate recoverable bridge transport drops so withBridgeReadRecovery retries them.
			if (isBridgeRecoverableReadError(err)) throw err;
			console.warn('[ompSessionImporter] readRecentTranscript failed:', candidate.provider, err);
		}
	}

	// 2. Registered AgentSessionStorage backend (Antigravity, Claude Code, Codex, Grok, OMP fallback, etc.)
	if (candidate.provider !== 'pi') {
		try {
			// Antigravity's tail reader already widens automatically for tool-heavy runs,
			// so ask once for a balanced window instead of paying two sequential roundtrips.
			const initialLimit = isWebDesktop() && candidate.provider === 'antigravity' ? 120 : readLimit;
			let res = await window.maestro?.agentSessions?.read(
				candidate.provider,
				candidate.cwd,
				candidate.sessionId,
				{ offset: 0, limit: initialLimit, omitToolUse: true }
			);
			let entries =
				res?.messages && res.messages.length > 0
					? transcriptMessagesToLogEntries(stripSynopsisTurns(res.messages as TranscriptMessage[]))
					: [];
			// Tool-heavy sessions on non-Antigravity providers can still have sparse text
			// in the tail; widen once on mobile when fewer than 16 visible messages survived.
			if (
				isWebDesktop() &&
				candidate.provider !== 'antigravity' &&
				entries.length < 16 &&
				res?.hasMore &&
				initialLimit < WEB_DESKTOP_WIDENED_READ_LIMIT
			) {
				res = await window.maestro?.agentSessions?.read(
					candidate.provider,
					candidate.cwd,
					candidate.sessionId,
					{ offset: 0, limit: WEB_DESKTOP_WIDENED_READ_LIMIT, omitToolUse: true }
				);
				if (res?.messages && res.messages.length > 0) {
					entries = transcriptMessagesToLogEntries(
						stripSynopsisTurns(res.messages as TranscriptMessage[])
					);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		} catch (err) {
			// Propagate recoverable bridge transport drops so withBridgeReadRecovery retries them.
			if (isBridgeRecoverableReadError(err)) throw err;
			console.warn('[ompSessionImporter] agentSessions.read failed:', candidate.provider, err);
		}
	}

	return [];
}

/**
 * Import one or more discovered CLI sessions into Maestro as Studio threads.
 * Focuses the most recently active imported thread and persists immediately.
 */
export async function importRecentSessionsAsThreads(
	candidates: ReadonlyArray<OmpRecentSessionCandidate>
): Promise<ImportRecentSessionsSummary> {
	if (candidates.length === 0) {
		return { importedIds: [], skippedCount: 0, focusedSessionId: null };
	}

	const settings = useSettingsStore.getState();
	const currentSessions = useSessionStore.getState().sessions;

	// Partition into new vs already-present
	const toImport: OmpRecentSessionCandidate[] = [];
	let skippedCount = 0;
	let firstExistingMatch: ExistingImportedMatch | null = null;
	for (const candidate of candidates) {
		const existing = findExistingThreadForCandidate(currentSessions, candidate);
		if (existing) {
			skippedCount += 1;
			if (!firstExistingMatch) firstExistingMatch = existing;
		} else {
			toImport.push(candidate);
		}
	}

	if (toImport.length === 0) {
		if (firstExistingMatch) {
			focusExistingImportedThread(firstExistingMatch);
			const existingSession = currentSessions.find(
				(s) => s.id === firstExistingMatch?.maestroSessionId
			);
			const existingTab = existingSession?.aiTabs?.find((t) => t.id === firstExistingMatch?.tabId);
			if (existingTab && !tabHasTranscript(existingTab) && existingTab.agentSessionId) {
				void refreshTabFromExternalSession(
					firstExistingMatch.maestroSessionId,
					firstExistingMatch.tabId
				);
				return {
					importedIds: [],
					skippedCount,
					focusedSessionId: firstExistingMatch.maestroSessionId,
				};
			}
		}
		notifyToast({
			type: 'info',
			title: 'Import Sessions',
			message:
				skippedCount === 1
					? 'That session is already open in Maestro.'
					: 'All selected sessions are already in Maestro.',
		});
		return {
			importedIds: [],
			skippedCount,
			focusedSessionId: firstExistingMatch?.maestroSessionId ?? null,
		};
	}

	// Probe git status once per unique working directory
	const uniqueCwds = [...new Set(toImport.map((c) => c.cwd))];
	const gitByCwd = new Map<string, boolean>();
	await Promise.all(
		uniqueCwds.map(async (cwd) => {
			const isRepo = await gitService.isRepo(cwd).catch(() => false);
			gitByCwd.set(cwd, isRepo);
		})
	);

	// Hydrate transcripts in parallel
	const hydratedLogs = await Promise.all(toImport.map((c) => hydrateCandidateLogs(c)));

	// Re-read fresh store state after async I/O to avoid duplicates or name collisions
	const freshSessions = useSessionStore.getState().sessions;
	const existingNamePool: Array<Pick<Session, 'id' | 'name'>> = [...freshSessions];
	const createdRecords: Session[] = [];

	for (let i = 0; i < toImport.length; i++) {
		const candidate = toImport[i];
		if (findExistingThreadForCandidate(freshSessions, candidate)) {
			skippedCount += 1;
			continue;
		}
		const toolType = candidate.provider as ToolType;
		const baseTitle =
			candidate.title?.trim() || projectFolderDisplayName(candidate.cwd) || 'Imported thread';
		const uniqueName = makeUniqueConversationName(existingNamePool, baseTitle);
		const newId = generateId();
		existingNamePool.push({ id: newId, name: uniqueName });

		const createdAt = candidate.createdAt || candidate.modifiedAt || Date.now();
		const skeleton = buildNewAgentRecord(
			{
				id: newId,
				name: uniqueName,
				toolType,
				cwd: candidate.cwd,
				sessionKind: 'conversation',
				saveToHistory: settings.defaultSaveToHistory,
				showThinking: settings.defaultShowThinking,
			},
			{ generateId, now: createdAt }
		);

		const logs = hydratedLogs[i] ?? [];
		// OMP and Pi RPC `switch_session` expect the full `.jsonl` session file path.
		const boundSessionId =
			(toolType === 'omp' || toolType === 'pi') && candidate.sourceFilePath
				? candidate.sourceFilePath
				: candidate.sessionId;
		const initialTab = {
			...skeleton.aiTabs[0],
			agentSessionId: boundSessionId,
			name: uniqueName,
			logs,
			createdAt,
		};

		const record: Session = {
			...skeleton,
			toolType,
			isGitRepo: gitByCwd.get(candidate.cwd) ?? false,
			aiPid: 0,
			claudeInteractive: newAgentClaudeInteractive(toolType),
			aiTabs: [initialTab],
			activeTabId: initialTab.id,
			...(NATIVE_IMPORT_HARNESSES.has(toolType) ? { harnessControlMode: 'native' as const } : {}),
		};
		createdRecords.push(record);
	}

	if (createdRecords.length === 0) {
		return { importedIds: [], skippedCount, focusedSessionId: null };
	}

	const sessionStore = useSessionStore.getState();
	sessionStore.setSessions((prev) => [...createdRecords, ...prev]);
	useGroupChatStore.getState().setActiveGroupChatId(null);
	sessionStore.setActiveSessionId(createdRecords[0].id);
	useUIStore.getState().setActiveFocus('main');
	void flushSessionPersistenceNow();

	const count = createdRecords.length;
	notifyToast({
		type: 'success',
		title: 'Imported Sessions',
		message:
			count === 1
				? `Imported "${createdRecords[0].name}" as a thread.`
				: `Imported ${count} sessions as threads${skippedCount > 0 ? ` (${skippedCount} already in Maestro)` : ''}.`,
	});

	return {
		importedIds: createdRecords.map((r) => r.id),
		skippedCount,
		focusedSessionId: createdRecords[0].id,
	};
}

/**
 * Refresh an active Maestro tab after external CLI turns modified its backing
 * session on disk:
 * 1. Resets any resident warm process so the next Maestro turn reloads fresh state.
 * 2. Re-reads the latest conversation transcript from disk into `tab.logs`.
 * 3. Re-baselines the sync fingerprint so the drift indicator clears cleanly.
 */
export async function refreshTabFromExternalSession(
	maestroSessionId: string,
	tabId: string,
	options?: RefreshTabOptions
): Promise<boolean> {
	return (await refreshTabWithResult(maestroSessionId, tabId, options)).success;
}

/**
 * Answer one `refresh_session` (`maestro-cli tab refresh`). An explicit refresh, like the menu
 * item, but the caller gets the outcome, so nothing is raised on the user's screen.
 */
export function runRemoteSessionRefresh(
	request: SessionRefreshRequest
): Promise<SessionRefreshResult> {
	return refreshTabWithResult(request.sessionId, request.tabId, { suppressToasts: true });
}

interface RefreshTabOptions {
	/** A background sync: no toasts, and a warm process survives unless messages arrived. */
	silent?: boolean;
	/** An explicit refresh whose caller reports the outcome itself. */
	suppressToasts?: boolean;
	prefetchedDiskState?: OmpSessionSyncState;
}

function refreshTabWithResult(
	maestroSessionId: string,
	tabId: string,
	options?: RefreshTabOptions
): Promise<SessionRefreshResult> {
	const tabKey = externalSyncTabKey(maestroSessionId, tabId);
	const existingFlight = refreshInflightByTab.get(tabKey);
	if (existingFlight) return existingFlight;

	const flight = refreshTabFromExternalSessionInner(maestroSessionId, tabId, options).finally(
		() => {
			if (refreshInflightByTab.get(tabKey) === flight) {
				refreshInflightByTab.delete(tabKey);
			}
		}
	);
	refreshInflightByTab.set(tabKey, flight);
	return flight;
}

const REFRESH_BUSY_MESSAGE = 'Wait for the current turn to finish before refreshing from disk.';

/** The host's `reason` codes, in words. */
const REFRESH_FAILURE_MESSAGES: Record<string, string> = {
	busy: REFRESH_BUSY_MESSAGE,
	stale: 'The tab changed while its session was being read. Try again.',
	'not-found': 'Maestro has no saved provider session for this tab yet.',
	'ambiguous-overlap':
		'External transcript diverged too far to safely merge without losing history.',
};

function refreshFailureMessage(result: { ambiguous: boolean; reason?: string }): string {
	const reason = result.ambiguous ? 'ambiguous-overlap' : result.reason;
	if (!reason) return 'No messages were found on disk for this session.';
	return REFRESH_FAILURE_MESSAGES[reason] ?? `Could not read the session on disk (${reason}).`;
}

function refreshFailure(error: string): SessionRefreshResult {
	return { success: false, error };
}

async function refreshTabFromExternalSessionInner(
	maestroSessionId: string,
	tabId: string,
	options?: RefreshTabOptions
): Promise<SessionRefreshResult> {
	const silent = Boolean(options?.silent);
	const showToasts = !silent && !options?.suppressToasts;
	const sessionStore = useSessionStore.getState();
	const session = sessionStore.sessions.find((s) => s.id === maestroSessionId);
	const tab = session?.aiTabs?.find((t) => t.id === tabId);
	if (!session || !tab) return refreshFailure('That tab is no longer open.');
	if (!tab.agentSessionId) {
		return refreshFailure('This tab has no provider session yet, so there is nothing to refresh.');
	}
	if (session.deferredContent?.tabIds.includes(tabId)) {
		return refreshFailure('The conversation in this tab is still loading.');
	}

	const expectedAgentSessionId = tab.agentSessionId;
	if (tab.state === 'busy') {
		if (showToasts) {
			notifyToast({ type: 'info', title: 'Session Busy', message: REFRESH_BUSY_MESSAGE });
		}
		return refreshFailure(REFRESH_BUSY_MESSAGE);
	}

	const tabKey = externalSyncTabKey(maestroSessionId, tabId);
	const wbStore = useOmpWorkbenchStore.getState();
	wbStore.setTabSyncRefreshing(tabKey, true);

	try {
		// Delegate refresh to the host-authoritative IPC so main reads the external
		// provider store directly, merges safely without truncating history, persists
		// into sessionsStore (never dropped by keepHostTabLogs), and broadcasts the
		// updated transcript to desktop and all web/mobile clients.
		const result = await withBridgeReadRecovery(
			() =>
				window.maestro?.ompWorkbench?.refreshExternalSession({
					sessionId: maestroSessionId,
					tabId,
					prefetchedDiskState: options?.prefetchedDiskState,
				}) ??
				Promise.resolve({
					ok: false,
					changed: false,
					ambiguous: false,
					messageCount: 0,
				})
		);

		const latestSession = useSessionStore
			.getState()
			.sessions.find((s) => s.id === maestroSessionId);
		const latestTab = latestSession?.aiTabs?.find((t) => t.id === tabId);
		if (
			!latestSession ||
			!latestTab ||
			latestTab.agentSessionId !== expectedAgentSessionId ||
			latestSession.deferredContent?.tabIds.includes(tabId)
		) {
			return refreshFailure(REFRESH_FAILURE_MESSAGES.stale);
		}
		if (latestTab.state === 'busy') {
			return refreshFailure(REFRESH_BUSY_MESSAGE);
		}

		const logsChanged = result.changed;
		if (result.changed && Array.isArray(result.logs) && result.logs.length > 0) {
			const authoritativeLogs = result.logs as LogEntry[];
			if (isWebDesktop()) {
				writeCachedTabTail(maestroSessionId, tabId, authoritativeLogs);
			}
			updateAiTab(maestroSessionId, tabId, (t) =>
				t.state !== 'busy' && t.agentSessionId === expectedAgentSessionId
					? { ...t, logs: authoritativeLogs }
					: t
			);
		}

		// Only close a resident warm RPC/ACP child when an explicit manual refresh ran
		// OR genuine new messages were detected (never kill warm sessions on WAL checkpoints).
		const residentWarm = Boolean(
			selectOmpRuntimeForTab(useOmpWorkbenchStore.getState().sessions, maestroSessionId, tabId)
				?.warm
		);
		if (residentWarm && (logsChanged || !silent) && NATIVE_IMPORT_HARNESSES.has(session.toolType)) {
			await window.maestro?.ompWorkbench?.closeWarmSession(tabId).catch(() => false);
		}

		// Only advance the sync baseline after a confirmed non-ambiguous host refresh.
		if (result.ok && !result.ambiguous && result.diskState?.found) {
			useOmpWorkbenchStore
				.getState()
				.recordSessionSyncCheck(tabKey, expectedAgentSessionId, result.diskState, true);
		}

		if (!result.ok || result.ambiguous) {
			const message = refreshFailureMessage(result);
			if (showToasts) notifyToast({ type: 'warning', title: 'Refresh Skipped', message });
			return refreshFailure(message);
		}
		if (showToasts) {
			notifyToast({
				type: 'success',
				title: 'Session Refreshed',
				message:
					result.messageCount > 0
						? `Reloaded ${result.messageCount} messages from disk.`
						: 'Checked session on disk.',
			});
		}
		return { success: true, changed: result.changed, messageCount: result.messageCount };
	} catch (error) {
		const message = formatUserFacingBridgeError(error, 'Could not reload session from disk.');
		if (showToasts) notifyToast({ type: 'error', title: 'Refresh Failed', message });
		return refreshFailure(message);
	} finally {
		useOmpWorkbenchStore.getState().setTabSyncRefreshing(tabKey, false);
	}
}
