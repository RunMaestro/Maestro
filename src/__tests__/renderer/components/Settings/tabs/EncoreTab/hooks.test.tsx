import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	useCueSettingsState,
	useDirectorNotesAgentState,
	useWakatimeSettingsState,
} from '../../../../../../renderer/components/Settings/tabs/EncoreTab/hooks';
import { DEFAULT_CUE_SETTINGS, getCueBoundaryPresetConfig } from '../../../../../../shared/cue';
import type { AgentConfig, DirectorNotesSettings } from '../../../../../../renderer/types';
import { useAgentConfiguration } from '../../../../../../renderer/hooks/agent/useAgentConfiguration';
import { cueService } from '../../../../../../renderer/services/cue';
import { captureException } from '../../../../../../renderer/utils/sentry';
import { parseBoundaryNumberInput } from '../../../../../../renderer/components/Settings/tabs/EncoreTab/utils';

vi.mock('../../../../../../renderer/utils/sentry', () => ({
	captureException: vi.fn(),
}));

vi.mock('../../../../../../renderer/services/cue', () => ({
	cueService: {
		getSettings: vi.fn(),
		saveSettings: vi.fn(),
	},
}));

vi.mock('../../../../../../renderer/components/Wizard/screens/AgentSelectionScreen', () => ({
	AGENT_TILES: [
		{ id: 'claude-code', name: 'Claude Code', supported: true },
		{ id: 'codex', name: 'Codex', supported: true },
		{ id: 'opencode', name: 'OpenCode', supported: true },
		{ id: 'gemini-cli', name: 'Gemini CLI', supported: false },
	],
}));

vi.mock('../../../../../../renderer/hooks/agent/useAgentConfiguration', () => ({
	useAgentConfiguration: vi.fn(),
}));

const detectedAgents: AgentConfig[] = [
	{
		id: 'claude-code',
		name: 'Claude Code',
		available: true,
		path: '/usr/local/bin/claude',
		hidden: false,
	},
	{
		id: 'codex',
		name: 'Codex',
		available: true,
		path: '/usr/local/bin/codex',
		hidden: false,
	},
];

async function flushPromises() {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0);
	});
}

function makeAgentConfiguration(overrides: Record<string, unknown> = {}) {
	return {
		detectedAgents,
		isDetecting: false,
		detectAgents: vi.fn(),
		selectedAgent: 'claude-code',
		setSelectedAgent: vi.fn(),
		handleAgentChange: vi.fn(),
		isConfigExpanded: false,
		toggleConfigExpanded: vi.fn(),
		customPath: '',
		setCustomPath: vi.fn(),
		customArgs: '',
		setCustomArgs: vi.fn(),
		customEnvVars: {},
		setCustomEnvVars: vi.fn(),
		enableMaestroP: false,
		setEnableMaestroP: vi.fn(),
		maestroPMode: 'dynamic',
		setMaestroPMode: vi.fn(),
		maestroPPath: '',
		setMaestroPPath: vi.fn(),
		agentConfig: {},
		setAgentConfig: vi.fn(),
		agentConfigRef: { current: {} },
		availableModels: [],
		loadingModels: false,
		refreshModels: vi.fn(),
		dynamicOptions: {},
		loadingDynamicOptions: false,
		refreshingAgent: false,
		refreshAgent: vi.fn(),
		sshRemotes: [],
		sshRemoteConfig: undefined,
		setSshRemoteConfig: vi.fn(),
		loadAgentConfig: vi.fn(),
		saveAgentConfig: vi.fn().mockResolvedValue(true),
		resetState: vi.fn(),
		hasCustomization: false,
		...overrides,
	} as any;
}

