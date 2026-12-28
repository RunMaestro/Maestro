import type { QuickAction } from '../types';

interface BuildCurtainsCommandsArgs {
	closeCurtains: () => void;
	setQuickActionOpen: (open: boolean) => void;
	/** The Curtains shortcut; unassigned by default, so usually no chord shows. */
	shortcut?: QuickAction['shortcut'];
}

/**
 * The palette entry that closes the Curtains over every window.
 *
 * There is no "raise" entry: while the curtains are down they take every key,
 * so the palette cannot open behind them. Enter, Escape, a click, or the
 * Curtains hotkey raises them.
 */
export function buildCurtainsCommands({
	closeCurtains,
	setQuickActionOpen,
	shortcut,
}: BuildCurtainsCommandsArgs): QuickAction[] {
	return [
		{
			id: 'curtains',
			label: 'Curtains',
			shortcut: shortcut && shortcut.keys.length > 0 ? shortcut : undefined,
			subtext: 'Close the theatre curtain over every window; agents keep playing',
			action: () => {
				setQuickActionOpen(false);
				closeCurtains();
			},
		},
	];
}
