/**
 * Live Browser Visual + Runtime Probe for Maestro's Self-Improvement Loop.
 *
 * Captures a screenshot JPEG data URL and lightweight DOM/runtime diagnostics
 * (visible text, broken images, error boundaries, blank screen detection) from
 * a session's active browser tab so the Auto-Optimize critic evaluates the real
 * rendered app instead of rubber-stamping agent prose.
 */

import { BrowserWindow, webContents, type WebContents } from 'electron';
import { logger } from '../utils/logger';
import { isAllowedBrowserTabPartition } from '../../shared/browserTabPartition';
import { isHttpOrHttpsUrl, type LiveBrowserSnapshot } from '../../shared/selfImprove';

const LOG_CONTEXT = 'SelfImprove:BrowserProbe';
const MAX_SCREENSHOT_WIDTH = 1280;
const JPEG_QUALITY = 75;
const JS_PROBE_TIMEOUT_MS = 3500;
const FALLBACK_LOAD_TIMEOUT_MS = 7000;
const FALLBACK_HYDRATE_DELAY_MS = 1200;

export interface BrowserProbeTarget {
	url: string;
	partition?: string;
}

const DOM_INSPECT_SCRIPT = `(function() {
  try {
    var text = ((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').trim();
    var imgs = Array.prototype.slice.call(document.querySelectorAll('img'));
    var brokenImages = [];
    for (var i = 0; i < imgs.length && brokenImages.length < 6; i++) {
      var img = imgs[i];
      if (img.complete && img.naturalWidth === 0) {
        brokenImages.push(img.getAttribute('src') || img.alt || '(img)');
      }
    }
    var errorSignals = [];
    var patterns = [
      /something went wrong/i,
      /unhandled runtime error/i,
      /cannot read propert/i,
      /is not a function/i,
      /failed to fetch/i,
      /asset unavailable/i,
      /\\bsyntaxerror\\b/i,
      /\\breferenceerror\\b/i,
      /\\btypeerror\\b/i
    ];
    for (var p = 0; p < patterns.length; p++) {
      var m = text.match(patterns[p]);
      if (m) errorSignals.push('Visible error text: "' + m[0] + '"');
    }
    var alerts = document.querySelectorAll('[role="alert"], .error-boundary, [data-testid*="error"]');
    for (var a = 0; a < alerts.length && errorSignals.length < 6; a++) {
      var t = (alerts[a].textContent || '').replace(/\\s+/g, ' ').trim();
      if (t && t.length <= 160 && errorSignals.indexOf(t) === -1) {
        errorSignals.push('Alert: ' + t);
      }
    }
    if (document.readyState === 'complete' && text.length < 15 && document.querySelectorAll('canvas, svg, img').length === 0) {
      errorSignals.push('Page appears blank after load');
    }
    return {
      url: String(window.location.href || ''),
      title: String(document.title || ''),
      visibleTextSnippet: text.slice(0, 1400),
      brokenImages: brokenImages,
      errorSignals: errorSignals.slice(0, 6)
    };
  } catch (e) {
    return {
      url: '',
      title: '',
      visibleTextSnippet: '',
      brokenImages: [],
      errorSignals: ['DOM probe error: ' + String(e)]
    };
  }
})();`;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	return Promise.race([
		promise.finally(() => {
			if (timer) clearTimeout(timer);
		}),
		new Promise<T>((resolve) => {
			timer = setTimeout(() => resolve(fallback), ms);
		}),
	]);
}

function normalizeUrlOriginAndPath(rawUrl: string): { origin: string; href: string } | null {
	try {
		const u = new URL(rawUrl);
		return { origin: u.origin.toLowerCase(), href: u.href };
	} catch {
		return null;
	}
}

function findLiveMatchingWebContents(targetUrl: string): WebContents | null {
	const parsedTarget = normalizeUrlOriginAndPath(targetUrl);
	if (!parsedTarget) return null;

	let all: WebContents[];
	try {
		all = webContents.getAllWebContents();
	} catch {
		return null;
	}

	let originMatch: WebContents | null = null;
	for (const wc of all) {
		if (wc.isDestroyed()) continue;
		const type = wc.getType();
		if (type !== 'webview' && type !== 'window') continue;
		// Skip the Maestro app UI itself (served on file:// or /<token>/desktop).
		const wcUrl = wc.getURL();
		if (!isHttpOrHttpsUrl(wcUrl)) continue;
		const parsedWc = normalizeUrlOriginAndPath(wcUrl);
		if (!parsedWc) continue;
		if (parsedWc.href === parsedTarget.href) {
			return wc;
		}
		if (!originMatch && parsedWc.origin === parsedTarget.origin) {
			originMatch = wc;
		}
	}
	return originMatch;
}

