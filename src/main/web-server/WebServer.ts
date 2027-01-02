import type { CliAudience } from './queue-change-broadcast';
import type { ManagedQueueRoutingProgress } from '../../shared/crossAgentTypes';
import { pianolaScopeSnapshotFromDesktop } from '../../shared/pianola/pianola-scope-cycle';
import type {
	ConfirmQueueItem,
	ReleaseQueueItem,
	QueueItemReceiptRequest,
	QueueItemReceipt,
} from '../stores/queue-item-receipt';
/**
 * WebServer - HTTP and WebSocket server for remote access
 *
 * Architecture:
 * - Single server on random port
 * - Security token (UUID) per startup or persistent across restarts, required in all URLs
 * - Routes: /$TOKEN/ (dashboard), /$TOKEN/session/:id (session view)
 * - Live sessions: Only sessions marked as "live" appear in dashboard
 * - WebSocket: Real-time updates for session state, logs, theme
 *
 * URL Structure:
 *   http://LAN_IP:PORT/$TOKEN/                  → Dashboard (all live sessions)
 *   http://LAN_IP:PORT/$TOKEN/session/$UUID     → Single session view
 *   http://LAN_IP:PORT/$TOKEN/api/*             → REST API
 *   http://LAN_IP:PORT/$TOKEN/ws                → WebSocket
 *
 * Security:
 * - Token regenerated on each app restart (unless Persistent Web Link is enabled)
 * - Invalid/missing token redirects to the website, the same for every path (see tokenless.ts)
 * - No access without knowing the token
 * - Bound to 127.0.0.1 unless created with `lanAccess` (Live Mode), so the
 *   always-on CLI channel is never reachable from the network
 * - Requests carrying a foreign `Origin` are refused (see originPolicy.ts), and
 *   no CORS headers are sent, so a web page cannot drive the server even when
 *   it knows the URL
 */

import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'crypto';
import path from 'path';
import { existsSync } from 'fs';
import { app, type BrowserWindow } from 'electron';
import { tunnelManager } from '../tunnel-manager';
import { clearCloudflaredCache, isCloudflaredInstalled } from '../utils/cliDetection';
import { getLiveModeController } from './live-mode';
import { HostAccess } from '../lite/pairing/host-access';
import type {
	RemoteAccessAction,
	RemoteAccessPayload,
	RemoteAccessState,
} from '../../shared/remoteDesktopAccess';
import { listenLan, listenTailnet } from '../lite/tailnet-listener';
import { TAILNET_DEV_PORT, TAILNET_PORT } from '../lite/tailnet-origin';
import { registerPairingRoutes } from '../lite/pairing/routes';
import { REMOTE_DESKTOP_PATHS } from '../lite/pairing/protocol';

import { registerLiteConnectionRoutes } from './routes/liteConnectionRoutes';
import { logger } from '../utils/logger';
import { resolvePianolaDecision } from '../pianola/pianola-decisions';
import { getLocalIpAddress } from '../utils/networkUtils';
import { openForwardingListener, type ForwardingListener } from '../utils/forwarding-listener';
import { loadWebCertificate, type WebCertificate } from './https-certificate';
import { WEB_HTTPS_CERTIFICATE_ROUTE } from '../../shared/webHttps';
import {
	createNetworkAddressWatcher,
	type NetworkAddressWatcher,
} from '../utils/network-address-watcher';
import { captureException } from '../utils/sentry';
import { WebSocketMessageHandler } from './handlers';
import { handleACappellaSignalDisconnect } from './handlers/messageHandlers/acappellaSignal';
import { handleDeviceSpeechDisconnect } from './handlers/messageHandlers/deviceSpeech';
import { BroadcastService } from './services';
import {
	ApiRoutes,
	AuthRoutes,
	ConcertoRoutes,
	ImageRoutes,
	MediaRoutes,
	StaticRoutes,
	WsRoute,
} from './routes';
import { MEDIA_PATH_PARAM_MAX_LENGTH } from './routes/mediaRoutes';
import {
	ERROR_RESPONSE_CACHE_CONTROL,
	IMMUTABLE_ASSET_CACHE_CONTROL,
	isContentHashedAsset,
	mayCacheAssetResponse,
} from './asset-cache-policy';
import {
	clearSharedCompressedCache,
	registerAssetCompression,
	registerResponseCompression,
} from './asset-compression';
import { clearStaticRouteCaches } from './routes/staticRoutes';
import { webLoginPreHandler } from './auth/web-login-hook';
import { closeServerNow } from './close-now';
import { registerLiteRoutes, type RemoteHostStatus } from './routes/liteRoutes';
import { FileRoutes } from './routes/fileRoutes';
import { closeBrowserRelayClient } from '../browser/browser-relay';
import { LiveSites } from '../live-site';
import { openPublicAddress } from '../live-site/public-address';
import { LIVE_SITE_HEADER } from '../live-site/rewrite';
import type { AutoRunRemoteControl, AutoRunRemoteResult } from '../../shared/autoRunRemote';
import type { WizardRemoteAction, WizardRemoteResult } from '../../shared/wizardRemote';
import type { BatchRunConfig } from '../../shared/types';
import { getWebUserStore } from './auth/web-user-store';
import { WEB_LOGIN_WS_CLOSE_CODE } from '../../shared/webLogin';
import type { PushFrame } from '../../shared/typedProtocol';
import { LiveSessionManager, CallbackRegistry, type WebServerCallbacks } from './managers';
import { isAllowedRequestOrigin } from './originPolicy';
import {
	isUnderPathPrefix,
	plainClientError,
	tokenlessFrameworkErrors,
	redirectToWebsite,
	tokenlessPathHook,
} from './tokenless';
import { TUNNEL_PROBE_PATH } from '../tunnel-health';
import { normalizeRenameTabResult, type RenameTabResult } from './types';
import type { ConsultAgentParams } from './types';
import type { ConsultChain } from '../../shared/consultBudget';
import type { StarTabResult } from '../../shared/starTab';

// Import shared types from canonical location
import type {
	Theme,
	SessionData,
	LiveSessionInfo,
	RateLimitConfig,
	AITabData,
	CustomAICommand,
	AutoRunState,
	CliActivity,
	SessionBroadcastData,
	SteerQueueItemResult,
	WebClient,
	WebClientMessage,
	WebSettings,
} from './types';

// Logger context for all web server logs
const LOG_CONTEXT = 'WebServer';

// Default rate limit configuration
const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
	max: 100, // 100 requests per minute for GET endpoints
	timeWindow: 60000, // 1 minute in milliseconds
	maxPost: 30, // 30 requests per minute for POST endpoints (more restrictive)
	enabled: true,
};

/** Interface the server listens on when it is reachable from the LAN (Live Mode). */
const LAN_BIND_HOST = '0.0.0.0';
/** Interface the server listens on otherwise: the CLI channel only. */
const LOOPBACK_BIND_HOST = '127.0.0.1';

export interface WebServerOptions {
	/**
	 * Listen on every interface so phones and other machines on the LAN can
	 * connect. Only Live Mode asks for this; the always-on CLI server stays on
	 * loopback, where only processes on this machine can reach it.
	 */
	lanAccess?: boolean;
}

