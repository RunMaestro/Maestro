/**
 * Answers `navigate_command` (`maestro-cli nav` and the voice Operator) with the
 * same functions the keyboard calls:
 *
 *   - `unread`         the Next / Previous Unread walk (`goToUnread`)
 *   - `agent`          Next / Previous Agent, App's `cycleSession`, or one agent
 *                      by its place in that same order (`jumpToCycleRow`)
 *   - `tab`            Next / Previous Tab, the tab store's unified-order walk,
 *                      or one tab by its place, the way Cmd+1 to Cmd+9 resolve it
 *   - `unread-filter`  `setUnreadFilter`, the bell's and the tab bar's filters
 *   - `where`          a read of where the window is, and of the modal on top
 *   - `panel`          the Left Bar and Right Bar, through the UI store's own setters
 *   - `commands`       the command palette's rows (`paletteCommandRegistry`)
 *   - `command`        one of those rows, run by id
 *   - `file`           Fuzzy File Search's first hit (`rankFilesByQuery`), opened
 *   - `browse`         the browser tab in front pointed at an address, the way
 *                      its address bar resolves typing
 *   - `dismiss`        Escape on the top modal, through the layer stack
 *   - `type`           the focused box, found by dictation's own resolver
 *                      (`focusedDictationTarget`), or the composer of the tab
 *                      in front through `insertIntoAgentComposer`
 *   - `scroll`, `press`, `look`  the gestures (`interfaceGestures.ts`), once
 *                      the panel they name is open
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
import type { GestureArea, GestureRequest } from '../../shared/interfaceGestures';
import { isWebUrl } from '../../shared/urlRoutingHint';
import {
	navigateIndexOutOfRange,
	resolveNavigateIndex,
	type NavigateDirection,
	type NavigateIndex,
	type NavigateLocation,
	type NavigateRequest,
	type NavigateResult,
	type NavigateTabKind,
	type PanelMode,
	type PanelState,
	type RightPanelTabId,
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
import { isEditingTextTarget } from '../utils/editableTarget';
import {
	markModals,
	modalsAskedSince,
	modalsDrawnSince,
	readOpenModal,
	type ModalMark,
} from '../utils/openModals';
import { flattenPreviewableFiles, rankFilesByQuery } from '../utils/fileSearch';
import { resolveActiveTabRef, resolveTabRefTitle } from '../utils/panelLayout';
import { getStripUnifiedTabOrder, getTabDisplayName } from '../utils/tabHelpers';
import {
	isAiComposerElement,
	textFieldLabel,
	type DictationTarget,
} from '../utils/dictationTargets';
import { isWebDesktop } from '../utils/runtimeContext';
import { focusedDictationTarget } from './dictation';
import { sendDraftMessages } from './draftMessages';
import { runLook, runPress, runScroll, waitFor } from './interfaceGestures';
import { openAgentFile } from './openAgentFile';
import {
	eraseFromAgentComposer,
	insertIntoAgentComposer,
	resolveComposerTargetTab,
} from './quoteIntoComposer';
import { describePaletteCommands, requestPaletteCommands } from './paletteCommandRegistry';
import { readUnreadFilters, setUnreadFilter } from './unreadFilters';
import { goToUnread } from './unreadNavigation';

/**
 * The agent walk App owns: a step (Cmd+] / Cmd+[) and a jump to one row of the
 * same order by 0-based position. One registration, so a position cannot be
 * counted on a different list than the step walks.
 */
export interface AgentCycleHandlers {
	cycle: (direction: 'next' | 'prev') => void;
	jumpTo: (position: number | 'last') => { count: number; landed: boolean };
}

let agentCycle: AgentCycleHandlers | null = null;

