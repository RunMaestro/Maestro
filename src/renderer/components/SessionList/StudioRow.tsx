import { lazy, memo, Suspense } from 'react';
import {
	Archive,
	ArchiveRestore,
	ChevronDown,
	ChevronRight,
	Crown,
	GitBranch,
	MoreHorizontal,
	Trash2,
} from 'lucide-react';
import type { Group, Session, Theme } from '../../types';
import { revealActiveProps } from '../../hooks/ui/useRevealActiveItem';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { isImeComposing } from '../../utils/ime';
import {
	isArchivedConversation,
	isConversationSession,
	projectFolderDisplayName,
} from '../../utils/studioThreads';
import {
	needsPerson,
	STUDIO_STATUS_WORDS,
	studioRowTone,
	type StudioStatus,
} from '../../utils/studioStatus';
import { LongPressable, longPressMouseEvent } from '../shared/LongPressable';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import type { SessionItemDisplayPrefs } from '../SessionItem';
import { AgentModePill } from './AgentModePill';
import { CueIndicator } from './CueIndicator';
import { StartupCommandIndicator } from './StartupCommandIndicator';
import { StudioStatusMark, StudioStatusWord } from './StudioStatus';
import { WindowBadge } from './WindowBadge';
import { WizardIndicator } from './WizardIndicator';

const PianolaNeedsBadge = lazy(() =>
	import('../PianolaDashboard/PianolaTabControls').then((m) => ({ default: m.PianolaNeedsBadge }))
);

export interface StudioRowProps {
	session: Session;
	theme: Theme;
	prefs: SessionItemDisplayPrefs;
	status: StudioStatus | null;
	/** Time since it was last used, passed in so a resting row still ages. */
	age: string;
	isActive: boolean;
	isKeyboardSelected?: boolean;
	/** `idx:<navIndex>`, how the keyboard cursor finds the row. */
	navDomKey?: string;
	/** What it wants or why it stopped: said in its name, and shown while it has the keyboard. */
	reason?: string;
	/** Where it came from, for a row drawn away from its project or group. */
	group?: Group;
	jumpNumber?: string | null;
	/** Worktrees made from this row, and whether they are drawn below it. */
	branchCount?: number;
	branchesOpen?: boolean;
	isBranch?: boolean;
	phone?: boolean;
	gitFileCount?: number;
	cueCount?: number;
	cueActive?: boolean;
	cueFailing?: number;
	wizardActive?: boolean;
	wizardGeneratingDocs?: boolean;
	/** Set when the agent is open in another window. */
	windowNumber?: number;
	isEditing?: boolean;
	isDragging?: boolean;
	/** Why the thread cannot be archived; the button says so instead of acting. */
	archiveBlocker?: string | null;
	onSelect: (sessionId: string) => void;
	onToggleBranches?: (sessionId: string) => void;
	onArchive?: (sessionId: string) => void;
	onRestore?: (sessionId: string) => void;
	onDelete?: (sessionId: string) => void;
	onContextMenu: (event: React.MouseEvent, sessionId: string) => void;
	onFinishRename?: (sessionId: string, name: string) => void;
	onStartRename?: () => void;
	onHoverChange?: (session: Session, inside: boolean) => void;
	draggable?: boolean;
	onDragStart?: (sessionId: string) => void;
	onDragOver?: (event: React.DragEvent) => void;
	onDrop?: () => void;
}

/** What the row is and where it lives: the facts the row itself leaves out. */
function rowTitle(session: Session, group?: Group, reason?: string): string {
	const kind = isConversationSession(session)
		? `thread in ${projectFolderDisplayName(session.projectRoot || session.cwd || '')}`
		: `${getAgentDisplayName(session.toolType)} agent${group ? ` in ${group.name}` : ''}`;
	return `${session.name}, ${kind}${reason ? `\n${reason}` : ''}`;
}

