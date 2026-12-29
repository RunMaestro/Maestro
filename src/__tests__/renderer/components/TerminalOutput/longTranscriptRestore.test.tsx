// @vitest-environment jsdom
/**
 * Issue #2500: reopening a long conversation that was left scrolled up mounted
 * every row (and ran the markdown pipeline for each) in one commit, so the whole
 * window froze until it finished.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));
vi.mock('remark-gfm', () => ({ default: () => {} }));
vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => <pre>{children}</pre>,
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('dompurify', () => ({ default: { sanitize: (html: string) => html } }));

import { TerminalOutput } from '../../../../renderer/components/TerminalOutput';
import {
	recordSavedScrollWindow,
	resetSavedScrollWindowsForTests,
} from '../../../../renderer/components/TerminalOutput/utils/savedScrollWindow';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { LogEntry, Theme } from '../../../../renderer/types';

const theme: Theme = {
	id: 'test',
	name: 'Test',
	mode: 'dark',
	colors: {
		bgMain: '#111111',
		bgSidebar: '#161616',
		bgActivity: '#1e1e1e',
		textMain: '#f0f0f0',
		textDim: '#888888',
		accent: '#6366f1',
		accentDim: '#4f46e5',
		accentText: '#ffffff',
		accentForeground: '#ffffff',
		border: '#333333',
		success: '#22c55e',
		warning: '#eab308',
		error: '#ef4444',
	},
};

const ROWS = 400;

function makeLogs(count: number): LogEntry[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `log-${i}`,
		timestamp: 1_700_000_000_000 + i * 1000,
		source: i % 2 === 0 ? 'user' : 'stdout',
		text: `Message number ${i}`,
	}));
}

function tree(logs: LogEntry[], outputSearchOpen = false) {
	const tab = createMockAITab({ id: 'tab-1', logs });
	const session = createMockSession({
		id: 'sess-1',
		inputMode: 'ai',
		aiTabs: [tab],
		activeTabId: tab.id,
	});
	return (
		<LayerStackProvider>
			<TerminalOutput
				session={session}
				theme={theme}
				fontFamily="monospace"
				activeFocus="main"
				outputSearchOpen={outputSearchOpen}
				outputSearchQuery=""
				outputSearchRegex={false}
				setOutputSearchOpen={vi.fn()}
				setOutputSearchQuery={vi.fn()}
				setOutputSearchRegex={vi.fn()}
				setActiveFocus={vi.fn()}
				setLightboxImage={vi.fn()}
				inputRef={{ current: null }}
				logsEndRef={{ current: null }}
				maxOutputLines={500}
				initialIsAtBottom={false}
				initialScrollTop={4000}
			/>
		</LayerStackProvider>
	);
}

const rows = (el: HTMLElement) => el.querySelectorAll('[data-log-id]').length;
const drawn = (el: HTMLElement) =>
	el.querySelectorAll('[data-log-id]:not([data-deferred-row])').length;
const isDrawn = (el: HTMLElement, id: string) =>
	el.querySelector(`[data-log-id="${id}"]:not([data-deferred-row])`) !== null;

const ROW_PX = 120;
const VIEWPORT_PX = 800;

/** jsdom has no layout: stack every row at ROW_PX inside a VIEWPORT_PX tall container. */
function layOutRows(container: HTMLElement) {
	const scroller = container
		.querySelector<HTMLElement>('[data-log-id]')!
		.closest('.overflow-y-auto')!;
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
		this: HTMLElement
	) {
		if (this === scroller) return new DOMRect(0, 0, 600, VIEWPORT_PX);
		const id = this.getAttribute('data-log-id');
		if (id === null) return new DOMRect(0, 0, 0, 0);
		return new DOMRect(0, Number(id.slice(4)) * ROW_PX - scroller.scrollTop, 600, ROW_PX);
	});
	return scroller as HTMLElement;
}

/** The rows on screen at `top`, still an empty box once the scroll event has been handled. */
function blankRowsAfterScroll(container: HTMLElement, scroller: HTMLElement, top: number) {
	scroller.scrollTop = top;
	fireEvent.scroll(scroller);
	const first = Math.floor(top / ROW_PX);
	const last = Math.min(ROWS - 1, Math.floor((top + VIEWPORT_PX - 1) / ROW_PX));
	const blank: string[] = [];
	for (let i = first; i <= last; i++) {
		if (!isDrawn(container, `log-${i}`)) blank.push(`log-${i}`);
	}
	return blank;
}

describe('reopening a long conversation left scrolled up (#2500)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		window.localStorage?.clear();
		resetSavedScrollWindowsForTests();
		vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36'
		);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('draws only the rows around the saved one in the first commit, and keeps a place for the rest', () => {
		recordSavedScrollWindow('sess-1-tab-1', ROWS, { logId: 'log-100', offset: 0 });
		const { container } = render(tree(makeLogs(ROWS)));

		expect(rows(container)).toBe(ROWS);
		expect(isDrawn(container, 'log-100')).toBe(true);
		expect(drawn(container)).toBeLessThanOrEqual(30);
	});

	it('is bounded with no saved row, and when the transcript arrives after the first render', () => {
		const { container, rerender } = render(tree([]));
		rerender(tree(makeLogs(ROWS)));

		expect(rows(container)).toBe(ROWS);
		expect(drawn(container)).toBeLessThanOrEqual(30);
	});

	it('draws every row over later idle ticks', () => {
		recordSavedScrollWindow('sess-1-tab-1', ROWS, { logId: 'log-100', offset: 0 });
		const { container } = render(tree(makeLogs(ROWS)));
		for (let i = 0; i < ROWS && drawn(container) < ROWS; i++) {
			act(() => {
				vi.advanceTimersByTime(20);
			});
		}
		expect(drawn(container)).toBe(ROWS);
	});

	it.each([
		['the bottom', ROWS * ROW_PX - VIEWPORT_PX],
		['the top', 0],
		['a place far from the saved one', 250 * ROW_PX],
	])(
		'draws the rows on screen with the scroll that lands on %s, before any idle tick',
		(_, top) => {
			recordSavedScrollWindow('sess-1-tab-1', ROWS, { logId: 'log-100', offset: 0 });
			const { container } = render(tree(makeLogs(ROWS)));
			const scroller = layOutRows(container);

			expect(blankRowsAfterScroll(container, scroller, top)).toEqual([]);
			expect(drawn(container)).toBeLessThanOrEqual(60);
		}
	);

	it('draws the rows an offset-only restore lands on, before any idle tick', () => {
		const { container } = render(tree(makeLogs(ROWS)));
		const scroller = layOutRows(container);

		expect(blankRowsAfterScroll(container, scroller, 4000)).toEqual([]);
	});

	it('draws every row at once when Find opens, so no hit is missed', () => {
		recordSavedScrollWindow('sess-1-tab-1', ROWS, { logId: 'log-100', offset: 0 });
		const logs = makeLogs(ROWS);
		const { container, rerender } = render(tree(logs));
		rerender(tree(logs, true));
		expect(drawn(container)).toBe(ROWS);
	});
});
