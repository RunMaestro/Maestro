import { useEffect, useRef, useImperativeHandle, forwardRef, useCallback, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { SerializeAddon } from '@xterm/addon-serialize';
import type { ISearchOptions } from '@xterm/addon-search';

/** The addon does not export the decoration options type by name. */
type ISearchDecorationOptions = NonNullable<ISearchOptions['decorations']>;
import type { ILink } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Theme } from '../../shared/theme-types';
import { AA_LARGE_CONTRAST, cssColorToHex } from '../../shared/colorContrast';
import type { ITheme } from '@xterm/xterm';
import { LinkContextMenu, type LinkContextMenuState } from './LinkContextMenu';
import {
	TerminalSelectionContextMenu,
	type TerminalSelectionContextMenuState,
} from './TerminalSelectionContextMenu';
import { openUrl } from '../utils/openUrl';
import { safeClipboardWrite } from '../utils/clipboard';
import { toControlChar } from '../utils/terminalKeys';
import { isTapGesture, type TouchPoint } from '../utils/touch';
import { findLogicalLineMatches, readLogicalLine } from '../utils/terminalBuffer';
import { parseOsc52 } from '../utils/terminalClipboard';
import { copyTextWithFlash } from '../utils/inlineCodeCopy';
import { logger } from '../utils/logger';
import { useEventListener } from '../hooks/utils/useEventListener';
import {
	TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS,
	TERMINAL_SCROLLBACK_SAVE_DELAY_MS,
	serializeScrollbackWithinCap,
} from '../../shared/terminalScrollback';
import { URL_ROUTING_HINT_PREFIX_SOURCE, isWebUrl } from '../../shared/urlRoutingHint';
import { eventMatchesShortcutKeys } from '../utils/shortcutMatch';
import { DEFAULT_SHORTCUTS, TAB_SHORTCUTS } from '../constants/shortcuts';
import {
	SESSION_JUMP_SLOT_COUNT,
	sessionJumpShortcut,
	sessionJumpSlotDigit,
} from '../utils/sessionJumpSlots';
import { useSettingsStore } from '../stores/settingsStore';
import { useSessionStore } from '../stores/sessionStore';
import { parseTerminalSessionId } from '../utils/terminalTabHelpers';
import type { Session } from '../types';
import type { Shortcut } from '../../shared/shortcut-types';
import {
	createCanvasMeasureAdvance,
	resolveTerminalFontFamily,
	type MeasureAdvance,
} from '../utils/fixedPitchFont';

// ============================================================================
// Custom key event handler logic
// ============================================================================

/**
 * Determine how xterm should handle a keyboard event.
 *
 * Returns:
 * - 'passthrough': xterm should NOT handle this key (return false to xterm) -
 *   the event bubbles to Maestro's window-level shortcut handler instead.
 * - 'handle': xterm should handle this key normally (return true to xterm).
 */
export type XtermKeyAction =
	| 'passthrough'
	| 'handle'
	| { action: 'write'; data: string }
	| { action: 'scroll'; amount: number | 'top' | 'bottom' };

/**
 * Return the escape sequence for a terminal-navigation key combo, or null
 * if the event is not a navigation shortcut.
 *
 * macOS conventions:
 *   Option+Left/Right  → word backward/forward  (ESC b / ESC f)
 *   Cmd+Left/Right     → beginning/end of line   (Ctrl-A / Ctrl-E)
 *   Option+Backspace   → delete word backward     (ESC DEL)
 */
function getTerminalNavSequence(e: KeyboardEvent): string | null {
	if (e.type !== 'keydown') return null;

	// Option (Alt) + Arrow → word navigation
	if (e.altKey && !e.metaKey && !e.ctrlKey) {
		if (e.key === 'ArrowLeft') return '\x1bb'; // ESC b - backward word
		if (e.key === 'ArrowRight') return '\x1bf'; // ESC f - forward word
		if (e.key === 'Backspace') return '\x1b\x7f'; // ESC DEL - backward kill word
	}

	// Cmd (Meta) + Arrow → line navigation
	if (e.metaKey && !e.altKey && !e.ctrlKey) {
		if (e.key === 'ArrowLeft') return '\x01'; // Ctrl-A - beginning of line
		if (e.key === 'ArrowRight') return '\x05'; // Ctrl-E - end of line
	}

	return null;
}

const SESSION_JUMP_SHORTCUTS: readonly Shortcut[] = Array.from(
	{ length: SESSION_JUMP_SLOT_COUNT },
	(_, index) => sessionJumpShortcut(sessionJumpSlotDigit(index)!)
);

const DEFAULT_BOUND_SHORTCUTS: readonly Shortcut[] = [
	...Object.values(DEFAULT_SHORTCUTS),
	...Object.values(TAB_SHORTCUTS),
	...SESSION_JUMP_SHORTCUTS,
];

const OPTION_NAV_AND_SCROLL_KEYS = new Set([
	'ArrowLeft',
	'ArrowRight',
	'ArrowUp',
	'ArrowDown',
	'Backspace',
]);

export function evaluateCustomKeyEvent(
	e: KeyboardEvent,
	boundShortcuts: readonly Shortcut[] = DEFAULT_BOUND_SHORTCUTS
): XtermKeyAction {
	// Terminal navigation shortcuts (word jump, line jump, word delete)
	// must be checked before the blanket Alt/Meta passthrough rules.
	const navSeq = getTerminalNavSequence(e);
	if (navSeq) return { action: 'write', data: navSeq };

	// Scrollback navigation (checked before the blanket Alt/Meta passthrough):
	//   Option (Alt) + Up/Down → scroll the scrollback one line at a time
	//   Cmd (Meta) + Up/Down   → jump to top/bottom of the scrollback
	if (e.type === 'keydown') {
		if (e.altKey && !e.metaKey && !e.ctrlKey) {
			if (e.key === 'ArrowUp') return { action: 'scroll', amount: -1 };
			if (e.key === 'ArrowDown') return { action: 'scroll', amount: 1 };
		}
		if (e.metaKey && !e.altKey && !e.ctrlKey) {
			if (e.key === 'ArrowUp') return { action: 'scroll', amount: 'top' };
			if (e.key === 'ArrowDown') return { action: 'scroll', amount: 'bottom' };
		}
	} else if (e.altKey && !e.metaKey && !e.ctrlKey && OPTION_NAV_AND_SCROLL_KEYS.has(e.key)) {
		// Keep keydown/keyup paired for Option+Arrow/Backspace navigation and scroll
		return 'passthrough';
	}

	// Let AltGr (Windows/Linux 3rd/4th-level compose, including AltGr+Shift)
	// reach xterm instead of being treated as a Ctrl+Alt / Ctrl+Shift shortcut.
	if (e.getModifierState?.('AltGraph')) return 'handle';

	// Let Ctrl+Shift+` through for new-terminal-tab shortcut
	if (e.ctrlKey && e.shiftKey && e.code === 'Backquote') return 'passthrough';
	// Let all Meta (Cmd) key combos through so app shortcuts work
	if (e.metaKey) return 'passthrough';
	// Let Ctrl+Shift combos through (cross-platform app shortcuts)
	if (e.ctrlKey && e.shiftKey) return 'passthrough';
	// Only pass Alt/Option combos through when they match a bound Maestro shortcut
	// by physical key (e.code), so Option-composed characters on non-US layouts
	// (e.g. German Option+7 = |, Option+5 = [, Option+L = @) reach xterm.
	if (e.altKey) {
		const matchesBoundShortcut = boundShortcuts.some((shortcut) =>
			eventMatchesShortcutKeys(e, shortcut.keys, { altByCodeOnly: true })
		);
		return matchesBoundShortcut ? 'passthrough' : 'handle';
	}
	// Let xterm.js handle Escape normally - it sends \x1b through the standard
	// onData pipeline which writes to the PTY. Previous manual handling (writing
	// \x1b directly and returning false on keydown) caused xterm's internal key
	// processing state to become inconsistent (keydown blocked but keyup allowed),
	// breaking interactive apps like vim/vi/nano that depend on Escape.
	return 'handle';
}

