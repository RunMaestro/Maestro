/** Setting up an ACP agent in New Agent and Edit Agent, up to what each dialog hands over. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EditAgentModal } from '../../../../renderer/components/NewInstanceModal/EditAgentModal';
import { NewInstanceModal } from '../../../../renderer/components/NewInstanceModal/NewInstanceModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

const onSubmit = vi.fn();
const onClose = vi.fn();
/** Positions of the command and of `acpPresetId` in each dialog's arguments. */
const CREATE = { path: 5, args: 6, preset: 25 };
const SAVE = { path: 5, args: 6, preset: 29 };

const submitted = (positions: typeof CREATE) => {
	const call = onSubmit.mock.calls[0];
	return [call[positions.path], call[positions.args], call[positions.preset]];
};

/** `available` is false for ACP on every machine: there is no one program to detect. */
const ACP = { id: 'acp', name: 'ACP Agent', available: false, capabilities: {}, configOptions: [] };
const CODEX = { id: 'codex', name: 'Codex', available: true, capabilities: {}, configOptions: [] };

const choosePreset = async (name: RegExp) => {
	fireEvent.click(await screen.findByTestId('acp-preset'));
	fireEvent.click(within(screen.getByTestId('acp-preset-menu')).getByRole('option', { name }));
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(window.maestro.agents.detect).mockResolvedValue([ACP, CODEX] as never);
	vi.mocked(window.maestro.agents.checkCommand).mockResolvedValue(true);
	useSettingsStore.setState((state) => ({
		encoreFeatures: { ...state.encoreFeatures, acpAgents: true },
	}));
});

describe('New Agent', () => {
	const open = async () => {
		render(
			<LayerStackProvider>
				<NewInstanceModal
					isOpen
					onClose={onClose}
					onCreate={onSubmit}
					theme={mockTheme}
					existingSessions={[]}
				/>
			</LayerStackProvider>
		);
		fireEvent.click(await screen.findByRole('option', { name: /ACP Agent/ }));
		fireEvent.change(screen.getByLabelText('Agent Name'), { target: { value: 'Mine' } });
		fireEvent.change(screen.getByLabelText('Working Directory'), { target: { value: '/project' } });
	};
	const create = () => screen.getByRole('button', { name: 'Create Agent' });

	it('needs a command, and creates the agent with the one the preset filled in', async () => {
		await open();
		expect(screen.getByText('Needs Command')).toBeInTheDocument();
		expect(screen.queryByText('Not Found')).not.toBeInTheDocument();
		expect(create()).toBeDisabled();

		await choosePreset(/^Gemini CLI/);
		await waitFor(() => expect(create()).toBeEnabled());
		expect(screen.queryByText('Needs Command')).not.toBeInTheDocument();
		fireEvent.click(create());
		expect(onSubmit.mock.calls[0][0]).toBe('acp');
		expect(submitted(CREATE)).toEqual(['gemini', '--acp', 'gemini-cli']);
	});

	it('creates an agent from a custom command, with no preset', async () => {
		await open();
		fireEvent.change(await screen.findByLabelText('Executable'), { target: { value: '/opt/a' } });
		await waitFor(() => expect(create()).toBeEnabled());
		fireEvent.click(create());
		expect(submitted(CREATE)).toEqual(['/opt/a', undefined, undefined]);
	});
});

describe('Edit Agent', () => {
	const open = () => {
		const session = createMockSession({
			id: 'a1',
			name: 'Agent',
			toolType: 'acp',
			customPath: '/opt/goose',
			customArgs: 'acp --debug',
			acpPresetId: 'goose',
		});
		render(
			<LayerStackProvider>
				<EditAgentModal
					isOpen
					onClose={onClose}
					onSave={onSubmit}
					theme={mockTheme}
					session={session}
					existingSessions={[session]}
				/>
			</LayerStackProvider>
		);
	};
	const save = async () => {
		fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
	};

	it('opens on the stored preset and command, and saves them unchanged', async () => {
		open();
		expect(await screen.findByDisplayValue('/opt/goose')).toBeInTheDocument();
		expect(screen.getByTestId('acp-preset')).toHaveTextContent('Goose');
		expect(screen.queryByTestId('harness-control-mode-option')).not.toBeInTheDocument();
		await save();
		expect(submitted(SAVE)).toEqual(['/opt/goose', 'acp --debug', 'goose']);
	});

	it('forgets the preset, not the command, when the user turns it into a custom one', async () => {
		open();
		await choosePreset(/^Custom command/);
		await save();
		expect(submitted(SAVE)).toEqual(['/opt/goose', 'acp --debug', undefined]);
	});
});
