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
		sanitizedShareMode: false,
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

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(window.maestro.crew.getFlashMobConfig).mockResolvedValue(makeFlashMobConfig());
		vi.mocked(window.maestro.crew.updateFlashMobConfig).mockResolvedValue(makeFlashMobConfig());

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

	it('updates scope, banter, AI polish, CLI provider, status bar, and runs Chaos Drill with BULLETPROOF/FAULT receipts', async () => {
		const passReport: CrewChaosDrillReport = {
			passed: true,
			summary: 'All 5 floors verified.',
			durationMs: 14,
			checks: [{ id: 'f1', label: 'Floor 1', passed: true, detail: 'ok' }],
		};
		runChaosDrill.mockImplementation(async () => {
			useCrewStore.setState({ chaosDrillReport: passReport });
			return passReport;
		});

		const { rerender } = render(<CrewSettingsSection theme={mockTheme} isOpen />);
		expect(loadSettings).toHaveBeenCalledTimes(1);
		expect(loadPosture).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('crew-settings-workspace-scope-all'));
		expect(updateSettings).toHaveBeenCalledWith({ workspaceScope: 'all' });

		fireEvent.click(screen.getByTestId('crew-settings-banter-level-unhinged-lite'));
		expect(updateSettings).toHaveBeenCalledWith({ defaultBanterLevel: 'unhinged-lite' });

		fireEvent.click(screen.getByRole('switch', { name: /Enable opt-in AI spotlight/i }));
		expect(updateSettings).toHaveBeenCalledWith({ spotlightAiPolishEnabled: true });

		fireEvent.click(screen.getByRole('switch', { name: /Show ambient Crew footer trigger/i }));
		expect(updateSettings).toHaveBeenCalledWith({ showLiveStatusBarChip: false });

		fireEvent.click(screen.getByRole('switch', { name: /Sanitized Share Mode/i }));
		expect(updateSettings).toHaveBeenCalledWith({ sanitizedShareMode: true });

		fireEvent.change(screen.getByTestId('crew-settings-cli-provider-select'), {
			target: { value: 'claude-code' },
		});
		expect(updateSettings).toHaveBeenCalledWith({ spotlightProvider: 'claude-code' });

		fireEvent.click(screen.getByTestId('crew-settings-chaos-drill-btn'));
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-settings-chaos-receipt').textContent).toContain(
					'BULLETPROOF'
				);
			},
			{ interval: 5 }
		);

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

	it('probes loopback local inference, discards delayed stale probe after protocol switch, and surfaces non-loopback save errors', async () => {
		let resolveOllamaProbe: ((res: CrewLocalInferenceProbeResult) => void) | null = null;
		probeLocalInference
			.mockImplementationOnce(
				() =>
					new Promise<CrewLocalInferenceProbeResult>((resolve) => {
						resolveOllamaProbe = resolve;
					})
			)
			.mockImplementationOnce(async (req) => {
				const probeResult: CrewLocalInferenceProbeResult = {
					reachable: true,
					protocol: req?.protocol ?? 'openai_compatible',
					endpoint: req?.endpoint ?? 'http://127.0.0.1:1234',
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

		// Start Ollama probe, then immediately switch to OpenAI-compatible
		fireEvent.click(screen.getByTestId('crew-settings-local-probe-btn'));
		updateSettings.mockClear();
		fireEvent.click(screen.getByTestId('crew-settings-local-protocol-openai_compatible'));
		expect(screen.queryByTestId('crew-settings-local-probe-status')).toBeNull();

		// Delayed Ollama probe resolves -> must NOT overwrite OpenAI-compatible settings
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

		// Fresh OpenAI-compatible probe succeeds
		fireEvent.click(screen.getByTestId('crew-settings-local-probe-btn'));
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-settings-local-probe-status').textContent).toContain(
					'Connected (openai_compatible)'
				);
			},
			{ interval: 5 }
		);

		// Invalid non-loopback endpoint still displays localSaveError alongside populated probe status
		updateSettings.mockResolvedValueOnce(null);
		const endpointInput = screen.getByTestId('crew-settings-local-endpoint');
		fireEvent.change(endpointInput, { target: { value: 'https://remote.example.com:11434' } });
		fireEvent.blur(endpointInput);
		await waitFor(
			() => {
				expect(screen.getByTestId('crew-settings-local-save-error').textContent).toContain(
					'loopback URL'
				);
			},
			{ interval: 5 }
		);
	});

	it('validates Power User directive guardrails, preserves unsaved draft across toggles/failed resets, and does not resurrect cleared activeDraft', async () => {
		useCrewStore.setState({
			settings: makeSettings({ powerUserMode: true, showLiveStatusBarChip: true }),
		});
		render(<CrewSettingsSection theme={mockTheme} isOpen />);

		const input = screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement;
		fireEvent.change(input, { target: { value: 'Invalid directive missing personas' } });
		expect(screen.getByTestId('crew-power-user-guardrail-errors')).toBeTruthy();
		expect((screen.getByTestId('crew-power-user-save-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		const validDraft = 'Use Crew {{personas}} lazily with {{autonomy}}.';
		fireEvent.change(input, { target: { value: validDraft } });

		// Toggling unrelated setting preserves unsaved promptDraft
		fireEvent.click(screen.getByRole('switch', { name: /Show ambient Crew footer trigger/i }));
		await waitFor(
			() => expect(useCrewStore.getState().settings?.showLiveStatusBarChip).toBe(false),
			{ interval: 5 }
		);
		expect((screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement).value).toBe(
			validDraft
		);

		// Failed reset surfaces error without wiping draft
		updateSettings.mockResolvedValueOnce(null);
		fireEvent.click(screen.getByTestId('crew-power-user-reset-btn'));
		await waitFor(
			() => expect(screen.getByText(/Could not reset Crew prompt template/i)).toBeTruthy(),
			{ interval: 5 }
		);
		expect((screen.getByTestId('crew-power-user-prompt-input') as HTMLTextAreaElement).value).toBe(
			validDraft
		);

		// Saving directive while user clears activeDraft must NOT resurrect activeDraft
		let resolveSave: ((val: CrewSettings | null) => void) | null = null;
		updateSettings.mockImplementationOnce(
			() =>
				new Promise<CrewSettings | null>((resolve) => {
					resolveSave = resolve;
				})
		);
		useCrewStore.setState({
			activeDraft: {
				presetId: 'core-build',
				personas: ['propellerhead', 'neckbeard'],
				autonomy: 'critical-only',
				verificationMode: 'full_3_gate_flashmob',
				expectedWaves: 1,
				targetMode: 'composer',
				weightEstimate: {
					label: 'Estimated Relative Weight',
					relativeWeight: 2.0,
					weightTier: 'moderate',
					confidence: 'heuristic_prior',
					verificationMode: 'full_3_gate_flashmob',
					verificationMultiplier: 1.35,
					expectedWaves: 1,
					waveMultiplier: 1.0,
					historicalMedianTokensPerSlice: null,
					personas: [],
					historicalCostBandNote: null,
					disclaimer: 'Prior estimate.',
				},
				preamble: '[CREW-DRAFT preset=core-build]',
				workspaceHash: 'ws-settings-save-1',
				generatedAtMs: Date.now(),
			},
			draftIntentSeq: 7,
		});

		fireEvent.click(screen.getByTestId('crew-power-user-save-btn'));
		useCrewStore.getState().clearActiveDraft();
		resolveSave?.(makeSettings({ powerUserMode: true, customDraftDirectiveTemplate: validDraft }));

		await waitFor(() => expect(screen.getByText(/Custom Crew directive saved/i)).toBeTruthy(), {
			interval: 5,
		});
		expect(requestDraftSquad).not.toHaveBeenCalled();
		expect(useCrewStore.getState().activeDraft).toBeNull();
	});

	it('loads CrewFlashMob runtime config, enforces bounds, preserves custom persona scopes, and handles save errors', async () => {
		const initialConfig = makeFlashMobConfig({
			enclaveBlockedAutoUpdate: true,
			userStyle: {
				schemaVersion: 1,
				enabled: true,
				scope: { thinking: ['neckbeard', 'edgelord'], voice: ['storyteller'] },
				maxDirectiveBytes: 512,
				thinkingStyle: { depth: 'deep', skepticism: 'high', heuristics: ['measure-first'] },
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

		const getFlashMobConfig = vi.mocked(window.maestro.crew.getFlashMobConfig);
		const updateFlashMobConfig = vi.mocked(window.maestro.crew.updateFlashMobConfig);
		getFlashMobConfig.mockResolvedValueOnce(initialConfig);
		updateFlashMobConfig.mockImplementationOnce(async (patch: CrewFlashMobRuntimeConfigPatch) => ({
			...initialConfig,
			turnCap: { ...initialConfig.turnCap, ...(patch.turnCap ?? {}) },
			autoUpdate: { ...initialConfig.autoUpdate, ...(patch.autoUpdate ?? {}) },
			userStyle: {
				...initialConfig.userStyle,
				...(patch.userStyle?.enabled !== undefined ? { enabled: patch.userStyle.enabled } : {}),
				...(patch.userStyle?.maxDirectiveBytes !== undefined
					? { maxDirectiveBytes: patch.userStyle.maxDirectiveBytes }
					: {}),
				scope: { ...initialConfig.userStyle.scope, ...(patch.userStyle?.scope ?? {}) },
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

		render(<CrewSettingsSection theme={mockTheme} isOpen />);
		await waitFor(() => expect(getFlashMobConfig).toHaveBeenCalledTimes(1), { interval: 5 });

		fireEvent.click(screen.getByTestId('crew-fm-runtime-toggle'));
		expect(screen.getByTestId('crew-fm-autoupdate-enclave-notice').textContent).toContain(
			'Blocked by CREW_ENCLAVE / offline policy'
		);
		expect(screen.getByTestId('crew-fm-style-thinking-custom-note').textContent).toContain(
			'neckbeard, edgelord'
		);

		// Out-of-bounds value blocks saving
		fireEvent.change(screen.getByTestId('crew-fm-turncap-timeout'), { target: { value: '999' } });
		expect(screen.getByTestId('crew-fm-runtime-validation-errors').textContent).toContain(
			'Prompt timeout (s)'
		);
		expect((screen.getByTestId('crew-fm-runtime-save-btn') as HTMLButtonElement).disabled).toBe(
			true
		);

		// Valid edits persist cleanly with custom persona scopes preserved
		fireEvent.change(screen.getByTestId('crew-fm-turncap-timeout'), { target: { value: '120' } });
		fireEvent.change(screen.getByTestId('crew-fm-turncap-raise-step'), { target: { value: '25' } });
		fireEvent.change(screen.getByTestId('crew-fm-turncap-max-cap'), { target: { value: '300' } });
		fireEvent.click(screen.getByTestId('crew-fm-turncap-default-quit'));
		fireEvent.change(screen.getByTestId('crew-fm-style-tone'), {
			target: { value: 'dry technical' },
		});
		fireEvent.click(screen.getByTestId('crew-fm-runtime-save-btn'));

		await waitFor(() => expect(updateFlashMobConfig).toHaveBeenCalledTimes(1), { interval: 5 });
		expect(updateFlashMobConfig).toHaveBeenCalledWith(
			expect.objectContaining({
				turnCap: expect.objectContaining({ default_quit: true, promptTimeoutSeconds: 120 }),
				userStyle: expect.objectContaining({
					scope: { thinking: ['neckbeard', 'edgelord'], voice: ['storyteller'] },
				}),
			})
		);
		await waitFor(
			() =>
				expect(screen.getByTestId('crew-fm-runtime-status').textContent).toContain(
					'CrewFlashMob runtime config saved.'
				),
			{ interval: 5 }
		);

		// Save error surfaces cleanly
		updateFlashMobConfig.mockRejectedValueOnce(new Error('Disk read-only'));
		fireEvent.click(screen.getByTestId('crew-fm-runtime-save-btn'));
		await waitFor(
			() =>
				expect(screen.getByTestId('crew-fm-runtime-status').textContent).toContain(
					'Disk read-only'
				),
			{ interval: 5 }
		);
	});
});
