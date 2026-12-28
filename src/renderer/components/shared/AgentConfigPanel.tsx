/**
 * AgentConfigPanel.tsx
 *
 * Shared component for agent configuration settings.
 * Used by both NewInstanceModal and the Wizard's AgentSelectionScreen.
 *
 * Displays:
 * - Detected path (read-only)
 * - Custom path input
 * - Custom arguments input
 * - Environment variables (`AgentEnvVarsSection`, unless `hideEnvVars`)
 * - Agent-specific config options (`AgentConfigOptions`): the harness's own,
 *   and the model ones (model, effort, context window) unless
 *   `hideModelOptions`, for a tabbed form that draws those on its Models tab.
 *
 * The Model field lists the provider's models and, when the host passes
 * `modelSources`, every model a Local Models source serves, grouped by source:
 * one picker for the agent's model and where it runs.
 */

import { useState, useRef, useMemo, useEffect, type ReactNode } from 'react';
import { RefreshCw, ChevronDown } from 'lucide-react';
import { ToggleButtonGroup } from '../ToggleButtonGroup';
import { useEventListener } from '../../hooks/utils/useEventListener';
import type { Theme, AgentConfig, AgentConfigOption } from '../../types';
import {
	getClaudeTokenMode,
	toClaudeTokenModeSource,
	type ClaudeTokenMode,
} from '../../../shared/claudeTokenMode';
import {
	CODEX_DEFAULT_TRANSPORT,
	CODEX_TRANSPORTS,
	type CodexTransport,
} from '../../../shared/codexTransport';
import { readOpenCodeAgentArg, writeOpenCodeAgentArg } from '../../../shared/opencodeAgentArg';
import {
	supportsNativeControl,
	type HarnessControlMode,
} from '../../../shared/maestro-lib/providers/native-control';
import { useRemoteMaestroPAvailable } from '../../hooks/agent/useRemoteMaestroPAvailable';
import { useRemoteAgentDetection } from '../../hooks/agent/useRemoteAgentDetection';
import { openUrl } from '../../utils/openUrl';
import { logger } from '../../utils/logger';
import { AgentEnvVarsSection, type AgentEnvVarsSectionProps } from './AgentEnvVarsSection';
import { useCodexDaybreak } from '../../hooks/agent/useCodexDaybreak';
import { DaybreakModelMark, daybreakNameOpacity } from './CodexDaybreak';
import { useAutoModelChoice } from '../../hooks/agent/useAutoModelChoice';
import { isAutoModel } from '../../../shared/autoModel';
import {
	autoModelAxesNote,
	modelChoiceLabel,
	withAutoModelOption,
	type AutoModelChoice,
} from '../../../shared/autoTurn';
import type { TierTargetAgent } from '../../../shared/modelTiers';
import type { ToolType } from '../../../shared/types';
import { elevatedSurfaceStyle, getElevatedSurfaceColors } from '../../utils/elevatedSurface';
import { blendColors } from '../../../shared/colorContrast';
import { getAgentDisplayName, getPermissionModeTooltip } from '../../../shared/agentMetadata';
import { formatCountNoun } from '../../../shared/formatters';
import { isModelConfigOption } from '../AgentSettings/agentSettingsTabs';
import { filterModelSourceGroups, type ModelSourceChoices } from './ModelSourceDetails';
import { FederationFieldBadge } from '../HostedAgentSettings/FederationFieldBadge';
import type { FederationFieldId } from '../../../shared/maestro-lib/agents/lift-settings-sync';
import {
	CODEX_CYBER_ACCESS_DESCRIPTION,
	CODEX_CYBER_ACCESS_OPTIONS,
	CODEX_DAYBREAK_APPLY_URL,
	CODEX_DAYBREAK_HELP_URL,
	describeCodexModelIssue,
	codexListedModels,
	codexDaybreakPatchForModel,
	isCodexCyberAccessProgram,
	type CodexAccountAccess,
	type CodexCyberAccessProgram,
	type CodexDaybreakControl,
} from '../../../shared/codexCyberAccess';

/**
 * The Federation field a provider config option is saved to on a hosted agent. The model, effort
 * and context window are the agent's own; every other option is kept per provider on this machine.
 */
function federationFieldOfOption(key: string): FederationFieldId {
	if (key === 'model') return 'model';
	if (key === 'effort' || key === 'reasoningEffort') return 'effort';
	if (key === 'contextWindow') return 'contextWindow';
	return 'providerConfig';
}

const MAESTRO_P_INSTALL_URL = 'https://runmaestro.ai/maestro-p/';

// Sentinel value for the installation chooser's "Custom" entry, used when the
// active path was typed by hand and isn't one of the auto-detected locations.
const CUSTOM_PATH_OPTION = '__custom__';

// Claude token-source selector (claude-code only). Maps the tri-state
// ClaudeTokenMode onto the segmented control labels plus a one-line hint each.
const CLAUDE_TOKEN_MODE_OPTIONS: { value: ClaudeTokenMode; label: string }[] = [
	{ value: 'api', label: 'claude -p' },
	{ value: 'interactive', label: 'TUI Wrapper' },
	{ value: 'dynamic', label: 'Dynamic' },
];

/**
 * Why a token source cannot run for this agent, shown when it is chosen (and
 * while a stored choice falls back to claude -p). The options stay in the list
 * in every mode; only the machine the turns run on decides what works.
 */
const CLAUDE_TOKEN_MODE_REFUSALS = {
	dynamic:
		'Dynamic is not available for this agent: it switches on the plan-limit usage this computer reads, and this agent runs on another computer, whose account that usage does not describe. Turns use claude -p.',
	interactive:
		'TUI Wrapper is not available for this agent: maestro-p was not found on the PATH of the computer this agent runs on. Turns use claude -p.',
} as const;

const CLAUDE_TOKEN_MODE_HINTS: Record<ClaudeTokenMode, string> = {
	api: 'Run every turn through claude --print. Signed in with a Claude plan, it draws from your plan limits; with an API key set, it bills that key.',
	interactive:
		'Run every turn through the Claude TUI via maestro-p. Signed in with a Claude plan, it draws from your plan limits.',
	dynamic:
		'Start on the TUI, switch to claude --print near a plan limit. The switch only helps with an API key set: signed in with a plan alone, both draw from the same limits.',
};

// Codex transport selector (codex only). Labels follow CODEX_TRANSPORTS order,
// so the default (`exec`) is always the first segment.
const CODEX_TRANSPORT_LABELS: Record<CodexTransport, string> = {
	exec: 'codex exec',
	'app-server': 'codex app-server',
};

const CODEX_TRANSPORT_OPTIONS: { value: CodexTransport; label: string }[] = CODEX_TRANSPORTS.map(
	(value) => ({ value, label: CODEX_TRANSPORT_LABELS[value] })
);

const HARNESS_CONTROL_OPTIONS: { value: HarnessControlMode; label: string }[] = [
	{ value: 'current', label: 'current (default)' },
	{ value: 'native', label: 'native control' },
];

/** A stable empty list, so the Model field's memos hold while no sources are listed. */
const NO_SOURCE_GROUPS: ModelSourceChoices['groups'] = [];

// Separate component for text input with optional discovered options
// This avoids the browser's native datalist styling issues
export interface ModelTextInputProps {
	theme: Theme;
	option: { key: string; label: string; default?: string };
	disabled?: boolean;
	value: string;
	onChange: (value: string) => void;
	onBlur: (committedValue: string) => void;
	availableOptions: string[];
	loadingOptions: boolean;
	onRefreshModels?: () => void;
	/** The Auto choice for this agent, when the surface offers one. Model field only. */
	autoModel?: AutoModelChoice | null;
	/**
	 * Source models listed after the provider's, and the agent's model source.
	 * Model field only. A provider model picked, typed or cleared sets the model
	 * source back to the provider; a source model leaves `value` untouched.
	 */
	sources?: ModelSourceChoices;
	/** Heads the provider's own models while sources are listed under them. */
	providerLabel?: string;
	/** Codex: marks each model with its Daybreak support. */
	daybreak?: CodexDaybreakControl | null;
}

