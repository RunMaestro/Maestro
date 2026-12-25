/**
 * Wire shape for the `navigate_command` message: moving around the interface
 * the way the keyboard does, from outside the renderer.
 *
 * The verbs are keyboard actions a person already has and reads, and three
 * gestures (what a hand on the trackpad does, `interfaceGestures.ts`):
 *
 *   - `where`          a read: which agent and tab the window is on, which
 *                      unread filters are on, and which side panels are open.
 *                      Every write below answers with it too, so a script (or a
 *                      voice) can say where it landed.
 *   - `overview`       a read: every agent and tab with the state it is in
 *                      (unread, working, starred, snoozed, drafts, the queue),
 *                      which answers "how many unread tabs do I have"
 *   - `unread`         Next / Previous Unread Tab
 *   - `agent`          Next / Previous Agent (Cmd+] / Cmd+[), or one by its
 *                      place in that same walk ("agent three", "last agent"),
 *                      or by its name. The walk's rows include group chats
 *   - `tab`            Next / Previous Tab (Cmd+Shift+] / Cmd+Shift+[), or one
 *                      by its place in the tab strip (Cmd+1 to Cmd+9, Cmd+0),
 *                      or by its name
 *   - `unread-filter`  the Left Bar bell (agents), the tab bar filter (tabs), or
 *                      both together, switched on, off, or flipped
 *   - `panel`          the Left Bar or the Right Bar opened, closed, or flipped,
 *                      and the Right Bar turned to Files, History, or Auto Run
 *   - `commands`       a read: every command the command palette (Cmd+K) lists
 *                      right now, by id and label
 *   - `command`        run one of them by id, exactly as picking its row does
 *   - `file`           open the file Fuzzy File Search ranks first for a query
 *   - `browse`         point the browser tab in front at an address (or open
 *                      one), resolved the way its address bar resolves typing
 *   - `dismiss`        Escape: close the modal on top. `moved` says whether one
 *                      closed (false when nothing was open, or it refused)
 *   - `type`           type text into the box that has focus, as dictation does,
 *                      or into the composer of the tab in front when no box has
 *                      focus; `submit` then presses that box's own Enter or Send
 *   - `erase`          take text back off the end of that same box, only when
 *                      the box still ends with exactly that text (Backspace over
 *                      it; voice dictation's "scratch that")
 *   - `scroll`         move one part of the window, and say where it is now
 *   - `press`          press what is on screen, by the name it shows
 *   - `look`           a read: where each part is scrolled to, and what a press
 *                      can name
 *
 * Two callers share it: `maestro-cli nav` and the A Cappella Operator ("next
 * agent", "show unread only", "collapse the left panel"). Both reach the
 * renderer over the one `remote:navigateCommand` channel and the same functions
 * the shortcuts call, so a voice, a script, and a keystroke cannot drive the
 * interface differently.
 *
 * Lives in `shared/` because all three processes need it: the CLI builds the
 * request, main validates it on the way through, and the renderer answers it.
 */

import {
	GESTURE_ACTIONS,
	GESTURE_REFUSALS,
	normalizeScreenReport,
	normalizeScreenTarget,
	normalizeScrollReport,
	parseGestureRequest,
	type GestureRefusal,
	type GestureRequest,
	type ScreenReport,
	type ScreenTarget,
	type ScrollReport,
} from './interfaceGestures';
import {
	boundedText,
	NAVIGATE_INDEX_ERROR,
	oneOf,
	parseNavigateIndex,
	type NavigateIndex,
} from './navigateFields';
import { describeModal, normalizeModalReport, type ModalReport } from './modalReport';
import { stripControlCharacters } from './stringUtils';
import { normalizeWorkspaceOverview, type WorkspaceOverview } from './workspaceOverview';

export { MAX_NAVIGATE_INDEX, type NavigateIndex } from './navigateFields';

export const NAVIGATE_COMMAND = 'navigate_command';
export const NAVIGATE_COMMAND_RESULT = 'navigate_command_result';

