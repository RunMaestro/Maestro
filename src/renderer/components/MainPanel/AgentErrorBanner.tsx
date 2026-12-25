import React from 'react';
import { AlertCircle, X } from 'lucide-react';
import { GhostIconButton } from '../ui/GhostIconButton';
import type { AgentError, Theme } from '../../types';
import { getStatusForeground } from '../../../shared/colorContrast';
import { inlineErrorText, withoutResendAdvice } from '../../../shared/failureScreen';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { agentErrorCause } from '../../utils/agentErrorReport';

interface AgentErrorBannerProps {
	error: AgentError;
	theme: Theme;
	/** The auto-retry is going to send the failed message itself. */
	retrying?: boolean;
	onShowDetails?: () => void;
	onClear?: () => void;
	/** Sends the failed message again. */
	onRetry?: () => void;
	/** The login expired: opens the sign-in. */
	onSignIn?: () => void;
}

export const AgentErrorBanner = React.memo(function AgentErrorBanner({
	error,
	theme,
	retrying = false,
	onShowDetails,
	onClear,
	onRetry,
	onSignIn,
}: AgentErrorBannerProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const message = studio ? agentErrorCause(error) : error.message;
	// A banner is two lines at most. The full message and the agent's last
	// screen live behind View Details (the agent error modal).
	const text = inlineErrorText(
		retrying ? `${withoutResendAdvice(message)} Maestro is retrying it for you.` : message
	);
	// The one action that gets the thread going again leads; details stay beside it.
	const fix = onSignIn
		? { label: 'Sign in', onClick: onSignIn }
		: onRetry
			? { label: 'Try Again', onClick: onRetry }
			: null;
	const filled = {
		backgroundColor: theme.colors.error,
		color: getStatusForeground(theme.colors, 'error'),
	};
	const outlined = { borderColor: theme.colors.error, color: theme.colors.error };
	return (
		<div
			className="flex items-center gap-3 px-4 py-2 border-b shrink-0"
			data-agent-error-bar
			style={{
				backgroundColor: theme.colors.error + '15',
				borderColor: theme.colors.error + '40',
			}}
		>
			<AlertCircle className="w-4 h-4 shrink-0" style={{ color: theme.colors.error }} />
			<div className="flex-1 min-w-0">
				<span
					className="text-sm font-medium line-clamp-2 break-words"
					style={{ color: theme.colors.error }}
					title={text}
				>
					{text}
				</span>
			</div>
			<div className="flex items-center gap-2 shrink-0">
				{fix && (
					<button
						type="button"
						onClick={fix.onClick}
						className="px-2 py-1 text-xs font-medium rounded hover:opacity-80 transition-opacity"
						style={filled}
					>
						{fix.label}
					</button>
				)}
				{onShowDetails && (
					<button
						onClick={() => onShowDetails()}
						className={`px-2 py-1 text-xs font-medium rounded hover:opacity-80 transition-opacity${
							fix ? ' border' : ''
						}`}
						style={fix ? outlined : filled}
					>
						View Details
					</button>
				)}
				{onClear && error.recoverable && (
					<GhostIconButton onClick={onClear} title="Dismiss error">
						<X className="w-4 h-4" style={{ color: theme.colors.error }} />
					</GhostIconButton>
				)}
			</div>
		</div>
	);
});
