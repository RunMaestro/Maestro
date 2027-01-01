/**
 * @file group-chat-router.ts
 * @description Message routing for the Group Chat feature, bound to the desktop.
 *
 * Routes messages between:
 * - User -> Moderator
 * - Moderator -> Participants (via @mentions)
 * - Participants -> Moderator
 *
 * The engine lives in the library (`src/shared/maestro-lib/groupchat/router.ts`);
 * `desktop-engine.ts` builds the desktop's one instance over its own storage,
 * emitters, prompts and process manager. This module keeps every function name and
 * signature the main process already imports, each a binding to that instance. The
 * two arguments the engine replaced (`processManager`, `agentDetector`) become a
 * launcher here, built per call.
 */

import type { AgentDetector } from '../agents';
import { setGetCustomShellPathCallback } from './group-chat-config';
import {
	createDesktopTurnStopper,
	desktopGroupChatEngine as engine,
	desktopLauncherFor,
} from './desktop-engine';
import type { IProcessManager } from './group-chat-moderator';
import type { SteeringResultFrame } from '../../shared/chatSteering';
import type { GroupChatSteerResult } from '../../shared/groupChatSteering';
import type { AddParticipantByAgentIdResult } from '../../shared/maestro-lib/groupchat/router';
import type { GroupChatWorkflowRun } from '../../shared/group-chat-workflow-types';
import type { WorkflowEditResult } from '../../shared/maestro-lib/groupchat/workflow/actions';

export {
	canSpawnGroupChatAgent,
	moderatorCwd,
	extractMentions,
	extractAllMentions,
	extractAutoRunDirectives,
	findParticipantForMention,
	isDeletedGroupChatFailure,
	type AddParticipantByAgentIdResult,
	type AutoRunDirective,
	type GroupChatSessionInfo,
} from '../../shared/maestro-lib/groupchat/router';

export {
	setGetSessionsCallback,
	setGetCustomEnvVarsCallback,
	setGetAgentConfigCallback,
	setGetModeratorSettingsCallback,
	setSshStore,
	type GetSessionsCallback,
	type GetCustomEnvVarsCallback,
	type GetAgentConfigCallback,
	type GetModeratorSettingsCallback,
} from './desktop-engine';

// Re-export setGetCustomShellPathCallback for index.ts to use
export { setGetCustomShellPathCallback };

/**
 * Records proof of life for whichever moderator or participant owns `sessionId`,
 * restarting its silence budget. Unknown or non-group-chat session ids are
 * ignored, so the caller can hand over every chunk it sees without pre-filtering.
 */
export function noteGroupChatActivity(sessionId: string): void {
	engine.noteActivity(sessionId);
}

/** Wakes any delegation waiting for a busy agent to finish (replaces waiting out the 5s poll). */
export function notifyGroupChatAgentIdle(): void {
	engine.notifyAgentIdle();
}

/** Clears cached moderator delta/replay state when moderator settings or agent change. */
export function resetGroupChatModeratorSessionState(groupChatId: string): void {
	engine.resetModeratorSessionState(groupChatId);
}

/** Clears cached participant delta watermark when a participant's context is reset. */
export function resetGroupChatParticipantWatermark(
	groupChatId: string,
	participantName: string
): void {
	engine.resetParticipantWatermark(groupChatId, participantName);
}

/** Puts a room back to rest: clears the running state and releases its power block. */
export function settleGroupChatToIdle(groupChatId: string): void {
	engine.settleGroupChatToIdle(groupChatId);
}

/**
 * Registers a silence budget for the moderator. If it goes quiet (or runs past its
 * single-turn limit), its process is killed and the room is reset to idle.
 */
export function setModeratorResponseTimeout(
	groupChatId: string,
	processManager?: IProcessManager,
	sessionId?: string
): void {
	engine.setModeratorResponseTimeout(
		groupChatId,
		processManager ? createDesktopTurnStopper(processManager) : undefined,
		sessionId
	);
}

/** Cancels the moderator response timeout (called when the moderator process exits). */
export function clearModeratorResponseTimeout(groupChatId: string): void {
	engine.clearModeratorResponseTimeout(groupChatId);
}

/** Gets the current read-only state for a group chat. */
export function getGroupChatReadOnlyState(groupChatId: string): boolean {
	return engine.getGroupChatReadOnlyState(groupChatId);
}

/** The staged workflow run a chat holds, or null. */
export function getWorkflowRun(groupChatId: string): Promise<GroupChatWorkflowRun | null> {
	return engine.getWorkflowRun(groupChatId);
}

/** End a chat's active workflow run (cancelled or stopped). Null when it held none. */
export function cancelWorkflow(
	groupChatId: string,
	reason?: string
): Promise<GroupChatWorkflowRun | null> {
	return engine.cancelWorkflow(groupChatId, reason);
}

/** Hide a chat's finished workflow banner. Null when it holds no finished run. */
export function dismissWorkflow(groupChatId: string): Promise<GroupChatWorkflowRun | null> {
	return engine.dismissWorkflow(groupChatId);
}

/** Change a stage of a chat's active workflow that has not started. */
export function editWorkflowStage(groupChatId: string, edit: unknown): Promise<WorkflowEditResult> {
	return engine.editWorkflowStage(groupChatId, edit);
}

/** Forget a chat's workflow run: the chat was deleted or archived. */
export function forgetWorkflow(groupChatId: string): Promise<void> {
	return engine.forgetWorkflow(groupChatId);
}

/** A participant left the chat: warn when a workflow stage still lists it. */
export function noteWorkflowParticipantRemoved(
	groupChatId: string,
	participantName: string
): Promise<void> {
	return engine.noteWorkflowParticipantRemoved(groupChatId, participantName);
}

