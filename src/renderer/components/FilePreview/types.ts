import type { FileNode } from '../../types/fileTree';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';

export interface FileStats {
	size: number;
	createdAt: string;
	modifiedAt: string;
}

export interface FilePreviewProps {
	file: { name: string; content: string; path: string } | null;
	onClose: () => void;
	theme: any;
	markdownEditMode: boolean;
	setMarkdownEditMode: (value: boolean) => void;
	onSave?: (path: string, content: string) => Promise<boolean | void>;
	shortcuts: Record<string, any>;
	/** File tree for linking file references */
	fileTree?: FileNode[];
	/** Current working directory for proximity-based matching */
	cwd?: string;
	/** Callback when a file link is clicked
	 * @param path - The file path to open
	 * @param options - Options for how to open the file
	 * @param options.openInNewTab - If true, open in a new tab adjacent to current; if false, replace current tab content
	 */
	onFileClick?: (path: string, options?: FileLinkClickOptions) => void;
	/** Whether back navigation is available */
	canGoBack?: boolean;
	/** Whether forward navigation is available */
	canGoForward?: boolean;
	/** Navigate back in history */
	onNavigateBack?: () => void;
	/** Navigate forward in history */
	onNavigateForward?: () => void;
	/** Navigation history for back breadcrumbs (items before current) */
	backHistory?: { name: string; path: string; scrollTop?: number }[];
	/** Navigation history for forward breadcrumbs (items after current) */
	forwardHistory?: { name: string; path: string; scrollTop?: number }[];
	/** Navigate to a specific index in history */
	onNavigateToIndex?: (index: number) => void;
	/** Current index in history */
	currentHistoryIndex?: number;
	/** Callback to open fuzzy file search (available in preview mode, not edit mode) */
	onOpenFuzzySearch?: () => void;
	/** Callback to track shortcut usage for keyboard mastery */
	onShortcutUsed?: (shortcutId: string) => void;
	/** Whether GitHub CLI is available for gist publishing */
	ghCliAvailable?: boolean;
	/** Callback to open gist publish modal */
	onPublishGist?: () => void;
	/** Whether this file has been published as a gist */
	hasGist?: boolean;
	/** Callback to open Document Graph focused on this file */
	onOpenInGraph?: () => void;
	/**
	 * Callback to open the current file in a new Maestro browser tab. Wired only
	 * for HTML files - the sandboxed preview iframe can't run JS-heavy local
	 * dashboards, but the full webview can.
	 */
	onOpenInBrowser?: () => void;
	/**
	 * "Send to Agent" on an editor selection: opens the Send-to-Agent modal with
	 * the passage (path, line range, and the text in a code fence).
	 * `sourceName` labels it there, e.g. `app.ts:12-30`.
	 */
	onSendSelectionToAgent?: (text: string, sourceName: string) => void;
	/** "Quote in Message" on an editor selection: quotes it into the agent's composer. */
	onQuoteSelection?: (text: string) => void;
	/**
	 * The agent this file tab belongs to. Turns on line review comments
	 * ("Comment on line" on the right-click menu, the Review tray): the review
	 * is sent to this agent. Omit to leave the preview without them.
	 */
	reviewSessionId?: string;
	/** SSH remote ID for remote file operations */
	sshRemoteId?: string;
	/**
	 * The agent that owns the file. Dataview blocks need it to pick the vault
	 * root and host (D7); without it the preview renders them as plain code.
	 */
	sessionId?: string;
	/** Current edit content (used for file tab persistence) - if provided, overrides internal state */
	externalEditContent?: string;
	/** Callback when edit content changes (used for file tab persistence) */
	onEditContentChange?: (content: string) => void;
	/** Initial scroll position to restore (used for file tab persistence) */
	initialScrollTop?: number;
	/** Callback when scroll position changes (used for file tab persistence) */
	onScrollPositionChange?: (scrollTop: number) => void;
	/** Initial search query to restore (used for file tab persistence) */
	initialSearchQuery?: string;
	/** Callback when search query changes (used for file tab persistence) */
	onSearchQueryChange?: (query: string) => void;
	/** When true, disables click-outside-to-close and layer registration (for tab-based rendering) */
	isTabMode?: boolean;
	/** Timestamp (ms) when file was last modified on disk - used for change detection polling */
	lastModified?: number;
	/** Callback to reload file content from disk (called when user clicks Reload in the change banner) */
	onReloadFile?: () => void;
	/**
	 * Per-tab preview tier override. When set, the FilePreview forces this
	 * tier regardless of file size. When undefined, the auto-picker decides.
	 */
	previewTierOverride?: 'rich' | 'fast' | 'giant';
	/**
	 * Callback fired when the user picks a tier in the override chip.
	 * Passing `undefined` returns the file to auto-tier mode.
	 */
	onPreviewTierChange?: (tier: 'rich' | 'fast' | 'giant' | undefined) => void;
	/**
	 * For HTML files only: when true, FilePreview swaps the source view for an
	 * embedded iframe rendering of the HTML. Defaults to false (source view).
	 */
	htmlRenderMode?: boolean;
	/** Setter for the HTML render toggle. Persisted per-tab via the tab store. */
	onHtmlRenderModeChange?: (value: boolean) => void;
	/** 1-based line that the editor should jump to on next render. Set by
	 *  maestro://file/...#L<n> deep links and consumed exactly once. */
	pendingScrollToLine?: number;
	/** Called after FilePreview has scrolled to pendingScrollToLine so the
	 *  caller can clear it (otherwise we'd re-jump every render). */
	onPendingScrollToLineConsumed?: () => void;
	/**
	 * Whether the floating controls over the content (font zoom, Table of
	 * Contents) are drawn. Defaults to true. A tiled pane passes its focus state
	 * so only the focused document shows them and the background tiles stay
	 * clean; the controls come back the moment the pane takes focus.
	 */
	showFloatingControls?: boolean;
	/** Slug of the heading to land on once the document renders. Set by links
	 *  that name one (`[[Note#Heading]]`) and consumed exactly once. */
	pendingScrollToHeading?: string;
	/** Called once the heading jump is spent, landed or not, so the caller can
	 *  clear it. */
	onPendingScrollToHeadingConsumed?: () => void;
}

export interface FilePreviewHandle {
	focus: () => void;
}

/**
 * Re-exported from the shared TOC library so existing File Preview imports keep
 * working. The canonical definition lives in `components/Toc/types` because
 * Director's Notes builds entries of the same shape.
 */
export type { TocEntry } from '../Toc/types';
