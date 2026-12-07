import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	DEFAULT_CUE_SETTINGS,
	getCueBoundaryPresetConfig,
	type ClearableCueSettingKey,
	type CueBoundaryPreset,
	type CueConcreteBoundaryPreset,
	type CueSettings,
	type CueSusFactorFailMode,
} from '../../../../../../shared/cue';
import type { CuePresetState } from '../../../../../../main/cue/policy/cue-policy-service';
import { cueService } from '../../../../../services/cue';
import { captureException } from '../../../../../utils/sentry';
import { useDebouncedCallback } from '../../../../../hooks/utils/useThrottle';
import type { CueSettingsState } from '../types';
import {
	CUE_BOUNDARY_NUMBER_KEYS,
	boundaryNumberStringsFromSettings,
	commandLaneInputText,
	countCustomBoundaryLimits,
	mergeCueSettings,
	parseBoundaryNumberInput,
	parseCommandLaneInput,
	parseMaxConcurrentInput,
	parseQueueSizeInput,
	parseTimeoutMinutesInput,
	type CueBoundaryNumberKey,
	type CueBoundaryStringMap,
} from '../utils';

interface UseCueSettingsStateOptions {
	isOpen: boolean;
	maestroCueEnabled: boolean;
}

const PRESET_ORDER: Record<CueConcreteBoundaryPreset, number> = {
	strict: 0,
	balanced: 1,
	'power-user': 2,
};

