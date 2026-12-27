import {
	memo,
	forwardRef,
	useImperativeHandle,
	useRef,
	useEffect,
	useCallback,
	useState,
	useMemo,
} from 'react';
import type { XTerminalHandle, XTerminalProps } from './XTerminal';
import { createRetryableLazy, LazyBoundary } from './LazyBoundary';
const XTerminal = createRetryableLazy<XTerminalProps, XTerminalHandle>(() =>
	import('./XTerminal').then((m) => ({ default: m.XTerminal }))
);
import { TerminalSearchBar } from './TerminalSearchBar';
import { TerminalTouchBar } from './TerminalTouchBar';
import {
	getTerminalSessionId,
	parseTerminalSessionId,
	updateTerminalTabState,
	updateTerminalTabPid,
} from '../utils/terminalTabHelpers';
import { useSessionStore } from '../stores/sessionStore';
import { useTabStore } from '../stores/tabStore';
import { spawnPtyForTab as spawnPty } from '../services/terminalSpawn';
import { notifyToast } from '../stores/notificationStore';
import { isCoarsePointer } from '../utils/touch';
import { isWebDesktop } from '../utils/runtimeContext';
import type { PaneRect, Session, TerminalTab } from '../types';
import type { Theme } from '../../shared/theme-types';
import { logger } from '../utils/logger';
import { isSshConnectionFailure } from '../../shared/sshConnection';
import { isBridgeTransportReady, WEB_BRIDGE_STATE_EVENT } from '../../shared/bridgeError';

/** How soon a tab whose spawn the web-desktop bridge refused asks again. */
const DEFERRED_SPAWN_RETRY_MS = 1000;

// ============================================================================
// Types
// ============================================================================

export interface TerminalViewHandle {
	clearActiveTerminal(): void;
	focusActiveTerminal(): void;
	/**
	 * Focus a SPECIFIC terminal tab's xterm instance. Needed by tiling: a tiled
	 * terminal pane does not set `activeTerminalTabId` (focusing a pane only syncs
	 * `activeTabId`, and only for AI panes), so `focusActiveTerminal` would land on
	 * the wrong terminal - or none at all - when a group owns the panel.
	 */
	/** Returns false when that tab's xterm has not registered yet (still
	 *  mounting), so a caller can retry rather than silently losing the caret. */
	focusTerminal(tabId: string): boolean;
	searchActiveTerminal(query: string): boolean;
	searchNext(): boolean;
	searchPrevious(): boolean;
	/** Read the full scrollback + visible buffer for the specified terminal tab. */
	getTerminalBuffer(tabId: string): string;
}

/**
 * Narrow session projection required by `TerminalView` (and `spawnPtyForTab`).
 * Keeping mounted background terminals on this slice avoids retaining full
 * `Session` snapshots (with `fileTree` and `aiTabs[].logs`) in memory.
 */
export type TerminalViewSessionSlice = Pick<
	Session,
	| 'id'
	| 'cwd'
	| 'remoteCwd'
	| 'shellCwd'
	| 'fullPath'
	| 'projectRoot'
	| 'toolType'
	| 'inputMode'
	| 'terminalTabs'
	| 'activeTerminalTabId'
	| 'sshRemoteId'
	| 'sessionSshRemoteConfig'
	| 'liftedTo'
	| 'customEnvVars'
>;

export function pickTerminalViewSessionSlice(session: Session): TerminalViewSessionSlice {
	return {
		id: session.id,
		cwd: session.cwd,
		remoteCwd: session.remoteCwd,
		shellCwd: session.shellCwd,
		fullPath: session.fullPath,
		projectRoot: session.projectRoot,
		toolType: session.toolType,
		inputMode: session.inputMode,
		terminalTabs: session.terminalTabs,
		activeTerminalTabId: session.activeTerminalTabId,
		sshRemoteId: session.sshRemoteId,
		sessionSshRemoteConfig: session.sessionSshRemoteConfig,
		// Names the paired station of an agent that has no SSH config at all.
		liftedTo: session.liftedTo,
		customEnvVars: session.customEnvVars,
	};
}

function findActiveTerminalTab(session: TerminalViewSessionSlice): TerminalTab | undefined {
	if (!session.activeTerminalTabId || !session.terminalTabs) {
		return undefined;
	}
	return session.terminalTabs.find((tab) => tab.id === session.activeTerminalTabId);
}

