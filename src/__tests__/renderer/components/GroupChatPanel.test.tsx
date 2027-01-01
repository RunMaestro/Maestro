import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';

import { GroupChatPanel } from '../../../renderer/components/GroupChatPanel';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { DEFAULT_SHORTCUTS } from '../../../renderer/constants/shortcuts';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { resetStores } from '../../helpers/resetStores';
import { mockTheme } from '../../helpers/mockTheme';
import type { GroupChat, GroupChatMessage } from '../../../renderer/types';

vi.mock('../../../renderer/components/MarkdownRenderer', () => ({
	MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

const groupChat = {
	id: 'chat-1',
	name: 'Room',
	participants: [],
	draftMessage: '',
} as unknown as GroupChat;

const messages: GroupChatMessage[] = [
	{ timestamp: '2026-01-01T00:00:00.000Z', from: 'moderator', content: 'First passage' },
	{ timestamp: '2026-01-01T00:00:01.000Z', from: 'moderator', content: 'Second passage' },
];

function renderPanel(onDraftChange = vi.fn()) {
	render(
		<GroupChatPanel
			theme={mockTheme}
			groupChat={groupChat}
			messages={messages}
			state="idle"
			onSendMessage={vi.fn()}
			onStopAll={vi.fn()}
			onRename={vi.fn()}
			onShowInfo={vi.fn()}
			rightPanelOpen={false}
			onToggleRightPanel={vi.fn()}
			shortcuts={DEFAULT_SHORTCUTS}
			onDraftChange={onDraftChange}
			onToggleModeratorOnly={vi.fn()}
		/>,
		{ wrapper: LayerStackProvider }
	);
	// The message list is virtual: rows mount once the container has been measured.
	act(() => {
		vi.advanceTimersByTime(10);
	});
	return screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
}

function rightClickSelected(text: string) {
	const passage = screen.getByText(text);
	const range = document.createRange();
	range.selectNodeContents(passage);
	const selection = window.getSelection()!;
	selection.removeAllRanges();
	selection.addRange(range);
	fireEvent.contextMenu(passage, { clientX: 10, clientY: 10 });
}

describe('GroupChatPanel quoting (issue #2618)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetStores(useSessionStore);
	});

	afterEach(() => {
		window.getSelection()?.removeAllRanges();
		vi.useRealTimers();
	});

	it('quotes the right-clicked selection into the composer, below text not yet saved', () => {
		const onDraftChange = vi.fn();
		const input = renderPanel(onDraftChange);
		// Still inside the 300ms draft debounce, so only the composer knows this text.
		fireEvent.change(input, { target: { value: 'my comment' } });

		rightClickSelected('First passage');
		fireEvent.click(screen.getByText('Quote in Message'));

		expect(input.value).toBe('my comment\n\n> First passage\n\n');
		expect(screen.queryByText('Quote in Message')).not.toBeInTheDocument();

		vi.advanceTimersByTime(300);
		expect(onDraftChange).toHaveBeenLastCalledWith('my comment\n\n> First passage\n\n', 'chat-1');
		expect(document.activeElement).toBe(input);
		expect(input.selectionStart).toBe(input.value.length);
	});

	it('stacks a second quote under the first', () => {
		const input = renderPanel();
		for (const passage of ['First passage', 'Second passage']) {
			rightClickSelected(passage);
			fireEvent.click(screen.getByText('Quote in Message'));
		}
		expect(input.value).toBe('> First passage\n\n> Second passage\n\n');
	});

	it('opens no menu when nothing is selected', () => {
		renderPanel();
		fireEvent.contextMenu(screen.getByText('First passage'));
		expect(screen.queryByText('Quote in Message')).not.toBeInTheDocument();
	});
});
