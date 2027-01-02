/**
 * Auto Run domain WebSocket message handlers.
 *
 * Extracted from messageHandlers.ts. Handles: refresh_auto_run_docs,
 * configure_auto_run, set_auto_run_folder, get_auto_run_docs,
 * get_auto_run_state, get_auto_run_document, save_auto_run_document,
 * stop_auto_run, reset_auto_run_doc_tasks, resume_auto_run_error,
 * skip_auto_run_document, abort_auto_run_error, auto_run_queue.
 */

import path from 'path';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import type { AutoRunState } from '../../types';
import { invokeCallbackReply, LOG_CONTEXT, type MessageHandlerFn } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import { readBackgroundField } from '../../../../shared/focusPlacement';
import { isTaskSelectionMode, type TaskSelectionMode } from '../../../../shared/types';
import { goalPersistHoursProblem } from '../../../../shared/goalDriven/goalPersistence';
import { parseRunOnTarget, type RunOnTarget } from '../../../../shared/local-models/run-on';
import type { RemoteAutoRunConfig } from '../../types';
import { getAutoRunStateTracker } from '../../../autorun/autorun-state-tracker';
import { getAutoRunLaunchQueue } from '../../../autorun/autorun-launch-queue';
import {
	goalVerifyCommandField,
	goalVerifyCommandProblem,
} from '../../../../shared/goalDriven/goalVerification';

/**
 * A run's own model source (CLI `--model-source`), read as data. `undefined` when the
 * message names none; `null` after an error was sent, because a malformed
 * target is refused, never launched on the provider in its place.
 */
function readRunOnField(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): RunOnTarget | undefined | null {
	if (message.runOn === undefined) return undefined;
	const parsed = parseRunOnTarget(message.runOn);
	if (parsed.ok) return parsed.target;
	ctx.sendError(client, `runOn: ${parsed.error}`);
	return null;
}

/**
 * Validate that a filename is safe for Auto Run read/save operations.
 *
 * Allows relative forward-slash subpaths (e.g. `loop/step-1`) so documents
 * in subfolders can be opened and saved, but rejects:
 *   - `..` traversal segments
 *   - backslash separators (we only persist POSIX)
 *   - absolute POSIX paths (leading `/`)
 *   - absolute Windows paths (drive-letter prefix)
 */
function isValidFilename(filename: string): boolean {
	return (
		typeof filename === 'string' &&
		filename.length > 0 &&
		!filename.includes('..') &&
		!filename.includes('\\') &&
		!filename.startsWith('/') &&
		!/^[A-Za-z]:[\\/]/.test(filename)
	);
}

/**
 * Handle refresh_auto_run_docs message - refresh auto-run documents for a session
 */
export function handleRefreshAutoRunDocs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received refresh_auto_run_docs message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'refreshAutoRunDocs',
		notConfigured: 'Auto-run docs refresh not configured',
		replyType: 'refresh_auto_run_docs_result',
		invoke: (cb) => cb(sessionId, readBackgroundField(message)),
		formatReply: (success) => ({ success, sessionId }),
		errorPrefix: 'Failed to refresh auto-run docs',
	});
}

/**
 * Handle configure_auto_run message - configure and optionally launch an auto-run
 */