export const NAVIGATE_ACTIONS = [
	'where',
	'overview',
	'unread',
	'agent',
	'tab',
	'unread-filter',
	'panel',
	'commands',
	'command',
	'file',
	'browse',
	'dismiss',
	'type',
	'erase',
	...GESTURE_ACTIONS,
] as const;
export type NavigateAction = (typeof NAVIGATE_ACTIONS)[number];

export type NavigateDirection = 'next' | 'previous';

/** Which unread filter: the Left Bar's agent filter, the tab bar's, or both. */
export const UNREAD_FILTER_SCOPES = ['agents', 'tabs', 'both'] as const;
export type UnreadFilterScope = (typeof UNREAD_FILTER_SCOPES)[number];

export const UNREAD_FILTER_MODES = ['on', 'off', 'toggle'] as const;
export type UnreadFilterMode = (typeof UNREAD_FILTER_MODES)[number];

/** Which side panel: the Left Bar (agents) or the Right Bar (Files, History, Auto Run). */
export const PANEL_SIDES = ['left', 'right'] as const;
export type PanelSide = (typeof PANEL_SIDES)[number];

export const PANEL_MODES = ['open', 'close', 'toggle'] as const;
export type PanelMode = (typeof PANEL_MODES)[number];

/** The Right Bar's tabs, by the ids the renderer's `RightPanelTab` uses. */
export const RIGHT_PANEL_TABS = ['files', 'history', 'autorun'] as const;
export type RightPanelTabId = (typeof RIGHT_PANEL_TABS)[number];

export const RIGHT_PANEL_TAB_LABELS: Record<RightPanelTabId, string> = {
	files: 'Files',
	history: 'History',
	autorun: 'Auto Run',
};

/** Longest command id, file query, and address a request may carry. */
const MAX_COMMAND_ID_CHARS = 200;
/** Longest agent or tab name a request may carry. */
const MAX_TARGET_NAME_CHARS = 300;
const MAX_FILE_QUERY_CHARS = 300;
const MAX_BROWSE_ADDRESS_CHARS = 2000;

/** Longest text one `type` request may carry. */
export const MAX_TYPE_TEXT_CHARS = 20_000;

/** One navigation command, already validated. */
export type NavigateRequest =
	| { action: 'where' }
	| { action: 'overview' }
	| { action: 'unread' | 'agent' | 'tab'; direction: NavigateDirection }
	/** An agent or a tab by position: "agent three", "last tab", Cmd+3. */
	| { action: 'agent' | 'tab'; index: NavigateIndex }
	/** An agent, or a tab of the agent in front, by name or id. */
	| { action: 'agent' | 'tab'; name: string }
	| { action: 'unread-filter'; scope: UnreadFilterScope; mode: UnreadFilterMode }
	/** `tab` belongs to the Right Bar: it turns the bar to that tab and opens it. */
	| { action: 'panel'; side: PanelSide; mode: PanelMode; tab?: RightPanelTabId }
	| { action: 'commands' }
	| { action: 'dismiss' }
	| { action: 'command'; id: string }
	| { action: 'file'; query: string }
	| { action: 'browse'; address: string }
	/**
	 * Type into the focused box (or the composer); `submit` presses its Enter or
	 * Send. `exact` writes the text as given, with no spaces added around it (the
	 * caller already spaced it, as dictation mode does). With `submit`, the text
	 * may be empty: the box is submitted as it stands.
	 */
	| { action: 'type'; text: string; submit?: boolean; exact?: boolean }
	/** Take `text` off the end of the focused box (or the composer), only if it ends with it. */
	| { action: 'erase'; text: string }
	/** Scroll, press or look at what is on screen. */
	| GestureRequest;

/**
 * Where a `type` request put its text: a text box that had focus (a search
 * field, a rename box, an editor), or the composer of the AI tab in front.
 */
export type TypedInto = 'field' | 'composer';

/** What kind of tab is in front. */
export type NavigateTabKind = 'ai' | 'terminal' | 'browser' | 'file' | 'sketch';

/** Where the window is: the agent in front and the tab in front of it. */
export interface NavigateLocation {
	agentId: string | null;
	agentName: string | null;
	tabId: string | null;
	tabName: string | null;
	tabKind: NavigateTabKind | null;
	/** Set when a group chat is in front. It covers the agent, so every field above is null. */
	groupChat?: { id: string; name: string };
}

