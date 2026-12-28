/**
 * Zero-ceremony ephemeral scratchpad threads for OMP Workbench.
 *
 * Launches a lightweight single-conversation thread in the active session's
 * directory (or the user's home directory) without opening NewInstanceModal,
 * without prompting for git init, and without permanently pinning ad-hoc
 * folders like `~` or `~/Software` into `studioThreadsStore.projectFolders`.
 */

import type { Session, ToolType } from '../types';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { useSessionStore } from '../stores/sessionStore';
import { useAgentStore } from '../stores/agentStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useStudioThreadsStore } from '../stores/studioThreadsStore';
import { useUIStore } from '../stores/uiStore';
import { useGroupChatStore } from '../stores/groupChatStore';
import { notifyToast } from '../stores/notificationStore';
import { flushSessionPersistenceNow } from './sessionPersistenceFlush';
import { generateId } from '../utils/ids';
import {
	makeUniqueConversationName,
	resolveDefaultConversationProvider,
} from '../utils/studioThreads';
import { gitService } from './git';

const NATIVE_SCRATCHPAD_HARNESSES = new Set<string>([
	'omp',
	'pi',
	'antigravity',
	'qwen3-coder',
	'factory-droid',
]);

export async function createScratchpadThread(
	cwdOverride?: string,
	providerOverride?: ToolType
): Promise<string | null> {
	const sessionStore = useSessionStore.getState();
	const activeSession = sessionStore.sessions.find((s) => s.id === sessionStore.activeSessionId);
	const settings = useSettingsStore.getState();
	const agents = useAgentStore.getState().availableAgents;
	const defaultProvider = useStudioThreadsStore.getState().defaultCli;

	let targetCwd = cwdOverride?.trim() || activeSession?.cwd || '';
	if (!targetCwd) {
		try {
			targetCwd = await window.maestro.fs.homeDir();
		} catch {
			targetCwd = '';
		}
	}
	if (!targetCwd) {
		notifyToast({
			type: 'warning',
			title: 'Scratchpad',
			message: 'Could not determine a working directory for the scratchpad thread.',
		});
		return null;
	}

	const preferredProvider =
		providerOverride ??
		(activeSession?.toolType && activeSession.toolType !== 'terminal'
			? activeSession.toolType
			: undefined);
	const ompInstalled = agents.some((a) => a.id === 'omp' && a.available);
	const toolType: ToolType =
		preferredProvider ??
		(ompInstalled ? 'omp' : (resolveDefaultConversationProvider(defaultProvider, agents) ?? 'omp'));

	const isGitRepo = await gitService.isRepo(targetCwd).catch(() => false);
	const name = makeUniqueConversationName(sessionStore.sessions, 'Scratchpad');
	const newId = generateId();

	const record: Session = {
		...buildNewAgentRecord(
			{
				id: newId,
				name,
				toolType,
				cwd: targetCwd,
				sessionKind: 'conversation',
				saveToHistory: false,
				showThinking: settings.defaultShowThinking,
			},
			{ generateId }
		),
		toolType,
		isGitRepo,
		aiPid: 0,
		claudeInteractive: newAgentClaudeInteractive(toolType),
		// Deliberately keep `claude-code` on stock CLI/PTY; only set native control for RPC/ACP harnesses.
		...(NATIVE_SCRATCHPAD_HARNESSES.has(toolType) ? { harnessControlMode: 'native' as const } : {}),
	};

	sessionStore.setSessions((prev) => [record, ...prev]);
	useGroupChatStore.getState().setActiveGroupChatId(null);
	sessionStore.setActiveSessionId(record.id);
	useUIStore.getState().setActiveFocus('main');
	void flushSessionPersistenceNow();

	setTimeout(() => {
		const textarea = document.querySelector<HTMLTextAreaElement>(
			'textarea[data-testid="chat-composer-textarea"], textarea[data-testid="input-textarea"], textarea'
		);
		textarea?.focus();
	}, 30);

	return record.id;
}
