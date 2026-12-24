/**
 * AutoDriveField - an agent's Auto Drive: a switch, what to answer when a turn
 * ends, and which model decides. See `shared/autoDrive.ts`.
 *
 * Off grays out the instructions and the model but keeps them. A grayed-out
 * picker lists nothing, so an agent that does not use Auto Drive never asks the
 * user's endpoints for their models.
 */

import {
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH,
	AUTO_DRIVE_TASK_ID,
	autoDriveAssignment,
	withAutoDriveEnabled,
	type AutoDriveSettings,
} from '../../../shared/autoDrive';
import { taskAssignmentLocation } from '../../../shared/local-models/settings-location';
import {
	formatLocalModelAssignmentSpec,
	resolveLocalModelAssignment,
} from '../../../shared/local-models/tasks';
import { useSettingsStore } from '../../stores/settingsStore';
import type { Session, Theme } from '../../types';
import { NudgeMessageField } from '../NewInstanceModal/NudgeMessageField';
import { AssignmentPicker } from '../Settings/tabs/LocalModelsTab/AssignmentPicker';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { AutoDriveFilterView } from './AutoDriveFilterView';

export interface AutoDriveFieldProps {
	theme: Theme;
	/** The draft. Saving one with blank instructions stores nothing. */
	value: AutoDriveSettings;
	onChange: (value: AutoDriveSettings) => void;
	/** The agent being edited. Absent on a form for an agent that does not exist yet. */
	agent?: Session;
}

export function AutoDriveField({ theme, value, onChange, agent }: AutoDriveFieldProps) {
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	const inherited = resolveLocalModelAssignment(assignments, AUTO_DRIVE_TASK_ID);
	const own = autoDriveAssignment(value) ?? null;
	return (
		<div className="space-y-2" data-testid="auto-drive-field">
			<NudgeMessageField
				theme={theme}
				value={value.instructions}
				onChange={(instructions) => onChange({ ...value, instructions })}
				maxLength={AUTO_DRIVE_MAX_INSTRUCTIONS_LENGTH}
				label={AUTO_DRIVE_LABEL}
				labelSuffix=""
				labelAction={
					<ToggleSwitch
						theme={theme}
						checked={value.enabled}
						onChange={(enabled) => onChange(withAutoDriveEnabled(value, enabled))}
						size="sm"
						ariaLabel={AUTO_DRIVE_LABEL}
					/>
				}
				disabled={!value.enabled}
				description="When a turn ends, a model reads the reply against these instructions. If they say what to answer, it sends that message for you, marked Auto Drive in the chat. If they do not, the turn waits for you."
				placeholder="If it costs less than $5, go ahead. If it can be undone, go ahead..."
				sizeKey="auto-drive"
			/>
			{agent && value.enabled && value.instructions.trim() && (
				<AutoDriveFilterView theme={theme} agent={agent} instructions={value.instructions} />
			)}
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
				value={own}
				inherited={inherited}
				hideOff
				disabled={!value.enabled}
				onChange={(next) =>
					onChange({
						enabled: value.enabled,
						instructions: value.instructions,
						...(next ? { model: formatLocalModelAssignmentSpec(next) } : {}),
					})
				}
			/>
			{value.enabled && !own && inherited.type === 'off' && (
				<p className="text-xs" style={{ color: theme.colors.warning }}>
					The Auto Drive task has no model in {taskAssignmentLocation(AUTO_DRIVE_TASK_ID)}. Pick one
					here, or no turn is answered.
				</p>
			)}
		</div>
	);
}