// ============================================================================
// Theme mapping
// ============================================================================

/**
 * Map a Maestro Theme to xterm.js ITheme.
 * Uses ANSI fields from ThemeColors when available, falling back to
 * mode-appropriate defaults (dark → One Dark palette, light → GitHub palette).
 */
export function mapThemeToXterm(theme: Theme): ITheme {
	const { colors, mode } = theme;

	// Default ANSI palettes per mode (used only when theme lacks ANSI fields)
	const darkAnsiDefaults = {
		black: '#21222c',
		red: '#ff5555',
		green: '#50fa7b',
		yellow: '#f1fa8c',
		blue: '#6272a4',
		magenta: '#ff79c6',
		cyan: '#8be9fd',
		white: '#f8f8f2',
		brightBlack: '#6272a4',
		brightRed: '#ff6e6e',
		brightGreen: '#69ff94',
		brightYellow: '#ffffa5',
		brightBlue: '#d6acff',
		brightMagenta: '#ff92df',
		brightCyan: '#a4ffff',
		brightWhite: '#ffffff',
	};

	const lightAnsiDefaults = {
		black: '#24292e',
		red: '#d73a49',
		green: '#22863a',
		yellow: '#b08800',
		blue: '#0366d6',
		magenta: '#6f42c1',
		cyan: '#0077aa',
		white: '#6a737d',
		brightBlack: '#586069',
		brightRed: '#cb2431',
		brightGreen: '#28a745',
		brightYellow: '#dbab09',
		brightBlue: '#2188ff',
		brightMagenta: '#8a63d2',
		brightCyan: '#0599af',
		brightWhite: '#2f363d',
	};

	const defaults = mode === 'light' ? lightAnsiDefaults : darkAnsiDefaults;

	return {
		background: colors.bgMain,
		foreground: colors.textMain,
		cursor: colors.accent,
		cursorAccent: colors.bgMain,
		selectionBackground: colors.selection ?? colors.accentDim,
		selectionForeground: colors.textMain,
		black: colors.ansiBlack ?? defaults.black,
		red: colors.ansiRed ?? defaults.red,
		green: colors.ansiGreen ?? defaults.green,
		yellow: colors.ansiYellow ?? defaults.yellow,
		blue: colors.ansiBlue ?? defaults.blue,
		magenta: colors.ansiMagenta ?? defaults.magenta,
		cyan: colors.ansiCyan ?? defaults.cyan,
		white: colors.ansiWhite ?? defaults.white,
		brightBlack: colors.ansiBrightBlack ?? defaults.brightBlack,
		brightRed: colors.ansiBrightRed ?? defaults.brightRed,
		brightGreen: colors.ansiBrightGreen ?? defaults.brightGreen,
		brightYellow: colors.ansiBrightYellow ?? defaults.brightYellow,
		brightBlue: colors.ansiBrightBlue ?? defaults.brightBlue,
		brightMagenta: colors.ansiBrightMagenta ?? defaults.brightMagenta,
		brightCyan: colors.ansiBrightCyan ?? defaults.brightCyan,
		brightWhite: colors.ansiBrightWhite ?? defaults.brightWhite,
		// The overview ruler (find hits on the scrollbar) draws a 1px left border
		// in this color at all times; the scrollbar has no border of its own.
		overviewRulerBorder: 'transparent',
	};
}

/**
 * The contrast xterm keeps between a cell's text and its own background. A light
 * theme needs it: its "white" slots are dark so they read on a light terminal,
 * which makes a program's white-on-black label dark on dark. The built-in palettes
 * already clear this ratio on the plain background, so only such cells change.
 */
export function terminalMinimumContrast(theme: Theme): number {
	return theme.mode === 'light' ? AA_LARGE_CONTRAST : 1;
}

/**
 * Width of xterm's overview ruler, which IS its vertical scrollbar's width once
 * set. 14 is xterm's own scrollbar default, so turning the ruler on changes no
 * layout: it only lets decorations paint ticks on the existing scrollbar.
 */
export const XTERM_OVERVIEW_RULER_WIDTH = 14;

/**
 * How find hits are painted in a terminal tab: every hit washed in the
 * warning color with the current one in the accent color, and both drawn as
 * ticks on the scrollbar (the overview ruler), the same scheme as every other
 * find in the app. Match backgrounds must be `#RRGGBB` for xterm, so they are
 * left out when a theme color cannot be expressed that way; the ruler ticks
 * take any CSS color.
 */
export function buildTerminalSearchDecorations(theme: Theme): ISearchDecorationOptions {
	const { warning, accent } = theme.colors;
	const matchBackground = cssColorToHex(warning) ?? undefined;
	const activeMatchBackground = cssColorToHex(accent) ?? undefined;
	return {
		matchBackground,
		activeMatchBackground,
		matchOverviewRuler: warning,
		activeMatchColorOverviewRuler: accent,
	};
}

// ============================================================================
// Link detection
// ============================================================================

/**
 * URL regex matching HTTP/HTTPS URLs, with an optional routing hint
 * (`maestro+https://`, `system+https://`), trimming trailing punctuation.
 */
