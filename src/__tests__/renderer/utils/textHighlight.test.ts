/**
 * Tests for the Custom Highlight helpers behind the find bar and Recall's
 * preview. The scan must terminate on any regex and stay inside text nodes; the
 * registry calls must be safe where the API does not exist (jsdom).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	clearNamedHighlight,
	collectTextMatchRanges,
	setNamedHighlight,
	supportsNamedHighlights,
} from '../../../renderer/utils/textHighlight';

function mount(html: string): HTMLElement {
	const el = document.createElement('div');
	el.innerHTML = html;
	document.body.appendChild(el);
	return el;
}

afterEach(() => {
	document.body.innerHTML = '';
	vi.unstubAllGlobals();
});

describe('collectTextMatchRanges', () => {
	it('returns a range per match across rendered elements, in document order', () => {
		const el = mount('<p>needle one</p><pre><code>a needle b needle</code></pre>');
		const ranges = collectTextMatchRanges(el, /needle/gi);
		expect(ranges.map((r) => r.toString())).toEqual(['needle', 'needle', 'needle']);
		expect(ranges[0].startContainer.parentElement?.tagName).toBe('P');
		expect(ranges[2].startOffset).toBe(11);
	});

	it('does not match across a split the renderer made', () => {
		const el = mount('<p>nee<strong>dle</strong></p>');
		expect(collectTextMatchRanges(el, /needle/gi)).toHaveLength(0);
	});

	it('skips zero-length matches instead of looping', () => {
		const el = mount('<p>abc</p>');
		expect(collectTextMatchRanges(el, /x*/g)).toHaveLength(0);
	});

	it('terminates on a regex without the global flag', () => {
		const el = mount('<p>aa aa</p>');
		expect(collectTextMatchRanges(el, /aa/)).toHaveLength(2);
	});

	it('stops at maxRanges', () => {
		const el = mount('<p>a a a a</p><p>a a</p>');
		expect(collectTextMatchRanges(el, /a/g, 3)).toHaveLength(3);
	});
});

describe('named highlights', () => {
	it('does nothing where the Custom Highlight API does not exist', () => {
		expect(supportsNamedHighlights()).toBe(false);
		const el = mount('<p>needle</p>');
		expect(() => setNamedHighlight('t', collectTextMatchRanges(el, /needle/g))).not.toThrow();
		expect(() => clearNamedHighlight('t')).not.toThrow();
	});

	it('registers ranges under the name, and an empty list removes them', () => {
		const registry = new Map<string, unknown>();
		class FakeHighlight {
			ranges: Range[];
			constructor(...ranges: Range[]) {
				this.ranges = ranges;
			}
		}
		vi.stubGlobal('CSS', { highlights: registry });
		vi.stubGlobal('Highlight', FakeHighlight);

		const el = mount('<p>needle needle</p>');
		setNamedHighlight('mine', collectTextMatchRanges(el, /needle/g));
		setNamedHighlight('theirs', collectTextMatchRanges(el, /needle/g, 1));
		expect((registry.get('mine') as FakeHighlight).ranges).toHaveLength(2);

		setNamedHighlight('mine', []);
		expect(registry.has('mine')).toBe(false);
		expect(registry.has('theirs')).toBe(true);

		clearNamedHighlight('theirs');
		expect(registry.size).toBe(0);
	});
});
