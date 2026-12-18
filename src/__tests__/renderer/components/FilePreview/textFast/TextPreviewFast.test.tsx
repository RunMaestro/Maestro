import { createRef } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { resolveTextFastGutterLine } from '../../../../../renderer/components/FilePreview/FilePreview';
import {
	TextPreviewFast,
	pageHeightFor,
	lineHeightForPage,
} from '../../../../../renderer/components/FilePreview/textFast/TextPreviewFast';
import { DEFAULT_LINES_PER_PAGE } from '../../../../../renderer/components/FilePreview/textFast/pagination';
import type { TextPreviewFastHandle } from '../../../../../renderer/components/FilePreview/textFast/types';
import { THEMES } from '../../../../../renderer/constants/themes';

const TEST_THEME = THEMES.dracula;

describe('resolveTextFastGutterLine', () => {
	const pageHeightPx = pageHeightFor(1, 13);
	const lineHeightPx = lineHeightForPage(pageHeightPx);

	it('maps gutter clicks on a full 80-line page to exact 1-based line numbers', () => {
		expect(resolveTextFastGutterLine(1, 80, 0, pageHeightPx)).toBe(1);
		expect(resolveTextFastGutterLine(1, 80, lineHeightPx * 0.5, pageHeightPx)).toBe(1);
		expect(resolveTextFastGutterLine(1, 80, lineHeightPx * 1.1, pageHeightPx)).toBe(2);
		expect(resolveTextFastGutterLine(1, 80, lineHeightPx * 39.5, pageHeightPx)).toBe(40);
		expect(resolveTextFastGutterLine(1, 80, lineHeightPx * 79.5, pageHeightPx)).toBe(80);
		// Clamps out-of-bounds clicks above top and past bottom edge.
		expect(resolveTextFastGutterLine(1, 80, -25, pageHeightPx)).toBe(1);
		expect(resolveTextFastGutterLine(1, 80, pageHeightPx + 100, pageHeightPx)).toBe(80);
	});

	it('maps gutter clicks on a short final page using per-line height instead of stretching over full page height', () => {
		// 85-line file: page 2 holds lines 81..85 (lineSpan = 5), while its DOM
		// wrapper still has full `pageHeightPx` (80 lines tall).
		for (let offset = 0; offset < 5; offset++) {
			const clickY = (offset + 0.5) * lineHeightPx;
			expect(resolveTextFastGutterLine(81, 85, clickY, pageHeightPx)).toBe(81 + offset);
		}
		// Clicking in the trailing empty area below line 85 clamps to the last line.
		expect(resolveTextFastGutterLine(81, 85, lineHeightPx * 20, pageHeightPx)).toBe(85);
		expect(resolveTextFastGutterLine(81, 85, pageHeightPx - 1, pageHeightPx)).toBe(85);
		// Clicking above the top edge clamps to pageStartLine.
		expect(resolveTextFastGutterLine(81, 85, -10, pageHeightPx)).toBe(81);
	});

	it('handles scaled font sizes, single-line pages, and zero-height rects cleanly', () => {
		const zoomedPageHeight = pageHeightFor(1.5, 16);
		const zoomedLineHeight = lineHeightForPage(zoomedPageHeight);

		expect(resolveTextFastGutterLine(161, 164, zoomedLineHeight * 2.4, zoomedPageHeight)).toBe(163);
		expect(resolveTextFastGutterLine(81, 81, zoomedLineHeight * 5, zoomedPageHeight)).toBe(81);
		expect(resolveTextFastGutterLine(81, 85, 50, 0)).toBe(81);
	});
});

