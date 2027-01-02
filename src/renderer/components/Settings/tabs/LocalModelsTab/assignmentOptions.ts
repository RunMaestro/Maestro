/**
 * The source choices a task's Assignments picker offers, as plain data so the
 * filtering rules are testable without rendering a `<select>`.
 *
 * A task is offered only sources that can do its job:
 * - Off, always.
 * - Agent model and Housekeeping model (the Model Map slots), only for a task
 *   that accepts them (`allowsModelMap`). Each label names what its slot runs
 *   on when the map is passed, so the picker reads "Housekeeping model: Qwen3
 *   1.7B" rather than a bare role.
 * - System One, only when the task declares typed questions for an engine
 *   (`taskAcceptsSystemOne`) and an engine is chosen. Its label names the engine
 *   in force (`systemOneAssignmentLabel`), so a local judge is never read as Jev.
 * - Installed local models of a kind the task accepts (`taskAcceptsLocalKind`),
 *   except one the task records as measured-unfit (`unofferedLocalModels`).
 * - Every installed classifier together (`local-ensemble`), after them, only
 *   for a classifier task (`taskAcceptsLocalEnsemble`) with two or more of
 *   them installed: with one, the choice is that model.
 * - Models of enabled endpoints, only when an endpoint can serve that need
 *   (`endpointServesNeed`). Endpoints do not report a model's kind, so every
 *   listed model is offered and readiness names a wrong pick.
 *
 * - Local models of an accepted kind that only another computer in the Maestro
 *   Pool has. They are ordinary local models: where one runs is not a choice.
 *
 * A `localFirst` task (model routing) treats System One as one router among
 * several, so its picker reads differently: local models first, in the order
 * they are recommended (an embedding model, then judge text models smallest
 * first, then the other text models), then endpoints, and System One LAST.
 * Every source says which router it is and whether its answer is calibrated
 * (`modelRouterSourceNote`).
 *
 * The task's CURRENT assignment is always present, even when it fits none of
 * the above (a model not downloaded yet, an endpoint that was removed): a
 * `<select>` whose value matches no option renders its first option, so the
 * picker would read "Off" while the stored source is what the task runs on.
 * Option values are the shared assignment spelling
 * (`formatLocalModelAssignmentSpec`), the same one `maestro-cli models assign`
 * takes.
 */

import type { LocalModelListing } from '../../../../../main/local-models/service';
import type { LocalModelEndpoint } from '../../../../../shared/local-models/endpoints';
import { formatNameList } from '../../../../../shared/formatters';
import { getLocalModel } from '../../../../../shared/local-models/model-catalog';
import {
	modelRouterKind,
	modelRouterSourceNote,
} from '../../../../../shared/local-models/model-routing-task';
import {
	systemOneAssignmentLabel,
	type SystemOneEngineChoice,
} from '../../../../../shared/local-models/system-one-settings';
import {
	endpointServesNeed,
	formatLocalModelAssignmentSpec,
	isLocalModelOfferedForTask,
	LOCAL_ENSEMBLE_ASSIGNMENT,
	LOCAL_ENSEMBLE_ASSIGNMENT_LABEL,
	LOCAL_MODEL_TASKS,
	localModelAssignmentSourceLabel,
	OFF_ASSIGNMENT,
	SYSTEM_ONE_ASSIGNMENT,
	taskAcceptsLocalEnsemble,
	taskAcceptsLocalKind,
	taskAcceptsSystemOne,
	type LocalModelAssignment,
	type LocalModelTaskDefinition,
} from '../../../../../shared/local-models/tasks';
import {
	isRecommendedForModelMapRole,
	MODEL_MAP_ASSIGNMENTS,
	MODEL_MAP_REFERENCE_TASK,
	MODEL_MAP_ROLE_LABELS,
	MODEL_MAP_TASK_ROLES,
	modelMapSlotLabel,
	parseModelMapSlotSpec,
	type ModelMap,
	type ModelMapTaskRole,
	type ModelMapSlot,
} from '../../../../../shared/local-models/model-map';
import { POOL_NAME, type PoolModelReport } from '../../../../../shared/local-models/pool';
import { LOCAL_MODEL_ROLE_LABELS } from '../../../../../shared/local-models/library';
import type { EndpointModelsState } from '../../../../hooks/localModels';

