import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { NewInstanceModal } from '../../../../renderer/components/NewInstanceModal';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { AgentConfig, Theme } from '../../../../renderer/types';

vi.mock('../../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: vi.fn(() => 'layer-quick-start'),
		unregisterLayer: vi.fn(),
		updateLayerHandler: vi.fn(),
	}),
}));

const theme: Theme = {
	id: 'test-dark',
	name: 'Test Dark',
	mode: 'dark',
	colors: {
		bgMain: '#1a1a2e',
		bgSidebar: '#16213e',
		bgActivity: '#0f3460',
		textMain: '#e8e8e8',
		textDim: '#888888',
		accent: '#7b2cbf',
		accentDim: '#5a1f8f',
		accentForeground: '#ffffff',
		border: '#333355',
		success: '#22c55e',
		warning: '#f59e0b',
		error: '#ef4444',
		info: '#3b82f6',
		bgAccentHover: '#9333ea',
	},
};

const makeAgent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
	id: 'codex',
	name: 'Codex',
	available: true,
	path: '/usr/local/bin/codex',
	binaryName: 'codex',
	hidden: false,
	capabilities: { supportsModelSelection: true } as AgentConfig['capabilities'],
	...overrides,
});

describe('NewInstanceModal Quick Start mode', () => {
	let onClose: ReturnType<typeof vi.fn>;
	let onCreate: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		onClose = vi.fn();
		onCreate = vi.fn();
		useSessionStore.setState({ groups: [] });
		useSettingsStore.setState({
			defaultWorkingFolder: '~/Maestro',
			lastUsedAgentId: null,
			lastUsedAgentModel: {},
		});

		vi.mocked(window.maestro.fs.homeDir).mockResolvedValue('/Users/testuser');
		vi.mocked(window.maestro.agents.detect).mockResolvedValue([makeAgent()]);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({});
		vi.mocked(window.maestro.agents.getModels).mockResolvedValue(['gpt-5.4', 'o3']);
		vi.mocked(window.maestro.agents.setConfig).mockResolvedValue(undefined);
		vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
			success: true,
			configs: [],
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('opens with a simple prompt box, model dropdown, auto-created workspace, and hidden advanced controls', async () => {
		render(
			<NewInstanceModal
				isOpen={true}
				onClose={onClose}
				onCreate={onCreate}
				theme={theme}
				existingSessions={[]}
			/>
		);

		await waitFor(() => {
			expect(screen.getByLabelText('Prompt')).toBeInTheDocument();
		});

		expect(screen.getByTestId('quick-agent-workspace-preview')).toHaveTextContent(
			'~/Maestro/agent-1'
		);
		expect(screen.queryByTestId('advanced-agent-options')).not.toBeInTheDocument();
		expect(screen.getByTestId('toggle-advanced-button')).toHaveAttribute('aria-expanded', 'false');

		// Entering a prompt shows AI auto-selection preview and updates submit label
		fireEvent.change(screen.getByLabelText('Prompt'), {
			target: { value: 'Build a weather widget' },
		});
		expect(screen.getByTestId('quick-agent-workspace-preview')).toHaveTextContent(
			'Auto-selected by AI in ~/Maestro'
		);
		expect(screen.getByText('Start Agent')).not.toBeDisabled();

		await act(async () => {
			fireEvent.click(screen.getByText('Start Agent'));
		});

		expect(onCreate).toHaveBeenCalledTimes(1);
		const args = onCreate.mock.calls[0];
		expect(args[0]).toBe('codex');
		expect(args[1]).toBe('/Users/testuser/Maestro/build-a-weather-widget');
		expect(args[2]).toBe('Build a weather widget');
		expect(args[22]).toBe('Build a weather widget');
		expect(onClose).toHaveBeenCalled();
	});

	it('matches an existing local project folder immediately and requests non-blocking AI naming', async () => {
		const matchMock = vi.fn().mockResolvedValue('/Users/testuser/dev/corva-web-frontend');
		(window.maestro as any).tabNaming = {
			...(window.maestro as any).tabNaming,
			matchExistingWorkspace: matchMock,
		};

		try {
			render(
				<NewInstanceModal
					isOpen={true}
					onClose={onClose}
					onCreate={onCreate}
					theme={theme}
					existingSessions={[]}
				/>
			);

			await waitFor(() => {
				expect(screen.getByLabelText('Prompt')).toBeInTheDocument();
			});

			fireEvent.change(screen.getByLabelText('Prompt'), {
				target: { value: 'In Corva Web Frontend create a test for the dashboard' },
			});

			await act(async () => {
				fireEvent.click(screen.getByText('Start Agent'));
			});

			expect(matchMock).toHaveBeenCalledWith({
				prompt: 'In Corva Web Frontend create a test for the dashboard',
				baseWorkingFolder: '~/Maestro',
				existingSessions: [],
			});
			expect(onCreate).toHaveBeenCalledTimes(1);
			const args = onCreate.mock.calls[0];
			expect(args[1]).toBe('/Users/testuser/dev/corva-web-frontend');
			expect(args[22]).toBe('In Corva Web Frontend create a test for the dashboard');
			// Folder matched immediately -> only agent name needs background AI refinement.
			expect(args[23]).toEqual({
				baseWorkingFolder: '~/Maestro',
				autoName: true,
				autoFolder: false,
			});
			expect(onClose).toHaveBeenCalled();
		} finally {
			delete (window.maestro as any).tabNaming.matchExistingWorkspace;
		}
	});

	it('uses the last selected provider and model and lets the user switch models via the dropdown', async () => {
		useSettingsStore.setState({
			lastUsedAgentId: 'claude-code',
			lastUsedAgentModel: { 'claude-code': 'claude-sonnet-4-6' },
		});
		vi.mocked(window.maestro.agents.detect).mockResolvedValue([
			makeAgent({ id: 'codex', name: 'Codex' }),
			makeAgent({ id: 'claude-code', name: 'Claude Code', binaryName: 'claude' }),
		]);
		vi.mocked(window.maestro.agents.getModels).mockResolvedValue([
			'claude-sonnet-4-6',
			'claude-opus-4-6',
		]);

		render(
			<NewInstanceModal
				isOpen={true}
				onClose={onClose}
				onCreate={onCreate}
				theme={theme}
				existingSessions={[]}
			/>
		);

		await waitFor(() => {
			expect(screen.getByLabelText('Agent Provider')).toHaveTextContent('Claude Code');
		});
		await waitFor(() => {
			expect(screen.getByLabelText('Model')).toHaveTextContent('claude-sonnet-4-6');
		});

		fireEvent.click(screen.getByLabelText('Model'));
		fireEvent.click(screen.getByRole('option', { name: 'claude-opus-4-6' }));
		expect(useSettingsStore.getState().lastUsedAgentModel['claude-code']).toBe('claude-opus-4-6');

		await act(async () => {
			fireEvent.click(screen.getByText('Create Agent'));
		});

		const args = onCreate.mock.calls[0];
		expect(args[0]).toBe('claude-code');
		expect(args[8]).toBe('claude-opus-4-6');
	});

	it('reveals all advanced configuration fields when Advanced is clicked', async () => {
		const onOpenWizard = vi.fn();
		render(
			<NewInstanceModal
				isOpen={true}
				onClose={onClose}
				onCreate={onCreate}
				theme={theme}
				existingSessions={[]}
				onOpenWizard={onOpenWizard}
				wizardAvailable={true}
			/>
		);

		await waitFor(() => {
			expect(screen.getByTestId('toggle-advanced-button')).toBeInTheDocument();
		});

		expect(screen.queryByLabelText('Agent Name')).not.toBeInTheDocument();
		fireEvent.click(screen.getByTestId('toggle-advanced-button'));
		expect(screen.getByTestId('toggle-advanced-button')).toHaveAttribute('aria-expanded', 'true');
		expect(screen.getByLabelText('Agent Name')).toBeInTheDocument();
		expect(screen.getByPlaceholderText('Select directory...')).toBeInTheDocument();

		fireEvent.click(screen.getByTestId('open-guided-setup-button'));
		expect(onOpenWizard).toHaveBeenCalledTimes(1);
	});

	it('shows companion app install banner and installs missing CLIs in one click', async () => {
		const claudeMissing = makeAgent({
			id: 'claude-code',
			name: 'Claude Code',
			binaryName: 'claude',
			available: false,
			path: undefined,
			detectedApp: 'Claude Desktop',
			installCommand: "bash -c 'set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash'",
		});
		const claudeInstalled = {
			...claudeMissing,
			available: true,
			path: '/Users/testuser/.local/bin/claude',
			detectedApp: undefined,
			installCommand: undefined,
		};

		vi.mocked(window.maestro.agents.detect).mockResolvedValue([makeAgent(), claudeMissing]);
		(window.maestro.agents as any).installCli = vi.fn().mockResolvedValue({
			success: true,
			agentId: 'claude-code',
			agents: [makeAgent(), claudeInstalled],
			path: '/Users/testuser/.local/bin/claude',
		});

		render(
			<NewInstanceModal
				isOpen={true}
				onClose={onClose}
				onCreate={onCreate}
				theme={theme}
				existingSessions={[]}
			/>
		);

		await waitFor(() => {
			expect(screen.getByTestId('companion-cli-install-banner')).toHaveTextContent(
				'Detected Claude Desktop'
			);
		});

		await act(async () => {
			fireEvent.click(screen.getByTestId('install-detected-clis-button'));
		});

		expect((window.maestro.agents as any).installCli).toHaveBeenCalledWith('claude-code');
		await waitFor(() => {
			expect(screen.queryByTestId('companion-cli-install-banner')).not.toBeInTheDocument();
		});
	});

	it('stops loading and shows Default model when a provider returns an empty model list', async () => {
		vi.mocked(window.maestro.agents.detect).mockResolvedValue([
			makeAgent({ id: 'antigravity', name: 'Antigravity CLI', binaryName: 'agy' }),
		]);
		vi.mocked(window.maestro.agents.getModels).mockResolvedValue([]);

		render(
			<NewInstanceModal
				isOpen={true}
				onClose={onClose}
				onCreate={onCreate}
				theme={theme}
				existingSessions={[]}
			/>
		);

		await waitFor(() => {
			expect(screen.getByLabelText('Model')).toHaveTextContent('Default model');
		});
		expect(window.maestro.agents.getModels).toHaveBeenCalledTimes(1);
	});
});
