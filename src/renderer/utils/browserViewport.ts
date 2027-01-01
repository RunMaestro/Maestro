/**
 * Where a browser tab puts a page shown at a fixed viewport preset.
 *
 * The page is laid out at the preset's CSS width, so its media queries see that
 * width, and is then scaled down with a CSS transform when the tab is narrower.
 * The scaled page is centered, with the tab's own background on both sides. The
 * page keeps the tab's full height: its viewport is that height divided by the
 * scale, so the scaled page ends exactly at the tab's bottom edge.
 *
 * Pure geometry; `BrowserTabView`, `LiveSiteView` and `RemoteBrowserTabView` apply it.
 */

import { MAX_BROWSER_FRAME_PIXEL_RATIO } from '../../shared/browserRelay';
import { browserViewportWidth, type BrowserViewportPreset } from '../../shared/browserViewport';

export interface BrowserViewportBox {
	/** The viewport the page sees, in CSS px (what its media queries read). */
	width: number;
	height: number;
	/** How far the page is scaled down to fit the tab: 1 when the tab is wide enough. */
	scale: number;
	/** The box the scaled page fills inside the tab: its left edge and its width, in the tab's px. */
	frame: { left: number; width: number };
}

/**
 * The box for a preset in a tab of `host` px, or null when the page simply fills
 * the tab: the `fit` preset, or a tab that has not been measured yet.
 */
export function computeBrowserViewportBox(
	preset: BrowserViewportPreset,
	host: { width: number; height: number }
): BrowserViewportBox | null {
	const width = browserViewportWidth(preset);
	if (width === null || !(host.width > 0) || !(host.height > 0)) return null;
	if (host.width >= width) {
		// Room to spare: the page keeps its size and sits in the middle. Whole
		// pixels, or the page lands on a half pixel and is resampled blurry.
		return {
			width,
			height: host.height,
			scale: 1,
			frame: { left: Math.floor((host.width - width) / 2), width },
		};
	}
	return {
		width,
		// Rounded up from the ratio itself (not from the scale, whose rounding error
		// can add a whole pixel), so the scaled page always reaches the bottom edge.
		height: Math.ceil((host.height * width) / host.width),
		scale: host.width / width,
		frame: { left: 0, width: host.width },
	};
}

/**
 * The pixel ratio to ask streamed frames at. `shownWidth` is how wide the picture is
 * on screen now, and `pageWidth` how wide the page is laid out. A 1440 px page fitted
 * to a phone has more pixels than the phone can show, so it is asked for light, and
 * gets sharper as the user zooms in. In half steps: each new ratio is a new picture.
 */
export function streamedPixelRatio(
	devicePixelRatio: number,
	shownWidth: number,
	pageWidth: number
): number {
	const scale = shownWidth / pageWidth;
	if (!(scale > 0) || Math.abs(scale - 1) < 0.02) return devicePixelRatio;
	const ratio = Math.ceil(devicePixelRatio * scale * 2) / 2;
	return Math.min(MAX_BROWSER_FRAME_PIXEL_RATIO, Math.max(1, ratio));
}

/** Bars thinner than this are rounding (a fractional tab size), not a different shape. */
const FRAME_BAR_MIN_PX = 2;

/**
 * Where a streamed frame sits in a tab of `host` px: scaled to fit with its shape
 * kept, and centered. The host may show the page in a tab of another shape (a
 * desktop tab watched from a phone); stretching that frame would distort the page
 * and put anything drawn over it, such as the Design Mode outline, beside the
 * element it belongs to. Null when the frame fills the tab, or before either is
 * measured.
 */
export function computeStreamedFrameBox(
	frame: { width: number; height: number } | null,
	host: { width: number; height: number }
): { left: number; top: number; width: number; height: number } | null {
	if (!frame || !(frame.width > 0) || !(frame.height > 0)) return null;
	if (!(host.width > 0) || !(host.height > 0)) return null;
	const scale = Math.min(host.width / frame.width, host.height / frame.height);
	const width = frame.width * scale;
	const height = frame.height * scale;
	if (host.width - width < FRAME_BAR_MIN_PX && host.height - height < FRAME_BAR_MIN_PX) return null;
	return { left: (host.width - width) / 2, top: (host.height - height) / 2, width, height };
}
