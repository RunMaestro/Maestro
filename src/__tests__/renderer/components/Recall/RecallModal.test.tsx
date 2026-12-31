/**
 * Tests for the Search modal (RecallModal, Opt+Cmd+F): search across agents,
 * facet filtering, Enter to jump, Cmd+Enter for the actions menu, the markdown
 * preview, the resizable columns, tab-name hits and their scope chips, the tab
 * preview, the time strip, a query handed in by Cmd+K, and what shows before
 * anything is typed (recent searches and recent tabs).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, within } from '@testing-library/react';

vi.mock('../../../../renderer/services/recall', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../renderer/services/recall')>();
	return {
		...actual,
		refreshRecallHostNames: vi.fn(async () => {}),
		jumpToRecallHit: vi.fn(async () => ({ ok: true, tabId: 't', reopened: false })),
		openRecallTab: vi.fn(async () => ({ ok: true, agentId: 'a', tabId: 't', via: 'open' })),
	};
});

const semanticSearch = vi.hoisted(() => ({
	ready: false,
	state: { hits: [], loading: false, notice: null, indexNote: null, searchedQuery: '' } as Record<
		string,
		unknown
	>,
}));
vi.mock('../../../../renderer/hooks/localModels', () => ({
	useSemanticSearchReady: () => semanticSearch.ready,
	useSemanticSearch: () => semanticSearch.state,
}));

import { RecallModal } from '../../../../renderer/components/Recall/RecallModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { jumpToRecallHit, openRecallTab } from '../../../../renderer/services/recall';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { createMockAITab, createMockSession, resetAllStores } from '../../../helpers';
import type { LogEntry } from '../../../../renderer/types';
import {
	RECALL_FACET_SHARE,
	RECALL_PREVIEW_SHARE,
	RECALL_PREVIEW_WIDTH_KEY,
} from '../../../../renderer/components/Recall/recallColumns';

function log(id: string, text: string, overrides: Partial<LogEntry> = {}): LogEntry {
	return { id, text, timestamp: Date.now() - 60_000, source: 'ai', ...overrides } as LogEntry;
}

function seed() {
	useSessionStore.setState({
		groups: [],
		sessions: [
			createMockSession({
				id: 'alpha',
				name: 'Alpha Agent',
				aiTabs: [
					createMockAITab({ id: 'ta', name: 'Alpha tab', logs: [log('a1', 'find the needle')] }),
				],
			}),
			createMockSession({
				id: 'beta',
				name: 'Beta Agent',
				toolType: 'codex',
				aiTabs: [
					createMockAITab({
						id: 'tb',
						name: 'Beta tab',
						logs: [log('b1', 'another needle here', { timestamp: Date.now() - 1000 })],
					}),
				],
			}),
		],
	});
}

function typeQuery(value: string) {
	fireEvent.change(screen.getByTestId('recall-input'), { target: { value } });
	act(() => {
		vi.advanceTimersByTime(300);
	});
}

function renderModal() {
	const onClose = vi.fn();
	const { unmount } = render(
		<LayerStackProvider>
			<RecallModal theme={mockTheme} onClose={onClose} />
		</LayerStackProvider>
	);
	return { onClose, unmount };
}

describe('RecallModal', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetAllStores();
		vi.clearAllMocks();
		localStorage.clear();
		semanticSearch.ready = false;
		seed();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('lists hits from every agent, newest first', () => {
		renderModal();
		typeQuery('needle');
		const hits = screen.getAllByTestId('recall-hit');
		expect(hits).toHaveLength(2);
		expect(hits[0].textContent).toContain('Beta Agent');
		expect(hits[1].textContent).toContain('Alpha Agent');
		// The snippet must wrap: a plain button is one line.
		for (const hit of hits) expect(hit).toHaveClass('card-button');
		expect(screen.getByTestId('recall-status').textContent).toBe('2 messages · 0 tabs');
	});

	it('narrows results when a facet row is included', () => {
		renderModal();
		typeQuery('needle');
		const agentFacet = screen.getByTestId('recall-facet-agent');
		fireEvent.click(within(agentFacet).getByText('Alpha Agent'));
		const hits = screen.getAllByTestId('recall-hit');
		expect(hits).toHaveLength(1);
		expect(hits[0].textContent).toContain('Alpha Agent');
	});

	it('Enter jumps to the selected message in its own agent and closes', async () => {
		const { onClose } = renderModal();
		typeQuery('needle');
		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'ArrowDown' });
		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'Enter' });
		expect(onClose).toHaveBeenCalled();
		expect(jumpToRecallHit).toHaveBeenCalledWith({
			agentId: 'alpha',
			tabId: 'ta',
			logId: 'a1',
			query: 'needle',
			regex: false,
		});
	});

	it('Cmd+Enter opens the four-item actions menu', () => {
		renderModal();
		typeQuery('needle');
		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'Enter', metaKey: true });
		const menu = screen.getByTestId('recall-actions-menu');
		expect(
			within(menu)
				.getAllByRole('menuitem')
				.map((b) => b.textContent)
		).toEqual(['Jump to message', 'Copy message', 'Copy session ID', 'Copy deep link']);
	});

	it('Escape clears a non-empty query first, and closes on the next press', () => {
		const { onClose } = renderModal();
		typeQuery('needle');
		fireEvent.keyDown(window, { key: 'Escape' });
		expect((screen.getByTestId('recall-input') as HTMLInputElement).value).toBe('');
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalled();
	});

	it('keeps the selected message selected while live output rebuilds the corpus', () => {
		renderModal();
		typeQuery('needle');
		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'ArrowDown' });
		expect(screen.getAllByTestId('recall-hit')[1].getAttribute('aria-selected')).toBe('true');
		// An agent streams: its session object changes, so the corpus is rebuilt.
		act(() => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) =>
					session.id === 'beta' ? { ...session, state: 'busy' as const } : session
				),
			}));
		});
		const hits = screen.getAllByTestId('recall-hit');
		expect(hits[1].textContent).toContain('Alpha Agent');
		expect(hits[1].getAttribute('aria-selected')).toBe('true');
	});

	it('renders the selected message as markdown in the preview', () => {
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((session) =>
				session.id === 'alpha'
					? {
							...session,
							aiTabs: [
								createMockAITab({
									id: 'ta',
									name: 'Alpha tab',
									logs: [log('a1', 'the **loud** haystack')],
								}),
							],
						}
					: session
			),
		}));
		renderModal();
		typeQuery('haystack');
		const preview = screen.getByTestId('recall-preview-message');
		expect(within(preview).getByText('loud').tagName).toBe('STRONG');
		expect(preview.textContent).not.toContain('**');
	});

	it('scopes the chat prose rules over the preview, so lists keep their indent', () => {
		// Regression: the preview rendered chat markdown with no prose stylesheet, so
		// list markers sat outside the text and bled into a callout's border.
		renderModal();
		typeQuery('needle');
		const scroller = screen.getByTestId('recall-preview-scroll');
		const scope = [...scroller.classList].find((name) =>
			[...document.querySelectorAll('style')].some((style) =>
				style.textContent?.includes(`.${name} .prose ul`)
			)
		);
		expect(scope).toBeDefined();
		expect(scroller.querySelector('.prose')).not.toBeNull();
	});

	it('closes from the ESC pill in the header, whatever the query holds', () => {
		const { onClose } = renderModal();
		typeQuery('needle');
		fireEvent.click(screen.getByRole('button', { name: 'Close (Esc)' }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('restores a remembered column width, and a double-click on its edge resets it', () => {
		// The shared setup reports every element 1000px wide. The unstored filters
		// take their share (200px), leaving the preview 1000 - results minimum
		// (280) - 200 = 520px of room. A width under that is restored as stored;
		// a wider one is capped (recallColumns).
		localStorage.setItem(RECALL_PREVIEW_WIDTH_KEY, '400');
		renderModal();
		typeQuery('needle');
		const preview = screen.getByTestId('recall-preview');
		expect(preview.style.width).toBe('400px');
		expect(screen.getByTestId('recall-facets').style.width).toBe(
			`${Math.round(1000 * RECALL_FACET_SHARE)}px`
		);
		fireEvent.doubleClick(screen.getByTestId('recall-preview-resize'));
		// Reset goes back to the preview's share of the modal, not a fixed width.
		expect(preview.style.width).toBe(`${Math.round(1000 * RECALL_PREVIEW_SHARE)}px`);
		expect(localStorage.getItem(RECALL_PREVIEW_WIDTH_KEY)).toBeNull();
	});

	it('remembers how to match between searches, but not the scope or the filters', () => {
		const pressed = (name: RegExp) =>
			screen.getByRole('button', { name }).getAttribute('aria-pressed');
		const facetState = () =>
			within(screen.getByTestId('recall-facet-agent'))
				.getByText('Alpha Agent')
				.closest('button')
				?.getAttribute('data-state');

		renderModal();
		typeQuery('needle');
		const input = screen.getByTestId('recall-input');
		fireEvent.keyDown(input, { code: 'KeyR', key: 'r', metaKey: true, altKey: true });
		fireEvent.click(screen.getByRole('button', { name: /Match case/ }));
		fireEvent.keyDown(input, { key: 'Tab' });
		fireEvent.click(within(screen.getByTestId('recall-facet-agent')).getByText('Alpha Agent'));
		expect(facetState()).toBe('include');

		cleanup();
		renderModal();
		typeQuery('needle');
		expect(pressed(/Regular expression/)).toBe('true');
		expect(pressed(/Match case/)).toBe('true');
		expect(screen.getByTestId('recall-scope-all').getAttribute('aria-selected')).toBe('true');
		expect(facetState()).toBe('clear');
	});

	it('a clicked row leaves the caret in the search box, so Enter still jumps', () => {
		const { onClose } = renderModal();
		typeQuery('needle');
		const row = screen.getAllByTestId('recall-hit')[1];
		expect(row.getAttribute('tabindex')).toBe('-1');
		expect(fireEvent.mouseDown(row)).toBe(false); // default (focus move) prevented
		fireEvent.click(row);
		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'Enter' });
		expect(onClose).toHaveBeenCalled();
		expect(jumpToRecallHit).toHaveBeenCalledWith(expect.objectContaining({ logId: 'a1' }));
	});
	it('starts on a query handed in by the opener (Cmd+K "Search for")', () => {
		useModalStore.getState().openModal('recall', { query: 'needle' });
		renderModal();
		expect((screen.getByTestId('recall-input') as HTMLInputElement).value).toBe('needle');
		act(() => {
			vi.advanceTimersByTime(300);
		});
		expect(screen.getAllByTestId('recall-hit')).toHaveLength(2);
	});

	describe('tab names', () => {
		function seedTabs(count: number) {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) =>
					session.id === 'alpha'
						? {
								...session,
								aiTabs: [
									...session.aiTabs,
									...Array.from({ length: count }, (_, i) =>
										createMockAITab({
											id: `needle-tab-${i}`,
											name: `Needle work ${i}`,
											logs: Array.from({ length: 6 }, (_, j) =>
												log(`n${i}-${j}`, `turn ${j}`, {
													timestamp: Date.now() - (10 - j) * 60_000,
												})
											),
										})
									),
								],
							}
						: session
				),
			}));
		}

		it('caps tab hits at three above the messages, with a row that shows them all', () => {
			seedTabs(4);
			renderModal();
			typeQuery('needle');
			expect(screen.getAllByTestId('recall-tab-hit')).toHaveLength(3);
			expect(screen.getAllByTestId('recall-hit')).toHaveLength(2);
			expect(screen.getByTestId('recall-scope-tabs').textContent).toBe('Tabs 4');
			expect(screen.getByTestId('recall-more-tabs').textContent).toBe('Show all 4 tabs');

			// Arrow to the "Show all" row (fourth) and press Enter: the scope becomes Tabs.
			const input = screen.getByTestId('recall-input');
			for (let i = 0; i < 3; i++) fireEvent.keyDown(input, { key: 'ArrowDown' });
			fireEvent.keyDown(input, { key: 'Enter' });
			expect(screen.getByTestId('recall-scope-tabs').getAttribute('aria-selected')).toBe('true');
			expect(screen.getAllByTestId('recall-tab-hit')).toHaveLength(4);
			expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);
		});

		it('Cmd+Shift+[ and ] step through All, Messages and Tabs from the search box', () => {
			seedTabs(1);
			renderModal();
			typeQuery('needle');
			const input = screen.getByTestId('recall-input');
			const press = (code: 'BracketLeft' | 'BracketRight') =>
				fireEvent.keyDown(input, {
					code,
					key: code === 'BracketLeft' ? '{' : '}',
					metaKey: true,
					shiftKey: true,
				});
			press('BracketRight');
			expect(screen.getByTestId('recall-scope-messages').getAttribute('aria-selected')).toBe(
				'true'
			);
			expect(screen.queryAllByTestId('recall-tab-hit')).toHaveLength(0);
			press('BracketLeft');
			press('BracketLeft');
			expect(screen.getByTestId('recall-scope-tabs').getAttribute('aria-selected')).toBe('true');
			expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);
		});

		it('Tab steps through the scope chips from the search box, and Shift+Tab still moves focus', () => {
			seedTabs(1);
			renderModal();
			typeQuery('needle');
			const input = screen.getByTestId('recall-input');
			const selected = (scope: string) =>
				screen.getByTestId(`recall-scope-${scope}`).getAttribute('aria-selected');
			for (const scope of ['messages', 'tabs', 'all']) {
				// `false` means the default, which is to move focus, was prevented.
				expect(fireEvent.keyDown(input, { key: 'Tab' })).toBe(false);
				expect(selected(scope)).toBe('true');
			}
			expect(fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })).toBe(true);
			expect(selected('all')).toBe('true');
		});

		it('previews a tab as its first and last turns with a gap that expands, and Enter opens it', () => {
			seedTabs(1);
			const { onClose } = renderModal();
			typeQuery('needle');
			// The tab row is first in All.
			const preview = screen.getByTestId('recall-tab-preview');
			expect(within(preview).getAllByTestId('recall-tab-turn')).toHaveLength(4);
			const gap = screen.getByTestId('recall-tab-gap');
			expect(gap.textContent).toContain('2 more messages');
			fireEvent.click(gap);
			expect(within(preview).getAllByTestId('recall-tab-turn')).toHaveLength(6);

			fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'Enter' });
			expect(onClose).toHaveBeenCalled();
			expect(openRecallTab).toHaveBeenCalledWith({
				agentId: 'alpha',
				tab: 'needle-tab-0',
				tabName: 'Needle work 0',
			});
		});
	});

	describe('before anything is typed', () => {
		const input = () => screen.getByTestId('recall-input') as HTMLInputElement;
		const recentTabs = () => screen.queryAllByTestId('recall-recent-tab');
		const recentSearches = () =>
			screen.queryAllByTestId('recall-recent-search').map((row) => row.textContent);

		it('offers recent tabs instead of empty results, without the tab already on screen', () => {
			useSessionStore.setState((state) => ({
				activeSessionId: 'beta',
				sessions: state.sessions.map((s) => (s.id === 'beta' ? { ...s, activeTabId: 'tb' } : s)),
			}));
			renderModal();
			expect(recentTabs().map((row) => row.textContent)).toEqual([
				expect.stringContaining('Alpha tab'),
			]);
			for (const id of ['recall-timeline', 'recall-body', 'recall-scope-all', 'recall-status']) {
				expect(screen.queryByTestId(id)).toBeNull();
			}
			typeQuery('needle');
			expect(screen.queryByTestId('recall-home')).toBeNull();
			expect(screen.getByTestId('recall-timeline')).toBeTruthy();
			expect(screen.getByTestId('recall-body')).toBeTruthy();
		});

		it('Enter opens the highlighted tab, but not while typed text waits for its search', () => {
			const { onClose } = renderModal();
			fireEvent.keyDown(input(), { key: 'ArrowDown' });
			fireEvent.change(input(), { target: { value: 'needle' } });
			fireEvent.keyDown(input(), { key: 'Enter' });
			expect(openRecallTab).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();

			fireEvent.change(input(), { target: { value: '' } });
			fireEvent.keyDown(input(), { key: 'ArrowDown' });
			fireEvent.keyDown(input(), { key: 'Enter' });
			expect(openRecallTab).toHaveBeenCalledWith({
				agentId: 'alpha',
				tab: 'ta',
				tabName: 'Alpha tab',
			});
			expect(onClose).toHaveBeenCalled();
		});

		it('remembers a search that found something, runs it again, and Clear forgets it', () => {
			renderModal();
			typeQuery('zebra');
			fireEvent.keyDown(window, { key: 'Escape' });
			expect(recentSearches()).toEqual([]);
			typeQuery('needle');
			fireEvent.keyDown(window, { key: 'Escape' });
			expect(recentSearches()).toEqual(['needle']);

			cleanup();
			renderModal();
			fireEvent.click(screen.getByTestId('recall-recent-search'));
			act(() => {
				vi.advanceTimersByTime(300);
			});
			expect(input().value).toBe('needle');
			expect(screen.getAllByTestId('recall-hit')).toHaveLength(2);

			fireEvent.keyDown(window, { key: 'Escape' });
			fireEvent.click(screen.getByTestId('recall-clear-recent'));
			expect(recentSearches()).toEqual([]);
		});

		it('says so in one line when nothing matches, and keeps the filters when they are why', () => {
			renderModal();
			typeQuery('zebra');
			expect(screen.getByTestId('recall-status').textContent).toBe('Nothing matches.');
			expect(screen.queryByTestId('recall-body')).toBeNull();

			typeQuery('needle');
			fireEvent.click(within(screen.getByTestId('recall-facet-agent')).getByText('Alpha Agent'));
			typeQuery('another');
			expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);
			expect(screen.getByText('Clear all filters')).toBeTruthy();
		});

		it('drops the scope and the filters when the box is emptied', () => {
			renderModal();
			typeQuery('needle');
			fireEvent.keyDown(input(), { key: 'Tab' });
			fireEvent.click(within(screen.getByTestId('recall-facet-agent')).getByText('Alpha Agent'));
			expect(screen.getAllByTestId('recall-hit')).toHaveLength(1);
			typeQuery('');
			typeQuery('needle');
			expect(screen.getAllByTestId('recall-hit')).toHaveLength(2);
			expect(screen.getByTestId('recall-scope-all').getAttribute('aria-selected')).toBe('true');
		});
	});

	it('narrows to a window picked on the time strip, and the X clears it', () => {
		renderModal();
		typeQuery('needle');
		const strip = screen.getByTestId('recall-timeline-strip');
		// A click at the strip's left edge picks its first bar, two weeks back: no hits there.
		fireEvent.pointerDown(strip, { button: 0, clientX: 0 });
		fireEvent.pointerUp(strip, { button: 0, clientX: 0 });
		expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);
		expect(screen.getByTestId('recall-status').textContent).toBe(
			'Nothing matches in this time window.'
		);
		fireEvent.click(screen.getByTestId('recall-timeline-clear'));
		expect(screen.getAllByTestId('recall-hit')).toHaveLength(2);
	});

	it('offers no semantic mode until a model is ready', () => {
		renderModal();
		expect(screen.queryByTestId('recall-semantic-toggle')).toBeNull();
	});

	it('lists hits by meaning best first and jumps without seeding the Find bar', () => {
		semanticSearch.ready = true;
		semanticSearch.state = {
			hits: [
				{
					agentId: 'alpha',
					score: 0.9,
					snippet: 'close',
					transcript: { tabId: 'ta', turnId: 'a1' },
				},
				{ agentId: 'beta', score: 0.4, snippet: 'far', transcript: { tabId: 'tb', turnId: 'b1' } },
			],
			loading: false,
			notice: null,
			indexNote: null,
			searchedQuery: 'lost sewing tool',
		};
		renderModal();
		typeQuery('lost sewing tool');
		expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);

		fireEvent.click(screen.getByTestId('recall-semantic-toggle'));
		const hits = screen.getAllByTestId('recall-hit');
		expect(hits.map((h) => h.textContent)).toEqual([
			expect.stringContaining('Alpha Agent'),
			expect.stringContaining('Beta Agent'),
		]);
		expect(screen.getByTestId('recall-status').textContent).toContain('2 messages');

		fireEvent.keyDown(screen.getByTestId('recall-input'), { key: 'Enter' });
		expect(jumpToRecallHit).toHaveBeenCalledWith(
			expect.objectContaining({ agentId: 'alpha', tabId: 'ta', logId: 'a1', query: '' })
		);
	});

	it('remembers that Semantic was on the next time Search opens', () => {
		semanticSearch.ready = true;
		const { unmount } = renderModal();
		const toggle = screen.getByTestId('recall-semantic-toggle');
		expect(toggle.getAttribute('aria-pressed')).toBe('false');
		fireEvent.click(toggle);
		unmount();

		renderModal();
		expect(screen.getByTestId('recall-semantic-toggle').getAttribute('aria-pressed')).toBe('true');
	});

	it('says why a search by meaning could not run instead of matching text', () => {
		semanticSearch.ready = true;
		semanticSearch.state = {
			hits: [],
			loading: false,
			notice: 'The model stopped.',
			indexNote: null,
			searchedQuery: 'needle',
		};
		renderModal();
		typeQuery('needle');
		fireEvent.click(screen.getByTestId('recall-semantic-toggle'));
		expect(screen.queryAllByTestId('recall-hit')).toHaveLength(0);
		expect(screen.getByTestId('recall-status').textContent).toBe('The model stopped.');
	});

	it('places the time strip beside the search box aligned with the preview when wide, and stacks it when squeezed', () => {
		// Shared setup reports offsetWidth = 1000px: default preview is 480px, leaving 520px for search.
		renderModal();
		typeQuery('needle');
		const searchBar = screen.getByTestId('recall-search-bar');
		const timeline = screen.getByTestId('recall-timeline');
		expect(searchBar.contains(timeline)).toBe(true);
		expect(timeline.getAttribute('data-layout')).toBe('inline');
		expect(timeline.style.width).toBe(`${Math.round(1000 * RECALL_PREVIEW_SHARE)}px`);
		expect(screen.getByTestId('recall-timeline-readout').textContent).not.toContain('2 messages');
		expect(fireEvent.mouseDown(timeline)).toBe(false);

		// A narrow preview (< 360px) drops the strip back to full-width stacked mode.
		cleanup();
		localStorage.setItem(RECALL_PREVIEW_WIDTH_KEY, '300');
		renderModal();
		typeQuery('needle');
		const stackedSearchBar = screen.getByTestId('recall-search-bar');
		const stackedTimeline = screen.getByTestId('recall-timeline');
		expect(stackedSearchBar.contains(stackedTimeline)).toBe(false);
		expect(stackedTimeline.getAttribute('data-layout')).toBe('stacked');
		expect(stackedTimeline.style.width).toBe('');
		expect(screen.getByTestId('recall-timeline-readout').textContent).toContain('2 messages');
	});
});