export function ModelTextInput({
	theme,
	option,
	disabled = false,
	value,
	onChange,
	onBlur,
	availableOptions,
	loadingOptions,
	onRefreshModels,
	autoModel,
	sources,
	providerLabel,
	daybreak,
}: ModelTextInputProps): JSX.Element {
	const [showDropdown, setShowDropdown] = useState(false);
	const [filterText, setFilterText] = useState('');
	// Track whether we're in filter mode (typing to filter dropdown vs direct input)
	const [isFiltering, setIsFiltering] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	// Keep track of the committed value (what was actually selected/saved)
	const committedValueRef = useRef(value);
	// Track whether a dropdown selection was just made (to prevent blur from overwriting it)
	const selectionMadeRef = useRef(false);

	// Update committed value when value prop changes from outside
	useEffect(() => {
		committedValueRef.current = value;
	}, [value]);

	// Auto is listed first, ahead of the provider's own models, for an agent it
	// can act on. It is a choice like any model: the stored value is the word.
	// Other fields (effort) list only the options the provider advertised.
	const modelOptions = useMemo(
		() =>
			option.key === 'model' ? withAutoModelOption(availableOptions, autoModel) : availableOptions,
		[option.key, availableOptions, autoModel]
	);

	// Filter the supplied options without adding unadvertised effort levels.
	const filteredOptions = useMemo(() => {
		if (!filterText) return modelOptions;
		const lower = filterText.toLowerCase();
		return modelOptions.filter((m) => m.toLowerCase().includes(lower));
	}, [modelOptions, filterText]);

	// The source groups, narrowed by the same filter. A group with nothing left
	// is dropped, header and all.
	const sourceGroups = sources?.groups ?? NO_SOURCE_GROUPS;
	const filteredSourceGroups = useMemo(
		() => filterModelSourceGroups(sourceGroups, filterText),
		[sourceGroups, filterText]
	);
	const sourceModelCount = sourceGroups.reduce((sum, group) => sum + group.options.length, 0);
	// What the count line says: the models the sources list (an unlisted current
	// target is not one of them) and how many places list any, the provider
	// included when it lists its own.
	const listedSourceGroups = sourceGroups.filter((group) => !group.unlisted);
	const listedSourceModelCount = listedSourceGroups.reduce(
		(sum, group) => sum + group.options.length,
		0
	);
	const listingSourceCount = listedSourceGroups.length + (availableOptions.length > 0 ? 1 : 0);
	const selectedSource = sources?.selected ?? null;

	// Close dropdown when clicking outside
	useEventListener(
		'mousedown',
		(e) => {
			if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
				setShowDropdown(false);
				// Reset to committed value if we were filtering
				if (isFiltering) {
					setFilterText('');
					setIsFiltering(false);
				}
			}
		},
		{ target: document, enabled: showDropdown }
	);

	const isModelField = option.key === 'model';
	const hasOptions = !disabled && (modelOptions.length > 0 || sourceModelCount > 0);
	const isEffortField = option.key === 'effort' || option.key === 'reasoningEffort';

	// Display value: when filtering, show filter text; otherwise the source model
	// the agent runs on, else its provider model.
	const shownValue = selectedSource ? selectedSource.model : value;
	const displayValue = isFiltering ? filterText : shownValue;

	/** A provider model was picked, typed or cleared: the provider runs it. */
	const commitProviderModel = (model: string) => {
		onChange(model);
		committedValueRef.current = model;
		sources?.onProvider();
		onBlur(model);
	};
	const closeDropdown = () => {
		setShowDropdown(false);
		setFilterText('');
		setIsFiltering(false);
	};
	// While sources are listed the list is grouped: each group opens on a band
	// that sticks to the top while its rows scroll, and the groups alternate
	// their fill, so the eye sees where one source ends and the next begins.
	const surface = getElevatedSurfaceColors(theme.colors).background;
	const bandFill = blendColors(surface, theme.colors.accent, 0.24);
	const altGroupFill = blendColors(surface, theme.colors.textMain, 0.05);
	const grouped = sourceGroups.length > 0;
	const groupHeader = (label: string, count: number) => (
		<div
			key={`header-${label}`}
			className="sticky top-0 z-10 flex items-center justify-between gap-2 px-3 py-1.5 text-xs font-bold uppercase tracking-wide border-y"
			style={{
				color: theme.colors.accent,
				backgroundColor: bandFill,
				borderColor: blendColors(surface, theme.colors.accent, 0.45),
				boxShadow: `inset 3px 0 0 ${theme.colors.accent}`,
			}}
			data-testid="model-source-group-header"
		>
			<span className="truncate">{label}</span>
			<span
				className="font-normal normal-case tracking-normal"
				style={{ color: theme.colors.textDim }}
			>
				{formatCountNoun(count, 'model')}
			</span>
		</div>
	);

	return (
		<>
			<div className="flex gap-2" ref={containerRef}>
				{selectedSource && !isFiltering && (
					<span
						className="self-center px-2 py-0.5 rounded-full text-xs-plus font-semibold whitespace-nowrap"
						style={{ backgroundColor: theme.colors.accent + '22', color: theme.colors.accent }}
						title={`Runs on ${selectedSource.sourceName}`}
						data-testid="model-source-chip"
					>
						{selectedSource.sourceName}
					</span>
				)}
				<div className="relative flex-1">
					<input
						ref={inputRef}
						type="text"
						aria-label={option.label}
						disabled={disabled}
						value={displayValue}
						onChange={(e) => {
							if (hasOptions) {
								// When typing with dropdown available, we're in filter mode
								// Don't update the actual value until selection or explicit blur
								setFilterText(e.target.value);
								setIsFiltering(true);
								setShowDropdown(true);
							} else {
								// No dropdown - direct text input
								onChange(e.target.value);
							}
						}}
						onFocus={() => {
							// Open on the whole list: the shown value is not a filter, so a
							// source model chosen earlier never hides the provider's models.
							if (hasOptions) {
								setFilterText('');
								setShowDropdown(true);
							}
						}}
						onBlur={() => {
							// Delay to allow click on dropdown item
							setTimeout(() => {
								// A policy or capability may disable the input while blur is queued.
								if (!inputRef.current || inputRef.current.matches(':disabled')) return;
								// If a dropdown item was clicked, skip blur logic - the click handler already committed the value
								if (selectionMadeRef.current) {
									selectionMadeRef.current = false;
									return;
								}
								setShowDropdown(false);
								if (isFiltering) {
									// If user was filtering but didn't select, keep the filter text as the value
									// (explicit values remain valid inputs when discovery is unavailable).
									// Typed text names a provider model, so a source model the
									// agent ran on gives way to it.
									if (
										filterText !==
										(selectedSource ? selectedSource.model : committedValueRef.current)
									) {
										setIsFiltering(false);
										setFilterText('');
										// Pass the newly committed value so the consumer can save it
										// without relying on stale React state
										commitProviderModel(filterText);
										return;
									}
									setIsFiltering(false);
									setFilterText('');
								}
								onBlur(committedValueRef.current);
							}, 150);
						}}
						onClick={(e) => e.stopPropagation()}
						placeholder={option.default || ''}
						className="w-full p-2 rounded border bg-transparent outline-none text-xs font-mono pr-8"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					/>
					{hasOptions && (
						<button
							type="button"
							aria-label={`Show ${option.label.toLowerCase()} options`}
							onClick={(e) => {
								e.stopPropagation();
								setShowDropdown(!showDropdown);
								inputRef.current?.focus();
							}}
							className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-white/10"
							style={{ color: theme.colors.textDim }}
						>
							<ChevronDown
								className={`w-3 h-3 transition-transform ${showDropdown ? 'rotate-180' : ''}`}
							/>
						</button>
					)}
					{/* Custom dropdown */}
					{hasOptions &&
						showDropdown &&
						(filteredOptions.length > 0 || filteredSourceGroups.length > 0) && (
							<div
								className="absolute z-50 left-0 right-0 top-full mt-1 overflow-y-auto rounded"
								style={{
									...elevatedSurfaceStyle(theme),
									// A grouped list (provider plus sources) gets room for several
									// groups; a plain provider list keeps the short menu.
									maxHeight: grouped ? 'min(28rem, 60vh)' : '12rem',
								}}
							>
								{filteredSourceGroups.length > 0 &&
									filteredOptions.length > 0 &&
									providerLabel &&
									groupHeader(providerLabel, filteredOptions.length)}
								{filteredOptions.map((model) => (
									<button
										key={model}
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											selectionMadeRef.current = true;
											closeDropdown();
											commitProviderModel(model);
										}}
										title={isAutoModel(model) ? autoModel?.title : model}
										className="w-full flex items-center justify-between gap-3 text-left px-3 py-2 text-xs font-mono hover:bg-white/10 transition-colors"
										style={{
											color:
												model === value && !selectedSource
													? theme.colors.accent
													: theme.colors.textMain,
											backgroundColor:
												model === value && !selectedSource ? 'rgba(255,255,255,0.05)' : undefined,
										}}
									>
										<span
											className="min-w-0 truncate"
											style={{ opacity: daybreakNameOpacity(daybreak, model) }}
										>
											{modelChoiceLabel(model)}
											{isAutoModel(model) && autoModel && (
												<span className="ml-2 font-sans" style={{ color: theme.colors.textDim }}>
													{autoModelAxesNote(autoModel.support)}
												</span>
											)}
										</span>
										<DaybreakModelMark theme={theme} control={daybreak} model={model} />
									</button>
								))}
								{filteredSourceGroups.map((group, index) => (
									<div
										key={group.label}
										data-testid="model-source-group"
										// The provider's rows are group 0, so the first source is tinted.
										style={{ backgroundColor: index % 2 === 0 ? altGroupFill : undefined }}
									>
										{groupHeader(group.label, group.options.length)}
										{group.options.map((choice) => {
											const chosen = selectedSource?.spec === choice.value;
											return (
												<button
													key={choice.value}
													type="button"
													onClick={(e) => {
														e.stopPropagation();
														selectionMadeRef.current = true;
														closeDropdown();
														sources?.onSelect(choice.value);
													}}
													className="w-full text-left px-3 py-2 text-xs font-mono hover:bg-white/10 transition-colors"
													style={{
														color: chosen ? theme.colors.accent : theme.colors.textMain,
														backgroundColor: chosen ? 'rgba(255,255,255,0.05)' : undefined,
													}}
													data-testid="model-source-option"
													data-value={choice.value}
												>
													{choice.label}
												</button>
											);
										})}
									</div>
								))}
							</div>
						)}
				</div>
				{(isModelField || isEffortField) && (value || selectedSource) && (
					<button
						onClick={(e) => {
							e.stopPropagation();
							selectionMadeRef.current = true;
							closeDropdown();
							commitProviderModel('');
						}}
						className="px-2 py-1.5 rounded text-xs whitespace-nowrap"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						disabled={disabled}
						aria-label={`Clear ${option.label.toLowerCase()} override`}
						title={isModelField ? 'Reset to default model' : 'Inherit the selected model default'}
					>
						Clear
					</button>
				)}
				{isModelField && onRefreshModels && (
					<button
						onClick={(e) => {
							e.stopPropagation();
							onRefreshModels();
						}}
						className="p-2 rounded border hover:bg-white/10 transition-colors"
						disabled={disabled}
						title="Refresh available models"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						<RefreshCw className={`w-3 h-3 ${loadingOptions ? 'animate-spin' : ''}`} />
					</button>
				)}
			</div>
			{loadingOptions && (
				<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
					{isModelField ? 'Loading available models...' : 'Loading effort options...'}
				</p>
			)}
			{isModelField &&
				!loadingOptions &&
				availableOptions.length + listedSourceModelCount > 0 &&
				!disabled && (
					<p className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
						{listedSourceModelCount > 0
							? `${formatCountNoun(availableOptions.length + listedSourceModelCount, 'model')} from ${formatCountNoun(listingSourceCount, 'source')}`
							: `${formatCountNoun(availableOptions.length, 'model')} available`}
					</p>
				)}
			{isModelField && autoModel && isAutoModel(value) && (
				<p
					className="text-xs mt-1"
					style={{ color: autoModel.routerOn ? theme.colors.textDim : theme.colors.warning }}
					data-testid="auto-model-note"
				>
					{autoModel.title}
				</p>
			)}
		</>
	);
}

