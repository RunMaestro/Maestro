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

	// Without this, a page that fails at its start is a blank area and no reason.
	const finished = new Set();
	const pending = new Set();
	let problem = null;
	let sentStatus = '';
	let timer = 0;
	const MEDIA = /^(img|svg|canvas|video|iframe|object|embed|input|button|select|textarea)$/;
	const hasSize = (box) => box.width > 0 && box.height > 0;
	const isOpaque = (element) => {
		// An element without a box of its own shows what is in it.
		while (element && getComputedStyle(element).display === 'contents')
			element = element.parentElement;
		return (
			!element ||
			!element.checkVisibility ||
			element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
		);
	};
	/** host: the element whose look decides, which for text in a shadow root is not its parent. */
	const showsText = (host) => (node) => {
		if (node.nodeType !== 3 || !node.data.trim()) return false;
		const range = document.createRange();
		range.selectNodeContents(node);
		return hasSize(range.getBoundingClientRect()) && isOpaque(host);
	};
	const hasContent = (root) => {
		if (root.host && [...root.childNodes].some(showsText(root.host))) return true;
		for (const element of root.querySelectorAll('*')) {
			if (element.shadowRoot && hasContent(element.shadowRoot)) return true;
			const isMedia =
				MEDIA.test(element.localName) ||
				// Its closed shadow root cannot be read.
				(!element.shadowRoot &&
					element.localName.includes('-') &&
					customElements.get(element.localName));
			if (isMedia && hasSize(element.getBoundingClientRect()) && isOpaque(element)) return true;
			if ([...element.childNodes].some(showsText(element))) return true;
		}
		return false;
	};
	const nameOf = (url) => (url.origin === location.origin ? '' : url.origin) + url.pathname;
	const checkStatus = () => {
		const isBlank = !hasContent(document);
		const script = [...document.scripts].find(
			({ src, type, noModule }) =>
				src && !noModule && !finished.has(src) && (!type || /module|javascript/.test(type))
		);
		const [waiting] = script ? [new URL(script.src)] : pending;
		const message = {
			type: 'status',
			started: false,
			isBlank,
			isLoading: document.readyState !== 'complete' || !!waiting,
			files: finished.size,
			waiting: waiting ? nameOf(waiting) : '',
			problem,
		};
		const key = JSON.stringify(message);
		if (isBlank) watchStatus();
		else {
			clearInterval(timer);
			timer = 0;
		}
		if (key === sentStatus) return;
		sentStatus = key;
		post(message);
	};
	const watchStatus = () => {
		if (!timer) timer = setInterval(checkStatus, 1000);
	};
	const reportProblem = (kind, detail) => {
		// A page often fails because of the first thing that went wrong. A 401 may be normal.
		if (!problem || (problem.kind === 'refused' && kind !== 'refused'))
			problem = { kind, detail: String(detail).slice(0, 300) };
		watchStatus();
	};
	if (window.PerformanceObserver)
		new PerformanceObserver((list) => {
			for (const { name } of list.getEntries()) finished.add(name);
		}).observe({ type: 'resource', buffered: true });
	window.addEventListener(
		'error',
		(event) => {
			const from = event.target;
			if (!(from instanceof Element)) {
				if (event.message && !event.message.startsWith('ResizeObserver loop'))
					reportProblem('error', event.message);
				return;
			}
			const isScript = from.localName === 'script';
			if (!isScript && !(from.localName === 'link' && from.relList.contains('stylesheet'))) return;
			const url = resolve(isScript ? from.src : from.href);
			if (!url) return;
			finished.add(url.href);
			if (url.origin !== location.origin) reportUnreachable(url);
			reportProblem('file', nameOf(url));
		},
		true
	);
	window.addEventListener('unhandledrejection', ({ reason }) =>
		reportProblem('error', (reason && reason.message) || reason)
	);
	const worker = navigator.serviceWorker;
	if (worker) {
		const { register } = worker;
		worker.register = (...args) => {
			// The page gets this promise, as with fetch.
			return register.apply(worker, args).catch((error) => {
				reportProblem('service-worker', '');
				throw error;
			});
		};
	}
	post({ type: 'status', started: true, isBlank: true, isLoading: true, files: 0, waiting: '', problem });
	watchStatus();
	// An app can also show something and then clear it.
	new MutationObserver(watchStatus).observe(document, {
		childList: true,
		subtree: true,
		characterData: true,
		attributeFilter: ['class', 'style', 'hidden'],
	});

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
		if (url.host === location.host) return url;
		// Code that adds the dev server's own port to this page's name, as webpack's hot reload does.
		const isHere = url.hostname === location.hostname;
		if (!isHere && !config.siteHosts.includes(url.hostname)) return url;
		if (portOf(url) !== config.sitePort) {
			if (isHere) return url;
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

	const reportRefusal = (url, status) => {
		if (status === 401 || status === 403) reportProblem('refused', status + ' ' + nameOf(url));
	};
	const originalFetch = window.fetch;
	window.fetch = (input, init) => {
		const given = input instanceof Request ? input.url : input;
		const url = resolve(given);
		let request = input;
		if (moved(given, url)) request = input instanceof Request ? new Request(url, input) : url;
		const response = originalFetch.call(window, request, init);
		if (!url) return response;
		pending.add(url);
		// The page gets this promise, so a failure that it does not handle is still reported.
		return response.then(
			(answer) => {
				pending.delete(url);
				reportRefusal(url, answer.status);
				return answer;
			},
			(error) => {
				pending.delete(url);
				const isOther = url.origin !== location.origin && url.protocol.startsWith('http');
				if (isOther && error instanceof TypeError) reportUnreachable(url);
				throw error;
			}
		);
	};
	const requests = new WeakMap();
	const originalOpen = XMLHttpRequest.prototype.open;
	XMLHttpRequest.prototype.open = function (method, target, ...rest) {
		const url = resolve(target);
		if (requests.has(this)) {
			// Opening it again cancels what it was doing, without an event.
			pending.delete(requests.get(this));
		} else {
			this.addEventListener('loadstart', () => pending.add(requests.get(this)));
			this.addEventListener('loadend', () => {
				pending.delete(requests.get(this));
				reportRefusal(requests.get(this), this.status);
			});
		}
		requests.set(this, url || new URL(location.href));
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

	for (const [type, name] of [
		['HTMLScriptElement', 'src'],
		['HTMLLinkElement', 'href'],
		['HTMLImageElement', 'src'],
	]) {
		const { prototype } = window[type];
		const property = Object.getOwnPropertyDescriptor(prototype, name);
		const { setAttribute } = prototype;
		const toSite = (value) => {
			// Only a full address can name the dev server. An image can be megabytes of data: URL.
			const url = /^\s*(https?:)?\/\//i.test(value) ? resolve(value) : null;
			return url && moved(value, url) ? url.href : value;
		};
		Object.defineProperty(prototype, name, {
			...property,
			set(value) {
				property.set.call(this, toSite(value));
			},
		});
		prototype.setAttribute = function (attribute, value) {
			const isAddress = String(attribute).toLowerCase() === name;
			setAttribute.call(this, attribute, isAddress ? toSite(value) : value);
		};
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
			sentStatus = '';
			checkStatus();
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
