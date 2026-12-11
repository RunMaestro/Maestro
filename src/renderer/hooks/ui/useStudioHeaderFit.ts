import { useLayoutEffect, useState } from 'react';

/**
 * Whether the tab strip fits in the main header row between the title group
 * and the controls, for Studio's unified header. The strip moves into the row
 * only when every tab fits there, so the active tab is never scrolled out of
 * view to save a row (a narrow window, or the Git Diff pane beside the
 * conversation, keep the strip on its own row).
 *
 * Measured, not guessed: the tabs' natural width (the sum of the strip's
 * children) against the room the header leaves, re-measured when the header
 * or the strip resizes, when `layoutKey` (the tab list) changes, and after
 * each switch (the strip is a different element once it moves rows).
 */
export function useStudioHeaderFit(enabled: boolean, layoutKey: string): boolean {
	const [fits, setFits] = useState(false);

	useLayoutEffect(() => {
		if (!enabled) {
			setFits(false);
			return;
		}
		const header = document.querySelector<HTMLElement>('[data-tour="header-controls"]');
		const strip = document.querySelector<HTMLElement>('[data-tour="tab-bar"]');
		if (!header || !strip) {
			setFits(false);
			return;
		}
		const measure = () => {
			const titleGroup = header.firstElementChild as HTMLElement | null;
			const controls = header.lastElementChild as HTMLElement | null;
			if (!titleGroup || !controls) return;
			const tabsWidth = Array.from(strip.children).reduce(
				(sum, child) => sum + (child as HTMLElement).getBoundingClientRect().width,
				0
			);
			const styles = getComputedStyle(header);
			const room =
				header.clientWidth -
				parseFloat(styles.paddingLeft) -
				parseFloat(styles.paddingRight) -
				titleGroup.getBoundingClientRect().width -
				controls.getBoundingClientRect().width -
				// The slot's own side margins plus a little air, so tabs never butt
				// against the title group or the controls.
				40;
			setFits(tabsWidth <= room);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(header);
		observer.observe(strip);
		return () => observer.disconnect();
	}, [enabled, layoutKey, fits]);

	return fits;
}
