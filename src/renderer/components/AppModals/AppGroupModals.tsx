import React, { memo } from 'react';
import { createRetryableLazy, LazyBoundary } from '../LazyBoundary';
import type { Theme, Group } from '../../types';

// Group Modal Components (lazy-loaded - never open at first paint)
const CreateGroupModal = createRetryableLazy(async () => ({
	default: (await import('../CreateGroupModal')).CreateGroupModal,
}));
const RenameGroupModal = createRetryableLazy(async () => ({
	default: (await import('../RenameGroupModal')).RenameGroupModal,
}));

function renderLazyModalErrorFallback(theme: Theme, label: string, onDismiss: () => void) {
	return (retry: () => void) => (
		<div
			role="dialog"
			aria-label={`Failed to load ${label}`}
			className="fixed inset-0 z-[150] flex items-center justify-center bg-black/50 p-4"
			onClick={() => {
				retry();
				onDismiss();
			}}
		>
			<div
				className="flex flex-col items-center gap-3 rounded-lg border px-5 py-4 text-center text-xs shadow-lg max-w-xs"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
				onClick={(e) => e.stopPropagation()}
			>
				<span>Could not load {label}.</span>
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={retry}
						className="px-2.5 py-1 rounded border text-xs font-medium hover:opacity-80 transition-opacity"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Retry
					</button>
					<button
						type="button"
						onClick={() => {
							retry();
							onDismiss();
						}}
						className="px-2.5 py-1 rounded text-xs font-medium hover:opacity-80 transition-opacity"
						style={{
							backgroundColor: theme.colors.bgActivity,
							color: theme.colors.textDim,
						}}
					>
						Dismiss
					</button>
				</div>
			</div>
		</div>
	);
}

/**
 * Props for the AppGroupModals component
 */
export interface AppGroupModalsProps {
	theme: Theme;
	groups: Group[];
	setGroups: React.Dispatch<React.SetStateAction<Group[]>>;

	// CreateGroupModal
	createGroupModalOpen: boolean;
	createGroupParentId?: string;
	onCloseCreateGroupModal: () => void;
	onGroupCreated?: (groupId: string) => void;

	// RenameGroupModal
	renameGroupModalOpen: boolean;
	renameGroupId: string | null;
	renameGroupValue: string;
	setRenameGroupValue: (value: string) => void;
	renameGroupEmoji: string;
	setRenameGroupEmoji: (emoji: string) => void;
	renameGroupIcon?: string;
	setRenameGroupIcon: (icon: string | undefined) => void;
	renameGroupColor?: string;
	setRenameGroupColor: (color: string | undefined) => void;
	onCloseRenameGroupModal: () => void;
}

/**
 * AppGroupModals - Renders group management modals
 *
 * Contains:
 * - CreateGroupModal: Create a new session group
 * - RenameGroupModal: Rename an existing group
 */
export const AppGroupModals = memo(function AppGroupModals({
	theme,
	groups,
	setGroups,
	// CreateGroupModal
	createGroupModalOpen,
	createGroupParentId,
	onCloseCreateGroupModal,
	onGroupCreated,
	// RenameGroupModal
	renameGroupModalOpen,
	renameGroupId,
	renameGroupValue,
	setRenameGroupValue,
	renameGroupEmoji,
	setRenameGroupEmoji,
	renameGroupIcon,
	setRenameGroupIcon,
	renameGroupColor,
	setRenameGroupColor,
	onCloseRenameGroupModal,
}: AppGroupModalsProps) {
	return (
		<>
			{/* --- CREATE GROUP MODAL --- */}
			<LazyBoundary
				errorFallback={
					createGroupModalOpen
						? renderLazyModalErrorFallback(theme, 'Create Group dialog', onCloseCreateGroupModal)
						: null
				}
			>
				{createGroupModalOpen && (
					<CreateGroupModal
						theme={theme}
						onClose={onCloseCreateGroupModal}
						groups={groups}
						setGroups={setGroups}
						initialParentGroupId={createGroupParentId}
						onGroupCreated={onGroupCreated}
					/>
				)}
			</LazyBoundary>

			{/* --- RENAME GROUP MODAL --- */}
			<LazyBoundary
				errorFallback={
					renameGroupModalOpen && renameGroupId
						? renderLazyModalErrorFallback(theme, 'Rename Group dialog', onCloseRenameGroupModal)
						: null
				}
			>
				{renameGroupModalOpen && renameGroupId && (
					<RenameGroupModal
						theme={theme}
						groupId={renameGroupId}
						groupName={renameGroupValue}
						setGroupName={setRenameGroupValue}
						groupEmoji={renameGroupEmoji}
						setGroupEmoji={setRenameGroupEmoji}
						groupIcon={renameGroupIcon}
						setGroupIcon={setRenameGroupIcon}
						groupColor={renameGroupColor}
						setGroupColor={setRenameGroupColor}
						onClose={onCloseRenameGroupModal}
						groups={groups}
						setGroups={setGroups}
					/>
				)}
			</LazyBoundary>
		</>
	);
});
