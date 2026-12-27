import { createHash } from 'crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import { getSessionsStore } from '../stores';
import { readRules, readSupervisorTargets } from '../pianola/pianola-store-main';
/**
 * Main-process integration for the permission relay: connects the transport
 * (PermissionRelayServer + registry) to Electron - surfacing requests to the
 * renderer, cleaning up per-spawn bindings on process exit, and preparing the
 * CLI args injected at spawn time.
 *
 * Kept separate from PermissionRelayServer (which has no Electron dependency)
 * so the server stays unit-testable.
 */

import { nativeCurrentTurns } from '../pianola/current-turn';
import { decideDrivenPermission } from '../pianola/pianola-driven-turn';
import { broadcastBridgeEvent } from '../web-server/handlers/bridgeHandlers';
import { app, BrowserWindow } from 'electron';
import type { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../utils/logger';
import { permissionRelayServer } from './PermissionRelayServer';
import { writeToolGuardExtension } from './tool-guard-extension';
import {
	registerSpawn,
	resolvePending,
	subscribePendingPermissions,
	lookupBindingForHint,
} from './registry';
import { createSafeSend } from '../utils/safe-send';
import { buildRelayArgs, resolveBridgeScriptPath } from './spawn-args';
import type { PermissionDecision } from './types';

const LOG_CONTEXT = '[PermissionRelay]';

/** IPC channel: main -> renderer, "please decide on this request". */
export const PERMISSION_REQUEST_CHANNEL = 'process:permission-request';

/** Per-spawn token cleanups, keyed by the (compound) spawn session id. */
const sessionCleanups = new Map<string, () => void>();

let initialized = false;

/** Guards belong to one run and go with it. After a crash the next start clears the rest. */
function removeStaleToolGuards(): void {
	try {
		const folder = app.getPath('userData');
		for (const name of fs.readdirSync(folder))
			if (/^pianola-guard-[0-9a-f]+\.mjs$/.test(name))
				fs.rmSync(path.join(folder, name), { force: true });
	} catch (error) {
		logger.warn('Old tool guards not removed', LOG_CONTEXT, { error: String(error) });
	}
}

/**
 * Wire the relay into Electron. Idempotent. `getMainWindow` supplies the
 * window to forward requests to; `processManager` is the EventEmitter whose
 * `exit` event (sessionId, code) triggers per-spawn cleanup.
 */
export function initPermissionRelay(
	getMainWindow: () => BrowserWindow | null,
	processManager: EventEmitter | null
): void {
	if (initialized) {
		return;
	}
	initialized = true;

	removeStaleToolGuards();
	const send = createSafeSend(() => BrowserWindow.getAllWindows());
	let previousProcesses: string[] = [];
	subscribePendingPermissions((snapshot) => {
		// Status only: prompt bodies and per-spawn authentication tokens stay private.
		send('process:pending-permissions', snapshot);
		// Pending state is committed before this hint. One shared drain coalesces it;
		// the frame carries no question content, token, or delivery authority.
		for (const processId of new Set([...previousProcesses, ...snapshot.processIds])) {
			const tabId = lookupBindingForHint(processId);
			const turn = nativeCurrentTurns.readProcessTurn(processId, tabId);
			if (turn)
				broadcastBridgeEvent('sessions:transcriptCommitted', [
					{ ...turn.cursor, inputRequest: true },
				]);
		}
		previousProcesses = snapshot.processIds;
	});

	permissionRelayServer.setQuestionAuthority(() =>
		createHash('sha256')
			.update(
				canonicalJson({
					rules: readRules(),
					targets: readSupervisorTargets(),
					owners: getSessionsStore()
						.get('sessions', [])
						.map((s) => ({
							id: s.id,
							cwd: s.cwd,
							groupId: s.groupId ?? null,
							parentSessionId: s.parentSessionId ?? null,
							provider: s.toolType,
							remote:
								!!s.sshRemoteId || !!s.sshRemote || s.sessionSshRemoteConfig?.enabled === true,
						})),
				})
			)
			.digest('hex')
	);

	permissionRelayServer.setDrivenTurnPolicy(decideDrivenPermission);

	permissionRelayServer.setOnRequest((request) => {
		const win = getMainWindow();
		if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
			// No window to prompt: deny so the agent gets a clear answer instead
			// of hanging until the timeout.
			resolvePending(request.requestId, {
				behavior: 'deny',
				message: 'Maestro window unavailable to prompt for permission.',
			});
			return;
		}
		try {
			win.webContents.send(PERMISSION_REQUEST_CHANNEL, request);
		} catch (e) {
			// The destroyed-window guard above covers the realistic case; this
			// catches a rare teardown race between the check and the send. Deny so
			// the awaiting bridge call unblocks instead of waiting on the timeout.
			logger.warn('Failed to deliver permission request to renderer; denying', LOG_CONTEXT, {
				requestId: request.requestId,
				error: e instanceof Error ? e.message : String(e),
			});
			resolvePending(request.requestId, {
				behavior: 'deny',
				message: 'Failed to deliver permission request to the Maestro window.',
			});
		}
	});

	// Best-effort per-spawn cleanup on process exit. Not fatal if the emitter
	// isn't ready yet: the registry auto-denies pending requests on timeout and
	// each new spawn clears its session's prior binding.
	if (processManager && typeof processManager.on === 'function') {
		processManager.on('exit', (sessionId: string) => {
			cleanupSessionRelay(sessionId);
		});
	}
}

