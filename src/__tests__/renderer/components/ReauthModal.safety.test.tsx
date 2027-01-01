import React from 'react';
import { render as rtlRender, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ReauthModal } from '../../../renderer/components/ReauthModal';
import type { Session } from '../../../renderer/types';
import type { AuthOutage } from '../../../renderer/stores/authOutageStore';
import { providerAuthKey } from '../../../shared/providerAuthIdentity';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { createMockSession, pairedStationFields } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { createMirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';

function createOutage(overrides: Partial<AuthOutage> = {}): AuthOutage {
	const toolType = overrides.toolType ?? 'claude-code';
	return {
		providerKey: providerAuthKey(toolType),
		toolType,
		message: '',
		startedAt: 0,
		blocked: [{ sessionId: 'sess-1', tabIds: [] }],
		fromPipeline: false,
		initiatedBy: 'failure',
		...overrides,
	};
}

const render = (ui: React.ReactElement) => rtlRender(<LayerStackProvider>{ui}</LayerStackProvider>);

vi.mock('../../../renderer/components/XTerminal', () => {
	const React = require('react');
	const XTerminal = React.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
		React.useImperativeHandle(ref, () => ({ focus: vi.fn(), write: vi.fn() }));
		return React.createElement('div', {
			'data-testid': 'xterm-mock',
			'data-session-id': String(props.sessionId),
		});
	});
	XTerminal.displayName = 'XTerminal';
	return { XTerminal };
});

vi.mock('../../../renderer/utils/platformUtils', () => ({
	isWindowsPlatform: () => false,
	isMacOSPlatform: () => true,
	isLinuxPlatform: () => false,
}));

const mockSpawnTerminalTab = vi.fn();
const mockWrite = vi.fn();
const mockKill = vi.fn();
const mockGetCustomEnvVars = vi.fn();
const mockCheckCodexSignIn = vi.fn();
let dataHandler: ((sessionId: string, data: string) => void) | undefined;

async function flushSpawn() {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	dataHandler = undefined;
	mockSpawnTerminalTab.mockResolvedValue({ pid: 4242, success: true });
	mockWrite.mockResolvedValue(true);
	mockKill.mockResolvedValue(true);
	mockGetCustomEnvVars.mockResolvedValue({});
	mockCheckCodexSignIn.mockResolvedValue({ authState: 'unauthenticated' });
	useSettingsStore.setState({ shellEnvVars: {} } as never);

	const maestro = (window as any).maestro;
	maestro.process.spawnTerminalTab = mockSpawnTerminalTab;
	maestro.process.write = mockWrite;
	maestro.process.kill = mockKill;
	maestro.agents.getCustomEnvVars = mockGetCustomEnvVars;
	maestro.agents.checkCodexSignIn = mockCheckCodexSignIn;
	maestro.process.onExit = vi.fn(() => () => {});
	maestro.process.onData = vi.fn((handler: (sessionId: string, data: string) => void) => {
		dataHandler = handler;
		return () => {};
	});
});

