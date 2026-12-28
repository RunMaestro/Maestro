/**
 * Sessions domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: get_sessions,
 * create_session, import_agent, create_worktree_session, delete_session, rename_session,
 * update_session_cwd, update_session_ssh, update_session_config, provider_translation,
 * list_desktop_sessions, get_session_history.
 */

import { createHash } from 'node:crypto';
import { AGENT_IDS } from '../../../../shared/agentIds';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { isCurrentTurnCursor, type CurrentTurnCursor } from '../../../../shared/currentTurn';
import { readBackgroundField } from '../../../../shared/focusPlacement';
import { isTranslationFallback } from '../../../../shared/maestro-lib/translation/types';
import { importInputFromMessage } from '../../../../shared/maestro-lib/runtime/server-requests';
import {
	buildDesktopAgentImportDeps,
	importAgentIntoDesktop,
	type DesktopAgentImportDeps,
} from '../../../federation/import-agent';
import { captureException } from '../../../utils/sentry';
import type { CreateSessionConfig, SessionHistoryResult } from '../../types';
import {
	enrichSessionWithLiveInfo,
	hostRequestRefusal,
	invokeCallbackReply,
	type MessageHandlerFn,
} from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import { resumeHandedTurns } from '../../../pianola/pianola-driver-host';

/**
 * Known agent types for validation - derived from the canonical AGENT_IDS list.
 * Excludes 'terminal' since it's an internal-only agent type.
 */
const VALID_AGENT_TYPES: Set<string> = new Set(AGENT_IDS.filter((id) => id !== 'terminal'));

function computeSessionsVersion(sessions: unknown): string {
	return createHash('sha256').update(canonicalJson(sessions)).digest('base64url').slice(0, 16);
}

export function handleGetSessions(
	ctx: MessageHandlerContext,
	client: WebClient,
	message?: WebClientMessage
): void {
	if (
		ctx.callbacks.getSessions &&
		ctx.callbacks.getLiveSessionInfo &&
		ctx.callbacks.isSessionLive
	) {
		const allSessions = ctx.callbacks.getSessions(client.cli === true);
		const sessionsWithLiveInfo = allSessions.map((s) =>
			enrichSessionWithLiveInfo(s, ctx.callbacks.getLiveSessionInfo, ctx.callbacks.isSessionLive)
		);
		const version = computeSessionsVersion(sessionsWithLiveInfo);
		const requestId = message?.requestId;
		if (typeof message?.ifNoneMatchVersion === 'string' && message.ifNoneMatchVersion === version) {
			ctx.send(client, {
				type: 'sessions_list',
				unchanged: true,
				version,
				...(requestId !== undefined ? { requestId } : {}),
			});
			return;
		}
		ctx.send(client, {
			type: 'sessions_list',
			sessions: sessionsWithLiveInfo,
			version,
			...(requestId !== undefined ? { requestId } : {}),
		});
	}
}

/**
 * Handle create_session message - create a new agent session
 */
