/**
 * CueErrorBanner - the red strip a Cue tab shows when a read failed, with a
 * Retry. Shared by the Dashboard, the Pipeline List and the Pipeline Graph, so
 * a failed read never passes for an empty fleet on any of them.
 */

import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../../types';

export interface CueErrorBannerProps {
	theme: Theme;
	message: string;
	onRetry: () => void;
	className?: string;
}

export function CueErrorBanner({ theme, message, onRetry, className = '' }: CueErrorBannerProps) {
	return (
		<div
			role="alert"
			className={`flex items-center gap-2 px-3 py-2 rounded-md text-xs ${className}`}
			style={{
				backgroundColor: `${theme.colors.error}15`,
				border: `1px solid ${theme.colors.error}40`,
				color: theme.colors.error,
			}}
		>
			<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
			<span className="flex-1">{message}</span>
			<button
				type="button"
				onClick={onRetry}
				className="px-2 py-0.5 rounded text-xs hover:opacity-80"
				style={{ color: theme.colors.textMain }}
			>
				Retry
			</button>
		</div>
	);
}