interface TerminalViewProps {
	session: TerminalViewSessionSlice;
	theme: Theme;
	fontFamily: string;
	fontSize?: number;
	onTabStateChange: (tabId: string, state: TerminalTab['state'], exitCode?: number) => void;
	onTabPidChange: (tabId: string, pid: number, computer?: string) => void;
	searchOpen?: boolean;
	onSearchClose?: () => void;
	/** Whether the terminal panel is currently visible (inputMode === 'terminal'). Used to trigger repaint when returning from AI mode. */
	isVisible?: boolean;
	/**
	 * Tiling geometry: terminal-tab-id -> content-box rect (relative to this
	 * view's positioned container) for each terminal that is a leaf in the active
	 * tab group. When present, each matching tab's layer is positioned onto its
	 * pane rect and shown simultaneously (instead of only the active tab filling
	 * the panel). Omit for standalone (non-group) rendering - original behavior.
	 * Its own ResizeObserver reflows xterm cols/rows when a rect changes.
	 */
	paneRects?: Map<string, PaneRect>;
	/**
	 * Tiling: called with a terminal tab id when its positioned pane layer is
	 * pressed, so the caller can focus that pane (the live overlay sits over the
	 * transparent PaneFrame slot, intercepting the frame's own click-to-focus).
	 */
	onPaneMouseDown?: (tabId: string) => void;
	/** Copy the highlighted terminal selection to the clipboard. */
	onCopySelection?: (text: string) => void;
	/** Send the highlighted terminal selection to another agent. Tab ID is supplied so the
	 *  handler can derive a display name (e.g. "Terminal 2") for the target agent modal. */
	onSendSelectionToAgent?: (tabId: string, text: string) => void;
}

// ============================================================================
// Component
// ============================================================================

