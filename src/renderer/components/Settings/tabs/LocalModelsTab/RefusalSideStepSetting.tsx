import { isModelMapSlotSet } from '../../../../../shared/local-models/model-map';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { Theme } from '../../../../types';
import { ToggleSwitch } from '../../../ui/ToggleSwitch';
import { SectionCard } from '../DisplayTab/components/SectionCard';
import { CardRowTitle, CardWarning } from './CardParts';

/**
 * The switch at the top of System Two: whether a chat message the model refused
 * is asked again on the Model Map's Refusal model. `maestro-cli settings set
 * refusalSideStepEnabled` is the same switch.
 */
export function RefusalSideStepSetting({ theme }: { theme: Theme }) {
	const enabled = useSettingsStore((s) => s.refusalSideStepEnabled);
	const setEnabled = useSettingsStore((s) => s.setRefusalSideStepEnabled);
	const hasModel = useSettingsStore((s) => isModelMapSlotSet('refusal', s.modelMap.refusal));

	return (
		<div data-setting-id="local-models-refusal-side-step">
			<SectionCard theme={theme} className="space-y-2">
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<CardRowTitle theme={theme}>Side-step refusals automatically</CardRowTitle>
						<p className="text-xs opacity-70 mt-0.5">
							When a model refuses a chat message, delete the message and the refusal, ask the
							Refusal model the same thing, then continue on your own model. Works with Claude Code.
						</p>
					</div>
					<ToggleSwitch
						theme={theme}
						checked={enabled}
						onChange={setEnabled}
						size="sm"
						ariaLabel="Side-step refusals automatically"
					/>
				</div>
				{enabled && !hasModel && (
					<CardWarning theme={theme}>
						Nothing happens until you pick a Refusal model in the Model Map above.
					</CardWarning>
				)}
			</SectionCard>
		</div>
	);
}
