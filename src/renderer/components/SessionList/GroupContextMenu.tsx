import { useEffect, useRef, useState } from 'react';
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
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { useContextMenuPosition } from '../../hooks/ui/useContextMenuPosition';
import type { WindowMoveTarget } from '../../utils/windowTargets';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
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
	// Same gate as the agent menu: a mover and at least one enumerated window.
	// Not gated on `memberCount`, which counts only the agents THIS window shows:
	// a group whose agents all live in another window must still be movable back.
	// An empty group yields no targets, so it hides the entry on its own.
	const showMoveToWindow = !!onMoveToNewWindow && !!onMoveToWindow && windowTargets.length > 0;
	const menuRef = useRef<HTMLDivElement>(null);
	const onDismissRef = useRef(onDismiss);
	onDismissRef.current = onDismiss;

	useClickOutside(menuRef, onDismiss);

	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				onDismissRef.current();
			}
		};
		document.addEventListener('keydown', handleKeyDown);
		return () => document.removeEventListener('keydown', handleKeyDown);
	}, []);

	const { left, top, maxHeight, ready } = useContextMenuPosition(
		menuRef,
		x,
		y,
		8,
		moveSubmenuOpen || windowSubmenuOpen
	);

	// Every row reads the same: label in the main text color, icon in the
	// accent. Only Delete Group breaks the pattern, in the error color.
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<div
			ref={menuRef}
			className="fixed z-50 pb-1 rounded-md whitespace-nowrap"
			style={{
				left,
				top,
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
				minWidth: '10rem',
				// The measured budget, not `100vh`: this menu can be pushed DOWN as
				// well as up, and a viewport-sized cap on a menu anchored low still
				// runs off the bottom edge with nothing to scroll it.
				maxHeight,
				overflowY: 'auto',
			}}
		>
			<ContextMenuHeader theme={theme} label={group.name} emoji={group.emoji} />

			{/* First on purpose: adding an agent is the most common reason to open this menu. */}
			<button
				type="button"
				onClick={() => {
					onNewAgent();
					onDismiss();
				}}
				className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<Plus className="w-3.5 h-3.5" style={iconStyle} />
				New Agent in Group...
			</button>

			{/* Right under New Agent: the other way an agent arrives in a group. */}
			{onImportAgent && (
				<button
					type="button"
					onClick={() => {
						onImportAgent();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<PackagePlus className="w-3.5 h-3.5" style={iconStyle} />
					Import Agent...
				</button>
			)}

			<button
				type="button"
				onClick={() => {
					onRename();
					onDismiss();
				}}
				className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<Edit3 className="w-3.5 h-3.5" style={iconStyle} />
				Rename Group...
			</button>

			{/* A worktree group is made by Maestro, and its agents are made by
			    create-worktree, which copies the parent agent and never opens the
			    create form. Defaults for that form would do nothing there. */}
			{onGroupSettings && !isWorktreeGroup(group) && (
				<button
					type="button"
					onClick={() => {
						onGroupSettings();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<Settings className="w-3.5 h-3.5" style={iconStyle} />
					Group Settings...
				</button>
			)}

			{/* Offered on a worktree group too: its agents hold peer grants like
			    any others, so its graph is as real as a hand-made group's. */}
			{onOpenDelegationGraph && (
				<button
					type="button"
					onClick={() => {
						onOpenDelegationGraph();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<Waypoints className="w-3.5 h-3.5" style={iconStyle} />
					Delegation Graph
				</button>
			)}

			{showMoveToWindow && (
				<div>
					<button
						type="button"
						aria-expanded={windowSubmenuOpen}
						aria-haspopup="menu"
						onClick={() => setWindowSubmenuOpen((open) => !open)}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
					>
						<AppWindow className="w-3.5 h-3.5" style={iconStyle} />
						Move Group to Window...
					</button>
					{windowSubmenuOpen && (
						<>
							<button
								type="button"
								onClick={() => {
									onMoveToNewWindow?.();
									onDismiss();
								}}
								className="w-full text-left pl-8 pr-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
								style={{ color: theme.colors.textMain }}
							>
								<Plus className="w-3.5 h-3.5" style={iconStyle} />
								New Window
							</button>
							{windowTargets.map((target) => (
								<button
									key={target.windowId}
									type="button"
									disabled={target.isCurrentOwner}
									title={target.isCurrentOwner ? 'The whole group is already here' : undefined}
									onClick={() => {
										onMoveToWindow?.(target.windowId);
										onDismiss();
									}}
									className="w-full text-left pl-8 pr-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2 disabled:opacity-40 disabled:cursor-default disabled:hover:bg-transparent"
									style={{ color: theme.colors.textMain }}
								>
									<AppWindow className="w-3.5 h-3.5 shrink-0" style={iconStyle} />
									<span className="truncate">{target.label}</span>
								</button>
							))}
						</>
					)}
				</div>
			)}

			{groupsPlusEnabled && eligibleParentGroups.length > 0 && onMoveInto && (
				<div>
					<button
						type="button"
						aria-expanded={moveSubmenuOpen}
						aria-haspopup="menu"
						onClick={() => setMoveSubmenuOpen((open) => !open)}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
					>
						<FolderInput className="w-3.5 h-3.5" style={iconStyle} />
						Move into...
					</button>
					{moveSubmenuOpen &&
						eligibleParentGroups.map((parentGroup) => (
							<button
								key={parentGroup.id}
								type="button"
								onClick={() => {
									onMoveInto(parentGroup.id);
									onDismiss();
								}}
								className="w-full text-left pl-8 pr-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
								style={{ color: theme.colors.textMain }}
							>
								<span>{parentGroup.emoji}</span>
								<span className="truncate">{parentGroup.name}</span>
							</button>
						))}
				</div>
			)}

			{groupsPlusEnabled && group.parentGroupId && onMoveToTopLevel && (
				<button
					type="button"
					onClick={() => {
						onMoveToTopLevel();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<FolderUp className="w-3.5 h-3.5" style={iconStyle} />
					Move to top level
				</button>
			)}

			{groupsPlusEnabled && !group.parentGroupId && onNewGroupInside && (
				<button
					type="button"
					onClick={() => {
						onNewGroupInside();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />
					New group inside...
				</button>
			)}

			{onToggleHidden && (
				<button
					type="button"
					onClick={() => {
						onToggleHidden();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					{group.hidden ? (
						<Eye className="w-3.5 h-3.5" style={iconStyle} />
					) : (
						<EyeOff className="w-3.5 h-3.5" style={iconStyle} />
					)}
					{group.hidden ? 'Unhide Group' : 'Hide Group'}
				</button>
			)}

			{onDelete && (
				<>
					<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
					<button
						type="button"
						onClick={() => {
							onDelete();
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.error }}
					>
						<Trash2 className="w-3.5 h-3.5" />
						{deleteLabel ?? (memberCount > 0 ? 'Remove Group and Agents' : 'Delete Group')}
					</button>
				</>
			)}
		</div>
	);
}
