import { useState } from 'react';
import {
	AlertTriangle,
	BatteryCharging,
	ChevronDown,
	ChevronRight,
	ExternalLink,
	Lock,
	RotateCcw,
	Shield,
	ShieldAlert,
	SlidersHorizontal,
} from 'lucide-react';
import {
	getCueBoundaryPresetConfig,
	type CueBoundaryPreset,
	type CueConcreteBoundaryPreset,
	type CueSusFactorFailMode,
} from '../../../../../../shared/cue';
import { useModalStore } from '../../../../../stores/modalStore';
import { useSettingsStore } from '../../../../../stores/settingsStore';
import { launchFromSettings } from '../../../../../utils/launchFromSettings';
import { isWebDesktop } from '../../../../../utils/runtimeContext';
import { ToggleButtonGroup } from '../../../../ToggleButtonGroup';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';
import { useCueSettingsState } from '../hooks';
import {
	BOUNDARY_NUMERIC_SPECS,
	boundaryNumberStringsFromSettings,
	countCustomBoundaryLimits,
	type CueBoundaryNumberKey,
} from '../utils';
import {
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	formatCueDailyUsdCap,
} from '../../../../../../shared/cue';

const BOUNDARY_CHAIN_LIMIT_ERROR_ID = 'cue-boundary-chain-limit-error';

const PRESET_OPTIONS: Array<{ value: CueBoundaryPreset; label: string }> = [
	{ value: 'strict', label: 'Strict' },
	{ value: 'balanced', label: 'Balanced' },
	{ value: 'power-user', label: 'Power User' },
	{ value: 'custom', label: 'Custom' },
];

const FAIL_MODE_OPTIONS: Array<{ value: CueSusFactorFailMode | 'preset'; label: string }> = [
	{ value: 'preset', label: 'Preset' },
	{ value: 'closed', label: 'Block' },
	{ value: 'escalate', label: 'Wait' },
	{ value: 'open', label: 'Allow' },
];

function failModeLabel(mode: CueSusFactorFailMode): string {
	if (mode === 'closed') return 'block';
	if (mode === 'escalate') return 'wait for a verdict';
	return 'allow (fail-open)';
}

/**
 * Maestro Cue config BODY (extension detail pane, Settings tab). Chromeless:
 * the detail-pane header carries the title/beta badge/state/enable toggle.
 */
