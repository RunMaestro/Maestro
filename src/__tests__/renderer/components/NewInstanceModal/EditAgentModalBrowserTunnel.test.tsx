/** The browser tunnel switch in Edit Agent. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { EditAgentModal } from '../../../../renderer/components/NewInstanceModal/EditAgentModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import type { Session } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const onSave = vi.fn();
const onClose = vi.fn();
/** Position of `remoteBrowserTunnel` in the save arguments. */
const TUNNEL_ARGUMENT = 29;
const LABEL = 'Load browser tabs through the remote machine';
const ssh: Partial<Session> = { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } };

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(window.maestro.agents.detect).mockResolvedValue([
		{
			id: 'claude-code',
			name: 'Claude Code',
			available: true,
			capabilities: {},
			configOptions: [],
		},
	] as never);
});

function open(overrides: Partial<Session>) {
	const session = createMockSession({ id: 'a1', name: 'Agent', ...overrides });
	render(
		<LayerStackProvider>
			<EditAgentModal
				isOpen
				onClose={onClose}
				onSave={onSave}
				theme={mockTheme}
				session={session}
				existingSessions={[session]}
			/>
		</LayerStackProvider>
	);
}

async function savedTunnel() {
	fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	return onSave.mock.calls[0][TUNNEL_ARGUMENT];
}

it('is on for a remote agent saved without it, and stores nothing until it is switched off', async () => {
	open(ssh);
	expect(await screen.findByLabelText(LABEL)).toBeChecked();
	expect(await savedTunnel()).toBeUndefined();
});

it('stores off, and opens on what is stored', async () => {
	open({ ...ssh, remoteBrowserTunnel: false });
	const box = await screen.findByLabelText(LABEL);
	expect(box).not.toBeChecked();
	expect(await savedTunnel()).toBe(false);
});

it('is not offered for an agent on this machine', async () => {
	open({});
	await screen.findByRole('button', { name: /save changes/i });
	expect(screen.queryByLabelText(LABEL)).toBeNull();
});
