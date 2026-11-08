import { useEffect, useRef } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useEventListener } from '../utils/useEventListener';

/**
 * Below this window width a Right Bar the user reopened folds away again: at a
 * 384px Right Bar the transcript would be narrower than a paragraph. 1280 is
 * the `xl` breakpoint in useViewportBreakpoint.
 */
export const STUDIO_WIDE_MIN_PX = 1280;

/**
 * Studio's panel rules, the only ones it applies to state rather than to CSS:
 *
 * - Turning Studio on folds the Right Bar once, so the conversation gets the
 *   window the way the reference apps give it. Reopening it (the header button
 *   or the toggle shortcut) is respected and not undone.
 * - A window narrowing below {@link STUDIO_WIDE_MIN_PX} folds an open Right Bar;
 *   widening again reopens it only if the narrowing was what folded it.
 * - Turning Studio off hands back a Right Bar it folded and that is still
 *   folded.
 *
 * Every rule acts on a transition (enable, a width crossing), never on each
 * render or resize, so the user's own toggles always win.
 */
export function useStudioLayout(studio: boolean): void {
	const folded = useRef({ onEnable: false, byNarrow: false, wasNarrow: false });

	useEffect(() => {
		if (!studio) return;
		const flags = folded.current;
		flags.wasNarrow = window.innerWidth < STUDIO_WIDE_MIN_PX;
		const ui = useUIStore.getState();
		if (ui.rightPanelOpen) {
			ui.setRightPanelOpen(false);
			flags.onEnable = true;
		}
		return () => {
			const state = useUIStore.getState();
			if ((flags.onEnable || flags.byNarrow) && !state.rightPanelOpen) {
				state.setRightPanelOpen(true);
			}
			flags.onEnable = false;
			flags.byNarrow = false;
		};
	}, [studio]);

	useEventListener(
		'resize',
		() => {
			const flags = folded.current;
			const narrow = window.innerWidth < STUDIO_WIDE_MIN_PX;
			if (narrow === flags.wasNarrow) return;
			flags.wasNarrow = narrow;
			const state = useUIStore.getState();
			if (narrow && state.rightPanelOpen) {
				state.setRightPanelOpen(false);
				flags.byNarrow = true;
			} else if (!narrow && flags.byNarrow) {
				flags.byNarrow = false;
				state.setRightPanelOpen(true);
			}
		},
		{ enabled: studio }
	);
}