export const TerminalView = memo(
	forwardRef<TerminalViewHandle, TerminalViewProps>(function TerminalView(
		{
			session,
			theme,
			fontFamily,
			fontSize,
			onTabStateChange,
			onTabPidChange,
			searchOpen,
			onSearchClose,
			isVisible,
			onCopySelection,
			onSendSelectionToAgent,
			paneRects,
			onPaneMouseDown,
		},
		ref
	) {
		// Map of tabId -> XTerminalHandle ref for each tab instance
		const terminalRefs = useRef<Map<string, XTerminalHandle>>(new Map());
		// Tab ID awaiting focus once its lazy-loaded XTerminal finishes mounting.
		// Cleared when focus succeeds or when the active tab / visibility changes.
		const pendingFocusTabIdRef = useRef<string | null>(null);
		// Terminal session IDs whose lazy XTerminal chunk has mounted and attached
		// its `process:data` listener. PTY spawn waits for this so early prompt/output
		// bytes are never emitted before XTerminal is listening.
		const readyTerminalSessionIdsRef = useRef<Set<string>>(new Set());
		// Terminal session IDs whose XTerminal has been allowed to mount at least
		// once. Only the initial mount is deferred while hidden; once mounted, a tab
		// stays mounted until closed so switching away mid-startup never loses PTY output.
		const mountedTabIdsRef = useRef<Set<string>>(new Set());
		const [readyTerminalCount, setReadyTerminalCount] = useState(0);
		const handleTerminalReady = useCallback((terminalSessionId: string) => {
			if (!readyTerminalSessionIdsRef.current.has(terminalSessionId)) {
				readyTerminalSessionIdsRef.current.add(terminalSessionId);
				setReadyTerminalCount((c) => c + 1);
			}
		}, []);
		// Prune closed terminal tab IDs so refs do not grow unbounded across long
		// sessions with many opened/closed terminal tabs.
		useEffect(() => {
			const liveIds = new Set(
				(session.terminalTabs ?? []).map((tab) => getTerminalSessionId(session.id, tab.id))
			);
			for (const id of readyTerminalSessionIdsRef.current) {
				if (!liveIds.has(id)) {
					readyTerminalSessionIdsRef.current.delete(id);
				}
			}
			for (const id of mountedTabIdsRef.current) {
				if (!liveIds.has(id)) {
					mountedTabIdsRef.current.delete(id);
				}
			}
		}, [session.id, session.terminalTabs]);
		// Track previous tab states to detect transitions (for exit message)
		const prevTabStatesRef = useRef<Map<string, TerminalTab['state']>>(new Map());
		// tabId → the signal that killed the PTY, captured off the exit event. Held in a
		// ref rather than on the tab so it stays out of the persisted session snapshot;
		// it is only needed for the keep-or-close decision on the very next render.
		const exitSignalsRef = useRef<Map<string, number | undefined>>(new Map());
		// SSH tabs whose remote shell never started, captured the same way.
		const neverStartedRef = useRef<Set<string>>(new Set());
		// Track which tabs have already had the loading message written to avoid duplicates
		const loadingWrittenRef = useRef<Set<string>>(new Set());
		// The same, for the "waiting for the connection" message.
		const waitingWrittenRef = useRef<Set<string>>(new Set());
		// Dedup spawn-failure toasts: batch rapid failures into a single notification
		const spawnFailureCountRef = useRef(0);
		const spawnFailureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const spawnFailureLastMessageRef = useRef<string | null>(null);
		// Stable refs for callback props - prevents spawnPtyForTab from getting a new
		// identity on every render, which would re-trigger the spawn useEffect in a loop.
		const onTabPidChangeRef = useRef(onTabPidChange);
		onTabPidChangeRef.current = onTabPidChange;
		const onTabStateChangeRef = useRef(onTabStateChange);
		onTabStateChangeRef.current = onTabStateChange;

		// Touch key bar (coarse-pointer devices only). Evaluated once per render;
		// the pointer type does not change during a session.
		const coarsePointer = isCoarsePointer();
		// Sticky-Ctrl armed state for the touch key bar. A ref mirror lets the
		// XTerminal bridge read the latest value without re-creating the bridge.
		const [ctrlArmed, setCtrlArmed] = useState(false);
		const ctrlArmedRef = useRef(ctrlArmed);
		ctrlArmedRef.current = ctrlArmed;
		const stickyCtrl = useMemo(
			() => ({
				isActive: () => ctrlArmedRef.current,
				onConsume: () => setCtrlArmed(false),
			}),
			[]
		);

		const closeTerminalTab = useTabStore((s) => s.closeTerminalTab);

		// Batch spawn-failure toasts: coalesce rapid failures (e.g. session restore
		// triggers many tabs at once) into a single toast with a count.
		const notifySpawnFailure = useCallback((message: string) => {
			spawnFailureCountRef.current++;
			// Always store the most recent message, but never let a non-SSH message
			// overwrite an SSH-specific one (SSH messages take precedence).
			if (
				!spawnFailureLastMessageRef.current ||
				message.startsWith('SSH ') ||
				!spawnFailureLastMessageRef.current.startsWith('SSH ')
			) {
				spawnFailureLastMessageRef.current = message;
			}
			if (spawnFailureTimerRef.current) {
				clearTimeout(spawnFailureTimerRef.current);
			}
			spawnFailureTimerRef.current = setTimeout(() => {
				const count = spawnFailureCountRef.current;
				const lastMessage = spawnFailureLastMessageRef.current ?? message;
				spawnFailureCountRef.current = 0;
				spawnFailureLastMessageRef.current = null;
				spawnFailureTimerRef.current = null;
				notifyToast({
					type: 'error',
					title: count > 1 ? `Failed to start ${count} terminals` : 'Failed to start terminal',
					message:
						count > 1 ? `${count} terminals could not be started. ${lastMessage}` : lastMessage,
				});
			}, 200);
		}, []);

		// Handle a PTY spawn failure. One rule in every mode (local, remote, hosted):
		// the tab is kept and marked 'exited' so a transient failure (a remote that is
		// briefly unreachable, a missing shell) leaves a tab the user can restart from
		// its menu instead of one that vanishes with its config. Marking 'exited'
		// (rather than leaving 'idle') also stops the spawn effects from retrying in a loop.
		const handleSpawnFailure = useCallback(
			(tabId: string, message: string) => {
				logger.warn('Terminal PTY spawn failed', 'TerminalView', {
					sessionId: session.id,
					tabId,
					message,
					decision: 'keep-for-restart',
				});
				onTabStateChangeRef.current(tabId, 'exited');
				terminalRefs.current.get(tabId)?.write(
					// The reason goes in the tab too: the toast may be switched off.
					`\r\n\x1b[2m[failed to start] ${message}\r\nRestart from the tab menu.\x1b[0m\r\n`
				);
				notifySpawnFailure(message);
			},
			[session.id, notifySpawnFailure]
		);

		// The web-desktop bridge was down when a tab asked for its shell. The tab stays idle, so
		// raising the generation spawns it again. The bridge's own "ready" event does that too, but
		// it can fire while the refused request is still unwinding, and it does not fire twice.
		const [bridgeReconnectGen, setBridgeReconnectGen] = useState(0);
		const deferredRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const handleSpawnDeferred = useCallback((tabId: string) => {
			if (!waitingWrittenRef.current.has(tabId)) {
				waitingWrittenRef.current.add(tabId);
				terminalRefs.current
					.get(tabId)
					?.write('\r\n\x1b[2mWaiting for the connection to the Maestro host...\x1b[0m\r\n');
			}
			if (deferredRetryRef.current) clearTimeout(deferredRetryRef.current);
			deferredRetryRef.current = setTimeout(() => {
				deferredRetryRef.current = null;
				setBridgeReconnectGen((gen) => gen + 1);
			}, DEFERRED_SPAWN_RETRY_MS);
		}, []);
		useEffect(
			() => () => {
				if (deferredRetryRef.current) clearTimeout(deferredRetryRef.current);
			},
			[]
		);

		const activeTab = findActiveTerminalTab(session);

		// Touch key bar -> PTY. Writes the raw escape sequence through the SAME path
		// keyboard input uses (window.maestro.process.write), targeting the active
		// terminal tab. Focus is preserved by the buttons themselves (pointer-down is
		// prevented), so the virtual keyboard stays up.
		const handleTouchKey = useCallback(
			(sequence: string) => {
				const tab = findActiveTerminalTab(session);
				if (!tab) return;
				const terminalSessionId = getTerminalSessionId(session.id, tab.id);
				window.maestro.process.write(terminalSessionId, sequence).catch(() => {
					// Write failures are surfaced by the process exit handler
				});
			},
			[session]
		);

		const toggleCtrlArmed = useCallback(() => setCtrlArmed((v) => !v), []);

		// Expose imperative handle to parent
		useImperativeHandle(
			ref,
			(): TerminalViewHandle => ({
				clearActiveTerminal() {
					if (!activeTab) return;
					// xterm.clear() removes scrollback but keeps the current prompt line
					// exactly where it is - which looks like nothing happened when the user
					// has just the prompt visible. Also send Ctrl+L to the PTY so the shell
					// redraws the current line at the top of a fresh screen.
					terminalRefs.current.get(activeTab.id)?.clear();
					const terminalSessionId = getTerminalSessionId(session.id, activeTab.id);
					window.maestro.process.write(terminalSessionId, '\x0c').catch(() => {
						// Write failures are surfaced by the process exit handler
					});
				},
				focusActiveTerminal() {
					if (activeTab) {
						terminalRefs.current.get(activeTab.id)?.focus();
					}
				},
				focusTerminal(tabId: string): boolean {
					const term = terminalRefs.current.get(tabId);
					if (!term) return false;
					term.focus();
					return true;
				},
				searchActiveTerminal(query: string): boolean {
					if (!activeTab) return false;
					return terminalRefs.current.get(activeTab.id)?.search(query) ?? false;
				},
				searchNext(): boolean {
					if (!activeTab) return false;
					return terminalRefs.current.get(activeTab.id)?.searchNext() ?? false;
				},
				searchPrevious(): boolean {
					if (!activeTab) return false;
					return terminalRefs.current.get(activeTab.id)?.searchPrevious() ?? false;
				},
				getTerminalBuffer(tabId: string): string {
					return terminalRefs.current.get(tabId)?.getBuffer() ?? '';
				},
			}),
			[activeTab]
		);

		// Spawning lives in services/terminalSpawn so a tab this component never
		// renders can still get a shell (see that module). The view supplies only the
		// failure reporting, which is the one part that needs the live xterm buffer.
		const spawnPtyForTab = useCallback(
			(tab: TerminalTab) => {
				// Spawn at the size the pane is actually showing. Without this the shell
				// starts at 80x24 and anything that asks the kernel for the window size
				// (nano, vim, less, top) paints into that box regardless of how large the
				// pane is - ordinary command output still fills it, because xterm does
				// the wrapping itself, which is why the bug looks like "only TUIs break".
				const size = terminalRefs.current.get(tab.id)?.getSize();
				void spawnPty({
					// TerminalViewSessionSlice contains every field spawnPtyForTab reads
					// (id, cwd, remoteCwd, projectRoot, toolType, sshRemoteId,
					// sessionSshRemoteConfig, customEnvVars) without retaining logs/fileTree.
					session: session as Session,
					tab,
					cols: size?.cols,
					rows: size?.rows,
					onPid: (id, pid, computer) => {
						onTabPidChangeRef.current(id, pid, computer);
						// Re-assert now that the PTY exists. Two cases need it: a tab spawned
						// into the background had no rendered terminal to measure above, and a
						// resize that raced the spawn was dropped (process:resize resolves
						// false for an unknown session id, and nothing retried it).
						terminalRefs.current.get(id)?.syncSize();
					},
					onSpawnFailure: handleSpawnFailure,
					onSpawnDeferred: handleSpawnDeferred,
				});
			},
			[session, handleSpawnFailure, handleSpawnDeferred]
		);

		// Spawn a PTY for every terminal that needs one. Three kinds qualify:
		//
		//   - the session's active terminal tab (the standalone, non-tiled view);
		//   - every terminal that is a LEAF IN THE ACTIVE TAB GROUP, i.e. has a
		//     published pane rect. A tiled terminal is on screen without ever being
		//     `activeTerminalTabId`, so gating spawning on the active tab alone left
		//     tiled terminals sitting on "Starting terminal..." forever - the one tab
		//     kind that broke when tiled;
		//   - any tab with a startupCommand, active or not. Without this a tab with
		//     `npm run dev` would sit dormant after an app restart until the user
		//     clicked it, defeating the point of a persistent startup command.
		//
		// Initialization is independent of PID availability (ConPTY can report 0).
		// The host also deduplicates attachments across renderer clients.
		useEffect(() => {
			if (!isWebDesktop()) return;
			const onBridgeState = () => {
				if (isBridgeTransportReady()) {
					setBridgeReconnectGen((gen) => gen + 1);
				}
			};
			window.addEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
			return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onBridgeState);
		}, []);

		useEffect(() => {
			// Wait for the web-desktop bridge transport before spawning host PTYs.
			if (isWebDesktop() && !isBridgeTransportReady()) return;
			const terminalTabs = session.terminalTabs || [];
			for (const tab of terminalTabs) {
				if (tab.ptyInitialized || tab.pid !== 0 || tab.state === 'exited') continue;
				const isTiledPane = paneRects?.has(tab.id) === true;
				// Defer spawning hidden non-tiled PTYs while the terminal panel is not
				// visible (e.g. AI-mode cold boot on desktop or web-desktop) unless the
				// tab carries a persistent startupCommand on desktop.
				if (isVisible === false && !isTiledPane && (isWebDesktop() || !tab.startupCommand)) {
					continue;
				}
				const terminalSessionId = getTerminalSessionId(session.id, tab.id);
				if (!readyTerminalSessionIdsRef.current.has(terminalSessionId)) continue;
				const onScreen = tab.id === activeTab?.id || isTiledPane;
				if (onScreen || tab.startupCommand) {
					spawnPtyForTab(tab);
				}
			}
		}, [
			session.id,
			session.terminalTabs,
			activeTab?.id,
			paneRects,
			spawnPtyForTab,
			readyTerminalCount,
			isVisible,
			bridgeReconnectGen,
		]);

		// Focus and repaint the active terminal when the active tab changes.
		// The refresh() call is necessary because switching tabs uses CSS visibility: hidden
		// rather than unmounting, so xterm.js's ResizeObserver never fires - the WebGL/canvas
		// renderer won't repaint unless explicitly told to after the element becomes visible.
		useEffect(() => {
			if (activeTab) {
				const targetTabId = activeTab.id;
				pendingFocusTabIdRef.current = targetTabId;
				// Short delay so the DOM visibility change applies before fitting/repainting
				const timer = setTimeout(() => {
					const handle = terminalRefs.current.get(targetTabId);
					if (handle) {
						pendingFocusTabIdRef.current = null;
						handle.refresh();
						handle.focus();
					}
				}, 50);
				return () => {
					clearTimeout(timer);
					if (pendingFocusTabIdRef.current === targetTabId) {
						pendingFocusTabIdRef.current = null;
					}
				};
			}
			pendingFocusTabIdRef.current = null;
		}, [activeTab?.id]);

		// Repaint + focus when the terminal panel becomes visible again (e.g. returning from AI mode).
		// activeTab?.id doesn't change in this case, so the effect above won't fire - we need an
		// explicit refresh here. The display:none -> display:flex transition can wipe the WebGL/canvas
		// framebuffer, so we must tell xterm.js to redraw from its internal buffer.
		useEffect(() => {
			if (isVisible && activeTab) {
				const targetTabId = activeTab.id;
				pendingFocusTabIdRef.current = targetTabId;
				const timer = setTimeout(() => {
					const handle = terminalRefs.current.get(targetTabId);
					if (handle) {
						pendingFocusTabIdRef.current = null;
						handle.refresh();
						handle.focus();
					}
				}, 50);
				return () => {
					clearTimeout(timer);
					if (pendingFocusTabIdRef.current === targetTabId) {
						pendingFocusTabIdRef.current = null;
					}
				};
			}
			if (isVisible === false) {
				pendingFocusTabIdRef.current = null;
			}
		}, [isVisible]);

		// Close search when the active terminal tab changes.
		// Intentionally depends only on activeTab?.id - we want to close search when
		// switching tabs, not every time searchOpen/onSearchClose props change.
		useEffect(() => {
			if (searchOpen) {
				onSearchClose?.();
			}
		}, [activeTab?.id]);

		// Subscribe to PTY exit events for terminal tabs in this session
		useEffect(() => {
			const cleanup = window.maestro.process.onExit(
				(exitSessionId: string, code: number, signal?: number, neverStarted?: boolean) => {
					const parsed = parseTerminalSessionId(exitSessionId);
					if (!parsed || parsed.sessionId !== session.id) return;
					exitSignalsRef.current.set(parsed.tabId, signal);
					if (neverStarted) neverStartedRef.current.add(parsed.tabId);
					onTabStateChange(parsed.tabId, 'exited', code);
				}
			);
			return cleanup;
		}, [session.id]);

		// Handle a terminal's PTY exiting. A tab is auto-closed ONLY when its shell
		// exited of its own accord (the user typed `exit` / Ctrl-D) - that's a scratch
		// shell the user is done with, and closing it is the expected affordance.
		//
		// Every other way a PTY can die keeps the tab as a restartable exited husk:
		//   - the shell was killed by a signal (OOM killer, SIGHUP, SIGTERM from a
		//     crashing parent) - the user never asked for this and losing the tab
		//     silently discards their scrollback,
		//   - the tab carries a startup command or shows a completed one-shot command, or
		//   - the shell never started: ssh ended before the remote shell did (no answer, a
		//     refused sign-in, a folder that is not on the host), or a shell failed at
		//     once. Closing that tab makes a new terminal look like it never opened, or
		//   - the SSH connection under a remote tab dropped for reasons unrelated to
		//     the user (sleep, network blip, server timeout). A remote tab's PTY runs
		//     `ssh` itself, which exits 255 when the connection fails and with the
		//     remote shell's own code otherwise, so a remote `exit` closes the tab
		//     exactly as a local one does: local, SSH, and hosted agents act alike.
		//
		// Distinguishing the first case is why we need `signal` and not just the exit
		// code: node-pty reports a signalled death (WIFSIGNALED) as exitCode 0 with a
		// signal number, which is indistinguishable from a clean `exit` on the code
		// alone. Conversely we must NOT treat a non-zero code as abnormal - `exit` with
		// no argument returns the *last command's* status, so `false; exit` legitimately
		// yields code 1 and should still close the tab (once the shell is old enough for
		// a person to have typed that).
		//
		// A tab that never initialized exited at the spawn-failure site; skip its
		// duplicate notice. PID 0 alone is not evidence of a failed ConPTY spawn.
		useEffect(() => {
			const terminalTabs = session.terminalTabs || [];
			for (const tab of terminalTabs) {
				const prev = prevTabStatesRef.current.get(tab.id);
				if (
					prev !== undefined &&
					prev !== 'exited' &&
					tab.state === 'exited' &&
					(tab.ptyInitialized || tab.pid !== 0)
				) {
					const age = Date.now() - tab.createdAt;
					const tabId = tab.id;
					const signal = exitSignalsRef.current.get(tabId);
					exitSignalsRef.current.delete(tabId);
					const wasKilled = signal != null && signal !== 0;
					// One rule in every mode: a shell that ends with the connection-failure
					// code (255: ssh's own, and out of range for an ordinary `exit`) is kept
					// for restart. A remote tab's transport drop ends this way; a local tab
					// with the same code is treated the same.
					const transportDropped = tab.exitCode != null && isSshConnectionFailure(tab.exitCode);
					const isPersistent = !!tab.startupCommand || tab.keepOpenOnExit === true;
					const neverStarted =
						neverStartedRef.current.delete(tabId) ||
						(age < 2000 && !wasKilled && !tab.keepOpenOnExit && !!tab.exitCode);
					const keepTab = isPersistent || wasKilled || transportDropped || neverStarted;
					// Diagnostic: every PTY exit logs why the tab was kept or closed. This
					// is the signal for the "terminal tabs vanish" reports - e.g. an SSH
					// transport dropping logs exitCode 255 here with transportDropped / kept.
					logger.info('Terminal PTY exited', 'TerminalView', {
						sessionId: session.id,
						tabId,
						exitCode: tab.exitCode,
						signal,
						ageMs: age,
						hasStartupCommand: !!tab.startupCommand,
						transportDropped,
						wasKilled,
						neverStarted,
						decision: keepTab ? 'keep-for-restart' : 'close',
					});
					if (age < 2000 && !wasKilled && !tab.keepOpenOnExit) {
						// Exited almost immediately - surface as a startup failure toast.
						notifySpawnFailure(
							`Shell exited immediately${tab.exitCode != null ? ` (exit code: ${tab.exitCode})` : ''}.`
						);
					}
					if (keepTab) {
						// Keep the tab; show a visible notice instead of a silent dead husk.
						const code = tab.exitCode != null ? ` (code ${tab.exitCode})` : '';
						const reason = wasKilled
							? `process killed (signal ${signal})`
							: neverStarted
								? `the shell did not start${code}`
								: `process exited${code}`;
						terminalRefs.current
							.get(tabId)
							?.write(`\r\n\x1b[2m[${reason}] - restart from the tab menu\x1b[0m\r\n`);
					} else {
						// Close on next tick to avoid mutating state mid-render.
						setTimeout(() => closeTerminalTab(tabId, 'pty-exit'), 0);
					}
				}
				prevTabStatesRef.current.set(tab.id, tab.state);
			}
		}, [session.terminalTabs, closeTerminalTab, notifySpawnFailure]);

		const terminalTabs = session.terminalTabs || [];

		if (terminalTabs.length === 0) {
			return (
				<div
					className="flex-1 flex items-center justify-center text-sm"
					style={{ color: theme.colors.textDim }}
				>
					No terminal tabs
				</div>
			);
		}

		const handleSearchClose = () => {
			onSearchClose?.();
			// Drop the hit highlights and scrollbar ticks, then return focus to the active terminal
			if (activeTab) {
				const term = terminalRefs.current.get(activeTab.id);
				term?.clearSearch();
				term?.focus();
			}
		};

		return (
			<div className="flex-1 flex flex-col overflow-hidden">
				{coarsePointer && (
					<TerminalTouchBar
						theme={theme}
						ctrlArmed={ctrlArmed}
						onToggleCtrl={toggleCtrlArmed}
						onKey={handleTouchKey}
					/>
				)}
				<div className="flex-1 relative overflow-hidden">
					<TerminalSearchBar
						theme={theme}
						isOpen={!!searchOpen}
						onClose={handleSearchClose}
						onSearch={(q) => {
							if (!activeTab) return false;
							return terminalRefs.current.get(activeTab.id)?.search(q) ?? false;
						}}
						onSearchNext={() => {
							if (!activeTab) return false;
							return terminalRefs.current.get(activeTab.id)?.searchNext() ?? false;
						}}
						onSearchPrevious={() => {
							if (!activeTab) return false;
							return terminalRefs.current.get(activeTab.id)?.searchPrevious() ?? false;
						}}
					/>
					{terminalTabs.map((tab) => {
						const terminalSessionId = getTerminalSessionId(session.id, tab.id);
						// Tiling: this tab is a leaf in the active group. Position its layer onto
						// the published pane rect and show it (multiple terminals visible at once).
						// XTerminal's own ResizeObserver reflows cols/rows when the rect changes.
						const paneRect = paneRects?.get(tab.id);
						// Standalone (no paneRects): only the session's active tab layer is shown,
						// filling the panel - original keep-alive behavior.
						const isActive = paneRects ? paneRect != null : tab.id === session.activeTerminalTabId;
						const positioned = paneRect != null;
						const shouldDeferInitialMount =
							!mountedTabIdsRef.current.has(terminalSessionId) &&
							isVisible === false &&
							!tab.ptyInitialized &&
							tab.pid === 0 &&
							!tab.startupCommand &&
							!paneRects?.has(tab.id);
						if (!shouldDeferInitialMount) {
							mountedTabIdsRef.current.add(terminalSessionId);
						}

						return (
							<div
								key={tab.id}
								// overflow-hidden clips the xterm canvas to this layer's box. Critical for
								// a tiled (positioned) pane: the layer is height-clamped to its pane rect,
								// but xterm sizes its canvas from its own delayed ResizeObserver reflow. In
								// the window between the pane shrinking (e.g. the AI input appearing when
								// focus moves to an AI pane) and xterm reflowing, an over-tall canvas would
								// otherwise spill past the pane's bottom - down to the panel's clip - and
								// bleed over the input area. Harmless for the standalone `inset-0` case,
								// which the panel container already clips.
								className={`absolute overflow-hidden ${positioned ? '' : 'inset-0 '}${isActive ? '' : 'invisible'}`}
								// Tiling: pressing a pane focuses it (the overlay sits over the
								// transparent PaneFrame slot, so the frame's own click-to-focus never
								// sees this press). Fires on mousedown-capture so focus lands before
								// xterm begins a selection drag.
								onMouseDownCapture={positioned ? () => onPaneMouseDown?.(tab.id) : undefined}
								style={
									positioned
										? {
												top: paneRect.top,
												left: paneRect.left,
												width: paneRect.width,
												height: paneRect.height,
												pointerEvents: 'auto',
											}
										: { pointerEvents: isActive ? 'auto' : 'none' }
								}
							>
								<LazyBoundary
									fallback={null}
									errorFallback={(retry) => (
										<div
											className="w-full h-full flex flex-col items-center justify-center gap-2 p-4 text-center text-xs"
											style={{ color: theme.colors.textDim }}
										>
											<span>
												Terminal is temporarily unavailable offline. It will reconnect
												automatically.
											</span>
											<button
												type="button"
												onClick={retry}
												className="px-2.5 py-1 rounded border text-xs font-medium"
												style={{
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
											>
												Retry now
											</button>
										</div>
									)}
								>
									{!shouldDeferInitialMount && (
										<XTerminal
											onReady={handleTerminalReady}
											onCopySelection={onCopySelection}
											onSendSelectionToAgent={
												onSendSelectionToAgent
													? (text: string) => onSendSelectionToAgent(tab.id, text)
													: undefined
											}
											stickyCtrl={coarsePointer && isActive ? stickyCtrl : undefined}
											ref={(handle) => {
												if (handle) {
													terminalRefs.current.set(tab.id, handle);
													if (!readyTerminalSessionIdsRef.current.has(terminalSessionId)) {
														queueMicrotask(() => handleTerminalReady(terminalSessionId));
													}
													if (
														pendingFocusTabIdRef.current === tab.id &&
														isVisible !== false &&
														activeTab?.id === tab.id
													) {
														pendingFocusTabIdRef.current = null;
														requestAnimationFrame(() => {
															if (terminalRefs.current.get(tab.id) === handle) {
																handle.refresh();
																handle.focus();
															}
														});
													}
													// Write loading indicator once per idle cycle - guard prevents duplicate writes on re-renders
													if (
														tab.pid === 0 &&
														!tab.ptyInitialized &&
														tab.state === 'idle' &&
														!loadingWrittenRef.current.has(tab.id)
													) {
														loadingWrittenRef.current.add(tab.id);
														setTimeout(() => {
															handle.write('\x1b[2mStarting terminal...\x1b[0m');
														}, 0);
													}
												} else {
													terminalRefs.current.delete(tab.id);
													// Do NOT clear loadingWrittenRef here - React calls inline ref callbacks with
													// null then the new handle on re-renders; clearing it would cause repeated writes.
												}
											}}
											sessionId={terminalSessionId}
											// Only the desktop window persists: a browser copy of the same
											// session would save its own buffer over the desktop's snapshot.
											persistScrollback={!isWebDesktop()}
											theme={theme}
											fontFamily={fontFamily}
											fontSize={fontSize}
											// Treat the tab as inactive when the whole TerminalView is hidden
											// (a different session is active) so XTerminal disposes its WebGL
											// renderer and frees the GPU context. Re-init happens automatically
											// when isVisible flips back to true.
											isActive={isActive && isVisible !== false}
										/>
									)}
								</LazyBoundary>
							</div>
						);
					})}
				</div>
			</div>
		);
	})
);

// ============================================================================
// Callback factories - used by MainPanel to wire tab state/pid updates
// ============================================================================

/**
 * Create an onTabStateChange callback that updates session state in the store.
 * Called when a PTY process exits or changes state.
 */
export function createTabStateChangeHandler(sessionId: string) {
	return (tabId: string, state: TerminalTab['state'], exitCode?: number) => {
		useSessionStore
			.getState()
			.setSessions((prev) =>
				prev.map((s) =>
					s.id === sessionId ? updateTerminalTabState(s, tabId, state, exitCode) : s
				)
			);
	};
}

/**
 * Create an onTabPidChange callback that updates session state in the store.
 * Called when a PTY is spawned and the PID is known.
 */
export function createTabPidChangeHandler(sessionId: string) {
	return (tabId: string, pid: number, computer?: string) => {
		useSessionStore
			.getState()
			.setSessions((prev) =>
				prev.map((s) => (s.id === sessionId ? updateTerminalTabPid(s, tabId, pid, computer) : s))
			);
	};
}
