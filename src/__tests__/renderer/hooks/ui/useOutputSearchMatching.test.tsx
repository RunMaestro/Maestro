/**
 * useOutputSearchMatching: the Find-bar matcher the chat, group chat and the
 * Recall preview share. Covers what a second surface needs from it: case
 * sensitivity, its own highlight names, a rescan when the rendered DOM changes
 * by itself, and a current mark that survives a rescan.
 */
import { render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	OUTPUT_SEARCH_HIGHLIGHTS,
	outputSearchHighlightCss,
	useOutputSearchMatching,
	type UseOutputSearchMatchingOptions,
} from '../../../../renderer/hooks/ui/useOutputSearchMatching';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';
import { THEMES } from '../../../../shared/themes';

type Result = ReturnType<typeof useOutputSearchMatching>;

const RECALL_NAMES = { all: 'recall-preview-match', current: 'recall-preview-current' };

/** A stand-in for the Custom Highlight API, which jsdom lacks. */
class FakeHighlight {
	ranges: Range[];
	constructor(...ranges: Range[]) {
		this.ranges = ranges;
	}
}

let registry: Map<string, FakeHighlight>;
const originalCss = globalThis.CSS;
const originalRangeRect = Range.prototype.getBoundingClientRect;

beforeEach(() => {
	registry = new Map();
	(globalThis as { CSS: unknown }).CSS = { highlights: registry };
	(window as unknown as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;
	// jsdom has no Range layout; the hook measures the current hit to scroll to it.
	Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
});

afterEach(() => {
	(globalThis as { CSS: unknown }).CSS = originalCss;
	delete (window as unknown as { Highlight?: unknown }).Highlight;
	Range.prototype.getBoundingClientRect = originalRangeRect;
});

function Harness({
	text,
	onResult,
	options,
}: {
	text: string;
	onResult: (result: Result, container: HTMLDivElement | null) => void;
	options: Partial<UseOutputSearchMatchingOptions>;
}): JSX.Element {
	const containerRef = useRef<HTMLDivElement>(null);
	const result = useOutputSearchMatching({
		containerRef,
		outputSearchOpen: true,
		outputSearchRegex: false,
		debouncedSearchQuery: 'needle',
		contentRevision: text,
		...options,
	});
	onResult(result, containerRef.current);
	return (
		<div ref={containerRef}>
			<p>{text}</p>
		</div>
	);
}

function mount(text: string, options: Partial<UseOutputSearchMatchingOptions> = {}) {
	const latest: { result: Result | null; container: HTMLDivElement | null } = {
		result: null,
		container: null,
	};
	const onResult = (result: Result, container: HTMLDivElement | null) => {
		latest.result = result;
		latest.container = container;
	};
	const view = render(<Harness text={text} onResult={onResult} options={options} />);
	return {
		latest,
		rerender: (next: string) =>
			view.rerender(<Harness text={next} onResult={onResult} options={options} />),
		unmount: view.unmount,
	};
}

describe('useOutputSearchMatching', () => {
	it('matches case-insensitively by default and exactly when caseSensitive is set', async () => {
		const loose = mount('Needle needle NEEDLE');
		await waitFor(() => expect(loose.latest.result?.totalMatches).toBe(3), { interval: 5 });
		loose.unmount();

		const exact = mount('Needle needle NEEDLE', { caseSensitive: true });
		await waitFor(() => expect(exact.latest.result?.totalMatches).toBe(1), { interval: 5 });
	});

	it('paints under the names it is given and leaves the chat Find bar marks alone', async () => {
		const chatMark = new FakeHighlight();
		registry.set(OUTPUT_SEARCH_HIGHLIGHTS.all, chatMark);

		const view = mount('one needle, two needle', { highlightNames: RECALL_NAMES });
		await waitFor(() => expect(registry.get(RECALL_NAMES.all)?.ranges).toHaveLength(2), {
			interval: 5,
		});
		expect(registry.get(RECALL_NAMES.current)?.ranges).toHaveLength(1);

		view.unmount();
		expect(registry.has(RECALL_NAMES.all)).toBe(false);
		expect(registry.has(RECALL_NAMES.current)).toBe(false);
		expect(registry.get(OUTPUT_SEARCH_HIGHLIGHTS.all)).toBe(chatMark);
	});

	it('rescans when the rendered DOM changes by itself (rescanOnMutation)', async () => {
		const view = mount('a needle', { rescanOnMutation: true, contentRevision: 'fixed' });
		await waitFor(() => expect(view.latest.result?.totalMatches).toBe(1), { interval: 5 });

		// A late renderer (a code block, a diagram) adds text with no React render.
		const late = document.createElement('pre');
		late.textContent = 'a late needle';
		view.latest.container?.appendChild(late);

		await waitFor(() => expect(view.latest.result?.totalMatches).toBe(2), { interval: 5 });
	});

	it('keeps the current hit marked when a rescan finds the same number of hits', async () => {
		const view = mount('first needle', { highlightNames: RECALL_NAMES });
		await waitFor(() => expect(registry.get(RECALL_NAMES.current)?.ranges).toHaveLength(1), {
			interval: 5,
		});

		// New text, same count: the navigation effect does not rerun, so the scan
		// itself must repaint the current mark on the new ranges.
		view.rerender('second needle');
		await waitFor(
			() =>
				expect(registry.get(RECALL_NAMES.current)?.ranges[0]?.startContainer.textContent).toBe(
					'second needle'
				),
			{ interval: 5 }
		);
	});
});

describe('outputSearchHighlightCss', () => {
	it.each(['#ffe066', '#7a4b00'])(
		'keeps a hit readable on a light theme whose warning is %s',
		(warning) => {
			const theme = THEMES['github-light'];
			const css = outputSearchHighlightCss({ ...theme, colors: { ...theme.colors, warning } });
			const [, background, color] = /background-color: (#\w+); color: (#\w+);/.exec(css)!;
			expect(background).toBe(warning);
			// `contrastRatio()` passes a color it cannot read, `#fff` included.
			const text = cssColorToHex(color);
			expect(text).not.toBeNull();
			expect(contrastRatio(text!, background)).toBeGreaterThanOrEqual(AA_CONTRAST);
		}
	);
});
