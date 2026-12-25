import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
} from 'react';
import {
	AppWindow,
	Archive,
	ArchiveRestore,
	ArrowDownToLine,
	ArrowUpFromLine,
	ArrowUpRight,
	ChevronDown,
	ChevronRight,
	Copy,
	FileDiff,
	Fingerprint,
	Folder,
	FolderInput,
	FolderPlus,
	Gauge,
	GitBranch,
	GitPullRequest,
	History,
	Layers,
	MoreHorizontal,
	PackageOpen,
	Pencil,
	Pin,
	PinOff,
	ServerCog,
	Settings,
	Trash2,
	Undo2,
	Zap,
	type LucideIcon,
} from 'lucide-react';
import { ContextMenu, ContextMenuDivider, ContextMenuFlyout } from '../ui/ContextMenu';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';
import { GitChangeCounts } from '../ui/GitChangeCounts';
import { GitRunningBadge, PR_RUNNING_TITLE } from '../ui/GitRunningBadge';
import { ShortcutKeys } from '../ui/ShortcutHint';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { useGitAgentActions } from '../../hooks/git/useGitAgentActions';
import { useAgentFederationStatus, useMoveBackTarget } from '../../hooks/federation/useAgentLift';
import { useContextWindow } from '../../hooks/mainPanel/useContextWindow';
import { useContextTimelineStore } from '../../stores/contextTimelineStore';
import { useUIStore } from '../../stores/uiStore';
import { useStudioSessionTools } from '../../hooks/session/useStudioSessionTools';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { requestMoveBackFromHost, requestMoveToHost } from '../../services/agentLift';
import { canMoveToHost } from '../../utils/peerMirrorView';
import { compareNamesIgnoringEmojis } from '../../../shared/emojiUtils';
import { formatGitChangeSummary } from '../../../shared/gitUtils';
import { duplicateAgentBlocker } from '../../../shared/newAgentRecord';
import { safeClipboardWrite } from '../../utils/clipboard';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { nextMenuRow } from '../../utils/menuFocus';
import { sessionNoun } from '../../utils/sessionNoun';
import { isArchivedConversation, isConversationSession } from '../../utils/studioThreads';
import { WindowTargetRows } from './WindowTargetRows';
import type { SessionContextMenuProps } from './SessionContextMenu';

interface MenuAction {
	id: string;
	label: string;
	icon: LucideIcon;
	onSelect?: () => void;
	trailing?: ReactNode;
	title?: string;
	danger?: boolean;
	disabled?: boolean;
}

interface MenuEntry extends MenuAction {
	/** Rows of a second level. */
	items?: MenuAction[];
	/** Second-level content that is not a plain list. */
	content?: ReactNode;
}

export interface StudioSessionMenuProps extends SessionContextMenuProps {
	/** Focus the first item and take the arrow keys (opened from the keyboard). */
	focusOnOpen?: boolean;
	/** The header button that opened the menu; absent when a row did. */
	anchor?: HTMLElement;
	/** Runs before a tool that works on whichever session is active. */
	onActivate: () => void;
}

const MENU_ROW = 'button:not(:disabled), input';
/** Lets the pointer cross a neighbouring row on its way into the second level. */
const HOVER_SWITCH_MS = 140;

/**
 * Studio's one menu for a thread or an agent. A row's right-click, long-press,
 * menu key and "..." button open it, and so does the header's "...", so every
 * route lists the same actions in the same order: what it is called, its code
 * and where it lives, then the way out. Everything rarer is one level down.
 */
