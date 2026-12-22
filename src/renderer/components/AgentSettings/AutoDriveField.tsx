/**
 * AutoDriveField - an agent's Auto Drive: what to answer when a turn ends, and
 * which model decides. See `shared/autoDrive.ts`.
 *
 * The model picker appears once there are instructions to follow. It lists the
 * models of every enabled endpoint when it mounts, which an agent that does not
 * use Auto Drive has no reason to do.
 */

import {
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH,
	AUTO_DRIVE_TASK_ID,
	autoDriveAssignment,
	type AutoDriveSettings,
} from '../../../shared/autoDrive';
import {
	formatLocalModelAssignmentSpec,
	resolveLocalModelAssignment,
} from '../../../shared/local-models/tasks';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Theme } from '../../types';
import { NudgeMessageField } from '../NewInstanceModal/NudgeMessageField';
import { AssignmentPicker } from '../Settings/tabs/LocalModelsTab/AssignmentPicker';

export interface AutoDriveFieldProps {
	theme: Theme;
	/** The draft. Blank instructions mean Auto Drive is off. */
	value: AutoDriveSettings;
	onChange: (value: AutoDriveSettings) => void;
}

export function AutoDriveField({ theme, value, onChange }: AutoDriveFieldProps) {
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	return (
		<div className="space-y-2" data-testid="auto-drive-field">
			<NudgeMessageField
				theme={theme}
				value={value.instructions}
				onChange={(instructions) => onChange({ ...value, instructions })}
				maxLength={AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH}
				label={AUTO_DRIVE_LABEL}
				description="When a turn ends, a model reads the reply against these instructions. If they say what to answer, it sends that message for you, marked Auto Drive in the chat. If they do not, the turn waits for you."
				placeholder="If it costs less than $5, go ahead. If the worry is compliance, make a note and press forward..."
				sizeKey="auto-drive"
			/>
			{value.instructions.trim() && (
				<AssignmentPicker
					theme={theme}
					taskId={AUTO_DRIVE_TASK_ID}
					label="Auto Drive model"
					selectId="auto-drive-model"
					selectStyle={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgMain,
						color: theme.colors.textMain,
					}}
					labelClassName="block text-xs font-bold opacity-70 uppercase"
					noModelsTestId="auto-drive-no-models"
					value={autoDriveAssignment(value) ?? null}
					inherited={resolveLocalModelAssignment(assignments, AUTO_DRIVE_TASK_ID)}
					onChange={(next) =>
						onChange({
							instructions: value.instructions,
							...(next ? { model: formatLocalModelAssignmentSpec(next) } : {}),
						})
					}
				/>
			)}
		</div>
	);
}
