/**
 * AssignmentPicker - choose which Local Models source does one job, as a
 * controlled `<select>` with the readiness line of the source it holds.
 *
 * Its option list, validation and readiness line are the Models tab's own
 * (`buildAssignmentOptionGroups`, `localModelAssignmentProblem`,
 * `TaskReadinessLine`), so it offers every source Local Models knows: the Model
 * Map slots, installed catalog models, Maestro's model server, and the models of
 * each enabled endpoint (Ollama, LM Studio, any OpenAI-compatible server).
 *
 * The caller owns where the choice is stored: `TaskModelPicker` writes the task's
 * own assignment, and an agent's Auto Drive keeps one of its own, with
 * `inherited` naming what an agent that chose nothing runs on.
 *
 * Mounting lists the installed models and the models of each ENABLED endpoint,
 * and asks main whether the one assignment would run. It starts nothing. A
 * `disabled` picker does none of that: it only names the source it holds.
 */

import { useCallback, useMemo, useState } from 'react';

import { modelsSettingsLocation } from '../../../../../shared/local-models/settings-location';
import {
	LOCAL_MODEL_TASKS,
	OFF_ASSIGNMENT,
	formatLocalModelAssignmentSpec,
	localModelAssignmentProblem,
	localModelAssignmentSourceLabel,
	parseLocalModelAssignmentSpec,
	type LocalModelAssignment,
	type LocalModelTaskId,
} from '../../../../../shared/local-models/tasks';
import {
	useLocalModelEndpoints,
	useLocalModels,
	useLocalModelTaskReadiness,
	usePoolModels,
} from '../../../../hooks/localModels';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { AssignmentOptionElements } from './AssignmentOptionElements';
import {
	buildAssignmentOptionGroups,
	modelMapOptionLabel,
	type AssignmentOptionGroup,
} from './assignmentOptions';
import { TaskReadinessLine } from './LocalModelsAssignmentsSection';

/** The select value that stands for "nothing chosen here". No assignment spec is empty. */
const INHERIT_VALUE = '';

