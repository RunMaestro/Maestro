import { memo, useCallback, useMemo } from 'react';
import {
	ArrowUpRight,
	ChevronDown,
	ChevronRight,
	Folder,
	Loader2,
	Plus,
	Trash2,
	X,
} from 'lucide-react';
import type { Session, Theme } from '../../types';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
import { useSessionStore } from '../../stores/sessionStore';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { formatRelativeTime } from '../../../shared/formatters';
import { hasUnreadVisibleTab } from '../../utils/tabHelpers';
import { pickDirectory } from '../../services/pathPicker';
import {
	createQuickConversation,
	promoteConversationToAgent,
} from '../../services/studioProviderSwitch';
import {
	getSessionActivityTimestamp,
	groupConversationsByProject,
} from '../../utils/studioThreads';

interface StudioProjectThreadsSectionProps {
	theme: Theme;
	conversations: Session[];
	activeSessionId: string;
	activeGroupChatId: string | null;
	onSelectSession: (sessionId: string) => void;
	onDeleteSession?: (sessionId: string) => void;
	onContextMenu?: (e: React.MouseEvent, session: Session) => void;
}

function focusComposerTextarea() {
	const textarea = document.querySelector<HTMLTextAreaElement>('[data-tour="input-area"] textarea');
	textarea?.focus();
}

function shortCliLabel(toolType: string): string {
	const name = getAgentDisplayName(toolType);
	return name.replace(/ Code$/i, '').replace(/ CLI$/i, '');
}

