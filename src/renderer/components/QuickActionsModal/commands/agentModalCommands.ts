import type { QuickAction } from '../types';

interface BuildAgentModalCommandsArgs {
	/** Agent modals that are open but not on screen. */
	waitingCount: number;
	openAgentModals: () => void;
	setQuickActionOpen: (open: boolean) => void;
	/** Unassigned by default, so usually no chord shows. */
	shortcut?: QuickAction['shortcut'];
}

/** The palette's way back to a report or form an agent showed, open or ended. */
export function buildAgentModalCommands({
	waitingCount,
	openAgentModals,
	setQuickActionOpen,
	shortcut,
}: BuildAgentModalCommandsArgs): QuickAction[] {
	return [
		{
			id: 'agentModals',
			label: 'Agent Modals',
			shortcut: shortcut && shortcut.keys.length > 0 ? shortcut : undefined,
			subtext:
				waitingCount > 0
					? `${waitingCount} waiting. Open or recent reports and forms from your agents`
					: 'Reopen a recent report or form from your agents',
			action: () => {
				setQuickActionOpen(false);
				openAgentModals();
			},
		},
	];
}
