/**
 * Context Merge IPC Handlers
 *
 * This module provides IPC handlers for context merging operations,
 * enabling session context transfer and grooming across AI agents.
 *
 * Usage:
 * - window.maestro.context.getStoredSession(agentId, projectRoot, sessionId)
 * - window.maestro.context.groomContext(projectRoot, agentType, prompt)
 * - window.maestro.context.cancelGrooming()
 */

import { ipcMain, BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import {
	withIpcErrorLogging,
	requireDependency,
	CreateHandlerOptions,
} from '../../utils/ipcHandler';
import { getSessionStorage, type SessionMessagesResult } from '../../agents';
import { groomContext, cancelAllGroomingSessions } from '../../utils/context-groomer';
import { createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';
import { getSettingsStore } from '../../stores';
import type { ProcessManager } from '../../process-manager';
import type { AgentDetector } from '../../agents';
import type Store from 'electron-store';
import type { AgentConfigsData, MaestroSettings } from '../../stores/types';
import { captureException } from '../../utils/sentry';
import { cheapTurnSettings, helperTurnChatModel } from '../../../shared/modelTiers';
import type { ToolType } from '../../../shared/types';
import type { ClaudeTokenSourceFields } from '../../../shared/claudeTokenMode';
import type { SessionSshRemoteConfig } from '../../../shared/processConfigTypes';
import { hostedTurnRunner } from '../../utils/hosted-launch-guard';

const LOG_CONTEXT = '[ContextMerge]';

/**
 * Helper to create handler options with consistent context
 */
const handlerOpts = (
	operation: string,
	extra?: Partial<CreateHandlerOptions>
): Pick<CreateHandlerOptions, 'context' | 'operation' | 'logSuccess'> => ({
	context: LOG_CONTEXT,
	operation,
	logSuccess: false,
	...extra,
});

/**
 * Dependencies required for context handler registration
 */
export interface ContextHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
}

/**
 * Register all Context Merge IPC handlers.
 *
 * These handlers support context merging operations:
 * - getStoredSession: Retrieve messages from an agent session storage
 * - groomContext: Run one batch turn with a prompt and return its response
 * - cancelGrooming: Stop every grooming turn in progress
 */
export function registerContextHandlers(deps: ContextHandlerDependencies): void {
	const { getProcessManager, getAgentDetector, agentConfigsStore, settingsStore } = deps;

	logger.info('Registering context IPC handlers', LOG_CONTEXT);

	// Get context from a stored agent session
	ipcMain.handle(
		'context:getStoredSession',
		withIpcErrorLogging(
			handlerOpts('getStoredSession'),
			async (
				agentId: string,
				projectRoot: string,
				sessionId: string
			): Promise<SessionMessagesResult | null> => {
				// This legacy API has no owner/account/host arguments. Grok context
				// export uses agentSessions:read's observed scope and native view.
				if (agentId === 'grok') {
					throw new Error(
						'Grok context export requires a selected owner. Use agentSessions.read with ownerAgentId and includeNativeRecords.'
					);
				}
				logger.debug('Getting stored session context', LOG_CONTEXT, {
					agentId,
					projectRoot,
					sessionId,
				});

				const storage = getSessionStorage(agentId);
				if (!storage) {
					logger.warn(`No session storage available for agent: ${agentId}`, LOG_CONTEXT);
					return null;
				}

				try {
					const result = await storage.readSessionMessages(projectRoot, sessionId);
					logger.debug('Retrieved session messages', LOG_CONTEXT, {
						agentId,
						sessionId,
						messageCount: result.messages.length,
						total: result.total,
					});
					return result;
				} catch (error) {
					void captureException(error);
					logger.error('Failed to read session messages', LOG_CONTEXT, {
						agentId,
						projectRoot,
						sessionId,
						error: String(error),
					});
					return null;
				}
			}
		)
	);

	// Single-call grooming: spawns a batch mode process with the prompt.
	ipcMain.handle(
		'context:groomContext',
		withIpcErrorLogging(
			handlerOpts('groomContext'),
			async (
				projectRoot: string,
				agentType: string,
				prompt: string,
				options?: {
					sshRemoteConfig?: SessionSshRemoteConfig;
					customPath?: string;
					customArgs?: string;
					customEnvVars?: Record<string, string>;
					/**
					 * The model the calling agent's chat turns run on (the tab's, then
					 * the agent's). The turn runs on it unless a cheap tier picks one,
					 * so a provider with no cheap model (Codex among them) does not fall
					 * back to a CLI default the account may refuse.
					 */
					customModel?: string;
					/**
					 * Pin this turn to the bottom of both ladders. Summarization sets it;
					 * grooming and transfer must not, because their output becomes the
					 * context every later turn reads. The handler cannot tell the three
					 * apart - it only receives a prompt string - so the caller decides.
					 */
					cheapTurn?: boolean;
					/**
					 * For a turn that only ANSWERS (a classification, a one-word
					 * decision): no tool may run, nothing may be written, and the call
					 * gives up after `timeoutMs` instead of the grooming default. Quick
					 * Chat's tab routing sets all three.
					 */
					readOnly?: boolean;
					disableTools?: boolean;
					timeoutMs?: number;
					/** The session agent's Claude token source (see GroomContextOptions). */
					claudeTokenSource?: ClaudeTokenSourceFields;
					/**
					 * The agent record this turn belongs to. A hosted agent's turn runs on
					 * its host, with its own provider and read-only.
					 */
					ownerAgentId?: string;
					/**
					 * Quick Chat's tab routing: a stateless helper, which runs from here for
					 * a hosted agent too (`HOSTED_STATELESS_HELPERS`).
					 */
					quickChatRoute?: boolean;
				}
			): Promise<string> => {
				const processManager = requireDependency(getProcessManager, 'Process manager');
				const agentDetector = requireDependency(getAgentDetector, 'Agent detector');

				const ownerAgentId = options?.ownerAgentId;
				const quickChatRoute = options?.quickChatRoute === true;
				// The host runs the hosted agent's own provider, so a utility agent chosen
				// for this machine does not apply to that turn.
				const runsOnHost = !!ownerAgentId && !quickChatRoute && !!hostedTurnRunner(ownerAgentId);

				// Resolve the agent: use the utility agent if configured, otherwise the
				// requested agent. Null/empty leaves behavior unchanged (session agent).
				const utilityAgentId = runsOnHost
					? null
					: (settingsStore.get('utilityAgentId', null) as string | null);
				const utilityModelId = settingsStore.get('utilityModelId', null) as string | null;
				const effectiveAgentType = utilityAgentId || agentType;

				// Look up agent-level config values for override resolution
				const allConfigs = agentConfigsStore.get('configs', {});
				const agentConfigValues = allConfigs[effectiveAgentType] || {};

				// The session's executable overrides describe the SESSION's agent: a
				// pinned binary path, its CLI flags, its env. Carrying them onto a
				// different utility agent would launch the wrong executable, or feed
				// one agent's flags to another. The utility agent's own settings come
				// from `agentConfigValues`, which is already keyed by the effective id.
				//
				// `sshRemoteConfig` is deliberately NOT dropped: it says WHERE the work
				// runs, not WHICH binary runs it, and grooming a remote agent's context
				// on the local machine would look at the wrong filesystem.
				const usingUtilityAgent = !!utilityAgentId && effectiveAgentType !== agentType;

				// Only summarization opts in (see `cheapTurn` above). Left undefined
				// for grooming and transfer, which keep the agent's configured model.
				// The tier belongs to the provider that runs the turn: a utility
				// agent of another provider would get a model name it does not know.
				const cheapTurn = options?.cheapTurn
					? cheapTurnSettings(effectiveAgentType as ToolType)
					: undefined;
				// The model the agent's chat turns use, by the same rule as its binary
				// and arguments above, and never over a utility model the user chose.
				const chatModel = helperTurnChatModel({
					chatModel: options?.customModel,
					agentType,
					effectiveAgentType,
					utilityModelId: utilityAgentId ? utilityModelId : null,
				});

				// Use the shared groomContext utility
				const result = await groomContext(
					{
						projectRoot,
						agentType: effectiveAgentType,
						prompt,
						// No `modelId`: a chosen utility model goes in once, as
						// `sessionCustomModel` below. Both paths append a model flag, and
						// Codex refuses `-m` given twice.
						// Pass SSH and custom config for remote execution support.
						// The store lets groomContext resolve `remoteId` and actually
						// wrap the spawn with ssh - without it grooming would run the
						// prompt locally (issue #1416).
						sessionSshRemoteConfig: options?.sshRemoteConfig,
						sshStore: options?.sshRemoteConfig?.enabled
							? createSshRemoteStoreAdapter(getSettingsStore())
							: undefined,
						// A utility agent runs as ITSELF, so the calling session's own
						// binary path / args / env must not leak into its spawn.
						sessionCustomPath: usingUtilityAgent ? undefined : options?.customPath,
						sessionCustomArgs: usingUtilityAgent ? undefined : options?.customArgs,
						sessionCustomEnvVars: usingUtilityAgent ? undefined : options?.customEnvVars,
						// A utility model the user chose always decides. Without one, a
						// cheap turn's tier model when the provider has one, otherwise the
						// model the agent's chat turns use. The tier is the utility agent's
						// own, so it applies to a utility agent too; the chat model does
						// not (see `chatModel`). This is the one model flag the turn gets,
						// so the agent's configured model cannot follow and replace it.
						sessionCustomModel:
							(utilityAgentId && utilityModelId) || (cheapTurn?.model ?? chatModel),
						sessionCustomEffort: cheapTurn?.effort,
						// The token source belongs to the session's agent, like its path
						// and env above, so a utility agent runs on its own default.
						claudeTokenSource: usingUtilityAgent ? undefined : options?.claudeTokenSource,
						agentConfigValues,
						readOnlyMode: options?.readOnly,
						disableTools: options?.disableTools,
						timeoutMs: options?.timeoutMs,
						ownerAgentId,
						launchFeature: quickChatRoute ? 'quick-chat-route' : 'groom-context',
					},
					processManager,
					agentDetector
				);

				return result.response;
			}
		)
	);

	// Cancel all active grooming sessions
	ipcMain.handle(
		'context:cancelGrooming',
		withIpcErrorLogging(handlerOpts('cancelGrooming'), async (): Promise<void> => {
			logger.info('Cancelling all grooming sessions via IPC', LOG_CONTEXT);
			cancelAllGroomingSessions();
		})
	);
}
