import React, {
	useState,
	useEffect,
	useLayoutEffect,
	useCallback,
	useMemo,
	useRef,
	forwardRef,
	useImperativeHandle,
} from 'react';
import { Search, X, ArrowUp } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import type { Theme, HistoryEntry, HistoryEntryType } from '../../types';
import type { FileNode } from '../../types/fileTree';
import {
	ActivityGraph,
	HistoryEntryItem,
	HistoryFilterToggle,
	HistoryStatsBar,
	HISTORY_FEED_PAGE_SIZE,
	UNIFIED_HISTORY_FILTERS_KEY,
	bucketCountForLookback,
	useHistoryFeedView,
	resolveInitialHistoryFilters,
	savePersistedHistoryFilters,
} from '../History';
import type { PrecomputedGraphBucket } from '../History/ActivityGraph';
import type { HistoryStats } from '../History';
import { HistoryDetailModal } from '../HistoryDetailModal';
import { useDebouncedValue } from '../../hooks/utils/useThrottle';
import { useHistoryPagination } from '../../hooks/history/useHistoryPagination';
import type { PaginatedPage } from '../../hooks/history/useHistoryPagination';
import { useVisibleHistoryEntryTypes } from '../../hooks/history/useVisibleHistoryEntryTypes';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { HistoryGroupFilter } from './HistoryGroupFilter';
import type { TabFocusHandle } from './OverviewTab';
import { lookbackHoursToDays } from './lookback';
import { logger } from '../../utils/logger';
import { isTextEntryTarget } from '../../utils/messageScrollNavigation';
import { trackShortcutUsage } from '../../utils/shortcutTracking';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { createHistorySearchMatcher, visibleHistoryEntryTypes } from '../../../shared/history';
import { agentIdsInGroups } from '../../../shared/groupHierarchy';
import type { UnifiedHistoryEntry } from '../../../shared/directorNotesTypes';
import type { ResumeSessionOptions } from '../../hooks/agent/useAgentSessionManagement';

/** Typing pause before a search query goes to the main process. */
const SEARCH_DEBOUNCE_MS = 250;

export interface UnifiedHistoryTabProps {
	theme: Theme;
	/** Resume the selected record under its recorded owner; only true confirms success. */
	onResumeSession?: (
		sourceSessionId: string,
		agentSessionId: string,
		sessionName?: string,
		projectPath?: string,
		opts?: ResumeSessionOptions,
		/** Recheck before navigation/closing after an asynchronous resume. */
		isCurrent?: () => boolean
	) => boolean | void | Promise<boolean | void>;
	/** Director Notes parks inactive tabs without unmounting them. */
	isActive?: boolean;
	fileTree?: FileNode[];
	cwd?: string;
	projectRoot?: string;
	onFileClick?: (path: string) => void;
	/** Lookback window in hours, lifted to the parent so the modal title can reflect it. null = All time. */
	lookbackHours: number | null;
	onLookbackChange: (hours: number | null) => void;
}