export function handleConfigureAutoRun(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const documents = message.documents as
		| Array<{ filename: string; resetOnCompletion?: boolean }>
		| undefined;
	logger.info(
		`[Web] Received configure_auto_run message: session=${sessionId}, documents=${documents?.length || 0}`,
		LOG_CONTEXT
	);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	if (!documents || !Array.isArray(documents) || documents.length === 0) {
		ctx.sendError(client, 'Missing or empty documents array');
		return;
	}

	// Validate each document entry
	for (const doc of documents) {
		if (typeof doc !== 'object' || doc === null) {
			ctx.sendError(client, 'Each document must be an object');
			return;
		}
		if (typeof doc.filename !== 'string' || doc.filename.trim() === '') {
			ctx.sendError(client, 'Each document must have a non-empty string filename');
			return;
		}
		if (doc.resetOnCompletion !== undefined && typeof doc.resetOnCompletion !== 'boolean') {
			ctx.sendError(client, 'resetOnCompletion must be a boolean if provided');
			return;
		}
	}

	if (!ctx.callbacks.configureAutoRun) {
		ctx.sendError(client, 'Auto-run configuration not configured');
		return;
	}

	// Validate and coerce optional config fields at the WebSocket boundary
	if (message.loopEnabled !== undefined && typeof message.loopEnabled !== 'boolean') {
		ctx.sendError(client, 'loopEnabled must be a boolean');
		return;
	}
	if (message.maxLoops !== undefined) {
		const maxLoops = Number(message.maxLoops);
		if (!Number.isFinite(maxLoops) || maxLoops < 0) {
			ctx.sendError(client, 'maxLoops must be a finite non-negative number');
			return;
		}
	}
	if (message.launch !== undefined && typeof message.launch !== 'boolean') {
		ctx.sendError(client, 'launch must be a boolean');
		return;
	}
	if (
		message.saveAsPlaybook !== undefined &&
		(typeof message.saveAsPlaybook !== 'string' || message.saveAsPlaybook.trim() === '')
	) {
		ctx.sendError(client, 'saveAsPlaybook must be a non-empty string');
		return;
	}
	// Per-run model/effort override. Optional, but when present it must be a
	// non-empty string: an empty value would pin the run to a nonexistent model
	// instead of falling back to the agent default.
	if (
		message.model !== undefined &&
		(typeof message.model !== 'string' || message.model.trim() === '')
	) {
		ctx.sendError(client, 'model must be a non-empty string');
		return;
	}
	if (
		message.effort !== undefined &&
		(typeof message.effort !== 'string' || message.effort.trim() === '')
	) {
		ctx.sendError(client, 'effort must be a non-empty string');
		return;
	}
	if (message.ignoreModelHints !== undefined && typeof message.ignoreModelHints !== 'boolean') {
		ctx.sendError(client, 'ignoreModelHints must be a boolean');
		return;
	}
	const runOn = readRunOnField(ctx, client, message);
	if (runOn === null) return;
	if (message.taskSelectionMode !== undefined && !isTaskSelectionMode(message.taskSelectionMode)) {
		ctx.sendError(client, 'taskSelectionMode must be "task" or "document"');
		return;
	}
	if (message.autoResumeOnError !== undefined && typeof message.autoResumeOnError !== 'boolean') {
		ctx.sendError(client, 'autoResumeOnError must be a boolean');
		return;
	}
	for (const field of ['autoResumeAfterMin', 'maxAutoResumes'] as const) {
		const value = message[field];
		if (value !== undefined && !(Number.isInteger(value) && (value as number) >= 1)) {
			ctx.sendError(client, `${field} must be a whole number of 1 or more`);
			return;
		}
	}
	if (message.queue !== undefined && typeof message.queue !== 'boolean') {
		ctx.sendError(client, 'queue must be a boolean');
		return;
	}
	const queue = message.queue === true;
	if (queue && message.launch !== true) {
		ctx.sendError(client, 'queue requires launch');
		return;
	}

	// Validate optional worktree config - desktop app uses this to create a
	// git worktree, checkout the branch, and optionally open a PR on completion.
	let worktree:
		| {
				enabled: boolean;
				path: string;
				branchName: string;
				baseBranch: string;
				createPROnCompletion: boolean;
				prTargetBranch: string;
		  }
		| undefined;
	if (message.worktree !== undefined) {
		const w = message.worktree as Record<string, unknown> | null;
		if (typeof w !== 'object' || w === null) {
			ctx.sendError(client, 'worktree must be an object');
			return;
		}
		if (typeof w.enabled !== 'boolean') {
			ctx.sendError(client, 'worktree.enabled must be a boolean');
			return;
		}
		if (typeof w.path !== 'string' || w.path.trim() === '') {
			ctx.sendError(client, 'worktree.path must be a non-empty string');
			return;
		}
		if (typeof w.branchName !== 'string' || w.branchName.trim() === '') {
			ctx.sendError(client, 'worktree.branchName must be a non-empty string');
			return;
		}
		if (w.baseBranch !== undefined && typeof w.baseBranch !== 'string') {
			ctx.sendError(client, 'worktree.baseBranch must be a string');
			return;
		}
		if (w.createPROnCompletion !== undefined && typeof w.createPROnCompletion !== 'boolean') {
			ctx.sendError(client, 'worktree.createPROnCompletion must be a boolean');
			return;
		}
		if (w.prTargetBranch !== undefined && typeof w.prTargetBranch !== 'string') {
			ctx.sendError(client, 'worktree.prTargetBranch must be a string');
			return;
		}
		worktree = {
			enabled: w.enabled,
			path: w.path,
			branchName: w.branchName,
			baseBranch: (w.baseBranch as string | undefined) ?? '',
			createPROnCompletion: Boolean(w.createPROnCompletion),
			prTargetBranch: (w.prTargetBranch as string | undefined) ?? '',
		};
	}

	if (queue && worktree?.enabled) {
		// A worktree run gets an agent of its own, so it never waits behind this
		// agent's run and nothing here could tell when it should start.
		ctx.sendError(client, 'queue cannot be combined with worktree');
		return;
	}

	const config: RemoteAutoRunConfig = {
		documents,
		prompt: message.prompt as string | undefined,
		loopEnabled: message.loopEnabled as boolean | undefined,
		maxLoops: message.maxLoops !== undefined ? Number(message.maxLoops) : undefined,
		saveAsPlaybook: message.saveAsPlaybook as string | undefined,
		launch: message.launch as boolean | undefined,
		model: message.model as string | undefined,
		effort: message.effort as string | undefined,
		runOn,
		ignoreModelHints: message.ignoreModelHints === true || undefined,
		taskSelectionMode: message.taskSelectionMode as TaskSelectionMode | undefined,
		autoResumeOnError: message.autoResumeOnError as boolean | undefined,
		autoResumeAfterMin: message.autoResumeAfterMin as number | undefined,
		maxAutoResumes: message.maxAutoResumes as number | undefined,
		worktree,
		...(readBackgroundField(message) && { background: true }),
	};

	if (queue) {
		const launchQueue = getAutoRunLaunchQueue();
		if (!launchQueue) {
			ctx.sendError(client, 'Auto Run queue not available');
			return;
		}
		launchQueue
			.enqueue(sessionId, config)
			.then((outcome) => {
				const base = { type: 'configure_auto_run_result', sessionId, requestId: message.requestId };
				if (outcome.started) {
					ctx.send(client, { ...base, success: true });
				} else if (outcome.queued) {
					ctx.send(client, {
						...base,
						success: true,
						queued: true,
						queueId: outcome.item.id,
						position: outcome.position,
					});
				} else {
					ctx.send(client, { ...base, success: false, error: outcome.error });
				}
			})
			.catch((error) => {
				ctx.sendError(client, `Failed to queue auto-run: ${error.message}`);
			});
		return;
	}

	// A direct launch onto an agent that is already running would be refused by
	// the renderer AFTER it acked success, so the caller would be told
	// "launched" for a run that never happened. Refuse it here, where the
	// answer still reaches the caller. Worktree runs get their own agent.
	if (config.launch && !worktree?.enabled && getAutoRunStateTracker().isRunning(sessionId)) {
		ctx.send(client, {
			type: 'configure_auto_run_result',
			success: false,
			error:
				'An Auto Run is already running for this agent. Pass --queue to run this one after it.',
			sessionId,
			requestId: message.requestId,
		});
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'configureAutoRun',
		notConfigured: 'Auto-run configuration not configured',
		replyType: 'configure_auto_run_result',
		invoke: (cb) => cb(sessionId, config),
		formatReply: (result) => ({
			success: result.success,
			playbookId: result.playbookId,
			error: result.error,
			sessionId,
		}),
		errorPrefix: 'Failed to configure auto-run',
	});
}

