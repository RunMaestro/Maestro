/**
 * Closing tabs from the Tab Switcher: the owner is asked to close the right tab,
 * the switcher stays open, and the keyboard stays in the switcher.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { TabSwitcherModal } from '../../../renderer/components/TabSwitcherModal';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockFileTab,
	createMockTerminalTab,
} from '../../helpers/mockTab';
import { mockTheme } from '../../helpers/mockTheme';

const CLOSE_TAB = { id: 'closeTab', label: 'Close Tab', keys: ['Meta', 'w'] };

const alpha = createMockAITab({ id: 'ai-1', name: 'Alpha' });
const bravo = createMockFileTab({ id: 'file-1', name: 'Bravo' });
const charlie = createMockTerminalTab({ id: 'term-1', name: 'Charlie' });
const delta = createMockBrowserTab({ id: 'web-1', title: 'Delta' });

async function renderSwitcher(overrides = {}) {
	const props = {
		theme: mockTheme,
		tabs: [alpha],
		fileTabs: [bravo],
		terminalTabs: [charlie],
		browserTabs: [delta],
		activeTabId: 'ai-1',
		projectRoot: '/project',
		onTabSelect: vi.fn(),
		onNamedSessionSelect: vi.fn(),
		onCloseTab: vi.fn(),
		closeTabShortcut: CLOSE_TAB,
		onClose: vi.fn(),
		...overrides,
	};
	const view = renderWithLayerStack(<TabSwitcherModal {...props} />);
	// Let the mount effect finish loading named sessions.
	await act(async () => {});
	return { props, view };
}

const searchField = () => screen.getByPlaceholderText('Search open tabs...');

describe('TabSwitcherModal closing tabs', () => {
	beforeEach(() => {
		window.maestro.agentSessions.getAllNamedSessions = vi.fn().mockResolvedValue([]);
	});

	it.each([
		['Alpha', { type: 'ai', id: 'ai-1' }],
		['Bravo', { type: 'file', id: 'file-1' }],
		['Charlie', { type: 'terminal', id: 'term-1' }],
		['Delta', { type: 'browser', id: 'web-1' }],
	])('closes %s from its row without selecting it or leaving the switcher', async (name, ref) => {
		const { props } = await renderSwitcher();

		fireEvent.click(screen.getByRole('button', { name: `Close tab ${name}` }));

		expect(props.onCloseTab).toHaveBeenCalledExactlyOnceWith(ref);
		expect(props.onTabSelect).not.toHaveBeenCalled();
		expect(props.onClose).not.toHaveBeenCalled();
	});

	it('closes the highlighted row on the Close Tab shortcut, once per press', async () => {
		const { props } = await renderSwitcher();

		fireEvent.keyDown(searchField(), { key: 'ArrowDown' });
		fireEvent.keyDown(searchField(), { key: 'w', code: 'KeyW', metaKey: true });
		fireEvent.keyDown(searchField(), { key: 'w', code: 'KeyW', metaKey: true, repeat: true });

		expect(props.onCloseTab).toHaveBeenCalledExactlyOnceWith({ type: 'file', id: 'file-1' });
	});

	it('highlights the row that moves into the closed one, so the shortcut walks the list', async () => {
		const { props, view } = await renderSwitcher();

		fireEvent.click(screen.getByRole('button', { name: 'Close tab Bravo' }));
		view.rerender(<TabSwitcherModal {...props} fileTabs={[]} />);
		fireEvent.keyDown(searchField(), { key: 'w', code: 'KeyW', metaKey: true });

		expect(props.onCloseTab).toHaveBeenLastCalledWith({ type: 'terminal', id: 'term-1' });
	});

	it('offers no close control on a closed session', async () => {
		window.maestro.agentSessions.getAllNamedSessions = vi.fn().mockResolvedValue([
			{
				agentId: 'claude-code',
				agentSessionId: 'abcd-1234',
				projectPath: '/project',
				sessionName: 'Old work',
			},
		]);
		await renderSwitcher({ tabs: [] });

		fireEvent.click(screen.getByRole('button', { name: /^All Named/ }));

		expect(screen.getByText('Old work')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /^Close tab/ })).toBeNull();
	});

	it('takes focus back when a view behind the modal grabs it', async () => {
		await renderSwitcher();
		const terminal = document.createElement('textarea');
		document.body.appendChild(terminal);

		act(() => terminal.focus());

		expect(document.activeElement).toBe(searchField());
		terminal.remove();
	});
});
