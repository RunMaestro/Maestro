/**
 * LocalImage - loads local images referenced from markdown via IPC.
 *
 * Extracted from MarkdownRenderer so the unified renderer and any future
 * surface can share the same loader + module-level cache. Resolves `file://`
 * and bare file paths through `window.maestro.fs.readFile`; HTTP(S) and data
 * URLs render immediately. The cache prevents flicker when react-markdown
 * rebuilds the component tree during streaming. A loaded image opens in the
 * full-screen pan/zoom viewer on click or from its hover expand button.
 */

import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { Spinner } from '../../ui/Spinner';
import { safeDecodeURIComponent } from '../../../../shared/stringUtils';
import { isMediaStreamUrl } from '../../../../shared/mediaTypes';
import { fileUrlToPath } from '../../../utils/openFileUrl';
import type { Theme } from '../../../types';
import { ExpandToViewerButton } from '../../ZoomViewer/ExpandToViewerButton';
import { openZoomViewer } from '../../ZoomViewer/zoomViewerStore';

// Module-level LRU cache for local images to prevent flicker on re-render.
// Bounded by both entry count AND total byte budget so large base64
// screenshots cannot accumulate unboundedly in renderer RAM.
const MAX_CACHED_IMAGES = 128;
const MAX_CACHED_IMAGE_BYTES = 48 * 1024 * 1024;
const localImageCache = new Map<string, string>();
let localImageCacheBytes = 0;

function cacheLocalImage(filePath: string, dataUrl: string): void {
	// Skip caching lightweight `maestro-media://` URLs: Chromium's native cache
	// handles them without holding entries in a V8 map.
	if (isMediaStreamUrl(dataUrl)) return;
	const existing = localImageCache.get(filePath);
	if (existing !== undefined) {
		localImageCacheBytes -= existing.length;
		localImageCache.delete(filePath);
	}
	// Do not pin single giant images beyond half the total budget.
	if (dataUrl.length > MAX_CACHED_IMAGE_BYTES / 2) return;
	while (
		localImageCache.size >= MAX_CACHED_IMAGES ||
		localImageCacheBytes + dataUrl.length > MAX_CACHED_IMAGE_BYTES
	) {
		const oldest = localImageCache.entries().next().value as [string, string] | undefined;
		if (!oldest) break;
		localImageCache.delete(oldest[0]);
		localImageCacheBytes -= oldest[1].length;
	}
	localImageCache.set(filePath, dataUrl);
	localImageCacheBytes += dataUrl.length;
}

/**
 * Turn a markdown image `src` into the on-disk path to hand `fs.readFile`.
 *
 * Percent-decoding is NOT optional and NOT limited to `file://`: mdast-util-to-hast
 * runs every destination through `normalizeUri`, so `![x](</a/Prop Firm/x.png>)`
 * reaches this component as `/a/Prop%20Firm/x.png`. Reading that literal string is
 * an ENOENT, which the loader reports as a broken image for a file that is right
 * there. Any path with a space, a `#`, or a non-ASCII character hits it.
 *
 * A `file://` URL goes through `fileUrlToPath`, which also drops the slash a
 * Windows URL puts before its drive (`file:///D:/a.png` reads `D:/a.png`).
 */
export function resolveLocalImagePath(src: string): string {
	return fileUrlToPath(src) ?? safeDecodeURIComponent(src);
}

export interface LocalImageProps {
	src?: string;
	alt?: string;
	theme: Theme;
	/** Optional width in pixels (from `![[image|300]]` syntax) */
	width?: number;
	/** Optional maximum height for compact surfaces such as Cadenza cards. */
	maxHeight?: number;
	/** Override native image dragging when the containing surface owns drag gestures. */
	draggable?: boolean;
	/** SSH remote ID for remote file operations */
	sshRemoteId?: string;
}

