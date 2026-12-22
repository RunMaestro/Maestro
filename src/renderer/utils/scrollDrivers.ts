/**
 * How one scrollable part of the window is read and moved, whatever draws it.
 *
 * Most of the app scrolls by `scrollTop`. Two things do not: a terminal keeps
 * its place in its own buffer, and a browser tab's page scrolls in another
 * process. A `ScrollDriver` hides that, so a gesture is written once.
 *
 * A component that scrolls its own way registers a driver on its container
 * (`registerScrollDriver`, as `XTerminal` does); everything else is a DOM
 * scroller, found by its overflow.
 */

export type ScrollAxis = 'vertical' | 'horizontal';

export interface ScrollMetrics {
	position: number;
	/** The furthest `position` goes; 0 when everything fits. */
	max: number;
	/** How much shows at once, in the same unit. */
	page: number;
}

export interface ScrollDriver {
	/** What `position` counts. */
	unit: 'pixel' | 'line';
	/** One line of its content, in that unit: the step of a list with no entries. */
	line: number;
	/** One CSS pixel in that unit. */
	pixel: number;
	read(axis: ScrollAxis): ScrollMetrics | Promise<ScrollMetrics>;
	/** Move to a position, already clamped, and resolve once it has landed. */
	scrollTo(axis: ScrollAxis, position: number): Promise<void>;
}

const registered = new WeakMap<Element, ScrollDriver>();

/** Say how a container scrolls. Returns the unregister. */
export function registerScrollDriver(element: Element, driver: ScrollDriver): () => void {
	registered.set(element, driver);
	return () => {
		if (registered.get(element) === driver) registered.delete(element);
	};
}

/**
 * One turn of the event loop. A message, not a timer or an animation frame:
 * a window behind another one has its timers slowed to one a second and gets
 * no frames at all, and a scroll sent from a script lands in exactly that window.
 */
export function nextTurn(): Promise<void> {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

/** A line of text, for a scroller that has no entries to count. */
const DEFAULT_LINE_PX = 20;

function lineHeightOf(element: Element): number {
	const height = parseFloat(getComputedStyle(element).lineHeight);
	return Number.isFinite(height) && height > 0 ? height : DEFAULT_LINE_PX;
}

function domDriver(element: HTMLElement): ScrollDriver {
	return {
		unit: 'pixel',
		line: lineHeightOf(element),
		pixel: 1,
		read: (axis) =>
			axis === 'vertical'
				? {
						position: element.scrollTop,
						max: Math.max(0, element.scrollHeight - element.clientHeight),
						page: element.clientHeight,
					}
				: {
						position: element.scrollLeft,
						max: Math.max(0, element.scrollWidth - element.clientWidth),
						page: element.clientWidth,
					},
		async scrollTo(axis, position) {
			// The chat follows its own tail until a person's wheel says otherwise, so
			// say so first. Not sideways: the tab strip turns a wheel into a scroll.
			if (axis === 'vertical') {
				const deltaY = Math.sign(position - element.scrollTop) || 1;
				element.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY }));
			}
			// `instant` beats a stylesheet's smooth scroll, which would still be on its
			// way when the position is read back.
			const to = axis === 'vertical' ? { top: position } : { left: position };
			if (typeof element.scrollTo === 'function') element.scrollTo({ ...to, behavior: 'instant' });
			else if (axis === 'vertical') element.scrollTop = position;
			else element.scrollLeft = position;
			// The browser reports a scroll on the next frame, and a window behind
			// another one has none. A virtualized list draws its rows from this event.
			element.dispatchEvent(new Event('scroll'));
			await nextTurn();
			await nextTurn();
		},
	};
}

/** The part of Electron's `<webview>` a scroll needs. */
type WebviewElement = HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> };

/** The longest a page may take to answer before the gesture gives up on it. */
const GUEST_ANSWER_MS = 1500;

/**
 * Script that scrolls a guest page (when `to` is a number) and answers with its
 * metrics. It moves the document, or the largest scroller of a page whose
 * document does not scroll. The numbers are written in, never the caller's text.
 */
