import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	Archive,
	ArchiveRestore,
	ArrowUpRight,
	ChevronDown,
	ChevronRight,
	Folder,
	GitBranch,
	MessageSquare,
	Plus,
	Trash2,
	X,
} from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import type { Session, Theme } from '../../types';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { hasUnreadVisibleTab } from '../../utils/tabHelpers';
import { revealActiveProps } from '../../hooks/ui/useRevealActiveItem';
import { pickDirectory } from '../../services/pathPicker';
import {
	archiveConversation,
	archiveConversationBlocker,
	createQuickConversation,
	promoteConversationToAgent,
	unarchiveConversation,
} from '../../services/studioProviderSwitch';
import {
	getSessionActivityTimestamp,
	groupConversationsByProject,
	projectFolderDisplayName,
	studioActivityAge,
	type ProjectThreadGroup,
} from '../../utils/studioThreads';
import { sidebarNavKey, sidebarWorktreesExpanded } from '../../utils/sidebarRowOrder';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isPhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { requestPrefetchSession } from '../../services/webTranscriptCache';

interface StudioProjectThreadsSectionProps {
	theme: Theme;
	conversations: Session[];
	getWorktreeChildren: (parentId: string) => Session[];
	worktreeChildrenFor: (thread: Session) => Session[];
	renderWorktreeChildren: (thread: Session, children: Session[]) => React.ReactNode;
	onToggleWorktreeExpanded?: (sessionId: string) => void;
	archivedConversations?: Session[];
	activeSessionId: string;
	activeGroupChatId: string | null;
	showUnreadAgentsOnly?: boolean;
	onSelectSession: (sessionId: string) => void;
	onArchiveSession?: (sessionId: string) => void;
	onDeleteArchivedSession?: (sessionId: string) => void;
	onContextMenu?: (e: React.MouseEvent, session: Session) => void;
	navIndexMap?: Map<string, number>;
	sortedSessionIndexById?: Map<string, number>;
	selectedSidebarIndex?: number;
	activeFocus?: string;
	sidebarExtraSelection?: { kind: string } | null;
	getSessionJumpNumber?: (sessionId: string) => string | null;
	showArchived: boolean;
	onShowArchivedChange: (show: boolean) => void;
}

function focusComposerTextarea() {
	const textarea = document.querySelector<HTMLTextAreaElement>('[data-tour="input-area"] textarea');
	textarea?.focus();
}

type ThreadStatus = 'working' | 'failed' | 'waiting' | 'unread';

/** What a row's one mark says. The order of the checks is the priority. */
function threadStatus(thread: Session, isActive: boolean): ThreadStatus | null {
	if (thread.state === 'waiting_input') return 'waiting';
	if (thread.state === 'busy' || thread.aiTabs.some((tab) => tab.state === 'busy')) {
		return 'working';
	}
	if (thread.state === 'error' || thread.agentError) return 'failed';
	if (!isActive && hasUnreadVisibleTab(thread.aiTabs)) return 'unread';
	return null;
}

/** A collapsed project shows the state that most needs the user. */
const PROJECT_STATUS_ORDER = ['failed', 'waiting', 'working', 'unread'] as const;

const STATUS_LABELS: Record<ThreadStatus, string> = {
	working: 'Working',
	failed: 'Failed',
	waiting: 'Waiting for you',
	unread: 'Unread',
};

/** The states that take the age's place at the end of a row. */
const STATUS_WORDS: Partial<Record<ThreadStatus, string>> = {
	working: 'Working',
	failed: 'Failed',
	waiting: 'Needs you',
};

function ThreadStatusMark({ status, theme }: { status: ThreadStatus; theme: Theme }) {
	const dotColor = {
		failed: theme.colors.error,
		waiting: theme.colors.warning,
		unread: theme.colors.accent,
	};
	return (
		<>
			{status === 'working' ? (
				<Spinner size={12} color={theme.colors.accent} decorative />
			) : (
				<span className="w-2 h-2 rounded-full" style={{ backgroundColor: dotColor[status] }} />
			)}
			<span className="sr-only">{STATUS_LABELS[status]}</span>
		</>
	);
}

/**
 * Project-grouped single conversations in Studio's Left Bar (T3 Code style).
 *
 * Each project folder header carries a 1-click `+` button that opens a fresh
 * thread in that folder with your default CLI and focuses the composer immediately.
 * Long-lasting configured agents stay in their own sections below.
 */
