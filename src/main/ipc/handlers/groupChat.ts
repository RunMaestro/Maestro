/**
 * @file groupChat.ts
 * @description IPC handlers for Group Chat feature.
 *
 * Provides handlers for:
 * - Group chat CRUD operations (create, list, load, delete, rename)
 * - Chat log operations (append, get messages, save images)
 * - Moderator management (start, send, stop)
 * - Participant management (add, send, remove)
 */

import {
	getGroupChatState,
	groupChatEvents,
	publishGroupChatState,
} from '../../group-chat/emitters';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { ipcMain, BrowserWindow } from 'electron';
import { withIpcErrorLogging, CreateHandlerOptions } from '../../utils/ipcHandler';
import { logger } from '../../utils/logger';
import { createSafeSend, type SafeSendFn } from '../../utils/safe-send';
import { waitForPromptsReady } from '../../prompt-manager';

// Group chat storage imports
import {
	createGroupChat,
	loadGroupChat,
	listGroupChats,
	deleteGroupChat,
	updateGroupChat,
	updateParticipant,
	GroupChat,
	GroupChatParticipant,
	addGroupChatHistoryEntry,
	getGroupChatHistory,
	deleteGroupChatHistoryEntry,
	clearGroupChatHistory,
	getGroupChatHistoryFilePath,
	getGroupChatDir,
} from '../../group-chat/group-chat-storage';

// Group chat history type
import {
	mentionMatches,
	type GroupChatHistoryEntry,
	type GroupChatState,
} from '../../../shared/group-chat-types';

// Group chat log imports
import {
	appendToLog,
	formatChatHistoryForPrompt,
	readLog,
	saveImage,
	GroupChatMessage,
} from '../../group-chat/group-chat-log';
import {
	addToQueue,
	editQueuedItem,
	getQueue,
	installGroupChatQueue,
	onModeratorStateChanged,
	pauseQueueFor,
	removeFromQueue,
	reorderQueue,
	resumeQueueFor,
	steerNewMessage,
	steerQueuedItem,
	submitMessage,
} from '../../group-chat/group-chat-queue';
import type { GroupChatQueuedItem } from '../../../shared/group-chat-types';
import type { GroupChatQueueItemPatch } from '../../../shared/groupChatQueueModel';
import { moderatorImagesRefusal } from '../../../shared/maestro-lib/groupchat/image-gate';
import type { SteeringResultFrame } from '../../../shared/chatSteering';

// Group chat moderator imports
import {
	spawnModerator,
	sendToModerator as _sendToModerator,
	killModerator,
	getModeratorSessionId,
	isModeratorActive,
	type IProcessManager as _IProcessManager,
} from '../../group-chat/group-chat-moderator';

// Re-exports for potential future use
export { _sendToModerator as sendToModerator };
export type { _IProcessManager as IProcessManager };

// Group chat agent imports
import {
	addParticipant,
	sendToParticipant,
	removeParticipant,
	clearAllParticipantSessions,
} from '../../group-chat/group-chat-agent';

// Group chat router imports
import {
	routeUserMessage,
	clearPendingParticipants,
	routeAgentResponse,
	markParticipantResponded,
	settleGroupChatToIdle,
	spawnModeratorSynthesis,
	steerRunningRound,
	forgetWorkflow,
	noteWorkflowParticipantRemoved,
} from '../../group-chat/group-chat-router';
import { runDesktopGroupChatWorkflowAction } from '../../group-chat/group-chat-workflow';
import {
	isGroupChatWorkflowAction,
	type GroupChatWorkflowActionResult,
	type GroupChatWorkflowRun,
} from '../../../shared/group-chat-workflow-types';

