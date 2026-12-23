/**
 * @file browserTabUrl.test.ts
 * @description Tests for the URL rules shared by `maestro-cli open-browser`
 * and the `open_browser_tab` WebSocket handler.
 *
 * The invariant that matters: `file:` passes only when the caller opts in, and
 * never for a network location, while script-bearing schemes never pass.
 */

import { describe, it, expect } from 'vitest';
import { localPathToFileUrl, parseOpenBrowserTabUrl } from '../../shared/browserTabUrl';

const httpOnly = { defaultScheme: 'http', allowFile: false } as const;
const withFile = { defaultScheme: 'https', allowFile: true } as const;

describe('parseOpenBrowserTabUrl', () => {
	it('accepts http(s) URLs as given', () => {
		expect(parseOpenBrowserTabUrl('https://example.com/a?b=1', httpOnly)).toEqual({
			ok: true,
			url: 'https://example.com/a?b=1',
			protocol: 'https:',
		});
	});

	it('prepends the default scheme to scheme-less host:port input', () => {
		expect(parseOpenBrowserTabUrl('localhost:3000', httpOnly)).toMatchObject({
			ok: true,
			url: 'http://localhost:3000/',
		});
		expect(parseOpenBrowserTabUrl('example.com', withFile)).toMatchObject({
			ok: true,
			url: 'https://example.com/',
		});
	});

	it('keeps a scheme-less input whose query holds a URL scheme-less', () => {
		expect(parseOpenBrowserTabUrl('localhost:3000/?r=http://x', httpOnly)).toMatchObject({
			ok: true,
			url: 'http://localhost:3000/?r=http://x',
		});
	});

	it('rejects empty and unparseable input', () => {
		expect(parseOpenBrowserTabUrl('   ', httpOnly)).toEqual({ ok: false, reason: 'invalid' });
		expect(parseOpenBrowserTabUrl('not a url', httpOnly)).toEqual({ ok: false, reason: 'invalid' });
	});

	it('rejects scheme-less input that parses with userinfo', () => {
		expect(parseOpenBrowserTabUrl('foo:bar@baz', httpOnly)).toEqual({
			ok: false,
			reason: 'invalid',
		});
	});

	it('rejects file: unless the caller allows it', () => {
		expect(parseOpenBrowserTabUrl('file:///tmp/a.html', httpOnly)).toEqual({
			ok: false,
			reason: 'protocol',
			protocol: 'file:',
		});
		expect(parseOpenBrowserTabUrl('file:///tmp/a.html', withFile)).toEqual({
			ok: true,
			url: 'file:///tmp/a.html',
			protocol: 'file:',
		});
	});

	it('accepts file://localhost as a local file', () => {
		expect(parseOpenBrowserTabUrl('file://localhost/tmp/a.html', withFile)).toMatchObject({
			ok: true,
		});
	});

	it.each(['file://server/share/a.html', 'file:////server/share/a.html'])(
		'rejects network file URL %s',
		(url) => {
			expect(parseOpenBrowserTabUrl(url, withFile)).toEqual({
				ok: false,
				reason: 'network-file',
				protocol: 'file:',
			});
		}
	);

	it.each(['javascript://alert(1)', 'ftp://example.com/x', 'chrome://settings'])(
		'rejects %s even when file: is allowed',
		(url) => {
			expect(parseOpenBrowserTabUrl(url, withFile)).toMatchObject({
				ok: false,
				reason: 'protocol',
			});
		}
	);

	it.each(['javascript:alert(1)', 'mailto:a@example.com'])(
		'never opens scheme-without-slashes input %s',
		(url) => {
			expect(parseOpenBrowserTabUrl(url, withFile).ok).toBe(false);
		}
	);
});

describe('localPathToFileUrl', () => {
	it('encodes each POSIX segment', () => {
		expect(localPathToFileUrl('/Users/me/My Site/a#b?.html')).toBe(
			'file:///Users/me/My%20Site/a%23b%3F.html'
		);
	});

	it('keeps a Windows drive letter and flips backslashes', () => {
		expect(localPathToFileUrl('C:\\Users\\me\\My Site\\x.html')).toBe(
			'file:///C:/Users/me/My%20Site/x.html'
		);
		expect(localPathToFileUrl('D:/a/b.htm')).toBe('file:///D:/a/b.htm');
	});

	it('produces a URL the shared parser accepts unchanged', () => {
		const url = localPathToFileUrl('/tmp/report v2.html');
		expect(parseOpenBrowserTabUrl(url, withFile)).toEqual({ ok: true, url, protocol: 'file:' });
	});
});
