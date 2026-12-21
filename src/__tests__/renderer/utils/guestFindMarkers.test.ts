/**
 * Tests for the browser tab's guest-page find scripts. The scripts run inside
 * an arbitrary web page, so the query must reach them as data, and whatever the
 * page sends back must be narrowed before the host draws it.
 */
import { describe, it, expect } from 'vitest';
import {
	GUEST_FIND_MAX_POSITIONS,
	buildGuestFindPositionsScript,
	buildGuestScrollToFractionScript,
	parseGuestFindPositions,
} from '../../../renderer/utils/guestFindMarkers';

describe('buildGuestFindPositionsScript', () => {
	it('embeds the query as a JSON string literal, lowercased, never as code', () => {
		const script = buildGuestFindPositionsScript(`Foo"); alert(1); ("`);
		expect(script).toContain(JSON.stringify(`foo"); alert(1); ("`));
		expect(script).not.toContain(`foo"); alert(1)`);
	});

	it('finds every hit in the page text and reports document fractions', () => {
		document.body.innerHTML = '<p>alpha beta</p><script>beta()</script><p>BETA</p>';
		// jsdom has no layout: give every range a box so it counts as rendered.
		const original = Range.prototype.getBoundingClientRect;
		let top = 0;
		Range.prototype.getBoundingClientRect = () => {
			top += 100;
			return { top, height: 10 } as DOMRect;
		};
		const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
		Object.defineProperty(root, 'scrollHeight', { configurable: true, value: 1000 });
		try {
			// eslint-disable-next-line no-new-func -- runs the generated guest script the way executeJavaScript would
			const result = new Function(`return ${buildGuestFindPositionsScript('beta')}`)();
			const parsed = parseGuestFindPositions(result);
			// The <script> body is skipped; "beta" and "BETA" are found.
			expect(parsed?.fractions).toEqual([0.1, 0.2]);
		} finally {
			Range.prototype.getBoundingClientRect = original;
			delete (root as unknown as Record<string, unknown>).scrollHeight;
			document.body.innerHTML = '';
		}
	});
});

describe('buildGuestScrollToFractionScript', () => {
	it('clamps the fraction and never embeds a non-number', () => {
		expect(buildGuestScrollToFractionScript(2)).toContain('Math.max(0, 1 * root.scrollHeight');
		expect(buildGuestScrollToFractionScript(Number.NaN)).toContain(
			'Math.max(0, 0 * root.scrollHeight'
		);
	});
});

describe('parseGuestFindPositions', () => {
	it('rejects anything that is not the expected shape', () => {
		expect(parseGuestFindPositions(undefined)).toBeNull();
		expect(parseGuestFindPositions('nope')).toBeNull();
		expect(parseGuestFindPositions({ fractions: 'x' })).toBeNull();
	});

	it('keeps only finite numbers, clamped, and caps the count', () => {
		const parsed = parseGuestFindPositions({
			fractions: [0.5, 'x', Number.NaN, 4, -1, ...new Array(GUEST_FIND_MAX_POSITIONS).fill(0.1)],
			overflows: true,
			scrollbarShare: 0.9,
		});
		expect(parsed?.fractions.slice(0, 3)).toEqual([0.5, 1, 0]);
		expect(parsed?.fractions.length).toBeLessThanOrEqual(GUEST_FIND_MAX_POSITIONS);
		expect(parsed?.overflows).toBe(true);
		// A page cannot claim a scrollbar wider than a fifth of the view.
		expect(parsed?.scrollbarShare).toBe(0.2);
	});

	it('treats a missing overflow flag as no overflow', () => {
		expect(parseGuestFindPositions({ fractions: [] })?.overflows).toBe(false);
	});
});
