/** Edit Agent in a browser, which never holds the agent's env vars (#2432). */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { EditAgentModal } from '../../../../renderer/components/NewInstanceModal/EditAgentModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { HOST_HELD_ENV_VALUE } from '../../../../shared/agentEnvVarEdit';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => true,
	isElectronDesktop: () => false,
}));

const getEnvVars = vi.fn();
const editEnvVars = vi.fn();
const onSave = vi.fn();
const onClose = vi.fn();
/** Position of `customEnvVars` in the save arguments. */
const ENV_ARGUMENT = 7;

beforeEach(() => {
	vi.clearAllMocks();
	getEnvVars.mockResolvedValue([
		{ key: 'CODEX_HOME', enabled: true, value: '/Users/me/.codex-a' },
		{ key: 'MY_API', enabled: true },
	]);
	editEnvVars.mockResolvedValue([]);
	Object.assign(window.maestro.sessions, { getEnvVars, editEnvVars });
	vi.mocked(window.maestro.agents.detect).mockResolvedValue([
		{ id: 'codex', name: 'Codex', available: true, capabilities: {}, configOptions: [] },
	] as never);
});

async function openDialog(customEnvVars?: Record<string, string>) {
	const session = createMockSession({ id: 'a1', name: 'Agent', toolType: 'codex', customEnvVars });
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
	const codexHome = await screen.findByDisplayValue('/Users/me/.codex-a');
	// The value the host held back shows as set, without its text.
	expect(screen.getByDisplayValue(HOST_HELD_ENV_VALUE)).toBeInTheDocument();
	return codexHome;
}

const save = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

it('shows the saved variables and sends only the edited one to the host', async () => {
	fireEvent.change(await openDialog(), { target: { value: '/Users/me/.codex-b' } });
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(editEnvVars).toHaveBeenCalledWith('a1', [
		{ key: 'CODEX_HOME', value: '/Users/me/.codex-b' },
	]);
	expect(onSave.mock.calls[0][ENV_ARGUMENT]).toBeUndefined();
});

it('leaves the host record alone when no variable changed', async () => {
	await openDialog();
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(editEnvVars).not.toHaveBeenCalled();
});

it('refreshes the copy of an agent this browser created, without the placeholder', async () => {
	const codexHome = await openDialog({ CODEX_HOME: '/Users/me/.codex-a' });
	fireEvent.change(codexHome, { target: { value: '/Users/me/.codex-b' } });
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(onSave.mock.calls[0][ENV_ARGUMENT]).toEqual({ CODEX_HOME: '/Users/me/.codex-b' });
});

it('stays open and says why when the host refuses the edit', async () => {
	editEnvVars.mockRejectedValue(new Error('disk full'));
	fireEvent.change(await openDialog(), { target: { value: '/Users/me/.codex-b' } });
	save();
	expect(await screen.findByText(/disk full/)).toBeInTheDocument();
	expect(onSave).not.toHaveBeenCalled();
	expect(onClose).not.toHaveBeenCalled();
});
