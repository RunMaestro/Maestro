/**
 * IPC Bridge - generic Web↔Main mirror of Electron's window.maestro.*
 *
 * Lets an owner-operator invoke the explicitly reviewed remote IPC inventory
 * and receive its workload events. Host administration and trusted renderer
 * request/reply channels never cross this boundary.
 *
 * Wire format:
 *   client→server  { type: 'bridge.invoke', requestId, channel, args }
 *   client→server  { type: 'bridge.send',   channel, args }           (one-way, no reply)
 *   server→client  { type: 'bridge.response', requestId, ok, result|error }
 *   server→client  { type: 'bridge.event',    channel, args }
 *
 * Events are allowlisted before fanout; clients filter permitted events via
 * their own ipcRenderer.on.
 */

import { ipcMain } from 'electron';
import { hostCallerRuns } from '../../agent-run/caller-identity';
import { logger } from '../../utils/logger';
import type { WebClient } from '../types';
import type { BroadcastService } from '../services';
import { runAsActingUser } from '../auth/acting-user';
import {
	runWithLocalEffectActor,
	type BrowserEffectActor,
} from '../../enterprise/local-effects-policy';
import { isDesktopOnlyChannel } from '../../ipc/desktop-only-channels';
import { bridgeGuardMayRequireCheck, bridgeGuardViolationAsync } from './bridgePathGuard';
import {
	isRemoteMethodAllowed,
	isRemoteEventAllowed,
	remoteDeniedChannelError,
	isRemoteSecretField,
	isRemoteSettingReadable,
	isRemoteSettingWritable,
	conductorEnvArgs,
	sanitizeRemoteConfiguration,
	sanitizeRemoteResult,
	withConductorEnv,
} from './bridgeDenyList';
import { withHostAgentEnv, withHostHelperTurnEnv } from './remoteSpawnEnv';
import { CREW_AGENT_BLOCKED_IPC_CHANNELS } from '../../../shared/crew/ipc';
import { isGroomerSessionId } from '../../../shared/groomerSession';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { AGENT_ENV_CHANNEL } from '../../../shared/maestro-lib/client/bridge-frames';

const LOG_CONTEXT = 'WebServer:Bridge';

/**
 * Serializes the async guard-to-dispatch-entry boundary per client/entity key
 * so concurrent non-blocking path-guard checks cannot reorder consecutive calls
 * (e.g. `process:write(sid, 'ls')` followed by `process:write(sid, '\r')`).
 * Entries are deleted automatically once settled, so disconnecting clients
 * never retain queue state.
 */
const bridgeDispatchQueue = createKeyedWriteQueue();
const pendingBridgeDispatches = new Map<string, number>();

type GuardOutcome = { violation: string | null; error?: unknown };

type DispatchStepResult =
	| { kind: 'done' }
	| {
			kind: 'promise';
			outcome: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>;
	  };

function getBridgeDispatchKey(
	kind: 'invoke' | 'send',
	clientId: string,
	channel: string,
	args: readonly unknown[]
): string {
	const clientKey = clientId ?? '';
	if (channel.startsWith('process:')) {
		const first = args[0];
		if (typeof first === 'string' && first.length > 0) {
			return `${clientKey}:process:${first}`;
		}
		if (
			first !== null &&
			typeof first === 'object' &&
			typeof (first as { sessionId?: unknown }).sessionId === 'string' &&
			(first as { sessionId: string }).sessionId.length > 0
		) {
			return `${clientKey}:process:${(first as { sessionId: string }).sessionId}`;
		}
	}
	return kind === 'send' ? `${clientKey}:send` : `${clientKey}:invoke:${channel}`;
}

type BridgeAuthClient = Pick<WebClient, 'id'> & Partial<Pick<WebClient, 'socket' | 'isAuthorized'>>;

function isBridgeClientStillAuthorized(client: BridgeAuthClient): boolean {
	if (typeof client.socket?.readyState === 'number' && client.socket.readyState !== 1) {
		return false;
	}
	if (typeof client.isAuthorized === 'function' && client.isAuthorized() !== true) {
		return false;
	}
	return true;
}

/**
 * Run `dispatch` in FIFO order for `dispatchKey` across the async path-guard
 * boundary. Zero-string calls with no prior work pending on the same key take
 * a synchronous fast path so callers/tests do not pay an extra microtask hop.
 */
