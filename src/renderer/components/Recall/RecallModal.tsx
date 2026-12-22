/**
 * Recall: one search over every agent's conversations (Encore: recall).
 *
 * O3 Facet rail layout: filters on the left (each row cycles include, exclude,
 * clear), results in the middle (newest first), the selected message on the
 * right, rendered as the chat renders it, every hit marked and ticked on its
 * scrollbar the way the chat's Find bar marks them. Enter jumps to the message;
 * Cmd+Enter or a right-click opens the actions menu. The facet rail and the
 * preview are resized by their inner edge and remember their width. Design
 * record: docs/recall-spec.md.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, CornerDownLeft, Minus, Regex, ScanSearch, CaseSensitive } from 'lucide-react';
import type { Theme } from '../../types';
import { Modal } from '../ui/Modal';
import { HighlightSnippet } from '../ui/HighlightSnippet';
import { MiniBadge } from '../ui/MiniBadge';
import { PanelResizeHandle } from '../ui/PanelResizeHandle';
import { SearchScrollMarkers } from '../ui/SearchScrollMarkers';
import { Markdown } from '../Markdown';
import { DataviewSourceProvider } from '../Markdown/components/DataviewSourceContext';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePeerMirrorStore } from '../../stores/peerMirrorStore';
import { notifyToast } from '../../stores/notificationStore';
import { useListNavigation } from '../../hooks/keyboard';
import { useDebouncedValue } from '../../hooks/utils/useThrottle';
import { useFocusOnMount } from '../../hooks/utils/useFocusAfterRender';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useContextMenuPosition } from '../../hooks/ui/useContextMenuPosition';
import { useElementWidth } from '../../hooks/ui/useElementWidth';
import { usePersistedPanelWidth } from '../../hooks/ui/usePersistedPanelWidth';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import {
	outputSearchHighlightCss,
	useOutputSearchMatching,
	type OutputSearchHighlightNames,
} from '../../hooks/ui/useOutputSearchMatching';
import { formatRelativeTime } from '../../utils/formatters';
import { isImeComposing } from '../../utils/ime';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { viewportModalSize } from '../../utils/modalSizing';
import { generateTerminalProseStyles } from '../../utils/markdownConfig';
import {
	RECALL_SPEAKER_LABELS,
	RECALL_FACET_DIMENSIONS,
	RECALL_FACET_LABELS,
	cycleFacetFilter,
	hasFacetFilters,
	searchRecall,
	type RecallFacetDimension,
	type RecallFacetFilters,
	type RecallFacetValue,
	type RecallHit,
} from '../../utils/recallSearch';
import {
	gatherRecallCorpus,
	jumpToRecallHit,
	loadDeferredRecallSessions,
	recallHitDeepLink,
	refreshRecallHostNames,
	type DeferredRecallTabLogs,
} from '../../services/recall';
import {
	RECALL_FACET_BOUNDS,
	RECALL_FACET_WIDTH_KEY,
	RECALL_PREVIEW_BOUNDS,
	RECALL_PREVIEW_WIDTH_KEY,
	layoutRecallColumns,
} from './recallColumns';

interface RecallModalProps {
	theme: Theme;
	onClose: () => void;
}

/** Facet values shown per dimension before "Show all". */
const FACET_PREVIEW_COUNT = 8;
/** Matches marked in the preview pane; past this the text still shows, unmarked. */
const PREVIEW_MAX_MARKS = 200;
/**
 * `::highlight()` names for the preview's matches. Recall's own, so closing the
 * modal never wipes the marks of the Find bar under it.
 */
const PREVIEW_HIGHLIGHTS: OutputSearchHighlightNames = {
	all: 'recall-preview-match',
	current: 'recall-preview-current',
};
/** Scope class for the chat prose rules (lists, quotes, callouts) in the preview. */
const PREVIEW_PROSE_SCOPE = 'recall-preview-prose';