describe('TextPreviewFast rendering & layout hygiene', () => {
	const originalResizeObserver = window.ResizeObserver;

	afterEach(() => {
		window.ResizeObserver = originalResizeObserver;
		vi.restoreAllMocks();
	});

	it('renders full and short final pages synchronously without skeleton flash and tags line metadata', () => {
		const content = Array.from({ length: 85 }, (_, i) => `line ${i + 1}`).join('\n');
		const containerRef =
			createRef<HTMLDivElement | null>() as React.MutableRefObject<HTMLDivElement | null>;
		const handleRef = createRef<TextPreviewFastHandle>();

		const { container, queryByTestId } = render(
			<TextPreviewFast
				ref={handleRef}
				content={content}
				language="text"
				theme={TEST_THEME}
				containerRef={containerRef}
				fontScale={1}
				baseFontPx={13}
			/>
		);

		// Sub-64KB content parses synchronously on mount (no skeleton -> content double layout).
		expect(queryByTestId('text-fast-skeleton')).toBeNull();
		expect(handleRef.current?.getPageCount()).toBe(2);

		const pages = container.querySelectorAll<HTMLElement>('[data-virtual-page]');
		expect(pages.length).toBe(2);

		const expectedHeight = pageHeightFor(1, 13);
		const expectedLineHeight = lineHeightForPage(expectedHeight);

		// Page 0: full 80 lines (1..80)
		expect(pages[0].getAttribute('data-source-line')).toBe('1');
		expect(pages[0].getAttribute('data-source-line-end')).toBe('80');
		expect(pages[0].getAttribute('data-lines-per-page')).toBe(String(DEFAULT_LINES_PER_PAGE));
		expect(pages[0].style.height).toBe(`${expectedHeight}px`);
		expect(pages[0].style.contain).toBe('layout style');

		// Page 1: short final page (81..85), still sized to full pageHeightPx
		expect(pages[1].getAttribute('data-source-line')).toBe('81');
		expect(pages[1].getAttribute('data-source-line-end')).toBe('85');
		expect(pages[1].getAttribute('data-lines-per-page')).toBe(String(DEFAULT_LINES_PER_PAGE));
		expect(pages[1].style.height).toBe(`${expectedHeight}px`);

		// Verify gutter clicks against the rendered short final page attributes.
		const startLine = Number(pages[1].getAttribute('data-source-line'));
		const endLine = Number(pages[1].getAttribute('data-source-line-end'));
		const linesPerPage = Number(pages[1].getAttribute('data-lines-per-page'));
		const renderedHeight = Number.parseFloat(pages[1].style.height);

		expect(
			resolveTextFastGutterLine(
				startLine,
				endLine,
				expectedLineHeight * 3.2,
				renderedHeight,
				linesPerPage
			)
		).toBe(84);

		// Imperative scrollToLine / getTopLine agree with lineHeightForPage.
		act(() => {
			handleRef.current?.scrollToLine(83);
		});
		expect(handleRef.current?.getTopLine()).toBe(83);
	});

	it('avoids forced offsetHeight reads on mount when ResizeObserver is present', () => {
		let observerCallback: ResizeObserverCallback | null = null;
		const instances: Array<{
			observe: ReturnType<typeof vi.fn>;
			disconnect: ReturnType<typeof vi.fn>;
		}> = [];
		class MockResizeObserver {
			observe = vi.fn();
			unobserve = vi.fn();
			disconnect = vi.fn();
			constructor(cb: ResizeObserverCallback) {
				observerCallback = cb;
				instances.push(this);
			}
		}
		window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

		const offsetHeightGetter = vi.fn(() => 720);
		const origDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
		Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
			configurable: true,
			get: offsetHeightGetter,
		});

		try {
			const content = Array.from({ length: 120 }, (_, i) => `const line${i} = ${i};`).join('\n');
			const containerRef =
				createRef<HTMLDivElement | null>() as React.MutableRefObject<HTMLDivElement | null>;

			const { unmount } = render(
				<TextPreviewFast
					content={content}
					language="text"
					theme={TEST_THEME}
					containerRef={containerRef}
				/>
			);

			expect(instances).toHaveLength(1);
			const rectObserver = instances[0];
			expect(rectObserver.observe).toHaveBeenCalledTimes(1);
			// Mounting must not synchronously read offsetHeight inside useLayoutEffect.
			expect(offsetHeightGetter).not.toHaveBeenCalled();

			// Width-only ResizeObserver deliveries should not trigger offsetHeight fallback either.
			act(() => {
				observerCallback?.(
					[
						{
							borderBoxSize: [{ inlineSize: 900, blockSize: 720 }],
						} as unknown as ResizeObserverEntry,
					],
					{} as ResizeObserver
				);
			});
			expect(offsetHeightGetter).not.toHaveBeenCalled();

			unmount();
			expect(rectObserver.disconnect).toHaveBeenCalledTimes(1);
		} finally {
			if (origDesc) {
				Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origDesc);
			}
		}
	});
});