async function runOrderedBridgeDispatch(
	client: BridgeAuthClient,
	dispatchKey: string,
	needsGuard: boolean,
	channel: string,
	args: readonly unknown[],
	onGuardViolation: (violation: string) => void,
	onGuardError: (error: unknown) => void,
	dispatch: () => DispatchStepResult
): Promise<DispatchStepResult> {
	if (!needsGuard && (pendingBridgeDispatches.get(dispatchKey) ?? 0) === 0) {
		if (!isBridgeClientStillAuthorized(client)) {
			return { kind: 'done' as const };
		}
		return dispatch();
	}

	const guardPromise: Promise<GuardOutcome> | null = needsGuard
		? bridgeGuardViolationAsync(channel, args).then(
				(violation): GuardOutcome => ({ violation }),
				(error): GuardOutcome => ({ violation: null, error })
			)
		: null;

	pendingBridgeDispatches.set(dispatchKey, (pendingBridgeDispatches.get(dispatchKey) ?? 0) + 1);
	try {
		return await bridgeDispatchQueue.enqueue(dispatchKey, async () => {
			if (guardPromise) {
				const { violation, error } = await guardPromise;
				if (!isBridgeClientStillAuthorized(client)) {
					return { kind: 'done' as const };
				}
				if (error !== undefined) {
					onGuardError(error);
					return { kind: 'done' as const };
				}
				if (violation) {
					onGuardViolation(violation);
					return { kind: 'done' as const };
				}
			} else if (!isBridgeClientStillAuthorized(client)) {
				return { kind: 'done' as const };
			}
			return dispatch();
		});
	} finally {
		const remaining = (pendingBridgeDispatches.get(dispatchKey) ?? 1) - 1;
		if (remaining <= 0) {
			pendingBridgeDispatches.delete(dispatchKey);
		} else {
			pendingBridgeDispatches.set(dispatchKey, remaining);
		}
	}
}

interface InvokeMessage {
	type: 'bridge.invoke';
	requestId: string | number;
	channel: string;
	args?: unknown[];
	undefinedArgIndices?: number[];
}

interface SendMessage {
	type: 'bridge.send';
	channel: string;
	args?: unknown[];
	undefinedArgIndices?: number[];
}

interface IpcMainInternal {
	_invokeHandlers?: Map<string, (event: unknown, ...args: unknown[]) => unknown>;
}

interface BridgeFakeEvent {
	senderFrame: null;
	frameId: number;
	processId: number;
	type: 'bridge';
}

const FAKE_EVENT: BridgeFakeEvent = {
	senderFrame: null,
	frameId: -1,
	processId: -1,
	type: 'bridge',
};

type BridgeAudience = 'all' | 'browser' | 'cli';

let broadcastSink:
	| ((
			channel: string,
			args: unknown[],
			sparseArgs: unknown[] | undefined,
			audience: BridgeAudience
	  ) => void)
	| null = null;

let bridgeSubscribersCheck: (() => boolean) | null = null;
let bridgeSkipRecorder: ((audience: BridgeAudience) => void) | null = null;
const connectedClientsListeners = new Set<(hasConnectedClients: boolean) => void>();
let uninstallConnectedClientsListener: (() => void) | null = null;
let lastNotifiedBridgeConnectedClients = false;

function notifyConnectedClientsListeners(hasConnectedClients: boolean): void {
	if (hasConnectedClients === lastNotifiedBridgeConnectedClients) return;
	lastNotifiedBridgeConnectedClients = hasConnectedClients;
	for (const listener of [...connectedClientsListeners]) {
		try {
			listener(hasConnectedClients);
		} catch (err) {
			logger.warn(
				`bridge connected-clients listener failed: ${(err as Error).message}`,
				LOG_CONTEXT
			);
		}
	}
}

/**
 * Subscribe to live connected WebSocket client transitions (0 <-> >0),
 * independent of the post-disconnect replay grace window.
 */
export function onBridgeConnectedClientsChanged(
	listener: (hasConnectedClients: boolean) => void
): () => void {
	connectedClientsListeners.add(listener);
	return () => {
		connectedClientsListeners.delete(listener);
	};
}

interface SessionBridge {
	broadcast: (channel: string, args: unknown[], sessionId: string) => boolean;
	isOwner: (clientId: string, sessionId: string) => boolean;
}

let sessionBridge: SessionBridge | null = null;

/**
 * True when the bridge fanout is installed and at least one client is active
 * or within the post-disconnect resume grace window.
 */
export function hasBridgeSubscribers(): boolean {
	return bridgeSubscribersCheck ? bridgeSubscribersCheck() : false;
}

