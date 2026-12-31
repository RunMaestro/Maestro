import { isModelMapSlotSet } from '../../../../../shared/local-models/model-map';
import { asDeclinedStepMode, asRefusalContextMode } from '../../../../../shared/refusalSideStep';
import { useSettingsStore } from '../../../../stores/settingsStore';
import type { LocalModelEndpoint } from '../../../../../shared/local-models/endpoints';
import type { Theme } from '../../../../types';
import { CardWarning, SOURCE_COLUMN_CLASS } from './CardParts';
import { modelMapOptionLabel } from './assignmentOptions';

const SELECT_ID = 'local-models-refusal-side-step-source';
const CONTEXT_SELECT_ID = 'local-models-refusal-side-step-context-mode';
const DECLINED_SELECT_ID = 'local-models-refusal-side-step-declined-mode';

/**
 * The Side-step refusals row of the System Two card, laid out like a task row:
 * its picker is Off or the Model Map's Refusal model, named with what that slot
 * runs on. The choice is `refusalSideStepEnabled`, the same switch `maestro-cli
 * settings set refusalSideStepEnabled` writes; the model itself is picked in the
 * Model Map above. While it is on, a second row picks how much of the
 * conversation goes with the message (`refusalSideStepContext`), and a third what
 * happens to a step a finished reply declined (`refusalDeclinedStep`).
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
	const contextMode = useSettingsStore((s) => s.refusalSideStepContext);
	const setContextMode = useSettingsStore((s) => s.setRefusalSideStepContext);
	const declinedMode = useSettingsStore((s) => s.refusalDeclinedStep);
	const setDeclinedMode = useSettingsStore((s) => s.setRefusalDeclinedStep);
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
						model the same thing, then continue on your own model. Auto Run, Cue, consults, group
						chats and maestro-cli run the refused turn again. Works with Claude Code.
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
			{enabled && (
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<label
							htmlFor={CONTEXT_SELECT_ID}
							className="text-xs font-medium block"
							style={{ color: theme.colors.textMain }}
						>
							What the Refusal model gets
						</label>
						<p className="text-xs opacity-70 mt-0.5">
							The relevant part is a short excerpt with passwords, card data and share links
							removed. The whole conversation goes as it is.
						</p>
					</div>
					<select
						id={CONTEXT_SELECT_ID}
						value={contextMode}
						onChange={(e) => setContextMode(asRefusalContextMode(e.target.value))}
						className={`${SOURCE_COLUMN_CLASS} p-1.5 rounded border bg-transparent outline-none text-xs`}
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					>
						<option value="auto">Whole conversation if it fits</option>
						<option value="relevant">Relevant part only</option>
					</select>
				</div>
			)}
			{enabled && (
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<label
							htmlFor={DECLINED_SELECT_ID}
							className="text-xs font-medium block"
							style={{ color: theme.colors.textMain }}
						>
							When a reply declines one step
						</label>
						<p className="text-xs opacity-70 mt-0.5">
							Offer it on a card, or ask the Refusal model at once. At once includes payments, with
							the agent's own tools and permissions. A step your request does not ask for, or one
							with a newer message after it, stays on the card.
						</p>
					</div>
					<select
						id={DECLINED_SELECT_ID}
						value={declinedMode}
						onChange={(e) => setDeclinedMode(asDeclinedStepMode(e.target.value))}
						className={`${SOURCE_COLUMN_CLASS} p-1.5 rounded border bg-transparent outline-none text-xs`}
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					>
						<option value="offer">Offer it on a card</option>
						<option value="ask">Ask at once</option>
					</select>
				</div>
			)}
			{enabled && !hasModel && (
				<CardWarning theme={theme}>
					Nothing happens until you pick a Refusal model in the Model Map above.
				</CardWarning>
			)}
		</div>
	);
}
