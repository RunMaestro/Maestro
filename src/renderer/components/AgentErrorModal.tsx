/**
 * AgentErrorModal - Displays agent errors with recovery options
 *
 * This modal appears when an agent encounters an error such as:
 * - Authentication failure
 * - Token/context exhaustion
 * - Rate limiting
 * - Network errors
 * - Agent crashes
 *
 * The modal provides:
 * - Clear error description with type indicator
 * - Collapsible JSON details viewer for structured error data
 * - Recovery action buttons (re-authenticate, start new session, retry, etc.)
 * - Dismiss option for non-critical errors
 * - Auto-focus on primary recovery action
 */

import React, { useRef, useMemo, useState } from 'react';
import { RefreshCw, ChevronDown, ChevronRight, Code2, ArrowRight, Terminal } from 'lucide-react';
import type { Theme, AgentError } from '../types';
import { getErrorIcon } from './agentErrorIcons';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { CollapsibleJsonViewer } from './CollapsibleJsonViewer';
import { QuotaLimitEvidence } from './ui/QuotaLimitEvidence';
import { parseQuotaLimitDetail } from '../../shared/quotaLimitDetail';
import { withoutFailureScreen } from '../../shared/failureScreen';
import { CopyIconButton } from './ui/CopyIconButton';
import { getErrorTitleForType } from '../hooks/agent/internal/helpers/errorTitles';
import { formatAgentErrorReport } from '../utils/agentErrorReport';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { StudioFailureDetails } from './StudioFailureDetails';
import { retryFailedMessageNow } from '../services/failedMessageRetry';
import { useModalStore } from '../stores/modalStore';

/**
 * Props for recovery action buttons
 */
export interface RecoveryAction {
	id: string;
	label: string;
	description?: string;
	primary?: boolean;
	icon?: React.ReactNode;
	onClick: () => void;
}

interface AgentErrorModalProps {
	theme: Theme;
	error: AgentError;
	agentName?: string;
	sessionName?: string;
	recoveryActions: RecoveryAction[];
	onDismiss: () => void;
	/** Whether the error can be dismissed (vs. requiring action) */
	dismissible?: boolean;
	/**
	 * When provided, renders a "Jump to failing tab" button that switches the
	 * Left Bar selection to the failing agent and activates the failing tab.
	 * Should be undefined when the user is already viewing that tab, or when
	 * the error is historical (the user already navigated to view it).
	 */
	onJumpToAgent?: () => void;
	/** The last command the failed turn ran. */
	lastCommand?: string;
}

/**
 * Get the error color based on recoverability
 */
function getErrorColor(error: AgentError, theme: Theme): string {
	if (!error.recoverable) {
		return theme.colors.error;
	}
	// Use warning color for recoverable errors
	return theme.colors.warning;
}

