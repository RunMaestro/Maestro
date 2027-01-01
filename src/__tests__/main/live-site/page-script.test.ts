import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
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
