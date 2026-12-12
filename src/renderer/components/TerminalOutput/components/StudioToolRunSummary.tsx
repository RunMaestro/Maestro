import { memo } from 'react';
import { AlertCircle, Check, ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';

interface StudioToolRunSummaryProps {
	theme: Theme;
	/** Tool names in the run, in order (duplicates included). */
	toolNames: string[];
	expanded: boolean;
	onToggle: () => void;
	/** True while at least one call in the run is still running. */
	hasRunning?: boolean;
	/** True if any call in the run failed or errored. */
	hasError?: boolean;
}

/**
 * Studio's one-line stand-in for a run of consecutive tool calls, the way the
 * reference apps fold "Read 3 files, searched for files" into a single row.
 * Clicking it shows the individual expandable calls; a call that is still
 * running stays visible either way (TerminalOutput decides that, not this row).
 */
export const StudioToolRunSummary = memo(function StudioToolRunSummary({
	theme,
	toolNames,
	expanded,
	onToggle,
	hasRunning = false,
	hasError = false,
}: StudioToolRunSummaryProps) {
	const distinct = [...new Set(toolNames)];
	const count = toolNames.length;
	return (
		<div className="px-3 sm:px-6" data-studio-tool-run data-expanded={expanded || undefined}>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={expanded}
				className="flex items-center gap-1.5 py-1 px-1.5 -mx-1.5 rounded-md text-sm transition-colors min-w-0 max-w-full cursor-pointer"
				style={{ color: theme.colors.textMain }}
			>
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-transform"
					style={{
						color: theme.colors.textDim,
						transform: expanded ? 'rotate(90deg)' : undefined,
					}}
				/>
				{hasRunning ? (
					<span
						className="animate-pulse shrink-0 text-2xs leading-none"
						style={{ color: theme.colors.warning }}
					>
						●
					</span>
				) : hasError ? (
					<AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.error }} />
				) : (
					<Check className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.success }} />
				)}
				<span className="shrink-0 font-medium">
					{hasRunning ? 'Using' : 'Used'} {count} {count === 1 ? 'tool' : 'tools'}
				</span>
				<span aria-hidden="true" style={{ color: theme.colors.textDim }}>
					·
				</span>
				<span className="truncate" style={{ color: theme.colors.textDim }}>
					{distinct.join(', ')}
				</span>
			</button>
		</div>
	);
});
