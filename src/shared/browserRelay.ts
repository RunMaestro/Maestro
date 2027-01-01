export interface BrowserRelayTarget {
	sessionId: string;
	tabId: string;
}

export interface BrowserRelayViewport {
	width: number;
	height: number;
}

/** A viewport in CSS pixels, and how many real pixels the viewing screen has for each one. */
export interface BrowserRelayView extends BrowserRelayViewport {
	/** Missing from a client that predates it, which gets one frame pixel per CSS pixel. */
	devicePixelRatio?: number;
}

/**
 * The most frame pixels per CSS pixel. A page is painted at this ratio, so it
 * also sets the paint cost. Past 2, a phone gains little for twice the bytes.
 */
export const MAX_BROWSER_FRAME_PIXEL_RATIO = 2;

/** The ratio to send frames at for a view's `devicePixelRatio`, which is untrusted. */
export function browserFramePixelRatio(devicePixelRatio: unknown): number {
	if (devicePixelRatio === undefined) return 1;
	if (
		typeof devicePixelRatio !== 'number' ||
		!Number.isFinite(devicePixelRatio) ||
		devicePixelRatio <= 0
	)
		throw new Error('Invalid browser pixel ratio');
	return Math.min(MAX_BROWSER_FRAME_PIXEL_RATIO, Math.max(1, devicePixelRatio));
}

/** Split relay text at the host's UTF-16 limit without breaking surrogate pairs. */
export function* chunkBrowserRelayText(text: string): Generator<string> {
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + 16_384, text.length);
		if (
			end < text.length &&
			text.charCodeAt(end - 1) >= 0xd800 &&
			text.charCodeAt(end - 1) <= 0xdbff &&
			text.charCodeAt(end) >= 0xdc00 &&
			text.charCodeAt(end) <= 0xdfff
		)
			end--;
		yield text.slice(start, end);
		start = end;
	}
}

export type BrowserRelayInput =
	| {
			type: 'mouseDown' | 'mouseUp' | 'mouseMove';
			x: number;
			y: number;
			button?: 'left' | 'middle' | 'right';
			buttons?: number;
			clickCount?: number;
			modifiers?: string[];
	  }
	| {
			type: 'mouseWheel';
			x: number;
			y: number;
			deltaX: number;
			deltaY: number;
			modifiers?: string[];
	  }
	| { type: 'keyDown' | 'keyUp' | 'char'; keyCode: string; modifiers?: string[] }
	| { type: 'text'; text: string };

export type BrowserRelayAction =
	| { kind: 'navigate'; url: string }
	| { kind: 'back' | 'forward' | 'reload' | 'stop' | 'clearData' | 'selection' | 'deleteSelection' }
	| { kind: 'extract'; format: 'text' | 'innerText' | 'html' }
	| { kind: 'eval'; code: string }
	| { kind: 'find'; text: string; forward?: boolean; findNext?: boolean };

export interface BrowserRelayFrame {
	/** The picture. It can hold more pixels than `width` x `height`; empty when `unchanged`. */
	dataUrl: string;
	/** The size that input, crops and Design Mode count in. Not the picture's own size. */
	width: number;
	height: number;
	url: string;
	title: string;
	canGoBack: boolean;
	canGoForward: boolean;
	isLoading: boolean;
	/** False while the desktop app shows the tab itself: the page then has the width of that window. */
	offscreen?: boolean;
	/** What a client needs to script the page. Missing from a host that predates it. */
	page?: BrowserRelayPageFacts;
	/** Names this picture. A client that sends it back is spared the same picture again. */
	frameRevision?: number;
	/** The picture is still the one the client named, so `dataUrl` is empty. */
	unchanged?: boolean;
}

/** The page behind a frame, as Design Mode needs to know it (see RemoteBrowserTabView). */
export interface BrowserRelayPageFacts {
	/** Frame pixels per page CSS pixel: a retina or zoomed page has more than one. */
	scale: number;
	/** The main document is loading. A script sent now waits for it, and so do the frames. */
	loading: boolean;
	/** Finished page loads so far. A change means a new document is showing. */
	loads: number;
}

/** Private host-renderer request; never broadcast to remote clients. */
export interface BrowserRelayRequest extends BrowserRelayTarget {
	requestId: string;
	/** `url` only reads the tab's address; it opens and reserves nothing. */
	kind: 'resolve' | 'frame' | 'action' | 'release' | 'url';
	viewport?: BrowserRelayView;
	action?: BrowserRelayAction;
}

export interface BrowserRelayHostResult {
	ok: boolean;
	error?: string;
	target?: BrowserRelayTarget;
	initialUrl?: string;
	/** The tab loads through the machine its agent runs on, so its `localhost` is not this one. */
	isOnOtherMachine?: boolean;
	webContentsId?: number;
	ownerWebContentsId?: number;
	partition?: string;
	frame?: BrowserRelayFrame;
	state?: Omit<BrowserRelayFrame, 'dataUrl'>;
	value?: unknown;
}
