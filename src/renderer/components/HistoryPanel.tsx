import {
	resolveHistorySession,
	type TranslatableSession,
} from '../../shared/maestro-lib/translation/session';
import React, {
	useState,
	useEffect,
	useLayoutEffect,
	useRef,
	useCallback,
	useImperativeHandle,
	forwardRef,
	useMemo,
} from 'react';
import { HelpCircle, Search } from 'lucide-react';
import type { Session, Theme, HistoryEntry, HistoryEntryType } from '../types';
import type { FileNode } from '../types/fileTree';
import type {
	ResumeSessionOptions,
	UseAgentSessionManagementReturn,
} from '../hooks/agent/useAgentSessionManagement';
import { HistoryDetailModal } from './HistoryDetailModal';
import { HistoryHelpModal } from './HistoryHelpModal';
import { useHistoryPagination } from '../hooks/history/useHistoryPagination';
import type { PaginatedPage } from '../hooks/history/useHistoryPagination';
import { useExpandedCueGroups } from '../hooks/history/useExpandedCueGroups';
import {
	ActivityGraph,
	HistoryEntryItem,
	HistoryFilterToggle,
	HostSourceFilter,
	LOCAL_HOST_KEY,
	UserSourceFilter,
	DESKTOP_USER_KEY,
	HISTORY_PANEL_FILTERS_KEY,
	HISTORY_FEED_PAGE_SIZE,
	bucketCountForLookback,
	useHistoryFeedView,
	historyPanelFilterKeyForAgent,
	resolveInitialHistoryFilters,
	savePersistedHistoryFilters,
} from './History';
import { isImeComposing } from '../utils/ime';
import type { PrecomputedGraphBucket } from './History/ActivityGraph';
import { useUIStore } from '../stores/uiStore';
import { useSettingsStore } from '../stores/settingsStore';
import { usePeerMirrorStore } from '../stores/peerMirrorStore';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import {
	localHistorySource,
	mirrorHistorySource,
	type HistorySource,
} from './History/historySource';
import { hostedPointer, peerOfHostedPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import { linkedStationRemoteId, useFederationStationStore } from '../services/federationStations';
import { trackShortcutUsage } from '../utils/shortcutTracking';
import { notifyCenterFlash } from '../stores/centerFlashStore';
import { useSessionStore } from '../stores/sessionStore';
import { logger } from '../utils/logger';
import { RIGHT_PANEL_COMPACT_THRESHOLD } from '../constants/rightPanel';
import { readableTextOn } from '../../shared/colorContrast';
import { createHistorySearchMatcher, visibleHistoryEntryTypes } from '../../shared/history';
import { EmptyStatePlaceholder } from './ui/EmptyStatePlaceholder';
import { EscCloseButton } from './ui/EscCloseButton';
import { SemanticMatchLine, SemanticSearchToggle } from './SemanticSearch';
import { useSemanticSearch, useSemanticSearchReady } from '../hooks/localModels';
import type { EmbeddingSourceType } from '../../shared/local-models/embedding-index';
import type { WorkSearchHit } from '../../shared/local-models/work-search';

/** The fields of the agent a History panel shows. A mirrored agent passes a view, never a `Session`. */
export type HistoryPanelAgent = Pick<
	Session,
	'id' | 'cwd' | 'projectRoot' | 'toolType' | 'sessionSshRemoteConfig' | 'liftedTo'
>;

interface HistoryPanelProps {
	session: HistoryPanelAgent;
	/**
	 * Where the entries come from. Default: the desktop's own History of `session`
	 * (`localHistorySource`), or, for a hosted agent (`liftedTo`), its host's
	 * (`mirrorHistorySource`), where its turns are recorded now and its entries are edited.
	 */
	source?: HistorySource;
	theme: Theme;
	onJumpToAgentSession?: (agentSessionId: string) => void;
	onResumeSession?: UseAgentSessionManagementReturn['handleResumeSession'];
	onOpenSessionAsTab?: (
		agentSessionId: string,
		projectPath?: string,
		sessionName?: string,
		opts?: ResumeSessionOptions
	) => Promise<boolean>;
	onOpenAboutModal?: () => void; // For opening About/achievements panel from history entries
	// File linking props for history detail modal
	fileTree?: FileNode[];
	onFileClick?: (path: string) => void;
}

export interface HistoryPanelHandle {
	focus: () => void;
	refreshHistory: () => void;
}

// Module-level LRU storage for scroll positions (persists across session switches)
const MAX_SCROLL_POSITION_CACHE_ENTRIES = 200;
const scrollPositionCache = new Map<string, number>();

/** What the panel's semantic mode searches: this agent's History and nothing else. */
const HISTORY_SEMANTIC_SOURCES: readonly EmbeddingSourceType[] = ['history'];

/** Most entries a semantic search lists. Past this a match is too loose to be useful. */
const HISTORY_SEMANTIC_LIMIT = 30;

/** Lines of matched text shown inside a semantic hit's card. */
const SEMANTIC_MATCH_LINES = 3;

/**
 * Height the match line adds to a row's estimate: its clamped lines plus the
 * gap above them. An upper bound, like the row estimate itself, so measuring
 * only ever shrinks a row.
 */
const SEMANTIC_MATCH_LINE_HEIGHT = SEMANTIC_MATCH_LINES * 20 + 8;

function setCachedScrollPosition(sessionId: string, scrollTop: number): void {
	if (scrollPositionCache.has(sessionId)) {
		scrollPositionCache.delete(sessionId);
	}
	scrollPositionCache.set(sessionId, scrollTop);
	while (scrollPositionCache.size > MAX_SCROLL_POSITION_CACHE_ENTRIES) {
		const oldestKey = scrollPositionCache.keys().next().value;
		if (oldestKey === undefined) break;
		scrollPositionCache.delete(oldestKey);
	}
}

export const HistoryPanel = React.memo(
	forwardRef<HistoryPanelHandle, HistoryPanelProps>(function HistoryPanel(
		{
			session,
			source,
			theme,
			onJumpToAgentSession,
			onResumeSession,
			onOpenSessionAsTab,
			onOpenAboutModal,
			fileTree,
			onFileClick,
		},
		ref
	) {
		const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
		// Collapse repeated Cue triggers into one row. The rollup runs in the
		// main process (SQL over `cue_events`), so flipping this changes the
		// SHAPE of the loaded window and has to reset pagination - which it
		// does by being part of `loadPage`'s identity.
		const groupCueEntries = useSettingsStore((s) => s.groupCueEntries);
		const shortcuts = useSettingsStore((s) => s.shortcuts);
		const rightPanelWidth = useSettingsStore((s) => s.rightPanelWidth);
		const compact = rightPanelWidth < RIGHT_PANEL_COMPACT_THRESHOLD;
		const visibleTypes: HistoryEntryType[] = visibleHistoryEntryTypes(maestroCueEnabled);

		// History source-type filters (USER/AUTO/CUE) are persisted per-agent so
		// each agent keeps its own selection across switches and app restarts.
		// The legacy global key is passed as a fallback so an existing selection
		// carries over the first time an agent is resolved.
		const [activeFilters, setActiveFilters] = useState<Set<HistoryEntryType>>(() =>
			resolveInitialHistoryFilters(
				historyPanelFilterKeyForAgent(session.id),
				maestroCueEnabled,
				HISTORY_PANEL_FILTERS_KEY
			)
		);
		// Tracks which agent `activeFilters` currently belongs to, so switching
		// agents reloads that agent's stored selection (and the mount run is
		// skipped, since useState already initialized from the right key).
		const activeFiltersAgentIdRef = useRef(session.id);
		const [detailModalEntry, setDetailModalEntry] = useState<HistoryEntry | null>(null);
		const detailProvider = useMemo(() => {
			if (detailModalEntry?.provider) return detailModalEntry.provider;
			if (!detailModalEntry?.agentSessionId) return undefined;
			// A Federation peer's mirrored agent carries no local tabs to resolve against.
			const local = session as HistoryPanelAgent & Partial<TranslatableSession>;
			if (!local.aiTabs) return undefined;
			try {
				return resolveHistorySession(local as TranslatableSession, detailModalEntry.agentSessionId)
					.provider;
			} catch {
				return undefined;
			}
		}, [detailModalEntry, session]);
		const [searchFilter, setSearchFilter] = useState('');
		// Whether a text search is running at all - deliberately a BOOLEAN and
		// not the search text, because it feeds `loadPage`'s identity (see
		// `groupCue` there). Keying on the text would reset the pagination
		// window on every keystroke; keying on "is there a term" resets it once
		// when the user starts typing and once when they clear the box.
		const isSearching = searchFilter.length > 0;
		// Semantic mode: the filter box searches this agent's History by MEANING
		// (the embedding index, in main) instead of matching text in the loaded
		// window. The toggle is drawn only while the Semantic search task would
		// answer, and the mode is live only while it is: a source that went away
		// drops the panel back to text filtering rather than leaving it in a mode
		// that can only refuse.
		const semanticReady = useSemanticSearchReady();
		const [semanticMode, setSemanticMode] = useState(false);
		// Source/host filter - null means "All Sources". When set, both the
		// entry list and the activity graph narrow to entries from that host.
		const [selectedHost, setSelectedHost] = useState<string | null>(null);
		// Sender filter - null means "All Senders". Unlike the host filter this
		// one runs purely client-side over the loaded window: there is no
		// server-side aggregate of Web Login accounts to count against, and the
		// picker only appears once the window actually holds more than one
		// sender, so what it offers is exactly what it can narrow.
		const [selectedUser, setSelectedUser] = useState<string | null>(null);
		const searchFilterOpen = useUIStore((s) => s.historySearchFilterOpen);
		const setSearchFilterOpen = useUIStore((s) => s.setHistorySearchFilterOpen);
		const [helpModalOpen, setHelpModalOpen] = useState(false);
		// Lookback selector - drives both the paginated entry list (server-side)
		// and the graph window. The graph data is server-cached per lookback,
		// so flipping between windows is cheap once each has been computed.
		const [graphLookbackHours, setGraphLookbackHours] = useState<number | null>(null);
		// Server-cached graph buckets for the current lookback.
		const [graphBuckets, setGraphBuckets] = useState<PrecomputedGraphBucket[] | undefined>(
			undefined
		);
		const [graphRange, setGraphRange] = useState<{ start: number; end: number } | undefined>(
			undefined
		);
		// Per-host counts from the server-side aggregate. Lookback-aware:
		// flipping the lookback selector triggers a refetch, which updates
		// these. Used by the source picker so the parenthesized counts next
		// to each host name reflect the current window.
		const [graphHostCounts, setGraphHostCounts] = useState<Record<string, number> | undefined>(
			undefined
		);

		const semanticActive = semanticMode && semanticReady && searchFilterOpen;
		const semantic = useSemanticSearch({
			query: searchFilter,
			enabled: semanticActive,
			sourceTypes: HISTORY_SEMANTIC_SOURCES,
			agentId: session.id,
			limit: HISTORY_SEMANTIC_LIMIT,
			includeEntries: true,
		});
		// Entries deleted from the detail view while a semantic result list is up.
		// The list is a snapshot of one search, so a deleted entry would otherwise
		// stay on screen until the query changed.
		const [deletedSemanticIds, setDeletedSemanticIds] = useState<ReadonlySet<string>>(
			() => new Set()
		);
		// The hits as History entries, best match first, and each entry's hit for
		// the score and snippet drawn inside its card.
		const { semanticEntries, semanticHitById } = useMemo(() => {
			const entries: HistoryEntry[] = [];
			const byId = new Map<string, WorkSearchHit>();
			for (const hit of semantic.hits) {
				const entry = hit.history?.entry;
				if (!entry || deletedSemanticIds.has(entry.id) || byId.has(entry.id)) continue;
				entries.push(entry);
				byId.set(entry.id, hit);
			}
			return { semanticEntries: entries, semanticHitById: byId };
		}, [semantic.hits, deletedSemanticIds]);

		const listRef = useRef<HTMLDivElement>(null);
		const searchInputRef = useRef<HTMLInputElement>(null);
		const hasRestoredScroll = useRef<boolean>(false);

		// Reset search filter state when unmounting (e.g., tab switch) to prevent stale store state
		useEffect(() => {
			return () => setSearchFilterOpen(false);
		}, [setSearchFilterOpen]);

		// Page loader for the shared pagination hook. Memoized on
		// `(session.id, session.cwd, graphLookbackHours)` so any of those
		// changes resets the window via the hook's loader-identity reset.
		// Stable shared-context snapshot - only changes when the relevant
		// SSH bits or cwd change. Keeps `loadPage` identity stable across
		// unrelated session field updates so the pagination hook doesn't
		// reset on every render.
		// The source is rebuilt only when what it reads changes, so `loadPage`
		// keeps its identity across unrelated session field updates.
		// With hosted agents switched off, a hosted agent reads its own History, as an SSH agent.
		const hostingOn = useSettingsStore((s) => s.federationHostedAgents === true);
		const pointer = hostedPointer(session, hostingOn);
		const links = useFederationStationStore((state) => state.links);
		const stationRemoteId = usePeerMirrorStore(({ peers }) =>
			pointer ? linkedStationRemoteId(pointer, links, Object.values(peers)) : undefined
		);
		const stationPeerId = usePeerMirrorStore((state) =>
			pointer && stationRemoteId
				? peerOfHostedPointer(pointer, state.peers, stationRemoteId)?.peerId
				: undefined
		);
		const historySource = useMemo(() => {
			if (source) return source;
			const hosted = hostedPointer(session, hostingOn);
			if (hosted) {
				const peerId = stationRemoteId === null ? '' : (stationPeerId ?? hosted.peer);
				return mirrorHistorySource(
					peerId,
					hosted.agentId,
					stationRemoteId ? { remoteId: stationRemoteId } : peerId
				);
			}
			return localHistorySource({
				id: session.id,
				cwd: session.cwd,
				projectRoot: session.projectRoot,
				sessionSshRemoteConfig: session.sessionSshRemoteConfig,
			});
		}, [
			source,
			hostingOn,
			stationPeerId,
			stationRemoteId,
			session.liftedTo,
			session.id,
			session.cwd,
			session.projectRoot,
			session.sessionSshRemoteConfig?.enabled,
			session.sessionSshRemoteConfig?.remoteId,
			session.sessionSshRemoteConfig?.syncHistory,
			session.sessionSshRemoteConfig?.shareHistoryToProjectDir,
			session.sessionSshRemoteConfig?.workingDirOverride,
		]);
		// `projectPath` is what lets the handler merge a non-SSH session's
		// `<projectPath>/.maestro/history/*.jsonl` files (entries written
		// by other Maestro instances pointed at the same project - typically
		// a peer SSH'd into this machine, or vice-versa). Without it, a
		// machine running the agent locally never sees foreign-host entries
		// even when the JSONL files are sitting right there on disk.
		const projectPathForHistory = session.projectRoot || session.cwd || undefined;
		// Bumped when the source says "read again" (a peer's host: a turn ended, the peer
		// reconnected). Being part of `loadPage`'s identity is what makes the pagination hook
		// reload from the top AND drop a read still in flight, whose answer is older. A
		// `jumpToTop()` call would be skipped while that read runs.
		const [sourceResetToken, setSourceResetToken] = useState(0);
		const loadPage = useCallback(
			async (offset: number, limit: number): Promise<PaginatedPage<HistoryEntry>> => {
				return historySource.getPage({
					lookbackHours: graphLookbackHours,
					// Type filter runs server-side so the window holds the newest
					// N entries of the selected types. Toggling a filter changes
					// this callback's identity, which the pagination hook treats
					// as a window reset (re-fetches page 0). Without it, a
					// Cue-heavy agent fills the window with CUE and toggling CUE
					// off shows nothing despite USER/AUTO history existing.
					types: [...activeFilters],
					// Host filter also runs server-side, for the same reason as
					// types: the picker counts come from the full-source graph
					// aggregate, so a host whose entries fall outside the loaded
					// page would show "(120)" yet render nothing if filtered only
					// client-side. Changing the host changes this callback's
					// identity, resetting the window to the newest N of that host.
					hostKey: selectedHost,
					// Cue grouping also runs server-side: the panel only ever
					// holds a page of entries, so grouping here would report a
					// page's worth of runs for a trigger that ran thousands of
					// times.
					//
					// A live search turns grouping OFF. Search matches text, and
					// a collapsed row carries the text of exactly one run - its
					// newest - so leaving grouping on would hide every run whose
					// output matched the term unless it happened to be the last
					// one the trigger fired. Serving Cue runs ungrouped while a
					// term is active is what keeps "the filter matches a run
					// inside a collapsed group" from silently losing that run:
					// the run itself is on screen, with its own time and
					// outcome, which is what the user searching for it wanted.
					// Density is not the goal mid-search - drilling down is.
					groupCue: groupCueEntries && !isSearching,
					pagination: { offset, limit },
				});
			},
			[
				historySource,
				sourceResetToken,
				graphLookbackHours,
				activeFilters,
				selectedHost,
				groupCueEntries,
				isSearching,
			]
		);

		// Which collapsed Cue rows are open, and how a row fetches the runs
		// behind it. Bound to the same lookback the grouped read used, so an
		// expander can never show a different set of runs than the row counted.
		const { expandedIds: expandedCueGroupIds, expansion: cueGroupExpansion } = useExpandedCueGroups(
			{
				lookbackHours: graphLookbackHours,
				projectPath: projectPathForHistory,
			}
		);

		const getEntryId = useCallback((entry: HistoryEntry) => entry.id, []);

		const {
			entries: historyEntries,
			totalCount,
			isLoading,
			isLoadingMore,
			isJumping,
			loadMoreOlder,
			jumpToOffset,
			jumpToTop,
			prependLiveEntry,
			mutateEntries,
		} = useHistoryPagination<HistoryEntry>({
			pageSize: HISTORY_FEED_PAGE_SIZE,
			loadPage,
			getEntryId,
		});

		// Fetch graph aggregate for the current lookback. Cached server-side
		// per (sessionId, bucketCount, lookback, source mtime+size).
		const refreshGraphData = useCallback(async () => {
			try {
				const data = await historySource.getGraphData(
					bucketCountForLookback(graphLookbackHours),
					graphLookbackHours
				);
				setGraphBuckets(data.buckets);
				setGraphRange({ start: data.earliestTimestamp, end: data.latestTimestamp });
				setGraphHostCounts(data.hostCounts);
			} catch (error) {
				logger.error('Failed to load history graph data:', undefined, error);
				setGraphBuckets(undefined);
				setGraphRange(undefined);
				setGraphHostCounts(undefined);
			}
		}, [historySource, graphLookbackHours]);

		useEffect(() => {
			refreshGraphData();
		}, [refreshGraphData]);

		// Load persisted graph lookback preference for this session
		useEffect(() => {
			const loadLookbackPreference = async () => {
				const settingsKey = `historyGraphLookback:${session.id}`;
				const saved = await window.maestro.settings.get(settingsKey);
				if (saved !== undefined) {
					// saved could be null (all time) or a number
					setGraphLookbackHours(saved as number | null);
				}
			};
			loadLookbackPreference();
		}, [session.id]);

		// Handler to update lookback hours and persist the preference
		const handleLookbackChange = useCallback(
			(hours: number | null) => {
				setGraphLookbackHours(hours);
				const settingsKey = `historyGraphLookback:${session.id}`;
				window.maestro.settings.set(settingsKey, hours);
			},
			[session.id]
		);

		// Reload the persisted selection when switching agents. Guarded on the
		// agent id so a Cue feature toggle (handled by the effect above) doesn't
		// trigger a reload that would clobber the in-memory selection.
		useEffect(() => {
			if (activeFiltersAgentIdRef.current === session.id) return;
			activeFiltersAgentIdRef.current = session.id;
			setActiveFilters(
				resolveInitialHistoryFilters(
					historyPanelFilterKeyForAgent(session.id),
					maestroCueEnabled,
					HISTORY_PANEL_FILTERS_KEY
				)
			);
		}, [session.id, maestroCueEnabled]);

		// Persist the selection per-agent so it survives view switches and app
		// restart. Keyed off the ref (not session.id) so it writes under the
		// agent `activeFilters` actually belongs to: on an agent switch the
		// reload effect above updates the ref and reloads before this fires,
		// so we never write the previous agent's selection under the new key.
		useEffect(() => {
			savePersistedHistoryFilters(
				historyPanelFilterKeyForAgent(activeFiltersAgentIdRef.current),
				activeFilters
			);
		}, [activeFilters]);

		// Client-side filters applied to the loaded window. Lookback is
		// now server-side (part of the page loader), so it doesn't appear
		// here - entries arriving from the IPC are already inside the
		// window. Type + search + host all stay client-side over loaded pages.
		//
		// In semantic mode the list is the search's hits instead of the loaded
		// window, in score order. The type, host and sender filters still apply;
		// the text match does not, since the hits were already chosen by meaning.
		const searchMatcher = useMemo(() => createHistorySearchMatcher(searchFilter), [searchFilter]);
		const allFilteredEntries = useMemo(() => {
			return (semanticActive ? semanticEntries : historyEntries).filter((entry) => {
				if (!entry || !entry.type) return false;
				if (!activeFilters.has(entry.type)) return false;

				if (selectedHost !== null) {
					const entryHost = entry.hostname ?? LOCAL_HOST_KEY;
					if (entryHost !== selectedHost) return false;
				}

				if (selectedUser !== null) {
					const entryUser = entry.userName ?? DESKTOP_USER_KEY;
					if (entryUser !== selectedUser) return false;
				}

				if (!semanticActive && searchMatcher && !searchMatcher(entry)) return false;

				return true;
			});
		}, [
			historyEntries,
			semanticEntries,
			semanticActive,
			activeFilters,
			searchMatcher,
			selectedHost,
			selectedUser,
		]);

		// Is the user hiding at least one entry type right now? The type filter
		// runs SERVER-side (see `loadPage`), so `totalCount` is already net of
		// it - which means "totalCount === 0" alone cannot tell "this agent has
		// no history" apart from "the pills hid all of it". Without this guard,
		// deselecting the only type an agent has - the CUE pill on an agent
		// whose activity is all Cue runs, now that those rows come from
		// `cue_events` and are withheld server-side when CUE is off - answers
		// "No history yet", which is simply untrue.
		const hasNarrowingTypeFilter = visibleTypes.some((type) => !activeFilters.has(type));

		// Tally hosts. Prefers the server-side aggregate from `getGraphData`
		// (already filtered by the active lookback window and covers the
		// full source, not just the loaded pagination window) and falls
		// back to client-side counting from the loaded window when the
		// server response hasn't arrived yet. Sorted with `LOCAL_HOST_KEY`
		// first, then remote hostnames alphabetically for stable display.
		const hostCounts = useMemo(() => {
			const raw = new Map<string, number>();
			const serverEntries = graphHostCounts ? Object.entries(graphHostCounts) : [];
			if (serverEntries.length > 0) {
				for (const [k, v] of serverEntries) raw.set(k, v);
			} else {
				for (const entry of historyEntries) {
					const key = entry?.hostname ?? LOCAL_HOST_KEY;
					raw.set(key, (raw.get(key) ?? 0) + 1);
				}
			}
			const sorted = new Map<string, number>();
			if (raw.has(LOCAL_HOST_KEY)) sorted.set(LOCAL_HOST_KEY, raw.get(LOCAL_HOST_KEY)!);
			for (const key of [...raw.keys()].filter((k) => k !== LOCAL_HOST_KEY).sort()) {
				sorted.set(key, raw.get(key)!);
			}
			return sorted;
		}, [graphHostCounts, historyEntries]);

		// Clear the host filter if the selected host falls out of the
		// loaded window (e.g. session switch, lookback narrowed).
		useEffect(() => {
			if (selectedHost !== null && !hostCounts.has(selectedHost)) {
				setSelectedHost(null);
			}
		}, [hostCounts, selectedHost]);

		// Tally senders over the loaded window. There is no server-side
		// aggregate to prefer here (unlike hosts), so this is always the
		// client-side count - which is also what the filter narrows, so the
		// parenthesized numbers and the resulting list cannot disagree.
		// `DESKTOP_USER_KEY` sorts first, then accounts alphabetically.
		const { userCounts, userLabels } = useMemo(() => {
			const raw = new Map<string, number>();
			const labels = new Map<string, string>();
			for (const entry of historyEntries) {
				const key = entry?.userName ?? DESKTOP_USER_KEY;
				raw.set(key, (raw.get(key) ?? 0) + 1);
				if (entry?.userName && entry.userDisplayName) {
					labels.set(entry.userName, entry.userDisplayName);
				}
			}
			const sorted = new Map<string, number>();
			if (raw.has(DESKTOP_USER_KEY)) sorted.set(DESKTOP_USER_KEY, raw.get(DESKTOP_USER_KEY)!);
			for (const key of [...raw.keys()].filter((k) => k !== DESKTOP_USER_KEY).sort()) {
				sorted.set(key, raw.get(key)!);
			}
			return { userCounts: sorted, userLabels: labels };
		}, [historyEntries]);

		// Clear the sender filter if the selected sender falls out of the
		// loaded window (e.g. session switch, lookback narrowed).
		useEffect(() => {
			if (selectedUser !== null && !userCounts.has(selectedUser)) {
				setSelectedUser(null);
			}
		}, [userCounts, selectedUser]);

		// Note: With virtualization, we no longer need to slice entries
		// The virtualizer handles rendering only visible items efficiently
		// filteredEntries is kept as an alias for backwards compatibility with some handlers
		const filteredEntries = allFilteredEntries;

		// Capture the selected record itself. A native ID can occur in several
		// accounts or hosts, and shared History can belong to another agent.
		const historySelectionGeneration = useRef(0);
		useLayoutEffect(() => {
			return () => {
				historySelectionGeneration.current++;
			};
		}, []);
		const handleOpenHistoryEntry = useCallback(
			async (entry: HistoryEntry): Promise<boolean> => {
				const generation = ++historySelectionGeneration.current;
				if (!entry.agentSessionId) {
					notifyCenterFlash({ message: 'No session recorded for this entry', color: 'yellow' });
					return false;
				}
				if (!entry.sessionId?.trim()) {
					notifyCenterFlash({
						message: 'Cannot reopen history: its owning agent is unknown',
						color: 'yellow',
					});
					return false;
				}
				const activeSessionId = useSessionStore.getState().activeSessionId;
				const isCurrent = () =>
					historySelectionGeneration.current === generation &&
					useSessionStore.getState().activeSessionId === activeSessionId;
				const hostedReopen = await historySource.reopenHostedEntry?.(
					{
						id: entry.id,
						sessionId: entry.sessionId,
						agentSessionId: entry.agentSessionId,
						nativeSessionBinding: entry.nativeSessionBinding,
					},
					isCurrent
				);
				if (!isCurrent()) return false;
				if (hostedReopen === false || typeof hostedReopen === 'object') {
					notifyCenterFlash({
						message:
							hostedReopen === false
								? 'Cannot reopen this conversation on its Federation host'
								: hostedReopen.error,
						color: 'yellow',
					});
					return false;
				}
				const targetSessionId = hostedReopen ?? entry.sessionId;
				const opts: ResumeSessionOptions = {
					targetSessionId,
					nativeSessionBinding: entry.nativeSessionBinding,
					// The provider that recorded the entry owns its native session.
					...(entry.provider ? { provider: entry.provider } : {}),
					canResume: isCurrent,
				};
				let resumed = hostedReopen !== undefined;
				if (hostedReopen === undefined && onOpenSessionAsTab) {
					resumed = await onOpenSessionAsTab(
						entry.agentSessionId,
						entry.projectPath,
						entry.sessionName,
						opts
					);
				} else if (hostedReopen === undefined && onResumeSession) {
					// The full callback puts path/scope after display metadata.
					resumed = await onResumeSession(
						entry.agentSessionId,
						undefined,
						entry.sessionName,
						undefined,
						undefined,
						entry.projectPath,
						opts
					);
				}
				// Cross-agent History opens in its recorded owner. A refused open
				// or navigation elsewhere during the read must keep the user's view.
				const state = useSessionStore.getState();
				if (
					resumed &&
					isCurrent() &&
					targetSessionId !== activeSessionId &&
					state.activeSessionId === activeSessionId &&
					state.sessions.some((owner) => owner.id === targetSessionId)
				) {
					state.setActiveSessionId(targetSessionId);
				}
				return resumed;
			},
			[historySource, onOpenSessionAsTab, onResumeSession]
		);

		const handleJumpToEntry = useCallback(
			(entry: HistoryEntry) => {
				trackShortcutUsage('historyJumpToSession');
				void handleOpenHistoryEntry(entry);
			},
			[handleOpenHistoryEntry]
		);

		const getOffsetForTimestamp = useCallback(
			(timestampMs: number) =>
				historySource.getOffsetForTimestamp(timestampMs, graphLookbackHours, [...activeFilters]),
			[historySource, graphLookbackHours, activeFilters]
		);

		const handleScrollTopChange = useCallback(
			(scrollTop: number) => {
				setCachedScrollPosition(session.id, scrollTop);
			},
			[session.id]
		);

		// A semantic hit draws its matched text inside its card; reserve that
		// height in the estimate so measuring only ever shrinks the row.
		const semanticExtraRowHeight = useCallback(
			(entry: HistoryEntry) =>
				semanticActive && semanticHitById.has(entry.id) ? SEMANTIC_MATCH_LINE_HEIGHT : 0,
			[semanticActive, semanticHitById]
		);

		const {
			virtualizer,
			selectedIndex,
			setSelectedIndex,
			listNavHandleKeyDown,
			graphViewportRange,
			setGraphViewportRange,
			handleScroll,
			handleGraphBarClick: handleGraphBarClickVirtualized,
			toggleFilter,
			scheduleGraphRefresh,
		} = useHistoryFeedView<HistoryEntry>({
			entries: allFilteredEntries,
			listRef,
			isLoading,
			loadMoreOlder,
			jumpToOffset,
			getOffsetForTimestamp,
			onSelectEntry: setDetailModalEntry,
			onSelectAlternate: onOpenSessionAsTab || onResumeSession ? handleJumpToEntry : undefined,
			onScrollTopChange: handleScrollTopChange,
			maestroCueEnabled,
			setActiveFilters,
			refreshGraphData,
			extraRowHeight: semanticExtraRowHeight,
			// Semantic mode lists a short set of hits: paging older history on
			// scroll would load entries nobody is looking at.
			pauseOlderPageLoads: semanticActive,
		});

		// Subscribe to real-time history entry additions. Entries are only
		// inserted when the loaded window is at the top - when jumped, they're
		// silently dropped (the next pagination call will pick them up).
		useEffect(() => {
			return historySource.subscribe({
				onEntry: (entry) => {
					if (prependLiveEntry(entry)) {
						scheduleGraphRefresh();
					}
				},
				onReset: () => {
					setSourceResetToken((token) => token + 1);
					refreshGraphData();
				},
			});
		}, [historySource, refreshGraphData, prependLiveEntry, scheduleGraphRefresh]);

		const virtualItems = virtualizer.getVirtualItems();

		// Expose focus and refreshHistory methods to parent. Refresh now
		// goes through the hook's `jumpToTop` since the entry list is
		// paginated - there's no full-table reload to preserve scroll for.
		useImperativeHandle(
			ref,
			() => ({
				focus: () => {
					listRef.current?.focus();
					if (selectedIndex < 0 && historyEntries.length > 0) {
						setSelectedIndex(0);
					}
				},
				refreshHistory: () => {
					void jumpToTop();
				},
			}),
			[selectedIndex, setSelectedIndex, historyEntries.length, jumpToTop]
		);

		// Restore scroll position when loading completes (switching sessions or initial load)
		useEffect(() => {
			if (listRef.current && !isLoading && !hasRestoredScroll.current) {
				const savedPosition = scrollPositionCache.get(session.id);
				if (savedPosition !== undefined && savedPosition > 0) {
					// Use requestAnimationFrame to ensure DOM has rendered
					requestAnimationFrame(() => {
						if (listRef.current) {
							listRef.current.scrollTop = savedPosition;
						}
					});
				}
				hasRestoredScroll.current = true;
			}
		}, [isLoading, session.id]);

		// Reset the restore flag when session changes so we restore for the new session
		useEffect(() => {
			hasRestoredScroll.current = false;
		}, [session.id]);

		// Reset selected index and viewport indicator when filters or lookback change
		useEffect(() => {
			setSelectedIndex(-1);
			setGraphViewportRange(undefined); // Reset viewport indicator when filters change
			// Scroll to top when filters change
			if (listRef.current) {
				listRef.current.scrollTop = 0;
			}
		}, [
			activeFilters,
			searchFilter,
			graphLookbackHours,
			semanticActive,
			setSelectedIndex,
			setGraphViewportRange,
		]);

		// Keyboard navigation handler - combines hook handler with custom Escape/Cmd+F logic
		const handleKeyDown = useCallback(
			(e: React.KeyboardEvent) => {
				// Open (or re-focus) search filter with Cmd+F. When already open we
				// still want to pull focus back to the input so the user can keep
				// typing after using arrow keys to scroll the list.
				if (e.key === 'f' && (e.metaKey || e.ctrlKey)) {
					e.preventDefault();
					if (!searchFilterOpen) setSearchFilterOpen(true);
					setTimeout(() => {
						const input = searchInputRef.current;
						if (!input) return;
						input.focus();
						const len = input.value.length;
						input.setSelectionRange(len, len);
					}, 0);
					return;
				}

				// Handle Escape to clear selection (when modal is not open)
				if (e.key === 'Escape' && !detailModalEntry) {
					setSelectedIndex(-1);
					return;
				}

				// Delegate ArrowUp/ArrowDown/Enter to the list navigation hook
				listNavHandleKeyDown(e);
			},
			[searchFilterOpen, detailModalEntry, setSelectedIndex, listNavHandleKeyDown]
		);

		// Open detail modal for an entry
		const openDetailModal = useCallback(
			(entry: HistoryEntry, index: number) => {
				setSelectedIndex(index);
				setDetailModalEntry(entry);
			},
			[setSelectedIndex]
		);

		// Close detail modal and restore focus
		const closeDetailModal = useCallback(() => {
			setDetailModalEntry(null);
			// Restore focus to the list
			listRef.current?.focus();
		}, []);

		// Delete a history entry
		// Pass sessionId for efficient lookup in per-session storage
		const handleDeleteEntry = useCallback(
			async (entryId: string) => {
				if (!historySource.remove) return;
				try {
					const success = await historySource.remove(entryId);
					if (success) {
						mutateEntries((prev) => prev.filter((entry) => entry.id !== entryId));
						setDeletedSemanticIds((prev) => new Set(prev).add(entryId));
						setSelectedIndex(-1);
					}
				} catch (error) {
					logger.error('Failed to delete history entry:', undefined, error);
				}
			},
			[historySource, setSelectedIndex, mutateEntries]
		);

		return (
			<div className="flex flex-col h-full">
				{/* Filter Pills + Activity Graph + Help Button */}
				<div className="flex flex-col gap-2 mb-4 pt-2">
					{/* Search Filter - above buttons when open */}
					{searchFilterOpen && (
						<div>
							<div className="flex items-center gap-2">
								<div className="relative flex-1 min-w-0">
									<input
										ref={searchInputRef}
										autoFocus
										type="text"
										placeholder={
											semanticActive ? 'Search history by meaning...' : 'Filter history...'
										}
										value={searchFilter}
										onChange={(e) => setSearchFilter(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === 'Escape' && !isImeComposing(e)) {
												setSearchFilterOpen(false);
												setSearchFilter('');
												// Return focus to the list
												listRef.current?.focus();
											} else if (e.key === 'ArrowDown') {
												e.preventDefault();
												// Move focus to list and select first item
												listRef.current?.focus();
												if (filteredEntries.length > 0) {
													setSelectedIndex(0);
												}
											} else if (
												e.key === 'Enter' &&
												semanticActive &&
												!semantic.loading &&
												filteredEntries.length > 0
											) {
												// A semantic list is ranked, so Enter from the box opens
												// the best match without a trip through the list.
												e.preventDefault();
												openDetailModal(filteredEntries[0], 0);
											}
										}}
										className="w-full pl-3 pr-14 py-2 rounded border bg-transparent outline-none text-sm"
										style={{ borderColor: theme.colors.accent, color: theme.colors.textMain }}
									/>
									<EscCloseButton
										theme={theme}
										variant="adornment"
										label="Close filter (Esc)"
										onClose={() => {
											setSearchFilterOpen(false);
											setSearchFilter('');
											listRef.current?.focus();
										}}
									/>
								</div>
								{semanticReady && (
									<SemanticSearchToggle
										theme={theme}
										variant="icon"
										active={semanticMode}
										onToggle={() => {
											setSemanticMode((prev) => !prev);
											searchInputRef.current?.focus();
										}}
										testId="history-semantic-toggle"
									/>
								)}
							</div>
							{searchFilter && (
								<div className="text-2xs mt-1 text-right" style={{ color: theme.colors.textDim }}>
									{semanticActive && semantic.loading
										? 'Searching...'
										: `${allFilteredEntries.length} result${allFilteredEntries.length !== 1 ? 's' : ''}`}
									{semanticActive && semantic.indexNote && (
										<span style={{ color: theme.colors.warning }}> · {semantic.indexNote}</span>
									)}
								</div>
							)}
						</div>
					)}

					<div
						className={`flex items-start gap-3${visibleTypes.length > 2 ? ' justify-center' : ''}`}
					>
						{/* Search button - left of filter pills */}
						<button
							onClick={() => {
								if (searchFilterOpen) {
									searchInputRef.current?.focus();
								} else {
									setSearchFilterOpen(true);
									setTimeout(() => searchInputRef.current?.focus(), 0);
								}
							}}
							className="flex-shrink-0 flex items-center justify-center w-8 h-8 rounded transition-colors hover:bg-white/10"
							style={{
								color: searchFilterOpen ? theme.colors.accent : theme.colors.textDim,
								border: `1px solid ${theme.colors.border}`,
							}}
							title={`Search History (${formatShortcutKeys(shortcuts.filterHistory?.keys ?? ['Meta', 'f'])})`}
						>
							<Search className="w-3.5 h-3.5" />
						</button>

						{/* Filter pills - centered when graph is on its own row */}
						<HistoryFilterToggle
							activeFilters={activeFilters}
							onToggleFilter={toggleFilter}
							theme={theme}
							visibleTypes={visibleTypes}
							compact={compact}
							fillWidth
						/>

						{/* Activity graph inline when only 2 types (no CUE).
						    When a host filter is active we omit the server-cached
						    aggregate so the graph re-buckets client-side from the
						    filtered loaded window - keeps it visually consistent
						    with the list below. */}
						{visibleTypes.length <= 2 && (
							<ActivityGraph
								entries={selectedHost ? allFilteredEntries : historyEntries}
								theme={theme}
								viewportRange={graphViewportRange}
								onBarClick={handleGraphBarClickVirtualized}
								lookbackHours={graphLookbackHours}
								onLookbackChange={handleLookbackChange}
								activeFilters={activeFilters}
							/>
						)}

						{/* Help button - right of filter pills */}
						<button
							onClick={() => setHelpModalOpen(true)}
							className="flex-shrink-0 flex items-center justify-center w-8 h-8 rounded transition-colors hover:bg-white/10"
							style={{
								color: theme.colors.textDim,
								border: `1px solid ${theme.colors.border}`,
							}}
							title="History panel help"
						>
							<HelpCircle className="w-3.5 h-3.5" />
						</button>
					</div>

					{/* Activity graph on its own row when 3 types (CUE enabled).
					    Same precomputed-bypass as the inline variant - host filter
					    forces client-side bucketing from the filtered window. */}
					{visibleTypes.length > 2 && (
						<ActivityGraph
							entries={selectedHost ? allFilteredEntries : historyEntries}
							theme={theme}
							viewportRange={graphViewportRange}
							onBarClick={handleGraphBarClickVirtualized}
							lookbackHours={graphLookbackHours}
							onLookbackChange={handleLookbackChange}
							precomputedBuckets={selectedHost ? undefined : graphBuckets}
							precomputedRange={selectedHost ? undefined : graphRange}
							alwaysShowViewportLabel
							activeFilters={activeFilters}
						/>
					)}
				</div>

				{/* History List - Virtualized */}
				<div
					ref={listRef}
					className="flex-1 overflow-y-auto outline-none scrollbar-thin"
					tabIndex={0}
					onKeyDown={handleKeyDown}
					onScroll={handleScroll}
				>
					{isLoading ? (
						<div className="text-center py-8 text-xs" style={{ color: theme.colors.textDim }}>
							Loading history...
						</div>
					) : allFilteredEntries.length === 0 ? (
						<div
							className="text-center py-8 text-xs text-balance [overflow-wrap:anywhere]"
							style={{ color: theme.colors.textDim }}
							data-testid="history-empty-state"
						>
							{semanticActive ? (
								!searchFilter.trim() ? (
									'Describe what you are looking for to search history by meaning.'
								) : semantic.loading ? (
									'Searching by meaning...'
								) : (
									(semantic.notice ?? `No history entries are close to "${searchFilter.trim()}".`)
								)
							) : totalCount === 0 && !hasNarrowingTypeFilter ? (
								graphLookbackHours !== null ? (
									<>
										No entries in the last{' '}
										{graphLookbackHours <= 24
											? `${graphLookbackHours}h`
											: graphLookbackHours <= 168
												? `${Math.round(graphLookbackHours / 24)}d`
												: `${Math.round(graphLookbackHours / 720)}mo`}
										.
										<br />
										<button
											onClick={() => handleLookbackChange(null)}
											className="mt-2 whitespace-nowrap underline hover:no-underline"
											style={{
												color: readableTextOn(theme.colors.accent, [theme.colors.bgSidebar]),
											}}
										>
											Show all time
										</button>
									</>
								) : (
									<EmptyStatePlaceholder
										theme={theme}
										title="No history yet"
										titleTone="heading"
										description="Run batch tasks or use /history to add entries."
										verticalPadding="py-0"
									/>
								)
							) : searchFilter ? (
								`No entries match "${searchFilter}" in the loaded window.`
							) : (
								'No entries match the selected filters in the loaded window.'
							)}
						</div>
					) : (
						<div
							style={{
								height: `${virtualizer.getTotalSize()}px`,
								width: '100%',
								position: 'relative',
							}}
						>
							{virtualItems.map((virtualItem) => {
								const entry = allFilteredEntries[virtualItem.index];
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
												onOpenSessionAsTab || onResumeSession
													? () => handleOpenHistoryEntry(entry)
													: undefined
											}
											onOpenAboutModal={onOpenAboutModal}
											cueGroupExpansion={cueGroupExpansion}
											isCueGroupExpanded={expandedCueGroupIds.has(entry.id)}
											matchContent={
												semanticActive && semanticHitById.has(entry.id) ? (
													<SemanticMatchLine
														theme={theme}
														score={semanticHitById.get(entry.id)!.score}
														snippet={semanticHitById.get(entry.id)!.snippet}
														query={semantic.searchedQuery}
														maxLines={SEMANTIC_MATCH_LINES}
													/>
												) : undefined
											}
										/>
									</div>
								);
							})}
						</div>
					)}

					{/* Loading-more / jump indicator */}
					{(isLoadingMore || isJumping) && (
						<div className="text-center py-3 text-2xs" style={{ color: theme.colors.textDim }}>
							{isJumping ? 'Jumping to selected period...' : 'Loading more...'}
						</div>
					)}
				</div>

				{/* Source/host picker - only shown when the loaded window
				    contains more than one host. Selecting a host narrows
				    both the list above and the activity graph at top. */}
				{hostCounts.size > 1 && (
					<div className="mt-2 flex-shrink-0">
						<HostSourceFilter
							hostCounts={hostCounts}
							selectedHost={selectedHost}
							onSelect={setSelectedHost}
							theme={theme}
						/>
					</div>
				)}

				{/* Sender picker - only shown when the loaded window contains
				    more than one sender (a Web Login account plus the desktop,
				    or several accounts). Same rule as the host picker above. */}
				{userCounts.size > 1 && (
					<div className="mt-2 flex-shrink-0">
						<UserSourceFilter
							userCounts={userCounts}
							userLabels={userLabels}
							selectedUser={selectedUser}
							onSelect={setSelectedUser}
							theme={theme}
						/>
					</div>
				)}

				{/* Detail Modal */}
				{detailModalEntry && (
					<HistoryDetailModal
						theme={theme}
						entry={detailModalEntry}
						// Only Grok records a bound provider. Every other entry belongs to the
						// provider that recorded it (its tab's provider), else this panel's agent,
						// whose provider decides the input-token formula (Codex already counts
						// cached input; Claude does not).
						agentId={
							detailModalEntry.nativeSessionBinding?.state === 'bound'
								? detailModalEntry.nativeSessionBinding.provider
								: (detailProvider ?? session.toolType)
						}
						onClose={closeDetailModal}
						onJumpToAgentSession={onJumpToAgentSession}
						// Bind the actual selected entry, including its recorded owner.
						onResumeSession={
							onOpenSessionAsTab || onResumeSession
								? () => handleOpenHistoryEntry(detailModalEntry)
								: undefined
						}
						// A source without a handler draws no delete or validate control.
						onDelete={historySource.remove ? handleDeleteEntry : undefined}
						onUpdate={
							historySource.update
								? async (entryId, updates) => {
										const success = (await historySource.update?.(entryId, updates)) === true;
										if (success) {
											mutateEntries((prev) =>
												prev.map((e) => (e.id === entryId ? { ...e, ...updates } : e))
											);
											setDetailModalEntry((prev) => (prev ? { ...prev, ...updates } : null));
										}
										return success;
									}
								: undefined
						}
						// Navigation props - use allFilteredEntries (respects filters)
						filteredEntries={allFilteredEntries}
						currentIndex={selectedIndex}
						onNavigate={(entry, index) => {
							setSelectedIndex(index);
							setDetailModalEntry(entry);
							// With virtualization, scrolling is handled automatically via the selectedIndex effect
							virtualizer.scrollToIndex(index, { align: 'center', behavior: 'smooth' });
						}}
						// File linking props for markdown rendering
						fileTree={fileTree}
						cwd={session.cwd}
						projectRoot={session.projectRoot}
						onFileClick={onFileClick}
					/>
				)}

				{/* Help Modal */}
				{helpModalOpen && (
					<HistoryHelpModal theme={theme} onClose={() => setHelpModalOpen(false)} />
				)}
			</div>
		);
	})
);
