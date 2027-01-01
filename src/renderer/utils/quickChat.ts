import type { AITab, Session, ToolType } from '../types';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { generateId } from './ids';
import { PICKABLE_AGENT_IDS } from '../../shared/agentMetadata';

const QUICK_CHAT_FALLBACK_DIR = '/tmp/maestro-quick-chat';

function createFreshQuickChatTab(): AITab {
	const currentDefaults = useSettingsStore.getState();
	return {
		id: generateId(),
		agentSessionId: null,
		name: null,
		starred: false,
		logs: [],
		inputValue: '',
		stagedImages: [],
		createdAt: Date.now(),
		state: 'idle',
		saveToHistory: false,
		showThinking: currentDefaults.defaultShowThinking,
	};
}

/**
 * Pick the best default AI provider for a newly created Quick Chat scratchpad:
 * prefers the user's last-used provider, otherwise falls back to the first
 * available detected agent (excluding terminal), and finally `claude-code`.
 */
async function resolveQuickChatProvider(): Promise<ToolType> {
	const lastUsed = useSettingsStore.getState().lastUsedAgentId;
	if (lastUsed && lastUsed !== 'terminal') {
		return lastUsed as ToolType;
	}

	try {
		const detected = await window.maestro?.agents?.detect?.();
		if (Array.isArray(detected)) {
			const available = detected.find(
				(agent) =>
					agent.available &&
					agent.id !== 'terminal' &&
					(PICKABLE_AGENT_IDS as readonly string[]).includes(agent.id)
			);
			if (available) {
				return available.id as ToolType;
			}
		}
	} catch {
		// Fall back to default below
	}

	return 'claude-code';
}

/**
 * Resolve (and lazily create) the shared OS temp directory for Quick Chat.
 * Never touches ~/Maestro or the user's project workspace folders.
 */
async function resolveQuickChatDir(): Promise<string> {
	try {
		const dir = await window.maestro?.fs?.getQuickChatDir?.();
		if (typeof dir === 'string' && dir.trim()) {
			return dir;
		}
	} catch {
		// Fall back to default temp path below
	}
	return QUICK_CHAT_FALLBACK_DIR;
}

/**
 * Open the pinned Quick Chat scratchpad, lazily creating it if it does not yet
 * exist. When `createFreshTab` is true and the active tab already has messages,
 * adds a fresh empty tab so you can immediately ask a new temp question.
 */
