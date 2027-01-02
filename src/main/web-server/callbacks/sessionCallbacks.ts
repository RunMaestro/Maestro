import { inspectTabProvider, tabModelSourceSpec } from '../../../shared/desktopTabs';
import { createHash, randomBytes } from 'node:crypto';
import { sameCurrentTurnCursor } from '../../../shared/currentTurn';
import { getPendingQuestionsSnapshot } from '../../permission-relay/registry';
import { nativeCurrentTurns } from '../../pianola/current-turn';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import { activeAutoDrive } from '../../../shared/autoDrive';
import type { Group } from '../../../shared/types';
import { asThinkingMode } from '../../../shared/types';
import { isCodexCyberAccessProgram } from '../../../shared/codexCyberAccess';
import { getCliBusyFingerprint, getSessionIdsBusyWithCli } from '../../../shared/cli-activity';
import {
	isAiTabProcessActive,
	reportedAgentState,
	reportedAiTabState,
} from '../../utils/agent-busy';
import { isAiTabRetryPending } from '../../utils/ai-tab-retry-state';
import { getHeadlessAgentActivity } from '../../utils/headless-agent-activity';
import { isImageRef, resolveToDataUrlSync } from '../../storage/session-image-store';
import { withStoredTranscriptSync } from '../../storage/parked-transcript-store';
import {
	PARKED_TRANSCRIPT_UNREADABLE,
	isTranscriptParked,
	readParkedTranscript,
	type ParkableTab,
} from '../../../shared/parkedTranscript';
import { trimPersistedLogs } from '../../../shared/deferredSessionContent';
import { findStoredAiTab } from '../../stores/deferred-session-content';
import { getDeferredStoreWriteRevision, onDeferredStoreWrite } from '../../stores/deferred-writes';
import { filterLiveAgents } from '../../../shared/agentVisibility';
import { runsOverSsh } from '../../../shared/executionTarget';
import {
	HOSTED_AGENTS_SETTING,
	hostedPointer,
	isStationPointer,
	readLiftedTo,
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
import {
	lastLogTimestamp,
	toSessionHistoryMessages,
	type HistoryLog,
	type LiveTabHistory,
} from '../../../shared/sessionHistoryMessages';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { requestFromRenderer } from './remoteRequest';

/** Where an agent runs, for Pianola: here, here through ssh, or hosted on another Maestro. */
const ownerPlace = (
	session: Record<string, any>,
	hostingOn = false
): { remote: boolean; ssh?: true; hosted?: true } => {
	const hosted = hostedPointer({ liftedTo: session.liftedTo }, hostingOn) !== undefined;
	return {
		remote:
			hosted ||
			!!session.sshRemoteId ||
			!!session.sshRemote ||
			session.sessionSshRemoteConfig?.enabled === true,
		...(runsOverSsh(session) ? { ssh: true as const } : {}),
		...(hosted ? { hosted: true as const } : {}),
	};
};

/** How long `session show` waits for the renderer's live transcript before the store answers. */
const LIVE_HISTORY_TIMEOUT_MS = 1500;

/**
 * Every row of a transcript this process holds, after the `--since` and `--tail` filters: a hosted
 * tab's rows from its host, or a local tab's stored ones. Mapped row by row on purpose:
 * `toSessionHistoryMessages()` caps a whole transcript at the rows a save keeps, but a host may
 * send more than that, and a Pianola cursor counts every stored row.
 */
export function sessionHistoryMessages(
	rawLogs: readonly HistoryLog[],
	tabId: string,
	options: GetSessionHistoryOptions = {}
): SessionHistoryMessage[] {
	const { sinceMs, tail } = options;
	let logs = rawLogs;
	if (sinceMs !== undefined) {
		logs = logs.filter((l) => typeof l.timestamp === 'number' && l.timestamp > sinceMs);
	}
	if (tail !== undefined && tail >= 0) {
		// Not `slice(-tail)`: `slice(-0)` returns everything when zero was asked for.
		logs = logs.slice(Math.max(logs.length - tail, 0));
	}
	return logs.flatMap((log) => toSessionHistoryMessages(tabId, [log]));
}

/**
 * A stored tab's transcript, read back from its own file when it is parked there. Throws when that
 * file cannot be read, so a caller never answers with an empty conversation in its place.
 */
function storedTabLogs(tab: Record<string, any>): HistoryLog[] {
	const whole = withStoredTranscriptSync(tab as ParkableTab);
	if (isTranscriptParked(whole)) throw new Error(PARKED_TRANSCRIPT_UNREADABLE);
	return (whole.logs as HistoryLog[] | undefined) ?? [];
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
		...inspectTabProvider(tab as any, agent),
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
	const logs = await service.transcript(mirrorAddressOf(pointer), pointer.agentId, tabId, { tail });
	return logs as unknown as Array<Record<string, any>>;
}

/** The mirror's address for a hosted agent's host: its station's remote, or its peer. */
function mirrorAddressOf(pointer: LiftedToPointer): string | { remoteId: string } {
	return pointer.stationRemoteId ? { remoteId: pointer.stationRemoteId } : pointer.peer;
}

/**
 * A hosted tab's state as its host reports it through the mirror. Its turns run on the host, so
 * no process here says whether it is busy (`reportedAiTabState()` would always answer idle).
 * Undefined for a tab of an agent that is not hosted, or when the host cannot be read.
 */
function hostedTabState(
	pointer: LiftedToPointer | undefined,
	tabId: string
): 'busy' | 'idle' | undefined {
	if (!pointer) return undefined;
	const busy = getPeerMirrorService()?.hostedTabBusy(
		mirrorAddressOf(pointer),
		pointer.agentId,
		tabId
	);
	return busy === undefined ? undefined : busy ? 'busy' : 'idle';
}

/**
 * Whether the peer host drives this hosted agent with headless Pianola. When true, this desktop
 * pauses its own Pianola scope coverage for the agent so the two never answer the same turn.
 */
function hostedAgentDrivesPianola(pointer: LiftedToPointer | undefined): boolean {
	if (!pointer) return false;
	return (
		getPeerMirrorService()?.hostedAgentDrivesPianola?.(
			mirrorAddressOf(pointer),
			pointer.agentId
		) === true
	);
}

export function registerSessionCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'sessionsStore' | 'groupsStore' | 'getProcessManager'> &
		Partial<
			Pick<WebServerFactoryDependencies, 'settingsStore' | 'getMainWindow' | 'getWindowForSession'>
		>
): void {
	const {
		sessionsStore,
		groupsStore,
		getProcessManager,
		settingsStore,
		getMainWindow,
		getWindowForSession,
	} = deps;
	const hostingOn = () =>
		!!settingsStore && readHostingSwitches(settingsStore)[HOSTED_AGENTS_SETTING];

	// Live agents only: a dormant Pianola (flag off) is neither listed nor
	// targetable from the web client.
	const readLiveSessions = (): StoredSession[] =>
		filterLiveAgents(
			sessionsStore.get<StoredSession[]>('sessions', []),
			settingsStore?.get('encoreFeatures')
		);

	/**
	 * A live agent's AI tab in the stored record. A snoozed tab is out of `aiTabs` but still
	 * exists: answering TAB_NOT_FOUND for it would make a Pianola watcher retire the target.
	 */
	const findTab = (
		tabId: string
	): { agent: StoredSession; tab: Record<string, any> } | undefined => {
		for (const agent of readLiveSessions()) {
			const tab = findStoredAiTab(agent, tabId) as Record<string, any> | undefined;
			if (tab) return { agent, tab };
		}
		return undefined;
	};

	// Track store revisions + cached (sessionId, tabId) pairs so `/api/sessions`
	// can validate `If-None-Match` and return `304 Not Modified` without rebuilding
	// or hashing the full session list on every poll. Mix a per-process random
	// epoch so persistent-token clients never receive a stale 304 across restarts.
	const revisionEpoch = randomBytes(4).toString('hex');
	let storeRevision = 1;
	let cachedTabPairs: Array<[string, string]> | null = null;
	const unsubscribers: Array<() => void> = [];
	const isStoreTrackable = (store: unknown): boolean =>
		getDeferredStoreWriteRevision(store) !== null ||
		typeof (store as { onDidChange?: unknown } | undefined)?.onDidChange === 'function';
	const subscribeStoreChanges = (store: unknown, key: string, onMutation: () => void): void => {
		const deferredUnsub = onDeferredStoreWrite(store, onMutation);
		if (deferredUnsub) {
			unsubscribers.push(deferredUnsub);
		}
		const onDidChange = (store as { onDidChange?: (k: string, cb: () => void) => () => void })
			?.onDidChange;
		if (typeof onDidChange === 'function') {
			unsubscribers.push(onDidChange.call(store, key, onMutation));
		}
	};
	const canTrackStoreRevisions =
		isStoreTrackable(sessionsStore) &&
		isStoreTrackable(groupsStore) &&
		(!settingsStore || isStoreTrackable(settingsStore));

	const computeSessionsRevisionFromObserved = (
		cliFp: string,
		processManager: unknown,
		retryIds: string[] | null
	): string => {
		const deferredRev = getDeferredStoreWriteRevision(sessionsStore) ?? 0;
		const effectiveStoreRevision = storeRevision + deferredRev;
		const headlessRev = getHeadlessAgentActivity().revision;
		const pm = processManager as {
			getAll?: () => Array<{ sessionId: string; isTerminal?: boolean }>;
		} | null;
		let procIds: string[] | null = null;
		if (pm && typeof pm.getAll === 'function') {
			const allProcs = pm.getAll();
			for (let i = 0; i < allProcs.length; i++) {
				const p = allProcs[i];
				if (!p.isTerminal) {
					procIds ??= [];
					procIds.push(p.sessionId);
				}
			}
		}
		if (cliFp === '0' && !procIds && !retryIds) {
			return `${revisionEpoch}-s${effectiveStoreRevision}-h${headlessRev}-d0`;
		}
		const procPart = procIds ? procIds.sort().join(',') : '';
		const retryPart = retryIds ? retryIds.join(',') : '';
		const digest = createHash('sha256')
			.update(`${cliFp}|${procPart}|${retryPart}`)
			.digest('base64url')
			.slice(0, 12);
		return `${revisionEpoch}-s${effectiveStoreRevision}-h${headlessRev}-d${digest}`;
	};

	const computeCurrentRevision = (): string => {
		const cliFp = getCliBusyFingerprint();
		const processManager = getProcessManager();
		let retryIds: string[] | null = null;
		if (cachedTabPairs) {
			for (let i = 0; i < cachedTabPairs.length; i++) {
				const [sid, tid] = cachedTabPairs[i];
				if (isAiTabRetryPending(sid, tid)) {
					retryIds ??= [];
					retryIds.push(`${sid}:${tid}`);
				}
			}
		}
		return computeSessionsRevisionFromObserved(cliFp, processManager, retryIds);
	};

	const buildSessionsSnapshot = (hostRoster?: boolean | 'owned') => {
		const live = readLiveSessions();
		const shouldTrackRevision = !hostRoster && canTrackStoreRevisions;
		let retryIds: string[] | null = null;
		if (shouldTrackRevision) {
			const pairs: Array<[string, string]> = [];
			for (const s of live) {
				if (Array.isArray(s.aiTabs)) {
					for (const tab of s.aiTabs as Array<{ id?: unknown }>) {
						if (tab && typeof tab.id === 'string') {
							pairs.push([s.id, tab.id]);
						}
					}
				}
			}
			cachedTabPairs = pairs;
		}
		const sessions =
			hostRoster === 'owned'
				? live.filter((s) => !readLiftedTo(s.liftedTo))
				: hostRoster
					? live.filter((s) => !isStationPointer(s.liftedTo))
					: live;
		const groups = groupsStore.get<Group[]>('groups', []);
		const groupById = new Map<string, Group>();
		for (const g of groups) groupById.set(g.id, g);
		const cliBusySessionIds = getSessionIdsBusyWithCli();
		const processManager = getProcessManager();
		const mapped = sessions.map((s) => {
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
			const cliBusy = cliBusySessionIds.has(s.id);
			const aiTabs =
				s.aiTabs?.map((tab: any) => {
					const retryPending = isAiTabRetryPending(s.id, tab.id);
					// A Federation client draws this as the tab's turn: a stored `busy` with no
					// process behind it would show a finished turn running until the record changed.
					const state =
						reportedAiTabState(processManager, s.id, tab, tab.id === s.activeTabId, cliBusy) ||
						'idle';
					if (shouldTrackRevision && retryPending && typeof tab.id === 'string') {
						retryIds ??= [];
						retryIds.push(`${s.id}:${tab.id}`);
					}
					return {
						id: tab.id,
						agentSessionId: tab.agentSessionId || null,
						...inspectTabProvider(tab, s),
						name: tab.name || null,
						origin: tab.origin,
						starred: tab.starred || false,
						inputValue: tab.inputValue || '',
						usageStats: tab.usageStats || null,
						createdAt: tab.createdAt,
						state,
						thinkingStartTime: (state === 'busy' && tab.thinkingStartTime) || null,
						// Whether this desktop's own retry holds the tab's failed turn: a Federation client
						// reads it, not the transcript's retry card alone, which outlives a retry lost to a
						// restart (R56).
						retryPending,
						// What a delete removed from the tab: a Federation client drops these entries from the
						// copy it drew, which a transcript read (a bounded tail) cannot tell it.
						...(Array.isArray(tab.deletedEntryIds) && tab.deletedEntryIds.length > 0
							? { deletedEntryIds: tab.deletedEntryIds }
							: {}),
						hasUnread: tab.hasUnread ?? false,
						// Every tab, hidden or not: a Federation client that drew a consult with no chip
						// shows it once it is revealed here.
						hidden: tab.hidden === true,
					};
				}) || [];

			return {
				id: s.id,
				name: s.name,
				toolType: s.toolType,
				state: reportedAgentState(s, s.state, processManager, cliBusySessionIds),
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

		const revision = shouldTrackRevision
			? computeSessionsRevisionFromObserved(
					cliBusySessionIds.size === 0 ? '0' : [...cliBusySessionIds].sort().join(','),
					processManager,
					retryIds
				)
			: null;

		return { sessions: mapped, revision };
	};

	if (canTrackStoreRevisions && typeof server.setSessionsRevisionProvider === 'function') {
		subscribeStoreChanges(sessionsStore, 'sessions', () => {
			storeRevision++;
			cachedTabPairs = null;
		});
		subscribeStoreChanges(groupsStore, 'groups', () => {
			storeRevision++;
		});
		if (settingsStore) {
			subscribeStoreChanges(settingsStore, 'encoreFeatures', () => {
				storeRevision++;
				cachedTabPairs = null;
			});
		}
		server.setSessionsRevisionProvider(
			computeCurrentRevision,
			() => {
				for (const unsub of unsubscribers.splice(0)) {
					try {
						unsub();
					} catch {
						// Ignore cleanup errors during shutdown
					}
				}
			},
			() => buildSessionsSnapshot(false)
		);
	}

	server.registerCallbacks({
		getSessions: (hostRoster) => buildSessionsSnapshot(hostRoster).sessions,

		// `maestro-cli session list` - flatten all open AI tabs into addressable
		// entries. Reads straight from the persisted session store, then reconciles
		// it with live managed-process and CLI-activity evidence.
		listDesktopSessions: (options) => {
			const capturedAt = Date.now();
			const sessions = readLiveSessions();
			const { awaitTabId } = options ?? {};
			if (
				awaitTabId &&
				!sessions.some(
					(s) =>
						Array.isArray(s.aiTabs) &&
						s.aiTabs.some((tab: { id?: unknown } | null) => tab?.id === awaitTabId)
				)
			) {
				return {
					supervisionVersion: 1,
					complete: false,
					capturedAt,
					owners: [],
					sessions: [],
					tabs: [],
				};
			}
			const pendingQuestions = getPendingQuestionsSnapshot();
			const byId = new Map(sessions.map((session) => [session.id, session]));
			const processManager = getProcessManager();
			let complete = !!processManager;
			// Resolved once: this used to be a per-agent call that re-read and
			// re-parsed the CLI activity file on every iteration. Bypass the short
			// HTTP-polling TTL cache so Pianola admission always probes live liveness.
			const cliBusySessionIds = getSessionIdsBusyWithCli({ bypassCache: true });
			const entries: DesktopTabEntry[] = [];
			const owners = sessions.map((s) => ({
				id: s.id,
				cwd: s.cwd,
				parentSessionId: typeof s.parentSessionId === 'string' ? s.parentSessionId : null,
				groupId: typeof s.groupId === 'string' && s.groupId ? s.groupId : null,
				isPianola: s.isPianola === true,
				...ownerPlace(s, hostingOn()),
				autoDrive: !!activeAutoDrive(s.autoDrive),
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
						...ownerPlace(parent, hostingOn()),
					});
					parentId = typeof parent.parentSessionId === 'string' ? parent.parentSessionId : null;
				}
				const orderedAiTabIds = new Set(
					((s.unifiedTabOrder as Array<{ type?: string; id?: string }> | undefined) ?? [])
						.filter((ref) => ref?.type === 'ai')
						.map((ref) => ref.id)
				);
				const pointer = hostedPointer({ liftedTo: s.liftedTo }, hostingOn());
				for (const tab of aiTabs) {
					if (!tab || typeof tab.id !== 'string') {
						complete = false;
						continue;
					}
					const logs = Array.isArray(tab.logs) ? tab.logs : [];
					const lastLog = logs[logs.length - 1];
					const parked = readParkedTranscript(tab);
					const isActiveTab = tab.id === s.activeTabId;
					const managedProcessActive = isAiTabProcessActive(
						processManager,
						s.id,
						tab.id,
						isActiveTab
					);
					// A hosted tab runs on its peer host. Never fall back to local process
					// state when the peer is disconnected or its state is unavailable.
					const reported = pointer
						? hostedTabState(pointer, tab.id)
						: reportedAiTabState(
								processManager,
								s.id,
								{ id: tab.id, state: tab.state },
								isActiveTab,
								cliBusy
							);
					const state =
						reported === 'busy' || reported === 'idle' ? reported : ('unknown' as const);
					entries.push({
						tabId: tab.id,
						sessionId: tab.id,
						agentId: s.id,
						agentName: s.name,
						toolType: s.toolType,
						...inspectTabProvider(tab as any, s),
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
						modelSource: tabModelSourceSpec(tab.runOn),
						cyberAccessProgram: isCodexCyberAccessProgram(tab.cyberAccessProgram)
							? tab.cyberAccessProgram
							: null,
						enterToSend: typeof tab.enterToSend === 'boolean' ? tab.enterToSend : null,
						supervision: {
							cwd: s.cwd,
							parentSessionId: typeof s.parentSessionId === 'string' ? s.parentSessionId : null,
							groupId: typeof s.groupId === 'string' && s.groupId ? s.groupId : null,
							ancestors,
							lineageComplete,
							isPianola: s.isPianola === true,
							...ownerPlace(s, hostingOn()),
							errorPaused: s.agentErrorPaused === true,
							paused:
								s.agentErrorPaused === true ||
								!!tab.agentError ||
								!!tab.wizardState?.isActive ||
								autoRun?.isRunning === true ||
								autoRun?.errorPaused === true ||
								autoRun?.isStopping === true ||
								(!!pointer && reported === undefined) ||
								hostedAgentDrivesPianola(pointer),
							// CLI activity is agent-scoped; do not infer which sibling
							// tab is safe to address from its selected-tab status.
							// A hosted tab runs on its peer host, so trust the host's live state.
							busy: pointer ? reported !== 'idle' : managedProcessActive || cliBusy,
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
							// Hosted tabs run on their peer host and have no local nativeCurrentTurns
							// stream; omit currentTurn so Pianola reads their mirrored stored cursor.
							currentTurn: pointer
								? undefined
								: (() => {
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
								(lastLog
									? typeof lastLog.id === 'string' && lastLog.id.length > 0
									: parked !== null || !isTranscriptParked(tab)),
							cursor:
								lastLog && typeof lastLog.id === 'string' && lastLog.id.length > 0
									? {
											id: lastLog.id,
											count: logs.length + (parked?.storedRows ?? 0),
											textLength: typeof lastLog.text === 'string' ? lastLog.text.length : 0,
										}
									: !lastLog && parked?.lastId
										? {
												id: parked.lastId,
												count: parked.storedRows,
												textLength: parked.lastTextLength,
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
					// Leaving a file or browser tab clears its active id. A terminal's id
					// stays, so only the input mode says whether it is the one showing.
					const kindInFront = tabType !== 'terminal' || s.inputMode === 'terminal';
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
							front: kindInFront && tab.id === activeId,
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

		// `maestro-cli session show <tabId>` - return the tab's conversation history, with
		// `--since` and `--tail` applied before it crosses the wire.
		//
		// The live transcript belongs to the renderer; the store trails it by the save
		// debounce, long enough to miss a whole short turn. So ask the renderer first.
		// The store still answers for a snoozed tab, a renderer that does not reply, and
		// a tab a browser client wrote to last (clients do not share transcripts).
		getSessionHistory: async (tabId, options) => {
			const stored = findTab(tabId);
			const storedLastAt = Math.max(
				lastLogTimestamp((stored?.tab.logs as HistoryLog[] | undefined) ?? []),
				readParkedTranscript(stored?.tab)?.lastAt ?? 0
			);

			const targetWindow =
				(stored && getWindowForSession?.(stored.agent.id)) ?? getMainWindow?.() ?? null;
			const live =
				targetWindow && isWebContentsAvailable(targetWindow)
					? await requestFromRenderer<LiveTabHistory | null>(
							targetWindow,
							'remote:readTabHistory',
							{
								fallback: null,
								timeoutMs: LIVE_HISTORY_TIMEOUT_MS,
								args: [tabId, options ?? {}],
							}
						)
					: null;
			if (live && live.lastTimestamp >= storedLastAt) {
				const { agentId, agentSessionId, projectPath, messages } = live;
				return { tabId, sessionId: tabId, agentId, agentSessionId, projectPath, messages };
			}

			if (!stored) return null;
			return historyResult(
				stored.agent,
				stored.tab,
				sessionHistoryMessages(storedTabLogs(stored.tab), tabId, options)
			);
		},

		// The stored record alone, and the native current turn. Synchronous: see
		// `GetStoredSessionHistoryCallback`.
		getStoredSessionHistory: (tabId, options) => {
			const found = findTab(tabId);
			if (!found) return null;
			const { agent: s, tab } = found;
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
			// A parked file can hold more rows than a save keeps. The cursors of
			// `listDesktopSessions` count the saved ones, so this answer has to as well.
			const logs = isTranscriptParked(tab)
				? trimPersistedLogs(storedTabLogs(tab) as (HistoryLog & { source: string })[])
				: storedTabLogs(tab);
			return historyResult(s, tab, sessionHistoryMessages(logs, tabId, options));
		},

		// `session show` on a hosted agent's tab. Its tabs run on its host, which keeps their
		// transcripts; this machine's record holds only what the Left Bar last drew (often
		// nothing), so read the host's, as the tab itself does (`federation:transcript`).
		getHostedSessionHistory: (tabId, options) => {
			const found = findTab(tabId);
			const pointer = found && hostedPointer({ liftedTo: found.agent.liftedTo }, hostingOn);
			if (!pointer) return null;
			return readHostedTabLogs(pointer, tabId, options?.tail).then((logs) =>
				historyResult(found.agent, found.tab, sessionHistoryMessages(logs, tabId, options))
			);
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
			const selectedTab =
				session.aiTabs?.find((t: any) => t.id === targetTabId) ??
				(!tabId ? session.aiTabs?.[0] : undefined);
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
						const rawLogs = resolvedTab ? storedTabLogs(resolvedTab) : [];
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
				...(selectedTab ? inspectTabProvider(selectedTab as any, session) : {}),
				name: session.name,
				toolType: session.toolType,
				state: reportedAgentState(session, session.state, getProcessManager()),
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
