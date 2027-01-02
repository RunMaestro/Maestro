/** Edit Agent in a browser, which never holds the agent's env vars (#2432). */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { EditAgentModal } from '../../../../renderer/components/NewInstanceModal/EditAgentModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { HOST_HELD_ENV_VALUE } from '../../../../shared/agentEnvVarEdit';
import type { Session } from '../../../../renderer/types';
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
/** Position of `customEnvVarsDisabled` in the save arguments. */
const ENV_DISABLED_ARGUMENT = 19;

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

function renderDialog(customEnvVars?: Record<string, string>, overrides: Partial<Session> = {}) {
	const session = createMockSession({
		id: 'a1',
		name: 'Agent',
		toolType: 'codex',
		customEnvVars,
		...overrides,
	});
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
	fireEvent.click(screen.getByTestId('edit-agent-tab-provider'));
}

async function openDialog(customEnvVars?: Record<string, string>, overrides?: Partial<Session>) {
	renderDialog(customEnvVars, overrides);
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
	expect(editEnvVars).toHaveBeenCalledWith('a1', 'codex', [
		{ key: 'CODEX_HOME', value: '/Users/me/.codex-b' },
	]);
	// The host checks both against the provider it has, which another client may have switched.
	expect(getEnvVars).toHaveBeenCalledWith('a1', 'codex');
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

it('drops the copy of an agent this browser created when its last variable goes', async () => {
	getEnvVars.mockResolvedValue([{ key: 'MY_API', enabled: true }]);
	renderDialog({ MY_API: 'k' });
	await screen.findByDisplayValue(HOST_HELD_ENV_VALUE);
	fireEvent.click(screen.getByTitle('Remove variable'));
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(editEnvVars).toHaveBeenCalledWith('a1', 'codex', [{ key: 'MY_API', remove: true }]);
	// An empty record would replace the provider's variables instead of inheriting them.
	expect(onSave.mock.calls[0][ENV_ARGUMENT]).toBeUndefined();
});

it('holds an env edit until the saved list loads, and keeps it across a retry', async () => {
	getEnvVars.mockRejectedValueOnce(new Error('offline'));
	getEnvVars.mockResolvedValue([{ key: 'MY_API', enabled: false }]);
	renderDialog();
	await screen.findByText(/offline/);
	fireEvent.click(await screen.findByText('Add Variable'));
	const name = screen.getByTestId('env-var-key-input');
	fireEvent.change(name, { target: { value: 'MY_API' } });
	fireEvent.blur(name);
	const row = screen.getByTestId('env-var-key-input').closest('.flex.gap-2') as HTMLElement;
	const inputs = row.querySelectorAll('input');
	fireEvent.change(inputs[inputs.length - 1], { target: { value: '2' } });

	save();
	expect(await screen.findByText(/are not loaded/)).toBeInTheDocument();
	expect(editEnvVars).not.toHaveBeenCalled();
	expect(onSave).not.toHaveBeenCalled();

	fireEvent.click(screen.getByRole('button', { name: 'Load again' }));
	await waitFor(() => expect(screen.queryByText(/are not loaded/)).not.toBeInTheDocument());
	await screen.findByDisplayValue(HOST_HELD_ENV_VALUE);
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	// Switched off on the host, so the edit has to say that it is on.
	expect(editEnvVars).toHaveBeenCalledWith('a1', 'codex', [
		{ key: 'MY_API', value: '2', enabled: true },
	]);
});

it('saves the other fields when the env list cannot load', async () => {
	getEnvVars.mockRejectedValue(new Error('offline'));
	renderDialog();
	await screen.findByText(/offline/);
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(editEnvVars).not.toHaveBeenCalled();
});

async function pickClaude() {
	fireEvent.click(screen.getByRole('button', { name: 'Agent Harness' }));
	fireEvent.click(await screen.findByRole('option', { name: /claude code/i }));
}

it('hands a provider switch the variables the new provider parked, not the old ones', async () => {
	await openDialog(
		{ CODEX_HOME: '/Users/me/.codex-a' },
		{
			customEnvVarsDisabled: { OLD: '1' },
			providerOverrides: {
				'claude-code': {
					customEnvVars: { CLAUDE_CONFIG_DIR: '/Users/me/.claude-b' },
					customEnvVarsDisabled: { PARKED: '1' },
				},
			},
		}
	);
	await pickClaude();
	save();
	await waitFor(() => expect(onClose).toHaveBeenCalled());
	expect(editEnvVars).not.toHaveBeenCalled();
	expect(onSave.mock.calls[0][ENV_ARGUMENT]).toEqual({
		CLAUDE_CONFIG_DIR: '/Users/me/.claude-b',
	});
	expect(onSave.mock.calls[0][ENV_DISABLED_ARGUMENT]).toEqual({ PARKED: '1' });
});

it('refuses an env edit saved together with a provider switch', async () => {
	const codexHome = await openDialog({ CODEX_HOME: '/Users/me/.codex-a' });
	fireEvent.change(codexHome, { target: { value: '/Users/me/.codex-b' } });
	await pickClaude();
	// Saved from a tab that does not show the message.
	fireEvent.click(screen.getByTestId('edit-agent-tab-general'));
	save();
	expect(await screen.findByText(/provider change separately/)).toBeInTheDocument();
	expect(editEnvVars).not.toHaveBeenCalled();
	expect(onSave).not.toHaveBeenCalled();
});