/** Clears all pending participants for a group chat (and their timeouts). */
export function clearPendingParticipants(groupChatId: string): void {
	engine.clearPendingParticipants(groupChatId);
}

/** Clears the active task session tracked for a participant. */
export function clearActiveParticipantTaskSession(
	groupChatId: string,
	participantName: string
): void {
	engine.clearActiveParticipantTaskSession(groupChatId, participantName);
}

/**
 * Marks a participant as having responded (removes from pending, cancels timeout).
 * Returns true if this was the last pending participant.
 */
export function markParticipantResponded(groupChatId: string, participantName: string): boolean {
	return engine.markParticipantResponded(groupChatId, participantName);
}

/**
 * Reports that a renderer-driven Auto Run batch completed for a participant,
 * routing through the shared engine completion path so active fan-out ownership
 * is always respected.
 */
export async function autoRunCompleted(
	groupChatId: string,
	participantName: string,
	summary: string,
	processManager?: IProcessManager,
	agentDetector?: AgentDetector
): Promise<void> {
	return engine.autoRunCompleted(
		groupChatId,
		participantName,
		summary,
		desktopLauncherFor(processManager, agentDetector)
	);
}

/** The one process-manager call steering needs. */
export interface GroupChatSteeringChannel {
	steer(processId: string, text: string): Promise<SteeringResultFrame>;
}

/**
 * Types a user message into the round running in a chat (the moderator's turn,
 * or the working participants) and records it in the room when a turn takes it.
 */
export function steerRunningRound(
	groupChatId: string,
	message: { text: string; readOnly?: boolean },
	channel: GroupChatSteeringChannel
): Promise<GroupChatSteerResult> {
	return engine.steerRunningRound(groupChatId, message, (processId, text) =>
		channel.steer(processId, text)
	);
}

/**
 * Settles a steered message with its turn's transcript verdict. Returns the message
 * when no turn it went to took it, so the caller can queue it again.
 */
export function groupChatSteeringVerdict(processId: string, verdict: SteeringResultFrame) {
	return engine.steeringVerdict(processId, verdict);
}

/** The steered messages a turn exited without settling, so the caller can hold them. */
export function unsettledGroupChatSteersOnExit(processId: string) {
	return engine.unsettledSteersOnExit(processId);
}

/**
 * Routes a user message to the moderator.
 *
 * Spawns a batch process for the moderator to handle this specific message.
 * The chat history is included in the system prompt for context.
 *
 * @param processManager - The process manager (optional)
 * @param agentDetector - The agent detector for resolving agent commands (optional)
 */
export async function routeUserMessage(
	groupChatId: string,
	message: string,
	processManager?: IProcessManager,
	agentDetector?: AgentDetector,
	readOnly?: boolean,
	images?: string[],
	routingRetry?: Parameters<typeof engine.routeUserMessage>[5]
): Promise<void> {
	await engine.routeUserMessage(
		groupChatId,
		message,
		desktopLauncherFor(processManager, agentDetector),
		readOnly,
		images,
		routingRetry
	);
	// A process manager with no detector can log the message but cannot resolve the
	// moderator's command, which is a caller error rather than a quiet no-op.
	if (processManager && !agentDetector) {
		throw new Error('AgentDetector not available');
	}
}

/**
 * Routes a moderator response, forwarding to mentioned agents.
 *
 * @param processManager - The process manager (optional)
 * @param agentDetector - The agent detector for resolving agent commands (optional)
 * @param readOnly - Optional flag indicating read-only mode (propagates to participants)
 */
export async function routeModeratorResponse(
	groupChatId: string,
	message: string,
	processManager?: IProcessManager,
	agentDetector?: AgentDetector,
	readOnly?: boolean
): Promise<void> {
	await engine.routeModeratorResponse(
		groupChatId,
		message,
		desktopLauncherFor(processManager, agentDetector),
		readOnly
	);
}

/**
 * Routes an agent's response back to the moderator: logs it, updates the
 * participant's stats, and records the history entry. The process manager is
 * accepted for API compatibility and unused.
 */
export async function routeAgentResponse(
	groupChatId: string,
	participantName: string,
	message: string,
	_processManager?: IProcessManager
): Promise<void> {
	await engine.routeAgentResponse(groupChatId, participantName, message);
}

/**
 * Spawns a moderator synthesis round to summarize participant responses.
 * Called when the last pending participant has responded.
 */
export async function spawnModeratorSynthesis(
	groupChatId: string,
	processManager: IProcessManager,
	agentDetector: AgentDetector
): Promise<void> {
	const launcher = desktopLauncherFor(processManager, agentDetector);
	if (!launcher) throw new Error('Cannot spawn synthesis without a process manager and detector');
	await engine.spawnModeratorSynthesis(groupChatId, launcher);
}

/**
 * Re-spawn a participant with session recovery context, after its provider session
 * was deleted out of band.
 */
export async function respawnParticipantWithRecovery(
	groupChatId: string,
	participantName: string,
	processManager: IProcessManager,
	agentDetector: AgentDetector
): Promise<void> {
	const launcher = desktopLauncherFor(processManager, agentDetector);
	if (!launcher)
		throw new Error('Cannot respawn a participant without a process manager and detector');
	await engine.respawnParticipantWithRecovery(groupChatId, participantName, launcher);
}

/**
 * Add the agent with this exact GUID to a group chat, without an @mention
 * (`maestro-cli group-chat add`). Links the participant by GUID so a later
 * rename does not break it.
 */
export async function addParticipantByAgentId(
	groupChatId: string,
	agentId: string
): Promise<AddParticipantByAgentIdResult> {
	return engine.addParticipantByAgentId(groupChatId, agentId);
}
