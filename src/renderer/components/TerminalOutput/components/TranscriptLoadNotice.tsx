import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../../../types';

interface TranscriptLoadNoticeProps {
	theme: Theme;
	/** Why the tab's stored transcript could not be read. */
	reason: string;
	onRetry: () => void;
}

/** Says that a tab's earlier messages were not read, so the pane never passes for an empty chat. */
export function TranscriptLoadNotice({ theme, reason, onRetry }: TranscriptLoadNoticeProps) {
	return (
		<div
			role="alert"
			className="m-3 flex items-center gap-3 rounded-lg border px-3 py-2 text-sm"
			style={{ borderColor: theme.colors.error, color: theme.colors.textMain }}
		>
			<AlertTriangle className="h-4 w-4 shrink-0" style={{ color: theme.colors.error }} />
			<div className="min-w-0 flex-1">
				<div className="font-medium">The earlier messages of this tab could not be loaded</div>
				<div className="select-text break-words" style={{ color: theme.colors.textDim }}>
					{reason}
				</div>
			</div>
			<button
				type="button"
				className="shrink-0 whitespace-nowrap rounded-lg px-3 py-1"
				style={{ color: theme.colors.accent }}
				onClick={onRetry}
			>
				Retry
			</button>
		</div>
	);
}
