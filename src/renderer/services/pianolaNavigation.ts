/**
 * The one way into Pianola: its pinned agent's workspace.
 *
 * The command palette, the menu and Settings all land here, so there is a single
 * place to answer, write rules and read the log.
 */

import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore, type PianolaPage } from '../stores/uiStore';
import type { Session } from '../types';
import { getHomeDirAsync } from '../utils/homeDir';
import { generateId } from '../utils/ids';
import { jumpToAgent } from './agentNavigation';

/**
 * Create the pinned Pianola agent unless one exists. It is an ordinary
 * claude-code agent (`isPianola: true`), so its chat works like any other.
 * Never selects it: enabling Pianola must not steal the user's place.
 */
export async function ensurePianolaAgent(): Promise<void> {
	if (useSessionStore.getState().sessions.some((session) => session.isPianola)) return;
	// The main process expands a tilde when the home lookup fails.
	const cwd = await (getHomeDirAsync() ?? Promise.resolve('~')).catch(() => '~');
	const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
	const pianola: Session = {
		...buildNewAgentRecord(
			{
				id: generateId(),
				name: 'Pianola',
				toolType: 'claude-code',
				cwd,
				saveToHistory: defaultSaveToHistory,
				showThinking: defaultShowThinking,
			},
			{ generateId }
		),
		toolType: 'claude-code',
		isGitRepo: false,
		claudeInteractive: newAgentClaudeInteractive('claude-code'),
		isPianola: true,
	};
	// Checked again inside the update: two near-simultaneous calls add one agent.
	useSessionStore
		.getState()
		.setSessions((sessions) =>
			sessions.some((session) => session.isPianola) ? sessions : [...sessions, pianola]
		);
}

/** Show a page of Pianola's workspace, recreating its agent if it was removed. */
export async function openPianola(page: PianolaPage = 'now'): Promise<void> {
	await ensurePianolaAgent();
	const pianola = useSessionStore.getState().sessions.find((session) => session.isPianola);
	if (!pianola) return;
	const { setPianolaView, setPianolaPage } = useUIStore.getState();
	setPianolaPage(page);
	setPianolaView('dashboard');
	jumpToAgent(pianola.id);
}
