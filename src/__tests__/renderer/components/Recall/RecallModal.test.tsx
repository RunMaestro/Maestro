/**
 * Tests for RecallModal (Encore: recall, Opt+Cmd+A): search across agents,
 * facet filtering, Enter to jump, Cmd+Enter for the actions menu, the markdown
 * preview, and the resizable columns.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';

vi.mock('../../../../renderer/services/recall', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../renderer/services/recall')>();
	return {
		...actual,
		refreshRecallHostNames: vi.fn(async () => {}),
		jumpToRecallHit: vi.fn(async () => ({ ok: true, tabId: 't', reopened: false })),
	};
});

import { RecallModal } from '../../../../renderer/components/Recall/RecallModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { jumpToRecallHit } from '../../../../renderer/services/recall';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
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
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, recall: true } }));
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
	render(
		<LayerStackProvider>
			<RecallModal theme={mockTheme} onClose={onClose} />
		</LayerStackProvider>
	);
	return { onClose };
}

describe('RecallModal', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetAllStores();
		vi.clearAllMocks();
		localStorage.clear();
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
		expect(screen.getByTestId('recall-status').textContent).toBe('2 messages');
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
});
