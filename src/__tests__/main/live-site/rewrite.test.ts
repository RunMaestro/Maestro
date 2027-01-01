import { describe, expect, it } from 'vitest';
import {
	createBodyRewriter,
	createOriginRewriter,
	LIVE_SITE_HEADER,
	toFrameCookie,
	toFrameResponseHeaders,
	toSiteRequestHeaders,
} from '../../../main/live-site/rewrite';
import type { LiveSiteTarget } from '../../../main/live-site/target';

const FRAME = 'http://192.0.2.10:6001';
const target: LiveSiteTarget = {
	origin: 'http://localhost:5173',
	secure: false,
	hostname: 'localhost',
	host: 'localhost:5173',
	port: 5173,
	addresses: [{ address: '127.0.0.1', family: 4 }],
};
const rewriter = createOriginRewriter(target, FRAME);

async function rewriteBody(chunks: string[], tag?: string): Promise<string> {
	const stream = createBodyRewriter(rewriter, tag);
	for (const chunk of chunks) stream.write(Buffer.from(chunk));
	stream.end();
	const out: Buffer[] = [];
	for await (const chunk of stream) out.push(chunk as Buffer);
	return Buffer.concat(out).toString();
}

const pageScript = { url: `${FRAME}/__maestro_live__/page.js`, nonce: 'n0' };

describe('origin rewriting', () => {
	it.each([
		['http://localhost:5173/a', `${FRAME}/a`],
		['ws://127.0.0.1:5173/hmr', 'ws://192.0.2.10:6001/hmr'],
		['//localhost:5173/a', '//192.0.2.10:6001/a'],
		['http:\\/\\/localhost:5173\\/a', 'http:\\/\\/192.0.2.10:6001\\/a'],
		// Another port, another host and a longer port are other servers.
		['http://localhost:51730/a', 'http://localhost:51730/a'],
		['http://localhost:3000/a', 'http://localhost:3000/a'],
		['http://example.com:5173/a', 'http://example.com:5173/a'],
	])('%s', (given, expected) => {
		expect(rewriter.replace(given)).toBe(expected);
	});

	it('matches a default port that is left out, and not a longer host name', () => {
		const onDefaultPort = createOriginRewriter(
			{ ...target, origin: 'http://localhost', host: 'localhost', port: 80 },
			FRAME
		);
		expect(onDefaultPort.replace('http://localhost/a http://localhost.example/b')).toBe(
			`${FRAME}/a http://localhost.example/b`
		);
		// That is port 443, which is another server.
		expect(onDefaultPort.replace('https://localhost/a')).toBe('https://localhost/a');
	});

	it('puts the page script in the real head, not in one that a comment holds', async () => {
		expect(await rewriteBody(['<!doctype html><!-- <head> --><html><head></head>'], '<s>')).toBe(
			'<!doctype html><!-- <head> --><html><head><s></head>'
		);
	});

	it('drops the headers that Connection names', () => {
		const given = { connection: 'keep-alive, X-Hop', 'x-hop': '1', 'x-kept': '1' };
		expect(toSiteRequestHeaders(given, target, FRAME)).not.toHaveProperty('x-hop');
		const answer = toFrameResponseHeaders(given, rewriter, {
			secure: false,
			pageOrigin: FRAME,
			isCrossSite: false,
			pageScript,
		});
		expect(answer).not.toHaveProperty('x-hop');
		expect(answer).toMatchObject({ 'x-kept': '1' });
	});

	it('holds a host name with an underscore that a chunk ends in', () => {
		const named = createOriginRewriter(
			{ ...target, origin: 'http://dev_app.localhost:5173', hostname: 'dev_app.localhost' },
			FRAME
		);
		expect(named.holdFrom('<img src="http://dev_')).toBe('<img src="'.length);
	});

	it('finds an address split over chunks at any point, and keeps every byte', async () => {
		const text = '<p>é 漢字</p><a href="http://localhost:5173/a/long/path/to/www/host.js">x</a>';
		const bytes = Buffer.from(text);
		for (let at = 1; at < bytes.length; at++) {
			const stream = createBodyRewriter(rewriter);
			stream.write(bytes.subarray(0, at));
			stream.end(bytes.subarray(at));
			const out: Buffer[] = [];
			for await (const chunk of stream) out.push(chunk as Buffer);
			expect(Buffer.concat(out).toString()).toBe(text.replace('http://localhost:5173', FRAME));
		}
	});

	it('does not hold back the end of finished markup, so a streamed page paints', () => {
		const html = '<div>ready</div>';
		expect(rewriter.holdFrom(html)).toBe(html.length);
	});
});

describe('page script injection', () => {
	it('goes first in the head, also when the head arrives in two chunks', async () => {
		expect(await rewriteBody(['<!doctype html><html><he', 'ad lang="x"><title>a'], '<T>')).toBe(
			'<!doctype html><html><head lang="x"><T><title>a'
		);
	});

	it('stays behind the doctype of a page with no head', async () => {
		expect(await rewriteBody(['<!doctype html><p>a'], '<T>')).toBe('<!doctype html><T><p>a');
	});
});

