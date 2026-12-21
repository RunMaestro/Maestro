/**
 * QuickChatRoot - where the Quick Chat window draws its voice session.
 *
 * The window's own behavior is in `QuickChatRoot.test.tsx`. This file stands
 * the voice hook in, which that one must not do, so it is its own module.
 *
 * The microphone itself is `QuickChatVoiceButton` and what it does is
 * `useQuickChatVoice`; both have their own tests. This file covers what the
 * window does with them: no microphone with A Cappella off, room for a live
 * session before there is a conversation, what is being heard drawn where the
 * message will land, and a voice failure said inline. It also pins how the
 * untouched-window Cmd+N toggle meets Daily tab mode, since both merged here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { QuickChatVoice } from '../../../renderer/hooks/voice/useQuickChatVoice';
import { EMPTY_QUICK_CHAT_SNAPSHOT, type QuickChatSnapshot } from '../../../shared/quickChat';
import { useVoiceSessionStore } from '../../../renderer/stores/voiceSessionStore';
import { mockTheme } from '../../helpers/mockTheme';

let voice: QuickChatVoice;

vi.mock('../../../renderer/hooks/voice/useQuickChatVoice', () => ({
	useQuickChatVoice: () => voice,
}));
// The window's own boot: settings, theme and markdown are not what is under test.
vi.mock('../../../renderer/hooks/settings/useWindowSettingsSync', () => ({
	useWindowSettingsSync: vi.fn(),
}));
vi.mock('../../../renderer/hooks/ui/useResolvedTheme', () => ({
	useResolvedTheme: () => mockTheme,
}));
vi.mock('../../../renderer/components/MarkdownRenderer', () => ({
	MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

import { QuickChatRoot } from '../../../renderer/quickChat/QuickChatRoot';

function makeVoice(overrides: Partial<QuickChatVoice> = {}): QuickChatVoice {
	return {
		enabled: true,
		active: false,
		visualState: 'idle-armed',
		partialTranscript: '',
		hearing: false,
		error: null,
		holdThresholdMs: 250,
		toggle: vi.fn(),
		holdStart: vi.fn(),
		holdEnd: vi.fn(),
		...overrides,
	};
}

function snapshot(overrides: Partial<QuickChatSnapshot> = {}): QuickChatSnapshot {
	return { ...EMPTY_QUICK_CHAT_SNAPSHOT, agentId: 'agent-1', agentName: 'Pedsidian', ...overrides };
}

/** Render the window on `chat`, and wait for its first snapshot read to land. */
async function renderRoot(chat: QuickChatSnapshot = snapshot()) {
	vi.mocked(window.maestro.quickChat.getSnapshot).mockResolvedValue(chat as never);
	render(<QuickChatRoot />);
	await waitFor(() =>
		expect(screen.getByTestId('quick-chat-agent-button')).toHaveTextContent('Pedsidian')
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	useVoiceSessionStore.getState().reset();
	voice = makeVoice();
});

afterEach(() => {
	cleanup();
});

describe('the microphone', () => {
	it('is not drawn with A Cappella off', async () => {
		voice = makeVoice({ enabled: false });
		await renderRoot();

		expect(screen.queryByTestId('quick-chat-voice-button')).toBeNull();
	});

	it('sits in the composer with A Cappella on, and talks to the chat agent', async () => {
		await renderRoot();

		expect(screen.getByTestId('quick-chat-voice-button')).toHaveAttribute(
			'aria-label',
			'Talk to Pedsidian. Click to start, or hold to talk.'
		);
	});

	it('Cmd+M toggles it, once per press, and the overlay names the chord', async () => {
		await renderRoot();

		const event = new KeyboardEvent('keydown', { key: 'm', metaKey: true, cancelable: true });
		await act(async () => {
			window.dispatchEvent(event);
			fireEvent.keyDown(window, { key: 'm', metaKey: true, repeat: true });
		});
		expect(event.defaultPrevented).toBe(true);
		expect(voice.toggle).toHaveBeenCalledTimes(1);

		fireEvent.mouseEnter(screen.getByTestId('quick-chat-voice-button').parentElement!);
		expect(screen.getByRole('tooltip')).toHaveTextContent('Talk to Pedsidian.');
		expect(screen.getByRole('tooltip')).toHaveTextContent(/M$/);
	});

	it('leaves Cmd+M alone with A Cappella off', async () => {
		voice = makeVoice({ enabled: false });
		await renderRoot();

		const event = new KeyboardEvent('keydown', { key: 'm', metaKey: true, cancelable: true });
		await act(async () => {
			window.dispatchEvent(event);
		});
		expect(event.defaultPrevented).toBe(false);
		expect(voice.toggle).not.toHaveBeenCalled();
	});
});