// Agent detector import
import { AgentDetector } from '../../agents';
import { groomContext, GroomingAgentError } from '../../utils/context-groomer';
import { createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';
import { getSessionsStore, getSettingsStore, getAgentConfigsStore } from '../../stores';
import { generateUUID as uuidv4 } from '../../../shared/uuid';
import { hostedTurnRunner } from '../../utils/hosted-launch-guard';
import { captureException } from '../../utils/sentry';
import { cheapTurnSettings } from '../../../shared/modelTiers';
import type { AgentErrorType, ToolType } from '../../../shared/types';
import { getPrompt } from '../../prompt-manager';
import { runLocalTask } from '../../local-models/task-router';
import { resolveTaskProvider } from '../../../shared/local-models/model-map';
import { settingsReader } from '../../local-models/sources';
import { clearLocalTaskNotice, reportLocalTaskUnavailable } from '../../local-models/task-notices';
import {
	getClaudeTokenSourceFields,
	type ClaudeTokenSourceFields,
} from '../../../shared/claudeTokenMode';

const LOG_CONTEXT = '[GroupChat]';

/** Same budget as the agent path's summary turn. */
const PARTICIPANT_SUMMARY_TIMEOUT_MS = 60_000;

/** A summary is a paragraph; the prompt asks for under 200 words. */
const LOCAL_PARTICIPANT_SUMMARY_MAX_TOKENS = 400;

/**
 * How much of the chat log a local summary reads. Sized for a 4k-token local
 * context: the transcript, the prompt, and the reply all have to fit.
 */
const LOCAL_PARTICIPANT_SUMMARY_HISTORY = { last: 20, maxContentChars: 300 } as const;

const areGroupChatProviderProcessesDisabled = (): boolean =>
	process.env.MAESTRO_DISABLE_GROUP_CHAT_PROVIDERS === '1';

const assertGroupChatProviderProcessesEnabled = (): void => {
	if (areGroupChatProviderProcessesDisabled()) {
		throw new Error('Group Chat provider processes are disabled for this load demo');
	}
};

import {
	groupChatEmitters,
	type ModeratorUsage,
	type ParticipantState,
} from '../../group-chat/emitters';

// The emitters object and its two types live in the group chat module (so the router
// no longer imports this file); re-exported so every existing import keeps resolving.
export { groupChatEmitters, type ModeratorUsage, type ParticipantState };

// Helper to create handler options with consistent context
const handlerOpts = (operation: string): Pick<CreateHandlerOptions, 'context' | 'operation'> => ({
	context: LOG_CONTEXT,
	operation,
});

/**
 * Resolve the SSH remote config for a participant by looking up the agent it was
 * added from. Participant records store only the remote's display name, while
 * spawning needs the full `{ enabled, remoteId }` config, so we read it off the
 * agent whose name matches the participant.
 *
 * A participant linked by `sourceSessionId` resolves by that GUID, as the
 * router does. A participant from a chat saved before the link existed falls
 * back to a name match.
 *
 * Persisted sessions store this as `sessionSshRemoteConfig`; the flat
 * `sshRemoteConfig` field only exists on the mapped view the router consumes
 * (see `setGetSessionsCallback` in `src/main/index.ts`).
 *
 * Returns undefined for local participants (and for participants whose source
 * agent has since been renamed or deleted, which keeps the summary local rather
 * than failing the reset).
 */
export function resolveParticipantSshRemoteConfig(
	participant: ParticipantRef
): { enabled: boolean; remoteId: string | null; workingDirOverride?: string } | undefined {
	return findParticipantSourceSession(participant)?.sessionSshRemoteConfig;
}

/**
 * The Claude token source of the agent a participant was added from, resolved
 * by the same name match as {@link resolveParticipantSshRemoteConfig}, so a
 * participant whose agent is set to TUI summarizes through maestro-p like its
 * turns do. Undefined when the source agent is gone (the summary runs as API).
 */
export function resolveParticipantClaudeTokenSource(
	participant: ParticipantRef
): ClaudeTokenSourceFields | undefined {
	const match = findParticipantSourceSession(participant);
	// StoredSession keeps these fields behind its index signature.
	return match ? getClaudeTokenSourceFields(match as ClaudeTokenSourceFields) : undefined;
}

/** A participant's name, or its record (which may carry the source agent's GUID). */
type ParticipantRef = string | Pick<GroupChatParticipant, 'name' | 'sourceSessionId'>;

function findParticipantSourceSession(participant: ParticipantRef) {
	const sessions = getSessionsStore().get('sessions', []);
	// By GUID when the participant is linked, so a renamed agent is still found
	// and a deleted one never resolves to a newer agent that took its name.
	if (typeof participant !== 'string' && participant.sourceSessionId) {
		return sessions.find((session) => session.id === participant.sourceSessionId);
	}
	const participantName = typeof participant === 'string' ? participant : participant.name;
	return sessions.find(
		(session) => mentionMatches(session.name, participantName) || session.name === participantName
	);
}

/**
 * Group chat state type (canonical definition in shared/group-chat-types.ts)
 */
export type { GroupChatState };

/**
 * Agent error categories that describe the user's account or connection, not
 * a fault in Maestro. `agent_crashed`, `permission_denied` and `unknown` are
 * deliberately absent: those are the shapes a real grooming bug would take.
 */
const EXPECTED_GROOMING_AGENT_ERRORS: ReadonlySet<AgentErrorType> = new Set<AgentErrorType>([
	'auth_expired',
	'rate_limited',
	'token_exhaustion',
	'network_error',
	'session_not_found',
]);

/**
 * Grooming failures that are expected, user-environment conditions rather than
 * Maestro bugs. `resetContext` below always recovers from them by starting the
 * participant on a fresh session, so reporting them to Sentry is pure noise.
 *
 * - "Session not found ..." - the participant's provider session was deleted
 *   mid-summary (MAESTRO-JB).
 * - "Agent <id> is not available" - the participant's agent binary isn't
 *   installed or detected on this machine (MAESTRO-KA).
 * - "Failed to spawn grooming process for <id>" - the binary cleared the
 *   availability probe but wouldn't launch: gone from PATH by the time we
 *   spawn, not executable, or an SSH remote that went away. Nothing we can fix
 *   from here (MAESTRO-JS).
 * - Revoked / unrefreshable provider credentials - the user has to sign back
 *   in; grooming just happened to be the call that surfaced it (MAESTRO-K7).
 * - Any agent-reported error the provider's parser already classified as the
 *   user's account or connection (`EXPECTED_GROOMING_AGENT_ERRORS`): a login
 *   that expired, a plan out of quota, a rate limit, a network drop. The
 *   message wording differs per provider ("Authentication failed. Sign in
 *   again", "Unauthorized access. Please check your API key.", "Individual
 *   quota reached"), which is why this reads the parser's category rather than
 *   another regex (MAESTRO-K7).
 * - Provider wordings of a missing session that do not say "Session not
 *   found" verbatim: Oh My Pi's `Session "<id>" not found` and Codex's
 *   "Previous Codex session could not be found" (MAESTRO-JB).
 *
 * Anything else still reports, so a genuine fault in the grooming path keeps
 * surfacing - including a crashed agent (`agent_crashed`, "Agent exited with
 * code N") and a summary that timed out with no output.
 */
export function isExpectedGroomingFailure(error: unknown): boolean {
	if (
		error instanceof GroomingAgentError &&
		error.agentErrorType !== undefined &&
		EXPECTED_GROOMING_AGENT_ERRORS.has(error.agentErrorType)
	) {
		return true;
	}
	const message = error instanceof Error ? error.message : String(error);
	return (
		/Session not found/i.test(message) ||
		/\bsession\b(?: "[^"]*")? (?:not found|could not be found)/i.test(message) ||
		/Agent .* is not available/i.test(message) ||
		/Failed to spawn grooming process for /i.test(message) ||
		/(access token could not be refreshed|refresh token was revoked)/i.test(message)
	);
}

/**
 * Generic process manager interface that matches both IProcessManager and ProcessManager
 */
interface GenericProcessManager {
	spawn(config: {
		sessionId: string;
		toolType: string;
		cwd: string;
		command: string;
		args: string[];
		readOnlyMode?: boolean;
		prompt?: string;
		customEnvVars?: Record<string, string>;
		/** Global shell env vars from Settings → Shell Configuration (merged by envBuilder). */
		shellEnvVars?: Record<string, string>;
		contextWindow?: number;
		promptArgs?: (prompt: string) => string[];
		noPromptSeparator?: boolean;
		shell?: string;
		runInShell?: boolean;
		sendPromptViaStdin?: boolean;
		sendPromptViaStdinRaw?: boolean;
	}): { pid: number; success: boolean };
	write(sessionId: string, data: string): boolean;
	kill(sessionId: string): boolean;
	/** Chat steering: type text into a running turn. See ProcessManager.steer. */
	steer?(sessionId: string, text: string): Promise<SteeringResultFrame>;
	on(event: string, handler: (...args: unknown[]) => void): void;
	off(event: string, handler: (...args: unknown[]) => void): void;
}

/**
 * Dependencies required for group chat handler registration
 */
export interface GroupChatHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
	getProcessManager: () => GenericProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	getCustomEnvVars?: (agentId: string) => Record<string, string> | undefined;
	getAgentConfig?: (agentId: string) => Record<string, any> | undefined;
}

/**
 * Register all Group Chat IPC handlers.
 *
 * These handlers provide:
 * - Storage: create, list, load, delete, rename
 * - Chat log: appendMessage, getMessages, saveImage
 * - Moderator: startModerator, sendToModerator, stopModerator
 * - Participants: addParticipant, sendToParticipant, removeParticipant
 */
