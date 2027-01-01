import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { buildPageScript } from '../../../main/live-site/page-script';
import { LIVE_SITE_MESSAGE } from '../../../shared/liveSite';

const ORIGIN = 'http://192.0.2.10:6001';

function press(type: 'back' | 'forward', navigation: unknown) {
	const { window } = new JSDOM('<head></head>', { url: `${ORIGIN}/`, runScripts: 'outside-only' });
	// What every browser has and jsdom does not.
	Object.assign(window, { navigation, fetch: vi.fn(), EventSource: class {} });
	const go = vi.spyOn(window.history, type).mockImplementation(() => {});
	window.eval(
		buildPageScript({
			pageOrigin: ORIGIN,
			siteHosts: ['localhost'],
			sitePort: '5173',
			isCrossSite: false,
		})
	);
	window.dispatchEvent(
		new window.MessageEvent('message', {
			data: { source: LIVE_SITE_MESSAGE, type },
			origin: ORIGIN,
			source: window.parent as never,
		})
	);
	return go;
}

const settled = (committed: Promise<unknown>) => ({ committed, finished: committed });
const refusal = (name: string) => () =>
	settled(Promise.reject(Object.assign(new Error('refused'), { name })));

it('goes back through history where WebKit refuses the Navigation API in a frame', async () => {
	const go = press('back', { canGoBack: true, back: refusal('SecurityError') });
	await vi.waitFor(() => expect(go).toHaveBeenCalledTimes(1), { interval: 5 });
});

it.each([
	['the frame has no earlier page', { canGoBack: false, back: refusal('SecurityError') }],
	['the page itself stopped the navigation', { canGoBack: true, back: refusal('AbortError') }],
	['the browser cannot say whether there is one', undefined],
])('never moves Maestro: no history when %s', async (_case, navigation) => {
	const go = press('back', navigation);
	await new Promise((resolve) => setImmediate(resolve));
	expect(go).not.toHaveBeenCalled();
});

it('keeps the cookies that the page sets in a frame on another site', () => {
	const { window } = new JSDOM('', {
		url: 'https://site.example.net/',
		runScripts: 'outside-only',
	});
	Object.assign(window, { fetch: vi.fn(), EventSource: class {} });
	const write = vi.spyOn(window.Document.prototype, 'cookie', 'set');
	window.eval(
		buildPageScript({
			pageOrigin: 'https://maestro.example.com',
			siteHosts: ['localhost'],
			sitePort: '5173',
			isCrossSite: true,
		})
	);
	window.document.cookie = 'theme=dark; path=/; SameSite=Lax; domain=localhost';
	expect(write).toHaveBeenCalledWith('theme=dark; path=/; SameSite=None; Secure; Partitioned');
});

describe('a page that may stay blank', () => {
	const HERE = 'https://site.example.net';

	function load(html = '<div id="root"></div>') {
		const { window } = new JSDOM(`<head></head>${html}`, {
			url: `${HERE}/home/details?id=1`,
			runScripts: 'outside-only',
		});
		const sockets: string[] = [];
		const fetch = vi.fn();
		Object.assign(window, {
			fetch,
			Request: class {},
			EventSource: class {},
			WebSocket: class {
				constructor(url: string | URL) {
					sockets.push(String(url));
				}
			},
		});
		const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
		const box = () => ({ width: 10, height: 10 }) as DOMRect;
		window.HTMLElement.prototype.getBoundingClientRect = box;
		window.Range.prototype.getBoundingClientRect = box;
		window.eval(
			buildPageScript({
				pageOrigin: HERE,
				siteHosts: ['localhost', 'app.example.test'],
				sitePort: '8089',
				isCrossSite: true,
			})
		);
		const last = () => {
			const sent = post.mock.calls.map(([message]) => message as { type: string });
			return sent.filter(({ type }) => type === 'status').at(-1);
		};
		const status = () => {
			window.dispatchEvent(
				new window.MessageEvent('message', {
					data: { source: LIVE_SITE_MESSAGE, type: 'report' },
					origin: HERE,
					source: window.parent as never,
				})
			);
			return last();
		};
		return { window, fetch, sockets, status, last };
	}

	it('sends what the page builds at run time to the site, and never another port', () => {
		const { window, sockets } = load();
		const script = window.document.createElement('script');
		script.src = 'https://app.example.test:8089/chunk.js';
		expect(script.src).toBe(`${HERE}/chunk.js`);
		script.setAttribute('SRC', 'https://localhost:8089/other.js');
		expect(script.src).toBe(`${HERE}/other.js`);
		script.src = 'https://localhost:3001/remote.js';
		expect(script.src).toBe('https://localhost:3001/remote.js');
		window.eval(`new WebSocket('wss://' + location.hostname + ':8089/ws')`);
		window.eval(`new WebSocket('wss://' + location.hostname + ':9000/ws')`);
		expect(sockets).toEqual(['wss://site.example.net/ws', 'wss://site.example.net:9000/ws']);
	});

	it('notices a page that clears what it showed', async () => {
		const { window, status, last } = load('<p>Loading</p>');
		expect(status()).toMatchObject({ isBlank: false });
		window.document.querySelector('p')!.remove();
		await vi.waitFor(() => expect(last()).toMatchObject({ isBlank: true }), { timeout: 3_000 });
	});

	it('gives the page the failure of its own request', async () => {
		const { window, fetch } = load();
		const error = new Error('offline');
		fetch.mockRejectedValue(error);
		await expect(window.fetch('/api/startup')).rejects.toBe(error);
	});

	it('says which error came first', () => {
		const { window, status } = load();
		expect(status()).toMatchObject({ isBlank: true, problem: null });
		window.dispatchEvent(new window.ErrorEvent('error', { message: 'No session' }));
		window.dispatchEvent(new window.ErrorEvent('error', { message: 'Later' }));
		expect(status()).toMatchObject({
			isBlank: true,
			problem: { kind: 'error', detail: 'No session' },
		});
	});

	it('names a script that did not load', () => {
		const { window, status } = load();
		const script = window.document.createElement('script');
		script.src = '/static/main.js';
		window.document.head.append(script);
		expect(status()).toMatchObject({ isLoading: true, waiting: '/static/main.js' });
		script.dispatchEvent(new window.Event('error'));
		expect(status()).toMatchObject({
			waiting: '',
			problem: { kind: 'file', detail: '/static/main.js' },
		});
	});

	it('tells of a refused request, unless an error says more', async () => {
		const { window, fetch, status } = load();
		fetch.mockResolvedValue({ status: 401 });
		await window.fetch('/api/me');
		expect(status()).toMatchObject({ problem: { kind: 'refused', detail: '401 /api/me' } });
		window.dispatchEvent(new window.ErrorEvent('error', { message: 'No user' }));
		expect(status()).toMatchObject({ problem: { kind: 'error', detail: 'No user' } });
	});

	it.each([
		['text', '<p>Hello</p>', false],
		['text in an element without a box', '<b style="display: contents">Hello</b>', false],
		['a control', '<button></button>', false],
		['an empty shell', '<div id="root"><div></div></div>', true],
	])('looks for something to see: %s', (_what, html, isBlank) => {
		expect(load(html).status()).toMatchObject({ isBlank });
	});
});
