// `maestro-cli models assign <task-id> <spec>`, `models tasks` and `models map`
// - which source each Local Models task runs on, and the Model Map slots.
//
// `assign` edits the `localModelAssignments` setting in the settings file, as
// the endpoint verbs do, so it works with Maestro closed and the settings
// watcher reloads every window. It validates and stores through the SAME shared
// helpers the Assignments picker in Settings uses (`parseLocalModelAssignmentSpec`,
// `localModelAssignmentProblem`, `withLocalModelAssignment`), so the CLI cannot
// save a pick the picker would refuse, and choosing a task's default removes its
// entry exactly as the picker does.
//
// `tasks` reads the assignments from the same file and asks the desktop for
// readiness over the WS bridge (the same resolver as `models status`). When the
// desktop cannot be asked it still lists the assignments, and says why the
// readiness column is empty.

import { withMaestroClient } from '../services/maestro-client';
import {
	readLocalModelAssignments,
	readLocalModelEndpoints,
	readStoredModelMap,
	writeLocalModelAssignments,
	writeModelMap,
} from '../services/local-model-settings';
import { readSettingValue } from '../services/storage';
import { ExitCode } from '../exit-codes';
import {
	formatLocalModelTasks,
	formatModelMap,
	formatRefusalModels,
	formatSuccess,
	formatWarning,
	type ModelMapSlotDisplay,
	type RefusalModelDisplay,
} from '../output/formatter';
import { findLocalModelEndpoint } from '../../shared/local-models/endpoints';
import {
	formatLocalModelAssignmentSpec,
	isLocalModelTaskId,
	isLocalModelTaskOffered,
	LOCAL_MODEL_TASK_IDS,
	LOCAL_MODEL_TASKS,
	localEnsembleModelIds,
	localModelAssignmentCaution,
	localModelAssignmentProblem,
	modelMapRoleOf,
	parseLocalModelAssignmentSpec,
	resolveLocalModelAssignments,
	withLocalModelAssignment,
	type LocalModelAssignment,
	type LocalModelTaskId,
} from '../../shared/local-models/tasks';
import { readEncoreFlags, requireEncore } from '../utils/encore-gate';
import {
	formatModelMapSlotSpec,
	MODEL_MAP_ROLE_LABELS,
	MODEL_MAP_TASK_ROLES,
	modelMapSlotLabel,
	modelMapSlotProblem,
	parseModelMapSlotSpec,
	refusalListProblem,
	sameModelMapSlot,
	SESSION_PROVIDER_SLOT,
	tasksInheritingModelMapRole,
	withModelMapSlot,
	withRefusalModels,
	type ModelMapTaskRole,
	type ModelMapSlot,
} from '../../shared/local-models/model-map';
import { moveItem } from '../../shared/moveItem';
import { REFUSAL_SIDE_STEP_SETTING_KEY } from '../../shared/refusalSideStep';
import { isValidAgentId } from '../../shared/agentIds';
import type { LocalModelTaskReadiness } from '../../shared/local-models/task-readiness';
import { failCommand } from '../services/session-command';

/** Matches `models status`: above the app's endpoint list budget. */
const READINESS_TIMEOUT_MS = 15_000;

interface JsonOption {
	json?: boolean;
}

const SPEC_FORMS =
	'off, agent-model, housekeeping-model, system-one, local-ensemble, local:<model-id>, or endpoint:<endpoint>:<model>';

const SLOT_SPEC_FORMS =
	'provider, provider:<agent-id>, provider:<agent-id>:<model>, local:<model-id>, or endpoint:<endpoint>:<model>';

/** A spelled assignment, checked against a task and ready to store. */
export type ResolvedAssignmentSpec =
	| { ok: true; assignment: LocalModelAssignment; endpointEnabled: boolean }
	| { ok: false; message: string };

/**
 * Read an assignment spelling for a task and check that it fits, without
 * storing it. Every verb that takes a spelling goes through this (`models
 * assign`, and `s1 set engine local-judge --model`), so they accept the same
 * forms and refuse the same mistakes.
 */
