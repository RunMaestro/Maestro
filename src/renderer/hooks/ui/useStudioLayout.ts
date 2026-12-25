import { useEffect, useRef } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useEventListener } from '../utils/useEventListener';
import { safeStorageGet, safeStorageSet } from '../../utils/safeLocalStorage';
import { isNarrowViewportNow, useViewportBreakpoint } from './useViewportBreakpoint';

/**
 * Below this window width a Right Bar the user reopened folds away again: at a
 * 384px Right Bar the transcript would be narrower than a paragraph. 1280 is
 * the `xl` breakpoint in useViewportBreakpoint.
 */
export const STUDIO_WIDE_MIN_PX = 1280;

/**
 * Set ('1') while the Right Bar is closed because Studio closed it. The bar's
 * open state is persisted per window, so without this a bar Studio folded
 * would stay folded after a restart even once Studio is off.
 */
const FOLDED_KEY = 'maestro.studio.rightBarFolded';

/**
 * Studio's panel rules, the only ones it applies to state rather than to CSS:
 *
 * - Turning Studio on folds the Right Bar once, so the conversation gets the
 *   window the way the reference apps give it. Reopening it (the header button
 *   or the toggle shortcut) is respected and not undone.
 * - A window narrowing below {@link STUDIO_WIDE_MIN_PX} folds an open Right Bar;
 *   widening again reopens it only if the narrowing was what folded it. The
 *   Left Bar comes back the same way after a compact window folds it.
 * - Turning Studio off hands back a Right Bar it folded and that is still
 *   folded, including across a restart.
 *
 * Every rule acts on a transition (enable, disable, a width crossing), never
 * on each render or resize, so the user's own toggles always win. Nothing runs
 * until both the settings (which carry the flag) and the window's persisted
 * panel state have loaded: before that, a launch with Studio on would look
 * like an enable, and hydration would overwrite any decision.
 */
export function useStudioLayout(studio: boolean): void {
	const panelStateHydrated = useUIStore((s) => s.panelStateHydrated);
	const settingsLoaded = useSettingsStore((s) => s.settingsLoaded);
	const ready = panelStateHydrated && settingsLoaded;
	const rightPanelOpen = useUIStore((s) => s.rightPanelOpen);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const { isNarrow, isPhone } = useViewportBreakpoint();
	const compact = isNarrow || isPhone;
	const previousStudio = useRef<boolean | null>(null);
	const foldedByNarrow = useRef(false);
	const wasNarrow = useRef(false);
	const leftOpenWhenWide = useRef(false);
	// Read before any effect below writes the key.
	const firstVisit = useRef(safeStorageGet(FOLDED_KEY) === null);

	// An open Right Bar while Studio is on means there is nothing to hand back:
	// the user reopened it, or Studio never folded it. Declared before the
	// transition effect so the fold that effect makes in this same commit is
	// not cleared by this render's (still open) snapshot.
	useEffect(() => {
		if (!ready || !studio || !rightPanelOpen) return;
		safeStorageSet(FOLDED_KEY, '0');
		foldedByNarrow.current = false;
	}, [ready, studio, rightPanelOpen]);

	useEffect(() => {
		if (!ready) return;
		const previous = previousStudio.current;
		previousStudio.current = studio;
		const ui = useUIStore.getState();
		if (studio) {
			wasNarrow.current = window.innerWidth < STUDIO_WIDE_MIN_PX;
			// A real enable, or the first time Studio opens on this device: its Right
			// Bar starts closed and opens when there is a reason to look in it.
			if ((previous === false || firstVisit.current) && ui.rightPanelOpen) {
				ui.setRightPanelOpen(false);
				safeStorageSet(FOLDED_KEY, '1');
			}
			return;
		}
		// Off, whether just turned off or off at launch.
		foldedByNarrow.current = false;
		if (safeStorageGet(FOLDED_KEY) === '1') {
			if (!ui.rightPanelOpen) ui.setRightPanelOpen(true);
			safeStorageSet(FOLDED_KEY, '0');
		}
	}, [studio, ready]);

	// App folds the Left Bar to its rail on a compact window and never reopens
	// it. The live width tells that fold from the user's own, whichever of the
	// two resize listeners renders first.
	useEffect(() => {
		if (ready && !isNarrowViewportNow()) leftOpenWhenWide.current = leftSidebarOpen;
	}, [ready, leftSidebarOpen]);

	useEffect(() => {
		if (!ready || !studio || compact) return;
		if (leftOpenWhenWide.current) useUIStore.getState().setLeftSidebarOpen(true);
	}, [compact, studio, ready]);

	useEventListener(
		'resize',
		() => {
			const narrow = window.innerWidth < STUDIO_WIDE_MIN_PX;
			if (narrow === wasNarrow.current) return;
			wasNarrow.current = narrow;
			const state = useUIStore.getState();
			if (narrow && state.rightPanelOpen) {
				state.setRightPanelOpen(false);
				safeStorageSet(FOLDED_KEY, '1');
				foldedByNarrow.current = true;
			} else if (!narrow && foldedByNarrow.current) {
				foldedByNarrow.current = false;
				state.setRightPanelOpen(true);
			}
		},
		{ enabled: studio && ready }
	);
}
