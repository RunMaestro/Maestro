/**
 * Tests for the Draft Messages review (Cmd+K -> "Send All Draft Messages").
 *
 * The rules the modal owns, on top of the service it calls: it opens on every
 * agent, nothing is sent or deleted without a confirmation, a Send or Delete
 * acts only on what is checked and visible, and an edit writes the draft back.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn().mockReturnValue('layer-1'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

vi.mock('../../../renderer/services/crossAgentMentions', () => ({
	planCrossAgentMentions: () => null,
}));

const jumpToAgent = vi.fn();
vi.mock('../../../renderer/services/agentNavigation', () => ({
	jumpToAgent: (...args: unknown[]) => jumpToAgent(...args),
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
