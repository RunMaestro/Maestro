import {
	BrowserWindow,
	ipcMain,
	webContents,
	session,
	type WebContents,
	type NativeImage,
	type IpcMainInvokeEvent,
} from 'electron';
import {
	browserFramePixelRatio,
	MAX_BROWSER_FRAME_PIXEL_RATIO,
	type BrowserRelayTarget,
	type BrowserRelayView,
	type BrowserRelayViewport,
	type BrowserRelayFrame,
	type BrowserRelayPageFacts,
	type BrowserRelayInput,
} from '../../shared/browserRelay';
import type {
	BrowserPageState,
	BrowserPageEvent,
	BrowserPageAction,
} from '../../shared/browserPage';
import { isAllowedBrowserTabPartition } from '../../shared/browserTabPartition';
import { loadsOverNetwork, browserTunnelDownMessage } from '../../shared/browserTunnel';
import {
	browserPartitionAttachProblem,
	fetchBrowserPartitionIcon,
	isBrowserPartitionTunneled,
	openBrowserPartition,
} from '../browser-tunnel';
import {
	attachBrowserPageSecurity,
	hardenBrowserTabSession,
	isAllowedBrowserTabUrl,
} from '../app-lifecycle/guest-webview-security';

/** A still page: text edges stay clean, and the picture is sent once. */
const STILL_JPEG_QUALITY = 85;
/** A page in motion: many pictures a second, so each one is small. */
const MOVING_JPEG_QUALITY = 75;
/** Two large paints this close together are motion: a scroll or a video, not one click. */
const MOVING_PAINT_GAP_MS = 500;
/** How long after its last large paint a page still counts as moving. */
const MOVING_HOLD_MS = 500;
/** The share of the page one paint must cover to count. A spinner or typed text stays sharp. */
const MOVING_PAINT_AREA = 0.25;
/** Room for a desktop view, a remote view and a screenshot. A still page never clears these. */
const MAX_ENCODED_IMAGES = 4;

const browserPageWindows = new WeakSet<BrowserWindow>();

/** Close the offscreen pages of one browser session. A tab that is still in use opens a new one. */
export function closeBrowserPages(tabSession: Electron.Session): void {
	for (const window of BrowserWindow.getAllWindows()) {
		if (browserPageWindows.has(window) && window.webContents.session === tabSession) {
			window.destroy();
		}
	}
}

/** Browser workload windows are not additional owning Maestro application windows. */
export function isHostBrowserPageWindow(window: BrowserWindow): boolean {
	return browserPageWindows.has(window);
}

interface Page {
	target: BrowserRelayTarget;
	window: BrowserWindow | null;
	guest: WebContents;
	owner: BrowserWindow;
	partition: string;
	initialUrl: string;
	viewport: BrowserRelayViewport;
	nativeSize: BrowserRelayViewport | null;
	ready: boolean;
	loads: number;
	favicon: string | null;
	/** The icon the page names, while `favicon` may still be on its way. */
	iconUrl: string | null;
	nativeViews: Map<string, boolean>;
	remoteActive: boolean;
	remoteRetained: boolean;
	painting: boolean;
	image: NativeImage | null;
	/** The current image as sent, by pixel ratio and quality: views of one page can differ. */
	encoded: Map<string, { dataUrl: string; revision: number }>;
	lastLargePaint: number;
	movingUntil: number;
	/** A native guest's latest capture. It has no paint event, so its bytes say what changed. */
	encodedJPEG: string | null;
	lastJpegBytes: Buffer | null;
	frameRevision: number;
	inputQueue: Promise<void>;
	waiters: Set<{
		resolve: (image: NativeImage) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}>;
}

export type BrowserRelayVersionedFrame = BrowserRelayFrame & { frameRevision: number };