export function CueSettingsSection({ theme, isOpen }: SettingsSectionProps) {
	const maestroCueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
	const cueState = useCueSettingsState({ isOpen, maestroCueEnabled });
	const saveBattery = useSettingsStore((s) => s.cueSaveBattery);
	const setSaveBattery = useSettingsStore((s) => s.setCueSaveBattery);
	const secondOpinion = useSettingsStore((s) => s.cueInjectionSecondOpinion);
	const setSecondOpinion = useSettingsStore((s) => s.setCueInjectionSecondOpinion);
	const webDesktop = isWebDesktop();
	const effectivePreset: CueBoundaryPreset = cueState.presetState?.preset ?? 'balanced';
	const presetConfig =
		cueState.presetState?.config ??
		getCueBoundaryPresetConfig(
			effectivePreset === 'custom' ? 'balanced' : (effectivePreset as CueConcreteBoundaryPreset)
		);
	const hasEnterpriseCeiling = cueState.presetState?.managedPolicyRevision != null;
	const enterpriseMaxPreset = cueState.presetState?.enterpriseMaxPreset ?? 'power-user';

	const boundaryStrings =
		cueState.boundaryStrings ?? boundaryNumberStringsFromSettings(cueState.cueSettings);
	const customBoundaryCount =
		cueState.customBoundaryCount ?? countCustomBoundaryLimits(cueState.cueSettings);

	const [customLimitsExpanded, setCustomLimitsExpanded] = useState(
		() => effectivePreset === 'custom' || customBoundaryCount > 0
	);

	const susFactorFailClosedEnforced = cueState.presetState?.requireSusFactorFailClosed === true;
	const requestedSusFactorEnabled = cueState.cueSettings.susfactor_enabled === true;
	const effectiveSusFactorEnabled = susFactorFailClosedEnforced ? true : requestedSusFactorEnabled;
	const selectedFailMode: CueSusFactorFailMode | 'preset' =
		cueState.cueSettings.susfactor_fail_mode ?? 'preset';
	const requestedFailMode: CueSusFactorFailMode =
		selectedFailMode === 'preset' ? presetConfig.susfactor_fail_mode_desktop : selectedFailMode;
	const effectiveFailMode: CueSusFactorFailMode = susFactorFailClosedEnforced
		? 'closed'
		: requestedFailMode;

	const boundaryFields: Array<{
		key: CueBoundaryNumberKey;
		id: string;
		label: string;
		placeholder: string;
		step?: number;
		hint: string;
	}> = [
		{
			key: 'max_global_concurrent',
			id: 'cue-max-global-concurrent',
			label: 'Global concurrent runs',
			placeholder: String(presetConfig.max_global_concurrent),
			hint: `Across all agents at once (${BOUNDARY_NUMERIC_SPECS.max_global_concurrent.min}-${BOUNDARY_NUMERIC_SPECS.max_global_concurrent.max}).`,
		},
		{
			key: 'max_runs_per_hour',
			id: 'cue-max-runs-per-hour',
			label: 'Max runs per hour',
			placeholder: String(presetConfig.max_runs_per_hour),
			hint: 'Per subscription sliding window.',
		},
		{
			key: 'max_chain_depth',
			id: 'cue-max-chain-depth',
			label: 'Max chain depth',
			placeholder: String(presetConfig.max_chain_depth),
			hint: `Max hops in an agent completion chain (${BOUNDARY_NUMERIC_SPECS.max_chain_depth.min}-${BOUNDARY_NUMERIC_SPECS.max_chain_depth.max}).`,
		},
		{
			key: 'max_chain_runs',
			id: 'cue-max-chain-runs',
			label: 'Max runs per chain',
			placeholder: String(presetConfig.max_chain_runs),
			hint: 'Total runs spawned from one trigger event.',
		},
		{
			key: 'circuit_breaker_failures',
			id: 'cue-circuit-breaker-failures',
			label: 'Circuit breaker failures',
			placeholder: String(presetConfig.circuit_breaker_failures),
			hint: 'Consecutive errors before pausing a subscription.',
		},
		{
			key: 'circuit_breaker_cooldown_minutes',
			id: 'cue-circuit-breaker-cooldown',
			label: 'Breaker cooldown (min)',
			placeholder: String(CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS.defaultValue),
			hint: 'Wait time before retrying a paused subscription.',
		},
		{
			key: 'max_cost_usd_per_day',
			id: 'cue-max-cost-usd-per-day',
			label: 'Daily spend cap (USD)',
			placeholder:
				presetConfig.max_cost_usd_per_day === null
					? 'No cap'
					: String(presetConfig.max_cost_usd_per_day),
			step: 1,
			hint: 'Rolling 24-hour cap on estimated API cost across Cue runs. Set it if you pay per token; a subscription plan is not billed this amount.',
		},
		{
			key: 'max_tokens_per_day',
			id: 'cue-max-tokens-per-day',
			label: 'Daily token cap',
			placeholder:
				presetConfig.max_tokens_per_day === null
					? 'No cap'
					: String(presetConfig.max_tokens_per_day),
			step: 10000,
			hint: 'Fallback 24-hour cap when providers omit cost.',
		},
		{
			key: 'susfactor_threshold',
			id: 'cue-susfactor-threshold',
			label: 'SusFactor score threshold',
			placeholder: '0.95',
			step: 0.01,
			hint: '0.01 to 1.0 score at which content is blocked.',
		},
		{
			key: 'susfactor_max_chars',
			id: 'cue-susfactor-max-chars',
			label: 'External payload cap (chars)',
			placeholder: '20000',
			step: 1000,
			hint: 'Max characters scored and passed from external triggers.',
		},
	];

	const handleSelectPreset = (next: CueBoundaryPreset) => {
		if (next === 'custom') {
			setCustomLimitsExpanded(true);
		}
		void cueState.handlePresetChange?.(next);
	};

	const openCueTab = (initialTab: 'safety' | 'battery') => {
		launchFromSettings(() => useModalStore.getState().openModal('cueModal', { initialTab }));
	};
	const openCueSafetyTab = () => openCueTab('safety');
	return (
		<div data-setting-id="encore-cue" className="space-y-5">
			{/* Section 1: Safety & Boundaries */}
			<div data-setting-id="encore-cue-safety">
				<SettingsSectionHeading
					icon={Shield}
					description="Choose how tightly Maestro Cue limits concurrent runs, chains, daily spend, and external triggers."
				>
					Safety &amp; Boundaries
				</SettingsSectionHeading>

				<SectionCard theme={theme}>
					{/* Host boundary preset */}
					<div>
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Boundary preset
						</div>
						<p className="text-xs opacity-70 mt-0.5 mb-2">
							{presetConfig.label}: up to {presetConfig.max_concurrent} per agent /{' '}
							{presetConfig.max_global_concurrent} total runs, {presetConfig.max_chain_runs} runs
							per chain, {formatCueDailyUsdCap(presetConfig.max_cost_usd_per_day)}, and{' '}
							{failModeLabel(presetConfig.susfactor_fail_mode_desktop)} when SusFactor is offline.
						</p>

						{hasEnterpriseCeiling && (
							<div
								className="flex items-start gap-1.5 text-xs mb-2"
								style={{ color: theme.colors.accent }}
							>
								<Lock className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
								<span>Organization policy caps the maximum preset at {enterpriseMaxPreset}.</span>
							</div>
						)}

						{webDesktop && (
							<div
								className="flex items-start gap-1.5 text-xs mb-2"
								style={{ color: theme.colors.warning }}
							>
								<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
								<span>Preset changes require the desktop app or local maestro-cli.</span>
							</div>
						)}

						{cueState.presetError && (
							<div role="alert" className="text-xs mb-2" style={{ color: theme.colors.error }}>
								{cueState.presetError}
							</div>
						)}

						<ToggleButtonGroup<CueBoundaryPreset>
							options={PRESET_OPTIONS}
							value={effectivePreset}
							onChange={handleSelectPreset}
							theme={theme}
							disabled={webDesktop || Boolean(cueState.presetSaving)}
						/>

						<div className="mt-2.5 flex items-center justify-between gap-2">
							<span className="text-xs opacity-70">
								Hard safety floors (path containment, shell escaping) are always enforced.
							</span>
							<button
								type="button"
								onClick={openCueSafetyTab}
								className="inline-flex items-center gap-1 text-xs font-medium hover:underline shrink-0 cursor-pointer"
								style={{ color: theme.colors.accent }}
								data-testid="cue-settings-open-safety-btn"
							>
								<span>Safety &amp; Overrides</span>
								<ExternalLink className="w-3 h-3" />
							</button>
						</div>
					</div>

					{/* SusFactor prompt-injection screening */}
					{cueState.cueSettingsLoaded && (
						<div className="pt-3 border-t space-y-3" style={{ borderColor: theme.colors.border }}>
							<ToggleSettingRow
								theme={theme}
								title="Also check external triggers with SusFactor"
								ariaLabel="Also check external triggers with SusFactor"
								description={
									susFactorFailClosedEnforced
										? requestedSusFactorEnabled
											? 'Enforced by organization policy: external triggers are always screened and this setting cannot be turned off.'
											: 'Enforced by organization policy: screening stays on even though your saved config disables it.'
										: effectiveSusFactorEnabled
											? 'GitHub issue and PR bodies and comments are checked for prompt injection before an agent sees them.'
											: 'Off. The local prompt-injection screen is the check in force.'
								}
								checked={effectiveSusFactorEnabled}
								disabled={susFactorFailClosedEnforced}
								onChange={(checked) => cueState.handleSusFactorEnabledChange?.(checked)}
								clickableRow
							/>

							{effectiveSusFactorEnabled && (
								<div>
									<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
										When SusFactor is unavailable
									</div>
									<p className="text-xs opacity-70 mt-0.5 mb-2">
										{susFactorFailClosedEnforced
											? requestedFailMode !== 'closed'
												? `Organization policy requires blocking when SusFactor is unavailable. Enforced: ${failModeLabel(effectiveFailMode)} (saved setting: ${failModeLabel(requestedFailMode)}).`
												: `Organization policy requires blocking when SusFactor is unavailable. Enforced: ${failModeLabel(effectiveFailMode)}.`
											: `Choose what happens if the detector is offline or unconfigured. Currently: ${failModeLabel(effectiveFailMode)}.`}
									</p>
									{susFactorFailClosedEnforced && (
										<div
											className="flex items-start gap-1.5 text-xs mb-2"
											style={{ color: theme.colors.accent }}
										>
											<Lock className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
											<span>
												Managed policy locks SusFactor to fail closed; this control cannot change
												runtime execution.
											</span>
										</div>
									)}
									{!susFactorFailClosedEnforced && effectiveFailMode === 'open' && (
										<div
											className="flex items-start gap-1.5 text-xs mb-2"
											style={{ color: theme.colors.warning }}
										>
											<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
											<span>
												External triggers run without a SusFactor verdict while SusFactor is
												offline.
											</span>
										</div>
									)}
									<ToggleButtonGroup<CueSusFactorFailMode | 'preset'>
										options={FAIL_MODE_OPTIONS}
										value={susFactorFailClosedEnforced ? 'closed' : selectedFailMode}
										onChange={(value) => cueState.handleSusFactorFailModeChange?.(value)}
										theme={theme}
										disabled={susFactorFailClosedEnforced}
									/>
								</div>
							)}
						</div>
					)}

					{/* Collapsible custom runtime limits */}
					{cueState.cueSettingsLoaded && (
						<div className="pt-3 border-t" style={{ borderColor: theme.colors.border }}>
							<div className="flex items-center justify-between gap-2">
								<button
									type="button"
									aria-expanded={customLimitsExpanded}
									onClick={() => setCustomLimitsExpanded((prev) => !prev)}
									className="inline-flex items-center gap-1.5 text-sm font-medium cursor-pointer"
									style={{ color: theme.colors.textMain }}
									data-testid="cue-settings-custom-limits-toggle"
								>
									{customLimitsExpanded ? (
										<ChevronDown className="w-4 h-4" />
									) : (
										<ChevronRight className="w-4 h-4" />
									)}
									<span>Custom runtime limits</span>
									<span
										className="text-2xs px-1.5 py-0.5 rounded font-normal"
										style={{
											backgroundColor: theme.colors.bgActivity,
											color: theme.colors.textDim,
										}}
									>
										{customBoundaryCount > 0
											? `${customBoundaryCount} customized`
											: `${presetConfig.label} defaults`}
									</span>
								</button>

								{customBoundaryCount > 0 && (
									<button
										type="button"
										onClick={() => cueState.handleResetBoundaryLimits?.()}
										className="inline-flex items-center gap-1 text-xs font-medium hover:underline cursor-pointer"
										style={{ color: theme.colors.accent }}
										data-testid="cue-settings-reset-limits-btn"
									>
										<RotateCcw className="w-3 h-3" />
										<span>Reset to preset</span>
									</button>
								)}
							</div>

							{customLimitsExpanded && (
								<div className="mt-3 space-y-3" data-testid="cue-settings-custom-limits-panel">
									<p className="text-xs opacity-70">
										Override individual caps across your Cue configs. Leave any field blank to
										inherit the active boundary preset.
									</p>
									{cueState.boundaryError && (
										<div
											id={BOUNDARY_CHAIN_LIMIT_ERROR_ID}
											role="alert"
											className="text-xs"
											style={{ color: theme.colors.error }}
											data-testid="cue-settings-boundary-error"
										>
											{cueState.boundaryError}
										</div>
									)}
									<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
										{boundaryFields.map((field) => {
											const isChainRunsError =
												Boolean(cueState.boundaryError) && field.key === 'max_chain_runs';
											return (
												<div key={field.key}>
													<label
														htmlFor={field.id}
														className="block text-xs font-medium mb-1"
														style={{ color: theme.colors.textMain }}
													>
														{field.label}
													</label>
													<input
														id={field.id}
														type="number"
														min={BOUNDARY_NUMERIC_SPECS[field.key].min}
														max={BOUNDARY_NUMERIC_SPECS[field.key].max}
														step={field.step}
														placeholder={`Default: ${field.placeholder}`}
														value={boundaryStrings[field.key]}
														aria-invalid={isChainRunsError || undefined}
														aria-describedby={
															isChainRunsError ? BOUNDARY_CHAIN_LIMIT_ERROR_ID : undefined
														}
														onChange={(event) =>
															cueState.handleBoundaryNumberChange?.(field.key, event.target.value)
														}
														onBlur={() => cueState.handleBoundaryNumberBlur?.(field.key)}
														className="w-full px-3 py-1.5 rounded-lg border outline-none text-sm"
														style={{
															backgroundColor: theme.colors.bgActivity,
															borderColor: isChainRunsError
																? theme.colors.error
																: theme.colors.border,
															color: theme.colors.textMain,
														}}
													/>
													<p className="text-2xs mt-1 opacity-70">{field.hint}</p>
												</div>
											);
										})}
									</div>
								</div>
							)}
						</div>
					)}
				</SectionCard>
			</div>

			{/* Section 2: Global Cue Settings (execution & queue defaults) */}
			<div>
				<div className="flex items-start justify-between gap-2">
					<SettingsSectionHeading
						icon={SlidersHorizontal}
						description="Execution timeout, failure behavior, per-agent concurrency, and queue size saved to your Cue configs."
					>
						Global Cue Settings
					</SettingsSectionHeading>
					{cueState.cueSettingsLoaded && cueState.cueSettingsSaveState !== 'idle' && (
						<div className="text-2xs shrink-0 pt-0.5" style={{ color: theme.colors.textDim }}>
							{cueState.cueSettingsSaveState === 'saving' && <>Saving&hellip;</>}
							{cueState.cueSettingsSaveState === 'saved' && 'Saved'}
							{cueState.cueSettingsSaveState === 'error' && (
								<span style={{ color: theme.colors.error }}>Save failed</span>
							)}
							{cueState.cueSettingsSaveState === 'no-targets' && (
								<span style={{ color: theme.colors.warning }}>
									No cue.yaml yet - open a pipeline to persist
								</span>
							)}
						</div>
					)}
				</div>

				<SectionCard theme={theme}>
					{!cueState.cueSettingsLoaded ? (
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Loading settings&hellip;
						</div>
					) : (
						<>
							<div>
								<label
									htmlFor="cue-timeout-minutes"
									className="block text-sm font-medium"
									style={{ color: theme.colors.textMain }}
								>
									Timeout (minutes)
								</label>
								<p className="text-xs mt-0.5 mb-2 opacity-70">
									Maximum time a triggered run can execute before it is automatically stopped.
									Increase if your tasks regularly need more time.
								</p>
								<input
									id="cue-timeout-minutes"
									type="number"
									min={CUE_TIMEOUT_MINUTES_BOUNDS.minAllowed}
									max={CUE_TIMEOUT_MINUTES_BOUNDS.maxAllowed}
									value={cueState.cueSettings.timeout_minutes}
									onChange={(event) => cueState.handleTimeoutMinutesChange(event.target.value)}
									className="w-full px-3 py-2 rounded-lg border outline-none text-sm"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								/>
							</div>

							<div>
								<label
									htmlFor="cue-timeout-on-fail"
									className="block text-sm font-medium"
									style={{ color: theme.colors.textMain }}
								>
									On Source Failure
								</label>
								<p className="text-xs mt-0.5 mb-2 opacity-70">
									What to do when a pipeline stage times out or errors. Break stops the entire
									chain; Continue skips the failed stage and proceeds to the next.
								</p>
								<div className="relative">
									<select
										id="cue-timeout-on-fail"
										value={cueState.cueSettings.timeout_on_fail}
										onChange={(event) =>
											cueState.handleTimeoutOnFailChange(event.target.value as 'break' | 'continue')
										}
										className="w-full px-3 py-2 pr-10 rounded-lg border outline-none appearance-none cursor-pointer text-sm"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										<option value="break">Break (stop chain)</option>
										<option value="continue">Continue (skip failed)</option>
									</select>
									<ChevronDown
										className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 pointer-events-none"
										style={{ color: theme.colors.textDim }}
									/>
								</div>
							</div>

							<div>
								<label
									htmlFor="cue-max-concurrent"
									className="block text-sm font-medium"
									style={{ color: theme.colors.textMain }}
								>
									Max Concurrent Runs
								</label>
								<p className="text-xs mt-0.5 mb-2 opacity-70">
									How many Cue-triggered runs can execute in parallel per agent. Higher values
									increase throughput, though agents may conflict on shared files. Default: 1.
								</p>
								<input
									id="cue-max-concurrent"
									type="number"
									min={CUE_MAX_CONCURRENT_BOUNDS.minAllowed}
									max={CUE_MAX_CONCURRENT_BOUNDS.maxAllowed}
									value={cueState.cueSettings.max_concurrent}
									onChange={(event) => cueState.handleMaxConcurrentChange(event.target.value)}
									className="w-full px-3 py-2 rounded-lg border outline-none text-sm"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								/>
							</div>

							<div data-setting-id="encore-cue-command-lane">
								<label
									htmlFor="cue-max-concurrent-commands"
									className="block text-sm font-medium"
									style={{ color: theme.colors.textMain }}
								>
									Max concurrent commands
								</label>
								<p className="text-xs mt-0.5 mb-2 opacity-70">
									Optional separate limit (1-10) for shell and CLI command subscriptions. When set,
									commands run in their own lane and Max Concurrent Runs covers only agent prompts.
									Leave empty to share the slots above.
								</p>
								<input
									id="cue-max-concurrent-commands"
									type="number"
									min={0}
									max={10}
									placeholder="Shared with runs"
									value={cueState.cueCommandLaneStr}
									onChange={(event) => cueState.handleCommandLaneChange(event.target.value)}
									onBlur={cueState.handleCommandLaneBlur}
									className="w-full px-3 py-2 rounded-lg border outline-none text-sm"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								/>
							</div>

							<div>
								<label
									htmlFor="cue-queue-size"
									className="block text-sm font-medium"
									style={{ color: theme.colors.textMain }}
								>
									Event Queue Size
								</label>
								<p className="text-xs mt-0.5 mb-2 opacity-70">
									Events that arrive while the concurrent limit is reached are buffered here. When
									the queue is full, the oldest event is dropped. Set to 0 to disable buffering.
									Default: 512.
								</p>
								<input
									id="cue-queue-size"
									type="number"
									min={CUE_QUEUE_SIZE_BOUNDS.minAllowed}
									max={CUE_QUEUE_SIZE_BOUNDS.maxAllowed}
									value={cueState.cueQueueSizeStr}
									onChange={(event) => cueState.handleQueueSizeChange(event.target.value)}
									onBlur={cueState.handleQueueSizeBlur}
									className="w-full px-3 py-2 rounded-lg border outline-none text-sm"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
								/>
							</div>
						</>
					)}
				</SectionCard>
			</div>

			{/* Section 3: Injection screen. This computer's setting, never written to cue.yaml. */}
			<div data-setting-id="encore-cue-second-opinion">
				<SettingsSectionHeading
					icon={ShieldAlert}
					description="What happens when the local prompt-injection screen flags outside text."
				>
					Prompt-Injection Screen
				</SettingsSectionHeading>

				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Second opinion"
						description="Before a flagged text stops a run, ask System One about it. The run starts only if the answer is a clear no. With no answer, the run stays stopped."
						checked={secondOpinion}
						onChange={setSecondOpinion}
						ariaLabel="Second opinion"
						clickableRow
					/>
					<p className="text-xs opacity-70">
						The flagged text goes to your System One engine. Jev runs in the cloud and is sent only
						text of a public GitHub repository, never webhook or workspace text.
					</p>
				</SectionCard>
			</div>

			{/* Section 4: Power. This computer's setting, never written to cue.yaml. */}
			<div data-setting-id="encore-cue-save-battery">
				<SettingsSectionHeading
					icon={BatteryCharging}
					description="What Maestro Cue does while this computer runs on battery."
				>
					Power
				</SettingsSectionHeading>

				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Save battery"
						description="Heartbeat, scheduled and GitHub agent work waits until power returns. So does agent work that another Cue run starts with cue trigger. Shell commands, notices, one-time tasks, file and webhook triggers, chains, agents on another computer, and anything you start yourself still run."
						checked={saveBattery}
						onChange={setSaveBattery}
						ariaLabel="Save battery"
						clickableRow
					/>
					<div className="flex items-center justify-between gap-3">
						<p className="text-xs opacity-70">
							See what each subscription does on battery and why. Each one can choose for itself
							there, or on its trigger in the pipeline editor.
						</p>
						<button
							type="button"
							onClick={() => openCueTab('battery')}
							className="inline-flex items-center gap-1 text-xs font-medium hover:underline shrink-0 whitespace-nowrap cursor-pointer"
							style={{ color: theme.colors.accent }}
							data-testid="cue-settings-open-battery-btn"
						>
							<span>See what waits</span>
							<ExternalLink className="w-3 h-3" />
						</button>
					</div>
				</SectionCard>
			</div>
		</div>
	);
}
