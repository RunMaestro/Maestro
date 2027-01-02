import type { ConfirmQueueItem, ReleaseQueueItem } from '../stores/queue-item-receipt';
/**
 * Web server factory for creating and configuring the web server.
 * Extracted from main/index.ts for better modularity.
 */

import type { CueBatteryList } from '../../shared/cue/battery-list';
import type { CueTriggerOrigin, CueTriggerOutcome } from '../../shared/cue/trigger-origin';
import { randomUUID } from 'crypto';
import { BrowserWindow } from 'electron';
import { WebServer, type WebServerOptions } from './WebServer';
import { tunnelManager } from '../tunnel-manager';
import { createRemoteHostStatusProvider } from './remote-host-status';
import { logger } from '../utils/logger';
import { rememberedLivePort } from './live-mode';
import { isWebContentsAvailable } from '../utils/safe-send';
import type { AgentDetector } from '../agents';
import type { ProcessManager } from '../process-manager';
import type { SettingsStoreInterface as SettingsStore } from '../stores/types';
import type { DebugPackageDependencies } from '../debug-package';
import type { CueGraphSession, CueRunResult } from '../../shared/cue/contracts';
import type { CueGateSetting, CueGateWriteResult } from '../../shared/cue/gate';
import type {
	CueBatteryStatus,
	CueOnBattery,
	CueOnBatteryWriteResult,
} from '../../shared/cue/battery-hold';
import type {
	CueInjectionScreenSetting,
	CueInjectionScreenWriteResult,
} from '../../shared/cue/injection-screen';
import type { CueEngine } from '../cue/cue-engine';
import type { CueSubscriptionTriggerStat } from '../cue/cue-db';
import type { CueFailureStreak } from '../../shared/cue/failure-streak';
import type { CueFleetRequest, CueFleetResponse } from '../../shared/cue/fleet-summary';
import type { CadenzaPayload } from '../../shared/cadenza-types';
import type { AddGroupChatParticipantCallback } from './types';
import { registerSessionCallbacks } from './callbacks/sessionCallbacks';
import { registerThemeCallbacks } from './callbacks/themeCallbacks';
import { registerNotificationCallbacks } from './callbacks/notificationCallbacks';
import { registerTerminalCallbacks } from './callbacks/terminalCallbacks';
import { registerCommandCallbacks } from './callbacks/commandCallbacks';
import { registerTabCallbacks } from './callbacks/tabCallbacks';
import { registerBrowserTabCallbacks } from './callbacks/browserTabCallbacks';
import { registerQueueCallbacks } from './callbacks/queueCallbacks';
import { registerGistCallbacks } from './callbacks/gistCallbacks';
import { registerContextOpsCallbacks } from './callbacks/contextOpsCallbacks';
import { registerUsageAchievementsCallbacks } from './callbacks/usageAchievementsCallbacks';
import { registerAutoRunConfigCallbacks } from './callbacks/autoRunConfigCallbacks';
import { registerSessionCrudCallbacks } from './callbacks/sessionCrudCallbacks';
import { registerGroupCrudCallbacks } from './callbacks/groupCrudCallbacks';
import { registerWindowCommandCallbacks } from './callbacks/windowCommandCallbacks';
import { registerThroughputGaugeCallbacks } from './callbacks/throughputGaugeCallbacks';
import { registerNavigateCallbacks } from './callbacks/navigateCallbacks';
import { registerGitCallbacks } from './callbacks/gitCallbacks';
import { registerGroupChatCallbacks } from './callbacks/groupChatCallbacks';
import { registerDirectorNotesCallbacks } from './callbacks/directorNotesCallbacks';
import { registerAutoRunControlCallbacks } from './callbacks/autoRunControlCallbacks';
import { registerPlaybookCallbacks } from './callbacks/playbookCallbacks';
import { registerCueCallbacks } from './callbacks/cueCallbacks';
import { registerSettingsCallbacks } from './callbacks/settingsCallbacks';
import { registerMarketplaceCallbacks } from './callbacks/marketplaceCallbacks';
import { registerCadenzaMovementCallbacks } from './callbacks/cadenzaMovementCallbacks';

/** UUID v4 format regex for validating stored security tokens.
 *  Enforces version nibble (4) and variant bits ([89ab]). */
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Store interface for sessions */
interface SessionsStore {
	get<T>(key: string, defaultValue?: T): T;
}

/** Store interface for groups */
interface GroupsStore {
	get<T>(key: string, defaultValue?: T): T;
}

