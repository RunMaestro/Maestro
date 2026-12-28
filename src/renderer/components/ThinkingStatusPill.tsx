import { projectTabProvider, resolveTurnProvider } from '../utils/providerTabSessions';
import { getAgentDisplayName } from '../../shared/agentMetadata';
/**
 * ThinkingStatusPill - Displays status when AI is actively processing/thinking.
 * Shows session name, bytes received, elapsed time, and Claude session ID.
 * Appears centered above the input area when the AI is busy.
 *
 * When AutoRun is active, shows a special AutoRun pill with total elapsed time instead.
 */
import {
	memo,
	useState,
	useEffect,
	useRef,
	useMemo,
	useCallback,
	useSyncExternalStore,
} from 'react';
import { ChevronUp, GitBranch, Compass } from 'lucide-react';
import type {
	Theme,
	AITab,
	BatchRunState,
	ThinkingItem,
	ThinkingItemAgent,
	BackgroundAutoRun,
} from '../types';
import { formatTokensCompact } from '../utils/formatters';
import { activeStatusHalo } from '../utils/theme';
import { autoRunActiveElapsedMs } from '../hooks/batch/useTimeTracking';
import { formatElapsedTicker } from '../../shared/duration';
import { autoRunTaskCounts } from '../../shared/autorunProgress';
import { StopTurnButton } from './ui/StopTurnButton';
import { Spinner } from './ui/Spinner';
import { useBackgroundAutoRuns } from '../hooks/batch/useBackgroundAutoRuns';
import { useIsMirroredBatchRun } from '../hooks/batch/useAutoRunStateMirror';
import { useWindowContextOptional } from '../contexts/WindowContext';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { useStudioBarSpeaks } from '../hooks/ui/useStudioBarSpeaks';
import { useSessionStore } from '../stores/sessionStore';
import { usePermissionRequestStore } from '../stores/permissionRequestStore';
import { getBaseSessionId, parseSessionId } from '../utils/sessionIdParser';
import { interruptTurnFromUI } from '../services/turnInterrupt';
import { goalLoopInFlight } from '../../shared/goalDriven/goalExitEvaluator';
import {
	selectPendingSteeringNotes,
	useAutoRunSteeringStore,
} from '../stores/autoRunSteeringStore';
import { STOP_BUTTON_TEXT_COLOR } from './ui/StopTurnButton';

interface ThinkingStatusPillProps {
	/** Pre-filtered flat list of (session, tab) pairs - one entry per busy tab across all agents.
	 * PERF: Caller should memoize this to avoid O(n) filter on every render. */
	thinkingItems: ThinkingItem[];
	theme: Theme;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
	namedSessions?: Record<string, string>; // Claude session ID -> custom name
	// AutoRun state for the active session - when provided and running, shows AutoRun pill instead
	autoRunState?: BatchRunState;
	activeSessionId?: string;
	// Active AI tab within the active session. When forced-parallel runs two busy tabs in
	// the same agent, the pill follows this tab so the display matches what Stop interrupts.
	activeTabId?: string;
	// Callback to stop auto-run (shows stop button in AutoRunPill when provided)
	onStopAutoRun?: () => void;
	// Callback to interrupt the current AI session
	onInterrupt?: () => void;
}

// Module-level shared 1s tick store, paused while document.hidden.
// Replaces per-instance setInterval timers when multiple ElapsedTimeDisplay
// components are mounted simultaneously (pill + expanded dropdown rows).
const secondTickListeners = new Set<() => void>();
let secondTickCounter = 0;
let secondTickInterval: ReturnType<typeof setInterval> | null = null;
let secondTickVisibilityAttached = false;

function emitSecondTick(): void {
	secondTickCounter++;
	secondTickListeners.forEach((listener) => listener());
}

function startSharedSecondTimer(): void {
	if (secondTickInterval !== null) return;
	if (typeof document !== 'undefined' && document.hidden) return;
	secondTickInterval = setInterval(emitSecondTick, 1000);
}

function stopSharedSecondTimer(): void {
	if (secondTickInterval !== null) {
		clearInterval(secondTickInterval);
		secondTickInterval = null;
	}
}

function handleSharedVisibilityChange(): void {
	if (typeof document === 'undefined') return;
	if (document.hidden) {
		stopSharedSecondTimer();
	} else if (secondTickListeners.size > 0) {
		// Catch up immediately on visibility wake, then resume 1s ticks.
		emitSecondTick();
		startSharedSecondTimer();
	}
}

function subscribeSecondTick(listener: () => void): () => void {
	secondTickListeners.add(listener);
	if (secondTickListeners.size === 1) {
		startSharedSecondTimer();
		if (typeof document !== 'undefined' && !secondTickVisibilityAttached) {
			document.addEventListener('visibilitychange', handleSharedVisibilityChange);
			secondTickVisibilityAttached = true;
		}
	}
	return () => {
		secondTickListeners.delete(listener);
		if (secondTickListeners.size === 0) {
			stopSharedSecondTimer();
			if (typeof document !== 'undefined' && secondTickVisibilityAttached) {
				document.removeEventListener('visibilitychange', handleSharedVisibilityChange);
				secondTickVisibilityAttached = false;
			}
		}
	};
}

function getSecondTickSnapshot(): number {
	return secondTickCounter;
}

function useSharedSecondTick(): number {
	return useSyncExternalStore(subscribeSecondTick, getSecondTickSnapshot, getSecondTickSnapshot);
}

// ElapsedTimeDisplay - shows time since thinking (or the Auto Run) started.
// Machine sleep is subtracted: the agent was suspended along with the app, so
// counting the sleep would report an overnight wake as hours of work. For an
// Auto Run, pass the tracker fields too: a paused run's clock stops.
export const ElapsedTimeDisplay = memo(
	({
		startTime,
		accumulatedElapsedMs,
		lastActiveTimestamp,
		textColor,
	}: {
		startTime: number;
		accumulatedElapsedMs?: number;
		lastActiveTimestamp?: number;
		textColor: string;
	}) => {
		useSharedSecondTick();
		const elapsedSeconds = Math.floor(
			autoRunActiveElapsedMs({ startTime, accumulatedElapsedMs, lastActiveTimestamp }) / 1000
		);

		return (
			// Monospace on purpose, unlike the name slots around it: this counts up
			// once a second, and proportional digits change width as they tick, so
			// the pill would twitch on every frame.
			<span className="font-mono text-xs" style={{ color: textColor }}>
				{formatElapsedTicker(elapsedSeconds * 1000)}
			</span>
		);
	}
);

