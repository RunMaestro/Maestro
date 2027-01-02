/**
 * The one way into Pianola: its pinned agent's workspace.
 *
 * The command palette, the menu and Settings all land here, so there is a single
 * place to answer, write rules and read the log.
 */

import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../shared/newAgentRecord';
import { joinPath } from '../../shared/formatters';
import { findBrowsableDirectory } from '../../shared/fileTreeRoot';
import { isSameDirectory } from '../../shared/sameDirectory';
import { MEMORY_CLI_PROVIDER_IDS } from '../../shared/pianola/memory';
import { updateSessionWith, useSessionStore } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore, type PianolaPage } from '../stores/uiStore';
import type { Session } from '../types';
import { withFileTreeRoot } from '../utils/fileTreeRoot';
import { getHomeDirAsync } from '../utils/homeDir';
import { generateId } from '../utils/ids';
import { isWebDesktop } from '../utils/runtimeContext';
import { applyDefaultAgentTokenProxy } from './agentGateway';
import { jumpToAgent } from './agentNavigation';

/** Pianola's own folder, inside Maestro's data folder. */
async function ownFolder(): Promise<string> {
	const folder = joinPath(await window.maestro.sync.getDefaultPath(), 'pianola');
	await window.maestro.fs.mkdir(folder);
	return folder;
}

/**
 * Older Pianola agents run in the home folder, and their chats can only resume
 * there. Leave that alone and point the Files panel at Pianola's own folder, so
 * it does not list everything the user has.
 */
async function showOwnFolder(pianola: Session): Promise<void> {
	if (isWebDesktop() || !isSameDirectory(pianola.cwd, (await getHomeDirAsync()) ?? '~')) return;
	const folder = await ownFolder();
	// Offered once. Whoever switches the panel back afterwards meant it.
	if (findBrowsableDirectory(pianola.additionalDirectories, folder)) return;
	updateSessionWith(pianola.id, (session) =>
		withFileTreeRoot(
			{
				...session,
				additionalDirectories: [
					...(session.additionalDirectories ?? []),
					{ path: folder, read: true, write: true, description: 'Pianola' },
				],
			},
			folder
		)
	);
}

/**
 * Create the pinned Pianola agent unless one exists. It is an ordinary agent
 * (`isPianola: true`), so its chat works like any other. It runs on Claude Code, or on
 * the provider and model of `like`, the agent it is switched on for: its provider also
 * reads the finished turns, and may be the only one that is signed in.
 * Never selects it: enabling Pianola must not steal the user's place.
 */
export async function ensurePianolaAgent(like?: Session): Promise<void> {
	const existing = useSessionStore.getState().sessions.find((session) => session.isPianola);
	if (existing) return showOwnFolder(existing);
	const cwd = await ownFolder();
	const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
	const supported = (session: Session | undefined): session is Session =>
		!!session && (MEMORY_CLI_PROVIDER_IDS as readonly string[]).includes(session.toolType);
	const own = supported(like)
		? like
		: useSessionStore
				.getState()
				.sessions.find((session) => !session.isPianola && supported(session));
	const toolType = own?.toolType ?? 'claude-code';
	const pianola: Session = {
		...buildNewAgentRecord(
			{
				id: generateId(),
				name: 'Pianola',
				toolType,
				cwd,
				saveToHistory: defaultSaveToHistory,
				showThinking: defaultShowThinking,
			},
			{ generateId }
		),
		toolType,
		isGitRepo: false,
		claudeInteractive: newAgentClaudeInteractive(toolType),
		...(own?.customModel ? { customModel: own.customModel } : {}),
		...(own?.customPath ? { customPath: own.customPath } : {}),
		isPianola: true,
	};
	// Checked again inside the update: two near-simultaneous calls add one agent.
	useSessionStore
		.getState()
		.setSessions((sessions) =>
			sessions.some((session) => session.isPianola) ? sessions : [...sessions, pianola]
		);
	await applyDefaultAgentTokenProxy(pianola.id);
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