/** The full message, rendered as the chat renders it. Memoized: the modal re-renders per keystroke. */
const PreviewMessage = memo(function PreviewMessage({
	text,
	theme,
}: {
	text: string;
	theme: Theme;
}) {
	return (
		<div data-testid="recall-preview-message">
			<Markdown content={text} theme={theme} preset="chat" chatLineBreaks chatMath />
		</div>
	);
});

/** One facet row: label, match count, and its include or exclude mark. */
function FacetRow({
	value,
	theme,
	onToggle,
}: {
	value: RecallFacetValue;
	theme: Theme;
	onToggle: () => void;
}) {
	const included = value.state === 'include';
	const excluded = value.state === 'exclude';
	const title = included
		? `Only ${value.label}. Click to exclude it.`
		: excluded
			? `Excluding ${value.label}. Click to clear.`
			: `Click to show only ${value.label}.`;
	return (
		<button
			type="button"
			onClick={onToggle}
			title={title}
			aria-pressed={included || excluded}
			data-testid="recall-facet-row"
			data-state={value.state ?? 'clear'}
			className="w-full flex items-center gap-1.5 px-2 py-1 rounded text-xs text-left hover:bg-white/10 transition-colors"
			style={{
				backgroundColor: included ? theme.colors.accentDim : undefined,
				color: excluded ? theme.colors.textDim : theme.colors.textMain,
			}}
		>
			<span className="w-3 h-3 shrink-0 flex items-center justify-center">
				{included && <Check className="w-3 h-3" style={{ color: theme.colors.accent }} />}
				{excluded && <Minus className="w-3 h-3" style={{ color: theme.colors.error }} />}
			</span>
			<span className={`flex-1 truncate ${excluded ? 'line-through' : ''}`}>{value.label}</span>
			<span className="tabular-nums shrink-0" style={{ color: theme.colors.textDim }}>
				{value.count}
			</span>
		</button>
	);
}

interface ActionsMenuState {
	hit: RecallHit;
	x: number;
	y: number;
}

