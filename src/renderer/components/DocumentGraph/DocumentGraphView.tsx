/**
 * DocumentGraphView - Main container component for the markdown document graph visualization.
 *
 * Uses a canvas-based MindMap component with deterministic layout.
 *
 * Features:
 * - Centered mind map layout with focus document in the middle
 * - Left/right columns for alphabetized document links
 * - External URLs clustered at the bottom
 * - Neighbor depth slider for focused ego-network views
 * - Search highlighting
 * - Keyboard navigation (arrow keys, Enter to recenter, O to open)
 * - Theme-aware styling throughout
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	X,
	Network,
	ExternalLink,
	Unlink,
	RefreshCw,
	Search,
	ChevronDown,
	Sliders,
	AlertCircle,
	RotateCcw,
	HelpCircle,
	Calendar,
	CheckSquare,
	Type,
	ChevronLeft,
	ChevronRight,
	ZoomIn,
	Move,
	Camera,
	Copy,
	Download,
} from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import type { Theme } from '../../types';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { usePersistedPanelWidth } from '../../hooks/ui/usePersistedPanelWidth';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { viewportModalSize } from '../../utils/modalSizing';
import {
	previewMaxWidthForContainer,
	PREVIEW_DEFAULT_WIDTH,
	PREVIEW_MIN_WIDTH,
	PREVIEW_MAX_WIDTH,
	PREVIEW_WIDTH_STORAGE_KEY,
} from './previewPaneSizing';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { Modal, ModalFooter } from '../ui/Modal';
import { useDebouncedCallback } from '../../hooks/utils';
import {
	buildGraphData,
	loadGraphCollection,
	ProgressData,
	GraphNodeData,
	CachedExternalData,
	invalidateCacheForFiles,
	BacklinkUpdateData,
	GraphData,
	PartialUpdate,
} from './graphDataBuilder';
import {
	MindMap,
	MindMapNode,
	MindMapLink,
	convertToMindMapData,
	NodePositionOverride,
} from './MindMap';
import {
	type MindMapLayoutType,
	LAYOUT_LABELS,
	MIND_MAP_LAYOUT_TYPES,
	nextMindMapLayout,
	SPACING_SCALE_DEFAULT,
	SPACING_SCALE_MIN,
	SPACING_SCALE_MAX,
	SPACING_SCALE_STEP,
} from './mindMapLayouts';
import {
	canvasMaxDepth,
	formatNeighborDepth,
	NEIGHBOR_DEPTH_ALL,
	NEIGHBOR_DEPTH_MAX,
	nextNeighborDepth,
} from './neighborDepth';
import {
	clampPreviewCharLimit,
	formatPreviewCharLimit,
	isPreviewOff,
	nextPreviewCharLimit,
	PREVIEW_CHAR_LIMIT_MAX,
	PREVIEW_CHAR_LIMIT_MIN,
	PREVIEW_CHAR_LIMIT_STEP,
} from './previewCharLimit';
import { NodeContextMenu } from './NodeContextMenu';
import { GraphLegend } from './GraphLegend';
import { previewHistoryStep } from './previewHistoryKeys';
import {
	DEFAULT_SCROLL_MODE,
	SCROLL_MODE_LABELS,
	SCROLL_MODE_STORAGE_KEY,
	nextScrollMode,
	scrollModeFromPans,
	scrollModePans,
	type GraphScrollMode,
} from './scrollMode';
import { usePersistedToggle } from '../../hooks/ui/usePersistedToggle';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { DataviewSourceProvider } from '../Markdown/components/DataviewSourceContext';
import { generateProseStyles } from '../../utils/markdownConfig';
import { safeClipboardWriteImage } from '../../utils/clipboard';
import { copyTextWithFlash } from '../../utils/inlineCodeCopy';
import { saveImageDataUrlToDisk } from '../../utils/imageExport';
import { notifyToast } from '../../stores/notificationStore';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { fileTimestampSlug, getBasename } from '../../../shared/formatters';
import { buildFileTreeFromPaths } from '../../utils/fileTree';
import { countMarkdownTasks } from '../FilePreview/filePreviewUtils';
import { logger } from '../../utils/logger';
import { fileOpRemoteId } from '../../services/pathPicker';
import { useSettingsStore } from '../../stores/settingsStore';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { isTextInputTarget } from '../../utils/messageScrollNavigation';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

/** Debounce delay for graph rebuilds when settings change (ms) */
const GRAPH_REBUILD_DEBOUNCE_DELAY = 300;

/**
 * Width of the toolbar's search box, in px.
 *
 * Wide enough for the full "Search documents..." placeholder at `text-sm` plus
 * both icon gutters. It was 180, which clipped the hint mid-word.
 */
export const SEARCH_BOX_WIDTH = 230;
/** Default maximum number of nodes to load initially */
const DEFAULT_MAX_NODES = 200;
/** Number of additional nodes to load when clicking "Load more" */
const LOAD_MORE_INCREMENT = 25;

/**
 * Format date for display in footer
 */
const formatDate = (date: Date): string => {
	return date.toLocaleDateString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
	});
};

function convertGraphSlice(
	rawNodes: Array<{ id: string; data: GraphNodeData }>,
	rawEdges: Array<{ source: string; target: string; type?: string }>,
	previewCharLimit: number
) {
	return convertToMindMapData(
		rawNodes.map((n) => ({ id: n.id, data: n.data })),
		rawEdges.map((e) => ({ source: e.source, target: e.target, type: e.type })),
		previewCharLimit
	);
}

function useDismissibleOverlayLayer(active: boolean, dismiss: () => void) {
	useModalLayer(MODAL_PRIORITIES.DOCUMENT_GRAPH + 1, undefined, dismiss, {
		type: 'overlay',
		blocksLowerLayers: false,
		capturesFocus: false,
		focusTrap: 'none',
		enabled: active,
	});
}

function ToolbarPillButton({
	onClick,
	theme,
	active = false,
	tone = 'accent',
	inactiveColor,
	size = 'sm',
	title,
	ariaLabel,
	ariaPressed,
	testId,
	children,
}: {
	onClick: () => void;
	theme: Theme;
	active?: boolean;
	tone?: 'accent' | 'warning';
	inactiveColor?: string;
	size?: 'sm' | 'xs';
	title?: string;
	ariaLabel?: string;
	ariaPressed?: boolean;
	testId?: string;
	children: React.ReactNode;
}) {
	const base = tone === 'warning' ? theme.colors.warning : theme.colors.accent;
	const restBg = `${base}${active ? '25' : '10'}`;
	const color = active ? base : (inactiveColor ?? theme.colors.textDim);
	return (
		<button
			onClick={onClick}
			className={`flex items-center gap-1.5 rounded transition-colors whitespace-nowrap ${
				size === 'xs' ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm'
			}`}
			style={{ backgroundColor: restBg, color }}
			onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = `${base}30`)}
			onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = restBg)}
			title={title}
			aria-label={ariaLabel}
			aria-pressed={ariaPressed}
			data-testid={testId}
		>
			{children}
		</button>
	);
}

function ToolbarIconButton({
	onClick,
	theme,
	title,
	disabled,
	children,
}: {
	onClick: () => void;
	theme: Theme;
	title: string;
	disabled?: boolean;
	children: React.ReactNode;
}) {
	return (
		<button
			onClick={onClick}
			className="p-1.5 rounded transition-colors phone:order-[-1]"
			style={{ color: theme.colors.textDim }}
			onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = `${theme.colors.accent}20`)}
			onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
			title={title}
			disabled={disabled}
		>
			{children}
		</button>
	);
}

function SliderPopover({
	theme,
	label,
	valueText,
	min,
	max,
	step,
	value,
	onChange,
	ticks,
	description,
	minWidth,
}: {
	theme: Theme;
	label: string;
	valueText: string;
	min: number;
	max: number;
	step?: number;
	value: number;
	onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
	ticks: string[];
	description: string;
	minWidth: number;
}) {
	return (
		<div
			className="absolute top-full right-0 mt-2 p-3 rounded-lg z-[60] phone:left-3 phone:right-3"
			style={{ ...elevatedSurfaceStyle(theme), minWidth }}
		>
			<div className="flex items-center justify-between mb-2">
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					{label}
				</span>
				<span className="text-xs font-mono" style={{ color: theme.colors.textMain }}>
					{valueText}
				</span>
			</div>
			<input
				type="range"
				min={min}
				max={max}
				step={step}
				value={value}
				onChange={onChange}
				className="w-full"
				style={{ accentColor: theme.colors.accent }}
			/>
			<div className="flex justify-between text-xs mt-1" style={{ color: theme.colors.textDim }}>
				{ticks.map((tick) => (
					<span key={tick}>{tick}</span>
				))}
			</div>
			<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
				{description}
			</p>
		</div>
	);
}

function GraphEmptyState({
	theme,
	heading,
	subtext,
}: {
	theme: Theme;
	heading: string;
	subtext: string;
}) {
	return (
		<div
			className="h-full flex flex-col items-center justify-center gap-2"
			style={{ color: theme.colors.textDim }}
		>
			<Network className="w-12 h-12 opacity-30" />
			<p className="text-lg">{heading}</p>
			<p className="text-sm opacity-70">{subtext}</p>
		</div>
	);
}

function FooterStatusBadge({
	theme,
	title,
	children,
}: {
	theme: Theme;
	title: string;
	children: React.ReactNode;
}) {
	return (
		<span
			className="flex items-center gap-1.5 px-2 py-1 rounded text-xs"
			style={{
				backgroundColor: `${theme.colors.accent}15`,
				color: theme.colors.textDim,
			}}
			title={title}
		>
			<Spinner size={12} color={theme.colors.accent} />
			<span>{children}</span>
		</span>
	);
}

function ScreenshotActionButton({
	buttonRef,
	onClick,
	theme,
	icon,
	title,
	description,
}: {
	buttonRef?: React.Ref<HTMLButtonElement>;
	onClick: () => void;
	theme: Theme;
	icon: React.ReactNode;
	title: string;
	description: string;
}) {
	return (
		<button
			ref={buttonRef}
			onClick={onClick}
			className="card-button w-full flex items-center gap-3 px-3 py-2.5 rounded text-sm text-left transition-colors"
			style={{
				backgroundColor: `${theme.colors.accent}10`,
				color: theme.colors.textMain,
			}}
			onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = `${theme.colors.accent}25`)}
			onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = `${theme.colors.accent}10`)}
		>
			{icon}
			<span>
				{title}
				<span className="block text-xs" style={{ color: theme.colors.textDim }}>
					{description}
				</span>
			</span>
		</button>
	);
}

/**
 * Props for the DocumentGraphView component
 */