export function handleCreateSession(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const name = message.name as string;
	const toolType = message.toolType as string;
	const cwd = message.cwd as string;
	const groupId = message.groupId as string | undefined;

	if (!name || typeof name !== 'string') {
		ctx.sendError(client, 'Missing or invalid name');
		return;
	}

	if (!toolType || !VALID_AGENT_TYPES.has(toolType)) {
		ctx.sendError(client, `Invalid toolType. Must be one of: ${[...VALID_AGENT_TYPES].join(', ')}`);
		return;
	}

	if (!cwd || typeof cwd !== 'string') {
		ctx.sendError(client, 'Missing or invalid cwd');
		return;
	}

	if (!ctx.callbacks.createSession) {
		ctx.sendError(client, 'Session creation not configured');
		return;
	}

	// Extract optional config fields
	const config: CreateSessionConfig = {};
	if (message.nudgeMessage) config.nudgeMessage = message.nudgeMessage as string;
	if (message.autoDrive) config.autoDrive = message.autoDrive;
	if (message.newSessionMessage) config.newSessionMessage = message.newSessionMessage as string;
	if (message.customPath) config.customPath = message.customPath as string;
	if (message.customArgs) config.customArgs = message.customArgs as string;
	if (message.customEnvVars) config.customEnvVars = message.customEnvVars as Record<string, string>;
	if (message.customModel) config.customModel = message.customModel as string;
	if (message.customEffort) config.customEffort = message.customEffort as string;
	if (typeof message.cyberAccessProgram === 'string') {
		config.cyberAccessProgram = message.cyberAccessProgram;
	}
	if (message.customContextWindow)
		config.customContextWindow = message.customContextWindow as number;
	// Provenance for the key above. This allowlist is explicit, so omitting it
	// would silently drop the CLI's `--context-window` intent - the same failure
	// mode as the EDITABLE_KEYS allowlist in the remote patch applier (AD1).
	// Gated on the window actually being accepted: provenance describes a value,
	// so a source-only payload would leave a marker with nothing to describe, and
	// that orphan would then outrank a provider report for whatever window is set
	// later (review of PR #1362).
	if (config.customContextWindow !== undefined && message.contextWindowSource === 'user-edited') {
		config.contextWindowSource = 'user-edited';
	}
	if (message.customProviderPath) config.customProviderPath = message.customProviderPath as string;
	if (message.sessionSshRemoteConfig) {
		config.sessionSshRemoteConfig =
			message.sessionSshRemoteConfig as CreateSessionConfig['sessionSshRemoteConfig'];
	}
	// autoRunFolderPath can be set outside of the agent's cwd (no confinement needed)
	if (message.autoRunFolderPath) config.autoRunFolderPath = message.autoRunFolderPath as string;
	if (typeof message.gatewayUrl === 'string' && message.gatewayUrl) {
		config.gatewayUrl = message.gatewayUrl;
	}
	// Passed as data: the renderer validates it against the provider and the
	// saved sources, and refuses the create for a target it cannot store.
	if (message.runOn !== undefined && message.runOn !== null) config.runOn = message.runOn;
	if (message.seedFromGroup === false) config.seedFromGroup = false;
	// The rest of the New Agent modal's fields, so `duplicate-agent` creates the
	// same agent the modal does. Booleans are copied when present: an explicit
	// `false` is a choice (Adaptive Mode off over SSH, resilience opted out).
	if (Array.isArray(message.additionalDirectories) && message.additionalDirectories.length > 0) {
		config.additionalDirectories =
			message.additionalDirectories as CreateSessionConfig['additionalDirectories'];
	}
	if (typeof message.enableMaestroP === 'boolean') config.enableMaestroP = message.enableMaestroP;
	if (message.maestroPMode === 'interactive' || message.maestroPMode === 'dynamic') {
		config.maestroPMode = message.maestroPMode;
	}
	if (message.maestroPPath) config.maestroPPath = message.maestroPPath as string;
	if (typeof message.retryOnAvailabilityErrors === 'boolean') {
		config.retryOnAvailabilityErrors = message.retryOnAvailabilityErrors;
	}
	if (typeof message.retryOnTokenExhaustion === 'boolean') {
		config.retryOnTokenExhaustion = message.retryOnTokenExhaustion;
	}
	if (message.codexAutoResetOnExhaustion === true) config.codexAutoResetOnExhaustion = true;
	if (message.codexKeepAlive === false) config.codexKeepAlive = false;
	if (message.codexTransport === 'app-server' || message.codexTransport === 'exec') {
		config.codexTransport = message.codexTransport;
	}
	if (message.harnessControlMode === 'native' || message.harnessControlMode === 'current') {
		config.harnessControlMode = message.harnessControlMode;
	}
	if (message.sessionKind === 'agent' || message.sessionKind === 'conversation') {
		config.sessionKind = message.sessionKind;
	}
	const hasConfig = Object.keys(config).length > 0;

	ctx.callbacks
		.createSession(
			name,
			toolType,
			cwd,
			groupId,
			hasConfig ? config : undefined,
			readBackgroundField(message)
		)
		.then((result) => {
			ctx.send(client, {
				type: 'create_session_result',
				success: !!result,
				sessionId: result?.sessionId,
				seededFromGroup: result?.seededFromGroup ?? null,
				skipped: result?.skipped ?? [],
				...(!result && { error: 'Maestro did not confirm that the new agent was saved.' }),
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.send(client, {
				type: 'create_session_result',
				success: false,
				error: error.message,
				requestId: message.requestId,
			});
		});
}

/**
 * Handle import_agent - a Federation lift onto this desktop, when the remote runs Maestro itself.
 * The wire is read by the same parser the headless host uses, and the import by the same rule
 * (`importAgentIntoDesktop()` over `planAgentImport()`). Queued messages reach the renderer
 * through this bridge's own `enqueueCommand`, in the background.
 */
export function handleImportAgent(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const type = 'import_agent_result';
	const reply = (frame: Record<string, unknown>) =>
		ctx.send(client, { type, ...frame, requestId: message.requestId });

	const refusal = hostRequestRefusal(client);
	if (refusal) {
		reply({ success: false, error: refusal });
		return;
	}
	const parsed = importInputFromMessage(message);
	if (!parsed.ok) {
		reply({ success: false, error: parsed.error });
		return;
	}
	const enqueue: DesktopAgentImportDeps['enqueue'] = (
		agentId,
		tabId,
		text,
		images,
		held,
		overrides,
		originHost
	) => {
		if (!ctx.callbacks.enqueueCommand) {
			return Promise.resolve({ success: false, error: 'Enqueue not configured' });
		}
		// One call with every slot spelled out, never `args.push()`: a push onto the tuple is not
		// checked against the slot it lands in, so a slot added in the middle shifted the settings
		// into `control` and the message was lost. Here the same change fails to compile.
		return ctx.callbacks.enqueueCommand(
			agentId,
			text,
			'ai',
			tabId,
			images,
			true, // background
			held === true,
			undefined, // consultChain
			undefined, // mentionRouting
			undefined, // dispatchCallback
			undefined, // control
			overrides, // the settings it was queued with (R55)
			undefined, // agentText
			undefined, // entryId
			originHost // the computer it was sent from
		);
	};

	// The live process table: a replaced copy is read busy from it and stopped on it.
	const processTable = ctx.callbacks.getDebugPackageDeps?.()?.getProcessManager() ?? null;
	importAgentIntoDesktop(parsed.input, buildDesktopAgentImportDeps(enqueue, processTable))
		.then((result) => {
			if (!result.ok) {
				reply({
					success: false,
					error:
						result.code === 'not-found' && !/not found/i.test(result.message)
							? `Not found: ${result.message}`
							: result.message,
				});
				return;
			}
			const { agentId, queued, notices, refusedQueue } = result.receipt;
			reply({
				success: true,
				sessionId: agentId,
				queued,
				...(notices ? { notices } : {}),
				...(refusedQueue ? { refusedQueue } : {}),
			});
		})
		.catch((error) => {
			captureException(error instanceof Error ? error : new Error(String(error)), {
				extra: { area: 'web-server', handler: 'import_agent' },
			});
			reply({
				success: false,
				error: `Failed to import agent: ${error instanceof Error ? error.message : String(error)}`,
			});
		});
}

/**
 * Handle create_worktree_session message - create a new agent in a git
 * worktree branched off an existing parent agent, without an Auto Run
 * playbook. The desktop creates the worktree, builds a child session linked
 * to the parent, and returns the new agent's session id.
 */
export function handleCreateWorktreeSession(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const parentSessionId = message.parentSessionId as string;
	const branchName = message.branchName as string;

	if (!parentSessionId || typeof parentSessionId !== 'string') {
		ctx.sendError(client, 'Missing or invalid parentSessionId');
		return;
	}

	if (!branchName || typeof branchName !== 'string' || branchName.trim() === '') {
		ctx.sendError(client, 'Missing or invalid branchName');
		return;
	}

	if (message.baseBranch !== undefined && typeof message.baseBranch !== 'string') {
		ctx.sendError(client, 'baseBranch must be a string');
		return;
	}

	const config = {
		branchName: branchName.trim(),
		baseBranch: (message.baseBranch as string | undefined)?.trim() || undefined,
	};

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'createWorktreeSession',
		notConfigured: 'Worktree session creation not configured',
		replyType: 'create_worktree_session_result',
		invoke: (cb) => cb(parentSessionId, config, readBackgroundField(message)),
		formatReply: (result) => ({
			success: result.success,
			sessionId: result.sessionId,
			error: result.error,
		}),
		errorPrefix: 'Failed to create worktree session',
	});
}

