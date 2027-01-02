import { Waypoints } from 'lucide-react';
import { LOCAL_MODEL_TASKS } from '../../../../../shared/local-models/tasks';
import {
	MODEL_MAP_ROLE_DESCRIPTIONS,
	MODEL_MAP_ROLE_LABELS,
	MODEL_MAP_TASK_ROLES,
	tasksInheritingModelMapRole,
	withModelMapSlot,
	type ModelMapTaskRole,
} from '../../../../../shared/local-models/model-map';
import type { LocalModelEndpointsState, LocalModelsState } from '../../../../hooks/localModels';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import { SectionCard } from '../DisplayTab/components/SectionCard';
import { SOURCE_COLUMN_CLASS } from './CardParts';
import { ModelSlotField, useDetectedProviders } from './ModelSlotField';

export interface ModelMapSettingsProps {
	theme: Theme;
	models: LocalModelsState;
	endpoints: LocalModelEndpointsState;
}

/**
 * The Model Map: the Agent model and the Housekeeping model, the two models a
 * System Two task can point at instead of naming one of its own. The map
 * `maestro-cli models map` reads and writes. Its Refusal models have a section of
 * their own (`RefusalHandlingSettings`).
 */
export function ModelMapSettings({ theme, models, endpoints }: ModelMapSettingsProps) {
	const modelMap = useSettingsStore((s) => s.modelMap);
	const setModelMap = useSettingsStore((s) => s.setModelMap);
	const assignments = useSettingsStore((s) => s.localModelAssignments);
	const providers = useDetectedProviders();

	function usage(role: ModelMapTaskRole): string {
		const tasks = tasksInheritingModelMapRole(assignments, role);
		return tasks.length > 0
			? `Used by: ${tasks.map((taskId) => LOCAL_MODEL_TASKS[taskId].label).join(', ')}`
			: 'No task uses it yet.';
	}

	return (
		<div data-setting-id="local-models-model-map">
			<SettingsSectionHeading
				icon={Waypoints}
				description="The models Maestro reaches for. A task below set to Agent model or Housekeeping model follows the choice here, or picks a model of its own."
			>
				Model Map
			</SettingsSectionHeading>
			<SectionCard theme={theme} divided>
				{MODEL_MAP_TASK_ROLES.map((role) => {
					const selectId = `model-map-${role}-select`;
					const label = MODEL_MAP_ROLE_LABELS[role];
					return (
						<div key={role} className="space-y-1.5" data-testid={`model-map-${role}`}>
							<ModelSlotField
								theme={theme}
								selectId={selectId}
								label={label}
								role={role}
								slot={modelMap[role]}
								onChange={(slot) => setModelMap(withModelMapSlot(modelMap, role, slot))}
								unset={{ label: 'Session provider (same as the tab)', selectable: true }}
								providers={providers}
								models={models}
								endpoints={endpoints}
								missingAgentEffect={`Tasks on the ${label} will fail until you pick another.`}
								pickersClassName={`${SOURCE_COLUMN_CLASS} space-y-1.5`}
								leading={
									<div className="min-w-0">
										<label
											className="text-sm font-medium block"
											style={{ color: theme.colors.textMain }}
											htmlFor={selectId}
										>
											{label}
										</label>
										<p className="text-xs opacity-70 mt-0.5">{MODEL_MAP_ROLE_DESCRIPTIONS[role]}</p>
										<p
											className="text-xs-plus opacity-55 mt-1"
											data-testid={`model-map-${role}-used-by`}
										>
											{usage(role)}
										</p>
									</div>
								}
							/>
						</div>
					);
				})}
				<p className="text-xs-plus opacity-55">
					Context grooming and transfer need tools, so they use the Housekeeping model only while it
					is a provider, and the session provider otherwise.
				</p>
			</SectionCard>
		</div>
	);
}
