import React from 'react';
import { render as rtlRender, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ReauthModal } from '../../../renderer/components/ReauthModal';
import type { AuthOutage } from '../../../renderer/stores/authOutageStore';
import { providerAuthKey } from '../../../shared/providerAuthIdentity';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { createMockSession } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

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
	useSettingsStore.setState({ shellEnvVars: {} } as never);

	const maestro = (window as any).maestro;
	maestro.process.spawnTerminalTab = mockSpawnTerminalTab;
	maestro.process.write = mockWrite;
	maestro.process.kill = mockKill;
	maestro.agents.getCustomEnvVars = mockGetCustomEnvVars;
	maestro.process.onExit = vi.fn(() => () => {});
	maestro.process.onData = vi.fn((handler: (sessionId: string, data: string) => void) => {
		dataHandler = handler;
		return () => {};
	});
});

describe('ReauthModal PTY lifecycle and SSH routing safety', () => {
	it('kills the login shell when the modal unmounts so no orphan PTY leaks', async () => {
		const session = createMockSession({ id: 'sess-1' });
		const { unmount } = render(
			<ReauthModal theme={mockTheme} outage={createOutage()} session={session} onClose={vi.fn()} />
		);
		await flushSpawn();
		const ptySessionId: string = mockSpawnTerminalTab.mock.calls[0][0].sessionId;

		unmount();

		expect(mockKill).toHaveBeenCalledWith(ptySessionId);
	});

	it('uses an isolated reauth PTY key and holds the login command until the shell speaks', async () => {
		const session = createMockSession({ id: 'sess-1', toolType: 'claude-code' });
		render(
			<ReauthModal theme={mockTheme} outage={createOutage()} session={session} onClose={vi.fn()} />
		);
		await flushSpawn();

		const ptySessionId: string = mockSpawnTerminalTab.mock.calls[0][0].sessionId;
		// Keyed per agent AND provider account, so a second outage on another
		// provider opens its own login shell.
		expect(
			ptySessionId.startsWith(`reauth-sess-1-${providerAuthKey('claude-code')}-terminal-`)
		).toBe(true);
		expect(screen.getByTestId('xterm-mock').getAttribute('data-session-id')).toBe(ptySessionId);
		expect(mockWrite).not.toHaveBeenCalled();

		await act(async () => {
			dataHandler?.(ptySessionId, '$ ');
			await Promise.resolve();
		});
		expect(mockWrite).toHaveBeenCalledWith(ptySessionId, 'claude /login\r');
	});

	it('runs the login on the agent SSH remote when it has one', async () => {
		const session = createMockSession({
			id: 'sess-1',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			remoteCwd: '/srv/project',
		} as any);
		render(
			<ReauthModal theme={mockTheme} outage={createOutage()} session={session} onClose={vi.fn()} />
		);
		await flushSpawn();

		expect(mockSpawnTerminalTab.mock.calls[0][0].sessionSshRemoteConfig).toMatchObject({
			enabled: true,
			remoteId: 'remote-1',
			workingDirOverride: '/srv/project',
		});
	});
});
