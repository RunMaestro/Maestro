import { useEffect, useMemo, useState } from 'react';
import { Waypoints } from 'lucide-react';
import { LOCAL_MODEL_TASKS } from '../../../../../shared/local-models/tasks';
import {
	formatModelMapSlotSpec,
	MODEL_MAP_ROLE_DESCRIPTIONS,
	MODEL_MAP_ROLE_LABELS,
	MODEL_MAP_ROLES,
	isModelMapTaskRole,
	modelMapSlotLabel,
	modelMapSlotProblem,
	parseModelMapSlotSpec,
	SESSION_PROVIDER_SLOT,
	tasksInheritingModelMapRole,
	withModelMapSlot,
	type ModelMapRole,
	type ModelMapSlot,
} from '../../../../../shared/local-models/model-map';
import { getAgentDisplayName } from '../../../../../shared/agentMetadata';
import { useAgentModelEffortOptions } from '../../../../hooks/agent/useAgentModelEffortOptions';
import {
	usePoolModels,
	type LocalModelEndpointsState,
	type LocalModelsState,
} from '../../../../hooks/localModels';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { ModelTextInput } from '../../../shared/AgentConfigPanel';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import { SectionCard } from '../DisplayTab/components/SectionCard';
import { AssignmentOptionElements } from './AssignmentOptionElements';
import { CardWarning, SOURCE_COLUMN_CLASS } from './CardParts';
import { CHOOSE_MODEL_LABEL } from './TaskModelPicker';
import {
	buildModelMapSlotSources,
	modelMapSlotSourceValue,
	type ModelMapSlotSource,
} from './assignmentOptions';

export interface ModelMapSettingsProps {
	theme: Theme;
	models: LocalModelsState;
	endpoints: LocalModelEndpointsState;
}

interface DetectedProviders {
	agents: { id: string; name: string }[];
	loaded: boolean;
	failed: boolean;
}

/**
 * The installed provider agents a slot can pick. The tab mounts only while it
 * is the one on screen, so this runs when the user opens it, not at app start.
 */
function useDetectedProviders(): DetectedProviders {
	const [state, setState] = useState<DetectedProviders>({
		agents: [],
		loaded: false,
		failed: false,
	});
	useEffect(() => {
		let cancelled = false;
		window.maestro.agents
			.detect()
			.then((agents) => {
				if (cancelled) return;
				setState({
					agents: agents
						.filter((a) => a.available && !a.hidden && a.id !== 'terminal')
						.map((a) => ({ id: a.id, name: a.name })),
					loaded: true,
					failed: false,
				});
			})
			.catch(() => {
				// Detection failing must not hide a stored provider: the select
				// would fall back to its first option and read "Session provider"
				// while tasks kept routing to the stored agent. Record the failure
				// so the value stays visible, just unverified.
				if (!cancelled) setState((prev) => ({ ...prev, failed: true }));
			});
		return () => {
			cancelled = true;
		};
	}, []);
	return state;
}

/**
 * The Model Map: the Agent model and the Housekeeping model, the two models a
 * System Two task can point at instead of naming one of its own, and the Refusal
 * model, which answers what a tab's own model refused. Each slot is picked in two
 * steps: where the model comes from (a provider agent, the installed models, or an
 * endpoint), then the model. The same map
 * `maestro-cli models map` reads and writes.
 */
export function ModelMapSettings({ theme, models, endpoints }: ModelMapSettingsProps) {
	const modelMap = useSettingsStore((s) => s.modelMap);
	const setModelMap = useSettingsStore((s) => s.setModelMap);
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	const sideStepsRefusals = useSettingsStore((s) => s.refusalSideStepEnabled);
	const providers = useDetectedProviders();

	function usage(role: ModelMapRole): string {
		if (!isModelMapTaskRole(role)) {
			return sideStepsRefusals
				? 'Used when a model refuses a chat message.'
				: 'Not used while Side-step refusals is Off.';
		}
		const tasks = tasksInheritingModelMapRole(assignments, role);
		return tasks.length > 0
			? `Used by: ${tasks.map((taskId) => LOCAL_MODEL_TASKS[taskId].label).join(', ')}`
			: 'No task uses it yet.';
	}

	return (
		<div data-setting-id="local-models-model-map">
			<SettingsSectionHeading
				icon={Waypoints}
				description="The models Maestro reaches for. A task below set to Agent model or Housekeeping model follows the choice here, or picks a model of its own. The Refusal model answers what your own model refused."
			>
				Model Map
			</SettingsSectionHeading>
			<SectionCard theme={theme} divided>
				{MODEL_MAP_ROLES.map((role) => (
					<ModelMapSlotField
						key={role}
						theme={theme}
						role={role}
						slot={modelMap[role]}
						onChange={(slot) => setModelMap(withModelMapSlot(modelMap, role, slot))}
						providers={providers}
						models={models}
						endpoints={endpoints}
						usage={usage(role)}
					/>
				))}
				<p className="text-xs-plus opacity-55">
					Context grooming and transfer need tools, so they use the Housekeeping model only while it
					is a provider, and the session provider otherwise.
				</p>
			</SectionCard>
		</div>
	);
}

