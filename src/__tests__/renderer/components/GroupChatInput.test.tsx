/**
 * @file GroupChatInput.test.tsx
 * @description Tests for GroupChatInput component, specifically the @mention
 * autocomplete functionality for agent sessions.
 *
 * This test ensures that when a user types '@' in the group chat input,
 * a dropdown appears with available agents (from sessions) that can be
 * selected using Tab/Enter or clicked.
 *
 * Regression test for: Group chat @mention tab completion
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useVoiceSessionStore } from '../../../renderer/stores/voiceSessionStore';
import { useVoiceUiStore } from '../../../renderer/stores/voiceUiStore';
import { openVoiceMic } from '../../../renderer/services/voiceListening';
vi.mock('../../../renderer/services/voiceListening', () => ({
	openVoiceMic: vi.fn(async () => {}),
	notifyVoiceStartFailed: vi.fn(),
}));
import { GroupChatInput } from '../../../renderer/components/GroupChatInput';
import { useImageAnnotatorStore } from '../../../renderer/components/ImageAnnotator/imageAnnotatorStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { notifyCenterFlash } from '../../../renderer/stores/centerFlashStore';
import {
	setCapabilitiesCache,
	DEFAULT_CAPABILITIES,
} from '../../../renderer/hooks/agent/useAgentCapabilities';

vi.mock('../../../renderer/stores/centerFlashStore', async () => {
	const actual = await vi.importActual<typeof import('../../../renderer/stores/centerFlashStore')>(
		'../../../renderer/stores/centerFlashStore'
	);
	return {
		...actual,
		notifyCenterFlash: vi.fn(),
	};
});
import { groupChatOutputSearchKey } from '../../../renderer/utils/outputSearch';
import { STEER_SEND_EVENT } from '../../../renderer/services/chatSteering';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import type { Session, Group, GroupChatParticipant } from '../../../renderer/types';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { resetStores } from '../../helpers/resetStores';

import { createMockTheme } from '../../helpers/mockTheme';

// =============================================================================
// TEST HELPERS
// =============================================================================

/**
 * Creates a minimal mock theme for testing
 */

/**
 * Thin wrapper: positional signature preserved. Delegates to shared factory.
 */
function createMockSession(id: string, name: string, toolType: string = 'claude-code'): Session {
	return baseCreateMockSession({ id, name, toolType: toolType as any });
}

/**
 * Creates a mock participant for testing
 */
function createMockParticipant(name: string, agentId: string): GroupChatParticipant {
	return {
		name,
		agentId,
		sessionId: `session-${name}`,
		addedAt: Date.now(),
	};
}

/**
 * Creates a mock group for testing
 */
function createMockGroup(id: string, name: string, emoji: string = '📁'): Group {
	return { id, name, emoji, collapsed: false };
}

/**
 * Default props for GroupChatInput.
 * Pass `sessions` to seed the store (component self-sources mentions).
 */
function createDefaultProps(
	overrides: Partial<Parameters<typeof GroupChatInput>[0]> & { sessions?: Session[] } = {}
) {
	const { sessions = [], ...rest } = overrides;
	const moderatorAgentId =
		'moderatorAgentId' in overrides ? overrides.moderatorAgentId : 'claude-code';
	useSessionStore.setState({ sessions });
	return {
		theme: createMockTheme(),
		state: 'idle' as const,
		onSend: vi.fn(),
		participants: [],
		groupChatId: 'test-group-chat',
		moderatorAgentId,
		...rest,
	};
}

/**
 * Helper to simulate typing in a textarea
 */
function typeInTextarea(textarea: HTMLTextAreaElement, value: string) {
	fireEvent.change(textarea, { target: { value } });
}

// =============================================================================
// @MENTION AUTOCOMPLETE TESTS
// =============================================================================