// Helper to compute initial image state synchronously from cache.
// This prevents flickering when ReactMarkdown rebuilds the component tree.
function getLocalImageInitialState(src: string | undefined) {
	if (!src) {
		return { dataUrl: null, loading: false };
	}

	// Data URLs and media stream URLs are ready immediately
	if (src.startsWith('data:') || isMediaStreamUrl(src)) {
		return { dataUrl: src, loading: false };
	}

	// HTTP URLs are ready immediately (browser handles loading)
	if (src.startsWith('http://') || src.startsWith('https://')) {
		return { dataUrl: src, loading: false };
	}

	// Check cache for file paths
	const filePath = resolveLocalImagePath(src);

	if (localImageCache.has(filePath)) {
		return { dataUrl: localImageCache.get(filePath)!, loading: false };
	}

	// Need to load
	return { dataUrl: null, loading: true };
}

export const LocalImage = memo((props: LocalImageProps) => {
	const { src, alt, theme, width, maxHeight, draggable, sshRemoteId } = props;
	// Compute initial state synchronously from cache to prevent flicker
	const initialState = useMemo(() => getLocalImageInitialState(src), [src]);

	const [dataUrl, setDataUrl] = useState<string | null>(initialState.dataUrl);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(initialState.loading);
	const imgRef = useRef<HTMLImageElement>(null);

	useEffect(() => {
		// If we already have data from cache, skip loading
		if (initialState.dataUrl) {
			return;
		}

		let isStale = false;

		if (!src) {
			setLoading(false);
			return;
		}

		// Strip any file:// prefix and percent-decode before the IPC read
		const filePath = resolveLocalImagePath(src);

		// Double-check cache
		if (localImageCache.has(filePath)) {
			setDataUrl(localImageCache.get(filePath)!);
			setLoading(false);
			return;
		}

		window.maestro.fs
			.readFile(filePath, sshRemoteId)
			.then((result) => {
				if (isStale) return;
				if (result && (result.startsWith('data:') || isMediaStreamUrl(result))) {
					cacheLocalImage(filePath, result);
					setDataUrl(result);
				} else {
					setError('Invalid image data');
				}
				setLoading(false);
			})
			.catch((err) => {
				if (isStale) return;
				setError(`Failed to load image: ${err.message || 'Unknown error'}`);
				setLoading(false);
			});

		return () => {
			isStale = true;
		};
	}, [src, sshRemoteId, initialState.dataUrl]);

	if (loading) {
		return (
			<span
				className="inline-flex items-center gap-2 px-3 py-2 rounded"
				style={{ backgroundColor: theme.colors.bgActivity }}
			>
				<Spinner size={16} color={theme.colors.textDim} />
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					Loading image...
				</span>
			</span>
		);
	}

	if (error) {
		return (
			<span
				className="inline-flex items-center gap-2 px-3 py-2 rounded text-xs"
				style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
				title={error}
			>
				<ImageOff className="w-4 h-4" />
				<span>{alt || 'Image'}</span>
			</span>
		);
	}

	if (!dataUrl) {
		return null;
	}

	// Build style based on whether width is specified
	const imageStyle: React.CSSProperties = {
		...(width ? { width: `${width}px` } : { maxWidth: '100%' }),
		height: 'auto',
		borderRadius: '4px',
		...(maxHeight ? { maxHeight: `${maxHeight}px`, objectFit: 'contain' } : {}),
	};

	// Clicking the image opens the full-screen pan/zoom viewer, unless the image
	// is a link: then the click belongs to the link and the corner button is
	// the way in.
	const handleClick = (e: React.MouseEvent<HTMLImageElement>) => {
		if (e.currentTarget.closest('a')) return;
		openZoomViewer(e.currentTarget, alt || undefined);
	};

	return (
		<span className="relative inline-block group max-w-full align-top">
			<img
				ref={imgRef}
				src={dataUrl}
				alt={alt || ''}
				style={{ ...imageStyle, cursor: 'zoom-in' }}
				onClick={handleClick}
				draggable={draggable}
			/>
			<ExpandToViewerButton
				theme={theme}
				title={alt || undefined}
				resolveTarget={() => imgRef.current}
			/>
		</span>
	);
});

LocalImage.displayName = 'LocalImage';
