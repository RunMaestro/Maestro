import { useState } from 'react';
import {
	AppWindow,
	Edit3,
	Eye,
	EyeOff,
	FolderInput,
	FolderPlus,
	FolderUp,
	PackagePlus,
	Plus,
	Settings,
	Trash2,
	Waypoints,
} from 'lucide-react';
import type { Group, Theme } from '../../types';
import { isWorktreeGroup } from '../../../shared/types';
import type { WindowMoveTarget } from '../../utils/windowTargets';
import { ContextMenu, ContextMenuDivider, ContextMenuItem } from '../ui/ContextMenu';
import { ContextMenuHeader, contextMenuIconStyle } from '../ui/ContextMenuHeader';

interface GroupContextMenuProps {
	x: number;
	y: number;
	theme: Theme;
	group: Group;
	/** Enables hierarchy-specific menu actions. */
	groupsPlusEnabled?: boolean;
	memberCount: number;
	onRename: () => void;
	/** Open Group Settings (the defaults for new agents) on this group. */
	onGroupSettings?: () => void;
	/** Open the Delegation Graph on this group. */
	onOpenDelegationGraph?: () => void;
	onNewAgent: () => void;
	/** Import a bundled agent into this group. */
	onImportAgent?: () => void;
	onDelete?: () => void;
	/** Override the delete button label; defaults based on memberCount. */
	deleteLabel?: string;
	/** Root groups this group can safely be moved into. */
	eligibleParentGroups?: Group[];
	onMoveInto?: (parentGroupId: string) => void;
	onMoveToTopLevel?: () => void;
	onNewGroupInside?: () => void;
	/** Park this group out of the Left Bar, or bring it back. */
	onToggleHidden?: () => void;
	/**
	 * Windows the whole group can move into (`buildGroupWindowMoveTargets`).
	 * Empty or absent in a single-window app, which hides "Move Group to Window".
	 */
	windowTargets?: WindowMoveTarget[];
	onMoveToNewWindow?: () => void;
	onMoveToWindow?: (windowId: string) => void;
	onDismiss: () => void;
}