ElapsedTimeDisplay.displayName = 'ElapsedTimeDisplay';

/**
 * Narrow token-cycle readout for the primary thinking pill. Subscribes directly
 * to the primary session's `currentCycleTokens` so token ticks during streaming
 * re-render only this tiny leaf, not `useThinkingItems` or `ThinkingStatusPill`.
 * Falls back to `fallbackTokens` for standalone tests without sessionStore.
 * `connecting` (the tab is translating its context to another provider) shows
 * in place of the count.
 */
const PrimaryCycleTokens = memo(function PrimaryCycleTokens({
	sessionId,
	fallbackTokens,
	connecting,
	theme,
}: {
	sessionId: string;
	fallbackTokens: number | undefined;
	connecting?: boolean;
	theme: Theme;
}) {
	const liveTokens = useSessionStore(
		useCallback(
			(s) => s.sessions.find((ses) => ses.id === sessionId)?.currentCycleTokens,
			[sessionId]
		)
	);
	const tokens = liveTokens ?? fallbackTokens ?? 0;

	return (
		<div
			className="pill-seg-tokens flex items-center gap-2 shrink-0 text-xs"
			style={{ color: theme.colors.textDim }}
		>
			<div className="w-px h-4" style={{ backgroundColor: theme.colors.border }} />
			{connecting ? (
				<span>Connecting...</span>
			) : tokens > 0 ? (
				<div className="flex items-center gap-1">
					<span>Tokens:</span>
					<span className="font-medium" style={{ color: theme.colors.textMain }}>
						{formatTokensCompact(tokens)}
					</span>
				</div>
			) : (
				<span>Thinking...</span>
			)}
		</div>
	);
});

PrimaryCycleTokens.displayName = 'PrimaryCycleTokens';

// Helper to get display name for a thinking item (used in pill and dropdown)
// Priority: 1. namedSessions lookup, 2. tab name, 3. UUID octet
function getItemDisplayName(
	session: ThinkingItemAgent,
	tab: AITab | null,
	namedSessions?: Record<string, string>
): string {
	// Use tab's agentSessionId if available, fallback to session's (legacy)
	const runningTab = tab
		? projectTabProvider(session, tab, resolveTurnProvider(tab, session)).tab
		: undefined;
	const agentSessionId = tab
		? tab.turnSessionId || runningTab?.agentSessionId
		: session.agentSessionId;

	// Priority 1: Named session from namedSessions lookup
	if (agentSessionId) {
		const customName = namedSessions?.[agentSessionId];
		if (customName) return customName;
	}

	// Priority 2: Tab name if available
	if (tab?.name) {
		return tab.name;
	}

	// Priority 3: UUID octet (first 8 chars uppercase)
	if (agentSessionId) {
		return agentSessionId.substring(0, 8).toUpperCase();
	}

	// Fall back to Maestro session name
	return session.name;
}

// formatTokensCompact imported from ../utils/formatters

// Single row in the expanded dropdown - represents one (session, tab) thinking item
const ThinkingItemRow = memo(
	({
		item,
		theme,
		namedSessions,
		onSessionClick,
		hideUnnamedTab,
		showSpinner,
		waiting,
	}: {
		item: ThinkingItem;
		theme: Theme;
		namedSessions?: Record<string, string>;
		onSessionClick?: (sessionId: string, tabId?: string) => void;
		hideUnnamedTab?: boolean;
		showSpinner?: boolean;
		/** The turn stopped on a question for the person. */
		waiting?: boolean;
	}) => {
		const { session, tab } = item;
		const tabDisplayName = getItemDisplayName(session, tab, namedSessions);
		const maestroName = session.name; // The name from the left sidebar
		// Narrow live subscription: only mounted rows observe cycle token ticks.
		const liveTokens = useSessionStore(
			useCallback(
				(s) => s.sessions.find((ses) => ses.id === session.id)?.currentCycleTokens,
				[session.id]
			)
		);
		const tokens = liveTokens ?? session.currentCycleTokens ?? 0;
		const thinkingStartTime = tab?.thinkingStartTime || session.thinkingStartTime;

		return (
			<button
				onClick={() => onSessionClick?.(session.id, tab?.id)}
				className="flex items-center justify-between gap-3 w-full px-3 py-2 text-left hover:bg-white/5 transition-colors"
				style={{ color: theme.colors.textMain }}
			>
				<div className="flex items-center gap-2 min-w-0">
					{showSpinner ? (
						<Spinner size={13} color={theme.colors.accent} ariaLabel="Running" />
					) : (
						<div
							className="w-2 h-2 rounded-full shrink-0"
							style={{
								backgroundColor: theme.colors.warning,
								boxShadow: activeStatusHalo(theme.colors.warning),
							}}
						/>
					)}
					{/* Maestro session name (from left bar) + Tab name */}
					<span className="text-xs truncate">
						<span className="font-medium">{maestroName}</span>
						{!hideUnnamedTab && tabDisplayName !== maestroName && (
							<span style={{ color: theme.colors.textDim }}> / {tabDisplayName}</span>
						)}
					</span>
				</div>
				<div
					className="flex items-center gap-2 shrink-0 text-xs"
					style={{ color: theme.colors.textDim }}
				>
					{waiting && <span style={{ color: theme.colors.textMain }}>Needs you</span>}
					{!waiting && tokens > 0 && <span>{formatTokensCompact(tokens)}</span>}
					{!waiting && thinkingStartTime && (
						<ElapsedTimeDisplay startTime={thinkingStartTime} textColor={theme.colors.textDim} />
					)}
				</div>
			</button>
		);
	}
);

ThinkingItemRow.displayName = 'ThinkingItemRow';