/**
 * Wire the bridge's main→renderer fanout to the live BroadcastService.
 * Once installed, `broadcastBridgeEvent(channel, args)` (called from
 * `safeSend` in `utils/safe-send.ts`) will reach every connected web-desktop
 * client as a `bridge.event` frame.
 *
 * The earlier implementation monkey-patched `WebContents.prototype.send` to
 * intercept main→renderer pushes implicitly. That broke when the Electron
 * `mainWindow` wasn't yet attached (or was destroyed) - `safeSend` gates
 * every call on the window's existence, so the patched prototype never
 * fired and web-desktop clients silently missed every push. Routing the
 * fanout explicitly from `safeSend` removes that race.
 */
export function installWebContentsBridgeHook(broadcastService: BroadcastService): void {
	bridgeSubscribersCheck = () => broadcastService.hasActiveOrResumableClients?.() ?? true;
	bridgeSkipRecorder = (audience) => broadcastService.recordSkippedBroadcast?.(audience, true);
	uninstallConnectedClientsListener?.();
	uninstallConnectedClientsListener =
		broadcastService.onConnectedClientsChanged?.((hasConnectedClients) => {
			notifyConnectedClientsListeners(hasConnectedClients);
		}) ?? null;
	notifyConnectedClientsListeners(broadcastService.hasConnectedClients?.() ?? false);
	broadcastSink = (channel, args, sparseArgs, audience) => {
		const frame = {
			type: 'bridge.event' as const,
			channel,
			args,
			timestamp: Date.now(),
		};
		const sparseFrame = sparseArgs ? { ...frame, args: sparseArgs } : undefined;
		if (audience === 'browser') broadcastService.broadcastToBrowsers(frame, sparseFrame);
		else if (audience === 'cli') broadcastService.broadcastToCliClients(frame);
		else broadcastService.broadcastToAll(frame, sparseFrame);
	};
	sessionBridge = {
		broadcast: (channel, args, sessionId) =>
			broadcastService.broadcastToSubscribers(sessionId, {
				type: 'bridge.event',
				channel,
				args,
				timestamp: Date.now(),
			}),
		isOwner: (clientId, sessionId) => broadcastService.isClientSubscribed(clientId, sessionId),
	};
	logger.info('Bridge event fanout installed', LOG_CONTEXT);
}

/**
 * Tear down the bridge fanout. Clears `broadcastSink` so a defunct
 * `BroadcastService` isn't called after the Encore Feature is toggled off
 * or the server is stopped.
 */
export function uninstallWebContentsBridgeHook(): void {
	if (broadcastSink) {
		broadcastSink = null;
		logger.info('Bridge event fanout removed', LOG_CONTEXT);
	}
	bridgeSubscribersCheck = null;
	bridgeSkipRecorder = null;
	sessionBridge = null;
	uninstallConnectedClientsListener?.();
	uninstallConnectedClientsListener = null;
	notifyConnectedClientsListeners(false);
}

/**
 * Fan out a main→renderer event to every connected web-desktop client.
 * Called from `safeSend` so every IPC push goes through the bridge,
 * regardless of whether the Electron renderer is currently alive.
 *
 * No-op when the Encore Feature is off (`broadcastSink === null`) or when
 * no web-desktop clients are connected (handled inside the sink itself).
 * A channel under a denied prefix is never fanned out either: a browser that
 * may not invoke `computerHistory:*` must not receive its pushes. Nor is any
 * event of a background turn (`isGroomerSessionId`): only its asker may see it.
 */
export function broadcastBridgeEvent(
	channel: string,
	args: unknown[],
	sparseArgs?: unknown[],
	audience: BridgeAudience = 'all'
): void {
	if (!broadcastSink || !isRemoteEventAllowed(channel) || isDesktopOnlyChannel(channel)) return;
	// Process events lead with the id of the process they came from.
	if (isGroomerSessionId(args[0])) return;
	if (!hasBridgeSubscribers()) {
		bridgeSkipRecorder?.(audience);
		return;
	}
	try {
		const needsSanitize = channel === 'sessions:lifecycleSync' || channel === 'federation:event';
		broadcastSink(
			channel,
			needsSanitize ? (sanitizeRemoteConfiguration(args) as unknown[]) : args,
			sparseArgs
				? needsSanitize
					? (sanitizeRemoteConfiguration(sparseArgs) as unknown[])
					: sparseArgs
				: undefined,
			audience
		);
		// The frame above reached every client, so its env is stripped. Conductors alone get this one,
		// after it, so the env lands on the record it belongs to.
		const envArgs =
			channel === 'sessions:lifecycleSync' && audience !== 'browser'
				? conductorEnvArgs(args[0])
				: undefined;
		if (envArgs) broadcastSink(AGENT_ENV_CHANNEL, envArgs, undefined, 'cli');
	} catch (err) {
		logger.warn(`bridge fanout failed: ${(err as Error).message}`, LOG_CONTEXT);
	}
}