export function StudioSessionMenu({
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
	focusOnOpen,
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
	anchor,
	onActivate,
}: StudioSessionMenuProps) {
	const phone = usePhoneLayout();
	const noun = sessionNoun(session);
	const git = useGitAgentActions(session);
	const federation = useAgentFederationStatus(session);
	const hosted = useMoveBackTarget(session);
	const { viewers, workbench } = useStudioSessionTools(session);
	const context = useContextWindow(
		session,
		session.aiTabs.find((tab) => tab.id === session.activeTabId) ?? null
	);
	const [openId, setOpenId] = useState<string | null>(null);
	const [renamingWindowId, setRenamingWindowId] = useState<string | null>(null);
	const flyoutRef = useRef<HTMLDivElement>(null);
	const rowRefs = useRef(new Map<string, RefObject<HTMLDivElement>>());
	const rowRef = (id: string): RefObject<HTMLDivElement> => {
		let ref = rowRefs.current.get(id);
		if (!ref) {
			ref = { current: null };
			rowRefs.current.set(id, ref);
		}
		return ref;
	};
	// A long-press opens the sheet under the finger, and lifting it can click
	// whichever row is there. Only a press that began in the sheet counts.
	const pressedInside = useRef(false);
	const hoverTimer = useRef<ReturnType<typeof setTimeout>>();
	useEffect(() => () => clearTimeout(hoverTimer.current), []);
	// Hovering another row swaps the second level, except while a window is being
	// renamed in it: closing would drop what the user is typing.
	const hoverRow = (id: string | null) => {
		clearTimeout(hoverTimer.current);
		if (phone || renamingWindowId) return;
		hoverTimer.current = setTimeout(() => setOpenId(id), HOVER_SWITCH_MS);
	};
	const anchorRef = useMemo(() => ({ current: anchor ?? null }), [anchor]);

	const isChild = !!session.parentSessionId;
	const isThread = isConversationSession(session);
	const archived = isArchivedConversation(session);
	// The pinned manager and worktree children have no place of their own to change.
	const movable = !isChild && !session.isPianola;
	const createPR = onCreatePR ?? (git.canCreatePR ? git.createPR : undefined);

	const behindAhead = (count: number) =>
		count > 0 ? <span className="tabular-nums">{count}</span> : null;

	const gitItems: MenuAction[] = [];
	if (git.isGitRepo) {
		gitItems.push(
			{ id: 'git-log', label: 'View Git Log', icon: History, onSelect: git.viewLog },
			{
				id: 'git-pull',
				label: 'Git Pull',
				icon: ArrowDownToLine,
				onSelect: git.pull,
				trailing: git.pullRunning ? <GitRunningBadge theme={theme} /> : behindAhead(git.behind),
				title: git.behind > 0 ? `${git.behind} to pull` : undefined,
			},
			{
				id: 'git-push',
				label: 'Git Push',
				icon: ArrowUpFromLine,
				onSelect: git.push,
				trailing: git.pushRunning ? <GitRunningBadge theme={theme} /> : behindAhead(git.ahead),
				title: git.ahead > 0 ? `${git.ahead} to push` : undefined,
			},
			{ id: 'git-branch', label: 'Change Branch', icon: GitBranch, onSelect: git.switchBranch }
		);
		if (createPR) {
			gitItems.push({
				id: 'git-pr',
				label: 'Create Pull Request',
				icon: GitPullRequest,
				onSelect: createPR,
				trailing: git.prRunning ? (
					<GitRunningBadge theme={theme} label="Creating" title={PR_RUNNING_TITLE} />
				) : undefined,
			});
		}
	}
	if (!isChild && (hasWorktreeChildren || session.isGitRepo)) {
		if (onQuickCreateWorktree && session.worktreeConfig) {
			gitItems.push({
				id: 'worktree-create',
				label: 'Create Worktree',
				icon: GitBranch,
				onSelect: onQuickCreateWorktree,
			});
		}
		if (onConfigureWorktrees) {
			gitItems.push({
				id: 'worktree-configure',
				label: 'Configure Worktrees',
				icon: Settings,
				onSelect: onConfigureWorktrees,
			});
		}
	}

	const groupItems: MenuAction[] = [
		{
			id: 'group-none',
			label: 'No Group',
			icon: Folder,
			disabled: !session.groupId,
			trailing: session.groupId ? undefined : 'Current',
			onSelect: () => onMoveToGroup(''),
		},
		...[...groups]
			.sort((a, b) => compareNamesIgnoringEmojis(a.name, b.name))
			.map((group) => ({
				id: group.id,
				label: group.emoji ? `${group.emoji} ${group.name}` : group.name,
				icon: Folder,
				disabled: session.groupId === group.id,
				trailing: session.groupId === group.id ? 'Current' : undefined,
				onSelect: () => onMoveToGroup(group.id),
			})),
	];
	if (onCreateGroup) {
		groupItems.push({
			id: 'group-new',
			label: 'Create New Group',
			icon: FolderPlus,
			onSelect: onCreateGroup,
		});
	}

	const asTool = (tool: (typeof viewers)[number]): MenuAction => ({
		...tool,
		trailing: tool.hint && !phone ? <ShortcutKeys theme={theme} keys={tool.hint} /> : undefined,
		onSelect: () => {
			onActivate();
			tool.onSelect();
		},
	});

	const moreItems: MenuAction[] = [];
	if (movable && isThread && onPromoteToAgent) {
		moreItems.push({
			id: 'promote',
			label: 'Promote to Agent',
			icon: ArrowUpRight,
			title: 'An agent keeps many chats under one setup',
			onSelect: onPromoteToAgent,
		});
	}
	moreItems.push(...viewers.map(asTool));
	if (duplicateAgentBlocker(session) === null) {
		moreItems.push({ id: 'duplicate', label: 'Duplicate...', icon: Copy, onSelect: onDuplicate });
	}
	if (onExport) {
		moreItems.push({
			id: 'export',
			label: `Export ${noun}...`,
			icon: PackageOpen,
			onSelect: onExport,
		});
	}
	if (canMoveToHost(federation) && !session.liftedTo) {
		moreItems.push({
			id: 'host-move',
			label: `Move to Host (${federation.peer.name})...`,
			icon: ServerCog,
			title: 'It keeps working there while this machine sleeps',
			onSelect: () => requestMoveToHost(session.id),
		});
	}
	if (hosted) {
		moreItems.push({
			id: 'host-back',
			label: `Move Back from Host (${hosted.peerName})...`,
			icon: Undo2,
			onSelect: () => requestMoveBackFromHost(session.id, session.name, hosted.peerName),
		});
	}
	if (onConfigureCue) {
		moreItems.push({
			id: 'cue',
			label: 'Configure Maestro Cue',
			icon: Zap,
			onSelect: onConfigureCue,
		});
	}
	moreItems.push({
		id: 'copy-id',
		label: `Copy ${noun} ID`,
		icon: Fingerprint,
		onSelect: () => {
			void safeClipboardWrite(session.id).then((copied) => {
				if (copied) flashCopiedToClipboard(session.id, `${noun} ID Copied`);
			});
		},
	});

	const identity: MenuEntry[] = [];
	if (!session.isPianola) {
		identity.push({
			id: 'rename',
			label: `Rename ${noun}`,
			icon: Pencil,
			onSelect: onRename,
		});
	}
	if (movable) {
		identity.push({
			id: 'pin',
			label: session.bookmarked ? `Unpin ${noun}` : `Pin ${noun}`,
			icon: session.bookmarked ? PinOff : Pin,
			onSelect: onToggleBookmark,
		});
	}
	identity.push({
		id: 'edit',
		label: `Edit ${noun}...`,
		icon: Settings,
		onSelect: onEdit,
	});

	const work: MenuEntry[] = [];
	if (git.isGitRepo) {
		work.push({
			id: 'git-diff',
			label: 'View Git Diff',
			icon: FileDiff,
			onSelect: () => void git.viewDiff(),
			title: formatGitChangeSummary(git.changes),
			trailing: (
				<GitChangeCounts
					theme={theme}
					totals={git.changes}
					className="flex items-center gap-1.5 text-2xs"
				/>
			),
		});
	}
	if (context.activeTabContextWindow > 0) {
		work.push({
			id: 'context',
			label: 'Context',
			icon: Gauge,
			trailing: `${Math.round(context.activeTabContextUsage)}% used`,
			title: 'How full the conversation is, turn by turn',
			onSelect: () => {
				onActivate();
				if (phone) {
					useUIStore.getState().setContextSheetOpen(true);
					return;
				}
				const box = anchor?.getBoundingClientRect();
				useContextTimelineStore.getState().togglePanel(
					session.id,
					box
						? {
								left: box.left,
								top: box.top,
								right: box.right,
								bottom: box.bottom,
								width: box.width,
								height: box.height,
							}
						: null
				);
			},
		});
	}
	if (gitItems.length > 0) {
		work.push({ id: 'git', label: 'Git', icon: GitBranch, items: gitItems });
	}
	if (movable && showGroupActions) {
		work.push({
			id: 'move-group',
			label: 'Move to Group',
			icon: FolderInput,
			items: groupItems,
		});
	}
	if (onMoveToNewWindow && windowTargets && windowTargets.length > 0) {
		work.push({
			id: 'move-window',
			label: 'Move to Window',
			icon: AppWindow,
			content: (
				<WindowTargetRows
					theme={theme}
					windowTargets={windowTargets}
					onMoveToNewWindow={onMoveToNewWindow}
					onMoveToWindow={onMoveToWindow}
					onRenameWindow={onRenameWindow}
					renamingWindowId={renamingWindowId}
					onRenamingChange={setRenamingWindowId}
					onDismiss={onDismiss}
				/>
			),
		});
	}
	if (workbench.length > 0) {
		work.push({
			id: 'workbench',
			label: 'Workbench',
			icon: Layers,
			items: workbench.map(asTool),
		});
	}
	work.push({ id: 'more', label: 'More', icon: MoreHorizontal, items: moreItems });

	const leave: MenuEntry[] = [];
	if (isChild) {
		if (session.worktreeBranch && onDeleteWorktree) {
			leave.push({
				id: 'worktree-remove',
				label: 'Remove Worktree',
				icon: Trash2,
				danger: true,
				onSelect: onDeleteWorktree,
			});
		}
	} else if (isThread && archived) {
		if (onRestore) {
			leave.push({
				id: 'restore',
				label: 'Restore Thread',
				icon: ArchiveRestore,
				onSelect: onRestore,
			});
		}
		leave.push({
			id: 'delete',
			label: 'Delete Thread Permanently',
			icon: Trash2,
			danger: true,
			onSelect: onDelete,
		});
	} else if (isThread) {
		leave.push({
			id: 'archive',
			label: 'Archive Thread',
			icon: Archive,
			disabled: hasWorktreeChildren,
			title: hasWorktreeChildren ? "Remove this thread's worktrees before archiving it" : undefined,
			onSelect: onArchive ?? onDelete,
		});
	} else if (!session.isPianola) {
		leave.push({
			id: 'remove',
			label: 'Remove Agent',
			icon: Trash2,
			danger: true,
			onSelect: onDelete,
		});
	}

	const run = (action: MenuAction) => () => {
		action.onSelect?.();
		onDismiss();
	};

	const renderRow = (action: MenuAction, nested = false) => {
		const Icon = action.icon;
		return (
			<button
				key={action.id}
				type="button"
				role="menuitem"
				data-menu-action={action.id}
				data-nested={nested || undefined}
				disabled={action.disabled}
				title={action.title}
				onClick={run(action)}
				style={{ color: action.danger ? theme.colors.error : theme.colors.textMain }}
			>
				<Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
				<span className="flex-1 min-w-0 truncate">{action.label}</span>
				{action.trailing && <span data-menu-trailing>{action.trailing}</span>}
			</button>
		);
	};

	const secondLevel = (entry: MenuEntry) => (
		<>
			{entry.items?.map((item) => renderRow(item, true))}
			{entry.content}
			{entry.id === 'more' && (
				<PluginUiItemsSlot surface="contextMenuItem" presentation="menu" onActivate={onDismiss} />
			)}
		</>
	);

	const focusFlyout = () => {
		requestAnimationFrame(() => flyoutRef.current?.querySelector<HTMLElement>(MENU_ROW)?.focus());
	};
	const closeFlyout = () => {
		setOpenId(null);
		if (openId) rowRef(openId).current?.querySelector('button')?.focus();
	};

	const handleFlyoutKeyDown = (e: KeyboardEvent) => {
		// The menu behind the flyout and the Left Bar behind that have their own
		// arrow and Escape handling.
		e.stopPropagation();
		if (e.key === 'Tab') {
			e.preventDefault();
			onDismiss();
			return;
		}
		if (e.target instanceof HTMLInputElement) return;
		if (e.key === 'ArrowLeft' || e.key === 'Escape') {
			e.preventDefault();
			closeFlyout();
			return;
		}
		const rows = Array.from(flyoutRef.current?.querySelectorAll<HTMLElement>(MENU_ROW) ?? []);
		const next = nextMenuRow(e.key, rows.indexOf(e.target as HTMLElement), rows.length);
		if (next < 0) return;
		e.preventDefault();
		rows[next].focus();
	};

	const renderEntry = (entry: MenuEntry) => {
		if (!entry.items && !entry.content) {
			return (
				<div key={entry.id} onMouseEnter={() => hoverRow(null)}>
					{renderRow(entry)}
				</div>
			);
		}
		const Icon = entry.icon;
		const open = openId === entry.id;
		return (
			<div key={entry.id} ref={rowRef(entry.id)} onMouseEnter={() => hoverRow(entry.id)}>
				<button
					type="button"
					role="menuitem"
					data-menu-action={entry.id}
					aria-haspopup="menu"
					aria-expanded={open}
					onClick={(e) => {
						if (phone) {
							setOpenId(open ? null : entry.id);
							return;
						}
						setOpenId(entry.id);
						// Enter and Space arrive as a click with no pointer behind it.
						if (e.detail === 0) focusFlyout();
					}}
					onKeyDown={(e) => {
						if (e.key !== 'ArrowRight') return;
						e.preventDefault();
						e.stopPropagation();
						setOpenId(entry.id);
						focusFlyout();
					}}
					style={{ color: theme.colors.textMain }}
				>
					<Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span className="flex-1 min-w-0 truncate">{entry.label}</span>
					{phone ? (
						<ChevronDown
							className={`w-4 h-4 shrink-0 ${open ? 'rotate-180' : ''}`}
							aria-hidden="true"
						/>
					) : (
						<ChevronRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					)}
				</button>
				{open && phone && <div data-menu-second-level>{secondLevel(entry)}</div>}
				{open && !phone && (
					<ContextMenuFlyout
						anchorRef={rowRef(entry.id)}
						flyoutRef={flyoutRef}
						theme={theme}
						minWidth="13rem"
						onKeepOpen={() => clearTimeout(hoverTimer.current)}
						onScheduleClose={() => {}}
					>
						<div
							role="menu"
							aria-label={entry.label}
							data-studio-session-menu
							onKeyDown={handleFlyoutKeyDown}
						>
							{secondLevel(entry)}
						</div>
					</ContextMenuFlyout>
				)}
			</div>
		);
	};

	const body = [identity, work, leave]
		.filter((group) => group.length > 0)
		.map((group, index) => (
			<div key={group[0].id} role="group">
				{index > 0 && <ContextMenuDivider theme={theme} />}
				{group.map(renderEntry)}
			</div>
		));

	if (phone) {
		return (
			<PhoneBottomSheet
				open
				onClose={onDismiss}
				theme={theme}
				ariaLabel={`${noun} actions`}
				title={session.name}
				scrimArmMs={anchor ? 0 : undefined}
				testId="studio-session-sheet"
			>
				<div
					role="menu"
					aria-label={`${noun} actions`}
					data-studio-session-menu
					onPointerDownCapture={() => (pressedInside.current = true)}
					onClickCapture={(e) => {
						if (!pressedInside.current && e.detail > 0) e.stopPropagation();
					}}
				>
					{body}
				</div>
			</PhoneBottomSheet>
		);
	}

	const surface = {
		theme,
		onDismiss,
		excludeRefs: [flyoutRef, anchorRef],
		zIndex: 50,
		minWidth: '14rem',
		testId: 'session-context-menu',
		focusOnOpen,
	};
	const list = (
		<div role="menu" aria-label={`${noun} actions`} data-studio-session-menu>
			{/* Names the row this menu acts on. The header's own title already does. */}
			{!anchor && (
				<div data-studio-menu-title title={session.name}>
					{session.name}
				</div>
			)}
			{body}
		</div>
	);
	return anchor ? (
		<ContextMenu
			{...surface}
			anchorRef={anchorRef}
			anchorOptions={{ placement: 'below', align: 'end' }}
		>
			{list}
		</ContextMenu>
	) : (
		<ContextMenu {...surface} x={x} y={y}>
			{list}
		</ContextMenu>
	);
}
