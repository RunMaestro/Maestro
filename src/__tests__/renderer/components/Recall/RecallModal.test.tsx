/**
 * Tests for RecallModal (Encore: recall, Cmd+Shift+/): search across agents,
 * facet filtering, Enter to jump, Cmd+Enter for the actions menu.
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
});
