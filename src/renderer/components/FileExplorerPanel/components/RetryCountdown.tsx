import { Clock, RotateCw } from 'lucide-react';

import { useCountdown } from '../../../hooks/ui/useCountdown';
import type { Theme } from '../../../types';
import { CountdownBar } from '../../ui/CountdownBar';

interface RetryCountdownProps {
	retryAt: number;
	/** Epoch ms the wait began, so a panel reopened partway through draws the share left. */
	retryArmedAt?: number;
	theme: Theme;
	onRetryNow: () => void;
}

export function RetryCountdown({ retryAt, retryArmedAt, theme, onRetryNow }: RetryCountdownProps) {
	const secondsLeft = Math.ceil((useCountdown(retryAt) ?? 0) / 1000);

	return (
		<div className="flex flex-col items-center gap-2 mt-3">
			<div className="flex items-center gap-1.5 text-xs" style={{ color: theme.colors.textDim }}>
				<Clock className="w-3.5 h-3.5" />
				<span>Retrying in {secondsLeft}s...</span>
			</div>
			<CountdownBar
				endsAt={retryAt}
				startsAt={retryArmedAt}
				theme={theme}
				className="max-w-[160px]"
			/>
			<button
				onClick={onRetryNow}
				className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
				style={{ color: theme.colors.accent }}
			>
				<RotateCw className="w-3.5 h-3.5" />
				Retry Now
			</button>
		</div>
	);
}