function key(target: BrowserRelayTarget): string {
	if (
		!target ||
		typeof target.sessionId !== 'string' ||
		!target.sessionId ||
		typeof target.tabId !== 'string' ||
		!target.tabId
	)
		throw new Error('Invalid registered browser tab target');
	return JSON.stringify([target.sessionId, target.tabId]);
}
function viewport(value: BrowserRelayView): void {
	if (
		!value ||
		!Number.isInteger(value.width) ||
		!Number.isInteger(value.height) ||
		value.width < 1 ||
		value.height < 1 ||
		value.width > 2560 ||
		value.height > 1600
	)
		throw new Error('Invalid browser viewport');
	browserFramePixelRatio(value.devicePixelRatio);
}
/** Scale an offscreen image, painted at the maximum ratio, down to `ratio` pixels per CSS pixel. */
function atPixelRatio(image: NativeImage, size: BrowserRelayViewport, ratio: number): NativeImage {
	if (ratio >= MAX_BROWSER_FRAME_PIXEL_RATIO) return image;
	return image.resize({
		width: Math.round(size.width * ratio),
		height: Math.round(size.height * ratio),
		quality: 'good',
	});
}
function jpegDataUrl(jpeg: Buffer): string {
	return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

/** The single page for a host tab. Presentations and relay leases never create independent workloads. */
export class HostBrowserPages {
	private pages = new Map<string, Page>();
	private opening = new Map<string, Promise<Page>>();
	private watchedOwners = new Set<BrowserWindow>();
	/** Shared by all pages, so a page that reopens never repeats a revision a client holds. */
	private lastRevision = 0;
	constructor(
		private deps: {
			resolve: (target: BrowserRelayTarget) => Promise<{
				owner: BrowserWindow;
				partition: string;
				url: string;
				webContentsId?: number;
			}>;
			getOwner: (sessionId: string) => BrowserWindow | null;
			input: (
				guest: WebContents,
				input: BrowserRelayInput,
				bounds?: BrowserRelayViewport
			) => Promise<void>;
		}
	) {}
	private watchOwner(owner: BrowserWindow): void {
		if (this.watchedOwners.has(owner)) return;
		this.watchedOwners.add(owner);
		owner.prependOnceListener('closed', () => {
			this.watchedOwners.delete(owner);
			for (const page of this.pages.values()) {
				if (page.owner !== owner) continue;
				const next = this.deps.getOwner(page.target.sessionId);
				if (next && next !== owner && !next.isDestroyed() && !next.webContents.isDestroyed())
					this.bindOwner(page, next);
				else if (!page.guest.isDestroyed()) page.window?.destroy();
			}
		});
	}
	private bindOwner(page: Page, owner: BrowserWindow): void {
		if (page.owner === owner) return;
		page.owner = owner;
		page.nativeViews.clear();
		this.watchOwner(owner);
		this.updatePainting(page);
	}

	private state(page: Page): BrowserPageState {
		const guest = page.guest;
		return {
			offscreen: !!page.window,
			...page.viewport,
			url: guest.getURL() || page.initialUrl,
			title: guest.getTitle(),
			canGoBack: guest.navigationHistory.canGoBack(),
			canGoForward: guest.navigationHistory.canGoForward(),
			isLoading: guest.isLoading(),
			webContentsId: guest.id,
			ready: page.ready,
			favicon: page.favicon,
		};
	}
	/** The state a remote frame carries: the page's, plus what a client needs to script it. */
	private frameState(page: Page): BrowserPageState & { page: BrowserRelayPageFacts } {
		return {
			...this.state(page),
			page: {
				scale: page.nativeSize
					? page.viewport.width / page.nativeSize.width
					: page.guest.getZoomFactor(),
				loading: page.guest.isLoadingMainFrame(),
				loads: page.loads,
			},
		};
	}
	private publish(page: Page, type: string, details?: Record<string, unknown>): void {
		if (page.guest.isDestroyed()) return;
		const currentOwner = this.deps.getOwner(page.target.sessionId);
		if (currentOwner && !currentOwner.isDestroyed()) this.bindOwner(page, currentOwner);
		if (!page.owner.isDestroyed() && !page.owner.webContents.isDestroyed())
			page.owner.webContents.send('browser:pageEvent', {
				target: page.target,
				type,
				state: this.state(page),
				details,
			} satisfies BrowserPageEvent);
	}
	private nativeActive(page: Page): boolean {
		for (const active of page.nativeViews.values()) if (active) return true;
		return false;
	}
	private painting(page: Page): boolean {
		return page.remoteActive || this.nativeActive(page);
	}
	private updatePainting(page: Page): void {
		if (!page.window) return;
		const guest = page.guest;
		const painting = this.painting(page);
		// Every frame request comes through here. Repainting a page that already
		// paints would make each frame a new one and a still page look busy.
		if (painting === page.painting) return;
		page.painting = painting;
		if (painting) {
			guest.startPainting();
			guest.invalidate();
		} else {
			guest.stopPainting();
			page.image = null;
		}
	}
	private resize(page: Page, size: BrowserRelayViewport): void {
		viewport(size);
		if (!page.window) return;
		if (page.viewport.width === size.width && page.viewport.height === size.height) return;
		page.viewport = { width: size.width, height: size.height };
		page.image = null;
		page.encoded.clear();
		page.window.setContentSize(size.width, size.height);
		if (this.painting(page)) page.guest.invalidate();
	}
	private async ensure(target: BrowserRelayTarget, size: BrowserRelayView): Promise<Page> {
		const id = key(target);
		viewport(size);
		const current = this.pages.get(id);
		if (current && !current.guest.isDestroyed()) return current;
		const pending = this.opening.get(id);
		if (pending) return pending;
		const creation = (async () => {
			const resolved = await this.deps.resolve(target);
			if (
				!isAllowedBrowserTabPartition(resolved.partition) ||
				!isAllowedBrowserTabUrl(resolved.url)
			)
				throw new Error('Host browser tab has an invalid partition or URL');
			// The page opens through the machine its agent runs on, or not at all.
			const route = await openBrowserPartition(resolved.partition);
			if (route.route === 'remote' && route.state !== 'up')
				throw new Error(browserTunnelDownMessage(route));
			// The agent can change after that answer. The same gate a visible tab attaches through.
			const problem = browserPartitionAttachProblem(resolved.partition);
			if (problem) throw new Error(`The page did not open: ${problem}. Try again.`);
			if (resolved.owner.isDestroyed() || resolved.owner.webContents.isDestroyed())
				throw new Error('Host browser owner closed while opening the tab');
			const nativeGuest =
				resolved.webContentsId === undefined ? null : webContents.fromId(resolved.webContentsId);
			if (
				resolved.webContentsId !== undefined &&
				(!nativeGuest ||
					nativeGuest.isDestroyed() ||
					nativeGuest.getType() !== 'webview' ||
					nativeGuest.hostWebContents !== resolved.owner.webContents ||
					nativeGuest.session !== session.fromPartition(resolved.partition))
			)
				throw new Error('Native browser guest does not belong to the registered host tab');
			const window = nativeGuest
				? null
				: new BrowserWindow({
						show: false,
						frame: false,
						useContentSize: true,
						width: size.width,
						height: size.height,
						webPreferences: {
							partition: resolved.partition,
							// Fixed for the life of the window, so it is the most any view can
							// ask for. A view with fewer pixels gets the image scaled down.
							offscreen: { deviceScaleFactor: MAX_BROWSER_FRAME_PIXEL_RATIO },
							backgroundThrottling: false,
							nodeIntegration: false,
							nodeIntegrationInSubFrames: false,
							contextIsolation: true,
							sandbox: true,
							webSecurity: true,
							allowRunningInsecureContent: false,
						},
					});
			if (window) browserPageWindows.add(window);
			const guest = nativeGuest ?? window!.webContents;
			const page: Page = {
				target: { ...target },
				owner: resolved.owner,
				partition: resolved.partition,
				initialUrl: resolved.url,
				window,
				guest,
				viewport: { width: size.width, height: size.height },
				nativeSize: null,
				ready: !!nativeGuest && !nativeGuest.isLoading(),
				loads: 0,
				favicon: null,
				iconUrl: null,
				nativeViews: new Map(),
				remoteActive: false,
				remoteRetained: false,
				painting: false,
				image: null,
				encoded: new Map(),
				lastLargePaint: -Infinity,
				movingUntil: -Infinity,
				encodedJPEG: null,
				lastJpegBytes: null,
				frameRevision: 0,
				inputQueue: Promise.resolve(),
				waiters: new Set(),
			};
			this.watchOwner(resolved.owner);
			this.pages.set(id, page);
			if (window) {
				guest.setFrameRate(8);
				// The tab's own session: the same installer as the webview attach gate, so
				// neither replaces the other's handler. It denies this offscreen page every kind.
				hardenBrowserTabSession(guest.session);
				attachBrowserPageSecurity(guest, resolved.owner, () => page.owner);
				guest.on('paint', (_event, dirty, image) => {
					// Offscreen startup can emit an empty image before the first usable frame.
					if (image.isEmpty()) return;
					page.image = image;
					page.encoded.clear();
					const painted = image.getSize();
					if (dirty.width * dirty.height >= painted.width * painted.height * MOVING_PAINT_AREA) {
						const now = Date.now();
						if (now - page.lastLargePaint < MOVING_PAINT_GAP_MS)
							page.movingUntil = now + MOVING_HOLD_MS;
						page.lastLargePaint = now;
					}
					for (const waiter of page.waiters) {
						clearTimeout(waiter.timer);
						waiter.resolve(image);
					}
					page.waiters.clear();
				});
			}
			guest.on('dom-ready', () => {
				page.ready = true;
				this.publish(page, 'dom-ready');
			});
			guest.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
				if (isMainFrame) page.ready = false;
				this.publish(page, 'did-start-navigation', { url, isMainFrame });
			});
			guest.on('did-navigate', (_event, url) => this.publish(page, 'did-navigate', { url }));
			guest.on('did-navigate-in-page', (_event, url, isMainFrame) =>
				this.publish(page, 'did-navigate-in-page', { url, isMainFrame })
			);
			guest.on('page-title-updated', (_event, title) =>
				this.publish(page, 'page-title-updated', { title })
			);
			guest.on('page-favicon-updated', (_event, favicons) => {
				const icon = favicons[0] ?? null;
				page.iconUrl = icon;
				const show = (favicon: string | null) => {
					page.favicon = favicon;
					this.publish(page, 'page-favicon-updated', { favicons: favicon ? [favicon] : [] });
				};
				if (!icon || !loadsOverNetwork(icon) || !isBrowserPartitionTunneled(page.partition))
					return show(icon);
				// The app window draws the icon, and it is not on the page's machine.
				void fetchBrowserPartitionIcon(page.partition, icon).then((data) => {
					if (page.iconUrl === icon && !guest.isDestroyed()) show(data);
				});
			});
			guest.on('found-in-page', (_event, result) =>
				this.publish(page, 'found-in-page', { result })
			);
			guest.on('console-message', (event) =>
				this.publish(page, 'console-message', { message: event.message })
			);
			guest.on('did-start-loading', () => this.publish(page, 'did-start-loading'));
			guest.on('did-stop-loading', () => this.publish(page, 'did-stop-loading'));
			guest.on('did-finish-load', () => {
				page.loads += 1;
				this.publish(page, 'did-finish-load');
			});
			guest.once('destroyed', () => {
				if (this.pages.get(id) === page) this.pages.delete(id);
				for (const waiter of page.waiters) {
					clearTimeout(waiter.timer);
					waiter.reject(new Error('Host browser tab closed'));
				}
				page.waiters.clear();
			});
			if (window) {
				guest.stopPainting();
				void guest.loadURL(resolved.url).catch((error: Error) =>
					this.publish(page, 'did-fail-load', {
						validatedURL: resolved.url,
						errorDescription: error.message,
						isMainFrame: true,
					})
				);
			}
			this.publish(page, 'page-opened');
			return page;
		})();
		this.opening.set(id, creation);
		try {
			return await creation;
		} finally {
			this.opening.delete(id);
		}
	}
	private existing(target: BrowserRelayTarget): Page {
		const page = this.pages.get(key(target));
		if (!page || page.guest.isDestroyed())
			throw new Error('Registered host browser tab is unavailable');
		return page;
	}
	private owned(event: { sender: WebContents }, target: BrowserRelayTarget): Page {
		const page = this.existing(target);
		const owner = this.deps.getOwner(target.sessionId) ?? page.owner;
		if (owner.isDestroyed() || event.sender !== owner.webContents)
			throw new Error('Browser tab belongs to another host window');
		this.bindOwner(page, owner);
		return page;
	}
	private image(page: Page): Promise<NativeImage> {
		if (!page.window)
			return page.guest.capturePage(undefined, { stayHidden: true, stayAwake: true });
		if (page.image) return Promise.resolve(page.image);
		return new Promise((resolve, reject) => {
			const waiter = {
				resolve,
				reject,
				timer: setTimeout(() => {
					page.waiters.delete(waiter);
					reject(new Error('Host browser did not paint a frame'));
				}, 5000),
			};
			page.waiters.add(waiter);
			page.guest.invalidate();
		});
	}
	async resolveRemote(
		target: BrowserRelayTarget,
		size: BrowserRelayView
	): Promise<BrowserPageState> {
		const page = await this.ensure(target, size);
		page.remoteActive = true;
		page.remoteRetained = true;
		if (!this.nativeActive(page)) this.resize(page, size);
		this.updatePainting(page);
		return this.state(page);
	}
	releaseRemote(target: BrowserRelayTarget): void {
		const page = this.pages.get(key(target));
		if (!page || page.guest.isDestroyed()) return;
		page.remoteActive = false;
		this.updatePainting(page);
	}
	/**
	 * The offscreen image as a view should get it now: at the view's own ratio when
	 * still, light while it moves. A view that sends no ratio always gets it light.
	 */
	private encode(page: Page, image: NativeImage, view: BrowserRelayView) {
		const sharp = view.devicePixelRatio !== undefined && Date.now() >= page.movingUntil;
		const ratio = sharp ? browserFramePixelRatio(view.devicePixelRatio) : 1;
		const quality = sharp ? STILL_JPEG_QUALITY : MOVING_JPEG_QUALITY;
		const id = `${ratio}:${quality}`;
		let encoded = page.encoded.get(id);
		if (!encoded) {
			const jpeg = atPixelRatio(image, page.viewport, ratio).toJPEG(quality);
			encoded = { dataUrl: jpegDataUrl(jpeg), revision: ++this.lastRevision };
			// The ratio comes from the client, so the oldest goes before this grows with it.
			if (page.encoded.size >= MAX_ENCODED_IMAGES)
				page.encoded.delete(page.encoded.keys().next().value!);
			page.encoded.set(id, encoded);
		}
		return encoded;
	}
	async frame(
		target: BrowserRelayTarget,
		size: BrowserRelayView,
		lastFrameRevision?: number
	): Promise<BrowserRelayVersionedFrame> {
		// A native guest follows the desktop keep-alive policy. If it was unmounted,
		// an attached remote view can reopen this still-registered tab offscreen.
		const page = await this.ensure(target, size);
		if (!this.nativeActive(page)) this.resize(page, size);
		let image = await this.image(page);
		if (!page.window) {
			if (image.isEmpty()) throw new Error('Native browser did not paint a frame');
			// capturePage returns physical pixels, but CDP input uses CSS pixels.
			// An isolated world reads the real ratio (including page zoom) even if
			// page scripts replace window.devicePixelRatio in their own world.
			const pixelRatio: unknown = await page.guest.executeJavaScriptInIsolatedWorld(1004, [
				{ code: 'window.devicePixelRatio' },
			]);
			if (typeof pixelRatio !== 'number' || !Number.isFinite(pixelRatio) || pixelRatio <= 0)
				throw new Error('Native browser pixel ratio is unavailable');
			const physicalSize = image.getSize();
			page.nativeSize = {
				width: Math.max(1, Math.round(physicalSize.width / pixelRatio)),
				height: Math.max(1, Math.round(physicalSize.height / pixelRatio)),
			};
			const scale = Math.min(1, 2560 / physicalSize.width, 1600 / physicalSize.height);
			if (scale < 1)
				image = image.resize({
					width: Math.max(1, Math.floor(physicalSize.width * scale)),
					height: Math.max(1, Math.floor(physicalSize.height * scale)),
				});
			page.viewport = image.getSize();
			const jpeg = image.toJPEG(STILL_JPEG_QUALITY);
			const bytesUnchanged = page.lastJpegBytes !== null && page.lastJpegBytes.equals(jpeg);
			if (!bytesUnchanged) {
				page.lastJpegBytes = jpeg;
				page.frameRevision = ++this.lastRevision;
				page.encodedJPEG = jpegDataUrl(jpeg);
			} else if (
				typeof lastFrameRevision === 'number' &&
				lastFrameRevision === page.frameRevision
			) {
				return {
					...this.frameState(page),
					dataUrl: '',
					frameRevision: page.frameRevision,
					unchanged: true,
				};
			}
			page.encodedJPEG ??= jpegDataUrl(jpeg);
			return {
				...this.frameState(page),
				dataUrl: page.encodedJPEG,
				frameRevision: page.frameRevision,
			};
		}
		const { dataUrl, revision } = this.encode(page, image, size);
		if (revision === lastFrameRevision)
			return {
				...this.frameState(page),
				dataUrl: '',
				frameRevision: revision,
				unchanged: true,
			};
		return { ...this.frameState(page), dataUrl, frameRevision: revision };
	}
	async input(
		target: BrowserRelayTarget,
		input: BrowserRelayInput,
		assertActive?: () => void
	): Promise<void> {
		const page = this.existing(target);
		const pending = page.inputQueue.then(() => {
			assertActive?.();
			// Native windows retain their real viewport. The relay frame may be
			// downscaled, so map pointer and wheel locations back to native pixels.
			const mapped =
				page.nativeSize && input && 'x' in input
					? {
							...input,
							x: Math.round((input.x * page.nativeSize.width) / page.viewport.width),
							y: Math.round((input.y * page.nativeSize.height) / page.viewport.height),
						}
					: input;
			return this.deps.input(page.guest, mapped, page.nativeSize ?? undefined);
		});
		page.inputQueue = pending.catch(() => {});
		return pending;
	}
	async action(target: BrowserRelayTarget, action: BrowserPageAction): Promise<unknown> {
		const page = this.existing(target),
			guest = page.guest;
		switch (action.kind) {
			case 'navigate':
				if (!isAllowedBrowserTabUrl(action.url))
					throw new Error('Browser navigation URL is not allowed');
				page.initialUrl = action.url;
				void guest.loadURL(action.url).catch((error: Error) =>
					this.publish(page, 'did-fail-load', {
						validatedURL: action.url,
						errorDescription: error.message,
						isMainFrame: true,
					})
				);
				return action.url;
			case 'back':
				if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack();
				return;
			case 'forward':
				if (guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward();
				return;
			case 'reload':
				guest.reload();
				return;
			case 'stop':
				guest.stop();
				return;
			case 'selection':
				return guest.executeJavaScript(`(() => {
				const active = document.activeElement;
				if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
					if (active instanceof HTMLInputElement && active.type === 'password') return '';
					if (active.selectionStart !== null && active.selectionEnd !== null) return active.value.slice(active.selectionStart, active.selectionEnd);
				}
				return window.getSelection()?.toString() || '';
			})()`);
			case 'deleteSelection':
				return guest.executeJavaScript("document.execCommand('delete')", true);
			case 'eval':
				return guest.executeJavaScript(action.code);
			case 'css':
				return guest.insertCSS(action.css);
			case 'extract':
				return guest.executeJavaScript(
					action.format === 'html'
						? 'document.documentElement?.outerHTML || ""'
						: action.format === 'innerText'
							? 'document.documentElement?.innerText || ""'
							: 'document.body?.innerText || ""'
				);
			case 'find':
				if (action.text)
					return guest.findInPage(action.text, {
						forward: action.forward,
						findNext: action.findNext,
					});
				guest.stopFindInPage('clearSelection');
				return;
			case 'stopFind':
				guest.stopFindInPage(action.action);
				return;
			case 'paste':
				guest.paste();
				return;
			case 'copy':
				guest.copy();
				return;
			case 'cut':
				guest.cut();
				return;
			case 'selectAll':
				guest.selectAll();
				return;
			case 'clearData':
				await guest.session.clearStorageData();
				await guest.session.clearCache();
				guest.reload();
				return;
			case 'snapshot': {
				if (!page.window) return (await this.image(page)).toDataURL();
				guest.startPainting();
				guest.invalidate();
				page.image = null;
				try {
					// A caller crops this in viewport pixels, and an agent reads it whole.
					const image = await this.image(page);
					return atPixelRatio(image, page.viewport, 1).toDataURL();
				} finally {
					if (!this.painting(page)) {
						guest.stopPainting();
						page.image = null;
					}
				}
			}
		}
	}
	registerNativeHandlers(): void {
		ipcMain.handle(
			'browser:pageOpen',
			async (
				event: IpcMainInvokeEvent,
				target: BrowserRelayTarget,
				viewId: string,
				size: BrowserRelayViewport
			) => {
				const owner = this.deps.getOwner(target.sessionId);
				if (!owner || owner.isDestroyed() || event.sender !== owner.webContents)
					throw new Error('Only the owning host window may open a browser page');
				if (typeof viewId !== 'string' || !viewId)
					throw new Error('Invalid native browser presentation');
				const page = await this.ensure(target, size);
				if (!page.window) throw new Error('A native webview already presents this browser tab');
				page.owner = owner;
				page.nativeViews.set(viewId, false);
				return this.state(page);
			}
		);
		ipcMain.handle(
			'browser:pageFrame',
			async (
				event: IpcMainInvokeEvent,
				target: BrowserRelayTarget,
				viewId: string,
				size: BrowserRelayView,
				lastFrameRevision?: number
			) => {
				const page = this.owned(event, target);
				if (!page.nativeViews.has(viewId)) throw new Error('Native browser presentation closed');
				page.nativeViews.set(viewId, true);
				this.resize(page, size);
				this.updatePainting(page);
				return this.frame(target, size, lastFrameRevision);
			}
		);
		ipcMain.handle(
			'browser:pageSuspend',
			(event: IpcMainInvokeEvent, target: BrowserRelayTarget, viewId: string) => {
				const page = this.owned(event, target);
				page.nativeViews.set(viewId, false);
				this.updatePainting(page);
			}
		);
		ipcMain.handle(
			'browser:pageRelease',
			(event: IpcMainInvokeEvent, target: BrowserRelayTarget, viewId: string) => {
				const page = this.owned(event, target);
				page.nativeViews.delete(viewId);
				this.updatePainting(page);
				if (!page.nativeViews.size && !page.remoteRetained) page.window?.destroy();
			}
		);
		ipcMain.handle('browser:pageClose', (event: IpcMainInvokeEvent, target: BrowserRelayTarget) => {
			// Closing is idempotent. The renderer asks for it after the tab has left
			// the store, and by then the tab's webview guest has usually unmounted
			// and taken the page entry with it. A page that is already gone is
			// closed, not an error (MAESTRO-17P).
			const current = this.pages.get(key(target));
			if (!current || current.guest.isDestroyed()) return;
			const page = this.owned(event, target);
			page.window?.destroy();
		});
		ipcMain.handle(
			'browser:pageAction',
			(event: IpcMainInvokeEvent, target: BrowserRelayTarget, action: BrowserPageAction) => {
				this.owned(event, target);
				return this.action(target, action);
			}
		);
		ipcMain.handle(
			'browser:pageInput',
			(event: IpcMainInvokeEvent, target: BrowserRelayTarget, input: BrowserRelayInput) => {
				this.owned(event, target);
				return this.input(target, input);
			}
		);
		ipcMain.on(
			'browser:pageFind',
			(
				event,
				target: BrowserRelayTarget,
				text: string,
				options: { forward?: boolean; findNext?: boolean; matchCase?: boolean }
			) => {
				try {
					event.returnValue = {
						ok: true,
						id: this.owned(event, target).guest.findInPage(text, options),
					};
				} catch (error) {
					event.returnValue = {
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					};
				}
			}
		);
	}
}
