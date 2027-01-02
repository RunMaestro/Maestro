/**
 * Markdown - the single, unified react-markdown renderer for the desktop app.
 *
 * One component, selected by `preset`, replaces the previously separate chat
 * renderer, document factory wiring, and release-notes render paths (the
 * wizard conversation renders through the chat preset). It owns the shared
 * responsibilities (preprocess -> plugins -> components -> ReactMarkdown, plus
 * chat context-menu state) while delegating
 * element rendering to per-preset component maps that share the same leaf
 * modules (links, inline code, code fences, image loader).
 *
 * The chat preset is the historical MarkdownRenderer; `MarkdownRenderer` is now
 * a thin wrapper around `<Markdown preset="chat">`.
 */

import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Pluggable, PluggableList } from 'unified';

let katexCssPromise: Promise<unknown> | null = null;
function ensureKatexCss(): void {
	if (katexCssPromise) return;
	katexCssPromise = import('katex/dist/katex.min.css').catch(() => {
		katexCssPromise = null;
	});
}
import type { Theme } from '../../types';
import type { FileNode } from '../../types/fileTree';
import { buildFileTreeIndices } from '../../utils/remarkFileLinks';
import { urlTransformAllowingMaestro } from '../../utils/markdownUrlTransform';
import { getHomeDir, getHomeDirAsync } from '../../utils/homeDir';
import { usePathExistence } from '../../hooks/utils/usePathExistence';
import { copyTextWithFlash } from '../../utils/inlineCodeCopy';
import {
	createMarkdownComponents,
	createReleaseNotesMarkdownComponents,
	type MarkdownComponentsOptions,
} from '../../utils/markdownConfig';
import { LinkContextMenu, type LinkContextMenuState } from '../LinkContextMenu';
import { FileContextMenu, type FileContextMenuState } from '../FileContextMenu';
import { remarkStripHtmlComments } from '../../../shared/remarkStripHtmlComments';
import { buildMarkdownPlugins, getLoadedRehypeKatex, loadRehypeKatex } from './plugins';
import { preprocessMarkdown } from './preprocess';
import { createChatMarkdownComponents } from './chatComponents';
import { writeRenderedChatSelectionToClipboard } from './renderedCopy';
import type { MarkdownPreset } from './config';
import { useMarkdownDataview } from './useMarkdownDataview';
import type { FileLinkClickOptions } from '../../utils/fileLinks/clickOptions';

export interface MarkdownProps {
	/** The markdown content to render. */
	content: string;
	/** The current theme. */
	theme: Theme;
	/** Which rendering surface this is. Defaults to 'chat'. */
	preset?: MarkdownPreset;
	/** Additional className for the chat preset's prose container. */
	className?: string;

	// --- File linking (chat + document) ---
	/** File tree for validating + linking relative file references. */
	fileTree?: FileNode[];
	/** Current working directory for proximity-based matching. */
	cwd?: string;
	/** Project root absolute path - converts absolute paths to relative. */
	projectRoot?: string;
	/** Callback when an internal file link is clicked. */
	onFileClick?: (path: string, options?: FileLinkClickOptions) => void;
	/** SSH remote ID for remote file/image operations. */
	sshRemoteId?: string;

	// --- Bionify reading mode (chat + document) ---
	enableBionifyReadingMode?: boolean;
	bionifyIntensity?: number;
	bionifyAlgorithm?: string;

	// --- Chat preset ---
	/** Copy callback for code-fence copy buttons. Defaults to clipboard write + center flash. */
	onCopy?: (text: string) => void;
	/** Allow raw HTML passthrough via rehype-raw (DOMPurify-sanitized). */
	allowRawHtml?: boolean;
	/** Treat single newlines as hard line breaks (#622). */
	chatLineBreaks?: boolean;
	/** Render `$...$` / `$$...$$` as KaTeX math (#622). */
	chatMath?: boolean;
	/**
	 * Chip-render Codex's assistant directives (`:codex-followup[...]{...}`).
	 * Ignored outside the chat preset - an authored document that contains the
	 * syntax is quoting it, not offering it. Set this only for Codex agents.
	 */
	codexDirectives?: boolean;
	/**
	 * Which conversation a clicked `:codex-followup` chip belongs to. Chat preset
	 * only. Absent leaves the chips inert - `codexDirectives` decides whether the
	 * syntax is parsed, this decides whether there is a control to press.
	 */
	codexFollowup?: { sessionId: string; tabId: string };
	/**
	 * Which conversation a shell fence's Run button belongs to. Chat preset only.
	 * Absent leaves shell fences without a Run button.
	 */
	commandRun?: { sessionId: string; tabId: string };
	/**
	 * Chat preset only. Draw a placeholder instead of loading any image, for text
	 * from someone outside this computer (a Sketch Book guest).
	 */
	blockImages?: boolean;