/** Send a private interaction only to authorized subscribers of its owning session. */
export function broadcastBridgeEventToSessionSubscribers(
	channel: string,
	args: unknown[],
	sessionId: string
): boolean {
	if (!sessionBridge || !isRemoteEventAllowed(channel) || isDesktopOnlyChannel(channel)) {
		return false;
	}
	try {
		return sessionBridge.broadcast(channel, args, sessionId);
	} catch (err) {
		logger.warn(`session bridge fanout failed: ${(err as Error).message}`, LOG_CONTEXT);
		return false;
	}
}

/** Fail closed unless this bridge connection is an authorized subscriber of the session. */
export function isBridgeSessionOwner(clientId: string, sessionId: string): boolean {
	return sessionBridge?.isOwner(clientId, sessionId) === true;
}

/** Channels that settle a Pianola decision, which maestro-cli may not do for the user. */
const CLI_DENIED_PIANOLA_CHANNELS: readonly string[] = [
	'pianola:resolve-decision',
	'pianola:review-suggestion',
	'pianola:apply-suggestion',
	'pianola:approve-plan-task',
	'pianola:set-aside-file',
	'pianola:set-judge-answers',
	'pianola:note-attention',
	'pianola:change-decided',
];

/** Whether a `crew:settings-set` call would move Crew's folders or, from a browser, its model server. */
function changesRestrictedCrewSettings(client: Pick<WebClient, 'cli'>, settings: unknown): boolean {
	if (settings === null || typeof settings !== 'object') return false;
	const { localInference } = settings as { localInference?: unknown };
	return (
		'reposDirOverride' in settings ||
		'configDirOverride' in settings ||
		(!client.cli &&
			typeof localInference === 'object' &&
			localInference !== null &&
			'endpoint' in localInference)
	);
}

/**
 * Why a bridge call may not run, as the fields of its refusal, or null when it may.
 * The one policy for both directions (`bridge.invoke` and `bridge.send`), so neither
 * can admit a call the other refuses. The path guard runs after it.
 */
function bridgeCallRefusal(
	client: Pick<WebClient, 'cli'> & Partial<Pick<WebClient, 'federationPeer'>>,
	channel: string,
	args: readonly unknown[]
): { error: string; status?: number; code?: string } | null {
	const denied = { error: remoteDeniedChannelError(channel) };

	// Prevent transitive Federation chaining (Browser -> Hub A -> Peer B -> Peer C).
	if (client.federationPeer === true && channel.startsWith('federation:')) return denied;

	// EdgeLord Floor #6 & Floor #9 (P0): Agent-spawned CLI clients (`hostCallerRuns.isRunClient(client)`)
	// MUST NEVER self-approve Crew pushbacks, mutate rigor/autonomy posture, acknowledge watchdog alerts,
	// cancel user Crew setup, or export playbooks.
	if (
		hostCallerRuns.isRunClient(client) &&
		(CREW_AGENT_BLOCKED_IPC_CHANNELS as readonly string[]).includes(channel)
	) {
		return {
			status: 403,
			code: 'POLICY_DENIED',
			error: `POLICY_DENIED: Agent-spawned callers cannot invoke "${channel}"`,
		};
	}

	// Default deny, including any subsequently registered host-only channel.
	if (
		!isRemoteMethodAllowed(channel) ||
		(client.cli && CLI_DENIED_PIANOLA_CHANNELS.includes(channel)) ||
		(channel === 'settings:set' && !isRemoteSettingWritable(args[0])) ||
		(channel === 'crew:settings-set' && changesRestrictedCrewSettings(client, args[0])) ||
		(channel === 'agents:setConfigValue' &&
			(typeof args[1] !== 'string' || /[.\[\]]/.test(args[1]) || isRemoteSecretField(args[1])))
	) {
		return denied;
	}
	return null;
}

/**
 * Handle a bridge.invoke message - dispatch to the registered ipcMain handler
 * and send a bridge.response back to the originating client.
 */
export async function handleBridgeInvoke<
	TClient extends Pick<WebClient, 'id' | 'user' | 'cli'> &
		Partial<
			Pick<
				WebClient,
				| 'socket'
				| 'isAuthorized'
				| 'cliAuthenticated'
				| 'federationPeer'
				| 'liveSites'
				| 'overHttps'
			>
		>,