async function captureFromWebContents(
	wc: WebContents,
	fallbackUrl: string
): Promise<LiveBrowserSnapshot | null> {
	if (wc.isDestroyed()) return null;

	const domResult = await withTimeout(
		wc.executeJavaScript(DOM_INSPECT_SCRIPT, true).catch(() => null),
		JS_PROBE_TIMEOUT_MS,
		null
	);

	let screenshotDataUrl: string | undefined;
	try {
		const image = await withTimeout(
			wc.capturePage().catch(() => null),
			JS_PROBE_TIMEOUT_MS,
			null
		);
		if (image && !image.isEmpty()) {
			const size = image.getSize();
			const scaled =
				size.width > MAX_SCREENSHOT_WIDTH
					? image.resize({ width: MAX_SCREENSHOT_WIDTH, quality: 'good' })
					: image;
			const jpeg = scaled.toJPEG(JPEG_QUALITY);
			if (jpeg.length > 0) {
				screenshotDataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
			}
		}
	} catch {
		// Screenshot is best-effort; DOM telemetry is still valuable.
	}

	const raw = (domResult && typeof domResult === 'object' ? domResult : {}) as Partial<
		Omit<LiveBrowserSnapshot, 'screenshotDataUrl'>
	>;

	return {
		url: typeof raw.url === 'string' && raw.url ? raw.url : wc.getURL() || fallbackUrl,
		title: typeof raw.title === 'string' ? raw.title : wc.getTitle() || '',
		visibleTextSnippet: typeof raw.visibleTextSnippet === 'string' ? raw.visibleTextSnippet : '',
		brokenImages: Array.isArray(raw.brokenImages)
			? raw.brokenImages.filter((s): s is string => typeof s === 'string').slice(0, 6)
			: [],
		errorSignals: Array.isArray(raw.errorSignals)
			? raw.errorSignals.filter((s): s is string => typeof s === 'string').slice(0, 6)
			: [],
		screenshotDataUrl,
	};
}

async function captureWithTemporaryOffscreenWindow(
	target: BrowserProbeTarget
): Promise<LiveBrowserSnapshot | null> {
	if (!target.partition || !isAllowedBrowserTabPartition(target.partition)) {
		return null;
	}

	let win: BrowserWindow | null = null;
	try {
		win = new BrowserWindow({
			show: false,
			width: 1280,
			height: 800,
			useContentSize: true,
			frame: false,
			backgroundColor: '#18181b',
			webPreferences: {
				offscreen: true,
				partition: target.partition,
				nodeIntegration: false,
				nodeIntegrationInSubFrames: false,
				contextIsolation: true,
				sandbox: true,
				webSecurity: true,
				allowRunningInsecureContent: false,
				backgroundThrottling: false,
			},
		});
		const wc = win.webContents;
		wc.setAudioMuted(true);
		wc.setWindowOpenHandler(() => ({ action: 'deny' }));

		const loadDone = new Promise<void>((resolve) => {
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				resolve();
			};
			wc.once('did-finish-load', () => {
				setTimeout(done, FALLBACK_HYDRATE_DELAY_MS);
			});
			wc.once('did-fail-load', () => done());
			setTimeout(done, FALLBACK_LOAD_TIMEOUT_MS);
		});

		void wc.loadURL(target.url).catch(() => {});
		await loadDone;

		return await captureFromWebContents(wc, target.url);
	} catch (err) {
		logger.debug(
			`Temporary offscreen browser probe failed: ${err instanceof Error ? err.message : String(err)}`,
			LOG_CONTEXT
		);
		return null;
	} finally {
		if (win && !win.isDestroyed()) {
			try {
				win.destroy();
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}

/**
 * Capture a live visual + DOM runtime snapshot for the given browser tab target.
 * Prefers an already-mounted live webContents (instant, ~50ms) and falls back
 * to a short-lived offscreen BrowserWindow sharing the tab's validated partition.
 */
export async function captureLiveBrowserSnapshot(
	target: BrowserProbeTarget | null | undefined
): Promise<LiveBrowserSnapshot | null> {
	if (!target || !isHttpOrHttpsUrl(target.url)) {
		return null;
	}

	const existing = findLiveMatchingWebContents(target.url);
	if (existing) {
		return captureFromWebContents(existing, target.url);
	}

	return captureWithTemporaryOffscreenWindow(target);
}