export interface DocumentGraphViewProps {
	/** Whether the modal is open */
	isOpen: boolean;
	/** Callback to close the modal */
	onClose: () => void;
	/** Current theme */
	theme: Theme;
	/** Root directory path to scan for markdown files */
	rootPath: string;
	/** Optional callback when a document node is double-clicked */
	onDocumentOpen?: (filePath: string) => void;
	/** Optional callback when an external link node is double-clicked */
	onExternalLinkOpen?: (url: string) => void;
	/** Required file path (relative to rootPath) to focus on - the center of the mind map */
	focusFilePath: string;
	/**
	 * Explicit set of files to graph (relative to rootPath). Switches the view
	 * from FOCUS mode ("what does this document reach?") to SCOPE mode ("how do
	 * these documents relate, and which of them relate to nothing?").
	 */
	scopeFiles?: string[];
	/** Directory whose markdown files form the scope. Ignored when `scopeFiles` is set. */
	scopeDirectory?: string;
	/** Callback when focus file is consumed (cleared after focusing) */
	onFocusFileConsumed?: () => void;
	/**
	 * Ask before closing. Defaults to true.
	 *
	 * The prompt exists because a graph is usually WORK: a layout picked, a
	 * depth widened, nodes dragged into place, all of it thrown away by one
	 * stray Escape. It is worth nothing when closing is cheap - a graph opened
	 * from another surface goes straight back to it, and a user who has turned
	 * the prompt off in Settings has said the trade is not worth it to them.
	 */
	confirmOnClose?: boolean;
	/** Default setting for showing external links (from settings) */
	defaultShowExternalLinks?: boolean;
	/** Callback to persist external links toggle changes */
	onExternalLinksChange?: (show: boolean) => void;
	/** Default maximum number of nodes to load (from settings) */
	defaultMaxNodes?: number;
	/** Default neighbor depth for focus mode (from settings) */
	defaultNeighborDepth?: number;
	/** Callback to persist neighbor depth changes */
	onNeighborDepthChange?: (depth: number) => void;
	/** Default preview character limit (from settings) */
	defaultPreviewCharLimit?: number;
	/** Callback to persist preview character limit changes */
	onPreviewCharLimitChange?: (limit: number) => void;
	/** Default layout algorithm type (from settings, with per-agent override) */
	defaultLayoutType?: MindMapLayoutType;
	/** Callback to persist layout type changes */
	onLayoutTypeChange?: (type: MindMapLayoutType) => void;
	/**
	 * Where the graph's files live, as `pathPickerRemoteId(session)` returns it: `undefined` for
	 * this machine, a remote id for that remote, and `null` for an SSH agent whose remote is not
	 * resolved yet. A `null` graph reads nothing and shows the words a file operation shows
	 * (`UNRESOLVED_REMOTE_MESSAGE`), so it never draws this machine's files for a remote agent.
	 */
	sshRemoteId?: string | null;
	/** The agent whose documents these are. The preview runs a note's Dataview queries as this agent. */
	agentId?: string;
	/**
	 * What to call this graph in the header, the dialog label, and the close
	 * prompt. Same component either way - a graph over the agent's memory
	 * directory is a "Memory Graph" to the user, and reading "Document Graph"
	 * there makes it look like the wrong surface opened.
	 */
	title?: string;
}

/** One document in the preview panel, with the remote it was read from. */
interface PreviewEntry {
	path: string;
	relativePath: string;
	name: string;
	content: string;
	/** The resolved remote the content came from, so its links and images read the same disk. */
	remoteId: string | undefined;
	/** The graph root the entry was read under, so its relative links resolve against it. */
	rootPath: string;
}

/**
 * DocumentGraphView component
 */
