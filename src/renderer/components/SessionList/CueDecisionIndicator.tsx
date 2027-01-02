import { memo } from 'react';
import { ShieldAlert } from 'lucide-react';
import { formatCountNoun } from '../../../shared/formatters';
import type { Theme } from '../../types';
import { openUiSurface } from '../../utils/openUiSurface';
import { CornerCountBadge } from '../ui/CornerCountBadge';

interface CueDecisionIndicatorProps {
	theme: Theme;
	/** From `useCueDecisionCount()`. Nothing is drawn at zero. */
	count: number;
	/** The box around the icon, sized by the surface it sits on. */
	className: string;
}

/**
 * The shield among the Left Bar's status icons while Cue holds something for the user: an
 * event the prompt-injection screen stopped, or a held run. It stays until
 * each item is allowed, dismissed, or resolved, and a click opens the list they
 * wait in. Never put it behind a notification setting: with those off it is the
 * only sign.
 */
export const CueDecisionIndicator = memo(function CueDecisionIndicator({
	theme,
	count,
	className,
}: CueDecisionIndicatorProps) {
	if (count === 0) return null;
	const label = `Cue: ${formatCountNoun(count, 'item')} waiting for your decision`;
	return (
		<button
			type="button"
			data-testid="cue-decision-indicator"
			onClick={() => openUiSurface({ surface: 'cue', tab: 'dashboard' })}
			className={className}
			style={{ color: theme.colors.warning }}
			title={`${label}. Click to open the Cue Dashboard.`}
			aria-label={label}
		>
			<span className="relative flex">
				<ShieldAlert className="w-3.5 h-3.5" strokeWidth={2.3} aria-hidden="true" />
				{/* Raised so the shield's mark stays in view. */}
				<CornerCountBadge
					count={count}
					theme={theme}
					color={theme.colors.warning}
					ariaLabel={label}
					className="-translate-y-1.5"
				/>
			</span>
		</button>
	);
});