/** How the picker sits in its host section. */
export interface AssignmentPickerLayout {
	theme: Theme;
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

export interface AssignmentPickerProps extends AssignmentPickerLayout {
	taskId: LocalModelTaskId;
	/** The choice held here, or `null` to follow `inherited`. */
	value: LocalModelAssignment | null;
	/** Called with a choice the task accepts, or `null` for the inherited one. */
	onChange: (next: LocalModelAssignment | null) => void;
	/** What runs when nothing is chosen here. Offers a "Default" option when set. */
	inherited?: LocalModelAssignment;
	/** What the unassigned option reads, in place of the Models tab's "Off". */
	offLabel?: string;
	/** Leave "Off" out, for a host with a switch of its own. */
	hideOff?: boolean;
	/** Grayed out: names the source it holds and looks nothing up. */
	disabled?: boolean;
}

/** The label and the select, which a live and a grayed-out picker share. */
function PickerSelect({
	theme,
	label,
	selectId,
	selectStyle,
	labelClassName,
	value,
	groups,
	onPick,
}: Omit<AssignmentPickerLayout, 'noModelsTestId'> & {
	value: string;
	groups: readonly AssignmentOptionGroup[];
	/** Absent on a grayed-out picker. */
	onPick?: (picked: string) => void;
}) {
	return (
		<>
			<label htmlFor={selectId} className={labelClassName} style={{ color: theme.colors.textMain }}>
				{label}
			</label>
			<select
				id={selectId}
				value={value}
				onChange={(e) => onPick?.(e.target.value)}
				disabled={!onPick}
				className={`mt-1 w-full px-2 py-1 rounded border text-sm outline-none ${
					onPick ? '' : 'opacity-50 cursor-not-allowed'
				}`}
				style={selectStyle}
			>
				<AssignmentOptionElements groups={groups} />
			</select>
		</>
	);
}

function DisabledAssignmentPicker({ value, inherited, ...layout }: AssignmentPickerProps) {
	const endpoints = useSettingsStore((s) => s.localModelEndpoints);
	const modelMap = useSettingsStore((s) => s.modelMap);
	const assignment = value ?? inherited ?? OFF_ASSIGNMENT;
	const spec = formatLocalModelAssignmentSpec(assignment);
	const source =
		assignment.type === 'agent-model' || assignment.type === 'housekeeping-model'
			? modelMapOptionLabel(
					assignment.type === 'agent-model' ? 'agent' : 'housekeeping',
					modelMap,
					endpoints
				)
			: (localModelAssignmentSourceLabel(assignment, endpoints) ?? 'Off');
	const label = value ? source : `Default (${source})`;
	return (
		<div className="space-y-1.5">
			<PickerSelect
				{...layout}
				value={spec}
				groups={[{ label: null, options: [{ value: spec, label }] }]}
			/>
		</div>
	);
}

export function AssignmentPicker(props: AssignmentPickerProps) {
	return props.disabled ? (
		<DisabledAssignmentPicker {...props} />
	) : (
		<LiveAssignmentPicker {...props} />
	);
}

function LiveAssignmentPicker({
	theme,
	taskId,
	label,
	selectId,
	selectStyle,
	labelClassName,
	noModelsTestId,
	value,
	onChange,
	inherited,
	offLabel,
	hideOff = false,
}: AssignmentPickerProps) {
	const task = LOCAL_MODEL_TASKS[taskId];
	const models = useLocalModels();
	const endpoints = useLocalModelEndpoints();
	const modelMap = useSettingsStore((s) => s.modelMap);
	const assignment = value ?? inherited ?? OFF_ASSIGNMENT;
	const spec = formatLocalModelAssignmentSpec(assignment);
	// Why the last pick was refused, until the next pick.
	const [problem, setProblem] = useState<string | null>(null);

	const poolModels = usePoolModels();
	const sourceGroups = useMemo(
		() =>
			buildAssignmentOptionGroups(task, assignment, {
				listings: models.listings,
				endpoints: endpoints.endpoints,
				endpointModels: endpoints.models,
				poolModels,
				modelMap,
			}),
		[task, assignment, models.listings, endpoints.endpoints, endpoints.models, poolModels, modelMap]
	);
	const inheritedSpec = inherited && formatLocalModelAssignmentSpec(inherited);
	const groups = useMemo(() => {
		const inheritedLabel = sourceGroups
			.flatMap((group) => group.options)
			.find((option) => option.value === inheritedSpec)?.label;
		return sourceGroups.map((group, index) => {
			const options = group.options
				.filter((option) => !hideOff || option.value !== 'off')
				.map((option) =>
					option.value === 'off' && offLabel ? { ...option, label: offLabel } : option
				);
			if (index > 0 || !inheritedSpec) return { ...group, options };
			const inheritOption = {
				value: INHERIT_VALUE,
				label: `Default (${inheritedLabel ?? inheritedSpec})`,
			};
			return { ...group, options: [inheritOption, ...options] };
		});
	}, [sourceGroups, inheritedSpec, offLabel, hideOff]);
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
	// The task's own assignment is main's to read; one held here has to be named.
	const readiness = useLocalModelTaskReadiness(revision, taskId, inherited ? spec : undefined);

	const choose = useCallback(
		(picked: string) => {
			if (picked === INHERIT_VALUE) {
				setProblem(null);
				onChange(null);
				return;
			}
			const next = parseLocalModelAssignmentSpec(picked);
			const refusal = next
				? localModelAssignmentProblem(taskId, next)
				: `"${picked}" is not a source.`;
			setProblem(refusal);
			if (refusal || !next) return;
			onChange(next);
		},
		[onChange, taskId]
	);

	return (
		<div className="space-y-1.5">
			<PickerSelect
				theme={theme}
				label={label}
				selectId={selectId}
				selectStyle={selectStyle}
				labelClassName={labelClassName}
				value={value || !inherited ? spec : INHERIT_VALUE}
				groups={groups}
				onPick={choose}
			/>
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