export interface AssignmentOption {
	/** An assignment spec, readable by `parseLocalModelAssignmentSpec`. */
	value: string;
	label: string;
}

export interface AssignmentOptionGroup {
	/** `null` for the ungrouped head (Off, the Model Map slots). */
	label: string | null;
	options: AssignmentOption[];
}

export interface AssignmentOptionSources {
	listings: readonly LocalModelListing[];
	endpoints: readonly LocalModelEndpoint[];
	/** Per endpoint id, as `useLocalModelEndpoints` reports it. */
	endpointModels: Readonly<Record<string, EndpointModelsState>>;
	/**
	 * The System One engine in force, from `useSystemOne()`. Absent (a surface
	 * that does not read it, or a report still loading) reads as no engine.
	 */
	systemOneEngine?: SystemOneEngineChoice;
	/** Whether that engine's numbers are calibrated, from its report. Absent, the engine decides. */
	systemOneCalibrated?: boolean;
	/** Models only other computers in the Maestro Pool have, from `usePoolModels()`. */
	poolModels?: readonly PoolModelReport[];
	/** The Model Map in force, so each slot option names what it runs on. */
	modelMap?: ModelMap;
}

export const LOCAL_MODELS_GROUP_LABEL = 'Local models';
export const SYSTEM_ONE_GROUP_LABEL = 'System One';

/**
 * Where a catalog model stands in a `localFirst` picker: the task's other
 * kinds first (for model routing, the embedding model: the fastest router),
 * then text models that carry the judge role, then the rest.
 */
function localFirstRank(task: LocalModelTaskDefinition, entry: LocalModelListing['entry']): number {
	if (entry.kind !== task.needs) return 0;
	return entry.roles?.includes('judge') ? 1 : 2;
}

/** A `localFirst` task's installed models in the order they are recommended. */
function recommendedFirst(
	task: LocalModelTaskDefinition,
	listings: readonly LocalModelListing[]
): LocalModelListing[] {
	return [...listings].sort(
		(a, b) =>
			localFirstRank(task, a.entry) - localFirstRank(task, b.entry) || a.entry.bytes - b.entry.bytes
	);
}

/**
 * A source's label with what a `localFirst` picker says beside it: which
 * router the source is, and whether its answer is calibrated.
 */
function withRouterNote(
	label: string,
	assignment: LocalModelAssignment,
	systemOneEngine: SystemOneEngineChoice,
	systemOneCalibrated: boolean | undefined
): string {
	const kind = modelRouterKind(assignment);
	if (!kind) return label;
	const note = modelRouterSourceNote(kind, systemOneEngine, systemOneCalibrated);
	return kind === 'system-one' ? `${label}, ${note}` : `${label} (${note})`;
}

/** The models an endpoint listed, or none while loading or after a failure. */
function listedModelIds(state: EndpointModelsState | undefined): string[] {
	if (!state || !('ok' in state) || !state.ok) return [];
	return state.models.map((model) => model.id);
}

/** How a current assignment no option covers is labeled, so the reason is visible in the picker. */
function unlistedLabel(
	assignment: LocalModelAssignment,
	endpoints: readonly LocalModelEndpoint[],
	installedModelIds: ReadonlySet<string>,
	systemOneEngine: SystemOneEngineChoice
): string {
	const source = localModelAssignmentSourceLabel(assignment, endpoints);
	if (assignment.type === 'local') {
		if (installedModelIds.has(assignment.modelId)) return `${source} (not recommended)`;
		return `${source} (${getLocalModel(assignment.modelId) ? 'not installed' : 'not in catalog'})`;
	}
	if (assignment.type === 'endpoint') {
		const endpoint = endpoints.find((candidate) => candidate.id === assignment.endpointId);
		if (!endpoint) return `${source} (endpoint removed)`;
		return `${source} (${endpoint.enabled ? 'not listed' : 'disabled'})`;
	}
	// System One is offered whenever an engine is chosen, so this is a task left
	// on it after the engine was switched off. The label says so.
	if (assignment.type === 'system-one') return systemOneAssignmentLabel(systemOneEngine);
	// Offered while two or more members are installed, so fewer are left.
	if (assignment.type === 'local-ensemble') return `${source} (fewer than two installed)`;
	// Off and the Model Map slots are always offered when they are valid, so
	// this is only reached for a slot the task does not accept.
	return 'Model Map slot (not available for this task)';
}

