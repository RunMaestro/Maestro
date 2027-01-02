/**
 * VoiceDock and VoiceDockButton - A Cappella's controls at the foot of the Left Bar.
 *
 * The invariants worth a test file:
 *   - the dock never claims an open microphone that is not there, and a live one
 *     is never without it (expanded sidebar AND the collapsed rail);
 *   - one press of the footer microphone starts the Operator, the same press on
 *     a live session ends it;
 *   - an idle expanded Left Bar spends no room on voice;
 *   - the live panel expands the HUD without touching the session, its centre
 *     microphone shuts and reopens the floor without ending it, its settings
 *     corner opens voice's own settings, and its level halo moves only over an
 *     open microphone;
 *   - the microphone button follows the user's own switch, never the busy hold;
 *   - the footer microphone is still, with no hover card, while a larger voice
 *     surface is on screen;
 *   - after a switch, the agent named as thinking is the one that has the request;
 *   - a session another window owns is that window's, never drawn here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';

let mockWindow: { windowId: string | null; isMainWindow: boolean } | null = null;
vi.mock('../../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => mockWindow,
}));

const openVoiceMic = vi.fn(async () => undefined);
const closeVoiceMic = vi.fn(async () => undefined);
vi.mock('../../../../renderer/services/voiceListening', () => ({
	openVoiceMic: (...args: unknown[]) => openVoiceMic(...(args as [])),
	closeVoiceMic: (...args: unknown[]) => closeVoiceMic(...(args as [])),
}));

import { VoiceDock, VoiceDockButton } from '../../../../renderer/components/ACappella/VoiceDock';
import { useVoiceSessionStore } from '../../../../renderer/stores/voiceSessionStore';
import { useVoiceUiStore } from '../../../../renderer/stores/voiceUiStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import type { VoiceSessionState } from '../../../../shared/acappella/session-state';
import { mockTheme } from '../../../helpers/mockTheme';

function seed(
	options: {
		enabled?: boolean;
		state?: VoiceSessionState;
		minimized?: boolean;
		scope?: { kind: 'conductor' } | { kind: 'agent'; sessionId: string; tabId?: string };
	} = {}
): void {
	useSettingsStore.setState((prev) => ({
		encoreFeatures: { ...prev.encoreFeatures, aCappella: options.enabled ?? true },
	}));
	useVoiceSessionStore.setState({
		sessionId: options.state === 'idle' ? null : 'voice-1',
		state: options.state ?? 'listening',
		scope: options.scope ?? { kind: 'conductor' },
		roster: [
			{
				sessionId: 'agent-1',
				name: 'Backend',
				agentType: 'claude-code',
				cwd: '/repo',
				tabs: [{ id: 'tab-1', name: 'Login fix', lastActiveAt: null }],
			},
		],
	});
	useVoiceUiStore.setState({
		dockCollapsed: false,
		minimized: options.minimized ?? true,
		listenMode: 'hands-free',
	});
}

const HOTKEYS = {
	voiceConductor: { id: 'voiceConductor', label: 'Talk to Maestro', keys: ['Meta', 'Shift', 'm'] },
};

describe('VoiceDockButton (the footer microphone)', () => {
	beforeEach(() => {
		cleanup();
		vi.clearAllMocks();
		mockWindow = null;
		useVoiceSessionStore.getState().reset();
		seed();
	});

	it('is an unpressed control named A Cappella, with the hotkey, when voice is idle', () => {
		// The dangerous direction: a pressed control implying an open microphone.
		seed({ state: 'idle' });
		render(<VoiceDockButton theme={mockTheme} shortcuts={HOTKEYS} />);
		const button = screen.getByTestId('voice-dock-button');
		expect(button.getAttribute('aria-pressed')).toBe('false');
		const title = button.getAttribute('aria-label') ?? '';
		expect(title.startsWith('A Cappella')).toBe(true);
		expect(title).not.toBe('A Cappella: talk to Maestro');
	});

	it('starts the Operator from idle, in the user listen mode', () => {
		seed({ state: 'idle' });
		render(<VoiceDockButton theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-button'));
		expect(openVoiceMic).toHaveBeenCalledWith({
			scope: { kind: 'conductor' },
			honorListenMode: true,
		});
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();
	});

	it('is pressed and names the state while live, and the same press turns it off', () => {
		render(<VoiceDockButton theme={mockTheme} />);
		const button = screen.getByTestId('voice-dock-button');
		expect(button.getAttribute('aria-pressed')).toBe('true');
		expect(button.getAttribute('aria-label')).toContain('Listening');
		fireEvent.click(button);
		expect(window.maestro.voice.stop).toHaveBeenCalledTimes(1);
		expect(openVoiceMic).not.toHaveBeenCalled();
	});

	it.each([
		['Conductor', { kind: 'conductor' }, 'wake-word', 'Wake word'],
		['Agent (Backend)', { kind: 'agent', sessionId: 'agent-1' }, 'hands-free', 'Open mic'],
		[
			'Tab (Backend / Login fix)',
			{ kind: 'agent', sessionId: 'agent-1', tabId: 'tab-1' },
			'push-to-talk',
			'Push-to-talk',
		],
	] as const)(
		'says on hover, with the panel minimized, that it is in %s mode',
		(modeText, scope, listenMode, listenText) => {
			seed({ scope });
			useVoiceUiStore.setState({ dockCollapsed: true, listenMode });
			render(<VoiceDockButton theme={mockTheme} />);
			const button = screen.getByTestId('voice-dock-button');
			expect(screen.queryByTestId('voice-dock-tooltip')).toBeNull();

			fireEvent.mouseEnter(button.parentElement!);
			const facts = [...screen.getByTestId('voice-dock-tooltip').querySelectorAll('dd')];
			expect(facts.map((fact) => fact.textContent)).toEqual([modeText, listenText]);
			// A screen reader never sees the card, so the name carries the same facts.
			expect(button.getAttribute('aria-label')).toContain(modeText);
			expect(button.getAttribute('aria-label')).toContain(listenText);
		}
	);

	it.each([
		['the voice panel', { dockCollapsed: false, minimized: true }],
		['the HUD', { dockCollapsed: true, minimized: false }],
	])('is a still microphone with no hover card while %s is on screen', (_name, ui) => {
		seed({ state: 'dispatching' });
		useVoiceUiStore.setState(ui);
		render(<VoiceDockButton theme={mockTheme} />);
		const button = screen.getByTestId('voice-dock-button');

		expect(screen.getByTestId('voice-dock-still')).toBeTruthy();
		expect(button.querySelector('.animate-spin')).toBeNull();
		expect(screen.queryByTestId('voice-level-halo')).toBeNull();
		fireEvent.mouseEnter(button.parentElement!);
		expect(screen.queryByTestId('voice-dock-tooltip')).toBeNull();
		// Only the picture is quiet: a screen reader still gets the state.
		expect(button.getAttribute('aria-label')).toContain('Thinking');
	});

	it('spins while an agent works once nothing larger shows it, on the same button', () => {
		seed({ state: 'dispatching' });
		render(<VoiceDockButton theme={mockTheme} />);
		const button = screen.getByTestId('voice-dock-button');
		act(() => useVoiceUiStore.setState({ dockCollapsed: true }));

		expect(button.querySelector('.animate-spin')).not.toBeNull();
		// Not remounted: a keyboard user keeps focus when the panel comes and goes.
		expect(screen.getByTestId('voice-dock-button')).toBe(button);
	});

	it('draws a bare outline glyph like the rest of the footer, with the level rings while live', () => {
		useVoiceUiStore.setState({ dockCollapsed: true });
		render(<VoiceDockButton theme={mockTheme} />);
		const button = screen.getByTestId('voice-dock-button');
		// No ringed or filled indicator: the footer's icons are all plain outlines.
		expect(button.querySelector('[data-testid^="voice-indicator"]')).toBeNull();
		expect(button.style.boxShadow).toBe('');
		const halo = screen.getByTestId('voice-level-halo');
		expect(halo.getAttribute('data-live')).toBe('true');
		expect(halo.querySelector('svg')).not.toBeNull();
	});

	it('rings the glyph with the send countdown only while a sentence waits to be sent', () => {
		useVoiceUiStore.setState({ dockCollapsed: true });
		render(<VoiceDockButton theme={mockTheme} />);
		const button = screen.getByTestId('voice-dock-button');
		expect(button.querySelector('[data-testid="countdown-ring"]')).toBeNull();

		act(() => {
			useVoiceSessionStore.setState({
				heldUtterance: { settlesAt: Date.now() + 3_000, sendPhrases: [] },
			});
		});
		expect(button.querySelector('[data-testid="countdown-ring"]')).not.toBeNull();

		act(() => {
			useVoiceSessionStore.setState({ heldUtterance: null });
		});
		expect(button.querySelector('[data-testid="countdown-ring"]')).toBeNull();
	});

	it('renders nothing when the Encore Feature is off', () => {
		seed({ enabled: false, state: 'idle' });
		render(<VoiceDockButton theme={mockTheme} />);
		expect(screen.queryByTestId('voice-dock-button')).toBeNull();
	});

	it('renders nothing for a session another window owns', () => {
		// Voice events reach every window, so without the gate this window's Left
		// Bar would claim, and could stop, a microphone that belongs to another.
		mockWindow = { windowId: 'w2', isMainWindow: false };
		useVoiceSessionStore.setState({ windowId: 'w1' });
		render(<VoiceDockButton theme={mockTheme} />);
		expect(screen.queryByTestId('voice-dock-button')).toBeNull();
	});
});

describe('VoiceDock (the live panel and the rail)', () => {
	beforeEach(() => {
		cleanup();
		vi.clearAllMocks();
		mockWindow = null;
		useVoiceSessionStore.getState().reset();
		seed();
	});

	it('names the live state and the bound scope', () => {
		render(<VoiceDock theme={mockTheme} />);
		const status = screen.getByTestId('voice-dock-status');
		expect(status.textContent).toContain('Conductor');
		expect(status.textContent).toContain('Listening');
	});

	it('says the phrase to use while a Wake word session sleeps, not "Listening"', () => {
		useVoiceSessionStore.setState({ wakeWait: 'Hey Jarvis' });
		render(<VoiceDock theme={mockTheme} />);
		const status = screen.getByTestId('voice-dock-status');
		expect(status.textContent).toContain('Say "Hey Jarvis"');
		expect(status.textContent).not.toContain('Listening');
	});

	it('says "Live" only where live mode answers', () => {
		render(<VoiceDock theme={mockTheme} />);
		const status = screen.getByTestId('voice-dock-status');
		expect(status.textContent).not.toContain('Live');
		act(() => useVoiceSessionStore.setState({ liveMode: true }));
		expect(status.textContent).toContain('Listening · Live');
	});

	it('names the agent when the session is bound to one', () => {
		seed({ scope: { kind: 'agent', sessionId: 'agent-1' } });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-status').textContent).toContain('Backend');
	});

	it('carries the Tab / Agent / Conductor switch, on the live mode', () => {
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-mode')).toBeTruthy();
		expect(screen.getByTestId('voice-dock-mode-conductor').getAttribute('aria-checked')).toBe(
			'true'
		);
	});

	it('shuts the microphone from the centre button and keeps the session', () => {
		render(<VoiceDock theme={mockTheme} />);
		const mic = screen.getByTestId('voice-dock-mic');
		expect(mic.getAttribute('aria-pressed')).toBe('true');
		fireEvent.click(mic);
		expect(closeVoiceMic).toHaveBeenCalledWith({ send: false });
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();
	});

	it('reopens a shut microphone from the centre button', () => {
		useVoiceSessionStore.setState({ listenPaused: true, micMuted: true });
		render(<VoiceDock theme={mockTheme} />);
		const mic = screen.getByTestId('voice-dock-mic');
		expect(mic.getAttribute('aria-pressed')).toBe('false');
		fireEvent.click(mic);
		expect(openVoiceMic).toHaveBeenCalledWith({ hold: false });
	});

	it('mutes, never unmutes, on a click while only the busy hold has the gate shut', () => {
		// The bug: the gate was shut for the agent, so the click read as "open" and
		// the microphone came back on by itself at the next idle agent.
		seed({ state: 'dispatching' });
		useVoiceSessionStore.setState({ listenPaused: true, micMuted: false });
		render(<VoiceDock theme={mockTheme} />);
		const mic = screen.getByTestId('voice-dock-mic');
		expect(mic.getAttribute('aria-pressed')).toBe('true');
		expect(screen.queryByTestId('voice-dock-muted')).toBeNull();

		fireEvent.click(mic);
		expect(closeVoiceMic).toHaveBeenCalledWith({ send: false });
		expect(openVoiceMic).not.toHaveBeenCalled();
	});

	it('keeps a mute in sight while the agent works, but not an unheld push-to-talk', () => {
		seed({ state: 'dispatching' });
		useVoiceSessionStore.setState({ listenPaused: true, micMuted: true });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-muted')).toBeTruthy();

		act(() => useVoiceUiStore.setState({ listenMode: 'push-to-talk' }));
		expect(screen.queryByTestId('voice-dock-muted')).toBeNull();
	});

	it('names the agent that is thinking, and where the next sentence goes, after a switch', () => {
		seed({ state: 'dispatching', scope: { kind: 'agent', sessionId: 'agent-1' } });
		useVoiceSessionStore.setState({
			working: { agentSessionId: 'agent-2', agentName: 'Pedsidian' },
		});
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-status').textContent).toBe('Thinking · Pedsidian');
		expect(screen.getByTestId('voice-dock-next').textContent).toBe('Next: Backend');

		act(() => useVoiceSessionStore.setState({ scope: { kind: 'agent', sessionId: 'agent-2' } }));
		expect(screen.queryByTestId('voice-dock-next')).toBeNull();
	});

	it('moves the level halo only while the microphone is open', () => {
		useVoiceSessionStore.setState({ audioLevel: 0.25 });
		const { unmount } = render(<VoiceDock theme={mockTheme} />);
		const halo = screen.getByTestId('voice-level-halo');
		expect(halo.getAttribute('data-live')).toBe('true');
		expect(Number(halo.getAttribute('data-level'))).toBeGreaterThan(0.5);
		unmount();

		// Shut: the level may still hold its last value, and must not be drawn.
		useVoiceSessionStore.setState({ listenPaused: true, micMuted: true, audioLevel: 0.25 });
		render(<VoiceDock theme={mockTheme} />);
		const shut = screen.getByTestId('voice-level-halo');
		expect(shut.getAttribute('data-live')).toBe('false');
		expect(shut.getAttribute('data-level')).toBe('0.00');
	});

	it('opens voice settings from the settings corner', () => {
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');
		render(<VoiceDock theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-settings'));
		expect(openModal).toHaveBeenCalledWith('settings', {
			tab: 'encore',
			settingId: 'encore-a-cappella',
		});
		openModal.mockRestore();
	});

	it('spends no room on voice in the expanded Left Bar while no session runs', () => {
		seed({ state: 'idle' });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.queryByTestId('voice-dock')).toBeNull();
	});

	it('renders nothing when the Encore Feature is off', () => {
		seed({ enabled: false });
		render(<VoiceDock theme={mockTheme} collapsed />);
		expect(screen.queryByTestId('voice-dock')).toBeNull();
	});

	it('expands the HUD without touching the session, and docks it again', () => {
		render(<VoiceDock theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-expand'));
		expect(useVoiceUiStore.getState().minimized).toBe(false);
		expect(useVoiceSessionStore.getState().state).toBe('listening');
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();

		expect(screen.queryByTestId('voice-dock')).toBeNull();
		// Closing or minimizing the floating control returns the dock.
		act(() => useVoiceUiStore.getState().setMinimized(true));
		expect(screen.getByTestId('voice-dock')).toBeTruthy();
	});

	it('minimizes to the active footer icon and restores without ending voice', () => {
		render(
			<>
				<VoiceDock theme={mockTheme} />
				<VoiceDockButton theme={mockTheme} />
			</>
		);
		fireEvent.click(screen.getByTestId('voice-dock-minimize'));
		expect(screen.queryByTestId('voice-dock')).toBeNull();
		expect(screen.getByTestId('voice-dock-button').getAttribute('aria-pressed')).toBe('true');
		fireEvent.click(screen.getByTestId('voice-dock-button'));
		expect(screen.getByTestId('voice-dock')).toBeTruthy();
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();
	});

	it('keeps the live glyph on the collapsed rail, without the label', () => {
		// The collapsed rail has no room for a name, and losing the glyph there
		// would make the narrow sidebar the one place a live microphone is silent.
		render(<VoiceDock theme={mockTheme} collapsed />);
		const toggle = screen.getByTestId('voice-dock-toggle');
		expect(toggle.textContent).not.toContain('Conductor');
		expect(toggle.querySelector('svg')).toBeTruthy();
		expect(screen.getByTestId('voice-dock-expand')).toBeTruthy();
	});

	it('turns voice on and off from the collapsed rail', () => {
		seed({ state: 'idle' });
		const { rerender } = render(<VoiceDock theme={mockTheme} collapsed />);
		fireEvent.click(screen.getByTestId('voice-dock-toggle'));
		expect(openVoiceMic).toHaveBeenCalledTimes(1);

		seed();
		rerender(<VoiceDock theme={mockTheme} collapsed />);
		fireEvent.click(screen.getByTestId('voice-dock-toggle'));
		expect(window.maestro.voice.stop).toHaveBeenCalledTimes(1);
	});

	describe('window scoping', () => {
		it('shows a session this window owns', () => {
			mockWindow = { windowId: 'w2', isMainWindow: false };
			useVoiceSessionStore.setState({ windowId: 'w2' });
			render(<VoiceDock theme={mockTheme} />);
			expect(screen.getByTestId('voice-dock')).toBeTruthy();
		});

		it('renders nothing for a session another window owns', () => {
			mockWindow = { windowId: 'w2', isMainWindow: false };
			useVoiceSessionStore.setState({ windowId: 'w1' });
			render(<VoiceDock theme={mockTheme} collapsed />);
			expect(screen.queryByTestId('voice-dock')).toBeNull();
		});
	});
});