export interface AgentConfigPanelProps extends Pick<
	AgentEnvVarsSectionProps,
	| 'customEnvVars'
	| 'customEnvVarsDisabled'
	| 'onEnvVarToggle'
	| 'onEnvVarKeyChange'
	| 'onEnvVarValueChange'
	| 'onEnvVarRemove'
	| 'onEnvVarAdd'
	| 'onEnvVarsBlur'
	| 'showBuiltInEnvVars'
> {
	theme: Theme;
	agent: AgentConfig;
	// Custom path
	customPath: string;
	onCustomPathChange: (value: string) => void;
	/**
	 * Called to persist the path. Optionally receives the value to persist -
	 * the chooser below passes its selection directly, since onCustomPathChange
	 * and this call happen back to back in the same handler and React batches
	 * state updates, so a blur handler reading customPath back out of its own
	 * closure would still see the PREVIOUS value at that point. Plain blur
	 * (typing then tabbing away) calls this with no argument, since the input
	 * is already controlled and current by the time it fires.
	 */
	onCustomPathBlur: (value?: string) => void;
	// Custom arguments
	customArgs: string;
	onCustomArgsChange: (value: string) => void;
	onCustomArgsBlur: () => void;
	/**
	 * Skip the env var section. A tabbed agent form sets this and mounts
	 * `ProviderEnvironmentSection` in the Provider panel, so the vars are not
	 * rendered twice. The env props are still required: the panel's callers
	 * keep one prop shape either way.
	 */
	hideEnvVars?: boolean;
	/**
	 * Skip the model options (`isModelConfigOption`: model, effort, reasoning
	 * summary, context window). A tabbed agent form sets this and draws them on
	 * its Models tab with `AgentConfigOptions scope="model"`.
	 */
	hideModelOptions?: boolean;
	/** Source models the Model field also lists. See `AgentConfigOptionsProps`. */
	modelSources?: ModelSourceChoices;
	/**
	 * Replace both records whole. Pass it to get the Basic / Advanced toggle,
	 * where Advanced edits every variable as `.env` text; omit it and the panel
	 * is rows only. It exists because the row callbacks above cannot express a
	 * paste: several of them fired in one tick each rebuild the record from the
	 * same stale copy, so only the last would survive. `disabledVars` is always
	 * `{}` for a consumer that does not pass `customEnvVarsDisabled`.
	 */
	onEnvVarsReplace?: (vars: Record<string, string>, disabledVars: Record<string, string>) => void;
	// Agent-specific config options
	agentConfig: Record<string, any>;
	/**
	 * Per-option advisory notes, keyed by `AgentConfigOption.key`, rendered under
	 * the matching control above its description.
	 *
	 * Opt-in on purpose (#1370): only the Edit Agent surface can populate this,
	 * because deciding whether a stored value is currently overridden needs the
	 * session AND its live usage stats, neither of which this panel receives. The
	 * create surfaces (New Agent, the Wizard, AgentCreationDialog) have no session
	 * to override and write a materialization by design, so they pass nothing.
	 */
	configOptionNotes?: Record<string, React.ReactNode>;
	onConfigChange: (key: string, value: any) => void;
	/** Called when a config field blurs. For text fields, `committedValue` is the value that was just saved. */
	onConfigBlur: (key: string, committedValue: any) => void | Promise<void>;
	// Model selection (if supported)
	availableModels?: string[];
	loadingModels?: boolean;
	onRefreshModels?: () => void;
	/**
	 * Offer Auto in the model field, for an agent it can act on
	 * (`useAutoModelChoice`). Opt-in: only a surface whose agent has an Auto
	 * send path passes it (New Agent, Edit Agent). The moderator, the wizard and
	 * the creation dialog do not, because their turns are never routed. The
	 * value is the part of the agent the choice is judged against besides its
	 * provider: its tier targets and its model source, as the form holds them.
	 */
	autoModelFor?: Pick<TierTargetAgent, 'tierTargets' | 'runOn'>;
	// Dynamic config options (for select fields with dynamic: true)
	dynamicOptions?: Record<string, string[]>;
	loadingDynamicOptions?: boolean;
	// Agent refresh
	onRefreshAgent?: () => void;
	refreshingAgent?: boolean;
	// Optional: compact mode for wizard (less padding)
	compact?: boolean;
	// SSH remote execution enabled for this session
	isSshEnabled?: boolean;
	/**
	 * SSH remote id for this session. When set (and SSH enabled), the panel
	 * probes the remote for `maestro-p` and disables the TUI token-source option
	 * when it's absent there. Omit for local agents.
	 */
	sshRemoteId?: string;
	/**
	 * The agent's Federation host runs its turns. The token source then reads as that host resolves
	 * it: a local agent's default, every source on offer. Everything else stays as over SSH.
	 */
	runsOnHost?: boolean;
	// === Claude Code Batch Mode (claude-code agent only) ===
	// When true, the spawner auto-switches between maestro-p (Time Limits) and
	// `claude --print` (API Limits) based on the latest usage snapshot. Off by default.
	enableMaestroP?: boolean;
	onEnableMaestroPChange?: (value: boolean) => void;
	/** Refinement of the maestro-p opt-in: always-TUI ('interactive') vs auto-switch ('dynamic'). */
	maestroPMode?: 'interactive' | 'dynamic';
	onMaestroPModeChange?: (mode: 'interactive' | 'dynamic') => void;
	maestroPPath?: string;
	onMaestroPPathChange?: (value: string) => void;
	onMaestroPPathBlur?: () => void;
	/** Auto-detected maestro-p path shown as helper text when `maestroPPath` is empty. */
	detectedMaestroPPath?: string;
	// === Codex usage resets (codex agent only) ===
	/**
	 * Spend a rate-limit reset credit automatically when this agent hits a
	 * plan-quota wall. Off by default. Rendered directly under Reasoning Effort,
	 * because that is where the Codex-specific settings end and this is the last
	 * of them.
	 */
	codexAutoResetOnExhaustion?: boolean;
	onCodexAutoResetChange?: (value: boolean) => void;
	/** Renew this agent's Codex login while it sits idle. On by default. */
	codexKeepAlive?: boolean;
	onCodexKeepAliveChange?: (value: boolean) => void;
	/**
	 * How this agent's chat turns reach Codex. `undefined` means `exec`, the
	 * default. Rendered beside the Claude Token Source slot (the two are never
	 * shown together) and only when the handler is supplied.
	 */
	codexTransport?: CodexTransport;
	onCodexTransportChange?: (transport: CodexTransport) => void;
	/** Optional native protocol mode for providers with a qualified native adapter. */
	harnessControlMode?: HarnessControlMode;
	onHarnessControlModeChange?: (mode: HarnessControlMode) => void;
	// === Codex Cyber access program (codex agent only) ===
	/**
	 * Daybreak program every turn of this agent requests. `''` / undefined is
	 * Off. The select renders only when `onCyberAccessProgramChange` is passed,
	 * for the same reason as the usage-reset checkbox above.
	 */
	cyberAccessProgram?: CodexCyberAccessProgram | '';
	onCyberAccessProgramChange?: (value: CodexCyberAccessProgram | '') => void;
	/**
	 * The agent's account access data (`models_cache.json` and config.toml under
	 * its own CODEX_HOME), from `useCodexModelAccess`. With it the Model picker
	 * lists that account's models and marks their Daybreak support, picking one
	 * without it sets this form to Standard, and the panel warns when
	 * the model cannot run, the account is not enrolled, or the model is missing
	 * from the account's list (retired).
	 */
	codexModelAccess?: CodexAccountAccess | null;
}