/** The two unread filters. */
export interface UnreadFilterState {
	agents: boolean;
	tabs: boolean;
}

/** Which side panels are open, and the tab the Right Bar is turned to. */
export interface PanelState {
	left: boolean;
	right: boolean;
	rightTab: RightPanelTabId;
}

/**
 * One command palette row, as `commands` lists it. The id is what `command`
 * runs; the label is what the palette draws, and what a voice matches against.
 */
export interface PaletteCommandInfo {
	id: string;
	label: string;
	/** Extra words the palette's own search matches the command by. */
	keywords?: string[];
	/** The command's hotkey, formatted for this platform, when it has one. */
	shortcut?: string;
}

/** What the renderer answers every navigation command with. */
export interface NavigateResult {
	success: boolean;
	error?: string;
	/** Set on a refused gesture: why, for a caller that acts on it. */
	code?: GestureRefusal;
	/**
	 * Whether a move moved anything. False for an unread walk with nothing
	 * unread, or a cycle with one agent; always false for `where` and filters.
	 * For a `scroll` it is measured: true only when the view is somewhere else now.
	 */
	moved?: boolean;
	location?: NavigateLocation;
	filters?: UnreadFilterState;
	panels?: PanelState;
	/** The modal on top after the action, or null when none is open. A refused gesture says it too. */
	modal?: ModalReport | null;
	/** Answered by `commands`: the palette's rows. */
	commands?: PaletteCommandInfo[];
	/** Answered by `overview`: every agent and tab, and the state it is in. */
	overview?: WorkspaceOverview;
	/** Answered by `command`: the row that ran. */
	ran?: { id: string; label: string };
	/** Answered by `file`: the file that opened, relative to the agent's Files root. */
	file?: { path: string; name: string };
	/**
	 * Answered by `file`: the next-best matches, for a caller that wants to offer
	 * them. On a refused `press`, the nearest names that are on screen.
	 */
	candidates?: string[];
	/** Answered by `browse`: the address the tab was pointed at. */
	url?: string;
	/** Answered by `type` and `erase`: the kind of box the text went into (or came out of). */
	typedInto?: TypedInto;
	/** Answered by `type` and `erase`: a short name for that box ("Search files", "Auth bug"). */
	typedLabel?: string;
	/** Answered by `type`: whether the box was submitted after the text went in. */
	submitted?: boolean;
	/** Answered by `scroll`: where that part of the window is now. */
	scroll?: ScrollReport;
	/** Answered by `press`: what was pressed, in the state the press left it. */
	pressed?: ScreenTarget;
	/** Answered by `look`: what is on screen. */
	screen?: ScreenReport;
}

/**
 * Actions a web-desktop browser may not send. They run a palette row, browse
 * the open web, open a file, type into whatever box has focus on this computer,
 * press (or read) whatever is on its screen, or name every agent and tab, so only the CLI (the user's own shell) gets
 * them over the bridge. A remote browser session can still move panels and agents, and scroll.
 */
export const NAVIGATE_CLI_ONLY_ACTIONS: ReadonlySet<string> = new Set([
	'overview',
	'commands',
	'command',
	'browse',
	'file',
	'type',
	'erase',
	'press',
	'look',
]);

/**
 * Validate a raw `navigate_command` message. Runs in main, between a CLI that
 * can be any version and a renderer that must never get a half-formed request.
 */
