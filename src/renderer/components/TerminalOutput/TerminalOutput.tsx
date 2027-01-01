import React, {
	useRef,
	useMemo,
	useEffect,
	useLayoutEffect,
	forwardRef,
	useCallback,
	useState,
	memo,
} from 'react';
import { createPortal } from 'react-dom';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { AITab, LogEntry } from '../../types';
import type { TerminalOutputProps } from './types';
import { useSessionStore } from '../../stores/sessionStore';
import { useAnsiConverter } from '../../hooks/ui/useAnsiConverter';
import { getActiveTab, isAwaitingComeHome } from '../../utils/tabHelpers';
import { useComeHomeWaitText } from '../../stores/federationAutoStore';
import { useTranscriptBackfill } from '../../hooks/agent/useTranscriptBackfill';
import { useDebouncedValue } from '../../hooks/utils/useThrottle';
import { useProgressiveRenderWindow } from '../../hooks/utils/useProgressiveRenderWindow';
import { jumpToMessageEdge, isTextInputTarget } from '../../utils/messageScrollNavigation';
import { QueuedItemsList } from '../QueuedItemsList';
import { SaveMarkdownModal } from '../SaveMarkdownModal';
import { Spinner } from '../ui/Spinner';
import { isImeComposing } from '../../utils/ime';
import {
	TerminalSelectionContextMenu,
	type TerminalSelectionContextMenuState,
} from '../TerminalSelectionContextMenu';
import { resolveImageFromEvent } from '../ImageContextMenuHost';
import { isEditingTextTarget } from '../../utils/editableTarget';
import { appendQuoteToDraft } from '../../utils/quoteSelection';
import { useComposerInputStore } from '../../stores/composerInputStore';
import { generateTerminalProseStyles } from '../../utils/markdownConfig';
import { outputSearchHighlightCss } from '../../hooks/ui/useOutputSearchMatching';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useMessageGistStore } from '../../stores/messageGistStore';
import { getClaudeTokenMode } from '../../../shared/claudeTokenMode';
import {
	collapseAiResponseLogs,
	createCollapseAiLogsCache,
	isHiddenProgressEntry,
	type CollapseAiLogsCache,
} from './utils/collapseAiResponseLogs';
import {
	computeTurnDurations,
	createTurnDurationsCache,
	type TurnDurationsCache,
} from './utils/turnDurations';
import { refusalSideStepRows } from './utils/refusalSideStepRows';
import {
	groupSubagentToolLogs,
	createSubagentToolLogsCache,
	type SubagentToolLogsCache,
} from './utils/groupSubagentToolLogs';
import { buildRenderedIdMap } from './utils/renderedLogIds';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isWebKitEngine } from '../../utils/platformUtils';
import { useDeferredRestoreRows } from './hooks/useDeferredRestoreRows';
import {
	deleteCachedTabTail,
	readCachedTabTail,
	readCachedTabTailSync,
} from '../../services/webTranscriptCache';

const DEFAULT_FILTER_MODE = { mode: 'include' as const, regex: false };
const EMPTY_LOGS: LogEntry[] = [];
const EMPTY_DURATIONS_MAP = new Map<string, number>();
const EMPTY_CHILDREN_BY_PARENT = new Map<string, LogEntry[]>();
const EMPTY_SHORTCUT_KEYS: string[] = [];
/** Tail window kept mounted after being idle at bottom for >= 2s. */
const RECOLLAPSE_TAIL_LOG_COUNT = 50;
const RECOLLAPSE_IDLE_MS = 2000;

/**
 * Maximum number of conversation transcripts retained in the module-level
 * derivation LRU cache. Keeps memory strictly bounded while making agent and
 * AI tab switches instant across remounts of `TerminalOutput`.
 */
export const TRANSCRIPT_DERIVATION_LRU_MAX = 20;
export const MAX_SINGLE_CACHE_ENTRY_BYTES = 512 * 1024;
export const MAX_TOTAL_CACHE_BYTES = 4 * 1024 * 1024;

const LOG_ENTRY_BASE_OVERHEAD_BYTES = 128;

export interface TranscriptDerivationResult {
	collapsedAll: LogEntry[];
	responseDurationByLogId: Map<string, number>;
	collapsedLogs: LogEntry[];
	filteredLogs: LogEntry[];
	childrenByParentId: Map<string, LogEntry[]>;
}

interface TranscriptEntrySnapshot {
	ref: LogEntry;
	id: string;
	textLen: number;
	timestamp: number;
	toolStatus: string;
	delivered: boolean | undefined;
}

interface TranscriptDerivationLruEntry {
	lruKey: string;
	logsRef: LogEntry[];
	entrySnapshots: TranscriptEntrySnapshot[];
	toolsVisible: boolean;
	estimatedBytes: number;
	result: TranscriptDerivationResult;
	collapseCache: CollapseAiLogsCache;
	durationsCache: TurnDurationsCache;
	subagentCache: SubagentToolLogsCache;
}

export interface ActiveTranscriptDerivationCacheRef {
	current: TranscriptDerivationLruEntry | null;
}

const EMPTY_TRANSCRIPT_DERIVATION: TranscriptDerivationResult = {
	collapsedAll: EMPTY_LOGS,
	responseDurationByLogId: EMPTY_DURATIONS_MAP,
	collapsedLogs: EMPTY_LOGS,
	filteredLogs: EMPTY_LOGS,
	childrenByParentId: EMPTY_CHILDREN_BY_PARENT,
};

const transcriptDerivationLru = new Map<string, TranscriptDerivationLruEntry>();
let totalCacheBytes = 0;
let transcriptDerivationHits = 0;
let transcriptDerivationMisses = 0;

const MAX_ESTIMATE_VISITED_NODES = 4096;

function estimateUnknownBytes(root: unknown, budgetRemaining: number): number {
	if (root == null) return 0;
	if (typeof root === 'string') return root.length * 2;
	if (typeof root === 'number' || typeof root === 'boolean') return 8;
	if (typeof root !== 'object') return 32;

	let total = 0;
	let visitedNodes = 0;
	const seen = new Set<object>();
	const stack: unknown[] = [root];

	while (stack.length > 0) {
		const current = stack.pop();
		if (current == null) continue;
		if (typeof current === 'string') {
			total += current.length * 2;
		} else if (typeof current === 'number' || typeof current === 'boolean') {
			total += 8;
		} else if (typeof current === 'object') {
			if (seen.has(current)) continue;
			seen.add(current);
			visitedNodes++;
			if (visitedNodes > MAX_ESTIMATE_VISITED_NODES) {
				// Fail closed when a deeply nested/wide payload exceeds the walk budget
				// so oversized metadata never slips into the cross-tab module LRU.
				return MAX_SINGLE_CACHE_ENTRY_BYTES + 1;
			}
			if (Array.isArray(current)) {
				// Charge backing-store pointer slots up front so large arrays of nulls/primitives
				// cannot slip past the cross-tab cache byte cap before enqueueing elements.
				total += 32 + current.length * 8;
				if (total > budgetRemaining) {
					return total;
				}
				for (let i = 0; i < current.length; i++) {
					stack.push(current[i]);
				}
			} else {
				total += 64;
				for (const key in current as Record<string, unknown>) {
					if (Object.prototype.hasOwnProperty.call(current, key)) {
						total += 16 + key.length * 2;
						if (total > budgetRemaining) {
							return total;
						}
						stack.push((current as Record<string, unknown>)[key]);
					}
				}
			}
		} else {
			total += 32;
		}
		if (total > budgetRemaining) {
			return total;
		}
	}

	return total;
}

function estimateTranscriptBytes(logs: LogEntry[]): number {
	let bytes = 0;
	for (let i = 0; i < logs.length; i++) {
		const entry = logs[i];
		bytes += LOG_ENTRY_BASE_OVERHEAD_BYTES + entry.text.length * 2;
		if (entry.images) {
			for (let j = 0; j < entry.images.length; j++) {
				const img = entry.images[j];
				bytes += (typeof img === 'string' ? img.length * 2 : 0) + 16;
			}
		}
		if (entry.metadata) {
			bytes += 64;
			const toolState = entry.metadata.toolState;
			if (toolState) {
				bytes += 64;
				if (toolState.input !== undefined) {
					bytes += estimateUnknownBytes(toolState.input, MAX_SINGLE_CACHE_ENTRY_BYTES - bytes);
				}
				if (bytes <= MAX_SINGLE_CACHE_ENTRY_BYTES && toolState.output !== undefined) {
					bytes += estimateUnknownBytes(toolState.output, MAX_SINGLE_CACHE_ENTRY_BYTES - bytes);
				}
			}
		}
		if (bytes > MAX_SINGLE_CACHE_ENTRY_BYTES) {
			return bytes;
		}
	}
	return bytes;
}

function deleteLruEntry(key: string): void {
	const existing = transcriptDerivationLru.get(key);
	if (existing !== undefined) {
		totalCacheBytes = Math.max(0, totalCacheBytes - existing.estimatedBytes);
		transcriptDerivationLru.delete(key);
	}
}

function snapshotTranscriptEntries(logs: LogEntry[]): TranscriptEntrySnapshot[] {
	const snapshots = new Array<TranscriptEntrySnapshot>(logs.length);
	for (let i = 0; i < logs.length; i++) {
		const entry = logs[i];
		snapshots[i] = {
			ref: entry,
			id: entry.id,
			textLen: entry.text.length,
			timestamp: entry.timestamp,
			toolStatus: entry.metadata?.toolState?.status ?? '',
			delivered: entry.delivered,
		};
	}
	return snapshots;
}

function entriesMatchSnapshots(logs: LogEntry[], snapshots: TranscriptEntrySnapshot[]): boolean {
	if (logs.length !== snapshots.length) return false;
	for (let i = 0; i < logs.length; i++) {
		const entry = logs[i];
		const snap = snapshots[i];
		if (
			entry !== snap.ref ||
			entry.id !== snap.id ||
			entry.text.length !== snap.textLen ||
			entry.timestamp !== snap.timestamp ||
			(entry.metadata?.toolState?.status ?? '') !== snap.toolStatus ||
			entry.delivered !== snap.delivered
		) {
			return false;
		}
	}
	return true;
}

