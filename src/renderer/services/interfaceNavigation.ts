/**
 * Answers `navigate_command` (`maestro-cli nav` and the voice Operator) with the
 * same functions the keyboard calls:
 *
 *   - `unread`         the Next / Previous Unread walk (`goToUnread`)
 *   - `agent`          Next / Previous Agent, App's `cycleSession`
 *   - `tab`            Next / Previous Tab, the tab store's unified-order walk
 *   - `unread-filter`  `setUnreadFilter`, the bell's and the tab bar's filters
 *   - `where`          a read of where the window is
 *   - `panel`          the Left Bar and Right Bar, through the UI store's own setters
 *   - `commands`       the command palette's rows (`paletteCommandRegistry`)
 *   - `command`        one of those rows, run by id
 *   - `file`           Fuzzy File Search's first hit (`rankFilesByQuery`), opened
 *   - `browse`         the browser tab in front pointed at an address, the way
 *                      its address bar resolves typing
 *   - `dismiss`        Escape on the top modal, through the layer stack
 *
 * Next Agent lives in App's hook tree (it needs the Left Bar order, the nav
 * history, and group chats), so App registers it here, the arrangement
 * `unreadNavigation.ts` uses for the unread walk. Everything else reads the
 * stores at call time.
 *
 * Every verb answers with where the window ended up, so a caller can say it
 * out loud or verify it, without a second round trip.
 */

import { resolveFileTreeRoot } from '../../shared/fileTreeRoot';
import { isWebUrl } from '../../shared/urlRoutingHint';
import type {
	NavigateDirection,
	NavigateLocation,
	NavigateRequest,
	NavigateResult,
	NavigateTabKind,
	PanelMode,
	PanelState,
	RightPanelTabId,
} from '../../shared/interfaceNavigation';
import { selectActiveSession, updateBrowserTab, useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { useUIStore } from '../stores/uiStore';
import {
	DEFAULT_BROWSER_TAB_URL,
	getBrowserTabTitle,
	resolveBrowserTabNavigationTarget,
} from '../utils/browserTabPersistence';
import { noteDesktopAiTabSelection } from '../utils/desktopTabSelectionSync';
import { flattenPreviewableFiles, rankFilesByQuery } from '../utils/fileSearch';
import { resolveActiveTabRef, resolveTabRefTitle } from '../utils/panelLayout';
import { isWebDesktop } from '../utils/runtimeContext';
import { openAgentFile } from './openAgentFile';
import { describePaletteCommands, requestPaletteCommands } from './paletteCommandRegistry';
import { readUnreadFilters, setUnreadFilter } from './unreadFilters';
import { goToUnread } from './unreadNavigation';

export type CycleAgentHandler = (direction: 'next' | 'prev') => void;

let cycleAgentHandler: CycleAgentHandler | null = null;

/** Wire Next / Previous Agent. Called by App with its `cycleSession`, and with `null` on teardown. */
export function registerCycleAgent(fn: CycleAgentHandler | null): void {
	cycleAgentHandler = fn;
}

export type DismissTopLayerHandler = () => Promise<boolean>;

let dismissTopLayerHandler: DismissTopLayerHandler | null = null;

/** Wire "close the top modal". Called by `LayerStackProvider`, and with `null` on teardown. */
export function registerDismissTopLayer(fn: DismissTopLayerHandler | null): void {
	dismissTopLayerHandler = fn;
}

/** Where the window is right now: the agent in front and its tab in front. */
export function readNavigateLocation(): NavigateLocation {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) {
		return { agentId: null, agentName: null, tabId: null, tabName: null, tabKind: null };
	}
	const ref = resolveActiveTabRef(session);
	const tabKind: NavigateTabKind | null = ref && ref.type !== 'group' ? ref.type : null;
	return {
		agentId: session.id,
		agentName: session.name,
		tabId: tabKind ? ref!.id : null,
		tabName: tabKind ? resolveTabRefTitle(session, ref!) : null,
		tabKind,
	};
}

/** Next / Previous Tab in unified order, honouring the tab unread filter as the shortcut does. */
export function cycleActiveTab(direction: NavigateDirection): boolean {
	const { showUnreadOnly } = useUIStore.getState();
	const store = useTabStore.getState();
	const result =
		direction === 'next'
			? store.navigateToNext(showUnreadOnly)
			: store.navigateToPrev(showUnreadOnly);
	if (!result) return false;
	if (result.type === 'ai' && result.id && !isWebDesktop()) {
		noteDesktopAiTabSelection(result.session.id, result.id);
	}
	return true;
}

function cycleAgent(direction: NavigateDirection): boolean {
	if (!cycleAgentHandler) return false;
	const before = useSessionStore.getState().activeSessionId;
	cycleAgentHandler(direction === 'next' ? 'next' : 'prev');
	return useSessionStore.getState().activeSessionId !== before;
}

/** Which side panels are open. A hidden Left Bar is a closed one. */
export function readPanelState(): PanelState {
	const ui = useUIStore.getState();
	return {
		left: ui.leftSidebarOpen && !ui.leftSidebarHidden,
		right: ui.rightPanelOpen,
		rightTab: ui.activeRightTab,
	};
}

function answer(moved: boolean, extra: Partial<NavigateResult> = {}): NavigateResult {
	return {
		success: true,
		moved,
		location: readNavigateLocation(),
		filters: readUnreadFilters(),
		panels: readPanelState(),
		...extra,
	};
}

/**
 * Open, close or flip a side panel. Closing the Left Bar folds it to its rail,
 * the state Cmd+B leaves it in; opening it also brings it back from hidden,
 * which a plain `setLeftSidebarOpen(true)` would not.
 */