export function parseNavigateRequest(
	message: Record<string, unknown>
): { ok: true; request: NavigateRequest } | { ok: false; error: string } {
	const { action } = message;
	if (!oneOf(NAVIGATE_ACTIONS, action)) {
		return {
			ok: false,
			error: `Invalid or missing navigate action. Must be one of: ${NAVIGATE_ACTIONS.join(', ')}`,
		};
	}
	if (action === 'where' || action === 'overview') return { ok: true, request: { action } };
	if (action === 'unread-filter') {
		const { scope, mode } = message;
		if (!oneOf(UNREAD_FILTER_SCOPES, scope)) {
			return {
				ok: false,
				error: `Unread filter scope must be one of: ${UNREAD_FILTER_SCOPES.join(', ')}`,
			};
		}
		if (!oneOf(UNREAD_FILTER_MODES, mode)) {
			return {
				ok: false,
				error: `Unread filter mode must be one of: ${UNREAD_FILTER_MODES.join(', ')}`,
			};
		}
		return { ok: true, request: { action, scope, mode } };
	}
	if (action === 'panel') return parsePanelRequest(message);
	if (action === 'commands' || action === 'dismiss') return { ok: true, request: { action } };
	if (action === 'command') {
		const id = boundedText(message.id, MAX_COMMAND_ID_CHARS);
		if (!id) return { ok: false, error: 'A command id is required (list them with `commands`)' };
		return { ok: true, request: { action, id } };
	}
	if (action === 'file') {
		const query = boundedText(message.query, MAX_FILE_QUERY_CHARS);
		if (!query) return { ok: false, error: 'A file name or part of one is required' };
		return { ok: true, request: { action, query } };
	}
	if (action === 'browse') {
		const address = boundedText(message.address, MAX_BROWSE_ADDRESS_CHARS);
		if (!address) return { ok: false, error: 'An address is required' };
		return { ok: true, request: { action, address } };
	}
	if (action === 'type') return parseTypeRequest(message);
	if (action === 'erase') return parseEraseRequest(message);
	if (oneOf(GESTURE_ACTIONS, action)) return parseGestureRequest(action, message);
	if (message.name !== undefined) {
		if (action === 'unread') return { ok: false, error: 'The unread walk takes a direction only' };
		if (message.direction !== undefined || message.index !== undefined) {
			return { ok: false, error: 'Give a name, a direction or an index, not two of them' };
		}
		const name = boundedText(message.name, MAX_TARGET_NAME_CHARS);
		if (!name) return { ok: false, error: `The name of the ${action} is required` };
		return { ok: true, request: { action, name } };
	}
	if (message.index !== undefined) {
		if (action === 'unread') return { ok: false, error: 'The unread walk takes a direction only' };
		if (message.direction !== undefined) {
			return { ok: false, error: 'Give a direction or an index, not both' };
		}
		const index = parseNavigateIndex(message.index);
		if (index === null) {
			return { ok: false, error: NAVIGATE_INDEX_ERROR };
		}
		return { ok: true, request: { action, index } };
	}
	const direction = message.direction ?? 'next';
	if (direction !== 'next' && direction !== 'previous') {
		return {
			ok: false,
			error:
				action === 'unread'
					? 'Direction must be next or previous'
					: 'Direction must be next or previous (or give an index: first, last, or a number, or a name)',
		};
	}
	return { ok: true, request: { action, direction } };
}

/**
 * The fields one CLI target word asks for: `next` and `previous` are a walk,
 * `first`, `last` and a number are a place, and anything else is a name.
 */
export function navigateTargetFields(word: string | undefined): {
	direction?: string;
	index?: NavigateIndex;
	name?: string;
} {
	const target = word?.trim().toLowerCase();
	if (target === 'first') return { index: 1 };
	if (target === 'last') return { index: 'last' };
	if (target && /^-?\d+(?:\.\d+)?$/.test(target)) return { index: Number(target) };
	if (target === undefined) return {};
	return target === 'next' || target === 'previous'
		? { direction: target }
		: { name: word!.trim() };
}

/** "There are only 4 agents." / "There is only 1 tab." / "There are no tabs." */
export function navigateIndexOutOfRange(noun: 'agent' | 'tab', count: number): string {
	if (count <= 0) return `There are no ${noun}s.`;
	if (count === 1) return `There is only 1 ${noun}.`;
	return `There are only ${count} ${noun}s.`;
}

/** The 0-based slot an index names in a list of `count`, or null when it is past the end. */
export function resolveNavigateIndex(index: NavigateIndex, count: number): number | null {
	if (count <= 0) return null;
	if (index === 'last') return count - 1;
	return index <= count ? index - 1 : null;
}

