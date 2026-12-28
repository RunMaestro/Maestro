import { memo } from 'react';
import { ShieldAlert } from 'lucide-react';
import { formatCountNoun } from '../../../shared/formatters';
import type { Theme } from '../../types';
import { openUiSurface } from '../../utils/openUiSurface';

interface CueDecisionIndicatorProps {
	theme: Theme;
	/** From `useCueDecisionCount()`. Nothing is drawn at zero. */
	count: number;
}

/**
 * The shield in the Left Bar header while Cue holds something for the user: an
 * event the prompt-injection screen stopped, or a held run. It stays until
 * each item is allowed, dismissed, or resolved, whatever the notification
 * settings are, and a click opens the list they wait in.
 */
export const CueDecisionIndicator = memo(function CueDecisionIndicator({
	theme,
	count,
}: CueDecisionIndicatorProps) {
	if (count === 0) return null;
	const label = `Cue: ${formatCountNoun(count, 'item')} waiting for your decision`;
	return (
		<button
			type="button"
			data-testid="cue-decision-indicator"
			onClick={() => openUiSurface({ surface: 'cue', tab: 'dashboard' })}
			className="flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0 hover:bg-white/10 transition-colors"
			style={{ color: theme.colors.warning }}
			title={`${label}. Click to open the Cue Dashboard.`}
			aria-label={label}
		>
			<ShieldAlert className="w-3.5 h-3.5 shrink-0" />
			{count > 99 ? '99+' : count}
		</button>
	);
});
