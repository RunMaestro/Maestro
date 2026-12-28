/**
 * MarkdownLink - the single anchor (`<a>`) renderer shared by every markdown
 * surface. It unifies the previously-divergent link handlers from the chat
 * renderer and the document factory, with per-surface differences expressed as
 * explicit behavior flags so no surface regresses.
 *
 * Supported targets (gated by config/behavior):
 *   - `maestro-file://` / `data-maestro-file`  -> onFileClick
 *   - `maestro://`                              -> openMaestroLink (always)
 *   - `#anchor`                                 -> onAnchorClick / scroll (behavior.anchors)
 *   - `http(s)://` / `file://` / `git@`         -> inline open (behavior.directExternal, chat).
 *     A `file://` target Maestro can render itself (JSON, text, source, media)
 *     goes to onFileClick instead of the OS, so it lands in the preview tab or
 *     the player; only OS-owned types are handed off - see `openFileUrl`.
 *   - `http(s)://` / `mailto:`                  -> onExternalLinkClick (doc)
 *   - relative path                             -> onFileClick (behavior.relativeAsFile, doc)
 *
 * Right-click context menus (chat) are opt-in via the onLinkContextMenu /
 * onFileContextMenu callbacks; when omitted, no context-menu handler is attached.
 * Both `maestro-file://` and `file://` targets go to onFileContextMenu - being
 * outside the project root changes the href scheme, not the fact that it is a file.
 */

import React from 'react';
import type { Theme } from '../../../types';
import { openUrl } from '../../../utils/openUrl';
import { splitLinkFragment } from '../../../utils/fileLinks/wikiReference';
import { fileUrlToPath, openFileUrl } from '../../../utils/openFileUrl';
import { openMaestroLink } from '../../../utils/openMaestroLink';
import { RenderedMentionChip } from './RenderedMentionChip';
import { parseConcertoHref, flashConcertoTarget } from '../../../utils/concertoLinks';
import { notifyToast } from '../../../stores/notificationStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { isWebUrl } from '../../../../shared/urlRoutingHint';
import { getBasename, isAbsolutePath } from '../../../../shared/formatters';
import type { FileLinkClickOptions } from '../../../utils/fileLinks/clickOptions';

export interface MarkdownLinkBehavior {
	/** Chat: handle http/file/git destinations inline via openUrl/openPath. */
	directExternal?: boolean;
	/** Doc: route `#anchor` links to onAnchorClick / in-container scroll. */
	anchors?: boolean;
	/** Doc: treat unmatched relative hrefs as file clicks. */
	relativeAsFile?: boolean;
	/**
	 * Pass `{ openInNewTab }` to onFileClick for `maestro-file://` links (doc).
	 * Chat omits it to preserve its historical single-argument call shape. A
	 * link that names a heading passes `{ heading }` on every surface.
	 */
	fileClickOptions?: boolean;
}

export interface MarkdownLinkConfig {
	theme: Theme;
	/** Link text color slot. Chat uses accentText (legible on tinted bubbles); doc uses accent. */
	linkColor?: 'accent' | 'accentText';
	/** Project root for resolving relative file paths to absolute (context menu). */
	projectRoot?: string;
	onFileClick?: (filePath: string, options?: FileLinkClickOptions) => void;
	onExternalLinkClick?: (href: string, options?: { ctrlKey?: boolean }) => void;
	onAnchorClick?: (anchorId: string) => void;
	/** Container for in-component anchor scrolling (falls back to document). */
	containerRef?: React.RefObject<HTMLElement>;
	/** Right-click on an external/maestro link. When set, attaches a context handler. */
	onLinkContextMenu?: (e: React.MouseEvent, url: string) => void;
	/** Right-click on a file link. Receives the resolved absolute path + file name. */
	onFileContextMenu?: (e: React.MouseEvent, absPath: string, fileName: string) => void;
	behavior?: MarkdownLinkBehavior;
}

/** Convert a `git@host:user/repo(.git)` SSH URL to an https URL, else return as-is. */
function gitToHttps(href: string): string {
	return href.startsWith('git@')
		? href
				.replace(/^git@/, 'https://')
				.replace(/:([^/])/, '/$1')
				.replace(/\.git$/, '')
		: href;
}