/** The four-item actions menu: jump, copy message, copy session ID, copy deep link. */
function ActionsMenu({
	state,
	theme,
	onJump,
	onClose,
}: {
	state: ActionsMenuState;
	theme: Theme;
	onJump: (hit: RecallHit) => void;
	onClose: () => void;
}) {
	const menuRef = useRef<HTMLDivElement>(null);
	const position = useContextMenuPosition(menuRef, state.x, state.y);
	useModalLayer(MODAL_PRIORITIES.RECALL_ACTIONS, 'Recall actions', onClose);

	const copy = useCallback(
		async (text: string, detail: string) => {
			onClose();
			if (await safeClipboardWrite(text)) flashCopiedToClipboard(detail);
			else
				notifyToast({ color: 'red', title: 'Copy failed', message: 'The clipboard refused it.' });
		},
		[onClose]
	);

	const { hit } = state;
	const items = [
		{ id: 'jump', label: 'Jump to message', disabled: false, run: () => onJump(hit) },
		{
			id: 'copy-message',
			label: 'Copy message',
			disabled: false,
			run: () => copy(hit.text, 'Message'),
		},
		{
			id: 'copy-session',
			label: 'Copy session ID',
			disabled: !hit.agentSessionId,
			run: () => hit.agentSessionId && copy(hit.agentSessionId, 'Session ID'),
		},
		{
			id: 'copy-link',
			label: 'Copy deep link',
			disabled: false,
			run: () => copy(recallHitDeepLink(hit), 'Deep link'),
		},
	];
	const enabled = items.filter((item) => !item.disabled);
	const [active, setActive] = useState(0);

	useEffect(() => {
		menuRef.current?.focus();
	}, []);

	const onKeyDown = (e: React.KeyboardEvent) => {
		if (isImeComposing(e)) return;
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			setActive((i) => (i + 1) % enabled.length);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			setActive((i) => (i - 1 + enabled.length) % enabled.length);
		} else if (e.key === 'Enter') {
			e.preventDefault();
			e.stopPropagation();
			enabled[active]?.run();
		}
	};

	return (
		<>
			<div className="fixed inset-0 z-[10000]" onMouseDown={onClose} />
			<div
				ref={menuRef}
				role="menu"
				tabIndex={-1}
				data-testid="recall-actions-menu"
				onKeyDown={onKeyDown}
				className="fixed z-[10001] min-w-[200px] py-1 rounded-md border shadow-xl outline-none select-none"
				style={{
					left: position.left,
					top: position.top,
					maxHeight: position.maxHeight,
					overflowY: 'auto',
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
			>
				{items.map((item) => {
					const isActive = !item.disabled && enabled[active]?.id === item.id;
					return (
						<button
							key={item.id}
							type="button"
							role="menuitem"
							disabled={item.disabled}
							onMouseEnter={() => {
								const index = enabled.findIndex((e) => e.id === item.id);
								if (index >= 0) setActive(index);
							}}
							onClick={() => item.run()}
							className="w-full px-3 py-1.5 text-sm text-left disabled:opacity-40"
							style={{
								color: theme.colors.textMain,
								backgroundColor: isActive ? theme.colors.accentDim : undefined,
							}}
						>
							{item.label}
						</button>
					);
				})}
			</div>
		</>
	);
}

export function RecallModal({ theme, onClose }: RecallModalProps) {
	const sessions = useSessionStore((s) => s.sessions);
	const groups = useSessionStore((s) => s.groups);
	const pianola = useSettingsStore((s) => s.encoreFeatures.pianola);
	const peers = usePeerMirrorStore((s) => s.peers);
	const recallKeys = useSettingsStore((s) => s.shortcuts.recall?.keys);

	const [query, setQuery] = useState('');
	const [regexMode, setRegexMode] = useState(false);
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [filters, setFilters] = useState<RecallFacetFilters>({});
	const [expanded, setExpanded] = useState<Partial<Record<RecallFacetDimension, boolean>>>({});
	const [hostNamesVersion, setHostNamesVersion] = useState(0);
	const [deferredRecallSessions, setDeferredRecallSessions] =
		useState<DeferredRecallTabLogs | null>(null);
	const [menu, setMenu] = useState<ActionsMenuState | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const selectedRowRef = useRef<HTMLButtonElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const previewScrollRef = useRef<HTMLDivElement>(null);

	useFocusOnMount(inputRef);

	// First open fills most of the window; a resize is remembered under `resizeKey`.
	const defaultModalSize = useMemo(() => viewportModalSize({ width: 0.9, height: 0.9 }), []);
	// Column widths: stored per user (else a share of the modal), then fitted to
	// the modal's width right now.
	const bodyWidth = useElementWidth(bodyRef);
	const facetStore = usePersistedPanelWidth(RECALL_FACET_WIDTH_KEY, RECALL_FACET_BOUNDS);
	const previewStore = usePersistedPanelWidth(RECALL_PREVIEW_WIDTH_KEY, RECALL_PREVIEW_BOUNDS);
	const columns = layoutRecallColumns(
		bodyWidth,
		facetStore.isCustomized ? facetStore.width : null,
		previewStore.isCustomized ? previewStore.width : null
	);
	// A drag starts from the width on screen, not the stored one: the stored
	// width can be larger than the modal allows, and the pane would jump.
	const facetResize = useResizablePanel({
		width: columns.facetWidth,
		minWidth: RECALL_FACET_BOUNDS.minWidth,
		maxWidth: columns.facetMaxWidth,
		setWidth: facetStore.setWidth,
		side: 'left',
	});
	const previewResize = useResizablePanel({
		width: columns.previewWidth,
		minWidth: RECALL_PREVIEW_BOUNDS.minWidth,
		maxWidth: columns.previewMaxWidth,
		setWidth: previewStore.setWidth,
		side: 'right',
	});

	// SSH remote names come over IPC; the Host facet shows ids until they land.
	// On web-desktop/Lite, also load deferred/dehydrated transcripts into modal-local state.
	useEffect(() => {
		let live = true;
		void refreshRecallHostNames().then(() => {
			if (live) setHostNamesVersion((v) => v + 1);
		});
		void loadDeferredRecallSessions({ isCancelled: () => !live }).then((hydrated) => {
			if (live && hydrated.size > 0) setDeferredRecallSessions(hydrated);
		});
		return () => {
			live = false;
		};
	}, []);

	// The corpus is rebuilt when an agent, a group, a host or the Pianola flag
	// changes. The store is read inside the service; the deps are what can move it.
	const corpus = useMemo(
		() => gatherRecallCorpus(deferredRecallSessions ?? undefined),
		[sessions, groups, pianola, peers, hostNamesVersion, deferredRecallSessions]
	);

	// PERF: the corpus is every message of every agent, so don't scan per keystroke.
	const debouncedQuery = useDebouncedValue(query, 200);
	const trimmedQuery = debouncedQuery.trim();

	const result = useMemo(
		() => searchRecall(corpus, debouncedQuery, { regex: regexMode, caseSensitive, filters }),
		[corpus, debouncedQuery, regexMode, caseSensitive, filters]
	);
	const hits = result.hits;

	const jump = useCallback(
		(hit: RecallHit) => {
			setMenu(null);
			onClose();
			void jumpToRecallHit({
				agentId: hit.agentId,
				tabId: hit.tabId,
				logId: hit.logId,
				query: trimmedQuery,
				regex: regexMode,
			}).then((outcome) => {
				if (!outcome.ok) {
					notifyToast({
						color: 'red',
						title: 'Recall could not open that message',
						message: outcome.error,
					});
				}
			});
		},
		[onClose, trimmedQuery, regexMode]
	);

	const openMenuForIndex = useCallback(
		(index: number) => {
			const hit = hits[index];
			if (!hit) return;
			const rect = selectedRowRef.current?.getBoundingClientRect();
			setMenu({ hit, x: rect ? rect.left + 24 : 200, y: rect ? rect.bottom : 200 });
		},
		[hits]
	);

	const { selectedIndex, setSelectedIndex, handleKeyDown } = useListNavigation({
		listLength: hits.length,
		onSelect: (index) => {
			const hit = hits[index];
			if (hit) jump(hit);
		},
		onSelectAlternate: openMenuForIndex,
		enablePageNavigation: true,
		wrap: true,
	});

	// A new search starts at the top. Live output only rebuilds the corpus: the
	// selected message stays selected (by key) so arrowing through results works
	// while agents stream, and only falls back to the top once it is gone.
	const searchInputs = useMemo(
		() => ({ debouncedQuery, regexMode, caseSensitive, filters }),
		[debouncedQuery, regexMode, caseSensitive, filters]
	);
	const lastSearchInputsRef = useRef(searchInputs);
	const selectedKeyRef = useRef<string | undefined>(undefined);
	useEffect(() => {
		const newSearch = lastSearchInputsRef.current !== searchInputs;
		lastSearchInputsRef.current = searchInputs;
		const kept = newSearch ? -1 : hits.findIndex((hit) => hit.key === selectedKeyRef.current);
		setSelectedIndex(kept >= 0 ? kept : 0);
	}, [hits, searchInputs, setSelectedIndex]);
	useEffect(() => {
		selectedKeyRef.current = hits[selectedIndex]?.key;
	}, [hits, selectedIndex]);

	useEffect(() => {
		selectedRowRef.current?.scrollIntoView({ block: 'nearest' });
	}, [selectedIndex]);

	const clearQuery = useCallback(() => {
		if (query) setQuery('');
		else onClose();
	}, [query, onClose]);

	const onInputKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			// Enter during an IME composition confirms the candidate; leave it to the input method.
			if (isImeComposing(e)) return;
			// Opt+Cmd+R toggles regex and Opt+Cmd+C toggles case, mirroring the chips.
			if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyR') {
				e.preventDefault();
				setRegexMode((prev) => !prev);
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyC') {
				e.preventDefault();
				setCaseSensitive((prev) => !prev);
				return;
			}
			if (e.key === 'Enter') e.stopPropagation();
			handleKeyDown(e);
		},
		[handleKeyDown]
	);

	const toggleFacet = useCallback((dimension: RecallFacetDimension, value: string) => {
		setFilters((prev) => cycleFacetFilter(prev, dimension, value));
	}, []);

	const selected = hits[selectedIndex];
	const filtersOn = hasFacetFilters(filters);

	// The preview marks every hit with the chat Find bar's matcher, ticks them on
	// its scrollbar, and opens each message on its first hit.
	const proseStyles = useMemo(
		() =>
			`${generateTerminalProseStyles(theme, `.${PREVIEW_PROSE_SCOPE}`)}\n${outputSearchHighlightCss(theme, PREVIEW_HIGHLIGHTS)}`,
		[theme]
	);
	const previewSearch = useOutputSearchMatching({
		containerRef: previewScrollRef,
		outputSearchOpen: selected !== undefined,
		outputSearchRegex: regexMode,
		caseSensitive,
		debouncedSearchQuery: trimmedQuery,
		contentRevision: selected ? `${selected.key}:${selected.text.length}` : null,
		highlightNames: PREVIEW_HIGHLIGHTS,
		rescanOnMutation: true,
		maxMatches: PREVIEW_MAX_MARKS,
	});
	const { goToMatch: goToPreviewMatch } = previewSearch;
	const selectedKey = selected?.key;
	useEffect(() => {
		if (!selectedKey) return;
		previewScrollRef.current?.scrollTo({ top: 0 });
		goToPreviewMatch(0);
	}, [selectedKey, trimmedQuery, regexMode, caseSensitive, goToPreviewMatch]);

	const status = (() => {
		if (result.error) return result.error;
		if (!trimmedQuery) {
			return `Searching ${result.agentCount} agent${result.agentCount === 1 ? '' : 's'}. Type to search every conversation.`;
		}
		if (result.totalMatches === 0) return 'No messages match.';
		const shown = result.truncated
			? `${hits.length} of ${result.totalMatches}+`
			: `${result.totalMatches}`;
		return `${shown} message${result.totalMatches === 1 ? '' : 's'}`;
	})();

	return (
		<Modal
			theme={theme}
			title="Recall"
			subtitle={recallKeys ? formatShortcutKeys(recallKeys) : undefined}
			headerIcon={<ScanSearch className="w-5 h-5" style={{ color: theme.colors.accent }} />}
			headerVariant="surface"
			priority={MODAL_PRIORITIES.RECALL}
			onClose={onClose}
			onEscape={clearQuery}
			resizeKey="recall"
			width={defaultModalSize.width}
			defaultSize={defaultModalSize}
			minSize={{ width: 720, height: 420 }}
			testId="recall-modal"
			contentClassName="flex-1 min-h-0 flex flex-col"
		>
			<div ref={bodyRef} className="flex flex-1 min-h-0 select-none" data-testid="recall-body">
				{/* Facet rail */}
				<aside
					ref={facetResize.panelRef}
					className="relative shrink-0 border-r"
					style={{ borderColor: theme.colors.border, width: columns.facetWidth }}
					aria-label="Filters"
					data-testid="recall-facets"
				>
					<PanelResizeHandle
						theme={theme}
						edge="right"
						isResizing={facetResize.isResizing}
						onResizeStart={facetResize.onResizeStart}
						onReset={facetStore.reset}
						label="Resize filters"
						testId="recall-facets-resize"
					/>
					<div className="h-full overflow-y-auto p-2 space-y-3">
						{filtersOn && (
							<button
								type="button"
								onClick={() => setFilters({})}
								className="w-full text-xs px-2 py-1 rounded hover:bg-white/10 text-left"
								style={{ color: theme.colors.accent }}
							>
								Clear all filters
							</button>
						)}
						{RECALL_FACET_DIMENSIONS.map((dimension) => {
							const values = result.facets[dimension];
							if (!values.length) return null;
							const showAll = expanded[dimension] === true;
							const visible = showAll ? values : values.slice(0, FACET_PREVIEW_COUNT);
							return (
								<section key={dimension} data-testid={`recall-facet-${dimension}`}>
									<div
										className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wide"
										style={{ color: theme.colors.textDim }}
									>
										{RECALL_FACET_LABELS[dimension]}
									</div>
									{visible.map((value) => (
										<FacetRow
											key={value.value}
											value={value}
											theme={theme}
											onToggle={() => toggleFacet(dimension, value.value)}
										/>
									))}
									{values.length > FACET_PREVIEW_COUNT && (
										<button
											type="button"
											onClick={() => setExpanded((prev) => ({ ...prev, [dimension]: !showAll }))}
											className="px-2 py-0.5 text-xs-plus hover:underline"
											style={{ color: theme.colors.textDim }}
										>
											{showAll ? 'Show fewer' : `Show all ${values.length}`}
										</button>
									)}
								</section>
							);
						})}
					</div>
				</aside>

				{/* Search and results */}
				<div className="flex-1 min-w-0 flex flex-col">
					<div
						className="flex items-center gap-2 px-3 py-2 border-b"
						style={{ borderColor: theme.colors.border }}
					>
						<ScanSearch className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
						<input
							ref={inputRef}
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={onInputKeyDown}
							placeholder="Search every agent's conversations"
							aria-label="Search every agent's conversations"
							data-testid="recall-input"
							className="flex-1 min-w-0 bg-transparent outline-none text-sm select-text"
							style={{ color: theme.colors.textMain }}
						/>
						<button
							type="button"
							onClick={() => setCaseSensitive((v) => !v)}
							title="Match case (Opt+Cmd+C)"
							aria-pressed={caseSensitive}
							className="p-1 rounded hover:bg-white/10"
							style={{
								color: caseSensitive ? theme.colors.accent : theme.colors.textDim,
								backgroundColor: caseSensitive ? theme.colors.accentDim : undefined,
							}}
						>
							<CaseSensitive className="w-4 h-4" />
						</button>
						<button
							type="button"
							onClick={() => setRegexMode((v) => !v)}
							title="Regular expression (Opt+Cmd+R)"
							aria-pressed={regexMode}
							className="p-1 rounded hover:bg-white/10"
							style={{
								color: regexMode ? theme.colors.accent : theme.colors.textDim,
								backgroundColor: regexMode ? theme.colors.accentDim : undefined,
							}}
						>
							<Regex className="w-4 h-4" />
						</button>
					</div>
					<div
						className="px-3 py-1 text-xs-plus border-b"
						style={{
							borderColor: theme.colors.border,
							color: result.error ? theme.colors.error : theme.colors.textDim,
						}}
						data-testid="recall-status"
					>
						{status}
					</div>
					<div className="flex-1 overflow-y-auto" role="listbox" aria-label="Results">
						{hits.map((hit, index) => {
							const isSelected = index === selectedIndex;
							return (
								<button
									key={hit.key}
									ref={isSelected ? selectedRowRef : undefined}
									type="button"
									role="option"
									aria-selected={isSelected}
									data-testid="recall-hit"
									// The search box drives the list: a click selects the row but leaves
									// the caret in the box, so Enter, Cmd+Enter and the arrows keep working.
									tabIndex={-1}
									onMouseDown={(e) => e.preventDefault()}
									onClick={() => setSelectedIndex(index)}
									onDoubleClick={() => jump(hit)}
									onContextMenu={(e) => {
										e.preventDefault();
										setSelectedIndex(index);
										setMenu({ hit, x: e.clientX, y: e.clientY });
									}}
									className="w-full text-left px-3 py-2 border-b flex flex-col gap-0.5"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: isSelected ? theme.colors.accentDim : undefined,
									}}
								>
									<div className="flex items-center gap-2 text-xs min-w-0">
										<span className="font-medium truncate" style={{ color: theme.colors.textMain }}>
											{hit.agentName}
										</span>
										<span className="truncate" style={{ color: theme.colors.textDim }}>
											{hit.tabName}
										</span>
										{hit.closed && (
											<MiniBadge
												theme={theme}
												label="Closed"
												title="This tab is closed. Opening the result reopens it."
											/>
										)}
										<span className="ml-auto shrink-0" style={{ color: theme.colors.textDim }}>
											{RECALL_SPEAKER_LABELS[hit.speaker]} · {formatRelativeTime(hit.timestamp)}
										</span>
									</div>
									<HighlightSnippet
										snippet={hit.snippet}
										range={hit.range}
										truncatedStart={hit.truncatedStart}
										truncatedEnd={hit.truncatedEnd}
										theme={theme}
									/>
								</button>
							);
						})}
					</div>
				</div>

				{/* Preview */}
				<section
					ref={previewResize.panelRef}
					className="relative shrink-0 border-l flex flex-col min-h-0"
					style={{ borderColor: theme.colors.border, width: columns.previewWidth }}
					aria-label="Preview"
					data-testid="recall-preview"
				>
					<PanelResizeHandle
						theme={theme}
						edge="left"
						isResizing={previewResize.isResizing}
						onResizeStart={previewResize.onResizeStart}
						onReset={previewStore.reset}
						label="Resize preview"
						testId="recall-preview-resize"
					/>
					{selected ? (
						<>
							{/* Outside the scroller, so the hit scan never reads its own CSS. */}
							<style>{proseStyles}</style>
							<div
								className="px-3 py-2 border-b text-xs"
								style={{ borderColor: theme.colors.border }}
							>
								<div className="font-medium truncate" style={{ color: theme.colors.textMain }}>
									{selected.agentName} / {selected.tabName}
								</div>
								<div style={{ color: theme.colors.textDim }}>
									{RECALL_SPEAKER_LABELS[selected.speaker]} ·{' '}
									{new Date(selected.timestamp).toLocaleString()}
									{' · '}
									{selected.hostLabel}
								</div>
							</div>
							<div
								ref={previewScrollRef}
								className={`flex-1 overflow-y-auto p-3 select-text ${PREVIEW_PROSE_SCOPE}`}
								data-testid="recall-preview-scroll"
							>
								<DataviewSourceProvider agentId={selected.agentId}>
									<PreviewMessage text={selected.text} theme={theme} />
								</DataviewSourceProvider>
							</div>
							<SearchScrollMarkers
								scrollRef={previewScrollRef}
								matchCount={previewSearch.totalMatches}
								currentIndex={previewSearch.currentMatchIndex}
								revision={previewSearch.matchesRevision}
								measure={previewSearch.measureMatchPositions}
								onSelect={goToPreviewMatch}
								matchColor={theme.colors.warning}
								currentColor={theme.colors.accent}
							/>
							<div
								className="px-3 py-1.5 border-t text-xs-plus flex items-center gap-1"
								style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
							>
								<CornerDownLeft className="w-3 h-3" /> jump
								<span className="mx-1">·</span>
								{formatShortcutKeys(['Meta', 'Enter'])} or right-click for actions
							</div>
						</>
					) : (
						<div className="p-3 text-xs" style={{ color: theme.colors.textDim }}>
							{trimmedQuery ? 'Select a result to preview it.' : 'Results show here.'}
						</div>
					)}
				</section>
			</div>
			{menu && (
				<ActionsMenu state={menu} theme={theme} onJump={jump} onClose={() => setMenu(null)} />
			)}
		</Modal>
	);
}
