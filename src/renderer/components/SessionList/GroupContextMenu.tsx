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
	Trash2,
} from 'lucide-react';
import type { Group, Theme } from '../../types';
import type { WindowMoveTarget } from '../../utils/windowTargets';
import { ContextMenu, ContextMenuDivider, ContextMenuItem } from '../ui/ContextMenu';

interface GroupContextMenuProps {
	x: number;
	y: number;
	theme: Theme;
	group: Group;
	/** Enables hierarchy-specific menu actions. */
	groupsPlusEnabled?: boolean;
	memberCount: number;
	onRename: () => void;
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

	return (
		<ContextMenu
			x={x}
			y={y}
			theme={theme}
			onDismiss={onDismiss}
			zIndex={50}
			contentKey={moveSubmenuOpen || windowSubmenuOpen}
		>
			<div
				className="px-3 py-1 text-2xs uppercase tracking-wider opacity-60 flex items-center gap-2"
				style={{ color: theme.colors.textDim }}
			>
				<span>{group.emoji}</span>
				<span className="truncate max-w-[12rem]">{group.name}</span>
			</div>
			<ContextMenuDivider theme={theme} />

			{/* First on purpose: adding an agent is the most common reason to open this menu. */}
			<ContextMenuItem
				theme={theme}
				tone="accent"
				icon={<Plus className="w-3.5 h-3.5" />}
				label="New Agent in Group..."
				onClick={runAndDismiss(onNewAgent)}
			/>

			{onImportAgent && (
				<ContextMenuItem
					theme={theme}
					icon={<PackagePlus className="w-3.5 h-3.5" />}
					label="Import Agent..."
					onClick={runAndDismiss(onImportAgent)}
				/>
			)}

			<ContextMenuItem
				theme={theme}
				icon={<Edit3 className="w-3.5 h-3.5" />}
				label="Rename Group..."
				onClick={runAndDismiss(onRename)}
			/>

			{showMoveToWindow && (
				<div>
					<ContextMenuItem
						theme={theme}
						ariaExpanded={windowSubmenuOpen}
						ariaHasPopup="menu"
						icon={<AppWindow className="w-3.5 h-3.5" />}
						label="Move Group to Window..."
						onClick={() => setWindowSubmenuOpen((open) => !open)}
					/>
					{windowSubmenuOpen && (
						<>
							<ContextMenuItem
								theme={theme}
								tone="accent"
								indent
								icon={<Plus className="w-3.5 h-3.5" />}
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
									icon={<AppWindow className="w-3.5 h-3.5 shrink-0" />}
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
						icon={<FolderInput className="w-3.5 h-3.5" />}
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
					icon={<FolderUp className="w-3.5 h-3.5" />}
					label="Move to top level"
					onClick={runAndDismiss(onMoveToTopLevel)}
				/>
			)}

			{groupsPlusEnabled && !group.parentGroupId && onNewGroupInside && (
				<ContextMenuItem
					theme={theme}
					tone="accent"
					icon={<FolderPlus className="w-3.5 h-3.5" />}
					label="New group inside..."
					onClick={runAndDismiss(onNewGroupInside)}
				/>
			)}

			{onToggleHidden && (
				<ContextMenuItem
					theme={theme}
					icon={group.hidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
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