/**
 * A `type` request. The text is cleaned by {@link typedText}. Empty text is a
 * bare submit, so it needs `submit`; text of only spaces or line breaks needs
 * `exact`, since spaced as typed it would come out as nothing.
 */
function parseTypeRequest(
	message: Record<string, unknown>
): { ok: true; request: NavigateRequest } | { ok: false; error: string } {
	if (message.submit !== undefined && typeof message.submit !== 'boolean') {
		return { ok: false, error: 'submit must be true or false' };
	}
	if (message.exact !== undefined && typeof message.exact !== 'boolean') {
		return { ok: false, error: 'exact must be true or false' };
	}
	const submit = message.submit === true;
	const exact = message.exact === true;
	const text = typedText(message.text, 'Text to type');
	if (!text.ok) return text;
	// Nothing to type is a bare submit. Only spaces or line breaks are text only
	// when typed exactly: spaced as typed, they would come out as nothing.
	if (text.text === '' ? !submit : !exact && text.text.trim() === '') {
		return { ok: false, error: 'Text to type is required' };
	}
	return {
		ok: true,
		request: {
			action: 'type',
			text: text.text,
			...(submit ? { submit: true } : {}),
			...(exact ? { exact: true } : {}),
		},
	};
}

/**
 * An `erase` request: the text to take off the end of the box, cleaned the way
 * `type` cleans it, so what is erased is what a `type` request would have
 * typed. A line break alone is text here: "new line" can be taken back.
 */
function parseEraseRequest(
	message: Record<string, unknown>
): { ok: true; request: NavigateRequest } | { ok: false; error: string } {
	const text = typedText(message.text, 'Text to erase');
	if (!text.ok) return text;
	if (text.text === '') return { ok: false, error: 'Text to erase is required' };
	return { ok: true, request: { action: 'erase', text: text.text } };
}

/**
 * Text for `type` or `erase`, its control characters removed (an escape, a
 * carriage return, a bidirectional override) but its line breaks and tabs kept,
 * and measured after that, so what reaches the box is what was checked.
 */
function typedText(
	raw: unknown,
	noun: string
): { ok: true; text: string } | { ok: false; error: string } {
	if (typeof raw !== 'string') return { ok: false, error: `${noun} is required` };
	const text = stripControlCharacters(raw);
	if (text.length > MAX_TYPE_TEXT_CHARS) {
		return {
			ok: false,
			error: `${noun} is longer than ${MAX_TYPE_TEXT_CHARS.toLocaleString('en-US')} characters`,
		};
	}
	return { ok: true, text };
}

/**
 * A `panel` request. The mode defaults to `toggle`, the keyboard's own verb;
 * with a `tab` it defaults to `open`, since naming a tab is asking to see it.
 */
function parsePanelRequest(
	message: Record<string, unknown>
): { ok: true; request: NavigateRequest } | { ok: false; error: string } {
	const { side, tab } = message;
	if (!oneOf(PANEL_SIDES, side)) {
		return { ok: false, error: `Panel side must be one of: ${PANEL_SIDES.join(', ')}` };
	}
	if (tab !== undefined && !oneOf(RIGHT_PANEL_TABS, tab)) {
		return { ok: false, error: `Panel tab must be one of: ${RIGHT_PANEL_TABS.join(', ')}` };
	}
	if (tab !== undefined && side !== 'right') {
		return { ok: false, error: 'Only the right panel has tabs' };
	}
	const mode = message.mode ?? (tab !== undefined ? 'open' : 'toggle');
	if (!oneOf(PANEL_MODES, mode)) {
		return { ok: false, error: `Panel mode must be one of: ${PANEL_MODES.join(', ')}` };
	}
	if (tab !== undefined && mode === 'close') {
		return { ok: false, error: 'A panel tab cannot be shown by closing the panel' };
	}
	return {
		ok: true,
		request: { action: 'panel', side, mode, ...(tab !== undefined ? { tab } : {}) },
	};
}

