import { memo } from 'react';
import type { Theme, Session } from '../../types';
import { autoRunsHere, busyAgentsHere } from '../../utils/collectActiveOperations';

// Confirmation Modal Components
import { ConfirmModal } from '../ConfirmModal';
import { QuitConfirmModal, type QuitConfirmOptions } from '../QuitConfirmModal';

/**
 * Props for the AppConfirmModals component
 */
export interface AppConfirmModalsProps {
	theme: Theme;
	sessions: Session[];

	// Confirm Modal
	confirmModalOpen: boolean;
	confirmModalMessage: string;
	confirmModalOnConfirm: (() => void) | null;
	confirmModalTitle?: string;
	confirmModalDestructive?: boolean;
	onCloseConfirmModal: () => void;

	// Quit Confirm Modal
	quitConfirmModalOpen: boolean;
	onConfirmQuit: (options: QuitConfirmOptions) => void;
	onCancelQuit: () => void;
	/** Defer the quit until all operations finish */
	onQuitWhenIdle: (options: QuitConfirmOptions) => void;
	/** Session IDs with active auto-runs (batch processing) */
	activeBatchSessionIds?: string[];
	/** Active terminal tasks (e.g., "rc: npm test") for quit warning */
	activeTerminalTasks?: string[];
	/** Number of in-flight Maestro Cue runs */
	activeCueRunCount?: number;
	/** Number of active (non-idle) group chats */
	activeGroupChatCount?: number;
	/** True when the Feedback modal has an unsent draft */
}

/**
 * AppConfirmModals - Renders confirmation modals
 *
 * Contains:
 * - ConfirmModal: General-purpose confirmation dialog
 * - QuitConfirmModal: Quit app confirmation with busy agent warnings
 */
export const AppConfirmModals = memo(function AppConfirmModals({
	theme,
	sessions,
	// Confirm Modal
	confirmModalOpen,
	confirmModalMessage,
	confirmModalOnConfirm,
	confirmModalTitle,
	confirmModalDestructive,
	onCloseConfirmModal,
	// Quit Confirm Modal
	quitConfirmModalOpen,
	onConfirmQuit,
	onCancelQuit,
	onQuitWhenIdle,
	activeBatchSessionIds = [],
	activeTerminalTasks = [],
	activeCueRunCount = 0,
	activeGroupChatCount = 0,
}: AppConfirmModalsProps) {
	// Compute busy agents for QuitConfirmModal
	const busyAgents = busyAgentsHere(sessions);

	// Include auto-running sessions that aren't already counted as busy agents
	const busyAgentIds = new Set(busyAgents.map((s) => s.id));
	const autoRunOnlySessions = autoRunsHere(sessions, activeBatchSessionIds)
		.filter((id) => !busyAgentIds.has(id))
		.map((id) => sessions.find((s) => s.id === id))
		.filter((s): s is Session => !!s);

	const allActiveAgents = [...busyAgents, ...autoRunOnlySessions];
	const allActiveNames = allActiveAgents.map((s) => {
		const isAutoRunning = activeBatchSessionIds.includes(s.id);
		return isAutoRunning && !busyAgentIds.has(s.id) ? `${s.name} (Auto Run)` : s.name;
	});

	return (
		<>
			{/* --- CONFIRMATION MODAL --- */}
			{confirmModalOpen && (
				<ConfirmModal
					theme={theme}
					title={confirmModalTitle}
					destructive={confirmModalDestructive}
					message={confirmModalMessage}
					onConfirm={confirmModalOnConfirm}
					onClose={onCloseConfirmModal}
				/>
			)}

			{/* --- QUIT CONFIRMATION MODAL --- */}
			{quitConfirmModalOpen && (
				<QuitConfirmModal
					theme={theme}
					busyAgentCount={allActiveAgents.length}
					busyAgentNames={allActiveNames}
					activeTerminalTasks={activeTerminalTasks}
					activeCueRunCount={activeCueRunCount}
					activeGroupChatCount={activeGroupChatCount}
					onConfirmQuit={onConfirmQuit}
					onQuitWhenIdle={onQuitWhenIdle}
					onCancel={onCancelQuit}
				/>
			)}
		</>
	);
});