export async function openOrCreateQuickChat(options?: {
	createFreshTab?: boolean;
}): Promise<Session> {
	const sessionStore = useSessionStore.getState();
	const existing = sessionStore.sessions.find((s) => s.isQuickChat);

	if (existing) {
		// Always verify/recreate the Quick Chat scratch dir (handles OS reboots or
		// migration from /tmp to userData without ENOENT failures on spawn).
		const scratchDir = await resolveQuickChatDir();
		const dirChanged = existing.cwd !== scratchDir;
		const latestExisting =
			useSessionStore.getState().sessions.find((s) => s.id === existing.id) ?? existing;

		let targetTabId = latestExisting.activeTabId || latestExisting.aiTabs[0]?.id || '';
		const needsResetToAiComposer =
			dirChanged ||
			latestExisting.inputMode !== 'ai' ||
			latestExisting.activeFileTabId !== null ||
			latestExisting.activeBrowserTabId !== null ||
			latestExisting.activeTerminalTabId !== null;

		const dirPatch = dirChanged
			? {
					cwd: scratchDir,
					fullPath: scratchDir,
					projectRoot: scratchDir,
					shellCwd: scratchDir,
				}
			: {};

		if (options?.createFreshTab) {
			const activeTab =
				latestExisting.aiTabs.find((t) => t.id === latestExisting.activeTabId) ??
				latestExisting.aiTabs[0];
			const hasMessages = Boolean(activeTab && activeTab.logs.length > 0);
			if (hasMessages) {
				const newTab = createFreshQuickChatTab();
				targetTabId = newTab.id;
				sessionStore.setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== latestExisting.id) return s;
						return {
							...s,
							...dirPatch,
							inputMode: 'ai',
							activeTabId: newTab.id,
							activeFileTabId: null,
							activeBrowserTabId: null,
							activeTerminalTabId: null,
							aiTabs: [...s.aiTabs, newTab],
							unifiedTabOrder: [
								...(s.unifiedTabOrder ?? s.aiTabs.map((t) => ({ type: 'ai' as const, id: t.id }))),
								{ type: 'ai' as const, id: newTab.id },
							],
						};
					})
				);
			} else if (needsResetToAiComposer) {
				sessionStore.setSessions((prev) =>
					prev.map((s) =>
						s.id === latestExisting.id
							? {
									...s,
									...dirPatch,
									inputMode: 'ai',
									activeFileTabId: null,
									activeBrowserTabId: null,
									activeTerminalTabId: null,
								}
							: s
					)
				);
			}
		} else if (latestExisting.aiTabs.length === 0) {
			const newTab = createFreshQuickChatTab();
			targetTabId = newTab.id;
			sessionStore.setSessions((prev) =>
				prev.map((s) =>
					s.id === latestExisting.id
						? {
								...s,
								...dirPatch,
								inputMode: 'ai',
								activeTabId: newTab.id,
								activeFileTabId: null,
								activeBrowserTabId: null,
								activeTerminalTabId: null,
								aiTabs: [newTab],
								unifiedTabOrder: [{ type: 'ai' as const, id: newTab.id }],
							}
						: s
				)
			);
		} else if (needsResetToAiComposer) {
			sessionStore.setSessions((prev) =>
				prev.map((s) =>
					s.id === latestExisting.id
						? {
								...s,
								...dirPatch,
								inputMode: 'ai',
								activeFileTabId: null,
								activeBrowserTabId: null,
								activeTerminalTabId: null,
							}
						: s
				)
			);
		}

		useGroupChatStore.getState().setActiveGroupChatId(null);
		sessionStore.setActiveSessionId(latestExisting.id);
		const ui = useUIStore.getState();
		ui.closeLeftSidebarForNavigation();
		ui.setActiveFocus('main');
		if (targetTabId) {
			ui.requestTabFocus({ type: 'ai', id: targetTabId });
		}
		return latestExisting;
	}

	const [scratchDir, toolType] = await Promise.all([
		resolveQuickChatDir(),
		resolveQuickChatProvider(),
	]);

	const initialTab = createFreshQuickChatTab();
	const lastModel = useSettingsStore.getState().lastUsedAgentModel?.[toolType];
	const newSession: Session = {
		id: generateId(),
		name: 'Quick Chat',
		toolType,
		state: 'idle',
		cwd: scratchDir,
		fullPath: scratchDir,
		projectRoot: scratchDir,
		createdAt: Date.now(),
		isGitRepo: false,
		aiLogs: [],
		shellLogs: [
			{
				id: generateId(),
				timestamp: Date.now(),
				source: 'system',
				text: 'Quick Chat Scratchpad Ready.',
			},
		],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 3000 + Math.floor(Math.random() * 100),
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		fileTreeAutoRefreshInterval: 180,
		shellCwd: scratchDir,
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [initialTab],
		activeTabId: initialTab.id,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: [{ type: 'ai' as const, id: initialTab.id }],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		customModel: lastModel || undefined,
		isQuickChat: true,
	};

	let createdOrExisting: Session = newSession;
	sessionStore.setSessions((prev) => {
		const raceExisting = prev.find((s) => s.isQuickChat);
		if (raceExisting) {
			createdOrExisting = raceExisting;
			return prev;
		}
		return [...prev, newSession];
	});

	useGroupChatStore.getState().setActiveGroupChatId(null);
	sessionStore.setActiveSessionId(createdOrExisting.id);
	const ui = useUIStore.getState();
	ui.closeLeftSidebarForNavigation();
	ui.setActiveFocus('main');
	const focusTabId = createdOrExisting.activeTabId || initialTab.id;
	if (focusTabId) {
		ui.requestTabFocus({ type: 'ai', id: focusTabId });
	}
	return createdOrExisting;
}

function stopRunningQuickChatTabProcess(sessionId: string, tabId?: string): void {
	if (!tabId) return;
	try {
		void window.maestro?.process?.kill?.(`${sessionId}-ai-${tabId}`);
	} catch {
		// Best-effort abort of any running turn before clearing or switching provider.
	}
}

/**
 * Reset the active Quick Chat tab cleanly in one click so the user gets an
 * instant blank scratchpad for their next temporary question.
 */
