import { useEffect, type KeyboardEvent } from 'react';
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

const OPTION_SELECTOR = '[data-model-option]';

/**
 * The composer's model pill, reused for the wizard's planner line: the same
 * discovered list, "(default)" row, Refresh, and "type a model ID" escape
 * hatch, so the two pickers cannot drift. What it changes is different - this
 * run's planning model, never the agent's saved config.
 *
 * Keyboard: opening the dropdown moves focus onto the current model, Up/Down
 * walk the list, Enter picks, and Escape closes the dropdown alone (it is its
 * own layer above the wizard, so Escape does not ask to leave the wizard).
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
	const { modelMenuOpen, setModelMenuOpen, modelMenuRef } = menus;

	// The layer remembers what had focus when the dropdown opened (the pill, or
	// the composer when the chord opened it) and hands it back on close, since
	// the option that held focus unmounts with the menu.
	useModalLayer(
		MODAL_PRIORITIES.WIZARD_PLANNER_MODEL_MENU,
		'Planner model',
		() => setModelMenuOpen(false),
		{ enabled: modelMenuOpen, focusTrap: 'none', blocksLowerLayers: false, capturesFocus: true }
	);

	useEffect(() => {
		if (!modelMenuOpen) return;
		const frame = requestAnimationFrame(() => {
			const menu = modelMenuRef.current;
			const target =
				menu?.querySelector<HTMLElement>(`${OPTION_SELECTOR}[aria-current="true"]`) ??
				menu?.querySelector<HTMLElement>(OPTION_SELECTOR);
			target?.focus();
		});
		return () => cancelAnimationFrame(frame);
	}, [modelMenuOpen, modelMenuRef]);

	const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (!modelMenuOpen || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
		const options = Array.from(
			modelMenuRef.current?.querySelectorAll<HTMLElement>(OPTION_SELECTOR) ?? []
		);
		if (options.length === 0) return;
		e.preventDefault();
		const index = options.indexOf(document.activeElement as HTMLElement);
		const step = e.key === 'ArrowDown' ? 1 : -1;
		const next = index < 0 ? 0 : (index + step + options.length) % options.length;
		options[next].focus();
	};

	return (
		<div className="flex items-center" onKeyDown={handleKeyDown}>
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
