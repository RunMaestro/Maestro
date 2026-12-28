/**
 * useAgentErrorRecovery - Hook for generating recovery actions for agent errors
 *
 * This hook provides agent-specific recovery actions based on the error type.
 * It returns an array of RecoveryAction objects that can be displayed in the
 * AgentErrorModal component.
 *
 * Usage:
 * ```typescript
 * const { recoveryActions, handleRecovery, clearError } = useAgentErrorRecovery({
 *   error: session.agentError,
 *   agentId: session.toolType,
 *   sessionId: session.id,
 *   onNewSession: () => createNewSession(),
 *   onRetry: () => retryLastMessage(),
 *   onClearError: () => clearSessionError(),
 * });
 * ```
 */

import { useMemo, useCallback } from 'react';
import {
	Cpu,
	Download,
	KeyRound,
	MessageSquarePlus,
	RefreshCw,
	RotateCcw,
	Wifi,
	Terminal,
} from 'lucide-react';
import {
	formatAgentLoginCommand,
	getAgentDisplayName,
	getAgentLoginCommand,
} from '../../../shared/agentMetadata';
import {
	agentInstallPlatform,
	classifyAgentErrorMissingBinary,
	getAgentInstallCommand,
	missingRuntimeLabel,
} from '../../../shared/agentInstall';
import { parseAntigravityUnknownModel } from '../../../shared/antigravityModels';
import { getPlatform } from '../../utils/platformUtils';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import type { AgentError, ToolType } from '../../types';
import type { RecoveryAction } from '../../components/AgentErrorModal';

export interface UseAgentErrorRecoveryOptions {
	/** The agent error to generate recovery actions for */
	error: AgentError | undefined;
	/** The agent ID (tool type) */
	agentId: ToolType;
	/** The session ID */
	sessionId: string;
	/** Callback to start a new session */
	onNewSession?: () => void;
	/** Callback to retry the last operation */
	onRetry?: () => void;
	/** Studio: send the failed message again, in the tab where it failed. Replaces retry and restart. */
	onResend?: () => void;
	/** Callback to clear the error and resume */
	onClearError?: () => void;
	/** Callback to restart the agent */
	onRestartAgent?: () => void;
	/** Callback to open authentication flow */
	onAuthenticate?: () => void;
	/** Callback to open the provider CLI install dialog (it installs where the agent runs) */
	onInstall?: () => void;
	/** Callback to pick another model for the tab that failed */
	onChooseModel?: () => void;
	/** Whether the agent runs on an SSH remote host: its install is the remote's command */
	isRemote?: boolean;
}

export interface UseAgentErrorRecoveryResult {
	/** Array of recovery actions for the error */
	recoveryActions: RecoveryAction[];
	/** Execute a recovery action by its ID */
	handleRecovery: (actionId: string) => void;
	/** Clear the error and dismiss the modal */
	clearError: () => void;
}

/**
 * Get recovery actions for a specific error type and agent
 */
