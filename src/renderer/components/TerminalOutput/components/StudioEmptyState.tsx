import { memo, useCallback } from 'react';
import { ChevronDown, Folder } from 'lucide-react';
import type { Theme } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { getBasename } from '../../../../shared/formatters';
import { pickDirectory } from '../../../services/pathPicker';
import { changeConversationFolder } from '../../../services/studioProviderSwitch';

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
 * Studio's greeting for an AI tab with nothing in it yet: one question that
 * invites the first message, and the agent's provider and folder underneath.
 *
 * For lightweight single-conversation threads (`isConversation`), the heading
 * names the project folder instead of the placeholder "New thread", and when
 * `canChangeFolder` is true the folder chip is clickable so you can switch
 * project folders inline before sending.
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
	const folder = getBasename(cwd);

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
		<div data-studio-empty className="flex flex-col items-center justify-end text-center px-6">
			<h2 className="text-2xl font-medium tracking-tight" style={{ color: theme.colors.textMain }}>
				{isConversation
					? `What should we work on in ${folder || 'this workspace'}?`
					: `What should we build in ${agentName}?`}
			</h2>
			{isConversation && canChangeFolder && sessionId ? (
				<div
					data-studio-empty-subtitle
					className="mt-2.5 flex items-center justify-center gap-2 text-sm"
					style={{ color: theme.colors.textDim }}
				>
					<button
						type="button"
						data-studio-empty-folder-picker
						onClick={() => void handleChangeFolder()}
						title={`Change folder (${cwd})`}
						className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium transition-colors cursor-pointer"
						style={{
							color: theme.colors.textMain,
							border: `1px solid ${theme.colors.border}`,
						}}
					>
						<Folder className="w-3 h-3 shrink-0 opacity-75" />
						<span className="max-w-[220px] truncate">{folder || cwd}</span>
						<ChevronDown className="w-3 h-3 shrink-0 opacity-60" />
					</button>
					<span aria-hidden="true">·</span>
					<span>{getAgentDisplayName(toolType)}</span>
				</div>
			) : (
				<p
					data-studio-empty-subtitle
					className="mt-2 text-sm"
					style={{ color: theme.colors.textDim }}
				>
					{getAgentDisplayName(toolType)}
					{folder ? ` · ${folder}` : ''}
				</p>
			)}
		</div>
	);
});