/**
 * Handle delete_session message - delete an agent session
 */
export function handleDeleteSession(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'deleteSession',
		notConfigured: 'Session deletion not configured',
		replyType: 'delete_session_result',
		invoke: (cb) => cb(sessionId),
		formatReply: (result) => ({ ...result, sessionId }),
		errorPrefix: 'Failed to delete session',
	});
}

/**
 * Handle rename_session message - rename an agent session
 */
export function handleRenameSession(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const newName = message.newName as string;

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	if (!newName || typeof newName !== 'string' || newName.length === 0) {
		ctx.sendError(client, 'Missing or empty newName');
		return;
	}
	if (newName.length > 100) {
		ctx.sendError(client, 'newName must be 100 characters or less');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'renameSession',
		notConfigured: 'Session renaming not configured',
		replyType: 'rename_session_result',
		invoke: (cb) => cb(sessionId, newName),
		formatReply: (success) => ({ success, sessionId, newName }),
		errorPrefix: 'Failed to rename session',
	});
}

/**
 * Handle update_session_cwd message - update an agent's working directory.
 */
export function handleUpdateSessionCwd(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const newCwd = message.newCwd as string;

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	if (!newCwd || typeof newCwd !== 'string' || newCwd.trim() === '') {
		ctx.sendError(client, 'Missing or empty newCwd');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'updateSessionCwd',
		notConfigured: 'Session cwd updates not configured',
		replyType: 'update_session_cwd_result',
		invoke: (cb) => cb(sessionId, newCwd),
		formatReply: (result) => ({ success: result.success, error: result.error, sessionId, newCwd }),
		errorPrefix: 'Failed to update session cwd',
	});
}

