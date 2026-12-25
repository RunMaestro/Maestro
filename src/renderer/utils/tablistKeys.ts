import type { KeyboardEvent } from 'react';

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
	if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
	const current = (e.target as Element).closest<HTMLElement>('[role="tab"]');
	if (!current) return;

	const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'));
	const vertical = e.currentTarget.getAttribute('aria-orientation') === 'vertical';
	const index = tabs.indexOf(current);
	let next: number;
	if (e.key === (vertical ? 'ArrowDown' : 'ArrowRight')) next = (index + 1) % tabs.length;
	else if (e.key === (vertical ? 'ArrowUp' : 'ArrowLeft'))
		next = (index - 1 + tabs.length) % tabs.length;
	else if (e.key === 'Home') next = 0;
	else if (e.key === 'End') next = tabs.length - 1;
	else return;

	e.preventDefault();
	e.stopPropagation();
	tabs[next].focus();
	tabs[next].click();
}