function stringOrNull(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function normalizeLocation(raw: unknown): NavigateLocation | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	const kind = r.tabKind;
	const groupChat = normalizeNamed(r.groupChat, 'id', 'name');
	return {
		agentId: stringOrNull(r.agentId),
		agentName: stringOrNull(r.agentName),
		tabId: stringOrNull(r.tabId),
		tabName: stringOrNull(r.tabName),
		tabKind:
			kind === 'ai' ||
			kind === 'terminal' ||
			kind === 'browser' ||
			kind === 'file' ||
			kind === 'sketch'
				? kind
				: null,
		...(groupChat ? { groupChat } : {}),
	};
}

/**
 * Narrow whatever the renderer sent back. The reply crosses an IPC boundary
 * from a process that can be another build, so a malformed answer becomes a
 * failure rather than a `success: undefined` reported as done.
 */
export function normalizeNavigateResult(raw: unknown): NavigateResult {
	if (!raw || typeof raw !== 'object') {
		return { success: false, error: 'Invalid navigate response' };
	}
	const r = raw as Record<string, unknown>;
	const modal = normalizeModalReport(r.modal);
	const candidates = Array.isArray(r.candidates)
		? r.candidates.filter((entry): entry is string => typeof entry === 'string')
		: [];
	if (r.success !== true) {
		return {
			success: false,
			error: typeof r.error === 'string' ? r.error : 'Navigate command failed',
			...(oneOf(GESTURE_REFUSALS, r.code) ? { code: r.code } : {}),
			...(candidates.length > 0 ? { candidates } : {}),
			...(modal !== undefined ? { modal } : {}),
		};
	}
	const filters =
		r.filters && typeof r.filters === 'object'
			? {
					agents: (r.filters as Record<string, unknown>).agents === true,
					tabs: (r.filters as Record<string, unknown>).tabs === true,
				}
			: undefined;
	const location = normalizeLocation(r.location);
	const panels = normalizePanels(r.panels);
	const commands = normalizeCommands(r.commands);
	const overview = normalizeWorkspaceOverview(r.overview);
	const ran = normalizeNamed(r.ran, 'id', 'label');
	const file = normalizeNamed(r.file, 'path', 'name');
	const scroll = normalizeScrollReport(r.scroll);
	const pressed = normalizeScreenTarget(r.pressed);
	const screen = normalizeScreenReport(r.screen);
	return {
		success: true,
		moved: r.moved === true,
		...(location ? { location } : {}),
		...(filters ? { filters } : {}),
		...(panels ? { panels } : {}),
		...(modal !== undefined ? { modal } : {}),
		...(commands ? { commands } : {}),
		...(overview ? { overview } : {}),
		...(ran ? { ran } : {}),
		...(file ? { file } : {}),
		...(candidates.length > 0 ? { candidates } : {}),
		...(typeof r.url === 'string' ? { url: r.url } : {}),
		...(r.typedInto === 'field' || r.typedInto === 'composer' ? { typedInto: r.typedInto } : {}),
		...(typeof r.typedLabel === 'string' ? { typedLabel: r.typedLabel } : {}),
		...(typeof r.submitted === 'boolean' ? { submitted: r.submitted } : {}),
		...(scroll ? { scroll } : {}),
		...(pressed ? { pressed } : {}),
		...(screen ? { screen } : {}),
	};
}

function normalizePanels(raw: unknown): PanelState | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	return {
		left: r.left === true,
		right: r.right === true,
		rightTab: oneOf(RIGHT_PANEL_TABS, r.rightTab) ? r.rightTab : 'files',
	};
}

function normalizeCommands(raw: unknown): PaletteCommandInfo[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const commands: PaletteCommandInfo[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const r = entry as Record<string, unknown>;
		if (typeof r.id !== 'string' || typeof r.label !== 'string') continue;
		const keywords = Array.isArray(r.keywords)
			? r.keywords.filter((word): word is string => typeof word === 'string')
			: [];
		commands.push({
			id: r.id,
			label: r.label,
			...(keywords.length > 0 ? { keywords } : {}),
			...(typeof r.shortcut === 'string' && r.shortcut ? { shortcut: r.shortcut } : {}),
		});
	}
	return commands;
}

