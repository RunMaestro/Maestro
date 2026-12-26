import { memo, useCallback, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react';
import type { Session, Theme } from '../../types';
import { useStudioThreadsStore } from '../../stores/studioThreadsStore';
import type { StudioStatus } from '../../utils/studioStatus';
import { createQuickConversation } from '../../services/studioProviderSwitch';
import type { ProjectThreadGroup } from '../../utils/studioThreads';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { StudioStatusSummary } from './StudioStatus';

/** A project as the Left Bar draws it: the rows to show, and how many older ones wait. */
export interface StudioProjectView extends ProjectThreadGroup {
	/** Every session the project holds that is not in the group that waits for you. */
	held: Session[];
	olderCount: number;
	showsOlder: boolean;
}

interface StudioProjectThreadsSectionProps {
	theme: Theme;
	projects: readonly StudioProjectView[];
	isActive: (sessionId: string) => boolean;
	statusOf: (session: Session) => StudioStatus | null;
	/** A thread with the worktrees under it. */
	renderThread: (thread: Session) => ReactNode;
	onToggleOlder: (projectKey: string) => void;
}

function focusComposerTextarea() {
	document.querySelector<HTMLTextAreaElement>('[data-tour="input-area"] textarea')?.focus();
}

/**
 * Studio's threads, by the project folder they work in. A folder's heading is a
 * name; its fold mark and its "+" come forward with the pointer or the keyboard.
 */
export const StudioProjectThreadsSection = memo(function StudioProjectThreadsSection({
	theme,
	projects,
	isActive,
	statusOf,
	renderThread,
	onToggleOlder,
}: StudioProjectThreadsSectionProps) {
	const windowCtx = useWindowContextOptional();
	const collapsedProjects = useStudioThreadsStore((s) => s.collapsedProjects);
	const toggleProjectCollapsed = useStudioThreadsStore((s) => s.toggleProjectCollapsed);
	const removeProjectFolder = useStudioThreadsStore((s) => s.removeProjectFolder);

	const startThread = useCallback(
		(project: StudioProjectView) => {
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

	return projects.map((project) => {
		const collapsed = !!collapsedProjects[project.key];
		const empty = project.held.length === 0 && project.threads.length === 0;
		return (
			<section key={project.key} data-studio-project={project.name} data-list-section>
				<div
					data-studio-project-header
					data-list-heading
					data-contains-active={
						(collapsed && project.held.some(({ id }) => isActive(id))) || undefined
					}
				>
					<button
						id={`sidebar-header:studioProject:${project.key}`}
						type="button"
						aria-expanded={!collapsed}
						onClick={() => toggleProjectCollapsed(project.key)}
						title={project.path}
					>
						<span className="truncate">{project.name}</span>
						{collapsed ? (
							<ChevronRight size={13} aria-hidden="true" />
						) : (
							<ChevronDown size={13} aria-hidden="true" />
						)}
						{collapsed && (
							<>
								<StudioStatusSummary statuses={project.held.map(statusOf)} theme={theme} />
								<span data-studio-row-side>
									{project.held.length} {project.held.length === 1 ? 'thread' : 'threads'}
								</span>
							</>
						)}
					</button>
					{empty && project.saved && (
						<button
							type="button"
							onClick={() => removeProjectFolder(project.path)}
							title={`Remove ${project.name} from projects`}
							aria-label={`Remove ${project.name} from projects`}
							data-section-action
						>
							<X size={14} />
						</button>
					)}
					{project.canCreateQuickThread && (
						<button
							id={`sidebar-new-thread:${project.key}`}
							type="button"
							data-studio-project-new-thread={project.name}
							data-section-action
							onClick={() => startThread(project)}
							title={`New thread in ${project.name}`}
							aria-label={`New thread in ${project.name}`}
						>
							<Plus size={14} />
						</button>
					)}
				</div>
				{!collapsed && (
					<>
						{project.threads.map(renderThread)}
						{empty && project.canCreateQuickThread && (
							<button type="button" data-studio-list-more onClick={() => startThread(project)}>
								Start a thread
							</button>
						)}
						{(project.olderCount > 0 || project.showsOlder) && (
							<button
								id={`sidebar-older:${project.key}`}
								type="button"
								data-studio-list-more
								aria-expanded={project.showsOlder}
								onClick={() => onToggleOlder(project.key)}
							>
								{project.showsOlder ? 'Show fewer' : `${project.olderCount} older`}
							</button>
						)}
					</>
				)}
			</section>
		);
	});
});