export function DocumentGraphView({
	isOpen,
	onClose,
	theme,
	rootPath,
	onDocumentOpen,
	onExternalLinkOpen,
	focusFilePath,
	scopeFiles,
	scopeDirectory,
	onFocusFileConsumed: _onFocusFileConsumed,
	confirmOnClose = true,
	defaultShowExternalLinks = false,
	onExternalLinksChange,
	defaultMaxNodes = DEFAULT_MAX_NODES,
	defaultNeighborDepth = 2,
	onNeighborDepthChange,
	defaultPreviewCharLimit = 100,
	onPreviewCharLimitChange,
	defaultLayoutType = 'hierarchical',
	onLayoutTypeChange,
	sshRemoteId,
	agentId,
	title = 'Document Graph',
}: DocumentGraphViewProps) {
	const bionifyReadingMode = useSettingsStore((s) => s.bionifyReadingMode);
	// Graph data state
	const [nodes, setNodes] = useState<MindMapNode[]>([]);
	const [links, setLinks] = useState<MindMapLink[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [progress, setProgress] = useState<ProgressData | null>(null);

	/**
	 * Files in the scope that connect to nothing else in it. Reported by the
	 * builder rather than re-derived here: it owns the edge list, and a second
	 * opinion about what counts as connected is a second thing to get wrong.
	 */
	const [orphanFiles, setOrphanFiles] = useState<string[]>([]);

	// Settings state
	const [includeExternalLinks, setIncludeExternalLinks] = useState(defaultShowExternalLinks);
	// Orphans start visible: the whole reason to graph a hand-picked scope is to
	// see which of those documents stand alone, so hiding them by default would
	// hide the answer.
	const [showOrphans, setShowOrphans] = useState(true);
	const [neighborDepth, setNeighborDepth] = useState(defaultNeighborDepth);
	const [showDepthSlider, setShowDepthSlider] = useState(false);
	const [previewCharLimit, setPreviewCharLimit] = useState(defaultPreviewCharLimit);
	const [showPreviewSlider, setShowPreviewSlider] = useState(false);
	// The toolbar pill reads "active" whenever previews are not at the shipped
	// 100-character default - Off is as deliberate a choice as 500 is.
	const previewNonDefault = previewCharLimit !== 100;
	const [layoutType, setLayoutType] = useState<MindMapLayoutType>(defaultLayoutType);
	const [showLayoutDropdown, setShowLayoutDropdown] = useState(false);
	const [spacingScale, setSpacingScale] = useState<number>(SPACING_SCALE_DEFAULT);
	// Bumped by `F` to re-frame the whole graph. A token rather than a callback
	// because the transform lives inside the canvas component.
	const [fitToken, setFitToken] = useState(0);
	// What the scroll wheel does. Persisted because it is a working posture
	// rather than a per-visit choice: a user reading a wide graph in Pan mode
	// should not have to switch back every time the graph is reopened.
	const { value: scrollPans, setValue: setScrollPans } = usePersistedToggle(
		SCROLL_MODE_STORAGE_KEY,
		scrollModePans(DEFAULT_SCROLL_MODE)
	);
	const scrollMode = scrollModeFromPans(scrollPans);
	// The Help panel's segmented control names a destination while `S` and the
	// pill flip, so clicking the mode you are already in is a no-op rather than
	// a toggle that undoes itself. Both go through the same setter, and the flip
	// goes through `nextScrollMode` for the same reason `L` goes through
	// `nextMindMapLayout`: one place decides what comes next.
	const setScrollMode = useCallback(
		(mode: GraphScrollMode) => setScrollPans(scrollModePans(mode)),
		[setScrollPans]
	);
	const toggleScrollMode = useCallback(
		() => setScrollMode(nextScrollMode(scrollMode)),
		[setScrollMode, scrollMode]
	);

	// Close all other dropdowns when opening one
	const openDropdown = (which: 'depth' | 'preview' | 'layout') => {
		setShowDepthSlider(which === 'depth' ? (v) => !v : false);
		setShowPreviewSlider(which === 'preview' ? (v) => !v : false);
		setShowLayoutDropdown(which === 'layout' ? (v) => !v : false);
	};

	// Sync settings state with prop changes
	useEffect(() => {
		setLayoutType(defaultLayoutType);
	}, [defaultLayoutType]);

	// Selection state
	const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
	const [selectedNode, setSelectedNode] = useState<MindMapNode | null>(null);
	const [searchQuery, setSearchQuery] = useState('');

	// Preview panel state
	const [previewFile, setPreviewFile] = useState<PreviewEntry | null>(null);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);

	// Preview navigation history (for back/forward through wiki link clicks)
	const [previewHistory, setPreviewHistory] = useState<PreviewEntry[]>([]);
	const [previewHistoryIndex, setPreviewHistoryIndex] = useState(-1);
	/** Bumped on every open, close, Back and Forward, so only the newest preview read is shown. */
	const previewTargetRef = useRef(0);

	// All markdown files discovered during scanning (for wiki-link resolution)
	const [allMarkdownFiles, setAllMarkdownFiles] = useState<string[]>([]);

	// Build file tree from ALL markdown files for wiki-link resolution in preview
	// This enables linking to files that aren't currently loaded in the graph view
	const previewFileTree = useMemo(() => {
		return buildFileTreeFromPaths(allMarkdownFiles);
	}, [allMarkdownFiles]);

	// Pagination state
	const [totalDocuments, setTotalDocuments] = useState(0);
	const [loadedDocuments, setLoadedDocuments] = useState(0);
	const [hasMore, setHasMore] = useState(false);
	const [maxNodes, setMaxNodes] = useState(defaultMaxNodes);

	// Cached external data for instant toggling (without re-scanning)
	const [_cachedExternalData, setCachedExternalData] = useState<CachedExternalData | null>(null);
	const [_internalLinkCount, setInternalLinkCount] = useState(0);

	// Store already-converted MindMap nodes/links for toggling (with all required fields)
	const [documentOnlyNodes, setDocumentOnlyNodes] = useState<MindMapNode[]>([]);
	const [documentOnlyLinks, setDocumentOnlyLinks] = useState<MindMapLink[]>([]);
	const [allNodesWithExternal, setAllNodesWithExternal] = useState<MindMapNode[]>([]);
	const [allLinksWithExternal, setAllLinksWithExternal] = useState<MindMapLink[]>([]);

	// Context menu state
	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		nodeId: string;
		nodeData: GraphNodeData;
	} | null>(null);

	// Close confirmation modal state
	const [showCloseConfirmation, setShowCloseConfirmation] = useState(false);
	const confirmCloseButtonRef = useRef<HTMLButtonElement>(null);

	// Screenshot modal state
	const [showScreenshotModal, setShowScreenshotModal] = useState(false);
	const screenshotCopyButtonRef = useRef<HTMLButtonElement>(null);

	// Container refs
	const containerRef = useRef<HTMLDivElement>(null);
	const graphContainerRef = useRef<HTMLDivElement>(null);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const mindMapContainerRef = useRef<HTMLDivElement>(null);
	const previewContentRef = useRef<HTMLDivElement>(null);
	const [graphDimensions, setGraphDimensions] = useState({ width: 800, height: 600 });

	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	// Track whether data has been loaded
	const hasLoadedDataRef = useRef(false);
	// The collection document whose `graph-layout` / `graph-depth` already
	// seeded this open. Those are starting points, not settings: once applied,
	// a rebuild (file change, preview limit) must not undo what the user picked.
	const collectionSeededForRef = useRef<string | null>(null);
	// The center the in-flight build was asked for, read by the streaming
	// handler. Differs from `focusFilePath` when a collection document hands
	// the center to its `graph-focus` (or to the builder's auto-pick).
	const buildFocusRef = useRef(focusFilePath);
	const prevRootPathRef = useRef(rootPath);

	// Focus file tracking - activeFocusFile is the current center of the mind map
	// Initially set from props, but can change when user double-clicks a node
	const [activeFocusFile, setActiveFocusFile] = useState<string | null>(focusFilePath);

	// Track if legend is expanded for layer stack
	const [legendExpanded, setLegendExpanded] = useState(false);

	// Node position overrides from user drag operations
	// Persisted across modal close/reopen, cleared on focus/depth changes
	const [nodePositions, setNodePositions] = useState<Map<string, NodePositionOverride>>(new Map());

	// Track the focus/depth that the positions were created for
	const positionsContextRef = useRef<{ focusFile: string | null; depth: number } | null>(null);

	// Selected node file stats (created/modified dates)
	const [selectedNodeStats, setSelectedNodeStats] = useState<{
		createdAt: Date | null;
		modifiedAt: Date | null;
	} | null>(null);

	// Selected node task counts
	const [selectedNodeTasks, setSelectedNodeTasks] = useState<{
		completed: number;
		total: number;
	} | null>(null);

	// Backlink loading state
	const [backlinksLoading, setBacklinksLoading] = useState(false);
	const [backlinkProgress, setBacklinkProgress] = useState<{
		scanned: number;
		total: number;
	} | null>(null);
	const abortBacklinkScanRef = useRef<(() => void) | null>(null);
	const currentGraphDataRef = useRef<GraphData | null>(null);

	// Progressive expansion state - true while BFS is still walking outward after
	// the focus node has been rendered. Drives the non-blocking "expanding graph"
	// badge in the bottom-left corner.
	const [expandingGraph, setExpandingGraph] = useState(false);
	const [expandProgress, setExpandProgress] = useState<{
		depth: number;
		loaded: number;
	} | null>(null);
	// Tracks whether the streaming flow has emitted at least the focus node.
	// Once true, the final state-replacement at the end of loadGraphData becomes
	// a no-op overlay rather than a fresh setNodes() that would visibly flash.
	const streamingActiveRef = useRef(false);

	/**
	 * Handle escape.
	 *
	 * The body lives in `escapeLadderRef`, assigned during render further down
	 * where the search query, the node list, and `handleNodeSelect` are all in
	 * scope. Registering this stable wrapper instead keeps the layer
	 * registration from re-running on every keystroke in the search box.
	 */
	const escapeLadderRef = useRef<() => void>(() => {});
	const handleEscapeRequest = useCallback(() => {
		escapeLadderRef.current();
	}, []);

	/** The bottom rung: confirm first, unless closing is cheap enough not to. */
	const requestClose = useCallback(() => {
		if (!confirmOnClose) {
			onCloseRef.current();
			return;
		}
		setShowCloseConfirmation(true);
	}, [confirmOnClose]);

	// Register open dropdowns / legend with the layer stack so Escape dismisses them first.
	useDismissibleOverlayLayer(showDepthSlider, () => setShowDepthSlider(false));
	useDismissibleOverlayLayer(showLayoutDropdown, () => setShowLayoutDropdown(false));
	useDismissibleOverlayLayer(legendExpanded, () => setLegendExpanded(false));

	/**
	 * Focus container on open
	 */
	useEffect(() => {
		if (isOpen) {
			containerRef.current?.focus();
		}
	}, [isOpen]);

	/**
	 * Focus mind map container when graph finishes loading
	 * This enables immediate keyboard navigation
	 */
	useEffect(() => {
		if (isOpen && !loading && !error && nodes.length > 0 && activeFocusFile) {
			// Small delay to ensure MindMap is rendered
			requestAnimationFrame(() => {
				mindMapContainerRef.current?.focus();
			});
		}
	}, [isOpen, loading, error, nodes.length, activeFocusFile]);

	/**
	 * Track graph container dimensions
	 */
	useEffect(() => {
		if (!isOpen || !graphContainerRef.current) return;

		const updateDimensions = () => {
			if (graphContainerRef.current) {
				const rect = graphContainerRef.current.getBoundingClientRect();
				setGraphDimensions({ width: rect.width, height: rect.height });
			}
		};

		updateDimensions();

		const resizeObserver = new ResizeObserver(updateDimensions);
		resizeObserver.observe(graphContainerRef.current);

		return () => resizeObserver.disconnect();
	}, [isOpen]);

	/**
	 * Handle progress updates from graphDataBuilder
	 */
	const handleProgress = useCallback((progressData: ProgressData) => {
		setProgress(progressData);
	}, []);

	const appendMindMapData = useCallback(
		(newMindMapNodes: MindMapNode[], newMindMapLinks: MindMapLink[]) => {
			setNodes((prev) => [...prev, ...newMindMapNodes]);
			setLinks((prev) => [...prev, ...newMindMapLinks]);
			setDocumentOnlyNodes((prev) => [...prev, ...newMindMapNodes]);
			setDocumentOnlyLinks((prev) => [...prev, ...newMindMapLinks]);
			setAllNodesWithExternal((prev) => [...prev, ...newMindMapNodes]);
			setAllLinksWithExternal((prev) => [...prev, ...newMindMapLinks]);
		},
		[]
	);

	/**
	 * Handle backlink updates from background scan
	 */
	const handleBacklinkUpdate = useCallback(
		(updateData: BacklinkUpdateData) => {
			setBacklinkProgress({ scanned: updateData.filesScanned, total: updateData.totalFiles });

			if (updateData.newNodes.length > 0 || updateData.newEdges.length > 0) {
				const { nodes: newMindMapNodes, links: newMindMapLinks } = convertGraphSlice(
					updateData.newNodes,
					updateData.newEdges,
					previewCharLimit
				);
				appendMindMapData(newMindMapNodes, newMindMapLinks);
				setLoadedDocuments((prev) => prev + updateData.newNodes.length);

				logger.info('[DocumentGraph] Added backlinks:', undefined, {
					newNodes: updateData.newNodes.length,
					newEdges: updateData.newEdges.length,
					progress: `${updateData.filesScanned}/${updateData.totalFiles}`,
				});
			}
		},
		[previewCharLimit, appendMindMapData]
	);

	/**
	 * Handle backlink scan completion
	 */
	const handleBacklinkComplete = useCallback(() => {
		setBacklinksLoading(false);
		setBacklinkProgress(null);
		abortBacklinkScanRef.current = null;
		logger.info('[DocumentGraph] Backlink scan complete');
	}, []);

	/**
	 * Handle streaming partial updates from buildGraphData. The focus node
	 * arrives first (so the user sees the graph instantly), then each BFS depth
	 * arrives as it completes. This is what makes the modal feel responsive
	 * over SSH.
	 */
	const handlePartialUpdate = useCallback(
		(update: PartialUpdate) => {
			const { nodes: newMindMapNodes, links: newMindMapLinks } = convertGraphSlice(
				update.newNodes,
				update.newEdges,
				previewCharLimit
			);

			if (update.phase === 'focus') {
				streamingActiveRef.current = true;
				setNodes(newMindMapNodes);
				setLinks(newMindMapLinks);
				setDocumentOnlyNodes(newMindMapNodes);
				setDocumentOnlyLinks(newMindMapLinks);
				setAllNodesWithExternal(newMindMapNodes);
				setAllLinksWithExternal(newMindMapLinks);
				setLoadedDocuments(update.loadedDocuments);
				setActiveFocusFile(buildFocusRef.current);
				setLoading(false);
				setExpandingGraph(true);
				setExpandProgress({ depth: 0, loaded: update.loadedDocuments });
				return;
			}

			appendMindMapData(newMindMapNodes, newMindMapLinks);
			setLoadedDocuments(update.loadedDocuments);
			setExpandProgress({ depth: update.currentDepth, loaded: update.loadedDocuments });
		},
		[previewCharLimit, appendMindMapData]
	);

	/**
	 * Load and build graph data
	 */
	const loadGraphData = useCallback(
		async (resetPagination = true) => {
			// Abort any ongoing backlink scan
			if (abortBacklinkScanRef.current) {
				abortBacklinkScanRef.current();
				abortBacklinkScanRef.current = null;
			}

			setLoading(true);
			setError(null);
			setProgress(null);
			setBacklinksLoading(false);
			setBacklinkProgress(null);
			streamingActiveRef.current = false;
			setExpandingGraph(false);
			setExpandProgress(null);

			if (resetPagination) {
				setMaxNodes(defaultMaxNodes);
			}

			try {
				logger.info('[DocumentGraph] Building graph data:', undefined, {
					rootPath,
					focusFilePath,
					includeExternalLinks,
					sshRemoteId: !!sshRemoteId,
				});

				// One document opened on its own may be a collection document that
				// asks to be graphed as a scope (see graphCollection.ts). "On its
				// own" is the focus graph, or a scope of exactly one file, which is
				// how `maestro-cli open-graph <file>` arrives. A wider scope wins.
				const singleDocument =
					scopeDirectory !== undefined
						? null
						: scopeFiles?.length
							? scopeFiles.length === 1
								? scopeFiles[0]
								: null
							: focusFilePath;
				const collection = singleDocument
					? await loadGraphCollection(rootPath, singleDocument, fileOpRemoteId(sshRemoteId))
					: null;
				// `neighborDepth` in this closure predates the seed below, so the
				// build reads the seeded depth directly.
				let buildDepth = neighborDepth;
				if (collection && collectionSeededForRef.current !== singleDocument) {
					collectionSeededForRef.current = singleDocument;
					// Local state only: the per-agent layout and depth preferences
					// stay as they were.
					const { layout, depth } = collection.directives;
					if (layout) setLayoutType(layout);
					if (depth !== undefined) {
						setNeighborDepth(depth);
						buildDepth = depth;
					}
				}
				const collectionScope = collection?.scopeFiles;
				const buildFocus = collectionScope ? (collection?.focusFile ?? '') : focusFilePath;
				buildFocusRef.current = buildFocus;

				const graphData = await buildGraphData({
					rootPath,
					// In collection scope the collection document is not drawn, so it
					// cannot be the center: take `graph-focus`, or '' to auto-pick.
					focusFile: buildFocus,
					scopeFiles: collectionScope ?? scopeFiles,
					scopeDirectory: collectionScope ? undefined : scopeDirectory,
					maxDepth: buildDepth > 0 ? buildDepth : 10, // Use large depth for "all"
					maxNodes: resetPagination ? defaultMaxNodes : maxNodes,
					onProgress: handleProgress,
					onPartialUpdate: handlePartialUpdate,
					// Throws for an unresolved remote; the catch below shows its words.
					sshRemoteId: fileOpRemoteId(sshRemoteId),
				});

				// Store reference to current graph data for backlink scanning
				currentGraphDataRef.current = graphData;

				logger.info('[DocumentGraph] Graph data built (outgoing links only):', undefined, {
					totalDocuments: graphData.totalDocuments,
					loadedDocuments: graphData.loadedDocuments,
					nodeCount: graphData.nodes.length,
					edgeCount: graphData.edges.length,
					internalLinkCount: graphData.internalLinkCount,
					externalLinkCount: graphData.cachedExternalData.totalLinkCount,
					externalDomains: graphData.cachedExternalData.domainCount,
					sampleNodeIds: graphData.nodes.slice(0, 5).map((n) => n.id),
				});

				// Update pagination state
				setTotalDocuments(graphData.totalDocuments);
				setLoadedDocuments(graphData.loadedDocuments);
				setHasMore(graphData.hasMore);

				// Store all markdown files for wiki-link resolution in preview panel
				setAllMarkdownFiles(graphData.allMarkdownFiles);

				// Cache external data and link counts for instant toggling
				setCachedExternalData(graphData.cachedExternalData);
				setInternalLinkCount(graphData.internalLinkCount);

				// Convert document-only nodes/links to mind map format (for toggling)
				const docOnlyNodes = graphData.nodes.filter((n) => n.type === 'documentNode');
				const docOnlyEdges = graphData.edges.filter((e) => e.type !== 'external');
				const { nodes: docMindMapNodes, links: docMindMapLinks } = convertGraphSlice(
					docOnlyNodes,
					docOnlyEdges,
					previewCharLimit
				);
				setDocumentOnlyNodes(docMindMapNodes);
				setDocumentOnlyLinks(docMindMapLinks);

				// Convert ALL nodes/links (with external) to mind map format (for toggling)
				const { nodes: allMindMapNodes, links: allMindMapLinks } = convertGraphSlice(
					[...docOnlyNodes, ...graphData.cachedExternalData.externalNodes],
					[...docOnlyEdges, ...graphData.cachedExternalData.externalEdges],
					previewCharLimit
				);
				setAllNodesWithExternal(allMindMapNodes);
				setAllLinksWithExternal(allMindMapLinks);

				// Set current display based on includeExternalLinks setting
				const mindMapNodes = includeExternalLinks ? allMindMapNodes : docMindMapNodes;
				const mindMapLinks = includeExternalLinks ? allMindMapLinks : docMindMapLinks;

				logger.info('[DocumentGraph] Converted to mind map format:', undefined, {
					nodeCount: mindMapNodes.length,
					linkCount: mindMapLinks.length,
					docOnlyCount: docMindMapNodes.length,
					withExternalCount: allMindMapNodes.length,
					sampleFilePaths: mindMapNodes
						.filter((n) => n.nodeType === 'document')
						.slice(0, 5)
						.map((n) => n.filePath),
					focusFilePath,
				});

				// If the streaming flow has already populated nodes/links, only
				// flip the visible list when toggling state requires it (e.g. the
				// user has external-links enabled and externals just arrived).
				// Otherwise replace state - the streaming path may have been a
				// no-op (e.g. focus file failed to parse and we got the empty
				// fallback return).
				if (!streamingActiveRef.current) {
					setNodes(mindMapNodes);
					setLinks(mindMapLinks);
				} else if (includeExternalLinks) {
					setNodes(allMindMapNodes);
					setLinks(allMindMapLinks);
				}

				// Take the center the builder actually used. In scope mode it may
				// have auto-picked the highest-degree file, and keeping the
				// requested (possibly empty) path here renders an empty graph on
				// top of a perfectly good node set.
				setActiveFocusFile(graphData.centerFile || buildFocus);
				setOrphanFiles(graphData.orphanFiles);

				// Streaming BFS is done - clear the in-flight badge.
				setExpandingGraph(false);
				setExpandProgress(null);

				// Start background backlink scan after initial graph is displayed
				if (graphData.startBacklinkScan) {
					setBacklinksLoading(true);
					abortBacklinkScanRef.current = graphData.startBacklinkScan(
						handleBacklinkUpdate,
						handleBacklinkComplete
					);
				}
			} catch (err) {
				logger.error('Failed to build graph data:', undefined, err);
				setError(err instanceof Error ? err.message : 'Failed to load document graph');
				setExpandingGraph(false);
				setExpandProgress(null);
			} finally {
				setLoading(false);
			}
		},
		[
			rootPath,
			includeExternalLinks,
			maxNodes,
			defaultMaxNodes,
			handleProgress,
			handlePartialUpdate,
			focusFilePath,
			neighborDepth,
			previewCharLimit,
			handleBacklinkUpdate,
			handleBacklinkComplete,
			sshRemoteId,
			scopeFiles,
			scopeDirectory,
		]
	);

	/**
	 * Debounced version of loadGraphData for settings changes
	 */
	const { debouncedCallback: debouncedLoadGraphData, cancel: cancelDebouncedLoad } =
		useDebouncedCallback(() => loadGraphData(), GRAPH_REBUILD_DEBOUNCE_DELAY);

	/**
	 * Load data when modal opens or settings change
	 */
	useEffect(() => {
		if (!isOpen) return;

		const rootPathChanged = prevRootPathRef.current !== rootPath;
		prevRootPathRef.current = rootPath;

		const needsInitialLoad = !hasLoadedDataRef.current || rootPathChanged;

		if (needsInitialLoad) {
			hasLoadedDataRef.current = true;
			loadGraphData();
		}
	}, [isOpen, rootPath, loadGraphData]);

	/**
	 * Toggle external links using cached data (no re-scan needed)
	 */
	useEffect(() => {
		// Only toggle if we have cached data and the modal is showing post-initial-load
		if (!isOpen || !hasLoadedDataRef.current) return;
		if (documentOnlyNodes.length === 0 && allNodesWithExternal.length === 0) return;

		// Use pre-converted cached data to instantly toggle external links on/off
		if (includeExternalLinks) {
			setNodes(allNodesWithExternal);
			setLinks(allLinksWithExternal);
			logger.info('[DocumentGraph] Added external links from cache:', undefined, {
				totalNodes: allNodesWithExternal.length,
				totalLinks: allLinksWithExternal.length,
			});
		} else {
			setNodes(documentOnlyNodes);
			setLinks(documentOnlyLinks);
			logger.info(
				'[DocumentGraph] Removed external links (using cached document-only data):',
				undefined,
				{
					totalNodes: documentOnlyNodes.length,
					totalLinks: documentOnlyLinks.length,
				}
			);
		}
	}, [
		includeExternalLinks,
		isOpen,
		documentOnlyNodes,
		documentOnlyLinks,
		allNodesWithExternal,
		allLinksWithExternal,
	]);

	/**
	 * Recalculate node heights when previewCharLimit changes
	 * The layout is recalculated in MindMap, but we need to update the cached node heights
	 */
	useEffect(() => {
		if (!isOpen || !hasLoadedDataRef.current) return;
		// Trigger a graph reload to recalculate node heights with new character limit
		debouncedLoadGraphData();
	}, [previewCharLimit, debouncedLoadGraphData, isOpen]);

	/**
	 * Cancel debounced load and backlink scan on unmount
	 */
	useEffect(() => {
		return () => {
			cancelDebouncedLoad();
			if (abortBacklinkScanRef.current) {
				abortBacklinkScanRef.current();
				abortBacklinkScanRef.current = null;
			}
		};
	}, [cancelDebouncedLoad]);

	/**
	 * Set up file watcher for real-time updates
	 */
	useEffect(() => {
		if (!isOpen || !rootPath) return;

		window.maestro.documentGraph.watchFolder(rootPath).catch((err) => {
			logger.error('Failed to start document graph file watcher:', undefined, err);
		});

		const unsubscribe = window.maestro.documentGraph.onFilesChanged((data) => {
			if (data.rootPath === rootPath) {
				// Invalidate cache for changed files before rebuilding graph
				const changedPaths = data.changes.map((c: { filePath: string }) => c.filePath);
				invalidateCacheForFiles(changedPaths);
				debouncedLoadGraphData();
			}
		});

		return () => {
			unsubscribe();
			window.maestro.documentGraph.unwatchFolder(rootPath).catch((err) => {
				logger.error('Failed to stop document graph file watcher:', undefined, err);
			});
		};
	}, [isOpen, rootPath, debouncedLoadGraphData]);

	/**
	 * Handle node selection
	 */
	const handleNodeSelect = useCallback((node: MindMapNode | null) => {
		setSelectedNodeId(node?.id ?? null);
		setSelectedNode(node);
		setContextMenu(null);
	}, []);

	/**
	 * Load file stats and task counts when selected document node changes
	 */
	useEffect(() => {
		if (!selectedNode || selectedNode.nodeType !== 'document' || !selectedNode.filePath) {
			setSelectedNodeStats(null);
			setSelectedNodeTasks(null);
			return;
		}

		const fullPath = `${rootPath}/${selectedNode.filePath}`;
		let remoteId: string | undefined;
		try {
			remoteId = fileOpRemoteId(sshRemoteId);
		} catch {
			setSelectedNodeStats(null);
			setSelectedNodeTasks(null);
			return;
		}

		// Load file stats (created/modified dates)
		window.maestro.fs
			.stat(fullPath, remoteId)
			.then((stats) => {
				// stat returns null for a phantom target (e.g. an unresolved [[wiki]]
				// link that points nowhere) - treat it as "no stats" like the catch.
				if (!stats) {
					setSelectedNodeStats(null);
					return;
				}
				setSelectedNodeStats({
					createdAt: stats.createdAt ? new Date(stats.createdAt) : null,
					modifiedAt: stats.modifiedAt ? new Date(stats.modifiedAt) : null,
				});
			})
			.catch(() => {
				setSelectedNodeStats(null);
			});

		// Load file content to count tasks
		window.maestro.fs
			.readFile(fullPath, remoteId)
			.then((content) => {
				if (!content) return;
				const { open, closed } = countMarkdownTasks(content);
				const total = open + closed;
				setSelectedNodeTasks(total > 0 ? { completed: closed, total } : null);
			})
			.catch(() => {
				setSelectedNodeTasks(null);
			});
	}, [selectedNode, rootPath, sshRemoteId]);

	/**
	 * Handle node double-click - re-layout the graph with this node as the new center.
	 * The existing nodes are preserved, but the layout fans out from the new center.
	 */
	const handleNodeDoubleClick = useCallback((node: MindMapNode) => {
		if (node.nodeType !== 'document' || !node.filePath) {
			return;
		}

		// Set this node as the new center - triggers re-layout in MindMap
		setActiveFocusFile(node.filePath);

		logger.info('[DocumentGraph] Re-centering graph on:', undefined, node.filePath);
	}, []);

	/**
	 * Handle node context menu
	 */
	const handleNodeContextMenu = useCallback((node: MindMapNode, event: MouseEvent) => {
		event.preventDefault();
		setContextMenu({
			x: event.clientX,
			y: event.clientY,
			nodeId: node.id,
			nodeData:
				node.nodeType === 'document'
					? {
							nodeType: 'document',
							title: node.label || '',
							filePath: node.filePath || '',
							description: node.description,
							lineCount: node.lineCount || 0,
							wordCount: node.wordCount || 0,
							size: node.size || '0B',
						}
					: {
							nodeType: 'external',
							domain: node.domain || '',
							linkCount: node.connectionCount || 0,
							urls: node.urls || [],
						},
		});
	}, []);

	/**
	 * Handle external links toggle
	 */
	const handleExternalLinksToggle = useCallback(() => {
		setIncludeExternalLinks((prev) => {
			const newValue = !prev;
			onExternalLinksChange?.(newValue);
			return newValue;
		});
	}, [onExternalLinksChange]);

	/**
	 * Handle neighbor depth change
	 */
	const applyNeighborDepth = useCallback(
		(newDepth: number) => {
			setNeighborDepth(newDepth);
			onNeighborDepthChange?.(newDepth);
		},
		[onNeighborDepthChange]
	);

	const handleNeighborDepthChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			applyNeighborDepth(parseInt(e.target.value, 10));
		},
		[applyNeighborDepth]
	);

	/**
	 * Handle preview character limit change
	 */
	const applyPreviewCharLimit = useCallback(
		(newLimit: number) => {
			const clamped = clampPreviewCharLimit(newLimit);
			setPreviewCharLimit(clamped);
			onPreviewCharLimitChange?.(clamped);
		},
		[onPreviewCharLimitChange]
	);

	const handlePreviewCharLimitChange = useCallback(
		(e: React.ChangeEvent<HTMLInputElement>) => {
			applyPreviewCharLimit(parseInt(e.target.value, 10));
		},
		[applyPreviewCharLimit]
	);

	/**
	 * Handle layout type change - clears drag overrides since they're layout-specific
	 */
	const handleLayoutTypeChange = useCallback(
		(type: MindMapLayoutType) => {
			setLayoutType(type);
			setShowLayoutDropdown(false);
			// Clear node position overrides since they're layout-specific
			setNodePositions(new Map());
			positionsContextRef.current = null;
			onLayoutTypeChange?.(type);
		},
		[onLayoutTypeChange]
	);

	/**
	 * Screenshot the graph area exactly as it is painted, preview pane included.
	 *
	 * Goes through Electron's page capture rather than serializing the canvas:
	 * the graph, the markdown preview and the legend are three different render
	 * paths, and only the compositor knows what the user is actually looking at.
	 *
	 * The screenshot modal is dismissed by the caller first; this waits two
	 * frames so the shot is taken from a frame that no longer has the modal (or
	 * its backdrop) sitting on top of the graph.
	 */
	const captureGraphImage = useCallback(async (): Promise<string | null> => {
		const el = graphContainerRef.current;
		const capturePage = window.maestro?.shell?.capturePage;
		if (!el || !capturePage) return null;

		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		);

		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return null;
		return await capturePage({
			x: rect.left,
			y: rect.top,
			width: rect.width,
			height: rect.height,
		});
	}, []);

	const handleScreenshotCopy = useCallback(async () => {
		setShowScreenshotModal(false);
		try {
			const dataUrl = await captureGraphImage();
			if (dataUrl && (await safeClipboardWriteImage(dataUrl))) {
				notifyCenterFlash({ message: 'Graph Copied', color: 'green' });
				return;
			}
			notifyToast({
				color: 'red',
				title: 'Copy Failed',
				message: 'Could not capture the graph view.',
			});
		} catch (err) {
			logger.error('Failed to copy graph screenshot:', undefined, err);
			notifyToast({
				color: 'red',
				title: 'Copy Failed',
				message: err instanceof Error ? err.message : 'Could not capture the graph view.',
			});
		}
	}, [captureGraphImage]);

	const handleScreenshotSave = useCallback(async () => {
		setShowScreenshotModal(false);
		try {
			const dataUrl = await captureGraphImage();
			if (!dataUrl) {
				notifyToast({
					color: 'red',
					title: 'Save Failed',
					message: 'Could not capture the graph view.',
				});
				return;
			}
			const result = await saveImageDataUrlToDisk(dataUrl, `graph-${fileTimestampSlug()}.png`);
			if (result.saved) {
				notifyCenterFlash({
					message: 'Graph Saved',
					detail: result.path ? getBasename(result.path) : undefined,
					color: 'green',
				});
			} else if (result.error) {
				notifyToast({ color: 'red', title: 'Save Failed', message: result.error });
			}
		} catch (err) {
			logger.error('Failed to save graph screenshot:', undefined, err);
			notifyToast({
				color: 'red',
				title: 'Save Failed',
				message: err instanceof Error ? err.message : 'Could not capture the graph view.',
			});
		}
	}, [captureGraphImage]);

	/**
	 * Handle load more
	 */
	const handleLoadMore = useCallback(async () => {
		if (!hasMore || loadingMore) return;

		setLoadingMore(true);
		const newMaxNodes = maxNodes + LOAD_MORE_INCREMENT;
		setMaxNodes(newMaxNodes);

		try {
			const graphData = await buildGraphData({
				rootPath,
				focusFile: activeFocusFile || focusFilePath,
				maxDepth: neighborDepth > 0 ? neighborDepth : 10,
				maxNodes: newMaxNodes,
				sshRemoteId: fileOpRemoteId(sshRemoteId),
			});

			setTotalDocuments(graphData.totalDocuments);
			setLoadedDocuments(graphData.loadedDocuments);
			setHasMore(graphData.hasMore);

			const { nodes: mindMapNodes, links: mindMapLinks } = convertGraphSlice(
				graphData.nodes,
				graphData.edges,
				previewCharLimit
			);

			setNodes(mindMapNodes);
			setLinks(mindMapLinks);
		} catch (err) {
			logger.error('Failed to load more documents:', undefined, err);
		} finally {
			setLoadingMore(false);
		}
	}, [
		hasMore,
		loadingMore,
		maxNodes,
		rootPath,
		activeFocusFile,
		focusFilePath,
		neighborDepth,
		previewCharLimit,
		sshRemoteId,
	]);

	/**
	 * Handle context menu open external
	 */
	const handleContextMenuOpenExternal = useCallback(
		(url: string) => {
			if (onExternalLinkOpen) {
				onExternalLinkOpen(url);
			}
		},
		[onExternalLinkOpen]
	);

	/**
	 * Handle context menu focus
	 */
	const handleContextMenuFocus = useCallback(
		(nodeId: string) => {
			const node = nodes.find((n) => n.id === nodeId);
			if (node?.nodeType === 'document' && node.filePath) {
				setActiveFocusFile(node.filePath);
				if (neighborDepth === 0) {
					setNeighborDepth(2);
				}
			}
			setContextMenu(null);
		},
		[nodes, neighborDepth]
	);

	/**
	 * Handle node position change from drag operations
	 */
	const handleNodePositionChange = useCallback((nodeId: string, position: NodePositionOverride) => {
		setNodePositions((prev) => {
			const next = new Map(prev);
			next.set(nodeId, position);
			return next;
		});
	}, []);

	/**
	 * Reset all node positions to algorithmic layout
	 */
	const handleResetLayout = useCallback(() => {
		setNodePositions(new Map());
		positionsContextRef.current = null;
	}, []);

	/**
	 * Clear node positions only when focus changes.
	 * Preserve positions when depth changes (increase or decrease) or external links are toggled.
	 * Existing nodes keep their positions; new nodes get algorithmic positions.
	 * User can always hit "Reset Layout" to get a fresh layout.
	 */
	useEffect(() => {
		const currentContext = { focusFile: activeFocusFile, depth: neighborDepth };
		const prevContext = positionsContextRef.current;

		if (prevContext) {
			const focusChanged = prevContext.focusFile !== currentContext.focusFile;

			// Only clear positions if focus changed (recentering on a different document)
			if (focusChanged) {
				setNodePositions(new Map());
			}
		}

		// Update context ref
		positionsContextRef.current = currentContext;
	}, [activeFocusFile, neighborDepth]);

	/**
	 * Handle open file from mind map (clicking open icon or pressing O key)
	 */
	const handleOpenFile = useCallback(
		(filePath: string) => {
			if (onDocumentOpen) {
				onDocumentOpen(filePath);
			}
		},
		[onDocumentOpen]
	);

	/**
	 * Open a markdown preview panel inside the graph view.
	 * Pushes to navigation history for back/forward support.
	 */
	const handlePreviewFile = useCallback(
		/**
		 * `from` is the preview a link was clicked in: its target is read from the remote that
		 * preview came from, so linked text never mixes two disks. A node click passes none and
		 * reads the graph's own remote.
		 */
		async (filePath: string, from?: PreviewEntry) => {
			const root = from ? from.rootPath : rootPath;
			const isAbsolutePath = filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath);
			const fullPath = isAbsolutePath ? filePath : `${root}/${filePath}`;
			const relativePath =
				root && fullPath.startsWith(`${root}/`) ? fullPath.slice(root.length + 1) : filePath;

			setPreviewLoading(true);
			setPreviewError(null);
			const target = ++previewTargetRef.current;

			try {
				const remoteId = from ? from.remoteId : fileOpRemoteId(sshRemoteId);
				const content = await window.maestro.fs.readFile(fullPath, remoteId);
				if (target !== previewTargetRef.current) return;

				if (content === null) {
					throw new Error('Unable to read file contents.');
				}

				const newEntry: PreviewEntry = {
					path: fullPath,
					relativePath,
					name: relativePath.split('/').pop() || relativePath,
					content,
					remoteId,
					rootPath: root,
				};

				setPreviewFile(newEntry);

				// Push to history, truncating any forward history
				setPreviewHistory((prev) => {
					const newHistory = prev.slice(0, previewHistoryIndex + 1);
					newHistory.push(newEntry);
					return newHistory;
				});
				setPreviewHistoryIndex((prev) => prev + 1);
			} catch (err) {
				if (target !== previewTargetRef.current) return;
				setPreviewFile(null);
				setPreviewError(err instanceof Error ? err.message : 'Failed to load preview.');
			} finally {
				if (target === previewTargetRef.current) setPreviewLoading(false);
			}
		},
		[rootPath, sshRemoteId, previewHistoryIndex]
	);

	/**
	 * Close the preview panel and clear navigation history
	 */
	const handlePreviewClose = useCallback(() => {
		previewTargetRef.current += 1;
		setPreviewFile(null);
		setPreviewLoading(false);
		setPreviewError(null);
		setPreviewHistory([]);
		setPreviewHistoryIndex(-1);
	}, []);

	// A preview belongs to the disk and the graph it was read from: its links, wiki-link tree
	// and images resolve there. When the graph moves to another root or remote (the agent
	// changed under it), the preview closes, and a read still in flight for it lands nowhere.
	useEffect(() => {
		handlePreviewClose();
	}, [rootPath, sshRemoteId, handlePreviewClose]);

	const clampedPreviewHistoryIndex = Math.min(previewHistoryIndex, previewHistory.length - 1);

	const navigatePreviewHistory = useCallback(
		(delta: -1 | 1) => {
			const nextIndex = clampedPreviewHistoryIndex + delta;
			if (nextIndex < 0 || nextIndex >= previewHistory.length) return;
			previewTargetRef.current += 1;
			setPreviewLoading(false);
			setPreviewError(null);
			setPreviewHistoryIndex(nextIndex);
			setPreviewFile(previewHistory[nextIndex]);
			requestAnimationFrame(() => {
				previewContentRef.current?.focus();
			});
		},
		[clampedPreviewHistoryIndex, previewHistory]
	);
	const handlePreviewBack = useCallback(() => navigatePreviewHistory(-1), [navigatePreviewHistory]);
	const handlePreviewForward = useCallback(
		() => navigatePreviewHistory(1),
		[navigatePreviewHistory]
	);

	// Can navigate back/forward?
	const canGoBack = clampedPreviewHistoryIndex > 0;
	const canGoForward =
		clampedPreviewHistoryIndex >= 0 && clampedPreviewHistoryIndex < previewHistory.length - 1;

	/**
	 * Walk the preview history from the keyboard (Left/Right, with or without Cmd/Ctrl)
	 */
	const handlePreviewKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			const step = previewHistoryStep(e);
			if (!step) return;
			e.preventDefault();
			// Cmd+Left/Right also drives a browser tab open behind the graph.
			e.stopPropagation();
			// Both are no-ops at the end of the trail.
			if (step === 'back') handlePreviewBack();
			else handlePreviewForward();
		},
		[handlePreviewBack, handlePreviewForward]
	);

	/**
	 * Register preview panel with layer stack when open.
	 * Escape closes the preview and returns focus to the graph.
	 */
	const handlePreviewEscape = useCallback(() => {
		handlePreviewClose();
		// Return focus to the mind map container
		requestAnimationFrame(() => {
			mindMapContainerRef.current?.focus();
		});
	}, [handlePreviewClose]);
	useModalLayer(MODAL_PRIORITIES.DOCUMENT_GRAPH + 1, undefined, handlePreviewEscape, {
		type: 'overlay',
		blocksLowerLayers: false,
		focusTrap: 'lenient',
		enabled: !!(previewFile || previewLoading || previewError),
	});

	/**
	 * Focus the preview content area when preview file loads.
	 * This enables immediate keyboard scrolling.
	 */
	useEffect(() => {
		if (previewFile && !previewLoading && !previewError) {
			requestAnimationFrame(() => {
				previewContentRef.current?.focus();
			});
		}
	}, [previewFile, previewLoading, previewError]);

	/**
	 * Handle search input escape key
	 * First Escape: clear search if there's content
	 * Second Escape (or first if empty): blur search, return focus to graph, select center node
	 */
	/**
	 * Escape is a LADDER, climbed one rung per press, never skipping to close.
	 *
	 *   1. caret in the search box -> hand focus back to the graph, query intact
	 *   2. search still has text    -> clear it
	 *   3. otherwise                -> close (confirming per `confirmOnClose`)
	 *
	 * Rung 1 is what makes "search, then arrow to a hit" work: the query has to
	 * survive the key that gets you out of the text box, or the highlighted
	 * nodes you were about to walk to go dim as you reach for them.
	 *
	 * This is assigned during render rather than bound to the input's own
	 * `onKeyDown`, because the layer stack handles Escape at CAPTURE on
	 * `window` (see `LayerStackProvider`) - so a handler on the input never
	 * sees the key, and `stopPropagation` there cannot stop a listener that has
	 * already run. An `onKeyDown` version of this ladder was in place and dead:
	 * every Escape went straight to the close confirmation.
	 */
	escapeLadderRef.current = () => {
		if (document.activeElement === searchInputRef.current) {
			searchInputRef.current?.blur();

			// Select the center node (the focus file) first, so the arrow keys
			// have somewhere to start from.
			if (activeFocusFile) {
				const centerNode = nodes.find((n) => n.filePath === activeFocusFile);
				if (centerNode) {
					handleNodeSelect(centerNode);
				}
			}

			// Focus the mind map container after state update
			requestAnimationFrame(() => {
				mindMapContainerRef.current?.focus();
			});
			return;
		}
		if (searchQuery) {
			setSearchQuery('');
			return;
		}
		requestClose();
	};

	/**
	 * Handle container keyboard shortcuts (Cmd+F search; L layout; D depth;
	 * P preview length; F fit to view; C screenshot; +/- node spacing)
	 */
	const handleContainerKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			// Cmd+F or Ctrl+F to focus search
			if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
				e.preventDefault();
				searchInputRef.current?.focus();
				searchInputRef.current?.select();
				return;
			}

			// Everything below is an unmodified single key, so skip when a modifier
			// is held (browser zoom on Cmd/Ctrl +/-, OS chords) and when the user is
			// typing into an input (the search box, the sliders).
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (isTextInputTarget(e.target)) return;

			// L cycles the layout; D widens the neighbor depth. Both go through the
			// same handlers the toolbar controls use, so a key press persists the
			// choice and clears layout-specific drag overrides exactly like a click.
			if (e.key === 'l' || e.key === 'L') {
				e.preventDefault();
				handleLayoutTypeChange(nextMindMapLayout(layoutType));
				return;
			}
			if (e.key === 'd' || e.key === 'D') {
				e.preventDefault();
				applyNeighborDepth(nextNeighborDepth(neighborDepth));
				return;
			}
			// P cycles preview length, ending at Off (filename pills). It used to
			// be a second spelling of Enter's in-graph preview, which spent a key
			// on a duplicate of a binding the user already has.
			if (e.key === 'p' || e.key === 'P') {
				e.preventDefault();
				applyPreviewCharLimit(nextPreviewCharLimit(previewCharLimit));
				return;
			}

			// F re-frames the entire graph. Zooming out by hand cannot always get
			// there, so this is the only reliable way back to the whole picture.
			if (e.key === 'f' || e.key === 'F') {
				e.preventDefault();
				setFitToken((prev) => prev + 1);
				return;
			}

			// S swaps what the scroll wheel does. Reachable without leaving the
			// canvas, because the moment you want it is mid-gesture: the framing
			// is right and the next scroll just threw it away.
			if (e.key === 's' || e.key === 'S') {
				e.preventDefault();
				toggleScrollMode();
				return;
			}

			// C opens the screenshot chooser, matching the camera button in the
			// footer. Gated on the same capability the button is, so the key is
			// inert rather than opening a dialog whose actions would both fail.
			if ((e.key === 'c' || e.key === 'C') && !!window.maestro?.shell?.capturePage) {
				e.preventDefault();
				setShowScreenshotModal(true);
				return;
			}

			// '=' is the unshifted '+' key on US layouts; accept both for ergonomics.
			const isIncrease = e.key === '+' || e.key === '=';
			const isDecrease = e.key === '-' || e.key === '_';
			if (!isIncrease && !isDecrease) return;

			e.preventDefault();
			setSpacingScale((prev) => {
				const next = isIncrease ? prev + SPACING_SCALE_STEP : prev - SPACING_SCALE_STEP;
				const clamped = Math.min(SPACING_SCALE_MAX, Math.max(SPACING_SCALE_MIN, next));
				// Round to one decimal to avoid floating-point drift.
				return Math.round(clamped * 10) / 10;
			});
		},
		[
			applyNeighborDepth,
			applyPreviewCharLimit,
			handleLayoutTypeChange,
			layoutType,
			neighborDepth,
			previewCharLimit,
			toggleScrollMode,
		]
	);
	// The graph is a canvas the user pans around in, so its useful default is
	// "as much of the screen as a modal may take" rather than a fixed box - the
	// old 1200x760 default was a postage stamp on a large display. clampModalSize
	// caps this at the shared 90% viewport ratio.
	const defaultModalSize = useMemo(
		() => viewportModalSize({ width: 0.95, height: 0.95 }),
		// Recomputing per render would fight the resize listener inside the hook,
		// which already re-clamps the live size when the viewport changes.
		[]
	);

	// Preview pane width: dragged by its left edge, remembered across opens.
	const {
		width: previewWidth,
		setWidth: setPreviewWidth,
		reset: resetPreviewWidth,
	} = usePersistedPanelWidth(PREVIEW_WIDTH_STORAGE_KEY, {
		defaultWidth: PREVIEW_DEFAULT_WIDTH,
		minWidth: PREVIEW_MIN_WIDTH,
		maxWidth: PREVIEW_MAX_WIDTH,
	});
	// Leave a strip of graph visible no matter how wide the pane is dragged. The
	// container can be narrower than the stored width (a small modal, a resized
	// window), so the live clamp is separate from the stored bounds.
	const previewMaxWidth = previewMaxWidthForContainer(graphDimensions.width);
	// The drag must start from the width actually on screen, not the stored one:
	// when the container is narrower than the remembered width the pane renders
	// clamped, and starting the delta from the larger value snaps it wider on the
	// first mousemove.
	const renderedPreviewWidth = Math.min(previewWidth, previewMaxWidth);
	const {
		panelRef: previewPanelRef,
		isResizing: isPreviewResizing,
		onResizeStart: onPreviewResizeStart,
	} = useResizablePanel({
		width: renderedPreviewWidth,
		minWidth: PREVIEW_MIN_WIDTH,
		maxWidth: previewMaxWidth,
		setWidth: setPreviewWidth,
		side: 'right',
	});

	if (!isOpen) return null;

	const documentCount = nodes.filter((n) => n.nodeType === 'document').length;
	const externalCount = nodes.filter((n) => n.nodeType === 'external').length;

	// Count matching nodes when search is active
	const searchMatchCount = searchQuery.trim()
		? nodes.filter((n) => {
				const query = searchQuery.toLowerCase();
				if (n.nodeType === 'document') {
					return (
						(n.label?.toLowerCase().includes(query) ?? false) ||
						(n.filePath?.toLowerCase().includes(query) ?? false)
					);
				} else {
					return n.domain?.toLowerCase().includes(query) ?? false;
				}
			}).length
		: 0;
	const totalNodesCount = documentCount + externalCount;

	return (
		<>
			<Modal
				theme={theme}
				title={title}
				priority={MODAL_PRIORITIES.DOCUMENT_GRAPH}
				onClose={handleEscapeRequest}
				closeOnBackdropClick
				showHeader={false}
				surfaceColor="bgActivity"
				resizeKey="document-graph"
				defaultSize={defaultModalSize}
				minSize={{ width: 760, height: 500 }}
				layerOptions={{ focusTrap: 'lenient', enabled: isOpen }}
				cardRef={containerRef}
				cardClassName="rounded-xl outline-none"
				contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
				onKeyDown={handleContainerKeyDown}
			>
				{/* Header */}
				<div
					className="px-6 py-4 border-b flex items-center justify-between flex-shrink-0 phone:relative phone:flex-wrap phone:justify-start phone:gap-2 phone:px-3 phone:py-2"
					style={{ borderColor: theme.colors.border }}
				>
					{/* The title yields first. This row neither wraps nor scrolls, and
					    the modal clips at its right edge, so something has to give when
					    it gets tight - and a truncated heading costs the user nothing
					    next to a close button pushed out of the window.

					    A phone has no room for one row at any title length, so there it
					    wraps: title, Refresh and Close on the first row, then search,
					    then the controls. */}
					<div className="flex items-center gap-3 min-w-0 shrink phone:order-[-2] phone:flex-1">
						<Network className="w-5 h-5 shrink-0" style={{ color: theme.colors.accent }} />
						<h2 className="text-lg font-semibold truncate" style={{ color: theme.colors.textMain }}>
							{title}
						</h2>
						<span
							className="text-xs px-2 py-0.5 rounded truncate"
							style={{
								backgroundColor: `${theme.colors.accent}20`,
								color: theme.colors.textDim,
							}}
						>
							{rootPath.split('/').pop()}
						</span>
					</div>

					<div className="flex items-center gap-3 shrink-0 phone:contents">
						{/* Search Input */}
						<div className="relative shrink-0 phone:basis-full">
							<Search
								className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none"
								style={{ color: theme.colors.textDim }}
							/>
							<input
								ref={searchInputRef}
								type="text"
								value={searchQuery}
								onChange={(e) => setSearchQuery(e.target.value)}
								placeholder="Search documents..."
								// `pr-8` keeps a permanent slot for the clear button rather
								// than adding one when a query appears: a padding that
								// changes with the value reflows the text under the caret on
								// the first keystroke.
								className="pl-8 pr-8 py-1.5 rounded text-sm outline-none transition-colors phone:!w-full"
								style={{
									backgroundColor: `${theme.colors.accent}10`,
									color: theme.colors.textMain,
									border: `1px solid ${searchQuery ? theme.colors.accent : 'transparent'}`,
									// Sized to hold the whole placeholder. A box that clips its
									// own hint to "Search docume" reads as a broken control,
									// and the hint is the only thing naming what it searches.
									width: SEARCH_BOX_WIDTH,
								}}
								onFocus={(e) => (e.currentTarget.style.borderColor = theme.colors.accent)}
								onBlur={(e) =>
									(e.currentTarget.style.borderColor = searchQuery
										? theme.colors.accent
										: 'transparent')
								}
								aria-label="Search documents in graph"
							/>
							{searchQuery && (
								<button
									onClick={() => {
										setSearchQuery('');
										searchInputRef.current?.focus();
									}}
									className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded-full transition-colors"
									style={{ color: theme.colors.textDim }}
									onMouseEnter={(e) => (e.currentTarget.style.color = theme.colors.textMain)}
									onMouseLeave={(e) => (e.currentTarget.style.color = theme.colors.textDim)}
									title="Clear search"
									aria-label="Clear search"
								>
									<X className="w-3 h-3" />
								</button>
							)}
						</div>

						{/* Layout Algorithm Selector. On a phone these menus open against
										the header, full width, so none can hang off the screen. */}
						<div className="relative phone:static">
							<ToolbarPillButton
								onClick={() => openDropdown('layout')}
								theme={theme}
								title={`Layout: ${LAYOUT_LABELS[layoutType].name} (L to cycle)`}
							>
								<Network className="w-4 h-4" />
								{LAYOUT_LABELS[layoutType].name}
								<ChevronDown className="w-3 h-3" />
							</ToolbarPillButton>

							{showLayoutDropdown && (
								<div
									className="absolute top-full left-0 mt-2 py-1 rounded-lg z-50 phone:left-3 phone:right-3"
									style={{
										...elevatedSurfaceStyle(theme),
										minWidth: 200,
									}}
								>
									{MIND_MAP_LAYOUT_TYPES.map((type) => (
										<button
											key={type}
											onClick={() => handleLayoutTypeChange(type)}
											className="w-full px-3 py-2 text-left text-sm transition-colors flex items-center justify-between gap-3"
											style={{
												backgroundColor:
													layoutType === type ? `${theme.colors.accent}15` : 'transparent',
												color: layoutType === type ? theme.colors.accent : theme.colors.textMain,
											}}
											onMouseEnter={(e) =>
												(e.currentTarget.style.backgroundColor = `${theme.colors.accent}20`)
											}
											onMouseLeave={(e) =>
												(e.currentTarget.style.backgroundColor =
													layoutType === type ? `${theme.colors.accent}15` : 'transparent')
											}
										>
											<span className="whitespace-nowrap">{LAYOUT_LABELS[type].name}</span>
											<span
												className="text-xs whitespace-nowrap shrink-0"
												style={{ color: theme.colors.textDim }}
											>
												{LAYOUT_LABELS[type].description}
											</span>
										</button>
									))}
								</div>
							)}
						</div>

						{/* Neighbor Depth Slider */}
						<div className="relative phone:static">
							<ToolbarPillButton
								onClick={() => openDropdown('depth')}
								theme={theme}
								active={neighborDepth > 0}
								title={
									neighborDepth > 0
										? `Showing ${neighborDepth} level${neighborDepth > 1 ? 's' : ''} of neighbors (D to widen)`
										: 'Showing all nodes (D to cycle)'
								}
							>
								<Sliders className="w-4 h-4" />
								Depth: {formatNeighborDepth(neighborDepth)}
							</ToolbarPillButton>

							{showDepthSlider && (
								<SliderPopover
									theme={theme}
									label="Neighbor Depth"
									valueText={formatNeighborDepth(neighborDepth)}
									min={NEIGHBOR_DEPTH_ALL}
									max={NEIGHBOR_DEPTH_MAX}
									value={neighborDepth}
									onChange={handleNeighborDepthChange}
									ticks={['All', '1', '2', '3', '4', '5']}
									description={
										neighborDepth === 0
											? 'Showing all documents'
											: `Showing documents within ${neighborDepth} link${neighborDepth > 1 ? 's' : ''} of focus`
									}
									minWidth={200}
								/>
							)}
						</div>

						{/* Preview Character Limit Slider */}
						<div className="relative phone:static">
							<ToolbarPillButton
								onClick={() => openDropdown('preview')}
								theme={theme}
								active={previewNonDefault}
								title={
									isPreviewOff(previewCharLimit)
										? 'Previews off - nodes are filename pills (P to cycle)'
										: `Preview text limit: ${previewCharLimit} characters (P to cycle)`
								}
							>
								<Type className="w-4 h-4" />
								Preview: {formatPreviewCharLimit(previewCharLimit)}
							</ToolbarPillButton>

							{showPreviewSlider && (
								<SliderPopover
									theme={theme}
									label="Preview Characters"
									valueText={formatPreviewCharLimit(previewCharLimit)}
									min={PREVIEW_CHAR_LIMIT_MIN}
									max={PREVIEW_CHAR_LIMIT_MAX}
									step={PREVIEW_CHAR_LIMIT_STEP}
									value={previewCharLimit}
									onChange={handlePreviewCharLimitChange}
									ticks={['Off', '100', '200', '300', '400', '500']}
									description={
										isPreviewOff(previewCharLimit)
											? 'Nodes render as filename pills, with no preview text'
											: 'Characters shown in document previews'
									}
									minWidth={220}
								/>
							)}
						</div>

						{/* Scroll mode indicator */}
						<ToolbarPillButton
							onClick={toggleScrollMode}
							theme={theme}
							active={scrollMode === 'pan'}
							title={`Scroll wheel: ${SCROLL_MODE_LABELS[scrollMode].wheelAction}. Shift+scroll: ${SCROLL_MODE_LABELS[scrollMode].modifierAction}. (S to switch)`}
							ariaPressed={scrollMode === 'pan'}
							testId="document-graph-scroll-mode-toggle"
						>
							{scrollMode === 'pan' ? <Move className="w-4 h-4" /> : <ZoomIn className="w-4 h-4" />}
							Scroll: {SCROLL_MODE_LABELS[scrollMode].name}
						</ToolbarPillButton>

						{/* External Links Toggle */}
						<ToolbarPillButton
							onClick={handleExternalLinksToggle}
							theme={theme}
							active={includeExternalLinks}
							title={includeExternalLinks ? 'Hide external links' : 'Show external links'}
						>
							<ExternalLink className="w-4 h-4" />
							External
						</ToolbarPillButton>

						{/* Unlinked (orphan) toggle */}
						{orphanFiles.length > 0 && (
							<ToolbarPillButton
								onClick={() => setShowOrphans((v) => !v)}
								theme={theme}
								tone="warning"
								active={showOrphans}
								title={
									showOrphans
										? `Hide the ${orphanFiles.length} document${orphanFiles.length === 1 ? '' : 's'} nothing links to`
										: `Show the ${orphanFiles.length} document${orphanFiles.length === 1 ? '' : 's'} nothing links to`
								}
								testId="document-graph-orphan-toggle"
							>
								<Unlink className="w-4 h-4" />
								Unlinked {orphanFiles.length}
							</ToolbarPillButton>
						)}

						{/* Reset Layout Button - only show when positions have been modified */}
						{nodePositions.size > 0 && (
							<ToolbarPillButton
								onClick={handleResetLayout}
								theme={theme}
								tone="warning"
								active
								title="Reset all node positions to algorithmic layout"
							>
								<RotateCcw className="w-4 h-4" />
								Reset Layout
							</ToolbarPillButton>
						)}

						{/* Refresh Button */}
						<ToolbarIconButton
							onClick={() => loadGraphData()}
							theme={theme}
							title="Refresh graph"
							disabled={loading}
						>
							<RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
						</ToolbarIconButton>

						{/* Close Button */}
						<ToolbarIconButton onClick={handleEscapeRequest} theme={theme} title="Close (Esc)">
							<X className="w-4 h-4" />
						</ToolbarIconButton>
					</div>
				</div>

				{/* Selected Node Info Bar */}
				{selectedNode && (
					<div
						className="px-6 py-2 border-b flex items-center justify-between text-sm phone:flex-wrap phone:gap-x-3 phone:px-3"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: `${theme.colors.accent}10`,
						}}
					>
						{selectedNode.nodeType === 'document' ? (
							<>
								{/* Left side: title and connection count */}
								<div className="flex items-center gap-3">
									<span style={{ color: theme.colors.accent, fontWeight: 500 }}>
										{selectedNode.label}
									</span>
									{selectedNode.connectionCount !== undefined &&
										selectedNode.connectionCount > 0 && (
											<span
												className="px-2 py-0.5 rounded text-xs"
												style={{
													backgroundColor: theme.colors.accent,
													color: theme.colors.accentForeground,
												}}
											>
												{selectedNode.connectionCount} connection
												{selectedNode.connectionCount !== 1 ? 's' : ''}
											</span>
										)}
								</div>
								{/* Right side: file path */}
								<span className="min-w-0 truncate" style={{ color: theme.colors.textDim }}>
									{selectedNode.filePath}
								</span>
							</>
						) : (
							<>
								<span style={{ color: theme.colors.textDim }}>External: {selectedNode.domain}</span>
								{selectedNode.urls && selectedNode.urls.length > 1 && (
									<span style={{ color: theme.colors.textDim }}>
										({selectedNode.urls.length} links)
									</span>
								)}
							</>
						)}
					</div>
				)}

				{/* Main Content - Force Graph */}
				<div
					ref={graphContainerRef}
					className="flex-1 relative min-h-0 overflow-hidden"
					style={{ backgroundColor: theme.colors.bgMain }}
				>
					{loading ? (
						<div className="h-full flex flex-col items-center justify-center gap-8">
							<Spinner size={32} color={theme.colors.accent} />
							<div className="flex flex-col items-center gap-4">
								<p className="text-sm" style={{ color: theme.colors.textDim }}>
									{progress
										? progress.phase === 'scanning'
											? `Scanning directories... (${progress.current} scanned)`
											: `Parsing documents... ${progress.current} of ${progress.total}`
										: 'Initializing...'}
								</p>
								{progress && progress.phase === 'parsing' && progress.total > 0 && (
									<div
										className="w-48 h-1.5 rounded-full overflow-hidden"
										style={{ backgroundColor: `${theme.colors.accent}20` }}
									>
										<div
											className="h-full rounded-full transition-all duration-150 ease-out"
											style={{
												backgroundColor: theme.colors.accent,
												width: `${Math.round((progress.current / progress.total) * 100)}%`,
											}}
										/>
									</div>
								)}
								{progress && progress.phase === 'parsing' && progress.currentFile && (
									<p
										className="text-xs max-w-sm truncate"
										style={{ color: theme.colors.textDim, opacity: 0.7 }}
										title={progress.currentFile}
									>
										{progress.currentFile}
									</p>
								)}
								{progress &&
									progress.phase === 'parsing' &&
									(progress.internalLinksFound !== undefined ||
										progress.externalLinksFound !== undefined) && (
										<p className="text-xs" style={{ color: theme.colors.textDim, opacity: 0.6 }}>
											{progress.internalLinksFound ?? 0} internal ·{' '}
											{progress.externalLinksFound ?? 0} external links
										</p>
									)}
							</div>
						</div>
					) : error ? (
						<div
							className="h-full flex flex-col items-center justify-center gap-4"
							style={{ color: theme.colors.textDim }}
						>
							<AlertCircle className="w-12 h-12 opacity-50" />
							<p>Failed to load document graph</p>
							<p className="text-sm opacity-70">{error}</p>
							<button
								onClick={() => loadGraphData()}
								className="px-4 py-2 rounded text-sm"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								Retry
							</button>
						</div>
					) : nodes.length === 0 ? (
						<GraphEmptyState
							theme={theme}
							heading="No markdown files found"
							subtext="This directory doesn't contain any .md files"
						/>
					) : activeFocusFile ? (
						<MindMap
							centerFilePath={activeFocusFile}
							nodes={nodes}
							links={links}
							theme={theme}
							width={graphDimensions.width}
							height={graphDimensions.height}
							maxDepth={canvasMaxDepth(neighborDepth, nodes.length)}
							showExternalLinks={includeExternalLinks}
							showOrphans={showOrphans}
							selectedNodeId={selectedNodeId}
							onNodeSelect={handleNodeSelect}
							onNodeDoubleClick={handleNodeDoubleClick}
							onNodePreview={(node) => {
								if (node.nodeType === 'document' && node.filePath) {
									handlePreviewFile(node.filePath);
								}
							}}
							onNodeContextMenu={handleNodeContextMenu}
							onOpenFile={handleOpenFile}
							searchQuery={searchQuery}
							previewCharLimit={previewCharLimit}
							layoutType={layoutType}
							spacingScale={spacingScale}
							nodePositions={nodePositions}
							onNodePositionChange={handleNodePositionChange}
							containerRef={mindMapContainerRef}
							legendExpanded={legendExpanded}
							fitToken={fitToken}
							scrollMode={scrollMode}
						/>
					) : (
						<GraphEmptyState
							theme={theme}
							heading="No focus document selected"
							subtext="Select a document to view its connections"
						/>
					)}

					{/* Help/Legend Side Panel */}
					{legendExpanded && !loading && !error && nodes.length > 0 && (
						<GraphLegend
							theme={theme}
							showExternalLinks={includeExternalLinks}
							scrollMode={scrollMode}
							onScrollModeChange={setScrollMode}
							onClose={() => setLegendExpanded(false)}
						/>
					)}

					{/* Context Menu */}
					{contextMenu && (
						<NodeContextMenu
							x={contextMenu.x}
							y={contextMenu.y}
							theme={theme}
							nodeData={contextMenu.nodeData}
							nodeId={contextMenu.nodeId}
							onOpen={handleOpenFile}
							onOpenExternal={handleContextMenuOpenExternal}
							onFocus={handleContextMenuFocus}
							onDismiss={() => setContextMenu(null)}
						/>
					)}

					{/* Markdown Preview Panel */}
					{(previewFile || previewLoading || previewError) && (
						<div
							ref={previewPanelRef}
							className="absolute top-4 right-4 bottom-4 phone:inset-0 phone:!w-full phone:!max-w-none phone:rounded-none phone:border-0 rounded-lg shadow-2xl border flex flex-col z-50 outline-none"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								width: renderedPreviewWidth,
								maxWidth: '90%',
							}}
							onKeyDown={handlePreviewKeyDown}
						>
							{/* Drag the left edge to widen/narrow; double-click restores the default. */}
							<div
								className={`absolute top-0 left-0 w-3 h-full cursor-col-resize border-l-4 border-transparent z-20 ${
									isPreviewResizing ? '' : 'transition-colors'
								}`}
								style={{ borderLeftColor: isPreviewResizing ? theme.colors.accent : undefined }}
								onPointerDown={onPreviewResizeStart}
								onDoubleClick={resetPreviewWidth}
								onMouseEnter={(e) => (e.currentTarget.style.borderLeftColor = theme.colors.accent)}
								onMouseLeave={(e) =>
									(e.currentTarget.style.borderLeftColor = isPreviewResizing
										? theme.colors.accent
										: 'transparent')
								}
								role="separator"
								aria-orientation="vertical"
								aria-label="Resize document preview"
								title="Drag to resize (double-click to reset)"
							/>
							<style>{generateProseStyles({ theme, scopeSelector: '.graph-preview' })}</style>
							<div
								className="px-4 py-3 border-b flex items-center justify-between gap-3"
								style={{ borderColor: theme.colors.border }}
							>
								<div className="flex items-center gap-2 min-w-0">
									{/* Back/Forward navigation buttons */}
									<div className="flex items-center gap-0.5">
										{(
											[
												{
													key: 'back',
													enabled: canGoBack,
													onClick: handlePreviewBack,
													title: canGoBack
														? `Go back (${formatShortcutKeys(['Meta', 'ArrowLeft'])})`
														: 'No previous document',
													ariaLabel: 'Go back',
													Icon: ChevronLeft,
												},
												{
													key: 'forward',
													enabled: canGoForward,
													onClick: handlePreviewForward,
													title: canGoForward
														? `Go forward (${formatShortcutKeys(['Meta', 'ArrowRight'])})`
														: 'No next document',
													ariaLabel: 'Go forward',
													Icon: ChevronRight,
												},
											] as const
										).map(({ key, enabled, onClick, title: btnTitle, ariaLabel, Icon }) => (
											<button
												key={key}
												onClick={onClick}
												disabled={!enabled}
												className="p-1 rounded transition-colors"
												style={{
													color: enabled ? theme.colors.textMain : theme.colors.textDim,
													opacity: enabled ? 1 : 0.4,
													cursor: enabled ? 'pointer' : 'default',
												}}
												onMouseEnter={(e) =>
													enabled &&
													(e.currentTarget.style.backgroundColor = `${theme.colors.accent}20`)
												}
												onMouseLeave={(e) =>
													(e.currentTarget.style.backgroundColor = 'transparent')
												}
												title={btnTitle}
												aria-label={ariaLabel}
											>
												<Icon className="w-4 h-4" />
											</button>
										))}
									</div>
									{/* Document title and path */}
									<div className="min-w-0">
										<p
											className="text-sm font-semibold truncate"
											style={{ color: theme.colors.textMain }}
										>
											{previewFile?.name || 'Loading preview...'}
										</p>
										<p className="text-xs truncate" style={{ color: theme.colors.textDim }}>
											{previewFile?.relativePath || ''}
										</p>
									</div>
								</div>
								<div className="flex items-center gap-2">
									{previewFile && onDocumentOpen && (
										<button
											onClick={() => onDocumentOpen(previewFile.relativePath)}
											className="px-2 py-1 rounded text-xs transition-colors"
											style={{
												backgroundColor: `${theme.colors.accent}20`,
												color: theme.colors.accent,
											}}
											title="Open in file preview"
										>
											Open
										</button>
									)}
									<button
										onClick={handlePreviewClose}
										className="p-1 rounded transition-colors"
										style={{ color: theme.colors.textDim }}
										title="Close preview (Esc)"
									>
										<X className="w-4 h-4" />
									</button>
								</div>
							</div>
							<div
								ref={previewContentRef}
								tabIndex={0}
								className="flex-1 overflow-auto px-4 py-3 graph-preview outline-none"
							>
								{previewLoading ? (
									<div
										className="flex items-center gap-2 text-xs"
										style={{ color: theme.colors.textDim }}
									>
										<Spinner size={16} />
										Loading preview...
									</div>
								) : previewError ? (
									<p className="text-xs" style={{ color: theme.colors.textDim }}>
										{previewError}
									</p>
								) : previewFile ? (
									<DataviewSourceProvider
										agentId={agentId}
										filePath={previewFile.path}
										background={theme.colors.bgActivity}
									>
										<MarkdownRenderer
											content={previewFile.content}
											theme={theme}
											onCopy={copyTextWithFlash}
											fileTree={previewFileTree}
											projectRoot={previewFile.rootPath}
											cwd={previewFile.relativePath.split('/').slice(0, -1).join('/')}
											onFileClick={(path) => handlePreviewFile(path, previewFile)}
											sshRemoteId={previewFile.remoteId}
											enableBionifyReadingMode={bionifyReadingMode}
										/>
									</DataviewSourceProvider>
								) : null}
							</div>
						</div>
					)}
				</div>

				{/* Footer. A three-column grid, not justify-between: the two side
				    tracks are always equal, so the Snapshot button sits at the
				    true center whether or not a selected node fills the right. */}
				<div
					className="px-6 py-4 border-t grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] phone:flex phone:flex-wrap phone:px-3 phone:py-2 phone:gap-x-3 phone:gap-y-1 items-center gap-4 text-xs flex-shrink-0"
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
						minHeight: 52,
					}}
				>
					<div className="flex items-center gap-3 min-w-0 phone:flex-wrap phone:gap-y-1">
						{/* Help Button */}
						<ToolbarPillButton
							onClick={() => setLegendExpanded(!legendExpanded)}
							theme={theme}
							active={legendExpanded}
							inactiveColor={theme.colors.textMain}
							size="xs"
							title={legendExpanded ? 'Close help panel' : 'Open help panel'}
						>
							<HelpCircle className="w-3.5 h-3.5" />
							Help?
						</ToolbarPillButton>
						<span>
							{searchQuery.trim() ? (
								<>
									<span style={{ color: theme.colors.accent }}>{searchMatchCount}</span>
									{` of ${totalNodesCount} matching`}
								</>
							) : documentCount > 0 ? (
								`${documentCount}${totalDocuments > loadedDocuments ? ` of ${totalDocuments}` : ''} document${documentCount !== 1 ? 's' : ''}${
									includeExternalLinks && externalCount > 0
										? `, ${externalCount} external domain${externalCount !== 1 ? 's' : ''}`
										: ''
								}`
							) : (
								'No documents found'
							)}
						</span>
						{hasMore && (
							<button
								onClick={handleLoadMore}
								disabled={loadingMore}
								className="flex items-center gap-1 px-2 py-1 rounded text-xs transition-colors"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
									opacity: loadingMore ? 0.7 : 1,
									cursor: loadingMore ? 'wait' : 'pointer',
								}}
								onMouseEnter={(e) => !loadingMore && (e.currentTarget.style.opacity = '0.85')}
								onMouseLeave={(e) => !loadingMore && (e.currentTarget.style.opacity = '1')}
								title={`Load ${Math.min(LOAD_MORE_INCREMENT, totalDocuments - loadedDocuments)} more documents`}
							>
								{loadingMore ? <Spinner size={12} /> : <ChevronDown className="w-3 h-3" />}
								{loadingMore
									? 'Loading...'
									: `Load more (${totalDocuments - loadedDocuments} remaining)`}
							</button>
						)}
						{/* BFS expansion indicator */}
						{expandingGraph && (
							<FooterStatusBadge theme={theme} title="Fanning out from the focus document">
								Expanding graph
								{expandProgress && expandProgress.depth > 0
									? ` (depth ${expandProgress.depth}, ${expandProgress.loaded} docs)`
									: ''}
								...
							</FooterStatusBadge>
						)}
						{/* Backlink loading indicator */}
						{backlinksLoading && (
							<FooterStatusBadge
								theme={theme}
								title="Scanning for documents that link to the current graph"
							>
								Scanning backlinks
								{backlinkProgress && ` (${backlinkProgress.scanned}/${backlinkProgress.total})`}
								...
							</FooterStatusBadge>
						)}
					</div>

					{/* Center: Snapshot */}
					<div className="flex items-center justify-center">
						{!!window.maestro?.shell?.capturePage && (
							<ToolbarPillButton
								onClick={() => setShowScreenshotModal(true)}
								theme={theme}
								active={showScreenshotModal}
								inactiveColor={theme.colors.textMain}
								size="xs"
								title="Snapshot the graph view (C)"
								ariaLabel="Snapshot the graph view"
								testId="graph-screenshot-button"
							>
								<Camera className="w-3.5 h-3.5" />
								Snapshot
							</ToolbarPillButton>
						)}
					</div>

					{/* Right: Selected node stats. The wrapper always renders so the
					    right track exists even with nothing selected. */}
					<div className="flex items-center justify-end min-w-0">
						{selectedNode?.nodeType === 'document' && (selectedNodeStats || selectedNodeTasks) && (
							<div
								className="flex items-center gap-4 phone:flex-wrap phone:gap-x-3 phone:gap-y-1"
								style={{ color: theme.colors.textDim }}
							>
								{/* Task counts */}
								{selectedNodeTasks && (
									<div className="flex items-center gap-1.5" title="Markdown tasks">
										<CheckSquare className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
										<span>
											<span style={{ color: theme.colors.success }}>
												{selectedNodeTasks.completed}
											</span>
											<span> of </span>
											<span style={{ color: theme.colors.textMain }}>
												{selectedNodeTasks.total}
											</span>
											<span> tasks</span>
										</span>
									</div>
								)}
								{/* Created date */}
								{selectedNodeStats?.createdAt && (
									<div className="flex items-center gap-1.5" title="Created date">
										<Calendar className="w-3.5 h-3.5" />
										<span>Created {formatDate(selectedNodeStats.createdAt)}</span>
									</div>
								)}
								{/* Modified date */}
								{selectedNodeStats?.modifiedAt && (
									<div className="flex items-center gap-1.5" title="Modified date">
										<Calendar className="w-3.5 h-3.5" />
										<span>Modified {formatDate(selectedNodeStats.modifiedAt)}</span>
									</div>
								)}
							</div>
						)}
					</div>
				</div>
				{/* Click outside dropdowns to close them */}
				{(showLayoutDropdown || showDepthSlider) && (
					<div
						className="fixed inset-0 z-40"
						onClick={(e) => {
							e.stopPropagation();
							setShowLayoutDropdown(false);
							setShowDepthSlider(false);
						}}
					/>
				)}
			</Modal>

			{/* Screenshot Modal */}
			{showScreenshotModal && (
				<Modal
					theme={theme}
					title="Screenshot Graph"
					headerIcon={<Camera className="w-4 h-4" style={{ color: theme.colors.accent }} />}
					priority={MODAL_PRIORITIES.DOCUMENT_GRAPH + 1}
					onClose={() => setShowScreenshotModal(false)}
					width={420}
					closeOnBackdropClick
					initialFocusRef={screenshotCopyButtonRef}
				>
					<div className="flex flex-col gap-2 select-none">
						<p className="text-xs mb-1" style={{ color: theme.colors.textDim }}>
							Captures the graph exactly as it is on screen, including the preview pane when it is
							open.
						</p>
						<ScreenshotActionButton
							buttonRef={screenshotCopyButtonRef}
							onClick={handleScreenshotCopy}
							theme={theme}
							icon={<Copy className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />}
							title="Copy to Clipboard"
							description="Paste the image straight into another app"
						/>
						<ScreenshotActionButton
							onClick={handleScreenshotSave}
							theme={theme}
							icon={
								<Download className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
							}
							title="Save to Disk"
							description="Write a PNG wherever you choose"
						/>
					</div>
				</Modal>
			)}

			{/* Close Confirmation Modal */}
			{showCloseConfirmation && (
				<Modal
					theme={theme}
					title={`Close ${title}?`}
					priority={MODAL_PRIORITIES.DOCUMENT_GRAPH + 1}
					onClose={() => setShowCloseConfirmation(false)}
					width={400}
					footer={
						<ModalFooter
							theme={theme}
							onCancel={() => setShowCloseConfirmation(false)}
							onConfirm={() => {
								setShowCloseConfirmation(false);
								onClose();
							}}
							cancelLabel="Cancel"
							confirmLabel="Close Graph"
							confirmButtonRef={confirmCloseButtonRef}
						/>
					}
					initialFocusRef={confirmCloseButtonRef}
				>
					<p style={{ color: theme.colors.textDim }}>Are you sure you want to close the {title}?</p>
				</Modal>
			)}
		</>
	);
}

export default DocumentGraphView;