describe('request headers', () => {
	it('gives the dev server its own origin and none of Maestro’s cookies', () => {
		const headers = toSiteRequestHeaders(
			{
				host: '192.0.2.10:6001',
				origin: FRAME,
				referer: `${FRAME}/page`,
				cookie: 'maestro_web_session=secret; theme=dark; maestro_live_6001=secret',
				connection: 'keep-alive',
			},
			target,
			FRAME
		);
		expect(headers).toMatchObject({
			host: 'localhost:5173',
			origin: 'http://localhost:5173',
			referer: 'http://localhost:5173/page',
			cookie: 'theme=dark',
			[LIVE_SITE_HEADER]: '1',
		});
		expect(headers.connection).toBeUndefined();
	});
});

describe('response headers', () => {
	const rewrite = (headers: Record<string, string | string[]>, secure = false) =>
		toFrameResponseHeaders(headers, rewriter, {
			secure,
			pageOrigin: 'http://192.0.2.10:6000',
			isCrossSite: false,
			pageScript,
		});

	it('lets only the Maestro page frame the site', () => {
		const headers = rewrite({
			'x-frame-options': 'DENY',
			'content-security-policy':
				"default-src 'self'; connect-src ws://localhost:5173; frame-ancestors 'none'; upgrade-insecure-requests",
		});
		expect(headers['x-frame-options']).toBeUndefined();
		expect(headers['cross-origin-resource-policy']).toBe('same-origin');
		expect(headers['cache-control']).toBe('no-cache');
		expect(headers['content-security-policy']).toBe(
			"default-src 'self'; connect-src ws://192.0.2.10:6001, frame-ancestors http://192.0.2.10:6000"
		);
	});

	it('cannot set, replace or clear a cookie of Maestro’s', () => {
		const headers = rewrite({
			'set-cookie': [
				'maestro_web_session=planted; Path=/',
				'sid=1; Domain=localhost; Secure; SameSite=None; HttpOnly',
			],
			'clear-site-data': '"cookies"',
		});
		expect(headers['set-cookie']).toEqual(['sid=1; SameSite=Lax; HttpOnly']);
		expect(headers['clear-site-data']).toBeUndefined();
	});

	it('keeps a Secure cookie over HTTPS', () => {
		expect(rewrite({ 'set-cookie': ['sid=1; Secure; SameSite=None'] }, true)['set-cookie']).toEqual(
			['sid=1; Secure; SameSite=None']
		);
	});

	it('keeps a redirect on the site', () => {
		expect(rewrite({ location: 'http://localhost:5173/next' }).location).toBe(`${FRAME}/next`);
	});
});

it('gives a cookie of a page on another site what a browser needs to keep it', () => {
	const options = { secure: true, isCrossSite: true };
	expect(toFrameCookie('sid=1; Path=/; Domain=localhost; SameSite=Lax; HttpOnly', options)).toBe(
		'sid=1; Path=/; HttpOnly; SameSite=None; Secure; Partitioned'
	);
	expect(toFrameCookie('maestro_live_1=x', options)).toBeNull();
});

it.each([
	// Only the page's own nonce: the script gets its address, and nothing else changes.
	["script-src 'nonce-page'", `script-src 'nonce-page' ${pageScript.url}`],
	["script-src 'unsafe-inline'", `script-src 'unsafe-inline' ${pageScript.url}`],
	// A browser ignores addresses here.
	[
		"script-src 'nonce-page' 'strict-dynamic'",
		"script-src 'nonce-page' 'strict-dynamic' 'nonce-n0'",
	],
	[
		"script-src 'self'; script-src-elem 'none'",
		`script-src 'self'; script-src-elem ${pageScript.url}`,
	],
	["default-src 'none'", `default-src 'none'; script-src ${pageScript.url}`],
	["img-src 'self'", "img-src 'self'"],
])('lets its script run under the policy %s', (policy, expected) => {
	const headers = toFrameResponseHeaders({ 'content-security-policy': policy }, rewriter, {
		secure: true,
		pageOrigin: 'https://[::1]',
		isCrossSite: false,
		pageScript,
	});
	expect(headers['content-security-policy']).toBe(expected);
});

it.each([
	['<html><head data-a=">">x</head>', '<html><head data-a=">"><s>x</head>'],
	["<html><script>a = '<head>'</script>", "<html><s><script>a = '<head>'</script>"],
])('finds where the head starts in %s', async (html, expected) => {
	expect(await rewriteBody([html], '<s>')).toBe(expected);
});

it('does not bring back a header that Connection names', () => {
	const headers = { connection: 'cookie, origin', cookie: 'sid=1', origin: FRAME };
	const request = toSiteRequestHeaders(headers, target, FRAME);
	expect(request).not.toHaveProperty('cookie');
	expect(request).not.toHaveProperty('origin');
	const answer = { connection: 'cache-control', 'cache-control': 'no-store' };
	const options = { secure: true, pageOrigin: FRAME, isCrossSite: true, pageScript };
	expect(toFrameResponseHeaders(answer, rewriter, options)).toMatchObject({
		'cache-control': 'private, no-cache',
	});
});