export function AgentConfigPanel({
	theme,
	agent,
	customPath,
	onCustomPathChange,
	onCustomPathBlur,
	customArgs,
	onCustomArgsChange,
	onCustomArgsBlur,
	customEnvVars,
	customEnvVarsDisabled,
	onEnvVarToggle,
	onEnvVarKeyChange,
	onEnvVarValueChange,
	onEnvVarRemove,
	onEnvVarAdd,
	onEnvVarsBlur,
	hideEnvVars = false,
	hideModelOptions = false,
	modelSources,
	onEnvVarsReplace,
	agentConfig,
	configOptionNotes,
	onConfigChange,
	onConfigBlur,
	availableModels = [],
	loadingModels = false,
	onRefreshModels,
	autoModelFor,
	dynamicOptions = {},
	loadingDynamicOptions = false,
	onRefreshAgent,
	refreshingAgent = false,
	compact = false,
	showBuiltInEnvVars = false,
	isSshEnabled = false,
	sshRemoteId,
	runsOnHost = false,
	// Left undefined when never configured (NOT coerced to false): getClaudeTokenMode
	// reads that "unset" state to default an SSH agent to the TUI. An explicit
	// false (user picked API) collapses to api as usual.
	enableMaestroP,
	onEnableMaestroPChange,
	maestroPMode,
	onMaestroPModeChange,
	maestroPPath = '',
	onMaestroPPathChange,
	onMaestroPPathBlur,
	detectedMaestroPPath,
	codexAutoResetOnExhaustion = false,
	onCodexAutoResetChange,
	codexKeepAlive = true,
	onCodexKeepAliveChange,
	codexTransport = CODEX_DEFAULT_TRANSPORT,
	onCodexTransportChange,
	harnessControlMode = 'current',
	onHarnessControlModeChange,
	cyberAccessProgram = '',
	onCyberAccessProgramChange,
	codexModelAccess = null,
}: AgentConfigPanelProps): JSX.Element {
	const padding = compact ? 'p-2' : 'p-3';
	const program = codexCyberProgramOf(agent.id, cyberAccessProgram);
	const spacing = compact ? 'space-y-2' : 'space-y-3';
	// Probe the SSH remote for maestro-p. When it's known-absent the remote can't
	// run the TUI, so choosing it is refused and the agent runs claude -p
	// (mirrors resolveClaudeSpawnMode, which falls a remote TUI spawn back to api).
	// undefined = unknown (not SSH, still probing, or unreachable): stay optimistic.
	const {
		available: remoteMaestroPAvailable,
		isProbing: remoteMaestroPProbing,
		refresh: refreshRemoteMaestroP,
	} = useRemoteMaestroPAvailable(isSshEnabled ? sshRemoteId : undefined);
	// A host finds maestro-p in more places than the PATH the probe reads.
	const turnsOverSsh = isSshEnabled && !runsOnHost;
	const remoteMaestroPMissing = turnsOverSsh && remoteMaestroPAvailable === false;
	// Detection runs where the agent runs: this computer for a local agent, the
	// SSH remote (over SSH) for a remote or hosted one. The Path field and the
	// Detect button read and act on that one answer in every mode.
	const remoteDetection = useRemoteAgentDetection(agent.id, isSshEnabled ? sshRemoteId : undefined);
	const detectedPath = isSshEnabled ? remoteDetection.path : agent.path;
	const redetectAgent = isSshEnabled
		? () => {
				remoteDetection.redetect();
				refreshRemoteMaestroP();
			}
		: onRefreshAgent;
	const redetectingAgent = isSshEnabled
		? remoteDetection.detecting || remoteMaestroPProbing
		: refreshingAgent;
	// Collapse the stored (enableMaestroP, maestroPMode) pair into the tri-state the
	// segmented "Claude Token Source" selector renders. Source not API => show the
	// maestro-p path input and the live Time/API-limits pill.
	// Over SSH an unconfigured agent defaults to the TUI (Max plan), so pass the
	// SSH flag through - getClaudeTokenMode flips the unset default from api to
	// interactive for remote, except when the remote has no maestro-p.
	const claudeTokenMode = getClaudeTokenMode(
		{ enableMaestroP, maestroPMode },
		{ sshEnabled: turnsOverSsh, sshMaestroPAvailable: remoteMaestroPAvailable }
	);
	// Every agent is offered the same three sources. A source that cannot run
	// where this agent runs is refused with its reason when chosen: Dynamic reads
	// a LOCAL usage snapshot that says nothing about a remote account's quota,
	// and the TUI needs maestro-p on the remote's PATH. A stored choice that
	// cannot run displays (and behaves) as claude -p, mirroring
	// resolveClaudeSpawnMode, and says why; the stored preference is left
	// untouched so disabling SSH restores it.
	const claudeTokenModeRefusal = (mode: ClaudeTokenMode): string | null =>
		turnsOverSsh && mode === 'dynamic'
			? CLAUDE_TOKEN_MODE_REFUSALS.dynamic
			: remoteMaestroPMissing && mode === 'interactive'
				? CLAUDE_TOKEN_MODE_REFUSALS.interactive
				: null;
	const [refusedClaudeTokenMode, setRefusedClaudeTokenMode] = useState<ClaudeTokenMode | null>(
		null
	);
	const shownClaudeTokenModeRefusal = claudeTokenModeRefusal(
		refusedClaudeTokenMode ?? claudeTokenMode
	);
	const displayClaudeTokenMode: ClaudeTokenMode = claudeTokenModeRefusal(claudeTokenMode)
		? 'api'
		: claudeTokenMode;
	const showMaestroPDetails = displayClaudeTokenMode !== 'api';
	// The Maestro-P Path field is the same field in every mode. An agent on a
	// remote runs maestro-p from that computer's PATH (REMOTE_MAESTRO_P_COMMAND),
	// so an override, a path on this computer, is refused there with its reason.
	const maestroPPathField = isSshEnabled
		? {
				value: '',
				disabled: true,
				placeholder: 'maestro-p',
				hint: 'This agent runs maestro-p from the PATH of the computer it runs on, so it cannot be overridden here.',
			}
		: {
				value: maestroPPath,
				disabled: false,
				placeholder: detectedMaestroPPath ?? '/path/to/maestro-p',
				hint: detectedMaestroPPath
					? `Auto-detected: ${detectedMaestroPPath}. Override only if you want a different build.`
					: 'No bundled maestro-p found. Point this at a built copy or rebuild Maestro.',
			};

	// Multi-install chooser state. `activePath` is whatever the Path field
	// currently resolves to; it may be a hand-typed wrapper (or a tilde path
	// that detection reports in expanded form), in which case it won't match
	// any detected option and we surface it as an explicit "Custom" entry
	// rather than letting the <select> silently display the first option.
	// Detection lists every installation where the agent runs (the SSH remote
	// for a remote or hosted agent), so the chooser shows in every mode.
	const detectedPaths = isSshEnabled ? remoteDetection.allPaths : (agent.allPaths ?? []);
	const activePath = customPath || detectedPath || '';
	const activePathIsDetected = detectedPaths.includes(activePath);

	return (
		<div className={spacing}>
			{agent.id === 'grok' && (
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					Full Access uses headless streaming. {getPermissionModeTooltip('standard', agent.id)}{' '}
					{getPermissionModeTooltip('readonly', agent.id)} Select the account through the
					environment variables below; model and effort discovery follows that selection.
				</p>
			)}
			{/* Path input - pre-filled with the path detected where the agent runs, editable to override */}
			<div
				className={`${padding} rounded border`}
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<label
					className="block text-xs font-medium mb-2 flex items-center justify-between"
					style={{ color: theme.colors.textDim }}
				>
					<span>
						Path
						<FederationFieldBadge field="customPath" className="ml-2" />
					</span>
					{onRefreshAgent && redetectAgent && (
						<button
							onClick={redetectAgent}
							className="p-1 rounded hover:bg-white/10 transition-colors flex items-center gap-1"
							title="Re-detect agent path"
							style={{ color: theme.colors.textDim }}
						>
							<RefreshCw className={`w-3 h-3 ${redetectingAgent ? 'animate-spin' : ''}`} />
							<span className="text-xs">Detect</span>
						</button>
					)}
				</label>
				<div className="flex gap-2">
					<input
						type="text"
						// Pre-fills with the path detected where the agent runs, so it can be
						// overridden (an empty customPath means "use the detected binary").
						aria-label="Path"
						value={customPath || detectedPath || ''}
						onChange={(e) => onCustomPathChange(e.target.value)}
						onBlur={() => onCustomPathBlur()}
						onClick={(e) => e.stopPropagation()}
						placeholder={`/path/to/${agent.binaryName}`}
						className="flex-1 p-2 rounded border bg-transparent outline-none text-xs font-mono"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					/>
				</div>
				{/*
				 * Multi-install chooser (e.g. nvm-managed codex alongside a
				 * codex-multi-auth-codex wrapper). Shown whenever detection found
				 * more than one valid binary.
				 */}
				{detectedPaths.length > 1 && (
					<div className="mt-2">
						<label
							className="block text-xs font-medium mb-1"
							style={{ color: theme.colors.textDim }}
						>
							Detected installations ({detectedPaths.length})
						</label>
						<select
							value={activePathIsDetected ? activePath : CUSTOM_PATH_OPTION}
							onChange={(e) => {
								const next = e.target.value;
								if (next === CUSTOM_PATH_OPTION) return;
								onCustomPathChange(next);
								// Persist immediately - selecting from the chooser is an explicit commit.
								// Pass the value directly rather than relying on onCustomPathBlur to read
								// it back out of state: onCustomPathChange above only schedules a state
								// update, so a blur handler reading its own closure would still see the
								// path from before this click, not the one just selected.
								onCustomPathBlur(next);
							}}
							onClick={(e) => e.stopPropagation()}
							className="w-full p-2 rounded border bg-transparent outline-none text-xs font-mono cursor-pointer"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								backgroundColor: theme.colors.bgMain,
							}}
						>
							{!activePathIsDetected && (
								<option value={CUSTOM_PATH_OPTION} style={{ backgroundColor: theme.colors.bgMain }}>
									{activePath ? `Custom: ${activePath}` : 'Custom path'}
								</option>
							)}
							{detectedPaths.map((p) => (
								<option key={p} value={p} style={{ backgroundColor: theme.colors.bgMain }}>
									{p}
								</option>
							))}
						</select>
						<p className="text-xs opacity-50 mt-1">
							Multiple {agent.binaryName} binaries were found. Your selection is saved as the
							default for future agents.
						</p>
					</div>
				)}
				<p className="text-xs opacity-50 mt-2">
					{`Path to the ${agent.binaryName} binary. Edit to override the auto-detected path.`}
				</p>
			</div>

			{/* Claude Token Source selector - Claude Code only. Picks how this agent
			    runs a turn: claude --print, the Claude TUI via maestro-p, or Dynamic
			    (start on the TUI, switch to claude --print when the 5-hour or weekly
			    window is near its limit, then snap back once both windows reset).
			    The mode does not pick the bill: signed in with a plan, both draw
			    from the same plan limits; an API key in the env bills that key. Every
			    agent is offered the same three sources; one that cannot run where the
			    agent runs (Dynamic, or the TUI without maestro-p, on a remote) is
			    refused with its reason when chosen. */}
			{agent.id === 'claude-code' && onEnableMaestroPChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
				>
					<div className="flex items-center gap-2 min-w-0 mb-2">
						<span className="text-xs font-medium" style={{ color: theme.colors.textDim }}>
							Claude Token Source
						</span>
						<FederationFieldBadge field={['enableMaestroP', 'maestroPMode']} />
					</div>
					<ToggleButtonGroup
						options={CLAUDE_TOKEN_MODE_OPTIONS}
						value={displayClaudeTokenMode}
						onChange={(mode) => {
							if (claudeTokenModeRefusal(mode)) {
								setRefusedClaudeTokenMode(mode);
								return;
							}
							setRefusedClaudeTokenMode(null);
							const src = toClaudeTokenModeSource(mode);
							onEnableMaestroPChange(src.enableMaestroP);
							onMaestroPModeChange?.(src.maestroPMode);
						}}
						theme={theme}
					/>
					<p className="text-xs opacity-50 mt-2">
						{CLAUDE_TOKEN_MODE_HINTS[displayClaudeTokenMode]}
					</p>
					{shownClaudeTokenModeRefusal && (
						<p
							className="text-xs mt-2"
							role="status"
							style={{ color: theme.colors.warning ?? theme.colors.accent }}
						>
							{shownClaudeTokenModeRefusal}
							{shownClaudeTokenModeRefusal === CLAUDE_TOKEN_MODE_REFUSALS.interactive && (
								<>
									{' '}
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											openUrl(MAESTRO_P_INSTALL_URL, { ctrlKey: e.ctrlKey || e.metaKey });
										}}
										className="underline hover:no-underline"
										style={{ color: 'inherit' }}
									>
										Install maestro-p
									</button>
								</>
							)}
						</p>
					)}
					{showMaestroPDetails && (
						<div className="mt-3">
							<label
								className="block text-xs font-medium mb-2"
								style={{ color: theme.colors.textDim }}
							>
								Maestro-P Path (optional)
								<FederationFieldBadge field="maestroPPath" className="ml-2" />
							</label>
							<input
								type="text"
								aria-label="Maestro-P Path (optional)"
								value={maestroPPathField.value}
								disabled={maestroPPathField.disabled}
								onChange={(e) => onMaestroPPathChange?.(e.target.value)}
								onBlur={() => onMaestroPPathBlur?.()}
								onClick={(e) => e.stopPropagation()}
								placeholder={maestroPPathField.placeholder}
								className="w-full p-2 rounded border bg-transparent outline-none text-xs font-mono disabled:opacity-50"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							/>
							<p className="text-xs opacity-50 mt-2">{maestroPPathField.hint}</p>
						</div>
					)}
				</div>
			)}

			{/* Codex Transport selector - Codex only, in the same slot the Claude
			    Token Source occupies for Claude. App server is the default preference,
			    not a guarantee: turns the app-server spawner cannot carry (images,
			    Auto Run, Cue) still run on codex exec. Gated on the handler so a
			    surface that does not persist the field shows nothing. */}
			{agent.id === 'codex' && onCodexTransportChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					data-testid="codex-transport-option"
				>
					<span className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
						Codex Transport
						<FederationFieldBadge field="codexTransport" className="ml-2" />
					</span>
					<ToggleButtonGroup
						options={CODEX_TRANSPORT_OPTIONS}
						value={codexTransport}
						onChange={onCodexTransportChange}
						theme={theme}
					/>
					<p className="text-xs opacity-50 mt-2">
						codex app-server is the default: it streams reasoning and runs interactive chat turns
						(locally or over SSH) so a queued message can steer a turn that is already running.
						codex exec is the explicit alternative and never shows reasoning. Image, Auto Run, and
						Cue turns use codex exec on either setting.
					</p>
				</div>
			)}

			{supportsNativeControl(agent.id) && onHarnessControlModeChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					data-testid="harness-control-mode-option"
				>
					<span className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
						Control Mode
						<FederationFieldBadge field="harnessControlMode" className="ml-2" />
					</span>
					<ToggleButtonGroup
						options={HARNESS_CONTROL_OPTIONS}
						value={harnessControlMode}
						onChange={onHarnessControlModeChange}
						theme={theme}
					/>
					<p className="text-xs opacity-50 mt-2">
						current is the default and preserves the existing CLI flow. native control opts into a
						provider protocol with streaming events and native approval prompts where supported.
						Steering semantics vary by provider. SSH turns are not supported in native mode.
					</p>
				</div>
			)}

			{/* OpenCode primary-agent selection, shared with its forks (Kilo).
			    Backed by Custom Arguments (`--agent <name>`) rather than a config
			    option, because Custom Arguments are per-agent while config options
			    are shared by every agent on the provider. */}
			{(agent.id === 'opencode' || agent.id === 'kilo') && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
				>
					<label
						className="block text-xs font-medium mb-2"
						style={{ color: theme.colors.textDim }}
						htmlFor={`${agent.id}-agent-input`}
					>
						{getAgentDisplayName(agent.id)} Agent (optional)
						<FederationFieldBadge field="customArgs" className="ml-2" />
					</label>
					<input
						id={`${agent.id}-agent-input`}
						type="text"
						value={readOpenCodeAgentArg(customArgs)}
						onChange={(e) => onCustomArgsChange(writeOpenCodeAgentArg(customArgs, e.target.value))}
						onBlur={() => onCustomArgsBlur()}
						onClick={(e) => e.stopPropagation()}
						placeholder="build"
						className="w-full p-2 rounded border bg-transparent outline-none text-xs font-mono"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					/>
					<p className="text-xs opacity-50 mt-2">
						Runs as <span className="font-mono">{agent.command} run --agent &lt;name&gt;</span> so
						this Maestro agent keeps that {getAgentDisplayName(agent.id)} agent&apos;s persona,
						model, and instructions. Accepts plugin-provided agents (oh-my-opencode and friends),
						which are resolved at run time even when{' '}
						<span className="font-mono">{agent.command} agent list</span> does not show them. The
						value is stored in Custom Arguments below. Plan mode still forces{' '}
						<span className="font-mono">--agent plan</span>.
					</p>
				</div>
			)}

			{/* Custom CLI arguments input */}
			<div
				className={`${padding} rounded border`}
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<label className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
					Custom Arguments (optional)
					<FederationFieldBadge field="customArgs" className="ml-2" />
				</label>
				<div className="flex gap-2">
					<input
						type="text"
						aria-label="Custom Arguments"
						value={customArgs}
						onChange={(e) => onCustomArgsChange(e.target.value)}
						// Called with no arguments, never handed the FocusEvent: a parent that
						// shares one persist function across these blur props (Director's Notes)
						// would store the event and fail the settings IPC write (MAESTRO-11C).
						onBlur={() => onCustomArgsBlur()}
						onClick={(e) => e.stopPropagation()}
						placeholder="--flag value --another-flag"
						className="flex-1 p-2 rounded border bg-transparent outline-none text-xs font-mono"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					/>
				</div>
				<p className="text-xs opacity-50 mt-2">
					Additional CLI arguments appended to all calls to this agent
				</p>
			</div>

			{/* Custom environment variables input. Hidden when a form supplies its own Provider environment section. */}
			{!hideEnvVars && (
				<AgentEnvVarsSection
					theme={theme}
					toolType={agent.id}
					customEnvVars={customEnvVars}
					customEnvVarsDisabled={customEnvVarsDisabled}
					onEnvVarToggle={onEnvVarToggle}
					onEnvVarKeyChange={onEnvVarKeyChange}
					onEnvVarValueChange={onEnvVarValueChange}
					onEnvVarRemove={onEnvVarRemove}
					onEnvVarAdd={onEnvVarAdd}
					onEnvVarsBlur={onEnvVarsBlur}
					onEnvVarsReplace={onEnvVarsReplace}
					showBuiltInEnvVars={showBuiltInEnvVars}
					compact={compact}
					isSshEnabled={isSshEnabled}
				/>
			)}

			{/* Agent-specific configuration options (contextWindow, model, etc.) */}
			<AgentConfigOptions
				theme={theme}
				agent={agent}
				scope={hideModelOptions ? 'harness' : 'all'}
				agentConfig={agentConfig}
				configOptionNotes={configOptionNotes}
				onConfigChange={onConfigChange}
				onConfigBlur={onConfigBlur}
				availableModels={availableModels}
				loadingModels={loadingModels}
				onRefreshModels={onRefreshModels}
				autoModelFor={autoModelFor}
				modelSources={modelSources}
				dynamicOptions={dynamicOptions}
				loadingDynamicOptions={loadingDynamicOptions}
				compact={compact}
				cyberAccessProgram={cyberAccessProgram}
				onCyberAccessProgramChange={onCyberAccessProgramChange}
				codexModelAccess={codexModelAccess}
			/>

			{/* Cyber access program (Daybreak) - Codex only. A select, not a
			    checkbox: the CLI flag takes a program, and Blue and Red are
			    granted separately. Gated on the handler like the reset below. */}
			{agent.id === 'codex' && onCyberAccessProgramChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					data-testid="codex-cyber-access-option"
				>
					<label
						htmlFor="codex-cyber-access-program"
						className="block text-xs font-medium mb-2"
						style={{ color: theme.colors.textDim }}
					>
						Cyber Access Program
					</label>
					<select
						id="codex-cyber-access-program"
						value={cyberAccessProgram}
						onChange={(e) => {
							const value = e.target.value;
							onCyberAccessProgramChange(isCodexCyberAccessProgram(value) ? value : '');
						}}
						onClick={(e) => e.stopPropagation()}
						className="w-full p-2 rounded border bg-transparent outline-none text-xs cursor-pointer"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							backgroundColor: theme.colors.bgMain,
						}}
					>
						{CODEX_CYBER_ACCESS_OPTIONS.map((opt) => (
							<option
								key={opt.value || 'default'}
								value={opt.value}
								style={{ backgroundColor: theme.colors.bgMain }}
							>
								{opt.label}
							</option>
						))}
					</select>
					<p className="text-xs opacity-50 mt-2" data-testid="codex-cyber-access-description">
						{CODEX_CYBER_ACCESS_DESCRIPTION}{' '}
						{!program && codexModelAccess && (
							<span data-testid="codex-cyber-access-default">
								{codexModelAccess.daybreakDefault
									? 'Its config.toml has daybreak = true, so today that means Daybreak on every turn.'
									: 'Its config.toml does not turn Daybreak on, so today that means Standard.'}{' '}
							</span>
						)}
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								openUrl(CODEX_DAYBREAK_HELP_URL, { ctrlKey: e.ctrlKey || e.metaKey });
							}}
							className="underline hover:no-underline"
							style={{ color: 'inherit' }}
						>
							What is Daybreak?
						</button>{' '}
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								openUrl(CODEX_DAYBREAK_APPLY_URL, { ctrlKey: e.ctrlKey || e.metaKey });
							}}
							className="underline hover:no-underline"
							style={{ color: 'inherit' }}
						>
							Apply for access
						</button>
					</p>
				</div>
			)}

			{/* Keep the login alive - Codex only, and only on a form that saves it. */}
			{agent.id === 'codex' && onCodexKeepAliveChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					data-testid="codex-keep-alive-option"
				>
					<label className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
						Keep Alive
						<FederationFieldBadge field="codexKeepAlive" className="ml-2" />
					</label>
					<label
						className="flex items-center gap-2 cursor-pointer"
						onClick={(e) => e.stopPropagation()}
					>
						<input
							type="checkbox"
							checked={codexKeepAlive}
							onChange={(e) => onCodexKeepAliveChange(e.target.checked)}
							className="w-4 h-4"
							style={{ accentColor: theme.colors.accent }}
							aria-label="Keep this agent's Codex login alive while it is idle"
						/>
						<span className="text-xs" style={{ color: theme.colors.textMain }}>
							Keep this agent&apos;s Codex login alive while it is idle
						</span>
					</label>
					<p className="text-xs opacity-50 mt-2">
						On by default. Maestro checks the login once a day where the agent runs, asks Codex to
						renew it when it is a week old, and tells you if it has ended. This uses none of your
						plan. Agents that share the login keep it alive for each other.
					</p>
				</div>
			)}
			{/* Automatic usage resets - Codex only, and last, so it sits directly
			    under Reasoning Effort where the Codex settings end.

			    Gated on the handler as well as the provider: the panel is shared
			    with surfaces that do not persist this flag, and a checkbox whose
			    change goes nowhere is worse than no checkbox. */}
			{agent.id === 'codex' && onCodexAutoResetChange && (
				<div
					className={`${padding} rounded border`}
					style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					data-testid="codex-auto-reset-option"
				>
					<label className="block text-xs font-medium mb-2" style={{ color: theme.colors.textDim }}>
						Automatic Usage Resets
						<FederationFieldBadge field="codexAutoResetOnExhaustion" className="ml-2" />
					</label>
					<label
						className="flex items-center gap-2 cursor-pointer"
						onClick={(e) => e.stopPropagation()}
					>
						<input
							type="checkbox"
							checked={codexAutoResetOnExhaustion}
							onChange={(e) => onCodexAutoResetChange(e.target.checked)}
							className="w-4 h-4"
							style={{ accentColor: theme.colors.accent }}
							aria-label="Automatically redeem a reset credit when usage limits are hit"
						/>
						<span className="text-xs" style={{ color: theme.colors.textMain }}>
							Redeem a reset credit when this agent hits its usage limit
						</span>
					</label>
					<p className="text-xs opacity-50 mt-2">
						Off by default. Reset credits are granted by OpenAI, are limited, expire, and cannot be
						refunded - so Maestro only spends one when the account is actually blocked and the reset
						would take effect. Manage them under Usage Dashboard - Provider Usage.
					</p>
				</div>
			)}
		</div>
	);
}

