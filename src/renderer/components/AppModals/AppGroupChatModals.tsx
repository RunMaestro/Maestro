import { lazy, memo } from 'react';
import { LazyBoundary } from '../LazyBoundary';
import type { Theme, GroupChat, GroupChatMessage, ModeratorConfig } from '../../types';

// Lazy-loaded Group Chat Modal Components (never open at cold start)
const GroupChatModal = lazy(() =>
	import('../GroupChatModal').then((m) => ({ default: m.GroupChatModal }))
);
const DeleteGroupChatModal = lazy(() =>
	import('../DeleteGroupChatModal').then((m) => ({ default: m.DeleteGroupChatModal }))
);
const RenameGroupChatModal = lazy(() =>
	import('../RenameGroupChatModal').then((m) => ({ default: m.RenameGroupChatModal }))
);
const GroupChatInfoOverlay = lazy(() =>
	import('../GroupChatInfoOverlay').then((m) => ({ default: m.GroupChatInfoOverlay }))
);

/**
 * Props for the AppGroupChatModals component
 */
export interface AppGroupChatModalsProps {
	theme: Theme;
	groupChats: GroupChat[];

	// NewGroupChatModal
	showNewGroupChatModal: boolean;
	onCloseNewGroupChatModal: () => void;
	onCreateGroupChat: (
		name: string,
		moderatorAgentId: string,
		moderatorConfig?: ModeratorConfig,
		requireIdleParticipants?: boolean
	) => void;

	// DeleteGroupChatModal
	showDeleteGroupChatModal: string | null;
	onCloseDeleteGroupChatModal: () => void;
	onConfirmDeleteGroupChat: () => void;

	// RenameGroupChatModal
	showRenameGroupChatModal: string | null;
	onCloseRenameGroupChatModal: () => void;
	onRenameGroupChat: (newName: string) => void;

	// EditGroupChatModal
	showEditGroupChatModal: string | null;
	onCloseEditGroupChatModal: () => void;
	onUpdateGroupChat: (
		id: string,
		name: string,
		moderatorAgentId: string,
		moderatorConfig?: ModeratorConfig,
		requireIdleParticipants?: boolean
	) => void;

	// GroupChatInfoOverlay
	showGroupChatInfo: boolean;
	activeGroupChatId: string | null;
	groupChatMessages: GroupChatMessage[];
	onCloseGroupChatInfo: () => void;
	onOpenModeratorSession: (moderatorSessionId: string) => void;
}

/**
 * AppGroupChatModals - Renders Group Chat management modals
 *
 * Contains:
 * - NewGroupChatModal: Create a new group chat
 * - DeleteGroupChatModal: Confirm deletion of a group chat
 * - RenameGroupChatModal: Rename an existing group chat
 * - EditGroupChatModal: Edit group chat settings (name, moderator)
 * - GroupChatInfoOverlay: View group chat info and statistics
 */
export const AppGroupChatModals = memo(function AppGroupChatModals({
	theme,
	groupChats,
	// NewGroupChatModal
	showNewGroupChatModal,
	onCloseNewGroupChatModal,
	onCreateGroupChat,
	// DeleteGroupChatModal
	showDeleteGroupChatModal,
	onCloseDeleteGroupChatModal,
	onConfirmDeleteGroupChat,
	// RenameGroupChatModal
	showRenameGroupChatModal,
	onCloseRenameGroupChatModal,
	onRenameGroupChat,
	// EditGroupChatModal
	showEditGroupChatModal,
	onCloseEditGroupChatModal,
	onUpdateGroupChat,
	// GroupChatInfoOverlay
	showGroupChatInfo,
	activeGroupChatId,
	groupChatMessages,
	onCloseGroupChatInfo,
	onOpenModeratorSession,
}: AppGroupChatModalsProps) {
	// Find group chats by ID for modal props
	const deleteGroupChat = showDeleteGroupChatModal
		? groupChats.find((c) => c.id === showDeleteGroupChatModal)
		: null;

	const renameGroupChat = showRenameGroupChatModal
		? groupChats.find((c) => c.id === showRenameGroupChatModal)
		: null;

	const editGroupChat = showEditGroupChatModal
		? groupChats.find((c) => c.id === showEditGroupChatModal)
		: null;

	const infoGroupChat = activeGroupChatId
		? groupChats.find((c) => c.id === activeGroupChatId)
		: null;

	return (
		<>
			{/* --- NEW GROUP CHAT MODAL --- */}
			{showNewGroupChatModal && (
				<LazyBoundary>
					<GroupChatModal
						mode="create"
						theme={theme}
						isOpen={showNewGroupChatModal}
						onClose={onCloseNewGroupChatModal}
						onCreate={onCreateGroupChat}
					/>
				</LazyBoundary>
			)}

			{/* --- DELETE GROUP CHAT MODAL --- */}
			{showDeleteGroupChatModal && deleteGroupChat && (
				<LazyBoundary>
					<DeleteGroupChatModal
						theme={theme}
						isOpen={!!showDeleteGroupChatModal}
						groupChatName={deleteGroupChat.name}
						onClose={onCloseDeleteGroupChatModal}
						onConfirm={onConfirmDeleteGroupChat}
					/>
				</LazyBoundary>
			)}

			{/* --- RENAME GROUP CHAT MODAL --- */}
			{showRenameGroupChatModal && renameGroupChat && (
				<LazyBoundary>
					<RenameGroupChatModal
						theme={theme}
						isOpen={!!showRenameGroupChatModal}
						currentName={renameGroupChat.name}
						onClose={onCloseRenameGroupChatModal}
						onRename={onRenameGroupChat}
					/>
				</LazyBoundary>
			)}

			{/* --- EDIT GROUP CHAT MODAL --- */}
			{showEditGroupChatModal && (
				<LazyBoundary>
					<GroupChatModal
						mode="edit"
						theme={theme}
						isOpen={!!showEditGroupChatModal}
						groupChat={editGroupChat || null}
						onClose={onCloseEditGroupChatModal}
						onSave={onUpdateGroupChat}
					/>
				</LazyBoundary>
			)}

			{/* --- GROUP CHAT INFO OVERLAY --- */}
			{showGroupChatInfo && activeGroupChatId && infoGroupChat && (
				<LazyBoundary>
					<GroupChatInfoOverlay
						theme={theme}
						isOpen={showGroupChatInfo}
						groupChat={infoGroupChat}
						messages={groupChatMessages}
						onClose={onCloseGroupChatInfo}
						onOpenModeratorSession={onOpenModeratorSession}
					/>
				</LazyBoundary>
			)}
		</>
	);
});
