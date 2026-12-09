import { useState, useMemo, useRef, useEffect, useCallback, memo } from 'react';
import { Search, Star, MessageSquare, Bot, Wrench, Brain, AlertTriangle } from 'lucide-react';
import type { AITab, LogEntry, Shortcut, Theme } from '../types';
import { useModalLayer } from '../hooks/ui/useModalLayer';
import { useListNavigation } from '../hooks/keyboard/useListNavigation';
import { useDebouncedValue } from '../hooks/utils/useThrottle';
import { useFocusOnMount } from '../hooks/utils/useFocusAfterRender';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { EscCloseButton } from './ui/EscCloseButton';
import { formatShortcutKeys } from '../utils/shortcutFormatter';
import { formatRelativeTime } from '../utils/formatters';
import { getTabDisplayName, visibleAiTabs } from '../utils/tabHelpers';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import {
	searchTabsMessages,
	flattenCrossTabMatches,
	type CrossTabSearchMatch,
} from '../utils/crossTabSearch';
import { useSemanticSearch, useSemanticSearchReady } from '../hooks/localModels';
import { SemanticMatchLine, SemanticSearchToggle } from './SemanticSearch';
import type { EmbeddingSourceType } from '../../shared/local-models/embedding-index';

/** What the modal's semantic mode searches: transcript turns, nothing else. */
const TRANSCRIPT_SEMANTIC_SOURCES: readonly EmbeddingSourceType[] = ['transcript'];

/** Most turns a semantic search lists. */
const TRANSCRIPT_SEMANTIC_LIMIT = 30;

export interface CrossTabSearchJumpTarget {
	tabId: string;
	logId: string;
	/**
	 * The query that produced the hit, so the transcript's Find bar can adopt it.
	 * Empty for a semantic hit: it matched by meaning, so there is no text for
	 * the Find bar to look for, and the bar is left as it was.
	 */
	query: string;
	regex: boolean;
}

interface CrossTabSearchModalProps {
	theme: Theme;
	/** AI tabs of the active agent - the entire search corpus. */
	tabs: AITab[];
	/** Highlighted so the user can tell "this hit is in the tab I'm already on". */
	activeTabId: string | null;
	/**
	 * The agent the tabs belong to. Semantic mode searches the embedding index,
	 * which files transcript turns by agent, so without it the mode is not
	 * offered.
	 */
	agentId?: string;
	shortcut?: Shortcut;
	onJump: (target: CrossTabSearchJumpTarget) => void;
	onClose: () => void;
}

interface SourceMeta {
	label: string;
	Icon: typeof MessageSquare;
	tone: 'accent' | 'main' | 'dim' | 'error';
}

/**
 * Icon + label for the entry's role, so a hit's origin is readable at a glance.
 *
 * Resolved per call rather than held in a module-level map: a map would read
 * every icon binding at import time, which throws in any test that partially
 * mocks lucide-react and only transitively imports this module.
 */
function getSourceMeta(source: LogEntry['source']): SourceMeta {
	switch (source) {
		case 'user':
			return { label: 'You', Icon: MessageSquare, tone: 'accent' };
		case 'ai':
			return { label: 'Agent', Icon: Bot, tone: 'main' };
		case 'thinking':
			return { label: 'Thinking', Icon: Brain, tone: 'dim' };
		case 'tool':
			return { label: 'Tool', Icon: Wrench, tone: 'dim' };
		case 'error':
			return { label: 'Error', Icon: AlertTriangle, tone: 'error' };
		case 'stderr':
			return { label: 'Output', Icon: AlertTriangle, tone: 'error' };
		case 'stdout':
			return { label: 'Output', Icon: MessageSquare, tone: 'dim' };
		default:
			return { label: 'System', Icon: AlertTriangle, tone: 'dim' };
	}
}

/** Render a snippet with the matched span highlighted. */
const Snippet = memo(function Snippet({
	match,
	theme,
}: {
	match: CrossTabSearchMatch;
	theme: Theme;
}) {
	const [start, end] = match.range;
	return (
		<span className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
			{match.truncatedStart && '…'}
			{match.snippet.slice(0, start)}
			<mark
				className="rounded px-0.5"
				style={{ backgroundColor: theme.colors.accentDim, color: theme.colors.textMain }}
			>
				{match.snippet.slice(start, end)}
			</mark>
			{match.snippet.slice(end)}
			{match.truncatedEnd && '…'}
		</span>
	);
});

/**
 * Search message history across every open AI tab of the current agent
 * (Opt+Cmd+F). Cmd+F searches the tab you're looking at; this searches all of
 * them and jumps you to the hit.
 */