/** The Codex Cyber Access program in force for a provider, or null (unset, or not Codex). */
function codexCyberProgramOf(
	agentId: string,
	cyberAccessProgram: CodexCyberAccessProgram | ''
): CodexCyberAccessProgram | null {
	return agentId === 'codex' && isCodexCyberAccessProgram(cyberAccessProgram)
		? cyberAccessProgram
		: null;
}

/**
 * Codex: the models the Model field offers, which of them support Daybreak, and
 * the warning for a saved model that cannot run or is gone from the account's
 * list. Any other provider gets its list unchanged.
 */
function useCodexModelChoices(
	agentId: string,
	availableModels: string[],
	currentModel: string,
	cyberAccessProgram: CodexCyberAccessProgram | '',
	codexModelAccess: CodexAccountAccess | null
): {
	modelOptions: string[];
	codexModelIssue: string | null;
	daybreak: CodexDaybreakControl | null;
} {
	const isCodex = agentId === 'codex';
	const program = codexCyberProgramOf(agentId, cyberAccessProgram);
	const codexCatalog = codexModelAccess?.models ?? null;
	// The agent's own account list when we have it: `availableModels` is read
	// from Maestro's default CODEX_HOME, which may be a different account.
	const modelOptions = useMemo(
		() => (isCodex && codexCatalog ? codexListedModels(codexCatalog) : availableModels),
		[isCodex, availableModels, codexCatalog]
	);
	const daybreak = useCodexDaybreak(isCodex ? codexModelAccess : null, program, program, '');
	const codexModelIssue = isCodex
		? describeCodexModelIssue(codexModelAccess, currentModel, program)
		: null;
	return { modelOptions, codexModelIssue, daybreak };
}

