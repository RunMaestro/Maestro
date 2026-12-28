/**
 * Tests for ProviderInstallModal - where the install of a missing provider CLI runs. An agent on a
 * paired station has no SSH config, so it must never read as a local agent and install here.
 */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderInstallModal } from '../../../renderer/components/ProviderInstallModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import type { Session } from '../../../renderer/types';
import { agentModeFields, createMockSession, pairedStationFields } from '../../helpers/mockSession';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('../../../renderer/components/XTerminal', () => {
	const React = require('react');
	const XTerminal = React.forwardRef((_props: unknown, ref: React.Ref<unknown>) => {
		React.useImperativeHandle(ref, () => ({ focus: vi.fn(), write: vi.fn() }));
		return React.createElement('div', { 'data-testid': 'xterm-mock' });
	});
	return { XTerminal };
});

const spawnTerminalTab = vi.fn();
const onRetry = vi.fn();

async function show(fields: Partial<Session>) {
	render(
		<LayerStackProvider>
			<ProviderInstallModal
				theme={mockTheme}
				session={createMockSession({ id: 'sess-1', toolType: 'codex', ...fields })}
				onClose={vi.fn()}
				onRetry={onRetry}
			/>
		</LayerStackProvider>
	);
	await act(async () => {
		await Promise.resolve();
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	spawnTerminalTab.mockResolvedValue({ pid: 1, success: true });
	const { process } = window.maestro as unknown as { process: Record<string, unknown> };
	process.spawnTerminalTab = spawnTerminalTab;
	process.kill = vi.fn().mockResolvedValue(true);
	process.onExit = vi.fn(() => () => {});
	process.onData = vi.fn(() => () => {});
});

describe('ProviderInstallModal', () => {
	it('installs on the remote of an SSH agent', async () => {
		await show(agentModeFields('ssh'));
		expect(spawnTerminalTab.mock.calls[0][0].sessionSshRemoteConfig).toMatchObject({
			enabled: true,
			remoteId: 'r1',
		});
	});

	it('starts no install here for an agent on a paired station, and names the host', async () => {
		await show(pairedStationFields('paired:st1', 'studio-mac'));
		expect(spawnTerminalTab).not.toHaveBeenCalled();
		expect(screen.queryByTestId('xterm-mock')).toBeNull();
		const notice = screen.getByTestId('provider-install-host-command');
		expect(notice.textContent).toContain('studio-mac');
		expect(notice.textContent).toContain('codex');

		// Only the person knows when the install on the host is done.
		fireEvent.click(screen.getByTestId('provider-install-retry'));
		expect(onRetry).toHaveBeenCalledOnce();
	});
});