export function AgentErrorModal({
	theme,
	error,
	agentName,
	sessionName,
	recoveryActions,
	onDismiss,
	dismissible = true,
	onJumpToAgent,
	lastCommand,
}: AgentErrorModalProps) {
	const primaryButtonRef = useRef<HTMLButtonElement>(null);
	const [showJsonDetails, setShowJsonDetails] = useState(false);
	const [showScreen, setShowScreen] = useState(true);

	// Find the primary recovery action for initial focus
	const primaryAction = useMemo(
		() => recoveryActions.find((a) => a.primary) || recoveryActions[0],
		[recoveryActions]
	);

	// Check if we have JSON details to show
	const hasJsonDetails = error.parsedJson !== undefined;

	// The agent's last terminal screen: evidence too big for any inline surface,
	// so this modal is the one place it is shown.
	const failureScreen = error.failureScreen;

	// Readable form of the provider's quota payload, when it sent one.
	const quotaDetail = useMemo(() => parseQuotaLimitDetail(error.parsedJson), [error.parsedJson]);

	const errorColor = getErrorColor(error, theme);
	const errorIcon = getErrorIcon(error.type);
	const studio = useSettingsStore(selectStudioEnabled);
	const errorTitle =
		studio && error.type === 'agent_crashed'
			? `${getAgentDisplayName(error.agentId)} stopped`
			: studio && error.type === 'auth_expired'
				? `Sign in to ${getAgentDisplayName(error.agentId)}`
				: getErrorTitleForType(error.type);
	// The same recovery the bar above the thread offers, under the same names.
	const studioActions = [...recoveryActions].reverse().map((action) => {
		if (action.id === 'authenticate') return { ...action, label: 'Sign in' };
		if (action.id !== 'restart-agent' && action.id !== 'retry') return action;
		return {
			...action,
			label: 'Try Again',
			description: 'Send the message that failed again',
			onClick: () => {
				useModalStore.getState().closeModal('agentError');
				retryFailedMessageNow();
			},
		};
	});
	const copyReport = () => formatAgentErrorReport(error, { agentName, sessionName });

	return (
		<Modal
			theme={theme}
			title={errorTitle}
			priority={MODAL_PRIORITIES.AGENT_ERROR}
			onClose={onDismiss}
			width={(hasJsonDetails && showJsonDetails) || (failureScreen && showScreen) ? 640 : 480}
			zIndex={10001}
			showCloseButton={dismissible}
			headerIcon={<span style={{ color: errorColor }}>{errorIcon}</span>}
			initialFocusRef={primaryButtonRef}
			footer={
				studio ? (
					<div data-studio-failure-actions>
						{dismissible && (
							<button type="button" onClick={onDismiss} style={{ color: theme.colors.textMain }}>
								Dismiss
							</button>
						)}
						{studioActions.map((action) => (
							<button
								key={action.id}
								ref={action.primary ? primaryButtonRef : undefined}
								type="button"
								data-dialog-action={action.primary ? 'primary' : undefined}
								title={action.description}
								onClick={action.onClick}
								style={
									action.primary
										? {
												backgroundColor: theme.colors.accent,
												color: theme.colors.accentForeground,
											}
										: { color: theme.colors.textMain }
								}
							>
								{action.label}
							</button>
						))}
					</div>
				) : undefined
			}
		>
			{/* Error Details */}
			<div className="space-y-4">
				{/* Agent and session context */}
				{(agentName || sessionName || onJumpToAgent) && (
					<div className="flex items-center gap-2 text-xs" style={{ color: theme.colors.textDim }}>
						{(agentName || sessionName) && (
							<div className="min-w-0 truncate">
								{agentName && <span>{agentName}</span>}
								{agentName && sessionName && <span> • </span>}
								{sessionName && <span>{sessionName}</span>}
							</div>
						)}
						{onJumpToAgent && (
							<button
								type="button"
								onClick={onJumpToAgent}
								className="ml-auto shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded border hover:bg-white/5 transition-colors"
								style={{
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								title="Switch to the failing agent and tab"
							>
								<span>Jump to failing tab</span>
								<ArrowRight className="w-3 h-3" />
							</button>
						)}
					</div>
				)}

				{/* Error message, with one button that copies the whole error
				    (message, context, untruncated JSON, raw output) */}
				{studio ? (
					<StudioFailureDetails
						theme={theme}
						error={error}
						lastCommand={lastCommand}
						report={copyReport}
					/>
				) : (
					<div className="flex items-start gap-2">
						<p
							className="flex-1 min-w-0 text-sm leading-relaxed whitespace-pre-wrap break-words"
							style={{ color: theme.colors.textMain }}
						>
							{withoutFailureScreen(error.message)}
						</p>
						<CopyIconButton
							value={copyReport}
							theme={theme}
							title="Copy full error to clipboard"
							flash
							className="shrink-0 -mt-0.5"
							testId="agent-error-copy"
						/>
					</div>
				)}

				{/* Plan-limit evidence: a provider's limit notice collapses to one
				    sentence that can't say which window was exhausted or whether
				    anything can be done. The structured payload riding on the same
				    message can, so read it out rather than leaving the answer buried
				    in the raw JSON below. */}
				<QuotaLimitEvidence detail={quotaDetail} theme={theme} />

				{!studio && (
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						{new Date(error.timestamp).toLocaleTimeString()}
					</div>
				)}

				{/* What the agent's terminal last showed */}
				{failureScreen && (
					<div className="border rounded" style={{ borderColor: theme.colors.border }}>
						<button
							type="button"
							onClick={() => setShowScreen(!showScreen)}
							className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-white/5 transition-colors rounded"
							style={{ color: theme.colors.textDim }}
						>
							{showScreen ? (
								<ChevronDown className="w-3 h-3" />
							) : (
								<ChevronRight className="w-3 h-3" />
							)}
							<Terminal className="w-3 h-3" />
							<span>Last screen</span>
						</button>
						{showScreen && (
							<pre
								className="mx-2 mb-2 p-2 rounded text-xs font-mono leading-snug whitespace-pre overflow-auto max-h-72 select-text"
								style={{
									backgroundColor: theme.colors.bgActivity,
									color: theme.colors.textMain,
								}}
							>
								{failureScreen}
							</pre>
						)}
					</div>
				)}

				{/* Collapsible JSON Details */}
				{hasJsonDetails && (
					<div className="border rounded" style={{ borderColor: theme.colors.border }}>
						<button
							type="button"
							onClick={() => setShowJsonDetails(!showJsonDetails)}
							className="w-full flex items-center gap-2 px-3 py-2 text-xs hover:bg-white/5 transition-colors rounded"
							style={{ color: theme.colors.textDim }}
						>
							{showJsonDetails ? (
								<ChevronDown className="w-3 h-3" />
							) : (
								<ChevronRight className="w-3 h-3" />
							)}
							<Code2 className="w-3 h-3" />
							<span>Error Details (JSON)</span>
						</button>
						{showJsonDetails && (
							<div className="px-2 pb-2">
								<CollapsibleJsonViewer
									data={error.parsedJson}
									theme={theme}
									initialExpandLevel={2}
									maxStringLength={80}
								/>
							</div>
						)}
					</div>
				)}
			</div>

			{/* Recovery Actions - only show if there are actions */}
			{!studio && recoveryActions.length > 0 && (
				<div className="mt-6 space-y-2">
					{recoveryActions.map((action, index) => (
						<button
							key={action.id}
							ref={action.primary || (!primaryAction && index === 0) ? primaryButtonRef : undefined}
							type="button"
							data-dialog-action={action.primary ? 'primary' : undefined}
							onClick={action.onClick}
							className={`w-full flex items-center gap-3 px-4 py-3 rounded border transition-colors text-left ${
								action.primary ? 'hover:brightness-110' : 'hover:bg-white/5'
							}`}
							style={{
								backgroundColor: action.primary ? theme.colors.accent : 'transparent',
								borderColor: action.primary ? theme.colors.accent : theme.colors.border,
								color: action.primary ? theme.colors.accentForeground : theme.colors.textMain,
							}}
						>
							{action.icon || <RefreshCw className="w-4 h-4 shrink-0" />}
							<div className="flex-1 min-w-0">
								<div className="text-sm font-medium">{action.label}</div>
								{action.description && (
									<div
										className="text-xs mt-0.5 truncate"
										style={{
											color: action.primary
												? `${theme.colors.accentForeground}99`
												: theme.colors.textDim,
										}}
									>
										{action.description}
									</div>
								)}
							</div>
						</button>
					))}
				</div>
			)}

			{/* Dismiss option */}
			{!studio && dismissible && (
				<div
					className={recoveryActions.length > 0 ? 'mt-4 pt-4 border-t' : 'mt-6'}
					style={{ borderColor: recoveryActions.length > 0 ? theme.colors.border : undefined }}
				>
					<button
						type="button"
						onClick={onDismiss}
						className="w-full text-center text-sm py-2 rounded hover:bg-white/5 transition-colors"
						style={{ color: theme.colors.textDim }}
					>
						Dismiss
					</button>
				</div>
			)}
		</Modal>
	);
}

export default AgentErrorModal;