/**
 * Handle auto_run_queue message - read and manage the document Auto Runs queued
 * behind an agent's current run (`maestro-cli auto-run-queue`).
 *
 * Actions: `list` (one agent, or every agent with a queue when no sessionId),
 * `remove` (one run by `queueId`), `clear`, and `resume` (release a held queue
 * and start the next run if the agent is idle). Every reply carries the agent's
 * queue as it stands after the action, so a write is its own read-back.
 */
export function handleAutoRunQueue(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string | undefined;
	const action = (message.action as string | undefined) ?? 'list';
	const launchQueue = getAutoRunLaunchQueue();
	const reply = (payload: Record<string, unknown>) =>
		ctx.send(client, { type: 'auto_run_queue_result', requestId: message.requestId, ...payload });

	if (!launchQueue) {
		reply({ success: false, error: 'Auto Run queue not available' });
		return;
	}
	if (!['list', 'remove', 'clear', 'resume'].includes(action)) {
		reply({ success: false, error: `Unknown auto_run_queue action: ${action}` });
		return;
	}
	if (action === 'list' && !sessionId) {
		reply({ success: true, queues: launchQueue.snapshots() });
		return;
	}
	if (!sessionId) {
		reply({ success: false, error: 'Missing sessionId' });
		return;
	}

	if (action === 'list') {
		reply({ success: true, sessionId, queue: launchQueue.snapshot(sessionId) });
		return;
	}
	if (action === 'remove') {
		const queueId = message.queueId;
		if (typeof queueId !== 'string' || queueId.trim() === '') {
			reply({ success: false, sessionId, error: 'Missing queueId' });
			return;
		}
		const removed = launchQueue.remove(sessionId, queueId.trim());
		reply({
			success: removed !== null,
			sessionId,
			...(removed
				? { removed: removed.id }
				: { error: `No queued Auto Run matches "${queueId.trim()}"` }),
			queue: launchQueue.snapshot(sessionId),
		});
		return;
	}
	if (action === 'clear') {
		const cleared = launchQueue.clear(sessionId);
		reply({ success: true, sessionId, cleared, queue: launchQueue.snapshot(sessionId) });
		return;
	}

	launchQueue
		.resume(sessionId)
		.then((result) => {
			reply({
				success: result.reason !== 'empty',
				sessionId,
				started: result.started,
				...(result.reason === 'empty' ? { error: 'No queued Auto Runs for this agent' } : {}),
				queue: launchQueue.snapshot(sessionId),
			});
		})
		.catch((error) => {
			reply({ success: false, sessionId, error: `Failed to resume queue: ${error.message}` });
		});
}

