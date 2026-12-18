/**
 * TaskModelPicker - one Local Models task assignment, as a picker a feature's
 * own settings can mount (the Computer History digest model, the Director's
 * Notes model).
 *
 * Which model a feature runs on belongs to Local Models, like every other
 * "which model does this" choice: the picker writes the task's assignment, the
 * same setting its row in Settings > Models and `maestro-cli models assign
 * <task>` write. Its option list, validation and readiness line are the Models
 * tab's own (`buildAssignmentOptionGroups`, `localModelAssignmentProblem`,
 * `TaskReadinessLine`), so it offers every source Local Models knows: installed
 * catalog models, Maestro's model server, and the models of each enabled
 * endpoint (Ollama, LM Studio, any OpenAI-compatible server).
 *
 * Mounting lists the installed models and the models of each ENABLED endpoint,
 * and asks main whether the one assignment would run. It starts nothing.
 */

import { useCallback, useMemo, useState } from 'react';

import { modelsSettingsLocation } from '../../../../../shared/local-models/settings-location';
import {
	LOCAL_MODEL_TASKS,
	formatLocalModelAssignmentSpec,
	localModelAssignmentProblem,
	parseLocalModelAssignmentSpec,
	resolveLocalModelAssignment,
	withLocalModelAssignment,
	type LocalModelTaskId,
} from '../../../../../shared/local-models/tasks';
import {
	useLocalModelEndpoints,
	useLocalModels,
	useLocalModelTaskReadiness,
} from '../../../../hooks/localModels';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { AssignmentOptionElements } from './AssignmentOptionElements';
import { buildAssignmentOptionGroups } from './assignmentOptions';
import { TaskReadinessLine } from './LocalModelsAssignmentsSection';

/** What the picker's unassigned option reads, in place of the Models tab's "Off". */
export const CHOOSE_MODEL_LABEL = 'Choose a model';

export interface TaskModelPickerProps {
	theme: Theme;
	taskId: LocalModelTaskId;
	/** The field label, which also names the select for assistive tech. */
	label: string;
	selectId: string;
	/** The host section's own select style, so the picker matches its siblings. */
	selectStyle: React.CSSProperties;
	/** The host section's own field label class. */
	labelClassName: string;
	/** Test id of the "no model installed yet" note. */
	noModelsTestId: string;
}

export function TaskModelPicker({
	theme,
	taskId,
	label,
	selectId,
	selectStyle,
	labelClassName,
	noModelsTestId,
}: TaskModelPickerProps) {
	const task = LOCAL_MODEL_TASKS[taskId];
	const models = useLocalModels();
	const endpoints = useLocalModelEndpoints();
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	const setLocalModelAssignments = useSettingsStore((s) => s.setLocalModelAssignments);
	const modelMap = useSettingsStore((s) => s.modelMap);
	const assignment = resolveLocalModelAssignment(assignments, taskId);
	// Why the last pick was refused, until the next pick.
	const [problem, setProblem] = useState<string | null>(null);

	const groups = useMemo(
		() =>
			buildAssignmentOptionGroups(task, assignment, {
				listings: models.listings,
				endpoints: endpoints.endpoints,
				endpointModels: endpoints.models,
				modelMap,
			}).map((group) => ({
				...group,
				options: group.options.map((option) =>
					option.value === 'off' ? { ...option, label: CHOOSE_MODEL_LABEL } : option
				),
			})),
		[task, assignment, models.listings, endpoints.endpoints, endpoints.models, modelMap]
	);
	// The head group is the unassigned option alone until a source can do the job.
	const hasSources = groups.length > 1;

	const revision = useMemo(
		() =>
			JSON.stringify([
				assignment,
				endpoints.endpoints,
				models.listings.map((listing) => [listing.entry.id, listing.status.status]),
			]),
		[assignment, endpoints.endpoints, models.listings]
	);
	const readiness = useLocalModelTaskReadiness(revision, taskId);

	const choose = useCallback(
		(spec: string) => {
			const next = parseLocalModelAssignmentSpec(spec);
			const refusal = next
				? localModelAssignmentProblem(taskId, next)
				: `"${spec}" is not a source.`;
			setProblem(refusal);
			if (refusal || !next) return;
			setLocalModelAssignments(withLocalModelAssignment(assignments, taskId, next));
		},
		[assignments, setLocalModelAssignments, taskId]
	);

	return (
		<div className="space-y-1.5">
			<label htmlFor={selectId} className={labelClassName} style={{ color: theme.colors.textMain }}>
				{label}
			</label>
			<select
				id={selectId}
				value={formatLocalModelAssignmentSpec(assignment)}
				onChange={(e) => choose(e.target.value)}
				className="mt-1 w-full px-2 py-1 rounded border text-sm outline-none"
				style={selectStyle}
			>
				<AssignmentOptionElements groups={groups} />
			</select>
			{problem && (
				<p className="text-xs select-text" style={{ color: theme.colors.error }}>
					{problem}
				</p>
			)}
			{!hasSources && !models.loading && (
				<p className="text-xs opacity-70" data-testid={noModelsTestId}>
					No text model is installed yet. Download one in {modelsSettingsLocation('library')}, or
					add a model server in {modelsSettingsLocation('sources')}.
				</p>
			)}
			{assignment.type !== 'off' && (
				<TaskReadinessLine
					theme={theme}
					readiness={readiness.readiness[taskId]}
					checking={readiness.loading}
					models={models}
					endpoints={endpoints}
					onRecheck={readiness.refresh}
				/>
			)}
		</div>
	);
}