export function useCueSettingsState({
	isOpen,
	maestroCueEnabled,
}: UseCueSettingsStateOptions): CueSettingsState {
	const [cueSettings, setCueSettings] = useState<CueSettings>({ ...DEFAULT_CUE_SETTINGS });
	const [cueSettingsLoaded, setCueSettingsLoaded] = useState(false);
	const [cueSettingsSaveState, setCueSettingsSaveState] =
		useState<CueSettingsState['cueSettingsSaveState']>('idle');
	const [cueQueueSizeStr, setCueQueueSizeStr] = useState(String(DEFAULT_CUE_SETTINGS.queue_size));
	// Empty is a real value here: it means "off" (commands share the Max
	// Concurrent Runs slots), so the field keeps its own text like queue size.
	const [cueCommandLaneStr, setCueCommandLaneStr] = useState('');
	const [boundaryStrings, setBoundaryStrings] = useState<CueBoundaryStringMap>(() =>
		boundaryNumberStringsFromSettings(DEFAULT_CUE_SETTINGS)
	);
	const [boundaryError, setBoundaryError] = useState<string | null>(null);
	const [presetState, setPresetState] = useState<CuePresetState | null>(null);
	const [presetSaving, setPresetSaving] = useState(false);
	const [presetError, setPresetError] = useState<string | null>(null);

	const pendingCueSettingsRef = useRef<CueSettings | null>(null);
	const pendingClearTokensRef = useRef<Map<ClearableCueSettingKey, number>>(new Map());
	const mutationSeqRef = useRef(0);
	const saveSeqRef = useRef(0);

	useEffect(() => {
		if (!isOpen || !maestroCueEnabled) return;
		let cancelled = false;
		const loadSeq = mutationSeqRef.current;
		cueService
			.getSettings()
			.then((settings) => {
				if (cancelled || mutationSeqRef.current > loadSeq) return;
				for (const [key, token] of pendingClearTokensRef.current.entries()) {
					if (token <= loadSeq) {
						pendingClearTokensRef.current.delete(key);
					}
				}
				pendingCueSettingsRef.current = null;
				saveSeqRef.current += 1;
				setCueSettingsSaveState('idle');
				setBoundaryError(null);
				const merged = mergeCueSettings(settings);
				setCueSettings(merged);
				setCueQueueSizeStr(String(merged.queue_size));
				setCueCommandLaneStr(commandLaneInputText(merged));
				setBoundaryStrings(boundaryNumberStringsFromSettings(merged));
			})
			.finally(() => {
				if (!cancelled) setCueSettingsLoaded(true);
			});

		const cuePolicyApi = window.maestro?.cuePolicy;
		if (cuePolicyApi?.getPreset) {
			cuePolicyApi
				.getPreset()
				.then((state) => {
					if (!cancelled) {
						setPresetState(state);
						setPresetError(null);
					}
				})
				.catch((err: unknown) => {
					captureException(err instanceof Error ? err : new Error(String(err)), {
						extra: { context: 'EncoreTab.getCuePreset' },
					});
					if (!cancelled) {
						setPresetError(err instanceof Error ? err.message : 'Could not load safety preset.');
					}
				});
		}

		return () => {
			cancelled = true;
		};
	}, [isOpen, maestroCueEnabled]);

	const persistCueSettings = useCallback(
		(
			next: CueSettings,
			dispatchedClears: ReadonlyArray<readonly [ClearableCueSettingKey, number]> = []
		) => {
			const seq = ++saveSeqRef.current;
			setCueSettingsSaveState('saving');
			const clearKeys = dispatchedClears.map(([key]) => key);
			const savePromise =
				clearKeys.length > 0
					? cueService.saveSettings(next, clearKeys)
					: cueService.saveSettings(next);
			savePromise
				.then((result) => {
					for (const [key, token] of dispatchedClears) {
						if (pendingClearTokensRef.current.get(key) === token) {
							pendingClearTokensRef.current.delete(key);
						}
					}
					if (seq === saveSeqRef.current) {
						setCueSettingsSaveState(result.writtenRoots.length === 0 ? 'no-targets' : 'saved');
					}
				})
				.catch((err: unknown) => {
					if (seq === saveSeqRef.current) {
						setCueSettingsSaveState('error');
					}
					captureException(err instanceof Error ? err : new Error(String(err)), {
						extra: { context: 'EncoreTab.saveCueSettings' },
					});
				});
		},
		[]
	);
	const persistDebouncedCueSettings = useCallback(
		(next: CueSettings) => {
			const dispatchedClears = Array.from(pendingClearTokensRef.current.entries());
			if (pendingCueSettingsRef.current === next) {
				pendingCueSettingsRef.current = null;
			}
			persistCueSettings(next, dispatchedClears);
		},
		[persistCueSettings]
	);
	const {
		debouncedCallback: debouncedPersistCueSettings,
		cancel: cancelDebouncedPersistCueSettings,
	} = useDebouncedCallback(persistDebouncedCueSettings as (...args: unknown[]) => void, 400);
	const flushPendingCueSettings = useCallback(() => {
		const pendingCueSettings = pendingCueSettingsRef.current;
		if (!pendingCueSettings) return;
		const dispatchedClears = Array.from(pendingClearTokensRef.current.entries());
		pendingCueSettingsRef.current = null;
		cancelDebouncedPersistCueSettings();
		persistCueSettings(pendingCueSettings, dispatchedClears);
	}, [cancelDebouncedPersistCueSettings, persistCueSettings]);

	useEffect(() => {
		if (isOpen && maestroCueEnabled) return;
		flushPendingCueSettings();
	}, [flushPendingCueSettings, isOpen, maestroCueEnabled]);

	useEffect(() => {
		return () => {
			flushPendingCueSettings();
		};
	}, [flushPendingCueSettings]);

	const applyCueSettingsMutation = useCallback(
		(patch: Partial<CueSettings>, clearKeys: readonly ClearableCueSettingKey[] = []) => {
			const mutationToken = ++mutationSeqRef.current;
			for (const key of Object.keys(patch) as Array<keyof CueSettings>) {
				if (patch[key] !== undefined) {
					pendingClearTokensRef.current.delete(key as ClearableCueSettingKey);
				}
			}
			for (const key of clearKeys) {
				pendingClearTokensRef.current.set(key, mutationToken);
			}
			setCueSettings((prev) => {
				const next: CueSettings = { ...prev, ...patch };
				const nextRecord = next as unknown as Record<string, unknown>;
				for (const key of clearKeys) {
					delete nextRecord[key];
				}
				pendingCueSettingsRef.current = next;
				debouncedPersistCueSettings(next);
				return next;
			});
		},
		[debouncedPersistCueSettings]
	);

	const updateCueSettings = useCallback(
		(patch: Partial<CueSettings>) => {
			applyCueSettingsMutation(patch);
		},
		[applyCueSettingsMutation]
	);

	const handleTimeoutMinutesChange = (value: string) => {
		updateCueSettings({ timeout_minutes: parseTimeoutMinutesInput(value) });
	};

	const handleTimeoutOnFailChange = (value: CueSettings['timeout_on_fail']) => {
		updateCueSettings({ timeout_on_fail: value });
	};

	const handleMaxConcurrentChange = (value: string) => {
		updateCueSettings({ max_concurrent: parseMaxConcurrentInput(value) });
	};

	const handleQueueSizeChange = (value: string) => {
		setCueQueueSizeStr(value);
		const queueSize = parseQueueSizeInput(value);
		if (queueSize !== null) {
			updateCueSettings({ queue_size: queueSize });
		}
	};

	const handleQueueSizeBlur = () => {
		setCueQueueSizeStr(String(cueSettings.queue_size));
	};

	const handleCommandLaneChange = (value: string) => {
		setCueCommandLaneStr(value);
		const cap = parseCommandLaneInput(value);
		if (cap !== null) {
			updateCueSettings({ max_concurrent_commands: cap });
		}
	};

	const handleCommandLaneBlur = () => {
		setCueCommandLaneStr(commandLaneInputText(cueSettings));
	};

	const handlePresetChange = useCallback(
		async (nextPreset: CueBoundaryPreset) => {
			const cuePolicyApi = window.maestro?.cuePolicy;
			if (!cuePolicyApi?.setPreset) return;
			const enterpriseMax = presetState?.enterpriseMaxPreset ?? 'power-user';
			const hasCeiling = presetState?.managedPolicyRevision != null;
			if (
				hasCeiling &&
				nextPreset !== 'custom' &&
				PRESET_ORDER[nextPreset] > PRESET_ORDER[enterpriseMax]
			) {
				setPresetError(`Organization policy caps Cue boundary presets at "${enterpriseMax}".`);
				return;
			}
			setPresetSaving(true);
			setPresetError(null);
			try {
				const updated = await cuePolicyApi.setPreset(nextPreset);
				setPresetState(updated);
			} catch (err: unknown) {
				setPresetError(err instanceof Error ? err.message : 'Could not update safety preset.');
				captureException(err instanceof Error ? err : new Error(String(err)), {
					extra: { context: 'EncoreTab.setCuePreset' },
				});
			} finally {
				setPresetSaving(false);
			}
		},
		[presetState?.enterpriseMaxPreset, presetState?.managedPolicyRevision]
	);

	const handleBoundaryNumberChange = useCallback(
		(key: CueBoundaryNumberKey, value: string) => {
			setBoundaryStrings((prev) => ({ ...prev, [key]: value }));
			const parsed = parseBoundaryNumberInput(key, value);
			if (parsed === 'invalid') return;
			if (parsed === 'clear') {
				if (
					key === 'max_chain_runs' &&
					cueSettings.max_chain_depth !== undefined &&
					cueSettings.max_chain_depth > 10
				) {
					setBoundaryError(
						'Max runs per chain is required while Max chain depth exceeds 10. Lower Max chain depth to 10 or less first.'
					);
					return;
				}
				if (key === 'max_chain_depth' || key === 'max_chain_runs') {
					setBoundaryError(null);
				}
				applyCueSettingsMutation({}, [key]);
				return;
			}
			if (key === 'max_chain_runs' || (key === 'max_chain_depth' && parsed <= 10)) {
				setBoundaryError(null);
			}
			// `validateSettings` requires `max_chain_runs` whenever `max_chain_depth > 10`.
			if (key === 'max_chain_depth' && parsed > 10 && cueSettings.max_chain_runs === undefined) {
				const fallbackChainRuns =
					presetState?.config.max_chain_runs ??
					getCueBoundaryPresetConfig('balanced').max_chain_runs;
				setBoundaryStrings((prev) => ({
					...prev,
					max_chain_depth: value,
					max_chain_runs: String(fallbackChainRuns),
				}));
				applyCueSettingsMutation({
					max_chain_depth: parsed,
					max_chain_runs: fallbackChainRuns,
				});
				return;
			}
			applyCueSettingsMutation({ [key]: parsed } as Partial<CueSettings>);
		},
		[
			applyCueSettingsMutation,
			cueSettings.max_chain_depth,
			cueSettings.max_chain_runs,
			presetState?.config.max_chain_runs,
		]
	);

	const handleBoundaryNumberBlur = useCallback(
		(key: CueBoundaryNumberKey) => {
			const synced = boundaryNumberStringsFromSettings(cueSettings);
			setBoundaryStrings((prev) => ({ ...prev, [key]: synced[key] }));
		},
		[cueSettings]
	);

	const handleSusFactorEnabledChange = useCallback(
		(enabled: boolean) => {
			updateCueSettings({ susfactor_enabled: enabled });
		},
		[updateCueSettings]
	);

	const handleSusFactorFailModeChange = useCallback(
		(mode: CueSusFactorFailMode | 'preset') => {
			if (mode === 'preset') {
				applyCueSettingsMutation({}, ['susfactor_fail_mode']);
				return;
			}
			applyCueSettingsMutation({ susfactor_fail_mode: mode });
		},
		[applyCueSettingsMutation]
	);

	const handleResetBoundaryLimits = useCallback(() => {
		const clearKeys: ClearableCueSettingKey[] = [...CUE_BOUNDARY_NUMBER_KEYS];
		setBoundaryError(null);
		setBoundaryStrings(boundaryNumberStringsFromSettings(DEFAULT_CUE_SETTINGS));
		applyCueSettingsMutation({}, clearKeys);
	}, [applyCueSettingsMutation]);

	const customBoundaryCount = useMemo(() => countCustomBoundaryLimits(cueSettings), [cueSettings]);

	return {
		cueSettings,
		cueSettingsLoaded,
		cueSettingsSaveState,
		cueQueueSizeStr,
		cueCommandLaneStr,
		updateCueSettings,
		handleTimeoutMinutesChange,
		handleTimeoutOnFailChange,
		handleMaxConcurrentChange,
		handleQueueSizeChange,
		handleQueueSizeBlur,
		handleCommandLaneChange,
		handleCommandLaneBlur,
		presetState,
		presetSaving,
		presetError,
		handlePresetChange,
		boundaryStrings,
		boundaryError,
		customBoundaryCount,
		handleBoundaryNumberChange,
		handleBoundaryNumberBlur,
		handleSusFactorEnabledChange,
		handleSusFactorFailModeChange,
		handleResetBoundaryLimits,
	};
}