/**
 * Handle update_session_ssh message - update an agent's SSH execution config.
 */
export function handleUpdateSessionSsh(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const sshPatch = message.sshPatch as Record<string, unknown> | undefined;

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	if (!sshPatch || typeof sshPatch !== 'object') {
		ctx.sendError(client, 'Missing or invalid sshPatch');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'updateSessionSsh',
		notConfigured: 'Session SSH updates not configured',
		replyType: 'update_session_ssh_result',
		invoke: (cb) => cb(sessionId, sshPatch),
		formatReply: (result) => ({ success: result.success, error: result.error, sessionId }),
		errorPrefix: 'Failed to update session SSH config',
	});
}

/**
 * Handle update_session_config message - update editable per-session or per-tab config.
 */
export function handleUpdateSessionConfig(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	responseType:
		| 'update_session_config_result'
		| 'provider_translation_result' = 'update_session_config_result'
): void {
	const sessionId = message.sessionId as string;
	const configPatch = message.configPatch as Record<string, unknown> | undefined;

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	if (!configPatch || typeof configPatch !== 'object') {
		ctx.sendError(client, 'Missing or invalid configPatch');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'updateSessionConfig',
		notConfigured: 'Session config updates not configured',
		replyType: responseType,
		invoke: (cb) => cb(sessionId, configPatch),
		formatReply: (result) => ({
			success: result.success,
			error: result.error,
			plan: result.plan,
			result: result.result,
			sessionId,
		}),
		errorPrefix: 'Failed to update session config',
	});
}

