import React, {
	useState,
	useRef,
	useEffect,
	useLayoutEffect,
	useMemo,
	useCallback,
	forwardRef,
	useImperativeHandle,
	lazy,
	Suspense,
} from 'react';
import ReactMarkdown from 'react-markdown';
import { urlTransformAllowingMaestro } from '../../utils/markdownUrlTransform';
import rehypeRaw from 'rehype-raw';
import rehypeSlug from 'rehype-slug';
import {
	FileCode,
	AlertTriangle,
	RefreshCw,
	X,
	Filter,
	Type,
	Regex,
	Hash,
	Replace,
	ReplaceAll,
	MessageSquarePlus,
} from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import { InlineFindBar } from '../ui/InlineFindBar';
import { SearchScrollMarkers } from '../ui/SearchScrollMarkers';
import { captureException } from '../../utils/sentry';
import { safeClipboardWrite, safeClipboardWriteImage } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { eventMatchesShortcutKeys } from '../../utils/shortcutMatch';
import { isImeComposing } from '../../utils/ime';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { notifyToast } from '../../stores/notificationStore';
import { requestFileDeletion } from '../../services/fileDeletion';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { Modal, ModalFooter } from '../ui/Modal';
import { SYNTAX_EXAMPLES } from './JsonlViewer/syntaxExamples';
import { countTokens } from '../../utils/tokenCounter';
import { remarkFileLinks, buildFileTreeIndices } from '../../utils/remarkFileLinks';
import { getHomeDir, getHomeDirAsync } from '../../utils/homeDir';
import remarkFrontmatter from 'remark-frontmatter';
import { remarkFrontmatterTable } from '../../utils/remarkFrontmatterTable';
import { remarkAlert } from '../Markdown/remarkAlert';
import { hardBreakInlineFields } from '../Markdown/preprocess';
import { REMARK_GFM_PLUGINS, createMarkdownComponents } from '../../utils/markdownConfig';
import { remarkMaestroMarkers } from '../Markdown/remarkMaestroMarkers';
import { remarkNoteEmbed } from '../Markdown/remarkNoteEmbed';
import { stripObsidianComments } from '../../../shared/obsidian/comments';
import { useSettingsStore } from '../../stores/settingsStore';
import { startDocumentVoice } from '../../services/documentVoice';
import { DocumentChatOverlay, DOCUMENT_CHAT_BUTTON_CLEARANCE_PX } from '../DocumentChat';
import { useTocOverlay } from '../../hooks/ui/useTocOverlay';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useSurfaceTypography } from '../../hooks/ui/useSurfaceTypography';
import {
	isBridgeTransportError,
	isBridgeTransportReady,
	isExpectedBridgeError,
} from '../../../shared/bridgeError';
import { useSessionStore } from '../../stores/sessionStore';
import { buildFileDeepLink } from '../../../shared/deep-link-urls';
import { useUIStore } from '../../stores/uiStore';
import { openUrl } from '../../utils/openUrl';
import { isWebUrl } from '../../../shared/urlRoutingHint';
import { headingFontCss } from '../../../shared/typography';
import { isWebDesktop } from '../../utils/runtimeContext';
import { openFileForUserLabel } from '../../services/hostShell';
import { openFileInDefaultApp } from '../../services/fileActions';
import { openFileUrl } from '../../utils/openFileUrl';
import { isImageFile } from '../../../shared/gitUtils';
import { isParquetPreviewMarker } from '../../../shared/parquet/preview';
import { isHtmlFile } from '../../../shared/fileCategories';
import { isSqlitePreviewMarker } from '../../../shared/sqlite/preview';
import type { ParquetViewerHandle } from '../ParquetViewer';
import { isBinaryContent, isBinaryExtension } from '../../../shared/fileKinds';
import type { SqliteViewerHandle } from '../SqliteViewer';
import { getOpenedMediaKind } from '../../utils/mediaItems';
import type { Theme } from '../../types';
import type { FilePreviewProps, FilePreviewHandle, FileStats, TocEntry } from './types';
import {
	getLanguageFromFilename,
	isGistPublishableFile,
	countMarkdownTasks,
	extractHeadings,
	isReadableTextPreview,
	isCodeFile,
	LARGE_FILE_TOKEN_SKIP_THRESHOLD,
	LARGE_FILE_PREVIEW_LIMIT,
	pickPreviewTier,
	scanLineStats,
	canScaleFontForView,
	resolvePreviewScroller,
	deriveProjectRoot,
} from './filePreviewUtils';
import { BionifyTextBlock } from '../../utils/bionifyReadingMode';
import { MarkdownImage } from './MarkdownImage';
import { remarkHighlight } from './remarkHighlight';
import { useFilePreviewSearch } from '../../hooks/file';
import type { FilePreviewSearchAdapter } from './search/types';
import { FilePreviewHeader } from './FilePreviewHeader';
import { ImageViewer } from './ImageViewer';
import { ImageSaveModal } from './ImageSaveModal';
import { useImageAnnotatorStore } from '../ImageAnnotator/imageAnnotatorStore';
import { getParentDir, getBasename, formatSize } from '../../../shared/formatters';
import { ipcErrorMessage } from '../../../shared/serializeError';
import { FilePreviewToc } from './FilePreviewToc';
import { computeTocWidth } from '../Toc';
import { HeadingPalette } from './HeadingPalette';
import { findActiveHeadingSlug, scrollToHeadingSlug } from './shared/headings';
import { usePendingHeadingScroll } from './usePendingHeadingScroll';
import { findHeadingLine } from '../../../shared/markdownHeadings';
import { FLOATING_CONTROLS_CLEARANCE_PX } from './shared/floatingControls';
import { FontScaleControl } from '../ui/FontScaleControl';
import { useFontScale } from '../../hooks/ui/useFontScale';
import { fontZoomForKey } from '../../../shared/scaleRange';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { isTextInputTarget } from '../../utils/messageScrollNavigation';
import { isTextEditingKey } from '../../utils/editableTarget';
import type { MarkdownEditorHandle } from './markdownEditor';
import type { EditorSelectionDetails } from './markdownEditor/types';
import { CODE_COMPLETION_MAX_CHARS } from './markdownEditor/constants';
import {
	TerminalSelectionContextMenu,
	type TerminalSelectionContextMenuState,
} from '../TerminalSelectionContextMenu';
import { formatFileLineReference, formatFileSelection } from '../../utils/quoteSelection';
import { toRelativePath } from '../../utils/fileLinks/matcher';
import {
	domGetTopLine,
	domScrollToLine,
	domGetTopLineByAttr,
	domScrollToLineByAttr,
} from './lineSync';
import { rehypeSourceLine } from '../Markdown/rehypeSourceLine';
import {
	useDataviewContentHash,
	useDataviewEnabled,
	type DataviewDocumentScope,
} from '../Markdown/components/DataviewDocumentContext';
import { useDataviewNoteRender } from '../../hooks/file/useDataviewNoteRender';
import { DataviewDocumentProvider } from '../Markdown/components/DataviewDocumentProvider';
import type { PluggableList } from 'unified';
import { useFileReview } from './useFileReview';
import { previewLinesAtPoint, type PreviewLineSource } from './previewLineSpan';
import { formatCommentOnLinesLabel } from '../../utils/fileReviewComments';
import { useStableCallback } from '../../hooks/utils/useStableCallback';
import { toggleTaskCheckboxAtLine } from '../../utils/markdownTasks';
import { logger } from '../../utils/logger';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { HEADING_PALETTE_EVENT } from '../../services/headingPalette';
import {
	DOCUMENT_CHAT_PANEL_EVENT,
	consumeDocumentChatPanelRequest,
} from '../../services/documentChatPanel';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { DEFAULT_LINES_PER_PAGE } from './textFast/pagination';
import { ContextMenu, ContextMenuItem } from '../ui/ContextMenu';

/**
 * How long to keep re-applying a restored scroll offset while the document
 * settles. Images decoding, web fonts, markdown reflow and syntax highlighting
 * all grow the content AFTER the first layout pass, and assigning scrollTop is
 * clamped to whatever the height is at that instant. This is the hard stop, so
 * a file that never reaches its saved offset cannot leave an observer running.
 */
/**
 * Map a vertical offset within a `TextPreviewFast` page element to a 1-based
 * source line number. Every virtual page is given the full `linesPerPage`
 * height even on a short final page, so per-line height is derived from
 * `pageHeightPx / linesPerPage` rather than `pageHeightPx / lineSpan`, then
 * clamped to `[pageStartLine, pageEndLine]`.
 */
export function resolveTextFastGutterLine(
	pageStartLine: number,
	pageEndLine: number,
	offsetY: number,
	pageHeightPx: number,
	linesPerPage: number = DEFAULT_LINES_PER_PAGE
): number {
	const lineSpan =
		Number.isInteger(pageEndLine) && pageEndLine >= pageStartLine
			? pageEndLine - pageStartLine + 1
			: 1;
	if (pageHeightPx <= 0 || linesPerPage <= 0 || lineSpan <= 1) {
		return pageStartLine;
	}
	const lineHeightPx = pageHeightPx / linesPerPage;
	const lineIdx = Math.max(0, Math.min(lineSpan - 1, Math.floor(offsetY / lineHeightPx)));
	return pageStartLine + lineIdx;
}

const SCROLL_RESTORE_SETTLE_MS = 2000;

// Lazy-loaded large-file markdown renderer. Keeping it out of the main bundle
// means small-file previews don't pay the ~135 KB cost of markdown-it +
// react-virtuoso + DOMPurify until a large file actually triggers it.
const MarkdownPreviewFast = lazy(() => import('./markdownFast'));

// Lazy-loaded Fast tier preview for plain text and code files. Same lazy
// strategy as the markdown Fast tier - small text files don't pay for
// TanStack Virtual + Shiki until a large file triggers the Fast tier.
const TextPreviewFast = lazy(() => import('./textFast'));

// Lazy-loaded Giant tier preview (CodeMirror 6). Used for multi-MB / multi-
// million-line files where even the Fast tiers would struggle to parse +
// render. CM6 is ~300 KB gz so we keep it well off the main bundle.
const GiantPreview = lazy(() => import('./giantPreview'));

// Lazy-loaded Prism syntax highlighter for code files (~600 KB - 2 MB of
// Refractor grammars). Opening Markdown/JSONL/CSV/images never parses it.
const CodeSyntaxPreview = lazy(() =>
	import('./CodeSyntaxPreview').then((m) => ({ default: m.CodeSyntaxPreview }))
);

// Lazy-loaded specialized viewers and CodeMirror 6 editor. Opening a plain
// markdown/code preview never pays for CM6 (~500 KB), Parquet/SQLite grids,
// CSV/JSONL viewers, or Mermaid.
const MarkdownEditor = lazy(() =>
	import('./markdownEditor').then((m) => ({ default: m.MarkdownEditor }))
);
const ParquetViewer = lazy(() =>
	import('../ParquetViewer').then((m) => ({ default: m.ParquetViewer }))
);
const SqliteViewer = lazy(() =>
	import('../SqliteViewer').then((m) => ({ default: m.SqliteViewer }))
);
const CsvTableRenderer = lazy(() =>
	import('../CsvTableRenderer').then((m) => ({ default: m.CsvTableRenderer }))
);
const JsonlViewer = lazy(() => import('../JsonlViewer').then((m) => ({ default: m.JsonlViewer })));
const MermaidRenderer = lazy(() =>
	import('../MermaidRenderer').then((m) => ({ default: m.MermaidRenderer }))
);

type DataviewSurfaceModule = typeof import('../Markdown/components/dataviewSurface');
let cachedDataviewSurface: DataviewSurfaceModule | null = null;
let dataviewSurfacePromise: Promise<DataviewSurfaceModule> | null = null;

function loadDataviewSurface(): Promise<DataviewSurfaceModule> {
	dataviewSurfacePromise ??= import('../Markdown/components/dataviewSurface').then(
		(mod) => {
			cachedDataviewSurface = mod;
			return mod;
		},
		(err) => {
			dataviewSurfacePromise = null;
			throw err;
		}
	);
	return dataviewSurfacePromise;
}

const FILE_STAT_POLL_MS = 5_000;

// Font-zoom persistence key. Shared by every file preview tab: the size a user
// reads at is a property of their eyes, not of the file they opened.
const FONT_SCALE_STORAGE_KEY = 'filePreview.fontScale';

// Unzoomed font size of the syntax-highlighted code view, in CSS pixels.
const CODE_BASE_FONT_PX = 13;

function FilePreviewLoaderFallback({ theme, label }: { theme: Theme; label: string }) {
	return (
		<div
			style={{
				padding: '24px',
				color: theme.colors.textDim,
				fontSize: '0.8125rem',
			}}
		>
			{label}
		</div>
	);
}

function FilePreviewTruncationBanner({
	theme,
	totalLength,
	onLoadFull,
}: {
	theme: Theme;
	totalLength: number;
	onLoadFull: () => void;
}) {
	return (
		<div
			className="px-4 py-2 flex items-center gap-2 text-sm"
			style={{
				backgroundColor: theme.colors.warning + '20',
				borderBottom: `1px solid ${theme.colors.warning}40`,
				color: theme.colors.warning,
			}}
		>
			<AlertTriangle className="w-4 h-4 flex-shrink-0" />
			<span>
				Large file preview truncated. Showing first {formatSize(LARGE_FILE_PREVIEW_LIMIT)} of{' '}
				{formatSize(totalLength)}.
			</span>
			<button
				className="px-2 py-0.5 rounded text-xs font-medium hover:brightness-125 transition-all"
				style={{
					backgroundColor: theme.colors.warning + '30',
					border: `1px solid ${theme.colors.warning}60`,
					color: theme.colors.warning,
				}}
				onClick={onLoadFull}
			>
				Load full file
			</button>
		</div>
	);
}

function FilePreviewStatusBanner({
	theme,
	toneColor,
	icon,
	message,
	actionLabel,
	onAction,
	onDismiss,
}: {
	theme: Theme;
	toneColor: string;
	icon: React.ReactNode;
	message: string;
	actionLabel: string;
	onAction: () => void;
	onDismiss?: () => void;
}) {
	return (
		<div
			className="flex items-center gap-3 px-6 py-2 border-b shrink-0"
			style={{
				backgroundColor: toneColor + '15',
				borderColor: toneColor + '40',
			}}
		>
			{icon}
			<span className="flex-1 text-xs" style={{ color: theme.colors.textMain }}>
				{message}
			</span>
			<div className="flex items-center gap-2 shrink-0">
				<button
					onClick={onAction}
					className="px-2 py-1 text-xs font-medium rounded hover:opacity-80 transition-opacity"
					style={{
						backgroundColor: toneColor,
						color: theme.colors.accentForeground ?? '#000',
					}}
				>
					{actionLabel}
				</button>
				{onDismiss && (
					<GhostIconButton onClick={onDismiss} title="Dismiss">
						<X className="w-3 h-3" style={{ color: theme.colors.textDim }} />
					</GhostIconButton>
				)}
			</div>
		</div>
	);
}