export class WebServer {
	private server: FastifyInstance;
	private port: number;
	private litePairing = new HostAccess();
	private startedCloudflareTunnel = false;
	private pendingTunnelStart: Promise<unknown> | null = null;
	private getPairingParent: () => BrowserWindow | null = () => null;
	private buildLitePairingOptions(status: { hostName: string; appVersion: string }) {
		const isDev = !app.isPackaged;
		return {
			name: isDev ? `${status.hostName} (Dev)` : status.hostName,
			appVersion: status.appVersion,
			parent: this.getPairingParent,
			backendPort: () => (this.lanAccess ? this.port : undefined),
			listenTailnet: (address: string, port?: number) => listenTailnet(this.server, address, port),
			listenLan: (address: string, port?: number) => listenLan(this.server, address, port),
			preferredDirectPort: isDev ? TAILNET_DEV_PORT : TAILNET_PORT,
			endpoints: () => {
				const tunnel = tunnelManager.getStatus();
				return tunnel.isRunning && tunnel.url ? [tunnel.url] : [];
			},
			tunnelStatus: async (refresh = false) => {
				if (refresh) clearCloudflaredCache();
				const installed = await isCloudflaredInstalled();
				const tunnel = tunnelManager.getStatus();
				return {
					installed,
					running: tunnel.isRunning && !!tunnel.url,
					...(tunnel.url ? { url: tunnel.url } : {}),
					...(tunnel.error ? { error: tunnel.error } : {}),
				};
			},
			startTunnel: async () => {
				const existing = tunnelManager.getStatus();
				if (existing.isRunning && existing.url) return existing.url;
				const liveMode = getLiveModeController();
				if (liveMode?.getStatus().live) {
					const result = await liveMode.startRemoteControl();
					if (!result.success) {
						throw new Error(result.error || 'Could not start Cloudflare tunnel.');
					}
					const current = tunnelManager.getStatus();
					if (!current.isRunning || !current.url) {
						throw new Error('Cloudflare tunnel started without a public URL.');
					}
					return current.url;
				}
				if (!this.isRunning) {
					throw new Error('Existing Maestro server is not running.');
				}
				// Claim ownership before awaiting start so stop() cleans up even if shutdown
				// races startup or tunnelManager enters supervised restart after an initial failure.
				this.startedCloudflareTunnel = true;
				const startPromise = tunnelManager.start(this.port);
				this.pendingTunnelStart = startPromise;
				try {
					const result = await startPromise;
					if (!this.isRunning) {
						await tunnelManager.stop().catch(() => undefined);
						throw new Error('Server stopped before Cloudflare tunnel became ready.');
					}
					if (!result.success || !result.url) {
						throw new Error(result.error || 'Could not start Cloudflare tunnel.');
					}
					return result.url;
				} finally {
					if (this.pendingTunnelStart === startPromise) {
						this.pendingTunnelStart = null;
					}
				}
			},
		};
	}
	/** Open the host owner's pairing controls using the running server's identity and scoped private listeners. */
	async openRemoteAccess(viewer: BrowserWindow): Promise<RemoteAccessState> {
		if (!this.isRunning || !this.getRemoteHostStatus)
			throw new Error('Existing Maestro server must be running');
		const status = await this.getRemoteHostStatus();
		return this.litePairing.open(viewer, status.instanceId, this.buildLitePairingOptions(status));
	}
	/** Run one of the host owner's pairing controls for a window that has them open. */
	remoteAccessAction(
		viewer: BrowserWindow,
		action: RemoteAccessAction,
		payload?: RemoteAccessPayload
	): Promise<RemoteAccessState> {
		return this.litePairing.act(viewer, action, payload);
	}
	closeRemoteAccess(viewer: BrowserWindow): void {
		this.litePairing.closeControls(viewer);
	}
	private isRunning: boolean = false;
	private webClients: Map<string, WebClient> = new Map();
	private rateLimitConfig: RateLimitConfig = { ...DEFAULT_RATE_LIMIT_CONFIG };
	// Directory that ships the PWA assets (manifest.json, service worker, icons/).
	// These are copied into the web-desktop bundle by its vite `publicDir`, so
	// they live alongside the bundle's index.html. Null until the bundle is built.
	private webAssetsPath: string | null = null;
	// Cached on first hit so we don't existsSync 3 candidate paths on every
	// desktop page load. The HTML itself is intentionally NOT cached: Vite
	// changes the asset hash on every rebuild, so a long-lived cache would
	// keep serving stale `<script src="assets/main-OLD.js">` references that
	// 404 against the new bundle.
	private webDesktopPathCache: string | null = null;
	// Resolved web-desktop bundle root (or null if not built). Set once in the
	// constructor; shared by StaticRoutes (index.html) and the asset mount.
	private webDesktopPath: string | null = null;

	// Security token - persistent or regenerated per startup
	private securityToken: string;

	// Read-only token for the Concerto HTML document route. Deliberately NOT the
	// security token above: a Concerto document is sandboxed but can still
	// navigate its own frame, so anything in its URL can leave the machine.
	// Regenerated every startup - documents are in-memory and never outlive it.
	private concertoToken: string = randomUUID().replace(/-/g, '');

	// Whether the server listens on the LAN (Live Mode) or loopback only.
	private readonly lanAccess: boolean;

	// Origins allowed besides the request's own host (the active tunnel URL).
	// Read on every request so a tunnel started after the server is honored.
	private getTrustedOrigins: () => readonly string[] = () => [];

	/** Dev sites on this computer, shown live to this server's browser clients. */
	private readonly liveSites = new LiveSites({
		bindAddress: () => (this.lanAccess ? LAN_BIND_HOST : LOOPBACK_BIND_HOST),
		https: () => this.https && { port: this.https.port, tls: this.https.certificate },
		ownPorts: () => [this.port, ...(this.https ? [this.https.port] : [])],
		isRunning: () => this.isRunning,
		openPublicAddress,
	});

	// Local IP address for generating URLs (detected at startup, then kept
	// current by the address watcher below - see onLocalAddressChanged).
	// Loopback servers advertise 127.0.0.1 and never watch the network.
	private localIpAddress: string = LOOPBACK_BIND_HOST;

	// Watches for the machine moving between networks. A LAN server binds
	// 0.0.0.0 and keeps serving, but every displayed URL and QR code is built
	// from localIpAddress, so a roam would otherwise advertise a dead address.
	private addressWatcher: NetworkAddressWatcher | null = null;

	// The HTTPS listener beside this server's own HTTP one. Same routes, clients
	// and token; only the socket differs.
	private https: {
		port: number;
		listener: ForwardingListener;
		certificate: WebCertificate;
	} | null = null;
	private onLocalAddressChanged: ((url: string) => void) | null = null;

	// Extracted managers
	private liveSessionManager: LiveSessionManager;
	private callbackRegistry: CallbackRegistry;

	// WebSocket message handler instance
	private messageHandler: WebSocketMessageHandler;

	// Broadcast service instance
	private broadcastService: BroadcastService;

	/** Releases the Web Login revocation watcher installed in start(). */
	private unsubscribeWebUsers: (() => void) | null = null;

	// Fast revision tracking for `/api/sessions` conditional ETag short-circuiting.
	private liveStateRevision = 0;
	private sessionsRevisionProvider: (() => string | null) | null = null;
	private sessionsSnapshotProvider:
		| (() => { sessions: SessionData[]; revision: string | null })
		| null = null;
	private sessionsRevisionCleanup: (() => void) | null = null;

	// Route instances
	private apiRoutes: ApiRoutes;
	private authRoutes: AuthRoutes;
	private concertoRoutes: ConcertoRoutes;
	private mediaRoutes: MediaRoutes;
	private imageRoutes: ImageRoutes;
	private staticRoutes: StaticRoutes;
	private wsRoute: WsRoute;
	private getRemoteHostStatus: (() => Promise<RemoteHostStatus>) | null = null;

	constructor(port: number = 0, securityToken?: string, options: WebServerOptions = {}) {
		// Use port 0 to let OS assign a random available port
		this.port = port;
		this.lanAccess = options.lanAccess === true;
		this.server = Fastify({
			logger: {
				level: 'info',
			},
			// The media route carries a hex-encoded absolute path as a param; the
			// default 100-character cap 404s any real file (see mediaRoutes.ts).
			routerOptions: {
				maxParamLength: MEDIA_PATH_PARAM_MAX_LENGTH,
			},
			// Fastify answers these two before any hook runs, so the hook in
			// setupMiddleware cannot cover them (see tokenless.ts).
			frameworkErrors: tokenlessFrameworkErrors,
			clientErrorHandler: plainClientError,
		});

		// Use provided token (persistent mode) or generate a new one (ephemeral mode)
		if (securityToken) {
			this.securityToken = securityToken;
			logger.debug('Using persistent security token', LOG_CONTEXT);
		} else {
			this.securityToken = randomUUID();
			logger.debug('Security token generated', LOG_CONTEXT);
		}

		// Determine web assets path (production vs development)
		this.webAssetsPath = this.resolveWebAssetsPath();
		// Resolve the web-desktop bundle once. It is now the default interface
		// served at the token root, so StaticRoutes needs the path to serve its
		// index.html and the asset mount needs it to expose /<token>/desktop/assets/.
		this.webDesktopPath = this.resolveWebDesktopAssetsPath();

		// Initialize managers
		this.liveSessionManager = new LiveSessionManager();
		this.callbackRegistry = new CallbackRegistry();

		// Initialize the WebSocket message handler
		this.messageHandler = new WebSocketMessageHandler();

		// Initialize the broadcast service
		this.broadcastService = new BroadcastService();
		this.broadcastService.setGetWebClientsCallback(() => this.webClients);

		// Wire up live session manager to broadcast service
		this.liveSessionManager.setBroadcastCallbacks({
			broadcastSessionLive: (sessionId, agentSessionId) =>
				this.broadcastService.broadcastSessionLive(sessionId, agentSessionId),
			broadcastSessionOffline: (sessionId) =>
				this.broadcastService.broadcastSessionOffline(sessionId),
			broadcastAutoRunState: (sessionId, state) =>
				this.broadcastService.broadcastAutoRunState(sessionId, state),
		});

		// Initialize route handlers
		this.apiRoutes = new ApiRoutes(this.securityToken, this.rateLimitConfig);
		this.authRoutes = new AuthRoutes(this.securityToken);
		this.concertoRoutes = new ConcertoRoutes(this.concertoToken);
		this.mediaRoutes = new MediaRoutes(this.securityToken);
		this.imageRoutes = new ImageRoutes(this.securityToken);
		this.staticRoutes = new StaticRoutes(
			this.securityToken,
			this.webAssetsPath,
			this.webDesktopPath,
			this.concertoToken
		);
		this.wsRoute = new WsRoute(this.securityToken);

		// Note: setupMiddleware and setupRoutes are called in start() to handle async properly
	}

