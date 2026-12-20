import { isModelMapSlotSet } from '../../../../../shared/local-models/model-map';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { LocalModelEndpoint } from '../../../../../shared/local-models/endpoints';
import type { Theme } from '../../../../types';
import { CardWarning } from './CardParts';
import { modelMapOptionLabel } from './assignmentOptions';
import { SOURCE_COLUMN_CLASS } from './LocalModelsAssignmentsSection';

const SELECT_ID = 'local-models-refusal-side-step-source';

/**
 * The Side-step refusals row of the System Two card, laid out like a task row:
 * its picker is Off or the Model Map's Refusal model, named with what that slot
 * runs on. The choice is `refusalSideStepEnabled`, the same switch `maestro-cli
 * settings set refusalSideStepEnabled` writes; the model itself is picked in the
 * Model Map above.
 */
export function RefusalSideStepSetting({
	theme,
	endpoints,
}: {
	theme: Theme;
	/** The configured endpoints, so an endpoint slot is named by its endpoint. */
	endpoints: readonly LocalModelEndpoint[];
}) {
	const enabled = useSettingsStore((s) => s.refusalSideStepEnabled);
	const setEnabled = useSettingsStore((s) => s.setRefusalSideStepEnabled);
	const modelMap = useSettingsStore((s) => s.modelMap);
	const hasModel = isModelMapSlotSet('refusal', modelMap.refusal);
	const refusalLabel = modelMapOptionLabel('refusal', modelMap, endpoints);

	return (
		<div className="space-y-1.5" data-setting-id="local-models-refusal-side-step">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<label
						htmlFor={SELECT_ID}
						className="text-sm font-medium block"
						style={{ color: theme.colors.textMain }}
					>
						Side-step refusals
					</label>
					<p className="text-xs opacity-70 mt-0.5">
						When a model refuses a chat message, delete the message and the refusal, ask the Refusal
						model the same thing, then continue on your own model. Works with Claude Code.
					</p>
				</div>
				<select
					id={SELECT_ID}
					value={enabled ? 'refusal' : 'off'}
					onChange={(e) => setEnabled(e.target.value === 'refusal')}
					className={`${SOURCE_COLUMN_CLASS} p-1.5 rounded border bg-transparent outline-none text-xs`}
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					<option value="off">Off</option>
					<option value="refusal">{refusalLabel}</option>
				</select>
			</div>
			{enabled && !hasModel && (
				<CardWarning theme={theme}>
					Nothing happens until you pick a Refusal model in the Model Map above.
				</CardWarning>
			)}
		</div>
	);
}