	// --- Document preset ---
	/** Render YAML frontmatter as a table. Defaults to true for document. */
	frontmatter?: boolean;
	/** Custom image renderer (e.g. AutoRun's AttachmentImage, FilePreview's MarkdownImage). */
	imageRenderer?: React.ComponentType<{ src?: string; alt?: string }>;
	/** Custom per-language block renderers (e.g. mermaid). */
	customLanguageRenderers?: Record<string, React.ComponentType<{ code: string; theme: Theme }>>;
	/** External link click handler (document). */
	onExternalLinkClick?: (href: string, options?: { ctrlKey?: boolean }) => void;
	/** Anchor (#section) click handler (document). */
	onAnchorClick?: (anchorId: string) => void;
	/** Container ref for in-component anchor scrolling (document). */
	containerRef?: React.RefObject<HTMLElement>;
	/** Search highlighting options (document). */
	searchHighlight?: MarkdownComponentsOptions['searchHighlight'];
	/** Style overrides for syntax-highlighted code blocks (document). */
	codeBlockStyle?: MarkdownComponentsOptions['codeBlockStyle'];
	/** Extra remark plugins appended after the standard stack (e.g. remarkHighlight). */
	extraRemarkPlugins?: PluggableList;
	/** Extra rehype plugins appended after the standard stack (e.g. rehype-slug). */
	extraRehypePlugins?: PluggableList;
}

// Release notes get no GFM and no frontmatter, but they still must not show
// their own HTML comments: without rehype-raw, react-markdown renders raw HTML
// as visible text. See `remarkStripHtmlComments`.
const RELEASE_NOTES_PLUGINS: PluggableList = [remarkStripHtmlComments];