/** Dedicated verb: older desktops reject it instead of applying a destructive toolType patch. */
export function handleProviderTranslation(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const patch = message.configPatch as Record<string, unknown> | undefined;
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
		ctx.sendError(client, 'Missing or invalid provider translation request');
		return;
	}
	const allowedKeys = [
		'toolType',
		'tabId',
		'migrationAction',
		'acceptTranslationLimitations',
		'selectedUserResources',
		'migrationPlanId',
		'projectResourcesIntoRepo',
		'translationFallback',
	];
	if (Object.keys(patch).some((key) => !allowedKeys.includes(key))) {
		ctx.sendError(client, 'Provider translation cannot include unrelated settings edits');
		return;
	}
	if (
		typeof patch.migrationAction !== 'string' ||
		!['plan', 'apply', 'status', 'recover', 'rollback', 'switch', 'continue'].includes(
			patch.migrationAction
		)
	) {
		ctx.sendError(client, 'Invalid provider translation action');
		return;
	}
	// `switch` changes the provider WITHOUT converting, so it needs a destination.
	if (patch.migrationAction === 'switch' && patch.toolType === undefined) {
		ctx.sendError(client, 'Switching provider requires a destination provider');
		return;
	}
	// `continue` settles ONE tab whose context nothing converts, by the user's explicit choice.
	if (
		(patch.migrationAction === 'continue') !== isTranslationFallback(patch.translationFallback) ||
		(patch.migrationAction === 'continue' && patch.tabId === undefined)
	) {
		ctx.sendError(client, 'Continuing without a conversion requires a tab and a choice');
		return;
	}
	if (
		patch.toolType !== undefined &&
		(typeof patch.toolType !== 'string' || !VALID_AGENT_TYPES.has(patch.toolType))
	) {
		ctx.sendError(client, 'Invalid destination provider');
		return;
	}
	if (
		(patch.tabId !== undefined && (typeof patch.tabId !== 'string' || !patch.tabId.trim())) ||
		(patch.projectResourcesIntoRepo !== undefined &&
			typeof patch.projectResourcesIntoRepo !== 'boolean') ||
		(patch.acceptTranslationLimitations !== undefined &&
			typeof patch.acceptTranslationLimitations !== 'boolean') ||
		(patch.migrationPlanId !== undefined &&
			(typeof patch.migrationPlanId !== 'string' || !patch.migrationPlanId.trim())) ||
		(patch.selectedUserResources !== undefined &&
			(!Array.isArray(patch.selectedUserResources) ||
				patch.selectedUserResources.some((resource) => typeof resource !== 'string')))
	) {
		ctx.sendError(client, 'Invalid provider translation options');
		return;
	}
	handleUpdateSessionConfig(ctx, client, message, 'provider_translation_result');
}

/**
 * Handle list_desktop_sessions message - enumerate every open AI tab across
 * desktop agents. Stateless read backed by the persisted session store; no
 * subscription side-effects so external pollers (Maestro-Discord, Cue) can
 * call this every few seconds without leaking state into the desktop.
 */
export function handleListDesktopSessions(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	// A missing callback is distinct from a valid snapshot with no open tabs.
	// Treating both as an empty list could retire a scoped watch's baselines.
	const capturedAt = Date.now();
	// A worker of Pianola asks this every few seconds, so it also finds what a restart left.
	if (client.cli) resumeHandedTurns(ctx.callbacks);
	const awaitTabId = typeof message.awaitTabId === 'string' ? message.awaitTabId : undefined;
	const snapshot = ctx.callbacks.listDesktopSessions?.(awaitTabId ? { awaitTabId } : undefined);
	if (!snapshot) {
		ctx.send(client, {
			type: 'desktop_sessions_list',
			success: false,
			error: 'Desktop sessions not configured',
			requestId: message.requestId,
		});
		return;
	}
	// The callback is synchronous: timestamp and membership/cursors share one
	// main-process turn instead of using a timestamp invented after the response.
	ctx.send(client, {
		type: 'desktop_sessions_list',
		success: true,
		// Old callbacks remain usable for ordinary tab-list clients, but must
		// never masquerade as a complete supervision census. A snapshot also
		// carries the file, browser and terminal tabs (`session list --type`).
		...(Array.isArray(snapshot) ? { sessions: snapshot, capturedAt } : snapshot),
		requestId: message.requestId,
	});
}

/**
 * Handle get_session_history message - return the conversation log for a
 * tab, optionally filtered by `sinceMs` (poll cursor) and/or `tail` (cap).
 * Errors are returned in the same response type rather than as a generic
 * `error` so the CLI's request/response pairing stays deterministic.
 */