/** What is true of an agent but not news: drawn with the row's actions, on hover or focus. */
function RowFacts({
	session,
	theme,
	prefs,
	gitFileCount = 0,
	cueCount = 0,
	cueActive = false,
	cueFailing = 0,
	phone,
}: Pick<
	StudioRowProps,
	'session' | 'theme' | 'prefs' | 'gitFileCount' | 'cueCount' | 'cueActive' | 'cueFailing' | 'phone'
>) {
	const startupCommands =
		session.terminalTabs?.filter((tab) => tab.startupCommand?.trim()).length ?? 0;
	const chats = isConversationSession(session)
		? 0
		: session.aiTabs.filter((tab) => !tab.hidden).length;
	return (
		<>
			{chats > 1 && !phone && <span title="Open the agent to see its tabs">{chats} chats</span>}
			{prefs.primaryAgentId === session.id && (
				<span title="Primary Agent" role="img" aria-label="Primary Agent">
					<Crown size={13} />
				</span>
			)}
			{prefs.showLeftPanelGitIndicator && gitFileCount > 0 && (
				<span title={`${gitFileCount} uncommitted`}>
					<GitBranch size={13} aria-hidden="true" />
					{gitFileCount}
				</span>
			)}
			{prefs.maestroCueEnabled && prefs.showLeftPanelCueIndicator && (
				<CueIndicator
					subscriptionCount={cueCount}
					activeRun={cueActive}
					failingCount={cueFailing}
				/>
			)}
			<StartupCommandIndicator
				active={prefs.showLeftPanelStartupCommandIndicator && startupCommands > 0}
				count={startupCommands}
			/>
			<AgentModePill theme={theme} session={session} omitLocal />
		</>
	);
}

/**
 * The one row of Studio's Left Bar: thread, agent, worktree or archived thread.
 * At rest it is a title and an age. A mark hangs in the margin only while the
 * row has something to say, so the margin is where the eye looks for news.
 */
