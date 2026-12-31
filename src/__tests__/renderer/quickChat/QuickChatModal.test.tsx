import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QuickChatModal, followRemoteSnapshot } from '../../../renderer/quickChat/QuickChatModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { showAgentTab } from '../../../renderer/services/showAgentTab';
import { BridgeTransportError } from '../../../shared/bridgeError';
import {
	EMPTY_QUICK_CHAT_SNAPSHOT,
	type QuickChatCommand,
	type QuickChatSnapshot,
} from '../../../shared/quickChat';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/services/showAgentTab', () => ({ showAgentTab: vi.fn(() => true) }));

const api = () => vi.mocked(window.maestro.quickChat);

const CHAT: QuickChatSnapshot = {
	...EMPTY_QUICK_CHAT_SNAPSHOT,
	chatId: 'c1',
	agentId: 'a1',
	agentName: 'Atlas',
	tabId: 'day-tab',
	next: { kind: 'tab', tabId: 'day-tab', name: 'Quick Chat 2026-12-30', chosen: false },
	agents: [{ id: 'a1', name: 'Atlas' }],
	messages: [{ id: 'm1', role: 'user', text: 'Is the build green?', timestamp: 1 }],
};

describe('QuickChatModal', () => {
	let snapshot: QuickChatSnapshot;
	let changed: () => void;
	const sent = () => api().command.mock.calls.map(([command]) => command as QuickChatCommand);
	const open = async () => {
		const onClose = vi.fn();
		render(
			<LayerStackProvider>
				<QuickChatModal theme={mockTheme} onClose={onClose} />
			</LayerStackProvider>
		);
		await screen.findByText('Is the build green?');
		return { onClose, box: screen.getByRole('textbox') as HTMLTextAreaElement };
	};

	beforeEach(() => {
		vi.clearAllMocks();
		snapshot = CHAT;
		api().getSnapshot.mockImplementation(async () => snapshot);
		api().command.mockImplementation(async () => ({ ok: true, snapshot }));
		api().onSnapshotChanged.mockImplementation((callback) => {
			changed = callback;
			return () => {};
		});
	});

	it('opens on the chat the desktop runs, ready to type, and touches no desktop window', async () => {
		const { box } = await open();
		expect(document.activeElement).toBe(box);
		expect(screen.getByText('Quick Chat 2026-12-30')).toBeTruthy();
		expect(sent()).toEqual([{ type: 'sync' }]);
		expect(screen.queryByRole('button', { name: /pinned/i })).toBeNull();
		for (const call of [
			'window',
			'getPinned',
			'getFontScale',
			'setLayout',
			'setCompactHeight',
			'setFullView',
		] as const) {
			expect(api()[call]).not.toHaveBeenCalled();
		}
	});

	it('sends to the shared chat and shows the reply when the desktop has it', async () => {
		const { box } = await open();
		fireEvent.change(box, { target: { value: 'And the tests?' } });
		fireEvent.keyDown(box, { key: 'Enter' });
		await waitFor(() =>
			expect(sent()).toContainEqual({ type: 'send', text: 'And the tests?', typed: true })
		);
		snapshot = {
			...CHAT,
			messages: [...CHAT.messages, { id: 'm2', role: 'error', text: 'All pass', timestamp: 2 }],
		};
		act(() => changed());
		expect(await screen.findByText('All pass')).toBeTruthy();
	});

	it('keeps the message when the link to the desktop drops', async () => {
		const { box } = await open();
		api().command.mockRejectedValueOnce(
			new BridgeTransportError('Not sent', 'BRIDGE_RECONNECTING')
		);
		fireEvent.change(box, { target: { value: 'hello' } });
		fireEvent.keyDown(box, { key: 'Enter' });
		expect(await screen.findByText('Not sent')).toBeTruthy();
		expect(box.value).toBe('hello');
	});

	it('opens the tab on this screen, not on the desktop', async () => {
		const { onClose } = await open();
		fireEvent.click(screen.getByRole('button', { name: /^Open in Maestro/ }));
		await waitFor(() => expect(showAgentTab).toHaveBeenCalledWith('a1', 'day-tab'));
		expect(sent()).toContainEqual({ type: 'reveal', messageId: undefined, background: true });
		expect(onClose).toHaveBeenCalled();
	});

	it('Escape backs out of a picker, then closes', async () => {
		const { onClose } = await open();
		fireEvent.click(screen.getByTestId('quick-chat-agent-button'));
		fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		await screen.findByText('Is the build green?');
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
	});

	it('reads once more for any number of changes during a read', async () => {
		const answers: Array<(s: QuickChatSnapshot) => void> = [];
		api().getSnapshot.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
		const seen: Array<string | null> = [];
		const stop = followRemoteSnapshot((s) => seen.push(s.chatId));
		changed();
		changed();
		changed();
		expect(answers).toHaveLength(1);
		answers[0]({ ...CHAT, chatId: 'old' });
		await waitFor(() => expect(answers).toHaveLength(2));
		answers[1]({ ...CHAT, chatId: 'new' });
		await waitFor(() => expect(seen).toEqual(['old', 'new']));
		expect(answers).toHaveLength(2);
		stop();
	});
});