export function CrossTabSearchModal({
	theme,
	tabs: allTabs,
	activeTabId,
	agentId,
	shortcut,
	onJump,
	onClose,
}: CrossTabSearchModalProps) {
	// The corpus is the tabs the strip draws. A hidden consult tab holds a
	// conversation the user never opened, so a hit inside one would jump them to a
	// chipless transcript they can't get back from.
	const tabs = useMemo(() => visibleAiTabs(allTabs), [allTabs]);

	const [query, setQuery] = useState('');
	const [regexMode, setRegexMode] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const selectedRowRef = useRef<HTMLButtonElement>(null);

	useModalLayer(MODAL_PRIORITIES.CROSS_TAB_SEARCH, "Search Messages (This Agent's Tabs)", onClose);
	// Phone: full-screen, and the header sheds its chord hint and chip label so
	// the close button stays on screen (it used to be pushed off the right edge,
	// leaving no way out of the modal short of reloading the page).
	const phone = usePhoneLayout();

	// Land the caret in the search box however the modal was opened: keyboard
	// shortcut, tab-bar popover, or command palette. Deferred, because the
	// surface that opened us restores focus on its way out in the same commit.
	useFocusOnMount(inputRef);

	// PERF: the corpus is every log entry in every open tab, so don't re-scan on
	// each keystroke.
	const debouncedQuery = useDebouncedValue(query, 150);

	const result = useMemo(
		() => searchTabsMessages(tabs, debouncedQuery, { regex: regexMode }),
		[tabs, debouncedQuery, regexMode]
	);

	const flat = useMemo(() => flattenCrossTabMatches(result), [result]);

	// Semantic mode: find turns by MEANING through the embedding index (in
	// main) instead of matching text in the open tabs' logs. Offered only while
	// the Semantic search task would answer.
	const semanticReady = useSemanticSearchReady();
	const [semanticMode, setSemanticMode] = useState(false);
	const semanticActive = semanticMode && semanticReady && agentId !== undefined;
	const semantic = useSemanticSearch({
		query,
		enabled: semanticActive,
		sourceTypes: TRANSCRIPT_SEMANTIC_SOURCES,
		agentId,
		limit: TRANSCRIPT_SEMANTIC_LIMIT,
	});
	// The index is built from what was persisted, which can trail the live tab
	// strip: a hit in a tab closed since then has nowhere to jump to, so it is
	// dropped. Names come from the live tab, so a rename shows at once.
	const semanticRows = useMemo(() => {
		const byId = new Map(tabs.map((tab) => [tab.id, tab]));
		return semantic.hits.flatMap((hit) => {
			const tab = hit.transcript ? byId.get(hit.transcript.tabId) : undefined;
			return tab && hit.transcript
				? [{ hit, tabId: tab.id, turnId: hit.transcript.turnId, tabName: getTabDisplayName(tab) }]
				: [];
		});
	}, [semantic.hits, tabs]);

	const handleSelect = useCallback(
		(index: number) => {
			if (semanticActive) {
				const row = semanticRows[index];
				if (!row) return;
				onJump({ tabId: row.tabId, logId: row.turnId, query: '', regex: false });
				onClose();
				return;
			}
			const hit = flat[index];
			if (!hit) return;
			onJump({
				tabId: hit.tab.tabId,
				logId: hit.match.logId,
				query: debouncedQuery.trim(),
				regex: regexMode,
			});
			onClose();
		},
		[flat, onJump, onClose, debouncedQuery, regexMode, semanticActive, semanticRows]
	);

	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: semanticActive ? semanticRows.length : flat.length,
		onSelect: handleSelect,
		enablePageNavigation: true,
		wrap: true,
	});

	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedIndex]);

	const onInputKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			// Opt+Cmd+R toggles regex without leaving the input, mirroring the chip.
			if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyR') {
				e.preventDefault();
				setRegexMode((prev) => !prev);
				return;
			}
			if (e.key === 'Enter') e.stopPropagation();
			handleKeyDown(e);
		},
		[handleKeyDown]
	);

	// Running index across the grouped render, so keyboard and mouse agree.
	let rowIndex = -1;

	// Overlay geometry mirrors TabSwitcherModal: centered with p-8 (the 32px
	// MODAL_VIEWPORT_PADDING its resizable box clamps to) and the same 700px
	// box height, so both search entry points in the popover open at the same
	// top Y instead of one hugging the top of the window.
	return (
		<div
			className={
				phone
					? 'fixed inset-0 z-[9999] animate-in fade-in duration-100'
					: 'fixed inset-0 modal-overlay flex items-center justify-center p-8 z-[9999] animate-in fade-in duration-100'
			}
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label="Search Messages (This Agent's Tabs)"
				tabIndex={-1}
				className={
					phone
						? 'h-full w-full flex flex-col outline-none select-none'
						: 'modal-w-lg rounded-xl shadow-2xl border overflow-hidden flex flex-col h-[700px] max-h-full outline-none select-none'
				}
				style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
			>
				{/* Search header */}
				<div
					className="p-4 border-b flex items-center gap-3"
					style={{ borderColor: theme.colors.border }}
				>
					<Search className="w-5 h-5 shrink-0" style={{ color: theme.colors.textDim }} />
					<input
						ref={inputRef}
						className="flex-1 min-w-0 bg-transparent outline-none text-lg placeholder-opacity-50 select-text"
						placeholder={
							semanticActive
								? 'Describe what you are looking for…'
								: regexMode
									? 'Regex across all open tabs…'
									: 'Search messages across all open tabs…'
						}
						style={{ color: theme.colors.textMain }}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={onInputKeyDown}
					/>
					{semanticReady && agentId !== undefined && (
						<SemanticSearchToggle
							theme={theme}
							variant={phone ? 'icon' : 'chip'}
							active={semanticMode}
							onToggle={() => {
								setSemanticMode((prev) => !prev);
								inputRef.current?.focus();
							}}
						/>
					)}
					{/* Same chip as the in-tab Find bar so the two searches read as one family.
					    Hidden in semantic mode, where a pattern has nothing to match against. */}
					{!semanticActive && (
						<button
							onClick={() => setRegexMode((prev) => !prev)}
							className="flex items-center justify-center gap-1.5 pl-1 pr-2 py-1 rounded border text-xs font-medium whitespace-nowrap transition-colors shrink-0"
							style={{
								borderColor: result.error ? theme.colors.error : theme.colors.accent,
								backgroundColor: theme.colors.accent + '20',
								color: theme.colors.accent,
							}}
							title={regexMode ? 'Switch to plain-text search' : 'Switch to regex search'}
							aria-pressed={regexMode}
						>
							<span
								className="px-1.5 py-0.5 rounded font-mono leading-none"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								{regexMode ? '.*' : 'Aa'}
							</span>
							{!phone && <span>{regexMode ? 'Regex' : 'Plain Text'}</span>}
						</button>
					)}
					{shortcut && !phone && (
						<span className="text-xs font-mono opacity-60" style={{ color: theme.colors.textDim }}>
							{formatShortcutKeys(shortcut.keys)}
						</span>
					)}
					<EscCloseButton theme={theme} onClose={onClose} />
				</div>

				{/* Summary strip */}
				<div
					className="px-4 py-2 border-b flex items-center gap-2 text-xs"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
				>
					{semanticActive ? (
						<>
							<span>
								{semantic.loading
									? 'Searching by meaning…'
									: `${semanticRows.length} ${semanticRows.length === 1 ? 'turn' : 'turns'} by meaning`}
							</span>
							{semantic.indexNote && (
								<span style={{ color: theme.colors.warning }}>· {semantic.indexNote}</span>
							)}
						</>
					) : result.error ? (
						<span style={{ color: theme.colors.error }}>Invalid regex: {result.error}</span>
					) : (
						<>
							<span>
								{result.totalMatches} {result.totalMatches === 1 ? 'message' : 'messages'} in{' '}
								{result.tabs.length} {result.tabs.length === 1 ? 'tab' : 'tabs'}
							</span>
							{result.truncated && (
								<span style={{ color: theme.colors.warning }}>
									· showing the first {flat.length}, narrow the search to see the rest
								</span>
							)}
						</>
					)}
					<span className="ml-auto opacity-70">Searching {tabs.length} open tabs</span>
				</div>

				{/* Results */}
				<div className="flex-1 overflow-y-auto scrollbar-thin">
					{semanticActive ? (
						semanticRows.length === 0 ? (
							<div
								className="px-4 py-10 text-center text-sm"
								style={{ color: theme.colors.textDim }}
							>
								{!query.trim()
									? 'Describe what you are looking for to search this agent by meaning'
									: semantic.loading
										? 'Searching by meaning…'
										: (semantic.notice ?? 'No turns in the open tabs are close to that')}
							</div>
						) : (
							semanticRows.map((row, index) => {
								const isSelected = index === selectedIndex;
								return (
									<button
										key={row.hit.sourceId}
										ref={isSelected ? selectedRowRef : undefined}
										onClick={() => handleSelect(index)}
										onMouseEnter={() => setSelectedIndex(index)}
										data-testid="semantic-result-row"
										className="w-full text-left px-4 py-2 flex flex-col gap-1 transition-colors"
										style={{
											backgroundColor: isSelected ? `${theme.colors.accent}22` : 'transparent',
											borderLeft: `2px solid ${isSelected ? theme.colors.accent : 'transparent'}`,
										}}
									>
										<div className="flex items-center gap-2 text-2xs min-w-0">
											<MessageSquare
												className="w-3 h-3 shrink-0"
												style={{ color: theme.colors.accent }}
											/>
											<span
												className="truncate font-medium"
												style={{ color: theme.colors.textMain }}
											>
												{row.tabName}
											</span>
											{row.tabId === activeTabId && (
												<span
													className="px-1.5 py-0.5 rounded-full leading-none shrink-0"
													style={{
														backgroundColor: `${theme.colors.accent}20`,
														color: theme.colors.accent,
													}}
												>
													current
												</span>
											)}
											{row.hit.timestamp !== undefined && (
												<span
													className="shrink-0"
													style={{ color: theme.colors.textDim, opacity: 0.7 }}
												>
													{formatRelativeTime(row.hit.timestamp)}
												</span>
											)}
										</div>
										<SemanticMatchLine
											theme={theme}
											score={row.hit.score}
											snippet={row.hit.snippet}
											query={semantic.searchedQuery}
										/>
									</button>
								);
							})
						)
					) : flat.length === 0 ? (
						<div className="px-4 py-10 text-center text-sm" style={{ color: theme.colors.textDim }}>
							{debouncedQuery.trim() && !result.error
								? 'No matching messages'
								: 'Type to search every open tab in this agent'}
						</div>
					) : (
						result.tabs.map((tabResult) => (
							<div key={tabResult.tabId}>
								<div
									className="sticky top-0 z-10 px-4 py-1.5 flex items-center gap-2 text-xs font-medium backdrop-blur"
									style={{
										backgroundColor: theme.colors.bgSidebar,
										color: theme.colors.textMain,
										borderBottom: `1px solid ${theme.colors.border}`,
									}}
								>
									{tabResult.starred && (
										<Star
											className="w-3 h-3 shrink-0"
											style={{ color: theme.colors.warning }}
											fill="currentColor"
										/>
									)}
									<span className="truncate">{tabResult.tabName}</span>
									{tabResult.tabId === activeTabId && (
										<span
											className="px-1.5 py-0.5 rounded-full text-2xs leading-none"
											style={{
												backgroundColor: `${theme.colors.accent}20`,
												color: theme.colors.accent,
											}}
										>
											current
										</span>
									)}
									<span className="ml-auto opacity-60">
										{tabResult.totalMatches} {tabResult.totalMatches === 1 ? 'hit' : 'hits'}
									</span>
								</div>

								{tabResult.matches.map((match) => {
									rowIndex++;
									const index = rowIndex;
									const isSelected = index === selectedIndex;
									const meta = getSourceMeta(match.source);
									const toneColor =
										meta.tone === 'accent'
											? theme.colors.accent
											: meta.tone === 'error'
												? theme.colors.error
												: meta.tone === 'main'
													? theme.colors.textMain
													: theme.colors.textDim;
									return (
										<button
											key={match.logId}
											ref={isSelected ? selectedRowRef : undefined}
											onClick={() => handleSelect(index)}
											onMouseEnter={() => setSelectedIndex(index)}
											className="w-full text-left px-4 py-2 flex flex-col gap-1 transition-colors"
											style={{
												backgroundColor: isSelected ? `${theme.colors.accent}22` : 'transparent',
												borderLeft: `2px solid ${isSelected ? theme.colors.accent : 'transparent'}`,
											}}
										>
											<div className="flex items-center gap-2 text-2xs">
												<meta.Icon className="w-3 h-3 shrink-0" style={{ color: toneColor }} />
												<span style={{ color: toneColor }}>{meta.label}</span>
												<span style={{ color: theme.colors.textDim, opacity: 0.7 }}>
													{formatRelativeTime(match.timestamp)}
												</span>
												{match.matchCount > 1 && (
													<span
														className="px-1.5 py-0.5 rounded-full leading-none"
														style={{
															backgroundColor: `${theme.colors.accent}20`,
															color: theme.colors.accent,
														}}
													>
														{match.matchCount} matches
													</span>
												)}
											</div>
											<Snippet match={match} theme={theme} />
										</button>
									);
								})}
							</div>
						))
					)}
				</div>

				{/* Footer hints */}
				<div
					className="px-4 py-2 border-t flex items-center gap-4 text-xs-plus"
					style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					data-shortcut-hint=""
				>
					<span>↑↓ navigate</span>
					<span>↵ jump to message</span>
					{!semanticActive && <span>{formatShortcutKeys(['Alt', 'Meta', 'r'])} regex</span>}
				</div>
			</div>
		</div>
	);
}