describe('a live voice session', () => {
	it('stays in the composer-only shape until a session is live', async () => {
		await renderRoot();

		expect(window.maestro.quickChat.setLayout).toHaveBeenLastCalledWith('compact');
	});

	it('grows the window before there is a conversation, and says what it is doing', async () => {
		voice = makeVoice({ active: true, visualState: 'listening' });
		await renderRoot();

		expect(window.maestro.quickChat.setLayout).toHaveBeenLastCalledWith('expanded');
		expect(screen.getByTestId('quick-chat-voice-status')).toHaveTextContent(
			'Listening. The microphone is open. Pause for 3 seconds to send.'
		);
	});

	it('says it hears sound before the recogniser has a word to show', async () => {
		voice = makeVoice({ active: true, visualState: 'listening', hearing: true });
		await renderRoot();

		expect(screen.getByTestId('quick-chat-voice-status')).toHaveTextContent('Hearing you');
	});

	it('draws what is being heard where the sent message will land', async () => {
		voice = makeVoice({
			active: true,
			visualState: 'listening',
			partialTranscript: 'what day is',
		});
		await renderRoot();

		expect(screen.getByTestId('quick-chat-voice-partial')).toHaveTextContent('what day is');
		// The hypothesis replaces the status line; it does not sit beside it.
		expect(screen.queryByTestId('quick-chat-voice-status')).toBeNull();
	});

	it('leaves the status line to the working counter while the agent is answering', async () => {
		voice = makeVoice({ active: true, visualState: 'thinking' });
		const since = Date.now();
		await renderRoot(
			snapshot({
				tabId: 'tab-1',
				busy: true,
				busySince: since,
				messages: [
					{
						id: 'm1',
						role: 'user',
						text: 'what day is it',
						timestamp: since,
						route: {
							status: 'running',
							tabId: 'tab-1',
							tabName: 'Quick Chat',
							origin: 'new',
							tabOpen: true,
							since,
						},
					},
				],
			})
		);

		expect(screen.getByTestId('quick-chat-working')).toHaveTextContent(/Working for/);
		expect(screen.queryByTestId('quick-chat-voice-status')).toBeNull();
	});

	it('counts a held sentence down under its words, and says how to wait or send now', async () => {
		voice = makeVoice({
			active: true,
			visualState: 'listening',
			partialTranscript: 'what day is it',
		});
		useVoiceSessionStore.setState({
			heldUtterance: { settlesAt: Date.now() + 3_000, sendPhrases: ['send it'] },
		} as never);
		await renderRoot();

		const countdown = screen.getByTestId('quick-chat-voice-countdown');
		expect(screen.getByTestId('quick-chat-voice-partial')).toContainElement(countdown);
		expect(countdown).toHaveTextContent('Sends in 3s');
		expect(countdown).toHaveTextContent('Make a sound to wait');
		expect(countdown).toHaveTextContent('send it');
		expect(screen.getByTestId('voice-countdown-bar')).toBeInTheDocument();
		expect(screen.getByTestId('voice-hud-send-now')).toBeInTheDocument();
	});

	it('draws no voice lines for a session that is not live', async () => {
		useVoiceSessionStore.setState({
			heldUtterance: { settlesAt: Date.now() + 30_000, sendPhrases: ['send it'] },
		} as never);
		await renderRoot(snapshot({ tabId: 'tab-1', messages: [] }));

		expect(screen.queryByTestId('quick-chat-voice-countdown')).toBeNull();
		expect(screen.queryByTestId('quick-chat-voice-status')).toBeNull();
	});

	it('says a voice failure inline: this window has no toast surface', async () => {
		voice = makeVoice({ error: 'Speech-to-Text needs a model.' });
		await renderRoot();

		expect(screen.getByText('Speech-to-Text needs a model.')).toBeInTheDocument();
	});
});

describe('Cmd+N before the first message', () => {
	/** The first Cmd+N starts a fresh chat; the second is the one that toggles. */
	async function pressNewChatTwice(chat: QuickChatSnapshot) {
		vi.mocked(window.maestro.quickChat.command).mockResolvedValue({
			ok: true,
			snapshot: chat,
		} as never);
		await renderRoot(chat);
		for (let press = 0; press < 2; press++) {
			await act(async () => {
				fireEvent.keyDown(window, { key: 'n', metaKey: true });
			});
		}
	}

	it('flips Choose tab to New tab', async () => {
		await pressNewChatTwice(snapshot({ next: { kind: 'auto' } }));

		expect(window.maestro.quickChat.command).toHaveBeenCalledWith({
			type: 'setTab',
			choice: { kind: 'new' },
		});
	});

	it("keeps today's tab in Daily tab mode and only starts a fresh chat", async () => {
		await pressNewChatTwice(snapshot({ next: { kind: 'daily', name: 'Dec 9' } }));

		expect(window.maestro.quickChat.command).toHaveBeenCalledWith({ type: 'new' });
		expect(window.maestro.quickChat.command).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: 'setTab' })
		);
	});
});