	setRemoteHostStatusProvider(
		provider: () => Promise<RemoteHostStatus>,
		parent?: () => BrowserWindow | null
	): void {
		this.getRemoteHostStatus = provider;
		if (parent) this.getPairingParent = parent;
	}

	/**
	 * Resolve the directory that ships the PWA assets (manifest.json, service
	 * worker, icons/). The web-desktop bundle's vite `publicDir` copies
	 * `src/web/public/*` into the bundle output, so the assets live alongside the
	 * bundle's index.html. `manifest.json` is the marker file we probe for.
	 * Returns null when the bundle has not been built.
	 */
	private resolveWebAssetsPath(): string | null {
		const possiblePaths = [
			// Development: from project root
			path.join(process.cwd(), 'dist', 'web-desktop'),
			// Production: relative to the compiled main process
			path.join(__dirname, '..', '..', 'web-desktop'),
			// Alternative: relative to __dirname going up to dist
			path.join(__dirname, '..', 'web-desktop'),
		];

		for (const p of possiblePaths) {
			if (existsSync(path.join(p, 'manifest.json'))) {
				logger.debug(`Web PWA assets found at: ${p}`, LOG_CONTEXT);
				return p;
			}
		}

		logger.warn(
			'Web PWA assets not found. Manifest/service worker/icons will not be served. Run "npm run build:web-desktop" to build the web interface.',
			LOG_CONTEXT
		);
		return null;
	}

	// ============ Live Session Management (Delegated to LiveSessionManager) ============

	/**
	 * Mark a session as live (visible in web interface)
	 */
	setSessionLive(sessionId: string, agentSessionId?: string): void {
		this.liveStateRevision++;
		this.liveSessionManager.setSessionLive(sessionId, agentSessionId);
	}

	/**
	 * Mark a session as offline (no longer visible in web interface)
	 */
	setSessionOffline(sessionId: string): void {
		this.liveStateRevision++;
		this.liveSessionManager.setSessionOffline(sessionId);
	}

	/**
	 * Check if a session is currently live
	 */
	isSessionLive(sessionId: string): boolean {
		return this.liveSessionManager.isSessionLive(sessionId);
	}

	/**
	 * Get all live session IDs
	 */
	getLiveSessions(): LiveSessionInfo[] {
		return this.liveSessionManager.getLiveSessions();
	}

	/**
	 * Get the security token (for constructing URLs)
	 */
	getSecurityToken(): string {
		return this.securityToken;
	}

	/**
	 * Whether this server listens on the LAN (Live Mode) rather than loopback only.
	 */
	isLanAccessible(): boolean {
		return this.lanAccess;
	}

	/**
	 * Supply origins to accept besides the request's own host, read on every
	 * request. The factory points this at the Cloudflare tunnel's public URL.
	 */
	setTrustedOriginsProvider(provider: () => readonly string[]): void {
		this.getTrustedOrigins = provider;
	}

	/**
	 * Get the full secure URL (with token)
	 */
	getSecureUrl(): string {
		return `http://${this.localIpAddress}:${this.port}/${this.securityToken}`;
	}

	/**
	 * Get URL for a specific session
	 */
	getSessionUrl(sessionId: string): string {
		return `http://${this.localIpAddress}:${this.port}/${this.securityToken}/session/${sessionId}`;
	}

	// ============ Callbacks & Main-Process Dispatch ============

	/** Bulk-register any subset of WebServer callbacks. */
	registerCallbacks(partial: Partial<WebServerCallbacks>): void {
		this.callbackRegistry.registerCallbacks(partial);
	}

	/** Register a fast revision provider for `/api/sessions` ETag 304 short-circuiting. */
	setSessionsRevisionProvider(
		provider: (() => string | null) | null,
		cleanup?: () => void,
		snapshotProvider?: (() => { sessions: SessionData[]; revision: string | null }) | null
	): void {
		this.sessionsRevisionCleanup?.();
		this.sessionsRevisionProvider = provider;
		this.sessionsSnapshotProvider = snapshotProvider ?? null;
		this.sessionsRevisionCleanup = cleanup ?? null;
	}

	/** Explicit renderer action, sharing native admission with manager answers. */
	resolvePianolaHumanDecision(payload: unknown, actorId: string, principal?: 'owner') {
		return resolvePianolaDecision(this.callbackRegistry.toMessageHandlerCallbacks(), payload, {
			kind: 'human',
			actorId,
			principal,
		});
	}

	/** Host-only native callbacks for owner-triggered Pianola sweeps. */
	getPianolaDriverCallbacks() {
		return this.callbackRegistry.toMessageHandlerCallbacks();
	}

	startQueueHandoffFromMain(
		...args: Parameters<
			import('../pianola/pianola-new-tab-dispatch').PianolaNewTabDispatch['startQueueHandoff']
		>
	) {
		return this.messageHandler.startQueueHandoffFromMain(...args);
	}

	prepareQueueSpawnFromMain(
		agentId: string,
		tabId: string,
		itemId: string,
		assertOwner: () => void,
		routingConsumer?: { onSettled(progress: ManagedQueueRoutingProgress): void },
		stepId?: string
	) {
		return this.messageHandler.prepareQueueSpawnFromMain(
			agentId,
			tabId,
			itemId,
			assertOwner,
			routingConsumer,
			stepId
		);
	}

	private releaseQueueItemCallback?: ReleaseQueueItem;
	setReleaseQueueItemCallback(callback?: ReleaseQueueItem): void {
		this.releaseQueueItemCallback = callback;
	}
	/** Host only, never registered as a remote message or renderer bridge verb. */
	releaseQueueItemFromMain(...args: Parameters<ReleaseQueueItem>): ReturnType<ReleaseQueueItem> {
		if (!this.releaseQueueItemCallback)
			return Promise.reject(new Error('DispatchQueueDrainUnavailable'));
		return this.releaseQueueItemCallback(...args);
	}

	private confirmQueueItemCallback?: ConfirmQueueItem;

	setConfirmQueueItemCallback(callback: ConfirmQueueItem): void {
		this.confirmQueueItemCallback = callback;
	}

	/** Host-only persisted-item evidence. Does not enqueue or release anything. */
	confirmQueueItemFromMain(request: QueueItemReceiptRequest): Promise<QueueItemReceipt> {
		return (
			this.confirmQueueItemCallback?.(request) ??
			Promise.resolve({ durable: false, reason: 'store-unavailable' })
		);
	}

	/**
	 * Enqueue a prompt into a session's execution queue from inside the main
	 * process (not from a web client). Used by dispatch callbacks to deliver a
	 * wake-up turn into the caller's live tab: busy callers queue instead of
	 * being rejected, which is exactly the `dispatch --queue` semantics.
	 *
	 * ALWAYS background. This delivery has no user gesture behind it: the turn
	 * arrives whenever the OTHER agent happens to finish, which can be minutes
	 * later while the user is reading something else entirely. Letting it focus
	 * yanks them to the agent that armed the dispatch at a moment they did not
	 * choose, which is the one thing `--background` exists to prevent. The
	 * parameter was simply not passed before, and an absent value is read as
	 * "not background", so every `dispatch --notify-on-complete` callback stole
	 * the screen.
	 */
	enqueueCommandFromMain(
		sessionId: string,
		command: string,
		tabId?: string
	): ReturnType<CallbackRegistry['enqueueCommand']> {
		// Marked as a dispatch callback so the queued card never offers Steer: it is
		// another agent's report, delivered as its own turn once the tab is idle.
		return this.callbackRegistry.enqueueCommand(
			sessionId,
			command,
			'ai',
			tabId,
			undefined,
			true,
			undefined,
			undefined,
			undefined,
			true
		);
	}

