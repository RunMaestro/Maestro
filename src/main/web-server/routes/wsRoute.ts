/**
 * WebSocket Route for Web Server
 *
 * This module contains the WebSocket route setup extracted from web-server.ts.
 * Handles WebSocket connections, initial state sync, and message delegation.
 *
 * Route: /$TOKEN/ws
 *
 * Connection Flow:
 * 1. Client connects with optional ?sessionId= query param
 * 2. Server sends 'connected' message with client ID
 * 3. Server sends 'sessions_list' with all sessions (enriched with live info)
 * 4. Server sends 'theme' with current theme
 * 5. Server sends 'custom_commands' with available commands
 * 6. Client can send messages which are delegated to WebSocketMessageHandler
 *
 * Steps 3-5 are skipped for maestro-cli, which asks for what it needs.
 */

import { FastifyInstance, FastifyRequest } from 'fastify';
import { logger } from '../../utils/logger';
import { WebSocket } from 'ws';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';
import { yieldToEventLoop } from '../../utils/concurrency';
import { hostCallerRuns } from '../../agent-run/caller-identity';
import { CALLER_RUN_PROOF_HEADER } from '../../../shared/agentDelegation';
import { WEB_LOGIN_WS_CLOSE_CODE, type WebActingUser } from '../../../shared/webLogin';
import { QUEUE_CHANGES_QUERY_PARAM } from '../../../shared/queueSnapshot';
import {
	getAuthPolicyVersion,
	hasBoundPairedDeviceAuth,
	isCliRequest,
	isWebLoginEnabled,
	isWebRequestAuthorized,
	readSessionCookie,
	resolveUpgradedWebSocketAuth,
	type WebRequestAuth,
} from '../auth/web-login-policy';
import { getWebUserStore } from '../auth/web-user-store';
import {
	acknowledgeWebSocketChunk,
	enableWebSocketChunks,
	sendBounded,
} from '../services/socket-send';
import { enrichSessionWithLiveInfo } from '../handlers/messageHandlers/shared';
import type {
	Theme,
	WebClient,
	WebClientMessage,
	LiveSessionInfo,
	CustomAICommand,
	AutoRunState,
	SessionData,
} from '../types';

// Re-export types for backwards compatibility
export type { LiveSessionInfo, CustomAICommand } from '../types';

// Logger context for all WebSocket route logs
const LOG_CONTEXT = 'WebServer:WS';

// Only the read-only channels used by the renderer's background git poll.
const BACKGROUND_GIT_CHANNELS = new Set(['git:status', 'git:branch', 'git:numstat', 'git:info']);

/** RFC 6455 close code for a connection refused on policy grounds. */
const WS_CLOSE_POLICY_VIOLATION = 1008;
/** RFC 6455 close code for a transient host/transport refresh (client retries automatically). */
const WS_CLOSE_SERVICE_RESTART = 1012;
/** Host-side WebSocket ping interval to prune zombie half-open sockets. */
const WS_SERVER_PING_INTERVAL_MS = 30_000;
const WS_SERVER_MAX_MISSED_PONGS = 2;
/** Cap initial legacy `autorun_state` frame size before trimming to progress summary fields. */
const LEGACY_INITIAL_AUTORUN_MAX_BYTES = 32 * 1024;

function toSlimLegacySession(session: SessionData): SessionData {
	const raw = session as SessionData & {
		aiLogs?: unknown;
		shellLogs?: unknown;
		snoozedTabs?: unknown;
		autoRunState?: unknown;
	};
	const hasHeavyFields =
		'aiLogs' in raw ||
		'shellLogs' in raw ||
		'snoozedTabs' in raw ||
		'autoRunState' in raw ||
		(Array.isArray(raw.aiTabs) &&
			raw.aiTabs.some((tab) => tab && typeof tab === 'object' && 'logs' in tab));
	if (!hasHeavyFields) return session;
	const {
		aiLogs: _aiLogs,
		shellLogs: _shellLogs,
		snoozedTabs: _snoozed,
		autoRunState: _autoRun,
		...rest
	} = raw;
	if (Array.isArray(rest.aiTabs)) {
		rest.aiTabs = rest.aiTabs.map((tab) => {
			if (!tab || typeof tab !== 'object' || !('logs' in tab)) return tab;
			const { logs: _logs, ...slimTab } = tab as typeof tab & { logs?: unknown };
			return slimTab;
		});
	}
	return rest;
}

