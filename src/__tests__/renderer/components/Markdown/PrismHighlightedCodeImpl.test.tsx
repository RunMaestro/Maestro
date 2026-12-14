/**
 * Direct unit test for the real PrismHighlightedCodeImpl component.
 *
 * `src/__tests__/setup.ts` stubs `PrismHighlightedCodeImpl` globally so unrelated
 * jsdom suites do not pay Shiki load cost. This file explicitly unmocks it to
 * verify the real Shiki-backed document code renderer under test coverage.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { __resetTokenCacheForTests } from '../../../../renderer/utils/shiki/tokenize';

vi.unmock('../../../../renderer/components/Markdown/components/PrismHighlightedCodeImpl');

import {
	PrismHighlightedCodeImpl,
	SHIKI_HIGHLIGHTED_EVENT,
} from '../../../../renderer/components/Markdown/components/PrismHighlightedCodeImpl';

describe('PrismHighlightedCodeImpl', () => {
	beforeEach(() => {
		__resetTokenCacheForTests();
	});

	it('renders highlighted code with source-line metadata and copy button', async () => {
		const { container } = render(
			<PrismHighlightedCodeImpl
				code={'const answer = 42;\n'}
				language="typescript"
				theme={mockTheme}
				sourceLine={12}
			/>
		);

		const wrapper = container.querySelector('[data-source-line="12"]');
		expect(wrapper).not.toBeNull();
		expect(container.textContent).toContain('const');
		expect(container.textContent).toContain('42');
		expect(container.querySelector('button[title="Copy code"]')).not.toBeNull();

		await waitFor(
			() => {
				const coloredSpans = container.querySelectorAll('code span[style*="color"]');
				expect(coloredSpans.length).toBeGreaterThan(0);
			},
			{ timeout: 5000 }
		);
	});

	it('highlights dataview fences via registered custom Shiki grammar', async () => {
		const { container } = render(
			<PrismHighlightedCodeImpl
				code={'LIST FROM "People" WHERE active = true'}
				language="dataview"
				theme={mockTheme}
			/>
		);

		expect(container.textContent).toContain('LIST');
		expect(container.textContent).toContain('"People"');

		await waitFor(
			() => {
				const coloredSpans = container.querySelectorAll('code span[style*="color"]');
				expect(coloredSpans.length).toBeGreaterThan(0);
			},
			{ timeout: 5000 }
		);
	});

	it('gracefully falls back to plain text for unknown languages', async () => {
		const onHighlighted = vi.fn();
		const { container } = render(
			<PrismHighlightedCodeImpl
				code={'hello unknown language'}
				language="nonexistent-lang-xyz"
				theme={mockTheme}
			/>
		);
		container.addEventListener(SHIKI_HIGHLIGHTED_EVENT, onHighlighted);

		expect(container.textContent).toContain('hello unknown language');
		// Yield so async highlight effect settles without throwing.
		await new Promise((r) => setTimeout(r, 20));
		expect(container.querySelectorAll('code span[style*="color"]').length).toBe(0);
		expect(onHighlighted).not.toHaveBeenCalled();
	});

	it('dispatches a bubbling SHIKI_HIGHLIGHTED_EVENT after Shiki commits token spans', async () => {
		expect(SHIKI_HIGHLIGHTED_EVENT).toBe('maestro:shiki-highlighted');
		let spanCountAtEvent = 0;
		const onHighlighted = vi.fn((event: Event) => {
			expect(event.bubbles).toBe(true);
			const root = event.currentTarget as HTMLElement;
			spanCountAtEvent = root.querySelectorAll('code span[style*="color"]').length;
		});

		const wrapper = document.createElement('div');
		wrapper.addEventListener(SHIKI_HIGHLIGHTED_EVENT, onHighlighted);
		document.body.appendChild(wrapper);

		try {
			render(
				<PrismHighlightedCodeImpl
					code={'const answer = 42;\n'}
					language="typescript"
					theme={mockTheme}
				/>,
				{ container: wrapper }
			);

			await waitFor(
				() => {
					expect(onHighlighted).toHaveBeenCalled();
				},
				{ timeout: 5000 }
			);
			expect(spanCountAtEvent).toBeGreaterThan(0);
		} finally {
			wrapper.removeEventListener(SHIKI_HIGHLIGHTED_EVENT, onHighlighted);
			wrapper.remove();
		}
	});
});