export function registerGroupChatHandlers(deps: GroupChatHandlerDependencies): void {
	const { getMainWindow, getProcessManager, getAgentDetector, getCustomEnvVars, getAgentConfig } =
		deps;
	const safeSend = createSafeSend(getMainWindow);

	// ========== Storage Handlers ==========

	// Create a new group chat (also initializes the moderator so it's ready immediately)
	ipcMain.handle(
		'groupChat:create',
		withIpcErrorLogging(
			handlerOpts('create'),
			async (
				name: string,
				moderatorAgentId: string,
				moderatorConfig?: {
					customPath?: string;
					customArgs?: string;
					customEnvVars?: Record<string, string>;
					enableMaestroP?: boolean;
					maestroPMode?: 'interactive' | 'dynamic';
					maestroPPath?: string;
					sshRemoteConfig?: {
						enabled: boolean;
						remoteId: string | null;
						workingDirOverride?: string;
					};
				},
				requireIdleParticipants?: boolean
			): Promise<GroupChat> => {
				logger.info(`Creating group chat: ${name}`, LOG_CONTEXT, {
					moderatorAgentId,
					hasConfig: !!moderatorConfig,
					requireIdleParticipants: requireIdleParticipants !== false,
				});
				const chat = await createGroupChat(
					name,
					moderatorAgentId,
					moderatorConfig,
					requireIdleParticipants
				);

				// Initialize the moderator immediately so it's "hot and ready"
				// This spawns the session ID prefix so the UI doesn't show "pending"
				const processManager = getProcessManager();
				if (processManager && !areGroupChatProviderProcessesDisabled()) {
					await waitForPromptsReady();
					logger.info(`Initializing moderator for group chat: ${chat.id}`, LOG_CONTEXT);
					await spawnModerator(chat, processManager);
					// Reload the chat to get the updated moderatorSessionId
					const updatedChat = await loadGroupChat(chat.id);
					if (updatedChat) {
						logger.info(`Created and initialized group chat: ${chat.id}`, LOG_CONTEXT);
						return updatedChat;
					}
				}

				logger.info(`Created group chat: ${chat.id}`, LOG_CONTEXT);
				return chat;
			}
		)
	);

	// List all group chats
	ipcMain.handle(
		'groupChat:list',
		withIpcErrorLogging(handlerOpts('list'), async (): Promise<GroupChat[]> => {
			logger.debug('Listing group chats', LOG_CONTEXT);
			const chats = await listGroupChats();
			logger.debug(`Found ${chats.length} group chats`, LOG_CONTEXT);
			return chats;
		})
	);

	// Load a specific group chat
	ipcMain.handle(
		'groupChat:load',
		withIpcErrorLogging(handlerOpts('load'), async (id: string): Promise<GroupChat | null> => {
			logger.debug(`Loading group chat: ${id}`, LOG_CONTEXT);
			return loadGroupChat(id);
		})
	);

	// Delete a group chat
	ipcMain.handle(
		'groupChat:delete',
		withIpcErrorLogging(handlerOpts('delete'), async (id: string): Promise<boolean> => {
			logger.info(`Deleting group chat: ${id}`, LOG_CONTEXT);

			// Kill moderator and all participants first
			const processManager = getProcessManager();
			await killModerator(id, processManager ?? undefined);
			await clearAllParticipantSessions(id, processManager ?? undefined);
			clearPendingParticipants(id);
			await forgetWorkflow(id);

			// Delete the group chat data
			await deleteGroupChat(id);
			logger.info(`Deleted group chat: ${id}`, LOG_CONTEXT);
			return true;
		})
	);

	// Archive or unarchive a group chat
	ipcMain.handle(
		'groupChat:archive',
		withIpcErrorLogging(
			handlerOpts('archive'),
			async (id: string, archived: boolean): Promise<GroupChat> => {
				logger.info(`${archived ? 'Archiving' : 'Unarchiving'} group chat: ${id}`, LOG_CONTEXT);

				// When archiving, stop the moderator and all participants
				if (archived) {
					const processManager = getProcessManager();
					await killModerator(id, processManager ?? undefined);
					await clearAllParticipantSessions(id, processManager ?? undefined);
					await forgetWorkflow(id);
				}

				const updated = await updateGroupChat(id, { archived });
				logger.info(`${archived ? 'Archived' : 'Unarchived'} group chat: ${id}`, LOG_CONTEXT);
				return updated;
			}
		)
	);

	// A chat's staged workflow run: read it, approve its plan, cancel it, or edit a stage. The bridge's
	// `group_chat_workflow` message (maestro-cli group-chat workflow) calls the same function.
	ipcMain.handle(
		'groupChat:workflowAction',
		withIpcErrorLogging(
			handlerOpts('workflowAction'),
			async (
				id: string,
				action: unknown,
				edit?: unknown
			): Promise<GroupChatWorkflowActionResult> => {
				if (!isGroupChatWorkflowAction(action)) {
					throw new Error(`Unknown workflow action: ${String(action)}`);
				}
				await waitForPromptsReady();
				return runDesktopGroupChatWorkflowAction(id, action, edit);
			}
		)
	);

	// Rename a group chat
	ipcMain.handle(
		'groupChat:rename',
		withIpcErrorLogging(
			handlerOpts('rename'),
			async (id: string, name: string): Promise<GroupChat> => {
				logger.info(`Renaming group chat ${id} to: ${name}`, LOG_CONTEXT);
				const updated = await updateGroupChat(id, { name });
				return updated;
			}
		)
	);

	// Update a group chat (name, moderator agent, moderator config)
	ipcMain.handle(
		'groupChat:update',
		withIpcErrorLogging(
			handlerOpts('update'),
			async (
				id: string,
				updates: {
					name?: string;
					moderatorAgentId?: string;
					moderatorConfig?: {
						customPath?: string;
						customArgs?: string;
						customEnvVars?: Record<string, string>;
						enableMaestroP?: boolean;
						maestroPMode?: 'interactive' | 'dynamic';
						maestroPPath?: string;
					};
					requireIdleParticipants?: boolean;
				}
			): Promise<GroupChat> => {
				logger.info(`Updating group chat ${id}`, LOG_CONTEXT, updates);

				const chat = await loadGroupChat(id);
				if (!chat) {
					throw new Error(`Group chat not found: ${id}`);
				}

				// Check if moderator agent changed - if so, we need to restart it
				const moderatorChanged =
					updates.moderatorAgentId && updates.moderatorAgentId !== chat.moderatorAgentId;

				// Kill existing moderator if agent is changing
				if (moderatorChanged && !areGroupChatProviderProcessesDisabled()) {
					const processManager = getProcessManager();
					await killModerator(id, processManager ?? undefined);
				}

				// Update the group chat
				const updated = await updateGroupChat(id, {
					name: updates.name,
					moderatorAgentId: updates.moderatorAgentId,
					moderatorConfig: updates.moderatorConfig,
					// Only written when the caller actually stated it: `updateGroupChat`
					// spreads its updates, so an explicit `undefined` would erase the
					// stored choice and silently fall back to the default.
					...(updates.requireIdleParticipants !== undefined
						? { requireIdleParticipants: updates.requireIdleParticipants }
						: {}),
				});

				// Restart moderator if agent changed
				if (moderatorChanged && !areGroupChatProviderProcessesDisabled()) {
					const processManager = getProcessManager();
					if (processManager) {
						await waitForPromptsReady();
						logger.info(
							`Restarting moderator for group chat: ${id} with new agent: ${updates.moderatorAgentId}`,
							LOG_CONTEXT
						);
						await spawnModerator(updated, processManager);
						// Reload to get updated moderatorSessionId
						const reloaded = await loadGroupChat(id);
						if (reloaded) {
							return reloaded;
						}
					}
				}

				return updated;
			}
		)
	);

	// ========== Chat Log Handlers ==========

	// Append a message to the chat log
	ipcMain.handle(
		'groupChat:appendMessage',
		withIpcErrorLogging(
			handlerOpts('appendMessage'),
			async (id: string, from: string, content: string): Promise<void> => {
				const chat = await loadGroupChat(id);
				if (!chat) {
					throw new Error(`Group chat not found: ${id}`);
				}
				await appendToLog(chat.logPath, from, content);
				logger.debug(`Appended message to ${id} from ${from}`, LOG_CONTEXT);
			}
		)
	);

	// Get all messages from the chat log
	ipcMain.handle(
		'groupChat:getMessages',
		withIpcErrorLogging(
			handlerOpts('getMessages'),
			async (id: string): Promise<GroupChatMessage[]> => {
				const chat = await loadGroupChat(id);
				if (!chat) {
					throw new Error(`Group chat not found: ${id}`);
				}
				const messages = await readLog(chat.logPath);

				// Convert stored image filenames to base64 data URLs for display
				for (const msg of messages) {
					if (msg.images && msg.images.length > 0) {
						const dataUrls: string[] = [];
						for (const filename of msg.images) {
							try {
								const filePath = path.join(chat.imagesDir, filename);
								const buffer = await fs.readFile(filePath);
								const ext = path.extname(filename).slice(1).toLowerCase();
								const mimeType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
								dataUrls.push(`data:${mimeType};base64,${buffer.toString('base64')}`);
							} catch {
								// Skip images that can't be read (deleted, etc.)
								logger.warn(`Failed to read image ${filename} for group chat ${id}`, LOG_CONTEXT);
							}
						}
						msg.images = dataUrls.length > 0 ? dataUrls : undefined;
					}
				}

				logger.debug(`Read ${messages.length} messages from ${id}`, LOG_CONTEXT);
				return messages;
			}
		)
	);

	// Save an image to the group chat's images directory
	ipcMain.handle(
		'groupChat:saveImage',
		withIpcErrorLogging(
			handlerOpts('saveImage'),
			async (id: string, imageData: string, filename: string): Promise<string> => {
				const chat = await loadGroupChat(id);
				if (!chat) {
					throw new Error(`Group chat not found: ${id}`);
				}
				const buffer = Buffer.from(imageData, 'base64');
				const savedFilename = await saveImage(chat.imagesDir, buffer, filename);
				logger.debug(`Saved image to ${id}: ${savedFilename}`, LOG_CONTEXT);
				return savedFilename;
			}
		)
	);

	// ========== Moderator Handlers ==========

	// Start the moderator for a group chat
	ipcMain.handle(
		'groupChat:startModerator',
		withIpcErrorLogging(handlerOpts('startModerator'), async (id: string): Promise<string> => {
			const chat = await loadGroupChat(id);
			if (!chat) {
				throw new Error(`Group chat not found: ${id}`);
			}
			if (areGroupChatProviderProcessesDisabled()) {
				logger.info(`Moderator process disabled for group chat load demo: ${id}`, LOG_CONTEXT);
				return chat.moderatorSessionId || `group-chat-${id}-moderator-disabled`;
			}

			const processManager = getProcessManager();
			if (!processManager) {
				throw new Error('Process manager not initialized');
			}

			await waitForPromptsReady();
			logger.info(`Starting moderator for group chat: ${id}`, LOG_CONTEXT);
			const sessionId = await spawnModerator(chat, processManager);
			logger.info(`Moderator started with session: ${sessionId}`, LOG_CONTEXT);
			return sessionId;
		})
	);

	/**
	 * Deliver one user message to a group chat's moderator.
	 *
	 * Extracted verbatim from the `groupChat:sendToModerator` handler body so the
	 * main-process execution queue can send an item itself. The queue is drained
	 * by main rather than by whichever client happens to be watching, so the send
	 * has to be reachable from somewhere other than an IPC callback - and it
	 * cannot be the low-level `sendToModerator` primitive re-exported at the top
	 * of this file, which skips the Encore gate and the auto-restart below.
	 *
	 * Kept inside `registerGroupChatHandlers` because it closes over
	 * `getProcessManager` and `getAgentDetector`, which are per-registration
	 * dependencies rather than module state.
	 *
	 * It deliberately does NOT catch: the IPC handler is wrapped in
	 * `withIpcErrorLogging`, and the queue drainer does its own catching so it can
	 * keep the item and warn the user rather than dropping it silently.
	 */
	const sendUserMessageToModerator = async (
		id: string,
		message: string,
		images?: string[],
		readOnly?: boolean
	): Promise<void> => {
		assertGroupChatProviderProcessesEnabled();
		await waitForPromptsReady();

		// A message queued under one moderator can drain after a switch to a
		// provider that cannot read images. Decide from the room as it is at send
		// time, before anything is logged or handed over.
		let chatForSend: GroupChat | null | undefined;
		if (images?.length) {
			chatForSend = await loadGroupChat(id);
			const refusal = moderatorImagesRefusal(chatForSend, images);
			if (refusal) throw new Error(refusal);
		}

		logger.info(`[GroupChat:Debug] ========== USER MESSAGE RECEIVED ==========`);
		logger.info(`[GroupChat:Debug] Group Chat ID: ${id}`);
		logger.info(
			`[GroupChat:Debug] Message: "${message.substring(0, 200)}${message.length > 200 ? '...' : ''}"`
		);
		logger.info(`[GroupChat:Debug] Read-only: ${readOnly ?? false}`);
		logger.info(`[GroupChat:Debug] Images: ${images?.length ?? 0}`);

		const processManager = getProcessManager();
		const agentDetector = getAgentDetector();

		logger.info(`[GroupChat:Debug] Process manager available: ${!!processManager}`);
		logger.info(`[GroupChat:Debug] Agent detector available: ${!!agentDetector}`);

		// Auto-restart moderator if it exited (e.g., after completing a turn)
		if (!isModeratorActive(id) && processManager) {
			logger.info(`[GroupChat:Debug] Moderator not active, auto-restarting...`);
			const chat = chatForSend ?? (await loadGroupChat(id));
			if (!chat) {
				throw new Error(`Group chat not found: ${id}`);
			}
			await spawnModerator(chat, processManager);
			logger.info(`[GroupChat:Debug] Moderator auto-restarted`);
		}

		// Route through the user message router which handles logging and forwarding
		await routeUserMessage(
			id,
			message,
			processManager ?? undefined,
			agentDetector ?? undefined,
			readOnly,
			images
		);

		logger.info(`[GroupChat:Debug] User message routed to moderator`);
		logger.info(`[GroupChat:Debug] ===========================================`);

		logger.debug(`Sent message to moderator in ${id}`, LOG_CONTEXT, {
			messageLength: message.length,
			imageCount: images?.length ?? 0,
			readOnly: readOnly ?? false,
		});
	};

	// Send a message to the moderator
	ipcMain.handle(
		'groupChat:sendToModerator',
		withIpcErrorLogging(
			handlerOpts('sendToModerator'),
			async (id: string, message: string, images?: string[], readOnly?: boolean): Promise<void> => {
				await sendUserMessageToModerator(id, message, images, readOnly);
			}
		)
	);

	// =====================================================================
	// Execution queue
	//
	// The queue lives in MAIN (`group-chat-queue.ts`) rather than in each
	// client's store. Every change is answered with the whole state AND
	// broadcast on `groupChat:queueState`, so a phone and the desktop are
	// looking at the same list rather than two private ones.
	// =====================================================================

	/**
	 * Hand a freshly composed message to the queue.
	 *
	 * MAIN decides whether it is sent now or queued, not the client. A client
	 * decides from its own copy, and a copy that is even slightly stale sends
	 * directly while items are already waiting - so the newest message reaches
	 * the moderator ahead of older ones.
	 */
	ipcMain.handle(
		'groupChat:submitMessage',
		withIpcErrorLogging(
			handlerOpts('submitMessage'),
			async (
				id: string,
				item: GroupChatQueuedItem
			): Promise<ReturnType<typeof submitMessage> extends Promise<infer R> ? R : never> => {
				assertGroupChatProviderProcessesEnabled();
				return submitMessage(id, item);
			}
		)
	);

	ipcMain.handle(
		'groupChat:getQueue',
		withIpcErrorLogging(handlerOpts('getQueue'), async (id: string) => getQueue(id))
	);

	ipcMain.handle(
		'groupChat:queueAdd',
		withIpcErrorLogging(handlerOpts('queueAdd'), async (id: string, item: GroupChatQueuedItem) =>
			addToQueue(id, item)
		)
	);

	ipcMain.handle(
		'groupChat:queueRemove',
		withIpcErrorLogging(handlerOpts('queueRemove'), async (id: string, itemId: string) =>
			removeFromQueue(id, itemId)
		)
	);

	ipcMain.handle(
		'groupChat:queueReorder',
		withIpcErrorLogging(
			handlerOpts('queueReorder'),
			async (id: string, itemId: string, toIndex: number) => reorderQueue(id, itemId, toIndex)
		)
	);

	ipcMain.handle(
		'groupChat:queueResume',
		withIpcErrorLogging(handlerOpts('queueResume'), async (id: string) => resumeQueueFor(id))
	);

	// Steer a queued message into the round that is running instead of waiting
	// for it to end. Never throws for an outcome: a refusal is an answer to show.
	ipcMain.handle(
		'groupChat:queueSteer',
		withIpcErrorLogging(handlerOpts('queueSteer'), async (id: string, itemId: string) =>
			steerQueuedItem(id, itemId)
		)
	);

	// Steer NEW text (the room composer's draft) into the running round. Nothing is
	// queued here on any outcome; the composer decides what a refusal does with it.
	ipcMain.handle(
		'groupChat:steerNew',
		withIpcErrorLogging(
			handlerOpts('steerNew'),
			async (id: string, text: string, readOnly?: boolean) =>
				steerNewMessage(id, text, readOnly === true)
		)
	);

	// Edit one queued message's text and images (the pencil on a queued card).
	ipcMain.handle(
		'groupChat:queueEdit',
		withIpcErrorLogging(
			handlerOpts('queueEdit'),
			async (id: string, itemId: string, patch: GroupChatQueueItemPatch) =>
				editQueuedItem(id, itemId, patch)
		)
	);

	// Stop the moderator for a group chat
	ipcMain.handle(
		'groupChat:stopModerator',
		withIpcErrorLogging(handlerOpts('stopModerator'), async (id: string): Promise<void> => {
			const processManager = getProcessManager();
			await killModerator(id, processManager ?? undefined);
			logger.info(`Stopped moderator for group chat: ${id}`, LOG_CONTEXT);
		})
	);

	// Stop all activity in a group chat (moderator + all participants)
	ipcMain.handle(
		'groupChat:stopAll',
		withIpcErrorLogging(handlerOpts('stopAll'), async (id: string): Promise<void> => {
			const processManager = getProcessManager();
			logger.info(`Stopping all activity in group chat: ${id}`, LOG_CONTEXT);

			// Kill moderator and all participant sessions
			await killModerator(id, processManager ?? undefined);
			await clearAllParticipantSessions(id, processManager ?? undefined);

			// Clear pending participant tracking so next round starts clean.
			// Without this, a subsequent user message would inherit the old pending Set
			// and trigger synthesis prematurely when those (now-dead) processes "respond".
			clearPendingParticipants(id);

			// Load participants to emit idle states for each
			const chat = await loadGroupChat(id);
			if (chat) {
				for (const participant of chat.participants) {
					groupChatEmitters.emitParticipantState?.(id, participant.name, 'idle');
				}
			}

			// Emit idle state for the group chat
			// D8: Stop All holds the queue. Nobody presses it expecting the room to
			// start again, and the send path auto-restarts a moderator that is not
			// running - so without this the next queued item respawns what was just
			// killed.
			await pauseQueueFor(id);
			groupChatEmitters.emitStateChange?.(id, 'idle');

			logger.info(`Stopped all activity in group chat: ${id}`, LOG_CONTEXT);
		})
	);

	// Report that an Auto Run batch triggered by !autorun has completed
	// Called by the renderer's batch processor onComplete handler to notify the
	// group chat router so it can trigger the synthesis round.
	ipcMain.handle(
		'groupChat:reportAutoRunComplete',
		withIpcErrorLogging(
			handlerOpts('reportAutoRunComplete'),
			async (groupChatId: string, participantName: string, summary: string): Promise<void> => {
				assertGroupChatProviderProcessesEnabled();
				await waitForPromptsReady();
				logger.info(
					`Auto Run complete for participant ${participantName} in ${groupChatId}`,
					LOG_CONTEXT
				);
				const processManager = getProcessManager();

				// Log the autorun summary as the participant's response
				await routeAgentResponse(
					groupChatId,
					participantName,
					summary,
					processManager ?? undefined
				);

				// Reset participant state to idle (mirrors what exit-listener does for regular participants).
				// Without this the participant card stays "Working" because no process exit fires for
				// autorun participants (the batch runs in a separate Maestro session, not a group-chat session).
				groupChatEmitters.emitParticipantState?.(groupChatId, participantName, 'idle');

				// Signal the renderer to definitively complete the batch run for this participant.
				// In the happy path this is a no-op (COMPLETE_BATCH was already dispatched by startBatchRun).
				// In edge cases (synthesis re-triggered a second batch, or the process was slow to exit)
				// this ensures the AUTO badge and progress bar are always cleared.
				groupChatEmitters.emitAutoRunBatchComplete?.(groupChatId, participantName);

				// Mark participant as done and trigger synthesis if all participants have responded.
				// Unlike regular participants (whose process exit triggers this via exit-listener),
				// autorun participants never exit a group-chat process - the batch runs as a separate
				// Maestro session - so we must call markParticipantResponded here.
				const agentDetector = getAgentDetector();
				const isLast = markParticipantResponded(groupChatId, participantName);
				if (isLast) {
					// Same split as the exit listener and the participant timeout: the
					// room is finished whether or not synthesis can run, so the clear
					// must not ride on the spawn's preconditions. A synthesis THROW has
					// to settle the room too - this one is awaited rather than caught,
					// so a rejection used to leave the room on 'agent-working' with its
					// power block held, which the quit dialog reports as a running chat.
					if (processManager && agentDetector) {
						logger.info(
							`All participants responded after autorun, spawning synthesis for ${groupChatId}`,
							LOG_CONTEXT
						);
						try {
							await spawnModeratorSynthesis(groupChatId, processManager, agentDetector);
						} catch (err) {
							logger.error(
								`Failed to spawn synthesis after autorun for ${groupChatId}`,
								LOG_CONTEXT,
								{ error: err, participantName }
							);
							settleGroupChatToIdle(groupChatId);
							throw err;
						}
					} else {
						settleGroupChatToIdle(groupChatId);
					}
				}
			}
		)
	);

	// Get the moderator session ID (for checking if active)
	ipcMain.handle(
		'groupChat:getModeratorSessionId',
		withIpcErrorLogging(
			handlerOpts('getModeratorSessionId'),
			async (id: string): Promise<string | null> => {
				return getModeratorSessionId(id) ?? null;
			}
		)
	);

	// ========== Participant Handlers ==========

	// Add a participant to the group chat
	ipcMain.handle(
		'groupChat:addParticipant',
		withIpcErrorLogging(
			handlerOpts('addParticipant'),
			async (
				id: string,
				name: string,
				agentId: string,
				cwd?: string
			): Promise<GroupChatParticipant> => {
				assertGroupChatProviderProcessesEnabled();
				await waitForPromptsReady();
				const processManager = getProcessManager();
				if (!processManager) {
					throw new Error('Process manager not initialized');
				}

				const agentDetector = getAgentDetector();
				const customEnvVars = getCustomEnvVars?.(agentId);
				const agentConfigValues = getAgentConfig?.(agentId) || {};

				logger.info(`Adding participant ${name} (${agentId}) to ${id}`, LOG_CONTEXT);
				const participant = await addParticipant(
					id,
					name,
					agentId,
					processManager,
					cwd || os.homedir(),
					agentDetector ?? undefined,
					agentConfigValues,
					customEnvVars
				);
				logger.info(`Added participant: ${name}`, LOG_CONTEXT);
				return participant;
			}
		)
	);

	// Send a message to a specific participant
	ipcMain.handle(
		'groupChat:sendToParticipant',
		withIpcErrorLogging(
			handlerOpts('sendToParticipant'),
			async (id: string, name: string, message: string, images?: string[]): Promise<void> => {
				assertGroupChatProviderProcessesEnabled();
				await waitForPromptsReady();
				const processManager = getProcessManager();
				await sendToParticipant(id, name, message, processManager ?? undefined);

				logger.debug(`Sent message to participant ${name} in ${id}`, LOG_CONTEXT, {
					messageLength: message.length,
					imageCount: images?.length ?? 0,
				});
			}
		)
	);

	// Remove a participant from the group chat
	ipcMain.handle(
		'groupChat:removeParticipant',
		withIpcErrorLogging(
			handlerOpts('removeParticipant'),
			async (id: string, name: string): Promise<GroupChat | null> => {
				const processManager = getProcessManager();
				const removal = await removeParticipant(id, name, processManager ?? undefined);
				if (removal) {
					if (removal.removed) {
						groupChatEmitters.emitParticipantsChanged?.(id, removal.chat.participants);
						await noteWorkflowParticipantRemoved(id, name);
					}
					logger.info(
						removal.removed
							? `Removed participant ${name} from ${id}`
							: `Remove participant no-op for ${name} in ${id}`,
						LOG_CONTEXT,
						{
							participantCount: removal.chat.participants.length,
						}
					);
				} else {
					logger.info(`Remove participant skipped for missing group chat ${id}`, LOG_CONTEXT, {
						participant: name,
					});
				}
				return removal?.chat ?? null;
			}
		)
	);

	// Reset participant context - summarize current session and start fresh
	ipcMain.handle(
		'groupChat:resetParticipantContext',
		withIpcErrorLogging(
			handlerOpts('resetParticipantContext'),
			async (
				groupChatId: string,
				participantName: string,
				cwd?: string
			): Promise<{ newAgentSessionId: string }> => {
				assertGroupChatProviderProcessesEnabled();
				logger.info(
					`Resetting context for participant ${participantName} in ${groupChatId}`,
					LOG_CONTEXT
				);

				const chat = await loadGroupChat(groupChatId);
				if (!chat) {
					throw new Error(`Group chat not found: ${groupChatId}`);
				}

				const participant = chat.participants.find((p) => p.name === participantName);
				if (!participant) {
					throw new Error(`Participant not found: ${participantName}`);
				}

				const processManager = getProcessManager();
				if (!processManager) {
					throw new Error('Process manager not initialized');
				}

				const agentDetector = getAgentDetector();
				if (!agentDetector) {
					throw new Error('Agent detector not initialized');
				}

				// Get the group chat folder for file access
				const groupChatFolder = getGroupChatDir(groupChatId);
				const effectiveCwd = cwd || os.homedir();

				// Build a context summary prompt to ask the agent to summarize its current state
				const summaryPrompt = `You are "${participantName}" in the group chat "${chat.name}".
The shared group chat folder is: ${groupChatFolder}

Your context window is getting full. Please provide a concise summary of:
1. What you've been working on in this group chat
2. Key decisions made and their rationale
3. Current state of any ongoing tasks
4. Important context that should be preserved for continuity

This summary will be used to initialize your fresh session so you can continue seamlessly.

Respond with ONLY the summary text, no additional commentary.`;

				// A participant record only carries `sshRemoteName`, not the remote's
				// id, so resolve the SSH config off the agent this participant was
				// added from. Participants are always named after that agent (see
				// the auto-add path in group-chat-router), so an exact name match is
				// the same association the router uses when it dispatches a turn.
				// Without this the summary would resume a remote agent session on the
				// local machine, where that session does not exist (issue #1416).
				const participantSshRemoteConfig = resolveParticipantSshRemoteConfig(participant);

				// Local Models assignment first. Only `use-provider` (the
				// default) continues to the agent turn below, unchanged.
				const assigned = await summarizeParticipantWithAssignedModel({
					logPath: chat.logPath,
					chatName: chat.name,
					participantName,
					safeSend,
				});

				const utility = resolveTaskProvider(
					settingsReader(getSettingsStore()),
					'tab-summary',
					participant.agentId
				);
				const cheapSummary = cheapTurnSettings(utility.agentType as ToolType);

				// Use the shared groomContext utility to get the summary
				// This spawns a batch process, collects the response, and handles cleanup
				let summaryResponse = assigned.handled
					? (assigned.summary ?? '')
					: 'No summary available - starting fresh session.';
				// A hosted participant's session is on its host. The summary seeds nothing yet, so the
				// reset goes on without one instead of resuming that session over SSH from here.
				const sourceAgentId = findParticipantSourceSession(participant)?.id;
				const runsOnHost = !!sourceAgentId && !!hostedTurnRunner(sourceAgentId);
				if (!assigned.handled && !runsOnHost) {
					try {
						const result = await groomContext(
							{
								projectRoot: effectiveCwd,
								agentType: utility.agentType,
								prompt: utility.usesMappedProvider ? assigned.providerPrompt : summaryPrompt,
								// A mapped provider gets the chat transcript in a fresh turn;
								// the participant's native session belongs to its own provider.
								agentSessionId: utility.usesMappedProvider ? undefined : participant.agentSessionId,
								readOnlyMode: true, // Summary is read-only
								disableTools: utility.usesMappedProvider || undefined,
								timeoutMs: 60000, // 60 second timeout for summary
								// Pinned to the bottom of both ladders, same as a history
								// synopsis. Safe because this is a LEAF turn: it resumes the
								// participant's finished session and the caller keeps only
								// `response` and `durationMs`, discarding any session id - so
								// the cheap model cannot follow the conversation forward into
								// the participant's next real turn.
								sessionCustomModel: utility.usesMappedProvider
									? utility.modelId
									: cheapSummary.model,
								sessionCustomEffort: utility.usesMappedProvider ? undefined : cheapSummary.effort,
								agentConfigValues: utility.usesMappedProvider
									? (getAgentConfigsStore().get('configs', {})[utility.agentType] ?? {})
									: undefined,
								sessionSshRemoteConfig: participantSshRemoteConfig,
								claudeTokenSource: utility.usesMappedProvider
									? undefined
									: resolveParticipantClaudeTokenSource(participant),
								sshStore: participantSshRemoteConfig?.enabled
									? createSshRemoteStoreAdapter(getSettingsStore())
									: undefined,
							},
							processManager,
							agentDetector
						);
						summaryResponse = result.response;
						logger.info(`Context summary collected for ${participantName}`, LOG_CONTEXT, {
							responseLength: summaryResponse.length,
							durationMs: result.durationMs,
						});
					} catch (error) {
						// Expected grooming failures are fully recovered by the fresh-session
						// fallback just below, so they aren't worth a Sentry breadcrumb. Only
						// unexpected grooming failures get reported.
						if (!isExpectedGroomingFailure(error)) {
							void captureException(error);
						}
						logger.warn(`Summary generation failed for ${participantName}: ${error}`, LOG_CONTEXT);
					}
				}

				// Generate a new agent session ID (the actual UUID will be set when the agent responds)
				const newSessionMarker = uuidv4();

				// Update the participant with a cleared agentSessionId
				// The next interaction will establish a new session
				await updateParticipant(groupChatId, participantName, {
					agentSessionId: undefined, // Clear to force new session
					contextUsage: 0, // Reset context usage
				});

				// Emit participants changed event
				const updatedChat = await loadGroupChat(groupChatId);
				if (updatedChat) {
					groupChatEmitters.emitParticipantsChanged?.(groupChatId, updatedChat.participants);
				}

				logger.info(
					`Reset context for ${participantName}, new session marker: ${newSessionMarker}`,
					LOG_CONTEXT
				);

				return { newAgentSessionId: newSessionMarker };
			}
		)
	);

	// ========== History Handlers ==========

	// Get all history entries for a group chat
	ipcMain.handle(
		'groupChat:getHistory',
		withIpcErrorLogging(
			handlerOpts('getHistory'),
			async (id: string): Promise<GroupChatHistoryEntry[]> => {
				logger.debug(`Getting history for group chat: ${id}`, LOG_CONTEXT);
				const entries = await getGroupChatHistory(id);
				logger.debug(`Retrieved ${entries.length} history entries for ${id}`, LOG_CONTEXT);
				return entries;
			}
		)
	);

	// Add a history entry (called internally by the moderator flow)
	ipcMain.handle(
		'groupChat:addHistoryEntry',
		withIpcErrorLogging(
			handlerOpts('addHistoryEntry'),
			async (
				id: string,
				entry: Omit<GroupChatHistoryEntry, 'id'>
			): Promise<GroupChatHistoryEntry> => {
				logger.debug(`Adding history entry to ${id}`, LOG_CONTEXT, {
					type: entry.type,
					participant: entry.participantName,
				});
				const created = await addGroupChatHistoryEntry(id, entry);
				// Emit to renderer
				groupChatEmitters.emitHistoryEntry?.(id, created);
				return created;
			}
		)
	);

	// Delete a history entry
	ipcMain.handle(
		'groupChat:deleteHistoryEntry',
		withIpcErrorLogging(
			handlerOpts('deleteHistoryEntry'),
			async (groupChatId: string, entryId: string): Promise<boolean> => {
				logger.debug(`Deleting history entry ${entryId} from ${groupChatId}`, LOG_CONTEXT);
				return deleteGroupChatHistoryEntry(groupChatId, entryId);
			}
		)
	);

	// Clear all history for a group chat
	ipcMain.handle(
		'groupChat:clearHistory',
		withIpcErrorLogging(handlerOpts('clearHistory'), async (id: string): Promise<void> => {
			logger.info(`Clearing history for group chat: ${id}`, LOG_CONTEXT);
			await clearGroupChatHistory(id);
		})
	);

	// Get the history file path (for AI context integration)
	ipcMain.handle(
		'groupChat:getHistoryFilePath',
		withIpcErrorLogging(
			handlerOpts('getHistoryFilePath'),
			async (id: string): Promise<string | null> => {
				return getGroupChatHistoryFilePath(id);
			}
		)
	);

	// Get all images from a group chat as base64 data URLs
	ipcMain.handle(
		'groupChat:getImages',
		withIpcErrorLogging(
			handlerOpts('getImages'),
			async (id: string): Promise<Record<string, string>> => {
				const chat = await loadGroupChat(id);
				if (!chat) {
					throw new Error(`Group chat not found: ${id}`);
				}

				const images: Record<string, string> = {};
				const fs = await import('fs/promises');
				const path = await import('path');

				try {
					const files = await fs.readdir(chat.imagesDir);
					const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

					for (const file of files) {
						const ext = path.extname(file).toLowerCase();
						if (imageExtensions.includes(ext)) {
							const filePath = path.join(chat.imagesDir, file);
							const buffer = await fs.readFile(filePath);
							const mimeType =
								ext === '.png'
									? 'image/png'
									: ext === '.gif'
										? 'image/gif'
										: ext === '.webp'
											? 'image/webp'
											: 'image/jpeg';
							images[file] = `data:${mimeType};base64,${buffer.toString('base64')}`;
						}
					}
				} catch (error: unknown) {
					// Directory might not exist or be empty, that's fine
					if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
						logger.warn(`Error reading images directory: ${error}`, LOG_CONTEXT);
					}
				}

				logger.debug(`Retrieved ${Object.keys(images).length} images from ${id}`, LOG_CONTEXT);
				return images;
			}
		)
	);

	// ========== Event Emission Helpers ==========
	// These are stored in module scope for access by the exported emitters

	/**
	 * Emit a new message event to the renderer.
	 * Called when a new message is added to any group chat.
	 */
	groupChatEmitters.emitMessage = (groupChatId: string, message: GroupChatMessage): void => {
		safeSend('groupChat:message', groupChatId, message);
		groupChatEvents.emit('message', groupChatId, message);
	};

	/**
	 * Each chat's last known moderator state.
	 *
	 * Main owns the queue now, so it cannot ask a renderer whether the moderator
	 * is idle: a client may be asleep, reloading, or absent entirely. Recorded
	 * from `emitStateChange` below, which is the single funnel every transition
	 * already goes through.
	 */

	installGroupChatQueue({
		broadcast: (groupChatId, state) => safeSend('groupChat:queueState', groupChatId, state),
		send: sendUserMessageToModerator,
		postSystemMessage: async (groupChatId, content) => {
			// Same path a normal system message takes: write to the chat's own log
			// and tell every client, so the warning survives a reload rather than
			// living only in whichever renderer happened to be open.
			const chat = await loadGroupChat(groupChatId);
			if (!chat) return;
			await appendToLog(chat.logPath, 'system', content);
			groupChatEmitters.emitMessage?.(groupChatId, {
				timestamp: new Date().toISOString(),
				from: 'system',
				content,
			});
		},
		// Absent means nothing has run yet, which is idle.
		isIdle: (groupChatId) => getGroupChatState(groupChatId) === 'idle',
		steer: async (groupChatId, text, readOnly) => {
			const processManager = getProcessManager();
			const steer = processManager?.steer?.bind(processManager);
			if (!steer) {
				return { outcome: 'unavailable', detail: 'the process manager cannot steer a turn' };
			}
			return steerRunningRound(groupChatId, { text, readOnly }, { steer });
		},
	});

	/**
	 * Emit a state change event to the renderer.
	 * Called when the group chat state changes (idle, moderator-thinking, agent-working).
	 */
	groupChatEmitters.emitStateChange = (groupChatId: string, state: GroupChatState): void => {
		// The queue drains in MAIN, so main needs its own answer to "is the
		// moderator free?". This emitter is the one funnel every state change
		// already passes through, so the map is recorded here rather than being
		// re-derived somewhere that could disagree with what clients were told.
		publishGroupChatState(groupChatId, state);
		safeSend('groupChat:stateChange', groupChatId, state);
		onModeratorStateChanged(groupChatId, state === 'idle');
	};

	/**
	 * Emit a participants changed event to the renderer.
	 * Called when participants are added or removed from a group chat.
	 */
	groupChatEmitters.emitParticipantsChanged = (
		groupChatId: string,
		participants: GroupChatParticipant[]
	): void => {
		safeSend('groupChat:participantsChanged', groupChatId, participants);
	};

	/**
	 * Emit moderator usage stats to the renderer.
	 * Called when the moderator process reports usage statistics.
	 */
	groupChatEmitters.emitModeratorUsage = (groupChatId: string, usage: ModeratorUsage): void => {
		safeSend('groupChat:moderatorUsage', groupChatId, usage);
	};

	/**
	 * Emit a new history entry event to the renderer.
	 * Called when a new history entry is added to any group chat.
	 */
	groupChatEmitters.emitHistoryEntry = (
		groupChatId: string,
		entry: GroupChatHistoryEntry
	): void => {
		safeSend('groupChat:historyEntry', groupChatId, entry);
	};

	/**
	 * Emit a participant state change event to the renderer.
	 * Called when a participant starts or finishes working.
	 */
	groupChatEmitters.emitParticipantState = (
		groupChatId: string,
		participantName: string,
		state: ParticipantState
	): void => {
		logger.info(
			`[GroupChat:IPC] emitParticipantState: chatId=${groupChatId}, participant=${participantName}, state=${state}`
		);
		safeSend('groupChat:participantState', groupChatId, participantName, state);
		logger.info(`[GroupChat:IPC] Sent 'groupChat:participantState' event`);
	};

	/**
	 * Emit a moderator session ID change event to the renderer.
	 * Called when the moderator's real agent session ID is captured.
	 */
	groupChatEmitters.emitModeratorSessionIdChanged = (
		groupChatId: string,
		sessionId: string
	): void => {
		safeSend('groupChat:moderatorSessionIdChanged', groupChatId, sessionId);
	};

	/**
	 * Emit an Auto Run trigger event to the renderer.
	 * Called when the moderator issues !autorun @AgentName so the renderer can
	 * start a proper batch run through useBatchProcessor for full UI feedback.
	 */
	groupChatEmitters.emitAutoRunTriggered = (
		groupChatId: string,
		participantName: string,
		filename?: string,
		agentId?: string
	): void => {
		safeSend('groupChat:autoRunTriggered', groupChatId, participantName, filename, agentId);
	};

	/**
	 * Tell the renderer to force-complete the batch run for an autorun participant.
	 * Fired on both normal completion (reportAutoRunComplete) and on the timeout path,
	 * so the AUTO badge and progress bar are always cleaned up regardless of how the
	 * participant's involvement ends.
	 */
	groupChatEmitters.emitAutoRunBatchComplete = (
		groupChatId: string,
		participantName: string
	): void => {
		safeSend('groupChat:autoRunBatchComplete', groupChatId, participantName);
	};

	/**
	 * Emit live output chunks from a participant to the renderer.
	 * Called as data streams in from participant processes, and from the
	 * moderator's under MODERATOR_LIVE_OUTPUT_NAME.
	 */
	groupChatEmitters.emitParticipantLiveOutput = (
		groupChatId: string,
		participantName: string,
		chunk: string
	): void => {
		safeSend('groupChat:participantLiveOutput', groupChatId, participantName, chunk);
	};

	/** Tell the renderer a chat's staged workflow run changed (null: it holds none now). */
	groupChatEmitters.emitWorkflowRunChanged = (
		groupChatId: string,
		run: GroupChatWorkflowRun | null
	): void => {
		safeSend('groupChat:workflowRunChanged', groupChatId, run);
	};

	logger.info('Registered Group Chat IPC handlers', LOG_CONTEXT);
}