function toSlimAutoRunState(state: AutoRunState): AutoRunState {
	const slim: AutoRunState = {
		isRunning: state.isRunning,
		totalTasks: state.totalTasks,
		completedTasks: state.completedTasks,
		currentTaskIndex: state.currentTaskIndex,
	};
	if (state.isStopping !== undefined) slim.isStopping = state.isStopping;
	if (state.errorPaused !== undefined) slim.errorPaused = state.errorPaused;
	if (state.goalMode !== undefined) slim.goalMode = state.goalMode;
	if (state.goalProgress !== undefined) slim.goalProgress = state.goalProgress;
	if (state.goalIteration !== undefined) slim.goalIteration = state.goalIteration;
	return slim;
}

export type WsAdmissionResult =
	| boolean
	| 'admitted'
	| 'unavailable'
	| 'revoked'
	| {
			status: 'admitted' | 'unavailable' | 'revoked';
			user?: WebActingUser;
			federationAuthorized?: boolean;
	  };

/**
 * Session data for WebSocket initial sync.
 * Uses SessionData as the base type.
 */
export type WsSessionData = SessionData;

/**
 * Callbacks required by WebSocket route
 */
export interface WsRouteCallbacks {
	/**
	 * Whether an upgrade with these `Origin` / `Host` headers may connect.
	 * Browsers send `Origin` on every WebSocket upgrade and never enforce CORS
	 * on one, so this is the only thing stopping a hostile page that knows the
	 * URL from driving the server. Missing callback = refuse.
	 */
	isOriginAllowed: (origin: string | string[] | undefined, host: string | undefined) => boolean;
	getSessions: (hostRoster?: boolean | 'owned') => SessionData[];
	getTheme: () => Theme | null;
	getBionifyReadingMode: () => boolean;
	getCustomCommands: () => CustomAICommand[];
	getAutoRunStates: () => Map<string, AutoRunState>;
	getLiveSessionInfo: (sessionId: string) => LiveSessionInfo | undefined;
	isSessionLive: (sessionId: string) => boolean;
	onClientConnect: (client: WebClient) => void;
	onClientDisconnect: (clientId: string) => void;
	onClientError: (clientId: string, error: Error) => void;
	handleMessage: (clientId: string, message: WebClientMessage) => void;
	/** Per-server-run id a web-desktop client echoes back when it reconnects. */
	getBridgeEpoch?: () => string;
	/**
	 * The broadcast counter at connect time, the baseline a fresh client resumes
	 * from. See `BroadcastService.getBridgeSeq`.
	 */
	getBridgeSeq?: () => number;
	/**
	 * Frames a reconnecting web-desktop client missed, narrowed to what its
	 * subscription would have received live, or `null` when it must reload
	 * instead. See `BroadcastService.resumeBridgeClient`.
	 */
	resumeBridgeClient?: (
		epoch: string,
		lastSeq: number,
		subscribedSessionId?: string,
		/** Admitted by the CLI secret: its replay includes the frames only such clients get. */
		cli?: boolean,
		/** It reads queue changes (M28): its replay holds that audience's frames, not the whole ones. */
		queueChanges?: boolean,
		/** Bridge-mode web-desktop/Lite client: replay only bridge-consumed frames. */
		bridgeClient?: boolean,
		/** Bridge client opted into sparse `sessions:lifecycleSync` delta pairs. */
		sparseLifecycle?: boolean
	) => string[] | null;
}