export const TERMINAL_URL_PATTERN = new RegExp(
	`(?:${URL_ROUTING_HINT_PREFIX_SOURCE})?` +
		/https?:\/\/[^\s<>[\]"'{}|\\^`\x00-\x1f]+[^\s<>[\]"'{}|\\^`.,;:!?)\x00-\x1f]/.source,
	'g'
);

/**
 * Open a clicked terminal link (plain-text or OSC 8).
 *
 * Left button only: right-click is reserved for the context menu. Cmd counts
 * as the inversion modifier beside Ctrl, because on macOS Ctrl-click is the
 * secondary-click gesture and the inversion was unreachable from a terminal.
 * Anything that is not http(s) (hinted or not) is dropped here: OSC 8 links
 * arrive with `allowNonHttpProtocols` on so hinted links survive xterm's own
 * filter, and openUrl's fallback for an unknown scheme is shell.openExternal.
 */
export function activateTerminalLink(
	event: Pick<MouseEvent, 'button' | 'ctrlKey' | 'metaKey'>,
	text: string
): void {
	if (event.button !== 0) return;
	if (!isWebUrl(text)) return;
	openUrl(text, { ctrlKey: event.ctrlKey || event.metaKey });
}

// ============================================================================
// Types
// ============================================================================

export interface XTerminalHandle {
	write(data: string): void;
	focus(): void;
	clear(): void;
	scrollToBottom(): void;
	search(query: string, options?: ISearchOptions): boolean;
	searchNext(): boolean;
	searchPrevious(): boolean;
	/** Drop the find highlights and their scrollbar ticks (the find bar closed). */
	clearSearch(): void;
	getSelection(): string;
	/** Read the full scrollback + visible buffer as a newline-joined string (right-trimmed). */
	getBuffer(): string;
	resize(): void;
	/** Force fit + full canvas repaint - call when the terminal becomes visible after being hidden */
	refresh(): void;
	/** The measured grid, or null when the container is hidden and has never been fit. */
	getSize(): { cols: number; rows: number } | null;
	/** Publish the current grid size to the PTY. No-op when the shell already has it. */
	syncSize(): void;
}

export interface XTerminalProps {
	/** IPC routing key - format: `{sessionId}-terminal-{tabId}` */
	sessionId: string;
	/** Active Maestro theme */
	theme: Theme;
	fontFamily: string;
	fontSize?: number;
	onData?: (data: string) => void;
	onResize?: (cols: number, rows: number) => void;
	onTitleChange?: (title: string) => void;
	/** Whether this terminal tab is the active/visible one. When false, the WebGL
	 *  renderer is disposed to free GPU resources; it is re-initialised when the
	 *  tab becomes active again. Defaults to true. */
	isActive?: boolean;
	/** Called when the user chooses "Copy to Clipboard" on the selection right-click menu. */
	onCopySelection?: (text: string) => void;
	/** Called when the user chooses "Send to Agent" on the selection right-click menu. */
	onSendSelectionToAgent?: (text: string) => void;
	/** Called once the terminal's `process:data` listener is registered for `sessionId`,
	 *  so callers using a lazy-loaded XTerminal can safely spawn the PTY without dropping
	 *  early prompt or command output bytes. */
	onReady?: (sessionId: string) => void;
	/** Save the scrollback to disk (keyed by `sessionId`) as output arrives, and
	 *  write the saved copy back in on mount, so history survives an app restart.
	 *  Read once at mount. Defaults to false. */
	persistScrollback?: boolean;
	/** Sticky-Ctrl bridge for the touch key bar. When `isActive()` returns true,
	 *  the next single character typed into the terminal is converted to its
	 *  control code (Ctrl-C, etc.) and `onConsume()` clears the armed state. Inert
	 *  (pure pass-through) when omitted, so the desktop app is unaffected. */
	stickyCtrl?: {
		isActive: () => boolean;
		onConsume: () => void;
	};
}

/** Drawn under restored history so it reads as the past, not as fresh output. */
const RESTORED_SCROLLBACK_MARKER =
	'\x1b[0m\r\n\x1b[2m--- restored from previous session ---\x1b[0m\r\n';

/**
 * Output held back by a terminal that unmounted (snooze or close) before its saved
 * scrollback loaded. The next mount of the same tab writes it after the snapshot it loads.
 * Kept lossless for any open, snoozed, or reopenable closed terminal tab; entries are
 * pruned automatically once their tab or owning session is permanently removed from
 * `useSessionStore`.
 */
const orphanedRestoreWrites = new Map<string, string[]>();
let orphanedRestoreUnsubscribe: (() => void) | null = null;

function isTerminalTabReopenable(terminalSessionId: string, sessions: Session[]): boolean {
	if (sessions.length === 0) return true;
	const parsed = parseTerminalSessionId(terminalSessionId);
	if (!parsed) return true;
	const session = sessions.find((s) => s.id === parsed.sessionId);
	if (!session) return false;
	if (session.terminalTabs?.some((tab) => tab.id === parsed.tabId)) return true;
	if (
		session.snoozedTabs?.some((entry) =>
			entry.type === 'terminal'
				? entry.tab.id === parsed.tabId
				: entry.type === 'group'
					? entry.members.some((m) => m.type === 'terminal' && m.tab.id === parsed.tabId)
					: false
		)
	) {
		return true;
	}
	if (
		session.unifiedClosedTabHistory?.some(
			(entry) => entry.type === 'terminal' && entry.tab.id === parsed.tabId
		)
	) {
		return true;
	}
	return false;
}

function stopOrphanedRestoreSubscriptionIfEmpty(): void {
	if (orphanedRestoreWrites.size === 0 && orphanedRestoreUnsubscribe) {
		orphanedRestoreUnsubscribe();
		orphanedRestoreUnsubscribe = null;
	}
}

function ensureOrphanedRestoreSubscription(): void {
	if (orphanedRestoreUnsubscribe || orphanedRestoreWrites.size === 0) return;
	orphanedRestoreUnsubscribe = useSessionStore.subscribe((state, prevState) => {
		if (state.sessions === prevState.sessions) return;
		for (const key of Array.from(orphanedRestoreWrites.keys())) {
			// When the last session is removed from a previously non-empty store,
			// state.sessions becomes empty - treat every previously-tracked key as removed.
			const reopenable =
				state.sessions.length === 0 && prevState.sessions.length > 0
					? false
					: isTerminalTabReopenable(key, state.sessions);
			if (!reopenable) {
				orphanedRestoreWrites.delete(key);
			}
		}
		stopOrphanedRestoreSubscriptionIfEmpty();
	});
}

function deleteOrphanedRestoreWrites(sessionId: string): void {
	orphanedRestoreWrites.delete(sessionId);
	stopOrphanedRestoreSubscriptionIfEmpty();
}

function takeOrphanedRestoreWrites(sessionId: string): string[] {
	const existing = orphanedRestoreWrites.get(sessionId);
	if (!existing) return [];
	orphanedRestoreWrites.delete(sessionId);
	stopOrphanedRestoreSubscriptionIfEmpty();
	return existing;
}

function setOrphanedRestoreWrites(sessionId: string, writes: string[]): void {
	if (writes.length === 0) {
		deleteOrphanedRestoreWrites(sessionId);
		return;
	}
	const sessions = useSessionStore.getState().sessions;
	if (sessions.length > 0 && !isTerminalTabReopenable(sessionId, sessions)) {
		deleteOrphanedRestoreWrites(sessionId);
		return;
	}
	const existing = orphanedRestoreWrites.get(sessionId);
	orphanedRestoreWrites.set(sessionId, existing ? [...existing, ...writes] : [...writes]);
	ensureOrphanedRestoreSubscription();
}

/** Test-only helpers to inspect and reset the orphanedRestoreWrites buffer. */
export function __getOrphanedRestoreStatsForTests(): { entries: number; bytes: number } {
	let bytes = 0;
	for (const writes of orphanedRestoreWrites.values()) {
		for (const chunk of writes) {
			bytes += chunk.length * 2;
		}
	}
	return { entries: orphanedRestoreWrites.size, bytes };
}

export function __resetOrphanedRestoreWritesForTests(): void {
	orphanedRestoreWrites.clear();
	stopOrphanedRestoreSubscriptionIfEmpty();
}

// ============================================================================
// Component
// ============================================================================

export const XTerminal = forwardRef<XTerminalHandle, XTerminalProps>(function XTerminal(
	{
		sessionId,
		theme,
		fontFamily,
		fontSize = 12,
		onData,
		onResize,
		onTitleChange,
		isActive = true,
		onCopySelection,
		onSendSelectionToAgent,
		onReady,
		persistScrollback = false,
		stickyCtrl,
	},
	ref
) {
	const containerRef = useRef<HTMLDivElement>(null);
	const terminalRef = useRef<Terminal | null>(null);
	const fitAddonRef = useRef<FitAddon | null>(null);
	const searchAddonRef = useRef<SearchAddon | null>(null);
	const resizeObserverRef = useRef<ResizeObserver | null>(null);
	// Canvas used to check the configured font is fixed-pitch. Created once and
	// reused: a terminal in a proportional font renders a broken grid, and the
	// only way to detect that is to measure two glyphs.
	const measureAdvanceRef = useRef<MeasureAdvance | null>(null);
	if (measureAdvanceRef.current === null) {
		measureAdvanceRef.current = createCanvasMeasureAdvance();
	}
	const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The grid size the PTY has ACCEPTED, recorded only once the main process
	// confirms it. `process:resize` resolves `false` (it does not throw) when the
	// session id is unknown, which is exactly what happens when the first
	// ResizeObserver fire beats the spawn. Latching the size unconditionally would
	// treat that dropped resize as delivered and leave the shell stuck on its
	// 80x24 spawn default, so full-screen programs (nano, vim, less) paint into a
	// small box while ordinary command output still fills the pane.
	const lastSentSizeRef = useRef<{ cols: number; rows: number } | null>(null);
	const selectionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const lastAutoCopiedSelectionRef = useRef<string>('');
	const lastSearchQueryRef = useRef<string>('');
	// Latest active-visibility state for async WebGL load and context-loss recovery callbacks.
	const isActiveRef = useRef(isActive);
	isActiveRef.current = isActive;
	const searchDecorationsRef = useRef<ISearchDecorationOptions>(
		buildTerminalSearchDecorations(theme)
	);
	searchDecorationsRef.current = buildTerminalSearchDecorations(theme);
	// Deferred WebGL load: resolved when the async import completes but the container was hidden.
	// Applied on the next visible resize or explicit refresh() call.
	const pendingWebglLoadRef = useRef<(() => void) | null>(null);
	// WebGL addon instance - stored in a ref so the isActive effect can dispose/re-init it.
	const webglAddonRef = useRef<import('@xterm/addon-webgl').WebglAddon | null>(null);
	// WebGL constructor class - cached after first dynamic import so re-init doesn't re-import.
	const webglCtorRef = useRef<typeof import('@xterm/addon-webgl').WebglAddon | null>(null);
	// `onContextLoss` returns a disposable that holds a closure reference to the
	// addon and the logger. Without disposing it before throwing the addon away,
	// every dispose/re-init cycle (each session switch under the active+visible
	// gate added in commit 83e53fb75) leaks one subscription and root-holds the
	// addon for GC. Tracked separately so the cleanup path can drop it.
	const webglCtxLossDisposableRef = useRef<{ dispose: () => void } | null>(null);
	// Consecutive WebGL context losses since the tab was last (re)activated. A lost
	// context that immediately dies again on re-init (seen on some Windows ANGLE/D3D
	// drivers) would otherwise loop dispose→re-init→loss forever; after a couple of
	// failures we stop re-initialising and let xterm's DOM renderer take over. Reset
	// to 0 when the tab becomes active again so a healthy visit gets WebGL back.
	const webglContextLossCountRef = useRef(0);
	const serializeAddonRef = useRef<SerializeAddon | null>(null);
	// Writes held back while the saved scrollback loads, so the restored history
	// lands ABOVE the new shell's output and the "Starting terminal..." line
	// rather than after them. null = not restoring (or not persisting at all).
	const pendingWritesRef = useRef<string[] | null>(persistScrollback ? [] : null);
	// Set when clear() ran during the restore: the snapshot is stale and must not be written.
	const restoreClearedRef = useRef(false);
	// Restored writes xterm has not parsed yet. xterm parses writes asynchronously, so the
	// buffer holds them only after their callback runs; saving before that serializes a partial buffer.
	const restoreParsingRef = useRef(0);
	const scrollbackSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// When the oldest unsaved output arrived, so streaming output that never goes
	// quiet still gets saved every TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS.
	const scrollbackDirtySinceRef = useRef<number | null>(null);

	// Link context menu state
	const [linkMenu, setLinkMenu] = useState<LinkContextMenuState | null>(null);
	const hoveredLinkRef = useRef<string | null>(null);

	// Selection context menu state
	const [selectionMenu, setSelectionMenu] = useState<TerminalSelectionContextMenuState | null>(
		null
	);
	// Latest callback refs - the contextmenu listener is registered once in the mount
	// effect (empty deps) so we can't capture fresh closures; read through refs instead.
	const onCopySelectionRef = useRef(onCopySelection);
	onCopySelectionRef.current = onCopySelection;
	const onSendSelectionToAgentRef = useRef(onSendSelectionToAgent);
	onSendSelectionToAgentRef.current = onSendSelectionToAgent;
	// Sticky-Ctrl bridge read through a ref so the onData subscription (registered
	// once per sessionId) always sees the latest armed state without re-subscribing.
	const stickyCtrlRef = useRef(stickyCtrl);
	stickyCtrlRef.current = stickyCtrl;

	const writeToTerminal = useCallback((data: string) => {
		const pending = pendingWritesRef.current;
		if (pending) {
			pending.push(data);
			return;
		}
		terminalRef.current?.write(data);
	}, []);

	const saveScrollbackNow = useCallback(() => {
		if (scrollbackSaveTimerRef.current) clearTimeout(scrollbackSaveTimerRef.current);
		scrollbackSaveTimerRef.current = null;
		scrollbackDirtySinceRef.current = null;
		const addon = serializeAddonRef.current;
		// Saving mid-restore would overwrite the snapshot with a near-empty buffer.
		if (!addon || pendingWritesRef.current || restoreParsingRef.current > 0) return;
		const snapshot = serializeScrollbackWithinCap((rows) =>
			addon.serialize({ scrollback: rows, excludeAltBuffer: true, excludeModes: true })
		);
		window.maestro.terminalScrollback.save(sessionId, snapshot).catch((err) => {
			logger.warn('[XTerminal] Failed to save scrollback:', undefined, err);
		});
	}, [sessionId]);

	// Debounced on output: written after a quiet period, or after the max wait
	// when output never stops, never once per chunk.
	const scheduleScrollbackSave = useCallback(() => {
		if (!serializeAddonRef.current) return;
		const now = Date.now();
		const dirtySince = scrollbackDirtySinceRef.current ?? now;
		scrollbackDirtySinceRef.current = dirtySince;
		if (scrollbackSaveTimerRef.current) clearTimeout(scrollbackSaveTimerRef.current);
		const delay = Math.max(
			0,
			Math.min(
				TERMINAL_SCROLLBACK_SAVE_DELAY_MS,
				dirtySince + TERMINAL_SCROLLBACK_MAX_SAVE_WAIT_MS - now
			)
		);
		scrollbackSaveTimerRef.current = setTimeout(saveScrollbackNow, delay);
	}, [saveScrollbackNow]);

	// Expose handle to parent
	useImperativeHandle(
		ref,
		(): XTerminalHandle => ({
			write(data: string) {
				writeToTerminal(data);
			},
			focus() {
				terminalRef.current?.focus();
			},
			clear() {
				terminalRef.current?.clear();
				// A restore still loading would replay the pre-clear snapshot and the output
				// queued before this clear. Drop both; output after the clear is kept.
				if (pendingWritesRef.current) {
					pendingWritesRef.current = [];
					restoreClearedRef.current = true;
					deleteOrphanedRestoreWrites(sessionId);
				}
				// Without a save here, the pre-clear snapshot on disk would come back on restart.
				scheduleScrollbackSave();
			},
			scrollToBottom() {
				terminalRef.current?.scrollToBottom();
			},
			search(query: string, options?: ISearchOptions): boolean {
				if (!searchAddonRef.current) return false;
				lastSearchQueryRef.current = query;
				// Decorations on every call: the addon repaints (or, for an empty
				// query, clears) the highlights and scrollbar ticks only when asked to.
				return searchAddonRef.current.findNext(query, {
					incremental: true,
					decorations: searchDecorationsRef.current,
					...options,
				});
			},
			searchNext(): boolean {
				if (!searchAddonRef.current || !lastSearchQueryRef.current) return false;
				return searchAddonRef.current.findNext(lastSearchQueryRef.current, {
					decorations: searchDecorationsRef.current,
				});
			},
			searchPrevious(): boolean {
				if (!searchAddonRef.current || !lastSearchQueryRef.current) return false;
				return searchAddonRef.current.findPrevious(lastSearchQueryRef.current, {
					decorations: searchDecorationsRef.current,
				});
			},
			clearSearch(): void {
				lastSearchQueryRef.current = '';
				searchAddonRef.current?.clearDecorations();
			},
			getSelection(): string {
				return terminalRef.current?.getSelection() ?? '';
			},
			getBuffer(): string {
				const term = terminalRef.current;
				if (!term) return '';
				const buffer = term.buffer.active;
				const lines: string[] = [];
				for (let i = 0; i < buffer.length; i++) {
					const line = buffer.getLine(i);
					if (line) lines.push(line.translateToString(true));
				}
				// Drop trailing empty lines (xterm pads the viewport even when idle)
				while (lines.length > 0 && lines[lines.length - 1] === '') {
					lines.pop();
				}
				return lines.join('\n');
			},
			resize() {
				fitAddonRef.current?.fit();
			},
			refresh() {
				const fitAddon = fitAddonRef.current;
				const term = terminalRef.current;
				const container = containerRef.current;
				if (!fitAddon || !term) return;
				// Apply deferred WebGL load now that the container is visible
				if (
					pendingWebglLoadRef.current &&
					container &&
					container.offsetWidth > 0 &&
					container.offsetHeight > 0
				) {
					pendingWebglLoadRef.current();
					pendingWebglLoadRef.current = null;
				}
				fitAddon.fit();
				term.refresh(0, term.rows - 1);
				// fit() only changes xterm's own grid. Without this push the shell keeps
				// whatever size it had while the pane was hidden, and the next TUI the
				// user starts paints at that stale size.
				pushPtySizeRef.current();
			},
			getSize() {
				const term = terminalRef.current;
				const container = containerRef.current;
				// A hidden container has never been fit, so xterm still reports its
				// constructor default. Report nothing rather than a measurement that
				// isn't one.
				if (!term || !container || container.offsetWidth === 0 || container.offsetHeight === 0) {
					return null;
				}
				if (term.cols <= 0 || term.rows <= 0) return null;
				return { cols: term.cols, rows: term.rows };
			},
			syncSize() {
				pushPtySizeRef.current();
			},
		}),
		[writeToTerminal, scheduleScrollbackSave]
	);

	// Tell the PTY what the visible grid is. Cheap to call as often as you like: a
	// size the shell already has is skipped, and a size it never received is
	// retried on the next call, so this is the one place the winsize is published.
	const pushPtySize = useCallback(() => {
		const term = terminalRef.current;
		if (!term || term.cols <= 0 || term.rows <= 0) return;
		const { cols, rows } = term;
		const last = lastSentSizeRef.current;
		if (last && last.cols === cols && last.rows === rows) return;
		onResize?.(cols, rows);
		window.maestro.process
			.resize(sessionId, cols, rows)
			.then((delivered) => {
				if (delivered) lastSentSizeRef.current = { cols, rows };
			})
			.catch(() => {
				// Non-critical: the size stays unrecorded, so the next push retries it.
			});
	}, [sessionId, onResize]);
	// The imperative handle is built once (empty deps), so it reaches the current
	// callback through a ref rather than capturing a stale closure.
	const pushPtySizeRef = useRef(pushPtySize);
	pushPtySizeRef.current = pushPtySize;

	// A different PTY knows nothing about what the previous one was told.
	useEffect(() => {
		lastSentSizeRef.current = null;
	}, [sessionId]);

	// Debounced resize handler
	const handleResize = useCallback(() => {
		if (resizeTimerRef.current) {
			clearTimeout(resizeTimerRef.current);
		}
		resizeTimerRef.current = setTimeout(() => {
			const fitAddon = fitAddonRef.current;
			const term = terminalRef.current;
			const container = containerRef.current;
			if (!fitAddon || !term || !container) return;

			// Skip when the container is hidden (display:none → offsetWidth/Height = 0).
			// Calling fit() or refresh() on a zero-size WebGL canvas clears the GPU
			// framebuffer, wiping the terminal content when the user navigates away.
			if (container.offsetWidth === 0 || container.offsetHeight === 0) return;

			// Apply deferred WebGL load if the container just became visible
			if (pendingWebglLoadRef.current) {
				pendingWebglLoadRef.current();
				pendingWebglLoadRef.current = null;
			}

			fitAddon.fit();
			// Force repaint now that we've confirmed the container is visible.
			// This handles the display:none → display:flex transition (returning from AI mode):
			// fitAddon.fit() only resizes rows/cols but doesn't always repaint WebGL content.
			term.refresh(0, term.rows - 1);
			pushPtySize();
		}, 100);
	}, [pushPtySize]);

	// Create a WebGL renderer, wire its context-loss recovery, and attach it to the
	// terminal. Shared by the initial load, tab reactivation, and post-loss recovery
	// so the recovery behaviour lives in exactly one place (previously duplicated, with
	// the re-init copy missing the repaint fix below).
	//
	// On context loss a disposed WebGL renderer leaves the viewport blank: xterm does
	// not repaint on its own and a bare term.refresh() cannot redraw the dead canvas.
	// We re-attach a renderer on the next frame so the buffer is drawn again; without
	// this the terminal stays blank (shell still alive) until the next tab switch. This
	// is the root cause of issue #1073, which surfaces on Windows ANGLE where the GL
	// context is lost on tab/panel visibility flips. Re-init is capped (see
	// webglContextLossCountRef) so a context that keeps dying settles on xterm's DOM
	// renderer instead of looping dispose→re-init→loss.
	const attachWebglRenderer = useCallback(
		(WebglAddon: typeof import('@xterm/addon-webgl').WebglAddon, term: Terminal) => {
			webglCtorRef.current = WebglAddon;
			const addon = new WebglAddon();
			// Capture the disposable so the cleanup path (and the inactive branch of the
			// isActive effect) can drop the subscription before discarding the addon.
			// Without this, every re-init leaks an EventEmitter slot.
			const ctxLossDisposable = addon.onContextLoss(() => {
				logger.warn('[XTerminal] WebGL context lost - recovering renderer');
				ctxLossDisposable.dispose();
				webglCtxLossDisposableRef.current = null;
				addon.dispose();
				webglAddonRef.current = null;
				requestAnimationFrame(() => {
					const c = containerRef.current;
					// Gate recovery on the current terminal instance, active visibility, and
					// non-zero layout dimensions (a `visibility: hidden` tab keeps dimensions).
					if (
						terminalRef.current !== term ||
						!isActiveRef.current ||
						!c ||
						c.offsetWidth === 0 ||
						c.offsetHeight === 0
					) {
						return;
					}
					if (webglCtorRef.current && webglContextLossCountRef.current < 2) {
						webglContextLossCountRef.current += 1;
						attachWebglRenderer(webglCtorRef.current, term);
					}
					fitAddonRef.current?.fit();
					term.refresh(0, term.rows - 1);
				});
			});
			term.loadAddon(addon);
			webglAddonRef.current = addon;
			webglCtxLossDisposableRef.current = ctxLossDisposable;
		},
		[]
	);

	// Initialize terminal
	useEffect(() => {
		if (!containerRef.current) return;

		const term = new Terminal({
			cursorBlink: true,
			cursorStyle: 'block',
			scrollback: 10000,
			allowProposedApi: true,
			// Escape hatch for selecting text over a TUI that has mouse tracking on
			// (Claude Code's login screen, etc). Without this, xterm hands drags to the
			// app and there is NO way to drag-select on macOS. With it, Option+drag
			// (macOS) / Shift+drag (win/linux) force a local selection so copy works
			// regardless of what's running. Matches iTerm2 / Terminal.app muscle memory.
			macOptionClickForcesSelection: true,
			// Lets find decorations paint ticks on the scrollbar. Only read at
			// construction: a terminal built without it never gets the ruler.
			overviewRuler: { width: XTERM_OVERVIEW_RULER_WIDTH },
			fontFamily: resolveTerminalFontFamily(fontFamily, fontSize, measureAdvanceRef.current),
			fontSize,
			theme: mapThemeToXterm(theme),
			minimumContrastRatio: terminalMinimumContrast(theme),
			// Route OSC 8 hyperlinks (escape-code terminal links) through openUrl so they
			// respect the useSystemBrowser setting. Without this, xterm's default activate
			// shows a confirm() dialog and then calls window.open(), which Electron's
			// setWindowOpenHandler blocks - clicks silently fail.
			linkHandler: {
				// Without this xterm drops every OSC 8 URI that is not http(s), which
				// includes routing-hinted ones (`maestro+https://`). activateTerminalLink
				// re-applies the http(s)-only rule after stripping the hint.
				allowNonHttpProtocols: true,
				activate(event, text) {
					activateTerminalLink(event, text);
				},
				hover(_event, text) {
					hoveredLinkRef.current = text;
				},
				leave() {
					hoveredLinkRef.current = null;
				},
			},
		});

		const fitAddon = new FitAddon();
		const searchAddon = new SearchAddon();
		const unicode11Addon = new Unicode11Addon();

		term.loadAddon(fitAddon);
		term.loadAddon(searchAddon);
		term.loadAddon(unicode11Addon);
		if (persistScrollback) {
			const serializeAddon = new SerializeAddon();
			term.loadAddon(serializeAddon);
			serializeAddonRef.current = serializeAddon;
		}
		term.unicode.activeVersion = '11';

		// OSC 52: the program in the PTY asking the terminal to copy text for it.
		// xterm.js drops the sequence unless something handles it, so "press c to
		// copy" in a TUI (and the TUI's own drag-select, which copies the same way)
		// did nothing at all. Write-only: a clipboard QUERY is consumed and never
		// answered, since the reply would hand the clipboard to whatever asked.
		// The flash is not just an ack - it is what keeps a program from replacing
		// the clipboard without the user seeing it happen.
		const osc52Disposable = term.parser.registerOscHandler(52, (data) => {
			const request = parseOsc52(data);
			if (request.kind === 'write') void copyTextWithFlash(request.text);
			return true;
		});

		// Custom link provider: detects URLs, tracks hover for right-click context menu.
		// Scans the whole logical line, so a URL that soft-wraps across rows is one
		// link from any of its rows instead of being cut at the right edge.
		const linkProviderDisposable = term.registerLinkProvider({
			provideLinks(lineNumber, callback) {
				const matches = findLogicalLineMatches(
					term.buffer.active,
					lineNumber - 1,
					TERMINAL_URL_PATTERN
				);
				const links: ILink[] = matches.map(({ text: url, start, end }) => ({
					// xterm link ranges are 1-based and inclusive
					range: {
						start: { x: start.col + 1, y: start.row + 1 },
						end: { x: end.col + 1, y: end.row + 1 },
					},
					text: url,
					activate(event, linkText) {
						activateTerminalLink(event, linkText);
					},
					hover(_event, linkText) {
						hoveredLinkRef.current = linkText;
					},
					leave() {
						hoveredLinkRef.current = null;
					},
				}));
				callback(links.length > 0 ? links : undefined);
			},
		});

		// Attempt WebGL renderer with canvas fallback.
		// The WebGL addon must be loaded AFTER term.open() because xterm's internal link layer
		// (onShowLinkUnderline etc.) is only initialised during open(). Loading before open()
		// causes "Cannot read properties of undefined (reading 'onShowLinkUnderline')".
		// Additionally, loading on a hidden (0×0) container causes WebGL context creation to
		// fail, so we defer until the container is visible; pendingWebglLoadRef is applied on
		// the next visible resize or explicit refresh() call.
		const tryLoadWebgl = (WebglAddon: typeof import('@xterm/addon-webgl').WebglAddon) => {
			// Always cache the constructor so the isActive effect can attach WebGL when
			// this tab becomes active, without creating a GPU context while hidden.
			webglCtorRef.current = WebglAddon;
			if (terminalRef.current !== term || !isActiveRef.current) {
				pendingWebglLoadRef.current = null;
				return;
			}
			const container = containerRef.current;
			if (!container || container.offsetWidth === 0 || container.offsetHeight === 0) {
				// Container is hidden - defer until it becomes visible
				pendingWebglLoadRef.current = () => tryLoadWebgl(WebglAddon);
				return;
			}
			pendingWebglLoadRef.current = null;
			try {
				attachWebglRenderer(WebglAddon, term);
			} catch (err) {
				logger.warn(
					'[XTerminal] WebGL addon failed to load, using canvas renderer:',
					undefined,
					err
				);
			}
		};

		// Forward passthrough shortcuts to Maestro's window-level handler. xterm
		// captures keydown on its internal textarea and can prevent bubbling, so we
		// stopPropagation the original event and re-dispatch a synthetic copy directly
		// on window. This guarantees shortcuts like Cmd+K, Cmd+J, Cmd+W, Alt+Cmd+J
		// (cycle terminals), etc. always reach useMainKeyboardHandler.
		//
		// NOTE: This only works if the macOS native menu (src/main/index.ts) does NOT
		// register conflicting accelerators. E.g., { role: 'close' } would steal Cmd+W
		// at the NSMenu level before it reaches the renderer.
		term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
			// Clipboard shortcuts: keep terminal copy/paste ergonomic.
			// - Cmd/Ctrl+C copies terminal selection when present
			if (e.type === 'keydown' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
				const key = e.key.toLowerCase();
				if (key === 'c') {
					const selection = term.getSelection();
					if (selection) {
						void safeClipboardWrite(selection);
						return false;
					}
				}
			}

			const { shortcuts, tabShortcuts } = useSettingsStore.getState();
			const action = evaluateCustomKeyEvent(e, [
				...Object.values(shortcuts),
				...Object.values(tabShortcuts),
				...SESSION_JUMP_SHORTCUTS,
			]);
			if (typeof action === 'object' && action.action === 'write') {
				window.maestro.process.write(sessionId, action.data);
				return false;
			}
			if (typeof action === 'object' && action.action === 'scroll') {
				if (action.amount === 'top') term.scrollToTop();
				else if (action.amount === 'bottom') term.scrollToBottom();
				else term.scrollLines(action.amount);
				return false;
			}
			if (action === 'passthrough' && e.type === 'keydown') {
				e.stopPropagation();
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: e.key,
						code: e.code,
						metaKey: e.metaKey,
						ctrlKey: e.ctrlKey,
						altKey: e.altKey,
						shiftKey: e.shiftKey,
						bubbles: true,
						cancelable: true,
					})
				);
			}
			if (
				action === 'handle' &&
				e.type === 'keydown' &&
				(e.altKey || e.getModifierState?.('AltGraph'))
			) {
				// Prevent handled Option/AltGr compose events from bubbling to window's
				// useMainKeyboardHandler, where key-first matching could double-fire
				// (e.g. German Option+5 producing '[' matching a shortcut bound to Alt+[).
				e.stopPropagation();
			}
			return action === 'handle';
		});

		term.open(containerRef.current);
		// Guard: only fit if the container is already visible. If mounted inside a display:none
		// ancestor (e.g. session has terminal tabs but inputMode !== 'terminal'), calling fit()
		// here would resize the terminal to the 2×2 minimum. The isVisible effect in TerminalView
		// will call refresh() → fit() once the container becomes visible.
		if (containerRef.current.offsetWidth > 0 && containerRef.current.offsetHeight > 0) {
			fitAddon.fit();
		}

		// Read the full logical line under a viewport Y coordinate straight from the
		// buffer. This is the escape hatch for copying when a TUI has mouse tracking
		// on (Claude Code, tmux, vim, ...): xterm hands drags to the app so there is
		// no selection to copy, but the buffer contents are always readable. Rebuilds
		// wrapped lines into one string so e.g. a URL that soft-wraps across three
		// visual rows comes out whole.
		const getLogicalLineAt = (clientY: number): string => {
			const buf = term.buffer.active;
			const rect = containerRef.current?.getBoundingClientRect();
			if (!rect || term.rows <= 0) return '';
			const rowHeight = rect.height / term.rows;
			if (rowHeight <= 0) return '';
			const row = Math.max(
				0,
				Math.min(term.rows - 1, Math.floor((clientY - rect.top) / rowHeight))
			);
			return readLogicalLine(buf, buf.viewportY + row);
		};

		// Right-click context menu: prefer the link menu when a URL is hovered;
		// otherwise open the selection menu on the highlighted text, or - when
		// nothing is highlighted (e.g. mouse-mode TUI ate the drag) - fall back to
		// the logical line under the cursor so copy always has something to grab.
		const termElement = containerRef.current;
		const handleContextMenu = (e: MouseEvent) => {
			const url = hoveredLinkRef.current;
			if (url) {
				e.preventDefault();
				e.stopPropagation();
				setLinkMenu({ x: e.clientX, y: e.clientY, url });
				return;
			}
			const hasHandler = !!(onCopySelectionRef.current || onSendSelectionToAgentRef.current);
			if (!hasHandler) return;
			const text = term.getSelection() || getLogicalLineAt(e.clientY);
			if (text) {
				e.preventDefault();
				e.stopPropagation();
				setSelectionMenu({ x: e.clientX, y: e.clientY, selection: text });
			}
		};
		termElement.addEventListener('contextmenu', handleContextMenu);

		// Mobile: reliably summon the on-screen keyboard on tap. xterm focuses its
		// hidden `.xterm-helper-textarea` on mousedown, but the synthesized mouse
		// events from a touch are unreliable on phones - iOS in particular only shows
		// the soft keyboard when .focus() runs synchronously inside a user gesture. We
		// focus the terminal explicitly on touchend for a genuine tap (not a scroll or
		// selection drag, guarded by the shared tap tolerance) so the keyboard appears
		// every time. Inert on desktop: touch events never fire from a mouse.
		let touchStart: TouchPoint | null = null;
		const handleTouchStart = (e: TouchEvent) => {
			const touch = e.touches[0];
			touchStart = touch ? { x: touch.clientX, y: touch.clientY } : null;
		};
		const handleTouchEnd = (e: TouchEvent) => {
			if (!touchStart) return;
			const touch = e.changedTouches[0];
			const end: TouchPoint = touch ? { x: touch.clientX, y: touch.clientY } : touchStart;
			if (isTapGesture(touchStart, end)) {
				term.focus();
			}
			touchStart = null;
		};
		termElement.addEventListener('touchstart', handleTouchStart, { passive: true });
		termElement.addEventListener('touchend', handleTouchEnd, { passive: true });

		const selectionChangeDisposable = term.onSelectionChange(() => {
			if (selectionCopyTimerRef.current) {
				clearTimeout(selectionCopyTimerRef.current);
			}
			selectionCopyTimerRef.current = setTimeout(() => {
				const selection = term.getSelection();
				if (!selection) {
					lastAutoCopiedSelectionRef.current = '';
					return;
				}
				if (selection === lastAutoCopiedSelectionRef.current) return;
				void safeClipboardWrite(selection).then((copied) => {
					if (copied) {
						lastAutoCopiedSelectionRef.current = selection;
					}
				});
			}, 120);
		});

		// Load WebGL addon after open() so xterm's internal link layer is initialised.
		import('@xterm/addon-webgl')
			.then(({ WebglAddon }) => {
				tryLoadWebgl(WebglAddon);
			})
			.catch((err) => {
				logger.warn(
					'[XTerminal] WebGL addon import failed, using canvas renderer:',
					undefined,
					err
				);
			});

		// Capture the title-change disposable so `term.dispose()` doesn't have to
		// fan it out for us - and so a future "react to onTitleChange prop change"
		// effect can't accidentally stack subscriptions.
		const titleChangeDisposable = onTitleChange ? term.onTitleChange(onTitleChange) : null;

		terminalRef.current = term;
		fitAddonRef.current = fitAddon;
		searchAddonRef.current = searchAddon;

		// ResizeObserver for container dimension changes
		const resizeObserver = new ResizeObserver(handleResize);
		resizeObserver.observe(containerRef.current);
		resizeObserverRef.current = resizeObserver;

		return () => {
			termElement.removeEventListener('contextmenu', handleContextMenu);
			termElement.removeEventListener('touchstart', handleTouchStart);
			termElement.removeEventListener('touchend', handleTouchEnd);
			selectionChangeDisposable.dispose();
			osc52Disposable.dispose();
			linkProviderDisposable.dispose();
			titleChangeDisposable?.dispose();
			resizeObserver.disconnect();
			if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current);
			if (selectionCopyTimerRef.current) clearTimeout(selectionCopyTimerRef.current);
			// Flush rather than drop a pending save: closing or snoozing the tab
			// unmounts this terminal, and its output must reach disk before the
			// xterm instance goes away.
			if (scrollbackSaveTimerRef.current) saveScrollbackNow();
			serializeAddonRef.current = null;
			webglCtxLossDisposableRef.current?.dispose();
			webglCtxLossDisposableRef.current = null;
			webglAddonRef.current?.dispose();
			webglAddonRef.current = null;
			term.dispose();
			terminalRef.current = null;
			fitAddonRef.current = null;
			searchAddonRef.current = null;
		};
	}, []); // Mount once - other effects handle dynamic prop changes

	// Restore saved scrollback once, then release whatever was written meanwhile.
	// The history goes straight into xterm rather than through the PTY data path,
	// so nothing that reacts to new output (activity, unread) sees it.
	useEffect(() => {
		if (!persistScrollback) return;
		let cancelled = false;
		const finish = (snapshot: string | null) => {
			if (cancelled) {
				// Unmounted mid-restore (snooze or close). A StrictMode remount still has a
				// live terminal and finishes the restore itself, so only a real unmount hands off.
				const held = pendingWritesRef.current ?? [];
				if (!terminalRef.current && held.length > 0) {
					setOrphanedRestoreWrites(sessionId, held);
				}
				return;
			}
			const carried = takeOrphanedRestoreWrites(sessionId);
			const pending = [...carried, ...(pendingWritesRef.current ?? [])];
			pendingWritesRef.current = null;
			const term = terminalRef.current;
			if (!term) return;
			// Hold saves until xterm has parsed these writes, so an unmount in that window
			// cannot replace the stored snapshot with a partial buffer.
			const writeRestored = (data: string) => {
				restoreParsingRef.current += 1;
				term.write(data, () => {
					restoreParsingRef.current -= 1;
					if (restoreParsingRef.current === 0 && terminalRef.current) scheduleScrollbackSave();
				});
			};
			if (snapshot && !restoreClearedRef.current) {
				writeRestored(snapshot + RESTORED_SCROLLBACK_MARKER);
			}
			for (const data of pending) writeRestored(data);
			// A save that came due mid-restore was skipped; cover what was held back. After a
			// clear the save also records the cleared buffer, so the old snapshot cannot return.
			if (pending.length > 0 || restoreClearedRef.current) scheduleScrollbackSave();
		};
		window.maestro.terminalScrollback.load(sessionId).then(finish, (err) => {
			logger.warn('[XTerminal] Failed to load saved scrollback:', undefined, err);
			finish(null);
		});
		return () => {
			cancelled = true;
		};
		// Mount-only: the snapshot belongs to the tab this instance was created for.
	}, []);

	const onReadyRef = useRef(onReady);
	onReadyRef.current = onReady;

	// IPC: receive data from PTY -> write to terminal
	useEffect(() => {
		const cleanup = window.maestro.process.onData((sid: string, data: string) => {
			if (sid === sessionId) {
				writeToTerminal(data);
				scheduleScrollbackSave();
			}
		});
		onReadyRef.current?.(sessionId);
		return cleanup;
	}, [sessionId, writeToTerminal, scheduleScrollbackSave]);

	// Quitting skips React cleanup, so a save still waiting on its quiet period
	// is written now (same last chance the session store takes).
	useEventListener(
		'beforeunload',
		() => {
			if (scrollbackSaveTimerRef.current) saveScrollbackNow();
		},
		{ enabled: persistScrollback }
	);

	// IPC: send terminal input → PTY
	useEffect(() => {
		const term = terminalRef.current;
		if (!term) return;

		const disposable = term.onData((data: string) => {
			// Sticky-Ctrl (touch key bar): when armed, fold the next single typed
			// character into its control code, then disarm. Multi-byte input (paste,
			// IME) is left untouched by toControlChar and does not consume the arm.
			let out = data;
			const sticky = stickyCtrlRef.current;
			if (sticky?.isActive() && data.length === 1) {
				out = toControlChar(data);
				sticky.onConsume();
			}
			window.maestro.process.write(sessionId, out).catch(() => {
				// Write failures are surfaced by the process exit handler
			});
			onData?.(out);
		});

		return () => disposable.dispose();
	}, [sessionId, onData]);

	// Update theme when prop changes
	useEffect(() => {
		if (terminalRef.current) {
			terminalRef.current.options.theme = mapThemeToXterm(theme);
			terminalRef.current.options.minimumContrastRatio = terminalMinimumContrast(theme);
		}
	}, [theme]);

	// Update font settings when props change
	useEffect(() => {
		if (terminalRef.current) {
			terminalRef.current.options.fontFamily = resolveTerminalFontFamily(
				fontFamily,
				fontSize,
				measureAdvanceRef.current
			);
			terminalRef.current.options.fontSize = fontSize;
			// Guard: skip fit() when the container is hidden (display:none → offsetWidth/Height = 0).
			// Calling fit() on a zero-size container resizes the terminal to the minimum (2×2),
			// corrupting content written while at that reduced size.
			const container = containerRef.current;
			if (container && container.offsetWidth > 0 && container.offsetHeight > 0) {
				fitAddonRef.current?.fit();
			}
		}
	}, [fontFamily, fontSize]);

	// Dispose the WebGL renderer when this terminal tab becomes inactive to free GPU resources.
	// Re-initialise it when the tab becomes active again. Each live WebGL context holds GPU
	// memory and a compositing layer - with multiple terminal tabs this adds up fast.
	useEffect(() => {
		const term = terminalRef.current;
		if (!term) return;

		if (!isActive) {
			// Going inactive - dispose WebGL, fall back to the built-in canvas renderer.
			// Drop the onContextLoss subscription first so the addon's callback closure
			// (which root-holds the addon + term + logger) can be GC'd.
			if (webglAddonRef.current) {
				webglCtxLossDisposableRef.current?.dispose();
				webglCtxLossDisposableRef.current = null;
				webglAddonRef.current.dispose();
				webglAddonRef.current = null;
			}
		} else {
			// Becoming active - re-init WebGL if we have the constructor cached.
			if (!webglAddonRef.current && webglCtorRef.current) {
				// Fresh visit: let the context-loss recovery try WebGL again from scratch.
				webglContextLossCountRef.current = 0;
				const container = containerRef.current;
				if (container && container.offsetWidth > 0 && container.offsetHeight > 0) {
					try {
						attachWebglRenderer(webglCtorRef.current, term);
					} catch {
						// WebGL re-init failed - canvas renderer remains active
					}
				}
				// Full repaint to sync the freshly-attached WebGL renderer with the terminal buffer
				term.refresh(0, term.rows - 1);
			}
		}
	}, [isActive, attachWebglRenderer]);

	const dismissLinkMenu = useCallback(() => setLinkMenu(null), []);
	const dismissSelectionMenu = useCallback(() => setSelectionMenu(null), []);

	return (
		<div
			style={{
				width: '100%',
				height: '100%',
				paddingLeft: '8px',
				boxSizing: 'border-box',
				backgroundColor: theme.colors.bgMain,
			}}
		>
			<div ref={containerRef} style={{ width: '100%', height: '100%', overflow: 'hidden' }} />
			{linkMenu && <LinkContextMenu menu={linkMenu} theme={theme} onDismiss={dismissLinkMenu} />}
			{selectionMenu && (
				<TerminalSelectionContextMenu
					menu={selectionMenu}
					theme={theme}
					onDismiss={dismissSelectionMenu}
					onCopy={onCopySelection}
					onSendToAgent={onSendSelectionToAgent}
				/>
			)}
		</div>
	);
});