interface ProviderModelFieldProps {
	theme: Theme;
	slotLabel: string;
	agentId: string;
	modelId: string | undefined;
	/** Undefined hands the choice back to the provider's default model. */
	onChange: (modelId: string | undefined) => void;
}

/**
 * Which of a provider's models a slot runs on. Only the picked provider is asked
 * for its list: discovery can start that provider's CLI. A typed model id is
 * accepted too, for a provider that lists none.
 */
function ProviderModelField({
	theme,
	slotLabel,
	agentId,
	modelId,
	onChange,
}: ProviderModelFieldProps) {
	const { models, defaultModel, loaded, refreshModels, refreshingModels } =
		useAgentModelEffortOptions(agentId);
	return (
		<ModelTextInput
			theme={theme}
			option={{
				key: 'model',
				label: `${slotLabel} on ${getAgentDisplayName(agentId)}`,
				default: defaultModel ? `Default model (${defaultModel})` : 'Default model',
			}}
			value={modelId ?? ''}
			onChange={(value) => onChange(value.trim() || undefined)}
			// Every change is saved as it is made.
			onBlur={() => {}}
			availableOptions={models}
			loadingOptions={!loaded || refreshingModels}
			onRefreshModels={() => void refreshModels()}
		/>
	);
}

interface SourceModelSelectProps {
	theme: Theme;
	slotLabel: string;
	source: ModelMapSlotSource;
	/** The slot's model spec, or empty while none of this source is chosen. */
	value: string;
	onChange: (spec: string) => void;
}

/** Which of a source's models a slot runs on. */
function SourceModelSelect({ theme, slotLabel, source, value, onChange }: SourceModelSelectProps) {
	return (
		<select
			aria-label={`${slotLabel} on ${source.label}`}
			value={value}
			onChange={(e) => onChange(e.target.value)}
			className="w-full p-1.5 rounded border bg-transparent outline-none text-xs"
			style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
		>
			{!value && (
				<option value="" disabled>
					{CHOOSE_MODEL_LABEL}
				</option>
			)}
			<AssignmentOptionElements groups={source.groups} />
		</select>
	);
}

interface ModelMapSlotFieldProps {
	theme: Theme;
	role: ModelMapRole;
	slot: ModelMapSlot;
	onChange: (slot: ModelMapSlot) => void;
	providers: DetectedProviders;
	models: LocalModelsState;
	endpoints: LocalModelEndpointsState;
	/** The line under the slot: what runs on it. */
	usage: string;
}

