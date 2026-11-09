import { memo } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';

interface StudioToolRunSummaryProps {
	theme: Theme;
	/** Tool names in the run, in order (duplicates included). */
	toolNames: string[];
	expanded: boolean;
	onToggle: () => void;
}

/**
 * Studio's one-line stand-in for a run of consecutive tool calls, the way the
 * reference apps fold "Read 3 files, searched for files" into a single row.
 * Clicking it shows the individual calls; a call that is still running stays
 * visible either way (TerminalOutput decides that, not this row).
 */
export const StudioToolRunSummary = memo(function StudioToolRunSummary({
	theme,
	toolNames,
	expanded,
	onToggle,
}: StudioToolRunSummaryProps) {
	const distinct = [...new Set(toolNames)];
	const count = toolNames.length;
	return (
		<div className="px-3 sm:px-6" data-studio-tool-run>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={expanded}
				className="flex items-center gap-1.5 py-1 text-sm transition-colors hover:opacity-80 min-w-0 max-w-full"
				style={{ color: theme.colors.textMain }}
			>
				{/* A finished step reads as done: the spinner belongs to the call that is still running. */}
				<Check className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.textDim }} />
				<span className="shrink-0">
					Used {count} {count === 1 ? 'tool' : 'tools'}
				</span>
				<span className="truncate" style={{ color: theme.colors.textDim }}>
					{distinct.join(', ')}
				</span>
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-transform"
					style={{
						color: theme.colors.textDim,
						transform: expanded ? 'rotate(90deg)' : undefined,
					}}
				/>
			</button>
		</div>
	);
});
