/**
 * Shared Escape-layer lifecycle for the Find bar used by AI chat and group chat.
 * Keeps overlay options identical so both surfaces dismiss the same way.
 */
import { useEffect } from 'react';
import { useModalLayer } from './useModalLayer';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';

const OUTPUT_SEARCH_INPUT_SELECTOR = '[data-output-search-input]';

export interface UseOutputSearchLayerOptions {
	open: boolean;
	onEscape: () => void;
	ariaLabel: string;
	/** When true, focus the Find input after open (default true). */
	focusInputOnOpen?: boolean;
}

export function useOutputSearchLayer({
	open,
	onEscape,
	ariaLabel,
	focusInputOnOpen = true,
}: UseOutputSearchLayerOptions): void {
	useModalLayer(MODAL_PRIORITIES.SLASH_AUTOCOMPLETE, ariaLabel, onEscape, {
		type: 'overlay',
		blocksLowerLayers: false,
		capturesFocus: true,
		focusTrap: 'none',
		allowClickOutside: true,
		enabled: open,
	});

	useEffect(() => {
		if (open && focusInputOnOpen) {
			document.querySelector<HTMLInputElement>(OUTPUT_SEARCH_INPUT_SELECTOR)?.focus();
		}
	}, [open, focusInputOnOpen]);
}

/** Selector used by the global Cmd+F refocus path for an already-open Find bar. */
export const OUTPUT_SEARCH_INPUT_ATTR = 'data-output-search-input';
export { OUTPUT_SEARCH_INPUT_SELECTOR };