function ModelMapSlotField({
	theme,
	role,
	slot,
	onChange,
	providers,
	models,
	endpoints,
	usage,
}: ModelMapSlotFieldProps) {
	const [problem, setProblem] = useState<string | null>(null);
	// A source picked before its model. A slot cannot hold a source alone, so the
	// slot keeps what it had until a model is picked. Tied to that slot value: a
	// change from elsewhere (the CLI, another window) drops it.
	const [pending, setPending] = useState<{ source: string; slot: ModelMapSlot } | null>(null);
	const poolModels = usePoolModels();
	const sources = useMemo(
		() =>
			buildModelMapSlotSources(role, slot, {
				listings: models.listings,
				endpoints: endpoints.endpoints,
				endpointModels: endpoints.models,
				poolModels,
			}),
		[role, slot, models.listings, endpoints.endpoints, endpoints.models, poolModels]
	);
	const agentId = slot.type === 'provider' ? slot.agentId : undefined;
	const pendingSource =
		pending?.slot === slot ? sources.find((source) => source.value === pending.source) : undefined;
	const source =
		pendingSource ?? sources.find((candidate) => candidate.value === modelMapSlotSourceValue(slot));
	// The first picker names where the model comes from, never the model itself.
	const selected = source?.value ?? formatModelMapSlotSpec({ type: 'provider', agentId });

	// A stored agent that matches no option would make the <select> render its
	// FIRST option ("Session provider") while tasks route to the stored agent.
	// Two causes, two messages: detection succeeded and the agent is gone, or
	// detection failed and nothing is known.
	const known = providers.agents.some((agent) => agent.id === agentId);
	const missingAgentId = providers.loaded && agentId && !known ? agentId : null;
	const unverifiedAgentId = providers.failed && agentId && !known ? agentId : null;
	const unmatchedAgentId = missingAgentId ?? unverifiedAgentId;

	function chooseSource(value: string) {
		const next = sources.find((candidate) => candidate.value === value);
		if (!next) {
			choose(value);
			return;
		}
		if (value === modelMapSlotSourceValue(slot)) {
			setPending(null);
			return;
		}
		const options = next.groups.flatMap((group) => group.options);
		if (options.length === 1) {
			choose(options[0].value);
			return;
		}
		setProblem(null);
		setPending({ source: value, slot });
	}

	function choose(spec: string) {
		setProblem(null);
		setPending(null);
		const next = parseModelMapSlotSpec(spec);
		const invalid = next ? modelMapSlotProblem(next) : `"${spec}" is not a model choice.`;
		if (!next || invalid) {
			setProblem(invalid);
			return;
		}
		onChange(next);
	}

	const selectId = `model-map-${role}-select`;
	const label = MODEL_MAP_ROLE_LABELS[role];
	const isTaskSlot = isModelMapTaskRole(role);
	return (
		<div className="space-y-1.5" data-testid={`model-map-${role}`}>
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<label
						className="text-sm font-medium block"
						style={{ color: theme.colors.textMain }}
						htmlFor={selectId}
					>
						{label}
					</label>
					<p className="text-xs opacity-70 mt-0.5">{MODEL_MAP_ROLE_DESCRIPTIONS[role]}</p>
					<p className="text-xs-plus opacity-55 mt-1" data-testid={`model-map-${role}-used-by`}>
						{usage}
					</p>
				</div>
				<div className={`${SOURCE_COLUMN_CLASS} space-y-1.5`}>
					<select
						id={selectId}
						value={selected}
						onChange={(e) => chooseSource(e.target.value)}
						className="w-full p-1.5 rounded border bg-transparent outline-none text-xs"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					>
						<option value={formatModelMapSlotSpec(SESSION_PROVIDER_SLOT)}>
							{isTaskSlot ? 'Session provider (same as the tab)' : 'Not set'}
						</option>
						<optgroup label="Providers">
							{providers.agents.map((agent) => (
								<option key={agent.id} value={`provider:${agent.id}`}>
									{agent.name}
								</option>
							))}
							{unmatchedAgentId && (
								<option value={`provider:${unmatchedAgentId}`}>
									{unmatchedAgentId} {missingAgentId ? '(not installed)' : '(unverified)'}
								</option>
							)}
						</optgroup>
						{sources.length > 0 && (
							<optgroup label="Model sources">
								{sources.map((candidate) => (
									<option key={candidate.value} value={candidate.value}>
										{candidate.label}
									</option>
								))}
							</optgroup>
						)}
					</select>
					{source && (
						<SourceModelSelect
							theme={theme}
							slotLabel={label}
							source={source}
							value={pendingSource ? '' : formatModelMapSlotSpec(slot)}
							onChange={choose}
						/>
					)}
					{pendingSource && (
						<p className="text-xs opacity-70">
							Until you pick a model, this stays on{' '}
							{modelMapSlotLabel(slot, endpoints.endpoints, role)}.
						</p>
					)}
					{!source && slot.type === 'provider' && agentId && (
						<ProviderModelField
							key={agentId}
							theme={theme}
							slotLabel={label}
							agentId={agentId}
							modelId={slot.modelId}
							onChange={(modelId) =>
								onChange({ type: 'provider', agentId, ...(modelId ? { modelId } : {}) })
							}
						/>
					)}
				</div>
			</div>
			{missingAgentId && (
				<CardWarning theme={theme}>
					This agent is no longer available.{' '}
					{isTaskSlot
						? `Tasks on the ${label} will fail until you pick another.`
						: 'A refused message cannot be asked again until you pick another.'}
				</CardWarning>
			)}
			{!missingAgentId && unverifiedAgentId && (
				<CardWarning theme={theme}>
					Could not check installed agents. This selection is still in use.
				</CardWarning>
			)}
			{problem && (
				<p className="text-xs" style={{ color: theme.colors.error }}>
					{problem}
				</p>
			)}
		</div>
	);
}
