/** The agent config panel of an ACP agent: preset, executable, arguments. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AgentConfigPanel,
	type AgentConfigPanelProps,
} from '../../../../renderer/components/shared/AgentConfigPanel';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import type { AgentConfig } from '../../../../renderer/types';
import type { AcpPresetId } from '../../../../shared/acp/presets';
import { mockTheme } from '../../../helpers/mockTheme';

const agentOf = (id: string, name: string): AgentConfig =>
	({ id, name, available: id !== 'acp', binaryName: id === 'acp' ? '' : id }) as AgentConfig;
const ACP = agentOf('acp', 'ACP Agent');

const checkCommand = vi.mocked(window.maestro.agents.checkCommand);
const noop = () => {};

function Harness({
	agent = ACP,
	path = '',
	args = '',
	preset,
	...rest
}: {
	agent?: AgentConfig;
	path?: string;
	args?: string;
	preset?: AcpPresetId;
} & Partial<AgentConfigPanelProps>) {
	const [customPath, setCustomPath] = useState(path);
	const [customArgs, setCustomArgs] = useState(args);
	const [presetId, setPresetId] = useState(preset);
	return (
		<LayerStackProvider>
			<output data-testid="preset-id">{presetId ?? 'none'}</output>
			<AgentConfigPanel
				theme={mockTheme}
				agent={agent}
				customPath={customPath}
				onCustomPathChange={setCustomPath}
				onCustomPathBlur={noop}
				customArgs={customArgs}
				onCustomArgsChange={setCustomArgs}
				onCustomArgsBlur={noop}
				customEnvVars={{ KEEP: 'me' }}
				onEnvVarKeyChange={noop}
				onEnvVarValueChange={noop}
				onEnvVarRemove={noop}
				onEnvVarAdd={noop}
				onEnvVarsBlur={noop}
				agentConfig={{}}
				onConfigChange={noop}
				onConfigBlur={noop}
				onRefreshAgent={noop}
				onHarnessControlModeChange={noop}
				acpPresetId={presetId}
				onAcpPresetChange={setPresetId}
				{...rest}
			/>
		</LayerStackProvider>
	);
}

const executable = () => screen.getByLabelText<HTMLInputElement>('Executable');
const launchArgs = () => screen.getByLabelText<HTMLInputElement>('Arguments');
const choosePreset = (name: RegExp) => {
	fireEvent.click(screen.getByTestId('acp-preset'));
	fireEvent.click(within(screen.getByTestId('acp-preset-menu')).getByRole('option', { name }));
};

beforeEach(() => {
	checkCommand.mockReset();
	checkCommand.mockResolvedValue(null);
});

describe('the ACP preset picker', () => {
	it('fills the executable and the arguments, which stay editable', () => {
		render(<Harness path="old" args="--old" />);
		choosePreset(/^Gemini CLI/);
		expect(screen.getByTestId('preset-id')).toHaveTextContent('gemini-cli');
		expect(executable().value).toBe('gemini');
		expect(launchArgs().value).toBe('--acp');

		fireEvent.change(executable(), { target: { value: '/opt/gemini' } });
		fireEvent.change(launchArgs(), { target: { value: '--acp --debug' } });
		expect(executable().value).toBe('/opt/gemini');
		expect(launchArgs().value).toBe('--acp --debug');
		expect(screen.getByTestId('preset-id')).toHaveTextContent('gemini-cli');
	});

	it('clears the arguments for a preset that has none', () => {
		render(<Harness path="gemini" args="--acp" preset="gemini-cli" />);
		choosePreset(/^Codex \(ACP adapter\)/);
		expect(launchArgs().value).toBe('');
	});

	it('keeps the command when the user turns it into a custom one', () => {
		render(<Harness path="goose" args="acp" preset="goose" />);
		choosePreset(/^Custom command/);
		expect(screen.getByTestId('preset-id')).toHaveTextContent('none');
		expect(executable().value).toBe('goose');
		expect(launchArgs().value).toBe('acp');
	});

	it('is absent where the preset would not be saved, and for every other provider', () => {
		const { unmount } = render(<Harness onAcpPresetChange={undefined} />);
		expect(screen.queryByTestId('acp-preset')).not.toBeInTheDocument();
		expect(executable()).toBeInTheDocument();
		unmount();

		render(<Harness agent={agentOf('codex', 'Codex')} path="/bin/codex" />);
		expect(screen.queryByTestId('acp-preset')).not.toBeInTheDocument();
		expect(screen.getByRole('textbox', { name: 'Path' })).toBeInTheDocument();
		expect(checkCommand).not.toHaveBeenCalled();
	});
});

it('names the transport behind Drive with for each provider', () => {
	for (const [id, name, transport] of [
		['opencode', 'OpenCode', 'ACP'],
		['antigravity', 'Antigravity CLI', 'ACP'],
		['omp', 'Oh My Pi', 'RPC'],
		['copilot-cli', 'Copilot-CLI', 'SDK'],
	] as const) {
		const { unmount } = render(<Harness agent={agentOf(id, name)} />);
		const option = within(screen.getByTestId('harness-control-mode-option'));
		expect(option.getByRole('button', { name: 'CLI (default)' })).toBeInTheDocument();
		expect(option.getByRole('button', { name: transport })).toBeInTheDocument();
		unmount();
	}
});

it('offers no Current/Native choice and nothing to detect, because ACP has only one way to run', () => {
	const { unmount } = render(<Harness />);
	expect(screen.queryByTestId('harness-control-mode-option')).not.toBeInTheDocument();
	expect(screen.queryByTitle('Re-detect agent path')).not.toBeInTheDocument();
	unmount();

	render(<Harness agent={agentOf('copilot-cli', 'Copilot-CLI')} />);
	expect(screen.getByTestId('harness-control-mode-option')).toBeInTheDocument();
	expect(screen.getByTitle('Re-detect agent path')).toBeInTheDocument();
});

it('tests the settings in the form, and only for an agent that names its own command', async () => {
	const checkAcpConnection = vi.mocked(window.maestro.agents.checkAcpConnection);
	const { unmount } = render(<Harness path="goose" args="acp" preset="goose" />);
	fireEvent.change(launchArgs(), { target: { value: 'acp --debug' } });
	fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
	await screen.findByTestId('acp-connection-failed');
	expect(checkAcpConnection).toHaveBeenCalledWith(
		expect.objectContaining({
			customPath: 'goose',
			customArgs: 'acp --debug',
			customEnvVars: { KEEP: 'me' },
			acpPresetId: 'goose',
		})
	);
	unmount();

	render(<Harness agent={agentOf('codex', 'Codex')} path="/bin/codex" />);
	expect(screen.queryByTestId('acp-connection-test')).not.toBeInTheDocument();
});

describe('a missing executable', () => {
	it('shows how to install the preset, and goes away once a new check finds it', async () => {
		checkCommand.mockResolvedValue(false);
		render(<Harness path="gemini" args="--acp" preset="gemini-cli" />);
		const warning = await screen.findByTestId('acp-command-missing');
		expect(warning).toHaveTextContent('npm install -g @google/gemini-cli');

		checkCommand.mockResolvedValue(true);
		fireEvent.click(within(warning).getByRole('button', { name: /check again/i }));
		await waitFor(() =>
			expect(screen.queryByTestId('acp-command-missing')).not.toBeInTheDocument()
		);
	});

	it('does not offer the preset install for a command the user changed', async () => {
		checkCommand.mockResolvedValue(false);
		render(<Harness path="/opt/gemini" preset="gemini-cli" />);
		const warning = await screen.findByTestId('acp-command-missing');
		expect(warning).toHaveTextContent('/opt/gemini');
		expect(warning).not.toHaveTextContent('npm install');
	});

	it('looks on the remote the agent runs on', async () => {
		checkCommand.mockResolvedValue(false);
		render(<Harness path="goose" isSshEnabled sshRemoteId="r1" />);
		await screen.findByTestId('acp-command-missing');
		expect(checkCommand).toHaveBeenCalledWith('goose', 'r1');
	});

	it('is not claimed when the check could not be made', async () => {
		render(<Harness path="goose" />);
		await waitFor(() => expect(checkCommand).toHaveBeenCalled());
		expect(screen.queryByTestId('acp-command-missing')).not.toBeInTheDocument();
	});
});