function getRecoveryActionsForError(
	error: AgentError,
	agentId: ToolType,
	options: UseAgentErrorRecoveryOptions
): RecoveryAction[] {
	const actions: RecoveryAction[] = [];

	switch (error.type) {
		case 'auth_expired': {
			// Authentication error - offer to re-authenticate or start new session.
			// The login runs inside Maestro's re-authentication terminal, so the
			// description names the actual command instead of telling the user to
			// go find a terminal themselves.
			// This hook has no selected credential environment. For Grok, keep
			// access to ReauthModal's credential gate, host and custom executable
			// selection without promising that running a login will repair it.
			const login = agentId === 'grok' ? null : getAgentLoginCommand(agentId);
			if (options.onAuthenticate) {
				actions.push({
					id: 'authenticate',
					label: agentId === 'grok' ? 'Review Authentication' : 'Re-authenticate',
					description:
						agentId === 'grok'
							? 'Check the active credentials; sign in only if this account uses provider login'
							: login
								? `Run "${formatAgentLoginCommand(login)}" here`
								: 'Log in again to restore access',
					primary: true,
					icon: login ? <Terminal className="w-4 h-4" /> : <KeyRound className="w-4 h-4" />,
					onClick: options.onAuthenticate,
				});
			}
			if (options.onNewSession) {
				actions.push({
					id: 'new-session',
					label: 'Start New Session',
					description: 'Begin a fresh conversation',
					icon: <MessageSquarePlus className="w-4 h-4" />,
					onClick: options.onNewSession,
				});
			}
			break;
		}

		case 'agent_not_installed': {
			// The same action in every mode: the install dialog runs the command where
			// the agent's turns run, on the SSH remote for a remote or hosted agent.
			const missingBinary = classifyAgentErrorMissingBinary(error);
			const isRuntimeMissing = missingBinary?.reason === 'runtime-missing';

			// The CLI never started, so restarting the agent would fail the same
			// way. When the binary itself is missing, offer the install for this
			// platform; when its runtime (e.g. Node.js) is missing, running an
			// npm-based install would hit the same missing runtime, so withhold
			// Install and point the user to restoring that runtime instead.
			const platform = agentInstallPlatform(options.isRemote === true, getPlatform());
			const install =
				isRuntimeMissing || !platform ? null : getAgentInstallCommand(agentId, platform);
			if (options.onInstall && install) {
				actions.push({
					id: 'install',
					label: `Install ${getAgentDisplayName(agentId)}`,
					description: `Run "${install}" here`,
					primary: true,
					icon: <Download className="w-4 h-4" />,
					onClick: options.onInstall,
				});
			}
			if (options.onRetry) {
				const runtimeLabel = isRuntimeMissing
					? missingRuntimeLabel(missingBinary.runtime ?? 'node')
					: null;
				actions.push({
					id: 'retry',
					label: 'Try Again',
					description: runtimeLabel
						? `Restore ${runtimeLabel} to PATH, then send again`
						: 'Installed it another way? Clear the error and send again',
					primary: !(options.onInstall && install),
					icon: <RefreshCw className="w-4 h-4" />,
					onClick: options.onRetry,
				});
			}
			break;
		}

		case 'token_exhaustion':
			// Context exhausted - offer new session or retry with truncation
			if (options.onNewSession) {
				actions.push({
					id: 'new-session',
					label: 'Start New Session',
					description: 'Begin a fresh conversation with full context',
					primary: true,
					icon: <MessageSquarePlus className="w-4 h-4" />,
					onClick: options.onNewSession,
				});
			}
			break;

		case 'rate_limited':
			// Rate limited - offer retry after delay
			if (options.onRetry) {
				actions.push({
					id: 'retry',
					label: 'Try Again',
					description: 'Wait a moment and retry',
					primary: true,
					icon: <RefreshCw className="w-4 h-4" />,
					onClick: options.onRetry,
				});
			}
			break;

		case 'network_error':
			// Network error - offer retry or check connection
			if (options.onRetry) {
				actions.push({
					id: 'retry',
					label: 'Retry Connection',
					description: 'Attempt to reconnect',
					primary: true,
					icon: <Wifi className="w-4 h-4" />,
					onClick: options.onRetry,
				});
			}
			break;

		case 'agent_crashed':
			// Agent crashed - offer restart or fresh session
			if (options.onRestartAgent) {
				actions.push({
					id: 'restart-agent',
					label: 'Restart Agent',
					description: 'Respawn the agent process',
					primary: true,
					icon: <RotateCcw className="w-4 h-4" />,
					onClick: options.onRestartAgent,
				});
			}
			if (options.onNewSession) {
				actions.push({
					id: 'new-session',
					label: 'Start New Session',
					description: 'Begin a fresh conversation',
					icon: <MessageSquarePlus className="w-4 h-4" />,
					onClick: options.onNewSession,
				});
			}
			break;

		case 'permission_denied':
			// Permission denied - offer retry or new session
			if (options.onRetry) {
				actions.push({
					id: 'retry',
					label: 'Try Again',
					description: 'Retry with different approach',
					primary: true,
					icon: <RefreshCw className="w-4 h-4" />,
					onClick: options.onRetry,
				});
			}
			break;

		default: {
			// The same model is refused again, so picking another one comes first.
			const chooseModel =
				agentId === 'antigravity' && parseAntigravityUnknownModel(error.message)
					? options.onChooseModel
					: undefined;
			if (chooseModel) {
				actions.push({
					id: 'choose-model',
					label: 'Choose Model',
					description: 'Pick a model this account can use',
					primary: true,
					icon: <Cpu className="w-4 h-4" />,
					onClick: chooseModel,
				});
			}
			// Unknown error - offer generic retry
			if (options.onRetry) {
				actions.push({
					id: 'retry',
					label: 'Try Again',
					description: 'Retry the operation',
					primary: !chooseModel,
					icon: <RefreshCw className="w-4 h-4" />,
					onClick: options.onRetry,
				});
			}
		}
	}

	return actions;
}

const STUDIO_LABELS: Partial<Record<string, string>> = {
	authenticate: 'Sign in',
	retry: 'Try Again',
	'restart-agent': 'Try Again',
	'new-session': 'Start Fresh',
};

/**
 * Hook for generating recovery actions for agent errors
 */
export function useAgentErrorRecovery(
	options: UseAgentErrorRecoveryOptions
): UseAgentErrorRecoveryResult {
	const { error, agentId, onClearError } = options;
	const studio = useSettingsStore(selectStudioEnabled);

	// Generate recovery actions for the current error
	const recoveryActions = useMemo(() => {
		if (!error) return [];
		const actions = getRecoveryActionsForError(error, agentId, options);
		// Studio's words: the failure is a thread's, and these say what to do next.
		if (!studio) return actions;
		const { onResend } = options;
		return actions.map((a) => ({
			...a,
			label: STUDIO_LABELS[a.id] ?? a.label,
			...(onResend && (a.id === 'retry' || a.id === 'restart-agent')
				? { description: 'Send the message that failed again', onClick: onResend }
				: {}),
		}));
	}, [
		studio,
		error,
		agentId,
		options.onAuthenticate,
		options.onChooseModel,
		options.onInstall,
		options.isRemote,
		options.onNewSession,
		options.onRestartAgent,
		options.onResend,
		options.onRetry,
	]);

	// Handler to execute a recovery action by its ID
	const handleRecovery = useCallback(
		(actionId: string) => {
			const action = recoveryActions.find((a) => a.id === actionId);
			if (action) {
				action.onClick();
			}
		},
		[recoveryActions]
	);

	// Handler to clear the error
	const clearError = useCallback(() => {
		if (onClearError) {
			onClearError();
		}
	}, [onClearError]);

	return {
		recoveryActions,
		handleRecovery,
		clearError,
	};
}

export default useAgentErrorRecovery;
