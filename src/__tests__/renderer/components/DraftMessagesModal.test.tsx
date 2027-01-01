/**
 * Tests for the Draft Messages review (Cmd+K -> "Review All Draft Messages").
 *
 * The rules the modal owns, on top of the service it calls: it opens on every
 * agent, nothing is sent or deleted without a confirmation, a Send or Delete
 * acts only on what is checked and visible, and an edit writes the draft back.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn().mockReturnValue('layer-1'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: () => null,
}));

const jumpToAgent = vi.fn();
vi.mock('../../../renderer/services/agentNavigation', () => ({
	jumpToAgent: (...args: unknown[]) => jumpToAgent(...args),
}));

let ownsSession: ((id: string) => boolean) | undefined;
vi.mock('../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => (ownsSession ? { ownsSession } : null),
}));

import {
	DraftMessagesModal,
	DraftMessagesModalHost,
} from '../../../renderer/components/DraftMessagesModal';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useComposerInputStore } from '../../../renderer/stores/composerInputStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { mockTheme } from '../../helpers/mockTheme';
import type { AITab, Session } from '../../../renderer/types';

function tab(id: string, inputValue: string, overrides: Partial<AITab> = {}): AITab {
	return createMockAITab({ id, name: `Tab ${id}`, inputValue, stagedImages: [], ...overrides });
}

function agent(id: string, aiTabs: AITab[]): Session {
	return createMockSession({
		id,
		name: `Agent ${id}`,
		aiTabs,
		activeTabId: aiTabs[0].id,
		unifiedTabOrder: aiTabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		executionQueue: [],
		state: 'idle',
	});
}

const live = (sessionId: string) =>
	useSessionStore.getState().sessions.find((s) => s.id === sessionId)!;

function seed() {
	useSessionStore.setState({
		sessions: [
			agent('s1', [tab('a', 'first draft'), tab('b', 'second draft')]),
			agent('s2', [tab('c', 'third draft'), tab('d', 'ls -la', { commandMode: 'shell' })]),
		],
		activeSessionId: 's1',
	});
}

const renderModal = (onClose = vi.fn()) => {
	render(<DraftMessagesModal theme={mockTheme} onClose={onClose} />);
	return onClose;
};

const checkbox = (tabId: string) =>
	within(screen.getByTestId(`draft-row-${tabId}`)).getByRole('checkbox');

describe('DraftMessagesModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		ownsSession = undefined;
		useComposerInputStore.setState({ aiValue: '', aiValueTabId: null, aiCommandMode: 'off' });
		seed();
	});

	it('opens on every agent and never lists a shell draft', () => {
		renderModal();

		expect(screen.getByText('first draft')).toBeInTheDocument();
		expect(screen.getByText('third draft')).toBeInTheDocument();
		expect(screen.queryByText('ls -la')).not.toBeInTheDocument();
		expect(screen.getByText('3 drafts')).toBeInTheDocument();
	});

	it('narrows to the active agent with Current Agent', () => {
		renderModal();
		fireEvent.click(screen.getByText('Current Agent'));

		expect(screen.getByText('first draft')).toBeInTheDocument();
		expect(screen.queryByText('third draft')).not.toBeInTheDocument();
	});

	it('shows Select all as mixed until every visible draft is checked', () => {
		renderModal();
		const selectAll = screen.getByRole('checkbox', { name: 'Select all drafts' });
		expect(selectAll).not.toBePartiallyChecked();

		fireEvent.click(checkbox('a'));
		expect(selectAll).toBePartiallyChecked();

		fireEvent.click(selectAll);
		expect(selectAll).toBeChecked();
		expect(selectAll).not.toBePartiallyChecked();
		expect(checkbox('c')).toBeChecked();
	});

	it('sends only the checked drafts, after confirmation', () => {
		renderModal();
		fireEvent.click(checkbox('a'));
		fireEvent.click(checkbox('c'));
		expect(screen.getByText('2 of 3 selected')).toBeInTheDocument();

		fireEvent.click(screen.getByRole('button', { name: /Send 2/ }));
		// Nothing is queued until the confirmation is accepted.
		expect(live('s1').executionQueue).toEqual([]);

		fireEvent.click(screen.getByRole('button', { name: 'Send 2' }));

		expect(live('s1').executionQueue).toEqual([
			expect.objectContaining({ tabId: 'a', text: 'first draft' }),
		]);
		expect(live('s2').executionQueue).toEqual([
			expect.objectContaining({ tabId: 'c', text: 'third draft' }),
		]);
		expect(live('s1').aiTabs.find((t) => t.id === 'b')?.inputValue).toBe('second draft');
	});

	it('deletes every draft with Select All, after confirmation, and leaves the shell draft', () => {
		renderModal();
		fireEvent.click(screen.getByLabelText('Select all drafts'));
		fireEvent.click(screen.getByRole('button', { name: /Delete 3/ }));
		fireEvent.click(screen.getByRole('button', { name: 'Delete 3' }));

		expect(live('s1').aiTabs.map((t) => t.inputValue)).toEqual(['', '']);
		expect(live('s2').aiTabs.map((t) => t.inputValue)).toEqual(['', 'ls -la']);
		expect(live('s1').executionQueue).toEqual([]);
		expect(screen.getByText('No draft messages')).toBeInTheDocument();
	});

	it('cancelling a confirmation changes nothing', () => {
		renderModal();
		fireEvent.click(screen.getByLabelText('Select all drafts'));
		fireEvent.click(screen.getByRole('button', { name: /Delete 3/ }));
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(live('s1').aiTabs[0].inputValue).toBe('first draft');
	});

	it('asks before deleting a single draft from its row', () => {
		renderModal();
		fireEvent.click(within(screen.getByTestId('draft-row-a')).getByLabelText('Delete draft'));
		expect(live('s1').aiTabs[0].inputValue).toBe('first draft');

		fireEvent.click(screen.getByRole('button', { name: 'Delete 1' }));
		expect(live('s1').aiTabs[0].inputValue).toBe('');
	});

	it('edits a draft in place', () => {
		renderModal();
		fireEvent.click(within(screen.getByTestId('draft-row-b')).getByLabelText('Edit draft'));
		const editor = screen.getByLabelText('Edit draft in Tab b');
		fireEvent.change(editor, { target: { value: 'rewritten' } });
		fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });

		expect(live('s1').aiTabs.find((t) => t.id === 'b')?.inputValue).toBe('rewritten');
		expect(screen.getByText('rewritten')).toBeInTheDocument();
	});

	const editB = (value: string) => {
		fireEvent.click(within(screen.getByTestId('draft-row-b')).getByLabelText('Edit draft'));
		const editor = screen.getByLabelText('Edit draft in Tab b');
		fireEvent.change(editor, { target: { value } });
		return editor;
	};

	it('sends the text on screen when an edit is still open', () => {
		renderModal();
		fireEvent.click(checkbox('b'));
		editB('rewritten');
		fireEvent.click(screen.getByRole('button', { name: /Send 1/ }));
		fireEvent.click(screen.getByRole('button', { name: 'Send 1' }));

		expect(live('s1').executionQueue).toEqual([
			expect.objectContaining({ tabId: 'b', text: 'rewritten' }),
		]);
	});

	it('keeps an open edit when the review is closed or another row is edited', () => {
		const onClose = renderModal();
		editB('kept by another row');
		fireEvent.click(within(screen.getByTestId('draft-row-a')).getByLabelText('Edit draft'));
		expect(live('s1').aiTabs[1].inputValue).toBe('kept by another row');

		fireEvent.change(screen.getByLabelText('Edit draft in Tab a'), {
			target: { value: 'kept by close' },
		});
		fireEvent.click(screen.getByLabelText('Close'));
		expect(live('s1').aiTabs[0].inputValue).toBe('kept by close');
		expect(onClose).toHaveBeenCalled();
	});

	it('does not save on an Enter that confirms an IME composition', () => {
		renderModal();
		const editor = editB('half');
		fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true, isComposing: true });
		expect(live('s1').aiTabs[1].inputValue).toBe('second draft');
	});

	it('flips the scope with the bracket chord from inside the modal', () => {
		renderModal();
		const list = screen.getByRole('listbox');
		fireEvent.keyDown(list, { code: 'BracketRight', key: '}', metaKey: true, shiftKey: true });
		expect(screen.queryByText('third draft')).not.toBeInTheDocument();
	});

	it('names the cursor row to assistive tech and scrolls it into view', () => {
		renderModal();
		const list = screen.getByRole('listbox');
		vi.mocked(Element.prototype.scrollIntoView).mockClear();
		fireEvent.keyDown(list, { key: 'ArrowDown' });
		expect(list).toHaveAttribute('aria-activedescendant', screen.getByTestId('draft-row-b').id);
		expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toEqual([
			screen.getByTestId('draft-row-b'),
		]);
	});

	it('keeps the arrow keys working after a check box is clicked', () => {
		renderModal();
		const list = screen.getByRole('listbox');
		act(() => checkbox('b').focus());
		fireEvent.click(checkbox('b'));
		// The cursor follows the box, and Space is left to the box itself.
		expect(list).toHaveAttribute('aria-activedescendant', screen.getByTestId('draft-row-b').id);
		fireEvent.keyDown(checkbox('b'), { key: ' ' });
		expect(checkbox('b')).toBeChecked();

		fireEvent.keyDown(checkbox('b'), { key: 'ArrowDown' });
		expect(list).toHaveAttribute('aria-activedescendant', screen.getByTestId('draft-row-c').id);
		expect(list).toHaveFocus();

		fireEvent.keyDown(list, { key: ' ' });
		expect(checkbox('c')).toBeChecked();
		expect(checkbox('b')).toBeChecked();
	});

	it('moves through the list from a focused Select all', () => {
		renderModal();
		const selectAll = screen.getByRole('checkbox', { name: 'Select all drafts' });
		act(() => selectAll.focus());
		fireEvent.keyDown(selectAll, { key: 'ArrowDown' });

		const list = screen.getByRole('listbox');
		expect(list).toHaveFocus();
		expect(list).toHaveAttribute('aria-activedescendant', screen.getByTestId('draft-row-b').id);
	});

	it('leaves Space to a focused button', () => {
		renderModal();
		fireEvent.keyDown(screen.getByRole('button', { name: 'Tab c' }), { key: ' ' });
		expect(screen.getByText('0 of 3 selected')).toBeInTheDocument();
	});

	it('lists only the agents this window owns', () => {
		ownsSession = (id) => id === 's1';
		renderModal();
		expect(screen.getByText('2 drafts')).toBeInTheDocument();
		expect(screen.queryByText('third draft')).not.toBeInTheDocument();
	});

	it('jumps to a draft tab and closes', () => {
		const onClose = renderModal();
		fireEvent.click(screen.getByRole('button', { name: 'Tab c' }));

		expect(jumpToAgent).toHaveBeenCalledWith('s2', { tabId: 'c' });
		expect(onClose).toHaveBeenCalled();
	});

	it('the host renders only while the modal is open', () => {
		useModalStore.getState().closeModal('draftMessages');
		const { container } = render(<DraftMessagesModalHost theme={mockTheme} />);
		expect(container).toBeEmptyDOMElement();
	});
});