const isTlsSocket = (socket: unknown): boolean =>
	(socket as { encrypted?: boolean } | undefined)?.encrypted === true;

/**
 * WebSocket Route Class
 *
 * Encapsulates WebSocket route setup and connection handling.
 * Delegates message handling to WebSocketMessageHandler via callbacks.
 */
export class WsRoute {
	private securityToken: string;
	private callbacks: Partial<WsRouteCallbacks> = {};
	private clientIdCounter: number = 0;
	private readonly backgroundGit = createKeyedWriteQueue();

	constructor(securityToken: string) {
		this.securityToken = securityToken;
	}

	/**
	 * Set the callbacks for WebSocket operations
	 */
	setCallbacks(callbacks: WsRouteCallbacks): void {
		this.callbacks = callbacks;
	}

	/**
	 * Register the WebSocket route on the Fastify server
	 */
	registerRoute(
		server: FastifyInstance,
		token = this.securityToken,
		admission?: (request: FastifyRequest) => WsAdmissionResult
	): void {
		const checkAdmission = (
			request: FastifyRequest,
			socket: WebSocket
		):
			| { admitted: true; deviceUser?: WebActingUser; federationAuthorized?: boolean }
			| { admitted: false } => {
			if (!admission) return { admitted: true };
			const result = admission(request);
			if (result === true || result === 'admitted') return { admitted: true };
			if (typeof result === 'object' && result !== null) {
				if (result.status === 'admitted') {
					return {
						admitted: true,
						deviceUser: result.user,
						federationAuthorized: result.federationAuthorized,
					};
				}
				if (result.status === 'unavailable') {
					socket.close(WS_CLOSE_SERVICE_RESTART, 'Host transport temporarily refreshing');
					return { admitted: false };
				}
				socket.close(4403, 'Host admission expired or revoked');
				return { admitted: false };
			}
			if (result === 'unavailable') {
				socket.close(WS_CLOSE_SERVICE_RESTART, 'Host transport temporarily refreshing');
				return { admitted: false };
			}
			socket.close(4403, 'Host admission expired or revoked');
			return { admitted: false };
		};
		server.get(`/${token}/ws`, { websocket: true }, (socket, request) => {
			// Origin first, before Web Login: a refused page must not even learn
			// whether a login is required.
			if (this.callbacks.isOriginAllowed?.(request.headers.origin, request.headers.host) !== true) {
				logger.warn(`Refused WebSocket from origin ${String(request.headers.origin)}`, LOG_CONTEXT);
				socket.close(WS_CLOSE_POLICY_VIOLATION, 'Origin not allowed');
				return;
			}
			const initialAdmission = checkAdmission(request, socket);
			if (!initialAdmission.admitted) {
				return;
			}

			const clientId = `web-client-${++this.clientIdCounter}`;

			// The Web Login gate. The bridge is the whole app, so this is the
			// enforcement point that matters most - a socket minted here can invoke
			// every registered ipcMain handler. Closed BEFORE `onClientConnect`, so
			// an unauthorized socket never enters `webClients` and can never be
			// broadcast to. The dedicated close code is what tells the shim to go to
			// the login page instead of reconnecting forever against a wall.
			//
			// maestro-cli is authorized by the per-boot secret in its upgrade
			// headers, never by arriving over loopback: the tunnel arrives that
			// way too.
			const hasDeviceAuth = hasBoundPairedDeviceAuth(request);
			const upgradeSessionId =
				initialAdmission.deviceUser !== undefined || hasDeviceAuth
					? undefined
					: readSessionCookie(request);
			const upgradeIsCli =
				initialAdmission.deviceUser !== undefined || hasDeviceAuth ? false : isCliRequest(request);
			const auth: WebRequestAuth =
				initialAdmission.deviceUser !== undefined
					? {
							required: true,
							user: initialAdmission.deviceUser,
							sessionId: undefined,
							cli: false,
							method: 'device-pairing',
						}
					: resolveUpgradedWebSocketAuth(request, upgradeSessionId, upgradeIsCli);
			if (!isWebRequestAuthorized(auth)) {
				logger.warn(`Refused unauthenticated WebSocket upgrade (${clientId})`, LOG_CONTEXT);
				socket.close(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
				return;
			}

			// Extract sessionId from query string if provided (for session-specific subscriptions)
			const url = new URL(request.url || '', `http://${request.headers.host || 'localhost'}`);
			const wantsFederationPeer = url.searchParams.get('federationPeer') === '1';
			if (
				wantsFederationPeer &&
				auth.cli !== true &&
				initialAdmission.federationAuthorized !== true
			) {
				logger.warn(
					`Refused unauthorized federationPeer WebSocket upgrade (${clientId})`,
					LOG_CONTEXT
				);
				socket.close(4403, 'Federation access was not granted for this paired device');
				return;
			}
			const federationPeer =
				wantsFederationPeer &&
				(auth.cli === true || initialAdmission.federationAuthorized === true);
			const isBridgeClient = url.searchParams.get('bridgeChunks') === '1';
			const sparseLifecycle =
				isBridgeClient &&
				!auth.cli &&
				!federationPeer &&
				url.searchParams.get('sparseLifecycle') === '1';
			if (isBridgeClient) enableWebSocketChunks(socket);
			const sessionId = url.searchParams.get('sessionId') || undefined;

			// A web-desktop client reconnecting after a dropped socket says where it
			// left off. If every frame since then is still buffered it is replayed
			// right after `connected` and the page carries on; otherwise `resumed`
			// is false and the client reloads to resync from scratch. The replay is
			// narrowed by the subscription in THIS URL: a resuming client's
			// subscription is whatever it reconnects with, so a client that changes
			// it mid-session (`subscribe` / `select_session`) must carry the current
			// one in its reconnect URL. The web-desktop bundle never sends either
			// and reconnects as the dashboard client it connected as.
			// A Federation client that reads queue changes says so here, on every connect (M28).
			const isPeerOrCli = auth.cli === true || federationPeer;
			const readsQueueChanges =
				isPeerOrCli && url.searchParams.get(QUEUE_CHANGES_QUERY_PARAM) === '1';
			const sinceParam = url.searchParams.get('since');
			const epochParam = url.searchParams.get('epoch');
			const replay =
				sinceParam !== null && epochParam !== null
					? ((isBridgeClient
							? this.callbacks.resumeBridgeClient?.(
									epochParam,
									Number(sinceParam),
									sessionId,
									isPeerOrCli,
									readsQueueChanges,
									true,
									sparseLifecycle
								)
							: this.callbacks.resumeBridgeClient?.(
									epochParam,
									Number(sinceParam),
									sessionId,
									isPeerOrCli,
									readsQueueChanges
								)) ?? null)
					: null;

			const remoteAddress = resolveClientRemoteAddress(request);
			const closeUnauthorized = () => {
				socket.close(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
				const fallback = setTimeout(() => {
					if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
				}, 1000);
				fallback.unref?.();
			};
			let authCache:
				| {
						policyVersion: number;
						storeVersion: number;
						webLoginRequired: boolean;
						expiresAt: number;
				  }
				| undefined;

			const client: WebClient = {
				socket,
				id: clientId,
				connectedAt: Date.now(),
				cliAuthenticated: auth.cli,
				...(federationPeer ? { federationPeer: true } : {}),
				...(isBridgeClient ? { bridgeClient: true } : {}),
				...(sparseLifecycle ? { sparseLifecycle: true } : {}),
				...(readsQueueChanges ? { readsQueueChanges: true } : {}),
				subscribedSessionId: sessionId,
				...(remoteAddress ? { remoteAddress } : {}),
				// Resolved once, here: the cookie is only on the upgrade request, so
				// there is no later point at which a frame can say who sent it.
				...(auth.user ? { user: auth.user, sessionId: auth.sessionId } : {}),
				// Same moment, same reason: only the upgrade carries the CLI secret.
				...(auth.cli ? { cli: true } : {}),
				...(isTlsSocket(request.raw?.socket) ? { overHttps: true } : {}),
				isAuthorized: (context) => {
					const adm = checkAdmission(request, socket);
					if (!adm.admitted) {
						return false;
					}
					if (federationPeer && auth.cli !== true && adm.federationAuthorized !== true) {
						socket.close(4403, 'Federation access was not granted for this paired device');
						return false;
					}
					// Paired-device routes resolve host admission and device identity in one pass.
					if (adm.deviceUser !== undefined) {
						client.user = adm.deviceUser;
						return true;
					}
					if (!hasDeviceAuth) {
						// The per-boot CLI secret on the upgrade request never expires or mutates.
						if (upgradeIsCli) {
							return true;
						}
						const store = getWebUserStore();
						if (typeof store.getVersion === 'function') {
							const webLoginRequired = context
								? (context.webLoginRequired ??= isWebLoginEnabled())
								: isWebLoginEnabled();
							const policyVersion = getAuthPolicyVersion();
							const storeVersion = store.getVersion();
							if (
								authCache &&
								authCache.policyVersion === policyVersion &&
								authCache.storeVersion === storeVersion &&
								authCache.webLoginRequired === webLoginRequired &&
								Date.now() < authCache.expiresAt
							) {
								return true;
							}
							const resolved = store.resolveSessionWithExpiry(upgradeSessionId);
							if (webLoginRequired && !resolved) {
								closeUnauthorized();
								return false;
							}
							client.user = resolved?.user;
							const cacheUntil = resolved
								? Math.min(
										resolved.expiresAt,
										typeof resolved.nextRenewalCheckAt === 'number'
											? resolved.nextRenewalCheckAt
											: resolved.expiresAt
									)
								: Number.POSITIVE_INFINITY;
							authCache = {
								policyVersion: getAuthPolicyVersion(),
								storeVersion: store.getVersion(),
								webLoginRequired,
								expiresAt: cacheUntil,
							};
							return true;
						}
					}
					const currentAuth = resolveUpgradedWebSocketAuth(
						request,
						upgradeSessionId,
						upgradeIsCli,
						context
					);
					if (!isWebRequestAuthorized(currentAuth)) {
						closeUnauthorized();
						return false;
					}
					client.user = currentAuth.user;
					return true;
				},
			};
			// The upgrade header stays off message echoes, receipts and client serialization.
			const callerProof = request.headers[CALLER_RUN_PROOF_HEADER];
			if (callerProof !== undefined) {
				try {
					hostCallerRuns.bind(client, callerProof);
				} catch (error) {
					if (!(error instanceof Error) || error.message !== 'CallerRunUnavailable') throw error;
					socket.close(WS_CLOSE_POLICY_VIOLATION, 'CallerRunUnavailable');
					return;
				}
			}
			const admissionCheck = admission
				? setInterval(() => client.isAuthorized?.(), 1000)
				: undefined;
			admissionCheck?.unref?.();

			// Host-side WebSocket ping/pong watchdog to prune half-open zombie clients.
			let missedPongs = 0;
			let pingTimer: NodeJS.Timeout | undefined;
			if (typeof socket.ping === 'function') {
				socket.on('pong', () => {
					missedPongs = 0;
				});
				pingTimer = setInterval(() => {
					if (socket.readyState !== WebSocket.OPEN) return;
					if (missedPongs >= WS_SERVER_MAX_MISSED_PONGS) {
						logger.warn(
							`Terminating unresponsive WebSocket client ${clientId} after ${missedPongs} missed pongs`,
							LOG_CONTEXT
						);
						socket.terminate();
						return;
					}
					missedPongs += 1;
					try {
						socket.ping();
					} catch {
						socket.terminate();
					}
				}, WS_SERVER_PING_INTERVAL_MS);
				pingTimer.unref?.();
			}

			// Notify parent about connection
			this.callbacks.onClientConnect?.(client);
			logger.info(
				`Client connected: ${clientId} (session: ${sessionId || 'dashboard'})`,
				LOG_CONTEXT
			);

			// Send connection confirmation
			sendBounded(
				socket,
				JSON.stringify({
					type: 'connected',
					clientId,
					message: 'Connected to Maestro Web Interface',
					subscribedSessionId: sessionId,
					...(federationPeer ? { federationPeer: true } : {}),
					bridgeEpoch: this.callbacks.getBridgeEpoch?.(),
					bridgeSeq: this.callbacks.getBridgeSeq?.(),
					resumed: replay !== null,
					timestamp: Date.now(),
				})
			);

			if (replay) {
				logger.info(`Resumed ${clientId} with ${replay.length} replayed frame(s)`, LOG_CONTEXT);
				for (const frame of replay) sendBounded(socket, frame);
			}

			// Legacy pre-bridge clients rely on initial sessions_list/theme/bionify/custom_commands
			// pushes. Bridge clients (`?bridgeChunks=1`) hydrate through `bridge.invoke` and drop
			// these frames on arrival, so skip serializing and shipping them on every connect/resume.
			// maestro-cli opens a socket per command and reads only the reply to the request it
			// sends, so building the full session list for it is main-thread time for nothing.
			if (!isBridgeClient && auth.cli !== true) {
				// Send initial sessions list (all sessions, not just "live" ones) in the slim shape
				if (this.callbacks.getSessions) {
					const allSessions = this.callbacks.getSessions(federationPeer ? 'owned' : false);
					const sessionsWithLiveInfo = allSessions.map((s) =>
						enrichSessionWithLiveInfo(
							toSlimLegacySession(s),
							this.callbacks.getLiveSessionInfo,
							this.callbacks.isSessionLive
						)
					);
					sendBounded(
						socket,
						JSON.stringify({
							type: 'sessions_list',
							sessions: sessionsWithLiveInfo,
							timestamp: Date.now(),
						})
					);
				}

				// Send current theme
				if (this.callbacks.getTheme) {
					const theme = this.callbacks.getTheme();
					if (theme) {
						sendBounded(
							socket,
							JSON.stringify({
								type: 'theme',
								theme,
								timestamp: Date.now(),
							})
						);
					}
				}

				// Send current global Bionify reading-mode setting
				if (this.callbacks.getBionifyReadingMode) {
					sendBounded(
						socket,
						JSON.stringify({
							type: 'bionify_reading_mode',
							enabled: this.callbacks.getBionifyReadingMode(),
							timestamp: Date.now(),
						})
					);
				}

				// Send custom AI commands
				if (this.callbacks.getCustomCommands) {
					const customCommands = this.callbacks.getCustomCommands();
					sendBounded(
						socket,
						JSON.stringify({
							type: 'custom_commands',
							commands: customCommands,
							timestamp: Date.now(),
						})
					);
				}
			}

			// Send current AutoRun states for all sessions
			if (this.callbacks.getAutoRunStates) {
				const autoRunStates = this.callbacks.getAutoRunStates();
				logger.info(
					`Sending initial AutoRun states to new client: ${autoRunStates.size} active sessions`,
					LOG_CONTEXT
				);
				autoRunStates.forEach((state, sid) => {
					if (state.isRunning) {
						logger.info(
							`Sending initial AutoRun state for session ${sid}: tasks=${state.completedTasks}/${state.totalTasks}`,
							LOG_CONTEXT
						);
						const timestamp = Date.now();
						let wire = JSON.stringify({
							type: 'autorun_state',
							sessionId: sid,
							state,
							timestamp,
						});
						if (!isBridgeClient && Buffer.byteLength(wire) > LEGACY_INITIAL_AUTORUN_MAX_BYTES) {
							wire = JSON.stringify({
								type: 'autorun_state',
								sessionId: sid,
								state: toSlimAutoRunState(state),
								timestamp,
							});
						}
						sendBounded(socket, wire);
					}
				});
			}

			// A browser poll sends status/branch for every agent in one burst.
			// Defer just these independent reads so tab intents do not wait behind
			// every policy read and handler start in that burst. Authorization stays
			// live: it is checked immediately before each dispatch, never cached.
			const invalidMessage = (requestId?: unknown) => {
				try {
					if (!client.isAuthorized?.()) return;
				} catch (error) {
					logger.error('Client authorization failed', LOG_CONTEXT, error);
					socket.close(1011, 'Authorization failed');
					return;
				}
				sendBounded(
					socket,
					JSON.stringify({ type: 'error', message: 'Invalid message format', requestId })
				);
			};
			const dispatch = (data: WebClientMessage) => {
				if (socket.readyState !== WebSocket.OPEN || !client.isAuthorized?.()) return;
				try {
					if ((data as { type: string }).type === 'bridge.chunkAck') {
						acknowledgeWebSocketChunk(socket, (data as unknown as { offset: unknown }).offset);
						return;
					}
					this.callbacks.handleMessage?.(clientId, data);
				} catch {
					invalidMessage(data?.requestId);
				}
			};
			socket.on('message', (message) => {
				// Any incoming message proves the socket is alive.
				missedPongs = 0;
				let requestId: unknown;
				try {
					const data = JSON.parse(message.toString()) as WebClientMessage;
					requestId = data?.requestId;
					const invoke = data as { type?: string; channel?: string };
					if (
						invoke.type === 'bridge.invoke' &&
						BACKGROUND_GIT_CHANNELS.has(invoke.channel ?? '')
					) {
						void this.backgroundGit
							.enqueue('dispatch', async () => {
								await yieldToEventLoop();
								dispatch(data);
							})
							.catch((error: unknown) => {
								logger.error('Background git dispatch failed', LOG_CONTEXT, error);
								socket.close(1011, 'Background dispatch failed');
							});
					} else {
						dispatch(data);
					}
				} catch {
					invalidMessage(requestId);
				}
			});

			// Handle disconnection
			socket.on('close', (code) => {
				clearInterval(admissionCheck);
				clearInterval(pingTimer);
				this.callbacks.onClientDisconnect?.(clientId);
				logger.info(`Client disconnected: ${clientId} (code: ${code})`, LOG_CONTEXT);
			});

			// Handle errors
			socket.on('error', (error) => {
				logger.error(`Client error (${clientId})`, LOG_CONTEXT, error);
				this.callbacks.onClientError?.(clientId, error);
			});
		});

		logger.debug('WebSocket route registered', LOG_CONTEXT);
	}
}

/**
 * Resolve the peer IP for display on pairing approvals.
 *
 * When a connection arrives over loopback with proxy forwarding headers
 * (e.g. a Cloudflare quick tunnel or local reverse proxy), `127.0.0.1` is the
 * tunnel process rather than the connecting device, so omit it rather than
 * showing a misleading local address.
 */
function resolveClientRemoteAddress(request: FastifyRequest): string | undefined {
	const rawIp =
		typeof request.ip === 'string' && request.ip.length > 0
			? request.ip
			: request.raw?.socket?.remoteAddress;
	if (!rawIp) return undefined;
	const normalized = rawIp.startsWith('::ffff:') ? rawIp.slice('::ffff:'.length) : rawIp;
	const isLoopback = normalized === '127.0.0.1' || normalized === '::1';
	const headers = request.headers ?? {};
	const hasForwarded =
		headers['x-forwarded-for'] !== undefined || headers['cf-connecting-ip'] !== undefined;
	if (isLoopback && hasForwarded) return undefined;
	return normalized;
}
