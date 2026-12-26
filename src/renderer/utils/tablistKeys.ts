import type { KeyboardEvent } from 'react';

/** Whether this key walks the tablist it was pressed in (see `handleTablistKeyDown`). */
export function isTablistKey(e: KeyboardEvent<HTMLElement>): boolean {
	if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
	const vertical = e.currentTarget.getAttribute('aria-orientation') === 'vertical';
	const arrows = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
	return [...arrows, 'Home', 'End'].includes(e.key);
}

/**
 * Arrow keys, Home and End for a `role="tablist"` whose tabs are real buttons: focus
 * the tab and activate it. Reads the tabs from the DOM, so tabs that come and go
 * (Auto Run off, a plugin's settings tab) need no list here. The axis comes from
 * `aria-orientation`; without one a tablist is horizontal.
 *
 * Pair it with `tabIndex={isActive ? 0 : -1}` on each tab. Cmd/Ctrl+Shift+[ and ] is a
 * different chord: `useBracketTabCycle()`.
 */
export function handleTablistKeyDown(e: KeyboardEvent<HTMLElement>): void {
	if (!isTablistKey(e)) return;
	const current = (e.target as Element).closest<HTMLElement>('[role="tab"]');
	if (!current) return;

	const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
	const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
	let next = (tabs.indexOf(current) + step + tabs.length) % tabs.length;
	if (e.key === 'Home') next = 0;
	else if (e.key === 'End') next = tabs.length - 1;

	e.preventDefault();
	e.stopPropagation();
	tabs[next].focus();
	tabs[next].click();
}