>(
	client: TClient,
	message: InvokeMessage,
	send: (client: TClient, payload: object) => void
): Promise<void> {
	const requestId = message.requestId;
	const channel = message.channel;
	let args = Array.isArray(message.args) ? message.args.slice() : [];
	if (Array.isArray(message.undefinedArgIndices)) {
		for (const idx of message.undefinedArgIndices) {
			if (Number.isInteger(idx) && idx >= 0 && idx < args.length && args[idx] === null) {
				args[idx] = undefined;
			}
		}
	}
	const event = {
		...FAKE_EVENT,
		clientId: client.id,
		cli: client.cli === true,
		federationPeer: client.federationPeer === true,
		// Host object, never a bridge argument.
		liveSites: client.liveSites,
		overHttps: client.overHttps === true,
		// Host closure, never a bridge argument. Rechecked after native consent.
		/**
		 * Check that the bridge caller is still connected and authorized. Known run clients must
		 * retain a resolvable active native binding; revoked bindings cannot fall back to ordinary
		 * CLI authority.
		 */
		isCallerActive: () => {
			if (client.socket?.readyState !== 1 || client.isAuthorized?.() !== true) return false;
			// Run-client membership survives removal of its revoked binding. Never
			// reinterpret an expired agent connection as an ordinary human CLI.
			if (!hostCallerRuns.isRunClient(client)) return true;
			const caller = hostCallerRuns.resolve(client);
			if (!caller) return false;
			caller.assertActive();
			return true;
		},
	};

	if (typeof channel !== 'string' || !channel) {
		send(client, {
			type: 'bridge.response',
			requestId,
			ok: false,
			error: 'bridge.invoke requires a channel string',
		});
		return;
	}

	const refusal = bridgeCallRefusal(client, channel, args);
	if (refusal) {
		logger.warn(`Refused bridge channel "${channel}" from ${client.id}`, LOG_CONTEXT);
		send(client, { type: 'bridge.response', requestId, ok: false, ...refusal });
		return;
	}

	// Argument guard for web clients, before EITHER dispatch path (invoke or
	// the ipcMain.emit fallback below): no Computer History files or CLI
	// secret through generic handlers like `fs:readFile`, and no toggling the
	// Computer History flag. maestro-cli (`client.cli`) is exempt. See
	// bridgePathGuard.ts.
	//
	// Serialize the guard-to-dispatch-entry boundary per client/session key so
	// concurrent async path-guard checks cannot deliver consecutive PTY writes
	// or other ordered invocations out of order.
	const needsGuard = !client.cli && bridgeGuardMayRequireCheck(channel, args);
	const dispatchKey = getBridgeDispatchKey('invoke', client.id, channel, args);

	const dispatchInvoke = (): DispatchStepResult => {
		// A desktop-only channel is answered as if nobody had registered it: no
		// handler is looked up and no listener is run, so the reply below is the one
		// an unknown channel gets. See ipc/desktop-only-channels.ts.
		const desktopOnly = isDesktopOnlyChannel(channel);
		if (
			(channel === 'settings:get' && !isRemoteSettingReadable(args[0])) ||
			(channel === 'agents:getConfigValue' &&
				(typeof args[1] !== 'string' || /[.\[\]]/.test(args[1]) || isRemoteSecretField(args[1])))
		) {
			send(client, { type: 'bridge.response', requestId, ok: true, result: undefined });
			return { kind: 'done' };
		}
		const handlers = (ipcMain as unknown as IpcMainInternal)._invokeHandlers;
		const handler = desktopOnly ? undefined : handlers?.get(channel);
		const bridgeActor: BrowserEffectActor = client.cli
			? { actor: 'cli', clientId: client.id }
			: {
					actor: 'browser',
					clientId: client.id,
					...(client.user?.id ? { userId: client.user.id } : {}),
				};
		if (!handler) {
			// Electron has TWO renderer→main directions and the bridge carries both
			// over this one frame. `ipcRenderer.invoke` pairs with `ipcMain.handle`
			// (an entry in `_invokeHandlers`, above); `ipcRenderer.send` is
			// fire-and-forget and pairs with `ipcMain.on`, which is an ordinary
			// EventEmitter listener and appears nowhere in that map.
			//
			// The web shim routes BOTH through `bridge.invoke`, because a WebSocket
			// has no second channel to send on. So before this, every `send`-based
			// API was a silent no-op on web-desktop: the server answered "No ipcMain
			// handler registered", and the shim's `send` wrapper - fire-and-forget by
			// contract, so it cannot throw at the caller - logged it to the console
			// and swallowed it. `tabs:aiTabClosed` is the one that bites in practice
			// (closing a tab from a browser left its armed dispatch callbacks armed),
			// but the failure is per-DIRECTION, not per-channel: any `send` API added
			// later is born broken on the web the same way.
			//
			// Emitting is the honest equivalent of what `ipcRenderer.send` does, and
			// it grants no new authority: this same function already dispatches every
			// registered invoke handler to an authenticated client, so a `send`
			// listener is strictly less reachable than what is already exposed.
			if (!desktopOnly && ipcMain.listenerCount(channel) > 0) {
				try {
					// Same acting-user context as the invoke path below: a `send`-style
					// API mutates state too, and a turn started through one has to be
					// attributed to the account that asked for it.
					runWithLocalEffectActor(bridgeActor, () =>
						runAsActingUser(client.user, () => ipcMain.emit(channel, event, ...args))
					);
					send(client, { type: 'bridge.response', requestId, ok: true, result: undefined });
				} catch (err) {
					const error = err instanceof Error ? err.message : String(err);
					send(client, { type: 'bridge.response', requestId, ok: false, error });
				}
				return { kind: 'done' };
			}
			send(client, {
				type: 'bridge.response',
				requestId,
				ok: false,
				error: `No ipcMain handler registered for channel "${channel}"`,
			});
			return { kind: 'done' };
		}

		try {
			// The handler runs INSIDE the acting-user context, not beside it: the
			// context has to be established before the call so every await the
			// handler performs still reads the same account from `getActingUser()`.
			// `client.user` is undefined for maestro-cli (admitted by its secret) and
			// for every client when the gate is off, which reads as "the desktop".
			if (channel === 'process:spawn') {
				const config = args[0];
				if (!config || typeof config !== 'object' || Array.isArray(config) || args.length !== 1)
					throw new Error('Invalid remote spawn configuration');
				// Admission to the generic bridge proves no human origin for this turn.
				// Override caller claims before the native handler can mint its proof.
				// The browser never sees the agent's own env vars (stripped from every
				// reply), so restore them from the host record (#2088).
				args = [{ ...withHostAgentEnv(config as Record<string, unknown>), querySource: 'auto' }];
			}
			args = withHostHelperTurnEnv(channel, args);
			if (channel === 'agents:setConfig') {
				const incoming = args[1];
				const sanitizedIncoming =
					incoming && typeof incoming === 'object' && !Array.isArray(incoming)
						? sanitizeRemoteConfiguration(incoming)
						: null;
				if (
					!incoming ||
					typeof incoming !== 'object' ||
					Array.isArray(incoming) ||
					(sanitizedIncoming !== incoming &&
						JSON.stringify(incoming) !== JSON.stringify(sanitizedIncoming))
				) {
					throw new Error('Provider credentials must be managed on the host');
				}
				const getConfig = handlers?.get('agents:getConfig');
				if (!getConfig) throw new Error('Host agent configuration is unavailable');
				const outcome = Promise.resolve()
					.then(async () => {
						const existing = (await getConfig(event, args[0])) as Record<string, unknown>;
						const mergedArgs = [args[0], { ...existing, ...incoming }];
						return await runWithLocalEffectActor(bridgeActor, () =>
							runAsActingUser(client.user, () => handler(event, ...mergedArgs))
						);
					})
					.then(
						(value) => ({ ok: true as const, value }),
						(error) => ({ ok: false as const, error })
					);
				return { kind: 'promise', outcome };
			}
			const rawResult = runWithLocalEffectActor(bridgeActor, () =>
				runAsActingUser(client.user, () => handler(event, ...args))
			);
			const outcome = Promise.resolve(rawResult).then(
				(value) => ({ ok: true as const, value }),
				(error) => ({ ok: false as const, error })
			);
			return { kind: 'promise', outcome };
		} catch (error) {
			return { kind: 'promise', outcome: Promise.resolve({ ok: false as const, error }) };
		}
	};

	const dispatchResult = await runOrderedBridgeDispatch(
		client,
		dispatchKey,
		needsGuard,
		channel,
		args,
		(violation) => {
			logger.warn(`Refused bridge call "${channel}" from ${client.id}: ${violation}`, LOG_CONTEXT);
			send(client, { type: 'bridge.response', requestId, ok: false, error: violation });
		},
		(err) => {
			const error = err instanceof Error ? err.message : String(err);
			logger.warn(`Bridge guard failed for "${channel}" from ${client.id}: ${error}`, LOG_CONTEXT);
			send(client, { type: 'bridge.response', requestId, ok: false, error });
		},
		dispatchInvoke
	);

	if (dispatchResult.kind !== 'promise') return;

	const settled = await dispatchResult.outcome;
	if (!settled.ok) {
		const error = settled.error instanceof Error ? settled.error.message : String(settled.error);
		send(client, {
			type: 'bridge.response',
			requestId,
			ok: false,
			error,
		});
		return;
	}
	try {
		const sanitized = sanitizeRemoteResult(channel, settled.value);
		const readsAgentEnv =
			channel === 'sessions:getBootstrap' &&
			(client.cliAuthenticated === true || client.federationPeer === true);
		send(client, {
			type: 'bridge.response',
			requestId,
			ok: true,
			result: readsAgentEnv ? withConductorEnv(settled.value, sanitized) : sanitized,
		});
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		send(client, {
			type: 'bridge.response',
			requestId,
			ok: false,
			error,
		});
	}
}

