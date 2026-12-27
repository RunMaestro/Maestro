import type { QuickAction } from '../types';

interface BuildAgentModalCommandsArgs {
	/** Agent modals that are open but not on screen. */
	waitingCount: number;
	openWaitingAgentModal: () => void;
	setQuickActionOpen: (open: boolean) => void;
	/** Unassigned by default, so usually no chord shows. */
	shortcut?: QuickAction['shortcut'];
}

/** The palette's way back to a report or form an agent opened. Listed only while one waits. */
export function buildAgentModalCommands({
	waitingCount,
	openWaitingAgentModal,
	setQuickActionOpen,
	shortcut,
}: BuildAgentModalCommandsArgs): QuickAction[] {
	if (waitingCount === 0) return [];
	return [
		{
			id: 'agentModals',
			label: 'Open Waiting Agent Modal',
			shortcut: shortcut && shortcut.keys.length > 0 ? shortcut : undefined,
			subtext: `${waitingCount} ${waitingCount === 1 ? 'report or form' : 'reports or forms'} from your agents`,
			action: () => {
				setQuickActionOpen(false);
				openWaitingAgentModal();
			},
		},
	];
}