	/**
	 * Open a new AI tab in an agent with `prompt` as its first turn, from the main
	 * process. Always background, for the same reason as
	 * {@link enqueueCommandFromMain}: no user gesture is behind it. A dispatch
	 * callback with no caller tab passes `hidden` (no chip in the strip) and
	 * `quietCompletion` (no completion toast).
	 */
	newAITabWithPromptFromMain(
		sessionId: string,
		prompt: string,
		placement: { hidden?: boolean; quietCompletion?: boolean; consultChain?: ConsultChain } = {}
	): ReturnType<NonNullable<WebServerCallbacks['newAITabWithPrompt']>> {
		return this.callbackRegistry.call(
			'newAITabWithPrompt',
			sessionId,
			prompt,
			true,
			placement.hidden,
			placement.consultChain,
			undefined, // mentionRouting
			undefined, // control
			placement.quietCompletion
		);
	}

	/** Consult an agent for an asker on a linked computer, as `maestro-cli ask` does for one here. */
	consultAgentFromMain(
		params: ConsultAgentParams
	): ReturnType<NonNullable<WebServerCallbacks['consultAgent']>> {
		return this.callbackRegistry.call('consultAgent', params);
	}

	/** The computers paired with this one, and this computer's owner to ask about them. */
	get pairedComputers(): Pick<
		HostAccess,
		'federationDevices' | 'federationDevice' | 'setAgentLink' | 'askOwner'
	> {
		return this.litePairing;
	}

	requestStartAutoRun(
		sessionId: string,
		config: BatchRunConfig,
		folderPath: string
	): Promise<AutoRunRemoteResult> {
		return this.callbackRegistry.call('startAutoRun', sessionId, config, folderPath);
	}

	requestControlAutoRun(
		sessionId: string,
		control: AutoRunRemoteControl
	): Promise<AutoRunRemoteResult> {
		return this.callbackRegistry.call('controlAutoRun', sessionId, control);
	}

	requestControlWizard(
		sessionId: string,
		tabId: string,
		action: WizardRemoteAction
	): Promise<WizardRemoteResult> {
		return this.callbackRegistry.call('controlWizard', sessionId, tabId, action);
	}

	// ============ Rate Limiting ============

	setRateLimitConfig(config: Partial<RateLimitConfig>): void {
		this.rateLimitConfig = { ...this.rateLimitConfig, ...config };
		logger.info(
			`Rate limiting ${this.rateLimitConfig.enabled ? 'enabled' : 'disabled'} (max: ${this.rateLimitConfig.max}/min, maxPost: ${this.rateLimitConfig.maxPost}/min)`,
			LOG_CONTEXT
		);
	}

	getRateLimitConfig(): RateLimitConfig {
		return { ...this.rateLimitConfig };
	}

	// ============ Server Setup ============

	/** Whether a request with these headers may reach a route (see originPolicy.ts). */
	private isRequestOriginAllowed(origin: string | string[] | undefined, host: string | undefined) {
		return isAllowedRequestOrigin({ origin, host, trustedOrigins: this.getTrustedOrigins() });
	}

	private async setupMiddleware(): Promise<void> {
		// A live dev site never shows Maestro itself, under any port: the proxy gives
		// the request an origin this server would accept (see live-site/index.ts).
		this.server.addHook('onRequest', async (request, reply) => {
			if (request.headers[LIVE_SITE_HEADER] !== undefined) return redirectToWebsite(reply);
		});

		// First, ahead of every hook that can answer: a request outside these
		// prefixes is redirected to the website whatever it asked for, WebSocket
		// upgrades included. A route outside them is unreachable until its prefix
		// is added. The remote desktop paths are readable, so they exist only while
		// the user has that access on.
		this.server.addHook(
			'onRequest',
			tokenlessPathHook(
				[`/${this.securityToken}`, `/${this.concertoToken}`, TUNNEL_PROBE_PATH],
				(path, request) =>
					REMOTE_DESKTOP_PATHS.some((prefix) => isUnderPathPrefix(path, prefix)) &&
					this.litePairing.servesConnection(
						request.headers.host,
						request.ip,
						request.raw.socket.localAddress
					)
			)
		);

		// No CORS plugin on purpose: every legitimate client is same-origin (the
		// web interface this server serves) or not a browser (maestro-cli), so a
		// cross-origin page gets no Access-Control-Allow-Origin and cannot read
		// a response. Refusing the request outright also stops "simple" requests
		// (a form POST) that a browser sends without a preflight.
		//
		// WebSocket upgrades are left to wsRoute, which closes the socket itself:
		// a reply sent from a hook does not reliably reach an upgrading socket.
		this.server.addHook('onRequest', async (request, reply) => {
			if (request.headers.upgrade?.toLowerCase() === 'websocket') return;
			if (this.isRequestOriginAllowed(request.headers.origin, request.headers.host)) return;
			logger.warn(
				`Refused cross-origin request from ${String(request.headers.origin)}`,
				LOG_CONTEXT
			);
			await reply.code(403).send({ error: 'Forbidden', message: 'Cross-origin request refused' });
		});

		// The Web Login gate, registered ONCE and globally so a route added later
		// under /<token>/ is covered the moment it exists. It no-ops when the
		// Encore flag is off and exempts the login flow, the PWA assets, the HTML
		// index (which redirects to the form itself) and the WebSocket upgrade
		// (which closes with its own code). See auth/web-login-hook.ts.
		this.server.addHook('preHandler', webLoginPreHandler(this.securityToken));

		// Enable dynamic Brotli/Gzip compression for GET 200 HTML/JSON responses
		// (`/desktop/`, `/api/*`, etc.) while excluding `/auth/*` and error responses
		// and skipping already-compressed static assets.
		registerResponseCompression(this.server);

		// Enable WebSocket support with per-message deflate for large bridge JSON payloads.
		// Disable context takeover to prevent cross-message context leakage and bound per-socket zlib memory.
		await this.server.register(websocket, {
			options: {
				perMessageDeflate: {
					threshold: 1024,
					serverNoContextTakeover: true,
					clientNoContextTakeover: true,
					zlibDeflateOptions: { level: 1 },
				},
			},
		});

		// Enable rate limiting for web interface endpoints to prevent abuse
		await this.server.register(rateLimit, {
			global: false,
			max: this.rateLimitConfig.max,
			timeWindow: this.rateLimitConfig.timeWindow,
			errorResponseBuilder: (_request: FastifyRequest, context) => {
				return {
					statusCode: 429,
					error: 'Too Many Requests',
					message: `Rate limit exceeded. Try again later.`,
					retryAfter: context.after,
				};
			},
			allowList: () => !this.rateLimitConfig.enabled,
			keyGenerator: (request: FastifyRequest) => {
				return request.ip;
			},
		});

		// Register the PWA icons directory. The icons ship inside the web-desktop
		// bundle (copied there by its vite publicDir), so webAssetsPath points at
		// that bundle root. The bundle's own JS/CSS assets are served separately
		// at /<token>/desktop/assets/ (see below).
		//
		// Both fastifyStatic roots below MUST stay outside app.asar: the
		// package.json `asarUnpack` entry `dist/web-desktop/**/*` ships them as
		// real files. fastifyStatic streams with fs.open, and Electron answers an
		// fs.open inside app.asar by copying the file to a temp file in $TMPDIR
		// and caching that path for the life of the process. macOS purges
		// untouched $TMPDIR files after a few days, so every asset then 500s
		// with ENOENT until restart (issue #2155).
		if (this.webAssetsPath) {
			const iconsPath = path.join(this.webAssetsPath, 'icons');
			if (existsSync(iconsPath)) {
				await this.server.register(fastifyStatic, {
					root: iconsPath,
					prefix: `/${this.securityToken}/icons/`,
					decorateReply: false,
				});
			}
		}

		// Web-Desktop bundle assets - the default interface. Served at
		// /<token>/desktop/assets/ to match the absolute asset references the
		// desktop index.html is rewritten to use, regardless of the URL the HTML
		// itself was served from. Mounted whenever the bundle has been built.
		if (this.webDesktopPath) {
			const wdAssets = path.join(this.webDesktopPath, 'assets');
			if (existsSync(wdAssets)) {
				const prefix = `/${this.securityToken}/desktop/assets/`;
				// Encapsulated so the onSend hooks below see only this mount.
				await this.server.register(async (scope) => {
					registerAssetCompression(scope);
					// setHeaders runs before the file opens, so a failed open still
					// carries the immutable header into its error response (#2158).
					scope.addHook('onSend', async (_request, reply, payload) => {
						if (
							!mayCacheAssetResponse(reply.statusCode) &&
							reply.getHeader('Cache-Control') === IMMUTABLE_ASSET_CACHE_CONTROL
						) {
							reply.header('Cache-Control', ERROR_RESPONSE_CACHE_CONTROL);
						}
						return payload;
					});
					await scope.register(fastifyStatic, {
						root: wdAssets,
						prefix,
						decorateReply: false,
						// Runs after the plugin's own headers (200, 206 and 304 alike), so
						// this replaces its default `max-age=0` for hashed files only.
						// See asset-cache-policy.ts for why revalidating them broke boot
						// over a Cloudflare quick tunnel.
						setHeaders: (reply, filePath) => {
							if (isContentHashedAsset(wdAssets, filePath)) {
								reply.header('Cache-Control', IMMUTABLE_ASSET_CACHE_CONTROL);
							}
						},
					});
				});
			}
		}
	}