function touchLruEntry(key: string, entry: TranscriptDerivationLruEntry): void {
	deleteLruEntry(key);
	if (entry.estimatedBytes > MAX_SINGLE_CACHE_ENTRY_BYTES) {
		return;
	}
	transcriptDerivationLru.set(key, entry);
	totalCacheBytes += entry.estimatedBytes;
	while (
		transcriptDerivationLru.size > TRANSCRIPT_DERIVATION_LRU_MAX ||
		totalCacheBytes > MAX_TOTAL_CACHE_BYTES
	) {
		const oldestKey = transcriptDerivationLru.keys().next().value;
		if (oldestKey === undefined) break;
		deleteLruEntry(oldestKey);
	}
}

/**
 * Resolve derived transcript structures (`collapseAiResponseLogs`,
 * `computeTurnDurations`, tool filtering, `groupSubagentToolLogs`) through a
 * bounded module-level LRU keyed by `${sessionId}:${tabId}`.
 *
 * Strictly validated against array length, head/tail entry references and IDs,
 * tail text length/timestamp/tool status, element reference equality on cloned
 * arrays, and `toolsVisible` so edits, deletes, tool toggles, and streaming
 * updates never return stale results.
 */
export function resolveTranscriptDerivation(
	lruKey: string,
	effectiveLogs: LogEntry[],
	toolsVisible: boolean,
	activeCacheRef?: ActiveTranscriptDerivationCacheRef
): TranscriptDerivationResult {
	const len = effectiveLogs.length;
	if (len === 0) {
		deleteLruEntry(lruKey);
		if (activeCacheRef) {
			activeCacheRef.current = null;
		}
		return EMPTY_TRANSCRIPT_DERIVATION;
	}

	const lruExisting = transcriptDerivationLru.get(lruKey);
	const activeExisting =
		activeCacheRef?.current?.lruKey === lruKey ? activeCacheRef.current : undefined;
	const existing = lruExisting ?? activeExisting;
	const logsUnchanged =
		existing !== undefined && entriesMatchSnapshots(effectiveLogs, existing.entrySnapshots);

	if (logsUnchanged && existing.toolsVisible === toolsVisible) {
		transcriptDerivationHits++;
		existing.logsRef = effectiveLogs;
		if (activeCacheRef) {
			activeCacheRef.current = existing;
		}
		if (existing.estimatedBytes <= MAX_SINGLE_CACHE_ENTRY_BYTES) {
			touchLruEntry(lruKey, existing);
		}
		return existing.result;
	}

	transcriptDerivationMisses++;

	const collapseCache = existing?.collapseCache ?? createCollapseAiLogsCache();
	const durationsCache = existing?.durationsCache ?? createTurnDurationsCache();
	const subagentCache = existing?.subagentCache ?? createSubagentToolLogsCache();

	// If logs are unchanged and only `toolsVisible` flipped, reuse collapsedAll
	// and responseDurationByLogId without re-running collapse/duration passes.
	let collapsedAll: LogEntry[];
	let responseDurationByLogId: Map<string, number>;
	if (logsUnchanged) {
		collapsedAll = existing.result.collapsedAll;
		responseDurationByLogId = existing.result.responseDurationByLogId;
	} else {
		// Defensive guard against in-place mutation of the same array reference:
		// clear incremental caches and pass a fresh array copy so WeakMap caches
		// keyed by array reference cannot return stale results.
		const mutatedInPlace = existing !== undefined && effectiveLogs === existing.logsRef;
		const inputLogs = mutatedInPlace ? effectiveLogs.slice() : effectiveLogs;
		if (mutatedInPlace) {
			collapseCache.last = null;
			durationsCache.last = null;
			subagentCache.last = null;
		}
		collapsedAll = collapseAiResponseLogs(inputLogs, collapseCache);
		responseDurationByLogId = computeTurnDurations(inputLogs, durationsCache);
	}

	const collapsedLogs = toolsVisible
		? collapsedAll
		: collapsedAll.filter((l) => l.source !== 'tool');
	const { logs: filteredLogs, childrenByParentId } = groupSubagentToolLogs(
		collapsedLogs,
		subagentCache
	);

	const result: TranscriptDerivationResult = {
		collapsedAll,
		responseDurationByLogId,
		collapsedLogs,
		filteredLogs,
		childrenByParentId,
	};

	const estimatedBytes = logsUnchanged
		? existing.estimatedBytes
		: estimateTranscriptBytes(effectiveLogs);
	const entry: TranscriptDerivationLruEntry = {
		lruKey,
		logsRef: effectiveLogs,
		entrySnapshots: logsUnchanged
			? existing.entrySnapshots
			: snapshotTranscriptEntries(effectiveLogs),
		toolsVisible,
		estimatedBytes,
		result,
		collapseCache,
		durationsCache,
		subagentCache,
	};
	if (activeCacheRef) {
		// Keep the mounted conversation's incremental streaming caches alive
		// regardless of byte size; only cross-tab retention in the module LRU is
		// subject to the byte budget.
		activeCacheRef.current = entry;
	}
	if (estimatedBytes > MAX_SINGLE_CACHE_ENTRY_BYTES) {
		deleteLruEntry(lruKey);
		return result;
	}

	touchLruEntry(lruKey, entry);
	return result;
}

/** Test-only helper to clear the module-level transcript derivation LRU cache. */
export function __resetTranscriptDerivationCacheForTests(): void {
	transcriptDerivationLru.clear();
	totalCacheBytes = 0;
	transcriptDerivationHits = 0;
	transcriptDerivationMisses = 0;
}

/** Test-only helper to inspect transcript derivation LRU cache stats. */
export function __getTranscriptDerivationCacheStatsForTests(): {
	entries: number;
	hits: number;
	misses: number;
} {
	return {
		entries: transcriptDerivationLru.size,
		hits: transcriptDerivationHits,
		misses: transcriptDerivationMisses,
	};
}

/**
 * Equality comparator for TerminalOutput's narrow subscription to the live
 * active AITab in `useSessionStore`. Re-renders TerminalOutput when logs,
 * pins, busy state, thinkingStartTime, agentError, or agentSessionId change, while
 * ignoring scrollTop/isAtBottom commits and unrelated tab metadata churn.
 */
function terminalOutputTabEquality(a: AITab | undefined, b: AITab | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.id === b.id &&
		a.logs === b.logs &&
		a.pinnedMessages === b.pinnedMessages &&
		a.state === b.state &&
		a.thinkingStartTime === b.thinkingStartTime &&
		a.agentError === b.agentError &&
		a.agentSessionId === b.agentSessionId
	);
}