export type AgentConfigOptionScope = 'all' | 'harness' | 'model';

export interface AgentConfigOptionsProps extends Pick<
	AgentConfigPanelProps,
	| 'theme'
	| 'agent'
	| 'agentConfig'
	| 'configOptionNotes'
	| 'onConfigChange'
	| 'onConfigBlur'
	| 'availableModels'
	| 'loadingModels'
	| 'onRefreshModels'
	| 'autoModelFor'
	| 'dynamicOptions'
	| 'loadingDynamicOptions'
	| 'compact'
	| 'cyberAccessProgram'
	| 'onCyberAccessProgramChange'
	| 'codexModelAccess'
> {
	/**
	 * Which of the provider's config options to draw: `model` the model ones
	 * (`isModelConfigOption`), `harness` the rest, `all` both.
	 */
	scope?: AgentConfigOptionScope;
	/**
	 * Local Models source models the Model field lists after the provider's, and
	 * the agent's model source. Omit for a surface whose agent runs on its
	 * provider only (the group chat moderator).
	 */
	modelSources?: ModelSourceChoices;
	/** Drawn at the foot of the Model field: the model source details. */
	modelSourceDetails?: ReactNode;
}

/**
 * The provider's config options, one fieldset each. `AgentConfigPanel` draws
 * them under the harness settings; a tabbed agent form draws the model ones on
 * its Models tab instead (`scope="model"`), with the same props.
 */
