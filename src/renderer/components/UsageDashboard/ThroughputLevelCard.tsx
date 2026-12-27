/**
 * ThroughputLevelCard - where the whole fleet sits on the throughput scale
 * (Humming, Solo, Quartet, Symphony...; see `shared/throughputLevels.ts`).
 *
 * The level comes from the best clock hour on record, all time, so it never
 * drops when the dashboard range changes. The best day sits beside it as the
 * sustained figure, and the selected range's own best hour below, for comparing
 * a week against the record.
 *
 * The track has one equal segment per level rather than a true axis: the rungs
 * run from 5 to 80,000, and on any real scale the first five would touch.
 */

import { memo } from 'react';
import { format } from 'date-fns';
import { Music } from 'lucide-react';
import type { Theme } from '../../types';
import type { TokenSpeedSummary } from '../../../shared/tokenSpeed';
import {
	THROUGHPUT_LEVELS,
	nextThroughputLevel,
	throughputSegmentFills,
	type ThroughputMark,
} from '../../../shared/throughputLevels';
import {
	formatCount,
	formatTokensCompact,
	formatTokensPerSecond,
} from '../../../shared/formatters';
import { HelpHoverIcon } from '../ui/HelpHoverIcon';

interface ThroughputLevelCardProps {
	speed: TokenSpeedSummary;
	theme: Theme;
}

const HELP_LABEL = (
	<span>
		Output tokens from <strong>all agents together</strong>, divided by a full clock hour. Your best
		hour sets the level.
		<br />
		<br />
		One agent streaming nonstop produces about 80 tokens per second, so each level is a number of
		players: a Quartet is 4 agents at full speed. Run more agents in parallel to climb.
	</span>
);

function describeMark(mark: ThroughputMark, dateFormat: string): string {
	return `${formatTokensPerSecond(mark.outputTps)} tok/s${mark.level ? ` (${mark.level})` : ''}, ${format(mark.startMs, dateFormat)}`;
}

export const ThroughputLevelCard = memo(function ThroughputLevelCard({
	speed,
	theme,
}: ThroughputLevelCardProps) {
	const { bestHour, bestDay } = speed.allTimeThroughput;
	if (!bestHour) return null;

	const fills = throughputSegmentFills(bestHour.outputTps);
	const next = nextThroughputLevel(bestHour.outputTps);
	const rangeHour = speed.throughput.bestHour;
	const level = bestHour.level ?? 'Warming up';

	return (
		<div
			className="p-4 rounded-lg"
			style={{ backgroundColor: theme.colors.bgMain }}
			data-testid="throughput-level-card"
			role="figure"
			aria-label={`Throughput level, all time: ${level}, ${formatTokensPerSecond(bestHour.outputTps)} output tokens per second in the best hour`}
		>
			<div className="flex items-center gap-2 mb-3">
				<Music className="w-4 h-4" style={{ color: theme.colors.accent }} aria-hidden="true" />
				<h3 className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
					Throughput Level
				</h3>
				<span
					className="text-2xs px-1 rounded"
					style={{ color: theme.colors.textDim, border: `1px solid ${theme.colors.border}` }}
				>
					all time
				</span>
				<HelpHoverIcon
					theme={theme}
					label={HELP_LABEL}
					ariaLabel="How the throughput level is measured"
					iconClassName="w-3.5 h-3.5"
					padding="p-0.5"
					testId="throughput-level-info"
				/>
			</div>

			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-4">
				<span
					className="text-2xl font-bold"
					style={{ color: theme.colors.textMain }}
					data-testid="throughput-level-name"
				>
					{level}
				</span>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					best hour {formatTokensPerSecond(bestHour.outputTps)} tok/s,{' '}
					{format(bestHour.startMs, 'MMM d, yyyy, h a')}
				</span>
			</div>

			<div className="flex gap-1 mb-3" data-testid="throughput-level-track">
				{THROUGHPUT_LEVELS.map((rung, i) => {
					const reached = fills[i] === 1;
					return (
						<div
							key={rung.name}
							className="flex-1 min-w-0"
							title={`${rung.name}: ${formatCount(rung.minTps)} tok/s, ${rung.description}`}
						>
							<div
								className="h-2.5 rounded-sm overflow-hidden"
								style={{ backgroundColor: theme.colors.border }}
							>
								<div
									className="h-full"
									style={{ width: `${fills[i] * 100}%`, backgroundColor: theme.colors.accent }}
									data-testid="throughput-level-fill"
								/>
							</div>
							{/* Nine names do not fit a phone; the title and the Next line still name them. */}
							<div
								className="hidden md:block mt-1 text-2xs text-center leading-tight"
								style={{
									color: rung.name === bestHour.level ? theme.colors.accent : theme.colors.textDim,
									opacity: reached ? 1 : 0.7,
								}}
								aria-hidden="true"
							>
								{rung.name}
							</div>
						</div>
					);
				})}
			</div>

			<div className="text-xs space-y-0.5" style={{ color: theme.colors.textDim }}>
				{next && (
					<div data-testid="throughput-level-next">
						Next: {next.name} at {formatCount(next.minTps)} tok/s (
						{formatTokensCompact(next.minTps * 3600)} output tokens in one hour)
					</div>
				)}
				{bestDay && (
					<div data-testid="throughput-best-day">
						Best day, averaged over 24 hours: {describeMark(bestDay, 'MMM d, yyyy')}
					</div>
				)}
				{rangeHour && rangeHour.startMs !== bestHour.startMs && (
					<div data-testid="throughput-range-hour">
						Best hour in this range: {describeMark(rangeHour, 'MMM d, h a')}
					</div>
				)}
			</div>
		</div>
	);
});