export const StudioRow = memo(function StudioRow({
	session,
	theme,
	prefs,
	status,
	age,
	isActive,
	isKeyboardSelected,
	navDomKey,
	reason,
	group,
	jumpNumber,
	branchCount = 0,
	branchesOpen,
	isBranch,
	phone,
	gitFileCount,
	cueCount,
	cueActive,
	cueFailing,
	wizardActive = false,
	wizardGeneratingDocs = false,
	windowNumber,
	isEditing,
	isDragging,
	archiveBlocker,
	onSelect,
	onToggleBranches,
	onArchive,
	onRestore,
	onDelete,
	onContextMenu,
	onFinishRename,
	onStartRename,
	onHoverChange,
	draggable,
	onDragStart,
	onDragOver,
	onDrop,
}: StudioRowProps) {
	const { id, name } = session;
	const archived = isArchivedConversation(session);
	const visualTone = !archived && !isBranch ? studioRowTone(session, status) : status;
	const showsVisibleWord =
		status === 'waiting' ||
		status === 'failed' ||
		status === 'working' ||
		status === 'retrying' ||
		status === 'done';
	return (
		<LongPressable
			data-studio-row={id}
			data-studio-thread={isConversationSession(session) && !archived ? id : undefined}
			data-studio-archived-thread={archived ? id : undefined}
			data-status={status ?? undefined}
			data-tone={visualTone ?? undefined}
			data-row-active={isActive || undefined}
			data-branch={isBranch || undefined}
			data-cursor={isKeyboardSelected || undefined}
			data-dragging={isDragging || undefined}
			data-nav-key={navDomKey}
			{...revealActiveProps(isActive)}
			draggable={draggable}
			onDragStart={onDragStart && (() => onDragStart(id))}
			onDragOver={onDragOver}
			onDrop={onDrop}
			onContextMenu={(event) => onContextMenu(event, id)}
			onLongPress={(rect) => onContextMenu(longPressMouseEvent(rect), id)}
			onMouseEnter={onHoverChange && (() => onHoverChange(session, true))}
			onMouseLeave={onHoverChange && (() => onHoverChange(session, false))}
		>
			{isEditing && onFinishRename ? (
				<input
					autoFocus
					aria-label="Name"
					defaultValue={name}
					onBlur={(event) => onFinishRename(id, event.target.value)}
					onKeyDown={(event) => {
						event.stopPropagation();
						// Blur is the one way out, so a name is never written twice.
						if (event.key === 'Enter' && !isImeComposing(event)) event.currentTarget.blur();
					}}
				/>
			) : (
				<button
					id={archived ? `sidebar-archived:${id}` : undefined}
					type="button"
					title={rowTitle(session, group, needsPerson(status) ? reason : undefined)}
					onClick={() => onSelect(id)}
					onDoubleClick={onStartRename}
					data-studio-row-open
				>
					<span data-studio-row-name>{name}</span>
					{visualTone && <StudioStatusMark status={visualTone} theme={theme} />}
					{isBranch && !status && <GitBranch size={12} data-studio-mark="branch" aria-hidden />}
					{status && (jumpNumber || !showsVisibleWord) && (
						<span className="sr-only">{STUDIO_STATUS_WORDS[status]}</span>
					)}
					{jumpNumber ? (
						<kbd data-studio-row-side>{jumpNumber}</kbd>
					) : needsPerson(status) ? (
						<span data-studio-row-side>
							<StudioStatusWord status={status} />
							{reason && <span data-studio-row-reason>{reason}</span>}
						</span>
					) : status === 'working' || status === 'retrying' || status === 'done' ? (
						<span data-studio-row-side>
							<StudioStatusWord status={status} />
						</span>
					) : (
						<span data-studio-row-side>{age}</span>
					)}
				</button>
			)}
			{session.isPianola && (
				<Suspense fallback={null}>
					<PianolaNeedsBadge theme={theme} />
				</Suspense>
			)}
			<WizardIndicator active={wizardActive} generatingDocs={wizardGeneratingDocs} />
			<WindowBadge windowNumber={windowNumber} />
			{!isBranch && <PluginUiItemsSlot surface="sessionRowBadge" />}
			{branchCount > 0 && onToggleBranches && (!phone || isActive || !branchesOpen) && (
				<button
					type="button"
					data-studio-row-branches
					aria-expanded={branchesOpen}
					aria-label={`Worktrees for ${name} (${branchCount})`}
					title={branchesOpen ? 'Hide worktrees' : 'Show worktrees'}
					onClick={() => onToggleBranches(id)}
				>
					{!branchesOpen && branchCount}
					{branchesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
				</button>
			)}
			<span data-studio-row-actions>
				{!(phone && isConversationSession(session)) && (
					<RowFacts
						session={session}
						theme={theme}
						prefs={prefs}
						gitFileCount={gitFileCount}
						cueCount={cueCount}
						cueActive={cueActive}
						cueFailing={cueFailing}
						phone={phone}
					/>
				)}
				{onArchive && (
					<button
						type="button"
						data-studio-thread-archive
						disabled={!!archiveBlocker}
						title={archiveBlocker ?? 'Archive thread'}
						aria-label={`Archive thread ${name}`}
						onClick={() => onArchive(id)}
					>
						<Archive size={14} />
					</button>
				)}
				{onRestore && (
					<button
						type="button"
						data-studio-thread-restore
						title="Restore thread"
						aria-label={`Restore thread ${name}`}
						onClick={() => onRestore(id)}
					>
						<ArchiveRestore size={14} />
					</button>
				)}
				{onDelete && (
					<button
						type="button"
						data-studio-thread-delete-permanent
						title="Delete thread permanently"
						aria-label={`Delete archived thread ${name}`}
						onClick={() => onDelete(id)}
					>
						<Trash2 size={14} />
					</button>
				)}
			</span>
			{/* On phones, only the open row draws its menu. Holding any other row opens its own. */}
			{(!phone || isActive) && (
				<button
					type="button"
					data-studio-row-menu
					title="More actions"
					aria-label={`More actions for ${name}`}
					aria-haspopup="menu"
					onClick={(event) => onContextMenu(event, id)}
				>
					<MoreHorizontal size={15} />
				</button>
			)}
		</LongPressable>
	);
});
