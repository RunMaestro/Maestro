import type { Theme } from '../../../types';
import { formatAgentName } from './wizardHelpers';

export interface StreamingResponseBubbleProps {
	theme: Theme;
	agentName: string;
	streamingText: string;
}

export function StreamingResponseBubble({
	theme,
	agentName,
	streamingText,
}: StreamingResponseBubbleProps): JSX.Element {
	return (
		<div className="flex justify-start mb-4" data-testid="wizard-streaming-response">
			<div
				className="max-w-[80%] rounded-lg rounded-bl-none px-4 py-3"
				style={{ backgroundColor: theme.colors.bgActivity }}
			>
				<div className="text-xs font-medium mb-2" style={{ color: theme.colors.accent }}>
					{formatAgentName(agentName)}
				</div>
				<div
					className="text-sm whitespace-pre-wrap"
					style={{ color: theme.colors.textMain }}
					data-testid="streaming-response-text"
				>
					{streamingText}
					<span className="animate-pulse" data-testid="streaming-cursor">
						▊
					</span>
				</div>
			</div>
		</div>
	);
}
