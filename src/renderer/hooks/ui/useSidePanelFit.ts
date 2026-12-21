/**
 * Keeps the Left Bar and Right Bar from both being open when they cannot fit.
 *
 * See `sidePanelFit.ts` for the failure this prevents. The rule, applied only
 * in the web-desktop bundle and only where BOTH panels are columns:
 *
 * - Opening the Right Bar when both will not fit folds the Left Bar to its
 *   strip. Opening the Left Bar closes the Right Bar. The panel the user just
 *   asked for always wins.
 * - When the room goes away some other way (the device rotates, the Left Bar is
 *   dragged wider), the Right Bar closes: the agent list is the one to keep.
 *
 * Web-desktop only because that is where small touch screens are; a desktop
 * window keeps the layout it has always had.
 *
 * Not while the Right Bar is a drawer (below 1200px, `isRightDrawer`): a
 * drawer floats over the main panel and takes no room from the row, so there
 * is nothing to fit. Applying the column rule there folded the Left Bar column
 * every time the Right Bar drawer opened on an upright iPad (820pt). The
 * narrow drawers have their own mutual exclusion in App.tsx.
 */

import { useEffect, useRef, useState } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { sidePanelsFit } from '../../utils/sidePanelFit';
import { useEventListener } from '../utils/useEventListener';

export function useSidePanelFit(rightIsDrawer: boolean): void {
	const active = isWebDesktop() && !rightIsDrawer;
	const leftOpen = useUIStore((s) => s.leftSidebarOpen && !s.leftSidebarHidden);
	const rightOpen = useUIStore((s) => s.rightPanelOpen);
	const leftWidth = useSettingsStore((s) => s.leftSidebarWidth);

	const [viewportWidth, setViewportWidth] = useState(() =>
		typeof window === 'undefined' ? 0 : window.innerWidth
	);
	const onViewportChange = () => setViewportWidth(window.innerWidth);
	useEventListener('resize', onViewportChange, { enabled: active });
	useEventListener('orientationchange', onViewportChange, { enabled: active });

	const prevRightOpenRef = useRef(rightOpen);
	useEffect(() => {
		const rightJustOpened = !prevRightOpenRef.current && rightOpen;
		prevRightOpenRef.current = rightOpen;
		if (!active || !leftOpen || !rightOpen) return;
		if (sidePanelsFit({ viewportWidth, leftWidth })) return;
		if (rightJustOpened) {
			useUIStore.getState().setLeftSidebarOpen(false);
		} else {
			useUIStore.getState().setRightPanelOpen(false);
		}
	}, [active, leftOpen, rightOpen, leftWidth, viewportWidth]);
}