// AutoRun entry inside a "Running Processes" dropdown. When onStop is provided it renders a
// per-row Stop button - used when AutoRun is demoted from the pill (because the focused tab is
// busy) so the user can still stop AutoRun without losing it to a navigation-only list.
// A run on ANOTHER agent passes agentName + onOpen instead: the row names that agent and
// jumps to it, and carries no Stop (the pill's controls act on the viewed agent only).
const AutoRunRow = memo(
	({
		theme,
		completedTasks,
		totalTasks,
		isStopping,
		onStop,
		agentName,
		onOpen,
	}: {
		theme: Theme;
		completedTasks: number;
		totalTasks: number;
		isStopping?: boolean;
		onStop?: () => void;
		agentName?: string;
		onOpen?: () => void;
	}) => {
		const label = (
			<>
				<div
					className="w-2 h-2 rounded-full shrink-0"
					style={{
						backgroundColor: theme.colors.accent,
						boxShadow: activeStatusHalo(theme.colors.accent),
					}}
				/>
				<span className="text-xs truncate">
					{agentName && (
						<>
							<span className="font-medium">{agentName}</span>
							<span style={{ color: theme.colors.textDim }}> / </span>
						</>
					)}
					<span className={agentName ? undefined : 'font-medium'}>
						{isStopping ? 'AutoRun Stopping' : 'AutoRun'}
					</span>
				</span>
			</>
		);
		return (
			<div
				className="flex items-center justify-between gap-3 w-full px-3 py-2"
				style={{ color: theme.colors.textMain }}
			>
				{onOpen ? (
					<button
						type="button"
						onClick={onOpen}
						className="flex items-center gap-2 min-w-0 text-left hover:underline"
						style={{ color: theme.colors.textMain }}
					>
						{label}
					</button>
				) : (
					<div className="flex items-center gap-2 min-w-0">{label}</div>
				)}
				<div className="flex items-center gap-2 shrink-0">
					<span className="text-xs" style={{ color: theme.colors.textDim }}>
						{completedTasks}/{totalTasks} tasks
					</span>
					{onStop && (
						<button
							onClick={() => !isStopping && onStop()}
							disabled={isStopping}
							className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-medium transition-colors ${
								isStopping ? 'cursor-not-allowed' : 'hover:opacity-80'
							}`}
							style={{
								backgroundColor: isStopping ? theme.colors.warning : theme.colors.error,
								color: isStopping ? theme.colors.bgMain : STOP_BUTTON_TEXT_COLOR,
								pointerEvents: isStopping ? 'none' : 'auto',
							}}
							title={
								isStopping ? 'Stopping after current task...' : 'Stop auto-run after current task'
							}
						>
							<svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor">
								<rect x="6" y="6" width="12" height="12" rx="1" />
							</svg>
							{isStopping ? 'Stopping' : 'Stop'}
						</button>
					)}
				</div>
			</div>
		);
	}
);

AutoRunRow.displayName = 'AutoRunRow';

// Dropdown rows for Auto Runs on other agents. Clicking one jumps to that agent.
function BackgroundAutoRunRows({
	runs,
	theme,
	onSessionClick,
}: {
	runs: BackgroundAutoRun[];
	theme: Theme;
	onSessionClick?: (sessionId: string, tabId?: string) => void;
}) {
	return (
		<>
			{runs.map((run) => {
				const { completed, total } = autoRunTaskCounts(run.state);
				return (
					<AutoRunRow
						key={`autorun-${run.sessionId}`}
						theme={theme}
						completedTasks={completed}
						totalTasks={total}
						isStopping={run.state.isStopping}
						agentName={run.sessionName}
						onOpen={onSessionClick ? () => onSessionClick(run.sessionId) : undefined}
					/>
				);
			})}
		</>
	);
}

/**
 * AutoRunPill - Shows when AutoRun is active
 * Displays total elapsed time since AutoRun started, with task progress.
 * Includes a stop button when onStop callback is provided.
 */
const AutoRunPill = memo(
	({
		theme,
		autoRunState,
		sessionId,
		onStop,
		thinkingItems,
		namedSessions,
		onSessionClick,
		backgroundAutoRuns,
		agentName,
	}: {
		theme: Theme;
		autoRunState: BatchRunState;
		/** The agent this run belongs to - used to count its pending steering notes. */
		sessionId?: string;
		onStop?: () => void;
		thinkingItems?: ThinkingItem[];
		namedSessions?: Record<string, string>;
		onSessionClick?: (sessionId: string, tabId?: string) => void;
		/** Auto Runs on other agents, listed after the thinking items. */
		backgroundAutoRuns?: BackgroundAutoRun[];
		/** Set when this run belongs to an agent other than the viewed one: the pill
		 *  names it, and the name jumps there. */
		agentName?: string;
	}) => {
		const [isExpanded, setIsExpanded] = useState(false);
		const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const startTime = autoRunState.startTime || Date.now();
		const { isStopping } = autoRunState;
		const { completed: completedTasks, total: totalTasks } = autoRunTaskCounts(autoRunState);
		const concurrentCount = (thinkingItems?.length || 0) + (backgroundAutoRuns?.length || 0);
		// Steering notes the operator typed that no task has picked up yet. The
		// selector hands back a stable empty array, so a run with no notes never
		// churns this subscription.
		const pendingSteeringCount = useAutoRunSteeringStore(
			selectPendingSteeringNotes(sessionId ?? '')
		).length;

		const handleHoverEnter = () => {
			if (closeTimerRef.current) {
				clearTimeout(closeTimerRef.current);
				closeTimerRef.current = null;
			}
			setIsExpanded(true);
		};

		const handleHoverLeave = () => {
			if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
			closeTimerRef.current = setTimeout(() => {
				setIsExpanded(false);
				closeTimerRef.current = null;
			}, 150);
		};

		useEffect(() => {
			return () => {
				if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
			};
		}, []);

		return (
			// `status-pill-container` enables the container queries in index.css that drop
			// non-essential segments on narrow widths so the Stop button never bleeds off-screen.
			<div className="status-pill-container relative flex justify-center pb-2 -mt-2 min-w-0 px-2">
				<div
					className="relative flex items-center gap-2 px-4 py-1.5 rounded-full max-w-full min-w-0"
					style={{
						backgroundColor: theme.colors.accent + '20',
						border: `1px solid ${theme.colors.accent}50`,
					}}
				>
					{/* Accent live dot (static halo, see activeStatusHalo) */}
					<div
						className="w-2.5 h-2.5 rounded-full shrink-0"
						style={{
							backgroundColor: theme.colors.accent,
							boxShadow: activeStatusHalo(theme.colors.accent),
						}}
					/>

					{/* Owning agent - only when the run is not on the viewed agent */}
					{agentName && (
						<>
							<button
								type="button"
								onClick={() => sessionId && onSessionClick?.(sessionId)}
								className="text-xs font-medium shrink-0 hover:underline"
								style={{ color: theme.colors.textMain }}
								title={`Go to ${agentName}`}
							>
								{agentName}
							</button>
							<div className="w-px h-4 shrink-0" style={{ backgroundColor: theme.colors.border }} />
						</>
					)}

					{/* AutoRun label */}
					<span
						className="text-xs font-semibold shrink-0"
						style={{ color: isStopping ? theme.colors.warning : theme.colors.accent }}
					>
						{isStopping ? 'AutoRun Stopping' : 'AutoRun'}
					</span>

					{/* Worktree indicator */}
					{autoRunState.worktreeActive && (
						<span title={`Worktree: ${autoRunState.worktreeBranch || 'active'}`}>
							<GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
						</span>
					)}

					{/* Pending steering notes - typed during the run, delivered at the
					    start of the next task. */}
					{pendingSteeringCount > 0 && (
						<span
							className="flex items-center gap-1 shrink-0 text-xs font-medium"
							style={{ color: theme.colors.warning }}
							title={`${pendingSteeringCount} steering ${pendingSteeringCount === 1 ? 'note' : 'notes'} waiting for the next task`}
						>
							<Compass className="w-3.5 h-3.5" />
							{pendingSteeringCount}
						</span>
					)}

					{/* Progress - goal percent for goal runs, task count otherwise. Each branch
					    carries its own divider; the label words drop on very narrow widths (pill-label). */}
					{autoRunState.goalMode ? (
						<div
							className="flex items-center gap-2 shrink-0 text-xs"
							style={{ color: theme.colors.textDim }}
							title={autoRunState.goalRationale || undefined}
						>
							<div className="w-px h-4" style={{ backgroundColor: theme.colors.border }} />
							<div className="flex items-center gap-1">
								<span className="pill-label">Goal:</span>
								<span className="font-medium" style={{ color: theme.colors.textMain }}>
									{autoRunState.goalProgress ?? 0}%
								</span>
								<span className="opacity-70 pill-label">
									· loop{' '}
									{goalLoopInFlight(
										autoRunState.goalIteration,
										autoRunState.goalLoops?.maxIterations
									)}
								</span>
							</div>
						</div>
					) : (
						<div
							className="flex items-center gap-2 shrink-0 text-xs"
							style={{ color: theme.colors.textDim }}
						>
							<div className="w-px h-4" style={{ backgroundColor: theme.colors.border }} />
							<div className="flex items-center gap-1">
								<span className="pill-label">Tasks:</span>
								<span className="font-medium" style={{ color: theme.colors.textMain }}>
									{completedTasks}/{totalTasks}
								</span>
							</div>
						</div>
					)}

					{/* Total elapsed time */}
					<div
						className="flex items-center gap-2 shrink-0 text-xs"
						style={{ color: theme.colors.textDim }}
					>
						<div className="w-px h-4" style={{ backgroundColor: theme.colors.border }} />
						<div className="flex items-center gap-1">
							<span className="pill-label">Elapsed:</span>
							<ElapsedTimeDisplay
								startTime={startTime}
								accumulatedElapsedMs={autoRunState.accumulatedElapsedMs}
								lastActiveTimestamp={autoRunState.lastActiveTimestamp}
								textColor={theme.colors.textMain}
							/>
						</div>
					</div>

					{/* Stop button - only show when callback provided and not already stopping */}
					{onStop && (
						<>
							<div className="w-px h-4 shrink-0" style={{ backgroundColor: theme.colors.border }} />
							<button
								onClick={() => !isStopping && onStop()}
								disabled={isStopping}
								className={`flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium transition-colors ${
									isStopping ? 'cursor-not-allowed' : 'hover:opacity-80'
								}`}
								style={{
									backgroundColor: isStopping ? theme.colors.warning : theme.colors.error,
									color: isStopping ? theme.colors.bgMain : STOP_BUTTON_TEXT_COLOR,
									pointerEvents: isStopping ? 'none' : 'auto',
								}}
								title={
									isStopping ? 'Stopping after current task...' : 'Stop auto-run after current task'
								}
							>
								{isStopping ? (
									<svg
										className="w-3 h-3 animate-spin"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										strokeWidth="2"
									>
										<circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
										<path d="M12 2a10 10 0 0 1 10 10" />
									</svg>
								) : (
									<svg className="w-3 h-3" viewBox="0 0 24 24" fill="currentColor">
										<rect x="6" y="6" width="12" height="12" rx="1" />
									</svg>
								)}
								{isStopping ? 'Stopping' : 'Stop'}
							</button>
						</>
					)}

					{/* Concurrent thinking items indicator */}
					{concurrentCount > 0 && (
						<>
							<div className="w-px h-4 shrink-0" style={{ backgroundColor: theme.colors.border }} />
							<div
								onMouseEnter={handleHoverEnter}
								onMouseLeave={handleHoverLeave}
								className="w-5 h-5 rounded-full flex items-center justify-center cursor-pointer hover:scale-110 transition-transform"
								style={{
									backgroundColor: theme.colors.warning + '40',
									border: `1px solid ${theme.colors.warning}60`,
								}}
								title={`+${concurrentCount} more running`}
							>
								<span className="text-2xs font-bold" style={{ color: theme.colors.warning }}>
									+{concurrentCount}
								</span>
							</div>
						</>
					)}

					{/* Expanded dropdown - anchored to the pill so its width matches the pill. */}
					{concurrentCount > 0 && isExpanded && (
						<div
							className="absolute inset-x-0 bottom-full pb-1 z-50"
							onMouseEnter={handleHoverEnter}
							onMouseLeave={handleHoverLeave}
						>
							<div
								className="rounded-lg shadow-xl overflow-hidden"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									border: `1px solid ${theme.colors.border}`,
								}}
							>
								<div
									className="px-3 py-1.5 text-2xs uppercase tracking-wide font-semibold"
									style={{
										color: theme.colors.textDim,
										backgroundColor: theme.colors.bgActivity,
									}}
								>
									Running Processes
								</div>
								{/* AutoRun entry - stop lives on the pill itself, so no per-row Stop here */}
								<AutoRunRow
									theme={theme}
									completedTasks={completedTasks}
									totalTasks={totalTasks}
									isStopping={isStopping}
								/>
								{/* Concurrent thinking items */}
								{thinkingItems?.map((item) => (
									<ThinkingItemRow
										key={`${item.session.id}-${item.tab?.id ?? 'legacy'}`}
										item={item}
										theme={theme}
										namedSessions={namedSessions}
										onSessionClick={onSessionClick}
									/>
								))}
								{backgroundAutoRuns && (
									<BackgroundAutoRunRows
										runs={backgroundAutoRuns}
										theme={theme}
										onSessionClick={onSessionClick}
									/>
								)}
							</div>
						</div>
					)}
				</div>
			</div>
		);
	}
);

AutoRunPill.displayName = 'AutoRunPill';

/**
 * ThinkingStatusPill Inner Component
 * Shows the primary thinking item with an expandable list when multiple tabs are thinking.
 * Each "thinking item" is a (session, tab) pair - one entry per busy tab across all agents.
 * Features: pulsing indicator, session name, bytes/tokens, elapsed time, Claude session UUID.
 *
 * When AutoRun is active for the active session, shows AutoRunPill with +N badge for concurrent items.
 */
function ThinkingStatusPillInner({
	thinkingItems,
	theme,
	onSessionClick: onLocalSessionClick,
	namedSessions,
	autoRunState,
	activeSessionId,
	activeTabId,
	onStopAutoRun,
	onInterrupt,
}: ThinkingStatusPillProps) {
	const [isExpanded, setIsExpanded] = useState(false);
	const phone = usePhoneLayout();
	const studio = useSettingsStore(selectStudioEnabled);
	// Studio's open Left Bar already shows who waits and who works. This line speaks
	// for it only while the bar is folded away.
	const barSpeaks = useStudioBarSpeaks();
	// Forwarded exactly as called: some rows name a tab, an Auto Run row does not.
	const onSessionClick = useCallback(
		(...args: [sessionId: string, tabId?: string]) => {
			setIsExpanded(false);
			onLocalSessionClick?.(...args);
		},
		[onLocalSessionClick]
	);
	const requests = usePermissionRequestStore((s) => s.queue);
	const requestOf = (item: ThinkingItem) =>
		requests.find((request) => {
			const { baseSessionId, tabId } = parseSessionId(request.sessionId);
			return baseSessionId === item.session.id && (!item.tab || tabId === item.tab.id);
		});
	// Opens the waiting thread with the keyboard on its request.
	const openWaitingTurn = (item: ThinkingItem) => {
		usePermissionRequestStore.setState({ focusRequestId: requestOf(item)?.requestId ?? null });
		onSessionClick(item.session.id, item.tab?.id);
	};
	const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// A run whose loop this window cannot reach (another Maestro window's) gets no Stop.
	const isReadOnlyRun = useIsMirroredBatchRun(activeSessionId);
	// Auto Runs on other agents. The viewed agent's run arrives as autoRunState.
	// Multi-window: drop runs on agents another window owns, the same scoping
	// buildThinkingItems applies to busy tabs.
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const allBackgroundAutoRuns = useBackgroundAutoRuns(activeSessionId);
	const backgroundAutoRuns = useMemo(
		() =>
			ownsSession
				? allBackgroundAutoRuns.filter((run) => ownsSession(run.sessionId))
				: allBackgroundAutoRuns,
		[allBackgroundAutoRuns, ownsSession]
	);

	const handleHoverEnter = () => {
		if (closeTimerRef.current) {
			clearTimeout(closeTimerRef.current);
			closeTimerRef.current = null;
		}
		setIsExpanded(true);
	};

	const handleHoverLeave = () => {
		if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
		closeTimerRef.current = setTimeout(() => {
			setIsExpanded(false);
			closeTimerRef.current = null;
		}, 150);
	};

	useEffect(() => {
		return () => {
			if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
		};
	}, []);

	// Does the tab the user is currently viewing have its own live request? AutoRun spawns its
	// agent in isolation and does NOT mark any tab as state='busy' (see
	// useAgentExecution.spawnAgentForSession), so a matching entry here is a real, separately
	// interruptible request (e.g. a force-send the user fired while AutoRun runs in the background).
	const focusedTabBusy = Boolean(
		activeTabId &&
		thinkingItems.some(
			(item) => item.session.id === activeSessionId && item.tab?.id === activeTabId
		)
	);

	// If AutoRun is active for the current session, show the AutoRun pill with concurrent
	// thinking items badge for parallel operations - UNLESS the focused tab has its own live
	// request. In that case the pill must describe the focused tab so its Stop button interrupts
	// what the user is looking at; AutoRun is demoted into the dropdown (with its own Stop) below.
	if (autoRunState?.isRunning && !focusedTabBusy) {
		return (
			<AutoRunPill
				theme={theme}
				autoRunState={autoRunState}
				sessionId={activeSessionId}
				// A run mirrored from another Maestro window has no local loop for
				// Stop to reach, so drop the button rather than draw a dead one. The
				// Right Panel card and the Auto Run tab keep a disabled Stop that
				// explains why; this pill is too tight for that copy.
				onStop={isReadOnlyRun ? undefined : onStopAutoRun}
				thinkingItems={thinkingItems}
				namedSessions={namedSessions}
				onSessionClick={onSessionClick}
				backgroundAutoRuns={backgroundAutoRuns}
			/>
		);
	}

	if (barSpeaks) return null;

	// thinkingItems is pre-filtered by caller (PERF optimization)
	if (thinkingItems.length === 0) {
		if (backgroundAutoRuns.length === 0) return null;
		// Nothing is thinking, but another agent is mid Auto Run: show that run,
		// named, with the rest in the dropdown. No Stop - it is not this agent's run.
		const [firstRun, ...otherRuns] = backgroundAutoRuns;
		return (
			<AutoRunPill
				theme={theme}
				autoRunState={firstRun.state}
				sessionId={firstRun.sessionId}
				agentName={firstRun.sessionName}
				namedSessions={namedSessions}
				onSessionClick={onSessionClick}
				backgroundAutoRuns={otherRuns}
			/>
		);
	}

	// AutoRun is running but demoted because the focused tab is busy - surface it in the dropdown.
	const demotedAutoRun = autoRunState?.isRunning ? autoRunState : null;

	// Primary item selection (each layer falls back to the next):
	//   1. The exact active tab in the active session - when forced-parallel runs two busy
	//      tabs in the same agent, this keeps the pill (name, elapsed time) describing the
	//      tab the user is viewing, which is also the tab Stop will interrupt.
	//   2. Any busy tab in the active session (active tab itself isn't busy).
	//   3. The first thinking item anywhere.
	const activeItem =
		(activeTabId &&
			thinkingItems.find(
				(item) => item.session.id === activeSessionId && item.tab?.id === activeTabId
			)) ||
		thinkingItems.find((item) => item.session.id === activeSessionId);
	const primaryItem = activeItem || thinkingItems[0];
	const desktopStudio = studio && !phone;
	// The dropdown lists every other running process. A demoted AutoRun counts as one entry, so the
	// +N badge and dropdown appear even when the focused tab is the only thinking item. Auto Runs
	// on other agents count too: they never mark a tab busy, so they are not thinking items.
	const otherAutoRuns = (demotedAutoRun ? 1 : 0) + backgroundAutoRuns.length;
	const extraCount = thinkingItems.length - 1 + otherAutoRuns;
	const hasMultiple = extraCount > 0;
	const mobileStudio = phone && studio;
	// Studio: this pill is about the OTHER threads. A turn that waits for the person leads and is
	// never counted as running; the open thread shows its own state.
	const elsewhere = studio
		? thinkingItems.filter(
				(item) =>
					item.session.id !== activeSessionId || (item.tab !== null && item.tab.id !== activeTabId)
			)
		: thinkingItems;
	const needsYou = studio
		? elsewhere.filter(
				(item) =>
					item.session.state === 'waiting_input' &&
					// The state is the whole agent's. Where the requests are here, they name the tab.
					(!requests.some((request) => getBaseSessionId(request.sessionId) === item.session.id) ||
						requestOf(item) !== undefined)
			)
		: [];
	const runningElsewhere = elsewhere.length - needsYou.length + otherAutoRuns;
	const listedItems = studio
		? [...needsYou, ...elsewhere.filter((item) => !needsYou.includes(item))]
		: thinkingItems;
	const showRunList = studio ? runningElsewhere > 0 || needsYou.length > 1 : hasMultiple;
	const turnsByAgent = studio && showRunList && isExpanded ? new Map<string, number>() : null;
	if (turnsByAgent) {
		for (const { session } of listedItems) {
			turnsByAgent.set(session.id, (turnsByAgent.get(session.id) ?? 0) + 1);
		}
	}

	const { session: primarySession, tab: primaryTab } = primaryItem;
	// Studio's Stop only ever ends the open thread's turn: on desktop from the composer,
	// on a phone from here, and not at all while that thread is idle.
	const stopPrimary =
		desktopStudio || !onInterrupt || (mobileStudio && !focusedTabBusy)
			? undefined
			: mobileStudio
				? () => void interruptTurnFromUI(primarySession.id, primaryTab?.id)
				: onInterrupt;

	// Get display components
	const maestroSessionName = primarySession.name;

	// Use tab's agentSessionId if available, fallback to session's (legacy)
	const runningProvider = resolveTurnProvider(primaryTab ?? undefined, primarySession);
	const runningTab = primaryTab
		? projectTabProvider(primarySession, primaryTab, runningProvider).tab
		: undefined;
	const agentSessionId = primaryTab
		? primaryTab.turnSessionId || runningTab?.agentSessionId
		: primarySession.agentSessionId;

	// Priority: 1. namedSessions lookup, 2. tab's name, 3. UUID octet
	const customName = agentSessionId ? namedSessions?.[agentSessionId] : undefined;
	const tabName = primaryTab?.name;

	// Display name for the tab slot (to the left of Stop button):
	// prefer namedSessions, then tab name, then UUID octet (NOT session name - that's already shown)
	const displayClaudeId =
		customName || tabName || (agentSessionId ? agentSessionId.substring(0, 8).toUpperCase() : null);
	// True only when the two name sources were empty and this fell through to the
	// raw session id. A name is prose and belongs in the interface font; a hex
	// octet is an identifier and reads better in the code face.
	const displayIsSessionId = !customName && !tabName && Boolean(agentSessionId);

	// For tooltip, show all available info
	const tooltipParts = [maestroSessionName];
	if (agentSessionId)
		tooltipParts.push(`${getAgentDisplayName(runningProvider)}: ${agentSessionId}`);
	if (tabName) tooltipParts.push(`Tab: ${tabName}`);
	if (customName) tooltipParts.push(`Named: ${customName}`);
	const fullTooltip = tooltipParts.join(' | ');

	return (
		// Thinking Pill - centered container with negative top margin to offset parent padding.
		// `status-pill-container` enables the container queries in index.css that drop
		// non-essential segments on narrow widths so the Stop button never bleeds off-screen.
		<div
			className="status-pill-container relative flex justify-center pb-2 -mt-2 min-w-0 px-2"
			data-studio-turn-controls={mobileStudio || undefined}
			data-studio-background-runs={desktopStudio || undefined}
			onBlur={
				desktopStudio
					? (event) => {
							if (!event.currentTarget.contains(event.relatedTarget)) setIsExpanded(false);
						}
					: undefined
			}
			data-current-turn={(mobileStudio && focusedTabBusy) || undefined}
			onKeyDown={
				studio
					? (event) => {
							if (event.key === 'Escape' && isExpanded) {
								event.preventDefault();
								event.stopPropagation();
								setIsExpanded(false);
								event.currentTarget
									.querySelector<HTMLButtonElement>('[data-studio-other-runs]')
									?.focus();
							}
							if (!desktopStudio || event.altKey || event.ctrlKey || event.metaKey) return;
							if (event.key === 'Enter' || event.key === ' ') {
								event.stopPropagation();
								return;
							}
							if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
							event.preventDefault();
							event.stopPropagation();
							const root = event.currentTarget;
							const step = event.key === 'ArrowDown' ? 1 : -1;
							if (!isExpanded) setIsExpanded(true);
							requestAnimationFrame(() => {
								const buttons = Array.from(
									root.querySelectorAll<HTMLButtonElement>(
										'[data-running-list] button:not(:disabled)'
									)
								);
								if (!buttons.length) return;
								const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
								const next =
									current < 0
										? step > 0
											? 0
											: buttons.length - 1
										: (current + step + buttons.length) % buttons.length;
								buttons[next].focus();
							});
						}
					: undefined
			}
		>
			{/* Thinking Pill - shrinks to fit content; `relative` anchors the expanded dropdown to the pill's full width.
			    `max-w-full min-w-0` bounds the pill to the available width so the session name and an
			    over-long tab name truncate instead of wrapping the whole pill to a second line. */}
			<div
				className="relative flex items-center gap-2 px-4 py-1.5 rounded-full max-w-full min-w-0"
				style={{
					backgroundColor: theme.colors.warning + '20',
					border: `1px solid ${theme.colors.border}`,
				}}
			>
				{!studio && (
					<>
						{/* Thinking Pill - yellow live dot (static halo, see activeStatusHalo) */}
						<div
							className="w-2.5 h-2.5 rounded-full shrink-0"
							style={{
								backgroundColor: theme.colors.warning,
								boxShadow: activeStatusHalo(theme.colors.warning),
							}}
						/>

						{/* Maestro session name - always visible, truncates on narrow widths. Clickable:
				    it jumps to the thinking tab, same as the tab-name segment. The tab-name
				    segment is the first thing container queries drop on narrow widths, so the
				    name has to carry the jump too or the pill loses its only affordance. */}
						<button
							onClick={() => onSessionClick?.(primarySession.id, primaryTab?.id)}
							className="text-xs font-medium truncate min-w-0 hover:underline cursor-pointer"
							style={{ color: theme.colors.textMain }}
							title={`Jump to this tab · ${fullTooltip}`}
						>
							{primaryTab?.translatingFrom
								? `Translating context from ${getAgentDisplayName(primaryTab.translatingFrom)}`
								: maestroSessionName}
						</button>

						{/* Token info / Thinking placeholder - carries its own divider so hiding the
				    segment on narrow widths (pill-seg-tokens) takes the divider with it */}
						<PrimaryCycleTokens
							sessionId={primarySession.id}
							fallbackTokens={primarySession.currentCycleTokens}
							connecting={!!primaryTab?.translatingFrom}
							theme={theme}
						/>

						{/* Elapsed time - prefer tab's time for accurate parallel tracking.
				    The "Elapsed:" label word drops on very narrow widths (pill-label). */}
						{(primaryTab?.thinkingStartTime || primarySession.thinkingStartTime) && (
							<div
								className="flex items-center gap-2 shrink-0 text-xs"
								style={{ color: theme.colors.textDim }}
							>
								<div className="w-px h-4" style={{ backgroundColor: theme.colors.border }} />
								<div className="flex items-center gap-1">
									<span className="pill-label">Elapsed:</span>
									<ElapsedTimeDisplay
										startTime={primaryTab?.thinkingStartTime || primarySession.thinkingStartTime!}
										textColor={theme.colors.textMain}
									/>
								</div>
							</div>
						)}

						{/* Thinking Pill - Claude session ID / tab name.
				    First segment to drop on narrow widths (pill-seg-claude-id); still in the tooltip. */}
						{displayClaudeId && (
							<div className="pill-seg-claude-id flex items-center gap-2 min-w-0">
								<div
									className="w-px h-4 shrink-0"
									style={{ backgroundColor: theme.colors.border }}
								/>
								<button
									onClick={() => onSessionClick?.(primarySession.id, primaryTab?.id)}
									className={`text-xs hover:underline cursor-pointer truncate min-w-0${
										displayIsSessionId ? ' font-mono' : ''
									}`}
									style={{ color: theme.colors.accent }}
									title={
										agentSessionId
											? `Jump to this tab · Claude Session: ${agentSessionId}`
											: 'Jump to this tab'
									}
								>
									{displayClaudeId}
								</button>
							</div>
						)}
					</>
				)}

				{/* Additional thinking items indicator */}
				{needsYou.length > 0 && (
					<button
						type="button"
						data-studio-needs-you
						title={needsYou.length === 1 ? `Open ${needsYou[0].session.name}` : undefined}
						aria-expanded={needsYou.length > 1 ? isExpanded : undefined}
						onClick={() => {
							if (needsYou.length > 1) setIsExpanded((open) => !open);
							else openWaitingTurn(needsYou[0]);
						}}
					>
						<span
							data-studio-waiting-dot
							style={{ backgroundColor: theme.colors.warning }}
							aria-hidden="true"
						/>
						<span className="truncate">
							{needsYou.length > 1
								? `${needsYou.length} threads need you`
								: `${needsYou[0].session.name} needs you`}
						</span>
					</button>
				)}
				{showRunList &&
					(studio && runningElsewhere === 0 ? null : studio ? (
						<button
							type="button"
							data-studio-other-runs
							title={desktopStudio ? 'Switch to a turn running in another tab or agent' : undefined}
							aria-expanded={isExpanded}
							onClick={() => setIsExpanded((open) => !open)}
						>
							<span data-running-count>{runningElsewhere}</span>
							{phone ? 'running' : 'running elsewhere'}
							<ChevronUp size={14} aria-hidden="true" className={isExpanded ? 'rotate-180' : ''} />
						</button>
					) : (
						<div
							onMouseEnter={handleHoverEnter}
							onMouseLeave={handleHoverLeave}
							className="w-5 h-5 rounded-full flex items-center justify-center cursor-pointer hover:scale-110 transition-transform"
							style={{
								backgroundColor: theme.colors.warning + '40',
								border: `1px solid ${theme.colors.warning}60`,
							}}
							title={`+${extraCount} more running`}
						>
							<span className="text-2xs font-bold" style={{ color: theme.colors.warning }}>
								+{extraCount}
							</span>
						</div>
					))}

				{/* Stop/Interrupt button */}
				{stopPrimary && !primaryTab?.translatingFrom && (
					<>
						<div className="w-px h-4 shrink-0" style={{ backgroundColor: theme.colors.border }} />
						<StopTurnButton
							theme={theme}
							onClick={stopPrimary}
							label={mobileStudio && focusedTabBusy ? 'Stop this turn' : undefined}
						/>
					</>
				)}

				{/* Expanded dropdown - anchored to the pill so its width matches the pill. */}
				{showRunList && isExpanded && (
					<div
						data-running-list
						className="absolute inset-x-0 bottom-full pb-1 z-50"
						onMouseEnter={studio ? undefined : handleHoverEnter}
						onMouseLeave={studio ? undefined : handleHoverLeave}
					>
						<div
							className="rounded-lg shadow-xl overflow-hidden"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								border: `1px solid ${theme.colors.border}`,
							}}
						>
							<div
								className="px-3 py-1.5 text-2xs uppercase tracking-wide font-semibold"
								style={{
									color: theme.colors.textDim,
									backgroundColor: theme.colors.bgActivity,
								}}
							>
								{studio
									? 'Switch to a turn'
									: demotedAutoRun || backgroundAutoRuns.length > 0
										? 'Running Processes'
										: 'All Thinking Sessions'}
							</div>
							{demotedAutoRun && (
								<AutoRunRow
									theme={theme}
									completedTasks={autoRunTaskCounts(demotedAutoRun).completed}
									totalTasks={autoRunTaskCounts(demotedAutoRun).total}
									isStopping={demotedAutoRun.isStopping}
									onStop={isReadOnlyRun ? undefined : onStopAutoRun}
								/>
							)}
							{listedItems.map((item) => (
								<ThinkingItemRow
									key={`${item.session.id}-${item.tab?.id ?? 'legacy'}`}
									item={item}
									theme={theme}
									namedSessions={namedSessions}
									showSpinner={studio && !needsYou.includes(item)}
									waiting={needsYou.includes(item)}
									hideUnnamedTab={
										studio &&
										!item.tab?.name &&
										!namedSessions?.[
											item.tab?.agentSessionId || item.session.agentSessionId || ''
										] &&
										turnsByAgent?.get(item.session.id) === 1
									}
									onSessionClick={
										needsYou.includes(item) ? () => openWaitingTurn(item) : onSessionClick
									}
								/>
							))}
							<BackgroundAutoRunRows
								runs={backgroundAutoRuns}
								theme={theme}
								onSessionClick={onSessionClick}
							/>
						</div>
					</div>
				)}
			</div>
			{/* End Thinking Pill */}
		</div>
	);
}

// Memoized export
// PERF: thinkingItems is pre-filtered by caller, so comparator is O(n) on thinking items only,
// not O(n) on ALL sessions. This avoids the expensive filter on every keystroke.
export const ThinkingStatusPill = memo(ThinkingStatusPillInner, (prevProps, nextProps) => {
	// Check autoRunState changes first (highest priority)
	const prevAutoRun = prevProps.autoRunState;
	const nextAutoRun = nextProps.autoRunState;

	if (prevAutoRun?.isRunning !== nextAutoRun?.isRunning) return false;
	if (nextAutoRun?.isRunning) {
		// When AutoRun is active, check its properties
		if (
			prevAutoRun?.completedTasks !== nextAutoRun?.completedTasks ||
			prevAutoRun?.totalTasks !== nextAutoRun?.totalTasks ||
			prevAutoRun?.completedTasksAcrossAllDocs !== nextAutoRun?.completedTasksAcrossAllDocs ||
			prevAutoRun?.totalTasksAcrossAllDocs !== nextAutoRun?.totalTasksAcrossAllDocs ||
			prevAutoRun?.isStopping !== nextAutoRun?.isStopping ||
			prevAutoRun?.startTime !== nextAutoRun?.startTime ||
			prevAutoRun?.accumulatedElapsedMs !== nextAutoRun?.accumulatedElapsedMs ||
			prevAutoRun?.lastActiveTimestamp !== nextAutoRun?.lastActiveTimestamp ||
			// Decides whether the Stop button is rendered at all
			prevAutoRun?.mirrored !== nextAutoRun?.mirrored ||
			// Goal-Driven progress fields drive the goal readout on the pill
			prevAutoRun?.goalMode !== nextAutoRun?.goalMode ||
			prevAutoRun?.goalProgress !== nextAutoRun?.goalProgress ||
			prevAutoRun?.goalIteration !== nextAutoRun?.goalIteration ||
			prevAutoRun?.goalLoops !== nextAutoRun?.goalLoops ||
			prevAutoRun?.goalRationale !== nextAutoRun?.goalRationale
		) {
			return false;
		}
		// Also check concurrent thinking items (shown as +N badge on AutoRun pill).
		// AutoRun doesn't mark its tab as busy, so every thinkingItem is a concurrent item.
		// activeTabId / currentCycleTokens matter too: when the focused tab has its own live
		// request, AutoRun is demoted and the pill renders that tab's primary item live.
		if (prevProps.activeSessionId !== nextProps.activeSessionId) return false;
		if (prevProps.activeTabId !== nextProps.activeTabId) return false;
		const prevConcurrent = prevProps.thinkingItems;
		const nextConcurrent = nextProps.thinkingItems;
		if (prevConcurrent.length !== nextConcurrent.length) return false;
		for (let i = 0; i < prevConcurrent.length; i++) {
			const prev = prevConcurrent[i];
			const next = nextConcurrent[i];
			if (
				prev.session.id !== next.session.id ||
				prev.session.name !== next.session.name ||
				prev.session.currentCycleTokens !== next.session.currentCycleTokens ||
				resolveTurnProvider(prev.tab ?? undefined, prev.session) !==
					resolveTurnProvider(next.tab ?? undefined, next.session) ||
				prev.tab?.turnSessionId !== next.tab?.turnSessionId ||
				prev.tab?.providerSessions !== next.tab?.providerSessions ||
				prev.tab?.tabProvider !== next.tab?.tabProvider ||
				prev.tab?.id !== next.tab?.id ||
				prev.tab?.name !== next.tab?.name ||
				prev.tab?.translatingFrom !== next.tab?.translatingFrom ||
				prev.tab?.thinkingStartTime !== next.tab?.thinkingStartTime
			) {
				return false;
			}
		}
		return prevProps.theme === nextProps.theme;
	}

	// Check if active session/tab changed - both affect which item shows as primary.
	// activeTabId matters when two busy tabs share the active session (forced parallel):
	// the busy-tab set is identical, so only the active-tab change should re-render the pill.
	if (prevProps.activeSessionId !== nextProps.activeSessionId) return false;
	if (prevProps.activeTabId !== nextProps.activeTabId) return false;

	// thinkingItems is pre-filtered by caller - just compare directly
	const prevItems = prevProps.thinkingItems;
	const nextItems = nextProps.thinkingItems;

	if (prevItems.length !== nextItems.length) return false;

	// Compare each thinking item's relevant properties
	for (let i = 0; i < prevItems.length; i++) {
		const prev = prevItems[i];
		const next = nextItems[i];
		// Compare session-level properties
		if (
			prev.session.id !== next.session.id ||
			prev.session.name !== next.session.name ||
			prev.session.agentSessionId !== next.session.agentSessionId ||
			prev.session.state !== next.session.state ||
			prev.session.thinkingStartTime !== next.session.thinkingStartTime ||
			prev.session.currentCycleTokens !== next.session.currentCycleTokens
		) {
			return false;
		}
		// Compare tab-level properties
		if (
			resolveTurnProvider(prev.tab ?? undefined, prev.session) !==
				resolveTurnProvider(next.tab ?? undefined, next.session) ||
			prev.tab?.turnSessionId !== next.tab?.turnSessionId ||
			prev.tab?.providerSessions !== next.tab?.providerSessions ||
			prev.tab?.tabProvider !== next.tab?.tabProvider ||
			prev.tab?.id !== next.tab?.id ||
			prev.tab?.name !== next.tab?.name ||
			prev.tab?.agentSessionId !== next.tab?.agentSessionId ||
			prev.tab?.translatingFrom !== next.tab?.translatingFrom ||
			prev.tab?.thinkingStartTime !== next.tab?.thinkingStartTime
		) {
			return false;
		}
	}

	// Check if namedSessions changed for any thinking item
	if (prevProps.namedSessions !== nextProps.namedSessions) {
		for (const item of nextItems) {
			const claudeId = item.tab?.agentSessionId || item.session.agentSessionId;
			if (claudeId) {
				const prevName = prevProps.namedSessions?.[claudeId];
				const nextName = nextProps.namedSessions?.[claudeId];
				if (prevName !== nextName) return false;
			}
		}
	}

	// Note: We intentionally don't compare onInterrupt/onStopAutoRun callbacks
	// because they may change reference on parent re-renders but are semantically
	// the same. The component will use the latest callback from props anyway.

	return prevProps.theme === nextProps.theme;
});

ThinkingStatusPill.displayName = 'ThinkingStatusPill';
