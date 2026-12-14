/**
 * The quiet mark beside the Global Statistics heading in About Maestro, shown
 * when the lifetime totals leave out (or hold only the last known numbers of)
 * agents on other computers. The names are in the mark's tooltip, so the line
 * stays one line. (The first-use date is on the ticket's stub.)
 */

import { AlertTriangle } from 'lucide-react';
import type { GlobalAgentStats } from '../../shared/types';

interface GlobalStatsMetaProps {
	stats: GlobalAgentStats | null;
	/** The mark's colour while the agents are only partly counted. */
	color: string;
	/** Its colour when some agents are not counted at all. */
	warningColor: string;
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

export function GlobalStatsMeta({ stats, color, warningColor }: GlobalStatsMetaProps) {
	const tooltip = uncountedTooltip(stats);
	if (!tooltip) return null;
	const notCounted = (stats?.uncounted?.notCounted.length ?? 0) > 0;
	return (
		<span
			className="ml-auto flex items-center gap-1 shrink-0 text-xs"
			title={tooltip}
			style={{ color: notCounted ? warningColor : color }}
			data-testid="global-stats-uncounted"
		>
			<AlertTriangle className="w-3 h-3" />
			{notCounted ? 'Some agents not counted' : 'Partly counted'}
		</span>
	);
}
