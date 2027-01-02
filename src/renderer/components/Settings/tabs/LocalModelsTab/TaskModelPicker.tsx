/**
 * TaskModelPicker - one Local Models task assignment, as a picker a feature's
 * own settings can mount (the Computer History digest model, the Director's
 * Notes model).
 *
 * Which model a feature runs on belongs to Local Models, like every other
 * "which model does this" choice: the picker writes the task's assignment, the
 * same setting its row in Settings > Models and `maestro-cli models assign
 * <task>` write. The control itself is `AssignmentPicker`.
 */

import {
	resolveLocalModelAssignment,
	withLocalModelAssignment,
	type LocalModelTaskId,
} from '../../../../../shared/local-models/tasks';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { AssignmentPicker, type AssignmentPickerLayout } from './AssignmentPicker';

/** What the picker's unassigned option reads, in place of the Models tab's "Off". */
export const CHOOSE_MODEL_LABEL = 'Choose a model';

export interface TaskModelPickerProps extends AssignmentPickerLayout {
	taskId: LocalModelTaskId;
}

export function TaskModelPicker({ taskId, ...layout }: TaskModelPickerProps) {
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	const setLocalModelAssignments = useSettingsStore((s) => s.setLocalModelAssignments);
	return (
		<AssignmentPicker
			{...layout}
			taskId={taskId}
			value={resolveLocalModelAssignment(assignments, taskId)}
			offLabel={CHOOSE_MODEL_LABEL}
			onChange={(next) => {
				if (next) setLocalModelAssignments(withLocalModelAssignment(assignments, taskId, next));
			}}
		/>
	);
}