export const FilePreview = React.memo(
	forwardRef<FilePreviewHandle, FilePreviewProps>(function FilePreview(
		{
			file,
			onClose,
			theme,
			markdownEditMode,
			setMarkdownEditMode,
			onSave,
			shortcuts,
			fileTree,
			cwd,
			onFileClick,
			canGoBack,
			canGoForward,
			onNavigateBack,
			onNavigateForward,
			backHistory,
			forwardHistory,
			onNavigateToIndex,
			currentHistoryIndex,
			onOpenFuzzySearch,
			onShortcutUsed,
			ghCliAvailable,
			onPublishGist,
			hasGist,
			onOpenInGraph,
			onOpenInBrowser,
			sshRemoteId,
			sessionId,
			externalEditContent,
			onEditContentChange,
			initialScrollTop,
			onScrollPositionChange,
			initialSearchQuery,
			onSearchQueryChange,
			isTabMode,
			lastModified,
			onReloadFile,
			previewTierOverride,
			onPreviewTierChange,
			htmlRenderMode = false,
			onHtmlRenderModeChange,
			pendingScrollToLine,
			onPendingScrollToLineConsumed,
			showFloatingControls = true,
			pendingScrollToHeading,
			onPendingScrollToHeadingConsumed,
			onSendSelectionToAgent,
			onQuoteSelection,
			reviewSessionId,
		},
		ref
	) {
		const isPhone = usePhoneLayout();
		const [showTocOverlay, setShowTocOverlay] = useState(false);
		// A tiled pane that loses focus hides its floating controls. Close an open
		// ToC with them, so it does not pop back open when the pane is refocused.
		useEffect(() => {
			if (!showFloatingControls) setShowTocOverlay(false);
		}, [showFloatingControls]);
		// The `#` heading palette - a filtered, keyboard-driven twin of the ToC.
		const [showHeadingPalette, setShowHeadingPalette] = useState(false);
		// Reader font zoom for the preview / edit pane. One shared preference
		// across file tabs (persisted by useFontScale), applied to whichever tier
		// is currently mounted.
		const fontScaleControl = useFontScale(FONT_SCALE_STORAGE_KEY);
		const { fontScale } = fontScaleControl;
		const [fileStats, setFileStats] = useState<FileStats | null>(null);
		const [showStatsBar, setShowStatsBar] = useState(
			() => initialScrollTop === undefined || initialScrollTop <= 10
		);
		// Track which file last drove showStatsBar so we can reset during render
		// (before paint) when the reused scroll container switches files. An
		// effect-only reset flashes one frame of the previous file's hidden state.
		const showStatsBarPathRef = useRef<string | undefined>(file?.path);
		// scrollTop at which the user clicked the collapsed header to bring the
		// details back. While set, the scroll handler keeps them shown until the
		// user actually scrolls away from that spot. null = not pinned.
		const detailsRevealedAtRef = useRef<number | null>(null);
		if (file?.path !== showStatsBarPathRef.current) {
			showStatsBarPathRef.current = file?.path;
			detailsRevealedAtRef.current = null;
			const atTop = initialScrollTop === undefined || initialScrollTop <= 10;
			if (showStatsBar !== atTop) {
				setShowStatsBar(atTop);
			}
		}
		const [tokenCount, setTokenCount] = useState<number | null>(null);
		const [showRemoteImages, setShowRemoteImages] = useState(false);
		const [showFullContent, setShowFullContent] = useState(false);
		// Edit mode state - use external content when provided (for file tab persistence).
		// Initialize from file.content so hasChanges isn't a false positive on first render
		// (effect below keeps it in sync when the file changes).
		const [internalEditContent, setInternalEditContent] = useState(file?.content ?? '');
		// The file + session + SSH host that text was typed for. `file` changes under
		// a mounted preview (Back, Forward, another tab, or switching sessions that
		// happen to open the same path), and a draft typed for one file must never be
		// read as the text of the next: Save would write it over that file. Reset
		// during render, before paint, so no frame shows the old file's text as this
		// one's. The content effect below cannot do this alone: it skips an EMPTY file,
		// which left the previous file's text in place as unsaved changes.
		const editOwnerKey = `${sessionId ?? ''}\0${sshRemoteId ?? ''}\0${file?.path ?? ''}`;
		const [internalEditOwner, setInternalEditOwner] = useState(editOwnerKey);
		if (editOwnerKey !== internalEditOwner) {
			setInternalEditOwner(editOwnerKey);
			setInternalEditContent(file?.content ?? '');
		}
		// Computed edit content - prefer external if provided
		const editContent = externalEditContent ?? internalEditContent;
		// Wrapper to update both internal state and notify parent
		const setEditContent = useCallback(
			(content: string) => {
				setInternalEditContent(content);
				onEditContentChange?.(content);
			},
			[onEditContentChange]
		);
		const [isSaving, setIsSaving] = useState(false);
		const [showUnsavedChangesModal, setShowUnsavedChangesModal] = useState(false);
		// Image-edit save flow: holds the annotator's composited data URL while the
		// user picks a save destination (overwrite vs new file). Null when idle.
		const [imageSaveData, setImageSaveData] = useState<string | null>(null);
		const [imageSaveBusy, setImageSaveBusy] = useState(false);
		const openAnnotator = useImageAnnotatorStore((s) => s.openAnnotator);
		const [searchMode, setSearchMode] = useState<'text' | 'jq'>('text');
		const [showJqHelp, setShowJqHelp] = useState(false);
		const [jqError, setJqError] = useState<string | null>(null);
		const jqHelpRef = useRef<HTMLDivElement>(null);
		// Right-click on a line: the editor gutter, a line's text, or a line (or
		// rendered block, `endLine`) of a read view.
		const [lineCtxMenu, setLineCtxMenu] = useState<{
			lineNumber: number;
			endLine?: number;
			x: number;
			y: number;
		} | null>(null);
		// Right-click on selected text in the code editor. `selection` is the
		// passage as an agent receives it (path:lines + fenced text); `rawText`
		// is what Copy puts on the clipboard.
		const [editorSelectionMenu, setEditorSelectionMenu] = useState<
			| (TerminalSelectionContextMenuState & {
					rawText: string;
					sourceName: string;
					startLine: number;
					endLine: number;
			  })
			| null
		>(null);
		// Replace field of the find bar (code editor only).
		const [replaceText, setReplaceText] = useState('');

		const codeContainerRef = useRef<HTMLDivElement>(null);
		const contentRef = useRef<HTMLDivElement>(null);
		const containerRef = useRef<HTMLDivElement>(null);
		// Imperative handle for the lazy-loaded CodeMirror markdown/text edit editor.
		// Replaces the raw <textarea> ref the previous implementation passed
		// around - see ./markdownEditor for the surface this exposes.
		// `editorMountCount` ticks when the lazy editor attaches so pending focus
		// and scrollToLine effects run reliably on first edit too.
		const editorRef = useRef<MarkdownEditorHandle>(null);
		const [editorMountCount, setEditorMountCount] = useState(0);
		const handleEditorRef = useCallback((handle: MarkdownEditorHandle | null) => {
			(editorRef as React.MutableRefObject<MarkdownEditorHandle | null>).current = handle;
			if (handle) {
				setEditorMountCount((c) => c + 1);
			}
		}, []);
		const markdownContainerRef = useRef<HTMLDivElement>(null);
		const cancelButtonRef = useRef<HTMLButtonElement>(null);
		const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
		const tocButtonRef = useRef<HTMLButtonElement>(null);
		const tocOverlayRef = useRef<HTMLDivElement>(null);
		// Imperative handle for the lazy-loaded Fast tier preview. Used by the
		// TOC to scroll to a heading via virtuoso.scrollToIndex when in Fast tier.
		const markdownFastRef = useRef<import('./markdownFast').MarkdownPreviewFastHandle>(null);
		// Imperative handle for the lazy-loaded text/code Fast tier preview.
		// Cmd+F search delegates to this handle when in Fast tier non-markdown.
		const textFastRef = useRef<import('./textFast').TextPreviewFastHandle>(null);
		// Imperative handle for the lazy-loaded Giant tier preview. Cmd+F in
		// Giant tier opens CodeMirror's native search panel via this handle.
		const giantRef = useRef<import('./giantPreview').GiantPreviewHandle>(null);
		// Top source line of each view, kept fresh by a capture-phase scroll
		// listener so toggling between preview and edit can re-anchor on the
		// same line. The conditional render unmounts the outgoing view before
		// effects run, so we cannot read its scroll position at toggle time -
		// hence the running refs.
		const previewTopLineRef = useRef(1);
		const editorTopLineRef = useRef(1);

		// Reset full content view when file changes
		useEffect(() => {
			setShowFullContent(false);
		}, [file?.path]);

		// File change detection state
		const [fileChangedOnDisk, setFileChangedOnDisk] = useState(false);
		// True once the file can no longer be stat'd at its cached path (deleted, or
		// moved/renamed elsewhere). Distinct from fileChangedOnDisk: there is nothing
		// to reload, so the banner offers only Dismiss.
		const [fileMissingOnDisk, setFileMissingOnDisk] = useState(false);
		const lastModifiedRef = useRef(lastModified);

		// Keep ref in sync with prop (reset when parent reloads content with new lastModified)
		useEffect(() => {
			lastModifiedRef.current = lastModified;
			setFileChangedOnDisk(false);
			setFileMissingOnDisk(false);
		}, [lastModified]);

		// Reset the missing banner when navigating to a different file.
		useEffect(() => {
			setFileMissingOnDisk(false);
		}, [file?.path]);

		// Poll file stat every 5s to detect external changes.
		// Pauses while the window is hidden, guards against overlapping in-flight
		// stats, and runs an immediate check when the window becomes visible again.
		useEffect(() => {
			if (!file?.path || !lastModified || fileChangedOnDisk || fileMissingOnDisk) return;

			let cancelled = false;
			let inFlight = false;

			const checkFileStat = async () => {
				if (cancelled || inFlight) return;
				if (typeof document !== 'undefined' && document.hidden) return;
				if (!isBridgeTransportReady()) return;
				inFlight = true;
				try {
					const stat = await window.maestro?.fs?.stat(file.path, sshRemoteId);
					if (cancelled || !stat?.modifiedAt) return;
					const currentMtime = new Date(stat.modifiedAt).getTime();
					if (currentMtime > (lastModifiedRef.current ?? 0)) {
						setFileChangedOnDisk(true);
					}
				} catch (err) {
					if (cancelled) return;
					// Transient mobile/web WebSocket disconnects must never falsely mark
					// an open file as deleted on disk.
					if (isExpectedBridgeError(err) || isBridgeTransportError(err)) return;
					// stat threw: the file no longer exists at this path. It was deleted
					// or moved/renamed out from under the open tab. Surface it so the user
					// knows their edits would no longer save in place.
					setFileMissingOnDisk(true);
				} finally {
					inFlight = false;
				}
			};

			const interval = setInterval(() => void checkFileStat(), FILE_STAT_POLL_MS);
			const handleVisibilityChange = () => {
				if (!document.hidden) {
					void checkFileStat();
				}
			};
			if (typeof document !== 'undefined') {
				document.addEventListener('visibilitychange', handleVisibilityChange);
			}

			return () => {
				cancelled = true;
				clearInterval(interval);
				if (typeof document !== 'undefined') {
					document.removeEventListener('visibilitychange', handleVisibilityChange);
				}
			};
		}, [file?.path, lastModified, sshRemoteId, fileChangedOnDisk, fileMissingOnDisk]);

		// Adopt the mtime of a write we just made, so the poller above does not
		// report our own save as an external change in the window before the tab
		// store comes back with the new timestamp. Best effort: a failed stat only
		// means the banner may flash.
		const adoptOwnWriteMtime = useCallback(
			async (path: string) => {
				try {
					const stat = await window.maestro?.fs?.stat(path, sshRemoteId);
					if (stat?.modifiedAt) {
						lastModifiedRef.current = new Date(stat.modifiedAt).getTime();
					}
				} catch {
					// Non-critical - worst case the change banner appears briefly.
				}
			},
			[sshRemoteId]
		);

		// Handle reload click
		const handleReloadFile = useCallback(() => {
			setFileChangedOnDisk(false);
			onReloadFile?.();
		}, [onReloadFile]);

		// Expose focus method to parent via ref
		useImperativeHandle(
			ref,
			() => ({
				focus: () => {
					containerRef.current?.focus();
				},
			}),
			[]
		);

		// Track if content has been modified. Not gated on markdownEditMode so the
		// user can save unsaved edits after toggling back to preview (Cmd+S, etc.).
		const hasChanges = editContent !== (file?.content ?? '');

		// Deep-link scroll-to-line. Fires when a maestro://file/...#L<n> link
		// opens this file: flip to edit mode, jump the editor to that line,
		// then notify the parent so it clears the transient flag (otherwise
		// we'd re-jump on every render).
		useEffect(() => {
			if (!pendingScrollToLine || !file) return;
			// The editor only exists in edit mode. If we're still in preview,
			// flip to edit first - the next render lands back here with the
			// editor mounted and the handle available.
			if (!markdownEditMode) {
				setMarkdownEditMode(true);
				return;
			}
			const editor = editorRef.current;
			if (!editor) return;
			editor.focus();
			editor.scrollToLine(pendingScrollToLine);
			onPendingScrollToLineConsumed?.();
		}, [
			pendingScrollToLine,
			markdownEditMode,
			setMarkdownEditMode,
			onPendingScrollToLineConsumed,
			file,
			editorMountCount,
		]);

		// Compute derived values - must be before any early returns but after hooks
		const language = file ? getLanguageFromFilename(file.name) : '';
		const isMarkdown = language === 'markdown';
		const isHtml = file ? isHtmlFile(file.name) : false;
		// Mermaid diagram files render as a diagram by default (like markdown);
		// Cmd+E drops into source editing since they're plain editable text.
		const isMermaid = file ? /\.(mmd|mermaid)$/i.test(file.name) : false;
		const isReadableText = file ? !isMarkdown && isReadableTextPreview(file.name) : false;
		const isCsv = language === 'csv';
		const isJsonl = language === 'jsonl';
		const isJson = language === 'json';
		const supportsJq = isJsonl || isJson;
		const csvDelimiter = file?.name.toLowerCase().endsWith('.tsv') ? '\t' : ',';
		const isImage = file ? isImageFile(file.name) : false;

		// Parquet never arrives as content. `fs:readFile` short-circuits it to a
		// marker (see shared/parquet/preview.ts) and the ParquetViewer queries
		// the file through its own IPC surface, so this flag is read off the
		// marker rather than the filename: a tab holding real text must never be
		// handed to a viewer that would ignore it.
		const isParquet = file ? isParquetPreviewMarker(file.content) : false;
		const parquetRef = useRef<ParquetViewerHandle>(null);
		// A SQLite database arrives as a marker the same way (shared/sqlite/preview.ts),
		// read off the marker for the same reason. `isDataViewer` covers both: every
		// text-only guard below must exclude a tab whose content is a marker.
		const isSqlite = file ? isSqlitePreviewMarker(file.content) : false;
		const sqliteRef = useRef<SqliteViewerHandle>(null);
		const isDataViewer = isParquet || isSqlite;

		// Playable audio/video never reaches this component: the open path diverts
		// it to the floating player before a tab can be created. This flag is the
		// backstop for anything that slips through (a tab restored from a build
		// that still made them), so a stream URL renders the "open externally" card
		// instead of being dumped on screen as text.
		const isMedia = useMemo(
			() => (file ? getOpenedMediaKind(file.name, file.content) !== null : false),
			[file]
		);

		// Check for binary files - either by extension or by content analysis
		// Memoize to avoid recalculating on every render (content analysis can be expensive)
		// Media counts as binary so every "text-only" guard below (edit mode,
		// preview tiers, TOC, search) excludes it, and it lands on the binary card.
		const isBinary = useMemo(() => {
			if (!file) return false;
			if (isImage) return false;
			if (isMedia) return true;
			// Parquet is binary on disk but has its own viewer, so it must never
			// be classified as binary here.
			//
			// This is currently belt-and-braces rather than load-bearing: the
			// checks below already return false, because the marker is pure
			// ASCII and `parquet` / `parq` / `pq` are deliberately absent from
			// BINARY_EXTENSIONS. That absence is the fragile half - adding them
			// there is the obvious thing to do for a binary format, and doing it
			// would silently swap the grid for an "Open Externally" card. This
			// line is what makes that edit safe. See the matching assertion in
			// filePreviewUtils.test.ts.
			if (isParquetPreviewMarker(file.content)) return false;
			// Same for a SQLite marker, and here it IS load-bearing: `db`, `sqlite`,
			// and `sqlite3` are binary extensions (a `.db` that fails the header
			// sniff still belongs on the binary card), so without this line every
			// real database would land there instead of in the viewer.
			if (isSqlitePreviewMarker(file.content)) return false;
			return isBinaryExtension(file.name) || isBinaryContent(file.content);
		}, [isImage, isMedia, file]);

		// Any non-binary, non-image file can be edited as text
		const isEditableText = !isImage && !isBinary && !isDataViewer;

		// Line review comments ("Comment on line" -> Review tray -> the agent).
		const review = useFileReview({
			theme,
			sessionId: reviewSessionId,
			filePath: file?.path,
			sshRemoteId,
			content: markdownEditMode ? editContent : (file?.content ?? ''),
			language,
			canEdit: isEditableText && !isMedia,
			editMode: markdownEditMode,
			setEditMode: setMarkdownEditMode,
			editorRef,
			editorMountCount,
		});
		const closeReviewEditor = review.closeEditor;

		// A gist body is plain text. Same predicate the file tab's overlay menu
		// uses, so the toolbar button and the menu entry appear on the same files.
		const canPublishGist = useMemo(
			() => (file ? isGistPublishableFile(file.name, file.content) : false),
			[file]
		);

		// Check if file is large (for performance optimizations)
		const isLargeFile = useMemo(() => {
			if (!file?.content) return false;
			return file.content.length > LARGE_FILE_TOKEN_SKIP_THRESHOLD;
		}, [file?.content]);

		// Choose preview tier based on file size + line shape. Applies to all
		// text-like content (markdown, plain text, source code) - binary and
		// image files always stay in Rich. Tier is memoized on path so
		// switching tabs and coming back doesn't re-decide.
		//
		// `scanLineStats` returns both line count and longest single line in
		// one pass; the long-line signal pushes pathological files (e.g. a
		// 488 KB single line) past Fast straight into Giant, where CM6's
		// `lineWrapping` extension keeps the renderer responsive.
		const autoTier = useMemo(() => {
			if (!file?.content || isImage || isBinary) return 'rich' as const;
			const bytes = file.content.length;
			const { lines, maxLineLength } = scanLineStats(file.content);
			return pickPreviewTier(bytes, lines, maxLineLength, {
				isMarkdown,
				isCode: !isMarkdown && !isDataViewer && !isReadableText,
			});
		}, [file?.path, file?.content, isImage, isBinary, isMarkdown, isDataViewer, isReadableText]);

		// Effective tier respects the user's per-tab override, falling back to
		// the auto-picked tier. The PreviewTierChip in the header lets the user
		// flip between modes; selection is persisted via onPreviewTierChange.
		const previewTier = previewTierOverride ?? autoTier;

		// Obsidian Compatibility (the `dataview` Encore Feature): its renderers load on demand.
		const dataviewEnabled = useDataviewEnabled();
		const [dataviewSurface, setDataviewSurface] = useState<DataviewSurfaceModule | null>(
			cachedDataviewSurface
		);
		useEffect(() => {
			if (!dataviewEnabled || dataviewSurface) return;
			let live = true;
			loadDataviewSurface().then(
				(mod) => {
					if (live) setDataviewSurface(mod);
				},
				(err) => logger.warn('Dataview surface failed to load for FilePreview', 'Dataview', err)
			);
			return () => {
				live = false;
			};
		}, [dataviewEnabled, dataviewSurface]);
		// Whether this file is a note the plugin renders: see `dataviewScope`.
		const isVaultNote = dataviewEnabled && isMarkdown && !!sessionId && !!file?.path;

		// What the reader sees of the note: without its Obsidian `%%comments%%`. Every line stays, so a line
		// number in it is a line number in the file.
		const visibleMarkdown = useMemo(() => {
			if (!isMarkdown || !file?.content) return '';
			return isVaultNote ? stripObsidianComments(file.content) : file.content;
		}, [isMarkdown, isVaultNote, file?.content]);

		// Markdown source both preview tiers render. Only rewrite that both
		// share: a run of Dataview-style `Key:: value` lines gets a hard break
		// per line so an Obsidian note's header block does not fold into one
		// run-on paragraph. It appends trailing spaces only, so line numbers
		// (and therefore lineSync) are untouched, and the Fast tier's search
		// offsets stay self-consistent because findHits and buildBlocks both
		// read this same string.
		const markdownSource = useMemo(() => hardBreakInlineFields(visibleMarkdown), [visibleMarkdown]);

		// Offer the font-zoom control only where it moves type (see
		// canScaleFontForView for which views opt out and why).
		const canScaleFont =
			!!file &&
			canScaleFontForView({
				isEditing: markdownEditMode,
				isEditableText,
				isImage,
				isBinary,
				isMermaid,
				isCsv,
				isDataViewer,
				isJsonlView: isJsonl || (isJson && searchMode === 'jq'),
				isRenderedHtml: isHtml && htmlRenderMode,
			});

		// For very large files, truncate content for syntax highlighting to prevent freezes
		const displayContent = useMemo(() => {
			if (!file?.content) return '';
			if (
				!showFullContent &&
				!isMarkdown &&
				!isImage &&
				!isBinary &&
				file.content.length > LARGE_FILE_PREVIEW_LIMIT
			) {
				return file.content.substring(0, LARGE_FILE_PREVIEW_LIMIT);
			}
			return file.content;
		}, [file?.content, isMarkdown, isImage, isBinary, showFullContent]);

		// Tier-aware search adapter, memoized so its identity only changes when
		// the routing actually flips. useFilePreviewSearch lists searchAdapter
		// in its effect dependency array, so an unstable identity would re-run
		// the effect on every render - refs are stable so they don't belong in
		// the deps even though the callbacks close over them.
		//   Fast markdown  → markdownFast handle (block-virtualized hit map)
		//   Fast text/code → textFast handle (page-virtualized hit map)
		//   Giant any kind → GiantPreview handle (CM6 owns the search panel)
		const searchAdapter = useMemo<FilePreviewSearchAdapter | undefined>(() => {
			// The parquet grid owns its own filtering, so Cmd+F must not be
			// handed a text adapter that would search a 50-character marker. The
			// SQLite viewer's content is a marker too.
			if (isDataViewer) return undefined;
			if (previewTier === 'fast' && isMarkdown) {
				return {
					findHits: (q) => markdownFastRef.current?.findInContent(q) ?? [],
					scrollToMatch: (hit) => markdownFastRef.current?.scrollToMatch(hit),
					getScrollElement: () => markdownFastRef.current?.getScrollElement() ?? null,
					hitScrollFractions: (hits) => markdownFastRef.current?.hitScrollFractions(hits) ?? [],
				};
			}
			if (previewTier === 'fast' && !markdownEditMode && !isImage && !isBinary) {
				return {
					findHits: (q) => textFastRef.current?.findInContent(q) ?? [],
					scrollToMatch: (hit) => textFastRef.current?.scrollToMatch(hit),
					getScrollElement: () => textFastRef.current?.getScrollElement() ?? null,
					hitScrollFractions: (hits) => textFastRef.current?.hitScrollFractions(hits) ?? [],
				};
			}
			if (previewTier === 'giant' && !markdownEditMode && !isImage && !isBinary) {
				return {
					findHits: (q) => giantRef.current?.findInContent(q) ?? [],
					scrollToMatch: (hit) => giantRef.current?.scrollToMatch(hit),
					getScrollElement: () => giantRef.current?.getScrollElement() ?? null,
					hitScrollFractions: (hits) => giantRef.current?.hitScrollFractions(hits) ?? [],
				};
			}
			return undefined;
		}, [previewTier, isMarkdown, markdownEditMode, isImage, isBinary, isDataViewer]);

		// The CSV and JSONL tables scroll themselves (see PREVIEW_SCROLLER_ATTR):
		// the content column stops scrolling and hands them its full height.
		const isTablePane =
			!isImage &&
			!isBinary &&
			!markdownEditMode &&
			(isCsv || isJsonl || (isJson && searchMode === 'jq'));

		// The editor and the Fast / Giant tiers scroll themselves at height 100%.
		// The content column hands them its full height and they carry the
		// floating-controls clearance inside their own scroller (see
		// FLOATING_CONTROLS_CLEARANCE_PX). Mirrors the render branch order below:
		// HTML render and Mermaid come before the tier branches and stay Rich.
		const previewOwnsScroller =
			!isImage &&
			!isDataViewer &&
			!isBinary &&
			!isTablePane &&
			((isEditableText && markdownEditMode) ||
				(!markdownEditMode &&
					!(isHtml && htmlRenderMode) &&
					!isMermaid &&
					(previewTier === 'fast' || previewTier === 'giant')));

		// Whether the active preview shows line numbers; gates the regex / line
		// search chip (left of the Cmd+F input). True for the code editor and the
		// code/text preview tiers; false for rendered markdown, CSV, JSON-jq, HTML
		// render, and images.
		const viewHasLineNumbers = useMemo(() => {
			if (isImage || isBinary || isDataViewer) return false;
			if (isEditableText && markdownEditMode) return true; // CM6 editor
			if (markdownEditMode) return false;
			if (isMarkdown || isCsv || isJsonl) return false;
			if (isMermaid) return false; // rendered diagram has no source gutter
			if (isJson && searchMode === 'jq') return false;
			if (isHtml && htmlRenderMode) return false;
			// Rich-tier readable text uses a wrapped prose block with no gutter; the
			// Fast and Giant tiers render a numbered gutter, so exclude readable text
			// only when it falls outside those tiers.
			if (isReadableText && previewTier !== 'fast' && previewTier !== 'giant') return false;
			return true;
		}, [
			isImage,
			isBinary,
			isDataViewer,
			isEditableText,
			markdownEditMode,
			isMarkdown,
			isMermaid,
			isCsv,
			isJsonl,
			isJson,
			searchMode,
			isHtml,
			htmlRenderMode,
			isReadableText,
			previewTier,
		]);

		const [codeContentVersion, setCodeContentVersion] = useState(0);
		const hasActiveSearchRef = useRef(false);
		const handleCodeContentRendered = useCallback(() => {
			if (hasActiveSearchRef.current) {
				setCodeContentVersion((v) => v + 1);
			}
		}, []);

		// Search state and effects (code highlighting, markdown CSS Highlight API, edit textarea)
		const {
			searchQuery,
			setSearchQuery,
			searchOpen,
			setSearchOpen,
			currentMatchIndex,
			totalMatches,
			goToNextMatch,
			goToPrevMatch,
			searchInputRef,
			setMatchCount,
			searchKind,
			cycleSearchKind,
			regexError,
			canReplace,
			replaceCurrent,
			replaceAll,
			goToMatch,
			matchesRevision,
			markerScrollRef,
			measureMatchPositions,
		} = useFilePreviewSearch({
			codeContainerRef,
			markdownContainerRef,
			contentRef,
			editorRef,
			editorMountCount,
			isMarkdown,
			isReadableText,
			isImage,
			isCsv,
			isJsonl,
			isJson,
			isEditableText,
			markdownEditMode,
			editContent,
			fileContent: file?.content,
			searchMode,
			supportsLineSearch: viewHasLineNumbers,
			displayedContentLength: displayContent.length,
			initialSearchQuery,
			onSearchQueryChange,
			searchAdapter,
			codeContentVersion,
		});

		// Bionify reading mode follows the global setting; disabled while search highlights are active.
		const bionifyReadingMode = useSettingsStore((s) => s.bionifyReadingMode);
		const bionifyIntensity = useSettingsStore((s) => s.bionifyIntensity);
		const bionifyAlgorithm = useSettingsStore((s) => s.bionifyAlgorithm);
		const spellCheckEnabled = useSettingsStore((s) => s.spellCheck);
		const fileEditWordWrap = useSettingsStore((s) => s.fileEditWordWrap);
		const setFileEditWordWrap = useSettingsStore((s) => s.setFileEditWordWrap);
		const fileEditShowLineNumbers = useSettingsStore((s) => s.fileEditShowLineNumbers);
		const fileEditVimMode = useSettingsStore((s) => s.fileEditVimMode);
		// Code completes as you type; prose (markdown, plain text) only on
		// Ctrl+Space, so a word followed by Enter stays a line break. Giant-tier
		// sizes skip completion entirely.
		const editorCompletion =
			(file?.content.length ?? 0) > CODE_COMPLETION_MAX_CHARS
				? ('off' as const)
				: isCodeFile(language)
					? ('typing' as const)
					: ('request' as const);
		const filePreviewToolbarVisibility = useSettingsStore((s) => s.filePreviewToolbarVisibility);
		// Reading and editing are separate typographic jobs, so they are separate
		// settings: a proportional face is easier to read a document in, while an
		// editor wants the line-number gutter to stay aligned. Empty means "inherit
		// the interface font", which is what resolveSurfaceFont resolves.
		const previewTypography = useSurfaceTypography('filePreview');
		const editorTypography = useSurfaceTypography('fileEditor');
		const previewFontFamily = previewTypography.fontFamily;
		const editorFontFamily = editorTypography.fontFamily;
		const hasActiveSearch = searchQuery.trim().length > 0;
		hasActiveSearchRef.current = hasActiveSearch;
		const effectiveBionifyReadingMode = bionifyReadingMode && !hasActiveSearch;

		// Close jq help on outside click or Escape
		useEventListener(
			'mousedown',
			(e) => {
				if (jqHelpRef.current && !jqHelpRef.current.contains(e.target as Node)) {
					setShowJqHelp(false);
				}
			},
			{ target: document, enabled: showJqHelp }
		);
		useEventListener(
			'keydown',
			(e) => {
				if ((e as KeyboardEvent).key === 'Escape') {
					setShowJqHelp(false);
					e.stopPropagation();
				}
			},
			{ target: document, enabled: showJqHelp, capture: true }
		);

		// Reset search mode when file changes
		useEffect(() => {
			setSearchMode('text');
			setShowJqHelp(false);
			setJqError(null);
		}, [file?.path]);

		// Track if content is truncated for display
		const isContentTruncated = file?.content && displayContent.length < file.content.length;

		// Calculate task counts for markdown files
		const taskCounts = useMemo(() => {
			if (!isMarkdown || !file?.content) return null;
			const counts = countMarkdownTasks(file.content);
			// Only return if there are any tasks
			if (counts.open === 0 && counts.closed === 0) return null;
			return counts;
		}, [isMarkdown, file?.content]);

		// Extract table of contents entries for markdown files
		const tocEntries = useMemo(
			() => (visibleMarkdown ? extractHeadings(visibleMarkdown) : []),
			[visibleMarkdown]
		);

		// Dynamic ToC overlay width - shared with Director's Notes so an equally
		// long heading yields an equally wide panel on both surfaces.
		const tocWidth = useMemo(() => computeTocWidth(tocEntries), [tocEntries]);

		const scrollMarkdownToBoundary = useCallback((direction: 'top' | 'bottom') => {
			// Use contentRef which is the actual scrollable container
			const container = contentRef.current;
			if (!container) return;
			const top = direction === 'top' ? 0 : container.scrollHeight;
			container.scrollTo({ top, behavior: 'smooth' });
		}, []);

		// The Fast tier virtualizes its blocks, so a slug lookup in the DOM misses
		// every heading that isn't currently mounted; it scrolls by block index
		// instead. The ref is null under the Rich and Giant tiers, which render
		// every heading, so this reports "not handled" and the DOM path runs.
		const headingScrollOverride = useCallback(
			(slug: string) => markdownFastRef.current?.scrollToHeading(slug) ?? false,
			[]
		);

		// Index of the heading the reader is currently under, so the open Table of
		// Contents can follow the document instead of sitting on a stale row.
		// `-1` means the view is above the first heading (the "Top" sash).
		const [activeTocIndex, setActiveTocIndex] = useState(-1);
		const readActiveHeadingSlug = useCallback(
			() => markdownFastRef.current?.getActiveHeadingSlug(),
			[]
		);
		// Reassigned every render so the scroll listener (attached once) always
		// measures against the current entries and tier.
		const syncActiveTocRef = useRef<() => void>(() => {});
		syncActiveTocRef.current = () => {
			// Nothing is watching the readout while the overlay is closed, so don't
			// pay for the measurement (or the re-render) on every scroll frame.
			if (!showTocOverlay || tocEntries.length === 0) return;
			const slug = findActiveHeadingSlug(
				contentRef.current,
				markdownContainerRef.current,
				readActiveHeadingSlug
			);
			const next = slug ? tocEntries.findIndex((entry) => entry.slug === slug) : -1;
			// Bail out when the section hasn't changed: a scroll fires ~60x a
			// second and this component is expensive to re-render.
			setActiveTocIndex((prev) => (prev === next ? prev : next));
		};

		// Opening the overlay is not a scroll, so seed the readout once on open.
		useEffect(() => {
			if (!showTocOverlay) return;
			syncActiveTocRef.current();
		}, [showTocOverlay, tocEntries]);

		/** Jump the preview to a heading. Shared by the ToC and the `#` palette. */
		const jumpToHeading = useCallback(
			(entry: TocEntry, behavior: ScrollBehavior) => {
				scrollToHeadingSlug(
					entry.slug,
					markdownContainerRef.current,
					behavior,
					headingScrollOverride
				);
			},
			[headingScrollOverride]
		);

		// Land on the heading a link named (`[[Note#Heading]]`). The editor and the
		// Giant tier show source, not rendered headings, so they go by line.
		const showsSource = markdownEditMode || previewTier === 'giant';
		const pendingHeadingLine = useMemo(() => {
			if (!pendingScrollToHeading || !showsSource) return null;
			const source = markdownEditMode ? editContent : (file?.content ?? '');
			return findHeadingLine(source, pendingScrollToHeading);
		}, [pendingScrollToHeading, showsSource, markdownEditMode, editContent, file?.content]);
		const scrollToPendingHeading = (slug: string): boolean => {
			if (!showsSource) {
				return scrollToHeadingSlug(
					slug,
					markdownContainerRef.current,
					'auto',
					headingScrollOverride
				);
			}
			const view = markdownEditMode ? editorRef.current : giantRef.current;
			if (!view || pendingHeadingLine === null) return false;
			view.scrollToLine(pendingHeadingLine);
			return true;
		};
		usePendingHeadingScroll({
			heading: pendingScrollToHeading,
			path: file?.path,
			isMarkdown,
			scrollToHeading: scrollToPendingHeading,
			paneRef: containerRef,
			documentRef: markdownContainerRef,
			onConsumed: onPendingScrollToHeadingConsumed,
		});

		// The Cmd+K command palette is a modal, so it cannot reach into this
		// component's state directly - it asks over an app-level event instead.
		// The guards mirror the `#` key's: a request that arrives for a file with
		// no headings, or one being edited, is dropped rather than opening an
		// empty palette over a textarea.
		useEventListener(HEADING_PALETTE_EVENT, () => {
			if (!isMarkdown || markdownEditMode || tocEntries.length === 0) return;
			setShowTocOverlay(false);
			setShowHeadingPalette(true);
		});

		// Memoize file tree indices to avoid O(n) traversal on every render
		const fileTreeIndices = useMemo(() => {
			if (fileTree && fileTree.length > 0) {
				return buildFileTreeIndices(fileTree);
			}
			return null;
		}, [fileTree]);
		const fileTreeIndicesRef = useRef(fileTreeIndices);
		fileTreeIndicesRef.current = fileTreeIndices;

		// Resolve homeDir for tilde path expansion
		const [homeDir, setHomeDir] = useState<string | undefined>(getHomeDir);
		useEffect(() => {
			if (!homeDir) {
				getHomeDirAsync()?.then(setHomeDir);
			}
		}, [homeDir]);

		const noteEmbeds = isVaultNote && dataviewSurface !== null;

		// Memoize remarkPlugins to prevent infinite render loops
		// Creating new arrays/objects on each render causes ReactMarkdown to re-render children
		const remarkPlugins = useMemo(
			() => [
				...REMARK_GFM_PLUGINS,
				// GitHub `[!NOTE]`-style callouts. Runs right after GFM, matching the
				// chat stack, so the marker is still the head of a single text node.
				remarkAlert,
				// Before the plugins that rewrite text nodes, so an embed is still as written.
				...(noteEmbeds ? [remarkNoteEmbed] : []),
				remarkFrontmatter,
				remarkFrontmatterTable,
				remarkHighlight,
				// An Auto Run document is often read and edited here rather than in the
				// panel, so the markers have to be visible on this surface too.
				remarkMaestroMarkers,
				...(fileTree && fileTree.length > 0 && cwd !== undefined
					? [[remarkFileLinks, { indices: fileTreeIndices || undefined, cwd, homeDir }] as any]
					: homeDir
						? [[remarkFileLinks, { cwd: cwd || '', homeDir }] as any]
						: []),
			],
			[noteEmbeds, fileTree, fileTreeIndices, cwd, homeDir]
		);

		// Memoize rehypePlugins array to prevent unnecessary re-renders.
		// rehypeSourceLine runs first so it reads the original source positions
		// before rehypeRaw re-parses raw HTML (which discards position info).
		// `endLine` lets "Comment on line" name a paragraph's whole span.
		const rehypePlugins = useMemo<PluggableList>(
			() => [[rehypeSourceLine, { endLine: true }], rehypeRaw, rehypeSlug],
			[]
		);

		// Shared handler for external links clicked inside rendered markdown, used
		// by both the ReactMarkdown and fast-preview render paths. In the desktop
		// app a file:// link opens on the host via the shell bridge. In the
		// web-desktop build that bridge targets the HOST machine, not the browser
		// user's device, so opening a local path there is meaningless - surface a
		// toast instead. http/mailto links open the same way in both builds.
		const handleExternalLinkClick = useCallback(
			(href: string, opts?: { ctrlKey?: boolean }) => {
				if (/^file:\/\//.test(href) && isWebDesktop()) {
					notifyToast({
						color: 'theme',
						title: 'Open file',
						message: 'Available in the desktop app',
					});
					return;
				}
				// A file:// target Maestro can render stays inside the app (preview
				// tab or player); only OS-owned types go to the default app.
				if (openFileUrl(href, (path) => onFileClick?.(path))) return;
				if (isWebUrl(href) || /^mailto:/.test(href)) {
					openUrl(href, opts);
				}
			},
			[onFileClick]
		);

		// Ticking a task checkbox in the rendered preview writes the file straight
		// to disk, so back-to-back clicks need two guards. `pendingTaskContentRef`
		// holds the document the previous click produced, because `file.content` is
		// still the pre-write copy until the tab re-reads it - toggling twice from
		// the stale copy would undo the first flip. `taskWriteChainRef` serializes
		// the writes so the last click, not the fastest write, wins on disk.
		const pendingTaskContentRef = useRef<string | null>(null);
		const taskWriteChainRef = useRef<Promise<unknown>>(Promise.resolve());

		useEffect(() => {
			pendingTaskContentRef.current = null;
		}, [file?.content]);

		const handleToggleTask = useCallback(
			async (line: number): Promise<boolean> => {
				if (!file || !onSave) return false;
				if (hasChanges) {
					// The preview renders the file on disk, not the unsaved buffer, so a
					// write here would silently drop the user's in-editor edits.
					notifyToast({
						color: 'yellow',
						title: 'Unsaved Changes',
						message: 'Save or discard your edits before ticking tasks.',
					});
					return false;
				}

				const base = pendingTaskContentRef.current ?? file.content;
				const result = toggleTaskCheckboxAtLine(base, line);
				// No task marker on that line: the render is out of step with the
				// source. Leave the file alone rather than rewriting the wrong line.
				if (!result) return false;
				pendingTaskContentRef.current = result.content;

				const revert = () => {
					// Only roll back if no later click has already moved past us.
					if (pendingTaskContentRef.current === result.content) {
						pendingTaskContentRef.current = base;
					}
				};

				const write = taskWriteChainRef.current.then(() => onSave(file.path, result.content));
				taskWriteChainRef.current = write.catch(() => {});

				try {
					if ((await write) === false) {
						// User cancelled the save-location dialog.
						revert();
						return false;
					}
					// Keep the file-change poller from flagging our own write.
					await adoptOwnWriteMtime(file.path);
					return true;
				} catch (err) {
					revert();
					logger.error('Failed to toggle task checkbox:', undefined, err);
					notifyToast({
						color: 'red',
						title: 'Save Failed',
						message: err instanceof Error ? err.message : 'Could not update the task.',
					});
					return false;
				}
			},
			[file, onSave, hasChanges, adoptOwnWriteMtime]
		);

		// Pinned to one identity before it reaches the component map below. The
		// handler closes over `file`, so it is reborn every time the content
		// changes - and rebuilding that map remounts the whole rendered document,
		// which throws away the reader's scroll position mid-click.
		const stableToggleTask = useStableCallback(handleToggleTask);

		// Dataview (D7): the note, its agent, and this preview's own link and task
		// paths, read by `dataview` blocks and `= expr` spans through context. Null
		// while the Encore Feature is off, for an untitled buffer, or without an
		// agent, so nothing of Dataview mounts and fences stay plain code.
		const dataviewFilePath = file?.path;
		const dataviewContentHash = useDataviewContentHash(
			isMarkdown ? (file?.content ?? '') : '',
			dataviewEnabled
		);
		const dataviewScope = useMemo<DataviewDocumentScope | null>(() => {
			if (!dataviewEnabled || !sessionId || !dataviewFilePath) return null;
			return {
				filePath: dataviewFilePath,
				agentId: sessionId,
				sshRemoteId: sshRemoteId ?? null,
				openLink: (absolutePath, options) => onFileClick?.(absolutePath, options),
				toggleOwnTask: onSave ? stableToggleTask : undefined,
				contentHash: dataviewContentHash,
				showRemoteImages,
			};
		}, [
			dataviewEnabled,
			sessionId,
			dataviewFilePath,
			sshRemoteId,
			onFileClick,
			onSave,
			stableToggleTask,
			dataviewContentHash,
			showRemoteImages,
		]);
		// Starts every Dataview block of the note, and times them for the header.
		const dataviewRender = useDataviewNoteRender(
			isMarkdown ? dataviewScope : null,
			file?.content ?? ''
		);

		// Memoize ReactMarkdown components to prevent infinite render loops
		// The img component was causing loops because MarkdownImage useEffect sets state,
		// which triggers parent re-render, creating new components object, remounting MarkdownImage
		const markdownComponents = useMemo(() => {
			const baseRenderers = {
				mermaid: ({ code, theme: t }: { code: string; theme: Theme }) => (
					<Suspense fallback={null}>
						<MermaidRenderer chart={code} theme={t} />
					</Suspense>
				),
			};
			const components = createMarkdownComponents({
				theme,
				customLanguageRenderers:
					dataviewEnabled && dataviewSurface
						? dataviewSurface.withDataviewLanguageRenderers(baseRenderers, true)
						: baseRenderers,
				renderInlineCode:
					dataviewEnabled && dataviewSurface
						? dataviewSurface.dataviewInlineCodeRenderer(theme, true)
						: undefined,
				onFileClick: (filePath, options) => onFileClick?.(filePath, options),
				onExternalLinkClick: handleExternalLinkClick,
				containerRef: markdownContainerRef,
				enableBionifyReadingMode: effectiveBionifyReadingMode,
				bionifyIntensity,
				bionifyAlgorithm,
				// Clickable task checkboxes, paired with `rehypeSourceLine` above.
				// A preview with nowhere to save to stays read-only.
				onTaskToggle: onSave ? stableToggleTask : undefined,
			});
			return {
				...components,
				img: ({ src, alt, ...props }: any) => {
					// `![[name|300]]` embeds carry their width from remarkFileLinks.
					const embedWidth = Number(props['data-maestro-width']) || undefined;
					// Read through a ref: a file-tree refresh must not rebuild this map,
					// which would remount the document and lose the reader's scroll.
					const fileTreeIndices = fileTreeIndicesRef.current;
					const embedProjectRoot = file
						? deriveProjectRoot(file.path, cwd, fileTreeIndices)
						: undefined;
					return (
						<MarkdownImage
							src={src}
							alt={alt}
							markdownFilePath={file?.path || ''}
							theme={theme}
							showRemoteImages={showRemoteImages}
							projectRoot={embedProjectRoot}
							homeDir={homeDir}
							fileTreeIndices={fileTreeIndices}
							width={embedWidth}
							onOpenFile={onFileClick}
							sshRemoteId={sshRemoteId}
						/>
					);
				},
				// Strip event handler attributes (e.g. onToggle) that rehype-raw may
				// pass through as strings from AI-generated HTML, which React rejects.
				// Fixes MAESTRO-8Q
				details: ({ node: _node, onToggle: _onToggle, ...props }: any) => <details {...props} />,
			};
			// `file.path` only: depending on the whole object would rebuild this map
			// (and remount the rendered document) on every content change.
		}, [
			onFileClick,
			handleExternalLinkClick,
			theme,
			cwd,
			file?.path,
			showRemoteImages,
			sshRemoteId,
			homeDir,
			onSave,
			stableToggleTask,
			effectiveBionifyReadingMode,
			bionifyIntensity,
			bionifyAlgorithm,
			dataviewEnabled,
			dataviewSurface,
		]);

		// Extract directory path without filename
		const directoryPath = file ? file.path.substring(0, file.path.lastIndexOf('/')) : '';

		const showPath = showStatsBar && !!directoryPath;
		const headerIconClass = 'w-4 h-4';
		const headerBtnClass =
			'inline-flex min-w-9 min-h-9 items-center justify-center p-2 rounded hover:bg-white/10 transition-colors outline-none focus-visible:ring-1 focus-visible:ring-white/30';

		// The chat bubble is offered wherever there is text to talk about, whether or
		// not A Cappella is on: typing needs no voice stack at all, and hiding the
		// whole panel behind an Encore Feature would take text chat away from every
		// install that has not turned voice on - which is all of them by default.
		const canChatAboutThisFile = !!file && isEditableText;

		// Reuse the preview's shortcut and focus handling, but keep the embedded
		// chat open while the user selects or scrolls through the document.
		const documentChat = useTocOverlay({
			shortcuts,
			containerRef,
			shortcutId: 'toggleDocumentChat',
			dismissOnClickOutside: false,
			enabled: canChatAboutThisFile,
			onShortcutUsed,
		});

		// The Cmd+K palette is a modal and cannot reach this component's state, so it
		// asks over an app-level event - the same arrangement the heading palette
		// uses. The guard mirrors the hotkey's: a request for a file with nothing to
		// read is dropped rather than opening a chat about an image.
		const openRequestedDocumentChat = useCallback(() => {
			if (!canChatAboutThisFile || !file) return;
			const agentSessionId = sessionId ?? useSessionStore.getState().activeSessionId;
			const request = consumeDocumentChatPanelRequest(file.path, agentSessionId);
			if (!request) return;
			documentChat.setOpen(true);
			if (request.voice) void startDocumentVoice({ path: file.path, sessionId: agentSessionId });
		}, [canChatAboutThisFile, file?.path, sessionId, documentChat.setOpen]);

		useEventListener(DOCUMENT_CHAT_PANEL_EVENT, (event) => {
			if (!canChatAboutThisFile) return;
			if ((event as CustomEvent).detail) openRequestedDocumentChat();
			else documentChat.setOpen(true);
		});

		// Delete the previewed file. Shared with the command palette's
		// "File: Delete" entry, so both raise the same confirmation.
		const handleDeleteFile = useCallback(() => {
			if (!file?.path) return;
			requestFileDeletion({ path: file.path, sshRemoteId });
		}, [file?.path, sshRemoteId]);

		// Click on the collapsed header: show the path + stats again, pinned to
		// the current scroll position. The next real scroll collapses them.
		const handleRevealDetails = useCallback(() => {
			const scrollEl = contentRef.current ? resolvePreviewScroller(contentRef.current) : null;
			detailsRevealedAtRef.current = scrollEl?.scrollTop ?? 0;
			setShowStatsBar(true);
		}, []);

		// Fetch file stats when file changes
		useEffect(() => {
			if (file?.path) {
				window.maestro.fs
					.stat(file.path, sshRemoteId)
					.then((stats) =>
						// stat returns null for a missing path - clear stats like the catch.
						setFileStats(
							stats
								? {
										size: stats.size,
										createdAt: stats.createdAt,
										modifiedAt: stats.modifiedAt,
									}
								: null
						)
					)
					.catch((err) => {
						logger.error('Failed to get file stats:', undefined, err);
						setFileStats(null);
					});
			}
		}, [file?.path, sshRemoteId]);

		// Count tokens when file content changes (skip for images, binary files, and large files)
		// Large files would freeze the UI during token encoding
		useEffect(() => {
			// Parquet and SQLite are excluded alongside images and binaries: the tab holds a
			// handoff marker rather than the file, so tokenizing it would report
			// "15 tokens" for a two-gigabyte table.
			if (!file?.content || isImage || isBinary || isDataViewer || isLargeFile) {
				setTokenCount(null);
				return;
			}

			let isActive = true;
			countTokens(file.content)
				.then((count) => {
					if (isActive) setTokenCount(count);
				})
				.catch((err) => {
					logger.error('Failed to count tokens:', undefined, err);
					if (isActive) setTokenCount(null);
				});
			return () => {
				isActive = false;
			};
		}, [file?.content, isImage, isBinary, isDataViewer, isLargeFile]);

		// Sync internal edit content when file changes (only when NOT using external content)
		// When externalEditContent is provided (file tab mode), the parent manages the state
		useEffect(() => {
			if (file?.content && externalEditContent === undefined) {
				setInternalEditContent(file.content);
			}
		}, [file?.content, file?.path, externalEditContent]);

		// Focus appropriate element and sync scroll position when mode changes
		// Which active preview reports real source lines (vs. percent-only views
		// like CSV/JSON/HTML/rendered-markdown). Mirrors the render branch order
		// below so it agrees with what's actually on screen.
		const previewSyncSource = (): 'giant' | 'text-fast' | 'text-dom' | 'markdown-dom' | null => {
			if (isHtml && htmlRenderMode) return null;
			if (isMermaid) return null;
			if (isCsv) return null;
			if (isDataViewer) return null;
			if (isJsonl || (isJson && searchMode === 'jq')) return null;
			if (previewTier === 'giant') return 'giant';
			// Fast-tier markdown scrolls inside its own virtuoso container, which
			// the data-source-line walk can't target - leave it on percent.
			if (isMarkdown && previewTier === 'fast') return null;
			// Rich markdown renders into markdownContainerRef inside contentRef;
			// rehypeSourceLine tags each block so we can map render ⇄ source line.
			if (isMarkdown) return 'markdown-dom';
			if (previewTier === 'fast' && !isImage && !isBinary) return 'text-fast';
			if (isReadableText) return 'text-dom';
			return null;
		};

		// 1-based source line at the top of the active preview, or null when the
		// active view can't report one.
		const readPreviewTopLine = (): number | null => {
			switch (previewSyncSource()) {
				case 'giant':
					return giantRef.current?.getTopLine() ?? null;
				case 'text-fast':
					return textFastRef.current?.getTopLine() ?? null;
				case 'text-dom': {
					const scroller = contentRef.current;
					const containerEl = markdownContainerRef.current;
					if (!scroller || !containerEl) return null;
					return domGetTopLine(scroller, containerEl, displayContent);
				}
				case 'markdown-dom': {
					const scroller = contentRef.current;
					const containerEl = markdownContainerRef.current;
					if (!scroller || !containerEl) return null;
					return domGetTopLineByAttr(scroller, containerEl);
				}
				default:
					return null;
			}
		};

		// Scroll the active preview so `line` sits at the top. Returns false when
		// the active view has no line mapping (caller falls back to percent).
		const scrollPreviewToLine = (line: number): boolean => {
			switch (previewSyncSource()) {
				case 'giant':
					giantRef.current?.scrollToLine(line);
					return true;
				case 'text-fast':
					textFastRef.current?.scrollToLine(line);
					return true;
				case 'text-dom': {
					const scroller = contentRef.current;
					const containerEl = markdownContainerRef.current;
					if (!scroller || !containerEl) return false;
					domScrollToLine(scroller, containerEl, displayContent, line);
					return true;
				}
				case 'markdown-dom': {
					const scroller = contentRef.current;
					const containerEl = markdownContainerRef.current;
					if (!scroller || !containerEl) return false;
					return domScrollToLineByAttr(scroller, containerEl, line);
				}
				default:
					return false;
			}
		};

		// Right-click in a read view: offer "Comment on line" on the line (or the
		// rendered block, or the selected lines) under the pointer. Views with no
		// line mapping (fast / giant tiers, tables, HTML, diagrams) keep the
		// native menu, and so do images, which have their own.
		const handlePreviewContextMenu = (e: React.MouseEvent) => {
			if (!review.enabled || markdownEditMode) return;
			const target = e.target as Node;
			if (target instanceof HTMLImageElement) return;
			let where: { source: PreviewLineSource; container: HTMLElement } | null = null;
			if (codeContainerRef.current?.contains(target)) {
				where = { source: 'tagged', container: codeContainerRef.current };
			} else if (markdownContainerRef.current) {
				const sync = previewSyncSource();
				if (sync === 'markdown-dom') {
					where = { source: 'tagged', container: markdownContainerRef.current };
				} else if (sync === 'text-dom') {
					where = { source: 'text', container: markdownContainerRef.current };
				} else if (sync === 'text-fast') {
					const pageEl = (
						target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement
					)?.closest<HTMLElement>('[data-source-line]');
					if (pageEl) {
						const pageStartLine = Number(pageEl.getAttribute('data-source-line'));
						const pageEndLine = Number(pageEl.getAttribute('data-source-line-end'));
						if (Number.isInteger(pageStartLine) && pageStartLine >= 1) {
							const pageContent = pageEl.querySelector<HTMLElement>('.text-fast-content');
							const relativeSpan =
								pageContent && pageContent.contains(target)
									? previewLinesAtPoint('text', pageContent, target, e.clientX, e.clientY)
									: null;
							if (relativeSpan) {
								const startLine = pageStartLine + relativeSpan.startLine - 1;
								const endLine = pageStartLine + relativeSpan.endLine - 1;
								e.preventDefault();
								setLineCtxMenu({
									lineNumber: startLine,
									endLine:
										Number.isInteger(pageEndLine) && pageEndLine >= startLine
											? Math.min(endLine, pageEndLine)
											: endLine,
									x: e.clientX,
									y: e.clientY,
								});
								return;
							}
							const rect = pageEl.getBoundingClientRect();
							const parsedLinesPerPage = Number(pageEl.getAttribute('data-lines-per-page'));
							const linesPerPage =
								Number.isInteger(parsedLinesPerPage) && parsedLinesPerPage > 0
									? parsedLinesPerPage
									: DEFAULT_LINES_PER_PAGE;
							const lineNumber = resolveTextFastGutterLine(
								pageStartLine,
								pageEndLine,
								e.clientY - rect.top,
								rect.height,
								linesPerPage
							);
							e.preventDefault();
							setLineCtxMenu({
								lineNumber,
								endLine: lineNumber,
								x: e.clientX,
								y: e.clientY,
							});
							return;
						}
					}
				}
			}
			if (!where) return;
			const span = previewLinesAtPoint(where.source, where.container, target, e.clientX, e.clientY);
			if (!span) return;
			e.preventDefault();
			setLineCtxMenu({
				lineNumber: span.startLine,
				endLine: span.endLine,
				x: e.clientX,
				y: e.clientY,
			});
		};

		// Capture-phase scroll listener keeps the top-line refs fresh. Stored in a
		// ref so the listener (attached once) always runs against current state.
		const captureTopLineRef = useRef<() => void>(() => {});
		captureTopLineRef.current = () => {
			if (markdownEditMode) {
				const line = editorRef.current?.getTopLine();
				if (line) editorTopLineRef.current = line;
			} else {
				const line = readPreviewTopLine();
				if (line != null) previewTopLineRef.current = line;
			}
		};

		useEffect(() => {
			const root = contentRef.current;
			if (!root) return;
			let raf: number | null = null;
			const onScroll = () => {
				if (raf != null) return;
				raf = requestAnimationFrame(() => {
					raf = null;
					captureTopLineRef.current();
					syncActiveTocRef.current();
				});
			};
			// Capture phase so scrolls from the nested tier scrollers (CodeMirror,
			// the virtualized fast tiers) and the editor all reach this one listener.
			root.addEventListener('scroll', onScroll, true);
			return () => {
				if (raf != null) cancelAnimationFrame(raf);
				root.removeEventListener('scroll', onScroll, true);
			};
		}, [file?.path]);

		const prevMarkdownEditModeRef = useRef(markdownEditMode);
		const pendingEditEntrySyncRef = useRef(false);
		useEffect(() => {
			const wasEditMode = prevMarkdownEditModeRef.current;
			prevMarkdownEditModeRef.current = markdownEditMode;

			if (markdownEditMode && !wasEditMode) {
				pendingEditEntrySyncRef.current = true;
			} else if (!markdownEditMode && wasEditMode) {
				pendingEditEntrySyncRef.current = false;
				if (containerRef.current) {
					// Exiting edit mode - the editor has already unmounted, so use the
					// scroll-tracked top line to re-anchor the preview.
					const line = editorTopLineRef.current;
					requestAnimationFrame(() => {
						scrollPreviewToLine(line);
					});
					containerRef.current.focus();
				}
				return;
			}

			if (markdownEditMode && pendingEditEntrySyncRef.current && editorRef.current) {
				pendingEditEntrySyncRef.current = false;
				// Entering edit mode - focus the editor and land it on the line that
				// was at the top of the preview (so the view doesn't jump).
				const canSyncLine = previewSyncSource() !== null;
				const line = previewTopLineRef.current;
				editorTopLineRef.current = line;
				// Sync scroll one frame in (after the editor lays out).
				requestAnimationFrame(() => {
					if (canSyncLine) {
						editorRef.current?.scrollToLine(line, { select: false });
					} else if (contentRef.current) {
						// Percent fallback for views without a 1:1 line map.
						const { scrollTop, scrollHeight, clientHeight } = contentRef.current;
						const maxScroll = scrollHeight - clientHeight;
						editorRef.current?.setScrollPercent(maxScroll > 0 ? scrollTop / maxScroll : 0);
					}
				});
				// Focus must wait until AFTER the freshly-mounted editor has
				// painted: a rAF callback runs BEFORE the next paint, and calling
				// focus() on a not-yet-painted contenteditable silently no-ops -
				// focus falls to <body>, which is what broke the Cmd+E toggle
				// (the user had to click into the editor before Cmd+E worked
				// again). setTimeout(0) runs as a macrotask after paint, where
				// focus reliably sticks.
				// A review comment box opened with the switch keeps the focus.
				setTimeout(() => {
					if (!review.isEditingRef.current) editorRef.current?.focus();
				}, 0);
			}
		}, [markdownEditMode, editorMountCount]);

		// Save handler
		const handleSave = useCallback(async () => {
			if (!file || !onSave || !hasChanges || isSaving) return;

			setIsSaving(true);
			try {
				const result = await onSave(file.path, editContent);
				if (result === false) return; // User cancelled save dialog
				// Keep the file-change poller from flagging our own write.
				await adoptOwnWriteMtime(file.path);
				notifyCenterFlash({ message: 'File Saved', color: 'theme' });
			} catch (err) {
				logger.error('Failed to save file:', undefined, err);
				notifyToast({
					type: 'error',
					title: 'Save Failed',
					message: ipcErrorMessage(err, 'Could not save file.'),
				});
			} finally {
				setIsSaving(false);
			}
		}, [file, onSave, hasChanges, isSaving, editContent, adoptOwnWriteMtime]);

		// Open the previewed image in the annotator. The annotator hands back a
		// composited data URL via onSave; we stash it and let the user pick a save
		// destination (overwrite vs new file) before writing to disk.
		const handleEditImage = useCallback(() => {
			if (!file || !isImage) return;
			openAnnotator(file.content, (newDataUrl) => setImageSaveData(newDataUrl));
		}, [file, isImage, openAnnotator]);

		// Format the annotator exports, derived from its data URL mime
		// (e.g. "data:image/png;base64,..." -> "png"). The annotator only ever
		// produces PNG, but we read it from the payload to stay honest.
		const editedImageExtension = useMemo(() => {
			if (!imageSaveData) return 'png';
			const match = /^data:image\/([a-z0-9.+-]+)/i.exec(imageSaveData);
			const sub = match?.[1]?.toLowerCase();
			if (!sub) return 'png';
			if (sub === 'svg+xml') return 'svg';
			if (sub === 'jpeg') return 'jpg';
			return sub;
		}, [imageSaveData]);

		// Original file's normalized extension. Overwrite-in-place is only valid
		// when it matches the editor's output format; otherwise we'd be writing
		// (PNG) bytes under a misleading extension.
		const originalImageExtension = useMemo(() => {
			if (!file) return '';
			const ext = (getBasename(file.name).split('.').pop() ?? '').toLowerCase();
			return ext === 'jpeg' ? 'jpg' : ext;
		}, [file]);

		const canOverwriteImage = originalImageExtension === editedImageExtension;

		// Sibling name used when the original format can't be reproduced
		// (e.g. photo.jpg -> photo.png).
		const imageFallbackName = useMemo(() => {
			if (!file) return '';
			const name = getBasename(file.name);
			const dot = name.lastIndexOf('.');
			const base = dot > 0 ? name.slice(0, dot) : name;
			return `${base}.${editedImageExtension}`;
		}, [file, editedImageExtension]);

		// Build a path for a file sitting next to the previewed one, preserving
		// the original path's separator style (Windows vs POSIX).
		const siblingImagePath = useCallback(
			(name: string): string => {
				const basePath = file?.path ?? '';
				const parent = getParentDir(basePath);
				const sep = basePath.includes('\\') && !basePath.includes('/') ? '\\' : '/';
				return `${parent}${sep}${name}`;
			},
			[file?.path]
		);

		const writeEditedImage = useCallback(
			async (targetPath: string, reloadAfter: boolean, flashMessage = 'Image Saved') => {
				if (!imageSaveData) return;
				setImageSaveBusy(true);
				try {
					await window.maestro.fs.writeImageFile(targetPath, imageSaveData, sshRemoteId);
					// Keep our own write from tripping the file-change poller. Only an
					// overwrite matters: saving to a new file leaves this tab's file alone.
					if (reloadAfter) await adoptOwnWriteMtime(targetPath);
					setImageSaveData(null);
					notifyCenterFlash({ message: flashMessage, color: 'theme' });
					// Overwrite changes the file we're viewing - refresh so the preview
					// reflects the edited pixels. A new file leaves the original intact.
					if (reloadAfter) onReloadFile?.();
				} catch (err) {
					logger.error('Failed to save edited image:', undefined, err);
					notifyToast({
						type: 'error',
						title: 'Save Failed',
						message: err instanceof Error ? err.message : 'Could not save the edited image.',
					});
				} finally {
					setImageSaveBusy(false);
				}
			},
			[imageSaveData, sshRemoteId, onReloadFile, adoptOwnWriteMtime]
		);

		const handleOverwriteImage = useCallback(() => {
			if (!file) return;
			if (canOverwriteImage) {
				void writeEditedImage(file.path, true);
				return;
			}
			// Can't reproduce the original format - write a sibling file in the
			// editor's format instead and tell the user what landed where.
			void writeEditedImage(
				siblingImagePath(imageFallbackName),
				false,
				`Saved as ${imageFallbackName}`
			);
		}, [file, canOverwriteImage, imageFallbackName, siblingImagePath, writeEditedImage]);

		const handleSaveImageAs = useCallback(
			(newName: string) => {
				if (!file) return;
				const targetPath = siblingImagePath(newName);
				const isNewPath = getBasename(targetPath) !== getBasename(file.path);
				void writeEditedImage(targetPath, !isNewPath, `Saved as ${newName}`);
			},
			[file, siblingImagePath, writeEditedImage]
		);

		// Track scroll position to show/hide stats bar and report changes.
		// Collapsing the stats row + path grows the viewport. Hide only when both
		// overflow and scrollTop clear that chrome height with room to spare, so
		// the layout change can't clamp scrollTop back into the "show" band and
		// bounce the bar once (or forever on barely overflowing files).
		useEffect(() => {
			const contentEl = contentRef.current;
			if (!contentEl) return;

			// Stats subbar (~28px) + directory path row (~20px) + cushion.
			const STATS_CHROME_PX = 64;
			const AT_TOP_PX = 10;
			// How far the user must scroll from a click-reveal before the
			// details collapse again. Absorbs trailing momentum events.
			const REVEAL_SCROLL_SLOP_PX = 8;

			// Captured, because a table view scrolls its own element inside the
			// column and scroll events do not bubble. Only the preview's real
			// scroller counts: a code block or markdown table scrolling sideways
			// would otherwise report scrollTop 0 and save the wrong position.
			const handleScroll = (event: Event) => {
				const scrollEl = resolvePreviewScroller(contentEl);
				if (!scrollEl || event.target !== scrollEl) return;
				const { scrollTop, scrollHeight, clientHeight } = scrollEl;
				const overflow = scrollHeight - clientHeight;
				const revealedAt = detailsRevealedAtRef.current;
				if (revealedAt !== null && Math.abs(scrollTop - revealedAt) >= REVEAL_SCROLL_SLOP_PX) {
					detailsRevealedAtRef.current = null;
				}
				const pinnedByClick = detailsRevealedAtRef.current !== null;
				setShowStatsBar((prev) => {
					if (scrollTop <= AT_TOP_PX) return true;
					if (pinnedByClick) return prev;
					// Require scrollTop past chrome+at-top so after the header
					// collapses we remain below the show threshold even if the
					// browser preserves content position by reducing scrollTop.
					if (overflow > STATS_CHROME_PX && scrollTop > STATS_CHROME_PX + AT_TOP_PX) {
						return false;
					}
					return prev;
				});

				// Throttled scroll position save (200ms) - same timing as TerminalOutput
				if (onScrollPositionChange) {
					if (scrollSaveTimerRef.current) {
						clearTimeout(scrollSaveTimerRef.current);
					}
					scrollSaveTimerRef.current = setTimeout(() => {
						onScrollPositionChange(scrollEl.scrollTop);
						scrollSaveTimerRef.current = null;
					}, 200);
				}
			};

			contentEl.addEventListener('scroll', handleScroll, { passive: true, capture: true });
			return () => {
				contentEl.removeEventListener('scroll', handleScroll, { capture: true });
				// Clear any pending scroll save timer
				if (scrollSaveTimerRef.current) {
					clearTimeout(scrollSaveTimerRef.current);
					scrollSaveTimerRef.current = null;
				}
			};
		}, [onScrollPositionChange]);

		// Restore scroll position when initialScrollTop is provided (file tab switching)
		// Use a ref to track if we've already restored for this file to avoid re-scrolling on re-renders.
		// useLayoutEffect so leftover scrollTop from the previous file is cleared
		// before paint (the container is reused and was not previously reset).
		const hasRestoredScrollRef = useRef<string | null>(null);
		useLayoutEffect(() => {
			const contentEl = contentRef.current;
			if (!contentEl || !file?.path) return;

			// `>= 0`, not `> 0`: a file deliberately left at the very top persists
			// `scrollTop: 0`, and requiring a positive offset made that one position
			// unrestorable. It lands on the same branch as "no saved position" today,
			// so the behaviour is identical - but it stops being an accident.
			const wantsRestore =
				initialScrollTop !== undefined &&
				initialScrollTop >= 0 &&
				hasRestoredScrollRef.current !== file.path;

			if (!wantsRestore) {
				if (hasRestoredScrollRef.current !== file.path) {
					// New file without a saved position - reset to top. The container is
					// reused across files, so leftover scrollTop has to be cleared.
					contentEl.scrollTop = 0;
					const scrollEl = resolvePreviewScroller(contentEl);
					if (scrollEl) scrollEl.scrollTop = 0;
					hasRestoredScrollRef.current = file.path;
				}
				return;
			}

			// Assigning scrollTop is CLAMPED BY THE BROWSER to the element's current
			// scrollHeight. In a layout effect - before paint, before images decode,
			// before fonts load, before markdown and syntax highlighting settle - the
			// content is at its shortest, so a deep offset silently lands short and
			// the file opens scrolled UP from where it was left.
			//
			// So don't latch on the attempt, latch on the RESULT: keep re-applying
			// while the content grows, and only mark this file done once the offset
			// actually sticks. `target` is re-derived each pass because scrollHeight
			// is what changes.
			const applyScroll = (): boolean => {
				const el = resolvePreviewScroller(contentRef.current);
				if (!el) return true; // Unmounted - stop trying.
				const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
				const target = Math.min(initialScrollTop, maxScroll);
				el.scrollTop = target;
				// Settled once we reached the offset the user actually left, or once
				// the content genuinely cannot scroll that far.
				return Math.abs(el.scrollTop - initialScrollTop) <= 1 || target >= maxScroll;
			};

			// A pending heading jump owns the final position, so restore once and
			// do not keep re-applying the old offset over it.
			if (applyScroll() || pendingScrollToHeading) {
				hasRestoredScrollRef.current = file.path;
				return;
			}

			// Still short. Re-apply as the content grows, and stop the moment the
			// user takes over - a restore that keeps yanking the view after they
			// have started scrolling is worse than the miss it is correcting.
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				hasRestoredScrollRef.current = file.path;
				observer?.disconnect();
				window.clearTimeout(giveUpTimer);
				contentEl.removeEventListener('wheel', finish);
				contentEl.removeEventListener('touchstart', finish);
				contentEl.removeEventListener('keydown', finish);
			};

			const observer =
				typeof ResizeObserver !== 'undefined'
					? new ResizeObserver(() => {
							if (applyScroll()) finish();
						})
					: undefined;
			observer?.observe(resolvePreviewScroller(contentEl) ?? contentEl);

			// Hard stop, so a document that never reaches the saved offset (content
			// shrank, file changed on disk) cannot leave an observer running.
			const giveUpTimer = window.setTimeout(finish, SCROLL_RESTORE_SETTLE_MS);

			contentEl.addEventListener('wheel', finish, { passive: true });
			contentEl.addEventListener('touchstart', finish, { passive: true });
			contentEl.addEventListener('keydown', finish);

			return finish;
		}, [file?.path, initialScrollTop]);

		// Auto-focus on mount and when file changes so keyboard shortcuts work immediately
		useEffect(() => {
			containerRef.current?.focus();
			// Close TOC overlay when file changes
			setShowTocOverlay(false);
			// Same for the chat bubble: its conversation is bound to one document, so
			// carrying the open panel across a navigation would show the previous
			// file's chat over the new file's contents.
			documentChat.setOpen(false);
		}, [file?.path]); // Run on mount and when navigating to a different file

		// A targeted request can arrive before this preview mounts. Consume it
		// after the navigation reset, then use the panel's own microphone path.
		useEffect(() => {
			openRequestedDocumentChat();
		}, [openRequestedDocumentChat]);

		// Close the find bar, reset jq state, and optionally hand focus back to the pane.
		const closeFindBar = useCallback(
			(refocus = true) => {
				setSearchOpen(false);
				setSearchQuery('');
				setSearchMode('text');
				setJqError(null);
				if (refocus) containerRef.current?.focus();
			},
			[setSearchOpen, setSearchQuery]
		);

		// Data viewers (Parquet, SQLite) own their own filter boxes and do not use
		// the text find bar. Close any open text search when switching into one so
		// Escape reaches the viewer or overlay instead of closing a hidden bar.
		useEffect(() => {
			if (!isDataViewer || !searchOpen) return;
			closeFindBar(false);
		}, [isDataViewer, searchOpen, closeFindBar]);

		// Helper to handle escape key - shows confirmation modal if there are unsaved changes
		// In tab mode: Escape only closes internal UI (search, TOC), not the tab itself
		// Tabs close via Cmd+W or clicking the close button, not Escape
		const handleEscapeRequest = useCallback(() => {
			// An open review comment box is the innermost layer.
			if (closeReviewEditor()) return;
			// Ordered innermost-first: a floating panel the user just opened is what
			// Escape should take away, before it reaches the search bar or the
			// preview itself. `closeIfOpen` reports whether it consumed the key.
			if (documentChat.closeIfOpen()) {
				return;
			}
			if (showTocOverlay) {
				setShowTocOverlay(false);
				containerRef.current?.focus();
			} else if (searchOpen) {
				closeFindBar();
			} else if (!isTabMode) {
				// Only close the preview if NOT in tab mode (overlay behavior)
				// Tabs should not close on Escape - use Cmd+W or close button
				if (hasChanges) {
					// Show confirmation modal if there are unsaved changes
					setShowUnsavedChangesModal(true);
				} else {
					onClose();
				}
			}
			// In tab mode with no internal UI open, Escape does nothing
		}, [
			closeReviewEditor,
			documentChat.closeIfOpen,
			showTocOverlay,
			searchOpen,
			closeFindBar,
			hasChanges,
			onClose,
			isTabMode,
		]);

		// Register layer on mount - only for overlay mode (not tab mode)
		// Tab mode: File preview is part of the main panel content, not an overlay
		// It doesn't need layer registration since it doesn't block keyboard shortcuts or need focus trapping
		useModalLayer(MODAL_PRIORITIES.FILE_PREVIEW, 'File Preview', handleEscapeRequest, {
			type: 'overlay',
			focusTrap: 'lenient',
			allowClickOutside: false,
			enabled: !isTabMode,
		});

		// Click outside to dismiss (same behavior as Escape)
		// Use delay to prevent the click that opened the preview from immediately closing it
		// Disable click-outside in tab mode - tabs should only close via explicit user action
		useClickOutside(containerRef, handleEscapeRequest, !!file && !isTabMode, { delay: true });

		// Click outside ToC overlay to dismiss (exclude both overlay and the toggle button)
		// Use delay to prevent the click that opened it from immediately closing it
		const closeTocOverlay = useCallback(() => setShowTocOverlay(false), []);
		useClickOutside<HTMLElement>([tocOverlayRef, tocButtonRef], closeTocOverlay, showTocOverlay, {
			delay: true,
		});

		// Code + markdown + edit search highlighting handled by useFilePreviewSearch hook

		const failClipboardToast = (title: string) =>
			notifyToast({
				type: 'error',
				title,
				message: 'Clipboard write was rejected. Check browser permissions and try again.',
			});

		// Right-click on an editor selection. The passage is built once here so
		// Quote in Message and Send to Agent hand over the same thing: the
		// project-relative path with its line range, then the text in a fence.
		const handleEditorSelectionContextMenu = useCallback(
			(selection: EditorSelectionDetails, event: MouseEvent) => {
				if (!file) return;
				const path = toRelativePath(file.path, cwd) ?? file.path;
				setEditorSelectionMenu({
					x: event.clientX,
					y: event.clientY,
					selection: formatFileSelection({
						path,
						startLine: selection.startLine,
						endLine: selection.endLine,
						text: selection.text,
						language,
					}),
					rawText: selection.text,
					sourceName: formatFileLineReference(file.name, selection.startLine, selection.endLine),
					startLine: selection.startLine,
					endLine: selection.endLine,
				});
			},
			[file, cwd, language]
		);

		const copyWithFeedback = useCallback(
			async (
				write: () => Promise<boolean>,
				successLabel: string,
				errorTitle: string,
				flashText?: string
			) => {
				try {
					if (await write()) {
						flashCopiedToClipboard(flashText, successLabel);
					} else {
						failClipboardToast(errorTitle);
					}
				} catch (err) {
					captureException(err);
					failClipboardToast(errorTitle);
				}
			},
			[]
		);

		const copyEditorSelection = (text: string) =>
			copyWithFeedback(
				() => safeClipboardWrite(text),
				'Selection Copied',
				'Failed to Copy Selection',
				text
			);

		const copyPathToClipboard = async () => {
			if (!file) return;
			await copyWithFeedback(
				() => safeClipboardWrite(file.path),
				'File Path Copied',
				'Failed to Copy Path',
				file.path
			);
		};

		// Copy a maestro:// deep link that points to the current file at a
		// specific line. Bound to the right-click handler on the editor's line
		// gutter. The link includes the session ID so it reopens in the same
		// agent context where it was captured.
		const copyDeepLinkToLine = useCallback(
			async (lineNumber: number) => {
				if (!file) return;
				const activeId = useSessionStore.getState().activeSessionId;
				if (!activeId) {
					notifyToast({
						type: 'error',
						title: 'No active agent',
						message: 'Deep links need an active agent to scope the file to. Select one first.',
					});
					return;
				}
				const url = buildFileDeepLink(activeId, file.path, lineNumber);
				await copyWithFeedback(
					() => safeClipboardWrite(url),
					`Deep Link Copied (L${lineNumber})`,
					'Failed to Copy Deep Link',
					url
				);
			},
			[file, copyWithFeedback]
		);

		const copyContentToClipboard = async () => {
			if (!file) return;
			if (isImage) {
				await copyWithFeedback(
					() => safeClipboardWriteImage(file.content),
					'Image Copied',
					'Failed to Copy Image'
				);
			} else if (isMedia || isDataViewer) {
				// The "content" of a media tab is an internal stream URL and a
				// parquet or SQLite tab's is a handoff marker. Neither is useful on the
				// clipboard, so copy the file path instead.
				await copyWithFeedback(
					() => safeClipboardWrite(file.path),
					'Path Copied',
					'Failed to Copy Path'
				);
			} else {
				await copyWithFeedback(
					() => safeClipboardWrite(file.content),
					'Content Copied',
					'Failed to Copy Content'
				);
			}
		};

		/**
		 * Does this event match a configured shortcut?
		 *
		 * Routes to the shared matcher rather than the local copy this used to
		 * carry. That copy asked whether the binding's modifiers were PRESENT
		 * instead of whether they were the ones held, so every chord here also
		 * fired for itself plus Shift: Cmd+Shift+G ran Cmd+G's fuzzy search,
		 * Cmd+Shift+P ran Copy File Path, and each one called stopPropagation()
		 * on the way out, so the global chord that really owned those keys never
		 * saw them. It also missed Shift-rewritten punctuation and treated
		 * Meta and Ctrl as different modifiers, which broke rebinding on Windows.
		 */
		const isShortcut = (e: React.KeyboardEvent, shortcutId: string) =>
			eventMatchesShortcutKeys(e, shortcuts[shortcutId]?.keys);

		// Handle keyboard events
		const handleKeyDown = (e: React.KeyboardEvent) => {
			// Handle Escape key - dismiss overlays in priority order
			// In tab mode, layer system isn't registered, so we handle Escape directly here
			if (e.key === 'Escape' && !isImeComposing(e)) {
				// The chat bubble goes first: it is the innermost floating panel, and
				// Escape pressed with the caret in its box has to take the panel away
				// rather than the preview under it. In tab mode this chain is the ONLY
				// Escape path - the layer system is not registered there.
				if (documentChat.closeIfOpen()) {
					e.preventDefault();
					e.stopPropagation();
					return;
				}
				if (showHeadingPalette) {
					e.preventDefault();
					e.stopPropagation();
					setShowHeadingPalette(false);
					containerRef.current?.focus();
					return;
				}
				if (showTocOverlay) {
					e.preventDefault();
					e.stopPropagation();
					setShowTocOverlay(false);
					containerRef.current?.focus();
					return;
				}
				if (searchOpen) {
					e.preventDefault();
					e.stopPropagation();
					closeFindBar();
					return;
				}
				// If not in tab mode and nothing is open, let the layer system handle it
				// (for overlay mode close behavior)
				return;
			}

			// A text field inside the preview (find bar, review comment, editor)
			// keeps every caret and delete key; none of them may scroll or navigate.
			if (isTextEditingKey(e)) return;

			if (e.key.toLowerCase() === 'f' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
				e.preventDefault();
				e.stopPropagation();
				// The parquet grid has no text to find - the tab's content is a
				// handoff marker, and the rows live in the main process. Its
				// filter box IS the find affordance, so send the shortcut there
				// rather than opening a find bar that could only ever report
				// zero matches.
				if (isParquet) {
					parquetRef.current?.focusFilter();
					return;
				}
				// The SQLite viewer has no text to find either: its table view's
				// filter box is the find affordance, the same as parquet's.
				if (isSqlite) {
					sqliteRef.current?.focusFilter();
					return;
				}
				// All three tiers (Rich / Fast / Giant) now share the same search
				// bar. Giant tier exposes findInContent/scrollToMatch through its
				// adapter so the count + navigation flow through the same UI.
				// Cmd+Shift+F is goToFiles - let it bubble to the global handler.
				setSearchOpen(true);
				setTimeout(() => searchInputRef.current?.focus(), 0);
			} else if (
				e.key === 's' &&
				(e.metaKey || e.ctrlKey) &&
				isEditableText &&
				(markdownEditMode || hasChanges)
			) {
				// Cmd+S to save - works in edit mode, and also in preview when there
				// are still unsaved edits from a prior edit session.
				e.preventDefault();
				e.stopPropagation();
				handleSave();
			} else if (isShortcut(e, 'copyFilePath')) {
				e.preventDefault();
				e.stopPropagation();
				copyPathToClipboard();
				onShortcutUsed?.('copyFilePath');
			} else if (isEditableText && isShortcut(e, 'toggleMarkdownMode')) {
				e.preventDefault();
				e.stopPropagation();
				setMarkdownEditMode(!markdownEditMode);
			} else if (isImage && isShortcut(e, 'toggleMarkdownMode')) {
				// Cmd+E on an image jumps straight into the annotator (the image
				// "editor"), mirroring how the same shortcut opens the text editor.
				e.preventDefault();
				e.stopPropagation();
				handleEditImage();
			} else if (
				e.key === '#' &&
				!e.metaKey &&
				!e.ctrlKey &&
				!e.altKey &&
				isMarkdown &&
				!markdownEditMode &&
				tocEntries.length > 0 &&
				!isTextInputTarget(e.target)
			) {
				// Bare `#` (Shift+3 on a US layout) opens the heading palette: the
				// table of contents as a Cmd+K-style jump list. Matching on the
				// produced character rather than the physical key keeps it working
				// on layouts that put `#` somewhere else. Guarded on the event
				// target so the find bar and the palette's own box keep the key.
				if (useUIStore.getState().activeFocus !== 'main') return;
				e.preventDefault();
				e.stopPropagation();
				// The palette supersedes the ToC overlay - two heading lists stacked
				// on top of each other is just clutter.
				setShowTocOverlay(false);
				setShowHeadingPalette(true);
			} else if (documentChat.handleKeyDown(e)) {
				// The chat panel's toggle hotkey. `handleKeyDown` has already
				// prevented and stopped the event when it consumed one. Escape never
				// reaches here - the block at the top of this handler owns it.
				return;
			} else if (
				isShortcut(e, 'toggleFilePreviewToc') &&
				isMarkdown &&
				!markdownEditMode &&
				tocEntries.length > 0
			) {
				e.preventDefault();
				e.stopPropagation();
				setShowTocOverlay((v) => {
					// Restore focus to the preview container when closing so subsequent
					// shortcuts keep firing (heading button is about to unmount).
					if (v) containerRef.current?.focus();
					return !v;
				});
				onShortcutUsed?.('toggleFilePreviewToc');
			} else if (
				canScaleFont &&
				fontZoomForKey(e.key) !== undefined &&
				!e.metaKey &&
				!e.ctrlKey &&
				!e.altKey &&
				!isTextInputTarget(e.target)
			) {
				// Bare -/+ zoom the pane, 0 snaps back to 100%. '=' and '_' are the
				// unshifted and shifted twins of those keys on US layouts, so the
				// user never has to think about Shift. Guarded on canScaleFont, so
				// views the zoom doesn't move (images, editor, CSV) still type
				// normally, and on the event target so the find bar keeps its keys.
				// A key raised on a DataviewJS guest was pressed in it, so the preview has
				// the focus, whatever activeFocus says: a click in a guest never reaches
				// the handlers that set it.
				const fromGuest = (e.target as HTMLElement).tagName === 'WEBVIEW';
				if (!fromGuest && useUIStore.getState().activeFocus !== 'main') return;
				e.preventDefault();
				e.stopPropagation();
				const zoom = fontZoomForKey(e.key);
				if (zoom) fontScaleControl.adjustFontScale(zoom);
				else fontScaleControl.resetFontScale();
			} else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
				// In edit mode, let the editor handle arrow keys for cursor movement.
				if (isEditableText && markdownEditMode) return;
				// Don't scroll when logical focus is elsewhere (e.g. file panel).
				if (useUIStore.getState().activeFocus !== 'main') return;
				e.preventDefault();
				const container = resolvePreviewScroller(contentRef.current);
				if (!container) return;
				const isUp = e.key === 'ArrowUp';
				if (e.metaKey || e.ctrlKey) {
					container.scrollTop = isUp ? 0 : container.scrollHeight;
				} else if (e.altKey) {
					container.scrollTop += (isUp ? -1 : 1) * container.clientHeight;
				} else {
					container.scrollTop += (isUp ? -1 : 1) * 40;
				}
			} else if (
				(e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
				(e.metaKey || e.ctrlKey) &&
				!e.altKey &&
				!e.shiftKey
			) {
				// Cmd+Left / Cmd+Right: walk back/forward through breadcrumb history.
				// Bail in any text input so beginning/end-of-line caret movement works.
				if (isTextInputTarget(e.target)) return;
				e.preventDefault();
				e.stopPropagation();
				if (e.key === 'ArrowLeft') {
					if (canGoBack && onNavigateBack) {
						onNavigateBack();
						onShortcutUsed?.('filePreviewBack');
					}
				} else if (canGoForward && onNavigateForward) {
					onNavigateForward();
					onShortcutUsed?.('filePreviewForward');
				}
			} else if (isShortcut(e, 'fuzzyFileSearch') && onOpenFuzzySearch) {
				// Cmd+G: Open fuzzy file search (only in preview mode, not edit mode)
				if (isEditableText && markdownEditMode) return;
				e.preventDefault();
				e.stopPropagation();
				onOpenFuzzySearch();
			} else if (e.key === 'c' && (e.metaKey || e.ctrlKey) && isImage) {
				// Cmd+C: Copy image to clipboard when viewing an image
				e.preventDefault();
				e.stopPropagation();
				copyContentToClipboard().catch(captureException);
			}
		};

		// Early return if no file - must be after all hooks
		if (!file) return null;

		return (
			<div
				ref={containerRef}
				className="relative flex flex-col h-full outline-none"
				style={{
					backgroundColor: theme.colors.bgMain,
					// While the round chat button shows, the whole preview ends above it:
					// every renderer (tables with their own scroller and pinned footer,
					// scrolling documents, the editor) and the Review tray stop short of
					// a strip in the preview's own color, so the button and the ToC
					// button in the opposite corner sit in margin, never on content.
					paddingBottom: canChatAboutThisFile ? DOCUMENT_CHAT_BUTTON_CLEARANCE_PX : undefined,
				}}
				data-testid="file-preview"
				tabIndex={0}
				onKeyDown={handleKeyDown}
			>
				{/* CSS for Custom Highlight API */}
				<style>{`
        ::highlight(search-results) {
          background-color: #ffd700;
          color: #000;
        }
        ::highlight(search-current) {
          background-color: ${theme.colors.accent};
          color: #fff;
        }
      `}</style>

				{/* Header */}
				<FilePreviewHeader
					file={file}
					theme={theme}
					isMarkdown={isMarkdown}
					isImage={isImage}
					isEditableText={isEditableText}
					markdownEditMode={markdownEditMode}
					showRemoteImages={showRemoteImages}
					setShowRemoteImages={setShowRemoteImages}
					setMarkdownEditMode={setMarkdownEditMode}
					onSave={onSave ? handleSave : undefined}
					hasChanges={hasChanges}
					isSaving={isSaving}
					fileStats={fileStats}
					dataviewRender={dataviewRender}
					tokenCount={tokenCount}
					taskCounts={taskCounts}
					showStatsBar={showStatsBar}
					directoryPath={directoryPath}
					showPath={showPath}
					shortcuts={shortcuts}
					canGoBack={canGoBack}
					canGoForward={canGoForward}
					onNavigateBack={onNavigateBack}
					onNavigateForward={onNavigateForward}
					backHistory={backHistory}
					forwardHistory={forwardHistory}
					onNavigateToIndex={onNavigateToIndex}
					currentHistoryIndex={currentHistoryIndex}
					ghCliAvailable={ghCliAvailable}
					onPublishGist={onPublishGist}
					canPublishGist={canPublishGist}
					hasGist={hasGist}
					onOpenInGraph={onOpenInGraph}
					onOpenInBrowser={onOpenInBrowser}
					sshRemoteId={sshRemoteId}
					copyContentToClipboard={copyContentToClipboard}
					copyPathToClipboard={copyPathToClipboard}
					onEditImage={isImage ? handleEditImage : undefined}
					headerBtnClass={headerBtnClass}
					headerIconClass={headerIconClass}
					isHtml={isHtml}
					htmlRenderMode={htmlRenderMode}
					setHtmlRenderMode={(v) => onHtmlRenderModeChange?.(v)}
					showTierChip={
						!markdownEditMode &&
						!isImage &&
						!isBinary &&
						!(isHtml && htmlRenderMode) &&
						(isMarkdown || isReadableText || isCodeFile(language)) &&
						!!file
					}
					autoTier={autoTier}
					previewTierOverride={previewTierOverride}
					onPreviewTierChange={onPreviewTierChange}
					wordWrap={fileEditWordWrap}
					setWordWrap={setFileEditWordWrap}
					toolbarVisibility={filePreviewToolbarVisibility}
					onDelete={handleDeleteFile}
					onRevealDetails={handleRevealDetails}
					onClose={onClose}
				/>

				{/* File changed on disk banner */}
				{fileChangedOnDisk && (
					<FilePreviewStatusBanner
						theme={theme}
						toneColor={theme.colors.accent}
						icon={
							<RefreshCw className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
						}
						message={
							hasChanges
								? 'File changed on disk. You have unsaved edits - reloading will discard them.'
								: 'File changed on disk.'
						}
						actionLabel="Reload"
						onAction={handleReloadFile}
						onDismiss={() => setFileChangedOnDisk(false)}
					/>
				)}

				{/* File no longer on disk banner (deleted or moved/renamed elsewhere) */}
				{fileMissingOnDisk && (
					<FilePreviewStatusBanner
						theme={theme}
						toneColor={theme.colors.warning}
						icon={
							<AlertTriangle
								className="w-3.5 h-3.5 shrink-0"
								style={{ color: theme.colors.warning }}
							/>
						}
						message={`This file no longer exists at its original location. It may have been deleted or moved.${hasChanges ? ' Saving will prompt you for a new location.' : ''}`}
						actionLabel="Dismiss"
						onAction={() => setFileMissingOnDisk(false)}
					/>
				)}

				{/* Find hits as ticks on whichever scrollbar the active view uses */}
				{searchOpen && totalMatches > 0 && (
					<SearchScrollMarkers
						scrollRef={markerScrollRef}
						matchCount={totalMatches}
						currentIndex={currentMatchIndex}
						revision={matchesRevision}
						measure={measureMatchPositions}
						onSelect={goToMatch}
						matchColor={theme.colors.warning}
						currentColor={theme.colors.accent}
					/>
				)}

				{/* Content - isolated scroll to prevent scroll chaining.
				    `--fp-font-scale` is the font-zoom multiplier; the tier
				    stylesheets (rich prose, markdown Fast) read it from here so a
				    zoom is a repaint, not a re-parse. */}
				<div
					ref={contentRef}
					onContextMenu={handlePreviewContextMenu}
					// Data viewers (Parquet, SQLite) are full-height application panes
					// with their own virtualized scrollers and pinned footers, so they
					// take the content box edge to edge. The CSV / JSONL tables keep the
					// padding but scroll themselves, so the column stacks the find
					// bar over them instead of scrolling. Every other view is a
					// document in this padded column. A Rich document scrolls the
					// column itself, so its bottom padding lets the last lines
					// scroll clear of the round controls floating in the bottom
					// corners (when the chat button shows, the outer container
					// already reserves a strip above it). A tier that owns its
					// scroller fills the column to the bottom edge instead and
					// carries that clearance inside its own scroller: padding the
					// column would cut its scroller short and leave a dead band
					// under the text.
					className={
						isDataViewer
							? 'flex-1 min-h-0 overflow-hidden'
							: isTablePane
								? 'flex-1 min-h-0 flex flex-col overflow-hidden px-6 phone:px-2 pt-3 pb-6'
								: 'flex-1 min-h-0 overflow-y-auto px-6 phone:px-2 pt-3 scrollbar-thin'
					}
					style={
						{
							...(!isDataViewer &&
								!isTablePane && {
									paddingBottom: previewOwnsScroller ? 0 : FLOATING_CONTROLS_CLEARANCE_PX,
								}),
							overscrollBehavior: 'contain',
							'--fp-font-scale': String(fontScale),
							// The prose tiers (rich markdown, markdown Fast, text Fast) set no
							// font of their own, so the File Preview font reaches all three by
							// inheritance from here. The two CM6 tiers own `.cm-scroller`'s
							// font and take theirs as a prop instead.
							fontFamily: previewFontFamily,
							// The prose tiers (rich markdown, markdown Fast) carry no size
							// of their own and scale off this one in `em`, so the File
							// Preview size setting reaches them by inheritance. The two
							// CodeMirror tiers own their scroller's font and take theirs
							// as a prop instead.
							fontSize: `${previewTypography.fontSize}px`,
						} as React.CSSProperties
					}
				>
					{/* Floating font zoom - pinned to the top-right of the pane, the
					    mirror of the Table of Contents button at the bottom-right:
					    same circle at rest, expanding to the full control on hover.
					    Sticky (not absolute) so it stays put while the pane scrolls
					    without depending on a positioned ancestor. Drops below the
					    find bar when that is open so the two never overlap. */}
					{!isPhone && canScaleFont && showFloatingControls && (
						<div
							className={`sticky z-20 h-0 flex items-start justify-end pointer-events-none ${
								searchOpen ? 'top-14' : 'top-0'
							}`}
						>
							<FontScaleControl
								theme={theme}
								control={fontScaleControl}
								variant="floating"
								collapsible
								target={markdownEditMode ? 'editor' : 'preview'}
								className="pointer-events-auto"
								testId="file-preview-font-scale"
							/>
						</div>
					)}
					{/* Floating Search */}
					{searchOpen && !isDataViewer && (
						<InlineFindBar
							theme={theme}
							containerRef={jqHelpRef}
							containerClassName="sticky top-0 z-10 shrink-0 pb-4"
							inputRef={searchInputRef}
							value={searchQuery}
							onChange={setSearchQuery}
							onEscape={() => (showJqHelp ? setShowJqHelp(false) : closeFindBar())}
							onFocus={() => {
								if (searchMode === 'jq' && !searchQuery) setShowJqHelp(true);
							}}
							placeholder={
								searchMode === 'jq'
									? 'jq filter - .field, select(.x == "y"), keys, contains("...")'
									: searchKind === 'line'
										? 'Go to line number...'
										: searchKind === 'regex'
											? 'Search by regex... (Enter: next, Shift+Enter: prev)'
											: 'Search in file... (Enter: next, Shift+Enter: prev)'
							}
							borderColor={
								searchMode === 'jq'
									? jqError
										? theme.colors.error + '80'
										: searchQuery
											? theme.colors.accent + '60'
											: theme.colors.border
									: regexError
										? theme.colors.error + '80'
										: theme.colors.accent
							}
							monospace={searchMode === 'jq'}
							inputFontSize={searchMode === 'jq' ? '12px' : undefined}
							spellCheck={searchMode === 'jq' ? false : undefined}
							showMatchNavigation={searchMode === 'text' && searchKind !== 'line'}
							currentMatchIndex={currentMatchIndex}
							totalMatches={totalMatches}
							onNextMatch={goToNextMatch}
							onPrevMatch={goToPrevMatch}
							leadingControls={
								<>
									{supportsJq && (
										<button
											onClick={() => {
												const next = searchMode === 'text' ? 'jq' : 'text';
												setSearchMode(next);
												setSearchQuery('');
												setShowJqHelp(false);
												setJqError(null);
												setTimeout(() => searchInputRef.current?.focus(), 0);
											}}
											className="flex items-center gap-1 px-2 rounded border text-xs font-medium whitespace-nowrap transition-colors self-stretch"
											style={{
												borderColor:
													searchMode === 'jq' ? theme.colors.accent : theme.colors.border,
												backgroundColor:
													searchMode === 'jq' ? theme.colors.accent + '20' : theme.colors.bgSidebar,
												color: searchMode === 'jq' ? theme.colors.accent : theme.colors.textDim,
											}}
											title={searchMode === 'jq' ? 'Switch to text search' : 'Switch to jq filter'}
										>
											<Filter className="w-3 h-3" />
											jq
										</button>
									)}
									{searchMode !== 'jq' && viewHasLineNumbers && (
										<button
											onClick={() => {
												cycleSearchKind();
												setTimeout(() => searchInputRef.current?.focus(), 0);
											}}
											className="flex items-center gap-1 px-2 rounded border text-xs font-medium whitespace-nowrap transition-colors self-stretch"
											style={{
												borderColor:
													searchKind === 'text' ? theme.colors.border : theme.colors.accent,
												backgroundColor:
													searchKind === 'text'
														? theme.colors.bgSidebar
														: theme.colors.accent + '20',
												color: searchKind === 'text' ? theme.colors.textDim : theme.colors.accent,
											}}
											title={
												searchKind === 'text'
													? 'Plain-text search (click to switch to regex)'
													: searchKind === 'regex'
														? 'Regex search (click to switch to line-number jump)'
														: 'Go to line (click to switch to plain-text search)'
											}
										>
											{searchKind === 'text' ? (
												<Type className="w-3 h-3" />
											) : searchKind === 'regex' ? (
												<Regex className="w-3 h-3" />
											) : (
												<Hash className="w-3 h-3" />
											)}
											{searchKind === 'text' ? 'Text' : searchKind === 'regex' ? 'Regex' : 'Line'}
										</button>
									)}
								</>
							}
							trailingControls={
								searchMode === 'jq' && (
									<>
										{searchQuery && (
											<button
												onClick={() => {
													setSearchQuery('');
													searchInputRef.current?.focus();
												}}
												className="p-1 rounded hover:bg-white/10 transition-colors"
												style={{ color: theme.colors.textDim }}
												title="Clear filter"
											>
												<X className="w-3.5 h-3.5" />
											</button>
										)}
										<button
											onClick={() => setShowJqHelp((p) => !p)}
											className="flex items-center justify-center px-2 rounded border text-xs font-medium transition-colors self-stretch"
											style={{
												borderColor: showJqHelp ? theme.colors.accent : theme.colors.border,
												backgroundColor: showJqHelp
													? theme.colors.accent + '20'
													: theme.colors.bgSidebar,
												color: showJqHelp ? theme.colors.accent : theme.colors.textDim,
											}}
											title="Show syntax help"
										>
											?
										</button>
									</>
								)
							}
						>
							{/* Replace: code editor only, for text and regex search. */}
							{canReplace && (
								<div className="flex items-center gap-2 mt-2">
									<input
										type="text"
										value={replaceText}
										onChange={(e) => setReplaceText(e.target.value)}
										onKeyDown={(e) => {
											if (isImeComposing(e)) return;
											if (e.key === 'Escape') {
												e.preventDefault();
												e.stopPropagation();
												closeFindBar();
											} else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
												e.preventDefault();
												e.stopPropagation();
												replaceAll(replaceText);
												onShortcutUsed?.('editorReplaceAll');
											} else if (e.key === 'Enter') {
												e.preventDefault();
												e.stopPropagation();
												replaceCurrent(replaceText);
											}
										}}
										placeholder={
											searchKind === 'regex'
												? `Replace with... ($1 for a group; Enter: replace, ${formatShortcutKeys(['Meta', 'Enter'])}: all)`
												: `Replace with... (Enter: replace, ${formatShortcutKeys(['Meta', 'Enter'])}: all)`
										}
										aria-label="Replace with"
										className="flex-1 px-3 py-2 rounded border bg-transparent outline-none text-sm"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											backgroundColor: theme.colors.bgSidebar,
										}}
									/>
									<button
										type="button"
										onClick={() => replaceCurrent(replaceText)}
										disabled={totalMatches === 0}
										className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30"
										style={{ color: theme.colors.textDim }}
										title="Replace (Enter)"
										aria-label="Replace"
									>
										<Replace className="w-4 h-4" />
									</button>
									<button
										type="button"
										onClick={() => {
											replaceAll(replaceText);
											onShortcutUsed?.('editorReplaceAll');
										}}
										disabled={totalMatches === 0}
										className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30"
										style={{ color: theme.colors.textDim }}
										title={`Replace All (${formatShortcutKeys(['Meta', 'Enter'])})`}
										aria-label="Replace All"
									>
										<ReplaceAll className="w-4 h-4" />
									</button>
								</div>
							)}
							{/* regex or jq error */}
							{((searchMode !== 'jq' && searchKind === 'regex' && regexError) ||
								(searchMode === 'jq' && jqError)) && (
								<div
									className="mt-1 px-2 py-1 rounded text-xs"
									style={{ color: theme.colors.error }}
								>
									{searchMode === 'jq' ? jqError : regexError}
								</div>
							)}
							{/* jq syntax help popup */}
							{searchMode === 'jq' && showJqHelp && (
								<div
									className="absolute top-full left-0 right-0 mt-1 rounded-lg overflow-hidden z-50"
									style={{
										...elevatedSurfaceStyle(theme),
									}}
								>
									<div
										className="px-3 py-2 text-xs font-medium"
										style={{
											color: theme.colors.textDim,
											borderBottom: `1px solid ${theme.colors.border}`,
										}}
									>
										jq Filter Syntax
									</div>
									<div className="max-h-64 overflow-y-auto scrollbar-thin">
										{SYNTAX_EXAMPLES.map(({ expr, desc }) => (
											<button
												key={expr}
												className="w-full flex phone:flex-col phone:items-start phone:gap-0.5 items-center gap-3 px-3 py-1.5 text-left hover:bg-white/5 transition-colors"
												onClick={() => {
													setSearchQuery(expr);
													setShowJqHelp(false);
													searchInputRef.current?.focus();
												}}
											>
												<code
													className="flex-shrink-0 px-1.5 py-0.5 rounded text-xs"
													style={{
														backgroundColor: theme.colors.accent + '20',
														color: theme.colors.accent,
														fontFamily:
															'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
													}}
												>
													{expr}
												</code>
												<span
													className="text-xs truncate phone:whitespace-normal"
													style={{ color: theme.colors.textDim }}
												>
													{desc}
												</span>
											</button>
										))}
									</div>
								</div>
							)}
						</InlineFindBar>
					)}
					{isImage ? (
						<ImageViewer src={file.content} alt={file.name} theme={theme} />
					) : isParquet ? (
						// Placed ahead of every text branch on purpose: the tab's
						// content is a marker, not the file, so anything that tried
						// to render it as text would show a URL where a table
						// belongs. The viewer reads the real file over the
						// `parquet:*` IPC surface using the path.
						<Suspense
							fallback={
								<FilePreviewLoaderFallback theme={theme} label="Loading Parquet viewer..." />
							}
						>
							<ParquetViewer
								ref={parquetRef}
								filePath={file.path}
								fileName={file.name}
								sshRemoteId={sshRemoteId}
								theme={theme}
							/>
						</Suspense>
					) : isSqlite ? (
						// Ahead of the text branches for the same reason as parquet.
						// `fs:readFile` only hands back a SQLite marker for a local
						// file, so there is no SSH remote to pass.
						<Suspense
							fallback={
								<FilePreviewLoaderFallback theme={theme} label="Loading SQLite viewer..." />
							}
						>
							<SqliteViewer
								ref={sqliteRef}
								filePath={file.path}
								fileName={file.name}
								theme={theme}
							/>
						</Suspense>
					) : isBinary ? (
						<div className="flex flex-col items-center justify-center h-full gap-4">
							<FileCode className="w-16 h-16" style={{ color: theme.colors.textDim }} />
							<div className="text-center">
								<p className="text-lg font-medium" style={{ color: theme.colors.textMain }}>
									Binary File
								</p>
								<p className="text-sm mt-1" style={{ color: theme.colors.textDim }}>
									This file cannot be displayed as text.
								</p>
								{/* "Open in default app": on the desktop the host's OS opens it
								    (an SSH file is copied down first); in a browser it is
								    downloaded to this device. See services/hostShell.ts. */}
								<button
									onClick={() => {
										// A remote file is fetched to this machine first; a browser downloads
										// it to this device. The outcome is the same in every mode.
										void openFileInDefaultApp({ path: file.path, sshRemoteId });
									}}
									className="mt-4 px-4 py-2 rounded text-sm hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:opacity-50"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
								>
									{openFileForUserLabel()}
								</button>
							</div>
						</div>
					) : isEditableText && markdownEditMode ? (
						// Edit mode - CodeMirror 6 editor for any text file.
						// Key on editOwnerKey (session + SSH remote + file path) so switching
						// files or sessions remounts the editor and isolates undo history.
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading editor..." />}
						>
							<MarkdownEditor
								key={editOwnerKey}
								ref={handleEditorRef}
								value={editContent}
								onChange={setEditContent}
								language={language}
								theme={theme}
								spellCheck={spellCheckEnabled}
								wrap={fileEditWordWrap}
								showLineNumbers={fileEditShowLineNumbers}
								fontScale={fontScale}
								fontFamily={editorFontFamily}
								baseFontPx={editorTypography.fontSize}
								codeEditing
								completion={editorCompletion}
								vimMode={fileEditVimMode}
								onShortcutUsed={onShortcutUsed}
								onSelectionContextMenu={handleEditorSelectionContextMenu}
								onLineNumberContextMenu={(lineNumber, event) => {
									setLineCtxMenu({
										lineNumber,
										x: event.clientX,
										y: event.clientY,
									});
								}}
								onLineContextMenu={
									review.enabled
										? (lineNumber, event) =>
												setLineCtxMenu({ lineNumber, x: event.clientX, y: event.clientY })
										: undefined
								}
								commentSlots={review.commentSlots}
								onCommentSlotElement={review.onCommentSlotElement}
								onKeyDown={(e) => {
									// CodeMirror's defaultKeymap already binds Cmd/Ctrl+ArrowUp/Down
									// to doc start/end, PageUp/PageDown for paging, and the usual
									// selection / word-jump shortcuts - no need to reimplement them
									// against a textarea ref. We only intercept the app-level
									// shortcuts (save, exit edit mode, toggle preview/edit).
									//
									// `e` here is a native KeyboardEvent forwarded by CodeMirror's
									// dom handler. isShortcut only reads modifier/key fields that
									// exist on both native and React events, so the cast is safe.
									if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
										e.preventDefault();
										e.stopPropagation();
										handleSave();
									} else if (e.key === 'Escape' && !isImeComposing(e) && !fileEditVimMode) {
										// In Vim mode Escape belongs to Vim (back to normal mode);
										// Cmd+E below still leaves the editor.
										e.preventDefault();
										e.stopPropagation();
										setMarkdownEditMode(false);
									} else if (
										isShortcut(e as unknown as React.KeyboardEvent, 'toggleMarkdownMode')
									) {
										// Handle the toggle here too: while the CodeMirror
										// contenteditable holds focus, relying on the keydown to
										// bubble out to the container handler is unreliable, so the
										// editor -> preview direction would silently no-op until the
										// user clicked elsewhere. Toggling directly keeps Cmd+E
										// working both ways without a focus round-trip.
										e.preventDefault();
										e.stopPropagation();
										setMarkdownEditMode(false);
									}
								}}
							/>
						</Suspense>
					) : isHtml && htmlRenderMode && !markdownEditMode ? (
						// Rendered HTML preview. Feeds file.content into an iframe via
						// srcDoc so local and SSH-remote files work the same way - the
						// bytes are already in memory. Sandbox lets scripts/popups/forms
						// run but withholds same-origin so the page cannot reach the host
						// renderer.
						<iframe
							title={file.name}
							srcDoc={file.content}
							sandbox="allow-scripts allow-popups allow-forms"
							referrerPolicy="no-referrer"
							data-testid="html-render-iframe"
							style={{
								width: '100%',
								height: '100%',
								minHeight: '60vh',
								border: 'none',
								backgroundColor: '#fff',
							}}
						/>
					) : isMermaid && !markdownEditMode ? (
						// Rendered Mermaid diagram. Reuses the same theme-aware,
						// DOMPurify-sanitized renderer that draws ```mermaid``` blocks
						// inside markdown. Cmd+E toggles to source editing.
						<div className="p-4">
							<Suspense
								fallback={<FilePreviewLoaderFallback theme={theme} label="Loading diagram..." />}
							>
								<MermaidRenderer chart={file.content} theme={theme} />
							</Suspense>
						</div>
					) : isCsv && !markdownEditMode ? (
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading table..." />}
						>
							<CsvTableRenderer
								content={file.content}
								theme={theme}
								delimiter={csvDelimiter}
								searchQuery={searchQuery}
								onMatchCount={setMatchCount}
							/>
						</Suspense>
					) : (isJsonl || (isJson && searchMode === 'jq')) && !markdownEditMode ? (
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading JSON viewer..." />}
						>
							<JsonlViewer
								content={file.content}
								theme={theme}
								parseMode={isJson ? 'json' : 'jsonl'}
								searchQuery={searchMode === 'text' ? searchQuery : undefined}
								jqFilter={searchMode === 'jq' ? searchQuery : undefined}
								onMatchCount={searchMode === 'text' ? setMatchCount : undefined}
								onJqError={setJqError}
							/>
						</Suspense>
					) : previewTier === 'giant' && !markdownEditMode && !isImage && !isBinary ? (
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading giant preview…" />}
						>
							<GiantPreview
								ref={giantRef}
								content={file.content}
								language={language}
								theme={theme}
								containerRef={markdownContainerRef}
								filePath={file.path}
								fontScale={fontScale}
								fontFamily={previewFontFamily}
								baseFontPx={previewTypography.fontSize}
							/>
						</Suspense>
					) : isMarkdown && previewTier === 'fast' && !markdownEditMode ? (
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading fast preview…" />}
						>
							<DataviewDocumentProvider value={dataviewScope}>
								<MarkdownPreviewFast
									ref={markdownFastRef}
									content={markdownSource}
									theme={theme}
									markdownContainerRef={markdownContainerRef}
									fileTreeIndices={fileTreeIndices}
									cwd={cwd}
									homeDir={homeDir}
									filePath={file.path}
									onFileClick={onFileClick}
									onExternalLinkClick={handleExternalLinkClick}
									fenceRenderers={
										dataviewScope && dataviewSurface
											? dataviewSurface.DATAVIEW_LANGUAGE_RENDERERS
											: undefined
									}
								/>
							</DataviewDocumentProvider>
						</Suspense>
					) : isMarkdown ? (
						<div
							ref={markdownContainerRef}
							className="file-preview-content prose prose-sm max-w-none"
							style={{ color: theme.colors.textMain }}
						>
							{/* Scoped prose styles to avoid CSS conflicts with other prose
							    containers. The base size is `1em`, i.e. the File Preview size
							    the scroll container set inline, times the font-zoom variable
							    set on that same container - Tailwind's `prose-sm` pins it to a
							    fixed rem otherwise and swallows both the setting and the zoom.
							    Everything below is in `em`, so it follows. */}
							<style>{`
              .file-preview-content.prose { font-size: calc(1em * var(--fp-font-scale, 1)); }
            .file-preview-content.prose h1 { color: ${theme.colors.accent}; ${headingFontCss('h1', '2em')} font-weight: bold; margin: 0.67em 0; }
              .file-preview-content.prose h2 { color: ${theme.colors.success}; ${headingFontCss('h2', '1.5em')} font-weight: bold; margin: 0.75em 0; }
              .file-preview-content.prose h3 { color: ${theme.colors.warning}; ${headingFontCss('h3', '1.17em')} font-weight: bold; margin: 0.83em 0; }
              .file-preview-content.prose h4 { color: ${theme.colors.textMain}; ${headingFontCss('h4', '1em')} font-weight: bold; margin: 1em 0; opacity: 0.9; }
              .file-preview-content.prose h5 { color: ${theme.colors.textMain}; ${headingFontCss('h5', '0.83em')} font-weight: bold; margin: 1.17em 0; opacity: 0.8; }
              .file-preview-content.prose h6 { color: ${theme.colors.textDim}; ${headingFontCss('h6', '0.67em')} font-weight: bold; margin: 1.33em 0; }
              .file-preview-content.prose p { color: ${theme.colors.textMain}; margin: 0.5em 0; }
              .file-preview-content.prose ul, .file-preview-content.prose ol { color: ${theme.colors.textMain}; margin: 0.5em 0; padding-left: 1.5em; }
              .file-preview-content.prose li { margin: 0.25em 0; }
              .file-preview-content.prose li:has(> input[type="checkbox"]) { list-style: none; margin-left: -1.5em; }
              .file-preview-content.prose code { background-color: ${theme.colors.bgActivity}; color: ${theme.colors.textMain}; padding: 0.2em 0.4em; border-radius: 3px; font-size: 0.9em; }
              .file-preview-content.prose pre { background-color: ${theme.colors.bgActivity}; color: ${theme.colors.textMain}; padding: 1em; border-radius: 6px; overflow-x: auto; }
              .file-preview-content.prose pre code { background: none; padding: 0; }
              .file-preview-content.prose blockquote { border-left: 4px solid ${theme.colors.border}; padding-left: 1em; margin: 0.5em 0; color: ${theme.colors.textDim}; }
              .file-preview-content.prose a { color: ${theme.colors.accent}; text-decoration: underline; }
              .file-preview-content.prose hr { border: none; border-top: 2px solid ${theme.colors.border}; margin: 1em 0; }
              .file-preview-content.prose table { border-collapse: collapse; width: 100%; margin: 0.5em 0; }
              .file-preview-content.prose th, .file-preview-content.prose td { border: 1px solid ${theme.colors.border}; padding: 0.5em; text-align: left; }
              .file-preview-content.prose th { background-color: ${theme.colors.bgActivity}; font-weight: bold; }
              .file-preview-content.prose strong { font-weight: bold; }
              .file-preview-content.prose em { font-style: italic; }
              .file-preview-content.prose img { display: block; max-width: 100%; height: auto; }
            `}</style>
							<DataviewDocumentProvider value={dataviewScope}>
								<ReactMarkdown
									remarkPlugins={remarkPlugins}
									rehypePlugins={rehypePlugins}
									urlTransform={urlTransformAllowingMaestro}
									components={markdownComponents}
								>
									{markdownSource}
								</ReactMarkdown>
							</DataviewDocumentProvider>
						</div>
					) : previewTier === 'fast' && !markdownEditMode && !isImage && !isBinary ? (
						<Suspense
							fallback={<FilePreviewLoaderFallback theme={theme} label="Loading fast preview…" />}
						>
							<TextPreviewFast
								ref={textFastRef}
								content={file.content}
								language={isReadableText ? 'text' : language}
								theme={theme}
								containerRef={markdownContainerRef}
								filePath={file.path}
								fontScale={fontScale}
								baseFontPx={previewTypography.fontSize}
							/>
						</Suspense>
					) : isReadableText && !markdownEditMode ? (
						<div>
							{/* Large file truncation banner (readable text) */}
							{isContentTruncated && (
								<FilePreviewTruncationBanner
									theme={theme}
									totalLength={file.content.length}
									onLoadFull={() => setShowFullContent(true)}
								/>
							)}
							<BionifyTextBlock
								ref={markdownContainerRef}
								className="prose prose-sm max-w-none whitespace-pre-wrap break-words"
								style={{
									color: theme.colors.textMain,
									// 1em, not a fixed rem: inherits the File Preview size the
									// scroll container set inline, so the setting actually
									// changes what renders here instead of only the reading zoom.
									fontSize: `calc(1em * ${fontScale})`,
								}}
								enabled={effectiveBionifyReadingMode}
								intensity={bionifyIntensity}
								algorithm={bionifyAlgorithm}
								theme={theme}
							>
								{displayContent}
							</BionifyTextBlock>
						</div>
					) : (
						<div ref={codeContainerRef}>
							{/* Large file truncation banner */}
							{isContentTruncated && (
								<FilePreviewTruncationBanner
									theme={theme}
									totalLength={file.content.length}
									onLoadFull={() => setShowFullContent(true)}
								/>
							)}
							<Suspense
								fallback={
									<pre
										style={{
											margin: 0,
											padding: '24px',
											background: 'transparent',
											fontSize: `${CODE_BASE_FONT_PX * fontScale}px`,
											color: theme.colors.textMain,
											whiteSpace: 'pre-wrap',
										}}
									>
										{displayContent}
									</pre>
								}
							>
								<CodeSyntaxPreview
									content={displayContent}
									language={language}
									themeMode={theme.mode}
									fontSizePx={CODE_BASE_FONT_PX * fontScale}
									onContentRendered={handleCodeContentRendered}
								/>
							</Suspense>
						</div>
					)}

					{/* Table of Contents */}
					{showFloatingControls && (
						<FilePreviewToc
							theme={theme}
							tocEntries={tocEntries}
							tocWidth={tocWidth}
							showTocOverlay={showTocOverlay}
							setShowTocOverlay={setShowTocOverlay}
							scrollMarkdownToBoundary={scrollMarkdownToBoundary}
							tocButtonRef={tocButtonRef}
							tocOverlayRef={tocOverlayRef}
							isMarkdown={isMarkdown}
							markdownEditMode={markdownEditMode}
							onJumpToHeading={jumpToHeading}
							activeIndex={activeTocIndex}
						/>
					)}

					{/* Heading palette - `#` opens the same list with a fuzzy filter */}
					{showHeadingPalette && isMarkdown && !markdownEditMode && tocEntries.length > 0 && (
						<HeadingPalette
							theme={theme}
							entries={tocEntries}
							onJump={jumpToHeading}
							onClose={() => {
								setShowHeadingPalette(false);
								containerRef.current?.focus();
							}}
						/>
					)}
				</div>

				{/* Embedded chat has its own scroll area, leaving the document readable. */}
				{canChatAboutThisFile && file && (
					<DocumentChatOverlay
						theme={theme}
						path={file.path}
						sessionId={sessionId}
						open={documentChat.open}
						onOpenChange={documentChat.setOpen}
						buttonRef={documentChat.buttonRef}
						overlayRef={documentChat.overlayRef}
						shortcutHint={formatShortcutKeys(shortcuts.toggleDocumentChat?.keys ?? [])}
					/>
				)}
				{/* Review comments: inline in the editor (portals into its slots)
				    and the tray that sends them to the agent as one review. */}
				{review.portals}
				{review.tray}

				{/* Copy / save flashes are now rendered globally by <CenterFlash /> */}

				{/* Image-edit save destination modal (overwrite vs new file) */}
				{imageSaveData && file && (
					<ImageSaveModal
						theme={theme}
						fileName={file.name}
						outputExtension={editedImageExtension}
						canOverwrite={canOverwriteImage}
						fallbackFileName={imageFallbackName}
						originalExtension={originalImageExtension}
						onOverwrite={handleOverwriteImage}
						onSaveAs={handleSaveImageAs}
						onCancel={() => setImageSaveData(null)}
						isSaving={imageSaveBusy}
					/>
				)}

				{/* Unsaved Changes Confirmation Modal */}
				{showUnsavedChangesModal && (
					<Modal
						theme={theme}
						title="Unsaved Changes"
						priority={MODAL_PRIORITIES.CONFIRM}
						onClose={() => setShowUnsavedChangesModal(false)}
						width={450}
						zIndex={10000}
						portal
						headerIcon={
							<AlertTriangle className="w-5 h-5" style={{ color: theme.colors.warning }} />
						}
						initialFocusRef={cancelButtonRef}
						footer={
							<ModalFooter
								theme={theme}
								onCancel={() => setShowUnsavedChangesModal(false)}
								onConfirm={() => {
									setShowUnsavedChangesModal(false);
									onClose();
								}}
								cancelLabel="No, Stay"
								confirmLabel="Yes, Discard"
								destructive
								cancelButtonRef={cancelButtonRef}
							/>
						}
					>
						<p className="text-sm leading-relaxed" style={{ color: theme.colors.textMain }}>
							You have unsaved changes. Are you sure you want to close without saving?
						</p>
					</Modal>
				)}

				{/* Line-number gutter right-click menu. Single action: copy a
				    maestro:// deep link pointing at this exact line. */}
				{editorSelectionMenu && (
					<TerminalSelectionContextMenu
						menu={editorSelectionMenu}
						theme={theme}
						onDismiss={() => setEditorSelectionMenu(null)}
						onQuote={onQuoteSelection}
						onCopy={() => void copyEditorSelection(editorSelectionMenu.rawText)}
						onSendToAgent={
							onSendSelectionToAgent
								? (text) => onSendSelectionToAgent(text, editorSelectionMenu.sourceName)
								: undefined
						}
						onComment={
							review.enabled
								? () =>
										review.commentOnLines(
											editorSelectionMenu.startLine,
											editorSelectionMenu.endLine
										)
								: undefined
						}
						commentLabel={formatCommentOnLinesLabel(
							editorSelectionMenu.startLine,
							editorSelectionMenu.endLine
						)}
					/>
				)}
				{lineCtxMenu && (
					<ContextMenu
						x={lineCtxMenu.x}
						y={lineCtxMenu.y}
						theme={theme}
						onDismiss={() => setLineCtxMenu(null)}
						backdrop
						zIndex={50}
						minWidth="14rem"
					>
						{review.enabled && (
							<ContextMenuItem
								theme={theme}
								icon={<MessageSquarePlus className="w-3.5 h-3.5" />}
								label={formatCommentOnLinesLabel(lineCtxMenu.lineNumber, lineCtxMenu.endLine)}
								onClick={() => {
									review.commentOnLines(lineCtxMenu.lineNumber, lineCtxMenu.endLine);
									setLineCtxMenu(null);
								}}
								testId="file-preview-comment-on-line"
							/>
						)}
						<ContextMenuItem
							theme={theme}
							label={`Copy deep link to line ${lineCtxMenu.lineNumber}`}
							onClick={() => {
								copyDeepLinkToLine(lineCtxMenu.lineNumber);
								setLineCtxMenu(null);
							}}
						/>
					</ContextMenu>
				)}
			</div>
		);
	})
);