/**
 * Handle a one-way `bridge.send` message (fire-and-forget mirror of `ipcRenderer.send`).
 * Enforces the exact same channel allowlist, argument path guard, desktop-only gate,
 * acting-user, and local-effects policy as {@link handleBridgeInvoke}, without sending
 * a `bridge.response` reply frame.
 */
export async function handleBridgeSend<
	TClient extends Pick<WebClient, 'id' | 'user' | 'cli'> &
		Partial<Pick<WebClient, 'socket' | 'isAuthorized' | 'cliAuthenticated' | 'federationPeer'>>,
>(client: TClient, message: SendMessage): Promise<void> {
	const channel = message.channel;
	if (typeof channel !== 'string' || !channel) return;

	let args = Array.isArray(message.args) ? message.args.slice() : [];
	if (Array.isArray(message.undefinedArgIndices)) {
		for (const idx of message.undefinedArgIndices) {
			if (Number.isInteger(idx) && idx >= 0 && idx < args.length && args[idx] === null) {
				args[idx] = undefined;
			}
		}
	}

	if (bridgeCallRefusal(client, channel, args)) {
		logger.warn(`Refused bridge.send channel "${channel}" from ${client.id}`, LOG_CONTEXT);
		return;
	}

	const needsGuard = !client.cli && bridgeGuardMayRequireCheck(channel, args);
	const dispatchKey = getBridgeDispatchKey('send', client.id, channel, args);

	const dispatchSend = (): DispatchStepResult => {
		if (isDesktopOnlyChannel(channel)) return { kind: 'done' };
		if (
			(channel === 'settings:get' && !isRemoteSettingReadable(args[0])) ||
			(channel === 'agents:getConfigValue' &&
				(typeof args[1] !== 'string' || /[.\[\]]/.test(args[1]) || isRemoteSecretField(args[1])))
		) {
			return { kind: 'done' };
		}

		const event = {
			...FAKE_EVENT,
			clientId: client.id,
			cli: client.cli === true,
			federationPeer: client.federationPeer === true,
			isCallerActive: () => {
				if (client.socket?.readyState !== 1 || client.isAuthorized?.() !== true) return false;
				if (!hostCallerRuns.isRunClient(client)) return true;
				const caller = hostCallerRuns.resolve(client);
				if (!caller) return false;
				caller.assertActive();
				return true;
			},
		};
		const bridgeActor: BrowserEffectActor = client.cli
			? { actor: 'cli', clientId: client.id }
			: {
					actor: 'browser',
					clientId: client.id,
					...(client.user?.id ? { userId: client.user.id } : {}),
				};

		if (ipcMain.listenerCount(channel) > 0) {
			try {
				runWithLocalEffectActor(bridgeActor, () =>
					runAsActingUser(client.user, () => ipcMain.emit(channel, event, ...args))
				);
			} catch (err) {
				const error = err instanceof Error ? err.message : String(err);
				logger.warn(`bridge.send listener "${channel}" failed: ${error}`, LOG_CONTEXT);
			}
			return { kind: 'done' };
		}

		const handlers = (ipcMain as unknown as IpcMainInternal)._invokeHandlers;
		const handler = handlers?.get(channel);
		if (!handler) return { kind: 'done' };

		try {
			if (channel === 'process:spawn') {
				const config = args[0];
				if (!config || typeof config !== 'object' || Array.isArray(config) || args.length !== 1) {
					throw new Error('Invalid remote spawn configuration');
				}
				args = [{ ...withHostAgentEnv(config as Record<string, unknown>), querySource: 'auto' }];
			}
			args = withHostHelperTurnEnv(channel, args);
			if (channel === 'agents:setConfig') {
				const incoming = args[1];
				const sanitizedIncoming =
					incoming && typeof incoming === 'object' && !Array.isArray(incoming)
						? sanitizeRemoteConfiguration(incoming)
						: null;
				if (
					!incoming ||
					typeof incoming !== 'object' ||
					Array.isArray(incoming) ||
					(sanitizedIncoming !== incoming &&
						JSON.stringify(incoming) !== JSON.stringify(sanitizedIncoming))
				) {
					throw new Error('Provider credentials must be managed on the host');
				}
				const getConfig = handlers?.get('agents:getConfig');
				if (!getConfig) throw new Error('Host agent configuration is unavailable');
				const outcome = Promise.resolve()
					.then(async () => {
						const existing = (await getConfig(event, args[0])) as Record<string, unknown>;
						const mergedArgs = [args[0], { ...existing, ...incoming }];
						return await runWithLocalEffectActor(bridgeActor, () =>
							runAsActingUser(client.user, () => handler(event, ...mergedArgs))
						);
					})
					.then(
						(value) => ({ ok: true as const, value }),
						(error) => ({ ok: false as const, error })
					);
				return { kind: 'promise', outcome };
			}
			const rawResult = runWithLocalEffectActor(bridgeActor, () =>
				runAsActingUser(client.user, () => handler(event, ...args))
			);
			const outcome = Promise.resolve(rawResult).then(
				(value) => ({ ok: true as const, value }),
				(error) => ({ ok: false as const, error })
			);
			return { kind: 'promise', outcome };
		} catch (error) {
			return { kind: 'promise', outcome: Promise.resolve({ ok: false as const, error }) };
		}
	};

	const dispatchResult = await runOrderedBridgeDispatch(
		client,
		dispatchKey,
		needsGuard,
		channel,
		args,
		(violation) => {
			logger.warn(
				`Refused bridge.send call "${channel}" from ${client.id}: ${violation}`,
				LOG_CONTEXT
			);
		},
		(err) => {
			const error = err instanceof Error ? err.message : String(err);
			logger.warn(
				`Bridge guard failed for bridge.send "${channel}" from ${client.id}: ${error}`,
				LOG_CONTEXT
			);
		},
		dispatchSend
	);

	if (dispatchResult.kind !== 'promise') return;

	const settled = await dispatchResult.outcome;
	if (!settled.ok) {
		const error = settled.error instanceof Error ? settled.error.message : String(settled.error);
		logger.warn(`bridge.send handler "${channel}" failed: ${error}`, LOG_CONTEXT);
	}
}

