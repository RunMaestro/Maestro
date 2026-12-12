/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewSettingsSection } from '../../../../renderer/components/Settings/CrewSettingsSection';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import type {
	CrewChaosDrillReport,
	CrewFlashMobRuntimeConfig,
	CrewFlashMobRuntimeConfigPatch,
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

function makeFlashMobConfig(
	overrides: Partial<CrewFlashMobRuntimeConfig> = {}
): CrewFlashMobRuntimeConfig {
	return {
		configDir: '/tmp/.crew',
		turnCap: {
			schemaVersion: 1,
			default_quit: false,
			promptTimeoutSeconds: 60,
			raiseStepTurns: 30,
			maxCapTurns: 500,
			...(overrides.turnCap ?? {}),
		},
		autoUpdate: {
			schemaVersion: 1,
			enabled: true,
			updatePersonas: true,
			intervalHours: 8,
			installedVersion: '0.8.11',
			latestVersion: '0.8.11',
			lastCheckedAt: '2026-12-12T18:00:00.000Z',
			lastCheckStatus: 'up-to-date',
			...(overrides.autoUpdate ?? {}),
		},
		userStyle: {
			schemaVersion: 1,
			enabled: true,
			scope: {
				thinking: 'all',
				voice: 'comms',
				...(overrides.userStyle?.scope ?? {}),
			},
			maxDirectiveBytes: 480,
			thinkingStyle: {
				depth: 'balanced',
				skepticism: 'medium',
				heuristics: [],
				...(overrides.userStyle?.thinkingStyle ?? {}),
			},
			writingVoice: {
				tone: 'direct',
				useContractions: true,
				useBullets: true,
				useEmoji: false,
				useExclamation: false,
				avoid: ['synergy', 'delve'],
				...(overrides.userStyle?.writingVoice ?? {}),
			},
		},
		enclaveBlockedAutoUpdate: overrides.enclaveBlockedAutoUpdate ?? false,
		warnings: overrides.warnings ?? [],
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

	let originalMaestro: unknown;

	beforeEach(() => {
		vi.clearAllMocks();
		originalMaestro = (window as unknown as { maestro?: unknown }).maestro;
		(window as unknown as { maestro?: unknown }).maestro = undefined;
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

	afterEach(() => {
		(window as unknown as { maestro?: unknown }).maestro = originalMaestro;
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

	it('falls back gracefully when CrewFlashMob config bridge is absent', () => {
		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		expect(screen.getByTestId('crew-settings-flashmob-runtime')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-fm-runtime-toggle'));

		expect(screen.getByTestId('crew-fm-runtime-unavailable')).toBeTruthy();
		expect((screen.getByTestId('crew-fm-runtime-save-btn') as HTMLButtonElement).disabled).toBe(
			true
		);
	});

	it('loads CrewFlashMob runtime config, validates bounds, preserves custom persona scopes, and saves patches', async () => {
		const initialConfig = makeFlashMobConfig({
			enclaveBlockedAutoUpdate: true,
			userStyle: {
				schemaVersion: 1,
				enabled: true,
				scope: {
					thinking: ['neckbeard', 'edgelord'],
					voice: ['storyteller'],
				},
				maxDirectiveBytes: 512,
				thinkingStyle: {
					depth: 'deep',
					skepticism: 'high',
					heuristics: ['measure-first'],
				},
				writingVoice: {
					tone: 'crisp',
					useContractions: true,
					useBullets: false,
					useEmoji: false,
					useExclamation: false,
					avoid: ['synergy', 'delve'],
				},
			},
		});

		const getFlashMobConfig = vi.fn().mockResolvedValue(initialConfig);
		const updateFlashMobConfig = vi
			.fn()
			.mockImplementation(async (patch: CrewFlashMobRuntimeConfigPatch) => ({
				...initialConfig,
				turnCap: {
					...initialConfig.turnCap,
					...(patch.turnCap ?? {}),
				},
				autoUpdate: {
					...initialConfig.autoUpdate,
					...(patch.autoUpdate ?? {}),
				},
				userStyle: {
					...initialConfig.userStyle,
					...(patch.userStyle?.enabled !== undefined ? { enabled: patch.userStyle.enabled } : {}),
					...(patch.userStyle?.maxDirectiveBytes !== undefined
						? { maxDirectiveBytes: patch.userStyle.maxDirectiveBytes }
						: {}),
					scope: {
						...initialConfig.userStyle.scope,
						...(patch.userStyle?.scope ?? {}),
					},
					thinkingStyle: {
						...initialConfig.userStyle.thinkingStyle,
						...(patch.userStyle?.thinkingStyle ?? {}),
					},
					writingVoice: {
						...initialConfig.userStyle.writingVoice,
						...(patch.userStyle?.writingVoice ?? {}),
					},
				},
			}));

		(window as unknown as { maestro?: unknown }).maestro = {
			crew: {
				getFlashMobConfig,
				updateFlashMobConfig,
			},
		};

		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		await waitFor(() => {
			expect(getFlashMobConfig).toHaveBeenCalledTimes(1);
		});

		fireEvent.click(screen.getByTestId('crew-fm-runtime-toggle'));

		// Auto-update enclave notice & read-only status line render
		expect(screen.getByTestId('crew-fm-autoupdate-enclave-notice').textContent).toContain(
			'Blocked by CREW_ENCLAVE / offline policy'
		);
		expect(screen.getByTestId('crew-fm-autoupdate-status').textContent).toContain('0.8.11');
		expect(screen.getByTestId('crew-fm-autoupdate-status').textContent).toContain('up-to-date');

		// Custom persona arrays are preserved read-only
		expect(screen.getByTestId('crew-fm-style-thinking-custom-note').textContent).toContain(
			'neckbeard, edgelord'
		);
		expect(screen.getByTestId('crew-fm-style-voice-custom-note').textContent).toContain(
			'storyteller'
		);

		// Out-of-bounds value blocks saving and shows validation alert
		fireEvent.change(screen.getByTestId('crew-fm-turncap-timeout'), { target: { value: '999' } });
		expect(screen.getByTestId('crew-fm-runtime-validation-errors').textContent).toContain(
			'Prompt timeout (s)'
		);
		expect((screen.getByTestId('crew-fm-runtime-save-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		// Restore valid bounds and edit controls across all 3 subsections
		fireEvent.change(screen.getByTestId('crew-fm-turncap-timeout'), { target: { value: '120' } });
		fireEvent.change(screen.getByTestId('crew-fm-turncap-raise-step'), { target: { value: '25' } });
		fireEvent.change(screen.getByTestId('crew-fm-turncap-max-cap'), { target: { value: '300' } });
		fireEvent.click(screen.getByTestId('crew-fm-turncap-default-quit'));

		fireEvent.click(screen.getByTestId('crew-fm-autoupdate-enabled'));
		fireEvent.click(screen.getByTestId('crew-fm-autoupdate-personas'));
		fireEvent.change(screen.getByTestId('crew-fm-autoupdate-interval'), {
			target: { value: '24' },
		});

		fireEvent.change(screen.getByTestId('crew-fm-style-max-bytes'), { target: { value: '640' } });
		fireEvent.change(screen.getByTestId('crew-fm-style-tone'), {
			target: { value: 'dry technical' },
		});
		fireEvent.change(screen.getByTestId('crew-fm-style-avoid'), {
			target: { value: 'leverage, buzzword' },
		});
		fireEvent.click(screen.getByTestId('crew-fm-style-bullets'));
		fireEvent.click(screen.getByTestId('crew-fm-style-emoji'));

		expect((screen.getByTestId('crew-fm-runtime-save-btn') as HTMLButtonElement).disabled).toBe(
			false
		);

		fireEvent.click(screen.getByTestId('crew-fm-runtime-save-btn'));

		await waitFor(() => {
			expect(updateFlashMobConfig).toHaveBeenCalledTimes(1);
		});

		expect(updateFlashMobConfig).toHaveBeenCalledWith({
			turnCap: {
				default_quit: true,
				promptTimeoutSeconds: 120,
				raiseStepTurns: 25,
				maxCapTurns: 300,
			},
			autoUpdate: {
				enabled: false,
				updatePersonas: false,
				intervalHours: 24,
			},
			userStyle: {
				enabled: true,
				scope: {
					thinking: ['neckbeard', 'edgelord'],
					voice: ['storyteller'],
				},
				maxDirectiveBytes: 640,
				thinkingStyle: {
					depth: 'deep',
					skepticism: 'high',
				},
				writingVoice: {
					tone: 'dry technical',
					useContractions: true,
					useBullets: true,
					useEmoji: true,
					avoid: ['leverage', 'buzzword'],
				},
			},
		});

		await waitFor(() => {
			expect(screen.getByTestId('crew-fm-runtime-status').textContent).toContain(
				'CrewFlashMob runtime config saved.'
			);
		});

		// Save error surfaces cleanly
		updateFlashMobConfig.mockRejectedValueOnce(new Error('Disk read-only'));
		fireEvent.click(screen.getByTestId('crew-fm-runtime-save-btn'));
		await waitFor(() => {
			expect(screen.getByTestId('crew-fm-runtime-status').textContent).toContain('Disk read-only');
		});
	});

	it('does not resurrect a composer draft cleared while a custom directive save is in flight', async () => {
		let resolveSave: ((val: CrewSettings | null) => void) | null = null;
		updateSettings.mockImplementation(
			() =>
				new Promise<CrewSettings | null>((resolve) => {
					resolveSave = resolve;
				})
		);

		const initialDraft = {
			presetId: 'core-build' as const,
			personas: ['propellerhead', 'neckbeard'],
			autonomy: 'critical-only' as const,
			verificationMode: 'full_3_gate_flashmob' as const,
			expectedWaves: 1,
			targetMode: 'composer' as const,
			weightEstimate: {
				label: 'Estimated Relative Weight',
				relativeWeight: 2.0,
				weightTier: 'moderate' as const,
				confidence: 'heuristic_prior' as const,
				verificationMode: 'full_3_gate_flashmob' as const,
				verificationMultiplier: 1.35,
				expectedWaves: 1,
				waveMultiplier: 1.0,
				historicalMedianTokensPerSlice: null,
				personas: [],
				historicalCostBandNote: null,
				disclaimer: 'Prior estimate.',
			},
			preamble: '[CREW-DRAFT preset=core-build personas=propellerhead,neckbeard]',
			workspaceHash: 'ws-settings-save-1',
			generatedAtMs: Date.now(),
		};

		useCrewStore.setState({
			settings: makeSettings({ powerUserMode: true }),
			activeDraft: initialDraft,
			draftIntentSeq: 7,
		});

		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		const input = screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement;
		fireEvent.change(input, {
			target: { value: 'Use Crew skills {{personas}} with autonomy {{autonomy}}.' },
		});

		fireEvent.click(screen.getByTestId('crew-power-user-save-btn'));
		expect(updateSettings).toHaveBeenCalledTimes(1);

		// User clears the composer draft while the settings save is still pending
		useCrewStore.getState().clearActiveDraft();
		expect(useCrewStore.getState().activeDraft).toBeNull();

		// Persistence completes -> must NOT call requestDraftSquad or resurrect the cleared draft
		resolveSave?.(
			makeSettings({
				powerUserMode: true,
				customDraftDirectiveTemplate: 'Use Crew skills {{personas}} with autonomy {{autonomy}}.',
			})
		);

		await waitFor(() => {
			expect(screen.getByText(/Custom Crew directive saved/i)).toBeTruthy();
		});
		expect(requestDraftSquad).not.toHaveBeenCalled();
		expect(useCrewStore.getState().activeDraft).toBeNull();
	});
});
