/**
 * High-level actions for Studio's lightweight single conversations and
 * inline on-demand CLI switching.
 *
 * All mutations delegate to Maestro's canonical engines:
 * - `buildNewAgentRecord` + `newAgentClaudeInteractive` for session creation
 * - `switchProviderWithoutConversion` for parking/restoring per-CLI sessions
 * - `pendingMergedContext` (consumed by `takePendingMergedContext`) for seamless
 *   mid-thread context handoff when switching to a CLI without a parked session
 * - `withWorkingDirectory` for relocating a fresh thread's folder inline
 */

import type { Session, ToolType } from '../types';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { useSessionStore, updateAiTab, updateSessionWith } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useAgentStore } from '../stores/agentStore';
import { useUIStore } from '../stores/uiStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { notifyToast } from '../stores/notificationStore';
import { switchProviderWithoutConversion } from './providerTranslation';
import { gitService } from './git';
import { generateId } from '../utils/ids';
import {
	buildProviderHandoffContext,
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

/**
 * Swap an agent or thread's active CLI inline from the composer.
 *
 * - Before the first message: switches silently and refreshes models/efforts.
 * - Mid-thread to a CLI with a parked native session: resumes that session.
 * - Mid-thread to a fresh CLI: attaches a bounded prior-turn handoff via
 *   `pendingMergedContext` so the next message continues seamlessly, and drops
 *   a quiet inline system note in the transcript.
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
	const activeTab = before.aiTabs.find((t) => t.id === before.activeTabId) ?? before.aiTabs[0];
	const isBusy =
		before.state === 'busy' ||
		before.state === 'connecting' ||
		before.aiTabs.some((t) => t.state === 'busy');
	if (isBusy) {
		return {
			switched: false,
			resumedParkedSession: false,
			handedOffContext: false,
			notices: [],
			blockedReason: 'Wait for the current turn to finish before switching CLIs',
		};
	}

	const fromProvider = before.toolType;
	const targetParkedSessionId = activeTab?.providerSessions?.[destination]?.agentSessionId ?? null;
	const hasPriorTurns = !!activeTab?.logs.some(
		(entry) =>
			(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
			entry.text.trim().length > 0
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
	if (activeTab) {
		if (targetParkedSessionId) {
			// Resuming a native session for this CLI - clear any stale handoff context.
			updateAiTab(sessionId, activeTab.id, (tab) => ({
				...tab,
				pendingMergedContext: undefined,
			}));
		} else if (hasPriorTurns) {
			const handoff = buildProviderHandoffContext(activeTab.logs, fromProvider, destination);
			if (handoff) {
				handedOffContext = true;
				updateAiTab(sessionId, activeTab.id, (tab) => ({
					...tab,
					pendingMergedContext: handoff,
				}));
			}
		}
	}

	for (const message of notices) {
		notifyToast({ color: 'yellow', title: 'Queued message settings cleared', message });
	}

	if (hasPriorTurns) {
		notifyToast({
			type: 'info',
			title: `Switched to ${getAgentDisplayName(destination)}`,
			message: targetParkedSessionId
				? `Resumed parked ${getAgentDisplayName(destination)} session.`
				: 'Prior conversation context will be handed off on your next message.',
		});
	}

	return {
		switched: true,
		resumedParkedSession: !!targetParkedSessionId,
		handedOffContext,
		notices,
	};
}

export interface CreateQuickConversationOptions {
	workingDir: string;
	provider?: ToolType;
	onFocusComposer?: () => void;
}

/**
 * Create a lightweight single-conversation thread in `workingDir` with zero config modal.
 * Picks the saved default CLI (or best available installed CLI), remembers the project folder,
 * activates the thread immediately, and focuses the composer.
 */
export async function createQuickConversation({
	workingDir,
	provider,
	onFocusComposer,
}: CreateQuickConversationOptions): Promise<Session | null> {
	const trimmedDir = workingDir.trim();
	if (!trimmedDir) return null;

	const agentStore = useAgentStore.getState();
	if (!agentStore.agentsDetected && agentStore.availableAgents.length === 0) {
		try {
			await agentStore.refreshAgents();
		} catch {
			// Fall back gracefully to preferred/default provider if detection fails.
		}
	}

	const preferred = provider ?? useStudioThreadsStore.getState().defaultCli;
	const toolType = resolveDefaultConversationProvider(
		preferred,
		useAgentStore.getState().availableAgents
	);
	if (!toolType) {
		notifyToast({
			type: 'error',
			title: 'No CLI available',
			message: 'Install and authenticate an AI CLI in Settings before starting a thread.',
		});
		return null;
	}

	const currentSessions = useSessionStore.getState().sessions;
	const name = makeUniqueConversationName(currentSessions);
	const newId = generateId();
	const settings = useSettingsStore.getState();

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
	};

	const threadsStore = useStudioThreadsStore.getState();
	threadsStore.addProjectFolder(trimmedDir);
	// Make sure the project group is expanded so the new thread is visible in the Left Bar.
	const projKey = projectFolderKey(trimmedDir);
	if (projKey) threadsStore.setProjectCollapsed(projKey, false);

	const sessionStore = useSessionStore.getState();
	sessionStore.setSessions((prev) => [...prev, newSession]);
	sessionStore.setActiveSessionId(newId);

	void (async () => {
		try {
			const isGitRepo = await gitService.isRepo(trimmedDir);
			if (!isGitRepo) return;
			const [gitBranches, gitTags] = await Promise.all([
				gitService.getBranches(trimmedDir),
				gitService.getTags(trimmedDir),
			]);
			updateSessionWith(newId, (s) => ({
				...s,
				isGitRepo: true,
				gitBranches,
				gitTags,
				gitRefsCacheTime: Date.now(),
			}));
		} catch {
			// Non-fatal: thread stays usable without git metadata.
		}
	})();

	try {
		(window as any).maestro?.stats?.recordSessionCreated?.({
			sessionId: newId,
			agentType: toolType,
			projectPath: trimmedDir,
			createdAt: Date.now(),
			isRemote: false,
			isWorktree: false,
		});
	} catch {
		// Stats recording is best-effort.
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
	}));
	notifyToast({
		type: 'info',
		title: 'Promoted to Agent',
		message: `"${session.name}" is now a long-lasting agent with full tabs and settings.`,
	});
	return true;
}

/**
 * Relocate a thread's working folder inline (e.g. from the empty-state folder chip).
 */
export async function changeConversationFolder(
	sessionId: string,
	nextWorkingDir: string
): Promise<boolean> {
	const trimmed = nextWorkingDir.trim();
	if (!trimmed) return false;
	const current = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	if (!current) return false;
	const blocker = workingDirectoryChangeBlocker(current);
	if (blocker) {
		notifyToast({ color: 'yellow', title: 'Folder not changed', message: blocker });
		return false;
	}

	let isGitRepo = false;
	let gitBranches: string[] | undefined;
	let gitTags: string[] | undefined;
	let gitRefsCacheTime: number | undefined;
	try {
		isGitRepo = await gitService.isRepo(trimmed);
		if (isGitRepo) {
			[gitBranches, gitTags] = await Promise.all([
				gitService.getBranches(trimmed),
				gitService.getTags(trimmed),
			]);
			gitRefsCacheTime = Date.now();
		}
	} catch {
		// Non-fatal
	}

	updateSessionWith(sessionId, (s) => ({
		...withWorkingDirectory(s, trimmed),
		isGitRepo,
		gitBranches,
		gitTags,
		gitRefsCacheTime,
	}));
	useStudioThreadsStore.getState().addProjectFolder(trimmed);
	return true;
}