function compactRelativeTime(timestamp: number): string {
	const raw = formatRelativeTime(timestamp);
	return raw
		.replace(/^just now$/i, 'now')
		.replace(/\s+ago$/i, '')
		.replace(/(\d+)\s*min(s|ute|utes)?/i, '$1m')
		.replace(/(\d+)\s*hr(s)?/i, '$1h')
		.replace(/(\d+)\s*hour(s)?/i, '$1h')
		.replace(/(\d+)\s*day(s)?/i, '$1d');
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
	activeSessionId,
	activeGroupChatId,
	onSelectSession,
	onDeleteSession,
	onContextMenu,
}: StudioProjectThreadsSectionProps) {
	const savedFolders = useStudioThreadsStore((s) => s.projectFolders);
	const collapsedProjects = useStudioThreadsStore((s) => s.collapsedProjects);
	const toggleProjectCollapsed = useStudioThreadsStore((s) => s.toggleProjectCollapsed);
	const removeProjectFolder = useStudioThreadsStore((s) => s.removeProjectFolder);

	const projectGroups = useMemo(
		() => groupConversationsByProject(conversations, savedFolders),
		[conversations, savedFolders]
	);

	const handleNewThreadInProject = useCallback((folderPath: string) => {
		void createQuickConversation({
			workingDir: folderPath,
			onFocusComposer: focusComposerTextarea,
		});
	}, []);

	const handleAddProject = useCallback(async () => {
		const picked = await pickDirectory({
			title: 'Add Project Folder',
			startPath: projectGroups[0]?.path,
		});
		if (picked) {
			await createQuickConversation({
				workingDir: picked,
				onFocusComposer: focusComposerTextarea,
			});
		}
	}, [projectGroups]);

	const handleDeleteThread = useCallback(
		(thread: Session) => {
			const hasMessages = thread.aiTabs.some((tab) =>
				tab.logs.some(
					(entry) => entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai'
				)
			);
			const isBusy = thread.state === 'busy' || thread.aiTabs.some((t) => t.state === 'busy');
			if (!hasMessages && !isBusy) {
				// Empty throwaway thread: delete immediately without a confirmation dialog.
				const store = useSessionStore.getState();
				const remaining = store.sessions.filter((s) => s.id !== thread.id);
				store.setSessions(remaining);
				if (store.activeSessionId === thread.id) {
					store.setActiveSessionId(remaining[0]?.id ?? '');
				}
				return;
			}
			onDeleteSession?.(thread.id);
		},
		[onDeleteSession]
	);

	if (projectGroups.length === 0) return null;

	return (
		<div className="mb-2" data-studio-threads-section>
			<div className="px-3 py-1 flex items-center justify-between group">
				<div
					className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider flex-1"
					style={{ color: theme.colors.textDim }}
				>
					<span>Threads</span>
				</div>
				<button
					type="button"
					onClick={() => void handleAddProject()}
					title="Add project folder"
					aria-label="Add project folder"
					data-section-action
					className="p-1 rounded transition-opacity hover:bg-white/10"
					style={{ color: theme.colors.textDim }}
				>
					<Plus className="w-3 h-3" />
				</button>
			</div>

			<div className="flex flex-col gap-0.5">
				{projectGroups.map((project) => {
					const isCollapsed = !!collapsedProjects[project.key];
					return (
						<div key={project.key} data-studio-project={project.name} className="flex flex-col">
							<div
								className="group/proj mx-2 px-2 py-1 rounded-md flex items-center gap-1.5 cursor-pointer hover:bg-white/5 transition-colors"
								onClick={() => toggleProjectCollapsed(project.key)}
								title={project.path}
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
								<Folder className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
								<span
									className="text-xs font-medium truncate flex-1"
									style={{ color: theme.colors.textMain }}
								>
									{project.name}
								</span>

								{project.threads.length === 0 && project.saved && (
									<button
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											removeProjectFolder(project.path);
										}}
										title={`Remove ${project.name} from projects`}
										aria-label={`Remove ${project.name} from projects`}
										className="p-0.5 rounded opacity-0 group-hover/proj:opacity-70 hover:!opacity-100 hover:bg-white/10 transition-opacity"
										style={{ color: theme.colors.textDim }}
									>
										<X className="w-3 h-3" />
									</button>
								)}

								<button
									type="button"
									data-studio-project-new-thread={project.name}
									onClick={(e) => {
										e.stopPropagation();
										handleNewThreadInProject(project.path);
									}}
									title={`New thread in ${project.name}`}
									aria-label={`New thread in ${project.name}`}
									className="p-0.5 rounded opacity-45 group-hover/proj:opacity-100 focus-visible:opacity-100 hover:bg-white/10 transition-opacity shrink-0"
									style={{ color: theme.colors.textMain }}
								>
									<Plus className="w-3.5 h-3.5" />
								</button>
							</div>

							{!isCollapsed && (
								<div className="flex flex-col pl-3" data-studio-project-threads>
									{project.threads.length === 0 ? (
										<button
											type="button"
											onClick={() => handleNewThreadInProject(project.path)}
											className="mx-2 px-3 py-1 rounded text-left text-xs italic opacity-60 hover:opacity-100 hover:bg-white/5 transition-colors"
											style={{ color: theme.colors.textDim }}
										>
											Start a thread…
										</button>
									) : (
										project.threads.map((thread) => {
											const isActive = activeSessionId === thread.id && !activeGroupChatId;
											const isBusy =
												thread.state === 'busy' || thread.aiTabs.some((t) => t.state === 'busy');
											const hasUnread = !isActive && hasUnreadVisibleTab(thread.aiTabs);
											const isError = thread.state === 'error' || !!thread.agentError;
											const isWaiting = thread.state === 'waiting_input';
											const lastActivity = getSessionActivityTimestamp(thread);

											return (
												<div
													key={thread.id}
													role="button"
													tabIndex={0}
													data-studio-thread={thread.id}
													data-thread-active={isActive || undefined}
													onClick={() => onSelectSession(thread.id)}
													onContextMenu={(e) => onContextMenu?.(e, thread)}
													onKeyDown={(e) => {
														if (e.key === 'Enter' || e.key === ' ') {
															e.preventDefault();
															onSelectSession(thread.id);
														}
													}}
													className="group/thread mx-2 px-2 h-7 rounded-md flex items-center gap-2 cursor-pointer transition-colors"
													style={{ color: theme.colors.textMain }}
													title={`${thread.name} · ${getAgentDisplayName(thread.toolType)}`}
												>
													{/* Leading status slot aligned with Studio's status column */}
													<span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
														{isBusy ? (
															<Loader2
																className="w-3 h-3 animate-spin"
																style={{ color: theme.colors.accent }}
															/>
														) : hasUnread ? (
															<span
																className="w-2 h-2 rounded-full"
																style={{ backgroundColor: theme.colors.accent }}
															/>
														) : isError ? (
															<span
																className="w-2 h-2 rounded-full"
																style={{ backgroundColor: theme.colors.error }}
															/>
														) : isWaiting ? (
															<span
																className="w-2 h-2 rounded-full"
																style={{ backgroundColor: theme.colors.warning }}
															/>
														) : null}
													</span>

													<span className="studio-thread-title text-sm leading-none truncate flex-1 min-w-0">
														{thread.name}
													</span>

													{/* Resting right column: compact relative time */}
													<span
														data-studio-thread-time
														className="text-xs-plus leading-none tabular-nums shrink-0 group-hover/thread:hidden"
														style={{ color: theme.colors.textDim }}
													>
														{compactRelativeTime(lastActivity)}
													</span>

													{/* Hover right column: CLI tag + Promote + Delete */}
													<span
														data-studio-thread-actions
														className="hidden group-hover/thread:flex items-center gap-0.5 shrink-0"
													>
														<span
															data-studio-thread-cli
															className="text-2xs leading-none px-1.5 py-0.5 rounded"
															style={{
																color: theme.colors.textDim,
																backgroundColor: `${theme.colors.textMain}0f`,
															}}
														>
															{shortCliLabel(thread.toolType)}
														</span>
														<button
															type="button"
															data-studio-thread-promote
															onClick={(e) => {
																e.stopPropagation();
																promoteConversationToAgent(thread.id);
															}}
															title="Promote to long-lasting agent"
															aria-label={`Promote ${thread.name} to agent`}
															className="p-0.5 rounded transition-colors"
															style={{ color: theme.colors.textDim }}
														>
															<ArrowUpRight className="w-3 h-3" />
														</button>
														<button
															type="button"
															data-studio-thread-delete
															onClick={(e) => {
																e.stopPropagation();
																handleDeleteThread(thread);
															}}
															title="Delete thread"
															aria-label={`Delete thread ${thread.name}`}
															className="p-0.5 rounded transition-colors"
															style={{ color: theme.colors.textDim }}
														>
															<Trash2 className="w-3 h-3" />
														</button>
													</span>
												</div>
											);
										})
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
});
