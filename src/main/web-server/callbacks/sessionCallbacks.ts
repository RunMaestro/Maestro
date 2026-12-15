import { sameCurrentTurnCursor } from '../../../shared/currentTurn';
import { getPendingQuestionsSnapshot } from '../../permission-relay/registry';
import { nativeCurrentTurns } from '../../pianola/current-turn';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import type { Group } from '../../../shared/types';
import { asThinkingMode } from '../../../shared/types';
import { getSessionIdsBusyWithCli } from '../../../shared/cli-activity';
import { isAgentBusy, isAiTabProcessActive } from '../../utils/agent-busy';
import { isAiTabRetryPending } from '../../utils/ai-tab-retry-state';
import { isImageRef, resolveToDataUrlSync } from '../../storage/session-image-store';
import { findStoredAiTab } from '../../stores/deferred-session-content';
import { filterLiveAgents } from '../../../shared/agentVisibility';
import {
	HOSTED_AGENTS_SETTING,
	hostedPointer,
	isStationPointer,
	type LiftedToPointer,
} from '../../../shared/maestro-lib/agents/lift-pointer';
import { getPeerMirrorService } from '../../federation';
import { readHostingSwitches } from '../../federation/hosting-gate';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../shared/federationCommands';
import { getAutoRunStateTracker } from '../../autorun/autorun-state-tracker';
import type {
	DesktopTabEntry,
	DesktopSessionsSnapshot,
	DesktopStripTabEntry,
} from '../../../shared/desktopTabs';
import type {
	GetSessionHistoryOptions,
	SessionHistoryMessage,
	SessionHistoryResult,
} from '../types';
import { tabStripSlotKeys, tabStripVisibility } from '../../../shared/tabStripMembership';

type HistoryRole = SessionHistoryMessage['role'];

const HISTORY_ROLE_OF_SOURCE: Readonly<Record<string, HistoryRole>> = {
	user: 'user',
	ai: 'assistant',
	stdout: 'assistant',
	thinking: 'thinking',
	tool: 'tool',
	system: 'system',
	error: 'error',
	stderr: 'error',
};

/**
 * A tab's log entries as `session show` prints them, after its `--since` and `--tail` filters.
 * The same for a local tab's stored logs and a hosted tab's transcript read from its host.
 */
export function sessionHistoryMessages(
	rawLogs: ReadonlyArray<Record<string, any>>,
	tabId: string,
	options?: Pick<GetSessionHistoryOptions, 'sinceMs' | 'tail'>
): SessionHistoryMessage[] {
	let logs = rawLogs;
	if (options?.sinceMs !== undefined) {
		const cutoff = options.sinceMs;
		logs = logs.filter((l) => typeof l.timestamp === 'number' && l.timestamp > cutoff);
	}
	if (options?.tail !== undefined && options.tail >= 0) {
		// `slice(-0)` is identical to `slice(0)` (because `-0 === 0`), which would silently
		// return the full transcript when the caller asked for zero messages. Compute the
		// start index explicitly so `tail: 0` yields `[]`.
		logs = logs.slice(Math.max(logs.length - options.tail, 0));
	}
	return logs.map((l) => {
		const source = typeof l.source === 'string' ? l.source : 'unknown';
		const tsMs = typeof l.timestamp === 'number' ? l.timestamp : 0;
		return {
			id: typeof l.id === 'string' ? l.id : `${tabId}-${tsMs}`,
			role: HISTORY_ROLE_OF_SOURCE[source] ?? 'unknown',
			source,
			content: typeof l.text === 'string' ? l.text : '',
			timestamp: new Date(tsMs).toISOString(),
		};
	});
}

/** `session show`'s answer for one tab of an agent. */
function historyResult(
	agent: StoredSession,
	tab: Record<string, any>,
	messages: SessionHistoryMessage[]
): SessionHistoryResult {
	return {
		tabId: tab.id,
		sessionId: tab.id,
		agentId: agent.id,
		agentSessionId: typeof tab.agentSessionId === 'string' ? tab.agentSessionId : null,
		projectPath: typeof agent.cwd === 'string' ? agent.cwd : undefined,
		messages,
	};
}

