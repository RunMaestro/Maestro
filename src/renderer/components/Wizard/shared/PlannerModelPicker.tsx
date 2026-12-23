import type { Theme } from '../../../types';
import { ModelEffortPills } from '../../InputArea/components/ModelEffortPills';
import type { useModelEffortMenus } from '../../InputArea/hooks/useModelEffortMenus';
import { useModalLayer } from '../../../hooks/ui/useModalLayer';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';

export interface PlannerModelPickerProps {
	theme: Theme;
	/** What the run is about to use; empty when the agent's own default applies. */
	currentModel: string;
	availableModels: string[];
	hiddenModelsNote?: string | null;
	/** `''` hands the choice back to the agent's configured model. */
	onSelectModel: (model: string) => void;
	onRefreshModels?: () => void;
	refreshingModels?: boolean;
	/** Owned by the screen so its chord can open the dropdown. */
	menus: ReturnType<typeof useModelEffortMenus>;
	/** The chord that opens this dropdown, hinted at the top of it. */
	shortcutKeys?: string[];
}

/**
 * The composer's model pill, reused for the wizard's planner line: the same
 * discovered list, "(default)" row, Refresh, and "type a model ID" escape
 * hatch, so the two pickers cannot drift. What it changes is different - this
 * run's planning model, never the agent's saved config.
 *
 * Keyboard: the pill's own dropdown takes focus into its filter field, where
 * Up/Down walk the list and Enter picks. Escape closes the dropdown alone (it
 * is its own layer above the wizard, so Escape does not ask to leave the wizard).
 */
export function PlannerModelPicker({
	theme,
	currentModel,
	availableModels,
	hiddenModelsNote,
	onSelectModel,
	onRefreshModels,
	refreshingModels,
	menus,
	shortcutKeys,
}: PlannerModelPickerProps): JSX.Element {
	const { modelMenuOpen, setModelMenuOpen } = menus;

	// The layer remembers what had focus when the dropdown opened (the pill, or
	// the composer when the chord opened it) and hands it back on close, since
	// the option that held focus unmounts with the menu.
	useModalLayer(
		MODAL_PRIORITIES.WIZARD_PLANNER_MODEL_MENU,
		'Planner model',
		() => setModelMenuOpen(false),
		{ enabled: modelMenuOpen, focusTrap: 'none', blocksLowerLayers: false, capturesFocus: true }
	);

	return (
		<div className="flex items-center">
			<ModelEffortPills
				isVisible
				theme={theme}
				shortcutKeys={shortcutKeys}
				currentModel={currentModel}
				currentEffort=""
				availableModels={availableModels}
				hiddenModelsNote={hiddenModelsNote}
				availableEfforts={[]}
				onModelChange={onSelectModel}
				onRefreshModels={onRefreshModels}
				refreshingModels={refreshingModels}
				menuPlacement="below"
				showModelPillWhenEmpty
				modelPillTitle="Plan with another model, for this wizard run only (the agent keeps its own model)"
				{...menus}
			/>
		</div>
	);
}