const INITIAL_VISIBLE_LOG_COUNT = 10;
import { useUIStore } from '../../stores/uiStore';
import { jumpToElement } from '../../utils/jumpHighlight';
import {
	isSelfContainedCard,
	isSharedConversation,
	steerJoinsRunningTurn,
} from '../../utils/logEntries';
import { providerOverridesFor } from '../../utils/providerTabSessions';
import { DeferredLogRow, LogItem } from './components/LogItem';
import { OutputSearchBar } from './components/OutputSearchBar';
import { ScrollToBottomButton } from '../ui/ScrollToBottomButton';
import { WorkingStatePanel } from './components/WorkingStatePanel';
import { extractActiveTurnWorkingState, isFocusToolLog } from './utils/workingState';
import { MessagePinsPanel } from './components/MessagePinsPanel';
import { TranscriptLoadNotice } from './components/TranscriptLoadNotice';
import { ensureTabTranscript, useTranscriptLoadFailure } from '../../services/parkedTranscripts';
import { isTranscriptParked } from '../../../shared/parkedTranscript';
import { toggleMessagePin } from '../../services/messagePins';
import { resolvePinnedRows } from '../../../shared/messagePins';
import { StudioEmptyState } from './components/StudioEmptyState';
import { isConversationSession } from '../../utils/studioThreads';
import { StudioTurnActivityFold } from './components/StudioTurnActivityFold';
import { StudioWorkingLine } from './components/StudioWorkingLine';
import { StudioQueueJump } from './components/StudioQueueJump';
import { stopTurnAndSendQueued } from '../../services/sendQueuedNow';
import { resumeQueue } from '../../services/queueHold';
import { useThreadRequestId } from '../PermissionPrompt/StudioRequest';
import { StudioChangesCard } from './components/StudioChangesCard';
import { useLogItemUiState } from './hooks/useLogItemUiState';
import { useTerminalOutputSearch } from './hooks/useTerminalOutputSearch';
import { SearchScrollMarkers } from '../ui/SearchScrollMarkers';
import { useTerminalOutputScroll } from './hooks/useTerminalOutputScroll';
import {
	captureTranscriptScrollAnchor,
	type TranscriptScrollAnchor,
} from './utils/transcriptScrollAnchor';
import {
	clearSavedScrollWindow,
	hasSavedScrollWindow,
	readSavedScrollWindow,
	recordSavedScrollWindow,
} from './utils/savedScrollWindow';
import { requestWebBridgeReconcile } from '../../services/webBridgeReconcile';
import { pathPickerRemoteId } from '../../services/pathPicker';
import { externalSyncTabKey, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { useThisComputerName } from '../../services/thisComputer';
import { ASK_USER_QUESTION_TOOL } from '../../../shared/askUserQuestion';
import { isArchivedConversation } from '../../utils/studioThreads';
import { studioWaitingLabel } from '../../utils/studioWaiting';

/**
 * Frames a cross-tab search jump keeps re-asserting its scroll position.
 * Rows carry `content-visibility: auto`, so ones that have never been near the
 * viewport are laid out at their `contain-intrinsic-size` estimate; the target
 * shifts as real heights replace those estimates on the way there.
 */
const JUMP_STABILIZE_FRAMES = 10;

/** How long the jump keeps auto-scroll suppressed after landing (~2x the stabilize window). */
const JUMP_SETTLE_MS = 400;

// PERFORMANCE: Wrap in React.memo to prevent re-renders when parent re-renders
// but TerminalOutput's props haven't changed. This is critical because TerminalOutput
// can render many log entries and is expensive to re-render.
export const TerminalOutput = memo(
	forwardRef<HTMLDivElement, TerminalOutputProps>((props, ref) => {
		const {
			session,
			readOnly = false,
			theme,
			fontFamily,
			activeFocus: _activeFocus,
			outputSearchOpen,
			outputSearchQuery,
			outputSearchRegex,
			setOutputSearchOpen,
			setOutputSearchQuery,
			setOutputSearchRegex,
			setActiveFocus,
			setLightboxImage,
			inputRef,
			logsEndRef,
			maxOutputLines,
			onDeleteLog,
			onRemoveQueuedItem,
			onTogglePauseQueuedItem,
			onMergeQueuedItem,
			onEditQueuedItem,
			onReorderQueuedItem,
			onForceSendQueuedItem,
			forcedParallelEnabled,
			getForceSendContext,
			getSteerContext,
			onSteerQueuedItem,
			forceSendShortcutEnabled = true,
			onInterrupt: _onInterrupt,
			onScrollPositionChange,
			onAtBottomChange,
			initialScrollTop,
			initialIsAtBottom,
			markdownEditMode,
			setMarkdownEditMode,
			onReplayMessage,
			onForkConversation,
			fileTree,
			cwd,
			projectRoot,
			onFileClick,
			onShowErrorDetails,
			onFileSaved,
			userMessageAlignment = 'right',
			onOpenInTab,
			ghCliAvailable,
			onPublishMessageGist,
			onSessionRecover,
			isRecoveringSession,
			onReviewChanges,
			sessionRecoveryError,
		} = props;
		// An agent still moved onto a host holds its queue: its queued cards say why.
		// Subscribed, so the note follows the hosting setting when it changes.
		const hostingOn = useSettingsStore((s) => s.federationHostedAgents === true);
		const comeHomeWait = useComeHomeWaitText(
			session.id,
			session.liftedTo,
			isAwaitingComeHome(session, hostingOn)
		);
		const globalBionifyReadingMode = useSettingsStore((s) => s.bionifyReadingMode);
		const globalBionifyIntensity = useSettingsStore((s) => s.bionifyIntensity);
		const publishedGists = useMessageGistStore((s) => s.published);
		const globalBionifyAlgorithm = useSettingsStore((s) => s.bionifyAlgorithm);
		// Lift toggleChatRawText shortcut subscription once here instead of subscribing
		// inside every mounted LogItem row.
		const chatRawTextKeys =
			useSettingsStore((s) => s.shortcuts.toggleChatRawText?.keys) ?? EMPTY_SHORTCUT_KEYS;

		// Use the forwarded ref if provided, otherwise create a local one
		const localRef = useRef<HTMLDivElement>(null);
		const terminalOutputRef = (ref as React.RefObject<HTMLDivElement>) || localRef;

		// Scroll container ref for native scrolling
		const scrollContainerRef = useRef<HTMLDivElement>(null);
		// Single inner wrapper whose border-box height equals the scrollable content
		// height. The scroll container itself only resizes with the viewport, so a
		// ResizeObserver needs this element to see content growth (image decode,
		// async font load, markdown/tool-badge layout settling) that arrives without
		// a DOM mutation.
		const contentRef = useRef<HTMLDivElement>(null);

		const activeTabId = session.activeTabId;

		const copyToClipboard = useCallback(async (text: string) => {
			const ok = await safeClipboardWrite(text);
			if (ok) {
				flashCopiedToClipboard(text);
			}
		}, []);

		// Right-click on selected transcript text: Quote in Message / Copy (issue #1663).
		const [selectionMenu, setSelectionMenu] = useState<TerminalSelectionContextMenuState | null>(
			null
		);
		const closeSelectionMenu = useCallback(() => setSelectionMenu(null), []);

		const handleTranscriptContextMenu = useCallback((e: React.MouseEvent) => {
			// A link or image menu already claimed this right-click, or it landed in a
			// text field (the native cut/copy/paste + spellcheck menu owns those).
			if (e.defaultPrevented || isEditingTextTarget(e.target)) return;
			if (resolveImageFromEvent(e.nativeEvent)) return;
			const selection = window.getSelection();
			const text = selection?.toString() ?? '';
			if (!selection || selection.isCollapsed || !text.trim()) return;
			const container = scrollContainerRef.current;
			if (
				!container ||
				!selection.anchorNode ||
				!selection.focusNode ||
				!container.contains(selection.anchorNode) ||
				!container.contains(selection.focusNode)
			) {
				return;
			}
			// Only when the click lands on the highlighted text itself, so a stale
			// selection elsewhere in the transcript is not what gets quoted.
			const target = e.target as Node;
			let onSelection = false;
			for (let i = 0; i < selection.rangeCount && !onSelection; i++) {
				onSelection = selection.getRangeAt(i).intersectsNode(target);
			}
			if (!onSelection) return;
			e.preventDefault();
			setSelectionMenu({ x: e.clientX, y: e.clientY, selection: text });
		}, []);

		// Append the passage to the composer as a Markdown quote and park the caret
		// on the blank line below it, ready for the comment about that passage.
		// Repeating it stacks quotes, so one message can answer several passages.
		const handleQuoteSelection = useCallback(
			(text: string) => {
				const composer = useComposerInputStore.getState();
				// A quote is prose for the agent, never a shell command line.
				if (composer.aiCommandMode !== 'off') composer.setAiCommandMode('off');
				composer.setAiValue((prev) => appendQuoteToDraft(prev, text));
				window.getSelection()?.removeAllRanges();
				// Wait a frame so the controlled textarea has rendered the new value.
				requestAnimationFrame(() => {
					const input = inputRef.current;
					if (!input) return;
					input.focus();
					const end = input.value.length;
					input.setSelectionRange(end, end);
					input.scrollTop = input.scrollHeight;
				});
			},
			[inputRef]
		);

		// Theme-aware ANSI palette, shared with every other raw-output surface.
		const ansiConverter = useAnsiConverter(theme);

		// PERF: Subscribe narrowly to the live AITab in useSessionStore so per-chunk
		// log streaming updates ONLY TerminalOutput while MainPanel chrome stays
		// frozen behind mainPanelChromeEquality. Falls back seamlessly to the prop's
		// tab when rendered standalone (e.g. unit tests without sessionStore).
		const selectLiveActiveTab = useCallback(
			(s: ReturnType<typeof useSessionStore.getState>) => {
				const liveSession = s.sessions.find((item) => item.id === session.id);
				if (!liveSession) return undefined;
				return getActiveTab({ aiTabs: liveSession.aiTabs, activeTabId: session.activeTabId });
			},
			[session.id, session.activeTabId]
		);
		const storeActiveTab = useStoreWithEqualityFn(
			useSessionStore,
			selectLiveActiveTab,
			terminalOutputTabEquality
		);
		const propActiveTab = useMemo(
			() => getActiveTab(session),
			[session.aiTabs, session.activeTabId]
		);
		const activeTab = storeActiveTab ?? propActiveTab;
		const activeLogs = activeTab?.logs ?? EMPTY_LOGS;
		const transcriptDeferred =
			!!activeTab && !!session.deferredContent?.tabIds.includes(activeTab.id);
		// The rows are in a file on this machine: on their way, or refused with a reason.
		const transcriptParked = !!activeTab && isTranscriptParked(activeTab);
		const transcriptFailure = useTranscriptLoadFailure(session.id, activeTab?.id);
		const activeTabIdForCache = activeTab?.id ?? '';
		const cacheKey = `${session.id}::${activeTabIdForCache}`;
		const [cachedPreview, setCachedPreview] = useState<{
			key: string;
			logs: LogEntry[];
		} | null>(() => {
			if (!isWebDesktop() || !transcriptDeferred || activeLogs.length > 0 || !activeTabIdForCache) {
				return null;
			}
			const syncLogs = readCachedTabTailSync(session.id, activeTabIdForCache);
			return syncLogs && syncLogs.length > 0 ? { key: cacheKey, logs: syncLogs } : null;
		});
		useEffect(() => {
			if (!isWebDesktop() || !transcriptDeferred || activeLogs.length > 0 || !activeTabIdForCache) {
				setCachedPreview((prev) => (prev === null ? prev : null));
				// When an authoritative non-deferred tab arrives empty, evict any stale
				// preview from L1/IndexedDB so cleared/reset tabs never flash old logs.
				if (
					isWebDesktop() &&
					!transcriptDeferred &&
					activeLogs.length === 0 &&
					activeTabIdForCache
				) {
					deleteCachedTabTail(session.id, activeTabIdForCache);
				}
				return;
			}
			const syncLogs = readCachedTabTailSync(session.id, activeTabIdForCache);
			if (syncLogs && syncLogs.length > 0) {
				setCachedPreview((prev) =>
					prev?.key === cacheKey ? prev : { key: cacheKey, logs: syncLogs }
				);
				return;
			}
			let cancelled = false;
			void readCachedTabTail(session.id, activeTabIdForCache).then((logs) => {
				if (cancelled) return;
				if (logs && logs.length > 0) {
					setCachedPreview({ key: cacheKey, logs });
				}
			});
			return () => {
				cancelled = true;
			};
		}, [session.id, activeTabIdForCache, cacheKey, transcriptDeferred, activeLogs.length]);
		const syncPreviewLogs =
			isWebDesktop() && transcriptDeferred && activeLogs.length === 0 && activeTabIdForCache
				? readCachedTabTailSync(session.id, activeTabIdForCache)
				: null;
		const previewLogs =
			transcriptDeferred && activeLogs.length === 0
				? (syncPreviewLogs ?? (cachedPreview?.key === cacheKey ? cachedPreview.logs : null))
				: null;
		const effectiveLogs = activeLogs.length > 0 ? activeLogs : (previewLogs ?? activeLogs);
		const isShowingPreview =
			activeLogs.length === 0 && Boolean(previewLogs && previewLogs.length > 0);
		const syncTabKey = activeTab ? externalSyncTabKey(session.id, activeTab.id) : null;
		const externalSyncRefreshing = useOmpWorkbenchStore((s) =>
			syncTabKey ? Boolean(s.externalSyncByTab[syncTabKey]?.refreshing) : false
		);
		const isConversationLoading =
			((transcriptDeferred || (transcriptParked && !transcriptFailure)) &&
				effectiveLogs.length === 0) ||
			(externalSyncRefreshing && effectiveLogs.length === 0);
		// Tool visibility is independent of the Thinking toggle. Reading the
		// reasoning chain and watching tool activity are separate appetites: a tab
		// can show thinking with a clean, tool-free transcript, or show tools with
		// no reasoning at all. One switch, one meaning.
		const toolsVisible = useSettingsStore((s) => s.showToolCalls);
		const studio = useSettingsStore(selectStudioEnabled);
		// The agent is asking for permission or an answer. The state is the whole
		// agent's, so it only speaks for this tab while no other tab is running.
		const waitingForAnswer =
			session.state === 'waiting_input' &&
			!session.aiTabs?.some((tab) => tab.id !== activeTab?.id && tab.state === 'busy');
		const showProviderModePill = useSettingsStore((s) => s.showProviderModePill);
		const requestId = useThreadRequestId(session.id, activeTab?.id);
		const tabQueue = (session.executionQueue ?? []).filter((item) => item.tabId === activeTab?.id);
		// The one call held back for the person's approval. With several open, any may be the one.
		const heldCallId = useMemo(() => {
			if (!studio || !waitingForAnswer) return undefined;
			const open = (activeTab?.logs ?? []).filter(
				(log) => log.source === 'tool' && log.metadata?.toolState?.status === 'running'
			);
			return open.length === 1 && open[0].text !== ASK_USER_QUESTION_TOOL ? open[0].id : undefined;
		}, [studio, waitingForAnswer, activeTab?.logs]);

		// Resolve transcript collapse, turn durations, tool filtering, and subagent
		// grouping through the bounded module-level LRU cache keyed by
		// `${session.id}:${activeTabIdForCache}` so remounts on agent/tab switches
		// hit cache instantly without recomputing over the full transcript.
		const activeDerivationCacheRef = useRef<TranscriptDerivationLruEntry | null>(null);
		const derivationLruKey = `${session.id}:${activeTabIdForCache}`;
		const {
			collapsedAll,
			responseDurationByLogId,
			filteredLogs: rawFilteredLogs,
			childrenByParentId,
		} = useMemo(
			() =>
				resolveTranscriptDerivation(
					derivationLruKey,
					effectiveLogs,
					toolsVisible,
					activeDerivationCacheRef
				),
			[derivationLruKey, effectiveLogs, toolsVisible]
		);
		const isTabBusy = activeTab?.state === 'busy';
		const activeTurnWorkingState = useMemo(
			() =>
				extractActiveTurnWorkingState(
					activeLogs,
					isTabBusy,
					activeTab?.thinkingStartTime || session.thinkingStartTime
				),
			[activeLogs, isTabBusy, activeTab?.thinkingStartTime, session.thinkingStartTime]
		);
		const filteredLogs = useMemo(() => {
			const foldedIds = activeTurnWorkingState?.foldedLogIds;
			if (!foldedIds?.size && !toolsVisible) return rawFilteredLogs;
			return rawFilteredLogs.filter((l) => {
				if (foldedIds?.has(l.id)) return false;
				if (l.source === 'tool' && isFocusToolLog(l)) return false;
				return true;
			});
		}, [rawFilteredLogs, activeTurnWorkingState, toolsVisible]);
		// Compare owners over the complete transcript, before the render window
		// slices it. Legacy entries have no owner and cannot change attribution.
		const providerPillLogIds = useMemo(() => {
			const ids = new Set<string>();
			let previous: LogEntry['turnProvider'];
			for (const log of filteredLogs) {
				if (
					!log.turnProvider ||
					log.source === 'user' ||
					log.source === 'tool' ||
					log.source === 'thinking' ||
					log.source === 'error' ||
					log.metadata?.crossAgent ||
					isHiddenProgressEntry(log) ||
					isSelfContainedCard(log)
				)
					continue;
				if (log.turnProvider !== previous) ids.add(log.id);
				previous = log.turnProvider;
			}
			return ids;
		}, [filteredLogs]);
		// The question and answer of each side-stepped refusal, over the complete
		// transcript so a pair cut by the render window still draws as one.
		const refusalSideStepRowById = useMemo(() => refusalSideStepRows(filteredLogs), [filteredLogs]);
		const claudeTokenMode = getClaudeTokenMode(providerOverridesFor(session, 'claude-code'));
		const debouncedSearchQuery = useDebouncedValue(outputSearchQuery, 150);

		// ============================================================================
		// Message pins
		// ============================================================================
		// Pins resolve against the collapsed rows (one per reply, as drawn), by id
		// first and then by content, since a reopened tab's rows carry new ids.
		const pinnedMessages = activeTab?.pinnedMessages;
		const pinnedRowIds = useMemo(() => {
			if (!pinnedMessages?.length) return null;
			const ids = new Set<string>();
			for (const row of resolvePinnedRows(pinnedMessages, collapsedAll).values()) ids.add(row.id);
			return ids;
		}, [pinnedMessages, collapsedAll]);
		// A conversation only this computer writes to names no one; once another computer sent a
		// message, every message says where it came from.
		const thisComputer = useThisComputerName();
		const windowCtx = useWindowContextOptional();
		const showSender = useMemo(
			() => isSharedConversation(effectiveLogs, thisComputer),
			[effectiveLogs, thisComputer]
		);
		const activeTabIdForPins = activeTab?.id;
		const handleTogglePin = useCallback(
			(log: LogEntry) => {
				if (activeTabIdForPins) toggleMessagePin(session.id, activeTabIdForPins, log);
			},
			[session.id, activeTabIdForPins]
		);
		const handleShowPins = useCallback(() => {
			if (activeTabIdForPins) useUIStore.getState().setMessagePinsTabId(activeTabIdForPins);
		}, [activeTabIdForPins]);
		const handleJumpToPinRow = useCallback(
			(rowId: string) => {
				if (!activeTabIdForPins) return;
				useUIStore
					.getState()
					.setPendingLogJump({ sessionId: session.id, tabId: activeTabIdForPins, logId: rowId });
			},
			[session.id, activeTabIdForPins]
		);
		const messagePinsShortcut = useSettingsStore((s) => s.shortcuts.toggleMessagePins);

		// ============================================================================
		// Progressive transcript rendering (issue #1342)
		// ============================================================================
		// Mounting every entry of a long transcript in one commit blocked the main
		// thread for seconds on agent switch (each entry runs the full remark/rehype
		// pipeline). Render the newest slice first, then backfill older history on
		// idle ticks. Prepending entries above the viewport would shift what the user
		// is reading, so snapshot distance-from-bottom before each expansion and
		// restore it in a layout effect, before the browser paints.
		const backfillBottomDistanceRef = useRef<number | null>(null);

		const handleBeforeBackfill = useCallback(() => {
			const container = scrollContainerRef.current;
			if (container) {
				backfillBottomDistanceRef.current = container.scrollHeight - container.scrollTop;
			}
		}, []);

		const conversationKey = `${session.id}-${activeTabId ?? ''}`;

		// Snapshot live scrollTop / isAtBottom from useSessionStore once per
		// conversation mount/switch (with prop fallback for standalone tests).
		// MainPanel chrome ignores scroll commits via mainPanelChromeEquality, so
		// remounting TerminalOutput (e.g. after returning from Pianola dashboard)
		// would otherwise receive stale scroll props from the chrome snapshot.
		const initialScrollSnapshotRef = useRef<{
			key: string;
			scrollTop: number | undefined;
			isAtBottom: boolean | undefined;
			anchor: TranscriptScrollAnchor | undefined;
		}>({
			key: '',
			scrollTop: undefined,
			isAtBottom: undefined,
			anchor: undefined,
		});
		if (initialScrollSnapshotRef.current.key !== conversationKey) {
			const liveSession = useSessionStore
				.getState()
				.sessions.find((item) => item.id === session.id);
			const liveTab = liveSession
				? getActiveTab({ aiTabs: liveSession.aiTabs, activeTabId: session.activeTabId })
				: undefined;
			const isAtBottom = liveTab ? (liveTab.isAtBottom ?? initialIsAtBottom) : initialIsAtBottom;
			initialScrollSnapshotRef.current = {
				key: conversationKey,
				scrollTop: liveTab ? (liveTab.scrollTop ?? initialScrollTop) : initialScrollTop,
				isAtBottom,
				anchor: isAtBottom === false ? readSavedScrollWindow(conversationKey)?.anchor : undefined,
			};
		}
		const effectiveInitialScrollTop = initialScrollSnapshotRef.current.scrollTop;
		const effectiveInitialIsAtBottom = initialScrollSnapshotRef.current.isAtBottom;
		const effectiveInitialScrollAnchor = initialScrollSnapshotRef.current.anchor;

		// Snapshot the restore tail count ONLY when switching conversations so
		// neither a live scroll-up nor a later history prepend re-clamps the render
		// window. Storing tail count (rather than raw startIndex) avoids drift when
		// persisted tabs are trimmed on restart.
		const restoreWindowTargetRef = useRef<{
			key: string;
			tailCount: number | null;
			initialCount: number | null;
			awaitingRestoreLogs: boolean;
		}>({
			key: '',
			tailCount: null,
			initialCount: null,
			awaitingRestoreLogs: false,
		});
		if (restoreWindowTargetRef.current.key !== conversationKey) {
			const hasSavedScrollPosition =
				effectiveInitialIsAtBottom === false &&
				effectiveInitialScrollTop !== undefined &&
				effectiveInitialScrollTop >= 0;
			const savedTailCount = hasSavedScrollPosition
				? readSavedScrollWindow(conversationKey)?.tail
				: undefined;
			restoreWindowTargetRef.current = {
				key: conversationKey,
				tailCount: hasSavedScrollPosition ? (savedTailCount ?? null) : null,
				initialCount: hasSavedScrollPosition
					? savedTailCount !== undefined
						? Math.max(INITIAL_VISIBLE_LOG_COUNT, savedTailCount)
						: !isShowingPreview && filteredLogs.length > 0
							? Math.max(INITIAL_VISIBLE_LOG_COUNT, filteredLogs.length)
							: null
					: null,
				awaitingRestoreLogs:
					hasSavedScrollPosition &&
					savedTailCount === undefined &&
					(isShowingPreview || filteredLogs.length === 0),
			};
		} else if (
			restoreWindowTargetRef.current.awaitingRestoreLogs &&
			!isShowingPreview &&
			filteredLogs.length > 0
		) {
			// Logs arrived after an empty first render for a conversation that opened
			// scrolled up: latch the restore count once so subsequent history prepends
			// still flow through absorbPrepend. Never trigger on a live scroll-up from
			// the bottom, which must expand via onBeforeExpand + useLayoutEffect anchor.
			restoreWindowTargetRef.current.awaitingRestoreLogs = false;
			restoreWindowTargetRef.current.initialCount = Math.max(
				INITIAL_VISIBLE_LOG_COUNT,
				restoreWindowTargetRef.current.tailCount ?? filteredLogs.length
			);
		}

		// Only enable idle backfill after the user actively scrolls away from bottom
		// in the current view so persisted scrollTop converges to startIndex 0 while
		// bottom-following tabs stay on the lightweight newest slice.
		const [expandOnScrolledUp, setExpandOnScrolledUp] = useState(false);
		const [atBottomForRecollapse, setAtBottomForRecollapse] = useState(
			() => effectiveInitialIsAtBottom !== false
		);
		const prevExpandKeyRef = useRef(conversationKey);
		if (prevExpandKeyRef.current !== conversationKey) {
			prevExpandKeyRef.current = conversationKey;
			if (expandOnScrolledUp) {
				setExpandOnScrolledUp(false);
			}
			const nextAtBottom = effectiveInitialIsAtBottom !== false;
			if (atBottomForRecollapse !== nextAtBottom) {
				setAtBottomForRecollapse(nextAtBottom);
			}
		}

		const restoreInitialCount = restoreWindowTargetRef.current.initialCount ?? undefined;

		// Include preview/live phase in the progressive render window key so the
		// transition from the 60-entry IndexedDB preview to full authoritative host
		// logs snaps cleanly to the newest slice instead of mounting 200+ entries
		// synchronously in one frame.
		const renderWindowKey = `${conversationKey}:${isShowingPreview ? 'preview' : 'live'}`;

		const {
			startIndex: logStartIndex,
			expand: expandLogWindow,
			revealTo: revealLogIndex,
			absorbPrepend: absorbLogPrepend,
		} = useProgressiveRenderWindow(filteredLogs.length, renderWindowKey, {
			initial: INITIAL_VISIBLE_LOG_COUNT,
			restoreInitial: restoreInitialCount,
			chunk: 12,
			// Keep only the newest slice mounted on switch (~2.5 viewports of rich
			// messages) when following the bottom; expand seamlessly on scroll-up,
			// "Load earlier messages", Find / cross-tab Jump, or saved scroll restore.
			autoExpand: expandOnScrolledUp,
			onBeforeExpand: handleBeforeBackfill,
			// Re-collapse back to the newest 50 items after sitting idle at bottom
			// with search closed for >= 2s so scrolling up once doesn't pin 1,000 rows.
			canRecollapse: atBottomForRecollapse && !expandOnScrolledUp && !outputSearchOpen,
			recollapseTailCount: RECOLLAPSE_TAIL_LOG_COUNT,
			recollapseDelayMs: RECOLLAPSE_IDLE_MS,
		});

		// The restored window can be the whole transcript. Draw the rows around the
		// reader now and the rest on idle ticks (#2500). Not on WebKit: it does not
		// correct scrollTop when a row above the viewport changes height.
		const restoresRows =
			restoreInitialCount !== undefined &&
			!isShowingPreview &&
			filteredLogs.length > 0 &&
			!isWebKitEngine();
		const { pendingRowIds, drawAround, drawInView, drawRows } = useDeferredRestoreRows({
			conversationKey,
			getRestoredRowIds: restoresRows
				? () => filteredLogs.slice(-restoreInitialCount).map((log) => log.id)
				: null,
			anchorId: effectiveInitialScrollAnchor?.logId,
			getViewportRowId: () =>
				scrollContainerRef.current
					? captureTranscriptScrollAnchor(scrollContainerRef.current)?.logId
					: undefined,
			drawAll: outputSearchOpen,
		});

		const logStartIndexRef = useRef(logStartIndex);
		logStartIndexRef.current = logStartIndex;
		const filteredLogsLengthRef = useRef(filteredLogs.length);
		filteredLogsLengthRef.current = filteredLogs.length;

		// When in-transcript Find opens, anchor the viewport before revealing full
		// local history so prepending earlier messages does not yank the user upward.
		useEffect(() => {
			if (outputSearchOpen && logStartIndex > 0) {
				handleBeforeBackfill();
				revealLogIndex(0);
			}
		}, [outputSearchOpen, logStartIndex, handleBeforeBackfill, revealLogIndex]);

		// ============================================================================
		// Scroll-to-top history backfill (issue #1407)
		// ============================================================================
		// The tab only holds the newest slice of its conversation (500 messages on
		// resume, 100 after a restart), so scrolling up used to hit a hard stop
		// mid-conversation. Reaching the top now pages older history back in from
		// the provider transcript on disk. Entries arrive at the HEAD, so hand the
		// count to the render window: it shifts by exactly that many, keeping the
		// visible slice stable and letting the idle loop mount the new history a
		// chunk at a time instead of one page-sized commit.
		const historyBackfill = useTranscriptBackfill(session, activeTab, {
			onPrepend: useCallback(
				(count: number) => {
					handleBeforeBackfill();
					absorbLogPrepend(count);
				},
				[handleBeforeBackfill, absorbLogPrepend]
			),
		});

		const onScrollPositionChangeRef = useRef(onScrollPositionChange);
		onScrollPositionChangeRef.current = onScrollPositionChange;

		useLayoutEffect(() => {
			const container = scrollContainerRef.current;
			const bottomDistance = backfillBottomDistanceRef.current;
			backfillBottomDistanceRef.current = null;
			if (!container || bottomDistance === null) return;
			// Anchor to the bottom rather than the top: content was prepended, so the
			// distance from the bottom is what stayed constant for the user.
			const nextScrollTop = container.scrollHeight - bottomDistance;
			container.scrollTop = nextScrollTop;
			// Keep the saved window origin and persisted scrollTop atomically aligned
			// so switching tabs immediately after a backfill never pairs the new
			// startIndex with the pre-backfill scrollTop.
			if (hasSavedScrollWindow(conversationKey)) {
				recordSavedScrollWindow(
					conversationKey,
					Math.max(INITIAL_VISIBLE_LOG_COUNT, filteredLogsLengthRef.current - logStartIndex)
				);
				onScrollPositionChangeRef.current?.(nextScrollTop);
			}
		}, [
			logStartIndex,
			conversationKey,
			historyBackfill.isLoading,
			historyBackfill.reachedStart,
			historyBackfill.error,
		]);

		const visibleLogs = useMemo(
			() => (logStartIndex > 0 ? filteredLogs.slice(logStartIndex) : filteredLogs),
			[filteredLogs, logStartIndex]
		);

		// Whether a step of the turn at the end is running: it carries the spinner and the time.
		const stepIsRunning = useMemo(() => {
			for (let i = visibleLogs.length - 1; i >= 0; i--) {
				const { source, metadata } = visibleLogs[i];
				if (source !== 'tool' && source !== 'thinking') return false;
				if (metadata?.toolState?.status === 'running') return true;
			}
			return false;
		}, [visibleLogs]);

		// Studio: group consecutive activity rows (thinking + tool calls) into unified
		// turn-level activity blocks. Blocks with 2+ steps fold behind one clean header
		// ("Worked for 18s · Read 2 files · Edited calc.js"), open while live and
		// auto-collapsed once finished (unless a step failed). Single-step blocks render
		// directly without redundant double-wrapping.
		const studioRenderBlocks = useMemo(() => {
			if (!studio) return null;
			type Block =
				| { kind: 'single'; log: LogEntry; visibleIndex: number; thinkingDurationMs?: number }
				| {
						kind: 'activity';
						key: string;
						items: Array<{ log: LogEntry; visibleIndex: number; thinkingDurationMs?: number }>;
						logs: LogEntry[];
						inlineThinking: boolean;
						isRunning: boolean;
						durationMs?: number;
				  };
			const blocks: Block[] = [];
			let i = 0;
			while (i < visibleLogs.length) {
				const log = visibleLogs[i];
				if (log.source !== 'tool' && log.source !== 'thinking') {
					blocks.push({ kind: 'single', log, visibleIndex: i });
					i++;
					continue;
				}
				const runStartIdx = i;
				const items: Array<{ log: LogEntry; visibleIndex: number; thinkingDurationMs?: number }> =
					[];
				while (
					i < visibleLogs.length &&
					(visibleLogs[i].source === 'tool' || visibleLogs[i].source === 'thinking')
				) {
					const entry = visibleLogs[i];
					const nextEntry = visibleLogs[i + 1];
					const thinkingDurationMs =
						entry.source === 'thinking' && nextEntry && nextEntry.timestamp > entry.timestamp
							? nextEntry.timestamp - entry.timestamp
							: undefined;
					items.push({ log: entry, visibleIndex: i, thinkingDurationMs });
					i++;
				}
				const trailingLog = visibleLogs[i]; // first non-activity log after the run (e.g. stdout reply)
				const isTailRun = i === visibleLogs.length;
				const isRunning =
					(isTailRun && activeTab?.state === 'busy') ||
					items.some((item) => item.log.metadata?.toolState?.status === 'running');
				const firstTs = items[0]?.log.timestamp;
				const endTs = trailingLog?.timestamp ?? items[items.length - 1]?.log.timestamp;
				const computedDuration = firstTs && endTs && endTs > firstTs ? endTs - firstTs : undefined;
				const durationMs =
					(trailingLog ? responseDurationByLogId.get(trailingLog.id) : undefined) ??
					computedDuration;

				if (items.length === 1) {
					blocks.push({
						kind: 'single',
						log: items[0].log,
						visibleIndex: runStartIdx,
						thinkingDurationMs: items[0].thinkingDurationMs ?? durationMs,
					});
				} else {
					const blockLogs = items.map((item) => item.log);
					blocks.push({
						kind: 'activity',
						key: `activity:${items[0].log.id}`,
						items,
						logs: blockLogs,
						inlineThinking: blockLogs.every((entry) => entry.source === 'thinking'),
						isRunning,
						durationMs,
					});
				}
			}
			return blocks;
		}, [studio, visibleLogs, activeTab?.state, responseDurationByLogId]);

		// ============================================================================
		// Cross-tab search jump (Opt+Cmd+F -> pick a hit in another tab)
		// ============================================================================
		// The modal switches the active tab, seeds this tab's Find bar with the same
		// query, and leaves a pendingLogJump behind. Here we scroll that entry into
		// view, flash it, and hand the match index to the Find bar so next/prev
		// continues from the hit the user actually clicked.
		//
		// Raw log ids have to be resolved to the row that survived collapsing (see
		// buildRenderedIdMap) - computed lazily only when a pending cross-tab jump
		// actually targets this tab, avoiding a full pass + Map on ordinary switches.
		const pendingLogJump = useUIStore((s) => s.pendingLogJump);
		const pendingJumpMatchIdRef = useRef<string | null>(null);
		const cancelJumpRef = useRef<(() => void) | null>(null);
		// Only cancel an in-flight jump when the transcript goes away; clearing the
		// store entry inside the effect must NOT tear down the flash we just started.
		useEffect(() => () => cancelJumpRef.current?.(), []);

		const {
			expandedLogs,
			toggleExpanded,
			localFilters,
			activeLocalFilter,
			filterModes,
			toggleLocalFilter,
			setLocalFilterQuery,
			setFilterModeForLog,
			clearLocalFilter,
			deleteConfirmLogId,
			setDeleteConfirmLogId,
			saveModalContent,
			setSaveModalContent,
			handleSaveToFile,
			toggleMarkdownEditMode,
		} = useLogItemUiState(markdownEditMode, setMarkdownEditMode);

		const {
			currentMatchIndex,
			totalMatches,
			regexError,
			goToNextMatch,
			goToPrevMatch,
			goToMatch,
			matchesRevision,
			measureMatchPositions,
			closeSearch,
		} = useTerminalOutputSearch({
			scrollContainerRef,
			terminalOutputRef,
			outputSearchOpen,
			outputSearchRegex,
			debouncedSearchQuery,
			filteredLogsLength: filteredLogs.length,
			logStartIndex,
			setOutputSearchOpen,
			setOutputSearchQuery,
			pendingJumpMatchIdRef,
		});

		const handleNearTop = useCallback(() => {
			if (logStartIndex > 0) {
				expandLogWindow();
				return;
			}
			if (!readOnly && !transcriptDeferred && !transcriptParked && !isShowingPreview) {
				handleBeforeBackfill();
				historyBackfill.loadEarlier();
			}
		}, [
			logStartIndex,
			expandLogWindow,
			readOnly,
			transcriptDeferred,
			transcriptParked,
			isShowingPreview,
			handleBeforeBackfill,
			historyBackfill.loadEarlier,
		]);

		const handleScrollPositionChangeWithWindow = useCallback(
			(scrollTop: number, anchor?: TranscriptScrollAnchor) => {
				if (hasSavedScrollWindow(conversationKey)) {
					recordSavedScrollWindow(
						conversationKey,
						Math.max(
							INITIAL_VISIBLE_LOG_COUNT,
							filteredLogsLengthRef.current - logStartIndexRef.current
						),
						anchor
					);
				}
				onScrollPositionChange?.(scrollTop);
			},
			[conversationKey, onScrollPositionChange]
		);

		const handleAtBottomChangeWithWindow = useCallback(
			(atBottom: boolean) => {
				setAtBottomForRecollapse(atBottom);
				if (atBottom) {
					clearSavedScrollWindow(conversationKey);
					setExpandOnScrolledUp(false);
				} else {
					recordSavedScrollWindow(
						conversationKey,
						Math.max(
							INITIAL_VISIBLE_LOG_COUNT,
							filteredLogsLengthRef.current - logStartIndexRef.current
						)
					);
					setExpandOnScrolledUp(true);
				}
				onAtBottomChange?.(atBottom);
			},
			[conversationKey, onAtBottomChange]
		);

		const {
			isAtBottom,
			hasNewMessages,
			newMessageCount,
			isAutoScrollActive,
			handleScroll,
			noteUserScrollInput,
			scrollToBottomAndResume,
			jumpInFlightRef,
			pauseForJump,
		} = useTerminalOutputScroll({
			scrollContainerRef,
			contentRef,
			initialScrollTop: effectiveInitialScrollTop,
			initialIsAtBottom: effectiveInitialIsAtBottom,
			initialScrollAnchor: effectiveInitialScrollAnchor,
			sessionId: session.id,
			activeTabId,
			filteredLogsLength: filteredLogs.length,
			lastLogId: filteredLogs[filteredLogs.length - 1]?.id,
			onScrollPositionChange: handleScrollPositionChangeWithWindow,
			onAtBottomChange: handleAtBottomChangeWithWindow,
			onNearTop: handleNearTop,
		});

		// The request docks above the composer; the step it belongs to is the transcript's last.
		useEffect(() => {
			if (studio && requestId) scrollToBottomAndResume();
		}, [studio, requestId, scrollToBottomAndResume]);

		useEffect(() => {
			if (!pendingLogJump) return;
			if (pendingLogJump.sessionId !== session.id) return;
			// Wait for the tab switch to land before hunting for the entry.
			if (!activeTab || pendingLogJump.tabId !== activeTab.id) return;
			// Wait for a transcript that is not here yet (deferred or parked) before consuming the jump.
			if (
				(transcriptDeferred || transcriptParked) &&
				!activeLogs.some((l) => l.id === pendingLogJump.logId)
			) {
				return;
			}

			const { logId } = pendingLogJump;
			const renderedId = buildRenderedIdMap(filteredLogs, activeLogs).get(logId) ?? logId;
			pendingJumpMatchIdRef.current = renderedId;
			cancelJumpRef.current?.();

			// The target may still be behind the progressive render window (#1342).
			// jumpToElement gives up after ~30 frames, which idle backfill can outlast
			// on a long transcript, so pull the entry in now instead of racing it.
			const targetIndex = filteredLogs.findIndex((l) => l.id === renderedId);
			if (targetIndex >= 0) revealLogIndex(targetIndex);
			drawAround(renderedId);

			jumpInFlightRef.current = true;
			const releaseJump = () => {
				jumpInFlightRef.current = false;
			};
			const cancel = jumpToElement(
				() => {
					const target = Array.from(
						scrollContainerRef.current?.querySelectorAll<HTMLElement>(
							'[data-log-id]:not([data-deferred-row])'
						) ?? []
					).find((el) => el.getAttribute('data-log-id') === renderedId);
					if (target) {
						// Expand any folded Studio turn activity or thinking <details>
						// so the jumped-to log row is painted and scrollable.
						let parent: HTMLElement | null = target.parentElement;
						while (parent) {
							if (parent instanceof HTMLDetailsElement && !parent.open) {
								parent.open = true;
							}
							parent = parent.parentElement;
						}
					}
					return target;
				},
				{
					color: theme.colors.accent,
					// Instant rather than smooth: an animated scroll is still running
					// when the next batch of rows renders, and whoever scrolls during
					// that window wins. Landing in one frame removes the race.
					behavior: 'auto',
					stabilizeFrames: JUMP_STABILIZE_FRAMES,
					onFound: () => {
						pauseForJump();
						setTimeout(releaseJump, JUMP_SETTLE_MS);
					},
					onTimeout: releaseJump,
				}
			);
			// Releasing on cancel matters: a jump abandoned before it landed would
			// otherwise leave auto-scroll suppressed for the rest of the session.
			cancelJumpRef.current = () => {
				releaseJump();
				cancel();
			};
			// Consume it: the jump is a one-shot request, not persistent state.
			useUIStore.getState().clearPendingLogJump(logId);
		}, [
			pendingLogJump,
			session.id,
			session.deferredContent,
			activeTab,
			activeLogs,
			theme.colors.accent,
			jumpInFlightRef,
			pauseForJump,
			filteredLogs,
			revealLogIndex,
			drawAround,
		]);

		// TerminalOutput only handles AI mode; terminal mode renders via TerminalView
		const isTerminal = false;
		const isAIMode = true;

		const handleReorderQueuedItemsCallback = useCallback(
			(fromIndex: number, toIndex: number) => {
				onReorderQueuedItem?.(fromIndex, toIndex, activeTabId || undefined);
			},
			[onReorderQueuedItem, activeTabId]
		);
		const handleReorderQueuedItems = onReorderQueuedItem
			? handleReorderQueuedItemsCallback
			: undefined;

		// Memoized prose styles - applied once at container level instead of per-log-item
		// IMPORTANT: Scoped to .terminal-output to avoid CSS conflicts with other prose containers (e.g., AutoRun panel)
		const proseStyles = useMemo(
			() => generateTerminalProseStyles(theme, '.terminal-output'),
			[theme]
		);

		// Singleton stylesheet in <head> for TerminalOutput prose + search highlight CSS.
		// TerminalOutput is keyed per session+tab and remounts on every agent/tab switch;
		// keeping these rules in one persistent <style> node avoids removing/re-inserting
		// two <style> tags on every switch (which forced Blink to invalidate style on all
		// ~2,300 DOM nodes in the document).
		const terminalOutputCss = useMemo(
			() => `${proseStyles}\n${outputSearchHighlightCss(theme)}`,
			[proseStyles, theme]
		);

		useLayoutEffect(() => {
			const STYLE_ID = 'maestro-terminal-output-styles';
			let styleEl = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
			if (!styleEl) {
				styleEl = document.createElement('style');
				styleEl.id = STYLE_ID;
				document.head.appendChild(styleEl);
			}
			if (styleEl.textContent !== terminalOutputCss) {
				styleEl.textContent = terminalOutputCss;
			}
		}, [terminalOutputCss]);

		return (
			<div
				ref={terminalOutputRef}
				tabIndex={0}
				role="region"
				aria-label="Terminal output"
				className="terminal-output flex-1 flex flex-col overflow-hidden transition-colors outline-none relative"
				style={{
					backgroundColor: studio ? theme.colors.bgMain : 'transparent',
				}}
				onKeyDown={(e) => {
					// Cmd+F to open search
					if (e.key === 'f' && (e.metaKey || e.ctrlKey) && !outputSearchOpen) {
						e.preventDefault();
						setOutputSearchOpen(true);
						return;
					}
					// Escape handling removed - delegated to layer stack for search
					// When search is not open, Escape should still focus back to input
					if (e.key === 'Escape' && !outputSearchOpen && !isImeComposing(e)) {
						e.preventDefault();
						e.stopPropagation();
						// Focus back to text input
						inputRef.current?.focus();
						setActiveFocus('main');
						return;
					}
					// ArrowUp / ArrowDown scroll navigation (plain, Shift, Alt/Option, Cmd/Ctrl).
					if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
						const isUp = e.key === 'ArrowUp';
						const dir = isUp ? -1 : 1;
						const hasCmdOrCtrl = e.metaKey || e.ctrlKey;
						if (e.shiftKey && !hasCmdOrCtrl && !e.altKey && !isTextInputTarget(e.target)) {
							const container = scrollContainerRef.current;
							if (container) {
								e.preventDefault();
								noteUserScrollInput(e);
								if (isUp && logStartIndexRef.current > 0 && container.scrollTop < 200) {
									expandLogWindow();
								}
								jumpToMessageEdge(container, '[data-log-index]', isUp ? 'up' : 'down');
							}
							return;
						}
						if (!e.shiftKey && !hasCmdOrCtrl && !e.altKey && !isTextInputTarget(e.target)) {
							e.preventDefault();
							noteUserScrollInput(e);
							scrollContainerRef.current?.scrollBy({ top: dir * 100 });
							return;
						}
						if (e.altKey && !hasCmdOrCtrl) {
							e.preventDefault();
							noteUserScrollInput(e);
							const height = terminalOutputRef.current?.clientHeight || 400;
							scrollContainerRef.current?.scrollBy({ top: dir * height });
							return;
						}
						if (hasCmdOrCtrl && !e.altKey) {
							e.preventDefault();
							noteUserScrollInput(e);
							if (isUp) {
								if (logStartIndexRef.current > 0) {
									revealLogIndex(0);
									setExpandOnScrolledUp(true);
									requestAnimationFrame(() => {
										scrollContainerRef.current?.scrollTo({ top: 0 });
									});
								} else {
									scrollContainerRef.current?.scrollTo({ top: 0 });
								}
							} else {
								const container = scrollContainerRef.current;
								if (container) {
									container.scrollTo({ top: container.scrollHeight });
								}
							}
							return;
						}
					}
				}}
			>
				{isConversationLoading && (
					<div
						className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 px-4 text-sm"
						style={{ backgroundColor: theme.colors.bgMain, color: theme.colors.textDim }}
					>
						<Spinner size={24} ariaLabel="Loading conversation" />
						<span>Loading conversation...</span>
						{transcriptDeferred && (
							<button
								type="button"
								className="rounded-lg px-3 py-2"
								style={{ color: theme.colors.accent }}
								onClick={requestWebBridgeReconcile}
							>
								Retry
							</button>
						)}
					</div>
				)}
				{transcriptParked && transcriptFailure && activeTab && (
					<TranscriptLoadNotice
						theme={theme}
						reason={transcriptFailure}
						onRetry={() => void ensureTabTranscript(session.id, activeTab.id)}
					/>
				)}
				{/* Output Search */}
				{outputSearchOpen && (
					<OutputSearchBar
						theme={theme}
						outputSearchQuery={outputSearchQuery}
						outputSearchRegex={outputSearchRegex}
						regexError={regexError}
						currentMatchIndex={currentMatchIndex}
						totalMatches={totalMatches}
						setOutputSearchQuery={setOutputSearchQuery}
						setOutputSearchRegex={setOutputSearchRegex}
						goToNextMatch={goToNextMatch}
						goToPrevMatch={goToPrevMatch}
						onClose={closeSearch}
					/>
				)}
				{/* Find hits as ticks on the transcript's scrollbar */}
				{outputSearchOpen && totalMatches > 0 && (
					<SearchScrollMarkers
						scrollRef={scrollContainerRef}
						matchCount={totalMatches}
						currentIndex={currentMatchIndex}
						revision={matchesRevision}
						measure={measureMatchPositions}
						onSelect={goToMatch}
						matchColor={theme.colors.warning}
						currentColor={theme.colors.accent}
					/>
				)}
				{/* Pinned messages: floating button top-right, under the search bar when open */}
				{activeTab && pinnedMessages && pinnedMessages.length > 0 && (
					<MessagePinsPanel
						theme={theme}
						sessionId={session.id}
						tab={activeTab}
						rows={collapsedAll}
						scrollContainerRef={scrollContainerRef}
						onScrollToBottom={scrollToBottomAndResume}
						onJumpToRow={handleJumpToPinRow}
						returnFocusRef={terminalOutputRef}
						shortcut={messagePinsShortcut}
					/>
				)}
				{/* Native scroll log list.
				    Keep CSS overflow-anchor at its default ('auto') even when auto-scroll is
				    paused: CSS scroll anchoring anchors on the topmost visible element so
				    appending new content below never pulls a scrolled-up user down, while
				    older rows above the viewport realizing their true height out of
				    content-visibility: auto (and top backfill notices) compensate scrollTop
				    without jolting reading position. */}
				<div
					ref={scrollContainerRef}
					className="flex-1 overflow-y-auto scrollbar-thin"
					style={{
						// The AI Chat surface's own size. Set here and inherited by every
						// log row rather than threaded as a prop: the transcript is DOM,
						// so the CSS variable reaches the whole subtree - including the
						// markdown, tool cards, and code fences nested several
						// components deep - without touching any of them. The family
						// still arrives as a prop because individual rows override it.
						fontSize: 'var(--maestro-size-chat, inherit)',
					}}
					onScroll={(e) => {
						// First: it reads where the scroll landed, before drawn rows change heights.
						handleScroll();
						drawInView(e.currentTarget);
					}}
					onContextMenu={handleTranscriptContextMenu}
					// The input events that prove a scroll is the user's. `scroll` itself
					// cannot: this component writes `scrollTop` on every frame of a restore
					// and on every mutation while following the tail, and each of those
					// writes fires an indistinguishable `scroll` event.
					onWheel={noteUserScrollInput}
					onTouchMove={noteUserScrollInput}
					onPointerDown={noteUserScrollInput}
					onKeyDown={noteUserScrollInput}
				>
					{/* Content wrapper: unstyled block so its height tracks the scrollable
					    content exactly, giving the scroll hook's ResizeObserver something
					    that grows when late content settles. `data-transcript` is a styling
					    hook only: Studio (studio.css) narrows it to a centered column. */}
					<div
						ref={contentRef}
						data-transcript
						className={!studio && isAIMode ? 'max-w-4xl mx-auto w-full py-2' : undefined}
					>
						{logStartIndex > 0 && (
							<div
								className="flex items-center justify-center py-2"
								style={{ overflowAnchor: 'none' }}
							>
								<button
									type="button"
									onClick={expandLogWindow}
									className="text-xs px-3 py-1 rounded border hover:opacity-90 transition-opacity"
									style={{
										color: theme.colors.textDim,
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgActivity,
									}}
								>
									Load earlier messages ({logStartIndex} hidden)
								</button>
							</div>
						)}
						{/* Older-history status row (issue #1407). Only meaningful once the
						    idle render window has reached the head of the list - above that
						    point there is still local history left to mount, so "beginning of
						    conversation" would be a lie. Nothing renders until the user has
						    actually scrolled up far enough to trigger a read. */}
						{logStartIndex === 0 && filteredLogs.length > 0 && (
							<div style={{ overflowAnchor: 'none' }}>
								{historyBackfill.isLoading && (
									<div
										className="flex items-center justify-center gap-2 py-3 text-xs"
										style={{ color: theme.colors.textDim }}
									>
										<Spinner size={14} decorative />
										Loading earlier messages...
									</div>
								)}
								{!historyBackfill.isLoading &&
									historyBackfill.error &&
									(studio ? (
										// Studio: one quiet link that tries again, with the failure
										// itself in the tooltip, instead of an error line opening
										// every conversation.
										<div className="pb-2" data-history-notice>
											<button
												type="button"
												onClick={historyBackfill.loadEarlier}
												title={historyBackfill.error}
												className="text-2xs hover:underline"
												style={{ color: theme.colors.textDim }}
											>
												Load earlier messages
											</button>
										</div>
									) : (
										<div
											className="flex items-center justify-center gap-2 py-3 text-xs"
											style={{ color: theme.colors.textDim }}
										>
											{historyBackfill.error}
											<button
												onClick={historyBackfill.loadEarlier}
												className="underline hover:opacity-80 transition-opacity"
												style={{ color: theme.colors.textMain }}
											>
												Retry
											</button>
										</div>
									))}
								{!historyBackfill.isLoading &&
									!historyBackfill.error &&
									historyBackfill.reachedStart && (
										<div
											className="flex items-center justify-center py-3 text-xs"
											style={{ color: theme.colors.textDim }}
										>
											Beginning of conversation
										</div>
									)}
							</div>
						)}
						{/* Log entries - keyed by conversation so switching agents/tabs detaches
						    the whole subtree in a single removeChild instead of N sibling removals. */}
						<div data-transcript-rows key={`${session.id}-${activeTabId ?? ''}`}>
							{(() => {
								const renderLogItem = (
									log: LogEntry,
									visibleIndex: number,
									thinkingDurationMs?: number,
									inlineThinking = false
								) => {
									// Absolute index into filteredLogs - sibling lookups (echo stripping)
									// and jump-to-message targeting must not see the window offset.
									const index = logStartIndex + visibleIndex;
									// Studio's notice above the message box is telling this failure now.
									if (
										studio &&
										!isArchivedConversation(session) &&
										log.agentError &&
										log.agentError.timestamp === activeTab?.agentError?.timestamp
									) {
										return null;
									}
									if (pendingRowIds?.has(log.id)) {
										return <DeferredLogRow key={log.rowKey ?? log.id} log={log} index={index} />;
									}
									return (
										<LogItem
											key={log.rowKey ?? log.id}
											log={log}
											index={index}
											isTerminal={isTerminal}
											isAIMode={isAIMode}
											theme={theme}
											fontFamily={fontFamily}
											maxOutputLines={maxOutputLines}
											lastUserCommand={undefined}
											isExpanded={expandedLogs.has(log.id)}
											onToggleExpanded={toggleExpanded}
											subagentLogs={childrenByParentId.get(log.id)}
											localFilterQuery={localFilters.get(log.id) || ''}
											filterMode={filterModes.get(log.id) || DEFAULT_FILTER_MODE}
											activeLocalFilter={activeLocalFilter}
											onToggleLocalFilter={toggleLocalFilter}
											onSetLocalFilterQuery={setLocalFilterQuery}
											onSetFilterMode={setFilterModeForLog}
											onClearLocalFilter={clearLocalFilter}
											deleteConfirmLogId={deleteConfirmLogId}
											onDeleteLog={onDeleteLog}
											onSetDeleteConfirmLogId={setDeleteConfirmLogId}
											scrollContainerRef={scrollContainerRef}
											setLightboxImage={setLightboxImage}
											copyToClipboard={copyToClipboard}
											ansiConverter={ansiConverter}
											markdownEditMode={markdownEditMode}
											onToggleMarkdownEditMode={toggleMarkdownEditMode}
											onReplayMessage={onReplayMessage}
											onForkConversation={onForkConversation}
											isPinned={pinnedRowIds?.has(log.id) ?? false}
											onTogglePin={readOnly ? undefined : handleTogglePin}
											onShowPins={handleShowPins}
											sessionId={session.id}
											onSessionRecover={onSessionRecover}
											isRecoveringSession={isRecoveringSession}
											sessionRecoveryError={sessionRecoveryError}
											fileTree={fileTree}
											cwd={cwd}
											projectRoot={projectRoot}
											onFileClick={onFileClick}
											sshRemoteId={
												session.sessionSshRemoteConfig?.enabled
													? (session.sessionSshRemoteConfig?.remoteId ?? undefined)
													: undefined
											}
											onShowErrorDetails={onShowErrorDetails}
											onSaveToFile={readOnly ? undefined : handleSaveToFile}
											ghCliAvailable={ghCliAvailable}
											onPublishGist={onPublishMessageGist}
											publishedGistUrl={publishedGists[log.id]?.gistUrl}
											bionifyReadingMode={globalBionifyReadingMode}
											bionifyIntensity={globalBionifyIntensity}
											bionifyAlgorithm={globalBionifyAlgorithm}
											userMessageAlignment={userMessageAlignment}
											responseDurationMs={responseDurationByLogId.get(log.id)}
											showTurnProvider={providerPillLogIds.has(log.id)}
											showSender={showSender}
											steerRunContinues={steerJoinsRunningTurn(visibleLogs[visibleIndex + 1])}
											refusalSideStepRow={refusalSideStepRowById.get(log.id)}
											awaitsApproval={log.id === heldCallId}
											// Codex's assistant directives are Codex's own emitting
											// convention, so the same string from another provider is a
											// message about the format. The tab comes from the resolved
											// `activeTab` rather than `session.activeTabId`, which can
											// still name a hidden consult tab - the transcript below is
											// drawing `activeTab`'s logs, so that is the conversation a
											// chip in them belongs to.
											codexDirectives={log.turnProvider === 'codex'}
											codexFollowupTabId={activeTab?.id}
											isClaudeCode={log.turnProvider === 'claude-code'}
											isAdaptiveMode={claudeTokenMode === 'dynamic'}
											showProviderModePill={showProviderModePill}
											chatRawTextKeys={chatRawTextKeys}
											isStreamingThinking={
												log.source === 'thinking' &&
												activeTab?.state === 'busy' &&
												visibleIndex === visibleLogs.length - 1
											}
											thinkingDurationMs={thinkingDurationMs}
											inlineThinking={inlineThinking}
										/>
									);
								};

								if (studioRenderBlocks) {
									return studioRenderBlocks.map((block) => {
										if (block.kind === 'single') {
											return renderLogItem(block.log, block.visibleIndex, block.thinkingDurationMs);
										}
										// With tools hidden the group is already a Thought disclosure.
										// Keep individual log anchors, not a second set of disclosures.
										return (
											<StudioTurnActivityFold
												key={block.key}
												logs={block.logs}
												isRunning={block.isRunning}
												durationMs={block.durationMs}
												onToggled={() => {
													if (scrollContainerRef.current) drawInView(scrollContainerRef.current);
												}}
												onPeek={drawRows}
											>
												{block.items.map((item) =>
													renderLogItem(
														item.log,
														item.visibleIndex,
														item.thinkingDurationMs,
														block.inlineThinking
													)
												)}
											</StudioTurnActivityFold>
										);
									});
								}

								return visibleLogs.map((log, visibleIndex) => renderLogItem(log, visibleIndex));
							})()}
						</div>

						{/* Studio: a fresh AI tab greets instead of showing an empty pane. */}
						{studio &&
							session.inputMode === 'ai' &&
							!isConversationLoading &&
							!transcriptParked &&
							filteredLogs.length === 0 &&
							!session.executionQueue?.length && (
								<StudioEmptyState
									theme={theme}
									sessionId={session.id}
									tabId={activeTab?.id}
									sshRemoteId={pathPickerRemoteId(session)}
									isConversation={isConversationSession(session)}
									canChangeFolder={
										isConversationSession(session) &&
										activeLogs.length === 0 &&
										!activeTab?.agentSessionId
									}
									agentName={session.name ?? ''}
									toolType={session.toolType}
									cwd={session.cwd}
									onReview={onReviewChanges}
								/>
							)}

						{/* Studio: the active tab's progress, inline at the end of the
						    transcript (the busy tab above the composer then only shows
						    work elsewhere). A request is docked there instead (StudioRequestDock). */}
						{studio && session.inputMode === 'ai' && (
							<>
								{/* A step that runs is its own progress line, with its own time. */}
								{activeTab?.state === 'busy' &&
									!requestId &&
									!(stepIsRunning && !waitingForAnswer) && (
										<StudioWorkingLine
											theme={theme}
											label={
												waitingForAnswer
													? studioWaitingLabel(
															activeLogs,
															isWebDesktop()
																? { computer: thisComputer }
																: windowCtx && !windowCtx.isMainWindow
																	? 'main window'
																	: undefined
														)
													: session.busySource === 'terminal'
														? 'Running command'
														: 'Working'
											}
											waiting={waitingForAnswer}
											startTime={activeTab.thinkingStartTime || session.thinkingStartTime}
										/>
									)}
							</>
						)}
						{studio &&
							onReviewChanges &&
							session.inputMode === 'ai' &&
							activeTab?.state !== 'busy' &&
							activeLogs.length > 0 && (
								<StudioChangesCard
									sessionId={session.id}
									logs={activeLogs}
									onReview={onReviewChanges}
								/>
							)}

						{/* Live inline working state (steps card + shimmering status + elapsed timer) */}
						{activeTurnWorkingState && (
							<WorkingStatePanel
								key={`${session.id}:${activeTab?.id ?? ''}:${activeTurnWorkingState.startTime}`}
								workingState={activeTurnWorkingState}
								theme={theme}
							/>
						)}

						{/* Queued items section - filtered to active tab */}
						{session.executionQueue && session.executionQueue.length > 0 && (
							<QueuedItemsList
								executionQueue={session.executionQueue}
								theme={theme}
								onRemoveQueuedItem={onRemoveQueuedItem}
								onTogglePauseQueuedItem={onTogglePauseQueuedItem}
								onMergeQueuedItem={onMergeQueuedItem}
								onEditQueuedItem={onEditQueuedItem}
								onReorderItems={handleReorderQueuedItems}
								onForceSendQueuedItem={onForceSendQueuedItem}
								forcedParallelEnabled={forcedParallelEnabled}
								getForceSendContext={getForceSendContext}
								getSteerContext={getSteerContext}
								onSteerQueuedItem={onSteerQueuedItem}
								onStopAndSendQueuedItem={
									studio && activeTab?.state === 'busy'
										? (itemId) => void stopTurnAndSendQueued(session.id, itemId)
										: undefined
								}
								onResumeQueue={
									studio && activeTab && activeTab.state !== 'busy'
										? () => resumeQueue(session.id, activeTab.id)
										: undefined
								}
								shortcutEnabled={forceSendShortcutEnabled}
								activeTabId={activeTabId || undefined}
								onOpenLightbox={setLightboxImage}
								waitingNote={comeHomeWait}
							/>
						)}
					</div>

					{/* End ref for scrolling - always rendered so the jump works even when busy.
					    LOAD-BEARING: this marker MUST stay a direct child of the scroll container
					    (the overflow-y-auto element above), NOT nested inside the contentRef wrapper.
					    useMainKeyboardHandler's Cmd+Shift+J "Jump to Bottom" resolves the scroll target
					    via logsEndRef.current.parentElement, so if you wrap this marker in another
					    subtree parentElement lands on an unscrollable element and it silently no-ops. */}
					<div ref={logsEndRef} />
				</div>

				{/* Scroll-to-bottom / auto-scroll resume (AI mode only) */}
				{session.inputMode === 'ai' && filteredLogs.length > 0 && !isAtBottom && (
					<ScrollToBottomButton
						theme={theme}
						// The side away from the user's own messages.
						placement={userMessageAlignment === 'right' ? 'left' : 'right'}
						isAutoScrollActive={isAutoScrollActive}
						hasNewMessages={hasNewMessages}
						newMessageCount={newMessageCount}
						onClick={scrollToBottomAndResume}
					/>
				)}

				{studio && session.inputMode === 'ai' && tabQueue.length > 0 && (
					<StudioQueueJump
						key={derivationLruKey}
						theme={theme}
						items={tabQueue}
						scrollerRef={scrollContainerRef}
						onJump={scrollToBottomAndResume}
					/>
				)}

				{/* Copy flash now rendered globally by <CenterFlash /> */}

				{selectionMenu &&
					createPortal(
						<TerminalSelectionContextMenu
							menu={selectionMenu}
							theme={theme}
							onDismiss={closeSelectionMenu}
							onQuote={handleQuoteSelection}
							onCopy={copyToClipboard}
						/>,
						document.body
					)}

				{/* Save Markdown Modal */}
				{saveModalContent !== null && (
					<SaveMarkdownModal
						theme={theme}
						content={saveModalContent}
						onClose={() => setSaveModalContent(null)}
						defaultFolder={cwd || session.cwd || ''}
						sshRemoteId={pathPickerRemoteId(session)}
						onFileSaved={onFileSaved}
						onOpenInTab={onOpenInTab}
					/>
				)}
			</div>
		);
	})
);

TerminalOutput.displayName = 'TerminalOutput';
