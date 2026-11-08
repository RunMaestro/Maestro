import { memo } from 'react';
import { Plus, Search } from 'lucide-react';
import type { Theme } from '../../types';

interface StudioSidebarTopActionsProps {
	theme: Theme;
	/** Same action as the footer's New Agent button. */
	onNewAgent: () => void;
	/** Opens the Left Bar's agent filter. */
	onSearch: () => void;
}

/**
 * Studio's first two Left Bar rows, "New agent" and "Search agents", where the
 * reference apps put New and Search. They run the same actions as the
 * footer's New Agent button and the agent filter; Studio hides the footer
 * copy of New Agent.
 */
export const StudioSidebarTopActions = memo(function StudioSidebarTopActions({
	theme,
	onNewAgent,
	onSearch,
}: StudioSidebarTopActionsProps) {
	return (
		<div className="flex flex-col mb-2" data-studio-sidebar-actions>
			<button
				type="button"
				onClick={onNewAgent}
				className="mx-3 px-3 py-1.5 rounded flex items-center gap-2 text-sm text-left hover:bg-white/5"
				style={{ color: theme.colors.textMain }}
			>
				<Plus className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
				New agent
			</button>
			<button
				type="button"
				onClick={onSearch}
				className="mx-3 px-3 py-1.5 rounded flex items-center gap-2 text-sm text-left hover:bg-white/5"
				style={{ color: theme.colors.textMain }}
			>
				<Search className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
				Search agents
			</button>
		</div>
	);
});
