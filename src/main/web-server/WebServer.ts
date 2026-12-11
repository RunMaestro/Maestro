import type { GroupChatWorkflowAction } from '../../shared/group-chat-workflow-types';
import type { QueuedTurnEdit } from '../../shared/maestro-lib/client/types';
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
 * - Invalid/missing token redirects to website
 * - No access without knowing the token
 * - Bound to 127.0.0.1 unless created with `lanAccess` (Live Mode), so the
 *   always-on CLI channel is never reachable from the network
 * - Requests carrying a foreign `Origin` are refused (see originPolicy.ts), and
 *   no CORS headers are sent, so a web page cannot drive the server even when
 *   it knows the URL
 */

import type {
	NotificationInboxRequest,
	NotificationInboxResult,
} from '../../shared/notificationInbox';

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
import { HostPairingWindow } from '../lite/pairing/host-window';
import { listenLan, listenTailnet } from '../lite/tailnet-listener';
import { TAILNET_DEV_PORT, TAILNET_PORT } from '../lite/tailnet-origin';
import { registerPairingRoutes } from '../lite/pairing/routes';

import { registerLiteConnectionRoutes } from './routes/liteConnectionRoutes';
import { logger } from '../utils/logger';
import { resolvePianolaDecision } from '../pianola/pianola-decisions';
import type { GroupAppearance, GroupUpdateRequest } from '../../shared/groupAppearance';
import type { GroupSettingsUpdateRequest } from '../../shared/groupSettingsUpdate';
import { getLocalIpAddress } from '../utils/networkUtils';
import {
	createNetworkAddressWatcher,
	type NetworkAddressWatcher,
} from '../utils/network-address-watcher';
import { captureException } from '../utils/sentry';
import { WebSocketMessageHandler } from './handlers';
import { handleACappellaSignalDisconnect } from './handlers/messageHandlers/acappellaSignal';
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
import { registerAssetCompression } from './asset-compression';
import { webLoginPreHandler } from './auth/web-login-hook';
import { registerLiteRoutes, type RemoteHostStatus } from './routes/liteRoutes';
import { FileRoutes } from './routes/fileRoutes';
import { closeBrowserRelayClient } from '../browser/browser-relay';
import type {
	AutoRunRemoteControl,
	AutoRunRemoteResult,
	StartAutoRunCallback,
	ControlAutoRunCallback,
} from '../../shared/autoRunRemote';
import type { MentionRouting } from '../../shared/crossAgentContext';
import type { BatchRunConfig } from '../../shared/types';
import { getWebUserStore } from './auth/web-user-store';
import { WEB_LOGIN_WS_CLOSE_CODE } from '../../shared/webLogin';
import { LiveSessionManager, CallbackRegistry } from './managers';
import { isAllowedRequestOrigin } from './originPolicy';

