import { useState, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { isImeComposing } from '../../utils/ime';
import {
	Archive,
	ArchiveRestore,
	ArrowDown,
	ArrowDownToLine,
	ArrowUp,
	ArrowUpFromLine,
	ArrowUpRight,
	Bot,
	ChevronRight,
	Settings,
	Copy,
	Bookmark,
	FolderInput,
	FolderPlus,
	FileDiff,
	Folder,
	GitBranch,
	GitPullRequest,
	History,
	Trash2,
	Edit3,
	Zap,
	Fingerprint,
	AppWindow,
	Mic,
	Plus,
	Pencil,
	Check,
	Waypoints,
	PackageOpen,
	ServerCog,
	Wrench,
	Undo2,
} from 'lucide-react';
import type { Group, Session, Theme } from '../../types';
import { ContextMenu, ContextMenuFlyout, useFlyoutSubmenu } from '../ui/ContextMenu';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import { useGitAgentActions } from '../../hooks/git/useGitAgentActions';
import { useVoiceAgentActions } from '../../hooks/voice/useVoiceAgentActions';
import { ContextMenuHeader, contextMenuIconStyle } from '../ui/ContextMenuHeader';
import { GitChangeCounts } from '../ui/GitChangeCounts';
import { GitRunningBadge, PR_RUNNING_TITLE } from '../ui/GitRunningBadge';
import { formatGitChangeSummary } from '../../../shared/gitUtils';
import { duplicateAgentBlocker } from '../../../shared/newAgentRecord';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import type { WindowMoveTarget } from '../../utils/windowTargets';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { useDelegationGraphModel } from '../DelegationGraph/useDelegationGraphModel';
import { useModalStore } from '../../stores/modalStore';
import { useAgentFederationStatus, useMoveBackTarget } from '../../hooks/federation/useAgentLift';
import { canMoveToHost } from '../../utils/peerMirrorView';
import { requestMoveBackFromHost, requestMoveToHost } from '../../services/agentLift';
import { isArchivedConversation, isConversationSession } from '../../utils/studioThreads';

interface SessionContextMenuProps {
	x: number;
	y: number;
	theme: Theme;
	session: Session;
	groups: Group[];
	hasWorktreeChildren: boolean;
	onRename: () => void;
	onEdit: () => void;
	onDuplicate: () => void;
	/** Export this agent to a bundle. Omitted for agents that cannot be exported. */
	onExport?: () => void;
	onToggleBookmark: () => void;
	onMoveToGroup: (groupId: string) => void;
	onDelete: () => void;
	/** Studio thread actions: archive/restore/promote instead of agent deletion. */
	onArchive?: () => void;
	onRestore?: () => void;
	onPromoteToAgent?: () => void;
	onDismiss: () => void;
	onCreatePR?: () => void;
	onQuickCreateWorktree?: () => void;
	onConfigureWorktrees?: () => void;
	onDeleteWorktree?: () => void;
	onCreateGroup?: () => void;
	/** Hide persisted-group mutation controls in a virtual grouping mode. */
	showGroupActions?: boolean;
	onConfigureCue?: () => void;
	/**
	 * Multi-window: every window this agent can move into, labeled by number
	 * ("Main Window" for the primary, "Window N" for secondaries, or a custom
	 * name), with the current owner flagged. Omitted or empty in a single-window
	 * app, where the "Move to Window" submenu is hidden.
	 */
	windowTargets?: WindowMoveTarget[];
	/** Detach this agent into a brand-new window. */
	onMoveToNewWindow?: () => void;
	/** Move this agent into the given existing window. */
	onMoveToWindow?: (windowId: string) => void;
	/**
	 * Rename a window (empty string clears back to the generic label). Enables the
	 * inline pencil-rename affordance on each secondary window row in the Move to
	 * Window submenu. Omitted in a single-window app.
	 */
	onRenameWindow?: (windowId: string, name: string) => void;
}

/** Category rows reuse the same portaled flyout and hover grace as Move to Group. */
function ContextMenuSubmenu({
	label,
	icon,
	badge,
	submenu,
	theme,
	onOpen,
	children,
}: {
	label: string;
	icon: ReactNode;
	badge?: ReactNode;
	submenu: ReturnType<typeof useFlyoutSubmenu>;
	theme: Theme;
	onOpen: () => void;
	children: ReactNode;
}) {
	const focusFirst = useRef(false);
	useEffect(() => {
		if (submenu.show && focusFirst.current) {
			focusFirst.current = false;
			submenu.flyoutRef.current?.querySelector('button')?.focus();
		}
	}, [submenu.show, submenu.flyoutRef]);

	return (
		<div
			ref={submenu.anchorRef}
			onMouseEnter={onOpen}
			onMouseLeave={submenu.scheduleClose}
			onFocus={onOpen}
			onBlur={submenu.scheduleClose}
			onKeyDown={(e) => {
				if (e.key === 'ArrowRight') {
					e.preventDefault();
					if (submenu.show) {
						submenu.flyoutRef.current?.querySelector('button')?.focus();
					} else {
						focusFirst.current = true;
						onOpen();
					}
				} else if ((e.key === 'Escape' || e.key === 'ArrowLeft') && submenu.show) {
					e.preventDefault();
					e.stopPropagation();
					submenu.anchorRef.current?.querySelector('button')?.focus();
					submenu.close();
				}
			}}
		>
			<button
				type="button"
				aria-haspopup="menu"
				aria-expanded={submenu.show}
				onClick={onOpen}
				className={`w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-4 ${submenu.show ? 'bg-white/5' : ''}`}
				style={{ color: theme.colors.textMain }}
			>
				<span className="flex items-center gap-2">
					{icon}
					{label}
				</span>
				<span className="ml-auto flex items-center gap-2">
					{badge}
					<ChevronRight className="w-3 h-3" />
				</span>
			</button>
			{submenu.show && (
				<ContextMenuFlyout
					anchorRef={submenu.anchorRef}
					flyoutRef={submenu.flyoutRef}
					theme={theme}
					onKeepOpen={submenu.open}
					onScheduleClose={submenu.scheduleClose}
				>
					{children}
				</ContextMenuFlyout>
			)}
		</div>
	);
}

export function SessionContextMenu({
	x,
	y,
	theme,
	session,
	groups,
	hasWorktreeChildren,
	onRename,
	onEdit,
	onDuplicate,
	onExport,
	onToggleBookmark,
	onMoveToGroup,
	onDelete,
	onArchive,
	onRestore,
	onPromoteToAgent,
	onDismiss,
	onCreatePR,
	onQuickCreateWorktree,
	onConfigureWorktrees,
	onDeleteWorktree,
	onCreateGroup,
	showGroupActions = true,
	onConfigureCue,
	windowTargets,
	onMoveToNewWindow,
	onMoveToWindow,
	onRenameWindow,
}: SessionContextMenuProps) {
	const delegationGraph = useDelegationGraphModel({ kind: 'agent', sessionId: session.id });
	// Federation (FED-SSH-06): Move to Host for an SSH agent whose remote takes part (it sets a host
	// up first when there is none), and its reverse, Move Back from Host, for a hosted agent. Those
	// are the only Federation rows: the host connection (reconnect) lives in Quick Actions, and its
	// state rides the mode pill's color and hover card.
	const federationStatus = useAgentFederationStatus(session);
	// Move Back is offered for every moved agent, whatever the hosted-agents setting says.
	const hosted = useMoveBackTarget(session);

	// Inline window-rename state. While a row is being renamed, the Move to Window
	// flyout must NOT auto-close on mouse-leave (it would unmount the input
	// mid-edit), so the container's close is guarded on this being null.
	const [renamingWindowId, setRenamingWindowId] = useState<string | null>(null);
	const [renameValue, setRenameValue] = useState('');

	// Same ordering the Left Bar uses for its group headers, so the submenu
	// reads in the order the user already scans the sidebar in.
	const sortedGroups = useMemo(
		() => [...groups].sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name)),
		[groups]
	);

	// One shared flyout behavior for placement and hover grace across all categories.
	const moveToGroup = useFlyoutSubmenu();
	const moveToWindow = useFlyoutSubmenu();
	const repository = useFlyoutSubmenu();
	const agentTools = useFlyoutSubmenu();

	// "Move to Window" appears only in a multi-window-capable app: a mover handler
	// plus at least one enumerated window (empty before the registry hydrates).
	const showMoveToWindow = !!onMoveToNewWindow && !!windowTargets && windowTargets.length > 0;

	// Enter inline rename for a window row (seed the input with its current custom
	// name, or empty so the generic label shows as the placeholder).
	const beginRenameWindow = (windowId: string, currentName?: string) => {
		setRenameValue(currentName ?? '');
		setRenamingWindowId(windowId);
		moveToWindow.open();
	};
	// Commit the rename and dismiss the whole menu (the new label shows on next
	// open, in the OS title, and in any other window via the name-changed broadcast).
	const commitRenameWindow = () => {
		if (!renamingWindowId) return;
		const id = renamingWindowId;
		setRenamingWindowId(null);
		onRenameWindow?.(id, renameValue.trim());
		onDismiss();
	};
	// Abandon the edit without renaming; keep the menu open.
	const cancelRenameWindow = () => setRenamingWindowId(null);

	// Git actions (log / pull / push / change branch / PR). Same hook the header
	// branch pill's dropdown uses, so both entry points behave identically -
	// here they act on the right-clicked agent rather than the active one.
	const gitActions = useGitAgentActions(session);
	const voiceActions = useVoiceAgentActions(session);

	// `onCreatePR` is the worktree-child path that App already wires up; for any
	// other git agent the shared action opens the same modal for this session.
	const createPR = onCreatePR ?? (gitActions.canCreatePR ? gitActions.createPR : undefined);

	// Compute visibility for worktree sections to avoid rendering dividers without buttons
	const showWorktreeParentSection =
		(hasWorktreeChildren || session.isGitRepo) &&
		!session.parentSessionId &&
		((onQuickCreateWorktree && session.worktreeConfig) || onConfigureWorktrees);

	// Create PR now lives in the git section above, so this is Remove Worktree only.
	const showWorktreeChildSection = Boolean(
		session.parentSessionId && session.worktreeBranch && onDeleteWorktree
	);

	// Every row reads the same: label in the main text color, icon in the
	// accent. Only the destructive rows (Remove Worktree, Remove Agent) break
	// the pattern, in the error color.
	const iconStyle = contextMenuIconStyle(theme);

	return (
		<ContextMenu
			x={x}
			y={y}
			theme={theme}
			onDismiss={onDismiss}
			// The flyouts are portaled to <body>, outside the menu: listed so a
			// mousedown on a submenu item does not dismiss the menu first.
			excludeRefs={[
				moveToGroup.flyoutRef,
				moveToWindow.flyoutRef,
				repository.flyoutRef,
				agentTools.flyoutRef,
			]}
			zIndex={50}
			testId="session-context-menu"
			className="pb-1 rounded-md whitespace-nowrap"
		>
			{/* Names the agent this menu acts on. Right-clicking a row in a long
			    Left Bar pops the menu away from that row, so without it the
			    destructive items at the bottom are unattributed. */}
			<ContextMenuHeader theme={theme} label={session.name} icon={Bot} />

			{!session.isPianola && (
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
					Rename
				</button>
			)}

			<button
				type="button"
				onClick={() => {
					onEdit();
					onDismiss();
				}}
				className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
				style={{ color: theme.colors.textMain }}
			>
				<Settings className="w-3.5 h-3.5" style={iconStyle} />
				Edit Agent...
			</button>

			{!session.parentSessionId && !session.isPianola && (
				<button
					type="button"
					onClick={() => {
						onToggleBookmark();
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<Bookmark
						className="w-3.5 h-3.5"
						style={iconStyle}
						fill={session.bookmarked ? 'currentColor' : 'none'}
					/>
					{session.bookmarked ? 'Remove Bookmark' : 'Add Bookmark'}
				</button>
			)}

			{/* A Cappella - the same "Talk to this agent" entry the header and the
			    command palette offer, off the one hook, so the three cannot drift. */}
			{voiceActions.enabled && (
				<>
					<button
						type="button"
						onClick={() => {
							// Fire-and-forget: starting a session opens a microphone and
							// reports its own refusals, so the menu closes right away.
							void (voiceActions.hasVoiceFloor
								? voiceActions.endVoiceSession()
								: voiceActions.talkToAgent());
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
						data-testid="session-context-talk-to-agent"
					>
						<Mic className="w-3.5 h-3.5" style={iconStyle} />
						{voiceActions.hasVoiceFloor ? 'End voice session' : 'Talk to this agent'}
						{voiceActions.wakePhrase && (
							<span className="ml-auto text-2xs opacity-60 truncate max-w-[120px]">
								&ldquo;{voiceActions.wakePhrase}&rdquo;
							</span>
						)}
					</button>
				</>
			)}

			{((showGroupActions && !session.parentSessionId && !session.isPianola) ||
				showMoveToWindow) && (
				<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
			)}

			{showGroupActions && !session.parentSessionId && !session.isPianola && (
				<div
					ref={moveToGroup.anchorRef}
					tabIndex={0}
					onMouseEnter={() => {
						repository.close();
						agentTools.close();
						moveToGroup.open();
					}}
					onMouseLeave={moveToGroup.scheduleClose}
					onFocus={() => {
						repository.close();
						agentTools.close();
						moveToGroup.open();
					}}
					onBlur={moveToGroup.scheduleClose}
					onKeyDown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							moveToGroup.open();
						} else if (e.key === 'Escape' && moveToGroup.show) {
							e.stopPropagation();
							moveToGroup.close();
						}
					}}
				>
					<button
						type="button"
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between"
						style={{ color: theme.colors.textMain }}
					>
						<span className="flex items-center gap-2">
							<FolderInput className="w-3.5 h-3.5" style={iconStyle} />
							Move to Group
						</span>
						<ChevronRight className="w-3 h-3" />
					</button>

					{moveToGroup.show && (
						<ContextMenuFlyout
							anchorRef={moveToGroup.anchorRef}
							flyoutRef={moveToGroup.flyoutRef}
							theme={theme}
							onKeepOpen={moveToGroup.open}
							onScheduleClose={moveToGroup.scheduleClose}
						>
							<button
								type="button"
								onClick={() => {
									onMoveToGroup('');
									onDismiss();
								}}
								className={`w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2 ${!session.groupId ? 'opacity-50' : ''}`}
								style={{ color: theme.colors.textMain }}
								disabled={!session.groupId}
							>
								<Folder className="w-3.5 h-3.5" style={iconStyle} />
								Ungrouped
								{!session.groupId && <span className="text-2xs opacity-50">(current)</span>}
							</button>

							{groups.length > 0 && (
								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
							)}

							{sortedGroups.map((group) => (
								<button
									type="button"
									key={group.id}
									onClick={() => {
										onMoveToGroup(group.id);
										onDismiss();
									}}
									className={`w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2 ${session.groupId === group.id ? 'opacity-50' : ''}`}
									style={{ color: theme.colors.textMain }}
									disabled={session.groupId === group.id}
								>
									<span>{group.emoji}</span>
									<span className="truncate">{group.name}</span>
									{session.groupId === group.id && (
										<span className="text-2xs opacity-50">(current)</span>
									)}
								</button>
							))}

							{onCreateGroup && (
								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
							)}

							{onCreateGroup && (
								<button
									type="button"
									onClick={() => {
										onCreateGroup();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
									style={{ color: theme.colors.textMain }}
								>
									<FolderPlus className="w-3.5 h-3.5" style={iconStyle} />
									Create New Group
								</button>
							)}
						</ContextMenuFlyout>
					)}
				</div>
			)}

			{showMoveToWindow && (
				<div
					ref={moveToWindow.anchorRef}
					tabIndex={0}
					onMouseEnter={() => {
						repository.close();
						agentTools.close();
						moveToWindow.open();
					}}
					// Don't auto-close while a row is being renamed - it would unmount the
					// input mid-edit. The commit (Enter/blur) clears editing, after which
					// normal close resumes.
					onMouseLeave={() => {
						if (!renamingWindowId) moveToWindow.scheduleClose();
					}}
					onFocus={() => {
						repository.close();
						agentTools.close();
						moveToWindow.open();
					}}
					onBlur={() => {
						if (!renamingWindowId) moveToWindow.scheduleClose();
					}}
					onKeyDown={(e) => {
						if (renamingWindowId) return; // let the rename input own key handling
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							moveToWindow.open();
						} else if (e.key === 'Escape' && moveToWindow.show) {
							e.stopPropagation();
							moveToWindow.close();
						}
					}}
				>
					<button
						type="button"
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between"
						style={{ color: theme.colors.textMain }}
					>
						<span className="flex items-center gap-2">
							<AppWindow className="w-3.5 h-3.5" style={iconStyle} />
							Move to Window
						</span>
						<ChevronRight className="w-3 h-3" />
					</button>

					{moveToWindow.show && (
						<ContextMenuFlyout
							anchorRef={moveToWindow.anchorRef}
							flyoutRef={moveToWindow.flyoutRef}
							theme={theme}
							onKeepOpen={moveToWindow.open}
							// Same rename guard as the row: closing mid-edit would unmount
							// the input before it could commit.
							onScheduleClose={() => {
								if (!renamingWindowId) moveToWindow.scheduleClose();
							}}
						>
							<button
								type="button"
								onClick={() => {
									onMoveToNewWindow?.();
									onDismiss();
								}}
								className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
								style={{ color: theme.colors.textMain }}
							>
								<Plus className="w-3.5 h-3.5" style={iconStyle} />
								New Window
							</button>

							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

							{windowTargets?.map((target) =>
								renamingWindowId === target.windowId ? (
									// Inline rename: an input replaces the row. Enter/blur commit,
									// Escape cancels. stopPropagation on keys so the parent menu's
									// Escape-to-close and the flyout's key nav don't fire.
									<div key={target.windowId} className="flex items-center gap-1 px-2 py-1">
										<AppWindow
											className="w-3.5 h-3.5 shrink-0"
											style={{ color: theme.colors.textDim }}
										/>
										<input
											type="text"
											autoFocus
											value={renameValue}
											placeholder={target.label}
											onChange={(e) => setRenameValue(e.target.value)}
											onKeyDown={(e) => {
												e.stopPropagation();
												if (e.key === 'Enter' && !isImeComposing(e)) {
													e.preventDefault();
													commitRenameWindow();
												} else if (e.key === 'Escape' && !isImeComposing(e)) {
													e.preventDefault();
													cancelRenameWindow();
												}
											}}
											onBlur={commitRenameWindow}
											className="flex-1 min-w-0 bg-transparent border rounded px-1.5 py-0.5 text-xs outline-none"
											style={{
												color: theme.colors.textMain,
												borderColor: theme.colors.accent,
											}}
										/>
										<button
											type="button"
											onMouseDown={(e) => {
												// mouseDown (before the input's blur) so the click lands.
												e.preventDefault();
												commitRenameWindow();
											}}
											className="shrink-0 p-0.5 rounded hover:bg-white/10"
											title="Save window name"
											style={{ color: theme.colors.textMain }}
										>
											<Check className="w-3.5 h-3.5" />
										</button>
									</div>
								) : (
									<div
										key={target.windowId}
										className={`w-full flex items-center hover:bg-white/5 transition-colors ${target.isCurrentOwner ? 'opacity-50' : ''}`}
									>
										<button
											type="button"
											onClick={() => {
												if (target.isCurrentOwner) return;
												onMoveToWindow?.(target.windowId);
												onDismiss();
											}}
											className="flex-1 min-w-0 text-left pl-3 pr-1 py-1.5 text-xs flex items-center gap-2"
											style={{ color: theme.colors.textMain }}
											disabled={target.isCurrentOwner}
										>
											<AppWindow className="w-3.5 h-3.5 shrink-0" style={iconStyle} />
											<span className="truncate">{target.label}</span>
											{target.isCurrentOwner && (
												<span className="text-2xs opacity-50 shrink-0">(current)</span>
											)}
										</button>
										{/* Rename affordance - secondary windows only; the primary keeps
										    the stable "Main Window" label. */}
										{onRenameWindow && !target.isMain && (
											<button
												type="button"
												onClick={(e) => {
													e.stopPropagation();
													beginRenameWindow(target.windowId, target.customName);
												}}
												className="shrink-0 p-1 mr-1.5 rounded hover:bg-white/10 opacity-60 hover:opacity-100"
												title="Rename window"
												style={{ color: theme.colors.textDim }}
											>
												<Pencil className="w-3 h-3" />
											</button>
										)}
									</div>
								)
							)}
						</ContextMenuFlyout>
					)}
				</div>
			)}

			{(gitActions.isGitRepo || showWorktreeParentSection) && (
				<>
					<ContextMenuSubmenu
						label="Repository"
						icon={<GitBranch className="w-3.5 h-3.5" style={iconStyle} />}
						submenu={repository}
						theme={theme}
						onOpen={() => {
							agentTools.close();
							moveToGroup.close();
							moveToWindow.close();
							repository.open();
						}}
						badge={
							<>
								{gitActions.changes.fileCount > 0 && (
									<span
										data-testid="session-context-repository-changes"
										title={formatGitChangeSummary(gitActions.changes)}
									>
										<GitChangeCounts
											theme={theme}
											totals={gitActions.changes}
											filesOnly
											className="flex items-center gap-1 text-2xs"
										/>
									</span>
								)}
								{(gitActions.pushRunning || gitActions.pullRunning || gitActions.prRunning) && (
									<GitRunningBadge
										theme={theme}
										label={[
											gitActions.pushRunning && 'Pushing',
											gitActions.pullRunning && 'Pulling',
											gitActions.prRunning && 'Creating PR',
										]
											.filter(Boolean)
											.join(', ')}
										className="flex items-center gap-1 text-2xs"
										testId="session-context-repository-running"
										title="Git operations are running in the background - open Repository for details"
									/>
								)}
							</>
						}
					>
						{gitActions.isGitRepo && (
							<>
								<button
									type="button"
									onClick={() => {
										gitActions.viewLog();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
									style={{ color: theme.colors.textMain }}
									data-testid="session-context-git-log"
								>
									<History className="w-3.5 h-3.5" style={iconStyle} />
									View Git Log
								</button>
								<button
									type="button"
									onClick={() => {
										// Fire-and-forget: the diff is fetched asynchronously and
										// opens its own viewer, so the menu closes right away.
										void gitActions.viewDiff();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between gap-4"
									style={{ color: theme.colors.textMain }}
									data-testid="session-context-git-diff"
									title={formatGitChangeSummary(gitActions.changes)}
								>
									<span className="flex items-center gap-2">
										<FileDiff className="w-3.5 h-3.5" style={iconStyle} />
										View Git Diff
									</span>
									{/* Same badge language as the ahead/behind counts below: the row
						    itself says whether there is anything to open. */}
									<GitChangeCounts
										theme={theme}
										totals={gitActions.changes}
										className="flex items-center gap-1.5 text-2xs"
									/>
								</button>
								<button
									type="button"
									onClick={() => {
										gitActions.pull();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between gap-4"
									style={{ color: theme.colors.textMain }}
									data-testid="session-context-git-pull"
								>
									<span className="flex items-center gap-2">
										<ArrowDownToLine className="w-3.5 h-3.5" style={iconStyle} />
										Git Pull
									</span>
									{/* A backgrounded pull outranks the behind count, which is stale
						    until it finishes anyway. */}
									{gitActions.pullRunning ? (
										<GitRunningBadge
											theme={theme}
											className="flex items-center gap-1 text-2xs"
											testId="session-context-git-pull-running"
										/>
									) : (
										gitActions.behind > 0 && (
											<span
												className="flex items-center gap-0.5 text-2xs"
												style={{ color: theme.colors.error }}
											>
												<ArrowDown className="w-3 h-3" />
												{gitActions.behind}
											</span>
										)
									)}
								</button>
								<button
									type="button"
									onClick={() => {
										gitActions.push();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between gap-4"
									style={{ color: theme.colors.textMain }}
									data-testid="session-context-git-push"
								>
									<span className="flex items-center gap-2">
										<ArrowUpFromLine className="w-3.5 h-3.5" style={iconStyle} />
										Git Push
									</span>
									{gitActions.pushRunning ? (
										<GitRunningBadge
											theme={theme}
											className="flex items-center gap-1 text-2xs"
											testId="session-context-git-push-running"
										/>
									) : (
										gitActions.ahead > 0 && (
											<span
												className="flex items-center gap-0.5 text-2xs"
												style={{ color: theme.colors.success }}
											>
												<ArrowUp className="w-3 h-3" />
												{gitActions.ahead}
											</span>
										)
									)}
								</button>
								<button
									type="button"
									onClick={() => {
										gitActions.switchBranch();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
									style={{ color: theme.colors.textMain }}
									data-testid="session-context-change-branch"
								>
									<GitBranch className="w-3.5 h-3.5" style={iconStyle} />
									Change Branch
								</button>
								{createPR && (
									<button
										type="button"
										onClick={() => {
											createPR();
											onDismiss();
										}}
										className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center justify-between gap-2"
										style={{ color: theme.colors.textMain }}
										data-testid="session-context-create-pr"
									>
										<span className="flex items-center gap-2">
											<GitPullRequest className="w-3.5 h-3.5" style={iconStyle} />
											Create Pull Request
										</span>
										{gitActions.prRunning && (
											<GitRunningBadge
												theme={theme}
												label="Creating"
												className="flex items-center gap-1 text-2xs"
												testId="session-context-create-pr-running"
												title={PR_RUNNING_TITLE}
											/>
										)}
									</button>
								)}
							</>
						)}

						{showWorktreeParentSection && (
							<>
								{gitActions.isGitRepo && (
									<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
								)}
								{onQuickCreateWorktree && session.worktreeConfig && (
									<button
										type="button"
										onClick={() => {
											onQuickCreateWorktree();
											onDismiss();
										}}
										className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
										style={{ color: theme.colors.textMain }}
									>
										<GitBranch className="w-3.5 h-3.5" style={iconStyle} />
										Create Worktree
									</button>
								)}
								{onConfigureWorktrees && (
									<button
										type="button"
										onClick={() => {
											onConfigureWorktrees();
											onDismiss();
										}}
										className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
										style={{ color: theme.colors.textMain }}
									>
										<Settings className="w-3.5 h-3.5" style={iconStyle} />
										Configure Worktrees
									</button>
								)}
							</>
						)}
					</ContextMenuSubmenu>
				</>
			)}
			<ContextMenuSubmenu
				label="Agent Tools"
				icon={<Wrench className="w-3.5 h-3.5" style={iconStyle} />}
				submenu={agentTools}
				theme={theme}
				onOpen={() => {
					repository.close();
					moveToGroup.close();
					moveToWindow.close();
					agentTools.open();
				}}
			>
				{onConfigureCue && (
					<>
						<button
							type="button"
							onClick={() => {
								onConfigureCue();
								onDismiss();
							}}
							className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
							style={{ color: theme.colors.textMain }}
						>
							<Zap className="w-3.5 h-3.5" style={iconStyle} />
							Configure Maestro Cue
						</button>
					</>
				)}

				{delegationGraph.edges.length > 0 && (
					<button
						type="button"
						onClick={() => {
							useModalStore.getState().openModal('delegationGraph', {
								scope: { kind: 'agent', sessionId: session.id },
							});
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
					>
						<Waypoints className="w-3.5 h-3.5" style={iconStyle} />
						View Delegation Graph
					</button>
				)}
				{(onConfigureCue || delegationGraph.edges.length > 0) && (
					<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
				)}
				{duplicateAgentBlocker(session) === null && (
					<button
						type="button"
						onClick={() => {
							onDuplicate();
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
					>
						<Copy className="w-3.5 h-3.5" style={iconStyle} />
						Duplicate...
					</button>
				)}

				{onExport && (
					<button
						type="button"
						onClick={() => {
							onExport();
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
					>
						<PackageOpen className="w-3.5 h-3.5" style={iconStyle} />
						Export Agent...
					</button>
				)}

				{canMoveToHost(federationStatus) && !session.liftedTo && (
					<button
						type="button"
						onClick={() => {
							requestMoveToHost(session.id);
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
						title={
							federationStatus.hostReady
								? `Run this agent on the Maestro host on ${federationStatus.peer.name}, so it keeps working while this machine sleeps`
								: `Set up a Maestro host on ${federationStatus.peer.name}, then run this agent there so it keeps working while this machine sleeps`
						}
						data-testid="session-menu-move-to-host"
					>
						<ServerCog className="w-3.5 h-3.5" style={iconStyle} />
						Move to Host ({federationStatus.peer.name})...
					</button>
				)}

				{hosted && (
					<button
						type="button"
						onClick={() => {
							requestMoveBackFromHost(session.id, session.name, hosted.peerName);
							onDismiss();
						}}
						className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
						style={{ color: theme.colors.textMain }}
						title={`Make it an SSH agent again: its conversations on ${hosted.peerName} come back here, and automatic moves leave it alone`}
						data-testid="session-menu-move-back-from-host"
					>
						<Undo2 className="w-3.5 h-3.5" style={iconStyle} />
						Move Back from Host ({hosted.peerName})...
					</button>
				)}

				<button
					type="button"
					onClick={async () => {
						if (await safeClipboardWrite(session.id)) {
							flashCopiedToClipboard(session.id, 'Agent GUID Copied');
						}
						onDismiss();
					}}
					className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
					style={{ color: theme.colors.textMain }}
				>
					<Fingerprint className="w-3.5 h-3.5" style={iconStyle} />
					Copy Agent GUID
				</button>
				<PluginUiItemsSlot surface="contextMenuItem" presentation="menu" onActivate={onDismiss} />
			</ContextMenuSubmenu>

			{showWorktreeChildSection && (
				<>
					<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
					{onDeleteWorktree && (
						<button
							type="button"
							onClick={() => {
								onDeleteWorktree();
								onDismiss();
							}}
							className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
							style={{ color: theme.colors.error }}
						>
							<Trash2 className="w-3.5 h-3.5" />
							Remove Worktree
						</button>
					)}
				</>
			)}

			{!session.parentSessionId && !session.isPianola && (
				<>
					<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
					{isConversationSession(session) ? (
						<>
							{onPromoteToAgent && (
								<button
									type="button"
									onClick={() => {
										onPromoteToAgent();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
									style={{ color: theme.colors.textMain }}
								>
									<ArrowUpRight className="w-3.5 h-3.5" style={iconStyle} />
									Promote to Agent
								</button>
							)}
							{isArchivedConversation(session) ? (
								<>
									{onRestore && (
										<button
											type="button"
											onClick={() => {
												onRestore();
												onDismiss();
											}}
											className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2"
											style={{ color: theme.colors.textMain }}
										>
											<ArchiveRestore className="w-3.5 h-3.5" style={iconStyle} />
											Restore Thread
										</button>
									)}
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
										Delete Thread Permanently
									</button>
								</>
							) : (
								<button
									type="button"
									disabled={hasWorktreeChildren}
									title={
										hasWorktreeChildren
											? 'Remove worktree children before archiving this thread'
											: undefined
									}
									onClick={() => {
										if (hasWorktreeChildren) return;
										if (onArchive) onArchive();
										else onDelete();
										onDismiss();
									}}
									className="w-full text-left px-3 py-1.5 text-xs hover:bg-white/5 transition-colors flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
									style={{ color: theme.colors.textMain }}
								>
									<Archive className="w-3.5 h-3.5" style={iconStyle} />
									Archive Thread
								</button>
							)}
						</>
					) : (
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
							Remove Agent
						</button>
					)}
				</>
			)}
		</ContextMenu>
	);
}