/** Wire the agent walk. Called by App with `useCycleSession`'s pair, and with `null` on teardown. */
export function registerCycleAgent(handlers: AgentCycleHandlers | null): void {
	agentCycle = handlers;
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

function cycleAgent(cycle: AgentCycleHandlers, direction: NavigateDirection): boolean {
	const before = useSessionStore.getState().activeSessionId;
	cycle.cycle(direction === 'next' ? 'next' : 'prev');
	return useSessionStore.getState().activeSessionId !== before;
}

/** Land on the agent at a 1-based place in the walk, or refuse with how many there are. */
function jumpToAgent(cycle: AgentCycleHandlers, index: NavigateIndex): NavigateResult {
	const before = readNavigateLocation();
	const jump = cycle.jumpTo(index === 'last' ? 'last' : index - 1);
	if (!jump.landed) return { success: false, error: navigateIndexOutOfRange('agent', jump.count) };
	return answer(movedFrom(before));
}

/**
 * Land on the tab at a 1-based place in the tab strip, through the resolver
 * Cmd+1 to Cmd+9 and Cmd+0 use, so "tab three" and Cmd+3 cannot disagree.
 */
function jumpToTab(index: NavigateIndex): NavigateResult {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return { success: false, error: 'No agent is open' };
	const { showUnreadOnly } = useUIStore.getState();
	const count = getStripUnifiedTabOrder(session, showUnreadOnly).length;
	const slot = resolveNavigateIndex(index, count);
	if (slot === null) return { success: false, error: navigateIndexOutOfRange('tab', count) };
	const before = readNavigateLocation();
	const store = useTabStore.getState();
	const result =
		index === 'last'
			? store.navigateToLast(showUnreadOnly)
			: store.navigateToIndex(slot, showUnreadOnly);
	if (!result) return { success: false, error: `Tab ${slot + 1} cannot be opened right now` };
	if (result.type === 'ai' && result.id && !isWebDesktop()) {
		noteDesktopAiTabSelection(result.session.id, result.id);
	}
	return answer(movedFrom(before));
}

/** Whether the agent or the tab in front changed since `before`. */
function movedFrom(before: NavigateLocation): boolean {
	const after = readNavigateLocation();
	return after.agentId !== before.agentId || after.tabId !== before.tabId;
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
		modal: readOpenModal(),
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
	const before = markModals();
	await command.run();
	await modalsSettled(before);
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

/**
 * Type into the composer of the tab in front, through the path a quote takes
 * (`insertIntoAgentComposer`, which also brings that tab up), and send it with
 * the draft send `maestro-cli drafts send` uses: queued as the composer's own
 * Send would queue it.
 */
function typeIntoComposer(text: string, submit: boolean, exact: boolean): NavigateResult {
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return { success: false, error: 'No agent is open to type into' };
	const target = resolveComposerTargetTab(session.id);
	if (!target) return { success: false, error: `${session.name} has no AI tab to type into` };
	// A bare submit sends the draft as it stands.
	const tabId =
		text === ''
			? target.tab.id
			: insertIntoAgentComposer(session.id, text, { format: exact ? 'exact' : 'text' });
	if (!tabId) return { success: false, error: `${session.name} has no AI tab to type into` };
	if (submit && sendDraftMessages([tabId], session.id).missing.length > 0) {
		return {
			success: false,
			error:
				'Typed into the composer, but this draft cannot be sent from here. Send it from the composer.',
		};
	}
	return answer(false, {
		typedInto: 'composer',
		typedLabel: getTabDisplayName(target.tab, session.agentSessionId),
		submitted: submit,
	});
}

/** One turn of the event loop: a controlled box re-renders with the typed text before its submit reads it. */
const afterRender = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Type into the box that has focus, found the way the dictation shortcut finds
 * it, so a typed and a dictated sentence cannot land in different boxes. The
 * AI composer, or no box at all, means the composer of the tab in front: its
 * text goes through the tab's draft, where a send reads it.
 *
 * `submit` presses the box's own submit once the text is in. A box with none
 * (an editor, where Enter is a line break) is refused before anything is typed.
 */
async function typeText(text: string, submit: boolean, exact: boolean): Promise<NavigateResult> {
	const target = focusedTypingTarget();
	if (!target) {
		if (focusRefusesTyping()) return { success: false, error: FOCUS_REFUSES_TYPING };
		return typeIntoComposer(text, submit, exact);
	}
	if (submit && !target.submit) {
		return { success: false, error: 'The focused box has nothing to submit. Type without submit.' };
	}
	// A bare submit presses the box's submit over what it already holds.
	if (text !== '' && !target.insert(text, { exact })) {
		return { success: false, error: 'The focused box cannot take text right now' };
	}
	const element = target.getElement();
	const typedLabel = element ? textFieldLabel(element) : null;
	let submitted = false;
	if (submit && target.submit) {
		await afterRender();
		submitted = target.submit();
	}
	return answer(false, {
		typedInto: 'field',
		...(typedLabel ? { typedLabel } : {}),
		submitted,
	});
}

/**
 * The box `type` and `erase` act on: the one that has focus, found the way
 * the dictation shortcut finds it, or null for the composer of the tab in
 * front (the AI composer itself counts as no box: its text is the tab's draft).
 */
function focusedTypingTarget(): DictationTarget | null {
	return isAiComposerElement(document.activeElement) ? null : focusedDictationTarget();
}

const FOCUS_REFUSES_TYPING =
	'The box that has focus does not take typed text. Click the box you mean first.';

/** `<input>` types that are a control to press, not a place for a caret. */
const PRESSED_INPUT_TYPES = new Set([
	'button',
	'checkbox',
	'color',
	'file',
	'image',
	'radio',
	'range',
	'reset',
	'submit',
]);

/**
 * Whether focus sits in something that takes keystrokes and is still no box
 * `type` may write to: a terminal, a password or read-only field, rich text, a
 * page in a browser tab. `type` and `erase` are refused there. Falling back to
 * the AI composer would put the words in a box the caller was not looking at,
 * and with `--submit` send that tab's whole draft to its agent.
 */
function focusRefusesTyping(): boolean {
	const focused = document.activeElement;
	if (!focused || isAiComposerElement(focused)) return false;
	if (focused.tagName === 'WEBVIEW') return true;
	if (focused instanceof HTMLInputElement && PRESSED_INPUT_TYPES.has(focused.type)) return false;
	return isEditingTextTarget(focused);
}

/**
 * Take `text` back off the end of the box `type` would type into, only when
 * that box still ends with exactly it: the undo of an exact `type`. Anything
 * else (the user edited it since, or typed past it) is refused and left as it
 * is, because the only safe answer to "is this what I typed?" is the box's own.
 */
function eraseText(text: string): NavigateResult {
	const notAtEnd = 'The box no longer ends with that text, so nothing was erased';
	const target = focusedTypingTarget();
	if (target) {
		if (!target.eraseEnd(text)) return { success: false, error: notAtEnd };
		const element = target.getElement();
		const typedLabel = element ? textFieldLabel(element) : null;
		return answer(false, { typedInto: 'field', ...(typedLabel ? { typedLabel } : {}) });
	}
	if (focusRefusesTyping()) return { success: false, error: FOCUS_REFUSES_TYPING };
	const session = selectActiveSession(useSessionStore.getState());
	if (!session) return { success: false, error: 'No agent is open to erase from' };
	const composer = resolveComposerTargetTab(session.id);
	const erased = composer ? eraseFromAgentComposer(session.id, text) : null;
	if (!composer || erased === null) {
		return { success: false, error: `${session.name} has no AI tab to erase from` };
	}
	if (erased === false) return { success: false, error: notAtEnd };
	return answer(false, {
		typedInto: 'composer',
		typedLabel: getTabDisplayName(composer.tab, session.agentSessionId),
	});
}

/**
 * Open the panel an area is in, when it is shut or turned to another tab.
 * Answers whether that changed anything: a panel just opened is still drawing.
 */
function openGestureArea(area: GestureArea | undefined): boolean {
	if (area === 'left' || area === 'right') return setPanel(area, 'open');
	if (area === 'files' || area === 'history' || area === 'autorun') {
		return setPanel('right', 'open', area);
	}
	return false;
}

/** The longest a modal may take to draw once it is asked for: its code may load first. */
const MODAL_DRAW_MS = 1500;
/** The longest one may take to go once it agreed to close. */
const MODAL_CLOSE_MS = 400;

/**
 * Wait for the modal an action opened or closed, so the answer names the one
 * that is there now. Costs nothing when the action touched no modal.
 */
async function modalsSettled(before: ModalMark, closed = false): Promise<void> {
	if (!closed && !modalsAskedSince(before)) return;
	await waitFor(
		() => (modalsDrawnSince(before) ? true : null),
		closed ? MODAL_CLOSE_MS : MODAL_DRAW_MS
	);
}

/** Scroll, press or look, in a part of the window that is open by the time it runs. */
async function runGesture(request: GestureRequest): Promise<NavigateResult> {
	const before = markModals();
	const opened = openGestureArea(request.area);
	const outcome =
		request.action === 'scroll'
			? await runScroll(request, opened)
			: request.action === 'press'
				? await runPress(request, opened)
				: await runLook(request, opened);
	if (!outcome.ok) {
		const { ok: _ok, ...refusal } = outcome;
		return { success: false, ...refusal, modal: readOpenModal() };
	}
	if (request.action === 'press') await modalsSettled(before);
	const { ok: _ok, moved, ...extra } = outcome;
	return answer(moved === true, extra);
}

/** The verbs that wait on something: the palette to publish, a modal to agree to close, a box or a list to render. */
type AsyncNavigateAction = 'commands' | 'command' | 'dismiss' | 'type' | GestureRequest['action'];

/**
 * Run one validated navigation command and report where the window landed.
 * Synchronous for every verb that is a store write, so a caller that moves and
 * then reads does not have to wait a tick; the ones that wait say so by type.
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
			if (!agentCycle) {
				return { success: false, error: 'Agent navigation is not available in this window' };
			}
			return 'index' in request
				? jumpToAgent(agentCycle, request.index)
				: answer(cycleAgent(agentCycle, request.direction));
		case 'tab':
			return 'index' in request
				? jumpToTab(request.index)
				: answer(cycleActiveTab(request.direction));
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
		case 'dismiss': {
			const before = markModals();
			if (!dismissTopLayerHandler) {
				return Promise.resolve({
					success: false,
					error: 'Nothing can be dismissed in this window',
				});
			}
			return dismissTopLayerHandler().then(async (closed) => {
				if (closed) await modalsSettled(before, true);
				return answer(closed);
			});
		}
		case 'type':
			return typeText(request.text, request.submit === true, request.exact === true);
		case 'erase':
			return eraseText(request.text);
		case 'scroll':
		case 'press':
		case 'look':
			return runGesture(request);
	}
}