/** Dependencies required for creating the web server */
export interface WebServerFactoryDependencies {
	/** Internal persistence readback, never a renderer-supplied approval. */
	confirmQueueItem?: ConfirmQueueItem;
	releaseQueueItem?: ReleaseQueueItem;
	/** Settings store for reading web interface configuration */
	settingsStore: SettingsStore;
	/** Sessions store for reading session data */
	sessionsStore: SessionsStore;
	/** Groups store for reading group data */
	groupsStore: GroupsStore;
	/** Function to get the main window reference */
	getMainWindow: () => BrowserWindow | null;
	/** Resolve the Electron window that currently owns a session. */
	getWindowForSession?: (sessionId: string) => BrowserWindow | null;
	/**
	 * Deliver a cadenza payload to the desktop HUD window - the transparent,
	 * always-on-top overlay that floats cadenza views over other apps (created
	 * lazily, buffered until its renderer subscribes). Returns true if the HUD
	 * handled it; false (or absent) means fall back to the in-app renderer.
	 */
	deliverCadenza?: (payload: CadenzaPayload) => boolean;
	/** Function to get the process manager reference */
	getProcessManager: () => ProcessManager | null;
	/** The app's agent detector, which holds the user's custom binary paths. */
	getAgentDetector: () => AgentDetector | null;
	/** Live Cue engine accessor for settings, engine toggle, active runs, and pipeline rename parity. */
	getCueEngine?: () => CueEngine | null;
	/** Direct CUE subscription trigger - bypasses renderer IPC round-trip */
	triggerCueSubscription?: (
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string,
		origin?: CueTriggerOrigin
	) => CueTriggerOutcome;
	/** What every subscription does on battery, for `maestro-cli cue battery`. Null when the engine is off. */
	getCueBattery?: () => CueBatteryList | null;
	/** Direct CUE engine status (enabled, leaseBlockedReason, battery hold) - bypasses renderer IPC round-trip. */
	getCueStatus?: () => {
		enabled: boolean;
		leaseBlockedReason: string | null;
		battery: CueBatteryStatus | null;
	};
	/** Direct CUE graph-data snapshot - bypasses renderer IPC round-trip.
	 *  Required by `setGetCueSubscriptionsCallback` to answer the CLI's
	 *  `get_cue_subscriptions` message in-process instead of forwarding it
	 *  to the renderer (which never registered a listener, so every CLI
	 *  `cue list` call timed out). */
	getCueGraphData?: () => CueGraphSession[];
	/** Direct toggle for a single subscription's `enabled` flag in YAML.
	 *  `subscriptionId` follows the `${sessionId}::${pipeline}::${name}` shape
	 *  emitted by `getCueGraphData` flattening (via `composeCueSubscriptionId`)
	 *  - same dead-bridge fix as `getCueGraphData`. Returns `false` when the
	 *  id can't be resolved, the YAML can't be parsed, or the named
	 *  subscription isn't present. Async because the engine serialises
	 *  per-`projectRoot` writes via a promise chain to keep concurrent
	 *  toggles from clobbering each other. */
	setCueSubscriptionEnabled?: (subscriptionId: string, enabled: boolean) => Promise<boolean>;
	/** Set (`gate` present) or remove (`null`) a Cue subscription's gate. */
	setCueSubscriptionGate?: (
		subscriptionId: string,
		gate: CueGateSetting | null
	) => Promise<CueGateWriteResult>;
	/** Set a Cue subscription's prompt-injection screen (mode and threshold). */
	setCueSubscriptionInjectionScreen?: (
		subscriptionId: string,
		setting: CueInjectionScreenSetting
	) => Promise<CueInjectionScreenWriteResult>;
	/** Set or remove whether a Cue subscription waits for power. */
	setCueSubscriptionOnBattery?: (
		subscriptionId: string,
		onBattery: CueOnBattery | null
	) => Promise<CueOnBatteryWriteResult>;
	/** Direct CUE activity-log snapshot - bypasses renderer IPC round-trip.
	 *  Used by `setGetCueActivityCallback` (web UI's activity dashboard).
	 *  Same dead-bridge fix as `getCueGraphData`. */
	getCueActivityLog?: () => CueRunResult[];
	/** Per-subscription trigger counts and last-trigger times from `cue.db`.
	 *  Fills the `lastTriggered` / `triggerCount` fields of `cue list`.
	 *  Absent = every subscription reports "never triggered". */
	getCueSubscriptionTriggerStats?: () => CueSubscriptionTriggerStat[];
	/** Current consecutive-failure streaks from the Cue engine. Fills the
	 *  `health` / `failureStreak` fields of `cue list`. Absent = every
	 *  subscription reports `health: 'ok'`. */
	getCueFailureStreaks?: () => CueFailureStreak[];
	/** The Cue fleet summary (and one hour's runs) for `maestro-cli cue fleet`.
	 *  `null` while the engine is not initialized. */
	getCueFleet?: (request: CueFleetRequest) => CueFleetResponse | null;
	/** Collectors for a support package (`maestro-cli support-package`,
	 *  `feedback submit --support-package`). Absent = the CLI reports the
	 *  feature as unconfigured instead of shipping a hollow zip. */
	getDebugPackageDeps?: () => DebugPackageDependencies;
	/** Direct group chat participant add by agent GUID (`maestro-cli group-chat add`).
	 *  Answered in main by the router, which owns participants. */
	addGroupChatParticipant?: AddGroupChatParticipantCallback;
}