/**
 * Build the react-markdown `a` component for the given config. Returned as a
 * factory (not a component) because react-markdown calls components positionally
 * and we need the per-surface config closed over.
 */
export function createMarkdownLink(config: MarkdownLinkConfig) {
	const {
		theme,
		linkColor = 'accent',
		projectRoot,
		onFileClick,
		onExternalLinkClick,
		onAnchorClick,
		containerRef,
		onLinkContextMenu,
		onFileContextMenu,
		behavior = {},
	} = config;

	const color = linkColor === 'accentText' ? theme.colors.accentText : theme.colors.accent;
	const hasContextMenu = Boolean(onLinkContextMenu || onFileContextMenu);

	return function MarkdownLink({ node: _node, href, children, ...props }: any) {
		// Mention chips (remarkMentionChips) ride in as link nodes tagged with
		// data-mention-kind. Detect them first and hand off to the chip renderer
		// so they render as chips, not anchors. File chips still carry
		// data-maestro-file, so this branch MUST run before the file-link check.
		const mentionKind = props['data-mention-kind'] as 'file' | 'agent' | undefined;
		if (mentionKind === 'file' || mentionKind === 'agent') {
			return React.createElement(RenderedMentionChip, {
				kind: mentionKind,
				theme,
				filePath: props['data-maestro-file'] as string | undefined,
				extension: props['data-mention-ext'] as string | undefined,
				agentName: props['data-mention-name'] as string | undefined,
				onFileClick,
			});
		}

		// Concerto "point" links: `maestro://concerto/<movement|cadenza>/<id>`.
		// Render as an inline chip that flashes/focuses the referenced view, so an
		// agent's chat can point at a Movement/Cadenza instead of re-typing it.
		const concertoTarget = parseConcertoHref(href);
		if (concertoTarget) {
			// With the Concerto Encore Feature off the link is plain text: no chip,
			// no click handler, nothing that names the disabled feature. Read at
			// render (not subscribed) because react-markdown and the tests call
			// this positionally; the next message render picks up a flag change.
			if (useSettingsStore.getState().encoreFeatures?.concerto !== true) {
				return React.createElement(React.Fragment, null, children);
			}
			const notifyUnavailable = () =>
				notifyToast({
					color: 'orange',
					title: 'Concerto unavailable',
					message: `The ${concertoTarget.surface} "${concertoTarget.id}" is no longer available. Ask the agent to recreate it.`,
				});
			return React.createElement(
				'button',
				{
					type: 'button',
					onClick: (e: React.MouseEvent) => {
						e.preventDefault();
						e.stopPropagation();
						void flashConcertoTarget(href).then((opened) => {
							if (!opened) notifyUnavailable();
						}, notifyUnavailable);
					},
					title: `Show the ${concertoTarget.surface} "${concertoTarget.id}"`,
					className:
						'inline-flex items-center gap-1 px-1.5 py-px rounded align-baseline text-[0.92em] font-medium',
					style: {
						color: theme.colors.accentText ?? theme.colors.accent,
						backgroundColor: `${theme.colors.accent}22`,
						border: `1px solid ${theme.colors.accent}55`,
						cursor: 'pointer',
					},
				},
				'◉ ',
				children
			);
		}

		// Check for maestro-file:// protocol OR data-maestro-file attribute
		// (data attribute is the fallback when rehype strips custom protocols).
		const dataFilePath = props['data-maestro-file'] as string | undefined;
		const isMaestroFile = href?.startsWith('maestro-file://') || !!dataFilePath;
		const filePath =
			dataFilePath ??
			(href?.startsWith('maestro-file://') ? href.replace('maestro-file://', '') : null);
		const heading = props['data-maestro-heading'] as string | undefined;
		const isAnchorLink = Boolean(href && href.startsWith('#'));

		const handleClick = (e: React.MouseEvent) => {
			e.preventDefault();
			const openInNewTab = e.metaKey || e.ctrlKey;

			if (isMaestroFile && filePath && onFileClick) {
				const options: FileLinkClickOptions = {
					...(behavior.fileClickOptions ? { openInNewTab } : {}),
					...(heading ? { heading } : {}),
				};
				if (Object.keys(options).length > 0) onFileClick(filePath, options);
				else onFileClick(filePath);
				return;
			}
			if (!href) return;

			if (href.startsWith('maestro://')) {
				openMaestroLink(href);
				return;
			}

			if (behavior.anchors && isAnchorLink) {
				const anchorId = href.slice(1);
				if (onAnchorClick) {
					onAnchorClick(anchorId);
				} else {
					const target = containerRef?.current
						? containerRef.current.querySelector(`#${CSS.escape(anchorId)}`)
						: document.getElementById(anchorId);
					if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
				}
				return;
			}

			if (behavior.directExternal) {
				// Chat: open http/https via openUrl; file:// via openFileUrl (which
				// keeps anything Maestro can render in the preview tab or its own
				// player rather than handing it to the OS); attempt
				// git@host:user/repo -> https conversion for anything else.
				// `metaKey || ctrlKey`: on macOS Cmd-click sets metaKey, so translate
				// it to the same ctrlKey inversion openUrl expects (#1060).
				if (openFileUrl(href, onFileClick)) return;

				if (isWebUrl(href)) {
					openUrl(href, { ctrlKey: e.metaKey || e.ctrlKey });
				} else {
					// gitToHttps is a pure string transform (no throw); convert and open
					// only if it produced an http(s) URL.
					const converted = gitToHttps(href);
					if (/^https?:\/\//.test(converted)) {
						openUrl(converted, { ctrlKey: e.metaKey || e.ctrlKey });
					}
				}
				return;
			}

			// Doc: route external links through the caller's callback.
			if (onExternalLinkClick && (isWebUrl(href) || /^mailto:/.test(href))) {
				onExternalLinkClick(href, { ctrlKey: e.metaKey || e.ctrlKey });
				return;
			}

			// Doc: treat remaining relative paths (e.g. LICENSE, ./README.md) as file links.
			if (
				behavior.relativeAsFile &&
				onFileClick &&
				!href.startsWith('mailto:') &&
				!isWebUrl(href)
			) {
				const split = splitLinkFragment(href);
				onFileClick(split?.path ?? href, {
					openInNewTab,
					...(split?.heading ? { heading: split.heading } : {}),
				});
			}
		};

		const handleContextMenu = hasContextMenu
			? (e: React.MouseEvent) => {
					// A path OUTSIDE the project root arrives as `file://` rather than
					// `maestro-file://` (see remarkFileLinks / markdownItAdapter), but it
					// is still a file: it wants Copy Path and Reveal, not the browser
					// actions the link menu offers.
					const externalFilePath = href ? fileUrlToPath(href) : null;
					const targetPath = isMaestroFile ? filePath : externalFilePath;
					if (targetPath && onFileContextMenu) {
						e.preventDefault();
						e.stopPropagation();
						// Resolve to absolute path for file operations. A Windows drive
						// path (`D:/a.png`, from `file:///D:/a.png`) is already absolute.
						// Under a POSIX project root a leading `\` is part of a file name,
						// not a root, so only `/` and a drive letter count as absolute.
						const isAbsolute = projectRoot?.startsWith('/')
							? targetPath.startsWith('/') || /^[a-zA-Z]:[/\\]/.test(targetPath)
							: isAbsolutePath(targetPath);
						const absPath = isAbsolute
							? targetPath
							: projectRoot
								? `${projectRoot}/${targetPath}`
								: targetPath;
						const fileName = getBasename(targetPath) || targetPath;
						onFileContextMenu(e, absPath, fileName);
					} else if (href && onLinkContextMenu) {
						e.preventDefault();
						e.stopPropagation();
						onLinkContextMenu(e, href);
					}
				}
			: undefined;

		return React.createElement(
			'a',
			{
				href,
				...props,
				onClick: handleClick,
				onContextMenu: handleContextMenu,
				style: { color, textDecoration: 'underline', cursor: 'pointer' },
			},
			children
		);
	};
}