function setPanel(side: 'left' | 'right', mode: PanelMode, tab?: RightPanelTabId): boolean {
	const before = readPanelState();
	const isOpen = side === 'left' ? before.left : before.right;
	// Naming a tab that is not the one showing is a request to see it, so a
	// toggle turns the open bar to it instead of closing the bar.
	const turnsTab = tab !== undefined && tab !== before.rightTab;
	const open = mode === 'toggle' ? !isOpen || turnsTab : mode === 'open';
	const ui = useUIStore.getState();
	if (side === 'left') {
		if (open) useUIStore.setState({ leftSidebarHidden: false, leftSidebarOpen: true });
		else ui.setLeftSidebarOpen(false);
	} else {
		if (open && tab) ui.setActiveRightTab(tab);
		ui.setRightPanelOpen(open);
	}
	const after = readPanelState();
	return (
		before.left !== after.left || before.right !== after.right || before.rightTab !== after.rightTab
	);
}

/** Run one palette row by id, exactly as picking it in Cmd+K does. */
async function runPaletteCommand(id: string): Promise<NavigateResult> {
	const commands = await requestPaletteCommands();
	if (!commands) return { success: false, error: 'The command palette is not available yet' };
	const command = commands.find((entry) => entry.id === id);
	if (!command) {
		return {
			success: false,
			error: `No command "${id}" right now (list them with \`maestro-cli nav commands\`)`,
		};
	}
	await command.run();
	return answer(true, { ran: { id: command.id, label: command.label } });
}

/** How many runner-up file matches an answer carries. */
const FILE_CANDIDATE_LIMIT = 5;

/** Open the file Fuzzy File Search ranks first for a query, on the agent in front. */
function openFileByQuery(query: string): NavigateResult {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return { success: false, error: 'No agent is open to search files in' };
	const files = flattenPreviewableFiles(session.fileTree ?? []);
	if (files.length === 0) {
		return { success: false, error: `${session.name} has no file list loaded yet` };
	}
	const hits = rankFilesByQuery(files, query);
	if (hits.length === 0) return { success: false, error: `No file matches "${query}"` };
	const [best, ...rest] = hits;
	openAgentFile(session.id, `${resolveFileTreeRoot(session)}/${best.fullPath}`);
	return answer(true, {
		file: { path: best.fullPath, name: best.name },
		candidates: rest.slice(0, FILE_CANDIDATE_LIMIT).map((file) => file.fullPath),
	});
}

/**
 * Point the browser tab in front at an address, or open a browser tab on it
 * when the tab in front is not one. The address is resolved the way the
 * address bar resolves typing: a URL loads, anything else is searched for.
 */
function browseTo(address: string): NavigateResult {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return { success: false, error: 'No agent is open to browse in' };
	const target = resolveBrowserTabNavigationTarget(address);
	if (target.kind === 'error') return { success: false, error: target.message };
	const url = target.url;
	// Browsing is for the web. A local file opens through `nav file` or the Files panel,
	// so a `file:` address that arrives here (from the CLI or a remote client) is refused.
	if (url !== DEFAULT_BROWSER_TAB_URL && !isWebUrl(url)) {
		return {
			success: false,
			error: 'Only web addresses open in the browser; use nav file for a file',
		};
	}
	const ref = resolveActiveTabRef(session);
	if (ref?.type === 'browser') {
		// `requestedUrl` is the explicit-navigation field the tab's view acts on.
		updateBrowserTab(session.id, ref.id, (tab) => ({
			...tab,
			url,
			title: getBrowserTabTitle(url),
			isLoading: url !== DEFAULT_BROWSER_TAB_URL,
			requestedUrl: url,
		}));
	} else {
		window.dispatchEvent(
			new CustomEvent('maestro:openBrowserTab', { detail: { sessionId: session.id, url } })
		);
	}
	return answer(true, { url });
}

/** The verbs that wait on something: the palette to publish, a modal to agree to close. */
type AsyncNavigateAction = 'commands' | 'command' | 'dismiss';

/**
 * Run one validated navigation command and report where the window landed.
 * Synchronous for every verb that is a store write, so a caller that moves and
 * then reads does not have to wait a tick; the three that wait say so by type.
 */
export function runNavigateCommand(
	request: Extract<NavigateRequest, { action: AsyncNavigateAction }>
): Promise<NavigateResult>;
export function runNavigateCommand(
	request: Exclude<NavigateRequest, { action: AsyncNavigateAction }>
): NavigateResult;
export function runNavigateCommand(
	request: NavigateRequest
): NavigateResult | Promise<NavigateResult>;
export function runNavigateCommand(
	request: NavigateRequest
): NavigateResult | Promise<NavigateResult> {
	switch (request.action) {
		case 'where':
			return answer(false);
		case 'unread':
			return answer(goToUnread(request.direction).jumped);
		case 'agent':
			if (!cycleAgentHandler) {
				return { success: false, error: 'Agent navigation is not available in this window' };
			}
			return answer(cycleAgent(request.direction));
		case 'tab':
			return answer(cycleActiveTab(request.direction));
		case 'unread-filter':
			setUnreadFilter(request.scope, request.mode);
			return answer(false);
		case 'panel':
			return answer(setPanel(request.side, request.mode, request.tab));
		case 'commands':
			return requestPaletteCommands().then((commands) =>
				commands
					? answer(false, { commands: describePaletteCommands(commands) })
					: { success: false, error: 'The command palette is not available yet' }
			);
		case 'command':
			return runPaletteCommand(request.id);
		case 'file':
			return openFileByQuery(request.query);
		case 'browse':
			return browseTo(request.address);
		case 'dismiss':
			if (!dismissTopLayerHandler) {
				return Promise.resolve({
					success: false,
					error: 'Nothing can be dismissed in this window',
				});
			}
			return dismissTopLayerHandler().then((closed) => answer(closed));
	}
}