export const StudioProjectThreadsSection = memo(function StudioProjectThreadsSection({
	theme,
	conversations,
	getWorktreeChildren,
	worktreeChildrenFor,
	renderWorktreeChildren,
	onToggleWorktreeExpanded,
	archivedConversations = [],
	activeSessionId,
	activeGroupChatId,
	showUnreadAgentsOnly = false,
	onSelectSession,
	onArchiveSession,
	onDeleteArchivedSession,
	onContextMenu,
	navIndexMap,
	sortedSessionIndexById,
	selectedSidebarIndex = -1,
	activeFocus,
	sidebarExtraSelection,
	getSessionJumpNumber,
	showArchived,
	onShowArchivedChange,
}: StudioProjectThreadsSectionProps) {
	const windowCtx = useWindowContextOptional();
	const hoverPrefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (hoverPrefetchTimerRef.current !== null) clearTimeout(hoverPrefetchTimerRef.current);
		},
		[]
	);
	const scheduleThreadPrefetch = useCallback((thread: Session, isActive: boolean) => {
		if (isActive || !isWebDesktop() || isPhoneLayout()) return;
		if (!thread.deferredContent?.tabIds.length) return;
		if (hoverPrefetchTimerRef.current !== null) clearTimeout(hoverPrefetchTimerRef.current);
		hoverPrefetchTimerRef.current = setTimeout(() => {
			hoverPrefetchTimerRef.current = null;
			requestPrefetchSession(thread.id);
		}, 120);
	}, []);
	const cancelThreadPrefetch = useCallback(() => {
		if (hoverPrefetchTimerRef.current !== null) {
			clearTimeout(hoverPrefetchTimerRef.current);
			hoverPrefetchTimerRef.current = null;
		}
	}, []);
	const savedFolders = useStudioThreadsStore((s) => s.projectFolders);
	const collapsedProjects = useStudioThreadsStore((s) => s.collapsedProjects);
	const toggleProjectCollapsed = useStudioThreadsStore((s) => s.toggleProjectCollapsed);
	const removeProjectFolder = useStudioThreadsStore((s) => s.removeProjectFolder);

	const projectGroups = useMemo(
		() => groupConversationsByProject(conversations, showUnreadAgentsOnly ? [] : savedFolders),
		[conversations, showUnreadAgentsOnly, savedFolders]
	);
	const sortedArchivedThreads = useMemo(
		() => [...archivedConversations].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[archivedConversations]
	);

	const handleNewThreadInProject = useCallback(
		(project: Pick<ProjectThreadGroup, 'path' | 'sshRemoteId' | 'key'>) => {
			void createQuickConversation({
				workingDir: project.path,
				sshRemoteId: project.sshRemoteId,
				groupKey: project.key,
				onFocusComposer: focusComposerTextarea,
				registerNewSession: windowCtx?.registerNewSession,
				isOwnedHere: windowCtx ? (id) => !windowCtx.getSessionWindow(id) : undefined,
			});
		},
		[windowCtx]
	);

	const handleAddProject = useCallback(async () => {
		const picked = await pickDirectory({
			title: 'Add Project Folder',
			startPath: projectGroups[0]?.path,
		});
		if (picked) {
			await createQuickConversation({
				workingDir: picked,
				onFocusComposer: focusComposerTextarea,
				registerNewSession: windowCtx?.registerNewSession,
				isOwnedHere: windowCtx ? (id) => !windowCtx.getSessionWindow(id) : undefined,
			});
		}
	}, [projectGroups, windowCtx]);

	if (projectGroups.length === 0 && sortedArchivedThreads.length === 0) return null;

	return (
		<div
			className="mb-2"
			data-studio-threads-section
			onKeyDown={(event) => {
				// Let a focused button activate natively before the Left Bar's virtual
				// cursor consumes Enter or Space for its selected row.
				if (
					(event.key === 'Enter' || event.key === ' ') &&
					!event.metaKey &&
					!event.ctrlKey &&
					!event.altKey &&
					!event.shiftKey &&
					event.target instanceof HTMLButtonElement
				) {
					event.stopPropagation();
				}
			}}
		>
			<div className="px-3 py-1 flex items-center justify-between gap-1 group">
				<div
					data-studio-section-heading
					className="flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider flex-1 min-w-0"
					style={{ color: theme.colors.textDim }}
				>
					<span>Threads</span>
				</div>
				{sortedArchivedThreads.length > 0 && (
					<button
						id="sidebar-archived-toggle"
						type="button"
						data-studio-archived-toggle
						data-studio-hover-btn
						onClick={() => onShowArchivedChange(!showArchived)}
						title={
							showArchived
								? 'Hide archived threads'
								: `Show ${sortedArchivedThreads.length} archived thread${sortedArchivedThreads.length === 1 ? '' : 's'}`
						}
						aria-label={
							showArchived
								? 'Hide archived threads'
								: `Show ${sortedArchivedThreads.length} archived thread${sortedArchivedThreads.length === 1 ? '' : 's'}`
						}
						aria-pressed={showArchived}
						className="px-1.5 py-0.5 rounded-full text-2xs font-medium flex items-center gap-1 transition-colors shrink-0"
						style={{
							backgroundColor: showArchived ? `${theme.colors.textDim}22` : 'transparent',
							color: theme.colors.textDim,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						<Archive className="w-3 h-3 shrink-0" />
						<span className="tabular-nums">{sortedArchivedThreads.length}</span>
					</button>
				)}
				<button
					id="sidebar-add-project"
					type="button"
					onClick={() => void handleAddProject()}
					title="Add project folder"
					aria-label="Add project folder"
					data-section-action
					data-studio-hover-btn
					className="p-1 rounded transition-colors shrink-0"
					style={{ color: theme.colors.textDim }}
				>
					<Plus className="w-3 h-3" />
				</button>
			</div>

			<div className="flex flex-col gap-0.5">
				{projectGroups.map((project) => {
					const isCollapsed = !!collapsedProjects[project.key];
					const isActiveThread = (id: string) =>
						activeSessionId === id &&
						!activeGroupChatId &&
						sidebarExtraSelection?.kind !== 'starred';
					const hidden = isCollapsed
						? project.threads.flatMap((thread) => [thread, ...worktreeChildrenFor(thread)])
						: [];
					const hiddenStatuses = new Set(
						hidden.map((session) => threadStatus(session, isActiveThread(session.id)))
					);
					const projectStatus = PROJECT_STATUS_ORDER.find((status) => hiddenStatuses.has(status));
					return (
						<div key={project.key} data-studio-project={project.name} className="flex flex-col">
							<div
								data-studio-project-header
								data-contains-active={
									hidden.some((session) => isActiveThread(session.id)) || undefined
								}
								className="group/proj mx-2 px-1.5 py-0.5 rounded-md flex items-center gap-1 transition-colors"
							>
								<button
									id={`sidebar-header:studioProject:${project.key}`}
									type="button"
									aria-expanded={!isCollapsed}
									onClick={() => toggleProjectCollapsed(project.key)}
									title={project.path}
									className="flex items-center gap-1.5 flex-1 min-w-0 py-0.5 px-0.5 text-left rounded"
								>
									<span
										className="w-3.5 h-3.5 flex items-center justify-center shrink-0"
										style={{ color: theme.colors.textDim }}
									>
										{isCollapsed ? (
											<ChevronRight className="w-3 h-3" />
										) : (
											<ChevronDown className="w-3 h-3" />
										)}
									</span>
									<Folder
										className="w-3.5 h-3.5 shrink-0"
										style={{ color: theme.colors.textDim }}
									/>
									<span
										className="text-xs font-medium truncate flex-1"
										style={{ color: theme.colors.textMain }}
									>
										{project.name}
									</span>
									{isCollapsed && (
										<span
											data-studio-project-summary
											className="flex items-center gap-1.5 shrink-0 tabular-nums"
											style={{ color: theme.colors.textDim }}
											title={projectStatus && STATUS_LABELS[projectStatus]}
										>
											{projectStatus && <ThreadStatusMark status={projectStatus} theme={theme} />}
											{project.threads.length}
										</span>
									)}
								</button>

								{project.threads.length === 0 && project.saved && (
									<button
										type="button"
										data-studio-hover-btn
										onClick={() => removeProjectFolder(project.path)}
										title={`Remove ${project.name} from projects`}
										aria-label={`Remove ${project.name} from projects`}
										className="p-0.5 rounded opacity-0 group-hover/proj:opacity-80 focus-visible:opacity-100 hover:!opacity-100 transition-opacity"
										style={{ color: theme.colors.textDim }}
									>
										<X className="w-3 h-3" />
									</button>
								)}

								{project.canCreateQuickThread && (
									<button
										id={`sidebar-new-thread:${project.key}`}
										type="button"
										data-studio-project-new-thread={project.name}
										data-studio-hover-btn
										onClick={() => handleNewThreadInProject(project)}
										title={`New thread in ${project.name}`}
										aria-label={`New thread in ${project.name}`}
										className="p-0.5 rounded opacity-55 group-hover/proj:opacity-100 focus-visible:opacity-100 transition-opacity shrink-0"
										style={{ color: theme.colors.textMain }}
									>
										<Plus className="w-3.5 h-3.5" />
									</button>
								)}
							</div>

							{!isCollapsed && (
								<div className="flex flex-col pl-3" data-studio-project-threads>
									{project.threads.length === 0 && project.canCreateQuickThread ? (
										<button
											type="button"
											data-studio-hover-btn
											onClick={() => handleNewThreadInProject(project)}
											className="mx-2 px-3 py-1 rounded text-left text-xs italic transition-colors"
											style={{ color: theme.colors.textDim }}
										>
											Start a thread…
										</button>
									) : (
										project.threads.map((thread) => {
											const isActive = isActiveThread(thread.id);
											const navKey = sidebarNavKey('flat', thread.id);
											const globalIdx =
												navIndexMap?.get(navKey) ?? sortedSessionIndexById?.get(thread.id) ?? -1;
											const isKeyboardSelected =
												activeFocus === 'sidebar' &&
												!sidebarExtraSelection &&
												globalIdx >= 0 &&
												globalIdx === selectedSidebarIndex;
											const jumpNumber = getSessionJumpNumber?.(thread.id) ?? null;
											const status = threadStatus(thread, isActive);
											const lastActivity = getSessionActivityTimestamp(thread);
											const branches = worktreeChildrenFor(thread);
											const archiveBlocker = archiveConversationBlocker(
												thread,
												getWorktreeChildren(thread.id)
											);
											const expanded = sidebarWorktreesExpanded(thread, showUnreadAgentsOnly);

											return (
												<Fragment key={thread.id}>
													<div
														data-studio-thread={thread.id}
														data-thread-active={isActive || undefined}
														{...revealActiveProps(isActive)}
														data-thread-keyboard-selected={isKeyboardSelected || undefined}
														data-nav-key={globalIdx >= 0 ? `idx:${globalIdx}` : undefined}
														onContextMenu={(e) => onContextMenu?.(e, thread)}
														onMouseEnter={() => scheduleThreadPrefetch(thread, isActive)}
														onMouseLeave={cancelThreadPrefetch}
														className="group/thread relative mx-2 px-2 h-7 rounded-md flex items-center gap-2 transition-colors"
														style={{ color: theme.colors.textMain }}
													>
														{branches.length > 0 &&
															onToggleWorktreeExpanded &&
															!showUnreadAgentsOnly && (
																<button
																	type="button"
																	data-thread-branches
																	aria-expanded={expanded}
																	aria-label={`Worktrees for ${thread.name} (${branches.length})`}
																	onClick={() => onToggleWorktreeExpanded(thread.id)}
																>
																	{expanded ? (
																		<ChevronDown size={14} />
																	) : (
																		<ChevronRight size={14} />
																	)}
																</button>
															)}
														<button
															type="button"
															onClick={() => onSelectSession(thread.id)}
															title={`${thread.name} - ${getAgentDisplayName(thread.toolType)}`}
															className="flex items-center gap-2 flex-1 min-w-0 h-full text-left"
														>
															{/* Leading status slot aligned with Studio's status column */}
															<span
																className="w-3.5 h-3.5 flex items-center justify-center shrink-0"
																title={status ? STATUS_LABELS[status] : undefined}
															>
																{status ? (
																	<ThreadStatusMark status={status} theme={theme} />
																) : (
																	<MessageSquare
																		className="w-3 h-3"
																		data-studio-thread-icon
																		aria-hidden="true"
																	/>
																)}
															</span>

															<span className="studio-thread-title text-sm leading-none truncate flex-1 min-w-0">
																{thread.name}
															</span>

															{jumpNumber && (
																<span
																	className="text-2xs font-mono tabular-nums px-1 rounded shrink-0"
																	style={{
																		color: theme.colors.textDim,
																		backgroundColor: `${theme.colors.textMain}10`,
																	}}
																>
																	{jumpNumber}
																</span>
															)}

															{/* A closed tree still tells the reader how many branches it holds. */}
															<span
																data-studio-thread-time
																data-status={status ?? undefined}
																className="inline-flex items-center gap-1 tabular-nums shrink-0"
																style={{ color: theme.colors.textDim }}
															>
																{status && STATUS_WORDS[status] ? (
																	<span
																		aria-hidden="true"
																		style={{
																			color:
																				status === 'failed'
																					? theme.colors.error
																					: status === 'waiting'
																						? theme.colors.warning
																						: undefined,
																		}}
																	>
																		{STATUS_WORDS[status]}
																	</span>
																) : !expanded && branches.length > 0 ? (
																	<>
																		<GitBranch size={13} aria-hidden="true" />
																		{branches.length}
																	</>
																) : (
																	studioActivityAge(lastActivity)
																)}
															</span>
														</button>

														<span data-studio-thread-actions className="flex items-center shrink-0">
															<button
																type="button"
																data-studio-thread-promote
																onClick={() => promoteConversationToAgent(thread.id)}
																title="Promote to long-lasting agent"
																aria-label={`Promote ${thread.name} to agent`}
																className="rounded transition-colors"
																style={{ color: theme.colors.textDim }}
															>
																<ArrowUpRight size={15} />
															</button>
															<button
																type="button"
																data-studio-thread-archive
																onClick={() => {
																	if (onArchiveSession) onArchiveSession(thread.id);
																	else void archiveConversation(thread.id);
																}}
																disabled={!!archiveBlocker}
																title={archiveBlocker ?? 'Archive thread'}
																aria-label={`Archive thread ${thread.name}`}
																className="rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
																style={{ color: theme.colors.textDim }}
															>
																<Archive size={14} />
															</button>
														</span>
													</div>
													{branches.length > 0 &&
														onToggleWorktreeExpanded &&
														expanded &&
														renderWorktreeChildren(thread, branches)}
												</Fragment>
											);
										})
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>

			{showArchived && sortedArchivedThreads.length > 0 && (
				<ArchivedThreadsRows
					theme={theme}
					threads={sortedArchivedThreads}
					activeSessionId={activeSessionId}
					activeGroupChatId={activeGroupChatId}
					sidebarExtraSelection={sidebarExtraSelection}
					onSelectSession={onSelectSession}
					onDeleteArchivedSession={onDeleteArchivedSession}
					onContextMenu={onContextMenu}
				/>
			)}
		</div>
	);
});

interface ArchivedThreadsRowsProps {
	theme: Theme;
	threads: Session[];
	activeSessionId: string;
	activeGroupChatId: string | null;
	sidebarExtraSelection?: { kind: string } | null;
	onSelectSession: (sessionId: string) => void;
	onDeleteArchivedSession?: (sessionId: string) => void;
	onContextMenu?: (e: React.MouseEvent, session: Session) => void;
}

function ArchivedThreadsRows({
	theme,
	threads,
	activeSessionId,
	activeGroupChatId,
	sidebarExtraSelection,
	onSelectSession,
	onDeleteArchivedSession,
	onContextMenu,
}: ArchivedThreadsRowsProps) {
	return (
		<div
			className="mt-2 pt-1.5 border-t flex flex-col gap-0.5"
			style={{ borderColor: theme.colors.border }}
			data-studio-archived-threads
		>
			<div
				className="px-3 py-0.5 flex items-center gap-1.5 text-2xs font-semibold uppercase tracking-wider"
				style={{ color: theme.colors.textDim }}
			>
				<Archive className="w-3 h-3 shrink-0 opacity-75" aria-hidden="true" />
				<span>Archived ({threads.length})</span>
			</div>
			{threads.map((thread) => {
				const isActive =
					activeSessionId === thread.id &&
					!activeGroupChatId &&
					sidebarExtraSelection?.kind !== 'starred';
				const projectLabel = projectFolderDisplayName(thread.projectRoot || thread.cwd || '');
				return (
					<div
						key={thread.id}
						data-studio-archived-thread={thread.id}
						data-thread-active={isActive || undefined}
						onContextMenu={(e) => onContextMenu?.(e, thread)}
						className="group/thread relative mx-2 px-2 h-7 rounded-md flex items-center gap-2 transition-opacity opacity-70 hover:opacity-100 focus-within:opacity-100"
						style={{ color: theme.colors.textMain }}
					>
						<button
							id={`sidebar-archived:${thread.id}`}
							type="button"
							onClick={() => onSelectSession(thread.id)}
							title={`${thread.name} (Archived) - ${projectLabel}`}
							className="flex items-center gap-2 flex-1 min-w-0 h-full text-left"
						>
							<span
								className="w-3.5 h-3.5 flex items-center justify-center shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								<Archive className="w-3 h-3" aria-hidden="true" />
							</span>
							<span className="studio-thread-title text-sm leading-none truncate flex-1 min-w-0">
								{thread.name}
							</span>
							<span
								className="text-2xs leading-none truncate max-w-[5.5rem] shrink-0 group-hover/thread:opacity-0 group-focus-within/thread:opacity-0 transition-opacity"
								style={{ color: theme.colors.textDim }}
							>
								{projectLabel}
							</span>
						</button>

						<span
							data-studio-thread-actions
							className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 pl-2 opacity-0 pointer-events-none group-hover/thread:opacity-100 group-hover/thread:pointer-events-auto group-focus-within/thread:opacity-100 group-focus-within/thread:pointer-events-auto transition-opacity"
						>
							<button
								type="button"
								data-studio-thread-restore
								onClick={() => void unarchiveConversation(thread.id)}
								title="Restore thread"
								aria-label={`Restore thread ${thread.name}`}
								className="p-0.5 rounded transition-colors"
								style={{ color: theme.colors.accent }}
							>
								<ArchiveRestore className="w-3 h-3" />
							</button>
							{onDeleteArchivedSession && (
								<button
									type="button"
									data-studio-thread-delete-permanent
									onClick={() => onDeleteArchivedSession(thread.id)}
									title="Delete thread permanently"
									aria-label={`Delete archived thread ${thread.name}`}
									className="p-0.5 rounded transition-colors"
									style={{ color: theme.colors.error }}
								>
									<Trash2 className="w-3 h-3" />
								</button>
							)}
						</span>
					</div>
				);
			})}
		</div>
	);
}

/**
 * Fallback Archived Threads toggle + list rendered at the foot of the Left Bar
 * whenever `StudioProjectThreadsSection` is not shown (Classic mode, plugin
 * virtual grouping, or secondary windows) so archived threads stay reachable
 * and restorable in every mode.
 */
export const ArchivedThreadsDrawer = memo(function ArchivedThreadsDrawer({
	theme,
	archivedConversations,
	activeSessionId,
	activeGroupChatId,
	sidebarExtraSelection,
	onSelectSession,
	onDeleteArchivedSession,
	onContextMenu,
}: Omit<ArchivedThreadsRowsProps, 'threads'> & { archivedConversations: Session[] }) {
	const [open, setOpen] = useState(false);
	const sorted = useMemo(
		() => [...archivedConversations].sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[archivedConversations]
	);
	if (sorted.length === 0) return null;

	return (
		<div className="mt-2" data-archived-threads-drawer>
			<div className="px-3">
				<button
					type="button"
					onClick={() => setOpen((v) => !v)}
					aria-pressed={open}
					data-studio-archived-toggle
					className="w-full px-2 py-1.5 rounded-full text-2xs font-medium hover:opacity-80 transition-opacity flex items-center justify-center gap-1"
					style={{
						backgroundColor: open ? `${theme.colors.textDim}22` : 'transparent',
						color: theme.colors.textDim,
						border: `1px solid ${theme.colors.border}`,
					}}
					title={
						open
							? 'Hide archived threads'
							: `Show ${sorted.length} archived thread${sorted.length === 1 ? '' : 's'}`
					}
				>
					<Archive className="w-3 h-3 shrink-0" />
					<span>
						{open ? 'Hide Archived Threads' : 'Archived Threads'} ({sorted.length})
					</span>
				</button>
			</div>
			{open && (
				<ArchivedThreadsRows
					theme={theme}
					threads={sorted}
					activeSessionId={activeSessionId}
					activeGroupChatId={activeGroupChatId}
					sidebarExtraSelection={sidebarExtraSelection}
					onSelectSession={onSelectSession}
					onDeleteArchivedSession={onDeleteArchivedSession}
					onContextMenu={onContextMenu}
				/>
			)}
		</div>
	);
});