/** An object of two named strings (`{ id, label }`, `{ path, name }`), or undefined. */
function normalizeNamed<A extends string, B extends string>(
	raw: unknown,
	first: A,
	second: B
): ({ [K in A]: string } & { [K in B]: string }) | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const r = raw as Record<string, unknown>;
	const a = r[first];
	const b = r[second];
	if (typeof a !== 'string' || typeof b !== 'string') return undefined;
	return { [first]: a, [second]: b } as { [K in A]: string } & { [K in B]: string };
}

/** "Backend, Auth bug" or "Backend": the agent, then the tab when it has a name. "Launch plan, group chat". */
export function describeNavigateLocation(location: NavigateLocation | undefined): string {
	if (location?.groupChat) return `${location.groupChat.name}, group chat`;
	if (!location?.agentName) return 'No agent';
	const tab = location.tabName?.trim();
	return tab ? `${location.agentName}, ${tab}` : location.agentName;
}

/**
 * Where a walk or a jump landed, and the modal still covering it: "Backend, Auth
 * bug. Settings is on top". A floating modal leaves the window in view, so it is not said.
 */
export function describeLanding(result: Pick<NavigateResult, 'location' | 'modal'>): string {
	const where = describeNavigateLocation(result.location);
	return result.modal && !result.modal.floating
		? `${where}. ${describeModal(result.modal)}`
		: where;
}

/** What `dismiss` did: closed the top modal, met one that did not go (or asks first), or found none. */
export function describeDismissed(result: Pick<NavigateResult, 'moved' | 'modal'>): string {
	const left = result.modal ? `. ${describeModal(result.modal)}` : '';
	if (result.moved) return `Closed the top modal${left}`;
	return left ? `Nothing closed${left}` : 'Nothing was open to close';
}

/** "Left Bar open, Right Bar open on History" / "Left Bar closed, Right Bar closed". */
export function describePanels(panels: PanelState): string {
	const left = `Left Bar ${panels.left ? 'open' : 'closed'}`;
	const right = panels.right
		? `Right Bar open on ${RIGHT_PANEL_TAB_LABELS[panels.rightTab]}`
		: 'Right Bar closed';
	return `${left}, ${right}`;
}

/** What one panel command left on screen: "Left Bar hidden", "Right Bar: History". */
export function describePanelChange(
	request: { side: PanelSide },
	panels: PanelState | undefined
): string {
	if (!panels) return request.side === 'left' ? 'Left Bar' : 'Right Bar';
	if (request.side === 'left') return panels.left ? 'Left Bar shown' : 'Left Bar hidden';
	return panels.right
		? `Right Bar: ${RIGHT_PANEL_TAB_LABELS[panels.rightTab]}`
		: 'Right Bar hidden';
}

/**
 * Where a `type` request's text went: "Typed into Search files", "Typed into
 * the Auth bug composer and sent it", "Typed into Search files and submitted it".
 */
export function describeTyped(
	result: Pick<NavigateResult, 'typedInto' | 'typedLabel' | 'submitted'>
): string {
	const place = typedPlace(result);
	if (!result.submitted) return `Typed into ${place}`;
	return `Typed into ${place} and ${result.typedInto === 'composer' ? 'sent it' : 'submitted it'}`;
}

/** Where an `erase` request took its text from: "Erased from Search files". */
export function describeErased(result: Pick<NavigateResult, 'typedInto' | 'typedLabel'>): string {
	return `Erased from ${typedPlace(result)}`;
}

/** "the Auth bug composer", "Search files", "the focused box". */
function typedPlace(result: Pick<NavigateResult, 'typedInto' | 'typedLabel'>): string {
	const label = result.typedLabel?.trim();
	if (result.typedInto === 'composer') return label ? `the ${label} composer` : 'the composer';
	return label || 'the focused box';
}

/** "Unread filter on for agents and tabs" / "Unread filters off". */
export function describeUnreadFilters(filters: UnreadFilterState | undefined): string {
	if (!filters) return 'Unread filters unknown';
	if (filters.agents && filters.tabs) return 'Unread only: agents and tabs';
	if (filters.agents) return 'Unread only: agents';
	if (filters.tabs) return 'Unread only: tabs';
	return 'Unread filters off';
}