type AssignedParticipantSummary =
	| { handled: false; providerPrompt: string }
	| { handled: true; summary: string | null };

/**
 * Summarize a participant with the `tab-summary` Local Models assignment, when
 * it is a local model or an endpoint.
 *
 * `use-provider` (the default) is not handled here: the caller keeps its
 * agent turn. Every other verdict is handled, and none falls back to an agent:
 *   - `off` skips the summary. The reset itself does not depend on it.
 *   - `unavailable` skips it and tells the user once why.
 *   - `cancelled` (the timeout) skips it.
 *
 * The agent path resumes the participant's own provider session, which a local
 * model cannot open. So this reads the group chat log instead: the messages
 * the participant sent and received, which is what continuity needs.
 *
 * SSH: a local model runs on THIS machine even for a remote participant. The
 * chat log already lives here, so nothing leaves the machine that was not on it.
 */
async function summarizeParticipantWithAssignedModel(options: {
	logPath: string;
	chatName: string;
	participantName: string;
	safeSend: SafeSendFn;
}): Promise<AssignedParticipantSummary> {
	const { logPath, chatName, participantName, safeSend } = options;
	const transcript = formatChatHistoryForPrompt(
		await readLog(logPath),
		LOCAL_PARTICIPANT_SUMMARY_HISTORY
	);
	const system = getPrompt('group-chat-participant-summary-local');
	const prompt = `Participant: ${participantName}\nGroup chat: ${chatName}\n\nTranscript (oldest first):\n${transcript}`;
	let verdict: Awaited<ReturnType<typeof runLocalTask>>;
	try {
		verdict = await runLocalTask('tab-summary', {
			system,
			prompt,
			maxTokens: LOCAL_PARTICIPANT_SUMMARY_MAX_TOKENS,
			signal: AbortSignal.timeout(PARTICIPANT_SUMMARY_TIMEOUT_MS),
		});
	} catch (error) {
		// The router throws only for an unclassified engine failure: a bug worth
		// reporting, but the summary is optional, so the reset goes ahead.
		void captureException(error);
		logger.error('Participant summary on the assigned model failed', LOG_CONTEXT, {
			error: String(error),
		});
		return { handled: true, summary: null };
	}
	switch (verdict.status) {
		case 'use-provider':
			return { handled: false, providerPrompt: `${system}\n\n${prompt}` };
		case 'off':
			return { handled: true, summary: null };
		case 'cancelled':
			logger.warn('Participant summary on the assigned model timed out', LOG_CONTEXT, {
				source: verdict.source,
			});
			return { handled: true, summary: null };
		case 'unavailable':
			reportLocalTaskUnavailable({ safeSend, taskId: 'tab-summary', verdict });
			return { handled: true, summary: null };
		case 'ok':
			clearLocalTaskNotice('tab-summary');
			logger.info(`Context summary collected for ${participantName}`, LOG_CONTEXT, {
				source: verdict.source,
				responseLength: verdict.text.length,
				durationMs: verdict.durationMs,
			});
			return { handled: true, summary: verdict.text.trim() };
	}
}
