// @vitest-environment jsdom
/**
 * Regression tests for scroll-up viewport stability in TerminalOutput:
 * 1. The scroll container must keep CSS overflow-anchor enabled ('auto' / unset)
 *    even when scrolled up in AI mode so content-visibility: auto rows above
 *    the viewport compensate scrollTop instead of shoving content downward.
 * 2. Scrolling up live from the bottom must NOT trigger the cold-mount restore
 *    shortcut (which used to jump logStartIndex straight to 0 without running
 *    handleBeforeBackfill, teleporting browsers without overflow-anchor).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import React from 'react';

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

function makeLogs(count: number): LogEntry[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `log-${i}`,
		timestamp: 1_700_000_000_000 + i * 1000,
		source: i % 2 === 0 ? 'user' : 'stdout',
		text: `Message number ${i}`,
	}));
}

describe('TerminalOutput scroll-up anchor stability', () => {
	beforeEach(() => {
		window.localStorage?.clear();
	});

	it('never sets overflow-anchor: none on the scroll container when scrolled up in AI mode', () => {
		const logs = makeLogs(25);
		const tab = createMockAITab({ id: 'tab-anchor', logs });
		const session = createMockSession({
			id: 'sess-anchor',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const { container } = render(
			<LayerStackProvider>
				<TerminalOutput
					session={session}
					theme={theme}
					fontFamily="monospace"
					activeFocus="main"
					outputSearchOpen={false}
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
					initialScrollTop={400}
				/>
			</LayerStackProvider>
		);

		const scroller = container.querySelector('.overflow-y-auto') as HTMLElement | null;
		expect(scroller).not.toBeNull();
		expect(scroller!.style.overflowAnchor).not.toBe('none');
	});

	it('does not collapse progressive render window straight to 0 on a live scroll-up from bottom', () => {
		const logs = makeLogs(25);
		const tab = createMockAITab({ id: 'tab-live-scroll', logs });
		const session = createMockSession({
			id: 'sess-live-scroll',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		const renderTree = (initialIsAtBottom: boolean, initialScrollTop?: number) => (
			<LayerStackProvider>
				<TerminalOutput
					session={session}
					theme={theme}
					fontFamily="monospace"
					activeFocus="main"
					outputSearchOpen={false}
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
					initialIsAtBottom={initialIsAtBottom}
					initialScrollTop={initialScrollTop}
				/>
			</LayerStackProvider>
		);

		// Open at bottom: only the newest 10 entries render initially (15 hidden).
		const { container, rerender } = render(renderTree(true, undefined));
		expect(container.querySelectorAll('[data-log-id]').length).toBe(10);

		// Simulate a live scroll-up updating persisted scroll state (initialIsAtBottom -> false).
		// Must NOT jump straight to all 25 rows in one unanchored commit; expansion
		// must proceed through useProgressiveRenderWindow's onBeforeExpand + layout anchor.
		const scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
		fireEvent.wheel(scroller, { deltaY: -300 });
		rerender(renderTree(false, 800));

		expect(container.querySelectorAll('[data-log-id]').length).toBe(10);
		expect(scroller.style.overflowAnchor).not.toBe('none');
	});
});