/**
 * Call a registered `ipcMain` handler as a bridge client's call reaches it, from main code that
 * serves a bridge client's request, so it reads what that client would read (a tab's live
 * transcript from the window that owns it, `sessions:getDeferredContent`). Never for a channel a
 * client could not call itself.
 */
export async function invokeAsBridge(channel: string, ...args: unknown[]): Promise<unknown> {
	const handler = (ipcMain as unknown as IpcMainInternal)._invokeHandlers?.get(channel);
	if (!handler || !isRemoteMethodAllowed(channel))
		throw new Error(`No bridge handler for ${channel}`);
	return handler(FAKE_EVENT, ...args);
}

/**
 * True when an `ipcMain` handler was reached from a web-desktop client
 * through {@link handleBridgeInvoke} rather than from an Electron window.
 */
export function isBridgeInvokeEvent(event: unknown): boolean {
	return (event as { type?: unknown } | null | undefined)?.type === FAKE_EVENT.type;
}

/** Whether the bridge admitted this caller with the CLI secret (including Federation peers). */
export function isCliBridgeInvokeEvent(event: unknown): boolean {
	return isBridgeInvokeEvent(event) && (event as { cli?: unknown }).cli === true;
}

/** Whether a call came from another machine or a browser: not a window of this app, not its own CLI. */
export function isRemoteBridgeInvokeEvent(event: unknown): boolean {
	return (
		isBridgeInvokeEvent(event) &&
		(!isCliBridgeInvokeEvent(event) || isFederationPeerBridgeInvokeEvent(event))
	);
}

/** Whether the bridge admitted this caller as a paired Federation peer (`?federationPeer=1`). */
export function isFederationPeerBridgeInvokeEvent(event: unknown): boolean {
	return (
		isBridgeInvokeEvent(event) && (event as { federationPeer?: unknown }).federationPeer === true
	);
}