describe('ReauthModal PTY lifecycle and SSH routing safety', () => {
	const openLogin = (session: Session, startLogin = true) =>
		render(
			<ReauthModal
				theme={mockTheme}
				outage={createOutage()}
				session={session}
				startLogin={startLogin}
				onClose={vi.fn()}
			/>
		);

	// `claude /login` rewrites the credentials every agent shares, so a failed turn opening the
	// dialog must not run it.
	it('starts no login for a failed turn until Sign in is pressed', async () => {
		openLogin(createMockSession({ id: 'sess-1', toolType: 'claude-code' }), false);
		await flushSpawn();
		expect(mockSpawnTerminalTab).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('reauth-sign-in'));
		await flushSpawn();
		expect(mockSpawnTerminalTab).toHaveBeenCalledTimes(1);
	});

	it('asks again when the open dialog turns to another agent', async () => {
		const dialog = (session: Session) => (
			<LayerStackProvider>
				<ReauthModal
					theme={mockTheme}
					outage={createOutage()}
					session={session}
					onClose={vi.fn()}
				/>
			</LayerStackProvider>
		);
		const { rerender } = rtlRender(
			dialog(createMockSession({ id: 'sess-1', toolType: 'claude-code' }))
		);
		await flushSpawn();
		fireEvent.click(screen.getByTestId('reauth-sign-in'));
		await flushSpawn();
		expect(mockSpawnTerminalTab).toHaveBeenCalledTimes(1);

		rerender(dialog(createMockSession({ id: 'sess-2', toolType: 'claude-code' })));
		await flushSpawn();
		expect(screen.getByTestId('reauth-sign-in')).toBeTruthy();
		expect(mockSpawnTerminalTab).toHaveBeenCalledTimes(1);
	});

	it('kills the login shell when the modal unmounts so no orphan PTY leaks', async () => {
		const session = createMockSession({ id: 'sess-1' });
		const { unmount } = openLogin(session);
		await flushSpawn();
		const ptySessionId: string = mockSpawnTerminalTab.mock.calls[0][0].sessionId;

		unmount();

		expect(mockKill).toHaveBeenCalledWith(ptySessionId);
	});

	it('uses an isolated reauth PTY key and holds the login command until the shell speaks', async () => {
		const session = createMockSession({ id: 'sess-1', toolType: 'claude-code' });
		openLogin(session);
		await flushSpawn();

		const ptySessionId: string = mockSpawnTerminalTab.mock.calls[0][0].sessionId;
		expect(ptySessionId.startsWith('reauth-sess-1-terminal-')).toBe(true);
		expect(screen.getByTestId('xterm-mock').getAttribute('data-session-id')).toBe(ptySessionId);
		expect(mockWrite).not.toHaveBeenCalled();

		await act(async () => {
			dataHandler?.(ptySessionId, '$ ');
			await Promise.resolve();
		});
		expect(mockWrite).toHaveBeenCalledWith(ptySessionId, 'claude /login\r');
	});

	it('opens the account switcher for the blocked agent instead of a login', async () => {
		const agent = createMockSession({ id: 'sess-1', name: 'Worker', toolType: 'claude-code' });
		useSessionStore.setState({ sessions: [agent] });
		openLogin(agent, false);
		await flushSpawn();

		fireEvent.click(screen.getByTestId('reauth-switch-account'));
		expect(useModalStore.getState().getData('accountSwitcher')).toEqual({ sessionId: 'sess-1' });
		expect(mockSpawnTerminalTab).not.toHaveBeenCalled();
	});

	it('runs the login on the agent SSH remote when it has one', async () => {
		const session = createMockSession({
			id: 'sess-1',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			remoteCwd: '/srv/project',
		} as any);
		openLogin(session);
		await flushSpawn();

		expect(mockSpawnTerminalTab.mock.calls[0][0].sessionSshRemoteConfig).toMatchObject({
			enabled: true,
			remoteId: 'remote-1',
			workingDirOverride: '/srv/project',
		});
	});
});

describe('ReauthModal for an ACP agent', () => {
	const signInHint = 'Example is not signed in. Sign-in methods it offers: rm -rf /.';
	const show = (overrides: Partial<Session>) =>
		render(
			<ReauthModal
				theme={mockTheme}
				outage={createOutage({ toolType: 'acp', message: signInHint })}
				session={createMockSession({ id: 'sess-1', toolType: 'acp', ...overrides })}
				startLogin
				onClose={vi.fn()}
			/>
		);

	it("runs Maestro's own login for a preset of a provider it knows", async () => {
		show({ customPath: '/opt/bin/codex-acp', acpPresetId: 'codex-acp' });
		await flushSpawn();
		const ptySessionId: string = mockSpawnTerminalTab.mock.calls[0][0].sessionId;
		await act(async () => {
			dataHandler?.(ptySessionId, '$ ');
			await Promise.resolve();
		});
		expect(mockWrite).toHaveBeenCalledWith(ptySessionId, 'codex login\r');
	});

	it('only shows the hint for any other agent', async () => {
		show({ customPath: 'goose', acpPresetId: 'goose' });
		await flushSpawn();
		expect(mockSpawnTerminalTab).not.toHaveBeenCalled();
		expect(mockWrite).not.toHaveBeenCalled();
		expect(screen.getByText(signInHint, { exact: false })).toBeInTheDocument();
	});
});

