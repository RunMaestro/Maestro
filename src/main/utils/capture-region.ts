import type { BrowserWindow } from 'electron';

export interface CapturedRegion {
	image: { width: number; height: number; scaleFactor: number };
	imageDataUrl: string;
}

/**
 * Photograph one rectangle of a window as it is painted. `rect` is in CSS
 * pixels; the image is larger on a high-density display, by `scaleFactor`.
 */
export async function captureWindowRegion(
	win: BrowserWindow,
	rect: { x: number; y: number; width: number; height: number }
): Promise<CapturedRegion> {
	const region = {
		x: Math.max(0, Math.floor(rect.x)),
		y: Math.max(0, Math.floor(rect.y)),
		width: Math.max(1, Math.floor(rect.width)),
		height: Math.max(1, Math.floor(rect.height)),
	};
	const image = await win.webContents.capturePage(region);
	const { width, height } = image.getSize();
	return {
		image: { width, height, scaleFactor: Number((width / region.width).toFixed(3)) },
		imageDataUrl: image.toDataURL(),
	};
}
