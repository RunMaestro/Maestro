import { describe, it, expect } from 'vitest';
import { urlTransformAllowingMaestro } from '../../../renderer/utils/markdownUrlTransform';

describe('urlTransformAllowingMaestro', () => {
	it('keeps http(s) and internal schemes', () => {
		expect(urlTransformAllowingMaestro('https://x.com')).toBe('https://x.com');
		expect(urlTransformAllowingMaestro('maestro://agent/1')).toBe('maestro://agent/1');
		expect(urlTransformAllowingMaestro('file:///tmp/a.png')).toBe('file:///tmp/a.png');
	});

	it('keeps routing-hinted http(s) URLs intact for the click handler', () => {
		expect(urlTransformAllowingMaestro('maestro+https://x.com/p')).toBe('maestro+https://x.com/p');
		expect(urlTransformAllowingMaestro('system+http://localhost:5173')).toBe(
			'system+http://localhost:5173'
		);
	});

	it('blanks a hint in front of a dangerous scheme', () => {
		expect(urlTransformAllowingMaestro('maestro+javascript:alert(1)')).toBe('');
		expect(urlTransformAllowingMaestro('javascript:alert(1)')).toBe('');
		expect(urlTransformAllowingMaestro('JAVASCRIPT:alert(1)')).toBe('');
		expect(urlTransformAllowingMaestro('vbscript:msgbox(1)')).toBe('');
		expect(urlTransformAllowingMaestro('data:text/html,<script>alert(1)</script>')).toBe('');
	});

	it('preserves relative URLs, fragments, queries with colons, and safe protocols', () => {
		expect(urlTransformAllowingMaestro('/docs/guide')).toBe('/docs/guide');
		expect(urlTransformAllowingMaestro('#section:1')).toBe('#section:1');
		expect(urlTransformAllowingMaestro('path/file?time=12:30')).toBe('path/file?time=12:30');
		expect(urlTransformAllowingMaestro('mailto:dev@example.com')).toBe('mailto:dev@example.com');
		expect(urlTransformAllowingMaestro('tel:+15551234567')).toBe('tel:+15551234567');
		expect(urlTransformAllowingMaestro('maestro-file:///tmp/readme.md')).toBe(
			'maestro-file:///tmp/readme.md'
		);
	});
});