/**
 * Handle launch_goal_run message - start a desktop-owned Goal-Driven Auto Run
 * (`maestro-cli goal-run --visible`).
 *
 * Unlike `configure_auto_run` this carries no documents: goal mode is
 * document-less, and the renderer routes it to the same `startBatchRun({
 * goalConfig })` entry point the Auto Run modal's Go button uses. The reply
 * carries a machine-readable `code` on failure so the CLI can distinguish
 * "agent is busy" from "no such agent" without matching on prose.
 */
export function handleLaunchGoalRun(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received launch_goal_run message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	const goal = typeof message.goal === 'string' ? message.goal.trim() : '';
	if (!goal) {
		ctx.sendError(client, 'goal must be a non-empty string');
		return;
	}

	if (message.exitCriteria !== undefined && typeof message.exitCriteria !== 'string') {
		ctx.sendError(client, 'exitCriteria must be a string');
		return;
	}

	const verifyProblem = goalVerifyCommandProblem(message.verifyCommand);
	if (verifyProblem) {
		ctx.sendError(client, verifyProblem);
		return;
	}
	const verifyField = goalVerifyCommandField(message.verifyCommand as string | undefined);

	// `null` is meaningful here (run indefinitely) and must survive the boundary,
	// so it is checked before the numeric validation rather than folded into it.
	let maxIterations: number | null | undefined;
	if (message.maxIterations !== undefined && message.maxIterations !== null) {
		const parsed = Number(message.maxIterations);
		if (!Number.isInteger(parsed) || parsed < 1) {
			ctx.sendError(client, 'maxIterations must be a positive integer or null');
			return;
		}
		maxIterations = parsed;
	} else {
		maxIterations = message.maxIterations === null ? null : undefined;
	}

	// Persistence as one of the hour steps; absent or null leaves it off.
	const persistProblem = goalPersistHoursProblem(message.persistHours);
	if (persistProblem) {
		ctx.sendError(client, persistProblem);
		return;
	}
	const persistHours = typeof message.persistHours === 'number' ? message.persistHours : undefined;

	// Same rule as configure_auto_run: an empty override would pin the run to a
	// nonexistent model instead of falling back to the agent default.
	if (
		message.model !== undefined &&
		(typeof message.model !== 'string' || message.model.trim() === '')
	) {
		ctx.sendError(client, 'model must be a non-empty string');
		return;
	}
	if (
		message.effort !== undefined &&
		(typeof message.effort !== 'string' || message.effort.trim() === '')
	) {
		ctx.sendError(client, 'effort must be a non-empty string');
		return;
	}

	const runOn = readRunOnField(ctx, client, message);
	if (runOn === null) return;

	if (!ctx.callbacks.launchGoalRun) {
		ctx.sendError(client, 'Goal run launch not configured');
		return;
	}

	ctx.callbacks
		.launchGoalRun(sessionId, {
			goal,
			exitCriteria: (message.exitCriteria as string | undefined)?.trim() || undefined,
			...verifyField,
			maxIterations,
			...(persistHours !== undefined && { persistHours }),
			model: message.model as string | undefined,
			effort: message.effort as string | undefined,
			runOn,
		})
		.then((result) => {
			ctx.send(client, {
				type: 'launch_goal_run_result',
				success: result.success,
				// Echoed so a newer CLI can tell that this app enforces it.
				...verifyField,
				tabId: result.tabId,
				code: result.code,
				error: result.error,
				sessionId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			captureException(error, { extra: { sessionId, message: 'launch_goal_run' } });
			ctx.sendError(client, `Failed to launch goal run: ${error.message}`);
		});
}

/**
 * Handle set_auto_run_folder message - update the Auto Run folder for an
 * existing session. Mirrors desktop's `dialog.selectFolder` flow: the renderer
 * lists docs from the new path, persists the choice to session storage, and
 * broadcasts the updated session.
 */
export function handleSetAutoRunFolder(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const folderPath = message.folderPath as string;
	// Avoid logging the raw folder path: it can contain user/home/project
	// identifiers that count as PII in production logs. The basename is
	// usually enough for debugging without leaking the full path.
	const folderPathHint = typeof folderPath === 'string' ? path.basename(folderPath) : '<invalid>';
	logger.info(
		`[Web] Received set_auto_run_folder message: session=${sessionId}, folderBasename=${folderPathHint}, folderPathLength=${folderPath?.length ?? 0}`,
		LOG_CONTEXT
	);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId', { requestId: message.requestId });
		return;
	}

	if (typeof folderPath !== 'string' || folderPath.trim() === '') {
		ctx.sendError(client, 'Missing or invalid folderPath', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.setSessionAutoRunFolder) {
		ctx.sendError(client, 'Auto Run folder updates not configured', {
			requestId: message.requestId,
		});
		return;
	}

	ctx.callbacks
		.setSessionAutoRunFolder(sessionId, folderPath)
		.then((result) => {
			ctx.send(client, {
				type: 'set_auto_run_folder_result',
				success: result.success,
				error: result.error,
				sessionId,
				folderPath,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			const err = error instanceof Error ? error : new Error(String(error));
			captureException(err, {
				extra: {
					area: 'web-server',
					handler: 'set_auto_run_folder',
					sessionId,
					requestId: message.requestId,
				},
			});
			ctx.sendError(client, `Failed to set Auto Run folder: ${err.message}`, {
				requestId: message.requestId,
			});
		});
}

/**
 * Handle get_auto_run_docs message - list Auto Run documents for a session
 */
export function handleGetAutoRunDocs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received get_auto_run_docs message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getAutoRunDocs',
		notConfigured: 'Auto-run docs listing not configured',
		replyType: 'auto_run_docs',
		invoke: (cb) => cb(sessionId),
		formatReply: (documents) => ({ sessionId, documents }),
		errorPrefix: 'Failed to get auto-run docs',
	});
}

/**
 * Handle get_auto_run_state message - get current Auto Run state for a session
 */
export function handleGetAutoRunState(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received get_auto_run_state message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId', { requestId: message.requestId });
		return;
	}

	if (!ctx.callbacks.getAutoRunState) {
		ctx.sendError(client, 'Auto Run state not configured', { requestId: message.requestId });
		return;
	}

	// The live state the desktop broadcasts, the same record a newly connected web
	// client is handed. Session detail never carried it, which made every read
	// answer "not running" while a run was in progress.
	const state: AutoRunState | null = ctx.callbacks.getAutoRunState(sessionId) ?? null;

	ctx.send(client, {
		type: 'auto_run_state',
		sessionId,
		state,
		requestId: message.requestId,
	});
}