export function AgentConfigOptions({
	theme,
	agent,
	scope = 'all',
	agentConfig,
	configOptionNotes,
	onConfigChange,
	onConfigBlur,
	availableModels = [],
	loadingModels = false,
	onRefreshModels,
	autoModelFor,
	modelSources,
	modelSourceDetails,
	dynamicOptions = {},
	loadingDynamicOptions = false,
	compact = false,
	cyberAccessProgram = '',
	onCyberAccessProgramChange,
	codexModelAccess = null,
}: AgentConfigOptionsProps): JSX.Element | null {
	const callOnConfigBlurSafely = (key: string, committedValue: any) => {
		const maybePromise = onConfigBlur(key, committedValue);
		if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
			void (maybePromise as Promise<void>).catch((error: unknown) => {
				logger.error(`Failed to persist config field "${key}":`, undefined, error);
			});
		}
	};
	const autoModel = useAutoModelChoice(
		autoModelFor ? { toolType: agent.id as ToolType, ...autoModelFor } : null
	);
	const { modelOptions, codexModelIssue, daybreak } = useCodexModelChoices(
		agent.id,
		availableModels,
		typeof agentConfig.model === 'string' ? agentConfig.model : '',
		cyberAccessProgram,
		codexModelAccess
	);
	const handleConfigChange = (key: string, value: any) => {
		onConfigChange(key, value);
		// A model without Daybreak takes the form to Standard with it. The Cyber
		// Access field is in the same form, so the user sees it before Save.
		if (key === 'model' && codexDaybreakPatchForModel(daybreak, String(value ?? ''))) {
			onCyberAccessProgramChange?.('standard');
		}
	};
	const padding = compact ? 'p-2' : 'p-3';
	const options = (agent.configOptions ?? []).filter(
		(option) => scope === 'all' || isModelConfigOption(option.key) === (scope === 'model')
	);
	if (options.length === 0) return null;

	return (
		<>
			{options.map((option: AgentConfigOption) => {
				const sourcesHere = option.key === 'model' ? modelSources : undefined;
				return (
					<fieldset
						key={option.key}
						disabled={option.key === 'model' && !agent.capabilities?.supportsModelSelection}
						className={`${padding} min-w-0 rounded border`}
						style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
					>
						<label
							className="block text-xs font-medium mb-2"
							style={{ color: theme.colors.textDim }}
						>
							{option.label}
							<FederationFieldBadge field={federationFieldOfOption(option.key)} className="ml-2" />
						</label>
						{option.type === 'number' && (
							<input
								type="number"
								aria-label={option.label}
								value={agentConfig[option.key] ?? option.default}
								onChange={(e) => {
									const value = e.target.value === '' ? 0 : parseInt(e.target.value, 10);
									onConfigChange(option.key, isNaN(value) ? 0 : value);
								}}
								onBlur={(e) => {
									const value = e.target.value === '' ? 0 : parseInt(e.target.value, 10);
									callOnConfigBlurSafely(option.key, isNaN(value) ? 0 : value);
								}}
								onClick={(e) => e.stopPropagation()}
								placeholder={option.default?.toString() || '0'}
								min={0}
								className="w-full p-2 rounded border bg-transparent outline-none text-xs font-mono"
								style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
							/>
						)}
						{option.type === 'text' && (
							<ModelTextInput
								theme={theme}
								option={option}
								value={agentConfig[option.key] ?? option.default}
								onChange={(value) => handleConfigChange(option.key, value)}
								onBlur={(committedValue) => callOnConfigBlurSafely(option.key, committedValue)}
								availableOptions={
									option.key === 'model' ? modelOptions : (dynamicOptions[option.key] ?? [])
								}
								loadingOptions={option.key === 'model' ? loadingModels : loadingDynamicOptions}
								disabled={option.key === 'model' && !agent.capabilities?.supportsModelSelection}
								autoModel={option.key === 'model' ? autoModel : null}
								daybreak={option.key === 'model' ? daybreak : null}
								sources={sourcesHere}
								providerLabel={agent.name}
								onRefreshModels={
									option.key === 'model' && agent.capabilities?.supportsModelSelection
										? onRefreshModels
										: undefined
								}
							/>
						)}
						{option.type === 'checkbox' && (
							<label
								className="flex items-center gap-2 cursor-pointer"
								onClick={(e) => e.stopPropagation()}
							>
								<input
									type="checkbox"
									checked={agentConfig[option.key] ?? option.default}
									onChange={(e) => {
										onConfigChange(option.key, e.target.checked);
										// Immediately persist checkbox changes
										callOnConfigBlurSafely(option.key, e.target.checked);
									}}
									className="w-4 h-4"
									style={{ accentColor: theme.colors.accent }}
								/>
								<span className="text-xs" style={{ color: theme.colors.textMain }}>
									Enabled
								</span>
							</label>
						)}
						{option.type === 'select' &&
							(() => {
								// Dynamic selects get their options from IPC discovery
								const opts =
									option.dynamic && dynamicOptions[option.key]?.length
										? dynamicOptions[option.key]
										: option.options;
								if (!opts || opts.length === 0) {
									if (option.dynamic && loadingDynamicOptions) {
										return (
											<p className="text-xs" style={{ color: theme.colors.textDim }}>
												Loading options...
											</p>
										);
									}
									return null;
								}
								return (
									<select
										aria-label={option.label}
										value={agentConfig[option.key] ?? option.default ?? ''}
										onChange={(e) => {
											onConfigChange(option.key, e.target.value);
											callOnConfigBlurSafely(option.key, e.target.value);
										}}
										onClick={(e) => e.stopPropagation()}
										className="w-full p-2 rounded border bg-transparent outline-none text-xs cursor-pointer"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
											backgroundColor: theme.colors.bgMain,
										}}
									>
										{opts.map((opt) => (
											<option
												key={opt}
												value={opt}
												style={{ backgroundColor: theme.colors.bgMain }}
											>
												{option.optionLabels?.[opt] ?? (opt || '(default)')}
											</option>
										))}
									</select>
								);
							})()}
						{option.key === 'model' && !agent.capabilities?.supportsModelSelection && (
							<p className="text-xs mt-2" style={{ color: theme.colors.textDim }}>
								Model selection is unavailable for this provider.
							</p>
						)}
						{configOptionNotes?.[option.key] && (
							<p
								className="text-xs mt-2"
								style={{ color: theme.colors.warning }}
								data-testid={`config-option-note-${option.key}`}
							>
								{configOptionNotes[option.key]}
							</p>
						)}
						{option.key === 'model' && codexModelIssue && (
							<p
								className="text-xs mt-2"
								style={{ color: theme.colors.warning }}
								data-testid="codex-model-warning"
							>
								{codexModelIssue}
							</p>
						)}
						<p className="text-xs opacity-50 mt-2">{option.description}</p>
						{option.key === 'model' && modelSourceDetails}
					</fieldset>
				);
			})}
		</>
	);
}
