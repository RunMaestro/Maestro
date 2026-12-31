/**
 * RunPace - how long a live Cue run has gone, against how long its completed
 * runs usually take. It is a pace, never a percent done: nothing in a run says
 * how much is left, so past the usual time the bar turns to the warning color
 * and marks where usual was, rather than sitting full.
 */

import type { Theme } from '../../types';
import type { CueTypicalRuntime } from '../../../shared/cue/run-story';
import { formatDuration, formatElapsed } from './cueModalUtils';

interface RunPaceProps {
	startedAt: string;
	typical: CueTypicalRuntime | null;
	theme: Theme;
}

export function RunPace({ startedAt, typical, theme }: RunPaceProps) {
	const elapsed = formatElapsed(startedAt);
	if (!typical || typical.medianMs <= 0) {
		return (
			<span className="text-xs font-mono flex-shrink-0" style={{ color: theme.colors.textDim }}>
				{elapsed}
			</span>
		);
	}

	const elapsedMs = Math.max(0, Date.now() - Date.parse(startedAt)) || 0;
	const ratio = elapsedMs / typical.medianMs;
	const over = ratio > 1;
	const color = over ? theme.colors.warning : theme.colors.accent;
	return (
		<div
			className="flex-shrink-0 sm:w-52"
			title={`Median of the last ${typical.runs} completed runs`}
			data-testid="cue-run-pace"
			data-over={over}
		>
			<div
				className="text-xs font-mono text-right whitespace-nowrap"
				style={{ color: over ? theme.colors.warning : theme.colors.textDim }}
			>
				{elapsed}
				<span className="hidden sm:inline"> · usually {formatDuration(typical.medianMs)}</span>
			</div>
			<div
				className="hidden sm:block relative h-1 mt-1 rounded-full"
				style={{ backgroundColor: theme.colors.border }}
				aria-hidden
			>
				<div
					className="h-full rounded-full"
					style={{ width: `${Math.min(1, ratio) * 100}%`, backgroundColor: color }}
				/>
				{over && (
					<div
						className="absolute -top-0.5 h-2 w-0.5"
						style={{ left: `${100 / ratio}%`, backgroundColor: theme.colors.textMain }}
					/>
				)}
			</div>
		</div>
	);
}
