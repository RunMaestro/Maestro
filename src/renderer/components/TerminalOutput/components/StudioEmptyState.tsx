import { memo } from 'react';
import type { Theme } from '../../../types';
import { getAgentDisplayName } from '../../../../shared/agentMetadata';
import { getBasename } from '../../../../shared/formatters';

interface StudioEmptyStateProps {
	theme: Theme;
	agentName: string;
	toolType: string;
	cwd: string;
}

/**
 * Studio's greeting for an AI tab with nothing in it yet: one question that
 * invites the first message, and the agent's provider and folder underneath.
 *
 * `data-studio-empty` is also the hook studio.css uses to lift the composer up
 * under this greeting until the first message lands. Rendered only while the
 * `studio` Encore Feature is on.
 */
export const StudioEmptyState = memo(function StudioEmptyState({
	theme,
	agentName,
	toolType,
	cwd,
}: StudioEmptyStateProps) {
	const folder = getBasename(cwd);
	return (
		<div data-studio-empty className="flex flex-col items-center justify-end text-center px-6">
			<h2 className="text-2xl font-medium tracking-tight" style={{ color: theme.colors.textMain }}>
				What should we build in {agentName}?
			</h2>
			<p
				data-studio-empty-subtitle
				className="mt-2 text-sm"
				style={{ color: theme.colors.textDim }}
			>
				{getAgentDisplayName(toolType)}
				{folder ? ` · ${folder}` : ''}
			</p>
		</div>
	);
});
