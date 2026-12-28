/**
 * Tests for ComposerOptionsSheet - the phone composer's "..." panel. Every
 * setting the desktop toolbar spreads across a row of pills lives here as an
 * expandable section, because a row of pills does not fit at 390px and
 * tap-to-cycle is a poor control for a three-state setting on a touchscreen.
 */

import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ComposerOptionsSheet } from '../../../../renderer/components/InputArea/components/ComposerOptionsSheet';
import { NEXT_UNREAD_TAB_EVENT } from '../../../../renderer/services/unreadNavigation';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { mockTheme } from '../../../helpers/mockTheme';

function renderSheet(overrides: Partial<React.ComponentProps<typeof ComposerOptionsSheet>> = {}) {
	const props: React.ComponentProps<typeof ComposerOptionsSheet> = {
		open: true,
		onClose: vi.fn(),
		theme: mockTheme,
		agentId: 'codex',
		tabSaveToHistory: false,
		onToggleTabSaveToHistory: vi.fn(),
		hasReadOnlyCapability: true,
		hasStandardCapability: true,
		permissionMode: 'full',
		onPermissionModeChange: vi.fn(),
		supportsThinking: true,
		tabShowThinking: 'off',
		onThinkingModeChange: vi.fn(),
		currentModel: 'gpt-5',
		availableModels: ['gpt-5', 'gpt-5-mini'],
		onModelChange: vi.fn(),
		currentEffort: 'high',
		availableEfforts: ['', 'low', 'medium', 'high'],
		onEffortChange: vi.fn(),
		...overrides,
	};
	return { ...props, ...render(<ComposerOptionsSheet {...props} />) };
}

describe('ComposerOptionsSheet', () => {
	it('renders nothing while closed', () => {
		renderSheet({ open: false });
		expect(screen.queryByTestId('composer-options-sheet')).not.toBeInTheDocument();
	});

	it('leaves part of the conversation in view', () => {
		renderSheet();
		expect(screen.getByRole('dialog').style.maxHeight).toBe('60dvh');
	});

	it('closes and opens the agent switcher', () => {
		const { onClose } = renderSheet();
		fireEvent.click(screen.getByRole('button', { name: 'Switch Agent' }));

		expect(onClose).toHaveBeenCalledTimes(1);
		const quickAction = useModalStore.getState().modals.get('quickAction');
		expect(quickAction?.open).toBe(true);
		expect(quickAction?.data).toEqual({ initialMode: 'agents' });
		useModalStore.getState().closeModal('quickAction');
	});

	it('closes and asks the app for the next unread tab', () => {
		const onNextUnread = vi.fn();
		window.addEventListener(NEXT_UNREAD_TAB_EVENT, onNextUnread);
		const { onClose } = renderSheet();
		fireEvent.click(screen.getByRole('button', { name: 'Next Unread' }));
		window.removeEventListener(NEXT_UNREAD_TAB_EVENT, onNextUnread);

		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onNextUnread).toHaveBeenCalledTimes(1);
	});

	it('puts the two jumps above the settings', () => {
		renderSheet();
		const jump = screen.getByTestId('composer-options-switch-agent');
		const history = screen.getByTestId('composer-options-history');
		expect(jump.compareDocumentPosition(history)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	});

	it('lists every setting collapsed by default', () => {
		renderSheet();
		expect(screen.getByTestId('composer-options-history')).toBeInTheDocument();
		for (const id of ['access', 'thinking', 'effort', 'model']) {
			expect(screen.getByTestId(`composer-options-${id}`)).toHaveAttribute(
				'aria-expanded',
				'false'
			);
		}
	});

	it('shows the current value on each collapsed section', () => {
		renderSheet();
		expect(screen.getByTestId('composer-options-model')).toHaveTextContent('gpt-5');
		expect(screen.getByTestId('composer-options-effort')).toHaveTextContent('high');
		expect(screen.getByTestId('composer-options-history')).toHaveTextContent('Off');
	});

	it('toggles History without expanding anything', () => {
		const onToggleTabSaveToHistory = vi.fn();
		renderSheet({ onToggleTabSaveToHistory });
		fireEvent.click(screen.getByTestId('composer-options-history'));
		expect(onToggleTabSaveToHistory).toHaveBeenCalledTimes(1);
	});

	it('expands the model list and reports a pick', () => {
		const onModelChange = vi.fn();
		renderSheet({ onModelChange });
		fireEvent.click(screen.getByTestId('composer-options-model'));
		expect(screen.getByTestId('composer-options-model')).toHaveAttribute('aria-expanded', 'true');
		fireEvent.click(screen.getByRole('button', { name: /gpt-5-mini/ }));
		expect(onModelChange).toHaveBeenCalledWith('gpt-5-mini');
	});

	it('offers a (default) model even when the list omits the empty entry', () => {
		const onModelChange = vi.fn();
		renderSheet({ onModelChange, availableModels: ['gpt-5'] });
		fireEvent.click(screen.getByTestId('composer-options-model'));
		fireEvent.click(screen.getByRole('button', { name: '(default)' }));
		expect(onModelChange).toHaveBeenCalledWith('');
	});

	it('names an effort rather than stepping to the next one', () => {
		const onEffortChange = vi.fn();
		renderSheet({ onEffortChange });
		fireEvent.click(screen.getByTestId('composer-options-effort'));
		fireEvent.click(screen.getByRole('button', { name: 'low' }));
		expect(onEffortChange).toHaveBeenCalledWith('low');
	});

	it('names a thinking mode rather than cycling it', () => {
		const onThinkingModeChange = vi.fn();
		renderSheet({ onThinkingModeChange, tabShowThinking: 'off' });
		fireEvent.click(screen.getByTestId('composer-options-thinking'));
		// Cycling from 'off' would reach 'sticky' only on the second tap.
		fireEvent.click(screen.getByRole('button', { name: 'Sticky' }));
		expect(onThinkingModeChange).toHaveBeenCalledWith('sticky');
	});

	it('keeps only one section open at a time', () => {
		// The panel is half a screen; a second open list would sit below the fold
		// with no sign it is there.
		renderSheet();
		fireEvent.click(screen.getByTestId('composer-options-model'));
		fireEvent.click(screen.getByTestId('composer-options-effort'));
		expect(screen.getByTestId('composer-options-model')).toHaveAttribute('aria-expanded', 'false');
		expect(screen.getByTestId('composer-options-effort')).toHaveAttribute('aria-expanded', 'true');
	});

	it('collapses a section when its header is tapped again', () => {
		renderSheet();
		const model = screen.getByTestId('composer-options-model');
		fireEvent.click(model);
		fireEvent.click(model);
		expect(model).toHaveAttribute('aria-expanded', 'false');
	});

	it('hides Standard for an agent with no working relay', () => {
		// Offering it would let the user pick a mode whose tool approvals never
		// arrive.
		renderSheet({ hasStandardCapability: false });
		fireEvent.click(screen.getByTestId('composer-options-access'));
		expect(screen.queryByRole('button', { name: 'Standard' })).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Full Access' })).toBeInTheDocument();
	});

	it('omits sections the agent does not support', () => {
		renderSheet({
			hasReadOnlyCapability: false,
			supportsThinking: false,
			availableEfforts: [''],
			availableModels: [],
		});
		expect(screen.queryByTestId('composer-options-access')).not.toBeInTheDocument();
		expect(screen.queryByTestId('composer-options-thinking')).not.toBeInTheDocument();
		expect(screen.queryByTestId('composer-options-effort')).not.toBeInTheDocument();
		expect(screen.queryByTestId('composer-options-model')).not.toBeInTheDocument();
	});
});
