/**
 * The quiet line beside the Global Statistics heading in About Maestro: the day
 * Maestro was first used on this computer, and a mark when the lifetime totals
 * leave out (or hold only the last known numbers of) agents on other computers.
 * The names are in the mark's tooltip, so the line stays one line.
 */

import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../types';
import type { GlobalAgentStats } from '../../shared/types';
import { toLocalYmd } from '../../shared/localDay';

interface GlobalStatsMetaProps {
	theme: Theme;
	stats: GlobalAgentStats | null;
}

/** The tooltip that names the agents the totals do not fully count, or null when none. */
export function uncountedTooltip(stats: GlobalAgentStats | null): string | null {
	const uncounted = stats?.uncounted;
	if (!uncounted) return null;
	const parts: string[] = [];
	if (uncounted.notCounted.length > 0) {
		parts.push(`Not counted, their computer did not answer: ${uncounted.notCounted.join(', ')}`);
	}
	if (uncounted.lastKnown.length > 0) {
		parts.push(
			`Last known numbers, their computer did not answer: ${uncounted.lastKnown.join(', ')}`
		);
	}
	if (uncounted.pending.length > 0) {
		parts.push(`Still counting: ${uncounted.pending.join(', ')}`);
	}
	return parts.length > 0 ? parts.join('\n') : null;
}

export function GlobalStatsMeta({ theme, stats }: GlobalStatsMetaProps) {
	const tooltip = uncountedTooltip(stats);
	const firstUsedMs = stats?.firstUsedMs;
	if (firstUsedMs === undefined && !tooltip) return null;
	const notCounted = (stats?.uncounted?.notCounted.length ?? 0) > 0;
	return (
		<span
			className="ml-auto flex items-center gap-1.5 text-xs truncate"
			style={{ color: theme.colors.textDim }}
		>
			{firstUsedMs !== undefined && <span>Using Maestro since {toLocalYmd(firstUsedMs)}</span>}
			{tooltip && (
				<span
					className="flex items-center gap-1 shrink-0"
					title={tooltip}
					style={{ color: notCounted ? theme.colors.warning : theme.colors.textDim }}
				>
					<AlertTriangle className="w-3 h-3" />
					{notCounted ? 'Some agents not counted' : 'Partly counted'}
				</span>
			)}
		</span>
	);
}