	private resolveWebDesktopAssetsPath(): string | null {
		if (this.webDesktopPathCache) return this.webDesktopPathCache;
		const candidates = [
			path.join(process.cwd(), 'dist', 'web-desktop'),
			path.join(__dirname, '..', '..', 'web-desktop'),
			path.join(__dirname, '..', 'web-desktop'),
		];
		for (const p of candidates) {
			if (existsSync(path.join(p, 'index.html'))) {
				this.webDesktopPathCache = p;
				return p;
			}
		}
		return null;
	}

	private setupRoutes(): void {
		registerPairingRoutes(
			this.server,
			() => this.litePairing.host,
			() => true,
			app.getVersion()
		);
		// Setup static routes (web-desktop SPA, PWA files, tunnel probe). The
		// desktop bundle is served at the token root and at /<token>/desktop -
		// see StaticRoutes.registerRoutes.
		this.staticRoutes.registerRoutes(this.server);

		// Web Login: the served form plus the three JSON endpoints behind it.
		// Registered before the API routes only for readability - they share no
		// paths.
		this.authRoutes.registerRoutes(this.server);

		// The HTTPS certificate, for a device that has to trust it. It is public:
		// every TLS handshake sends it.
		this.server.get(`/${this.securityToken}/${WEB_HTTPS_CERTIFICATE_ROUTE}`, (_request, reply) => {
			if (!this.https) return reply.code(404).send();
			return reply
				.type('application/x-x509-ca-cert')
				.header('content-disposition', `attachment; filename="${WEB_HTTPS_CERTIFICATE_ROUTE}"`)
				.send(this.https.certificate.cert);
		});
		registerLiteRoutes(this.server, this.securityToken, async () => {
			if (!this.getRemoteHostStatus) throw new Error('Remote host contract is not configured');
			const status = await this.getRemoteHostStatus();
			if (!this.webDesktopPath) {
				return {
					...status,
					ready: false,
					unavailableReason: 'Host web-desktop assets are not built',
					capabilities: { sessions: false, terminal: false, files: false, browserRelay: false },
				};
			}
			return status;
		});

		// Setup API routes callbacks and register routes
		this.apiRoutes.setCallbacks({
			getSessions: () => this.callbackRegistry.call('getSessions'),
			getSessionDetail: (sessionId, tabId) =>
				this.callbackRegistry.call('getSessionDetail', sessionId, tabId),
			getTheme: () => this.callbackRegistry.call('getTheme'),
			writeToSession: (sessionId, data) =>
				this.callbackRegistry.call('writeToSession', sessionId, data),
			interruptSession: (sessionId, tabId) =>
				this.callbackRegistry.interruptSession(sessionId, tabId),
			getHistory: (projectPath, sessionId) =>
				this.callbackRegistry.call('getHistory', projectPath, sessionId),
			getLiveSessionInfo: (sessionId) => this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId) => this.liveSessionManager.isSessionLive(sessionId),
			getSessionsRevision: () => {
				const base = this.sessionsRevisionProvider?.();
				if (!base) return null;
				return `${base}-l${this.liveStateRevision}`;
			},
			getSessionsWithRevision: () => {
				if (this.sessionsSnapshotProvider) {
					const snapshot = this.sessionsSnapshotProvider();
					return {
						sessions: snapshot.sessions,
						revision: snapshot.revision ? `${snapshot.revision}-l${this.liveStateRevision}` : null,
					};
				}
				// Without a paired snapshot provider, return revision: null so apiRoutes
				// hashes the actual returned body instead of tagging a potentially-changed
				// body with a pre-read revision.
				return {
					sessions: this.callbackRegistry.call('getSessions'),
					revision: null,
				};
			},
		});
		this.apiRoutes.registerRoutes(this.server);

		// Concerto HTML documents for browser clients (no custom-scheme handler).
		this.concertoRoutes.registerRoutes(this.server);

		// Local audio/video for browser clients, same reason: no maestro-media://.
		this.mediaRoutes.registerRoutes(this.server);

		// Session image store files for browser clients: the desktop loads them
		// through the maestro-image:// protocol, which a browser cannot resolve.
		this.imageRoutes.registerRoutes(this.server);
		new FileRoutes(this.securityToken).registerRoutes(this.server);