export function resolveAssignmentSpec(
	taskId: LocalModelTaskId,
	spec: string
): ResolvedAssignmentSpec {
	const parsed = parseLocalModelAssignmentSpec(spec);
	if (!parsed) return { ok: false, message: `Assignment must be ${SPEC_FORMS}. Got "${spec}".` };

	// The picker only offers saved endpoints, so the CLI only accepts one. It
	// also takes an endpoint the way the endpoint verbs do (id prefix or name)
	// and stores the full id, which is what the router looks up.
	let assignment: LocalModelAssignment = parsed;
	let endpointEnabled = true;
	if (parsed.type === 'endpoint') {
		const lookup = findLocalModelEndpoint(readLocalModelEndpoints(), parsed.endpointId);
		if (!lookup.ok) return { ok: false, message: lookup.message };
		assignment = { ...parsed, endpointId: lookup.endpoint.id };
		endpointEnabled = lookup.endpoint.enabled;
	}

	const problem = localModelAssignmentProblem(taskId, assignment);
	if (problem) return { ok: false, message: problem };
	return { ok: true, assignment, endpointEnabled };
}

/** Store a task's assignment in the settings file. Check it with {@link resolveAssignmentSpec} first. */
export function storeTaskAssignment(
	taskId: LocalModelTaskId,
	assignment: LocalModelAssignment
): void {
	writeLocalModelAssignments(
		withLocalModelAssignment(readLocalModelAssignments(), taskId, assignment)
	);
}

export function modelsAssign(taskId: string, spec: string, options: JsonOption): void {
	if (!isLocalModelTaskId(taskId)) {
		failCommand(
			`Unknown task "${taskId}". Tasks: ${LOCAL_MODEL_TASK_IDS.join(', ')}`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	const taskFlag = LOCAL_MODEL_TASKS[taskId].encoreFlag;
	if (taskFlag) requireEncore(taskFlag, options.json);
	const resolved = resolveAssignmentSpec(taskId, spec);
	if (!resolved.ok) failCommand(resolved.message, options.json, ExitCode.InvalidUsage);
	const { assignment, endpointEnabled } = resolved;
	storeTaskAssignment(taskId, assignment);

	const task = LOCAL_MODEL_TASKS[taskId];
	const stored = formatLocalModelAssignmentSpec(assignment);
	// A caution is not a refusal: the picker would not have offered this model
	// for the task, so the reason it would not is said next to the result.
	const caution = localModelAssignmentCaution(taskId, assignment);
	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				taskId,
				assignment,
				spec: stored,
				...(caution ? { caution } : {}),
			})
		);
		return;
	}
	console.log(formatSuccess(`${task.label} -> ${stored}`));
	if (caution) console.log(formatWarning(`Not recommended for this task: ${caution}`));
	if (!endpointEnabled) {
		console.log(formatWarning('That endpoint is disabled. Enable it before the task can run.'));
	}
	if (assignment.type === 'system-one') {
		// The assignment names no engine, so say where the engine is chosen.
		console.log('  It asks the System One engine in force: maestro-cli s1 status');
	}
	if (assignment.type === 'local-ensemble') {
		// The assignment names no model, so say which ones score.
		console.log(
			`  Every installed classifier of ${localEnsembleModelIds(taskId).join(', ')} scores; the highest stands.`
		);
	}
	const role = modelMapRoleOf(assignment);
	if (role) {
		console.log(`  It follows the ${MODEL_MAP_ROLE_LABELS[role]}: maestro-cli models map ${role}`);
	} else if (assignment.type !== 'off') {
		console.log(`  Check it would run: maestro-cli models status ${taskId}`);
	}
}

export async function modelsTasks(options: JsonOption): Promise<void> {
	const assignments = resolveLocalModelAssignments(
		readLocalModelAssignments(),
		readStoredModelMap()
	);

	// Readiness needs the model store and the network, so it comes from the
	// desktop. Its absence is not a failure here: the assignments are the
	// answer to "what is each task on", and they live in the settings file.
	let readiness: LocalModelTaskReadiness[] | undefined;
	let readinessError: string | undefined;
	try {
		const reply = await withMaestroClient((client) =>
			client.sendCommand<{
				success: boolean;
				readiness?: LocalModelTaskReadiness[];
				error?: string;
			}>(
				{ type: 'local_models_task_readiness' },
				'local_models_task_readiness_result',
				READINESS_TIMEOUT_MS
			)
		);
		if (reply.success && reply.readiness) readiness = reply.readiness;
		else readinessError = reply.error || 'readiness check failed';
	} catch (error) {
		readinessError = error instanceof Error ? error.message : String(error);
	}

	const encoreFlags = readEncoreFlags();
	const rows = LOCAL_MODEL_TASK_IDS.filter((taskId) =>
		isLocalModelTaskOffered(LOCAL_MODEL_TASKS[taskId], encoreFlags)
	).map((taskId) => {
		const task = LOCAL_MODEL_TASKS[taskId];
		return {
			taskId,
			label: task.label,
			description: task.description,
			needs: task.needs,
			allowsModelMap: task.allowsModelMap,
			assignment: assignments[taskId],
			spec: formatLocalModelAssignmentSpec(assignments[taskId]),
			readiness: readiness?.find((row) => row.taskId === taskId),
		};
	});

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				tasks: rows,
				...(readinessError ? { readinessError } : {}),
			})
		);
		return;
	}
	console.log(formatLocalModelTasks(rows, readinessError));
}