/** A Model Map slot option's label: the slot, and what it runs on when the map is known. */
export function modelMapOptionLabel(
	role: ModelMapTaskRole,
	modelMap: ModelMap | undefined,
	endpoints: readonly LocalModelEndpoint[]
): string {
	const label = MODEL_MAP_ROLE_LABELS[role];
	return modelMap ? `${label}: ${modelMapSlotLabel(modelMap[role], endpoints)}` : label;
}

export function buildAssignmentOptionGroups(
	task: LocalModelTaskDefinition,
	current: LocalModelAssignment,
	sources: AssignmentOptionSources
): AssignmentOptionGroup[] {
	const localFirst = task.localFirst === true;
	const systemOneEngine = sources.systemOneEngine ?? 'off';
	/** An option for a source, labeled the way this task's picker labels one. */
	const option = (assignment: LocalModelAssignment, label: string): AssignmentOption => ({
		value: formatLocalModelAssignmentSpec(assignment),
		label: localFirst
			? withRouterNote(label, assignment, systemOneEngine, sources.systemOneCalibrated)
			: label,
	});

	const head: AssignmentOption[] = [{ value: 'off', label: 'Off' }];
	if (task.allowsModelMap) {
		for (const role of MODEL_MAP_TASK_ROLES) {
			head.push({
				value: formatLocalModelAssignmentSpec(MODEL_MAP_ASSIGNMENTS[role]),
				label: modelMapOptionLabel(role, sources.modelMap, sources.endpoints),
			});
		}
	}
	const systemOneOption =
		taskAcceptsSystemOne(task) && systemOneEngine !== 'off'
			? option(SYSTEM_ONE_ASSIGNMENT, systemOneAssignmentLabel(systemOneEngine))
			: null;
	if (systemOneOption && !localFirst) head.push(systemOneOption);
	const groups: AssignmentOptionGroup[] = [{ label: null, options: head }];

	const installed = sources.listings.filter(
		(listing) =>
			taskAcceptsLocalKind(task, listing.entry.kind) && listing.status.status === 'installed'
	);
	const localOptions = (localFirst ? recommendedFirst(task, installed) : installed)
		.filter((listing) => isLocalModelOfferedForTask(task.id, listing.entry.id))
		.map((listing) =>
			option(
				current.type === 'local' && current.modelId === listing.entry.id
					? current
					: {
							type: 'local',
							modelId: listing.entry.id,
							...(current.type === 'local' &&
							current.language &&
							listing.entry.speechToText?.languages.includes(current.language)
								? { language: current.language }
								: {}),
						},
				listing.entry.displayName
			)
		);
	if (taskAcceptsLocalEnsemble(task) && localOptions.length >= 2) {
		localOptions.push(option(LOCAL_ENSEMBLE_ASSIGNMENT, LOCAL_ENSEMBLE_ASSIGNMENT_LABEL));
	}
	if (localOptions.length > 0) {
		groups.push({ label: LOCAL_MODELS_GROUP_LABEL, options: localOptions });
	}
	const poolOptions = (sources.poolModels ?? [])
		.filter(
			({ id, kind }) => taskAcceptsLocalKind(task, kind) && isLocalModelOfferedForTask(task.id, id)
		)
		.map(({ id, name, members }) =>
			option({ type: 'local', modelId: id }, `${name} (on ${formatNameList(members, 'or')})`)
		);
	if (poolOptions.length > 0) groups.push({ label: POOL_NAME, options: poolOptions });

	if (endpointServesNeed(task.needs)) {
		for (const endpoint of sources.endpoints) {
			if (!endpoint.enabled) continue;
			const options = listedModelIds(sources.endpointModels[endpoint.id]).map((model) =>
				option({ type: 'endpoint', endpointId: endpoint.id, model }, model)
			);
			if (options.length > 0) groups.push({ label: endpoint.name, options });
		}
	}
	// Last for a local-first task: an engine is one option among several there.
	if (systemOneOption && localFirst) {
		groups.push({ label: SYSTEM_ONE_GROUP_LABEL, options: [systemOneOption] });
	}

	const currentValue = formatLocalModelAssignmentSpec(current);
	const covered = groups.some((group) =>
		group.options.some((option) => option.value === currentValue)
	);
	if (!covered) {
		const installedIds = new Set(installed.map((listing) => listing.entry.id));
		head.push({
			value: currentValue,
			label: unlistedLabel(current, sources.endpoints, installedIds, systemOneEngine),
		});
	}
	return groups;
}

