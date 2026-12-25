/**
 * The row an arrow, Home or End key moves focus to in a vertical menu, wrapping
 * at both ends. -1 when the key does not move focus or the menu has no rows.
 * `current` is -1 while no row has focus.
 */
export function nextMenuRow(key: string, current: number, count: number): number {
	if (count === 0) return -1;
	if (key === 'ArrowDown') return (current + 1) % count;
	if (key === 'ArrowUp') return current <= 0 ? count - 1 : current - 1;
	if (key === 'Home') return 0;
	if (key === 'End') return count - 1;
	return -1;
}