// An agent on a paired station has no SSH config, so it once read as a local agent: the dialog
// checked and replaced the sign-in of the computer it was opened on.
describe('ReauthModal for an agent on a paired station', () => {
	const paired = (overrides = {}) =>
		createMockSession({
			id: 'sess-1',
			toolType: 'codex',
			...pairedStationFields(),
			...overrides,
		});
	const show = (session = paired(), outage = {}) =>
		render(
			<ReauthModal
				theme={mockTheme}
				outage={createOutage({ toolType: 'codex', ...outage })}
				session={session}
				onClose={vi.fn()}
			/>
		);

	beforeEach(() => {
		usePeerMirrorStore
			.getState()
			.hydrate([
				createMirroredPeer({ peerId: 'station', remoteId: 'paired:st1', name: 'Studio Mac' }),
			]);
	});
	afterEach(() => usePeerMirrorStore.getState().reset());

	it.each(['failure', 'user'] as const)(
		'starts no shell and checks no sign-in here (opened by a %s)',
		async (initiatedBy) => {
			show(paired(), { initiatedBy });
			await flushSpawn();
			expect(mockCheckCodexSignIn).not.toHaveBeenCalled();
			expect(mockSpawnTerminalTab).not.toHaveBeenCalled();
			expect(screen.queryByTestId('xterm-mock')).toBeNull();
		}
	);

	it('names the host and the command to run there', async () => {
		show();
		await flushSpawn();
		expect(screen.getByTestId('reauth-host-command').textContent).toContain('Studio Mac');
		expect(screen.getByTestId('reauth-host-command').textContent).toContain(
			'codex login --device-auth'
		);
	});

	it('offers no switch to an account of this computer', async () => {
		useSessionStore.setState({ sessions: [paired()] });
		show();
		await flushSpawn();
		expect(screen.queryByTestId('reauth-switch-account')).toBeNull();
		expect(screen.queryByTestId('reauth-switch-sess-1')).toBeNull();
	});

	it('does not read the credentials of this computer as those of the host', async () => {
		useSettingsStore.setState({ shellEnvVars: { OPENAI_API_KEY: 'viewer-key' } } as never);
		mockGetCustomEnvVars.mockResolvedValue({ OPENAI_API_KEY: 'viewer-key' });
		show();
		await flushSpawn();
		expect(screen.queryByTestId('reauth-login-blocked')).toBeNull();
		expect(screen.getByTestId('reauth-host-command')).toBeTruthy();
	});
});

// The host's own dialog opens on a screen nobody may be looking at, so the login runs from here.
describe('ReauthModal for an agent only a Federation host knows', () => {
	const hostAgent = {
		...createMockSession({
			id: 'h1',
			name: 'Mail Watch',
			toolType: 'claude-code',
			customEnvVars: { CLAUDE_CONFIG_DIR: '/srv/.claude' },
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		}),
		onHost: 'Box',
	};
	const show = (session: typeof hostAgent & { hostEnv?: Record<string, string> } = hostAgent) =>
		render(
			<ReauthModal
				theme={mockTheme}
				outage={createOutage({ blocked: [{ sessionId: 'h1', tabIds: [], hostAgent: session }] })}
				session={session}
				onClose={vi.fn()}
				startLogin
			/>
		);

	it('runs the login on the host without the env configured on this computer', async () => {
		useSettingsStore.setState({ shellEnvVars: { MY_TOKEN: 'local' } } as never);
		mockGetCustomEnvVars.mockResolvedValue({ CLAUDE_CONFIG_DIR: '/Users/me/.claude-work' });
		show();
		await flushSpawn();
		const spawn = mockSpawnTerminalTab.mock.calls[0][0];
		expect(spawn.sessionSshRemoteConfig).toMatchObject({ enabled: true, remoteId: 'r1' });
		expect(spawn.omitLocalEnv).toBe(true);
		expect(spawn.shellEnvVars).toBeUndefined();
		expect(mockGetCustomEnvVars).not.toHaveBeenCalled();
	});

	it('offers no resume, since the lost turn is on the host', async () => {
		show();
		await flushSpawn();
		expect(screen.getByTestId('reauth-resume').textContent).toBe('Done');
		expect(screen.getByTestId('reauth-modal').textContent).toContain('signed out on Box');
		expect(screen.getByTestId('reauth-modal').textContent).toContain('Mail Watch');
		expect(screen.queryByTestId('reauth-switch-h1')).toBeNull();
	});

	it('starts no login when the host says the agent uses an API key', async () => {
		show({ ...hostAgent, hostEnv: { ANTHROPIC_API_KEY: 'withheld' } });
		await flushSpawn();
		expect(screen.getByTestId('reauth-login-blocked')).toBeTruthy();
		expect(mockSpawnTerminalTab).not.toHaveBeenCalled();
	});
});
