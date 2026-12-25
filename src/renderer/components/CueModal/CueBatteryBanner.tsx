/**
 * CueBatteryBanner - what Cue keeps waiting for power, at the top of the
 * Dashboard: the reason, then one line per held subscription. Draws nothing
 * while nothing waits.
 */

import { useMemo } from 'react';
import { BatteryCharging } from 'lucide-react';
import type { Theme } from '../../types';
import { describeCueBatteryHeld } from '../../../shared/cue/battery-hold';
import type { CueSessionStatus } from '../../../shared/cue/contracts';
import { formatCountNoun, formatRelativeTime } from '../../../shared/formatters';
import { CueStatusBanner } from './shared';

export interface CueBatteryBannerProps {
	theme: Theme;
	sessions: readonly CueSessionStatus[];
}

export function CueBatteryBanner({ theme, sessions }: CueBatteryBannerProps) {
	const held = useMemo(
		() => sessions.flatMap((s) => s.batteryHeld ?? []).sort((a, b) => a.heldSince - b.heldSince),
		[sessions]
	);
	if (held.length === 0) return null;
	return (
		<CueStatusBanner
			theme={theme}
			tone="accent"
			icon={<BatteryCharging className="w-3.5 h-3.5" />}
			className="select-text"
			testId="cue-battery-held-notice"
		>
			<div>
				{formatCountNoun(held.length, 'subscription')} held. {held[0].reason}
			</div>
			<ul className="mt-1 space-y-0.5 max-h-32 overflow-y-auto">
				{held.map((h) => (
					<li key={`${h.sessionId}:${h.subscriptionName}`} style={{ color: theme.colors.textDim }}>
						<span style={{ color: theme.colors.textMain }}>{h.subscriptionName}</span> (
						{h.sessionName}): {describeCueBatteryHeld(h)}, first held{' '}
						{formatRelativeTime(h.heldSince)}
					</li>
				))}
			</ul>
		</CueStatusBanner>
	);
}