/**
 * A hosted tab's transcript, read from its host through the peer mirror (the newest `tail`
 * entries; without one, the mirror's default window). Throws when the host is not connected.
 */
async function readHostedTabLogs(
	pointer: LiftedToPointer,
	tabId: string,
	tail: number | undefined
): Promise<Array<Record<string, any>>> {
	const service = getPeerMirrorService();
	if (!service) throw new Error(FEDERATION_NOT_RUNNING_MESSAGE);
	const peer = pointer.stationRemoteId ? { remoteId: pointer.stationRemoteId } : pointer.peer;
	const logs = await service.transcript(peer, pointer.agentId, tabId, { tail });
	return logs as unknown as Array<Record<string, any>>;
}

export function registerSessionCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'sessionsStore' | 'groupsStore' | 'getProcessManager'> &
		Partial<Pick<WebServerFactoryDependencies, 'settingsStore'>>
): void {
	const { sessionsStore, groupsStore, getProcessManager, settingsStore } = deps;

	// Live agents only: a dormant Pianola (flag off) is neither listed nor
	// targetable from the web client.
	const readLiveSessions = (): StoredSession[] =>
		filterLiveAgents(
			sessionsStore.get<StoredSession[]>('sessions', []),
			settingsStore?.get('encoreFeatures')
		);

	server.registerCallbacks({
		getSessions: (hostRoster) => {
			const live = readLiveSessions();
			const sessions = hostRoster ? live.filter((s) => !isStationPointer(s.liftedTo)) : live;
			const groups = groupsStore.get<Group[]>('groups', []);
			const groupById = new Map<string, Group>();
			for (const g of groups) groupById.set(g.id, g);
			const cliBusySessionIds = getSessionIdsBusyWithCli();
			const processManager = getProcessManager();
			return sessions.map((s) => {
				// Find the group for this session in O(1)
				const group = s.groupId ? (groupById.get(s.groupId) ?? null) : null;

				// Extract last AI response for mobile preview (first 3 lines, max 500 chars)
				// Use active tab's logs as the source of truth
				let lastResponse = null;
				const activeTab = s.aiTabs?.find((t: any) => t.id === s.activeTabId) || s.aiTabs?.[0];
				const tabLogs = activeTab?.logs || [];
				if (tabLogs.length > 0) {
					// Find the last stdout/stderr entry from the AI (not user messages)
					// Note: 'thinking' logs are already excluded since they have a distinct source type
					let lastAiLog: any = undefined;
					for (let i = tabLogs.length - 1; i >= 0; i--) {
						const candidate = tabLogs[i];
						if (candidate.source === 'stdout' || candidate.source === 'stderr') {
							lastAiLog = candidate;
							break;
						}
					}
					if (lastAiLog && lastAiLog.text) {
						const fullText: string = lastAiLog.text;
						// Get first 3 lines or 500 chars, whichever is shorter, without splitting the whole text
						let cut = fullText.length;
						let nlPos = -1;
						for (let line = 0; line < 3; line++) {
							nlPos = fullText.indexOf('\n', nlPos + 1);
							if (nlPos === -1 || nlPos >= 501) break;
							if (line === 2) cut = nlPos;
						}
						let previewText: string;
						if (cut > 500) {
							previewText = fullText.slice(0, 497) + '...';
						} else if (cut < fullText.length) {
							previewText = fullText.slice(0, cut) + '...';
						} else {
							previewText = fullText;
						}
						lastResponse = {
							text: previewText,
							timestamp: lastAiLog.timestamp,
							source: lastAiLog.source,
							fullLength: fullText.length,
						};
					}
				}

				// Map aiTabs to web-safe format (strip logs to reduce payload)
				const aiTabs =
					s.aiTabs?.map((tab: any) => ({
						id: tab.id,
						agentSessionId: tab.agentSessionId || null,
						name: tab.name || null,
						origin: tab.origin,
						starred: tab.starred || false,
						inputValue: tab.inputValue || '',
						usageStats: tab.usageStats || null,
						createdAt: tab.createdAt,
						state: tab.state || 'idle',
						thinkingStartTime: tab.thinkingStartTime || null,
						// Whether this desktop's own retry holds the tab's failed turn: a Federation client
						// reads it, not the transcript's retry card alone, which outlives a retry lost to a
						// restart (R56).
						retryPending: isAiTabRetryPending(s.id, tab.id),
						// What a delete removed from the tab: a Federation client drops these entries from the
						// copy it drew, which a transcript read (a bounded tail) cannot tell it.
						...(Array.isArray(tab.deletedEntryIds) && tab.deletedEntryIds.length > 0
							? { deletedEntryIds: tab.deletedEntryIds }
							: {}),
						hasUnread: tab.hasUnread ?? false,
					})) || [];

				return {
					id: s.id,
					name: s.name,
					toolType: s.toolType,
					state: isAgentBusy(s, processManager, cliBusySessionIds) ? 'busy' : s.state,
					inputMode: s.inputMode,
					cwd: s.cwd,
					// Claude token-source selection, so web-initiated group chat
					// participants honor the maestro-p TUI / API / dynamic choice.
					enableMaestroP: s.enableMaestroP,
					maestroPMode: s.maestroPMode,
					maestroPPath: s.maestroPPath,
					groupId: s.groupId || null,
					groupName: group?.name || null,
					groupEmoji: group?.emoji || null,
					usageStats: s.usageStats || null,
					lastResponse,
					agentSessionId: s.agentSessionId || null,
					thinkingStartTime: s.thinkingStartTime || null,
					aiTabs,
					activeTabId: s.activeTabId || (aiTabs.length > 0 ? aiTabs[0].id : undefined),
					bookmarked: s.bookmarked || false,
					// Worktree subagent support
					parentSessionId: s.parentSessionId || null,
					worktreeBranch: s.worktreeBranch || null,
					isGitRepo: s.isGitRepo ?? false,
					worktreeBasePath: s.worktreeConfig?.basePath || null,
					// Auto Run folder - exposes the session's configured `.maestro/`
					// playbook folder to web clients so the folder picker can show
					// the current selection.
					autoRunFolderPath: s.autoRunFolderPath || null,
				};
			});
		},

		// `maestro-cli session list` - flatten all open AI tabs into addressable
		// entries. Reads straight from the persisted session store, then reconciles
		// it with live managed-process and CLI-activity evidence.
		listDesktopSessions: () => {
			const capturedAt = Date.now();
			const pendingQuestions = getPendingQuestionsSnapshot();
			const sessions = readLiveSessions();
			const byId = new Map(sessions.map((session) => [session.id, session]));
			const processManager = getProcessManager();
			let complete = !!processManager;
			// Resolved once: this used to be a per-agent call that re-read and
			// re-parsed the CLI activity file on every iteration.
			const cliBusySessionIds = getSessionIdsBusyWithCli();
			const entries: DesktopTabEntry[] = [];
			const owners = sessions.map((s) => ({
				id: s.id,
				cwd: s.cwd,
				parentSessionId: typeof s.parentSessionId === 'string' ? s.parentSessionId : null,
				groupId: typeof s.groupId === 'string' && s.groupId ? s.groupId : null,
				isPianola: s.isPianola === true,
				remote: !!s.sshRemoteId || !!s.sshRemote || s.sessionSshRemoteConfig?.enabled === true,
			}));
			const stripTabs: DesktopStripTabEntry[] = [];
			for (const s of sessions) {
				if (s.aiTabs != null && !Array.isArray(s.aiTabs)) complete = false;
				const aiTabs = (s.aiTabs as Array<Record<string, any>> | undefined) ?? [];
				const slots = tabStripSlotKeys(s);
				const cliBusy = cliBusySessionIds.has(s.id);
				// Auto Run owns its agent between process turns too. Never resume
				// its parked/stopping work through a conversational scope reply.
				const autoRun = getAutoRunStateTracker().getState(s.id);
				const ancestors: NonNullable<
					import('../../../shared/desktopTabs').DesktopTabEntry['supervision']
				>['ancestors'] = [];
				const seen = new Set([s.id]);
				let parentId = typeof s.parentSessionId === 'string' ? s.parentSessionId : null;
				let lineageComplete = true;
				while (parentId) {
					const parent = byId.get(parentId);
					if (!parent || seen.has(parentId) || ancestors.length >= 100) {
						lineageComplete = false;
						break;
					}
					seen.add(parentId);
					ancestors.push({
						id: parent.id,
						groupId: typeof parent.groupId === 'string' && parent.groupId ? parent.groupId : null,
						cwd: parent.cwd,
						parentSessionId:
							typeof parent.parentSessionId === 'string' ? parent.parentSessionId : null,
						isPianola: parent.isPianola === true,
						remote:
							!!parent.sshRemoteId ||
							!!parent.sshRemote ||
							parent.sessionSshRemoteConfig?.enabled === true,
					});
					parentId = typeof parent.parentSessionId === 'string' ? parent.parentSessionId : null;
				}
				const orderedAiTabIds = new Set(
					((s.unifiedTabOrder as Array<{ type?: string; id?: string }> | undefined) ?? [])
						.filter((ref) => ref?.type === 'ai')
						.map((ref) => ref.id)
				);
				for (const tab of aiTabs) {
					if (!tab || typeof tab.id !== 'string') {
						complete = false;
						continue;
					}
					const logs = Array.isArray(tab.logs) ? tab.logs : [];
					const lastLog = logs[logs.length - 1];
					const isActiveTab = tab.id === s.activeTabId;
					const managedProcessActive = isAiTabProcessActive(
						processManager,
						s.id,
						tab.id,
						isActiveTab
					);
					const processActive = managedProcessActive || (isActiveTab && cliBusy);
					const state =
						tab.state === 'busy' || processActive
							? ('busy' as const)
							: tab.state === 'idle'
								? ('idle' as const)
								: ('unknown' as const);
					entries.push({
						tabId: tab.id,
						sessionId: tab.id,
						agentId: s.id,
						agentName: s.name,
						toolType: s.toolType,
						name: typeof tab.name === 'string' ? tab.name : null,
						agentSessionId: typeof tab.agentSessionId === 'string' ? tab.agentSessionId : null,
						state,
						createdAt: typeof tab.createdAt === 'number' ? tab.createdAt : 0,
						starred: tab.starred === true,
						active: isActiveTab,
						hasUnread: tab.hasUnread === true,
						// Same rule as the renderer's `isAiTabHidden`: the tab bar draws no
						// chip for a hidden (consult) tab.
						hidden: tab.hidden === true,
						inTabOrder: orderedAiTabIds.has(tab.id),
						visibility: tabStripVisibility('ai', tab, slots),
						saveToHistory: tab.saveToHistory === true,
						readOnly: tab.readOnlyMode === true,
						thinking: asThinkingMode(tab.showThinking) ?? 'off',
						// `null` (not `false`) is the honest answer for the three
						// inheriting fields: the tab has no override and follows the
						// agent's model/effort or the global enter-to-send setting.
						model: typeof tab.customModel === 'string' ? tab.customModel : null,
						effort: typeof tab.customEffort === 'string' ? tab.customEffort : null,
						enterToSend: typeof tab.enterToSend === 'boolean' ? tab.enterToSend : null,
						supervision: {
							cwd: s.cwd,
							parentSessionId: typeof s.parentSessionId === 'string' ? s.parentSessionId : null,
							groupId: typeof s.groupId === 'string' && s.groupId ? s.groupId : null,
							ancestors,
							lineageComplete,
							isPianola: s.isPianola === true,
							remote:
								!!s.sshRemoteId || !!s.sshRemote || s.sessionSshRemoteConfig?.enabled === true,
							errorPaused: s.agentErrorPaused === true,
							paused:
								s.agentErrorPaused === true ||
								!!tab.agentError ||
								!!tab.wizardState?.isActive ||
								autoRun?.isRunning === true ||
								autoRun?.errorPaused === true ||
								autoRun?.isStopping === true,
							// CLI activity is agent-scoped; do not infer which sibling
							// tab is safe to address from its selected-tab status.
							busy: managedProcessActive || cliBusy,
							nativeQuestion: (() => {
								if (!managedProcessActive || cliBusy || s.toolType !== 'claude-code')
									return undefined;
								const turn = nativeCurrentTurns.read(
									{
										agentId: s.id,
										tabId: tab.id,
										createdAt: tab.createdAt,
										provider: s.toolType,
										agentSessionId: tab.agentSessionId ?? null,
										open: true,
									},
									undefined,
									false
								);
								const question = pendingQuestions.get(`${s.id}-ai-${tab.id}`);
								return turn.status === 'complete' &&
									question &&
									sameCurrentTurnCursor(question.cursor, turn.cursor)
									? question
									: undefined;
							})(),
							consult: !!tab.consultOrigin,
							ephemeral: tab.quickChat === true && tab.hidden === true,
							currentTurn: (() => {
								const { messages: _messages, ...observation } = nativeCurrentTurns.read(
									{
										agentId: s.id,
										tabId: tab.id,
										createdAt: tab.createdAt,
										provider: s.toolType,
										agentSessionId: tab.agentSessionId ?? null,
										open: true,
									},
									undefined,
									false
								);
								return observation;
							})(),
							cursorAvailable:
								Array.isArray(tab.logs) &&
								(!lastLog || (typeof lastLog.id === 'string' && lastLog.id.length > 0)),
							cursor:
								lastLog && typeof lastLog.id === 'string' && lastLog.id.length > 0
									? {
											id: lastLog.id,
											count: logs.length,
											textLength: typeof lastLog.text === 'string' ? lastLog.text.length : 0,
										}
									: null,
						},
					});
				}
				// File, browser and terminal tabs, for `session list --type`. Same store,
				// same slot rules, so a count here matches the Usage Dashboard's.
				const stripKinds = [
					['file', s.filePreviewTabs, s.activeFileTabId, 'path'],
					['browser', s.browserTabs, s.activeBrowserTabId, 'url'],
					['terminal', s.terminalTabs, s.activeTerminalTabId, 'cwd'],
				] as const;
				for (const [tabType, tabs, activeId, targetField] of stripKinds) {
					for (const tab of Array.isArray(tabs) ? (tabs as Array<Record<string, any>>) : []) {
						if (!tab || typeof tab.id !== 'string') continue;
						const name =
							tabType === 'browser'
								? (tab.customTitle ?? tab.title ?? null)
								: typeof tab.name === 'string'
									? tab.name
									: null;
						stripTabs.push({
							tabId: tab.id,
							tabType,
							agentId: s.id,
							agentName: s.name,
							name: typeof name === 'string' && name ? name : null,
							target: typeof tab[targetField] === 'string' ? tab[targetField] : null,
							active: tab.id === activeId,
							visibility: tabStripVisibility(tabType, tab, slots),
						});
					}
				}
			}
			return {
				supervisionVersion: 1,
				complete,
				capturedAt,
				owners,
				sessions: entries,
				tabs: stripTabs,
			} satisfies DesktopSessionsSnapshot;
		},

		// `maestro-cli session show <tabId>` - return the tab's conversation
		// history with optional `--since` and `--tail` filters.
		getSessionHistory: (tabId, options) => {
			const sessions = readLiveSessions();
			for (const s of sessions) {
				// A snoozed tab is out of `aiTabs` but still exists: answering
				// TAB_NOT_FOUND for it would make a Pianola watcher retire the target.
				const tab = findStoredAiTab(s, tabId) as Record<string, any> | undefined;
				if (!tab) continue;
				if (options?.currentTurn) {
					if (options.currentTurnInterest !== 'pianola')
						nativeCurrentTurns.observe(s.id, tabId, options.observationClient);
					const currentTurn = nativeCurrentTurns.read(
						{
							agentId: s.id,
							tabId,
							createdAt: tab.createdAt,
							provider: s.toolType,
							agentSessionId: tab.agentSessionId ?? null,
							open: s.aiTabs?.some((open: { id: string }) => open.id === tabId) === true,
						},
						options.expectedCursor,
						true,
						options.deltaBase
					);
					return {
						tabId,
						sessionId: tabId,
						agentId: s.id,
						agentSessionId: tab.agentSessionId ?? null,
						projectPath: s.cwd,
						messages: [],
						currentTurn,
					};
				}
				const logs = (tab.logs as Array<Record<string, any>> | undefined) ?? [];
				return historyResult(s, tab, sessionHistoryMessages(logs, tabId, options));
			}
			return null;
		},

		// `session show` on a hosted agent's tab. Its tabs run on its host, which keeps their
		// transcripts; this machine's record holds only what the Left Bar last drew (often
		// nothing), so read the host's, as the tab itself does (`federation:transcript`).
		getHostedSessionHistory: (tabId, options) => {
			const hostingOn = () =>
				!!settingsStore && readHostingSwitches(settingsStore)[HOSTED_AGENTS_SETTING];
			for (const s of readLiveSessions()) {
				const tab = findStoredAiTab(s, tabId) as Record<string, any> | undefined;
				if (!tab) continue;
				const pointer = hostedPointer({ liftedTo: s.liftedTo }, hostingOn);
				if (!pointer) return null;
				return readHostedTabLogs(pointer, tabId, options?.tail).then((logs) =>
					historyResult(s, tab, sessionHistoryMessages(logs, tabId, options))
				);
			}
			return null;
		},

		// Fetch single session details; optional tabId avoids race conditions.
		// Metadata-only callers pass `{ includeLogs: false }` to avoid resolving
		// relocated screenshot refs synchronously from disk when logs are unused.
		getSessionDetail: (sessionId: string, tabId?: string, options?: { includeLogs?: boolean }) => {
			const sessions = readLiveSessions();
			const session = sessions.find((s) => s.id === sessionId);
			if (!session) return null;

			const includeLogs = options?.includeLogs !== false;
			// Get the requested tab's logs (or active tab if no tabId provided)
			// Tabs are the source of truth for AI conversation history
			// AI logs include thinking and tool entries for UX parity with desktop
			let aiLogs: any[] = [];
			const targetTabId = tabId || session.activeTabId;
			// The provider session id belongs to the tab whose logs are returned. The
			// agent-level field is whichever tab last reported one (Grok and Codex
			// write it on every capture; Claude never does), so reporting it beside
			// another tab's logs names the wrong conversation. A tab whose end-only
			// id has not arrived yet answers null, never a sibling's id.
			let agentSessionId: string | null | undefined = session.agentSessionId;
			if (session.aiTabs && session.aiTabs.length > 0) {
				const targetTab = session.aiTabs.find((t: any) => t.id === targetTabId);
				// If a specific tabId was requested but not found, return empty logs
				// (avoids showing stale history from another tab during new tab creation race)
				if (!targetTab && tabId) {
					aiLogs = [];
					agentSessionId = null;
				} else {
					const resolvedTab = targetTab || session.aiTabs[0];
					agentSessionId =
						typeof resolvedTab?.agentSessionId === 'string' ? resolvedTab.agentSessionId : null;
					if (includeLogs) {
						const rawLogs = resolvedTab?.logs || [];
						// Include thinking and tool logs for UX parity with desktop.
						// Web/mobile clients run in a plain browser and can't load the
						// maestro-image protocol, so resolve any relocated image refs back
						// to inline data URLs for transport (desktop keeps the lean ref).
						aiLogs = rawLogs.map((log: any) => {
							if (!Array.isArray(log?.images) || log.images.length === 0) return log;
							const hasRef = log.images.some((img: unknown) => isImageRef(img as string));
							if (!hasRef) return log;
							return {
								...log,
								images: log.images
									.map((img: string) => resolveToDataUrlSync(img))
									.filter((img: string | null): img is string => img !== null),
							};
						});
					}
				}
			}

			return {
				id: session.id,
				name: session.name,
				toolType: session.toolType,
				state: isAgentBusy(session, getProcessManager()) ? 'busy' : session.state,
				inputMode: session.inputMode,
				cwd: session.cwd,
				aiLogs,
				shellLogs: includeLogs ? session.shellLogs || [] : [],
				usageStats: session.usageStats,
				agentSessionId: agentSessionId ?? undefined,
				isGitRepo: session.isGitRepo,
				activeTabId: targetTabId,
			};
		},
	});
}
