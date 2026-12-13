import { useLayoutEffect, useState } from 'react';

/**
 * Whether the tab strip fits in the main header row between the title group
 * and the controls, for Studio's unified header. The strip moves into the row
 * only when every tab fits there, so the active tab is never scrolled out of
 * view to save a row (a narrow window, or the Git Diff pane beside the
 * conversation, keep the strip on its own row).
 *
 * Reserve the populated title and control groups before Git and provider
 * capabilities arrive. A larger toolbar (plugins, for example) takes priority
 * over the inline strip. Renaming a tab doesn't change its width budget.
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
		const controls = header?.lastElementChild;
		if (!header || !strip || !controls) {
			setFits(false);
			return;
		}
		const measure = () => {
			const styles = getComputedStyle(header);
			const tabWidth = parseFloat(styles.getPropertyValue('--studio-tab-width'));
			const gap = parseFloat(getComputedStyle(strip).columnGap);
			let tabsWidth = 0;
			for (const child of strip.children) {
				// The overflow trigger goes away when the whole strip fits.
				if (child.hasAttribute('data-studio-tab-overflow')) continue;
				if (tabsWidth) tabsWidth += gap;
				tabsWidth += child.hasAttribute('data-tab-id')
					? tabWidth
					: child.getBoundingClientRect().width;
			}
			const room =
				header.clientWidth -
				parseFloat(styles.paddingLeft) -
				parseFloat(styles.paddingRight) -
				parseFloat(styles.getPropertyValue('--studio-title-width')) -
				// Context, Jobs, More and the Right Bar toggle, even on a cold start.
				Math.max(240, controls.getBoundingClientRect().width) -
				// Two flex gaps and the tab slot's two 9px margins.
				2 * (parseFloat(styles.columnGap) + 9);
			setFits(tabsWidth <= room);
		};
		const observer = new ResizeObserver(measure);
		// The unread filter and tab groups can replace visible chips without
		// changing the raw tab count. Observe strip membership, not label text.
		const observeLayout = () => {
			observer.disconnect();
			observer.observe(header);
			observer.observe(controls);
			for (const child of strip.children) {
				if (!child.hasAttribute('data-tab-id')) observer.observe(child);
			}
			measure();
		};
		observeLayout();
		const membership = new MutationObserver(observeLayout);
		membership.observe(strip, { childList: true });
		return () => {
			membership.disconnect();
			observer.disconnect();
		};
	}, [enabled, layoutKey, fits]);

	return fits;
}