export const UnifiedHistoryTab = forwardRef<TabFocusHandle, UnifiedHistoryTabProps>(
	function UnifiedHistoryTab(
		{
			theme,
			onResumeSession,
			isActive = true,
			fileTree,
			cwd,
			projectRoot,
			onFileClick,
			lookbackHours,
			onLookbackChange,
		},
		ref
	) {
		const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
		const [relayCount, setRelayCount] = useState<number | undefined>(undefined);
		const visibleTypes = useVisibleHistoryEntryTypes(relayCount);

		const [activeFilters, setActiveFilters] = useState<Set<HistoryEntryType>>(() =>
			resolveInitialHistoryFilters(UNIFIED_HISTORY_FILTERS_KEY, maestroCueEnabled)
		);

		// Stable, ordered array of the active types. Pushed to the server so
		// pagination operates over the *filtered* dataset - otherwise the
		// 100-entry page can be all one type (e.g. CUE heartbeats), and
		// deselecting that type would empty the visible list even though
		// thousands of other-typed entries exist deeper in history. Memoized
		// so its identity only changes when the selection actually changes,
		// which is what resets the pagination window below. RELAY is judged on the
		// selection alone: its pill can appear after the graph loads, and that must
		// not reload the list.
		const activeFilterArray = useMemo<HistoryEntryType[]>(
			() =>
				visibleHistoryEntryTypes({ cue: maestroCueEnabled, relay: true }).filter((t) =>
					activeFilters.has(t)
				),
			[maestroCueEnabled, activeFilters]
		);
		/** At least one entry type is switched off, so the list is narrowed. */
		const hasNarrowingTypeFilter = visibleTypes.some((type) => !activeFilters.has(type));
		const [detailModalEntry, setDetailModalEntry] = useState<UnifiedHistoryEntry | null>(null);
		const [historyStats, setHistoryStats] = useState<HistoryStats | null>(null);
		const [searchExpanded, setSearchExpanded] = useState(false);
		// Phone: the activity graph gets its own row. Beside the search button and
		// three filter pills it was squeezed to ~50px, and its two axis labels
		// ("Sep 5", "Now") printed on top of each other.
		const phone = usePhoneLayout();
		const [searchQuery, setSearchQuery] = useState('');
		// The search runs in the main process over the whole lookback window,
		// before pagination. Filtering the loaded page here only ever saw the
		// newest 100 rows, so anything older came back "No entries matching".
		const debouncedSearch = useDebouncedValue(searchQuery.trim(), SEARCH_DEBOUNCE_MS);
		const searchMatcher = useMemo(() => createHistorySearchMatcher(searchQuery), [searchQuery]);

		// Left Bar groups the whole view is narrowed to; none means every agent.
		// The selector returns one string so that only a change of membership
		// reloads the history, not every write to the session store.
		const [groupIds, setGroupIds] = useState<string[]>([]);
		const agentIdsKey = useSessionStore((s) =>
			groupIds.length === 0
				? null
				: agentIdsInGroups(groupIds, s.groups, s.sessions).sort().join('\n')
		);
		const agentIds = useMemo(
			() => (agentIdsKey === null ? undefined : agentIdsKey.split('\n').filter(Boolean)),
			[agentIdsKey]
		);

		// Pre-computed graph buckets from backend (covers all entries in
		// the lookback window - server-cached). Independent from the
		// paginated entry list below.
		const [graphBuckets, setGraphBuckets] = useState<PrecomputedGraphBucket[] | undefined>(
			undefined
		);
		const [graphRange, setGraphRange] = useState<{ start: number; end: number } | undefined>(
			undefined
		);

		const listRef = useRef<HTMLDivElement>(null);
		const searchInputRef = useRef<HTMLInputElement>(null);

		// Page loader for the shared pagination hook. Memoized on
		// `lookbackHours`, the search and the groups so changing any resets the window
		// (the hook re-runs its initial load when this identity changes).
		// Side effect: keeps `historyStats` in sync from the same IPC
		// response so we don't fan out to a second call.
		const loadPage = useCallback(
			async (offset: number, limit: number): Promise<PaginatedPage<UnifiedHistoryEntry>> => {
				const result = await window.maestro.directorNotes.getUnifiedHistory({
					lookbackDays: lookbackHoursToDays(lookbackHours),
					filter: activeFilterArray,
					limit,
					offset,
					search: debouncedSearch || undefined,
					agentIds,
				});
				if (result.stats) {
					setHistoryStats(result.stats);
				}
				return {
					entries: result.entries as UnifiedHistoryEntry[],
					hasMore: result.hasMore,
					total: result.total,
				};
			},
			[lookbackHours, activeFilterArray, debouncedSearch, agentIds]
		);

		const getEntryId = useCallback((entry: UnifiedHistoryEntry) => entry.id, []);

		const {
			entries,
			startOffset,
			totalCount: totalEntries,
			isLoading,
			isLoadingMore,
			isJumping,
			isAtTop,
			loadMoreOlder,
			jumpToOffset,
			jumpToTop,
			prependLiveEntry,
		} = useHistoryPagination<UnifiedHistoryEntry>({
			pageSize: HISTORY_FEED_PAGE_SIZE,
			loadPage,
			getEntryId,
		});

		// --- Live agent activity from Zustand (primitive selectors for efficient re-renders) ---
		const activeAgentCount = useSessionStore(
			(s) =>
				s.sessions.filter(
					(sess) => sess.state === 'busy' && (!agentIds || agentIds.includes(sess.id))
				).length
		);
		const totalQueuedItems = useSessionStore((s) =>
			s.sessions.reduce(
				(sum, sess) =>
					agentIds && !agentIds.includes(sess.id) ? sum : sum + (sess.executionQueue?.length || 0),
				0
			)
		);

		// Merge live counts into history stats for the stats bar
		const enrichedStats = useMemo<HistoryStats | null>(() => {
			if (!historyStats) return null;
			return {
				...historyStats,
				activeAgentCount,
				totalQueuedItems,
			};
		}, [historyStats, activeAgentCount, totalQueuedItems]);

		// --- Real-time streaming of new history entries ---
		const pendingEntriesRef = useRef<UnifiedHistoryEntry[]>([]);
		const rafIdRef = useRef<number | null>(null);

		// Stable ref for session names - avoids making the streaming effect depend on session state
		const sessionsRef = useRef(useSessionStore.getState().sessions);
		useEffect(() => {
			return useSessionStore.subscribe((s) => {
				sessionsRef.current = s.sessions;
			});
		}, []);

		useImperativeHandle(
			ref,
			() => ({
				focus: () => listRef.current?.focus(),
				onEscape: () => {
					if (searchExpanded) {
						setSearchExpanded(false);
						setSearchQuery('');
						setGroupIds([]);
						listRef.current?.focus();
						return true;
					}
					return false;
				},
			}),
			[searchExpanded]
		);

		// Fetch the graph aggregate for the current lookback. Cached
		// server-side keyed by (bucketCount, lookback, composite mtime+size
		// of every session history file). Decoupled from `loadPage` so the
		// graph refreshes independently of pagination.
		const refreshGraphData = useCallback(async () => {
			try {
				const data = await window.maestro.directorNotes.getGraphData(
					bucketCountForLookback(lookbackHours),
					lookbackHours,
					agentIds
				);
				setGraphBuckets(data.buckets);
				setGraphRange({ start: data.earliestTimestamp, end: data.latestTimestamp });
				setRelayCount(data.relayCount);
			} catch (error) {
				logger.error('Failed to load unified graph data:', undefined, error);
				setGraphBuckets(undefined);
				setGraphRange(undefined);
				setRelayCount(undefined);
			}
		}, [lookbackHours, agentIds]);

		useEffect(() => {
			refreshGraphData();
		}, [refreshGraphData]);

		// Auto-focus the list after a load completes, unless the user is typing in
		// the search box or the group picker: each new query is a load of its own.
		useEffect(() => {
			if (!isLoading && !isTextEntryTarget(document.activeElement)) {
				listRef.current?.focus();
			}
		}, [isLoading]);

		// Lookback change - the hook reloads the entry list automatically
		// when its `loadPage` identity changes (loadPage is memoized on
		// `lookbackHours`). We just clear stats so the bar reflects the new
		// scope until the next response lands.
		const handleLookbackChange = useCallback(
			(hours: number | null) => {
				onLookbackChange(hours);
				setHistoryStats(null);
			},
			[onLookbackChange]
		);

		// Filter entries client-side
		const filteredEntries = useMemo(() => {
			return entries.filter((entry) => {
				if (!activeFilters.has(entry.type)) return false;
				// The server already searched every page it returns. This pass
				// covers live entries prepended while a search is open, and the
				// debounce gap while a new query is in flight.
				if (searchMatcher && !searchMatcher(entry)) return false;
				return true;
			});
		}, [entries, activeFilters, searchMatcher]);

		// Persist the selection so it survives modal close and app restart.
		useEffect(() => {
			savePersistedHistoryFilters(UNIFIED_HISTORY_FILTERS_KEY, activeFilters);
		}, [activeFilters]);

		// Capture the selected record itself. Native IDs may collide across owners,
		// accounts and hosts, and current agent settings cannot label old history.
		const resumeRequestRef = useRef(0);
		const handleResumeEntry = useCallback(
			async (entry: UnifiedHistoryEntry): Promise<boolean> => {
				const request = ++resumeRequestRef.current;
				const isCurrent = () => resumeRequestRef.current === request;
				if (!onResumeSession || !isActive || !entry.agentSessionId) return false;
				if (!entry.sourceSessionId) {
					notifyCenterFlash({
						message: 'The recorded owner of this history entry is unavailable',
						color: 'yellow',
					});
					return false;
				}
				const resumed = await onResumeSession(
					entry.sourceSessionId,
					entry.agentSessionId,
					entry.sessionName,
					entry.projectPath,
					{
						targetSessionId: entry.sourceSessionId,
						nativeSessionBinding: entry.nativeSessionBinding
							? structuredClone(entry.nativeSessionBinding)
							: undefined,
					},
					isCurrent
				);
				return resumed === true && isCurrent();
			},
			[onResumeSession, isActive]
		);

		const handleSelectAlternate = useCallback(
			(entry: UnifiedHistoryEntry) => {
				if (!entry.agentSessionId) {
					notifyCenterFlash({
						message: 'No session recorded for this entry',
						color: 'yellow',
					});
					return;
				}
				trackShortcutUsage('historyJumpToSession');
				void handleResumeEntry(entry);
			},
			[handleResumeEntry]
		);

		const getOffsetForTimestamp = useCallback(
			(timestampMs: number) =>
				window.maestro.directorNotes.getOffsetForTimestamp(timestampMs, {
					lookbackDays: lookbackHoursToDays(lookbackHours),
					filter: activeFilterArray,
					agentIds,
				}),
			[lookbackHours, activeFilterArray, agentIds]
		);

		const {
			virtualizer,
			selectedIndex,
			setSelectedIndex,
			listNavHandleKeyDown: listNavKeyDown,
			graphViewportRange,
			setGraphViewportRange,
			handleScroll,
			handleGraphBarClick,
			toggleFilter,
			scheduleGraphRefresh,
		} = useHistoryFeedView<UnifiedHistoryEntry>({
			entries: filteredEntries,
			listRef,
			isLoading,
			loadMoreOlder,
			jumpToOffset,
			getOffsetForTimestamp,
			onSelectEntry: setDetailModalEntry,
			onSelectAlternate: onResumeSession ? handleSelectAlternate : undefined,
			maestroCueEnabled,
			setActiveFilters,
			refreshGraphData,
		});

		useLayoutEffect(() => {
			return () => {
				// A late result must not close a newer selection or a parked history tab.
				// Not keyed on the entry list: live entries stream in constantly (Cue writes
				// most of them), and a list refresh must not refuse a jump already in flight.
				resumeRequestRef.current++;
			};
		}, [detailModalEntry, selectedIndex, isActive]);

		// Reset viewport indicator when filters or lookback change
		useEffect(() => {
			setGraphViewportRange(undefined);
		}, [activeFilters, searchQuery, lookbackHours, agentIds, setGraphViewportRange]);

		useEffect(() => {
			const flushPending = () => {
				rafIdRef.current = null;
				const batch = pendingEntriesRef.current;
				if (batch.length === 0) return;
				pendingEntriesRef.current = [];

				const seen = new Set<string>();
				const uniqueBatch: UnifiedHistoryEntry[] = [];
				for (const entry of batch) {
					if (!seen.has(entry.id)) {
						seen.add(entry.id);
						uniqueBatch.push(entry);
					}
				}

				let newAuto = 0;
				let newUser = 0;
				let newCue = 0;
				let newAgent = 0;
				let prepended = 0;
				for (const entry of uniqueBatch) {
					if (entry.type === 'AUTO') newAuto++;
					else if (entry.type === 'USER') newUser++;
					else if (entry.type === 'CUE') newCue++;
					else if (entry.type === 'AGENT') newAgent++;
					if (prependLiveEntry(entry)) prepended++;
				}

				if (newAuto > 0 || newUser > 0 || newCue > 0 || newAgent > 0) {
					setHistoryStats((prevStats) => {
						if (!prevStats) return prevStats;
						return {
							...prevStats,
							autoCount: prevStats.autoCount + newAuto,
							userCount: prevStats.userCount + newUser,
							cueCount: (prevStats.cueCount ?? 0) + newCue,
							agentEntryCount: (prevStats.agentEntryCount ?? 0) + newAgent,
							totalCount: prevStats.totalCount + newAuto + newUser + newCue + newAgent,
						};
					});
				}

				if (prepended > 0) {
					scheduleGraphRefresh();
				}
			};

			const cleanup = window.maestro.directorNotes.onHistoryEntryAdded(
				(rawEntry, sourceSessionId) => {
					if (agentIds && !agentIds.includes(sourceSessionId)) return;
					if (lookbackHours !== null) {
						const cutoff = Date.now() - lookbackHours * 60 * 60 * 1000;
						if (rawEntry.timestamp < cutoff) return;
					}

					const enriched = {
						...rawEntry,
						sourceSessionId,
						agentName: sessionsRef.current.find((s) => s.id === sourceSessionId)?.name,
					} as UnifiedHistoryEntry;

					pendingEntriesRef.current.push(enriched);

					if (rafIdRef.current === null) {
						rafIdRef.current = requestAnimationFrame(flushPending);
					}
				}
			);

			return () => {
				cleanup();
				if (rafIdRef.current !== null) {
					cancelAnimationFrame(rafIdRef.current);
				}
				pendingEntriesRef.current = [];
			};
		}, [lookbackHours, agentIds, prependLiveEntry, scheduleGraphRefresh]);

		// Search toggle
		const openSearch = useCallback(() => {
			setSearchExpanded(true);
			requestAnimationFrame(() => searchInputRef.current?.focus());
		}, []);

		const closeSearch = useCallback(() => {
			setSearchExpanded(false);
			setSearchQuery('');
			setGroupIds([]);
			listRef.current?.focus();
		}, []);

		const handleKeyDown = useCallback(
			(e: React.KeyboardEvent) => {
				// Cmd/Ctrl+F to open search
				if ((e.metaKey || e.ctrlKey) && e.key === 'f' && !e.shiftKey) {
					e.preventDefault();
					e.stopPropagation();
					trackShortcutUsage('searchDirectorNotes');
					if (searchExpanded) {
						searchInputRef.current?.focus();
						searchInputRef.current?.select();
					} else {
						openSearch();
					}
					return;
				}
				listNavKeyDown(e);
			},
			[listNavKeyDown, searchExpanded, openSearch]
		);

		const openDetailModal = useCallback(
			(entry: HistoryEntry, index: number) => {
				setSelectedIndex(index);
				setDetailModalEntry(entry as UnifiedHistoryEntry);
			},
			[setSelectedIndex]
		);

		const closeDetailModal = useCallback(() => {
			setDetailModalEntry(null);
			listRef.current?.focus();
		}, []);

		return (
			<div className="flex flex-col h-full p-4">
				{/* Search bar and group filter (above filter row) */}
				{searchExpanded && (
					<div className="flex flex-wrap items-center gap-2 mb-2">
						<div
							className="flex flex-1 basis-64 min-w-0 items-center gap-2 px-3 py-1.5 rounded-full border"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.accent + '40',
							}}
						>
							<Search
								className="w-3.5 h-3.5 flex-shrink-0"
								style={{ color: theme.colors.accent }}
							/>
							<input
								ref={searchInputRef}
								type="text"
								value={searchQuery}
								onChange={(e) => setSearchQuery(e.target.value)}
								placeholder="Search summaries, responses, tab and agent names..."
								className="flex-1 bg-transparent outline-none text-xs"
								style={{ color: theme.colors.textMain }}
								autoFocus
							/>
							{searchQuery && (
								<span
									className="text-2xs font-mono whitespace-nowrap flex-shrink-0"
									style={{ color: theme.colors.textDim }}
								>
									{/* Matches across the whole window, not just the loaded page */}
									{totalEntries}
								</span>
							)}
							<button
								onClick={closeSearch}
								className="p-0.5 rounded hover:bg-white/10 transition-colors flex-shrink-0"
								title="Close search (Esc)"
							>
								<X className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
							</button>
						</div>
						<HistoryGroupFilter theme={theme} groupIds={groupIds} onChange={setGroupIds} />
					</div>
				)}

				{/* Header: Search icon + Filters + Activity Graph */}
				<div className={`flex items-start gap-3 mb-4 ${phone ? 'flex-wrap' : ''}`}>
					<button
						onClick={openSearch}
						className="flex-shrink-0 p-1.5 rounded-full transition-colors hover:bg-white/10"
						title={`Search entries (${formatShortcutKeys(['Meta', 'f'], '')})`}
						style={{ color: searchExpanded ? theme.colors.accent : theme.colors.textDim }}
					>
						<Search className="w-4 h-4" />
					</button>
					<HistoryFilterToggle
						activeFilters={activeFilters}
						onToggleFilter={toggleFilter}
						theme={theme}
						visibleTypes={visibleTypes}
					/>
					{/* On a phone the graph wraps onto its own full-width line. */}
					<div className={phone ? 'basis-full flex min-w-0' : 'contents'}>
						<ActivityGraph
							entries={[]}
							theme={theme}
							lookbackHours={lookbackHours}
							onLookbackChange={handleLookbackChange}
							precomputedBuckets={graphBuckets}
							precomputedRange={graphRange}
							viewportRange={graphViewportRange}
							alwaysShowViewportLabel
							onBarClick={handleGraphBarClick}
							activeFilters={activeFilters}
						/>
					</div>
					{/* Entry count badge - shows window position when jumped, total otherwise */}
					{!isLoading && totalEntries > 0 && (
						<span
							className="text-2xs font-mono whitespace-nowrap flex-shrink-0 mt-1"
							style={{ color: theme.colors.textDim }}
						>
							{!isAtTop
								? `${startOffset + 1}-${startOffset + entries.length}/${totalEntries}`
								: entries.length < totalEntries
									? `${entries.length}/${totalEntries}`
									: `${totalEntries}`}
						</span>
					)}
					{/* Back-to-top affordance - only visible after a jump */}
					{!isAtTop && !isJumping && (
						<button
							onClick={() => void jumpToTop()}
							className="flex-shrink-0 p-1.5 rounded-full transition-colors hover:bg-white/10 mt-0.5"
							title="Back to most recent"
							style={{ color: theme.colors.accent }}
						>
							<ArrowUp className="w-3.5 h-3.5" />
						</button>
					)}
				</div>

				{/* Entry list with infinite scroll */}
				<div
					ref={listRef}
					className="flex-1 overflow-y-auto outline-none scrollbar-thin"
					tabIndex={0}
					onKeyDown={handleKeyDown}
					onScroll={handleScroll}
				>
					{/* Stats bar - scrolls with entries */}
					{!isLoading && enrichedStats && enrichedStats.totalCount > 0 && (
						<HistoryStatsBar stats={enrichedStats} theme={theme} />
					)}

					{isLoading ? (
						<div className="text-center py-8 text-xs" style={{ color: theme.colors.textDim }}>
							Loading history...
						</div>
					) : filteredEntries.length === 0 ? (
						<div className="text-center py-8 text-xs" style={{ color: theme.colors.textDim }}>
							{searchQuery
								? `No entries matching "${searchQuery}" in this lookback window.`
								: activeFilters.size === 0
									? 'No entry types selected. Enable a filter above.'
									: // `filter` is sent to the main process, so `entries` is already
										// net of the pills - an empty list with a pill switched off
										// means "the filter hid everything", not "there is nothing".
										// Since CUE-HISTORY-02 that is the common case: Cue rows come
										// from `cue_events` and are not queried at all when CUE is off.
										entries.length === 0 && !hasNarrowingTypeFilter && !agentIds
										? lookbackHours !== null
											? 'No history entries in this time range. Try expanding the lookback period.'
											: 'No history entries found across any agents.'
										: 'No entries match the current filters.'}
						</div>
					) : (
						<div
							style={{
								height: `${virtualizer.getTotalSize()}px`,
								width: '100%',
								position: 'relative',
							}}
						>
							{virtualizer.getVirtualItems().map((virtualItem) => {
								const entry = filteredEntries[virtualItem.index];
								if (!entry) return null;

								return (
									<div
										key={entry.id || `entry-${virtualItem.index}`}
										data-index={virtualItem.index}
										ref={virtualizer.measureElement}
										style={{
											position: 'absolute',
											top: 0,
											left: 0,
											width: '100%',
											transform: `translateY(${virtualItem.start}px)`,
										}}
									>
										<HistoryEntryItem
											entry={entry}
											index={virtualItem.index}
											isSelected={virtualItem.index === selectedIndex}
											theme={theme}
											onOpenDetailModal={openDetailModal}
											onOpenSessionAsTab={
												onResumeSession ? () => handleResumeEntry(entry) : undefined
											}
											showAgentName
										/>
									</div>
								);
							})}
						</div>
					)}

					{/* Loading more / jump-in-flight indicator */}
					{(isLoadingMore || isJumping) && (
						<div className="flex items-center justify-center py-4 gap-2">
							<Spinner size={14} color={theme.colors.accent} />
							<span className="text-xs" style={{ color: theme.colors.textDim }}>
								{isJumping ? 'Jumping to selected period...' : 'Loading more...'}
							</span>
						</div>
					)}
				</div>

				{/* Detail Modal */}
				{detailModalEntry && (
					<HistoryDetailModal
						theme={theme}
						entry={detailModalEntry}
						onClose={closeDetailModal}
						onResumeSession={
							onResumeSession ? () => handleResumeEntry(detailModalEntry) : undefined
						}
						filteredEntries={filteredEntries}
						currentIndex={selectedIndex}
						onNavigate={(entry, index) => {
							setSelectedIndex(index);
							setDetailModalEntry(entry as UnifiedHistoryEntry);
							virtualizer.scrollToIndex(index, { align: 'center', behavior: 'smooth' });
						}}
						fileTree={fileTree}
						cwd={cwd}
						projectRoot={projectRoot}
						onFileClick={onFileClick}
					/>
				)}
			</div>
		);
	}
);