describe('GroupChatInput', () => {
	it.each([true, false])(
		'pins the toolbar to the composer bottom with A Cappella enabled: %s',
		(voiceEnabled) => {
			useSettingsStore.setState({ encoreFeatures: { aCappella: voiceEnabled } } as never);
			render(<GroupChatInput {...createDefaultProps({ onOpenPromptComposer: vi.fn() })} />);

			const toolbar = screen.getByTitle('Attach Image').parentElement?.parentElement;
			expect(toolbar).toHaveClass('mt-auto');
			expect(toolbar?.parentElement).toHaveClass('flex', 'flex-col');
			expect(toolbar).toContainElement(screen.getByTitle(/^Open Prompt Composer/));
			expect(toolbar).toContainElement(screen.getByText('Read-Only'));
			expect(toolbar).toContainElement(screen.getByTitle(/to send/));
		}
	);

	it('applies a read-only toggle to the next spoken turn in an active room', async () => {
		useVoiceSessionStore.setState({
			state: 'listening',
			scope: { kind: 'group-chat', groupChatId: 'room', readOnly: false },
		});
		const props = createDefaultProps({ groupChatId: 'room', readOnlyMode: false });
		const { rerender } = render(<GroupChatInput {...props} />);
		rerender(<GroupChatInput {...props} readOnlyMode />);
		expect(window.maestro.voice.setScope).toHaveBeenCalledWith({
			kind: 'group-chat',
			groupChatId: 'room',
			readOnly: true,
		});
	});

	it('offers a gated room microphone and preserves read-only mode', async () => {
		useSettingsStore.setState({ encoreFeatures: { aCappella: true } } as never);
		render(
			<GroupChatInput
				{...createDefaultProps({
					groupChatId: 'room',
					groupChatName: 'Review',
					readOnlyMode: true,
				})}
			/>
		);
		await act(async () =>
			fireEvent.click(screen.getByRole('button', { name: 'Talk to group chat' }))
		);
		expect(openVoiceMic).toHaveBeenCalledWith({
			honorListenMode: true,
			scope: { kind: 'group-chat', groupChatId: 'room', name: 'Review', readOnly: true },
		});
	});
	it('hides the room microphone when A Cappella is disabled', () => {
		render(<GroupChatInput {...createDefaultProps()} />);
		expect(screen.queryByRole('button', { name: 'Talk to group chat' })).not.toBeInTheDocument();
	});
	beforeEach(() => {
		resetStores(
			useSessionStore,
			useImageAnnotatorStore,
			useSettingsStore,
			useVoiceSessionStore,
			useGroupChatStore
		);
		useVoiceUiStore.setState({ loaded: true });
		vi.mocked(notifyCenterFlash).mockClear();
		setCapabilitiesCache('claude-code', {
			...DEFAULT_CAPABILITIES,
			supportsImageInput: true,
			supportsImageInputOnResume: true,
		});
		setCapabilitiesCache('terminal', {
			...DEFAULT_CAPABILITIES,
			supportsImageInput: false,
			supportsImageInputOnResume: false,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('draft persistence', () => {
		it('keeps typing local and persists only the latest draft after the debounce', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ onDraftChange })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'a');
			typeInTextarea(textarea, 'ab');
			typeInTextarea(textarea, 'abc');

			expect(textarea.value).toBe('abc');
			expect(onDraftChange).not.toHaveBeenCalled();

			vi.advanceTimersByTime(300);

			expect(onDraftChange).toHaveBeenCalledTimes(1);
			expect(onDraftChange).toHaveBeenCalledWith('abc', 'test-group-chat');
		});

		it('flushes the pending draft to its original chat when switching chats', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const { rerender } = render(
				<GroupChatInput {...createDefaultProps({ groupChatId: 'chat-a', onDraftChange })} />
			);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'draft for a');

			rerender(
				<GroupChatInput
					{...createDefaultProps({
						groupChatId: 'chat-b',
						draftMessage: 'draft for b',
						onDraftChange,
					})}
				/>
			);

			expect(onDraftChange).toHaveBeenCalledWith('draft for a', 'chat-a');
			expect(textarea.value).toBe('draft for b');
		});

		it('flushes the pending draft when the input unmounts', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const { unmount } = render(<GroupChatInput {...createDefaultProps({ onDraftChange })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'keep this draft');
			unmount();

			expect(onDraftChange).toHaveBeenCalledOnce();
			expect(onDraftChange).toHaveBeenCalledWith('keep this draft', 'test-group-chat');
		});

		it('cancels a pending local draft when an external draft arrives', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const { rerender } = render(
				<GroupChatInput {...createDefaultProps({ draftMessage: '', onDraftChange })} />
			);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'stale local draft');
			rerender(
				<GroupChatInput
					{...createDefaultProps({ draftMessage: 'new external draft', onDraftChange })}
				/>
			);
			vi.advanceTimersByTime(300);

			expect(textarea.value).toBe('new external draft');
			expect(onDraftChange).not.toHaveBeenCalled();
		});

		it('publishes fresh text before opening Prompt Composer', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const onOpenPromptComposer = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ onDraftChange, onOpenPromptComposer })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'fresh composer text');
			expect(onDraftChange).not.toHaveBeenCalled();
			fireEvent.click(screen.getByTitle('Open Prompt Composer'));

			expect(onDraftChange).toHaveBeenLastCalledWith('fresh composer text', 'test-group-chat');
			expect(onDraftChange.mock.invocationCallOrder.at(-1)).toBeLessThan(
				onOpenPromptComposer.mock.invocationCallOrder[0]
			);
		});

		it('publishes fresh text before delegating an external file drop', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const handleDrop = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ onDraftChange, handleDrop })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'fresh drop text');
			expect(onDraftChange).not.toHaveBeenCalled();
			fireEvent.drop(textarea, { dataTransfer: { files: [] } });

			expect(onDraftChange).toHaveBeenLastCalledWith('fresh drop text', 'test-group-chat');
			expect(onDraftChange.mock.invocationCallOrder.at(-1)).toBeLessThan(
				handleDrop.mock.invocationCallOrder[0]
			);
		});

		it('exposes a flush ref for global shortcuts and outer drop zones', () => {
			vi.useFakeTimers();
			const onDraftChange = vi.fn();
			const draftFlushRef = { current: null as (() => void) | null };
			render(<GroupChatInput {...createDefaultProps({ onDraftChange, draftFlushRef })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'global path text');
			expect(onDraftChange).not.toHaveBeenCalled();

			draftFlushRef.current?.();

			expect(onDraftChange).toHaveBeenCalledWith('global path text', 'test-group-chat');
		});
	});

	describe('@mention pills', () => {
		const overlayOf = (container: HTMLElement) =>
			container.querySelector('.maestro-input-text-overlay') as HTMLDivElement | null;

		it('draws a pill behind a known agent mention, as the AI composer does', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			const { container } = render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'ask @Maestro about it');

			const overlay = overlayOf(container);
			expect(overlay).not.toBeNull();
			const chip = Array.from(overlay!.querySelectorAll('span')).find(
				(span) => span.textContent === '@Maestro'
			);
			expect(chip).toBeDefined();
			expect(chip!.style.borderRadius).toBe('6px');
		});

		it('draws no pill for an unknown @word or a draft without mentions', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			const { container } = render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'ping @nobody here');
			expect(overlayOf(container)).toBeNull();

			typeInTextarea(textarea, 'plain text');
			expect(overlayOf(container)).toBeNull();
		});
	});

	describe('@mention autocomplete', () => {
		it('shows mention dropdown when typing @', () => {
			const sessions = [
				createMockSession('session-1', 'Maestro', 'claude-code'),
				createMockSession('session-2', 'RunMaestro.ai', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Should show dropdown with both sessions
			expect(screen.getByText('Maestro')).toBeInTheDocument();
			expect(screen.getByText('RunMaestro.ai')).toBeInTheDocument();
		});

		it('filters mention suggestions as user types', () => {
			const sessions = [
				createMockSession('session-1', 'Maestro', 'claude-code'),
				createMockSession('session-2', 'RunMaestro.ai', 'claude-code'),
				createMockSession('session-3', 'OtherAgent', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@Mae');

			// Should only show matching sessions (case-insensitive)
			expect(screen.getByText('Maestro')).toBeInTheDocument();
			expect(screen.queryByText('OtherAgent')).not.toBeInTheDocument();
		});

		it('inserts mention when clicking suggestion', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Click on the suggestion
			const suggestion = screen.getByText('Maestro');
			fireEvent.click(suggestion);

			// Should insert the mention
			expect(textarea.value).toBe('@Maestro ');
		});

		it('inserts mention when pressing Tab', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Press Tab to select
			fireEvent.keyDown(textarea, { key: 'Tab' });

			// Should insert the mention
			expect(textarea.value).toBe('@Maestro ');
		});

		it('inserts mention when pressing Enter (without modifier)', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Press Enter to select (without shift)
			fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });

			// Should insert the mention
			expect(textarea.value).toBe('@Maestro ');
		});

		it('navigates suggestions with arrow keys', () => {
			const sessions = [
				createMockSession('session-1', 'Agent1', 'claude-code'),
				createMockSession('session-2', 'Agent2', 'claude-code'),
				createMockSession('session-3', 'Agent3', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// First item should be selected by default
			// Press ArrowDown to select second item
			fireEvent.keyDown(textarea, { key: 'ArrowDown' });

			// Press Tab to insert
			fireEvent.keyDown(textarea, { key: 'Tab' });

			// Should insert the second agent
			expect(textarea.value).toBe('@Agent2 ');
		});

		it('closes dropdown when pressing Escape', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Dropdown should be visible
			expect(screen.getByText('Maestro')).toBeInTheDocument();

			// Press Escape
			fireEvent.keyDown(textarea, { key: 'Escape' });

			// Dropdown should be hidden
			expect(screen.queryByText('Maestro')).not.toBeInTheDocument();
		});

		it('keeps an Escape that closes the dropdown away from the window handler', () => {
			// The window-level Escape handler blurs the composer and focuses the
			// transcript. While the picker is open, Escape must only close it.
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			const windowEscape = vi.fn();
			window.addEventListener('keydown', windowEscape);

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');
			fireEvent.keyDown(textarea, { key: 'Escape' });

			expect(screen.queryByText('Maestro')).not.toBeInTheDocument();
			expect(windowEscape).not.toHaveBeenCalled();
			window.removeEventListener('keydown', windowEscape);
		});

		it('lets Escape reach the window handler when the dropdown is closed', () => {
			const windowEscape = vi.fn();
			window.addEventListener('keydown', windowEscape);

			render(<GroupChatInput {...createDefaultProps()} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			fireEvent.keyDown(textarea, { key: 'Escape' });

			expect(windowEscape).toHaveBeenCalledTimes(1);
			window.removeEventListener('keydown', windowEscape);
		});

		it.each(['isComposing', 'keyCode229'])(
			'keeps a composing Escape from reaching the window handler when the dropdown is closed (%s)',
			(shape) => {
				const windowEscape = vi.fn();
				window.addEventListener('keydown', windowEscape);

				render(<GroupChatInput {...createDefaultProps()} />);

				const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
				const eventInit =
					shape === 'isComposing'
						? { key: 'Escape', isComposing: true }
						: { key: 'Escape', keyCode: 229 };

				fireEvent.keyDown(textarea, eventInit);

				expect(windowEscape).not.toHaveBeenCalled();

				// Once composition ends, Escape still reaches the window handler
				fireEvent.keyDown(textarea, { key: 'Escape' });
				expect(windowEscape).toHaveBeenCalledTimes(1);

				window.removeEventListener('keydown', windowEscape);
			}
		);

		it('claims main-area focus when the composer is focused', () => {
			useUIStore.getState().setActiveFocus('sidebar');

			render(<GroupChatInput {...createDefaultProps()} />);

			fireEvent.focus(screen.getByPlaceholderText(/Type a message/i));

			expect(useUIStore.getState().activeFocus).toBe('main');
		});

		it('closes the popover on Escape even when the filter matches no agents', () => {
			// Regression test: AtMentionPopover stays mounted and renders a
			// "No agents available" row instead of disappearing when the filter
			// narrows to zero matches, so Escape must not be gated on
			// atMentionItems.length > 0 or it becomes stuck open with no
			// keyboard way to dismiss it.
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@zzz');

			expect(screen.getByText('No agents available')).toBeInTheDocument();

			fireEvent.keyDown(textarea, { key: 'Escape' });

			expect(screen.queryByText('No agents available')).not.toBeInTheDocument();
		});

		it('closes the empty popover on Enter instead of falling through to Enter-to-send', () => {
			// Regression test: gating Tab/Enter handling on atMentionItems.length
			// > 0 meant an empty-filtered popover let the keypress fall through
			// to the plain-Enter-sends handler, sending the message with the raw
			// "@zzz" text still in it instead of just closing the popover.
			const onSend = vi.fn();
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions, onSend, enterToSendAI: true })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@zzz');
			expect(screen.getByText('No agents available')).toBeInTheDocument();

			fireEvent.keyDown(textarea, { key: 'Enter' });

			expect(onSend).not.toHaveBeenCalled();
			expect(screen.queryByText('No agents available')).not.toBeInTheDocument();
		});

		it('does not crash when the agent list shrinks out from under a stale selection', () => {
			// Regression test: atMentionItems can shrink for reasons other than an
			// Arrow keypress (here, the session store changing while the popover
			// is open), so selectedAtMentionIndex isn't guaranteed to stay in
			// range. Accepting via Tab/Enter must look the item up rather than
			// index straight into the array - a stale index closes the popover
			// with nothing inserted (matching AI Chat's useInputKeyDown), rather
			// than crashing or silently accepting whatever item that index now
			// happens to point at.
			const sessions = [
				createMockSession('session-1', 'Agent1', 'claude-code'),
				createMockSession('session-2', 'Agent2', 'claude-code'),
				createMockSession('session-3', 'Agent3', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Select the last item (index 2 of 3).
			fireEvent.keyDown(textarea, { key: 'ArrowDown' });
			fireEvent.keyDown(textarea, { key: 'ArrowDown' });

			// The session list shrinks to one entry without any Arrow keypress to
			// re-clamp selectedAtMentionIndex first.
			act(() => {
				useSessionStore.setState({ sessions: [sessions[0]] });
			});

			expect(() => {
				fireEvent.keyDown(textarea, { key: 'Tab' });
			}).not.toThrow();
			// Nothing was inserted (index 2 no longer resolves to a real item) and
			// the popover closed rather than falling through to Enter-to-send.
			expect(textarea.value).toBe('@');
			expect(screen.queryByText('Agent1')).not.toBeInTheDocument();
		});

		it('closes dropdown when typing space after @mention trigger', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Dropdown should be visible
			expect(screen.getByText('Maestro')).toBeInTheDocument();

			// Type space to close
			typeInTextarea(textarea, '@ ');

			// Dropdown should be hidden
			expect(screen.queryByText('Maestro')).not.toBeInTheDocument();
		});

		it('excludes terminal sessions from mention suggestions', () => {
			const sessions = [
				createMockSession('session-1', 'Maestro', 'claude-code'),
				createMockSession('session-2', 'Terminal', 'terminal'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Should only show non-terminal sessions
			expect(screen.getByText('Maestro')).toBeInTheDocument();
			expect(screen.queryByText('Terminal')).not.toBeInTheDocument();
		});

		it('shows no dropdown when sessions array is empty', () => {
			render(<GroupChatInput {...createDefaultProps({ sessions: [] })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// No dropdown should appear (no agents to suggest)
			// Check that no suggestion buttons exist with @
			const suggestionButtons = screen.queryAllByRole('button');
			const mentionButtons = suggestionButtons.filter((btn) => btn.textContent?.startsWith('@'));
			expect(mentionButtons).toHaveLength(0);
		});

		it('handles sessions with special characters in names', () => {
			const sessions = [
				createMockSession('session-1', 'RunMaestro.ai', 'claude-code'),
				createMockSession('session-2', 'my-agent', 'claude-code'),
				createMockSession('session-3', 'agent_test', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// All should be shown
			expect(screen.getByText('RunMaestro.ai')).toBeInTheDocument();
			expect(screen.getByText('my-agent')).toBeInTheDocument();
			expect(screen.getByText('agent_test')).toBeInTheDocument();
		});

		it("shows the agent's display name", () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// The unified picker shows the provider's display name, not the raw id
			expect(screen.getByText('Claude Code')).toBeInTheDocument();
		});

		it('clamps arrow key navigation at the last item (does not wrap)', () => {
			const sessions = [
				createMockSession('session-1', 'Agent1', 'claude-code'),
				createMockSession('session-2', 'Agent2', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Go to last item
			fireEvent.keyDown(textarea, { key: 'ArrowDown' });

			// Go past last - clamps, stays on the last item (matches InputArea's
			// own @ picker, which this now shares code with)
			fireEvent.keyDown(textarea, { key: 'ArrowDown' });

			fireEvent.keyDown(textarea, { key: 'Tab' });
			expect(textarea.value).toBe('@Agent2 ');
		});

		it('clamps arrow key navigation at the first item (does not wrap)', () => {
			const sessions = [
				createMockSession('session-1', 'Agent1', 'claude-code'),
				createMockSession('session-2', 'Agent2', 'claude-code'),
			];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Go up from first - clamps, stays on the first item
			fireEvent.keyDown(textarea, { key: 'ArrowUp' });

			fireEvent.keyDown(textarea, { key: 'Tab' });
			expect(textarea.value).toBe('@Agent1 ');
		});
	});

	describe('mention dropdown visibility', () => {
		it('shows dropdown when @ is typed at start of input', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			expect(screen.getByText('Maestro')).toBeInTheDocument();
		});

		it('shows dropdown when @ is typed after text', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, 'Hello @');

			expect(screen.getByText('Maestro')).toBeInTheDocument();
		});

		it('hides dropdown when all text is deleted', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			expect(screen.getByText('Maestro')).toBeInTheDocument();

			// Clear the input
			typeInTextarea(textarea, '');

			expect(screen.queryByText('Maestro')).not.toBeInTheDocument();
		});

		it('hides dropdown when no sessions match filter', () => {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@xyz');

			// No matches, dropdown should not show
			expect(screen.queryByText('Maestro')).not.toBeInTheDocument();
		});
	});

	describe('case-insensitive filtering', () => {
		it('filters case-insensitively', () => {
			const sessions = [createMockSession('session-1', 'MyAgent', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;

			// Type lowercase
			typeInTextarea(textarea, '@myagent');

			// Should find the PascalCase session
			expect(screen.getByText('MyAgent')).toBeInTheDocument();
		});
	});

	describe('group @ mentions', () => {
		it('shows groups in mention dropdown', () => {
			const groups = [createMockGroup('group-1', 'PROJECTS', '📁')];
			const sessions = [
				{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
				{ ...createMockSession('session-2', 'Agent2', 'claude-code'), groupId: 'group-1' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Should show the group in the dropdown, with a count of the agents
			// accepting it will expand into.
			expect(screen.getByText('PROJECTS')).toBeInTheDocument();
			expect(screen.getByText('2 agents')).toBeInTheDocument();
		});

		it('shows groups before individual agents', () => {
			const groups = [createMockGroup('group-1', 'PROJECTS', '📁')];
			const sessions = [
				{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Get all buttons in the dropdown
			const buttons = screen.getAllByRole('button');
			const mentionButtons = buttons.filter(
				(btn) => btn.textContent?.includes('PROJECTS') || btn.textContent?.includes('Agent1')
			);

			// Group should appear first
			expect(mentionButtons.length).toBeGreaterThanOrEqual(2);
			expect(mentionButtons[0].textContent).toContain('PROJECTS');
		});

		it('expands group into all member mentions on click', () => {
			const groups = [createMockGroup('group-1', 'PROJECTS', '📁')];
			const sessions = [
				{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
				{ ...createMockSession('session-2', 'Agent2', 'claude-code'), groupId: 'group-1' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Click the group
			fireEvent.click(screen.getByText('PROJECTS'));

			// Should expand to all member @mentions
			expect(textarea.value).toBe('@Agent1 @Agent2 ');
		});

		it('expands group via Tab key', () => {
			const groups = [createMockGroup('group-1', 'PROJECTS', '📁')];
			const sessions = [
				{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
				{ ...createMockSession('session-2', 'Agent2', 'claude-code'), groupId: 'group-1' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Tab to select first item (group)
			fireEvent.keyDown(textarea, { key: 'Tab' });

			expect(textarea.value).toBe('@Agent1 @Agent2 ');
		});

		it('excludes empty groups (no non-terminal members)', () => {
			const groups = [createMockGroup('group-1', 'TERMINALS', '💻')];
			const sessions = [
				{ ...createMockSession('session-1', 'Term1', 'terminal'), groupId: 'group-1' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Group should not appear since it has no non-terminal members
			expect(screen.queryByText('TERMINALS')).not.toBeInTheDocument();
		});

		it('filters groups by name', () => {
			const groups = [
				createMockGroup('group-1', 'PROJECTS', '📁'),
				createMockGroup('group-2', 'TOOLS', '🔧'),
			];
			const sessions = [
				{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
				{ ...createMockSession('session-2', 'Agent2', 'claude-code'), groupId: 'group-2' },
			];

			render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@proj');

			// Only the matching group should show
			expect(screen.getByText('PROJECTS')).toBeInTheDocument();
			expect(screen.queryByText('TOOLS')).not.toBeInTheDocument();
		});

		it('works without groups prop', () => {
			const sessions = [createMockSession('session-1', 'Agent1', 'claude-code')];

			render(<GroupChatInput {...createDefaultProps({ sessions })} />);

			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');

			// Should still show individual agents
			expect(screen.getByText('Agent1')).toBeInTheDocument();
		});
	});

	// =========================================================================
	// STAGED IMAGES
	// =========================================================================
	//
	// GroupChatInput renders staged images through the same StagedImagesStrip/
	// StagedImageTile InputArea uses, rather than its own hand-rolled thumbnail
	// markup. These tests cover the wiring GroupChatInput itself owns (which
	// prop maps to which callback); the strip's own rendering and drag-to-reorder
	// mechanics are covered by StagedImagesStrip.test.tsx.
	describe('staged images', () => {
		it('renders a thumbnail per staged image and opens the lightbox on click', () => {
			const onOpenLightbox = vi.fn();
			const stagedImages = ['data:image/png;base64,a', 'data:image/png;base64,b'];

			render(
				<GroupChatInput
					{...createDefaultProps({ stagedImages, setStagedImages: vi.fn(), onOpenLightbox })}
				/>
			);

			expect(screen.getByRole('button', { name: 'Staged image 1' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Staged image 2' })).toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Staged image 1' }));

			expect(onOpenLightbox).toHaveBeenCalledWith(stagedImages[0], stagedImages, 'staged');
		});

		it('leaves the read-only and carousel chords to the window handler', () => {
			// The window handler reads the live bindings and acts on the room, so
			// the composer must neither consume these chords nor act on them itself.
			const onOpenLightbox = vi.fn();
			const setReadOnlyMode = vi.fn();
			const stagedImages = ['data:image/png;base64,a'];
			const windowKeys = vi.fn();
			window.addEventListener('keydown', windowKeys);

			render(
				<GroupChatInput
					{...createDefaultProps({
						stagedImages,
						setStagedImages: vi.fn(),
						onOpenLightbox,
						readOnlyMode: false,
						setReadOnlyMode,
					})}
				/>
			);

			const textarea = screen.getByPlaceholderText(/Type a message/i);
			fireEvent.keyDown(textarea, { key: 'r', metaKey: true });
			fireEvent.keyDown(textarea, { key: 'y', metaKey: true });

			expect(windowKeys).toHaveBeenCalledTimes(2);
			expect(setReadOnlyMode).not.toHaveBeenCalled();
			expect(onOpenLightbox).not.toHaveBeenCalled();
			window.removeEventListener('keydown', windowKeys);
		});

		it('removes a staged image by content when its remove button is clicked', () => {
			const setStagedImages = vi.fn();
			const stagedImages = ['data:image/png;base64,a', 'data:image/png;base64,b'];

			render(<GroupChatInput {...createDefaultProps({ stagedImages, setStagedImages })} />);

			fireEvent.click(screen.getByRole('button', { name: 'Remove image 1' }));

			expect(setStagedImages).toHaveBeenCalledOnce();
			const updater = setStagedImages.mock.calls[0][0] as (prev: string[]) => string[];
			expect(updater(stagedImages)).toEqual([stagedImages[1]]);
		});

		it('opens the shared image annotator for a staged image', () => {
			const stagedImages = ['data:image/png;base64,a'];
			render(
				<GroupChatInput {...createDefaultProps({ stagedImages, setStagedImages: vi.fn() })} />
			);

			fireEvent.click(screen.getByRole('button', { name: 'Annotate image' }));

			const annotatorState = useImageAnnotatorStore.getState();
			expect(annotatorState.isOpen).toBe(true);
			expect(annotatorState.imageDataUrl).toBe(stagedImages[0]);
		});
	});

	// =========================================================================
	// QUEUE STATE
	// =========================================================================
	//
	// The queue belongs to main. The composer's job is to render what main says,
	// which means surfacing the two states a mirror cannot infer for itself: a
	// paused queue sends nothing, and an item already in flight cannot be pulled
	// back. Both used to be invisible, so messages sat there with no explanation
	// and no control.
	describe('composer keys', () => {
		/** Records every keydown that reaches the window handlers. */
		function watchWindowKeys() {
			const seen: string[] = [];
			const listener = (e: KeyboardEvent) =>
				seen.push(`${e.metaKey ? 'Meta+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.key}`);
			window.addEventListener('keydown', listener);
			return { seen, stop: () => window.removeEventListener('keydown', listener) };
		}

		function openPicker(onSend = vi.fn(), extra = {}) {
			const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
			render(<GroupChatInput {...createDefaultProps({ sessions, onSend, ...extra })} />);
			const textarea = screen.getByPlaceholderText(/Type a message/i) as HTMLTextAreaElement;
			typeInTextarea(textarea, '@');
			return textarea;
		}

		describe('Enter to send on', () => {
			it('sends on Enter and Cmd/Ctrl+Enter, and keeps Cmd+Enter from the window', () => {
				const onSend = vi.fn();
				const windowKeys = watchWindowKeys();
				render(<GroupChatInput {...createDefaultProps({ onSend, enterToSendAI: true })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, 'one');
				fireEvent.keyDown(textarea, { key: 'Enter' });
				typeInTextarea(textarea, 'two');
				fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
				typeInTextarea(textarea, 'three');
				fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

				expect(onSend.mock.calls.map((call) => call[0])).toEqual(['one', 'two', 'three']);
				expect(windowKeys.seen).toEqual(['Enter']);
				windowKeys.stop();
			});

			it('leaves Shift+Enter as a newline', () => {
				const onSend = vi.fn();
				render(<GroupChatInput {...createDefaultProps({ onSend, enterToSendAI: true })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
				typeInTextarea(textarea, 'draft');

				fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

				expect(onSend).not.toHaveBeenCalled();
			});
		});

		describe('Cmd+Enter to send', () => {
			it('sends only on Cmd/Ctrl+Enter, which never reaches the window', () => {
				const onSend = vi.fn();
				const windowKeys = watchWindowKeys();
				render(<GroupChatInput {...createDefaultProps({ onSend, enterToSendAI: false })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
				typeInTextarea(textarea, 'draft');

				fireEvent.keyDown(textarea, { key: 'Enter' });
				expect(onSend).not.toHaveBeenCalled();

				fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
				typeInTextarea(textarea, 'again');
				fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });

				expect(onSend.mock.calls.map((call) => call[0])).toEqual(['draft', 'again']);
				expect(windowKeys.seen).toEqual(['Enter']);
				windowKeys.stop();
			});
		});

		describe('@ picker', () => {
			it('keeps Tab and Escape away from the window handlers', () => {
				const windowKeys = watchWindowKeys();
				const textarea = openPicker();

				fireEvent.keyDown(textarea, { key: 'Escape' });
				typeInTextarea(textarea, '');
				typeInTextarea(textarea, '@');
				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@Maestro ');
				expect(windowKeys.seen).toEqual([]);
				windowKeys.stop();
			});

			it('accepts on Shift+Enter, as the AI composer does', () => {
				const onSend = vi.fn();
				const textarea = openPicker(onSend);

				fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });

				expect(textarea.value).toBe('@Maestro ');
				expect(onSend).not.toHaveBeenCalled();
			});

			it('accepts on Cmd+Enter instead of sending, as the AI composer does', () => {
				const onSend = vi.fn();
				const textarea = openPicker(onSend, { enterToSendAI: false });

				fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });

				expect(textarea.value).toBe('@Maestro ');
				expect(onSend).not.toHaveBeenCalled();
			});

			it('keeps the caret in the composer when Escape closes it', () => {
				const textarea = openPicker();
				textarea.focus();

				fireEvent.keyDown(textarea, { key: 'Escape' });

				expect(document.activeElement).toBe(textarea);
			});
		});

		describe('Tab with @ picker closed', () => {
			it('completes a single matching agent reference and appends a space', () => {
				const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@Mae');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@Maestro ');
			});

			it('opens the picker when multiple agents match', () => {
				const sessions = [
					createMockSession('session-1', 'Maestro-1', 'claude-code'),
					createMockSession('session-2', 'Maestro-2', 'claude-code'),
				];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@Mae');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				expect(screen.queryByText('Maestro-1')).not.toBeInTheDocument();

				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(screen.getByText('Maestro-1')).toBeInTheDocument();
				expect(screen.getByText('Maestro-2')).toBeInTheDocument();
				expect(textarea.value).toBe('@Mae');
			});

			it('completes quoted partial mention on single match with caret at end', () => {
				const sessions = [createMockSession('session-1', 'Alice Bob', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@"Alice B');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@Alice-Bob ');
			});

			it('completes quoted partial mention on single match with caret mid-token', async () => {
				const sessions = [createMockSession('session-1', 'Alice Bob', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@"Alice B" and more');
				textarea.selectionStart = textarea.selectionEnd = 7;
				fireEvent.keyDown(textarea, { key: 'Escape' });

				fireEvent.keyDown(textarea, { key: 'Tab' });
				await act(async () => {
					await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
				});

				expect(textarea.value).toBe('@Alice-Bob and more');
				expect(textarea.selectionStart).toBe('@Alice-Bob '.length);
			});

			it('opens picker on multiple matches for quoted partial and accepts cleanly', () => {
				const sessions = [
					createMockSession('session-1', 'Alice Bob', 'claude-code'),
					createMockSession('session-2', 'Alice Brown', 'claude-code'),
				];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@"Alice B');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				expect(screen.queryByText('Alice Bob')).not.toBeInTheDocument();

				fireEvent.keyDown(textarea, { key: 'Tab' });
				expect(screen.getByText('Alice Bob')).toBeInTheDocument();
				expect(screen.getByText('Alice Brown')).toBeInTheDocument();

				fireEvent.keyDown(textarea, { key: 'Tab' });
				expect(textarea.value).toBe('@Alice-Bob ');
			});

			it('completes a dotted agent name with the caret mid-token', () => {
				const sessions = [createMockSession('session-1', 'RunMaestro.ai', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@RunMaestr.ai');
				textarea.selectionStart = textarea.selectionEnd = 10;
				fireEvent.keyDown(textarea, { key: 'Escape' });

				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@RunMaestro.ai ');
			});

			it('keeps the sentence full stop when completing a dotted agent name', () => {
				const sessions = [createMockSession('session-1', 'RunMaestro.ai', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@RunMaestro.ai.');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@RunMaestro.ai .');
			});

			it('never offers or completes a dormant Pianola agent', () => {
				useSettingsStore.setState({
					encoreFeatures: {
						...useSettingsStore.getState().encoreFeatures,
						pianola: false,
					},
				} as any);
				const sessions = [
					createMockSession('session-1', 'Pia', 'claude-code'),
					{
						...createMockSession('session-2', 'Pianola', 'claude-code'),
						isPianola: true,
					} as Session,
				];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@pia');

				expect(screen.getByText('Pia')).toBeInTheDocument();
				expect(screen.queryByText('Pianola')).not.toBeInTheDocument();

				fireEvent.keyDown(textarea, { key: 'Escape' });
				fireEvent.keyDown(textarea, { key: 'Tab' });

				expect(textarea.value).toBe('@Pia ');
			});

			it('does not complete group mentions on Tab with picker closed', () => {
				const groups = [createMockGroup('group-1', 'PROJECTS')];
				const sessions = [
					{ ...createMockSession('session-1', 'Agent1', 'claude-code'), groupId: 'group-1' },
				];
				render(<GroupChatInput {...createDefaultProps({ sessions, groups })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@PROJ');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
				textarea.dispatchEvent(event);

				expect(textarea.value).toBe('@PROJ');
				expect(event.defaultPrevented).toBe(false);
			});

			it('does not prevent default on plain Tab with no @ token', () => {
				render(<GroupChatInput {...createDefaultProps()} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, 'hello world');

				const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
				textarea.dispatchEvent(event);

				expect(event.defaultPrevented).toBe(false);
				expect(textarea.value).toBe('hello world');
			});

			it('yields Tab to an active IME composition', () => {
				const sessions = [createMockSession('session-1', 'Maestro', 'claude-code')];
				render(<GroupChatInput {...createDefaultProps({ sessions })} />);
				const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

				typeInTextarea(textarea, '@Mae');
				fireEvent.keyDown(textarea, { key: 'Escape' });

				const event = new KeyboardEvent('keydown', {
					key: 'Tab',
					bubbles: true,
					cancelable: true,
				});
				Object.defineProperty(event, 'isComposing', { value: true });
				textarea.dispatchEvent(event);

				expect(textarea.value).toBe('@Mae');
				expect(event.defaultPrevented).toBe(false);
			});
		});

		describe('Cmd+F', () => {
			beforeEach(() => {
				useUIStore.setState({ outputSearchByKey: {} });
			});

			it("opens the room's Find bar and keeps the key from the window", () => {
				const windowKeys = watchWindowKeys();
				render(<GroupChatInput {...createDefaultProps()} />);

				fireEvent.keyDown(screen.getByRole('textbox'), { key: 'f', metaKey: true });

				expect(
					useUIStore.getState().outputSearchByKey[groupChatOutputSearchKey('test-group-chat')]?.open
				).toBe(true);
				expect(windowKeys.seen).toEqual([]);
				windowKeys.stop();
			});

			it('leaves Cmd+Shift+F to the window', () => {
				const windowKeys = watchWindowKeys();
				render(<GroupChatInput {...createDefaultProps()} />);

				fireEvent.keyDown(screen.getByRole('textbox'), { key: 'f', metaKey: true, shiftKey: true });

				expect(windowKeys.seen).toEqual(['Meta+Shift+f']);
				windowKeys.stop();
			});
		});
	});

	describe('send column', () => {
		it('disables Send until there is text', () => {
			const onSend = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ onSend })} />);

			const send = screen.getByTitle('Send message');
			expect(send).toBeDisabled();

			typeInTextarea(screen.getByRole('textbox') as HTMLTextAreaElement, 'hello');
			expect(send).not.toBeDisabled();
			fireEvent.click(send);

			expect(onSend).toHaveBeenCalledWith('hello', undefined, false);
		});

		it('offers to queue while the room is busy, in the warning tint, with no Send menu', () => {
			const theme = createMockTheme();
			render(<GroupChatInput {...createDefaultProps({ theme, state: 'moderator-thinking' })} />);
			typeInTextarea(screen.getByRole('textbox') as HTMLTextAreaElement, 'next');

			const send = screen.getByTitle('Queue message');
			expect(send).toHaveStyle({ backgroundColor: theme.colors.warning });
			expect(send).not.toHaveAttribute('aria-haspopup');
		});

		it('does not open a send menu on right-click', () => {
			const onSend = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ onSend })} />);
			typeInTextarea(screen.getByRole('textbox') as HTMLTextAreaElement, 'hello');

			const send = screen.getByTitle('Send message');
			fireEvent.contextMenu(send);

			expect(send).not.toHaveAttribute('aria-haspopup');
			expect(onSend).not.toHaveBeenCalled();
		});
	});

	describe('attach image', () => {
		it('opens its own file input from the Attach Image button', () => {
			const { container } = render(<GroupChatInput {...createDefaultProps()} />);
			const input = container.querySelector('#group-chat-image-input') as HTMLInputElement;
			const click = vi.spyOn(input, 'click');

			fireEvent.click(screen.getByTitle('Attach Image'));

			expect(click).toHaveBeenCalled();
		});

		it('tells the user why a picked file was refused', () => {
			const showFlashNotification = vi.fn();
			const setStagedImages = vi.fn();
			const { container } = render(
				<GroupChatInput
					{...createDefaultProps({ showFlashNotification, stagedImages: [], setStagedImages })}
				/>
			);
			const input = container.querySelector('#group-chat-image-input') as HTMLInputElement;
			const huge = new File(['x'], 'huge.png', { type: 'image/png' });
			Object.defineProperty(huge, 'size', { value: 51 * 1024 * 1024 });

			fireEvent.change(input, {
				target: { files: [new File(['x'], 'doc.svg', { type: 'image/svg+xml' }), huge] },
			});

			expect(showFlashNotification).toHaveBeenCalledWith(
				'Unsupported image type (PNG, JPEG, GIF or WebP)'
			);
			expect(showFlashNotification).toHaveBeenCalledWith('Image too large (max 50MB)');
			expect(setStagedImages).not.toHaveBeenCalled();
		});

		it('accepts a 25 MB screenshot', async () => {
			const showFlashNotification = vi.fn();
			const setStagedImages = vi.fn();
			const { container } = render(
				<GroupChatInput
					{...createDefaultProps({ showFlashNotification, stagedImages: [], setStagedImages })}
				/>
			);
			const input = container.querySelector('#group-chat-image-input') as HTMLInputElement;
			const shot = new File(['x'], 'shot.png', { type: 'image/png' });
			Object.defineProperty(shot, 'size', { value: 25 * 1024 * 1024 });

			fireEvent.change(input, { target: { files: [shot] } });

			await waitFor(() => expect(setStagedImages).toHaveBeenCalled());
			expect(showFlashNotification).not.toHaveBeenCalled();
		});
	});

	describe('paste', () => {
		function paste(textarea: HTMLTextAreaElement, text: string, types = ['text/plain']) {
			// fireEvent returns false when a handler cancelled the native paste.
			return fireEvent.paste(textarea, {
				clipboardData: {
					items: types.map((type) => ({ type })),
					getData: () => text,
				},
			});
		}

		it('leaves a text paste to the native paste, whitespace and all', () => {
			const handlePaste = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ handlePaste })} />);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

			// Dictation tools append a trailing space on purpose; nothing trims it.
			const nativePasteRuns = paste(textarea, 'dictated words ');

			expect(nativePasteRuns).toBe(true);
			expect(textarea.value).toBe('');
			expect(handlePaste).not.toHaveBeenCalled();
		});

		it('hands an image paste to the shared handler untrimmed', () => {
			const handlePaste = vi.fn();
			render(<GroupChatInput {...createDefaultProps({ handlePaste })} />);

			paste(screen.getByRole('textbox') as HTMLTextAreaElement, '', ['image/png']);

			expect(handlePaste).toHaveBeenCalled();
		});
	});

	describe('moderator attach gate', () => {
		function paste(textarea: HTMLTextAreaElement, text: string, types = ['text/plain']) {
			fireEvent.paste(textarea, {
				clipboardData: {
					items: types.map((type) => ({ type })),
					getData: () => text,
				},
			});
		}

		it('shows the Attach Image button when the moderator supports image input', () => {
			render(<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'claude-code' })} />);
			expect(screen.getByTitle('Attach Image')).toBeInTheDocument();
		});

		it('shows the Attach Image button while capabilities are loading', () => {
			render(
				<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'uncached-loading-agent' })} />
			);
			expect(screen.getByTitle('Attach Image')).toBeInTheDocument();
		});

		it('shows the Attach Image button and allows send after the capability fetch fails', async () => {
			vi.mocked(window.maestro.agents.getCapabilities).mockRejectedValueOnce(
				new Error('IPC failed')
			);
			const onSend = vi.fn();
			render(
				<GroupChatInput
					{...createDefaultProps({
						moderatorAgentId: 'failing-agent',
						stagedImages: ['data:image/png;base64,sample'],
						onSend,
						enterToSendAI: true,
					})}
				/>
			);

			// Let the rejected fetch settle. Until it does the hook reports
			// `loading`, and the gate allows images for that reason, so asserting
			// here without waiting would pass even if the error branch hid Attach.
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(window.maestro.agents.getCapabilities).toHaveBeenCalledWith('failing-agent');

			expect(screen.queryByTestId('staged-images-warning')).not.toBeInTheDocument();
			expect(screen.getByTitle('Attach Image')).toBeInTheDocument();

			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			typeInTextarea(textarea, 'allowed despite error');
			fireEvent.keyDown(textarea, { key: 'Enter' });

			expect(onSend).toHaveBeenCalledWith(
				'allowed despite error',
				['data:image/png;base64,sample'],
				false
			);
		});

		it('omits the Attach Image button when the moderator does not support image input', () => {
			render(<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'terminal' })} />);
			expect(screen.queryByTitle('Attach Image')).not.toBeInTheDocument();
		});

		it('refuses image paste and flashes warning when moderator does not support image input', () => {
			const handlePaste = vi.fn();
			render(
				<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'terminal', handlePaste })} />
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

			paste(textarea, '', ['image/png']);

			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
			});
			expect(handlePaste).not.toHaveBeenCalled();
		});

		it('allows text paste when moderator does not support image input', () => {
			render(<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'terminal' })} />);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

			// fireEvent returns false when a handler cancelled the native paste.
			const nativePasteRuns = fireEvent.paste(textarea, {
				clipboardData: { items: [{ type: 'text/plain' }], getData: () => '  regular text\n' },
			});

			expect(notifyCenterFlash).not.toHaveBeenCalled();
			expect(nativePasteRuns).toBe(true);
		});

		it('delegates image drops to the shared handler, which does the refusal', () => {
			const handleDrop = vi.fn();
			render(
				<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'terminal', handleDrop })} />
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

			fireEvent.drop(textarea, {
				dataTransfer: {
					files: [new File(['dummy'], 'photo.png', { type: 'image/png' })],
				},
			});

			expect(handleDrop).toHaveBeenCalledTimes(1);
			// The refusal flash belongs to the shared handler, so the wrapper must
			// not flash first (that would double it).
			expect(notifyCenterFlash).not.toHaveBeenCalled();
		});

		it('delegates mixed drops so the shared handler can keep the non-image files', () => {
			const handleDrop = vi.fn();
			render(
				<GroupChatInput {...createDefaultProps({ moderatorAgentId: 'terminal', handleDrop })} />
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

			fireEvent.drop(textarea, {
				dataTransfer: {
					files: [
						new File(['img1'], 'photo.png', { type: 'image/png' }),
						new File(['doc'], 'notes.pdf', { type: 'application/pdf' }),
					],
				},
			});

			expect(handleDrop).toHaveBeenCalledTimes(1);
			expect(notifyCenterFlash).not.toHaveBeenCalled();
		});

		it('shows warning badge beside staged strip when images are staged but moderator cannot read images', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						moderatorAgentId: 'terminal',
						stagedImages: ['data:image/png;base64,sample'],
					})}
				/>
			);

			const warning = screen.getByTestId('staged-images-warning');
			expect(warning).toBeInTheDocument();
			expect(warning).toHaveTextContent("Moderator can't read images");
		});

		it('omits warning badge when images are staged and moderator can read images', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						moderatorAgentId: 'claude-code',
						stagedImages: ['data:image/png;base64,sample'],
					})}
				/>
			);

			expect(screen.queryByTestId('staged-images-warning')).not.toBeInTheDocument();
		});

		it('refuses submit via Enter, Cmd+Enter, and Send button when images are staged and moderator cannot read them', () => {
			const onSend = vi.fn();
			render(
				<GroupChatInput
					{...createDefaultProps({
						moderatorAgentId: 'terminal',
						stagedImages: ['data:image/png;base64,sample'],
						onSend,
						enterToSendAI: true,
					})}
				/>
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			typeInTextarea(textarea, 'message with image');

			// Enter
			fireEvent.keyDown(textarea, { key: 'Enter' });
			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
				detail: 'Remove the attached images to send',
			});
			expect(onSend).not.toHaveBeenCalled();
			expect(textarea.value).toBe('message with image');

			// Cmd+Enter
			vi.mocked(notifyCenterFlash).mockClear();
			fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
				detail: 'Remove the attached images to send',
			});
			expect(onSend).not.toHaveBeenCalled();

			// Send button click
			vi.mocked(notifyCenterFlash).mockClear();
			const sendBtn = screen.getByTitle('Send message');
			fireEvent.click(sendBtn);
			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
				detail: 'Remove the attached images to send',
			});
			expect(onSend).not.toHaveBeenCalled();
			expect(textarea.value).toBe('message with image');
		});

		it('allows submit once staged images are removed', () => {
			const onSend = vi.fn();
			render(
				<GroupChatInput
					{...createDefaultProps({
						moderatorAgentId: 'terminal',
						stagedImages: [],
						onSend,
						enterToSendAI: true,
					})}
				/>
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			typeInTextarea(textarea, 'text only');

			fireEvent.keyDown(textarea, { key: 'Enter' });

			expect(onSend).toHaveBeenCalledWith('text only', undefined, false);
		});

		it('switching moderator live from incapable to capable clears warning and sends with images', () => {
			const onSend = vi.fn();
			const chat = {
				id: 'test-group-chat',
				name: 'Test Room',
				moderatorAgentId: 'terminal',
				participants: [],
				createdAt: 1,
				lastActivityAt: 1,
			};
			useGroupChatStore.setState({ groupChats: [chat] });

			render(
				<GroupChatInput
					{...createDefaultProps({
						groupChatId: 'test-group-chat',
						moderatorAgentId: undefined,
						stagedImages: ['data:image/png;base64,sample'],
						onSend,
						enterToSendAI: true,
					})}
				/>
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			typeInTextarea(textarea, 'send later');

			// Staged warning badge is visible
			expect(screen.getByTestId('staged-images-warning')).toBeInTheDocument();

			// Submitting is blocked
			fireEvent.keyDown(textarea, { key: 'Enter' });
			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
				detail: 'Remove the attached images to send',
			});
			expect(onSend).not.toHaveBeenCalled();

			// Switch moderator live to claude-code
			act(() => {
				useGroupChatStore.setState({
					groupChats: [{ ...chat, moderatorAgentId: 'claude-code' }],
				});
			});

			// Warning badge disappears
			expect(screen.queryByTestId('staged-images-warning')).not.toBeInTheDocument();

			// Submitting now succeeds
			vi.mocked(notifyCenterFlash).mockClear();
			fireEvent.keyDown(textarea, { key: 'Enter' });
			expect(onSend).toHaveBeenCalledWith('send later', ['data:image/png;base64,sample'], false);
			expect(notifyCenterFlash).not.toHaveBeenCalled();
		});

		it('switching moderator live from capable to incapable blocks send even if rendered when capable', () => {
			const onSend = vi.fn();
			const chat = {
				id: 'test-group-chat',
				name: 'Test Room',
				moderatorAgentId: 'claude-code',
				participants: [],
				createdAt: 1,
				lastActivityAt: 1,
			};
			useGroupChatStore.setState({ groupChats: [chat] });

			render(
				<GroupChatInput
					{...createDefaultProps({
						groupChatId: 'test-group-chat',
						moderatorAgentId: undefined,
						stagedImages: ['data:image/png;base64,sample'],
						onSend,
						enterToSendAI: true,
					})}
				/>
			);
			const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
			typeInTextarea(textarea, 'send while changing');

			// Switch moderator live to terminal
			act(() => {
				useGroupChatStore.setState({
					groupChats: [{ ...chat, moderatorAgentId: 'terminal' }],
				});
			});

			// Submitting is refused
			fireEvent.keyDown(textarea, { key: 'Enter' });
			expect(notifyCenterFlash).toHaveBeenCalledWith({
				message: "This room's moderator can't read images",
				color: 'yellow',
				detail: 'Remove the attached images to send',
			});
			expect(onSend).not.toHaveBeenCalled();
			expect(textarea.value).toBe('send while changing');
		});
	});

	describe('queue state', () => {
		const queuedItem = (id: string, text: string) => ({ id, timestamp: 1, text });

		it('renders queued messages from the state main broadcasts', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						queueState: { items: [queuedItem('q-1', 'waiting message')], paused: false },
					})}
				/>
			);

			expect(screen.getByText('waiting message')).toBeInTheDocument();
		});

		it('says why a paused queue is not sending, and offers the way out', () => {
			const onResumeQueue = vi.fn();
			render(
				<GroupChatInput
					{...createDefaultProps({
						queueState: { items: [queuedItem('q-1', 'waiting')], paused: true },
						onResumeQueue,
					})}
				/>
			);

			expect(screen.getByText(/Queue paused/i)).toBeInTheDocument();
			fireEvent.click(screen.getByRole('button', { name: /Resume/i }));
			expect(onResumeQueue).toHaveBeenCalled();
		});

		// The reason is the useful half. "Queue paused" alone sends the user hunting.
		it('names the failure that paused the queue', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						queueState: {
							items: [
								{
									...queuedItem('q-1', 'waiting'),
									failed: true,
									failureReason: 'moderator binary missing',
								},
							],
							paused: true,
						},
						onResumeQueue: vi.fn(),
					})}
				/>
			);

			expect(screen.getByText(/moderator binary missing/i)).toBeInTheDocument();
		});

		// Without a resume handler there is nothing the button could do, so it is
		// not drawn - a dead control is worse than none.
		it('omits Resume when no handler was passed', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						queueState: { items: [queuedItem('q-1', 'waiting')], paused: true },
					})}
				/>
			);

			expect(screen.getByText(/Queue paused/i)).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: /Resume/i })).not.toBeInTheDocument();
		});

		it('marks the in-flight item as unremovable', () => {
			render(
				<GroupChatInput
					{...createDefaultProps({
						queueState: {
							items: [{ ...queuedItem('q-1', 'on its way'), sending: true }],
							paused: false,
						},
					})}
				/>
			);

			expect(screen.getByText(/Sending, cannot remove/i)).toBeInTheDocument();
		});

		it('shows no queue chrome at all when nothing is waiting', () => {
			render(
				<GroupChatInput {...createDefaultProps({ queueState: { items: [], paused: false } })} />
			);

			expect(screen.queryByText(/Queue paused/i)).not.toBeInTheDocument();
			expect(screen.queryByText(/Sending, cannot remove/i)).not.toBeInTheDocument();
		});

		// A client that has not heard from main yet has no queue, which is not the
		// same as an empty one - it must not draw a paused banner on a guess.
		it('renders nothing before the queue has loaded', () => {
			render(<GroupChatInput {...createDefaultProps({ queueState: undefined })} />);

			expect(screen.queryByText(/Queue paused/i)).not.toBeInTheDocument();
		});

		describe('steering a queued message', () => {
			const steerButton = () => screen.queryByRole('button', { name: /^Steer$/ });

			it('offers Steer while the round runs, and hands the item id over', () => {
				const onSteerQueuedItem = vi.fn();
				render(
					<GroupChatInput
						{...createDefaultProps({
							state: 'moderator-thinking',
							queueState: { items: [queuedItem('q-1', 'also check docs')], paused: false },
							onSteerQueuedItem,
						})}
					/>
				);

				fireEvent.click(steerButton()!);
				expect(onSteerQueuedItem).toHaveBeenCalledWith('q-1');
			});

			it('does not offer Steer in an idle room', () => {
				render(
					<GroupChatInput
						{...createDefaultProps({
							state: 'idle',
							queueState: { items: [queuedItem('q-1', 'waiting')], paused: false },
							onSteerQueuedItem: vi.fn(),
						})}
					/>
				);

				expect(steerButton()).not.toBeInTheDocument();
			});

			it('does not offer Steer without a handler', () => {
				render(
					<GroupChatInput
						{...createDefaultProps({
							state: 'agent-working',
							queueState: { items: [queuedItem('q-1', 'waiting')], paused: false },
						})}
					/>
				);

				expect(steerButton()).not.toBeInTheDocument();
			});

			it('does not offer Steer for a message with images or one already sending', () => {
				render(
					<GroupChatInput
						{...createDefaultProps({
							state: 'agent-working',
							queueState: {
								items: [
									{ ...queuedItem('q-1', 'with a picture'), images: ['data:image/png;base64,AA'] },
									{ ...queuedItem('q-2', 'on its way'), sending: true },
								],
								paused: false,
							},
							onSteerQueuedItem: vi.fn(),
						})}
					/>
				);

				expect(steerButton()).not.toBeInTheDocument();
			});

			it('does not offer Steer for a held (failed) message or a command', () => {
				render(
					<GroupChatInput
						{...createDefaultProps({
							state: 'agent-working',
							queueState: {
								items: [
									{
										...queuedItem('q-1', 'maybe sent'),
										failed: true,
										failureReason: 'unconfirmed',
									},
									queuedItem('q-2', '!commit'),
								],
								paused: true,
							},
							onSteerQueuedItem: vi.fn(),
						})}
					/>
				);

				expect(steerButton()).not.toBeInTheDocument();
			});
		});
	});

	describe('Steer Running Turn and Edit Last Queued Message', () => {
		const ROOM = 'test-group-chat';
		const queueSteer = vi.fn();
		const steerNew = vi.fn();
		let previousShortcuts: ReturnType<typeof useSettingsStore.getState>['shortcuts'];

		beforeEach(() => {
			queueSteer.mockReset().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] });
			steerNew.mockReset().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] });
			(window.maestro as unknown as { groupChat: object }).groupChat = {
				...(window.maestro as unknown as { groupChat?: object }).groupChat,
				queueSteer,
				steerNew,
			};
			previousShortcuts = useSettingsStore.getState().shortcuts;
			useSettingsStore.setState({
				shortcuts: {
					...previousShortcuts,
					steerSend: { id: 'steerSend', label: 'Steer Running Turn', keys: ['Alt', 'Enter'] },
				},
			});
			useGroupChatStore.setState({
				activeGroupChatId: ROOM,
				groupChatState: 'moderator-thinking',
				groupChatQueues: {
					[ROOM]: { items: [{ id: 'q-1', timestamp: 1, text: 'queued one' }], paused: false },
				},
			} as never);
		});

		afterEach(() => {
			useSettingsStore.setState({ shortcuts: previousShortcuts });
		});

		const renderRoom = (overrides: Parameters<typeof createDefaultProps>[0] = {}) => {
			const onSend = vi.fn();
			render(
				<LayerStackProvider>
					<GroupChatInput
						{...createDefaultProps({
							state: 'moderator-thinking',
							onSend,
							queueState: useGroupChatStore.getState().groupChatQueues[ROOM],
							...overrides,
						})}
					/>
				</LayerStackProvider>
			);
			return { onSend, textarea: screen.getByRole('textbox') as HTMLTextAreaElement };
		};

		it('steers the draft from the chord in the composer, instead of sending it', async () => {
			const { onSend, textarea } = renderRoom();
			typeInTextarea(textarea, 'use tabs');

			fireEvent.keyDown(textarea, { key: 'Enter', altKey: true });

			await waitFor(() => expect(steerNew).toHaveBeenCalledWith(ROOM, 'use tabs', false));
			expect(onSend).not.toHaveBeenCalled();
			expect(textarea.value).toBe('');
		});

		it('steers the newest queued message when asked from elsewhere in the room with no draft', async () => {
			renderRoom();

			act(() => {
				window.dispatchEvent(new CustomEvent(STEER_SEND_EVENT));
			});

			await waitFor(() => expect(queueSteer).toHaveBeenCalledWith(ROOM, 'q-1'));
		});

		it('ignores the request while another surface is on screen', () => {
			renderRoom();
			useGroupChatStore.setState({ activeGroupChatId: null } as never);

			act(() => {
				window.dispatchEvent(new CustomEvent(STEER_SEND_EVENT));
			});

			expect(queueSteer).not.toHaveBeenCalled();
			expect(steerNew).not.toHaveBeenCalled();
		});

		it('offers the pencil on a queued message and opens the edit modal without turn settings', () => {
			const onEditQueuedItem = vi.fn().mockResolvedValue({ saved: true });
			renderRoom({ onEditQueuedItem });

			fireEvent.click(screen.getByTitle('Edit message and images'));

			expect(useUIStore.getState().editingQueuedItemId).toBe('q-1');
			expect(screen.getByDisplayValue('queued one')).toBeInTheDocument();
		});
	});
});