describe('EncoreTab hooks', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		vi.mocked(window.maestro.wakatime.checkCli).mockResolvedValue({ available: true });
		vi.mocked(window.maestro.wakatime.validateApiKey).mockResolvedValue({ valid: true });
		vi.mocked(cueService.getSettings).mockResolvedValue(DEFAULT_CUE_SETTINGS);
		vi.mocked(cueService.saveSettings).mockResolvedValue({ writtenRoots: ['/repo'] });
		vi.mocked(useAgentConfiguration).mockReturnValue(makeAgentConfiguration());
	});

	afterEach(() => {
		delete (window.maestro as { cuePolicy?: unknown }).cuePolicy;
		vi.useRealTimers();
	});

	describe('useWakatimeSettingsState', () => {
		it('checks CLI availability and retries once when unavailable', async () => {
			vi.mocked(window.maestro.wakatime.checkCli)
				.mockResolvedValueOnce({ available: false })
				.mockResolvedValueOnce({ available: true, version: '1.2.3' });

			const { result } = renderHook(() =>
				useWakatimeSettingsState({
					isOpen: true,
					wakatimeEnabled: true,
					wakatimeApiKey: '',
					setWakatimeApiKey: vi.fn(),
				})
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(result.current.wakatimeCliStatus).toEqual({ available: false });

			await act(async () => {
				await vi.advanceTimersByTimeAsync(3000);
			});

			expect(window.maestro.wakatime.checkCli).toHaveBeenCalledTimes(2);
			expect(result.current.wakatimeCliStatus).toEqual({ available: true, version: '1.2.3' });
		});

		it('cancels pending CLI retries on cleanup', async () => {
			vi.mocked(window.maestro.wakatime.checkCli).mockResolvedValue({ available: false });

			const { unmount } = renderHook(() =>
				useWakatimeSettingsState({
					isOpen: true,
					wakatimeEnabled: true,
					wakatimeApiKey: '',
					setWakatimeApiKey: vi.fn(),
				})
			);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			unmount();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(3000);
			});

			expect(window.maestro.wakatime.checkCli).toHaveBeenCalledTimes(1);
		});

		it('validates API keys and records success', async () => {
			vi.mocked(window.maestro.wakatime.validateApiKey).mockResolvedValue({ valid: true });
			const { result } = renderHook(() =>
				useWakatimeSettingsState({
					isOpen: true,
					wakatimeEnabled: true,
					wakatimeApiKey: 'waka_valid',
					setWakatimeApiKey: vi.fn(),
				})
			);

			act(() => {
				result.current.validateWakatimeApiKey();
			});
			expect(result.current.wakatimeKeyValidating).toBe(true);

			await flushPromises();
			expect(window.maestro.wakatime.validateApiKey).toHaveBeenCalledWith('waka_valid');
			expect(result.current.wakatimeKeyValidating).toBe(false);
			expect(result.current.wakatimeKeyValid).toBe(true);
		});

		it('ignores stale API key validation results after the key changes', async () => {
			let resolveValidation: (value: { valid: boolean }) => void;
			vi.mocked(window.maestro.wakatime.validateApiKey).mockReturnValue(
				new Promise((resolve) => {
					resolveValidation = resolve;
				})
			);
			let apiKey = 'waka_old';
			const setApiKey = vi.fn((value: string) => {
				apiKey = value;
			});
			const { result, rerender } = renderHook(
				({ keyValue }) =>
					useWakatimeSettingsState({
						isOpen: true,
						wakatimeEnabled: true,
						wakatimeApiKey: keyValue,
						setWakatimeApiKey: setApiKey,
					}),
				{ initialProps: { keyValue: apiKey } }
			);

			act(() => {
				result.current.validateWakatimeApiKey();
			});
			act(() => {
				result.current.handleWakatimeApiKeyChange('waka_new');
			});
			rerender({ keyValue: apiKey });

			await act(async () => {
				resolveValidation!({ valid: true });
				await vi.advanceTimersByTimeAsync(0);
			});

			expect(result.current.wakatimeKeyValid).toBeNull();
			expect(result.current.wakatimeKeyValidating).toBe(false);
		});
	});

	describe('useCueSettingsState', () => {
		it('loads Cue settings only when the tab is open and Cue is enabled', async () => {
			vi.mocked(cueService.getSettings).mockResolvedValue({ max_concurrent: 3 } as any);
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);

			await flushPromises();

			expect(result.current.cueSettingsLoaded).toBe(true);
			expect(cueService.getSettings).toHaveBeenCalledTimes(1);
			expect(result.current.cueSettings).toEqual({
				...DEFAULT_CUE_SETTINGS,
				max_concurrent: 3,
			});
			expect(result.current.cueQueueSizeStr).toBe(String(DEFAULT_CUE_SETTINGS.queue_size));
			expect(result.current.cueCommandLaneStr).toBe('');
		});

		it('shows a loaded command lane and saves an emptied field as an explicit 0', async () => {
			vi.mocked(cueService.getSettings).mockResolvedValue({
				...DEFAULT_CUE_SETTINGS,
				max_concurrent_commands: 6,
			});
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(result.current.cueCommandLaneStr).toBe('6');

			act(() => {
				result.current.handleCommandLaneChange('');
			});
			expect(result.current.cueCommandLaneStr).toBe('');
			expect(result.current.cueSettings.max_concurrent_commands).toBe(0);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.objectContaining({ max_concurrent_commands: 0 })
			);

			act(() => {
				result.current.handleCommandLaneChange('abc');
			});
			expect(result.current.cueSettings.max_concurrent_commands).toBe(0);
			act(() => {
				result.current.handleCommandLaneBlur();
			});
			expect(result.current.cueCommandLaneStr).toBe('');

			act(() => {
				result.current.handleCommandLaneChange('3');
			});
			expect(result.current.cueSettings.max_concurrent_commands).toBe(3);
		});

		it('skips Cue setting load while hidden or disabled', () => {
			renderHook(() => useCueSettingsState({ isOpen: false, maestroCueEnabled: true }));
			renderHook(() => useCueSettingsState({ isOpen: true, maestroCueEnabled: false }));

			expect(cueService.getSettings).not.toHaveBeenCalled();
		});

		it('debounces Cue saves and reports saved state', async () => {
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(result.current.cueSettingsLoaded).toBe(true);

			act(() => {
				result.current.handleMaxConcurrentChange('5');
			});

			expect(result.current.cueSettings.max_concurrent).toBe(5);
			expect(cueService.saveSettings).not.toHaveBeenCalled();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});

			expect(result.current.cueSettingsSaveState).toBe('saved');
			expect(cueService.saveSettings).toHaveBeenCalledWith({
				...DEFAULT_CUE_SETTINGS,
				max_concurrent: 5,
			});
		});

		it('flushes pending Cue saves when Settings closes before the debounce fires', async () => {
			const { result, rerender } = renderHook(
				({ isOpen, maestroCueEnabled }) => useCueSettingsState({ isOpen, maestroCueEnabled }),
				{ initialProps: { isOpen: true, maestroCueEnabled: true } }
			);
			await flushPromises();
			expect(result.current.cueSettingsLoaded).toBe(true);

			act(() => {
				result.current.handleMaxConcurrentChange('6');
			});
			expect(cueService.saveSettings).not.toHaveBeenCalled();

			rerender({ isOpen: false, maestroCueEnabled: true });
			await flushPromises();

			expect(cueService.saveSettings).toHaveBeenCalledTimes(1);
			expect(cueService.saveSettings).toHaveBeenCalledWith({
				...DEFAULT_CUE_SETTINGS,
				max_concurrent: 6,
			});

			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(cueService.saveSettings).toHaveBeenCalledTimes(1);
		});

		it('reports no-targets and error save states', async () => {
			vi.mocked(cueService.saveSettings).mockResolvedValueOnce({ writtenRoots: [] });
			const noTargets = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(noTargets.result.current.cueSettingsLoaded).toBe(true);

			act(() => {
				noTargets.result.current.handleTimeoutMinutesChange('45');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(noTargets.result.current.cueSettingsSaveState).toBe('no-targets');
			noTargets.unmount();

			vi.mocked(cueService.saveSettings).mockRejectedValueOnce(new Error('disk failed'));
			const failed = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(failed.result.current.cueSettingsLoaded).toBe(true);

			act(() => {
				failed.result.current.handleTimeoutOnFailChange('continue');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(failed.result.current.cueSettingsSaveState).toBe('error');
		});

		it('lets the queue size field clear while keeping numeric settings clamped', async () => {
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(result.current.cueSettingsLoaded).toBe(true);

			act(() => {
				result.current.handleQueueSizeChange('');
			});
			expect(result.current.cueQueueSizeStr).toBe('');
			expect(result.current.cueSettings.queue_size).toBe(0);

			act(() => {
				result.current.handleQueueSizeBlur();
			});
			expect(result.current.cueQueueSizeStr).toBe('0');

			act(() => {
				result.current.handleQueueSizeChange('12000');
			});
			expect(result.current.cueSettings.queue_size).toBe(10000);
		});

		it('retains failed clearKeys until a later save succeeds and lets a newer value supersede them', async () => {
			vi.mocked(cueService.getSettings).mockResolvedValue({
				...DEFAULT_CUE_SETTINGS,
				max_runs_per_hour: 120,
				max_global_concurrent: 8,
			});
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();

			// First clear fails to persist: token must be retained for retry.
			vi.mocked(cueService.saveSettings).mockRejectedValueOnce(new Error('disk failed'));
			act(() => {
				result.current.handleBoundaryNumberChange('max_runs_per_hour', '');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(result.current.cueSettingsSaveState).toBe('error');
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.not.objectContaining({ max_runs_per_hour: expect.anything() }),
				['max_runs_per_hour']
			);

			// Next unrelated save retries the pending clear and succeeds.
			vi.mocked(cueService.saveSettings).mockResolvedValueOnce({ writtenRoots: ['/repo'] });
			act(() => {
				result.current.handleTimeoutMinutesChange('45');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(result.current.cueSettingsSaveState).toBe('saved');
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.objectContaining({ timeout_minutes: 45 }),
				['max_runs_per_hour']
			);

			// Once acknowledged, subsequent saves do not re-send clearKeys.
			vi.mocked(cueService.saveSettings).mockResolvedValueOnce({ writtenRoots: ['/repo'] });
			act(() => {
				result.current.handleTimeoutMinutesChange('60');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(vi.mocked(cueService.saveSettings).mock.lastCall).toHaveLength(1);

			// Entering a new value while a clear save is in flight supersedes the pending clear.
			let rejectInFlight!: (err: Error) => void;
			vi.mocked(cueService.saveSettings).mockReturnValueOnce(
				new Promise((_resolve, reject) => {
					rejectInFlight = reject;
				})
			);
			act(() => {
				result.current.handleBoundaryNumberChange('max_global_concurrent', '');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.not.objectContaining({ max_global_concurrent: expect.anything() }),
				['max_global_concurrent']
			);

			act(() => {
				result.current.handleBoundaryNumberChange('max_global_concurrent', '6');
			});
			await act(async () => {
				rejectInFlight(new Error('transient io error'));
				await vi.advanceTimersByTimeAsync(0);
			});

			vi.mocked(cueService.saveSettings).mockResolvedValueOnce({ writtenRoots: ['/repo'] });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(vi.mocked(cueService.saveSettings).mock.lastCall).toHaveLength(1);
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.objectContaining({ max_global_concurrent: 6 })
			);
		});

		it('prevents clearing max_chain_runs while max_chain_depth exceeds 10 and clears error on fix or reset', async () => {
			vi.mocked(cueService.getSettings).mockResolvedValue({
				...DEFAULT_CUE_SETTINGS,
				max_chain_depth: 12,
				max_chain_runs: 50,
			});
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();

			act(() => {
				result.current.handleBoundaryNumberChange?.('max_chain_runs', '');
			});
			expect(result.current.boundaryError).toBe(
				'Max runs per chain is required while Max chain depth exceeds 10. Lower Max chain depth to 10 or less first.'
			);
			expect(result.current.cueSettings.max_chain_runs).toBe(50);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(cueService.saveSettings).not.toHaveBeenCalled();

			act(() => {
				result.current.handleBoundaryNumberBlur?.('max_chain_runs');
			});
			expect(result.current.boundaryStrings?.max_chain_runs).toBe('50');

			// Lowering depth to <= 10 clears the error and allows clearing max_chain_runs.
			act(() => {
				result.current.handleBoundaryNumberChange?.('max_chain_depth', '10');
			});
			expect(result.current.boundaryError).toBeNull();
			act(() => {
				result.current.handleBoundaryNumberChange?.('max_chain_runs', '');
			});
			expect(result.current.boundaryError).toBeNull();
			expect(result.current.cueSettings.max_chain_runs).toBeUndefined();

			// Reset to preset also clears the error.
			act(() => {
				result.current.handleBoundaryNumberChange?.('max_chain_depth', '12');
			});
			act(() => {
				result.current.handleBoundaryNumberChange?.('max_chain_runs', '');
			});
			expect(result.current.boundaryError).not.toBeNull();
			act(() => {
				result.current.handleResetBoundaryLimits?.();
			});
			expect(result.current.boundaryError).toBeNull();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.not.objectContaining({
					max_chain_depth: expect.anything(),
					max_chain_runs: expect.anything(),
				}),
				expect.arrayContaining(['max_chain_depth', 'max_chain_runs'])
			);
		});

		it('reports unexpected getPreset and setPreset failures to Sentry but not enterprise ceiling guards', async () => {
			const getPreset = vi.fn().mockRejectedValueOnce(new Error('ipc down'));
			const setPreset = vi.fn();
			(window.maestro as { cuePolicy?: unknown }).cuePolicy = { getPreset, setPreset };

			const failedLoad = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();
			expect(failedLoad.result.current.presetError).toBe('ipc down');
			expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
				extra: { context: 'EncoreTab.getCuePreset' },
			});
			failedLoad.unmount();

			vi.mocked(captureException).mockClear();
			getPreset.mockResolvedValueOnce({
				preset: 'balanced',
				config: getCueBoundaryPresetConfig('balanced'),
				enterpriseMaxPreset: 'balanced',
				managedPolicyRevision: 'rev-1',
			});
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();

			// Client-side enterprise ceiling guard sets presetError without Sentry noise.
			await act(async () => {
				await result.current.handlePresetChange?.('power-user');
			});
			expect(result.current.presetError).toContain('"balanced"');
			expect(setPreset).not.toHaveBeenCalled();
			expect(captureException).not.toHaveBeenCalled();

			// Unexpected setPreset rejection reports to Sentry and sets presetError.
			setPreset.mockRejectedValueOnce(new Error('write denied'));
			await act(async () => {
				await result.current.handlePresetChange?.('strict');
			});
			expect(result.current.presetError).toBe('write denied');
			expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
				extra: { context: 'EncoreTab.setCuePreset' },
			});
		});

		it('clamps susfactor_max_chars to 100000', () => {
			expect(parseBoundaryNumberInput('susfactor_max_chars', '200000')).toBe(100_000);
		});

		it('discards stale pre-reload clear tokens on Settings reopen and skips overwriting newer edits', async () => {
			vi.mocked(cueService.getSettings).mockResolvedValue({
				...DEFAULT_CUE_SETTINGS,
				max_cost_usd_per_day: 50,
			});
			const { result, rerender } = renderHook(
				({ isOpen }) => useCueSettingsState({ isOpen, maestroCueEnabled: true }),
				{ initialProps: { isOpen: true } }
			);
			await flushPromises();
			expect(result.current.cueSettings.max_cost_usd_per_day).toBe(50);

			// Clear max_cost_usd_per_day while save fails once.
			vi.mocked(cueService.saveSettings).mockRejectedValueOnce(new Error('disk failed'));
			act(() => {
				result.current.handleBoundaryNumberChange?.('max_cost_usd_per_day', '');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(result.current.cueSettingsSaveState).toBe('error');

			// Reopen Settings so getSettings reloads the persisted 50 value.
			rerender({ isOpen: false });
			rerender({ isOpen: true });
			await flushPromises();
			expect(result.current.cueSettings.max_cost_usd_per_day).toBe(50);
			expect(result.current.cueSettingsSaveState).toBe('idle');

			// Unrelated edit must preserve max_cost_usd_per_day: 50 and send no clearKeys.
			vi.mocked(cueService.saveSettings).mockClear();
			vi.mocked(cueService.saveSettings).mockResolvedValueOnce({ writtenRoots: ['/repo'] });
			act(() => {
				result.current.handleQueueSizeChange('256');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(vi.mocked(cueService.saveSettings).mock.lastCall).toHaveLength(1);
			expect(cueService.saveSettings).toHaveBeenLastCalledWith(
				expect.objectContaining({
					max_cost_usd_per_day: 50,
					queue_size: 256,
				})
			);

			// Also verify an edit made while getSettings() is in flight is not overwritten.
			let resolveReload!: (settings: typeof DEFAULT_CUE_SETTINGS) => void;
			vi.mocked(cueService.getSettings).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveReload = resolve;
				})
			);
			rerender({ isOpen: false });
			rerender({ isOpen: true });
			act(() => {
				result.current.handleQueueSizeChange('128');
			});
			await act(async () => {
				resolveReload({ ...DEFAULT_CUE_SETTINGS, max_cost_usd_per_day: 50, queue_size: 512 });
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(result.current.cueSettings.queue_size).toBe(128);
		});

		it('does not let an older slow save rejection overwrite a newer saved status', async () => {
			const { result } = renderHook(() =>
				useCueSettingsState({ isOpen: true, maestroCueEnabled: true })
			);
			await flushPromises();

			let rejectFirst!: (err: Error) => void;
			let resolveSecond!: (value: { writtenRoots: string[] }) => void;
			vi.mocked(cueService.saveSettings)
				.mockReturnValueOnce(
					new Promise((_resolve, reject) => {
						rejectFirst = reject;
					})
				)
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveSecond = resolve;
					})
				);

			act(() => {
				result.current.handleTimeoutMinutesChange('45');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(result.current.cueSettingsSaveState).toBe('saving');

			act(() => {
				result.current.handleTimeoutMinutesChange('60');
			});
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(result.current.cueSettingsSaveState).toBe('saving');

			await act(async () => {
				resolveSecond({ writtenRoots: ['/repo'] });
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(result.current.cueSettingsSaveState).toBe('saved');

			await act(async () => {
				rejectFirst(new Error('stale write timeout'));
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(result.current.cueSettingsSaveState).toBe('saved');
			expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
				extra: { context: 'EncoreTab.saveCueSettings' },
			});
		});
	});

	describe('useDirectorNotesAgentState', () => {
		const directorNotesSettings: DirectorNotesSettings = {
			provider: 'claude-code',
			defaultLookbackDays: 7,
		};

		it('filters detected supported agents into available tiles', () => {
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({
					detectedAgents: [
						...detectedAgents,
						{ id: 'opencode', name: 'OpenCode', available: false, hidden: false },
					],
				})
			);

			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings,
					setDirectorNotesSettings: vi.fn(),
				})
			);

			expect(result.current.availableTiles.map((tile) => tile.id)).toEqual([
				'claude-code',
				'codex',
				'opencode',
			]);
			expect(result.current.selectedAgentConfig?.id).toBe('claude-code');
			expect(result.current.selectedTile?.name).toBe('Claude Code');
		});

		it('resets custom config when the synopsis provider changes', () => {
			const handleAgentChange = vi.fn();
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({ handleAgentChange })
			);
			const setDirectorNotesSettings = vi.fn();
			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings: {
						...directorNotesSettings,
						customPath: '/custom/claude',
						customArgs: '--verbose',
						customEnvVars: { FOO: 'bar' },
					},
					setDirectorNotesSettings,
				})
			);

			act(() => {
				result.current.handleAgentChange('codex');
			});

			expect(setDirectorNotesSettings).toHaveBeenCalledWith({
				provider: 'codex',
				defaultLookbackDays: 7,
				customPath: undefined,
				customArgs: undefined,
				customEnvVars: undefined,
			});
			expect(handleAgentChange).toHaveBeenCalledWith('codex');
		});

		it('persists custom path, args, and env vars on blur', () => {
			const setDirectorNotesSettings = vi.fn();
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({
					customPath: '/custom/claude',
					customArgs: '--print',
					customEnvVars: { NODE_ENV: 'test' },
				})
			);
			// The env draft is the saved record (seeded on open), not a stale closure
			// over the shared hook's state, so an explicit {} survives a blur.
			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings: { ...directorNotesSettings, customEnvVars: { NODE_ENV: 'test' } },
					setDirectorNotesSettings,
				})
			);

			act(() => {
				result.current.persistCustomConfig();
			});

			expect(setDirectorNotesSettings).toHaveBeenCalledWith({
				provider: 'claude-code',
				defaultLookbackDays: 7,
				customPath: '/custom/claude',
				customArgs: '--print',
				customEnvVars: { NODE_ENV: 'test' },
			});
		});

		it('ignores a non-string argument such as a blur event (MAESTRO-11C)', () => {
			const setDirectorNotesSettings = vi.fn();
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({
					customPath: '/custom/claude',
					customArgs: '--print',
					customEnvVars: {},
				})
			);
			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings,
					setDirectorNotesSettings,
				})
			);

			const focusEvent = new FocusEvent('blur');
			act(() => {
				(result.current.persistCustomConfig as (value?: unknown) => void)(focusEvent);
			});

			const saved = setDirectorNotesSettings.mock.calls[0][0];
			expect(saved.customPath).toBe('/custom/claude');
			// The settings write crosses IPC, so the value must survive structured cloning.
			expect(() => structuredClone(saved)).not.toThrow();
		});

		it('wires env var and agent config callbacks to the shared configuration hook', async () => {
			const setCustomEnvVars = vi.fn();
			const setAgentConfig = vi.fn();
			const saveAgentConfig = vi.fn().mockResolvedValue(true);
			const agentConfigRef = { current: {} };
			const setDirectorNotesSettings = vi.fn();
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({
					customEnvVars: { OLD_KEY: 'old' },
					setCustomEnvVars,
					agentConfig: { model: 'old-model' },
					setAgentConfig,
					agentConfigRef,
					saveAgentConfig,
				})
			);
			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings: { ...directorNotesSettings, customEnvVars: { OLD_KEY: 'old' } },
					setDirectorNotesSettings,
				})
			);
			setCustomEnvVars.mockClear();

			act(() => {
				result.current.handleEnvVarKeyChange('OLD_KEY', 'NEW_KEY', 'value');
				result.current.handleEnvVarValueChange('FOO', 'bar');
				result.current.handleEnvVarRemove('OLD_KEY');
				result.current.handleEnvVarAdd();
				result.current.handleConfigChange('model', 'new-model');
			});
			await act(async () => {
				await result.current.handleConfigBlur();
			});

			// Each edit builds on the previous one within the same event (no stale closure).
			expect(setCustomEnvVars.mock.calls.map(([vars]) => vars)).toEqual([
				{ NEW_KEY: 'value' },
				{ NEW_KEY: 'value', FOO: 'bar' },
				{ NEW_KEY: 'value', FOO: 'bar' },
				{ NEW_KEY: 'value', FOO: 'bar', '': '' },
			]);
			// Removing a row persists at once.
			expect(setDirectorNotesSettings).toHaveBeenCalledWith(
				expect.objectContaining({ customEnvVars: { NEW_KEY: 'value', FOO: 'bar' } })
			);
			expect(setAgentConfig).toHaveBeenCalledWith({ model: 'new-model' });
			expect(agentConfigRef.current).toEqual({ model: 'new-model' });
			expect(saveAgentConfig).toHaveBeenCalledWith('claude-code');
		});

		it('keeps a single unnamed row when Add is pressed twice', () => {
			const setCustomEnvVars = vi.fn();
			vi.mocked(useAgentConfiguration).mockReturnValue(
				makeAgentConfiguration({
					customEnvVars: { FOO: 'bar', '': '' },
					setCustomEnvVars,
				})
			);
			const { result } = renderHook(() =>
				useDirectorNotesAgentState({
					isOpen: true,
					directorNotesEnabled: true,
					directorNotesSettings: {
						...directorNotesSettings,
						customEnvVars: { FOO: 'bar', '': '' },
					},
					setDirectorNotesSettings: vi.fn(),
				})
			);
			setCustomEnvVars.mockClear();

			act(() => {
				result.current.handleEnvVarAdd();
			});

			expect(setCustomEnvVars).toHaveBeenCalledWith({ FOO: 'bar', '': '' });
		});
	});
});
