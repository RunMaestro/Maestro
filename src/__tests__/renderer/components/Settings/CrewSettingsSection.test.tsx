/**
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewSettingsSection } from '../../../../renderer/components/Settings/CrewSettingsSection';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import type {
	CrewChaosDrillReport,
	CrewLocalInferenceProbeResult,
	CrewSettings,
} from '../../../../shared/crew/types';

vi.mock('../../../../renderer/components/Crew/CrewSetupCard', () => ({
	CrewSetupCard: () => <div data-testid="mock-crew-setup-card" />,
}));

vi.mock('../../../../renderer/components/Crew/CrewPostureControls', () => ({
	CrewPostureControls: () => <div data-testid="mock-crew-posture-controls" />,
}));

function makeSettings(overrides: Partial<CrewSettings> = {}): CrewSettings {
	return {
		configDirOverride: null,
		workspaceScope: 'current',
		defaultBanterLevel: 'playful',
		defaultWindowMode: 'rolling',
		spotlightAiPolishEnabled: false,
		spotlightProvider: 'auto',
		showLiveStatusBarChip: true,
		powerUserMode: false,
		customDraftDirectiveTemplate: null,
		localInference: {
			enabled: false,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			model: '',
		},
		...overrides,
	};
}

describe('CrewSettingsSection', () => {
	const loadSettings = vi.fn().mockResolvedValue(undefined);
	const updateSettings = vi.fn();
	const loadPosture = vi.fn().mockResolvedValue(null);
	const setPosture = vi.fn().mockResolvedValue(null);
	const runChaosDrill = vi.fn();
	const probeLocalInference = vi.fn();
	const requestDraftSquad = vi.fn().mockResolvedValue(null);

	beforeEach(() => {
		vi.clearAllMocks();
		updateSettings.mockImplementation(async (patch: Partial<CrewSettings>) => {
			const next = makeSettings({
				...useCrewStore.getState().settings,
				...patch,
				localInference: {
					...(useCrewStore.getState().settings?.localInference ?? makeSettings().localInference),
					...(patch.localInference ?? {}),
				},
			});
			useCrewStore.setState({ settings: next });
			return next;
		});
		useCrewStore.setState({
			settings: makeSettings(),
			posture: {
				rigor: 'full',
				autonomy: 'critical-only',
				workspaceId: 'ws-1',
				source: 'default',
				updatedAtMs: 1000,
			},
			postureSaving: false,
			postureError: null,
			chaosDrillReport: null,
			localInferenceProbe: null,
			localInferenceProbing: false,
			localInferenceError: null,
			activeDraft: null,
			loadSettings,
			updateSettings,
			loadPosture,
			setPosture,
			runChaosDrill,
			probeLocalInference,
			requestDraftSquad,
		});
	});

	it('renders all searchable data-setting-id blocks and updates scope, banter, AI polish, and status bar', () => {
		const { container } = render(<CrewSettingsSection theme={mockTheme} isOpen />);

		expect(loadSettings).toHaveBeenCalledTimes(1);
		expect(loadPosture).toHaveBeenCalledTimes(1);

		for (const id of [
			'encore-crew',
			'encore-crew-setup',
			'encore-crew-posture',
			'encore-crew-workspace-scope',
			'encore-crew-banter-level',
			'encore-crew-ai-polish',
			'encore-crew-local-inference',
			'encore-crew-power-user',
			'encore-crew-status-bar',
			'encore-crew-chaos-drill',
		]) {
			expect(container.querySelector(`[data-setting-id="${id}"]`)).toBeTruthy();
		}

		fireEvent.click(screen.getByTestId('crew-settings-workspace-scope-all'));
		expect(updateSettings).toHaveBeenCalledWith({ workspaceScope: 'all' });

		fireEvent.click(screen.getByTestId('crew-settings-banter-level-unhinged-lite'));
		expect(updateSettings).toHaveBeenCalledWith({ defaultBanterLevel: 'unhinged-lite' });

		fireEvent.click(screen.getByRole('switch', { name: /Enable opt-in AI spotlight/i }));
		expect(updateSettings).toHaveBeenCalledWith({ spotlightAiPolishEnabled: true });

		fireEvent.click(screen.getByRole('switch', { name: /Show ambient Crew footer trigger/i }));
		expect(updateSettings).toHaveBeenCalledWith({ showLiveStatusBarChip: false });

		fireEvent.change(screen.getByTestId('crew-settings-cli-provider-select'), {
			target: { value: 'claude-code' },
		});
		expect(updateSettings).toHaveBeenCalledWith({ spotlightProvider: 'claude-code' });
	});

	it('switches local inference backend, probes loopback models, and displays status', async () => {
		updateSettings.mockImplementation(async (patch) => {
			useCrewStore.setState((prev) => ({
				settings: prev.settings
					? {
							...prev.settings,
							...patch,
							localInference: patch?.localInference
								? { ...prev.settings.localInference, ...patch.localInference }
								: prev.settings.localInference,
						}
					: prev.settings,
			}));
			return useCrewStore.getState().settings;
		});
		probeLocalInference.mockImplementation(async (req) => {
			const probeResult: CrewLocalInferenceProbeResult = {
				reachable: true,
				protocol: req?.protocol ?? 'ollama',
				endpoint: req?.endpoint ?? 'http://127.0.0.1:11434',
				models: ['qwen3:latest', 'llama3:8b'],
				latencyMs: 12,
				error: null,
			};
			useCrewStore.setState({ localInferenceProbe: probeResult });
			return probeResult;
		});

		useCrewStore.setState({
			settings: makeSettings({
				localInference: {
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: '',
				},
			}),
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		fireEvent.click(screen.getByTestId('crew-settings-local-protocol-openai_compatible'));
		expect(updateSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				localInference: { protocol: 'openai_compatible', endpoint: 'http://127.0.0.1:1234' },
			})
		);

		fireEvent.click(screen.getByTestId('crew-settings-local-probe-btn'));
		expect(probeLocalInference).toHaveBeenCalledWith(
			expect.objectContaining({
				protocol: 'openai_compatible',
				endpoint: 'http://127.0.0.1:1234',
			})
		);
		await waitFor(() => {
			expect(screen.getByTestId('crew-settings-local-probe-status').textContent).toContain(
				'Connected (openai_compatible)'
			);
		});
		expect(screen.getByTestId('crew-settings-local-model-select')).toBeTruthy();
	});

	it('discards delayed Ollama probe after switching protocol and hides mismatched probe status', async () => {
		let resolveOllamaProbe: ((res: CrewLocalInferenceProbeResult) => void) | null = null;
		updateSettings.mockImplementation(async (patch) => {
			useCrewStore.setState((prev) => ({
				settings: prev.settings
					? {
							...prev.settings,
							...patch,
							localInference: patch?.localInference
								? { ...prev.settings.localInference, ...patch.localInference }
								: prev.settings.localInference,
						}
					: prev.settings,
			}));
			return useCrewStore.getState().settings;
		});
		probeLocalInference.mockImplementationOnce(
			() =>
				new Promise<CrewLocalInferenceProbeResult>((resolve) => {
					resolveOllamaProbe = resolve;
				})
		);

		useCrewStore.setState({
			settings: makeSettings({
				localInference: {
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: '',
				},
			}),
			localInferenceProbe: {
				reachable: true,
				protocol: 'ollama',
				endpoint: 'http://127.0.0.1:11434',
				models: ['llama3:8b'],
				latencyMs: 8,
				error: null,
			},
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);
		expect(screen.getByTestId('crew-settings-local-probe-status')).toBeTruthy();

		// Start Ollama probe, then immediately switch to OpenAI-compatible before probe returns
		fireEvent.click(screen.getByTestId('crew-settings-local-probe-btn'));
		updateSettings.mockClear();
		fireEvent.click(screen.getByTestId('crew-settings-local-protocol-openai_compatible'));

		// Old Ollama status and dropdown must immediately disappear for OpenAI-compatible
		expect(screen.queryByTestId('crew-settings-local-probe-status')).toBeNull();
		expect(screen.queryByTestId('crew-settings-local-model-select')).toBeNull();

		// Resolve delayed Ollama probe -> must NOT overwrite OpenAI-compatible settings
		updateSettings.mockClear();
		resolveOllamaProbe?.({
			reachable: true,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			models: ['qwen3:latest'],
			latencyMs: 11,
			error: null,
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(updateSettings).not.toHaveBeenCalled();
		expect(screen.queryByTestId('crew-settings-local-probe-status')).toBeNull();
	});

	it('validates, saves, and resets guarded Power User Mode directive templates', async () => {
		useCrewStore.setState({
			settings: makeSettings({ powerUserMode: true }),
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		const input = screen.getByTestId('crew-power-user-prompt-input');
		fireEvent.change(input, { target: { value: 'Invalid directive missing personas' } });
		expect(screen.getByTestId('crew-power-user-guardrail-errors')).toBeTruthy();
		expect((screen.getByTestId('crew-power-user-save-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		fireEvent.change(input, {
			target: { value: 'Use Crew {{personas}} with lazy skill loading ({{autonomy}}).' },
		});
		expect((screen.getByTestId('crew-power-user-save-btn') as HTMLButtonElement).disabled).toBe(
			false
		);
		fireEvent.click(screen.getByTestId('crew-power-user-save-btn'));
		await waitFor(() => {
			expect(screen.getByText(/Custom Crew directive saved/i)).toBeTruthy();
		});

		fireEvent.click(screen.getByTestId('crew-power-user-reset-btn'));
		await waitFor(() => {
			expect(screen.getByText(/Reset to lean lazy-loading default/i)).toBeTruthy();
		});
	});

	it('runs Chaos Drill and renders BULLETPROOF and FAULT receipts', async () => {
		const passReport: CrewChaosDrillReport = {
			passed: true,
			summary: 'All 5 floors verified.',
			durationMs: 14,
			checks: [
				{ id: 'f1', label: 'Floor 1', passed: true, detail: 'ok' },
				{ id: 'f2', label: 'Floor 2', passed: true, detail: 'ok' },
			],
		};
		runChaosDrill.mockImplementation(async () => {
			useCrewStore.setState({ chaosDrillReport: passReport });
			return passReport;
		});

		const { rerender } = render(<CrewSettingsSection theme={mockTheme} isOpen />);
		fireEvent.click(screen.getByTestId('crew-settings-chaos-drill-btn'));

		await waitFor(() => {
			expect(screen.getByTestId('crew-settings-chaos-receipt').textContent).toContain(
				'BULLETPROOF'
			);
			expect(
				(screen.getByTestId('crew-settings-chaos-drill-btn') as HTMLButtonElement).disabled
			).toBe(false);
		});

		useCrewStore.setState({
			chaosDrillReport: {
				...passReport,
				passed: false,
				summary: 'Symlink escape check failed.',
				checks: [{ id: 'f1', label: 'Floor 1', passed: false, detail: 'fail' }],
			},
		});
		rerender(<CrewSettingsSection theme={mockTheme} isOpen />);
		expect(screen.getByTestId('crew-settings-chaos-receipt').textContent).toContain('FAULT');
	});

	it('preserves unsaved promptDraft when toggling unrelated settings and reports reset failures honestly', async () => {
		useCrewStore.setState({
			settings: makeSettings({ powerUserMode: true, showLiveStatusBarChip: true }),
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		const input = screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement;
		const draftValue = 'Use Crew {{personas}} lazily with {{autonomy}}.';
		fireEvent.change(input, { target: { value: draftValue } });
		expect(input.value).toBe(draftValue);

		// Toggle an unrelated setting -> settings object changes, but promptDraft must NOT be wiped
		fireEvent.click(screen.getByRole('switch', { name: /Show ambient Crew footer trigger/i }));
		await waitFor(() => {
			expect(useCrewStore.getState().settings?.showLiveStatusBarChip).toBe(false);
		});
		expect((screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement).value).toBe(
			draftValue
		);

		// Failed reset must show error message and NOT falsely claim reset succeeded
		updateSettings.mockResolvedValueOnce(null);
		fireEvent.click(screen.getByTestId('crew-power-user-reset-btn'));
		await waitFor(() => {
			expect(screen.getByText(/Could not reset Crew prompt template/i)).toBeTruthy();
		});
		expect(screen.queryByText(/Reset to lean lazy-loading default/i)).toBeNull();
		expect((screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement).value).toBe(
			draftValue
		);
	});

	it('displays localSaveError even when localInferenceProbe is already populated', async () => {
		const probeResult: CrewLocalInferenceProbeResult = {
			reachable: true,
			protocol: 'ollama',
			endpoint: 'http://127.0.0.1:11434',
			models: ['qwen3:latest'],
			latencyMs: 9,
			error: null,
		};
		useCrewStore.setState({
			settings: makeSettings({
				localInference: {
					enabled: true,
					protocol: 'ollama',
					endpoint: 'http://127.0.0.1:11434',
					model: 'qwen3:latest',
				},
			}),
			localInferenceProbe: probeResult,
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);
		expect(screen.getByTestId('crew-settings-local-probe-status')).toBeTruthy();

		// Reject saving an invalid non-loopback endpoint -> localSaveError must still render alongside probe status
		updateSettings.mockResolvedValueOnce(null);
		const endpointInput = screen.getByTestId('crew-settings-local-endpoint');
		fireEvent.change(endpointInput, { target: { value: 'https://remote.example.com:11434' } });
		fireEvent.blur(endpointInput);

		await waitFor(() => {
			expect(screen.getByTestId('crew-settings-local-save-error').textContent).toContain(
				'loopback URL'
			);
		});
	});
});
