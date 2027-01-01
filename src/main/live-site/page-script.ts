/**
 * The script the proxy adds to the top of each live page. It tells the view
 * where the page is, and does what the view's toolbar asks.
 *
 * It runs beside the dev site's own code, so it holds no secret and the view
 * believes nothing it says (see `parseLiveSiteMessage`). The messages are typed in
 * `shared/liveSite.ts`. It is source text because the main process has no DOM types.
 */

import { LIVE_SITE_MESSAGE } from '../../shared/liveSite';
import { CROSS_SITE_COOKIE } from './rewrite';

export interface PageScriptConfig {
	/** The Maestro page that frames the site: the only one the script talks to. */
	pageOrigin: string;
	/** The names the dev server has on this computer. */
	siteHosts: string[];
	sitePort: string;
	/** The page is on another site than Maestro's, where a browser keeps partitioned cookies only. */
	isCrossSite: boolean;
}

const PAGE_SCRIPT = String.raw`(function (config) {
	const post = (message) =>
		window.parent.postMessage({ source: config.source, ...message }, config.pageOrigin);
	const portOf = (url) =>
		url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');

	// Navigation stays in this frame: history.back() could take Maestro back instead.
	const navigation = window.navigation;
	let reported = '';
	const report = () => {
		const message = {
			type: 'location',
			path: location.pathname + location.search + location.hash,
			title: document.title,
			canGoBack: !!navigation && navigation.canGoBack,
			canGoForward: !!navigation && navigation.canGoForward,
		};
		const key = JSON.stringify(message);
		if (key === reported) return;
		reported = key;
		post(message);
	};
	for (const name of ['pushState', 'replaceState']) {
		const original = history[name];
		history[name] = function (...args) {
			original.apply(this, args);
			report();
		};
	}
	for (const name of ['popstate', 'hashchange', 'pageshow', 'load'])
		window.addEventListener(name, report);
	document.addEventListener('DOMContentLoaded', () => {
		report();
		new MutationObserver(report).observe(document.head, {
			childList: true,
			subtree: true,
			characterData: true,
		});
	});
	report();

	// A URL built at run time can still name the dev server as its own computer knows it.
	const unreachable = new Set();
	const reportUnreachable = (url) => {
		const origin = url.protocol + '//' + url.host;
		if (unreachable.has(origin)) return;
		unreachable.add(origin);
		post({ type: 'unreachable', origin });
	};
	const resolve = (value) => {
		let url;
		try {
			url = new URL(value, document.baseURI);
		} catch {
			return null;
		}
		if (url.host === location.host || !config.siteHosts.includes(url.hostname)) return url;
		if (portOf(url) !== config.sitePort) {
			// From here, another port on localhost is a port on the viewer's own device.
			reportUnreachable(url);
			return url;
		}
		const secure = location.protocol === 'https:' ? 's' : '';
		const scheme = url.protocol.startsWith('ws') ? 'ws' : 'http';
		return new URL(
			scheme + secure + '://' + location.host + url.pathname + url.search + url.hash
		);
	};
	const moved = (given, url) => !!url && url.href !== new URL(given, document.baseURI).href;

	const cookie = config.isCrossSite && Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
	if (cookie)
		Object.defineProperty(Document.prototype, 'cookie', {
			...cookie,
			set(value) {
				const kept = String(value)
					.split(';')
					.filter((part, i) => i === 0 || !/^\s*(samesite|secure|partitioned|domain)\b/i.test(part));
				cookie.set.call(this, [...kept, ' ' + config.crossSiteCookie].join(';'));
			},
		});

	const originalFetch = window.fetch;
	window.fetch = (input, init) => {
		const given = input instanceof Request ? input.url : input;
		const url = resolve(given);
		let request = input;
		if (moved(given, url)) request = input instanceof Request ? new Request(url, input) : url;
		const response = originalFetch.call(window, request, init);
		if (url && url.origin !== location.origin && url.protocol.startsWith('http'))
			response.catch((error) => {
				if (error instanceof TypeError) reportUnreachable(url);
			});
		return response;
	};
	const originalOpen = XMLHttpRequest.prototype.open;
	XMLHttpRequest.prototype.open = function (method, target, ...rest) {
		const url = resolve(target);
		if (url && url.origin !== location.origin)
			this.addEventListener('error', () => reportUnreachable(url));
		return originalOpen.call(this, method, moved(target, url) ? url : target, ...rest);
	};
	for (const name of ['WebSocket', 'EventSource']) {
		window[name] = new Proxy(window[name], {
			construct: (Target, [target, ...rest], newTarget) => {
				const url = resolve(target);
				return Reflect.construct(Target, [moved(target, url) ? url : target, ...rest], newTarget);
			},
		});
	}

	// Most other sites refuse to be framed, so a link to one opens in the stream.
	window.addEventListener('click', (event) => {
		if (event.defaultPrevented || event.button !== 0) return;
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (!link || typeof link.href !== 'string' || link.hasAttribute('download')) return;
		if (link.target && link.target !== '_self' && link.target !== '_top') return;
		const url = resolve(link.href);
		if (!url || !url.protocol.startsWith('http')) return;
		if (url.origin !== location.origin) {
			event.preventDefault();
			post({ type: 'leave', url: url.href });
		} else if (moved(link.href, url)) {
			event.preventDefault();
			location.assign(url.href);
		}
	});

	window.addEventListener('message', (event) => {
		if (event.source !== window.parent || event.origin !== config.pageOrigin) return;
		const message = event.data;
		if (!message || message.source !== config.source) return;
		if (message.type === 'reload') location.reload();
		else if (message.type === 'report') {
			reported = '';
			report();
		}
		else if (message.type === 'back' || message.type === 'forward') {
			const isBack = message.type === 'back';
			if (!navigation || !(isBack ? navigation.canGoBack : navigation.canGoForward)) return;
			const result = navigation[message.type]();
			result.committed.catch((error) => {
				// WebKit refuses this in a sandboxed frame. There is an entry, so history stays in the frame.
				if (error && error.name === 'SecurityError') history[message.type]();
			});
			result.finished.catch(() => {});
		} else if (message.type === 'extract') {
			const body = document.body;
			const value =
				message.format === 'html'
					? document.documentElement.outerHTML
					: body
						? message.format === 'text'
							? body.textContent
							: body.innerText
						: '';
			post({ type: 'content', requestId: message.requestId, value });
		}
	});
})`;

export function buildPageScript(config: PageScriptConfig): string {
	return `${PAGE_SCRIPT}(${JSON.stringify({ ...config, source: LIVE_SITE_MESSAGE, crossSiteCookie: CROSS_SITE_COOKIE })});`;
}

/** Shown for a moment when the dev site redirects to another site, which the stream then opens. */
export function buildLeavePage(url: string, pageOrigin: string): string {
	// `<` cannot end the script element early, whatever the redirect says.
	const literal = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
	const message = literal({ source: LIVE_SITE_MESSAGE, type: 'leave', url });
	return `<!doctype html><meta charset="utf-8"><title>Leaving the dev site</title><script>parent.postMessage(${message},${literal(pageOrigin)})</script><p>This link leaves the dev site.</p>`;
}

/**
 * Shown where the browser did not keep the access cookie. Anyone can load it, so it
 * says nothing about the site, and it cannot know which page frames it.
 */
export function buildBlockedPage(): string {
	const message = JSON.stringify({ source: LIVE_SITE_MESSAGE, type: 'blocked' });
	return `<!doctype html><meta charset="utf-8"><title>Live view</title><script>parent.postMessage(${message},'*')</script><p>This live view needs a cookie that the browser did not keep.</p>`;
}
