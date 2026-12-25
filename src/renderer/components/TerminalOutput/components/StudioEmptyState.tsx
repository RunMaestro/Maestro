import { memo, useCallback } from 'react';
import { ChevronDown, Folder } from 'lucide-react';
import type { Theme } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { getBasename } from '../../../../shared/formatters';
import { pickDirectory } from '../../../services/pathPicker';
import { changeConversationFolder } from '../../../services/studioProviderSwitch';
import { useSessionStore } from '../../../stores/sessionStore';
import { StudioWorktreeChoice } from './StudioWorktreeChoice';

interface StudioEmptyStateProps {
	theme: Theme;
	sessionId?: string;
	sshRemoteId?: string | null;
	isConversation?: boolean;
	/** True only when the thread is an unstarted conversation whose cwd can still be changed. */
	canChangeFolder?: boolean;
	agentName: string;
	toolType: string;
	cwd: string;
}

/**
 * A fresh AI tab pairs the prompt with its workspace.
 * A thread's folder appears only once, in the picker when it can be changed.
 *
 * `data-studio-empty` is also the hook studio.css uses to lift the composer up
 * under this greeting until the first message lands. Rendered only while the
 * `studio` Encore Feature is on.
 */
export const StudioEmptyState = memo(function StudioEmptyState({
	theme,
	sessionId,
	sshRemoteId,
	isConversation = false,
	canChangeFolder = false,
	agentName,
	toolType,
	cwd,
}: StudioEmptyStateProps) {
	// A thread in its own worktree still belongs to the project it was made from.
	const worktreeOf = useSessionStore((s) => s.sessions.find((x) => x.id === sessionId)?.worktreeOf);
	const folder = getBasename(worktreeOf ?? cwd);

	const handleChangeFolder = useCallback(async () => {
		if (!sessionId) return;
		const picked = await pickDirectory({
			title: 'Change Thread Project Folder',
			startPath: cwd,
			sshRemoteId: sshRemoteId ?? undefined,
		});
		if (picked) {
			await changeConversationFolder(sessionId, picked);
		}
	}, [sessionId, cwd, sshRemoteId]);

	return (
		<div data-studio-empty className="flex flex-col items-start min-w-0">
			<h2 style={{ color: theme.colors.textMain }}>
				{isConversation ? 'What should we work on?' : `What should we build in ${agentName}?`}
			</h2>
			{isConversation && canChangeFolder && sessionId ? (
				<div
					data-studio-empty-subtitle
					className="flex flex-wrap items-center gap-3 max-w-full"
					style={{ color: theme.colors.textDim }}
				>
					<button
						type="button"
						data-studio-empty-folder-picker
						onClick={() => void handleChangeFolder()}
						title={`Change folder (${cwd})`}
						className="inline-flex min-w-0 items-center gap-2 px-2 py-1 rounded-lg font-medium transition-colors cursor-pointer"
						style={{
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						<Folder size={16} className="shrink-0" aria-hidden="true" />
						<span className="truncate">{folder || cwd}</span>
						<ChevronDown size={14} className="shrink-0" aria-hidden="true" />
					</button>
					<StudioWorktreeChoice key={sessionId} theme={theme} sessionId={sessionId} />
				</div>
			) : (
				<p
					data-studio-empty-subtitle
					className="max-w-full truncate"
					style={{ color: theme.colors.textDim }}
				>
					{folder ? `${getAgentDisplayName(toolType)} in ${folder}` : getAgentDisplayName(toolType)}
				</p>
			)}
		</div>
	);
});
