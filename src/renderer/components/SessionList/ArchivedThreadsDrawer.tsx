import { memo, useMemo, useState } from 'react';
import { Archive, ArchiveRestore, Trash2 } from 'lucide-react';
import type { Session, Theme } from '../../types';
import { unarchiveConversation } from '../../services/studioProviderSwitch';
import { projectFolderDisplayName } from '../../utils/studioThreads';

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
