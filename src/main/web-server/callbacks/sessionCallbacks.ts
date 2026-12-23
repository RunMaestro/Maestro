import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type { StoredSession } from '../../stores/types';
import type { Group } from '../../../shared/types';
import { asThinkingMode } from '../../../shared/types';
import { isCodexCyberAccessProgram } from '../../../shared/codexCyberAccess';
import { getSessionIdsBusyWithCli } from '../../../shared/cli-activity';
import { isAiTabProcessActive } from '../../utils/agent-busy';
import { isImageRef, resolveToDataUrlSync } from '../../storage/session-image-store';
import { findStoredAiTab } from '../../stores/deferred-session-content';
import type { DesktopTabEntry, DesktopStripTabEntry } from '../../../shared/desktopTabs';
import { tabStripSlotKeys, tabStripVisibility } from '../../../shared/tabStripMembership';
import {
	lastLogTimestamp,
	toSessionHistoryMessages,
	type HistoryLog,
	type LiveTabHistory,
} from '../../../shared/sessionHistoryMessages';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { requestFromRenderer } from './remoteRequest';

/** A busy renderer must not stall a poller; past this the store answers. */
const LIVE_HISTORY_TIMEOUT_MS = 1500;

export function registerSessionCallbacks(
	server: WebServer,
	deps: Pick<
		WebServerFactoryDependencies,
		'sessionsStore' | 'groupsStore' | 'getProcessManager' | 'getMainWindow' | 'getWindowForSession'
	>
): void {
	const { sessionsStore, groupsStore, getProcessManager, getMainWindow, getWindowForSession } =
		deps;

	// Set up callback for web server to fetch sessions list
	server.setGetSessionsCallback(() => {
		const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
		const groups = groupsStore.get<Group[]>('groups', []);
		return sessions.map((s) => {
			// Find the group for this session
			const group = s.groupId ? groups.find((g) => g.id === s.groupId) : null;

			// Extract last AI response for mobile preview (first 3 lines, max 500 chars)
			// Use active tab's logs as the source of truth
			let lastResponse = null;
			const activeTab = s.aiTabs?.find((t: any) => t.id === s.activeTabId) || s.aiTabs?.[0];
			const tabLogs = activeTab?.logs || [];
			if (tabLogs.length > 0) {
				// Find the last stdout/stderr entry from the AI (not user messages)
				// Note: 'thinking' logs are already excluded since they have a distinct source type
				const lastAiLog = [...tabLogs]
					.reverse()
					.find((log: any) => log.source === 'stdout' || log.source === 'stderr');
				if (lastAiLog && lastAiLog.text) {
					const fullText = lastAiLog.text;
					// Get first 3 lines or 500 chars, whichever is shorter
					const lines = fullText.split('\n').slice(0, 3);
					let previewText = lines.join('\n');
					if (previewText.length > 500) {
						previewText = previewText.slice(0, 497) + '...';
					} else if (fullText.length > previewText.length) {
						previewText = previewText + '...';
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
					starred: tab.starred || false,
					inputValue: tab.inputValue || '',
					usageStats: tab.usageStats || null,
					createdAt: tab.createdAt,
					state: tab.state || 'idle',
					thinkingStartTime: tab.thinkingStartTime || null,
					hasUnread: tab.hasUnread ?? false,
				})) || [];

			return {
				id: s.id,
				name: s.name,
				toolType: s.toolType,
				state: s.state,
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
	});

	// `maestro-cli session list` - flatten all open AI tabs into addressable
	// entries. The CLI does not need group/cwd metadata; the structurally
	// smaller payload keeps polling cheap. Reads straight from the persisted
	// session store (same source the renderer pushes to via `sessions:save`),
	// then reconciles it with live managed-process and CLI-activity evidence.
	server.setListDesktopSessionsCallback(() => {
		const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
		const processManager = getProcessManager();
		// Resolved once: this used to be a per-agent call that re-read and
		// re-parsed the CLI activity file on every iteration.
		const cliBusySessionIds = getSessionIdsBusyWithCli();
		const entries: DesktopTabEntry[] = [];
		const stripTabs: DesktopStripTabEntry[] = [];
		for (const s of sessions) {
			const aiTabs = (s.aiTabs as Array<Record<string, any>> | undefined) ?? [];
			const slots = tabStripSlotKeys(s);
			const cliBusy = cliBusySessionIds.has(s.id);
			const orderedAiTabIds = new Set(
				((s.unifiedTabOrder as Array<{ type?: string; id?: string }> | undefined) ?? [])
					.filter((ref) => ref?.type === 'ai')
					.map((ref) => ref.id)
			);
			for (const tab of aiTabs) {
				if (!tab || typeof tab.id !== 'string') continue;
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
					cyberAccessProgram: isCodexCyberAccessProgram(tab.cyberAccessProgram)
						? tab.cyberAccessProgram
						: null,
					enterToSend: typeof tab.enterToSend === 'boolean' ? tab.enterToSend : null,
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
		return { sessions: entries, tabs: stripTabs };
	});

	// `maestro-cli session show <tabId>` - return the tab's conversation history,
	// with `--since` and `--tail` applied before it crosses the wire.
	//
	// The live transcript belongs to the renderer; the store trails it by the save
	// debounce, long enough to miss a whole short turn. So ask the renderer first.
	// The store still answers for a snoozed tab, a renderer that does not reply,
	// and a tab a browser client wrote to last (clients do not share transcripts).
	server.setGetSessionHistoryCallback(async (tabId, options) => {
		const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
		let owner: StoredSession | undefined;
		let storedTab: Record<string, any> | undefined;
		for (const s of sessions) {
			// A snoozed tab is out of `aiTabs` but still exists: answering
			// TAB_NOT_FOUND for it would make a Pianola watcher retire the target.
			storedTab = findStoredAiTab(s, tabId) as Record<string, any> | undefined;
			if (storedTab) {
				owner = s;
				break;
			}
		}
		const storedLogs = (storedTab?.logs as HistoryLog[] | undefined) ?? [];

		const targetWindow = (owner && getWindowForSession?.(owner.id)) ?? getMainWindow();
		const live =
			targetWindow && isWebContentsAvailable(targetWindow)
				? await requestFromRenderer<LiveTabHistory | null>(targetWindow, 'remote:readTabHistory', {
						fallback: null,
						timeoutMs: LIVE_HISTORY_TIMEOUT_MS,
						args: [tabId, options ?? {}],
					})
				: null;
		if (live && live.lastTimestamp >= lastLogTimestamp(storedLogs)) {
			const { agentId, agentSessionId, projectPath, messages } = live;
			return { tabId, sessionId: tabId, agentId, agentSessionId, projectPath, messages };
		}

		if (!owner || !storedTab) return null;
		return {
			tabId,
			sessionId: tabId,
			agentId: owner.id,
			agentSessionId:
				typeof storedTab.agentSessionId === 'string' ? storedTab.agentSessionId : null,
			projectPath: typeof owner.cwd === 'string' ? owner.cwd : undefined,
			messages: toSessionHistoryMessages(tabId, storedLogs, options),
		};
	});

	// Set up callback for web server to fetch single session details
	// Optional tabId param allows fetching logs for a specific tab (avoids race conditions)
	server.setGetSessionDetailCallback((sessionId: string, tabId?: string) => {
		const sessions = sessionsStore.get<StoredSession[]>('sessions', []);
		const session = sessions.find((s) => s.id === sessionId);
		if (!session) return null;

		// Get the requested tab's logs (or active tab if no tabId provided)
		// Tabs are the source of truth for AI conversation history
		// AI logs include thinking and tool entries for UX parity with desktop
		let aiLogs: any[] = [];
		const targetTabId = tabId || session.activeTabId;
		if (session.aiTabs && session.aiTabs.length > 0) {
			const targetTab = session.aiTabs.find((t: any) => t.id === targetTabId);
			// If a specific tabId was requested but not found, return empty logs
			// (avoids showing stale history from another tab during new tab creation race)
			if (!targetTab && tabId) {
				aiLogs = [];
			} else {
				const rawLogs = (targetTab || session.aiTabs[0])?.logs || [];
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

		return {
			id: session.id,
			name: session.name,
			toolType: session.toolType,
			state: session.state,
			inputMode: session.inputMode,
			cwd: session.cwd,
			aiLogs,
			shellLogs: session.shellLogs || [],
			usageStats: session.usageStats,
			agentSessionId: session.agentSessionId,
			isGitRepo: session.isGitRepo,
			activeTabId: targetTabId,
		};
	});
}