/**
 * Creates a factory function for creating web servers with the given dependencies.
 * This allows dependency injection and makes the code more testable.
 */
export function createWebServerFactory(deps: WebServerFactoryDependencies) {
	const { settingsStore } = deps;

	/**
	 * Create and configure the web server with all necessary callbacks.
	 * Pass `lanAccess` only for Live Mode; the default is the loopback-only
	 * server that backs maestro-cli.
	 */
	return function createWebServer(options: WebServerOptions = {}): WebServer {
		// Use custom port if enabled, otherwise 0 for random port assignment.
		// A Persistent Web Link binds the Live Mode port it held last time, so
		// the whole URL survives a restart, not just the token. The loopback CLI
		// server keeps a random port: it is not the link anyone bookmarked.
		const useCustomPort = settingsStore.get('webInterfaceUseCustomPort', false);
		const customPort = settingsStore.get('webInterfaceCustomPort', 8080);
		const persistentPort = options.lanAccess ? rememberedLivePort(settingsStore) : null;
		const port = useCustomPort ? customPort : (persistentPort ?? 0);

		// Determine security token: persistent or ephemeral
		let securityToken: string | undefined;
		const persistentWebLink = settingsStore.get('persistentWebLink', false);
		if (persistentWebLink) {
			const storedToken = settingsStore.get<string | null>('webAuthToken', null);
			// Validate stored token is a proper UUID before trusting it
			if (storedToken && UUID_V4_REGEX.test(storedToken)) {
				securityToken = storedToken;
			} else {
				if (storedToken) {
					logger.warn(
						'Stored webAuthToken is not a valid UUID, generating new token',
						'WebServerFactory'
					);
				}
				securityToken = randomUUID();
				try {
					settingsStore.set('webAuthToken', securityToken);
				} catch {
					// Persist failure is non-fatal - server starts with an ephemeral token
					logger.warn(
						'Failed to persist new webAuthToken, URL will not survive restart',
						'WebServerFactory'
					);
				}
			}
		}

		const server = new WebServer(port, securityToken, options);

		// The Remote Control tunnel serves the web interface from a public
		// trycloudflare.com origin; accept it alongside the request's own host.
		server.setTrustedOriginsProvider(() => {
			const { url } = tunnelManager.getStatus();
			return url ? [url] : [];
		});
		server.setRemoteHostStatusProvider(createRemoteHostStatusProvider(deps), deps.getMainWindow);

		// Roaming to a different network changes the LAN IP the URL and QR code
		// are built from. A LAN server keeps serving (it binds 0.0.0.0), so all
		// that is needed is telling every window to redraw the new address -
		// no restart, no token rotation, and any phone already connected over
		// the old address just reconnects. Broadcast rather than main-window
		// only: each window draws its own Left Bar with its own Remote Control modal.
		server.setOnLocalAddressChanged((url) => {
			logger.info(`Local network address changed, new web URL: ${url}`, 'WebServerFactory');
			for (const win of BrowserWindow.getAllWindows()) {
				if (isWebContentsAvailable(win)) {
					win.webContents.send('live:urlChanged', { url });
				}
			}
		});

		registerSessionCallbacks(server, deps);
		registerThemeCallbacks(server, deps);

		registerTerminalCallbacks(server, deps);
		registerCommandCallbacks(server, deps);
		registerTabCallbacks(server, deps);
		registerNotificationCallbacks(server, deps);

		registerCadenzaMovementCallbacks(server, deps);

		registerBrowserTabCallbacks(server, deps);

		registerQueueCallbacks(server, deps);

		registerAutoRunConfigCallbacks(server, deps);

		registerSettingsCallbacks(server, deps);

		registerSessionCrudCallbacks(server, deps);
		registerGroupCrudCallbacks(server, deps);
		registerWindowCommandCallbacks(server, deps);
		registerThroughputGaugeCallbacks(server, deps);
		registerNavigateCallbacks(server, deps);

		registerGitCallbacks(server, deps);

		registerAutoRunControlCallbacks(server, deps);
		registerPlaybookCallbacks(server, deps);

		registerGroupChatCallbacks(server, deps);

		registerContextOpsCallbacks(server, deps);
		registerGistCallbacks(server, deps);

		registerCueCallbacks(server, deps);

		registerUsageAchievementsCallbacks(server, deps);

		registerDirectorNotesCallbacks(server, deps);

		registerMarketplaceCallbacks(server, deps);

		server.registerCallbacks({
			...(deps.getDebugPackageDeps ? { getDebugPackageDeps: deps.getDebugPackageDeps } : {}),
			...(deps.addGroupChatParticipant
				? { addGroupChatParticipant: deps.addGroupChatParticipant }
				: {}),
		});

		return server;
	};
}
