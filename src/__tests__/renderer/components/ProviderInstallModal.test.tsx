/**
 * Tests for ProviderInstallModal - where the install of a missing provider CLI runs. An agent on a
 * paired station has no SSH config, so it must never read as a local agent and install here.
 */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderInstallModal } from '../../../renderer/components/ProviderInstallModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useAgentStore } from '../../../renderer/stores/agentStore';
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
const refreshAgentsApi = vi.fn();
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
	useAgentStore.setState({
		availableAgents: [],
		agentsDetected: false,
	});
	spawnTerminalTab.mockResolvedValue({ pid: 1, success: true });
	refreshAgentsApi.mockResolvedValue({ agents: [], debugInfo: null });
	const maestro = window.maestro as unknown as {
		process: Record<string, unknown>;
		agents: Record<string, unknown>;
	};
	maestro.process.spawnTerminalTab = spawnTerminalTab;
	maestro.process.kill = vi.fn().mockResolvedValue(true);
	maestro.process.onExit = vi.fn(() => () => {});
	maestro.process.onData = vi.fn(() => () => {});
	maestro.agents.refresh = refreshAgentsApi;
});

describe('ProviderInstallModal', () => {
	it('installs on the remote of an SSH agent and shows no local companion app notice', async () => {
		useAgentStore.setState({
			availableAgents: [
				{ id: 'codex', name: 'Codex', available: false, detectedApp: 'ChatGPT / Codex' } as never,
			],
			agentsDetected: true,
		});
		await show(agentModeFields('ssh'));
		expect(spawnTerminalTab.mock.calls[0][0].sessionSshRemoteConfig).toMatchObject({
			enabled: true,
			remoteId: 'r1',
		});
		expect(refreshAgentsApi).not.toHaveBeenCalled();
		expect(screen.queryByTestId('provider-install-detected-app')).toBeNull();
	});

	it('starts no install here for an agent on a paired station, names the host, and shows no local companion app notice', async () => {
		useAgentStore.setState({
			availableAgents: [
				{ id: 'codex', name: 'Codex', available: false, detectedApp: 'ChatGPT / Codex' } as never,
			],
			agentsDetected: true,
		});
		await show(pairedStationFields('paired:st1', 'studio-mac'));
		expect(spawnTerminalTab).not.toHaveBeenCalled();
		expect(refreshAgentsApi).not.toHaveBeenCalled();
		expect(screen.queryByTestId('xterm-mock')).toBeNull();
		expect(screen.queryByTestId('provider-install-detected-app')).toBeNull();
		const notice = screen.getByTestId('provider-install-host-command');
		expect(notice.textContent).toContain('studio-mac');
		expect(notice.textContent).toContain('codex');

		// Only the person knows when the install on the host is done.
		fireEvent.click(screen.getByTestId('provider-install-retry'));
		expect(onRetry).toHaveBeenCalledOnce();
	});

	it('refreshes detection and shows the companion app notice when the agent store is empty', async () => {
		refreshAgentsApi.mockResolvedValue({
			agents: [{ id: 'codex', name: 'Codex', available: false, detectedApp: 'ChatGPT / Codex' }],
			debugInfo: null,
		});

		await show({});

		expect(refreshAgentsApi).toHaveBeenCalledWith('codex');
		const notice = screen.getByTestId('provider-install-detected-app');
		expect(notice.textContent).toBe(
			'ChatGPT / Codex is installed on this machine. Maestro runs the Codex CLI, which is a separate install.'
		);
	});

	it('refreshes detection even when the agent store already has a stale cached list', async () => {
		useAgentStore.setState({
			availableAgents: [{ id: 'codex', name: 'Codex', available: true } as never],
			agentsDetected: true,
		});
		refreshAgentsApi.mockResolvedValue({
			agents: [{ id: 'codex', name: 'Codex', available: false, detectedApp: 'ChatGPT / Codex' }],
			debugInfo: null,
		});

		await show({});

		expect(refreshAgentsApi).toHaveBeenCalledWith('codex');
		expect(screen.getByTestId('provider-install-detected-app').textContent).toContain(
			'ChatGPT / Codex is installed on this machine.'
		);
	});
});