function isModelMapTaskRole(value: string): value is ModelMapTaskRole {
	return (MODEL_MAP_TASK_ROLES as readonly string[]).includes(value);
}

/**
 * Read a slot spelling and check it fits, the way the Model Map card in
 * Settings does: an endpoint is looked up by id prefix or name (and stored by
 * full id), a provider must be a known agent, a local model a text model.
 */
export function resolveModelMapSlotSpec(
	spec: string
): { ok: true; slot: ModelMapSlot } | { ok: false; message: string } {
	const parsed = parseModelMapSlotSpec(spec);
	if (!parsed) return { ok: false, message: `A slot must be ${SLOT_SPEC_FORMS}. Got "${spec}".` };
	let slot = parsed;
	if (parsed.type === 'endpoint') {
		const lookup = findLocalModelEndpoint(readLocalModelEndpoints(), parsed.endpointId);
		if (!lookup.ok) return { ok: false, message: lookup.message };
		slot = { ...parsed, endpointId: lookup.endpoint.id };
	}
	if (slot.type === 'provider' && slot.agentId && !isValidAgentId(slot.agentId)) {
		return { ok: false, message: `"${slot.agentId}" is not a known agent.` };
	}
	const problem = modelMapSlotProblem(slot);
	return problem ? { ok: false, message: problem } : { ok: true, slot };
}

/** The Refusal models as `models map` and `models refusal` print them. */
function refusalModelRows(models: readonly ModelMapSlot[]): RefusalModelDisplay[] {
	const endpoints = readLocalModelEndpoints();
	return models.map((slot, index) => ({
		position: index + 1,
		spec: formatModelMapSlotSpec(slot),
		source: modelMapSlotLabel(slot, endpoints),
	}));
}

const sideStepsRefusals = (): boolean => readSettingValue(REFUSAL_SIDE_STEP_SETTING_KEY) === true;

/**
 * `maestro-cli models map [<role> [<slot>]]`: print the Model Map, one slot, or
 * set one slot. The same validation and spelling as the Model Map card in
 * Settings > Models > System Two. The Refusal models are a list, so they are
 * shown here and changed with `models refusal`.
 */