// Import shared types from canonical location
import type {
	Theme,
	LiveSessionInfo,
	RateLimitConfig,
	AITabData,
	CustomAICommand,
	AutoRunState,
	AutoRunDocument,
	CliActivity,
	NotificationEvent,
	SessionBroadcastData,
	WebClient,
	WebClientMessage,
	WebSettings,
	GetSessionsCallback,
	GetSessionDetailCallback,
	WriteToSessionCallback,
	ExecuteCommandCallback,
	InterruptSessionCallback,
	SwitchModeCallback,
	SelectSessionCallback,
	SelectTabCallback,
	NewTabCallback,
	CloseTabCallback,
	ReopenTabCallback,
	RenameTabCallback,
	StarTabCallback,
	SnoozeCommandCallback,
	ClosedTabCommandCallback,
	RecallCommandCallback,
	MessagePinCommandCallback,
	AccountCommandCallback,
	AutoRunSteeringCommandCallback,
	DiffReviewCommandCallback,
	WindowCommandCallback,
	ThroughputGaugeCommandCallback,
	ReorderTabCallback,
	ToggleBookmarkCallback,
	OpenFileTabCallback,
	OpenFileTabOptions,
	OpenDocumentGraphCallback,
	OpenModalCallback,
	RefreshFileTreeCallback,
	OpenBrowserTabCallback,
	CloseBrowserTabCallback,
	PickBrowserElementCallback,
	BrowserViewportCallback,
	DesignPickCommandCallback,
	OpenTerminalTabCallback,
	WriteTerminalTabCallback,
	WriteTerminalTabPayload,
	ListTerminalTabsCallback,
	ReadTerminalTabCallback,
	ReadTerminalTabPayload,
	NewAITabWithPromptCallback,
	ConsultAgentCallback,
	ConsultAgentParams,
	ConsultAgentResult,
	NoteAgentDelegationCallback,
	EnqueueCommandCallback,
	ListQueueCallback,
	RemoveQueueItemCallback,
	SteerQueueItemCallback,
	SetQueueItemPausedCallback,
	MergeQueueItemCallback,
	EditQueueItemCallback,
	MoveQueueItemCallback,
	SendQueueItemNowCallback,
	RefreshAutoRunDocsCallback,
	ConfigureAutoRunCallback,
	LaunchGoalRunCallback,
	SetSessionAutoRunFolderCallback,
	GetThemeCallback,
	GetBionifyReadingModeCallback,
	GetCustomCommandsCallback,
	GetHistoryCallback,
	GetAutoRunDocsCallback,
	GetAutoRunDocContentCallback,
	SaveAutoRunDocCallback,
	StopAutoRunCallback,
	ResetAutoRunDocTasksCallback,
	ResumeAutoRunErrorCallback,
	SkipAutoRunDocumentCallback,
	AbortAutoRunErrorCallback,
	ListPlaybooksCallback,
	CreatePlaybookCallback,
	UpdatePlaybookCallback,
	DeletePlaybookCallback,
	GetSettingsCallback,
	SetSettingCallback,
	GetGroupsCallback,
	CreateGroupCallback,
	RenameGroupCallback,
	UpdateGroupCallback,
	UpdateGroupSettingsCallback,
	DeleteGroupCallback,
	MoveSessionToGroupCallback,
	CreateSessionCallback,
	CreateWorktreeSessionCallback,
	CreateSessionConfig,
	DeleteSessionCallback,
	RenameSessionCallback,
	UpdateSessionCwdCallback,
	UpdateSessionSshCallback,
	UpdateSessionConfigCallback,
	GetGitStatusCallback,
	GetGitDiffCallback,
	GetGitBranchesForSessionCallback,
	ListWorktreesForSessionCallback,
	GroupData,
	GetGroupChatsCallback,
	StartGroupChatCallback,
	StartGroupChatOptions,
	GetGroupChatStateCallback,
	StopGroupChatCallback,
	ArchiveGroupChatCallback,
	SetGroupChatUnreadCallback,
	AddGroupChatParticipantCallback,
	SendGroupChatMessageCallback,
	SteerGroupChatCallback,
	SteerGroupChatRequest,
	EditGroupChatQueuedItemCallback,
	GroupChatWorkflowCallback,
	GroupChatMessage,
	GroupChatState,
	TabContextOpCallback,
	CreateGistCallback,
	GetCueStatusCallback,
	GetCueSubscriptionsCallback,
	ToggleCueSubscriptionCallback,
	SetCueSubscriptionGateCallback,
	SetCueSubscriptionInjectionScreenCallback,
	TriggerCueSubscriptionCallback,
	GetCueActivityCallback,
	CueParityActionCallback,
	CueActivityEntry,
	CueSubscriptionInfo,
	GetAchievementsCallback,
	GenerateDirectorNotesSynopsisCallback,
	NotifyToastCallback,
	CadenzaViewCallback,
	MovementViewCallback,
	GetMovementStateCallback,
	GetMovementDesignerInspectionCallback,
	InteractMovementDesignerCallback,
	NotifyCenterFlashCallback,
	GetDebugPackageDepsCallback,
	GetMarketplaceManifestCallback,
	GetMarketplaceDocumentCallback,
	GetMarketplaceReadmeCallback,
	ImportMarketplacePlaybookCallback,
	ListDesktopSessionsCallback,
	GetSessionHistoryCallback,
} from './types';
import type { SnoozeCommandRequest } from '../../shared/snoozeCommands';
import type { ClosedTabCommandRequest } from '../../shared/closedTabCommands';
import type { RecallCommandRequest } from '../../shared/recallCommands';
import type { MessagePinCommandRequest } from '../../shared/messagePinCommands';
import type { TabContextOpRequest } from '../../shared/tabContextOps';
import type { AccountCommandRequest } from '../../shared/agentAccountCommands';
import type { SteeringCommandRequest } from '../../shared/autoRunSteeringCommands';
import type { DiffReviewCommandRequest } from '../../shared/diffReviewCommands';
import type { WindowCommandRequest } from '../../shared/windowCommands';
import type { ConsultChain } from '../../shared/consultBudget';
import type { ThroughputGaugeCommandRequest } from '../../shared/throughputGaugeCommands';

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
	private litePairing = new HostPairingWindow();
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
		};
	}
	/** Open the host owner's pairing controls using the running server's identity and scoped private listeners. */
	async openLitePairing(parent: BrowserWindow): Promise<void> {
		if (!this.isRunning || !this.getRemoteHostStatus)
			throw new Error('Existing Maestro server must be running');
		const status = await this.getRemoteHostStatus();
		await this.litePairing.open(parent, status.instanceId, this.buildLitePairingOptions(status));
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

	// Local IP address for generating URLs (detected at startup, then kept
	// current by the address watcher below - see onLocalAddressChanged).
	// Loopback servers advertise 127.0.0.1 and never watch the network.
	private localIpAddress: string = LOOPBACK_BIND_HOST;

	// Watches for the machine moving between networks. A LAN server binds
	// 0.0.0.0 and keeps serving, but every displayed URL and QR code is built
	// from localIpAddress, so a roam would otherwise advertise a dead address.
	private addressWatcher: NetworkAddressWatcher | null = null;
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
		this.liveSessionManager.setSessionLive(sessionId, agentSessionId);
	}

	/**
	 * Mark a session as offline (no longer visible in web interface)
	 */
	setSessionOffline(sessionId: string): void {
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

	// ============ Callback Setters (Delegated to CallbackRegistry) ============

	setGetSessionsCallback(callback: GetSessionsCallback): void {
		this.callbackRegistry.setGetSessionsCallback(callback);
	}

	setGetSessionDetailCallback(callback: GetSessionDetailCallback): void {
		this.callbackRegistry.setGetSessionDetailCallback(callback);
	}

	setGetThemeCallback(callback: GetThemeCallback): void {
		this.callbackRegistry.setGetThemeCallback(callback);
	}

	setGetBionifyReadingModeCallback(callback: GetBionifyReadingModeCallback): void {
		this.callbackRegistry.setGetBionifyReadingModeCallback(callback);
	}

	setGetCustomCommandsCallback(callback: GetCustomCommandsCallback): void {
		this.callbackRegistry.setGetCustomCommandsCallback(callback);
	}

	setWriteToSessionCallback(callback: WriteToSessionCallback): void {
		this.callbackRegistry.setWriteToSessionCallback(callback);
	}

	private writeToTerminalCallback: ((sessionId: string, data: string) => boolean) | null = null;
	private resizeTerminalCallback:
		| ((sessionId: string, cols: number, rows: number) => boolean)
		| null = null;
	private spawnTerminalForWebCallback:
		| ((
				sessionId: string,
				config: { cwd: string; cols?: number; rows?: number }
		  ) => Promise<{ success: boolean; pid: number }>)
		| null = null;
	private killTerminalForWebCallback: ((sessionId: string) => boolean) | null = null;

	setWriteToTerminalCallback(callback: (sessionId: string, data: string) => boolean): void {
		this.writeToTerminalCallback = callback;
	}

	setResizeTerminalCallback(
		callback: (sessionId: string, cols: number, rows: number) => boolean
	): void {
		this.resizeTerminalCallback = callback;
	}

	setSpawnTerminalForWebCallback(
		callback: (
			sessionId: string,
			config: { cwd: string; cols?: number; rows?: number }
		) => Promise<{ success: boolean; pid: number }>
	): void {
		this.spawnTerminalForWebCallback = callback;
	}

	setKillTerminalForWebCallback(callback: (sessionId: string) => boolean): void {
		this.killTerminalForWebCallback = callback;
	}

	setExecuteCommandCallback(callback: ExecuteCommandCallback): void {
		this.callbackRegistry.setExecuteCommandCallback(callback);
	}

	/** Explicit renderer action, sharing native admission with manager answers. */
	resolvePianolaHumanDecision(payload: unknown, actorId: string, principal?: 'owner') {
		return resolvePianolaDecision(this.callbackRegistry, payload, {
			kind: 'human',
			actorId,
			principal,
		});
	}

	setInterruptSessionCallback(callback: InterruptSessionCallback): void {
		this.callbackRegistry.setInterruptSessionCallback(callback);
	}

	setSwitchModeCallback(callback: SwitchModeCallback): void {
		this.callbackRegistry.setSwitchModeCallback(callback);
	}

	setSelectSessionCallback(callback: SelectSessionCallback): void {
		this.callbackRegistry.setSelectSessionCallback(callback);
	}

	setSelectTabCallback(callback: SelectTabCallback): void {
		this.callbackRegistry.setSelectTabCallback(callback);
	}

	setNewTabCallback(callback: NewTabCallback): void {
		this.callbackRegistry.setNewTabCallback(callback);
	}

	setCloseTabCallback(callback: CloseTabCallback): void {
		this.callbackRegistry.setCloseTabCallback(callback);
	}

	/** Register the owner-side conversation restore callback. */
	setReopenTabCallback(callback: ReopenTabCallback): void {
		this.callbackRegistry.setReopenTabCallback(callback);
	}

	setRenameTabCallback(callback: RenameTabCallback): void {
		this.callbackRegistry.setRenameTabCallback(callback);
	}

	setStarTabCallback(callback: StarTabCallback): void {
		this.callbackRegistry.setStarTabCallback(callback);
	}

	setAccountCommandCallback(callback: AccountCommandCallback): void {
		this.callbackRegistry.setAccountCommandCallback(callback);
	}

	setSnoozeCommandCallback(callback: SnoozeCommandCallback): void {
		this.callbackRegistry.setSnoozeCommandCallback(callback);
	}

	setClosedTabCommandCallback(callback: ClosedTabCommandCallback): void {
		this.callbackRegistry.setClosedTabCommandCallback(callback);
	}

	setRecallCommandCallback(callback: RecallCommandCallback): void {
		this.callbackRegistry.setRecallCommandCallback(callback);
	}

	setMessagePinCommandCallback(callback: MessagePinCommandCallback): void {
		this.callbackRegistry.setMessagePinCommandCallback(callback);
	}

	setAutoRunSteeringCommandCallback(callback: AutoRunSteeringCommandCallback): void {
		this.callbackRegistry.setAutoRunSteeringCommandCallback(callback);
	}

	setDiffReviewCommandCallback(callback: DiffReviewCommandCallback): void {
		this.callbackRegistry.setDiffReviewCommandCallback(callback);
	}

	setWindowCommandCallback(callback: WindowCommandCallback): void {
		this.callbackRegistry.setWindowCommandCallback(callback);
	}

	setThroughputGaugeCommandCallback(callback: ThroughputGaugeCommandCallback): void {
		this.callbackRegistry.setThroughputGaugeCommandCallback(callback);
	}

	setReorderTabCallback(callback: ReorderTabCallback): void {
		this.callbackRegistry.setReorderTabCallback(callback);
	}

	setToggleBookmarkCallback(callback: ToggleBookmarkCallback): void {
		this.callbackRegistry.setToggleBookmarkCallback(callback);
	}

	setOpenFileTabCallback(callback: OpenFileTabCallback): void {
		this.callbackRegistry.setOpenFileTabCallback(callback);
	}

	setOpenDocumentGraphCallback(callback: OpenDocumentGraphCallback): void {
		this.callbackRegistry.setOpenDocumentGraphCallback(callback);
	}

	/** Register the request-response bridge to the desktop history store. */
	setNotificationInboxCallback(
		callback: (request: NotificationInboxRequest) => Promise<NotificationInboxResult>
	): void {
		this.callbackRegistry.setNotificationInboxCallback(callback);
	}

	setOpenModalCallback(callback: OpenModalCallback): void {
		this.callbackRegistry.setOpenModalCallback(callback);
	}

	setRefreshFileTreeCallback(callback: RefreshFileTreeCallback): void {
		this.callbackRegistry.setRefreshFileTreeCallback(callback);
	}

	setOpenBrowserTabCallback(callback: OpenBrowserTabCallback): void {
		this.callbackRegistry.setOpenBrowserTabCallback(callback);
	}

	setCloseBrowserTabCallback(callback: CloseBrowserTabCallback): void {
		this.callbackRegistry.setCloseBrowserTabCallback(callback);
	}

	setPickBrowserElementCallback(callback: PickBrowserElementCallback): void {
		this.callbackRegistry.setPickBrowserElementCallback(callback);
	}

	setBrowserViewportCallback(callback: BrowserViewportCallback): void {
		this.callbackRegistry.setBrowserViewportCallback(callback);
	}

	setDesignPickCommandCallback(callback: DesignPickCommandCallback): void {
		this.callbackRegistry.setDesignPickCommandCallback(callback);
	}

	setOpenTerminalTabCallback(callback: OpenTerminalTabCallback): void {
		this.callbackRegistry.setOpenTerminalTabCallback(callback);
	}

	setWriteTerminalTabCallback(callback: WriteTerminalTabCallback): void {
		this.callbackRegistry.setWriteTerminalTabCallback(callback);
	}

	setListTerminalTabsCallback(callback: ListTerminalTabsCallback): void {
		this.callbackRegistry.setListTerminalTabsCallback(callback);
	}

	setReadTerminalTabCallback(callback: ReadTerminalTabCallback): void {
		this.callbackRegistry.setReadTerminalTabCallback(callback);
	}

	setNewAITabWithPromptCallback(callback: NewAITabWithPromptCallback): void {
		this.callbackRegistry.setNewAITabWithPromptCallback(callback);
	}

	setConsultAgentCallback(callback: ConsultAgentCallback): void {
		this.callbackRegistry.setConsultAgentCallback(callback);
	}

	setNoteAgentDelegationCallback(callback: NoteAgentDelegationCallback): void {
		this.callbackRegistry.setNoteAgentDelegationCallback(callback);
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

	setEnqueueCommandCallback(callback: EnqueueCommandCallback): void {
		this.callbackRegistry.setEnqueueCommandCallback(callback);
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
	 * {@link enqueueCommandFromMain}: no user gesture is behind it.
	 */
	newAITabWithPromptFromMain(
		sessionId: string,
		prompt: string
	): ReturnType<CallbackRegistry['newAITabWithPrompt']> {
		return this.callbackRegistry.newAITabWithPrompt(sessionId, prompt, true);
	}

	setListQueueCallback(callback: ListQueueCallback): void {
		this.callbackRegistry.setListQueueCallback(callback);
	}

	setRemoveQueueItemCallback(callback: RemoveQueueItemCallback): void {
		this.callbackRegistry.setRemoveQueueItemCallback(callback);
	}

	setSteerQueueItemCallback(callback: SteerQueueItemCallback): void {
		this.callbackRegistry.setSteerQueueItemCallback(callback);
	}

	setSetQueueItemPausedCallback(callback: SetQueueItemPausedCallback): void {
		this.callbackRegistry.setSetQueueItemPausedCallback(callback);
	}

	setMergeQueueItemCallback(callback: MergeQueueItemCallback): void {
		this.callbackRegistry.setMergeQueueItemCallback(callback);
	}

	setEditQueueItemCallback(callback: EditQueueItemCallback): void {
		this.callbackRegistry.setEditQueueItemCallback(callback);
	}

	setMoveQueueItemCallback(callback: MoveQueueItemCallback): void {
		this.callbackRegistry.setMoveQueueItemCallback(callback);
	}

	setSendQueueItemNowCallback(callback: SendQueueItemNowCallback): void {
		this.callbackRegistry.setSendQueueItemNowCallback(callback);
	}

	setRefreshAutoRunDocsCallback(callback: RefreshAutoRunDocsCallback): void {
		this.callbackRegistry.setRefreshAutoRunDocsCallback(callback);
	}

	setConfigureAutoRunCallback(callback: ConfigureAutoRunCallback): void {
		this.callbackRegistry.setConfigureAutoRunCallback(callback);
	}

	setLaunchGoalRunCallback(callback: LaunchGoalRunCallback): void {
		this.callbackRegistry.setLaunchGoalRunCallback(callback);
	}

	setSessionAutoRunFolderCallback(callback: SetSessionAutoRunFolderCallback): void {
		this.callbackRegistry.setSessionAutoRunFolderCallback(callback);
	}

	setGetHistoryCallback(callback: GetHistoryCallback): void {
		this.callbackRegistry.setGetHistoryCallback(callback);
	}

	setGetAutoRunDocsCallback(callback: GetAutoRunDocsCallback): void {
		this.callbackRegistry.setGetAutoRunDocsCallback(callback);
	}

	setGetAutoRunDocContentCallback(callback: GetAutoRunDocContentCallback): void {
		this.callbackRegistry.setGetAutoRunDocContentCallback(callback);
	}

	setSaveAutoRunDocCallback(callback: SaveAutoRunDocCallback): void {
		this.callbackRegistry.setSaveAutoRunDocCallback(callback);
	}

	setStopAutoRunCallback(callback: StopAutoRunCallback): void {
		this.callbackRegistry.setStopAutoRunCallback(callback);
	}

	setStartAutoRunCallback(callback: StartAutoRunCallback): void {
		this.callbackRegistry.setStartAutoRunCallback(callback);
	}

	setControlAutoRunCallback(callback: ControlAutoRunCallback): void {
		this.callbackRegistry.setControlAutoRunCallback(callback);
	}

	requestStartAutoRun(
		sessionId: string,
		config: BatchRunConfig,
		folderPath: string
	): Promise<AutoRunRemoteResult> {
		return this.callbackRegistry.startAutoRun(sessionId, config, folderPath);
	}

	requestControlAutoRun(
		sessionId: string,
		control: AutoRunRemoteControl
	): Promise<AutoRunRemoteResult> {
		return this.callbackRegistry.controlAutoRun(sessionId, control);
	}

	setResetAutoRunDocTasksCallback(callback: ResetAutoRunDocTasksCallback): void {
		this.callbackRegistry.setResetAutoRunDocTasksCallback(callback);
	}

	setResumeAutoRunErrorCallback(callback: ResumeAutoRunErrorCallback): void {
		this.callbackRegistry.setResumeAutoRunErrorCallback(callback);
	}

	setSkipAutoRunDocumentCallback(callback: SkipAutoRunDocumentCallback): void {
		this.callbackRegistry.setSkipAutoRunDocumentCallback(callback);
	}

	setAbortAutoRunErrorCallback(callback: AbortAutoRunErrorCallback): void {
		this.callbackRegistry.setAbortAutoRunErrorCallback(callback);
	}

	setListPlaybooksCallback(callback: ListPlaybooksCallback): void {
		this.callbackRegistry.setListPlaybooksCallback(callback);
	}

	setCreatePlaybookCallback(callback: CreatePlaybookCallback): void {
		this.callbackRegistry.setCreatePlaybookCallback(callback);
	}

	setUpdatePlaybookCallback(callback: UpdatePlaybookCallback): void {
		this.callbackRegistry.setUpdatePlaybookCallback(callback);
	}

	setDeletePlaybookCallback(callback: DeletePlaybookCallback): void {
		this.callbackRegistry.setDeletePlaybookCallback(callback);
	}

	setGetSettingsCallback(callback: GetSettingsCallback): void {
		this.callbackRegistry.setGetSettingsCallback(callback);
	}

	setSetSettingCallback(callback: SetSettingCallback): void {
		this.callbackRegistry.setSetSettingCallback(callback);
	}

	setGetGroupsCallback(callback: GetGroupsCallback): void {
		this.callbackRegistry.setGetGroupsCallback(callback);
	}

	setCreateGroupCallback(callback: CreateGroupCallback): void {
		this.callbackRegistry.setCreateGroupCallback(callback);
	}

	setRenameGroupCallback(callback: RenameGroupCallback): void {
		this.callbackRegistry.setRenameGroupCallback(callback);
	}

	setUpdateGroupSettingsCallback(callback: UpdateGroupSettingsCallback): void {
		this.callbackRegistry.setUpdateGroupSettingsCallback(callback);
	}

	setUpdateGroupCallback(callback: UpdateGroupCallback): void {
		this.callbackRegistry.setUpdateGroupCallback(callback);
	}

	setDeleteGroupCallback(callback: DeleteGroupCallback): void {
		this.callbackRegistry.setDeleteGroupCallback(callback);
	}

	setMoveSessionToGroupCallback(callback: MoveSessionToGroupCallback): void {
		this.callbackRegistry.setMoveSessionToGroupCallback(callback);
	}

	setCreateSessionCallback(callback: CreateSessionCallback): void {
		this.callbackRegistry.setCreateSessionCallback(callback);
	}

	setCreateWorktreeSessionCallback(callback: CreateWorktreeSessionCallback): void {
		this.callbackRegistry.setCreateWorktreeSessionCallback(callback);
	}

	setDeleteSessionCallback(callback: DeleteSessionCallback): void {
		this.callbackRegistry.setDeleteSessionCallback(callback);
	}

	setRenameSessionCallback(callback: RenameSessionCallback): void {
		this.callbackRegistry.setRenameSessionCallback(callback);
	}

	setUpdateSessionCwdCallback(callback: UpdateSessionCwdCallback): void {
		this.callbackRegistry.setUpdateSessionCwdCallback(callback);
	}

	setUpdateSessionSshCallback(callback: UpdateSessionSshCallback): void {
		this.callbackRegistry.setUpdateSessionSshCallback(callback);
	}

	setUpdateSessionConfigCallback(callback: UpdateSessionConfigCallback): void {
		this.callbackRegistry.setUpdateSessionConfigCallback(callback);
	}

	setGetGitStatusCallback(callback: GetGitStatusCallback): void {
		this.callbackRegistry.setGetGitStatusCallback(callback);
	}

	setGetGitDiffCallback(callback: GetGitDiffCallback): void {
		this.callbackRegistry.setGetGitDiffCallback(callback);
	}

	setGetGitBranchesForSessionCallback(callback: GetGitBranchesForSessionCallback): void {
		this.callbackRegistry.setGetGitBranchesForSessionCallback(callback);
	}

	setListWorktreesForSessionCallback(callback: ListWorktreesForSessionCallback): void {
		this.callbackRegistry.setListWorktreesForSessionCallback(callback);
	}

	setGetGroupChatsCallback(callback: GetGroupChatsCallback): void {
		this.callbackRegistry.setGetGroupChatsCallback(callback);
	}

	setStartGroupChatCallback(callback: StartGroupChatCallback): void {
		this.callbackRegistry.setStartGroupChatCallback(callback);
	}

	setGetGroupChatStateCallback(callback: GetGroupChatStateCallback): void {
		this.callbackRegistry.setGetGroupChatStateCallback(callback);
	}

	setStopGroupChatCallback(callback: StopGroupChatCallback): void {
		this.callbackRegistry.setStopGroupChatCallback(callback);
	}

	setArchiveGroupChatCallback(callback: ArchiveGroupChatCallback): void {
		this.callbackRegistry.setArchiveGroupChatCallback(callback);
	}

	setSetGroupChatUnreadCallback(callback: SetGroupChatUnreadCallback): void {
		this.callbackRegistry.setSetGroupChatUnreadCallback(callback);
	}

	setAddGroupChatParticipantCallback(callback: AddGroupChatParticipantCallback): void {
		this.callbackRegistry.setAddGroupChatParticipantCallback(callback);
	}

	setSendGroupChatMessageCallback(callback: SendGroupChatMessageCallback): void {
		this.callbackRegistry.setSendGroupChatMessageCallback(callback);
	}

	setSteerGroupChatCallback(callback: SteerGroupChatCallback): void {
		this.callbackRegistry.setSteerGroupChatCallback(callback);
	}

	setEditGroupChatQueuedItemCallback(callback: EditGroupChatQueuedItemCallback): void {
		this.callbackRegistry.setEditGroupChatQueuedItemCallback(callback);
	}

	setGroupChatWorkflowCallback(callback: GroupChatWorkflowCallback): void {
		this.callbackRegistry.setGroupChatWorkflowCallback(callback);
	}

	setTabContextOpCallback(callback: TabContextOpCallback): void {
		this.callbackRegistry.setTabContextOpCallback(callback);
	}

	setCreateGistCallback(callback: CreateGistCallback): void {
		this.callbackRegistry.setCreateGistCallback(callback);
	}

	setGetCueStatusCallback(callback: GetCueStatusCallback): void {
		this.callbackRegistry.setGetCueStatusCallback(callback);
	}

	setGetCueSubscriptionsCallback(callback: GetCueSubscriptionsCallback): void {
		this.callbackRegistry.setGetCueSubscriptionsCallback(callback);
	}

	setToggleCueSubscriptionCallback(callback: ToggleCueSubscriptionCallback): void {
		this.callbackRegistry.setToggleCueSubscriptionCallback(callback);
	}

	setSetCueSubscriptionGateCallback(callback: SetCueSubscriptionGateCallback): void {
		this.callbackRegistry.setSetCueSubscriptionGateCallback(callback);
	}

	setSetCueSubscriptionInjectionScreenCallback(
		callback: SetCueSubscriptionInjectionScreenCallback
	): void {
		this.callbackRegistry.setSetCueSubscriptionInjectionScreenCallback(callback);
	}

	setTriggerCueSubscriptionCallback(callback: TriggerCueSubscriptionCallback): void {
		this.callbackRegistry.setTriggerCueSubscriptionCallback(callback);
	}

	setCueParityActionCallback(callback: CueParityActionCallback): void {
		this.callbackRegistry.setCueParityActionCallback(callback);
	}

	setGetCueActivityCallback(callback: GetCueActivityCallback): void {
		this.callbackRegistry.setGetCueActivityCallback(callback);
	}

	setGetAchievementsCallback(callback: GetAchievementsCallback): void {
		this.callbackRegistry.setGetAchievementsCallback(callback);
	}

	setGenerateDirectorNotesSynopsisCallback(callback: GenerateDirectorNotesSynopsisCallback): void {
		this.callbackRegistry.setGenerateDirectorNotesSynopsisCallback(callback);
	}

	setNotifyToastCallback(callback: NotifyToastCallback): void {
		this.callbackRegistry.setNotifyToastCallback(callback);
	}

	setCadenzaViewCallback(callback: CadenzaViewCallback): void {
		this.callbackRegistry.setCadenzaViewCallback(callback);
	}

	setMovementViewCallback(callback: MovementViewCallback): void {
		this.callbackRegistry.setMovementViewCallback(callback);
	}

	setGetMovementStateCallback(callback: GetMovementStateCallback): void {
		this.callbackRegistry.setGetMovementStateCallback(callback);
	}

	setGetMovementDesignerInspectionCallback(callback: GetMovementDesignerInspectionCallback): void {
		this.callbackRegistry.setGetMovementDesignerInspectionCallback(callback);
	}

	setInteractMovementDesignerCallback(callback: InteractMovementDesignerCallback): void {
		this.callbackRegistry.setInteractMovementDesignerCallback(callback);
	}

	setNotifyCenterFlashCallback(callback: NotifyCenterFlashCallback): void {
		this.callbackRegistry.setNotifyCenterFlashCallback(callback);
	}

	setGetDebugPackageDepsCallback(callback: GetDebugPackageDepsCallback): void {
		this.callbackRegistry.setGetDebugPackageDepsCallback(callback);
	}

	setGetMarketplaceManifestCallback(callback: GetMarketplaceManifestCallback): void {
		this.callbackRegistry.setGetMarketplaceManifestCallback(callback);
	}

	setGetMarketplaceDocumentCallback(callback: GetMarketplaceDocumentCallback): void {
		this.callbackRegistry.setGetMarketplaceDocumentCallback(callback);
	}

	setGetMarketplaceReadmeCallback(callback: GetMarketplaceReadmeCallback): void {
		this.callbackRegistry.setGetMarketplaceReadmeCallback(callback);
	}

	setImportMarketplacePlaybookCallback(callback: ImportMarketplacePlaybookCallback): void {
		this.callbackRegistry.setImportMarketplacePlaybookCallback(callback);
	}

	setListDesktopSessionsCallback(callback: ListDesktopSessionsCallback): void {
		this.callbackRegistry.setListDesktopSessionsCallback(callback);
	}

	setGetSessionHistoryCallback(callback: GetSessionHistoryCallback): void {
		this.callbackRegistry.setGetSessionHistoryCallback(callback);
	}

	broadcastGroupsChanged(groups: GroupData[]): void {
		this.broadcastService.broadcastGroupsChanged(groups);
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

		// Enable WebSocket support with per-message deflate for large bridge JSON payloads.
		// Disable context takeover to prevent cross-message context leakage and bound per-socket zlib memory.
		await this.server.register(websocket, {
			options: {
				perMessageDeflate: {
					threshold: 1024,
					serverNoContextTakeover: true,
					clientNoContextTakeover: true,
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
			allowList: (request: FastifyRequest) => {
				if (!this.rateLimitConfig.enabled) return true;
				if (request.url === '/health') return true;
				return false;
			},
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
		// Setup static routes (web-desktop SPA, PWA files, health check). The
		// desktop bundle is served at the token root and at /<token>/desktop -
		// see StaticRoutes.registerRoutes.
		this.staticRoutes.registerRoutes(this.server);

		// Web Login: the served form plus the three JSON endpoints behind it.
		// Registered before the API routes only for readability - they share no
		// paths.
		this.authRoutes.registerRoutes(this.server);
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
			getSessions: () => this.callbackRegistry.getSessions(),
			getSessionDetail: (sessionId, tabId) =>
				this.callbackRegistry.getSessionDetail(sessionId, tabId),
			getTheme: () => this.callbackRegistry.getTheme(),
			writeToSession: (sessionId, data) => this.callbackRegistry.writeToSession(sessionId, data),
			interruptSession: (sessionId, tabId) =>
				this.callbackRegistry.interruptSession(sessionId, tabId),
			getHistory: (projectPath, sessionId) =>
				this.callbackRegistry.getHistory(projectPath, sessionId),
			getLiveSessionInfo: (sessionId) => this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId) => this.liveSessionManager.isSessionLive(sessionId),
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
			getSessions: () => this.callbackRegistry.getSessions(),
			getTheme: () => this.callbackRegistry.getTheme(),
			getBionifyReadingMode: () => this.callbackRegistry.getBionifyReadingMode(),
			getCustomCommands: () => this.callbackRegistry.getCustomCommands(),
			getAutoRunStates: () => this.liveSessionManager.getAutoRunStates(),
			getLiveSessionInfo: (sessionId) => this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId) => this.liveSessionManager.isSessionLive(sessionId),
			onClientConnect: (client) => {
				this.webClients.set(client.id, client);
				logger.info(`Client connected: ${client.id} (total: ${this.webClients.size})`, LOG_CONTEXT);
			},
			onClientDisconnect: (clientId) => {
				// Tears down any A Cappella peer connection and closes the voice
				// session if this socket's device was holding the microphone. A
				// dropped socket must not leave a hot mic behind.
				handleACappellaSignalDisconnect(clientId);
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
		if (!this.webClients.delete(clientId)) return;
		closeBrowserRelayClient(clientId);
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
			getSessionDetail: (sessionId: string) => this.callbackRegistry.getSessionDetail(sessionId),
			getAutoRunState: (sessionId: string) => this.liveSessionManager.getAutoRunState(sessionId),
			/**
			 * Forward command execution to the callback registry, retaining optional receipt and
			 * dispatch metadata. Omit unused trailing arguments to preserve legacy callback invocation
			 * behavior.
			 */
			executeCommand: async (
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				force?: boolean,
				images?: string[],
				background?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				requireDeliveryReceipt?: boolean,
				pianolaDispatchId?: string
			) =>
				this.callbackRegistry.executeCommand(
					sessionId,
					command,
					inputMode,
					tabId,
					force,
					images,
					background,
					consultChain,
					mentionRouting,
					...((pianolaDispatchId
						? [requireDeliveryReceipt, pianolaDispatchId]
						: requireDeliveryReceipt
							? [true]
							: []) as [boolean?, string?])
				),
			switchMode: async (sessionId: string, mode: 'ai' | 'terminal', background?: boolean) =>
				this.callbackRegistry.switchMode(sessionId, mode, background),
			selectSession: async (sessionId: string, tabId?: string, focus?: boolean) =>
				this.callbackRegistry.selectSession(sessionId, tabId, focus),
			selectTab: async (sessionId: string, tabId: string) =>
				this.callbackRegistry.selectTab(sessionId, tabId),
			newTab: async (sessionId: string, background?: boolean, tabId?: string) =>
				this.callbackRegistry.newTab(sessionId, background, tabId),
			closeTab: async (sessionId: string, tabId: string) =>
				this.callbackRegistry.closeTab(sessionId, tabId),
			renameTab: async (sessionId: string, tabId: string, newName: string) =>
				this.callbackRegistry.renameTab(sessionId, tabId, newName),
			starTab: async (sessionId: string, tabId: string, starred: boolean) =>
				this.callbackRegistry.starTab(sessionId, tabId, starred),
			snoozeCommand: async (request: SnoozeCommandRequest) =>
				this.callbackRegistry.snoozeCommand(request),
			closedTabCommand: async (request: ClosedTabCommandRequest) =>
				this.callbackRegistry.closedTabCommand(request),
			recallCommand: async (request: RecallCommandRequest) =>
				this.callbackRegistry.recallCommand(request),
			messagePinCommand: async (request: MessagePinCommandRequest) =>
				this.callbackRegistry.messagePinCommand(request),
			accountCommand: async (request: AccountCommandRequest) =>
				this.callbackRegistry.accountCommand(request),
			autoRunSteeringCommand: async (request: SteeringCommandRequest) =>
				this.callbackRegistry.autoRunSteeringCommand(request),
			diffReviewCommand: async (request: DiffReviewCommandRequest) =>
				this.callbackRegistry.diffReviewCommand(request),
			windowCommand: async (request: WindowCommandRequest) =>
				this.callbackRegistry.windowCommand(request),
			throughputGaugeCommand: async (request: ThroughputGaugeCommandRequest) =>
				this.callbackRegistry.throughputGaugeCommand(request),
			reorderTab: async (sessionId: string, fromIndex: number, toIndex: number) =>
				this.callbackRegistry.reorderTab(sessionId, fromIndex, toIndex),
			toggleBookmark: async (sessionId: string) => this.callbackRegistry.toggleBookmark(sessionId),
			openFileTab: async (sessionId: string, filePath: string, options: OpenFileTabOptions) =>
				this.callbackRegistry.openFileTab(sessionId, filePath, options),
			openDocumentGraph: async (params) => this.callbackRegistry.openDocumentGraph(params),
			openModal: async (params) => this.callbackRegistry.openModal(params),
			notificationInbox: (request) => this.callbackRegistry.notificationInbox(request),
			refreshFileTree: async (sessionId: string) =>
				this.callbackRegistry.refreshFileTree(sessionId),
			openBrowserTab: async (sessionId: string, url: string, options?: { background?: boolean }) =>
				this.callbackRegistry.openBrowserTab(sessionId, url, options),
			closeBrowserTab: async (tabId: string) => this.callbackRegistry.closeBrowserTab(tabId),
			pickBrowserElement: async (request) => this.callbackRegistry.pickBrowserElement(request),
			browserViewport: async (request) => this.callbackRegistry.browserViewport(request),
			designPickCommand: async (request) => this.callbackRegistry.designPickCommand(request),
			openTerminalTab: async (
				sessionId: string,
				config: { cwd?: string; shell?: string; name?: string | null; command?: string },
				options?: { background?: boolean }
			) => this.callbackRegistry.openTerminalTab(sessionId, config, options),
			writeTerminalTab: async (sessionId: string, payload: WriteTerminalTabPayload) =>
				this.callbackRegistry.writeTerminalTab(sessionId, payload),
			listTerminalTabs: async (sessionId?: string) =>
				this.callbackRegistry.listTerminalTabs(sessionId),
			readTerminalTab: async (sessionId: string, payload: ReadTerminalTabPayload) =>
				this.callbackRegistry.readTerminalTab(sessionId, payload),
			newAITabWithPrompt: async (
				sessionId: string,
				prompt: string,
				background?: boolean,
				hidden?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				control?: import('../../shared/pianola/pianola-dispatch').PianolaNewTabControl
			) =>
				this.callbackRegistry.newAITabWithPrompt(
					sessionId,
					prompt,
					background,
					hidden,
					consultChain,
					mentionRouting,
					control
				),
			interruptSession: (sessionId: string, tabId?: string) =>
				this.callbackRegistry.interruptSession(sessionId, tabId),
			consultAgent: async (params: ConsultAgentParams): Promise<ConsultAgentResult> =>
				this.callbackRegistry.consultAgent(params),
			noteAgentDelegation: (notice: Parameters<NoteAgentDelegationCallback>[0]) =>
				this.callbackRegistry.noteAgentDelegation(notice),
			confirmQueueItem: (request) => this.confirmQueueItemFromMain(request),
			releaseQueueItem: (...args) => this.releaseQueueItemFromMain(...args),
			enqueueCommand: async (
				sessionId: string,
				command: string,
				inputMode?: 'ai' | 'terminal',
				tabId?: string,
				images?: string[],
				background?: boolean,
				held?: boolean,
				consultChain?: ConsultChain,
				mentionRouting?: MentionRouting,
				dispatchCallback?: boolean,
				control?: import('../../shared/pianola/pianola-dispatch').PianolaQueueControl,
				turnOverrides?: import('../../shared/maestro-lib/client/types').TurnOverrides,
				agentText?: import('../../shared/maestro-lib/client/types').TurnAgentText,
				entryId?: string,
				hostedTurn?: boolean
			) =>
				this.callbackRegistry.enqueueCommand(
					sessionId,
					command,
					inputMode,
					tabId,
					images,
					background,
					held,
					consultChain,
					mentionRouting,
					dispatchCallback,
					control,
					turnOverrides,
					agentText,
					entryId,
					hostedTurn
				),
			listQueue: async (sessionId?: string) => this.callbackRegistry.listQueue(sessionId),
			removeQueueItem: async (sessionId: string, itemId: string) =>
				this.callbackRegistry.removeQueueItem(sessionId, itemId),
			steerQueueItem: async (sessionId: string, itemId: string) =>
				this.callbackRegistry.steerQueueItem(sessionId, itemId),
			setQueueItemPaused: async (sessionId: string, itemId: string, paused: boolean) =>
				this.callbackRegistry.setQueueItemPaused(sessionId, itemId, paused),
			mergeQueueItem: async (sessionId: string, itemId: string) =>
				this.callbackRegistry.mergeQueueItem(sessionId, itemId),
			editQueueItem: async (sessionId: string, itemId: string, edit: QueuedTurnEdit) =>
				this.callbackRegistry.editQueueItem(sessionId, itemId, edit),
			moveQueueItem: async (sessionId: string, itemId: string, toIndex: number, tabId?: string) =>
				this.callbackRegistry.moveQueueItem(sessionId, itemId, toIndex, tabId),
			sendQueueItemNow: async (sessionId: string, itemId: string) =>
				this.callbackRegistry.sendQueueItemNow(sessionId, itemId),
			refreshAutoRunDocs: async (sessionId: string, background?: boolean) =>
				this.callbackRegistry.refreshAutoRunDocs(sessionId, background),
			configureAutoRun: async (
				sessionId: string,
				config: Parameters<CallbackRegistry['configureAutoRun']>[1]
			) => this.callbackRegistry.configureAutoRun(sessionId, config),
			launchGoalRun: async (
				sessionId: string,
				config: Parameters<CallbackRegistry['launchGoalRun']>[1]
			) => this.callbackRegistry.launchGoalRun(sessionId, config),
			setSessionAutoRunFolder: async (sessionId: string, folderPath: string) =>
				this.callbackRegistry.setSessionAutoRunFolder(sessionId, folderPath),
			getSessions: () => this.callbackRegistry.getSessions(),
			getLiveSessionInfo: (sessionId: string) =>
				this.liveSessionManager.getLiveSessionInfo(sessionId),
			isSessionLive: (sessionId: string) => this.liveSessionManager.isSessionLive(sessionId),
			getAutoRunDocs: async (sessionId: string) => this.callbackRegistry.getAutoRunDocs(sessionId),
			getAutoRunDocContent: async (sessionId: string, filename: string) =>
				this.callbackRegistry.getAutoRunDocContent(sessionId, filename),
			saveAutoRunDoc: async (sessionId: string, filename: string, content: string) =>
				this.callbackRegistry.saveAutoRunDoc(sessionId, filename, content),
			stopAutoRun: async (sessionId: string) => this.callbackRegistry.stopAutoRun(sessionId),
			resetAutoRunDocTasks: async (sessionId: string, filename: string) =>
				this.callbackRegistry.resetAutoRunDocTasks(sessionId, filename),
			resumeAutoRunError: async (sessionId: string) =>
				this.callbackRegistry.resumeAutoRunError(sessionId),
			skipAutoRunDocument: async (sessionId: string) =>
				this.callbackRegistry.skipAutoRunDocument(sessionId),
			abortAutoRunError: async (sessionId: string) =>
				this.callbackRegistry.abortAutoRunError(sessionId),
			listPlaybooks: async (sessionId: string) => this.callbackRegistry.listPlaybooks(sessionId),
			createPlaybook: async (
				sessionId: string,
				playbook: Parameters<CallbackRegistry['createPlaybook']>[1]
			) => this.callbackRegistry.createPlaybook(sessionId, playbook),
			updatePlaybook: async (
				sessionId: string,
				playbookId: string,
				updates: Parameters<CallbackRegistry['updatePlaybook']>[2]
			) => this.callbackRegistry.updatePlaybook(sessionId, playbookId, updates),
			deletePlaybook: async (sessionId: string, playbookId: string) =>
				this.callbackRegistry.deletePlaybook(sessionId, playbookId),
			getSettings: () => this.callbackRegistry.getSettings(),
			setSetting: async (key: string, value: any) => this.callbackRegistry.setSetting(key, value),
			getGroups: () => this.callbackRegistry.getGroups(),
			createGroup: async (
				name: string,
				emoji?: string,
				parentGroupId?: string,
				appearance?: GroupAppearance
			) => this.callbackRegistry.createGroup(name, emoji, parentGroupId, appearance),
			renameGroup: async (groupId: string, name: string) =>
				this.callbackRegistry.renameGroup(groupId, name),
			updateGroup: async (groupId: string, update: GroupUpdateRequest) =>
				this.callbackRegistry.updateGroup(groupId, update),
			updateGroupSettings: async (groupId: string, request: GroupSettingsUpdateRequest) =>
				this.callbackRegistry.updateGroupSettings(groupId, request),
			deleteGroup: async (groupId: string) => this.callbackRegistry.deleteGroup(groupId),
			moveSessionToGroup: async (sessionId: string, groupId: string | null) =>
				this.callbackRegistry.moveSessionToGroup(sessionId, groupId),
			createSession: async (
				name: string,
				toolType: string,
				cwd: string,
				groupId?: string,
				config?: CreateSessionConfig,
				background?: boolean
			) => this.callbackRegistry.createSession(name, toolType, cwd, groupId, config, background),
			createWorktreeSession: async (
				parentSessionId: string,
				config: Parameters<CallbackRegistry['createWorktreeSession']>[1],
				background?: boolean
			) => this.callbackRegistry.createWorktreeSession(parentSessionId, config, background),
			deleteSession: async (sessionId: string) => this.callbackRegistry.deleteSession(sessionId),
			renameSession: async (sessionId: string, newName: string) =>
				this.callbackRegistry.renameSession(sessionId, newName),
			updateSessionCwd: async (sessionId: string, newCwd: string) =>
				this.callbackRegistry.updateSessionCwd(sessionId, newCwd),
			updateSessionSsh: async (sessionId: string, sshPatch: Record<string, unknown>) =>
				this.callbackRegistry.updateSessionSsh(sessionId, sshPatch),
			updateSessionConfig: async (sessionId: string, configPatch: Record<string, unknown>) =>
				this.callbackRegistry.updateSessionConfig(sessionId, configPatch),
			getGitStatus: async (sessionId: string) => this.callbackRegistry.getGitStatus(sessionId),
			getGitDiff: async (sessionId: string, filePath?: string) =>
				this.callbackRegistry.getGitDiff(sessionId, filePath),
			getGitBranchesForSession: async (sessionId: string) =>
				this.callbackRegistry.getGitBranchesForSession(sessionId),
			listWorktreesForSession: async (sessionId: string) =>
				this.callbackRegistry.listWorktreesForSession(sessionId),
			getGroupChats: async () => this.callbackRegistry.getGroupChats(),
			startGroupChat: async (
				topic: string,
				participantIds: string[],
				options?: StartGroupChatOptions
			) => this.callbackRegistry.startGroupChat(topic, participantIds, options),
			getGroupChatState: async (chatId: string) => this.callbackRegistry.getGroupChatState(chatId),
			stopGroupChat: async (chatId: string) => this.callbackRegistry.stopGroupChat(chatId),
			archiveGroupChat: async (chatId: string, archived: boolean) =>
				this.callbackRegistry.archiveGroupChat(chatId, archived),
			setGroupChatUnread: async (chatId: string, unread: boolean) =>
				this.callbackRegistry.setGroupChatUnread(chatId, unread),
			addGroupChatParticipant: async (chatId: string, agentId: string) =>
				this.callbackRegistry.addGroupChatParticipant(chatId, agentId),
			sendGroupChatMessage: async (chatId: string, message: string) =>
				this.callbackRegistry.sendGroupChatMessage(chatId, message),
			steerGroupChat: async (chatId: string, request: SteerGroupChatRequest) =>
				this.callbackRegistry.steerGroupChat(chatId, request),
			editGroupChatQueuedItem: async (chatId: string, itemId: string, text: string) =>
				this.callbackRegistry.editGroupChatQueuedItem(chatId, itemId, text),
			groupChatWorkflow: async (chatId: string, action: GroupChatWorkflowAction) =>
				this.callbackRegistry.groupChatWorkflow(chatId, action),
			tabContextOp: async (request: TabContextOpRequest) =>
				this.callbackRegistry.tabContextOp(request),
			createGist: async (
				sessionId: string,
				description: string,
				isPublic: boolean,
				agentSessionId?: string
			) => this.callbackRegistry.createGist(sessionId, description, isPublic, agentSessionId),
			getCueStatus: async () => this.callbackRegistry.getCueStatus(),
			getCueSubscriptions: async (sessionId?: string) =>
				this.callbackRegistry.getCueSubscriptions(sessionId),
			toggleCueSubscription: async (subscriptionId: string, enabled: boolean) =>
				this.callbackRegistry.toggleCueSubscription(subscriptionId, enabled),
			setCueSubscriptionGate: async (subscriptionId, gate) =>
				this.callbackRegistry.setCueSubscriptionGate(subscriptionId, gate),
			setCueSubscriptionInjectionScreen: async (subscriptionId, setting) =>
				this.callbackRegistry.setCueSubscriptionInjectionScreen(subscriptionId, setting),
			getCueActivity: async (sessionId?: string, limit?: number) =>
				this.callbackRegistry.getCueActivity(sessionId, limit),
			triggerCueSubscription: async (
				subscriptionName: string,
				prompt?: string,
				sourceAgentId?: string
			) => this.callbackRegistry.triggerCueSubscription(subscriptionName, prompt, sourceAgentId),
			cueParityAction: async (action, payload, actor) =>
				this.callbackRegistry.cueParityAction(action, payload, actor),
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
			getAchievements: async () => this.callbackRegistry.getAchievements(),
			generateDirectorNotesSynopsis: async (lookbackDays: number, provider: string) =>
				this.callbackRegistry.generateDirectorNotesSynopsis(lookbackDays, provider),
			writeToTerminal: (sessionId: string, data: string) =>
				this.writeToTerminalCallback?.(sessionId, data) ?? false,
			resizeTerminal: (sessionId: string, cols: number, rows: number) =>
				this.resizeTerminalCallback?.(sessionId, cols, rows) ?? false,
			spawnTerminalForWeb: (
				sessionId: string,
				config: { cwd: string; cols?: number; rows?: number }
			) =>
				this.spawnTerminalForWebCallback?.(sessionId, config) ??
				Promise.resolve({ success: false, pid: 0 }),
			killTerminalForWeb: (sessionId: string) =>
				this.killTerminalForWebCallback?.(sessionId) ?? false,
			notifyToast: async (params) => this.callbackRegistry.notifyToast(params),
			cadenzaView: async (params) => this.callbackRegistry.cadenzaView(params),
			movementView: async (params) => this.callbackRegistry.movementView(params),
			getMovementState: async () => this.callbackRegistry.getMovementState(),
			getMovementDesignerInspection: async (id) =>
				this.callbackRegistry.getMovementDesignerInspection(id),
			interactMovementDesigner: async (id, action) =>
				this.callbackRegistry.interactMovementDesigner(id, action),
			notifyCenterFlash: async (params) => this.callbackRegistry.notifyCenterFlash(params),
			getDebugPackageDeps: () => this.callbackRegistry.getDebugPackageDeps(),
			getMarketplaceManifest: async (options) =>
				this.callbackRegistry.getMarketplaceManifest(options),
			getMarketplaceDocument: async (playbookPath: string, filename: string) =>
				this.callbackRegistry.getMarketplaceDocument(playbookPath, filename),
			getMarketplaceReadme: async (playbookPath: string) =>
				this.callbackRegistry.getMarketplaceReadme(playbookPath),
			importMarketplacePlaybook: async (
				sessionId: string,
				playbookId: string,
				targetFolderName: string
			) => this.callbackRegistry.importMarketplacePlaybook(sessionId, playbookId, targetFolderName),
			listDesktopSessions: () => this.callbackRegistry.listDesktopSessions(),
			getSessionHistory: (tabId, options) =>
				this.callbackRegistry.getSessionHistory(tabId, options),
		});
	}

	// ============ Broadcast Methods (Delegated to BroadcastService) ============

	broadcastToWebClients(message: object): void {
		this.broadcastService.broadcastToAll(message);
	}

	broadcastNotificationEvent(event: NotificationEvent): void {
		this.broadcastService.broadcastNotificationEvent(event);
	}

	broadcastToSessionClients(sessionId: string, message: object): void {
		this.broadcastService.broadcastToSession(sessionId, message);
	}

	broadcastToAll(message: object): void {
		this.broadcastService.broadcastToAll(message);
	}

	/** To the clients admitted by the CLI secret only (`BroadcastService.broadcastToCliClients`). */
	broadcastToCliClients(message: object, audience?: CliAudience): void {
		this.broadcastService.broadcastToCliClients(message, audience);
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
		this.broadcastService.broadcastSessionStateChange(sessionId, state, additionalData);
	}

	/** Host-only native census used by owner-authorized Pianola handover. */
	getPianolaScopeSnapshot() {
		return pianolaScopeSnapshotFromDesktop({
			success: true,
			...this.callbackRegistry.listDesktopSessions(),
		});
	}

	broadcastSessionAdded(session: SessionBroadcastData): void {
		this.broadcastService.broadcastSessionAdded(session);
	}

	broadcastSessionRemoved(sessionId: string): void {
		this.broadcastService.broadcastSessionRemoved(sessionId);
	}

	broadcastSessionsList(sessions: SessionBroadcastData[]): void {
		this.broadcastService.broadcastSessionsList(sessions);
	}

	broadcastActiveSessionChange(sessionId: string): void {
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
		this.broadcastService.broadcastTabsChange(sessionId, aiTabs, activeTabId, activeTabChanged);
	}

	requestNewTab(sessionId: string, background?: boolean): Promise<{ tabId: string } | null> {
		return this.callbackRegistry.newTab(sessionId, background);
	}

	/** Resolve true only after the owning renderer confirms closure. */
	requestCloseTab(sessionId: string, tabId: string): Promise<boolean> {
		return this.callbackRegistry.closeTab(sessionId, tabId);
	}

	/** Reopen a browser-selected history entry using the desktop's tab identity. */
	requestReopenTab(sessionId: string, tabId: string): Promise<{ tabId: string } | null> {
		return this.callbackRegistry.reopenTab(sessionId, tabId);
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
		this.liveSessionManager.setAutoRunState(sessionId, state);
	}

	broadcastAutoRunDocsChanged(sessionId: string, documents: AutoRunDocument[]): void {
		this.broadcastService.broadcastAutoRunDocsChanged(sessionId, documents);
	}

	broadcastUserInput(sessionId: string, command: string, inputMode: 'ai' | 'terminal'): void {
		this.broadcastService.broadcastUserInput(sessionId, command, inputMode);
	}

	broadcastGroupChatMessage(chatId: string, message: GroupChatMessage): void {
		this.broadcastService.broadcastGroupChatMessage(chatId, message);
	}

	broadcastGroupChatStateChange(chatId: string, state: Partial<GroupChatState>): void {
		this.broadcastService.broadcastGroupChatStateChange(chatId, state);
	}

	broadcastContextOperationProgress(sessionId: string, operation: string, progress: number): void {
		this.broadcastService.broadcastContextOperationProgress(sessionId, operation, progress);
	}

	broadcastContextOperationComplete(sessionId: string, operation: string, success: boolean): void {
		this.broadcastService.broadcastContextOperationComplete(sessionId, operation, success);
	}

	broadcastCueActivity(entry: CueActivityEntry): void {
		this.broadcastService.broadcastCueActivity(entry);
	}

	broadcastCueSubscriptionsChanged(subscriptions: CueSubscriptionInfo[]): void {
		this.broadcastService.broadcastCueSubscriptionsChanged(subscriptions);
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

	// ============ Server Lifecycle ============

	getWebClientCount(): number {
		return this.webClients.size;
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
				this.onLocalAddressChanged?.(this.getSecureUrl());
			},
			onLog: (level, message) => {
				if (level === 'warn') logger.warn(message, LOG_CONTEXT);
				else logger.info(message, LOG_CONTEXT);
			},
		});
		this.addressWatcher.start();
	}

	async stop(): Promise<void> {
		await this.litePairing.close();
		this.addressWatcher?.stop();
		this.addressWatcher = null;
		this.unsubscribeWebUsers?.();
		this.unsubscribeWebUsers = null;
		if (!this.isRunning) {
			return;
		}

		// Clear all session state (handles live sessions and autorun states)
		this.liveSessionManager.clearAll();

		// Restore WebContents.prototype.send so the now-defunct BroadcastService
		// isn't called the next time main pushes a renderer event.
		try {
			const { uninstallWebContentsBridgeHook } = await import('./handlers/bridgeHandlers');
			uninstallWebContentsBridgeHook();
		} catch (err) {
			logger.warn(`Failed to uninstall bridge hook: ${(err as Error).message}`, LOG_CONTEXT);
		}

		try {
			await Promise.all(
				[...this.webClients.keys()].map((clientId) => this.releaseWebClient(clientId))
			);
			await this.server.close();
			this.isRunning = false;
			logger.info('Server stopped', LOG_CONTEXT);
		} catch (error) {
			void captureException(error);
			logger.error('Failed to stop server', LOG_CONTEXT, error);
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
