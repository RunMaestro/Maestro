import { describe, expect, it } from 'vitest';
import { LIVE_SITE_MESSAGE, parseLiveSiteMessage } from '../../shared/liveSite';

const parse = (message: object) => parseLiveSiteMessage({ source: LIVE_SITE_MESSAGE, ...message });

describe('parseLiveSiteMessage', () => {
	it('reads where the page is', () => {
		expect(parse({ type: 'location', path: '/a?b#c', title: 'A', canGoBack: true })).toEqual({
			type: 'location',
			path: '/a?b#c',
			title: 'A',
			canGoBack: true,
			canGoForward: false,
		});
	});

	// The path is shown after the dev site's origin, so it must not be able to change that.
	it.each(['@evil.example/', '//evil.example/', '/\\evil.example/', 'https://evil.example/', 7])(
		'refuses the path %s',
		(path) => {
			expect(parse({ type: 'location', path, title: '' })).toBeNull();
		}
	);

	it('sends the stream to web addresses only', () => {
		expect(parse({ type: 'leave', url: 'https://example.com/x' })).toEqual({
			type: 'leave',
			url: 'https://example.com/x',
		});
		expect(parse({ type: 'leave', url: 'file:///etc/passwd' })).toBeNull();
		expect(parse({ type: 'leave', url: 'javascript:alert(1)' })).toBeNull();
	});

	it('keeps only short, known facts of a status', () => {
		const status = { type: 'status', isBlank: true, files: 2, waiting: '/a.js' };
		expect(
			parse({ ...status, problem: { kind: 'error', detail: 'x'.repeat(9_999) } })
		).toMatchObject({ ...status, problem: { kind: 'error', detail: 'x'.repeat(300) } });
		expect(
			parse({ ...status, files: {}, waiting: {}, problem: { kind: 'html', detail: '' } })
		).toMatchObject({ files: 0, waiting: '', problem: null });
	});

	it('ignores messages that are not from the page script', () => {
		expect(parseLiveSiteMessage({ type: 'leave', url: 'https://example.com/' })).toBeNull();
		expect(parseLiveSiteMessage('leave')).toBeNull();
		expect(parseLiveSiteMessage(null)).toBeNull();
	});
});