/** Resolve a pending request with the user's decision (called from IPC). */
export function resolvePermissionResponse(
	requestId: string,
	decision: PermissionDecision
): boolean {
	return resolvePending(requestId, decision);
}

/** Clean up a spawn's relay binding (on process exit or re-spawn). */
export function cleanupSessionRelay(sessionId: string): void {
	const cleanup = sessionCleanups.get(sessionId);
	if (cleanup) {
		sessionCleanups.delete(sessionId);
		cleanup();
	}
}

/**
 * Prepare the relay CLI args for a claude-code standard-mode API spawn.
 * Ensures the socket is listening and registers a fresh per-spawn token
 * (cleaning up any prior token for the same session). Throws if the bridge
 * script can't be located - callers MUST fail loud rather than spawn without
 * the relay (which would abort on the first tool call).
 */
export async function preparePermissionRelayArgs(params: {
	sessionId: string;
	tabId?: string;
	userDataDir: string;
	execPath: string;
}): Promise<string[]> {
	const bridgeScriptPath = resolveBridgeScriptPath();
	if (!bridgeScriptPath) {
		throw new Error('permission relay bridge script not found');
	}

	const socketPath = await permissionRelayServer.ensureStarted(params.userDataDir);

	// Replace any stale binding for this session before registering a new one.
	cleanupSessionRelay(params.sessionId);
	const { token, cleanup } = registerSpawn({
		sessionId: params.sessionId,
		tabId: params.tabId,
	});

	const { args, configPath } = buildRelayArgs(
		params.execPath,
		bridgeScriptPath,
		socketPath,
		token,
		params.userDataDir
	);

	// Wrap the registry cleanup so process exit also deletes the temp MCP config.
	sessionCleanups.set(params.sessionId, () => {
		cleanup();
		try {
			fs.unlinkSync(configPath);
		} catch {
			// Already gone - fine.
		}
	});

	logger.debug('Prepared permission relay for spawn', LOG_CONTEXT, {
		sessionId: params.sessionId,
		socketPath,
	});

	return args;
}

/** Extra arguments that make a turn of Oh My Pi ask Maestro before every tool call. */
export async function prepareToolGuardArgs(params: {
	sessionId: string;
	tabId?: string;
	userDataDir: string;
}): Promise<string[]> {
	const socketPath = await permissionRelayServer.ensureStarted(params.userDataDir);
	cleanupSessionRelay(params.sessionId);
	const { token, cleanup } = registerSpawn({ sessionId: params.sessionId, tabId: params.tabId });
	const file = writeToolGuardExtension(params.userDataDir, socketPath, token);
	sessionCleanups.set(params.sessionId, () => {
		cleanup();
		fs.rmSync(file, { force: true });
	});
	return ['--extension', file];
}
