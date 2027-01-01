import { Children, memo, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ChevronRight, X } from 'lucide-react';
import type { LogEntry } from '../../../types';
import { summarizeTurnActivity, toolStepStatus } from '../utils/toolPresentation';

interface StudioTurnActivityFoldProps {
	/** Consecutive thinking + tool entries belonging to this activity run. */
	logs: LogEntry[];
	/** True while the turn that owns this activity block is still running. */
	isRunning: boolean;
	/** Optional turn duration (ms) for settled summaries ("Worked for 18s"). */
	durationMs?: number;
	/** The fold just opened or closed, and the page has its rows in their new places. */
	onToggled?: () => void;
	/** The ids of the steps a closed fold shows, which must not be left an empty box. */
	onPeek?: (logIds: string[]) => void;
	/** One rendered row per entry in `logs`, in the same order. */
	children: ReactNode;
}

/**
 * The steps between a message and its answer, as one quiet line that opens to
 * every step. While the turn runs the fold still shows two of them: the call
 * running now, and the last one that failed. Neither needs a person, so neither
 * takes a color.
 */
export const StudioTurnActivityFold = memo(function StudioTurnActivityFold({
	logs,
	isRunning,
	durationMs,
	onToggled,
	onPeek,
	children,
}: StudioTurnActivityFoldProps) {
	const [open, setOpen] = useState(false);
	const summary = useMemo(
		() => summarizeTurnActivity(logs, { isTurnRunning: isRunning, durationMs }),
		[logs, isRunning, durationMs]
	);
	const statuses = logs.map((log) =>
		log.metadata?.toolState?.interrupted ? 'stopped' : toolStepStatus(log)
	);
	// Once the turn has ended, its answer speaks for it, or the notice at the message box.
	const peeks = summary.hasRunning
		? [
				Math.max(statuses.lastIndexOf('failed'), statuses.lastIndexOf('error')),
				statuses.lastIndexOf('running'),
			]
		: [];
	const peekedIds = open ? '' : peeks.flatMap((index) => logs[index]?.id ?? []).join('\n');
	useLayoutEffect(() => {
		if (peekedIds) onPeek?.(peekedIds.split('\n'));
	}, [peekedIds, onPeek]);
	const rows = Children.toArray(children);
	// Edits are what the reader must know of; reads and searches are only steps.
	const steps = [
		`${summary.stepCount} ${summary.stepCount === 1 ? 'step' : 'steps'}`,
		summary.edited,
	]
		.filter(Boolean)
		.join(', ');

	return (
		<div data-studio-turn-activity data-running={summary.hasRunning || undefined}>
			{/* A real disclosure: Find in chat opens it to reach a match inside. */}
			<details
				open={open}
				onToggle={(event) => {
					const next = event.currentTarget.open;
					// Committed first: the steps a closed fold still shows move with it.
					flushSync(() => setOpen(next));
					onToggled?.();
				}}
			>
				<summary data-studio-turn-activity-toggle>
					<span className="truncate" data-studio-turn-activity-label>
						{summary.hasRunning ? (summary.onlyThinking ? 'Thinking' : steps) : summary.label}
					</span>
					{/* While it runs, one failure is the row below; only more than one needs a count. */}
					{summary.failedCount > (summary.hasRunning && !open ? 1 : 0) && (
						<span className="shrink-0" data-studio-turn-failed>
							<X size={14} strokeWidth={3} data-studio-failed-mark aria-hidden="true" />
							{summary.facts.join(', ')}
						</span>
					)}
					<ChevronRight size={14} data-studio-turn-chevron aria-hidden="true" />
				</summary>
				<div data-studio-timeline>
					{open ? rows : rows.filter((_, index) => !peeks.includes(index))}
				</div>
			</details>
			{!open && <div data-studio-timeline>{rows.filter((_, index) => peeks.includes(index))}</div>}
		</div>
	);
});