export function GroupContextMenu({
	x,
	y,
	theme,
	group,
	groupsPlusEnabled = false,
	memberCount,
	onRename,
	onGroupSettings,
	onOpenDelegationGraph,
	onNewAgent,
	onImportAgent,
	onDelete,
	deleteLabel,
	eligibleParentGroups = [],
	onMoveInto,
	onMoveToTopLevel,
	onNewGroupInside,
	onToggleHidden,
	windowTargets = [],
	onMoveToNewWindow,
	onMoveToWindow,
	onDismiss,
}: GroupContextMenuProps) {
	const [moveSubmenuOpen, setMoveSubmenuOpen] = useState(false);
	const [windowSubmenuOpen, setWindowSubmenuOpen] = useState(false);
	const showMoveToWindow = !!onMoveToNewWindow && !!onMoveToWindow && windowTargets.length > 0;

	const runAndDismiss = (action: () => void) => () => {
		action();
		onDismiss();
	};

	// Every row reads the same: label in the main text color, icon in the
	// accent. Only Delete Group breaks the pattern, in the error color.
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<ContextMenu
			x={x}
			y={y}
			theme={theme}
			onDismiss={onDismiss}
			zIndex={50}
			contentKey={moveSubmenuOpen || windowSubmenuOpen}
			className="pb-1 rounded-md whitespace-nowrap"
		>
			<ContextMenuHeader theme={theme} label={group.name} emoji={group.emoji} />

			{/* First on purpose: adding an agent is the most common reason to open this menu. */}
			<ContextMenuItem
				theme={theme}
				icon={<Plus className="w-3.5 h-3.5" style={iconStyle} />}
				label="New Agent in Group..."
				onClick={runAndDismiss(onNewAgent)}
			/>

			{onImportAgent && (
				<ContextMenuItem
					theme={theme}
					icon={<PackagePlus className="w-3.5 h-3.5" style={iconStyle} />}
					label="Import Agent..."
					onClick={runAndDismiss(onImportAgent)}
				/>
			)}

			<ContextMenuItem
				theme={theme}
				icon={<Edit3 className="w-3.5 h-3.5" style={iconStyle} />}
				label="Rename Group..."
				onClick={runAndDismiss(onRename)}
			/>

			{/* A worktree group is made by Maestro, and its agents are made by
			    create-worktree, which copies the parent agent and never opens the
			    create form. Defaults for that form would do nothing there. */}
			{onGroupSettings && !isWorktreeGroup(group) && (
				<ContextMenuItem
					theme={theme}
					icon={<Settings className="w-3.5 h-3.5" style={iconStyle} />}
					label="Group Settings..."
					onClick={runAndDismiss(onGroupSettings)}
				/>
			)}

			{/* Offered on a worktree group too: its agents hold peer grants like
			    any others, so its graph is as real as a hand-made group's. */}
			{onOpenDelegationGraph && (
				<ContextMenuItem
					theme={theme}
					icon={<Waypoints className="w-3.5 h-3.5" style={iconStyle} />}
					label="Delegation Graph"
					onClick={runAndDismiss(onOpenDelegationGraph)}
				/>
			)}

			{showMoveToWindow && (
				<div>
					<ContextMenuItem
						theme={theme}
						ariaExpanded={windowSubmenuOpen}
						ariaHasPopup="menu"
						icon={<AppWindow className="w-3.5 h-3.5" style={iconStyle} />}
						label="Move Group to Window..."
						onClick={() => setWindowSubmenuOpen((open) => !open)}
					/>
					{windowSubmenuOpen && (
						<>
							<ContextMenuItem
								theme={theme}
								indent
								icon={<Plus className="w-3.5 h-3.5" style={iconStyle} />}
								label="New Window"
								onClick={runAndDismiss(() => onMoveToNewWindow?.())}
							/>
							{windowTargets.map((target) => (
								<ContextMenuItem
									key={target.windowId}
									theme={theme}
									indent
									disabled={target.isCurrentOwner}
									title={target.isCurrentOwner ? 'The whole group is already here' : undefined}
									icon={<AppWindow className="w-3.5 h-3.5 shrink-0" style={iconStyle} />}
									label={<span className="truncate">{target.label}</span>}
									onClick={runAndDismiss(() => onMoveToWindow?.(target.windowId))}
								/>
							))}
						</>
					)}
				</div>
			)}

			{groupsPlusEnabled && eligibleParentGroups.length > 0 && onMoveInto && (
				<div>
					<ContextMenuItem
						theme={theme}
						ariaExpanded={moveSubmenuOpen}
						ariaHasPopup="menu"
						icon={<FolderInput className="w-3.5 h-3.5" style={iconStyle} />}
						label="Move into..."
						onClick={() => setMoveSubmenuOpen((open) => !open)}
					/>
					{moveSubmenuOpen &&
						eligibleParentGroups.map((parentGroup) => (
							<ContextMenuItem
								key={parentGroup.id}
								theme={theme}
								indent
								icon={<span>{parentGroup.emoji}</span>}
								label={<span className="truncate">{parentGroup.name}</span>}
								onClick={runAndDismiss(() => onMoveInto(parentGroup.id))}
							/>
						))}
				</div>
			)}

			{groupsPlusEnabled && group.parentGroupId && onMoveToTopLevel && (
				<ContextMenuItem
					theme={theme}
					icon={<FolderUp className="w-3.5 h-3.5" style={iconStyle} />}
					label="Move to top level"
					onClick={runAndDismiss(onMoveToTopLevel)}
				/>
			)}

			{groupsPlusEnabled && !group.parentGroupId && onNewGroupInside && (
				<ContextMenuItem
					theme={theme}
					icon={<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />}
					label="New group inside..."
					onClick={runAndDismiss(onNewGroupInside)}
				/>
			)}

			{onToggleHidden && (
				<ContextMenuItem
					theme={theme}
					icon={
						group.hidden ? (
							<Eye className="w-3.5 h-3.5" style={iconStyle} />
						) : (
							<EyeOff className="w-3.5 h-3.5" style={iconStyle} />
						)
					}
					label={group.hidden ? 'Unhide Group' : 'Hide Group'}
					onClick={runAndDismiss(onToggleHidden)}
				/>
			)}

			{onDelete && (
				<>
					<ContextMenuDivider theme={theme} />
					<ContextMenuItem
						theme={theme}
						tone="danger"
						icon={<Trash2 className="w-3.5 h-3.5" />}
						label={deleteLabel ?? (memberCount > 0 ? 'Remove Group and Agents' : 'Delete Group')}
						onClick={runAndDismiss(onDelete)}
					/>
				</>
			)}
		</ContextMenu>
	);
}