export function modelsMap(
	role: string | undefined,
	spec: string | undefined,
	options: JsonOption
): void {
	if (role === 'refusal') {
		if (spec === undefined) return modelsRefusalList(options);
		failCommand(
			`The Refusal models are a list. Add one: maestro-cli models refusal add ${spec}`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	if (role !== undefined && !isModelMapTaskRole(role)) {
		failCommand(
			`Unknown slot "${role}". Slots: ${[...MODEL_MAP_TASK_ROLES, 'refusal'].join(', ')}`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	let map = readStoredModelMap();
	if (role !== undefined && spec !== undefined) {
		const resolved = resolveModelMapSlotSpec(spec);
		if (!resolved.ok) failCommand(resolved.message, options.json, ExitCode.InvalidUsage);
		map = withModelMapSlot(map, role, resolved.slot);
		writeModelMap(map);
	}

	const assignments = readLocalModelAssignments();
	const endpoints = readLocalModelEndpoints();
	const rows: ModelMapSlotDisplay[] = (role ? [role] : MODEL_MAP_TASK_ROLES).map((slotRole) => ({
		role: slotRole,
		label: MODEL_MAP_ROLE_LABELS[slotRole],
		spec: formatModelMapSlotSpec(map[slotRole]),
		source: modelMapSlotLabel(map[slotRole], endpoints),
		tasks: tasksInheritingModelMapRole(assignments, slotRole).map(
			(taskId) => LOCAL_MODEL_TASKS[taskId].label
		),
	}));
	const refusal = role ? undefined : refusalModelRows(map.refusal);

	if (options.json) {
		console.log(
			JSON.stringify({
				success: true,
				modelMap: {
					...Object.fromEntries(
						rows.map((row) => [row.role, { slot: map[row.role as ModelMapTaskRole], ...row }])
					),
					...(refusal ? { refusal } : {}),
				},
			})
		);
		return;
	}
	if (role !== undefined && spec !== undefined) {
		console.log(formatSuccess(`${MODEL_MAP_ROLE_LABELS[role]} -> ${rows[0].spec}`));
		console.log(`  Check the tasks that use it: maestro-cli models status`);
		return;
	}
	console.log(formatModelMap(rows));
	if (refusal) console.log(`\n${formatRefusalModels(refusal, sideStepsRefusals())}`);
}

function printRefusalModels(
	models: readonly ModelMapSlot[],
	options: JsonOption,
	done?: string
): void {
	const rows = refusalModelRows(models);
	const sideStepping = sideStepsRefusals();
	if (options.json) {
		console.log(JSON.stringify({ success: true, sideStepping, refusalModels: rows }));
		return;
	}
	if (done) console.log(formatSuccess(done));
	console.log(formatRefusalModels(rows, sideStepping));
	if (done && !sideStepping) {
		console.log(
			`  Side-stepping is off. Turn it on: maestro-cli settings set ${REFUSAL_SIDE_STEP_SETTING_KEY} true`
		);
	}
}

/** `maestro-cli models refusal list`: the Refusal models, in the order they are asked. */
export function modelsRefusalList(options: JsonOption): void {
	printRefusalModels(readStoredModelMap().refusal, options);
}

/** A 1-based position in a list of `count`, or undefined when `value` is not one. */
function listPosition(value: string, count: number): number | undefined {
	const position = /^\d+$/.test(value) ? Number(value) : 0;
	return position >= 1 && position <= count ? position : undefined;
}

/** The index of the model named by its position or its spelling. Exits when there is none. */
function findRefusalModel(
	models: readonly ModelMapSlot[],
	value: string,
	options: JsonOption
): number {
	const position = listPosition(value, models.length);
	if (position) return position - 1;
	const slot = parseModelMapSlotSpec(value);
	const resolved = slot && resolveModelMapSlotSpec(value);
	const index = models.findIndex((model) =>
		// A model whose endpoint is gone no longer resolves, and still has to be removable.
		sameModelMapSlot(model, resolved?.ok ? resolved.slot : (slot ?? SESSION_PROVIDER_SLOT))
	);
	if (index === -1) {
		failCommand(
			models.length > 0
				? `No Refusal model "${value}". Name one by its position (1-${models.length}) or its model.`
				: 'No Refusal model is set.',
			options.json,
			ExitCode.InvalidUsage
		);
	}
	return index;
}

function requirePosition(value: string, count: number, options: JsonOption): number {
	const position = listPosition(value, count);
	if (!position) {
		failCommand(
			`A position must be a number from 1 to ${count}. Got "${value}".`,
			options.json,
			ExitCode.InvalidUsage
		);
	}
	return position;
}

/** `maestro-cli models refusal add <model> [--at <position>]`: last in the list unless placed. */
export function modelsRefusalAdd(spec: string, options: JsonOption & { at?: string }): void {
	const map = readStoredModelMap();
	const resolved = resolveModelMapSlotSpec(spec);
	if (!resolved.ok) failCommand(resolved.message, options.json, ExitCode.InvalidUsage);
	const problem = refusalListProblem(resolved.slot, map.refusal);
	if (problem) failCommand(problem, options.json, ExitCode.InvalidUsage);
	const count = map.refusal.length + 1;
	const position = options.at === undefined ? count : requirePosition(options.at, count, options);
	const next = withRefusalModels(
		map,
		moveItem([...map.refusal, resolved.slot], count - 1, position - 1)
	);
	writeModelMap(next);
	printRefusalModels(
		next.refusal,
		options,
		`Added ${formatModelMapSlotSpec(resolved.slot)} at position ${position}`
	);
}

/** `maestro-cli models refusal remove <model>`: by position or by model. */
export function modelsRefusalRemove(model: string, options: JsonOption): void {
	const map = readStoredModelMap();
	const index = findRefusalModel(map.refusal, model, options);
	const next = withRefusalModels(
		map,
		map.refusal.filter((_, other) => other !== index)
	);
	writeModelMap(next);
	printRefusalModels(
		next.refusal,
		options,
		`Removed ${formatModelMapSlotSpec(map.refusal[index])}`
	);
}

/** `maestro-cli models refusal move <model> <position>`: change when a model is asked. */
export function modelsRefusalMove(model: string, to: string, options: JsonOption): void {
	const map = readStoredModelMap();
	const index = findRefusalModel(map.refusal, model, options);
	const position = requirePosition(to, map.refusal.length, options);
	const next = withRefusalModels(map, moveItem(map.refusal, index, position - 1));
	writeModelMap(next);
	printRefusalModels(
		next.refusal,
		options,
		`Moved ${formatModelMapSlotSpec(map.refusal[index])} to position ${position}`
	);
}
