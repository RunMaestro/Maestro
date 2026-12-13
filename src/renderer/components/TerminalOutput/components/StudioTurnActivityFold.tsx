import { memo, useMemo, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronRight, Sparkles } from 'lucide-react';
import type { LogEntry, Theme } from '../../../types';
import { summarizeTurnActivity } from '../utils/toolPresentation';

interface StudioTurnActivityFoldProps {
	theme: Theme;
	/** Consecutive thinking + tool entries belonging to this activity run. */
	logs: LogEntry[];
	/** True while the turn that owns this activity block is still running. */
	isRunning: boolean;
	/** Optional turn duration (ms) for settled summaries ("Worked for 18s"). */
	durationMs?: number;
	/** Rendered activity rows inside this fold. */
	children: ReactNode;
}

/**
 * Unified turn-level activity fold for Studio threads.
 *
 * Groups consecutive thinking + tool steps between a user prompt and the
 * assistant's final reply behind one quiet header ("Worked for 18s · Read 2
 * files · Edited calc.js"):
 * - Open while the turn is live so you can watch steps unfold along a thin
 *   vertical timeline rail.
 * - Auto-collapses once the turn finishes (unless a step failed, or the user
 *   explicitly opened it).
 */
export const StudioTurnActivityFold = memo(function StudioTurnActivityFold({
	theme,
	logs,
	isRunning,
	durationMs,
	children,
}: StudioTurnActivityFoldProps) {
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);

	const summary = useMemo(
		() => summarizeTurnActivity(logs, { isTurnRunning: isRunning, durationMs }),
		[logs, isRunning, durationMs]
	);

	const defaultOpen = summary.hasRunning || summary.failedCount > 0;
	const open = manualOpen !== null ? manualOpen : defaultOpen;

	return (
		<details
			open={open}
			onToggle={(e) => {
				const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
				if (nextOpen !== open) setManualOpen(nextOpen);
			}}
			className="px-3 sm:px-6"
			data-studio-turn-activity
			data-open={open || undefined}
			data-running={summary.hasRunning || undefined}
			data-has-error={summary.failedCount > 0 || undefined}
		>
			<summary
				onClick={(e) => {
					e.preventDefault();
					setManualOpen(!open);
				}}
				data-studio-turn-activity-toggle
				className="group/turn inline-flex items-center gap-1.5 py-1 px-1.5 -mx-1.5 rounded-md text-xs-plus text-left transition-colors min-w-0 max-w-full cursor-pointer list-none"
			>
				{summary.failedCount > 0 && !summary.hasRunning ? (
					<AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.error }} />
				) : (
					<Sparkles
						className={`w-3.5 h-3.5 shrink-0 ${summary.hasRunning ? 'animate-pulse' : ''}`}
						style={{ color: summary.hasRunning ? theme.colors.accent : theme.colors.textDim }}
					/>
				)}
				<span
					className={`truncate ${summary.hasRunning && !open ? 'studio-shimmer font-medium' : ''}`}
					data-studio-turn-activity-label
				>
					{open && summary.hasRunning
						? summary.onlyThinking
							? 'Thinking'
							: `${summary.stepCount} steps`
						: summary.label}
				</span>
				{summary.facts.length > 0 && (
					<span
						className="text-2xs font-medium shrink-0 tabular-nums"
						style={{ color: theme.colors.error }}
					>
						<span aria-hidden="true">· </span>
						{summary.facts.join(' · ')}
					</span>
				)}
				<ChevronRight
					className="w-3.5 h-3.5 shrink-0 transition-transform"
					data-studio-turn-chevron
					style={{
						color: theme.colors.textDim,
						transform: open ? 'rotate(90deg)' : undefined,
					}}
				/>
			</summary>
			<div className="mt-1 mb-1 pl-3 ml-1.5 border-l" data-studio-timeline>
				{children}
			</div>
		</details>
	);
});