/**
 * Handle get_auto_run_document message - read content of a specific Auto Run document
 */
export function handleGetAutoRunDocument(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const filename = message.filename as string;
	logger.info(
		`[Web] Received get_auto_run_document message: session=${sessionId}, filename=${filename}`,
		LOG_CONTEXT
	);

	if (!sessionId || !filename) {
		ctx.sendError(client, 'Missing sessionId or filename');
		return;
	}

	if (!isValidFilename(filename)) {
		ctx.sendError(
			client,
			'Invalid filename: must not contain `..` traversal segments, backslashes, or absolute paths (POSIX `/` or Windows drive-letter). Forward-slash subpaths are allowed.'
		);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'getAutoRunDocContent',
		notConfigured: 'Auto-run document reading not configured',
		replyType: 'auto_run_document_content',
		invoke: (cb) => cb(sessionId, filename),
		formatReply: (content) => ({ sessionId, filename, content }),
		errorPrefix: 'Failed to read auto-run document',
	});
}

/**
 * Handle save_auto_run_document message - write content to a specific Auto Run document
 */
export function handleSaveAutoRunDocument(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const filename = message.filename as string;
	const content = message.content as string;
	logger.info(
		`[Web] Received save_auto_run_document message: session=${sessionId}, filename=${filename}`,
		LOG_CONTEXT
	);

	if (!sessionId || !filename) {
		ctx.sendError(client, 'Missing sessionId or filename');
		return;
	}
	if (typeof content !== 'string') {
		ctx.sendError(client, 'Missing or invalid content');
		return;
	}
	if (!isValidFilename(filename)) {
		ctx.sendError(
			client,
			'Invalid filename: must not contain `..` traversal segments, backslashes, or absolute paths (POSIX `/` or Windows drive-letter). Forward-slash subpaths are allowed.'
		);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'saveAutoRunDoc',
		notConfigured: 'Auto-run document saving not configured',
		replyType: 'save_auto_run_document_result',
		invoke: (cb) => cb(sessionId, filename, content),
		formatReply: (success) => ({ success, sessionId, filename }),
		errorPrefix: 'Failed to save auto-run document',
	});
}

