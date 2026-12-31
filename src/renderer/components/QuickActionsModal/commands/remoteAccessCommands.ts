import type { QuickAction } from '../types';

interface BuildRemoteAccessCommandsArgs {
	/** Off in a browser: only a window of the desktop app may approve devices. */
	available: boolean;
	openRemoteAccess: () => void;
	setQuickActionOpen: (open: boolean) => void;
	/** Unassigned by default, so usually no chord shows. */
	shortcut?: QuickAction['shortcut'];
}

/** Palette entry for letting another Maestro control this computer. */
export function buildRemoteAccessCommands({
	available,
	openRemoteAccess,
	setQuickActionOpen,
	shortcut,
}: BuildRemoteAccessCommandsArgs): QuickAction[] {
	if (!available) return [];
	return [
		{
			id: 'remoteDesktopAccess',
			label: 'Remote Desktop Access',
			shortcut: shortcut && shortcut.keys.length > 0 ? shortcut : undefined,
			subtext: 'Let another Maestro control this computer, and manage paired devices',
			action: () => {
				setQuickActionOpen(false);
				openRemoteAccess();
			},
		},
	];
}