export function buildGuestScrollScript(axis: ScrollAxis, to: number | null): string {
	const vertical = axis === 'vertical';
	const target = to === null || !Number.isFinite(to) ? 'null' : String(Math.max(0, to));
	return `(() => {
	const size = (e) => ${vertical ? '[e.scrollHeight, e.clientHeight]' : '[e.scrollWidth, e.clientWidth]'};
	const over = (e) => { const [all, shown] = size(e); return all - shown; };
	let el = document.scrollingElement || document.documentElement;
	if (over(el) <= 1 && document.body) {
		let best = 0;
		for (const e of document.body.querySelectorAll('*')) {
			if (over(e) <= 1) continue;
			const flow = getComputedStyle(e).${vertical ? 'overflowY' : 'overflowX'};
			const area = e.clientWidth * e.clientHeight;
			if ((flow === 'auto' || flow === 'scroll') && area > best) { best = area; el = e; }
		}
	}
	const to = ${target};
	if (to !== null) el.scrollTo({ ${vertical ? 'top' : 'left'}: to, behavior: 'instant' });
	return { position: el.${vertical ? 'scrollTop' : 'scrollLeft'}, max: Math.max(0, over(el)), page: size(el)[1] };
})()`;
}

function guestDriver(webview: WebviewElement): ScrollDriver {
	const run = async (axis: ScrollAxis, to: number | null): Promise<ScrollMetrics> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const raw = (await Promise.race([
				webview.executeJavaScript!(buildGuestScrollScript(axis, to)),
				new Promise((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error('The page in the browser tab did not answer')),
						GUEST_ANSWER_MS
					);
				}),
			])) as Partial<ScrollMetrics> | null;
			// A page can lie about its own DOM, so its numbers are checked like any input.
			const number = (value: unknown) =>
				typeof value === 'number' && Number.isFinite(value) ? value : 0;
			return { position: number(raw?.position), max: number(raw?.max), page: number(raw?.page) };
		} finally {
			clearTimeout(timer);
		}
	};
	return {
		unit: 'pixel',
		line: DEFAULT_LINE_PX,
		pixel: 1,
		read: (axis) => run(axis, null),
		scrollTo: async (axis, position) => void (await run(axis, position)),
	};
}

/** The driver a container brought itself, or null for one the DOM scrolls. */
export function ownScrollDriver(element: Element): ScrollDriver | null {
	const own = registered.get(element);
	if (own) return own;
	const webview = element as WebviewElement;
	return element.tagName === 'WEBVIEW' && typeof webview.executeJavaScript === 'function'
		? guestDriver(webview)
		: null;
}

/** How to scroll an element, whatever draws it. */
export function scrollDriverFor(element: HTMLElement): ScrollDriver {
	return ownScrollDriver(element) ?? domDriver(element);
}

/** The part of xterm's `Terminal` a scroll needs. */
interface TerminalLike {
	rows: number;
	element?: HTMLElement;
	buffer: { active: { viewportY: number; baseY: number } };
	scrollToLine(line: number): void;
}

/**
 * A terminal, scrolled by its own buffer: its place is a line, not a pixel. A
 * full-screen program (vim, less) keeps no scrollback, so there it has nowhere
 * to go, which is what the metrics say.
 */
export function terminalScrollDriver(term: TerminalLike): ScrollDriver {
	return {
		unit: 'line',
		line: 1,
		get pixel() {
			const height = term.element?.clientHeight ?? 0;
			return height > 0 ? term.rows / height : 1 / DEFAULT_LINE_PX;
		},
		read: (axis) =>
			axis === 'vertical'
				? { position: term.buffer.active.viewportY, max: term.buffer.active.baseY, page: term.rows }
				: { position: 0, max: 0, page: 0 },
		async scrollTo(axis, position) {
			if (axis === 'vertical') term.scrollToLine(Math.round(position));
			await nextTurn();
		},
	};
}