/**
 * Handle stop_auto_run message - stop an active Auto Run for a session
 */
export function handleStopAutoRun(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received stop_auto_run message: session=${sessionId}`, LOG_CONTEXT);

	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'stopAutoRun',
		notConfigured: 'Auto-run stopping not configured',
		replyType: 'stop_auto_run_result',
		invoke: (cb) => cb(sessionId),
		formatReply: (success) => ({ success, sessionId }),
		errorPrefix: 'Failed to stop auto-run',
	});
}

/**
 * Handle reset_auto_run_doc_tasks message - revert all completed `[x]`
 * checkboxes back to `[ ]` for a single document.
 */
export function handleResetAutoRunDocTasks(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const filename = message.filename as string;
	logger.info(
		`[Web] Received reset_auto_run_doc_tasks message: session=${sessionId}, filename=${filename}`,
		LOG_CONTEXT
	);

	if (!sessionId || !filename) {
		ctx.sendError(client, 'Missing sessionId or filename');
		return;
	}
	if (!isValidFilename(filename)) {
		ctx.sendError(client, 'Invalid filename');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'resetAutoRunDocTasks',
		notConfigured: 'Auto-run task reset not configured',
		replyType: 'reset_auto_run_doc_tasks_result',
		invoke: (cb) => cb(sessionId, filename),
		formatReply: (success) => ({ success, sessionId, filename }),
		errorMode: 'report',
		handlerName: 'reset_auto_run_doc_tasks',
		errorExtra: { sessionId, filename, requestId: message.requestId },
		errorPrefix: 'Failed to reset auto-run doc tasks',
	});
}

function handleSessionAutoRunErrorAction(
	callbackKey: 'resumeAutoRunError' | 'skipAutoRunDocument' | 'abortAutoRunError',
	notConfigured: string,
	handlerName: string,
	replyType: string,
	errorPrefix: string
): MessageHandlerFn {
	return (ctx, client, message) => {
		const sessionId = message.sessionId as string;
		if (!sessionId) {
			ctx.sendError(client, 'Missing sessionId');
			return;
		}
		invokeCallbackReply({
			ctx,
			client,
			message,
			callbackKey,
			notConfigured,
			replyType,
			invoke: (cb) => cb(sessionId),
			formatReply: (success) => ({ success, sessionId }),
			errorMode: 'report',
			handlerName,
			errorExtra: { sessionId, requestId: message.requestId },
			errorPrefix,
		});
	};
}

export const handleResumeAutoRunError = handleSessionAutoRunErrorAction(
	'resumeAutoRunError',
	'Auto-run resume not configured',
	'resume_auto_run_error',
	'resume_auto_run_error_result',
	'Failed to resume auto-run'
);

export const handleSkipAutoRunDocument = handleSessionAutoRunErrorAction(
	'skipAutoRunDocument',
	'Auto-run skip not configured',
	'skip_auto_run_document',
	'skip_auto_run_document_result',
	'Failed to skip auto-run document'
);

export const handleAbortAutoRunError = handleSessionAutoRunErrorAction(
	'abortAutoRunError',
	'Auto-run abort not configured',
	'abort_auto_run_error',
	'abort_auto_run_error_result',
	'Failed to abort auto-run'
);

export const AUTO_RUN_HANDLERS: Record<string, MessageHandlerFn> = {
	refresh_auto_run_docs: handleRefreshAutoRunDocs,
	configure_auto_run: handleConfigureAutoRun,
	auto_run_queue: handleAutoRunQueue,
	launch_goal_run: handleLaunchGoalRun,
	set_auto_run_folder: handleSetAutoRunFolder,
	get_auto_run_docs: handleGetAutoRunDocs,
	get_auto_run_state: handleGetAutoRunState,
	get_auto_run_document: handleGetAutoRunDocument,
	save_auto_run_document: handleSaveAutoRunDocument,
	stop_auto_run: handleStopAutoRun,
	reset_auto_run_doc_tasks: handleResetAutoRunDocTasks,
	resume_auto_run_error: handleResumeAutoRunError,
	skip_auto_run_document: handleSkipAutoRunDocument,
	abort_auto_run_error: handleAbortAutoRunError,
};