export async function handleGetSessionHistory(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const tabId = typeof message.tabId === 'string' ? message.tabId : undefined;
	if (!tabId) {
		ctx.send(client, {
			type: 'session_history_result',
			success: false,
			error: 'Missing tabId',
			code: 'MISSING_TAB_ID',
			requestId: message.requestId,
		});
		return;
	}

	const currentTurn = message.currentTurn === true;
	const { getSessionHistory, getStoredSessionHistory } = ctx.callbacks;
	if (currentTurn ? !getStoredSessionHistory : !getSessionHistory) {
		ctx.send(client, {
			type: 'session_history_result',
			success: false,
			error: 'Session history not configured',
			code: 'NOT_CONFIGURED',
			requestId: message.requestId,
		});
		return;
	}

	const sinceMs =
		typeof message.sinceMs === 'number' && Number.isFinite(message.sinceMs)
			? message.sinceMs
			: undefined;
	const tail =
		typeof message.tail === 'number' && Number.isFinite(message.tail) && message.tail >= 0
			? Math.floor(message.tail)
			: undefined;

	let expectedCursor: CurrentTurnCursor | undefined;
	let deltaBase: CurrentTurnCursor | undefined;
	for (const field of ['expectedCursor', 'deltaBase'] as const) {
		const value = message[field];
		if (value === undefined) continue;
		if (!currentTurn || !isCurrentTurnCursor(value)) {
			ctx.send(client, {
				type: 'session_history_result',
				success: false,
				code: 'INVALID_CURSOR',
				requestId: message.requestId,
			});
			return;
		}
		if (field === 'expectedCursor') expectedCursor = value;
		else deltaBase = value;
	}
	// A hosted agent's tab: its transcript lives on its host, so read it there. A local tab
	// answers null at once and takes the live read below.
	const hosted = currentTurn
		? null
		: (ctx.callbacks.getHostedSessionHistory?.(tabId, { sinceMs, tail }) ?? null);
	if (hosted) {
		let read: SessionHistoryResult;
		try {
			read = await hosted;
		} catch (error) {
			// The host could not be read (most often: it is not connected). Answer with the
			// reason in the same response type so the caller's pairing holds.
			ctx.send(client, {
				type: 'session_history_result',
				success: false,
				error: error instanceof Error ? error.message : String(error),
				code: 'HOST_UNREACHABLE',
				requestId: message.requestId,
			});
			return;
		}
		sendSessionHistory(ctx, client, message, read);
		return;
	}
	let result: SessionHistoryResult | null;
	try {
		result = currentTurn
			? (getStoredSessionHistory?.(tabId, {
					currentTurn,
					expectedCursor,
					deltaBase,
					currentTurnInterest: message.currentTurnInterest === 'pianola' ? 'pianola' : undefined,
					observationClient: client.socket,
				}) ?? null)
			: ((await getSessionHistory?.(tabId, { sinceMs, tail })) ?? null);
	} catch (error) {
		captureException(error instanceof Error ? error : new Error(String(error)), {
			extra: { area: 'web-server', handler: 'get_session_history', tabId },
		});
		ctx.send(client, {
			type: 'session_history_result',
			success: false,
			error: `Failed to read session history: ${error instanceof Error ? error.message : String(error)}`,
			code: 'COMMAND_FAILED',
			requestId: message.requestId,
		});
		return;
	}
	if (!result) {
		ctx.send(client, {
			type: 'session_history_result',
			success: false,
			error: `Tab not found: ${tabId}`,
			code: 'TAB_NOT_FOUND',
			requestId: message.requestId,
		});
		return;
	}

	sendSessionHistory(ctx, client, message, result);
}

function sendSessionHistory(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage,
	result: SessionHistoryResult
): void {
	ctx.send(client, {
		type: 'session_history_result',
		success: true,
		tabId: result.tabId,
		sessionId: result.sessionId,
		agentId: result.agentId,
		agentSessionId: result.agentSessionId,
		provider: result.provider,
		agentProvider: result.agentProvider,
		tabProvider: result.tabProvider,
		turnProvider: result.turnProvider,
		pendingTranslation: result.pendingTranslation,
		effectiveModel: result.effectiveModel,
		effectiveEffort: result.effectiveEffort,
		runOn: result.runOn,
		projectPath: result.projectPath,
		messages: result.messages,
		...(result.currentTurn && { currentTurn: result.currentTurn }),
		requestId: message.requestId,
	});
}

export const SESSIONS_HANDLERS: Record<string, MessageHandlerFn> = {
	get_sessions: (ctx, client, message) => handleGetSessions(ctx, client, message),
	create_session: handleCreateSession,
	import_agent: handleImportAgent,
	create_worktree_session: handleCreateWorktreeSession,
	delete_session: handleDeleteSession,
	rename_session: handleRenameSession,
	update_session_cwd: handleUpdateSessionCwd,
	update_session_ssh: handleUpdateSessionSsh,
	update_session_config: (ctx, client, message) => handleUpdateSessionConfig(ctx, client, message),
	provider_translation: handleProviderTranslation,
	list_desktop_sessions: handleListDesktopSessions,
	get_session_history: handleGetSessionHistory,
};