/**
 * The model choices a Model Map slot offers, after its provider choices: the
 * installed text models and endpoint models a text task's picker offers, with
 * the local models the Library recommends for this slot (Agent-ready for the
 * Agent model, Housekeeping for the Housekeeping model) grouped first. A Refusal
 * model takes the Agent model's choices. A slot's current local model or endpoint is always present, labeled with why it is
 * not offered, for the same reason a task picker keeps its current choice.
 */
export function buildModelMapSlotOptionGroups(
	role: ModelMapTaskRole,
	slot: ModelMapSlot,
	sources: AssignmentOptionSources
): AssignmentOptionGroup[] {
	const current: LocalModelAssignment = slot.type === 'provider' ? OFF_ASSIGNMENT : slot;
	const groups: AssignmentOptionGroup[] = [];
	for (const group of buildAssignmentOptionGroups(
		LOCAL_MODEL_TASKS[MODEL_MAP_REFERENCE_TASK],
		current,
		sources
	)) {
		if (group.label === null) {
			// The head: Off and the slots themselves are not choices for a slot.
			// What is left is a current source no other group covers.
			const unlisted = group.options.filter(
				(option) => option.value !== 'off' && parseModelMapSlotSpec(option.value) !== null
			);
			if (unlisted.length > 0) groups.push({ label: null, options: unlisted });
		} else if (group.label === LOCAL_MODELS_GROUP_LABEL) {
			const isRecommended = (option: AssignmentOption) => {
				const parsed = parseModelMapSlotSpec(option.value);
				return parsed?.type === 'local' && isRecommendedForModelMapRole(parsed.modelId, role);
			};
			const recommended = group.options.filter(isRecommended);
			const others = group.options.filter((option) => !isRecommended(option));
			if (recommended.length > 0) {
				groups.push({
					label: `${LOCAL_MODEL_ROLE_LABELS[role]} models`,
					options: recommended,
				});
			}
			if (others.length > 0) {
				groups.push({
					label: recommended.length > 0 ? 'Other local models' : LOCAL_MODELS_GROUP_LABEL,
					options: others,
				});
			}
		} else {
			groups.push(group);
		}
	}
	return groups;
}

/** Where a slot's model comes from: the first of a slot's two pickers. Providers are listed apart. */
export interface ModelMapSlotSource {
	/** `local`, or `endpoint:<endpoint-id>`. */
	value: string;
	label: string;
	/** The source's models: the second picker. */
	groups: AssignmentOptionGroup[];
}

const LOCAL_SLOT_SOURCE = 'local';

/** The source a slot's model comes from, as its {@link ModelMapSlotSource} value; `null` for a provider. */
export function modelMapSlotSourceValue(slot: ModelMapSlot): string | null {
	if (slot.type === 'provider') return null;
	return slot.type === 'local' ? LOCAL_SLOT_SOURCE : `endpoint:${slot.endpointId}`;
}

/**
 * {@link buildModelMapSlotOptionGroups}, split by where each model comes from:
 * the built-in engine and each endpoint. The current model stays under its own
 * source, also when that source no longer offers it.
 */
export function buildModelMapSlotSources(
	role: ModelMapTaskRole,
	slot: ModelMapSlot,
	sources: AssignmentOptionSources
): ModelMapSlotSource[] {
	const bySource = new Map<string, ModelMapSlotSource>();
	for (const group of buildModelMapSlotOptionGroups(role, slot, sources)) {
		// Every model of a group comes from one source.
		const model = parseModelMapSlotSpec(group.options[0].value);
		const value = model && modelMapSlotSourceValue(model);
		if (!model || !value) continue;
		let source = bySource.get(value);
		if (!source) {
			const label =
				model.type === 'endpoint'
					? (sources.endpoints.find((endpoint) => endpoint.id === model.endpointId)?.name ??
						model.endpointId)
					: LOCAL_MODELS_GROUP_LABEL;
			source = { value, label, groups: [] };
			bySource.set(value, source);
		}
		// A heading that repeats the source's name says nothing in its own picker.
		source.groups.push(group.label === source.label ? { ...group, label: null } : group);
	}
	return [...bySource.values()];
}
