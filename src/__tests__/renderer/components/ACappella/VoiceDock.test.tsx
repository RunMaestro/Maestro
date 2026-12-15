/**
 * VoiceDock - A Cappella's one always-there control at the foot of the Left Bar.
 *
 * The invariants worth a test file:
 *   - the dock never claims an open microphone that is not there, and a live one
 *     is never without it (expanded sidebar AND the collapsed rail);
 *   - one press starts the Operator, the same press on a live session ends it;
 *   - expanding shows the HUD without touching the session;
 *   - a session another window owns is that window's, never drawn here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

let mockWindow: { windowId: string | null; isMainWindow: boolean } | null = null;
vi.mock('../../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => mockWindow,
}));

const openVoiceMic = vi.fn(async () => undefined);
vi.mock('../../../../renderer/services/voiceListening', () => ({
	openVoiceMic: (...args: unknown[]) => openVoiceMic(...(args as [])),
}));

import { VoiceDock } from '../../../../renderer/components/ACappella/VoiceDock';
import { useVoiceSessionStore } from '../../../../renderer/stores/voiceSessionStore';
import { useVoiceUiStore } from '../../../../renderer/stores/voiceUiStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { VoiceSessionState } from '../../../../shared/acappella/session-state';
import { mockTheme } from '../../../helpers/mockTheme';

function seed(
	options: {
		enabled?: boolean;
		state?: VoiceSessionState;
		minimized?: boolean;
		scope?: { kind: 'conductor' } | { kind: 'agent'; sessionId: string };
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
				tabs: [],
			},
		],
	});
	useVoiceUiStore.setState({ minimized: options.minimized ?? true });
}

describe('VoiceDock', () => {
	beforeEach(() => {
		cleanup();
		vi.clearAllMocks();
		mockWindow = null;
		useVoiceSessionStore.getState().reset();
		seed();
	});

	it('names the live state and the bound scope', () => {
		render(<VoiceDock theme={mockTheme} />);
		const toggle = screen.getByTestId('voice-dock-toggle');
		expect(toggle.textContent).toContain('Conductor');
		expect(toggle.getAttribute('aria-pressed')).toBe('true');
		expect(toggle.getAttribute('aria-label')).toContain('Listening');
	});

	it('says the phrase to use while a Wake word session sleeps, not "Listening"', () => {
		useVoiceSessionStore.setState({ wakeWait: 'Hey Jarvis' });
		render(<VoiceDock theme={mockTheme} />);
		const toggle = screen.getByTestId('voice-dock-toggle');
		expect(toggle.textContent).toContain('Say "Hey Jarvis"');
		expect(toggle.getAttribute('aria-label')).not.toContain('Listening');
	});

	it('names the agent when the session is bound to one', () => {
		seed({ scope: { kind: 'agent', sessionId: 'agent-1' } });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-toggle').textContent).toContain('Backend');
	});

	it('stays as an off control, with no expand, when no session is running', () => {
		// The dangerous direction: a pressed control implying an open microphone.
		seed({ state: 'idle' });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.getByTestId('voice-dock-toggle').getAttribute('aria-pressed')).toBe('false');
		expect(screen.queryByTestId('voice-dock-expand')).toBeNull();
	});

	it('renders nothing when the Encore Feature is off', () => {
		seed({ enabled: false });
		render(<VoiceDock theme={mockTheme} />);
		expect(screen.queryByTestId('voice-dock')).toBeNull();
	});

	it('starts the Operator from idle, in the user listen mode', () => {
		seed({ state: 'idle' });
		render(<VoiceDock theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-toggle'));
		expect(openVoiceMic).toHaveBeenCalledWith({
			scope: { kind: 'conductor' },
			honorListenMode: true,
		});
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();
	});

	it('turns a live session off with the same press', () => {
		render(<VoiceDock theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-toggle'));
		expect(window.maestro.voice.stop).toHaveBeenCalledTimes(1);
		expect(openVoiceMic).not.toHaveBeenCalled();
	});

	it('expands the HUD without touching the session, and docks it again', () => {
		render(<VoiceDock theme={mockTheme} />);
		fireEvent.click(screen.getByTestId('voice-dock-expand'));
		expect(useVoiceUiStore.getState().minimized).toBe(false);
		expect(useVoiceSessionStore.getState().state).toBe('listening');
		expect(window.maestro.voice.stop).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('voice-dock-expand'));
		expect(useVoiceUiStore.getState().minimized).toBe(true);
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

	it('advertises the Conductor hotkey on the idle control', () => {
		seed({ state: 'idle' });
		render(
			<VoiceDock
				theme={mockTheme}
				shortcuts={{
					voiceConductor: {
						id: 'voiceConductor',
						label: 'Talk to Maestro',
						keys: ['Meta', 'Shift', 'm'],
					},
				}}
			/>
		);
		const label = screen.getByTestId('voice-dock-toggle').getAttribute('aria-label') ?? '';
		expect(label.startsWith('Talk to Maestro')).toBe(true);
		expect(label).not.toBe('Talk to Maestro');
	});

	describe('window scoping', () => {
		it('shows a session this window owns', () => {
			mockWindow = { windowId: 'w2', isMainWindow: false };
			useVoiceSessionStore.setState({ windowId: 'w2' });
			render(<VoiceDock theme={mockTheme} />);
			expect(screen.getByTestId('voice-dock')).toBeTruthy();
		});

		it('renders nothing for a session another window owns', () => {
			// Voice events reach every window, so without the gate this window's Left
			// Bar would claim, and could stop, a microphone that belongs to another.
			mockWindow = { windowId: 'w2', isMainWindow: false };
			useVoiceSessionStore.setState({ windowId: 'w1' });
			render(<VoiceDock theme={mockTheme} />);
			expect(screen.queryByTestId('voice-dock')).toBeNull();
		});
	});
});
