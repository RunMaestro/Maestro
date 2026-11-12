import { memo } from 'react';
import { RotateCcw, Check } from 'lucide-react';
import type { Theme } from '../../types';
import { AutoRunNoticeBanner } from './AutoRunNoticeBanner';

export interface AutoRunPlanUpdatedBannerProps {
	theme: Theme;
	/** Replace the draft with the Plan Doc the run wrote. */
	onReload: () => void;
	/** Keep the draft. Saving it then overwrites the run's version. */
	onKeepMine: () => void;
}

/**
 * Shown when a goal run rewrites its Plan Doc while the editor holds unsaved
 * edits. The draft is never overwritten silently: the human picks which
 * version wins. The run reads the file at its next iteration boundary, so
 * "Keep mine" only takes effect once the draft is saved.
 */
export const AutoRunPlanUpdatedBanner = memo(function AutoRunPlanUpdatedBanner({
	theme,
	onReload,
	onKeepMine,
}: AutoRunPlanUpdatedBannerProps) {
	const buttonClass =
		'flex items-center gap-1.5 px-2 py-1 rounded text-2xs font-medium transition-colors hover:opacity-80';
	return (
		<AutoRunNoticeBanner
			theme={theme}
			severity="warning"
			title="Plan updated by the run"
			actions={
				<>
					<button
						type="button"
						onClick={onReload}
						className={buttonClass}
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						title="Discard your unsaved edits and load the run's version"
					>
						<RotateCcw className="w-3 h-3" />
						Reload
					</button>
					<button
						type="button"
						onClick={onKeepMine}
						className={`${buttonClass} border`}
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
						title="Keep your edits. Save to hand them to the next iteration"
					>
						<Check className="w-3 h-3" />
						Keep mine
					</button>
				</>
			}
		>
			The run wrote a new version of this Plan Doc while you were editing. Your unsaved edits are
			still here.
		</AutoRunNoticeBanner>
	);
});