export function clearQuickChatActiveTab(sessionId: string): void {
	const { sessions, setSessions } = useSessionStore.getState();
	const currentSession = sessions.find((s) => s.id === sessionId);
	const activeTabBeforeClear = currentSession
		? (currentSession.aiTabs.find((t) => t.id === currentSession.activeTabId) ??
			currentSession.aiTabs[0])
		: undefined;
	if (activeTabBeforeClear?.state === 'busy') {
		stopRunningQuickChatTabProcess(sessionId, activeTabBeforeClear.id);
	}

	let focusedTabId = '';
	setSessions((prev) =>
		prev.map((s) => {
			if (s.id !== sessionId) return s;
			const targetTabId = s.activeTabId || s.aiTabs[0]?.id;
			if (!targetTabId) {
				const fresh = createFreshQuickChatTab();
				focusedTabId = fresh.id;
				return {
					...s,
					activeTabId: fresh.id,
					aiTabs: [fresh],
					unifiedTabOrder: [{ type: 'ai' as const, id: fresh.id }],
					contextUsage: 0,
					state: 'idle',
				};
			}

			focusedTabId = targetTabId;
			return {
				...s,
				contextUsage: 0,
				state: s.aiTabs.some((t) => t.id !== targetTabId && t.state === 'busy') ? 'busy' : 'idle',
				aiTabs: s.aiTabs.map((tab) =>
					tab.id === targetTabId
						? {
								...tab,
								agentSessionId: null,
								name: null,
								logs: [],
								inputValue: '',
								stagedImages: [],
								usageStats: undefined,
								hasUnread: false,
								state: 'idle',
								createdAt: Date.now(),
							}
						: tab
				),
			};
		})
	);
	if (focusedTabId) {
		useUIStore.getState().requestTabFocus({ type: 'ai', id: focusedTabId });
	}
}

/**
 * Switch the AI provider backing the Quick Chat session and clear the active
 * tab's provider session ID so the next message starts cleanly on the new CLI.
 */
export function switchQuickChatProvider(sessionId: string, nextToolType: ToolType): void {
	const { sessions, setSessions } = useSessionStore.getState();
	const currentSession = sessions.find((s) => s.id === sessionId);
	const activeTabBeforeSwitch = currentSession
		? (currentSession.aiTabs.find((t) => t.id === currentSession.activeTabId) ??
			currentSession.aiTabs[0])
		: undefined;
	if (activeTabBeforeSwitch?.state === 'busy') {
		stopRunningQuickChatTabProcess(sessionId, activeTabBeforeSwitch.id);
	}

	const settings = useSettingsStore.getState();
	settings.setLastUsedAgentId(nextToolType);
	const nextModel = settings.lastUsedAgentModel?.[nextToolType];
	let focusedTabId = '';
	setSessions((prev) =>
		prev.map((s) => {
			if (s.id !== sessionId) return s;
			focusedTabId = s.activeTabId || s.aiTabs[0]?.id || '';
			if (s.toolType === nextToolType) return s;
			return {
				...s,
				toolType: nextToolType,
				customModel: nextModel || undefined,
				state: s.aiTabs.some((t) => t.id !== s.activeTabId && t.state === 'busy') ? 'busy' : 'idle',
				aiTabs: s.aiTabs.map((tab) =>
					tab.id === s.activeTabId ? { ...tab, agentSessionId: null, state: 'idle' } : tab
				),
			};
		})
	);
	if (focusedTabId) {
		useUIStore.getState().requestTabFocus({ type: 'ai', id: focusedTabId });
	}
}

const MAX_PROMOTE_EXCERPT_CHARS = 2400;

/**
 * Build a concise seed prompt from the active Quick Chat tab's conversation so
 * "Promote to Agent" pre-fills the Create New Agent dialog cleanly.
 */
export function buildPromoteToAgentPrompt(session: Session): string {
	const activeTab = session.aiTabs.find((t) => t.id === session.activeTabId) ?? session.aiTabs[0];
	if (!activeTab) return '';

	const meaningfulLogs = activeTab.logs.filter(
		(log) =>
			(log.source === 'user' || log.source === 'stdout' || log.source === 'ai') &&
			log.text.trim().length > 0
	);

	if (meaningfulLogs.length === 0) {
		return activeTab.inputValue?.trim() || '';
	}

	if (meaningfulLogs.length === 1 && meaningfulLogs[0].source === 'user') {
		return meaningfulLogs[0].text.trim();
	}

	const transcriptLines: string[] = [];
	let totalLen = 0;
	for (const entry of meaningfulLogs.slice(-6)) {
		const speaker = entry.source === 'user' ? 'User' : 'Assistant';
		const snippet = entry.text.trim().slice(0, 700);
		const line = `${speaker}: ${snippet}`;
		if (totalLen + line.length > MAX_PROMOTE_EXCERPT_CHARS && transcriptLines.length > 0) {
			break;
		}
		transcriptLines.push(line);
		totalLen += line.length;
	}

	return `Continue this work as a dedicated project agent based on our Quick Chat:\n\n${transcriptLines.join('\n\n')}`;
}