export const Markdown = memo(function Markdown({
	content,
	theme,
	preset = 'chat',
	className = '',
	fileTree,
	cwd,
	projectRoot,
	onFileClick,
	sshRemoteId,
	enableBionifyReadingMode = false,
	bionifyIntensity,
	bionifyAlgorithm,
	onCopy,
	allowRawHtml,
	chatLineBreaks = false,
	chatMath = false,
	codexDirectives = false,
	codexFollowup,
	commandRun,
	blockImages = false,
	frontmatter = true,
	imageRenderer,
	customLanguageRenderers,
	onExternalLinkClick,
	onAnchorClick,
	containerRef,
	searchHighlight,
	codeBlockStyle,
	extraRemarkPlugins,
	extraRehypePlugins,
}: MarkdownProps) {
	const isChat = preset === 'chat';

	// Preprocess: link-space fix always; chat math normalization for chat.
	// Raw-HTML sanitization happens downstream at the HAST level (rehype-sanitize).
	const processedContent = useMemo(
		() => preprocessMarkdown(content, { chatMath: isChat ? chatMath : false }),
		[content, isChat, chatMath]
	);

	// Fast content-feature gates: skip heavy remark/rehype passes (KaTeX math,
	// YAML frontmatter, alert callouts, mention chips) when the message text
	// does not contain their syntax tokens. Raw HTML gating happens cleanly at
	// the HAST level inside `rehypeRawAndSanitizeIfNeeded` so TS generics / JSX
	// inside code fences never false-positive or churn `rehypePlugins`.
	const hasMath = useMemo(
		() => Boolean(isChat && chatMath && processedContent.includes('$$')),
		[isChat, chatMath, processedContent]
	);
	const hasFrontmatter = frontmatter && processedContent.replace(/^\uFEFF/, '').startsWith('---');
	const hasAlerts =
		processedContent.includes('[!') ||
		(processedContent.includes('&') &&
			/(?:&#0*91;|&#x0*5b;|&lbrack;|&lsqb;|\[)(?:&#0*33;|&#x0*21;|&excl;|!)/i.test(
				processedContent
			));
	const hasMentions =
		isChat &&
		(processedContent.includes('@') ||
			(processedContent.includes('&') && /(?:&#0*64;|&#x0*40;|&commat;)/i.test(processedContent)));
	const hasCodexDirectives =
		isChat &&
		codexDirectives &&
		(processedContent.includes(':') || processedContent.includes('\uE200'));

	const [katexPlugin, setKatexPlugin] = useState<Pluggable | null>(getLoadedRehypeKatex);

	useEffect(() => {
		if (!hasMath) return;
		ensureKatexCss();
		if (katexPlugin) return;
		let cancelled = false;
		void loadRehypeKatex().then((plugin) => {
			if (!cancelled && plugin) {
				setKatexPlugin(() => plugin);
			}
		});
		return () => {
			cancelled = true;
		};
	}, [hasMath, katexPlugin]);

	// Chat surfaces render sanitized raw HTML (inline SVG, etc.) by default so
	// agents can show diagrams and illustrations, not just a terminal's worth of
	// text. Sanitization happens at the HAST level via rehypeRawAndSanitizeIfNeeded.
	// Other presets stay opt-in. An explicit prop always wins over the per-preset default.
	const effectiveAllowRawHtml = allowRawHtml ?? isChat;

	// Resolve homeDir for tilde path expansion (module-level cache, fetched once).
	const [homeDir, setHomeDir] = useState<string | undefined>(getHomeDir);
	useEffect(() => {
		if (!homeDir) {
			getHomeDirAsync()?.then(setHomeDir);
		}
	}, [homeDir]);

	// Answers "does this path exist?" for a link whose extent had to be guessed,
	// on whichever machine the agent runs on.
	const pathExists = usePathExistence(sshRemoteId);

	// Memoize file tree indices to avoid O(n) traversal on every render.
	const fileTreeIndices = useMemo(() => {
		if (fileTree && fileTree.length > 0) {
			return buildFileTreeIndices(fileTree);
		}
		return null;
	}, [fileTree]);

	// The followup context is an object, and a call site that builds it inline
	// hands us a new identity on every render - which would invalidate the
	// `components` memo below and re-run react-markdown's entire parse each time
	// (#1180). Depending on the two strings instead makes the memo hold however
	// the caller spells the prop.
	const followupSessionId = codexFollowup?.sessionId;
	const followupTabId = codexFollowup?.tabId;
	const chatFollowup = useMemo(
		() =>
			followupSessionId && followupTabId
				? { sessionId: followupSessionId, tabId: followupTabId }
				: undefined,
		[followupSessionId, followupTabId]
	);

	// Same identity rule as the followup context above.
	const runSessionId = commandRun?.sessionId;
	const runTabId = commandRun?.tabId;
	const chatCommandRun = useMemo(
		() => (runSessionId && runTabId ? { sessionId: runSessionId, tabId: runTabId } : undefined),
		[runSessionId, runTabId]
	);

	// Dataview fences and inline queries, for markdown that belongs to an agent
	// (`DataviewSourceProvider`). Null everywhere else.
	const dataview = useMarkdownDataview({
		content,
		onFileClick,
		sshRemoteId,
		noteEmbeds: preset === 'document',
	});
	const dataviewSurface = dataview?.surface;
	const noteEmbeds = preset === 'document' && Boolean(dataview?.scope.filePath);

	// Right-click context menus (chat only).
	const [linkMenu, setLinkMenu] = useState<LinkContextMenuState | null>(null);
	const dismissLinkMenu = useCallback(() => setLinkMenu(null), []);
	const [fileMenu, setFileMenu] = useState<FileContextMenuState | null>(null);
	const dismissFileMenu = useCallback(() => setFileMenu(null), []);

	// Build the remark/rehype plugin stack per preset.
	const { remarkPlugins, rehypePlugins } = useMemo(() => {
		// Release notes render plain CommonMark (no GFM, no frontmatter) - preserved.
		if (preset === 'release-notes') {
			return { remarkPlugins: RELEASE_NOTES_PLUGINS, rehypePlugins: undefined };
		}
		return buildMarkdownPlugins({
			frontmatter: hasFrontmatter,
			alerts: hasAlerts,
			chatLineBreaks: isChat ? chatLineBreaks : false,
			chatMath: hasMath,
			rehypeKatexPlugin: hasMath ? katexPlugin : null,
			// Auto Run marker pills are a DOCUMENT affordance: the document directs a
			// run, so a marker in it is live configuration worth showing. A chat
			// message only ever describes one.
			autorunMarkers: preset === 'document',
			// The mirror image: a Codex directive is live only where an agent just
			// said it. A document or a release note renders text somebody
			// authored, where the same string is content.
			codexDirectives: hasCodexDirectives,
			dataview: dataviewSurface !== undefined,
			noteEmbeds,
			allowRawHtml: effectiveAllowRawHtml,
			fileLinks: { indices: fileTreeIndices, cwd, projectRoot, homeDir, pathExists },
			mentionChips: hasMentions,
			extraRemarkPlugins,
			extraRehypePlugins,
		});
	}, [
		preset,
		hasFrontmatter,
		hasAlerts,
		isChat,
		chatLineBreaks,
		hasMath,
		katexPlugin,
		hasCodexDirectives,
		dataviewSurface,
		noteEmbeds,
		effectiveAllowRawHtml,
		fileTreeIndices,
		cwd,
		projectRoot,
		homeDir,
		pathExists,
		hasMentions,
		extraRemarkPlugins,
		extraRehypePlugins,
	]);

	// Build the component map per preset (all share the leaf modules).
	const components = useMemo(() => {
		switch (preset) {
			case 'chat':
				return createChatMarkdownComponents({
					theme,
					onCopy: onCopy ?? copyTextWithFlash,
					onFileClick,
					projectRoot,
					sshRemoteId,
					enableBionifyReadingMode,
					bionifyIntensity,
					bionifyAlgorithm,
					onLinkContextMenu: (e, url) => setLinkMenu({ x: e.clientX, y: e.clientY, url }),
					onFileContextMenu: (e, absPath, fileName) =>
						setFileMenu({ x: e.clientX, y: e.clientY, filePath: absPath, fileName }),
					codexFollowup: chatFollowup,
					commandRun: chatCommandRun,
					blockImages,
					languageRenderers: dataviewSurface?.DATAVIEW_CHAT_LANGUAGE_RENDERERS,
					renderInlineCode: dataviewSurface?.dataviewInlineCodeRenderer(theme, true),
				});
			case 'release-notes':
				return createReleaseNotesMarkdownComponents(theme);
			case 'document':
			default:
				return createMarkdownComponents({
					theme,
					imageRenderer,
					customLanguageRenderers: dataviewSurface
						? dataviewSurface.withDataviewLanguageRenderers(customLanguageRenderers ?? {}, true)
						: customLanguageRenderers,
					renderInlineCode: dataviewSurface?.dataviewInlineCodeRenderer(theme, true),
					onFileClick,
					onExternalLinkClick,
					onAnchorClick,
					containerRef,
					searchHighlight,
					codeBlockStyle,
					enableBionifyReadingMode,
					bionifyIntensity,
					bionifyAlgorithm,
				});
		}
	}, [
		preset,
		theme,
		onCopy,
		onFileClick,
		projectRoot,
		sshRemoteId,
		enableBionifyReadingMode,
		bionifyIntensity,
		bionifyAlgorithm,
		imageRenderer,
		customLanguageRenderers,
		onExternalLinkClick,
		onAnchorClick,
		containerRef,
		searchHighlight,
		codeBlockStyle,
		chatFollowup,
		chatCommandRun,
		blockImages,
		dataviewSurface,
	]);

	// Memoize the ReactMarkdown element: react-markdown re-runs the full remark+
	// rehype parse/runSync on every render (no internal memoization), so without
	// this a re-render with referentially-stable inputs still re-parses the whole
	// message. Keyed on the already-memoized plugin arrays, components, and
	// content (urlTransform is a module constant). (#1180)
	const rendered = useMemo(
		() => (
			<ReactMarkdown
				remarkPlugins={remarkPlugins}
				rehypePlugins={rehypePlugins}
				urlTransform={urlTransformAllowingMaestro}
				components={components}
			>
				{processedContent}
			</ReactMarkdown>
		),
		[remarkPlugins, rehypePlugins, components, processedContent]
	);

	const markdown = dataview ? (
		<dataview.surface.DataviewDocumentProvider value={dataview.scope}>
			{rendered}
		</dataview.surface.DataviewDocumentProvider>
	) : (
		rendered
	);

	// Chat owns its prose container + context menus. Other presets render bare so
	// callers keep their own scoped prose containers.
	if (!isChat) {
		return markdown;
	}

	return (
		<div
			// No text-sm: Tailwind pins that to a fixed 0.875rem, which would
			// override the chat surface's font size (set inline by the container
			// that owns it, e.g. GroupChatMessages) instead of inheriting it, and
			// make the Settings -> Display -> AI Chat size row a no-op for chat
			// prose. `prose-sm` alone still keeps the tighter chat spacing.
			// whitespace-normal: some callers (the Thinking block, collapsed AI
			// messages) sit inside a `whitespace-pre-wrap` box for their raw-text
			// branch. Inherited, that turns the "\n" text nodes react-markdown
			// emits between table/list elements into visible blank lines (#1726).
			// Line breaks the user wrote are already <br>s via chatLineBreaks, and
			// code fences set their own white-space.
			className={`prose prose-sm max-w-none whitespace-normal break-words ${className}`}
			style={{ color: theme.colors.textMain, lineHeight: 1.4, paddingLeft: '0.5em' }}
			onCopy={(event) => {
				writeRenderedChatSelectionToClipboard(event.nativeEvent, event.currentTarget);
			}}
		>
			{markdown}
			{linkMenu && <LinkContextMenu menu={linkMenu} theme={theme} onDismiss={dismissLinkMenu} />}
			{fileMenu && (
				<FileContextMenu
					menu={fileMenu}
					theme={theme}
					onDismiss={dismissFileMenu}
					onPreview={onFileClick}
					projectRoot={projectRoot}
					sshRemoteId={sshRemoteId}
				/>
			)}
		</div>
	);
});

Markdown.displayName = 'Markdown';