		// Setup WebSocket route callbacks and register route
		this.wsRoute.setCallbacks({
			isOriginAllowed: (origin, host) => this.isRequestOriginAllowed(origin, host),
			getSessions: (hostRoster) => this.callbackRegistry.call('getSessions', hostRoster),
			getTheme: () => this.callbackRegistry.call('getTheme'),
			getBionifyReadingMode: () => this.callbackRegistry.call('getBionifyReadingMode'),
			getCustomCommands: () => this.callbackRegistry.call('getCustomCommands'),
			getAutoRunStates: () => this.liveSessionManager.getAutoRunStates(),
			getLiveSessionInfo: (sessionId) => this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId) => this.liveSessionManager.isSessionLive(sessionId),
			onClientConnect: (client) => {
				if (!client.cli && !client.federationPeer) client.liveSites = this.liveSites;
				this.webClients.set(client.id, client);
				this.broadcastService.noteClientConnected(client);
				logger.info(`Client connected: ${client.id} (total: ${this.webClients.size})`, LOG_CONTEXT);
			},
			onClientDisconnect: (clientId) => {
				// Tears down any A Cappella peer connection and closes the voice
				// session if this socket's device was holding the microphone. A
				// dropped socket must not leave a hot mic behind.
				handleACappellaSignalDisconnect(clientId);
				handleDeviceSpeechDisconnect(clientId);
				// Release only this connection's capture/input lease. Accepted host
				// work and terminals survive disconnecting a browser or Lite.
				void this.releaseWebClient(clientId);
				logger.info(
					`Client disconnected: ${clientId} (total: ${this.webClients.size})`,
					LOG_CONTEXT
				);
			},
			onClientError: (clientId) => {
				handleACappellaSignalDisconnect(clientId);
				handleDeviceSpeechDisconnect(clientId);
				void this.releaseWebClient(clientId);
			},
			handleMessage: (clientId, message) => {
				this.handleWebClientMessage(clientId, message);
			},
			getBridgeEpoch: () => this.broadcastService.bridgeEpoch,
			getBridgeSeq: () => this.broadcastService.getBridgeSeq(),
			resumeBridgeClient: (
				epoch,
				lastSeq,
				subscribedSessionId,
				cli,
				queueChanges,
				bridgeClient,
				sparseLifecycle
			) =>
				this.broadcastService.resumeBridgeClient(
					epoch,
					lastSeq,
					subscribedSessionId,
					cli,
					queueChanges,
					bridgeClient,
					sparseLifecycle
				),
		});
		this.wsRoute.registerRoute(this.server);
		registerLiteConnectionRoutes(this.server, {
			getHost: () => this.litePairing.host,
			isHostTemporarilyUnavailable: () => this.litePairing.isTemporarilyUnavailable(),
			webDesktopPath: this.webDesktopPath,
			webAssetsPath: this.webAssetsPath,
			apiRoutes: this.apiRoutes,
			wsRoute: this.wsRoute,
			getHostStatus: async () => {
				if (!this.getRemoteHostStatus) throw new Error('Remote host contract is not configured');
				const status = await this.getRemoteHostStatus();
				return this.webDesktopPath
					? status
					: { ...status, ready: false, unavailableReason: 'Host web-desktop assets are not built' };
			},
		});
	}

	private async releaseWebClient(clientId: string): Promise<void> {
		const client = this.webClients.get(clientId);
		if (!this.webClients.delete(clientId)) return;
		this.broadcastService.noteClientDisconnected(client);
		closeBrowserRelayClient(clientId);
		void this.liveSites.closeClient(clientId);
		try {
			const [autorun, documentGraph] = await Promise.all([
				import('../ipc/handlers/autorun'),
				import('../ipc/handlers/documentGraph'),
			]);
			await Promise.all([
				autorun.releaseAutorunClientWatchers(clientId),
				documentGraph.releaseDocumentGraphClientWatchers(clientId),
			]);
		} catch (error) {
			logger.warn(
				`Remote view cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
				LOG_CONTEXT
			);
		}
	}

	private handleWebClientMessage(clientId: string, message: WebClientMessage): void {
		const client = this.webClients.get(clientId);
		if (!client) return;
		this.messageHandler.handleMessage(client, message);
	}

	private setupMessageHandlerCallbacks(): void {
		this.messageHandler.setCallbacks({
			...this.callbackRegistry.toMessageHandlerCallbacks(),
			getFederationDevices: () => this.litePairing.federationDevices(),
			getFederationDevice: (id: string) => this.litePairing.federationDevice(id),
			setFederationDeviceNetworkAccess: (id: string, allowed: boolean) =>
				this.litePairing.setNetworkAccessFromCommand(id, allowed),
			// Message handlers only inspect session metadata (state, inputMode, cwd, activeTabId,
			// agentSessionId), never aiLogs - skip synchronous image-ref base64 reads.
			getSessionDetail: (sessionId: string) =>
				(
					this.callbackRegistry.call as (
						key: 'getSessionDetail',
						id: string,
						tabId?: string,
						options?: { includeLogs?: boolean }
					) => ReturnType<NonNullable<WebServerCallbacks['getSessionDetail']>>
				)('getSessionDetail', sessionId, undefined, { includeLogs: false }),
			getAutoRunState: (sessionId: string) => this.liveSessionManager.getAutoRunState(sessionId),
			getLiveSessionInfo: (sessionId: string) =>
				this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId: string) => this.liveSessionManager.isSessionLive(sessionId),
			confirmQueueItem: (request) => this.confirmQueueItemFromMain(request),
			releaseQueueItem: (...args) => this.releaseQueueItemFromMain(...args),
			// Cue pipeline-layout mutations operate directly on the
			// main-process layout file via the mutation primitives - no
			// renderer round-trip needed. The Pipeline Graph (when open)
			// keeps its own in-memory state, so CLI edits made while the
			// editor is open will be overwritten on the editor's next
			// save. The CLI surface documents this; we don't gate here.
			listCuePipelines: async () => {
				const { listPipelinesFromDisk } = await import('../cue/pipeline-layout-mutations');
				const result = listPipelinesFromDisk();
				return { pipelines: result.pipelines as unknown[] };
			},
			getCuePipeline: async (identifier: string) => {
				const { getPipelineFromDisk } = await import('../cue/pipeline-layout-mutations');
				return getPipelineFromDisk(identifier);
			},
			setCuePipeline: async (identifier: string, pipeline: unknown, policy: 'add' | 'replace') => {
				const { setPipelineOnDisk } = await import('../cue/pipeline-layout-mutations');
				return setPipelineOnDisk(pipeline, policy, identifier);
			},
			removeCuePipeline: async (identifier: string) => {
				const { removePipelineOnDisk } = await import('../cue/pipeline-layout-mutations');
				return removePipelineOnDisk(identifier);
			},
			// Bundles: the same service the Export Agent and Import Agent modals call, with
			// the app context its IPC handlers own (live agents, renderer hand-off).
			exportCueBundle: async (request) => {
				const { getCueBundleAppContext } = await import('../ipc/handlers/cue-bundle');
				const { exportBundleFromApp } = await import('../cue-bundle-service');
				const ctx = getCueBundleAppContext();
				if (!ctx) throw new Error('Cue bundles are not ready yet');
				return exportBundleFromApp(ctx, request);
			},
			importCueBundle: async (request) => {
				const { getCueBundleAppContext } = await import('../ipc/handlers/cue-bundle');
				const { importBundleIntoApp } = await import('../cue-bundle-service');
				const ctx = getCueBundleAppContext();
				if (!ctx) throw new Error('Cue bundles are not ready yet');
				return importBundleIntoApp(ctx, request);
			},
			cuePolicyAction: async (action, payload, actor) => {
				const {
					createSettingsStorePresetAdapter,
					ensureDesktopCuePolicyService,
					getCueEscalationGateAdapter,
					getCueSusFactorAdapter,
				} = await import('../cue/policy/cue-policy-runtime');
				const { getSettingsStore } = await import('../stores');
				const resolveService = () =>
					ensureDesktopCuePolicyService({
						useWorker: true,
						presetStore: createSettingsStorePresetAdapter(getSettingsStore()),
					});
				const actorSurface = actor.cli ? ('cli-ws' as const) : ('web-desktop' as const);
				const actorId = actor.clientId;
				const service = await resolveService();
				switch (action) {
					case 'cue_policy_list':
						return service.listRules(
							typeof payload.tier === 'number' ? (payload.tier as 0 | 1 | 2 | 3) : undefined
						);
					case 'cue_policy_preset_get':
						return service.getPreset();
					case 'cue_policy_preset_set':
						return service.setPreset(
							payload.preset as import('../../shared/cue/policy-contracts').CueBoundaryPreset,
							{ actorSurface, actorId }
						);
					case 'cue_policy_evaluate_config':
						return service.evaluateConfig({
							...(payload.input as import('../cue/policy/cue-policy-service').CueEvaluateConfigInput),
							actorSurface,
						});
					case 'cue_policy_waivers_list':
						return service.listWaivers(
							(payload.filter as import('../cue/policy/cue-waiver-store').CueWaiverListFilter) ?? {}
						);
					case 'cue_policy_waive':
						return service.grantWaiver({
							...(payload.request as Omit<
								import('../cue/policy/cue-policy-service').CueGrantWaiverRequest,
								'actorSurface'
							>),
							actorSurface,
							actorId,
						});
					case 'cue_policy_batch_waive': {
						const requests = Array.isArray(payload.requests)
							? (payload.requests as Array<
									Omit<
										import('../cue/policy/cue-policy-service').CueGrantWaiverRequest,
										'actorSurface'
									>
								>)
							: [];
						return service.batchGrantWaivers(
							requests.map((req) => ({ ...req, actorSurface, actorId }))
						);
					}
					case 'cue_policy_revoke':
						return service.revokeWaiver(String(payload.waiverId ?? ''), {
							actorSurface,
							actorId,
							reason: typeof payload.reason === 'string' ? payload.reason : undefined,
						});
					case 'cue_policy_revoke_all':
						return service.revokeAllWaivers({
							actorSurface,
							actorId,
							projectRoot:
								typeof payload.projectRoot === 'string' ? payload.projectRoot : undefined,
							tier: typeof payload.tier === 'number' ? (payload.tier as 1 | 2 | 3) : undefined,
							reason: typeof payload.reason === 'string' ? payload.reason : undefined,
						});
					case 'cue_policy_audit':
						return service.listAudit(
							(payload.options as import('../cue/policy/cue-policy-service').CueAuditQueryOptions) ??
								{}
						);
					case 'cue_policy_escalations_list':
						return getCueEscalationGateAdapter().listPending();
					case 'cue_policy_escalation_approve':
						return getCueEscalationGateAdapter().approveEscalation({
							...(payload.input as Omit<
								import('../cue/policy/cue-policy-runtime').CueEscalationApproveInput,
								'actorSurface'
							>),
							actorSurface,
							actorId,
						});
					case 'cue_policy_escalation_abort':
						return getCueEscalationGateAdapter().abortEscalation({
							...(payload.input as Omit<
								import('../cue/policy/cue-policy-runtime').CueEscalationAbortInput,
								'actorSurface'
							>),
							actorSurface,
							actorId,
						});
					case 'cue_susfactor_list':
						return getCueSusFactorAdapter(resolveService).listBlocks(
							(payload.filter as import('../cue/policy/cue-policy-runtime').CueSusFactorListFilter) ??
								{}
						);
					case 'cue_susfactor_allow':
						return getCueSusFactorAdapter(resolveService).allowBlock({
							...(payload.input as Omit<
								import('../cue/policy/cue-policy-runtime').CueSusFactorAllowInput,
								'actorSurface'
							>),
							actorSurface,
							actorId,
						});
					case 'cue_susfactor_dismiss':
						return getCueSusFactorAdapter(resolveService).dismissBlock({
							...(payload.input as Omit<
								import('../cue/policy/cue-policy-runtime').CueSusFactorDismissInput,
								'actorSurface'
							>),
							actorSurface,
							actorId,
						});
					default:
						throw new Error(`Unsupported Cue policy action: ${action}`);
				}
			},
		});
	}

	// ============ Broadcast Methods (Delegated to BroadcastService) ============

	broadcastToWebClients(message: PushFrame): void {
		this.broadcastService.broadcastToAll(message);
	}

	broadcastToSessionClients(sessionId: string, message: PushFrame): void {
		this.broadcastService.broadcastToSession(sessionId, message);
	}

	broadcastToAll(message: PushFrame): void {
		this.broadcastService.broadcastToAll(message);
	}

	/** To the clients admitted by the CLI secret only (`BroadcastService.broadcastToCliClients`). */
	broadcastToCliClients(message: PushFrame, audience?: CliAudience): void {
		this.broadcastService.broadcastToCliClients(message, audience);
	}

	/** To the session's subscribers that have no CLI or Federation admission (a phone client). */
	broadcastToTypedSubscribers(sessionId: string, message: PushFrame): void {
		this.broadcastService.broadcastToTypedSubscribers(sessionId, message);
	}

	/** How many open clients the CLI secret admitted read queue changes, and how many do not. */
	getCliClientCounts(): Record<CliAudience, number> {
		return this.broadcastService.getCliClientCounts();
	}

	broadcastSessionStateChange(
		sessionId: string,
		state: string,
		additionalData?: {
			name?: string;
			toolType?: string;
			inputMode?: string;
			cwd?: string;
			cliActivity?: CliActivity;
		}
	): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastSessionStateChange(sessionId, state, additionalData);
	}

	/** Host-only native census used by owner-authorized Pianola handover. */
	getPianolaScopeSnapshot() {
		return pianolaScopeSnapshotFromDesktop({
			success: true,
			...this.callbackRegistry.call('listDesktopSessions'),
		});
	}

	broadcastSessionAdded(session: SessionBroadcastData): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastSessionAdded(session);
	}

	broadcastSessionRemoved(sessionId: string): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastSessionRemoved(sessionId);
	}

	broadcastActiveSessionChange(sessionId: string): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastActiveSessionChange(sessionId);
	}

	/**
	 * Broadcast the canonical tab inventory and whether its active tab came from
	 * an explicit desktop selection.
	 */
	broadcastTabsChange(
		sessionId: string,
		aiTabs: AITabData[],
		activeTabId: string,
		activeTabChanged = false
	): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastTabsChange(sessionId, aiTabs, activeTabId, activeTabChanged);
	}

	/** Broadcast these agents' tabs as `get_sessions` reports them (`broadcastStoredTabChanges()`). */
	broadcastStoredTabs(sessionIds: ReadonlySet<string>): void {
		this.liveStateRevision++;
		this.broadcastService.broadcastStoredTabs(() =>
			this.callbackRegistry.call('getSessions').filter((session) => sessionIds.has(session.id))
		);
	}

	requestNewTab(sessionId: string, background?: boolean): Promise<{ tabId: string } | null> {
		return this.callbackRegistry.newTab(sessionId, background);
	}

	/** Resolve true only after the owning renderer confirms closure. */
	requestCloseTab(sessionId: string, tabId: string): Promise<boolean> {
		return this.callbackRegistry.call('closeTab', sessionId, tabId);
	}

	/** Reopen a browser-selected history entry using the desktop's tab identity. */
	requestReopenTab(sessionId: string, tabId: string): Promise<{ tabId: string } | null> {
		return this.callbackRegistry.call('reopenTab', sessionId, tabId);
	}

	/** Steer a browser's queued message through the desktop, which owns the running turn. */
	requestSteerQueueItem(sessionId: string, itemId: string): Promise<SteerQueueItemResult> {
		return this.callbackRegistry.call('steerQueueItem', sessionId, itemId);
	}

	async requestRenameTab(
		sessionId: string,
		tabId: string,
		newName: string
	): Promise<RenameTabResult> {
		return normalizeRenameTabResult(
			await this.callbackRegistry.call('renameTab', sessionId, tabId, newName)
		);
	}

	requestStarTab(sessionId: string, tabId: string, starred: boolean): Promise<StarTabResult> {
		return this.callbackRegistry.call('starTab', sessionId, tabId, starred);
	}

	requestMarkTabUnread(
		sessionId: string,
		tabId: string,
		unread: boolean
	): Promise<{ success: boolean; error?: string }> {
		return this.callbackRegistry.call('updateSessionConfig', sessionId, {
			tabId,
			hasUnread: unread,
		});
	}

	broadcastThemeChange(theme: Theme): void {
		this.broadcastService.broadcastThemeChange(theme);
	}

	broadcastBionifyReadingModeChange(enabled: boolean): void {
		this.broadcastService.broadcastBionifyReadingModeChange(enabled);
	}

	broadcastCustomCommands(commands: CustomAICommand[]): void {
		this.broadcastService.broadcastCustomCommands(commands);
	}

	broadcastSettingsChanged(settings: WebSettings): void {
		this.broadcastService.broadcastSettingsChanged(settings);
	}

	getAutoRunStates(): Record<string, AutoRunState> {
		return Object.fromEntries(this.liveSessionManager.getAutoRunStates());
	}

	broadcastAutoRunState(sessionId: string, state: AutoRunState | null): void {
		this.liveStateRevision++;
		this.liveSessionManager.setAutoRunState(sessionId, state);
	}

	broadcastUserInput(sessionId: string, command: string, inputMode: 'ai' | 'terminal'): void {
		this.broadcastService.broadcastUserInput(sessionId, command, inputMode);
	}

	broadcastToolEvent(
		sessionId: string,
		tabId: string,
		toolLog: {
			id: string;
			timestamp: number;
			source: 'tool';
			text: string;
			metadata?: {
				toolState?: {
					name: string;
					status: 'running' | 'completed' | 'error';
					input?: Record<string, unknown>;
				};
				parentToolUseId?: string;
			};
		}
	): void {
		this.broadcastService.broadcastToolEvent(sessionId, tabId, toolLog);
	}

	broadcastThinkingChunk(sessionId: string, tabId: string, data: string, answer?: boolean): void {
		this.broadcastService.broadcastThinkingChunk(sessionId, tabId, data, answer);
	}

	// ============ Server Lifecycle ============

	getWebClientCount(): number {
		return this.webClients.size;
	}

	/** True when at least one legacy/CLI (non-bridge) WebSocket client is open or within its post-disconnect resume grace window. */
	hasNonBridgeClients(): boolean {
		return this.broadcastService.hasNonBridgeClients();
	}

	/**
	 * Close the socket of any client whose account went away.
	 *
	 * A session cookie is checked at the UPGRADE and never again, which is
	 * right - re-resolving it per frame would put a file read in front of every
	 * keystroke - but it means deleting, disabling or resetting an account has
	 * no effect on a browser that is already connected. Its socket is the whole
	 * app, so "revoked" would mean nothing until the user happened to reload.
	 *
	 * The store reports every mutation, so each one re-resolves the SESSION
	 * behind every signed-in socket and drops the ones that no longer resolve.
	 * Keyed on the session rather than the account on purpose: a password
	 * reset and a logout remove the session and keep the account, and both are
	 * exactly the moments a stolen socket has to die. The dedicated close code
	 * is what sends the browser to the login page rather than into a reconnect
	 * loop.
	 */
	private watchWebUserStore(): void {
		if (this.unsubscribeWebUsers) return;
		try {
			const store = getWebUserStore();
			this.unsubscribeWebUsers = store.onChange(() => {
				for (const client of this.webClients.values()) {
					// Device-authorized sockets have no account session; their own verifier enforces revocation.
					if (!client.user || !client.sessionId) continue;
					if (store.resolveSession(client.sessionId)) continue;
					logger.info(
						`Closing ${client.id}: session for "${client.user.username}" was revoked`,
						LOG_CONTEXT
					);
					try {
						client.socket.close(WEB_LOGIN_WS_CLOSE_CODE, 'Login required');
					} catch {
						// A socket already tearing down throws here; the disconnect
						// handler removes it from webClients either way.
					}
				}
			});
		} catch (err) {
			// The store needs Electron's userData path. Without it there are no
			// accounts to revoke, so there is nothing for this watcher to do.
			logger.warn(
				`Web Login revocation watcher not installed: ${(err as Error).message}`,
				LOG_CONTEXT
			);
		}
	}

	/** Reuse a running server; otherwise bind the configured exposure interface before restoring private access consent. */
	async start(): Promise<{ port: number; token: string; url: string }> {
		if (this.isRunning) {
			return {
				port: this.port,
				token: this.securityToken,
				url: this.getSecureUrl(),
			};
		}

		try {
			// LAN servers (Live Mode) bind every interface and advertise the LAN
			// address; everything else binds loopback and advertises 127.0.0.1.
			// The URL token is a capability, not an authentication scheme, so it
			// is never put on the network unless the user asked for that.
			const bindHost = this.lanAccess ? LAN_BIND_HOST : LOOPBACK_BIND_HOST;
			this.localIpAddress = this.lanAccess ? await getLocalIpAddress() : LOOPBACK_BIND_HOST;
			logger.info(`Listening on ${bindHost}, advertising ${this.localIpAddress}`, LOG_CONTEXT);

			// Setup middleware and routes (must be done before listen)
			await this.setupMiddleware();
			this.setupRoutes();

			// Wire up message handler callbacks
			this.setupMessageHandlerCallbacks();

			// Install IPC-bridge fanout so every webContents.send is also
			// broadcast to web clients as a bridge.event. The web-desktop bundle
			// is the default interface and relies on this fanout to mirror the
			// desktop renderer 1:1.
			const { installWebContentsBridgeHook } = await import('./handlers/bridgeHandlers');
			installWebContentsBridgeHook(this.broadcastService);

			this.watchWebUserStore();

			await this.server.listen({ port: this.port, host: bindHost });

			// Fastify drops its own 'error' listener once listen() resolves, so from
			// here a failed accept() (Windows reports `accept UNKNOWN`, any platform
			// can report EMFILE) is an 'error' event nobody handles, and Node throws
			// it into the uncaught-exception handler as a fatal crash (MAESTRO-19C).
			// The server keeps listening after a failed accept; only that one
			// connection is lost, so a log line is the whole response.
			this.server.server.on('error', (error: NodeJS.ErrnoException) => {
				logger.warn(`Web server connection error: ${error.message}`, LOG_CONTEXT, {
					code: error.code,
				});
			});

			// Get the actual port (important when using port 0 for random assignment)
			const address = this.server.server.address();
			if (address && typeof address === 'object') {
				this.port = address.port;
			}

			this.isRunning = true;
			if (this.lanAccess) this.startAddressWatcher();
			if (this.getRemoteHostStatus) {
				try {
					const status = await this.getRemoteHostStatus();
					await this.litePairing.initialize(
						status.instanceId,
						this.buildLitePairingOptions(status)
					);
				} catch (error) {
					logger.error(
						'Device pairing is unavailable; the core web server remains running',
						LOG_CONTEXT,
						error
					);
				}
			}

			return {
				port: this.port,
				token: this.securityToken,
				url: this.getSecureUrl(),
			};
		} catch (error) {
			logger.error('Failed to start server', LOG_CONTEXT, error);
			throw error;
		}
	}

	/**
	 * Notified with the new secure URL whenever the machine's LAN address moves
	 * (WiFi to hotspot, dock to undock, VPN up). The server keeps running - only
	 * the address we advertise changed - so this is how the UI stops showing a
	 * URL nothing on the new network can reach.
	 */
	setOnLocalAddressChanged(callback: ((url: string) => void) | null): void {
		this.onLocalAddressChanged = callback;
	}

	/**
	 * Re-detect the LAN address now instead of waiting for the next poll.
	 * Called on system resume: a laptop that woke on a different network should
	 * be right before the user looks at the panel.
	 */
	async recheckLocalAddress(): Promise<void> {
		await this.addressWatcher?.check();
	}

	/** Record direct transport snapshot freshness before system sleep. */
	onSystemSuspend(): void {
		this.litePairing.onSystemSuspend();
	}

	/** Refresh LAN address and direct Tailscale/LAN Lite transports immediately after system wake. */
	async onSystemResume(): Promise<void> {
		this.litePairing.onSystemResume();
		await this.recheckLocalAddress();
	}

	private startAddressWatcher(): void {
		if (this.addressWatcher) return;

		this.addressWatcher = createNetworkAddressWatcher({
			initialAddress: this.localIpAddress,
			onChange: ({ address }) => {
				this.litePairing.stop();
				this.localIpAddress = address;
				this.refreshHttpsCertificate();
				this.onLocalAddressChanged?.(this.getSecureUrl());
			},
			onLog: (level, message) => {
				if (level === 'warn') logger.warn(message, LOG_CONTEXT);
				else logger.info(message, LOG_CONTEXT);
			},
		});
		this.addressWatcher.start();
	}

	/**
	 * Also serve HTTPS on `port`, on the interface this server listens on. A no-op
	 * when it already does; another port moves it. Throws when it cannot bind.
	 */
	async startHttps(port: number): Promise<void> {
		if (!this.isRunning) throw new Error('The web server is not running.');
		if (this.https?.port === port) return;
		const certificate = loadWebCertificate(this.localIpAddress, app.getPath('userData'));
		// Open the new port before closing the old one, so a port in use changes nothing.
		const listener = await openForwardingListener(this.server, {
			address: this.lanAccess ? LAN_BIND_HOST : LOOPBACK_BIND_HOST,
			port,
			tls: certificate,
			label: 'HTTPS',
			logContext: LOG_CONTEXT,
			operation: 'web-https:error',
		});
		await this.stopHttps();
		this.https = { port, listener, certificate };
		logger.info(`Serving HTTPS on port ${port}`, LOG_CONTEXT);
	}

	/** Close the HTTPS listener and its connections. HTTP stays up. */
	async stopHttps(): Promise<void> {
		const https = this.https;
		this.https = null;
		await this.liveSites.stop({ secureOnly: true });
		await https?.listener.stop();
	}

	/** The running HTTPS listener, or null. */
	getHttps(): { port: number; fingerprint: string; certificatePath: string } | null {
		if (!this.https) return null;
		const { port, certificate } = this.https;
		return { port, fingerprint: certificate.fingerprint, certificatePath: certificate.path };
	}

	/** After the LAN address changed: the certificate must name the new one. */
	private refreshHttpsCertificate(): void {
		if (!this.https) return;
		try {
			const certificate = loadWebCertificate(this.localIpAddress, app.getPath('userData'));
			this.https.listener.setCredentials(certificate);
			this.https.certificate = certificate;
			void this.liveSites.setCredentials(certificate);
		} catch (error) {
			// The old certificate still serves; only its address is out of date.
			void captureException(error);
			logger.error('Failed to update the HTTPS certificate', LOG_CONTEXT, error);
		}
	}

	/** Stop serving. `force` destroys open connections instead of waiting for them to close. */
	async stop({ force = false }: { force?: boolean } = {}): Promise<void> {
		const wasRunning = this.isRunning;
		// Mark stopped first so an in-flight startTunnel observes shutdown immediately.
		this.isRunning = false;
		await this.stopHttps();
		await this.liveSites.stop();
		await this.litePairing.close();
		if (this.startedCloudflareTunnel || this.pendingTunnelStart) {
			const pending = this.pendingTunnelStart;
			this.pendingTunnelStart = null;
			this.startedCloudflareTunnel = false;
			if (pending) {
				await pending.catch(() => undefined);
			}
			await tunnelManager.stop().catch((err: unknown) => {
				logger.warn(
					`Failed to stop Cloudflare tunnel on server shutdown: ${err instanceof Error ? err.message : String(err)}`,
					LOG_CONTEXT
				);
			});
		}
		this.addressWatcher?.stop();
		this.addressWatcher = null;
		this.unsubscribeWebUsers?.();
		this.unsubscribeWebUsers = null;
		this.sessionsRevisionCleanup?.();
		this.sessionsRevisionCleanup = null;
		this.sessionsRevisionProvider = null;
		this.sessionsSnapshotProvider = null;
		clearSharedCompressedCache();
		clearStaticRouteCaches();
		if (!wasRunning) {
			return;
		}

		// Clear all session state (handles live sessions and autorun states)
		this.liveStateRevision++;
		this.liveSessionManager.clearAll();

		// Release connected clients first so getWebClientCount() reaches 0 and
		// connected-client presence listeners observe the >0 -> 0 transition before
		// tearing down the bridge hook.
		let clientReleasePromise: Promise<void[]> | null = null;
		try {
			clientReleasePromise = Promise.all(
				[...this.webClients.keys()].map((clientId) => this.releaseWebClient(clientId))
			);
		} catch (error) {
			void captureException(error);
			logger.error('Failed to initiate client release during stop', LOG_CONTEXT, error);
		}

		// Restore WebContents.prototype.send so the now-defunct BroadcastService
		// isn't called the next time main pushes a renderer event.
		try {
			const { uninstallWebContentsBridgeHook } = await import('./handlers/bridgeHandlers');
			uninstallWebContentsBridgeHook();
		} catch (err) {
			logger.warn(`Failed to uninstall bridge hook: ${(err as Error).message}`, LOG_CONTEXT);
		}

		try {
			if (force) await closeServerNow(this.server);
			if (clientReleasePromise) await clientReleasePromise;
			if (!force) await this.server.close();
			this.isRunning = false;
			logger.info('Server stopped', LOG_CONTEXT);
		} catch (error) {
			void captureException(error);
			logger.error('Failed to stop server', LOG_CONTEXT, error);
		} finally {
			// Clear again after Fastify drains connections and bump cache generations
			// so any request accepted between stop() entry and server.close() cannot
			// leave behind or repopulate cached buffers.
			clearSharedCompressedCache();
			clearStaticRouteCaches();
		}
	}

	getUrl(): string {
		return `http://${this.localIpAddress}:${this.port}`;
	}

	getPort(): number {
		return this.port;
	}

	isActive(): boolean {
		return this.isRunning;
	}

	getServer(): FastifyInstance {
		return this.server;
	}
}
