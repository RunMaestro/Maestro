import { useEffect, type RefObject } from 'react';
import { useElementHeight } from './useElementWidth';

/** The tab bar's measured height, on the document root. */
export const TAB_BAR_HEIGHT_CSS_VAR = '--maestro-tab-bar-height';

/**
 * Publish the tab bar's height so the Left Bar's status strip can end on the same
 * line. It is measured because it follows the user's fonts. The last value stays
 * while no tab bar is on screen, so the strip does not jump.
 */
export function usePublishTabBarHeight(ref: RefObject<HTMLElement | null>): void {
	const height = useElementHeight(ref);
	useEffect(() => {
		if (height === 0 || !ref.current) return;
		// The hook rounds, and half a pixel shows where the two lines meet.
		const exact = ref.current.getBoundingClientRect().height;
		document.documentElement.style.setProperty(TAB_BAR_HEIGHT_CSS_VAR, `${exact}px`);
	}, [ref, height]);
}
