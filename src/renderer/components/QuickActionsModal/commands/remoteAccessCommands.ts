import type { QuickAction } from '../types';

interface BuildRemoteAccessCommandsArgs {
	/** Off in a browser, which must not switch off the interface it runs on, nor approve devices. */
	available: boolean;
	openRemoteControl: () => void;
	openRemoteAccess: () => void;
	setQuickActionOpen: (open: boolean) => void;
	remoteControlShortcut?: QuickAction['shortcut'];
	/** Unassigned by default, so usually no chord shows. */
	shortcut?: QuickAction['shortcut'];
}

/** Palette entries for reaching this computer from a browser or from another Maestro. */
export function buildRemoteAccessCommands({
	available,
	openRemoteControl,
	openRemoteAccess,
	setQuickActionOpen,
	remoteControlShortcut,
	shortcut,
}: BuildRemoteAccessCommandsArgs): QuickAction[] {
	if (!available) return [];
	return [
		{
			id: 'remoteControl',
			label: 'Remote Control Web Interface',
			shortcut: remoteControlShortcut?.keys.length ? remoteControlShortcut : undefined,
			subtext: 'Open Maestro on a phone, tablet or another computer: QR code, tunnel and link',
			action: () => {
				setQuickActionOpen(false);
				openRemoteControl();
			},
		},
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
