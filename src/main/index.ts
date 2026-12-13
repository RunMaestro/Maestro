import { createPluginSessionLifecycle } from './plugins/plugin-session-lifecycle';
import type { ConfirmQueueItem, ReleaseQueueItem } from './stores/queue-item-receipt';
import { flushPendingSessionWrites } from './stores/instances';
import { RelayConversations } from './plugins/relay-conversations';
import {
	broadcastSessionLifecycle,
	setSessionLifecycleRecipientFilter,
} from './ipc/handlers/persistence';
import { transcriptMessagesToLogEntries, stripSynopsisTurns } from '../shared/transcriptMessages';
import { canonicalJson } from '../shared/canonicalJson';
import { realpathSync, lstatSync, existsSync } from 'fs';
import { PluginAuthorityError } from './plugins/plugin-authority';
import { PluginPrivateState } from './plugins/plugin-private-state';
import { PluginTlsHost } from './plugins/plugin-tls';
import { PluginCueEvents } from './plugins/plugin-cue-events';
import { CueReceiptStore } from './cue/cue-receipt-store';
import { PluginPrimitives } from './plugins/plugin-primitives';
import { createRelayMailReader } from './plugins/relay-mail/reader';
import { PluginConfirmationWindows } from './plugins/plugin-confirmation-window';
import { configurePluginCueHost } from './cue/triggers/cue-plugin-trigger-source';
import {
	authenticatedPluginReceiptBaseline,
	checkpointPluginEventReceipts,
	purgePluginEventReceipts,
} from './cue/cue-db';
import {
	getPluginRunProofProtectedPaths,
	pluginToolRunIdentity,
} from './plugins/plugin-tool-run-identity';
import { hostCallerRuns } from './agent-run/caller-identity';
import {
	app,
	BrowserWindow,
	powerMonitor,
	protocol,
	safeStorage,
	systemPreferences,
	ipcMain,
	dialog,
	type OpenExternalOptions,
	type IpcMainInvokeEvent,
} from 'electron';
import { isMacOS } from '../shared/platformDetection';
import { DURATION_MS } from '../shared/duration';
import { installApplicationMenu, setMenuEncoreFeatures, setMenuWindowCycler } from './app-menu';
import { attachWindowCycleShortcut, cycleWindows, type WindowCycleDirection } from './window-cycle';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import * as https from 'https';
import type { LookupFunction } from 'net';
import WebSocket from 'ws';
import { readFile } from 'fs/promises';
// Sentry is imported dynamically below to avoid module-load-time access to electron.app
// which causes "Cannot read properties of undefined (reading 'getAppPath')" errors
import { ProcessManager } from './process-manager';
import { isRetiredOnRendererCrash } from './process-manager/utils/rendererCrashCleanup';
import type { WebServer } from './web-server';
import { AgentDetector } from './agents';
import { createAgentConfigLookup, customPathsFromAgentConfigs } from './agents/agent-config-lookup';
import { shouldDropSentryEvent } from '../shared/sentryFilters';
import { sentryUserForInstallation } from '../shared/sentryContext';
import { v8OomFingerprint } from '../shared/sentryGrouping';
import { serializeError } from '../shared/serializeError';
import { getBuildProvenance } from './utils/build-provenance';
import {
	disposeAllGlobalHotkeys,
	getGlobalHotkeyRegistry,
	initGlobalHotkey,
	setGlobalShowHotkey,
} from './global-hotkey-manager';
import type { CueEngine } from './cue/cue-engine';
import { CueEscalationGate } from './cue/policy/cue-escalation-gate';
import {
	createSettingsStorePresetAdapter,
	ensureDesktopCuePolicyService,
	setActiveCueEscalationGate,
} from './cue/policy/cue-policy-runtime';
import { hostVisibleProjectRoot } from '../shared/hostVisibleProjectRoot';
import type { SshRemoteConfig } from '../shared/types';
import { createCueEngineLease } from './cue/cue-engine-lease';
import { getCueSubscriptionTriggerStats } from './cue/cue-db';
import { createCueSupervisorHooks } from './cue/cue-first-party';
import { nativeCurrentTurns } from './pianola/current-turn';
import type { PianolaSupervisor } from './pianola/pianola-supervisor';
import type { PianolaRelearnScheduler } from './pianola/pianola-relearn-scheduler';
import type { PianolaMemoryHost } from './pianola/memory-host';
import {
	getComputerHistoryService,
	createComputerHistorySupervisorHooks,
} from './computer-history';
import { createComputerHistoryForApp } from './computer-history/bootstrap';
import { getMaestroRunService } from './maestro-run';
import { createMaestroRunForApp } from './maestro-run/bootstrap';
// Dataview and Federation are lazy-loaded only when needed (both are off by
// default, avoiding ~200ms of synchronous require() during startup).
type FederationModule = typeof import('./federation');
let federationModule: FederationModule | null = null;
let mirrorPushWired = false;
function loadFederation(): FederationModule {
	if (!federationModule) {
		federationModule = require('./federation') as FederationModule;
	}
	return federationModule;
}
function wireMirrorPushOnce(): void {
	if (mirrorPushWired) return;
	mirrorPushWired = true;
	loadFederation().onMirrorPush(({ peerId, event }) => {
		if (event.type === 'peer.state') {
			noteHostConnection({
				remoteId: event.peer.remoteId,
				peerId: event.peer.peerId,
				name: event.peer.name,
				connection: event.peer.connection,
				...(event.peer.error ? { error: event.peer.error } : {}),
			});
		} else if (event.type === 'peer.removed') {
			forgetHostPeer(peerId);
		}
	});
}
import { hostingSettingOf, settleHostingAfterExternalChange } from './federation/hosting-gate';
import { execFile } from 'child_process';
import { PluginManager } from './plugins/plugin-manager';
import { PluginToolRunProofFiles } from './plugins/plugin-tool-run-proof-file';
import { getRecord, type PluginRecord } from '../shared/plugins/plugin-registry';
import { isValidAgentId } from '../shared/agentIds';
import { RELAY_PLUGIN_ID } from '../shared/plugins/relay-identity';
import { resolveTrustedKeys } from '../shared/plugins/publisher-keys';
import { seedBundledPlugins } from './plugins/bundled-plugins';
import { SpawnBinaryRegistry } from './plugins/spawn-binary-registry';
import { transcriptReadEgressConflict } from '../shared/plugins/capability-policy';
import { evaluateScheduledDispatch } from '../shared/plugins/plugin-dispatch-gate';
import { PermissionBroker } from './plugins/permission-broker';
import { PluginSandboxHost } from './plugins/plugin-sandbox-host';
import { PluginBackgroundSupervisor } from './plugins/plugin-background-supervisor';
import { PluginGroupingRegistry } from './plugins/plugin-grouping-registry';
import {
	getActivePluginManager,
	setActivePluginManager,
	stopActivePluginManager,
	setHeadlessAgentRunner,
	type HeadlessAgentRunner,
} from './plugins/plugin-manager-singleton';
import { PluginSchedulerHost } from './plugins/plugin-scheduler-host';
import {
	buildHostCallHandlers,
	purgePluginData,
	type PluginSessionMetadata,
	type PluginTabMetadata,
} from './plugins/plugin-host-handlers';
import { createCadenzaDelivery, registerCadenzaIpcHandlers } from './cadenza-bridge';
import { createPluginHostViewBridge } from './plugin-host-view-bridge';
import { ActionGuard } from './plugins/action-guard';
import { PluginKvStore } from './plugins/plugin-kv-store';
import { PluginAgentSessionBindings } from './plugins/plugin-agent-session-bindings';
import { setClaudeSessionOrigin } from './storage/claude-session-origins';
import { getProviderProfileConfig } from '../shared/providerProfiles';
import { getSessionStorage } from './agents';
import { PluginEventBusImpl } from './plugins/plugin-event-bus';
import type { EgressGuard } from './plugins/net-egress-guard';
// [UiCommandeer] WS-ui-command host bridge (see runUiCommand wiring below).
import { createRunUiCommand } from './plugins/run-ui-command';
import {
	isPermitted,
	type PluginCapability,
	isPermittedUnattended,
	describeCapability,
	capabilityRisk,
	isPluginCapability,
	isHighRiskActCapability,
	describeUnattendedConsent,
	isValidAllowlistMember,
	parseAllowlistScope,
} from '../shared/plugins/permissions';
import {
	createAuthorizationStore,
	createKeyringAnchor,
	shouldDisablePluginForVerifyResult,
	type AuthorizationStore,
} from './plugins/authorization-ledger';
import {
	FirstPartyPluginBridge,
	createFirstPartyGrantMinter,
	setFirstPartyBridges,
} from './plugins/first-party-bridge';
import { FIRST_PARTY_PLUGINS, type FirstPartyEncoreFlag } from '../shared/plugins/first-party';
import { scanPluginFiles } from './plugins/plugin-scan';
import { PLUGIN_ID_PATTERN } from '../shared/plugins/plugin-manifest';
import { ConsentNonceRegistry, ConsentMinter } from './plugins/consent-minter';
import {
	openConsentWindow,
	consentSurfacePaths,
	type ConsentOffer,
	type OpenedConsentWindow,
} from './plugins/consent-window';
import { executeCuePrompt, stopCueRun } from './cue/cue-executor';
import { beginCueRunCapture, recordCommandLineRuns } from './cot-export/runtime';
import { executeCueShell } from './cue/cue-shell-executor';
import { executeCueCli, resolveMaestroCliScriptPath } from './cue/cue-cli-executor';
// `spawnAgent` is lazy-loaded inside the plugin headless-agent callback so
// native agent SDKs (~210ms / 18MB) are not loaded on normal desktop startup.
import { prepareMaestroSystemPromptCli } from '../cli/services/system-prompt';
import { localSystemOneAccess } from './utils/maestro-system-prompt';
import { getSessionIdsBusyWithCli } from '../shared/cli-activity';
import { isAgentBusy } from './utils/agent-busy';
import {
	getHeadlessAgentActivity,
	onHeadlessAgentActivityChange,
} from './utils/headless-agent-activity';
import { createPluginHeadlessAgentRunner } from './plugins/plugin-headless-agent-runner';
import { noteAutoSessionLaunch, resolveAgentAutoTurn } from './local-models/auto-turn';
import { generateTabName } from './ipc/handlers/tabNaming';
import type { SessionInfo } from '../shared/types';
import { executeCueNotify } from './cue/cue-notify-executor';
import { executeCueAutoRun } from './cue/cue-autorun-executor';
import { launchCueAutoRun } from './cue-autorun-launcher';
import { reportCueAuthFailure } from './cue/cue-auth-detector';
import type { ToolType } from '../shared/types';
import {
	executeCueRunAction,
	type CueRunActionDeps,
	type CueRunSessionRecord,
} from './cue/cue-run-router';
import {
	enableSusFactorKeyringFallback,
	FAIL_OPEN_STREAK_NOTICE,
	ODIN_TOKEN_KEYRING_SERVICE,
	setSusFactorNotifier,
	setSusFactorStatusNotifier,
} from './cue/cue-susfactor';
import { emitCueNotifyToast } from './cue/cue-notify-bridge';
import {
	createPowerMonitorPresenceProvider,
	installCuePresenceProvider,
} from './cue/cue-presence-monitor';
import { failureStreakToast } from './cue/cue-failure-streak';
import { logger } from './utils/logger';
import { openExternalUrl } from './utils/open-local-path';
import { tunnelManager } from './tunnel-manager';
import { powerManager } from './power-manager';
import { getHistoryManager } from './history-manager';
import { initDispatchCallbacks, selectDispatchTargetOutput } from './dispatch-callbacks';
import { AUTORUN_DELEGATION_CHANNEL } from '../shared/autoRunDelegation';
import { MAX_ENTRIES_PER_SESSION } from '../shared/history';
import { parseHarnessTierDefaults } from '../shared/modelTiers';
import { DEFAULT_CUE_HISTORY_RETENTION_DAYS } from '../shared/cue/retention';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	resolveEncoreFeatures,
} from '../shared/encoreFeatureDefaults';
import { createEncoreFeatureLifecycle, type EncoreServiceHooks } from './encore-feature-lifecycle';
import { startCoworkingService, stopCoworkingService } from './coworking/coworking-lifecycle';
import { opencodeServerManager } from './opencode-server/OpencodeServerManager';
import {
	initializeStores,
	getEarlySettings,
	getSettingsStore,
	getSessionsStore,
	getGroupsStore,
	getAgentConfigsStore,
	getAgentCapabilitiesStore,
	getWindowStateStore,
	getClaudeSessionOriginsStore,
	getAgentSessionOriginsStore,
	getSshRemoteById,
	getLiveSessions,
} from './stores';
import { runSettingsMigrations } from './stores/migrations';
import { migrateClaudeSessionNamesFromHistory } from './stores/migrations/claude-session-names-backfill';
import {
	ensureCliServer,
	flushRemoteCopyWriteBack,
	pendingRemoteCopyWrites,
	startCliDiscoveryWatchdog,
	stopCliDiscoveryWatchdog,
} from './ipc/handlers';
import { setupIpcHandlers } from './ipc/bootstrap';
import { stopCoworkingBridge } from './coworking/coworking-bridge';
import { initializeStatsDB, closeStatsDB } from './stats';
import { evaluateCueGate } from './local-models/cue-gate';
import { scoreCueInjectionText } from './local-models/cue-injection-screen';
import { closeEmbeddingStore } from './local-models/embedding-store';
import { refreshModelRouting, startModelRouting } from './local-models/route-turn';
import { refreshSemanticIndexer, stopSemanticIndexer } from './local-models/semantic-indexer';
import { startSemanticIndex } from './local-models/semantic-index-startup';
import { configureTabCleanup } from './local-models/tab-cleanup';
import { configureTokenProxy, syncTokenProxy } from './local-models/proxy/service';
import {
	configureModelServer,
	resumeModelServerAtLaunch,
	stopModelServerNow,
} from './local-models/server/supervisor';
import { configureAgentSystemOne } from './local-models/system-one/agent-service';
import { configureSystemOne } from './local-models/system-one/service';
import { configureAgentRunOn } from './local-models/run-on';
import { configureRunOnTest } from './local-models/run-on-test';
import { configureHarnessTierOptions } from './local-models/tier-options';
import { getConfiguredLocalModelEndpoints } from './local-models/endpoint-service';
import { modelServerForHarness } from './local-models/server/server-endpoint';
import { createSshRemoteStoreAdapter } from './utils/ssh-remote-resolver';
import { stopSessionCleanup } from './group-chat/group-chat-moderator';
import { addParticipantByAgentId } from './group-chat/group-chat-router';
import { initializePrompts } from './prompt-manager';
import {
	captureException,
	attachSentryScopeTags,
	noteSentryAgentInventory,
	noteSentryWorkReasons,
} from './utils/sentry';
import {
	resolveToFilePath,
	configureImageStore,
	parseThumbnailRequest,
} from './storage/session-image-store';
import { getOrCreateThumbnail } from './storage/session-image-thumbnails';
import { CONCERTO_HTML_SCHEME } from '../shared/concerto-html';
import { createConcertoHtmlResponse } from './concerto-html';
import { MEDIA_SCHEME } from '../shared/mediaTypes';
import { handleMediaStreamRequest } from './media/media-stream';
import { DEMO_MODE, DEMO_DATA_PATH, DEMO_SHOW_INACTIVE, resolveSharedDataPath } from './constants';
// initAutoUpdater is now used by window-manager.ts (Phase 4 refactoring)
import { checkWslEnvironment } from './utils/wslDetector';
import { setupDeepLinkHandling, flushPendingDeepLink } from './deep-links';
import { startMainRuntimeDiagnostics } from './utils/main-runtime-diagnostics';
// Extracted modules (Phase 1 refactoring)
import { wireProcessListeners } from './process-listeners-wiring';
// Phase 2 refactoring - dependency injection
import {
	createSafeSend,
	isWebContentsAvailable,
	setSafeSendRecipientFilter,
} from './utils/safe-send';
import { capabilitySnapshots, createSnapshotBroadcaster } from './agents/capability-snapshot';
import { discoverAgentModels, setModelsRefreshedBroadcaster } from './agents/model-discovery';
import type {
	createWebServerFactory,
	WebServerFactoryDependencies,
} from './web-server/web-server-factory';
import { getLiveModeController } from './web-server/live-mode';
import { registerBrowserRelayHandlers } from './browser/browser-relay';
import { isHostBrowserPageWindow } from './browser/browser-pages';
import type { DebugPackageDependencies } from './debug-package';
import { requestAutoRunSnapshots } from './debug-package/autorun-snapshots';
// Phase 4 refactoring - app lifecycle
import {
	setupGlobalErrorHandlers,
	createCliWatcher,
	createSettingsWatcher,
	createWindowManager,
	createQuitHandler,
	createGpuWakeRecovery,
	closeCadenzaHudWindow,
	claimDataDirForDesktop,
	type QuitHandler,
} from './app-lifecycle';
// A Cappella's hidden audio host window (created lazily on the first voice
// session, closed here when the Encore Feature is switched off).
import { getACappellaTransport, getVoiceSessionService } from './acappella';
import type { VoiceWidgetState } from '../shared/floatingWidgets';
import { closeAcappellaAudioHostWindow } from './acappella/audio-host-window';
import {
	shutdownACappellaForDisable,
	stopVoiceSessionForWindow,
	syncACappellaAfterExternalSettingsChange,
} from './ipc/handlers/acappella';
import { migrateLegacyLocalModelStorage } from './local-models/storage-migration';
import { hydrateUserLocalModels } from './local-models/user-models';
// Multi-window registry (single source of truth for window<->session ownership)
import { WindowRegistry } from './window-registry';
import { createQuickChatController, closeQuickChatWindow } from './quick-chat';
import {
	createFloatingWidgetWindow,
	type FloatingWidgetController,
} from './floating-widgets/floating-widget-window';
import {
	createFloatingWidgetRelay,
	type FloatingWidgetRelay,
} from './floating-widgets/floating-widget-relay';
import { restoreMediaWindowAtLaunch } from './floating-widgets/media-window-launch';
import {
	FLOATING_WIDGET_IDS,
	FLOATING_WIDGET_SPECS,
	type FloatingWidgetId,
} from '../shared/floatingWidgets';
// Multi-window startup restore: turn the persisted MultiWindowState back into
// window-creation specs (pruning agents that no longer exist).
import { planWindowRestore, pickFocusWindowSpec } from './window-state-persistence';
import type { WindowState as SharedWindowState } from '../shared/window-types';
import { setupAgentRunCapture } from './agent-run/setup-capture-listener';
import { setAgentRunSink } from './agent-run/broadcast';
import { configureSshReachability, forgetHostPeer, noteHostConnection } from './ssh-reachability';
import { readLiftedTo } from '../shared/maestro-lib/agents/lift-pointer';
import { sshRemoteManager } from './ssh-remote-manager';
import { startAgentRunStoreWatcher } from './agent-run/store-watcher';
import { setupAgentRunRecovery } from './agent-run/setup-recovery';
import { createTimeZoneWatcher } from './utils/timezone-watcher';
import { noteSystemSuspend, noteSystemResume } from './utils/sleep-tracker';
import { createWakeStallGuard } from './process-manager/wake-stall-guard';
import { clearGhCache } from './utils/cliDetection';
import { WakaTimeManager } from './wakatime-manager';
import { setWakaTimeManager } from './wakatime-instance';
import { MaestroCliManager } from './maestro-cli-manager';
import {
	createInteractiveReplayController,
	type InteractiveReplayController,
} from './agents/claude-interactive-replay';
import { sampleUsage as sampleClaudeUsage } from './agents/claude-usage-sampler';
import {
	getStoredExplicitConfigDir,
	setSnapshot as setClaudeUsageSnapshot,
} from './stores/claudeUsageStore';
import { rememberQuotaAccounts } from './stores/quotaAccountsStore';
import { getMaestroPBinPath, runStartupUsageSampling } from './agents/claude-usage-startup';
import { UsageRefreshScheduler } from './agents/usage-refresh-scheduler';
import { ClaudeTuiCanary, readClaudeVersion, setClaudeTuiCanary } from './agents/claude-tui-canary';
import { HarnessRulesService, setHarnessRulesService } from './harness-rules/harness-rules-service';
import { setHarnessRulesDir } from '../shared/harness-rules/handoff';
import { HARNESS_RULES_DIR_NAME } from '../shared/harness-rules/contract';
import {
	HARNESS_RULE_UPDATES_DEFAULT,
	HARNESS_RULE_UPDATES_SETTING,
	type HarnessRulesAgentFields,
} from '../shared/harness-rules/status';
import type { ProcessConfig as ProcessSpawnConfig } from './process-manager/types';

// ============================================================================
// Data Directory Configuration (MUST happen before any Store initialization)
// ============================================================================
// Store type definitions are imported from ./stores/types.ts
const isDevelopment = process.env.NODE_ENV === 'development';

// Electron 41 / Chromium 138 forbid ES module imports from `file://` URLs (the
// production entry chunk loads but its `import { ... } from "./..."` statements
// fail with "Failed to fetch dynamically imported module" and the React app
// never mounts). Serve the production renderer through a custom `app://`
// scheme so static and dynamic ES module imports succeed under a normal
// http(s)-style origin.
const RENDERER_SCHEME = 'app';
// Serves pasted conversation images relocated out of maestro-sessions.json by
// the session image store (see src/main/storage/session-image-store.ts). Refs
// look like `maestro-image://store/<sha256>.<ext>` and are loaded directly by
// `<img src>` in the transcript, so the image bytes never re-enter the JSON
// blob or the IPC payload. Registered in dev AND prod so images render in both.
const IMAGE_SCHEME = 'maestro-image';
{
	const privilegedSchemes: Electron.CustomScheme[] = [
		{
			scheme: IMAGE_SCHEME,
			privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
		},
		{
			scheme: CONCERTO_HTML_SCHEME,
			privileges: { standard: true, secure: true },
		},
		// Streams local audio/video into <audio>/<video> in the file preview.
		// `stream: true` keeps range responses flowing chunk-by-chunk instead of
		// buffering, which is what makes seeking a multi-GB video cheap.
		{
			scheme: MEDIA_SCHEME,
			privileges: {
				standard: true,
				secure: true,
				supportFetchAPI: true,
				corsEnabled: true,
				stream: true,
			},
		},
	];
	if (!isDevelopment) {
		privilegedSchemes.push({
			scheme: RENDERER_SCHEME,
			privileges: {
				standard: true,
				secure: true,
				supportFetchAPI: true,
				corsEnabled: true,
				stream: true,
			},
		});
	}
	protocol.registerSchemesAsPrivileged(privilegedSchemes);
}

// Capture the production data path before any modification
// Used for stores that should be shared between dev and prod (e.g., agent configs).
// A demo profile shares nothing: see resolveSharedDataPath.
const productionDataPath = resolveSharedDataPath(app.getPath('userData'));

// Demo mode: use a separate data directory for fresh demos
if (DEMO_MODE) {
	app.setPath('userData', DEMO_DATA_PATH);
	console.log(`[DEMO MODE] Using data directory: ${DEMO_DATA_PATH}`);
}

// Development mode: use a separate data directory to allow running alongside production
// This prevents database lock conflicts (e.g., Service Worker storage)
// Set USE_PROD_DATA=1 to use the production data directory instead (requires closing production app)
if (isDevelopment && !DEMO_MODE && !process.env.USE_PROD_DATA) {
	const devDataPath = path.join(app.getPath('userData'), '..', 'maestro-dev');
	app.setPath('userData', devDataPath);
	console.log(`[DEV MODE] Using data directory: ${devDataPath}`);
} else if (isDevelopment && process.env.USE_PROD_DATA) {
	console.log(`[DEV MODE] Using production data directory: ${app.getPath('userData')}`);
}

// Publish the resolved userData path so shared/cli-server-discovery.ts (used by
// both this main process and the maestro-cli) writes/reads the discovery file
// in the same data directory the app actually uses. Without this, dev and prod
// would clobber each other's cli-server.json at the hardcoded platform default.
process.env.MAESTRO_USER_DATA = app.getPath('userData');

// Take the data directory before any store is written. A headless runtime (a TUI
// hosting in process, or a detached host) is the only writer while it runs; the
// desktop loading its stores on top of one would overwrite its changes (CO-5).
// Store setup below writes at module load, so this has to come first.
const dataDirClaim = claimDataDirForDesktop(app.getPath('userData'), {
	onLost: (reason) => logger.warn(`Data directory lock lost: ${reason}`, 'DataDirGuard'),
});
if (dataDirClaim.outcome === 'blocked') {
	// showErrorBox is safe before the app is ready.
	dialog.showErrorBox(dataDirClaim.title, dataDirClaim.message);
	app.exit(0);
	// app.exit() is not guaranteed to stop this module before the store setup below.
	process.exit(0);
} else if (dataDirClaim.outcome === 'proceed') {
	logger.info(`Data directory lock not taken: ${dataDirClaim.reason}`, 'DataDirGuard');
}
const releaseDataDirLock = dataDirClaim.outcome === 'claimed' ? dataDirClaim.release : undefined;

// ============================================================================
// Store Initialization (after userData path is configured)
// ============================================================================
// All stores are initialized via initializeStores() from ./stores module

const { syncPath, bootstrapStore } = initializeStores({ productionDataPath });

// Point the session image store at the sync path so pasted conversation images
// live alongside the sessions file (in <syncPath>/session-images/) rather than
// inline as base64 inside maestro-sessions.json.
configureImageStore(syncPath);

// Get early settings before Sentry init (for crash reporting and GPU acceleration),
// reusing the already-initialized settingsStore instead of opening a duplicate Store.
const store = getSettingsStore();
const { crashReportingEnabled, disableGpuAcceleration, useNativeTitleBar, autoHideMenuBar } =
	getEarlySettings(syncPath, store);

// Disable GPU hardware acceleration if user has opted out or in WSL environment
// Must be called before app.ready event
// In WSL, GPU acceleration is auto-disabled due to EGL/GPU process crash issues
if (disableGpuAcceleration) {
	app.disableHardwareAcceleration();
	console.log('[STARTUP] GPU hardware acceleration disabled');
}

// Generate installation ID on first run (one-time generation)
// This creates a unique identifier per Maestro installation for telemetry differentiation
nativeCurrentTurns.setEnabled(isEncoreFeatureEnabled(store, 'pianola'));
let installationId = store.get('installationId');
// An installationId already on disk means this settings store existed before
// this boot, i.e. the app has launched before. Record that once, permanently -
// it is how the renderer tells a returning user who deleted every agent from a
// genuinely new install (sessions.length alone reads both as "new").
if (installationId && !store.get('hasPriorInstallation')) {
	store.set('hasPriorInstallation', true);
}
if (!installationId) {
	installationId = crypto.randomUUID();
	store.set('installationId', installationId);
	logger.info('Generated new installation ID', 'Startup', { installationId });
}

// Run one-shot settings-store migrations (idempotent - each migration owns
// its own marker). Mirrors the installation-ID generator above as the
// canonical "first thing we do after the settings store is up" hook.
runSettingsMigrations(store);

// Initialize WakaTime heartbeat manager
const wakatimeManager = new WakaTimeManager(store, app.getVersion());
// Publish it so Cue (which spawns agents outside the ProcessManager) shares
// this instance's debounce and CLI-install state instead of making its own.
setWakaTimeManager(wakatimeManager);
const maestroCliManager = new MaestroCliManager();

// Repair an AppImage-installed shim when an update renamed the AppImage, or
// when an older build recorded a /tmp/.mount_* path that is gone. Fire and
// forget: the shim is marker-guarded, and a failed repair must not block startup.
void maestroCliManager.healAppImageShim();

// Auto-install WakaTime CLI on startup if enabled
if (store.get('wakatimeEnabled', false)) {
	wakatimeManager.ensureCliInstalled();
}

// Auto-install WakaTime CLI when user enables the feature
store.onDidChange('wakatimeEnabled', (newValue) => {
	if (newValue === true) {
		wakatimeManager.ensureCliInstalled();
	}
});

// Initialize Sentry for crash reporting (dynamic import to avoid module-load-time errors)
// Only enable in production - skip during development to avoid noise from hot-reload artifacts
// The dynamic import is necessary because @sentry/electron accesses electron.app at module load time
// which fails if the module is imported before app.whenReady() in some Node/Electron version combinations
//
// The DSN is NOT in source. It comes from dist/build-provenance.json, injected at
// package time from a CI secret, so a build from source has no DSN and this block is
// skipped entirely: the build reports nowhere. That is what keeps fork builds out of
// our Sentry project, and equally keeps fork users' telemetry out of it. Full
// rationale in src/shared/buildProvenance.ts.
const buildProvenance = getBuildProvenance();
if (crashReportingEnabled && !isDevelopment && !buildProvenance.sentryDsn) {
	logger.info(
		'Crash reporting is off: this build carries no Sentry DSN. Set MAESTRO_SENTRY_DSN to report to your own Sentry project.',
		'Startup'
	);
}
if (crashReportingEnabled && !isDevelopment && buildProvenance.sentryDsn) {
	const sentryDsn = buildProvenance.sentryDsn;
	import('@sentry/electron/main')
		.then(({ init, setTags, IPCMode }) => {
			const version = app.getVersion();
			init({
				dsn: sentryDsn,
				// Identify the install (a random GUID, never anything about the person)
				// on the scope from the first event, rather than tagging it after init.
				// `user.id` is what Sentry's Users column, "users affected" alert
				// conditions, and crash-free-user rates count; without it every issue
				// read "Users 0". The tags ride `initialScope` for the same reason: an
				// event captured before the post-init `setTag` calls ran used to miss
				// them, and a minidump found on the next launch reads this persisted
				// scope.
				initialScope: {
					user: sentryUserForInstallation(installationId),
					tags: {
						installationId,
						// Release channel (rc vs stable): RC builds use a -RC suffix
						// (e.g., 0.16.1-RC), stable builds use plain semver.
						channel: version.includes('-RC') ? 'rc' : 'stable',
						// Distinguish our own release builds from a fork that supplied its
						// own DSN. Only official builds should ever reach the
						// smash-labs/maestro project, so an `unofficial` event there means
						// the provenance gate has a hole in it.
						build: buildProvenance.official ? 'official' : 'unofficial',
					},
				},
				// Set release version for better debugging
				release: app.getVersion(),
				// Use Classic IPC mode to avoid "sentry-ipc:// URL scheme not supported" errors
				// See: https://github.com/getsentry/sentry-electron/issues/661
				ipcMode: IPCMode.Classic,
				// Only send errors, not performance data
				tracesSampleRate: 0,
				// PERF: drop console breadcrumbs. Sentry's default Breadcrumbs
				// integration wraps every console.* to capture a breadcrumb, and a
				// field trace showed that wrapper (addConsoleBreadcrumb) as the single
				// largest JS CPU consumer. Our logger console.*s on every info+ entry,
				// so this taxed every log line. Console output is still retained via the
				// logger, file logs, and the LogViewer; crash reporting is unaffected.
				beforeBreadcrumb(breadcrumb) {
					return breadcrumb.category === 'console' ? null : breadcrumb;
				},
				// Filter out sensitive data + unfixable OS / Chromium / user-env noise.
				// See src/shared/sentryFilters.ts for the full classification.
				beforeSend(event) {
					if (shouldDropSentryEvent(event)) {
						return null;
					}
					if (event.user) {
						delete event.user.ip_address;
						delete event.user.email;
					}
					// One issue per process type for V8 OOMs, not one per failing
					// allocation site. See src/shared/sentryGrouping.ts. The tag lets one
					// search find every OOM across those per-process issues.
					const oomFingerprint = v8OomFingerprint(event);
					if (oomFingerprint) {
						event.fingerprint = oomFingerprint;
						event.tags = { ...event.tags, 'native.crash': 'v8-oom' };
					}
					return event;
				},
			});
			// Auto Run / agent context recorded before Sentry finished loading, and
			// every change after it (see setSentryScopeTags).
			attachSentryScopeTags({ setTags });

			// Start memory monitoring for crash diagnostics (MAESTRO-5A/4Y)
			// Records breadcrumbs with memory state every minute, warns above 1GB heap
			import('./utils/sentry')
				.then(({ startMemoryMonitoring }) => {
					startMemoryMonitoring(1024, 60000);
				})
				.catch((err) => {
					logger.warn('Failed to start memory monitoring', 'Startup', { error: String(err) });
				});
			// Tag the scope with the main heap so a main-process OOM minidump says
			// how much it was carrying when it died (#1862). Agent and Auto Run
			// counts are written on change instead (see setSentryScopeTags).
			import('./utils/heap-guard')
				.then(({ startCrashContextSampling }) => {
					startCrashContextSampling();
				})
				.catch((err) => {
					logger.warn('Failed to start crash context sampling', 'Startup', {
						error: String(err),
					});
				});
		})
		.catch((err) => {
			logger.warn('Failed to initialize Sentry', 'Startup', { error: String(err) });
		});
}

// Create local references to stores for use throughout this module
// These are convenience variables - the actual stores are managed by ./stores module
const sessionsStore = getSessionsStore();

// Crash-report context: which agent types are configured and what background
// work is in flight. Both are only counts and agent TYPE ids (never names,
// paths, or prompts) and are pushed to the Sentry scope only when they change,
// so an event costs nothing extra. The inventory is refreshed by the sessions
// persistence handlers; the work context follows the power manager's block
// reasons, which every Auto Run, agent turn, Cue run, and group chat round
// registers whether or not sleep prevention is enabled.
noteSentryAgentInventory(sessionsStore.get('sessions', []));
noteSentryWorkReasons(powerManager.getStatus().reasons);
powerManager.onReasonsChanged(noteSentryWorkReasons);
const groupsStore = getGroupsStore();
const agentConfigsStore = getAgentConfigsStore();
const agentCapabilitiesStore = getAgentCapabilitiesStore();
const windowStateStore = getWindowStateStore();
const claudeSessionOriginsStore = getClaudeSessionOriginsStore();
const agentSessionOriginsStore = getAgentSessionOriginsStore();

const { getAgentConfigForAgent, getCustomEnvVarsForAgent } =
	createAgentConfigLookup(agentConfigsStore);

// Note: History storage is now handled by HistoryManager which uses per-session files
// in the history/ directory. The legacy maestro-history.json file is migrated automatically.
// See src/main/history-manager.ts for details.

let mainWindow: BrowserWindow | null = null;
let cancelDeferredStartup: (() => void) | null = null;
let deferredProbeTimer: NodeJS.Timeout | null = null;
let processManager: ProcessManager | null = null;
let webServer: WebServer | null = null;
let agentDetector: AgentDetector | null = null;
let cueEngine: CueEngine | null = null;
let ensureCueEngineFactory: (() => CueEngine) | null = null;
function getOrCreateCueEngine(): CueEngine | null {
	if (cueEngine) return cueEngine;
	if (ensureCueEngineFactory) {
		cueEngine = ensureCueEngineFactory();
		return cueEngine;
	}
	return null;
}
let pianolaSupervisor: PianolaSupervisor | null = null;
let pianolaRelearnScheduler: PianolaRelearnScheduler | null = null;
let pianolaMemoryHost: PianolaMemoryHost | null = null;
let ensurePianolaLifecycle: (() => void) | null = null;
let pluginManager: PluginManager | null = null;
let pluginStartupToken: object = {};
let pluginScheduler: PluginSchedulerHost | null = null;
let pluginSandboxHost: PluginSandboxHost | null = null;
let pluginGroupingRegistry: PluginGroupingRegistry | null = null;
let pluginBackgroundSupervisor: PluginBackgroundSupervisor | null = null;
let pluginAuthStore: AuthorizationStore | null = null;
let pluginEventBus: PluginEventBusImpl | null = null;
// Host-only receipt implementation, assigned during IPC bootstrap.
let releaseQueueItemInPersistence: ReleaseQueueItem | null = null;
let confirmQueueItemInPersistence: ConfirmQueueItem | null = null;
// Set by registerPersistenceHandlers (in setupIpcHandlers). Lets the plugin
// focus verbs record into the persistence layer's `session.activated` dedupe so
// the two emit paths never desync. Null before IPC setup / when unavailable.
let noteSessionActivatedInPersistence: ((sessionId: string) => void) | null = null;
let usageRefreshScheduler: UsageRefreshScheduler | null = null;
let claudeTuiCanary: ClaudeTuiCanary | null = null;
let harnessRulesService: HarnessRulesService | null = null;
let interactiveReplayController: InteractiveReplayController<ProcessSpawnConfig> | null = null;

// Create safeSend with dependency injection (Phase 2 refactoring).
// Broadcasts to EVERY open window, not just the primary one - see the
// MULTI-WINDOW INVARIANT in safe-send.ts. Renderers filter agent-scoped
// process:* events to the agents they own.
const safeSend = createSafeSend(() => BrowserWindow.getAllWindows());

// Hydrate capability snapshots from disk and wire IPC broadcaster so the
// renderer status pills update live as detection / spawn-error events fire.
capabilitySnapshots.init(agentCapabilitiesStore, createSnapshotBroadcaster(safeSend));

// A forced model discovery pushes the fresh list to every open model picker.
setModelsRefreshedBroadcaster(safeSend);

/**
 * Whether an agent on this machine runs on the Maestro host behind `peerId` (a hosted agent, with
 * hosted agents on). The one predicate the host outage and the mirror's redial pace both read.
 */
const hostsAgentsOn = (peerId: string, remoteId: string): boolean => {
	// The Federation gate's own rule: on only with the default-off migration's marker written.
	if (!hostingSettingOf(store).isOn()) return false;
	const sessions = sessionsStore.get('sessions', []) as Array<{ liftedTo?: unknown }>;
	return sessions.some((session) => {
		const pointer = readLiftedTo(session?.liftedTo);
		return pointer?.stationRemoteId
			? pointer.stationRemoteId === remoteId
			: pointer?.peer === peerId;
	});
};

// One dialog per unreachable SSH remote, in every window and web client, fed by
// every path that runs ssh (agent turns, remote-fs, remote git, shell commands).
configureSshReachability({
	resolveRemote: getSshRemoteById,
	probe: (remote) => sshRemoteManager.probeReachability(remote),
	emit: (event) => safeSend('ssh-remote:reachability', event),
	hasLiveTransport: (remoteId) =>
		federationModule?.getPeerMirrorService()?.isRemoteConnected(remoteId) ?? false,
	// A hosted agent's host that stops answering is an outage of its remote, told through the
	// same dialog. Only a host one of this machine's agents runs on counts.
	hostsAgents: hostsAgentsOn,
	reconnectHost: async (remoteId) => {
		const result = await federationModule?.getPeerMirrorService()?.reconnectRemote(remoteId);
		return result?.ok ?? false;
	},
});

// Create CLI activity watcher with dependency injection (Phase 4 refactoring)
const cliWatcher = createCliWatcher({
	getMainWindow: () => mainWindow,
	getUserDataPath: () => app.getPath('userData'),
});

// Watch for the laptop crossing timezones. Chromium refreshes its renderers on
// an OS timezone change but leaves the main process's V8 date cache stale, so
// without this every local-time Cue schedule would keep firing on the old wall
// clock until the app restarted.
const timeZoneWatcher = createTimeZoneWatcher({
	onChange: ({ previousZone, zone }) => {
		if (!cueEngine?.isEnabled()) return;
		try {
			cueEngine.handleTimeZoneChange(previousZone, zone);
		} catch (err) {
			logger.error(`Cue handleTimeZoneChange failed: ${err}`, 'TimeZone');
			void captureException(err, { operation: 'cue.handleTimeZoneChange' });
		}
	},
	onLog: (level, message) => {
		if (level === 'warn') logger.warn(message, 'TimeZone');
		else logger.info(message, 'TimeZone');
	},
});

// Create settings file watcher for external changes (e.g., from maestro-cli)
const settingsWatcher = createSettingsWatcher({
	// Broadcast to EVERY open window so a settings change (from maestro-cli or
	// another Maestro window) reloads in all of them - not just the main window.
	getBroadcastWindows: () => BrowserWindow.getAllWindows(),
	getSettingsPath: () => syncPath,
	getAgentConfigsPath: () => productionDataPath,
	onSettingsChangedExternally: () => {
		// Re-apply settings the MAIN process acts on. Without this, a CLI write
		// updates the file and the renderer while the main process keeps running
		// on the value it read at startup - for sleep prevention that means the
		// OS power assertion stays held after the user has turned the feature off.
		const enabled = store.get('preventSleepEnabled') === true;
		if (enabled !== powerManager.isEnabled()) {
			powerManager.setEnabled(enabled);
		}
		const keepDisplayAwake = store.get('preventDisplaySleepEnabled') === true;
		if (keepDisplayAwake !== powerManager.isKeepingDisplayAwake()) {
			powerManager.setKeepDisplayAwake(keepDisplayAwake);
		}
		// A CLI or hand write can repoint ghPath without going through
		// settings:set, which is where the cache is otherwise invalidated. The
		// clear is unconditional because the previous value is not available
		// here, and the only cost of an unnecessary one is a single `which`.
		clearGhCache();
		// `maestro-cli models assign semantic-search ...` and `settings set
		// semanticIndexCue ...` edit the file directly. A no-op unless one of
		// those two actually moved.
		refreshSemanticIndexer();
		// `maestro-cli models assign model-routing ...` moves the embedding router
		// to another model, or off. A no-op unless that assignment moved.
		refreshModelRouting();
		// `maestro-cli settings set acappella...` and `voice wake-phrase` edit the
		// A Cappella blob in the file. The always-on wake word and the voice
		// hotkeys follow the store's change event, which an outside write never
		// fires, so they are re-read here.
		syncACappellaAfterExternalSettingsChange();
		// `maestro-cli settings set federationHostedAgents ...` writes the file directly: start or
		// stop Federation now, not at the next launch.
		settleHostingAfterExternalChange();
	},
	onAgentConfigsChangedExternally: () => {
		// A provider's custom binary set outside the Settings UI (maestro-cli
		// `settings agent set <provider> customPath`) must reach the detector, or
		// every spawn that takes `agent.path` keeps running the old binary until a
		// restart. The Settings setter applies it the same way.
		const customPaths = customPathsFromAgentConfigs(agentConfigsStore.get('configs', {}));
		if (
			agentDetector &&
			canonicalJson(agentDetector.getCustomPaths()) !== canonicalJson(customPaths)
		) {
			agentDetector.setCustomPaths(customPaths);
			logger.info('Reloaded custom agent paths after an outside change', 'SettingsWatcher');
		}
	},
});

// Fallback must match DEFAULT_START_PORT in scripts/dev-port.mjs. Never 5173
// (Vite's default) - sharing it lets an agent-built dev server hijack the port
// and replace the whole app window. See scripts/dev-port.mjs for the rationale.
const devServerPort = process.env.VITE_PORT ? parseInt(process.env.VITE_PORT, 10) : 17173;
const devServerUrl = `http://localhost:${devServerPort}`;

// Forward declaration: quitHandler is constructed after the window, but the
// window manager needs a lazy reference so the auto-updater install path can
// bypass the busy-agent quit confirmation gate (otherwise on Windows the
// installer is orphaned by before-quit preventDefault).
let quitHandler: QuitHandler | null = null;

// Registry that tracks every BrowserWindow and which agents (sessions) live in
// each - the single source of truth for window<->session ownership. The object
// is constructed here (it has no app-ready dependencies); it stays empty until
// the primary window registers itself as `isMain` when createWindow() runs on
// app-ready, and secondary windows register via createSecondaryWindow.
const windowRegistry = new WindowRegistry();
// Agent lifecycle deltas go to app windows only: feature windows and offscreen
// browser pages never mount the listener, and every send clones the payload.
setSessionLifecycleRecipientFilter(
	(window) => !isHostBrowserPageWindow(window) && !windowRegistry.isFeatureWindow(window)
);
// Offscreen host browser pages never subscribe to any Maestro IPC channel.
// UI feature windows (Quick Chat, Cadenza HUD, Floating Widgets) only subscribe
// to settings/theme/plugin-contribution/dataview invalidation broadcasts via
// useWindowSettingsSync, useResolvedTheme, and useMarkdownDataview - never
// high-volume app channels like process:data, stats:updated, or history changes.
const FEATURE_WINDOW_ALLOWED_CHANNELS = new Set<string>([
	'settings:externalChange',
	'plugins:changed',
	'dataview:changed',
]);
setSafeSendRecipientFilter((window, channel) => {
	if (isHostBrowserPageWindow(window)) return false;
	if (windowRegistry.isFeatureWindow(window)) {
		return FEATURE_WINDOW_ALLOWED_CHANNELS.has(channel) || channel.startsWith('theme:');
	}
	return true;
});
const getWindowForSession = (sessionId: string): BrowserWindow | null => {
	const ownerId = windowRegistry.getWindowForSession(sessionId);
	const owner = ownerId ? windowRegistry.get(ownerId) : windowRegistry.getPrimary();
	return owner?.browserWindow ?? mainWindow;
};

// Shared by the main window and the cadenza HUD window (which reuses the same
// preload + renderer bundle, loaded with `?cadenzaHud`).
const preloadPath = path.join(__dirname, 'preload.js');
const rendererProductionUrl = `${RENDERER_SCHEME}://app/index.html`;

// Create window manager with dependency injection (Phase 4 refactoring)
const windowManager = createWindowManager({
	windowStateStore,
	isDevelopment,
	preloadPath,
	rendererProductionUrl,
	devServerUrl: devServerUrl,
	useNativeTitleBar,
	autoHideMenuBar,
	getConfirmQuit: () => quitHandler?.confirmQuit,
	// Multi-window wiring: the manager registers the primary as `isMain` and every
	// secondary window it builds. `getIsQuitting` lets a closing secondary skip
	// registry churn once a quit is already in flight (the registry dies with the
	// process anyway). `settingsStore` is threaded for the per-window panel/session
	// persistence later phases consume.
	windowRegistry,
	settingsStore: store,
	getIsQuitting: () => quitHandler?.isQuitConfirmed() ?? false,
	showInactive: DEMO_SHOW_INACTIVE,
});

// Deps shared by every cadenza HUD window operation (the HUD reuses the main
// preload + renderer bundle, loaded with `?cadenzaHud`).
const cadenzaHudDeps = {
	isDevelopment,
	preloadPath,
	rendererProductionUrl,
	devServerUrl,
	windowRegistry,
};

// Same shape, different boot query: A Cappella's hidden audio host loads the
// renderer bundle with `?acappellaAudio`. Nothing is created here - the window
// is built on the first voice session start.
const acappellaAudioHostDeps = {
	isDevelopment,
	preloadPath,
	rendererProductionUrl,
	devServerUrl,
	windowRegistry,
};

// See src/main/cadenza-bridge/ and src/main/plugin-host-view-bridge/ for what
// each of these does (Phase 5 refactoring).
const { deliverCadenza } = createCadenzaDelivery({
	getMainWindow: () => mainWindow,
	sessionsStore,
	settingsStore: store,
	cadenzaHudDeps,
});
const { arePluginHostViewsEnabled, pluginHostViews } = createPluginHostViewBridge({
	getMainWindow: () => mainWindow,
	getPluginManager: () => pluginManager,
	settingsStore: store,
	deliverCadenza,
});
registerCadenzaIpcHandlers({ getMainWindow: () => mainWindow, settingsStore: store });

// Disabling either side of the bridge purges any live views immediately. If both
// are enabled after a flag change, re-sync static data without asking a renderer
// read path to refresh plugin discovery.
// (Stopping the community-plugin runtime when `plugins` turns off is the
// plugins hook of the Encore lifecycle below.)
store.onDidChange('encoreFeatures', (encoreFeatures) => {
	const resolvedEncore = resolveEncoreFeatures(encoreFeatures);
	nativeCurrentTurns.setEnabled(resolvedEncore.pianola);
	if (resolvedEncore.pianola) {
		ensurePianolaLifecycle?.();
	}
	pianolaMemoryHost?.reconcile();
	if (!resolvedEncore.concerto) closeCadenzaHudWindow();
	// Switching A Cappella off releases the microphone immediately rather than at
	// quit: a hidden window holding an open capture device is exactly the thing a
	// user turning the feature off is asking to be rid of.
	if (resolvedEncore.aCappella) {
		getACappellaTransport()?.syncFeatureEnabled();
	} else {
		floatingWidgetControllers['acappella-voice'].close();
		// The full stand-down: session, audio bridge, inference pipeline, Bonjour
		// advert, and every connected device. Awaited only for its own ordering -
		// the window is closed after it, because the bridge stops capture through
		// the window it is about to lose, and closing first would leave the pipeline
		// counting frames from a device nobody owns any more.
		void shutdownACappellaForDisable().finally(() => closeAcappellaAudioHostWindow());
	}
	// A switched-off Throughput Gauge leaves no widget window behind.
	if (!resolvedEncore.throughputGauge) {
		floatingWidgetControllers['throughput-gauge'].close();
	}
	// Feature changes also invalidate cached settings guests, including changes
	// made outside this renderer. Reads remain pure; do not refresh discovery.
	try {
		mainWindow?.webContents.send(
			'plugins:changed',
			undefined,
			pluginManager?.getContributions().panels.map((panel) => panel.id) ?? []
		);
	} catch {
		// Renderer may be gone during shutdown.
	}
	if (!arePluginHostViewsEnabled()) {
		pluginHostViews.purgeAll();
		return;
	}
	pluginHostViews.sync();
});

// Every Encore Feature's background services follow its flag through ONE path:
// this store change, which the Extensions toggle, `maestro-cli encore
// enable|disable` (a plain set_setting that never reaches the first-party
// bridge), and an external settings edit all produce. A flag that turns off
// stops the feature's watchers, timers, sockets, and child processes; one that
// turns on starts them. The hooks are bound at app-ready, where the services
// exist, and are the same objects the first-party bridges hold. See
// src/main/encore-feature-lifecycle.ts.
const encoreLifecycle = createEncoreFeatureLifecycle({
	onError: (flag, phase, error) => {
		void captureException(error, { operation: `encore:${flag}:${phase}` });
		logger.error(`Encore feature "${flag}" failed to ${phase}: ${String(error)}`, 'Encore');
	},
});
store.onDidChange('encoreFeatures', (value) => encoreLifecycle.apply(value));

// Collectors for a support (debug) package. One object shared by the debug and
// feedback IPC handlers and the CLI bridge, so every path builds the same zip.
// Getters resolve the live instances at package time, not whatever existed here.
// The Auto Run section asks every app window, since each holds its own runs.
const debugPackageDeps: DebugPackageDependencies = {
	getAgentDetector: () => agentDetector,
	getProcessManager: () => processManager,
	getWebServer: () => webServer,
	settingsStore: store,
	sessionsStore,
	groupsStore,
	bootstrapStore,
	requestAutoRunSnapshots: () =>
		requestAutoRunSnapshots(windowRegistry.getAppWindows(), {
			ownerOf: (sessionId) => windowRegistry.getWindowForSession(sessionId),
		}),
};

// Quick Chat: the hotkey-summoned floating chat window. Its IPC handlers and
// hotkey register at app-ready (see quickChatController.init below).
const quickChatController = createQuickChatController({
	settingsStore: store,
	windowDeps: {
		isDevelopment,
		preloadPath,
		rendererProductionUrl,
		devServerUrl,
		windowRegistry,
		// Per-device, like every other window's bounds.
		boundsStore: {
			get: () => windowStateStore.get('quickChat'),
			set: (bounds) => windowStateStore.set('quickChat', bounds),
		},
		// A voice session bound to Quick Chat has this window as its only surface,
		// so putting the window away ends it.
		onHidden: (windowId) => void stopVoiceSessionForWindow(windowId, 'hidden'),
	},
	getMainWindow: () => mainWindow,
	getWindowForSession,
});

// Floating widgets: always-on-top desktop windows for the throughput gauge and
// the media player (see Plans/floating-widgets.md). One controller per widget,
// with the same window deps as Quick Chat; the relay carries state and commands
// between each widget and the window that owns it. IPC registers at app-ready
// (see floatingWidgetRelay.init below).
const floatingWidgetControllers = Object.fromEntries(
	FLOATING_WIDGET_IDS.map((id) => [
		id,
		createFloatingWidgetWindow(FLOATING_WIDGET_SPECS[id], {
			isDevelopment,
			preloadPath,
			rendererProductionUrl,
			devServerUrl,
			windowRegistry,
			// Per-device, like every other window's bounds.
			boundsStore: {
				get: () => windowStateStore.get('floatingWidgets')?.[id],
				set: (bounds) =>
					windowStateStore.set('floatingWidgets', {
						...windowStateStore.get('floatingWidgets'),
						[id]: bounds,
					}),
			},
			// The gauge is an Encore Feature: while it is off, its window never exists.
			isEnabled:
				id === 'throughput-gauge'
					? () => isEncoreFeatureEnabled(store, 'throughputGauge')
					: id === 'acappella-voice'
						? () => isEncoreFeatureEnabled(store, 'aCappella')
						: undefined,
		}),
	])
) as Record<FloatingWidgetId, FloatingWidgetController>;

const floatingWidgetRelay: FloatingWidgetRelay = createFloatingWidgetRelay({
	controllers: floatingWidgetControllers,
	// The gauge's rate engine runs in the primary app window; the media player
	// owns its media element in its own window.
	getAuthorityWindow: floatingWidgetRelayAuthority,
	canPublishState: (id, senderId) =>
		id !== 'acappella-voice' || floatingWidgetRelayAuthority(id)?.webContents.id === senderId,
	canControlVisibility: (id, senderId) => {
		if (id !== 'acappella-voice') return true;
		const published = floatingWidgetRelay.getState(id) as VoiceWidgetState | null;
		const ownerId = published?.session.windowId;
		const owner = (ownerId ? windowRegistry.get(ownerId) : null) ?? windowRegistry.getPrimary();
		return owner?.browserWindow.webContents.id === senderId;
	},
	getAllWindows: () => BrowserWindow.getAllWindows(),
});

function floatingWidgetRelayAuthority(id: FloatingWidgetId): BrowserWindow | null {
	if (id === 'acappella-voice') {
		// The protocol lives in main; HUD preferences and focus belong to the
		// originating app window. Retain that owner after the service goes idle.
		const published = floatingWidgetRelay.getState(id) as VoiceWidgetState | null;
		const ownerId = getVoiceSessionService()?.getSnapshot().windowId ?? published?.session.windowId;
		return (
			(ownerId ? windowRegistry.get(ownerId)?.browserWindow : null) ??
			windowRegistry.getPrimary()?.browserWindow ??
			mainWindow
		);
	}
	return id === 'throughput-gauge'
		? (windowRegistry.getPrimary()?.browserWindow ?? mainWindow)
		: floatingWidgetControllers[id].getWindow();
}

// Closing the originating app window also retires its HUD. The existing
// registry bootstrap stops the voice session and releases its microphone.
windowRegistry.onChange((change) => {
	if (change.type !== 'removed') return;
	const published = floatingWidgetRelay.getState('acappella-voice') as VoiceWidgetState | null;
	if (published?.session.windowId === change.windowId) {
		floatingWidgetControllers['acappella-voice'].close();
	}
});

function closeFloatingWidgetWindows(): void {
	for (const controller of Object.values(floatingWidgetControllers)) controller.close();
}

// What a CLI or web caller is told when it asks a switched-off Cue to act.
const CUE_DISABLED_MESSAGE =
	'Maestro Cue is turned off. Run `maestro-cli encore enable cue` first.';

// Lazy web-server factory: keeps WebServer + Fastify + Ajv + Pino off cold boot
// until ensureCliServer / live-mode actually creates the server after renderer load.
const webServerFactoryDeps: WebServerFactoryDependencies = {
	releaseQueueItem: (...args) => {
		if (!releaseQueueItemInPersistence)
			return Promise.reject(new Error('DispatchQueueDrainUnavailable'));
		return releaseQueueItemInPersistence(...args);
	},
	confirmQueueItem: (request) =>
		confirmQueueItemInPersistence?.(request) ??
		Promise.resolve({ durable: false, reason: 'store-unavailable' }),
	settingsStore: store,
	sessionsStore,
	groupsStore,
	getDebugPackageDeps: () => debugPackageDeps,
	getMainWindow: () => mainWindow,
	getWindowForSession,
	deliverCadenza,
	getProcessManager: () => processManager,
	getCueEngine: () => getOrCreateCueEngine(),
	// Cue writes refuse while Maestro Cue is off (the IPC handlers do the same),
	// so `maestro-cli cue trigger|enable|disable` cannot act on a disabled
	// feature. The web handler reports the thrown message to the caller.
	triggerCueSubscription: (subscriptionName, prompt, sourceAgentId) => {
		requireEncoreFeature(store, 'maestroCue', CUE_DISABLED_MESSAGE);
		if (!cueEngine) return false;
		return cueEngine.triggerSubscription(subscriptionName, prompt, sourceAgentId);
	},
	getCueStatus: () => ({
		enabled: cueEngine?.isEnabled() ?? false,
		leaseBlockedReason: cueEngine?.getLeaseBlockedReason() ?? null,
	}),
	getCueGraphData: () => {
		if (!cueEngine) return [];
		return cueEngine.getGraphData();
	},
	setCueSubscriptionEnabled: async (subscriptionId, enabled) => {
		requireEncoreFeature(store, 'maestroCue', CUE_DISABLED_MESSAGE);
		if (!cueEngine) return false;
		return cueEngine.setSubscriptionEnabled(subscriptionId, enabled);
	},
	setCueSubscriptionGate: async (subscriptionId, gate) => {
		if (!cueEngine) return { ok: false, error: 'The Cue engine is not running.' };
		return cueEngine.setSubscriptionGate(subscriptionId, gate);
	},
	setCueSubscriptionInjectionScreen: async (subscriptionId, setting) => {
		if (!cueEngine) return { ok: false, error: 'The Cue engine is not running.' };
		return cueEngine.setSubscriptionInjectionScreen(subscriptionId, setting);
	},
	getCueActivityLog: () => {
		if (!cueEngine) return [];
		return cueEngine.getActivityLog();
	},
	getCueSubscriptionTriggerStats,
	getCueFailureStreaks: () => {
		if (!cueEngine) return [];
		return cueEngine.getFailureStreaks();
	},
	addGroupChatParticipant: async (chatId, agentId) => {
		try {
			const { participant, alreadyMember } = await addParticipantByAgentId(chatId, agentId);
			return { success: true, participantName: participant.name, alreadyMember };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			// Expected refusals (unknown chat or agent, inactive moderator) go back
			// to the caller as text. Anything else is a bug: report it as well.
			const expected = [
				'Group chat not found',
				'No agent with ID',
				'is a terminal agent',
				'Moderator must be active',
			].some((fragment) => message.includes(fragment));
			if (!expected) {
				void captureException(error, { operation: 'groupChat:addParticipantByAgentId', chatId });
			}
			return { success: false, error: message };
		}
	},
};

let _createWebServer: ReturnType<typeof createWebServerFactory> | null = null;
const createWebServer: ReturnType<typeof createWebServerFactory> = (options) => {
	if (!_createWebServer) {
		const { createWebServerFactory: loadWebServerFactory } =
			require('./web-server/web-server-factory') as typeof import('./web-server/web-server-factory');
		_createWebServer = loadWebServerFactory(webServerFactoryDeps);
	}
	return _createWebServer(options);
};

// createWindow is now handled by windowManager (Phase 4 refactoring)
// The window manager creates and configures the BrowserWindow with:
// - Window state persistence (position, size, maximized/fullscreen)
// - DevTools installation in development
// - Auto-updater initialization in production
function createWindow(options?: { sessionIds?: string[]; bounds?: Partial<SharedWindowState> }) {
	mainWindow = windowManager.createWindow(options);
	// The plugin registry may have discovered static views before the renderer
	// existed. Re-forward host-owned data after every renderer load/reload.
	mainWindow.webContents.on('did-finish-load', () => pluginHostViews.replay());
	// Handle closed event to clear the reference
	mainWindow.on('closed', () => {
		mainWindow = null;
		// The cadenza HUD isn't an OS child of the main window (so card clicks
		// can't steal focus), so tear it down explicitly when Maestro closes.
		// It deliberately stays visible while Maestro is merely minimized - the
		// whole point of a HUD is to watch things while working in other apps.
		closeCadenzaHudWindow();
		// Same for Quick Chat: it is a feature window, not a reason to keep running.
		closeQuickChatWindow();
		closeFloatingWidgetWindows();

		// The primary window is the app's anchor: it owns the auto-updater, the
		// global hotkey, the deep-link target, and the quit-confirmation surface.
		// When it closes while secondary windows are still open (multi-window),
		// those windows are orphaned, so quit the whole app. app.quit() routes
		// through the existing quit handler, preserving the updater/confirmation
		// flow. When the primary is the LAST window, we defer to
		// 'window-all-closed' instead (macOS stays alive for dock relaunch), and
		// we skip if a quit is already in flight to avoid re-entrancy.
		// Offscreen browser pages are workloads, not secondary application windows,
		// and feature windows (HUD, Quick Chat, floating widgets) are not either.
		const otherWindowsOpen = BrowserWindow.getAllWindows().some(
			(window) => !isHostBrowserPageWindow(window) && !windowRegistry.isFeatureWindow(window)
		);
		if (otherWindowsOpen && !quitHandler?.isQuitConfirmed()) {
			logger.info('Primary window closed with secondary windows open, quitting app', 'Window');
			app.quit();
		}
	});

	// The main process owns AI tab turns across a renderer reload, and session
	// restoration reattaches to them. Stop only what the crashed renderer owned:
	// terminal PTYs, Auto Run tasks and synopses (see rendererCrashCleanup.ts).
	mainWindow.webContents.on('render-process-gone', () => {
		if (!processManager) return;
		for (const proc of processManager.getAll()) {
			if (isRetiredOnRendererCrash(proc)) processManager.kill(proc.sessionId, { sync: true });
		}
	});
}

/**
 * Restore the saved multi-window layout on startup.
 *
 * Reads the persisted `MultiWindowState`, drops any owned agents that no longer
 * exist, then recreates each saved window with its bounds and agent assignments
 * through the window manager - the primary via {@link createWindow} (which
 * anchors `mainWindow`) and the rest as secondary windows. Off-screen bounds are
 * already guarded inside the window manager's `createBrowserWindow`.
 *
 * When there is no saved layout (a fresh install seeds an empty
 * `MultiWindowState`, and a pre-migration store has none at all) it falls back
 * to a single primary window using the legacy single-window bounds - identical
 * to the previous startup behavior.
 */
function restoreWindows() {
	// The set of agents that still exist, so a window never tries to restore a
	// tab strip for an agent the user has since deleted.
	const existingAgentIds = new Set<string>();
	for (const session of sessionsStore.get('sessions', []) as Array<{ id?: unknown }>) {
		if (typeof session?.id === 'string') existingAgentIds.add(session.id);
	}

	const specs = planWindowRestore(windowStateStore.get('multiWindow'), existingAgentIds);
	if (specs.length === 0) {
		// No saved multi-window layout - single primary window (backward compatible).
		createWindow();
		return;
	}

	logger.info(`Restoring ${specs.length} window(s) from saved layout`, 'Startup');

	// The globally-active agent (Left Bar highlight) should be the window the user
	// lands on. Windows are created primary-first, so without this the last-created
	// secondary keeps OS focus and startup opens onto a window that isn't showing
	// the active agent. Focus the window that owns the active agent (default the
	// primary) once all windows exist, in creation order so `created[i]` maps to
	// `specs[i]`.
	const activeSessionId = sessionsStore.get('activeSessionId') as string | undefined;
	const focusSpec = pickFocusWindowSpec(specs, activeSessionId);
	const created: BrowserWindow[] = [];
	for (const spec of specs) {
		if (spec.isPrimary) {
			createWindow({ sessionIds: spec.sessionIds, bounds: spec.bounds });
			// createWindow anchors the primary on the module-level mainWindow.
			if (mainWindow) created.push(mainWindow);
		} else {
			created.push(windowManager.createSecondaryWindow(spec.sessionIds, spec.bounds));
		}
	}

	windowManager.focusRestoredWindow(focusSpec ? created[specs.indexOf(focusSpec)] : undefined);
}

// Set up global error handlers for uncaught exceptions (Phase 4 refactoring)
setupGlobalErrorHandlers();

// Set up deep link protocol handling (must be before app.whenReady for requestSingleInstanceLock)
const recordMainRuntime = isMacOS() && process.env.MAESTRO_MAIN_RUNTIME_DIAGNOSTICS === '1';
const gotSingleInstanceLock = setupDeepLinkHandling(() => mainWindow, {
	requireSingleInstance: recordMainRuntime,
});
if (!gotSingleInstanceLock) {
	app.quit();
	process.exit(0);
}

if (recordMainRuntime) {
	void startMainRuntimeDiagnostics(app.getPath('userData'), app.getVersion(), () => {
		return powerManager.getStatus().reasons;
	})
		.then((stop) => app.once('will-quit', () => void stop()))
		.catch((error: unknown) =>
			logger.warn(
				'Could not start local main runtime diagnostics',
				'Startup',
				serializeError(error)
			)
		);
}

app
	.whenReady()
	.then(async () => {
		registerBrowserRelayHandlers({ getMainWindow: () => mainWindow, getWindowForSession });

		// Serve agent-authored Concerto mockups as real documents with their own
		// CSP. A srcdoc frame would inherit Maestro's renderer CSP and block the
		// inline scripts that make mockups interactive.
		protocol.handle(CONCERTO_HTML_SCHEME, (request) => createConcertoHtmlResponse(request.url));

		// Serve pasted conversation images relocated out of the sessions JSON by
		// the session image store. `<img src="maestro-image://store/<sha>.<ext>">`
		// resolves here to a file on disk - the bytes never live in the JSON blob
		// or the IPC payload. Registered in dev AND prod. Traversal is guarded by
		// resolveToFilePath (only lowercase-hex sha256 + known image ext resolve).
		protocol.handle(IMAGE_SCHEME, async (request) => {
			const sourcePath = resolveToFilePath(request.url);
			if (!sourcePath) return new Response('bad request', { status: 400 });
			// A `?tw=&th=` query asks for a downscaled rendition (the transcript's
			// 200x80 chip). Bare refs - lightbox, clipboard, export - always get the
			// original bytes. A null result means "no smaller version applies", so
			// we fall back to the source rather than failing the request.
			let filePath = sourcePath;
			const thumb = parseThumbnailRequest(request.url);
			if (thumb) {
				try {
					filePath =
						(await getOrCreateThumbnail(sourcePath, thumb.maxWidth, thumb.maxHeight)) ?? sourcePath;
				} catch (err) {
					logger.warn(
						`Session image thumbnail failed, serving original: ${(err as Error).message}`,
						'SessionImages',
						err
					);
				}
			}
			try {
				const data = await readFile(filePath);
				// Thumbnails are always re-encoded as PNG, so the content type comes
				// from whatever we actually read, not from the ref's extension.
				const ext = path.extname(filePath).toLowerCase();
				const contentType =
					ext === '.svg'
						? 'image/svg+xml'
						: ext === '.jpg' || ext === '.jpeg'
							? 'image/jpeg'
							: ext === '.png'
								? 'image/png'
								: `image/${ext.slice(1)}`;
				return new Response(new Uint8Array(data), {
					status: 200,
					headers: { 'content-type': contentType, 'cache-control': 'max-age=31536000, immutable' },
				});
			} catch (err) {
				if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
					return new Response('not found', { status: 404 });
				}
				throw err;
			}
		});

		// Stream local audio/video files into the file preview's <audio>/<video>
		// element with HTTP range support, so scrubbing a large recording does not
		// pull it through IPC or into the renderer heap. Registered on the default
		// session only, so browser tab webviews (own partitions) cannot reach it.
		protocol.handle(MEDIA_SCHEME, handleMediaStreamRequest);

		// Serve the production renderer over `app://` so static and dynamic ES
		// module imports succeed on Electron 41 (Chromium 138 blocks both under
		// file://). `net.fetch` cannot read file:// URLs in Electron 41 either, so
		// we read assets directly via fs and return a Response.
		if (!isDevelopment) {
			const rendererRoot = path.resolve(__dirname, '../renderer');
			const mimeByExt: Record<string, string> = {
				'.html': 'text/html; charset=utf-8',
				'.js': 'text/javascript; charset=utf-8',
				'.mjs': 'text/javascript; charset=utf-8',
				'.css': 'text/css; charset=utf-8',
				'.json': 'application/json; charset=utf-8',
				'.svg': 'image/svg+xml',
				'.png': 'image/png',
				'.jpg': 'image/jpeg',
				'.jpeg': 'image/jpeg',
				'.gif': 'image/gif',
				'.ico': 'image/x-icon',
				'.webp': 'image/webp',
				'.woff': 'font/woff',
				'.woff2': 'font/woff2',
				'.ttf': 'font/ttf',
				'.otf': 'font/otf',
				'.map': 'application/json; charset=utf-8',
			};
			protocol.handle(RENDERER_SCHEME, async (request) => {
				const url = new URL(request.url);
				const requestedPath = decodeURIComponent(url.pathname);
				const relative =
					requestedPath === '/' || requestedPath === '' ? '/index.html' : requestedPath;
				const resolved = path.normalize(path.join(rendererRoot, relative));
				// path.relative() guards against prefix-traversal that startsWith()
				// would miss (e.g. `/app/renderer-backup` passing a `/app/renderer`
				// prefix check). A relative path that starts with `..` or is
				// absolute means `resolved` escapes `rendererRoot`.
				const rel = path.relative(rendererRoot, resolved);
				if (rel.startsWith('..') || path.isAbsolute(rel)) {
					return new Response('forbidden', { status: 403 });
				}
				try {
					const data = await readFile(resolved);
					const ext = path.extname(resolved).toLowerCase();
					const contentType = mimeByExt[ext] ?? 'application/octet-stream';
					const normalizedRel = rel.replace(/\\/g, '/');
					const cacheControl = normalizedRel.startsWith('assets/')
						? 'public, max-age=31536000, immutable'
						: 'no-cache';
					return new Response(new Uint8Array(data), {
						status: 200,
						headers: {
							'content-type': contentType,
							'cache-control': cacheControl,
						},
					});
				} catch (err) {
					// Only swallow "file not found" - surface every other fs error
					// (EACCES, EISDIR, etc.) so Sentry / the renderer can react
					// instead of silently 404ing on a broken install.
					if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
						logger.warn(`Renderer asset not found: ${resolved}`, 'Window', {
							err: String(err),
						});
						return new Response('not found', { status: 404 });
					}
					throw err;
				}
			});
		}

		// Load logger settings first
		const logLevel = store.get('logLevel', 'info');
		logger.setLogLevel(logLevel);
		// Same fallback as the history cap. The renderer reads this value back
		// through `logger:getMaxLogBuffer` and shows it as the setting, so a
		// different fallback here made a fresh install display one limit
		// (1,000) while history was actually trimmed at another.
		const maxLogBuffer = store.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION);
		logger.setMaxLogBuffer(maxLogBuffer);

		logger.info('Maestro application starting', 'Startup', {
			version: app.getVersion(),
			platform: process.platform,
			logLevel,
		});

		// Check for WSL + Windows mount issues early
		checkWslEnvironment(process.cwd());

		// Initialize core services
		logger.info('Initializing core services', 'Startup');
		// Gate the OpenCode SDK-serve path behind the default-off
		// `encoreFeatures.opencodeServer` plugin, and the coworking env vars behind
		// `encoreFeatures.coworking`. Read live on every spawn so a toggle (UI or
		// `maestro-cli encore`) takes effect without an app restart.
		processManager = new ProcessManager(() => isEncoreFeatureEnabled(store, 'opencodeServer'), {
			appVersion: app.getVersion(),
			isCoworkingEnabled: () => isEncoreFeatureEnabled(store, 'coworking'),
		});
		// Durable SSH turns the last run left running at quit: their tabs are busy
		// from the first look, and they reattach only when a renderer asks for
		// them, so their output and their end reach a tab. Until then the remote
		// keeps the turn and this machine keeps its record.
		processManager.restoreRecordedDurableTurns();
		// Note: webServer is created on-demand when user enables web interface (see setupWebServerCallbacks)
		agentDetector = new AgentDetector();

		// Warm the login-shell PATH cache early so the first agent spawn picks up
		// the user's custom PATH (e.g. node installs outside our hardcoded
		// version-manager paths). Fire-and-forget; the spawn flow tolerates a
		// missing cache.
		void (async () => {
			try {
				const { refreshShellPath } = await import('./runtime/getShellPath');
				await refreshShellPath();
				logger.debug('Shell PATH cache warmed at startup', 'Startup');
			} catch (err) {
				// Probe failures are non-fatal; spawn falls back to hardcoded paths.
				logger.debug('Shell PATH cache warm-up skipped', 'Startup', {
					reason: err instanceof Error ? err.message : String(err),
				});
			}
		})();

		// Reactive limit replay controller: armed when a Claude tab spawns in
		// interactive mode, fires the API-mode replay flow on exit code 2.
		// Decoupled from the process handler so its dependencies (sampleUsage,
		// snapshot store write, mode-resolved emit, processManager.spawn) live
		// in one place instead of being threaded through registerProcessHandlers.
		interactiveReplayController = createInteractiveReplayController<ProcessSpawnConfig>({
			emitter: processManager,
			sampleUsage: async (configDirKey) => {
				// Re-run sampleUsage for the relevant config dir so the renderer's
				// dashboard reflects the post-fallback quota state.
				const binPath = getMaestroPBinPath();
				if (!binPath) return;
				const explicitConfigDir = getStoredExplicitConfigDir(configDirKey);
				const snapshot = await sampleClaudeUsage({
					binPath,
					...(explicitConfigDir === true ? { configDir: configDirKey } : { configDirKey }),
					explicitConfigDir,
				});
				if (snapshot) {
					setClaudeUsageSnapshot(snapshot);
					// An account that just hit its limit is the one the user moves
					// every agent off; remember it so the dashboard keeps its row.
					rememberQuotaAccounts('claude-code', [snapshot.configDirKey]);
				}
			},
			updateSessionInteractive: (sessionId, update) => {
				const sessions = sessionsStore.get('sessions', []) as Array<Record<string, unknown>>;
				let mutated = false;
				const next = sessions.map((s) => {
					if (s?.id !== sessionId) return s;
					mutated = true;
					return {
						...s,
						claudeInteractive: {
							mode: update.mode,
							modeReason: update.modeReason,
							lastUsageSnapshotKey: update.lastUsageSnapshotKey,
						},
					};
				});
				if (mutated) {
					sessionsStore.set('sessions', next);
				}
			},
			emitModeResolved: (sessionId, resolution) => {
				safeSend('process:claude-mode-resolved', sessionId, resolution);
			},
			spawnReplay: (_sessionId, replayConfig) => {
				processManager?.spawn(replayConfig);
			},
			logger: {
				debug: (message, ...args) =>
					logger.debug(message, 'ClaudeInteractiveReplay', ...(args as [])),
				info: (message, ...args) =>
					logger.info(message, 'ClaudeInteractiveReplay', ...(args as [])),
				warn: (message, ...args) =>
					logger.warn(message, 'ClaudeInteractiveReplay', ...(args as [])),
			},
		});

		// Bring up the CLI server and publish the discovery file as early as
		// possible. Done here (before initializePrompts / Cue / history / etc.)
		// Deferred until after restoreWindows() so Fastify/WebServer startup never
		// blocks opening the main window.
		const cliServerDeps = {
			getWebServer: () => webServer,
			setWebServer: (server: WebServer | null) => {
				webServer = server;
			},
			createWebServer,
			settingsStore: store,
		};

		// dispatch --notify-on-complete. Wired here because it needs the same
		// web-server handle the CLI round-trips through: the callback is
		// delivered as a real turn in the caller's tab via the renderer's
		// execution queue (or in a new tab when it has none), not as a fresh
		// headless process.
		initDispatchCallbacks({
			// Every window and the web-desktop bridge hear it; only the client whose
			// run loop owns `autoRunId` acts on it (broadcast + filter, see safeSend).
			notifyAutoRun: (event) => safeSend(AUTORUN_DELEGATION_CHANNEL, event),
			onDelivered: async ({ entry, status }) => {
				if (!entry.admissionId || !['completed', 'failed'].includes(status)) return;
				const { confirmDispatchCallback } = await import('./pianola/pianola-store-main');
				confirmDispatchCallback(entry.admissionId, entry.callbackId);
			},
			enqueue: async (agentId, prompt, tabId) => {
				const server = webServer;
				if (!server) return { success: false, error: 'Desktop web server unavailable' };
				const result = await server.enqueueCommandFromMain(agentId, prompt, tabId);
				return {
					success: result.success === true,
					...(result.error ? { error: result.error } : {}),
					// Carried through so a closed `--callback-tab` can be told apart
					// from every other failure and retried at agent level.
					...(result.reason ? { reason: result.reason } : {}),
				};
			},
			openTab: async (agentId, prompt) => {
				const server = webServer;
				if (!server) return { success: false, error: 'Desktop web server unavailable' };
				// Hidden and quiet: a callback with no tab to return to is background
				// work. No chip, no unread mark, no completion toast; the turn still
				// writes History and an error still raises the agent error.
				const result = await server.newAITabWithPromptFromMain(agentId, prompt, {
					hidden: true,
					quietCompletion: true,
				});
				return result.success
					? { success: true }
					: { success: false, error: 'Could not open a new tab in the caller agent' };
			},
			getTargetOutput: async (agentId, since, scope) => {
				// Best-effort: the newest history entry the dispatched TAB wrote after
				// the dispatch was armed. History is per agent, so an unscoped pick
				// returned another tab's turn (#2220).
				const entries = await getHistoryManager().getEntries(agentId);
				return selectDispatchTargetOutput(entries, since, scope);
			},
			logger: {
				info: (msg, context) => logger.info(msg, context ?? 'DispatchCallback'),
				warn: (msg, context) => logger.warn(msg, context ?? 'DispatchCallback'),
			},
		});

		// Initialize core prompts (and run the one-time legacy standing-instructions
		// migration) under ONE readiness promise so disk reads overlap with IPC setup
		// and `restoreWindows()` while prompt and group-chat handlers await combined
		// readiness via `waitForPromptsReady()`.
		// A customizations file that is not valid JSON never reaches the catch below: the prompt
		// manager moves it aside and starts from the bundled prompts. What does reach it is a
		// missing BUNDLED prompt (a broken install, which a reinstall fixes) or a customizations
		// file that cannot be read at all (permissions, disk).
		const promptsReadyPromise = initializePrompts(
			async ({ getPrompt: readPrompt, savePrompt: writePrompt }) => {
				// One-time migration: bake standing instructions into moderator prompt customization
				const standingInstructions =
					(store.get('moderatorStandingInstructions', '') as string) || '';
				const migratedKey = 'moderatorStandingInstructionsMigrated';

				if (standingInstructions && !store.get(migratedKey, false)) {
					try {
						const currentPrompt = readPrompt('group-chat-moderator-system');

						// Only migrate if the exact standing instructions content isn't already in the prompt
						if (!currentPrompt.includes(standingInstructions)) {
							const sectionHeader = '## Standing Instructions';
							const newSection = `${sectionHeader}\n\nThe following instructions apply to ALL group chat sessions. Follow them consistently:\n\n${standingInstructions}`;

							let migratedPrompt: string;
							if (currentPrompt.includes(sectionHeader)) {
								migratedPrompt = currentPrompt.replace(
									/## Standing Instructions[\s\S]*?(?=\n## |\s*$)/,
									newSection
								);
							} else {
								migratedPrompt = `${currentPrompt}\n\n${newSection}`;
							}
							await writePrompt('group-chat-moderator-system', migratedPrompt);
							logger.info(
								'Migrated moderator standing instructions into prompt customization',
								'Startup'
							);
						}
						store.set(migratedKey, true);
					} catch (err) {
						await captureException(err instanceof Error ? err : new Error(String(err)), {
							migratedKey,
							standingInstructionsSlice: standingInstructions.slice(0, 200),
						});
						logger.warn(
							'Failed to persist migrated moderator standing instructions, will retry next launch',
							'Startup'
						);
					}
				}
			}
		)
			.then(() => true)
			.catch(async (error) => {
				logger.error(`Critical: Failed to initialize prompts: ${error}`, 'Startup');
				await captureException(error instanceof Error ? error : new Error(String(error)), {
					operation: 'startup:initializePrompts',
				});
				const { dialog } = await import('electron');
				dialog.showErrorBox(
					'Startup Error',
					'Failed to load system prompts. Please reinstall the application.'
				);
				app.quit();
				return false;
			});

		// Load custom agent paths from settings
		const customPaths = customPathsFromAgentConfigs(agentConfigsStore.get('configs', {}));
		if (Object.keys(customPaths).length > 0) {
			agentDetector.setCustomPaths(customPaths);
			logger.info(`Loaded custom agent paths: ${JSON.stringify(customPaths)}`, 'Startup');
		}

		// Background quota refresh, canary, and harness rules: construct handles now
		// so IPC/settings callbacks work immediately, but defer spawning external
		// provider CLIs (maestro-p / claude / codex) until after the window is up
		// and interactive so startup does not burn hundreds of MB of RAM and CPU.
		usageRefreshScheduler = new UsageRefreshScheduler({
			sessionsStore,
			agentConfigsStore,
			settingsStore: store,
			agentDetector,
		});
		claudeTuiCanary = new ClaudeTuiCanary({
			agentDetector,
			maestroVersion: app.getVersion(),
			notifyToast: (toast) => safeSend('remote:notifyToast', toast),
			onFailure: () => void harnessRulesService?.check('canary'),
		});
		setClaudeTuiCanary(claudeTuiCanary);

		const harnessRulesDir = path.join(app.getPath('userData'), HARNESS_RULES_DIR_NAME);
		setHarnessRulesDir(harnessRulesDir);
		harnessRulesService = new HarnessRulesService({
			dir: harnessRulesDir,
			isSettingEnabled: () =>
				store.get(HARNESS_RULE_UPDATES_SETTING, HARNESS_RULE_UPDATES_DEFAULT) !== false,
			getAgents: () => getLiveSessions() as HarnessRulesAgentFields[],
			maestroVersion: app.getVersion(),
			readClaudeVersion: async () => {
				const claude = await agentDetector?.getAgent('claude-code');
				return claude?.available ? readClaudeVersion(claude.path || claude.command) : null;
			},
		});
		setHarnessRulesService(harnessRulesService);
		store.onDidChange(HARNESS_RULE_UPDATES_SETTING, () => harnessRulesService?.applySetting());
		sessionsStore.onDidChange('sessions', () => harnessRulesService?.noteAgentsChanged());

		const startDeferredProviderProbes = () => {
			deferredProbeTimer = null;
			if (quitHandler?.isQuitConfirmed()) return;
			if (isEncoreFeatureEnabled(store, 'usageStats')) {
				usageRefreshScheduler?.start();
			}
			claudeTuiCanary?.start();
			harnessRulesService?.start();

			const startupUsageSampling = runStartupUsageSampling({
				sessionsStore,
				agentConfigsStore,
				settingsStore: store,
				agentDetector: agentDetector!,
			}).catch((err: unknown) => {
				logger.warn('Startup Claude usage sampling failed', 'Startup', {
					error: err instanceof Error ? err.message : String(err),
				});
			});

			void startupUsageSampling
				.then(() => {
					if (quitHandler?.isQuitConfirmed()) return;
					if (isEncoreFeatureEnabled(store, 'usageStats')) return usageRefreshScheduler?.warmUp();
				})
				.catch((err: unknown) => {
					logger.warn('Provider quota warm-up failed', 'Startup', {
						error: err instanceof Error ? err.message : String(err),
					});
				});
		};
		deferredProbeTimer = setTimeout(startDeferredProviderProbes, 8_000);
		deferredProbeTimer.unref?.();
		app.once('will-quit', () => {
			if (deferredProbeTimer) {
				clearTimeout(deferredProbeTimer);
				deferredProbeTimer = null;
			}
		});

		// SusFactor blocks are raised deep in the GitHub poll path, which has no
		// BrowserWindow in scope. Register the emitter here (the one place that
		// holds `mainWindow`) so the block notice reuses the existing Cue toast
		// channel instead of inventing a second notification surface.
		// The token may also live in the OS credential store, so it survives a
		// reboot (a `launchctl setenv` value does not).
		enableSusFactorKeyringFallback();
		setSusFactorNotifier((notice) => {
			emitCueNotifyToast(mainWindow, {
				agentId: notice.sessionId,
				title: 'Cue blocked a suspicious item',
				message: `${notice.itemRef} scored ${notice.score.toFixed(2)} on the 0DIN SusFactor check and was NOT sent to the agent. Subscription "${notice.subscriptionName}". Review it before overriding.`,
				// Sticky: this is a security decision the user has to acknowledge,
				// not a status ping they can miss while looking elsewhere.
				sticky: true,
				color: 'red',
				clickAction: notice.url
					? { kind: 'open-url', url: notice.url }
					: { kind: 'jump-session', sessionId: notice.sessionId },
			});
		});
		// A check that fails open must not fail SILENTLY: one sticky toast when
		// it is enabled but has no token, or when 0DIN keeps failing.
		setSusFactorStatusNotifier((notice) => {
			emitCueNotifyToast(mainWindow, {
				agentId: notice.sessionId,
				title:
					notice.kind === 'unconfigured'
						? 'Cue prompt-injection check is OFF'
						: 'Cue prompt-injection check is failing',
				message:
					notice.kind === 'unconfigured'
						? `SusFactor is enabled but no ODIN_API_TOKEN was found in the environment or the OS credential store (service "${ODIN_TOKEN_KEYRING_SERVICE}", account = your OS user). GitHub and webhook text from "${notice.subscriptionName}" is reaching agents unscored.`
						: `The last ${FAIL_OPEN_STREAK_NOTICE} 0DIN SusFactor checks failed, so items from "${notice.subscriptionName}" are reaching agents unscored.${notice.detail ? ` Last error: ${notice.detail}` : ''}`,
				sticky: true,
				color: 'orange',
			});
		});

		// Routing from a fired subscription to its executor is shared with the
		// standalone runner (cue-run-router.ts); only the desktop's own sources
		// and sinks are wired here.
		const cueRunLog = (level: string, message: string) => {
			if (level === 'error') logger.error(message, 'Cue');
			else if (level === 'warn') logger.warn(message, 'Cue');
			else if (level === 'debug') logger.debug(message, 'Cue');
			else logger.cue(message, 'Cue');
		};
		const cueRunDeps: CueRunActionDeps = {
			executeCuePrompt,
			executeCueShell,
			executeCueCli,
			stopCueRun,
			findSession: (sessionId) =>
				(sessionsStore.get('sessions', []) as Array<Record<string, any>>).find(
					(s) => s.id === sessionId
				) as CueRunSessionRecord | undefined,
			resolveAgentBinary: async ({ session, agentConfigValues }) => {
				const { resolveAgentBinary } = await import('../shared/maestro-lib/launch/agent-binary');
				return resolveAgentBinary({
					sessionCustomPath: session.customPath,
					providerCustomPath: agentConfigValues.customPath as string | undefined,
					sshEnabled: !!session.sessionSshRemoteConfig?.enabled,
					getDetectedPath: async () => {
						const detectedAgent = await agentDetector?.getAgent(session.toolType);
						return detectedAgent?.available ? detectedAgent.path : undefined;
					},
					onWarn: (message) => logger.warn(message, 'Cue', { sessionId: session.id }),
				});
			},
			sshStore: createSshRemoteStoreAdapter(store),
			getOfferedModels: (toolType, sshRemoteId) =>
				discoverAgentModels(
					{ getAgentDetector: () => agentDetector, getSshRemote: getSshRemoteById },
					{ agentId: toolType, sshRemoteId }
				),
			getAgentConfigValues: (toolType) => getAgentConfigForAgent(toolType),
			onLog: cueRunLog,
			getHarnessTierDefaults: () => parseHarnessTierDefaults(store.get('harnessTierDefaults')),
			resolveAutoTurn: resolveAgentAutoTurn,
			getConductorProfile: () => (store.get('conductorProfile', '') as string) || undefined,
			onNotify: (params) => executeCueNotify({ ...params, mainWindow }),
			// The tab this message was scheduled into is gone, so it went to a
			// new tab. Say where, so the move is not silent.
			onCliTabFallback: ({ subscriptionName, agentId, newTabId }) => {
				emitCueNotifyToast(mainWindow, {
					agentId,
					title: subscriptionName,
					color: newTabId ? 'yellow' : 'red',
					message: newTabId
						? 'The tab this task was scheduled into was closed, so it ran in a new tab.'
						: 'The tab this task was scheduled into was closed, and a new tab could not be opened.',
					clickAction: {
						kind: 'jump-session',
						sessionId: agentId,
						...(newTabId ? { tabId: newTabId } : {}),
					},
				});
			},
			onAutoRun: (params) =>
				executeCueAutoRun({
					...params,
					autoRun: params.autoRun!,
					launch: (launchParams) => launchCueAutoRun(mainWindow, launchParams),
					onLog: cueRunLog,
				}),
			getAppendSystemPrompt: async (sessionId) => {
				const { buildMaestroSystemPromptForSession } =
					await import('./utils/maestro-system-prompt');
				return buildMaestroSystemPromptForSession(sessionId);
			},
			getOnRunTranscript: (sessionId) => beginCueRunCapture(sessionId),
			reportAuthFailure: async (result, toolType, sshRemoteId) => {
				reportCueAuthFailure(mainWindow, result, toolType as ToolType, sshRemoteId);
			},
		};

		// Presence signals (lock/unlock, suspend/resume, idle time) for the
		// presence.return / presence.leave triggers. Installed before the engine
		// so its first session init can subscribe. The monitor stays inert -
		// no listeners, no idle polling - until a presence subscription exists.
		installCuePresenceProvider(createPowerMonitorPresenceProvider(powerMonitor));

		// Initialize Cue Engine for event-driven automation
		const cueHealthToastAt = new Map<string, number>();
		const cueGateToastAt = new Map<string, number>();
		const cueScreenToastAt = new Map<string, number>();
		const cueBlockToastAt = new Map<string, number>();
		const CUE_HEALTH_NOTICE_INTERVAL_MS = 5 * DURATION_MS.minute;
		const CUE_GATE_NOTICE_INTERVAL_MS = 30 * DURATION_MS.minute;
		const CUE_BLOCK_NOTICE_INTERVAL_MS = 5 * DURATION_MS.minute;
		/**
		 * Whether a coalesced Cue notice for `key` is due. Every event is still
		 * logged; this only keeps one stuck subscription from stacking a sticky
		 * notice per event. Entries older than the interval are dropped first,
		 * so the map stays bounded over a session that runs for days.
		 */
		const cueNoticeDue = (seen: Map<string, number>, key: string, intervalMs: number): boolean => {
			const now = Date.now();
			for (const [id, at] of seen) {
				if (now - at >= intervalMs) seen.delete(id);
			}
			return !seen.has(key);
		};
		const desktopCueEscalationGate = new CueEscalationGate({
			policyService: () =>
				ensureDesktopCuePolicyService({
					useWorker: true,
					presetStore: createSettingsStorePresetAdapter(store),
				}),
			headless: false,
			isDraining: () => cueEngine?.isDraining() ?? false,
			onLog: (_level, message, data) => {
				logger.cue(message, 'Cue', data);
				if (data) {
					safeSend('cue:activityUpdate', data);
				}
			},
			onEscalationOpened: (escalation) => {
				safeSend('cuePolicy:escalationOpened', escalation);
			},
			onEscalationResolved: (event) => {
				safeSend('cuePolicy:escalationResolved', event);
			},
			onApprovedQueued: (info) => {
				cueEngine?.resumeApprovedEscalation(info);
			},
		});
		setActiveCueEscalationGate(desktopCueEscalationGate);

		ensureCueEngineFactory = () => {
			const { CueEngine: CueEngineCtor } =
				require('./cue/cue-engine') as typeof import('./cue/cue-engine');
			return new CueEngineCtor({
				escalationGate: desktopCueEscalationGate,
				hasStoredSession: (id) => {
					const stored = getSessionsStore().get('sessions', []);
					return !Array.isArray(stored) || stored.some((session) => session.id === id);
				},
				getSessions: () => {
					// Live agents only: a dormant Pianola (flag off) is never watched.
					const stored = getLiveSessions();
					const remotes = (store.get('sshRemotes', []) ?? []) as SshRemoteConfig[];
					// Translate explicitly mounted remotes; sessions without a host mount keep
					// the exact project root Cue used before host-mount support.
					return stored.flatMap((s: any) => {
						const projectRoot = hostVisibleProjectRoot(s, remotes, os.homedir());
						if (!projectRoot) return [];
						return [
							{
								id: s.id,
								name: s.name,
								toolType: s.toolType,
								cwd: s.cwd || s.projectRoot || s.fullPath || os.homedir(),
								projectRoot,
							},
						];
					});
				},
				onCueRun: (params) => executeCueRunAction(cueRunDeps, params),
				onStopCueRun: (runId) => cueRunDeps.stopCueRun(runId),
				onLog: (_level, message, data) => {
					logger.cue(message, 'Cue', data);
					const payload = data as import('../shared/cue-log-types').CueLogPayload | undefined;
					if (payload?.type === 'triggerHealthWarning') {
						// Reach the always-mounted toast channel, even with Cue closed.
						// Log every warning, but coalesce sticky notices per agent for 5m.
						if (cueNoticeDue(cueHealthToastAt, payload.sessionId, CUE_HEALTH_NOTICE_INTERVAL_MS)) {
							const delivered = emitCueNotifyToast(mainWindow, {
								agentId: payload.sessionId,
								title: 'Cue trigger health',
								message: payload.message,
								sticky: true,
								color: 'orange',
							});
							if (delivered) cueHealthToastAt.set(payload.sessionId, Date.now());
						}
					}
					if (payload?.type === 'gateUnavailable') {
						// A gate that could not be checked fails open by default, so
						// this notice is the only thing that tells the user their gate
						// is not saving the turns it was written to save (or, with
						// `gate_on_unavailable: skip`, that events are being dropped).
						// Every one is logged; the sticky notice is coalesced per
						// agent, on a longer window than trigger health because a
						// gate with no model fires on every event until it is fixed.
						if (cueNoticeDue(cueGateToastAt, payload.sessionId, CUE_GATE_NOTICE_INTERVAL_MS)) {
							const delivered = emitCueNotifyToast(mainWindow, {
								agentId: payload.sessionId,
								title: payload.ran ? 'Cue gate not checked' : 'Cue gate skipped a run',
								message: payload.message,
								sticky: true,
								color: 'orange',
							});
							if (delivered) cueGateToastAt.set(payload.sessionId, Date.now());
						}
					}
					if (payload?.type === 'injectionScreenUnavailable') {
						// The subscription asked for the prompt-injection screen, it
						// could not run, and the agent turn started anyway (a prompt
						// fails open). Without this notice, text the user wanted
						// screened reaches an agent with nothing saying so. Coalesced
						// like the gate: it repeats on every event until it is fixed.
						if (cueNoticeDue(cueScreenToastAt, payload.sessionId, CUE_GATE_NOTICE_INTERVAL_MS)) {
							const delivered = emitCueNotifyToast(mainWindow, {
								agentId: payload.sessionId,
								title: 'Cue ran without the injection screen',
								message: payload.message,
								sticky: true,
								color: 'orange',
							});
							if (delivered) cueScreenToastAt.set(payload.sessionId, Date.now());
						}
					}
					if (payload?.type === 'injectionBlocked') {
						// A refused run is a security decision the user has to
						// acknowledge, so the notice is red and sticky. Every block
						// is a row in the activity log; the notice is coalesced per
						// subscription so a burst of hostile comments cannot bury
						// the screen under one notice each.
						const key = `${payload.sessionId}\u0000${payload.subscriptionName}`;
						if (cueNoticeDue(cueBlockToastAt, key, CUE_BLOCK_NOTICE_INTERVAL_MS)) {
							const delivered = emitCueNotifyToast(mainWindow, {
								agentId: payload.sessionId,
								sourceAgent: payload.sessionName,
								title: 'Cue blocked a run',
								message: `"${payload.subscriptionName}" was NOT started. ${payload.reason} Review the event in the Cue activity log.`,
								sticky: true,
								color: 'red',
							});
							if (delivered) cueBlockToastAt.set(key, Date.now());
						}
					}
					// A subscription failing N runs in a row. The engine emits this at
					// most twice per streak, so no coalescing is needed here. Same
					// always-mounted channel, so it lands with the Cue modal closed.
					const streakToast = failureStreakToast(payload);
					if (streakToast) emitCueNotifyToast(mainWindow, streakToast);
					// Push activity updates to renderer (and web-desktop bridge clients)
					if (data) {
						safeSend('cue:activityUpdate', data);
					}
				},
				onPreventSleep: (reason) => powerManager.addBlockReason(reason),
				onAllowSleep: (reason) => powerManager.removeBlockReason(reason),
				// Phase 01 - gate cue_events stats lineage writes on the
				// `encoreFeatures.usageStats` flag. Read on every record so toggling
				// the Encore flag at runtime takes effect without an app restart.
				// Surface `cue.fired` to subscribed plugins (events:subscribe). Type
				// only - NEVER prompt text. Null-safe; no-op when plugins are disabled.
				onTriggerFired: (cueType) =>
					pluginEventBus?.emit({
						topic: 'cue.fired',
						at: new Date().toISOString(),
						payload: { cueType },
					}),
				// Surface Cue run lifecycle (`cue.runStarted` / `cue.runFinished`) to
				// subscribed plugins (events:subscribe). Metadata-only; null-safe.
				emitPluginEvent: (event) => pluginEventBus?.emit(event),
				getUsageStatsEnabled: () => isEncoreFeatureEnabled(store, 'usageStats'),
				// A subscription's `gate` is answered by the `cue-gate` Local Models
				// task. Passed in rather than imported by the engine, so the
				// standalone runner never loads the model stack.
				evaluateGate: evaluateCueGate,
				// Untrusted text a subscription substitutes is scored by the
				// `injection-screen` Local Models task, injected the same way.
				scoreInjection: scoreCueInjectionText,
				// How far back the engine-start prune keeps cue_events. Read on every
				// start (not captured once) so changing the setting takes effect the
				// next time Cue is enabled, without an app restart.
				getCueHistoryRetentionDays: () =>
					store.get('cueHistoryRetentionDays', DEFAULT_CUE_HISTORY_RETENTION_DAYS),
				// One engine per data directory. The lease lives beside cue.db;
				// `ownsDataDirectory` is only consulted when `probeProcess` is
				// inconclusive (`'unknown'`), since `dev:prod-data` shares the
				// directory without holding Electron's single-instance lock.
				engineLease: createCueEngineLease({
					lockPath: path.join(app.getPath('userData'), 'cue-engine.lock'),
					version: app.getVersion(),
					ownsDataDirectory: () => app.hasSingleInstanceLock(),
				}),
			});
		};

		// Configure Cue telemetry submitter. Reads installationId / encore flags
		// on every event so toggling Cue or usageStats at runtime takes effect
		// without an app restart. Same predicate as cue-stats.ts:isCueStatsEnabled
		// - both flags required.
		// Lazy-load Cue telemetry config only when needed (keeps startup graph slim).
		void import('./cue/cue-telemetry')
			.then(({ configureCueTelemetry }) => {
				configureCueTelemetry({
					getInstallationId: () => store.get('installationId') as string | null,
					getAppVersion: () => app.getVersion(),
					getPlatform: () => process.platform,
					isEncoreEnabled: () => {
						const ef = resolveEncoreFeatures(store.get('encoreFeatures'));
						return ef.maestroCue && ef.usageStats;
					},
				});
			})
			.catch((error) => {
				logger.warn(`Failed to configure Cue telemetry: ${error}`, 'Startup');
			});

		// Lazy-initialize the Pianola supervised daemon and its scheduled re-learn
		// job only when the Pianola Encore feature is actually enabled.
		const pianolaAgentDetector = agentDetector;
		ensurePianolaLifecycle = () => {
			if (pianolaSupervisor) return;
			const { createPianolaLifecycle } =
				require('./pianola/pianola-lifecycle') as typeof import('./pianola/pianola-lifecycle');
			const pianolaLifecycle = createPianolaLifecycle({
				settingsStore: store,
				sessionsStore,
				agentConfigsStore,
				agentDetector: pianolaAgentDetector,
				logger,
			});
			pianolaSupervisor = pianolaLifecycle.supervisor;
			pianolaRelearnScheduler = pianolaLifecycle.relearnScheduler;
			pianolaMemoryHost = pianolaLifecycle.memoryHost;
		};
		// Resume a configured durable queue at boot without waiting for the Memory UI.
		if (isEncoreFeatureEnabled(store, 'pianola')) {
			ensurePianolaLifecycle();
			void pianolaMemoryHost
				?.request({ action: 'status' })
				.catch((error) => logger.error(`Pianola memory failed to resume: ${error}`, 'Startup'));
		}

		// Computer History: construct the one service (IPC, the CLI's WS writes,
		// and the first-party hooks all reach it). Started below at boot when its
		// Encore flag is on; see src/main/computer-history/.
		createComputerHistoryForApp({
			settingsStore: store as unknown as { get: (key: string) => unknown },
			safeSend,
			getWindowForSession,
		});

		// MaestroRun: construct the one service (IPC, the CLI's WS verbs, and the
		// system-prompt builder all reach it). macOS only; inert elsewhere.
		createMaestroRunForApp({
			settingsStore: store as unknown as { get: (key: string) => unknown },
			safeSend,
		});

		// Plugin manager: discovers installed community plugins, tracks their
		// enable state, verifies signatures, and (tier 1) runs their sandboxed
		// code. Self-gates on encoreFeatures.plugins. The permission broker is the
		// single authorization gate for every sandbox host call; the sandbox host
		// forks one utilityProcess per running tier-1 plugin.
		// Sealed plugin authorization ledger - the LIVE grant source for the broker,
		// contribution gating, and the refresh verifier. The consent window's minter
		// is the only writer; safeStorage seals the contents and the fixed OS-keyring
		// anchor makes rollback freshness survive app restarts. If native keyring is
		// unavailable, the lazy factory degrades to session-only without crashing app
		// startup.
		// [E2eGaps] Demo instances must never share (or delete!) the developer's
		// real OS-keyring freshness slot, so DEMO_MODE derives a per-demo-dir
		// account name; the e2e harness derives the identical string to clean up.
		const anchorAccount = DEMO_MODE
			? `freshness:${crypto.createHash('sha256').update(DEMO_DATA_PATH, 'utf8').digest('hex').slice(0, 16)}`
			: 'freshness';
		const authStore = createAuthorizationStore({
			safeStorage,
			anchor: createKeyringAnchor('com.maestro.plugin-authorization', anchorAccount),
			ledgerPath: path.join(app.getPath('userData'), 'plugin-authorization.bin'),
		});
		// Expose the same instance to the IPC registration phase below.
		pluginAuthStore = authStore;
		// Generic tool identity must survive unavailable optional proof-file storage.
		// Manager ingress, existing run issuance and sandbox handles share this registry.
		const toolIdentity = pluginToolRunIdentity;
		let toolProofFiles: PluginToolRunProofFiles | undefined;
		const toolProofBase = app.getPath('userData');
		const assertToolProofLocation = (): void => {
			if (
				DEMO_MODE ||
				!['linux', 'darwin'].includes(process.platform) ||
				app.getPath('userData') !== toolProofBase ||
				realpathSync(toolProofBase) !== toolProofBase
			)
				throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
			// userData is broker-protected, but custom locations must also be outside
			// every registered local project and any containing Git/Obsidian root.
			const sessions = sessionsStore.get('sessions', []);
			if (!Array.isArray(sessions)) throw new PluginAuthorityError('PLUGIN_DENIED');
			for (const session of sessions) {
				if (!session || typeof session !== 'object')
					throw new PluginAuthorityError('PLUGIN_DENIED');
				if (session.sessionSshRemoteConfig?.enabled || session.sshRemoteConfig?.enabled) continue;
				if (typeof session.cwd !== 'string' || typeof session.projectRoot !== 'string')
					throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
				for (const project of [session.cwd, session.projectRoot, session.fullPath]) {
					if (project === undefined) continue;
					if (typeof project !== 'string' || !path.isAbsolute(project))
						throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
					let canonical: string;
					try {
						canonical = realpathSync(project);
					} catch (error) {
						if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT')
							throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
						canonical = path.resolve(project);
					}
					if (
						[path.relative(canonical, toolProofBase), path.relative(toolProofBase, canonical)].some(
							(relative) =>
								relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`))
						)
					)
						throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
				}
			}
			let ancestor = toolProofBase;
			for (let count = 0; ; count++) {
				if (count >= 64) throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
				for (const marker of ['.git', '.obsidian']) {
					try {
						lstatSync(path.join(ancestor, marker));
					} catch (error) {
						if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
						throw error;
					}
					throw new PluginAuthorityError('PLUGIN_UNAVAILABLE');
				}
				const next = path.dirname(ancestor);
				if (next === ancestor) break;
				ancestor = next;
			}
		};
		const assertToolOwnerActive = (): void => {
			if (
				!toolOwner ||
				pluginManager !== toolOwner ||
				getActivePluginManager() !== toolOwner ||
				resolveEncoreFeatures(store.get('encoreFeatures')).plugins !== true
			)
				throw new PluginAuthorityError('PLUGIN_DENIED');
		};
		toolIdentity.setAgentActiveAssertion((agentId) => {
			assertToolOwnerActive();
			const sessions = sessionsStore.get('sessions', []);
			if (!Array.isArray(sessions)) throw new PluginAuthorityError('PLUGIN_DENIED');
			const matches = sessions.filter((session) => session?.id === agentId);
			if (
				matches.length !== 1 ||
				!isValidAgentId(matches[0].toolType) ||
				matches[0].toolType === 'terminal' ||
				matches[0].sessionSshRemoteConfig?.enabled ||
				matches[0].sshRemoteConfig?.enabled
			)
				throw new PluginAuthorityError('PLUGIN_DENIED');
			assertToolOwnerActive();
		});
		try {
			assertToolProofLocation();
			toolProofFiles = PluginToolRunProofFiles.provision(toolIdentity, toolProofBase);
			assertToolProofLocation();
		} catch {
			// Keep optional hardened delivery closed without stopping unrelated tools.
			try {
				toolProofFiles?.stop();
			} catch {
				// Construction has no run resources. Never log a native path/cause.
			}
			toolProofFiles = undefined;
			logger.warn('Hardened plugin tool proof storage unavailable', 'Plugins');
		}
		const assertToolProofStorageActive = (): void => {
			assertToolOwnerActive();
			assertToolProofLocation();
			if (!toolProofFiles) throw new PluginAuthorityError('PLUGIN_DENIED');
			toolProofFiles.assertIdentity(toolIdentity);
			assertToolOwnerActive();
		};
		const trustedKeysFor = (): string[] => {
			const keys = store.get('pluginTrustedKeys', []) as unknown;
			const userKeys = Array.isArray(keys)
				? keys.filter((k): k is string => typeof k === 'string')
				: [];
			// Merge the built-in publisher anchor so a signed, bundled first-party
			// plugin is trusted without the user adding a key (publisher-keys.ts).
			return resolveTrustedKeys(userKeys);
		};
		// The live grant source every enforcement seam now reads (sealed, identity-
		// bound, anti-rollback) instead of the forgeable on-disk store.
		const grantsOf = (pluginId: string) => authStore.readGrants(pluginId);
		const assertToolRecordActive = (record: PluginRecord): void => {
			try {
				assertToolOwnerActive();
				toolOwner!.assertToolRecordCurrent(record);
				const identity = authStore.entryIdentity(record.id);
				if (
					!identity ||
					identity.signatureStatus !== 'trusted' ||
					!authStore.verify(
						record.id,
						identity,
						(record.manifest?.permissions ?? []).map((permission) => permission.capability)
					).authorized
				)
					throw new PluginAuthorityError('PLUGIN_DENIED');
				// Ordinary verified tools use live consent even when sealed mail state is unavailable.
				// Secret/record/Cue operations independently require anchored persistence.
				assertToolOwnerActive();
				toolOwner!.assertToolRecordCurrent(record);
			} catch {
				throw new PluginAuthorityError('PLUGIN_DENIED');
			}
		};

		// First-party plugin bridges (encore-lifts L0): one host-owned lifecycle
		// bridge per Encore feature definition. Enable mints the definition's
		// declared grants through the SAME sealed ledger community consents use
		// (first-party = trusted by construction; the marketplace tile shows the
		// permission list as disclosure); disable/revoke stop supervised work and
		// clear the flag. Feature workers (L1..L5) look their bridge up via
		// getFirstPartyBridge(flag) - this is the single construction site.
		const mintFirstPartyGrants = createFirstPartyGrantMinter(authStore);
		//
		// The same hooks drive the Encore lifecycle (encoreLifecycle.attach below),
		// so a flag flipped from the CLI starts and stops exactly what the
		// Extensions toggle does. Entries with no first-party bridge (`plugins`)
		// are lifecycle-only.
		const firstPartySupervisors: EncoreServiceHooks = {
			// Pianola: the supervised watchers/orchestrations (plus the store-file
			// watch that reconciles them) and the scheduled re-learn cadence. Off
			// = no targets file write, no fs.watch, no timer, no child process.
			pianola: {
				reconcile: () => {
					ensurePianolaLifecycle?.();
					// start() is a no-op once watching; reconcile() settles children.
					pianolaSupervisor?.start();
					pianolaSupervisor?.reconcile();
					pianolaRelearnScheduler?.start();
				},
				stopAll: () => {
					pianolaSupervisor?.stopAll();
					pianolaRelearnScheduler?.stop();
					void pianolaMemoryHost?.stop().catch((error) => {
						logger.error(`Pianola memory drain failed: ${String(error)}`, '[Pianola]');
					});
				},
			},
			// [L3MaestroCue] cue engine lifecycle: reconcile (re)starts when the
			// flag+grants hold; stopAll halts every watcher/poller/heartbeat without
			// constructing a CueEngine when none exists yet.
			maestroCue: createCueSupervisorHooks(
				() => getOrCreateCueEngine(),
				() => cueEngine
			),
			// L5 usage-stats: `stats.sampler` - the background provider-quota
			// sampling loop (UsageRefreshScheduler). Marketplace disable/revoke
			// stops the timers; enable re-arms from the persisted intervals
			// (start() is idempotent; it arms nothing until the user picks an
			// auto-refresh interval in the dashboard).
			usageStats: {
				reconcile: () => usageRefreshScheduler?.start(),
				stopAll: () => usageRefreshScheduler?.stop(),
			},
			// Computer History: `computerHistory.observer` - the accessibility
			// helper plus the segment writer. Disable/revoke stops both.
			computerHistory: createComputerHistorySupervisorHooks(() => getComputerHistoryService()),
			// Dataview: `dataview.index` - every open vault index with its watcher
			// or poller and idle timer. Indexes open on demand; off disposes them.
			dataview: (() => {
				let hooks: ReturnType<
					typeof import('./dataview/dataview-service').createDataviewSupervisorHooks
				> | null = null;
				const ensure = () => {
					if (!hooks) {
						const mod =
							require('./dataview/dataview-service') as typeof import('./dataview/dataview-service');
						hooks = mod.createDataviewSupervisorHooks();
					}
					return hooks;
				};
				return {
					reconcile: () => ensure().reconcile(),
					stopAll: () => hooks?.stopAll(),
				};
			})(),
			// MaestroRun: no long-running service, only the bounded poll that
			// watches for the Full Disk Access grant. Disable/revoke stops it.
			maestroRun: {
				reconcile: () => {
					void getMaestroRunService()
						?.reconcile()
						.catch((err) => void captureException(err, { operation: 'maestroRun:reconcile' }));
				},
				stopAll: () => getMaestroRunService()?.stopWatching(),
			},
			// Coworking: the bundled MCP-server script and the bridge socket the
			// agents' MCP subprocesses dial. Off also drops live connections.
			coworking: {
				reconcile: () => void startCoworkingService(() => processManager),
				stopAll: () => void stopCoworkingService(),
			},
			// OpenCode serve: the shared server spawns lazily on the first OpenCode
			// turn, so there is nothing to start. Off tears down every server.
			opencodeServer: {
				reconcile: () => {},
				stopAll: () => opencodeServerManager.shutdown(),
			},
			// Community plugins: bundled-plugin seeding, plugin-dir hot reload, the
			// trigger scheduler, and every running sandbox. Lifecycle-only.
			plugins: {
				reconcile: () => {
					const startupToken = {};
					pluginStartupToken = startupToken;
					if (!pluginManager) return;
					const manager = pluginManager;
					void manager
						.retireBundledAgentFlow(authStore)
						.then(({ recoveryPath, preserved }) => {
							if (preserved) {
								logger.info(`Agent Flow preserved: ${preserved}`, 'Plugins');
								return;
							}
							if (recoveryPath) logger.info(`Agent Flow retired to ${recoveryPath}`, 'Plugins');
							if (authStore.isSessionOnly()) {
								logger.warn(
									'Agent Flow authorization cleanup is session-only; retirement retries next launch',
									'Plugins'
								);
							}
						})
						.catch((error) => {
							logger.error(`Agent Flow retirement incomplete: ${error}`, 'Plugins');
							void captureException(error, { operation: 'plugins:retire-agent-flow' });
						})
						.then(async () => {
							// A feature toggle may have switched off while the sandbox drained.
							const ef = store.get('encoreFeatures', {}) as Record<string, boolean>;
							if (ef.plugins !== true) return;
							const startupCurrent = () =>
								pluginStartupToken === startupToken &&
								pluginManager === manager &&
								(store.get('encoreFeatures', {}) as Record<string, boolean>).plugins === true;
							await seedBundledPlugins({
								isActive: startupCurrent,
								trustedKeys: trustedKeysFor,
								onLog: (message) => logger.info(message, 'Plugins'),
								onError: (error) => void captureException(error),
							});
							if (!startupCurrent()) return;
							await manager.refresh();
							if (!startupCurrent()) return;
							manager.startWatching();
							pluginScheduler?.start();
						})
						.catch((error) => void captureException(error, { operation: 'plugins:startup' }));
				},
				stopAll: () => {
					pluginStartupToken = {};
					pluginManager?.stopWatching();
					pluginScheduler?.stop();
					pluginManager?.stopAllSandboxes();
					// After the sandboxes, so per-plugin onStop hooks fire first.
					pluginBackgroundSupervisor?.stopAll();
					pluginGroupingRegistry?.clearAll();
					// The flag is off now, so this empties the registry: no contribution
					// outlives the feature.
					pluginManager?.refresh();
				},
			},
		};
		encoreLifecycle.attach(firstPartySupervisors, store.get('encoreFeatures'));
		const firstPartyBridges: Partial<Record<FirstPartyEncoreFlag, FirstPartyPluginBridge>> = {};
		for (const flag of Object.keys(FIRST_PARTY_PLUGINS) as FirstPartyEncoreFlag[]) {
			firstPartyBridges[flag] = new FirstPartyPluginBridge(FIRST_PARTY_PLUGINS[flag], {
				settingsStore: store as unknown as {
					get: (key: string) => unknown;
					set: (key: string, value: unknown) => void;
				},
				readGrants: grantsOf,
				mintFirstPartyGrants,
				revokeGrants: (pluginId) => authStore.revoke(pluginId),
				supervisor: firstPartySupervisors[flag],
			});
		}
		setFirstPartyBridges(firstPartyBridges);

		// Issue #1250 visibility: throttle the "dispatch blocked" toast per plugin
		// so a message loop hitting an out-of-date allowlist can't spam the user.
		// The audit log (in onDecision) still records every denial.
		const DISPATCH_DENY_TOAST_THROTTLE_MS = 60_000;
		const dispatchDenyToastAt = new Map<string, number>();

		const pluginBroker = new PermissionBroker({
			getGrants: (pluginId) => grantsOf(pluginId),
			// Structurally exclude the entire Maestro userData/config tree (grants,
			// enable-state, encoreFeatures + every setting, agent-configs,
			// cli-server.json token, the plugins dir, plugin KV, supervisor targets,
			// transcripts) from fs:read AND fs:write, enforced on the symlink-resolved
			// real path so no plugin fs scope can ever reach it.
			protectedPaths: () => [app.getPath('userData'), ...getPluginRunProofProtectedPaths()],
			onDecision: (pluginId, method, decision) => {
				if (decision.allowed) return;
				logger.warn(
					`[Plugins] denied ${method} for "${pluginId}": ${decision.reason ?? ''}`,
					'[Plugins]'
				);
				// A denied agents.dispatch means an out-of-date allowlist: the plugin
				// swallows the RPC error and nothing surfaces to the operator (the
				// #1250 bug - 7 of 9 bound agents silently dead). Raise a throttled
				// toast pointing at the host-managed fix.
				if (method !== 'agents.dispatch') return;
				// Only a stale ALLOW LIST is actionable in Settings. If the plugin holds
				// no agents:dispatch grant at all (never consented, revoked, or invalid),
				// the editor is hidden and an "add the agent" toast would point at a fix
				// the user cannot perform - that denial is a consent problem, logged above.
				if (!grantsOf(pluginId).some((g) => g.capability === 'agents:dispatch')) return;
				const now = Date.now();
				if (now - (dispatchDenyToastAt.get(pluginId) ?? 0) < DISPATCH_DENY_TOAST_THROTTLE_MS) {
					return;
				}
				dispatchDenyToastAt.set(pluginId, now);
				if (!mainWindow || !isWebContentsAvailable(mainWindow)) return;
				const name =
					pluginManager?.getRegistry().records.find((r) => r.id === pluginId)?.manifest?.name ??
					pluginId;
				mainWindow.webContents.send('remote:notifyToast', {
					title: 'Plugin dispatch blocked',
					message: `"${name}" tried to dispatch to an agent that is not in its allow list. Add the agent in Settings -> Plugins.`,
					color: 'orange' as const,
				});
			},
		});

		// Phase 1+2 host services backing the new brokered verbs.
		const pluginActionGuard = new ActionGuard({
			audit: (e) =>
				logger.info(
					`[Plugins] high-risk ${e.capability} by "${e.pluginId}"${e.target ? ` -> ${e.target}` : ''}`,
					'[Plugins]'
				),
		});
		const pluginKvStore = new PluginKvStore({
			baseDir: path.join(app.getPath('userData'), 'plugin-data'),
		});
		const pluginProviderSessions = new PluginAgentSessionBindings(
			path.join(app.getPath('userData'), 'plugin-agent-sessions')
		);
		const relayProjectPath = (agent: SessionInfo): string =>
			agent.sessionSshRemoteConfig?.enabled
				? agent.sessionSshRemoteConfig.workingDirOverride || agent.projectRoot || agent.cwd
				: agent.projectRoot || agent.cwd;
		const markRelaySession = (agent: SessionInfo, providerSessionId: string, backfill = false) => {
			const projectPath = relayProjectPath(agent);
			if (agent.toolType === 'claude-code' || agent.toolType === 'codex') {
				const existing = claudeSessionOriginsStore.get('origins', {})[projectPath]?.[
					providerSessionId
				];
				if (backfill && (typeof existing === 'string' ? existing : existing?.origin) === 'relay') {
					return;
				}
				setClaudeSessionOrigin(claudeSessionOriginsStore, projectPath, providerSessionId, {
					origin: 'relay',
				});
				return;
			}
			const origins = agentSessionOriginsStore.get('origins', {});
			const project = origins[agent.toolType]?.[projectPath] ?? {};
			const existing = project[providerSessionId];
			if (backfill && existing?.origin === 'relay') return;
			origins[agent.toolType] = {
				...origins[agent.toolType],
				[projectPath]: {
					...project,
					[providerSessionId]: { ...existing, origin: 'relay' },
				},
			};
			agentSessionOriginsStore.set('origins', origins);
		};
		// Lazy-load net-egress-guard (and Node's dns module) only when a plugin
		// actually performs an outbound network request.
		let resolvedPluginEgressGuard: EgressGuard | null = null;
		const getPluginEgressGuard = (): EgressGuard => {
			if (!resolvedPluginEgressGuard) {
				const { createEgressGuard } =
					require('./plugins/net-egress-guard') as typeof import('./plugins/net-egress-guard');
				resolvedPluginEgressGuard = createEgressGuard({
					// The app's own web/CLI server. Loopback + RFC1918 are already blocked by
					// IP classification; this is belt-and-suspenders for a public-bind setup.
					blockedPorts: () => {
						const p = webServer?.getPort();
						return typeof p === 'number' && p > 0 ? [p] : [];
					},
				});
			}
			return resolvedPluginEgressGuard;
		};
		const pluginEgressGuard: EgressGuard = {
			assertUrlAllowed: (url) => getPluginEgressGuard().assertUrlAllowed(url),
			lookup: (hostname, options, callback) =>
				getPluginEgressGuard().lookup(hostname, options, callback),
			get dispatcher() {
				return getPluginEgressGuard().dispatcher;
			},
		};

		// net:connect host sink. The SINK owns the raw ws.WebSocket objects; the
		// handler (plugin-host-handlers) owns the socketId -> {pluginId,url} map it
		// uses to re-authorize send/close and to count sockets per plugin. The
		// connect is pinned to the egress-guard lookup (same SSRF/DNS-rebind defense
		// as net.fetch) and inbound frame size is capped by maxPayload; the handler
		// already refused anything but wss:// and any untrusted plugin before here.
		const PLUGIN_SOCKET_MAX_FRAME_BYTES = 64 * 1024;
		const pluginSockets = new Map<string, Map<string, WebSocket>>();
		// Set by the handler (via registerNetSocketRelease). Lets a self-closing
		// socket (remote close / error) free the handler's per-plugin quota slot, so
		// a normal server-initiated close does not leak a stale count toward the cap.
		let pluginNetSocketRelease: ((pluginId: string, socketId: string) => void) | undefined;
		// v1: headers are dropped entirely. The connect URL and the broker host-scope
		// grant are the only client-controlled inputs; a plugin cannot smuggle a
		// forged Host/Origin/Authorization header. If a future gateway needs a bearer
		// token, add a narrow host-validated allowlist here - never a passthrough.
		const sanitizePluginSocketHeaders = (_headers: unknown): undefined => undefined;
		const dropPluginSocket = (pluginId: string, socketId: string): void => {
			const forPlugin = pluginSockets.get(pluginId);
			forPlugin?.delete(socketId);
			if (forPlugin && forPlugin.size === 0) pluginSockets.delete(pluginId);
		};
		const hostnameForAudit = (url: string): string => {
			try {
				return new URL(url).hostname;
			} catch {
				return url;
			}
		};
		const pluginNetConnect = async (
			pluginId: string,
			url: string,
			opts: { protocols?: unknown; headers?: unknown }
		): Promise<{ socketId: string }> => {
			const socketId = `net_${Date.now()}_${Math.random().toString(36).slice(2)}`;
			const protocols = Array.isArray(opts.protocols)
				? (opts.protocols.filter((p) => typeof p === 'string') as string[])
				: undefined;
			const ws = new WebSocket(url, protocols, {
				// Pin the TLS connect to the validated address (loopback / RFC1918 /
				// link-local / metadata are already refused by the classifier). The
				// guard's lookup is runtime-compatible with Node's LookupFunction; the
				// cast bridges the type-only `family` widening (string variants) the
				// same way net.fetch casts the undici dispatcher.
				agent: new https.Agent({
					lookup: pluginEgressGuard.lookup as unknown as LookupFunction,
				}),
				handshakeTimeout: 15_000,
				maxPayload: PLUGIN_SOCKET_MAX_FRAME_BYTES,
				headers: sanitizePluginSocketHeaders(opts.headers),
			});
			const forPlugin = pluginSockets.get(pluginId) ?? new Map<string, WebSocket>();
			forPlugin.set(socketId, ws);
			pluginSockets.set(pluginId, forPlugin);
			const push = (payload: Record<string, unknown>): void => {
				pluginSandboxHost?.pushEvent(pluginId, {
					topic: `net.connect:${socketId}`,
					at: new Date().toISOString(),
					payload: { socketId, ...payload },
				});
			};
			ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
				// Defensive inbound cap on top of maxPayload.
				const buf = Array.isArray(data)
					? Buffer.concat(data)
					: Buffer.isBuffer(data)
						? data
						: Buffer.from(data as ArrayBuffer);
				if (buf.byteLength > PLUGIN_SOCKET_MAX_FRAME_BYTES) {
					push({ type: 'error', message: 'inbound frame exceeds size limit' });
					return;
				}
				push({ type: 'message', data: buf.toString('utf8'), binary: isBinary });
			});
			ws.on('close', (code: number, reason: Buffer) => {
				push({ type: 'close', code, reason: reason.toString('utf8') });
				dropPluginSocket(pluginId, socketId);
				// Free the handler's quota slot for this self-closed socket. (ws emits
				// 'close' after 'error' too, so this covers fatal errors as well.)
				pluginNetSocketRelease?.(pluginId, socketId);
			});
			ws.on('error', (err: Error) => {
				// Message string only: never leak the Error object / stack to a plugin.
				push({ type: 'error', message: err.message });
			});
			// Resolve as soon as the socket is created and tracked; the plugin observes
			// the actual OPEN via the first event on the topic (simpler than buffering
			// an open handshake here, and handshakeTimeout still bounds a stuck
			// connect). A send before OPEN is rejected by pluginNetSend.
			logger.info(
				`net.connect by "${pluginId}" -> ${hostnameForAudit(url)} (socket ${socketId})`,
				'[PluginAudit]'
			);
			return { socketId };
		};
		const pluginNetSend = async (
			pluginId: string,
			socketId: string,
			data: string
		): Promise<{ ok: true }> => {
			const ws = pluginSockets.get(pluginId)?.get(socketId);
			if (!ws) throw new Error('net.send: unknown socketId');
			if (ws.readyState !== WebSocket.OPEN) throw new Error('net.send: socket not open');
			ws.send(data);
			return { ok: true };
		};
		const pluginNetClose = async (
			pluginId: string,
			socketId: string,
			code?: number,
			reason?: string
		): Promise<{ ok: true }> => {
			const ws = pluginSockets.get(pluginId)?.get(socketId);
			try {
				ws?.close(code, reason);
			} catch {
				// best-effort: the socket may already be closing/closed
			}
			dropPluginSocket(pluginId, socketId);
			return { ok: true };
		};

		// Loose view of the settings store for dynamic plugin-namespaced keys.
		const pluginSettingsStore = store as unknown as {
			get(key: string): unknown;
			set(key: string, value: unknown): void;
			delete(key: string): void;
		};
		const pluginSettingsGet = (key: string): unknown => pluginSettingsStore.get(key);
		const pluginSettingsSet = (key: string, value: unknown): void =>
			pluginSettingsStore.set(key, value);
		const pluginSettingsDeleteNamespace = (prefix: string): void =>
			pluginSettingsStore.delete(prefix.replace(/\.$/, ''));
		const pluginSessionsList = (): PluginSessionMetadata[] => {
			const cliBusySessionIds = getSessionIdsBusyWithCli();
			const sessions = getLiveSessions() as Array<Record<string, unknown>>;
			return sessions
				.filter((s) => typeof s?.id === 'string')
				.map((s) => ({
					id: s.id as string,
					...(typeof s.name === 'string' ? { title: s.name } : {}),
					...(typeof s.toolType === 'string' ? { agentId: s.toolType } : {}),
					status: isAgentBusy(
						{
							id: s.id as string,
							activeTabId: s.activeTabId as string | undefined,
							aiTabs: s.aiTabs as Array<{ id?: string }> | undefined,
						},
						processManager,
						cliBusySessionIds
					)
						? 'busy'
						: typeof s.state === 'string'
							? s.state
							: typeof s.status === 'string'
								? s.status
								: 'idle',
					...(typeof s.createdAt === 'number' ? { createdAt: s.createdAt } : {}),
					...(typeof s.updatedAt === 'number' ? { updatedAt: s.updatedAt } : {}),
					...(typeof s.cwd === 'string' ? { projectPath: s.cwd } : {}),
				}));
		};

		const pluginSessionsRaw = (): Array<Record<string, unknown>> =>
			(sessionsStore.get('sessions', []) as Array<Record<string, unknown>>).filter(
				(s) => typeof s?.id === 'string'
			);
		const setPluginSessionsRaw = (sessions: Array<Record<string, unknown>>): void => {
			sessionsStore.set('sessions', sessions as never);
			// Plugin create/delete changes the agent list without going through the
			// sessions persistence handlers, so refresh the crash-report inventory here.
			noteSentryAgentInventory(sessions);
		};
		const pluginTabsList = (sessionId?: string): PluginTabMetadata[] => {
			const out: PluginTabMetadata[] = [];
			for (const session of pluginSessionsRaw()) {
				if (sessionId && session.id !== sessionId) continue;
				const projectPath =
					typeof session.cwd === 'string'
						? session.cwd
						: typeof session.projectRoot === 'string'
							? session.projectRoot
							: undefined;
				for (const tab of Array.isArray(session.aiTabs) ? session.aiTabs : []) {
					if (!tab || typeof tab !== 'object') continue;
					const rec = tab as Record<string, unknown>;
					if (typeof rec.id !== 'string') continue;
					out.push({
						id: rec.id,
						sessionId: session.id as string,
						type: 'ai',
						...(typeof rec.name === 'string' ? { title: rec.name } : {}),
						...(typeof rec.state === 'string' ? { status: rec.state } : {}),
						...(typeof rec.createdAt === 'number' ? { createdAt: rec.createdAt } : {}),
						...(rec.agentSessionId === null || typeof rec.agentSessionId === 'string'
							? { agentSessionId: rec.agentSessionId as string | null }
							: {}),
						...(projectPath ? { projectPath } : {}),
					});
				}
				for (const tab of Array.isArray(session.terminalTabs) ? session.terminalTabs : []) {
					if (!tab || typeof tab !== 'object') continue;
					const rec = tab as Record<string, unknown>;
					if (typeof rec.id !== 'string') continue;
					out.push({
						id: rec.id,
						sessionId: session.id as string,
						type: 'terminal',
						...(typeof rec.name === 'string' ? { title: rec.name } : {}),
						...(typeof rec.state === 'string' ? { status: rec.state } : {}),
						...(typeof rec.createdAt === 'number' ? { createdAt: rec.createdAt } : {}),
						...(projectPath ? { projectPath } : {}),
					});
				}
			}
			return out;
		};
		const pluginTabsCreate = async (
			params: Record<string, unknown>
		): Promise<PluginTabMetadata | null> => {
			const sessions = pluginSessionsRaw();
			const targetId =
				typeof params.sessionId === 'string'
					? params.sessionId
					: typeof sessionsStore.get('activeSessionId', '') === 'string'
						? (sessionsStore.get('activeSessionId', '') as string)
						: '';
			const session = sessions.find((s) => s.id === targetId);
			if (!session) return null;
			const now = Date.now();
			const tabId = crypto.randomUUID();
			const name = typeof params.title === 'string' ? params.title : null;
			const tab = {
				id: tabId,
				agentSessionId: null,
				name,
				starred: false,
				logs: [],
				inputValue: '',
				stagedImages: [],
				createdAt: now,
				state: 'idle',
			};
			const nextSession = {
				...session,
				aiTabs: [...(Array.isArray(session.aiTabs) ? session.aiTabs : []), tab],
				activeTabId: tabId,
				activeFileTabId: null,
				activeBrowserTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai',
				unifiedTabOrder: [
					...(Array.isArray(session.unifiedTabOrder) ? session.unifiedTabOrder : []),
					{ type: 'ai', id: tabId },
				],
				updatedAt: now,
			};
			setPluginSessionsRaw(sessions.map((s) => (s.id === session.id ? nextSession : s)));
			return {
				id: tabId,
				sessionId: session.id as string,
				type: 'ai',
				...(name ? { title: name } : {}),
				status: 'idle',
				createdAt: now,
				agentSessionId: null,
				...(typeof session.cwd === 'string' ? { projectPath: session.cwd } : {}),
			};
		};
		/**
		 * Main-side mirror of the renderer's `aiTabFocusFields()`
		 * (`src/renderer/utils/tabHelpers`): land a session on an AI tab by
		 * clearing every non-AI view that would otherwise outrank it in the render
		 * precedence. Shared by `tabs.focus` and `sessions.focus` so the two plugin
		 * verbs can never drift into different notions of "focused".
		 */
		const pluginAiFocusFields = (tabId?: string): Record<string, unknown> => ({
			...(tabId ? { activeTabId: tabId } : {}),
			activeFileTabId: null,
			activeBrowserTabId: null,
			activeTerminalTabId: null,
			inputMode: 'ai',
			activeGroupId: null,
		});
		// Plugin focus verbs write sessionsStore directly, so they never reach the
		// sessions:setActiveSessionId IPC handler where session.activated is emitted
		// for event subscribers. Emit here so plugins observing focus changes see
		// plugin-driven jumps, not only user-driven Left Bar navigation.
		const emitPluginSessionActivated = (sessionId: string): void => {
			if (!sessionId) return;
			pluginEventBus?.emit({
				topic: 'session.activated',
				at: new Date().toISOString(),
				payload: { sessionId },
			});
			// Keep the persistence-layer dedupe in sync: flushSessionActivated guards
			// repeats with its own last-emitted id, and this direct emit bypasses it.
			// Without recording here, a later user navigation back to the previously
			// focused session would be wrongly suppressed (see PersistenceHandlers).
			noteSessionActivatedInPersistence?.(sessionId);
		};
		const pluginTabsFocus = async (tabId: string): Promise<boolean> => {
			const sessions = pluginSessionsRaw();
			let focused = false;
			let focusedSessionId: string | undefined;
			const next = sessions.map((session) => {
				if ((Array.isArray(session.aiTabs) ? session.aiTabs : []).some((t) => t?.id === tabId)) {
					focused = true;
					focusedSessionId = session.id as string;
					sessionsStore.set('activeSessionId', session.id as string);
					return { ...session, ...pluginAiFocusFields(tabId) };
				}
				if (
					(Array.isArray(session.terminalTabs) ? session.terminalTabs : []).some(
						(t) => t?.id === tabId
					)
				) {
					focused = true;
					focusedSessionId = session.id as string;
					sessionsStore.set('activeSessionId', session.id as string);
					return {
						...session,
						activeTerminalTabId: tabId,
						activeFileTabId: null,
						activeBrowserTabId: null,
						inputMode: 'terminal',
					};
				}
				return session;
			});
			if (focused) {
				setPluginSessionsRaw(next);
				if (focusedSessionId) emitPluginSessionActivated(focusedSessionId);
			}
			return focused;
		};
		/**
		 * Jump the user to an existing session (the `sessions.focus` verb). Without
		 * a tabId it keeps whichever AI tab the session already had active, falling
		 * back to its first AI tab; with one, that tab must belong to the session or
		 * the call is rejected rather than silently landing somewhere else.
		 */
		const pluginSessionsFocus = async (sessionId: string, tabId?: string): Promise<boolean> => {
			const sessions = pluginSessionsRaw();
			const session = sessions.find((s) => s.id === sessionId);
			if (!session) return false;
			const aiTabs = (Array.isArray(session.aiTabs) ? session.aiTabs : []) as Array<
				Record<string, unknown> | undefined
			>;
			const hasAiTab = (id: unknown) =>
				typeof id === 'string' && aiTabs.some((t) => t?.id === id) ? id : undefined;
			if (tabId !== undefined && !hasAiTab(tabId)) return false;
			const target =
				tabId ??
				hasAiTab(session.activeTabId) ??
				(typeof aiTabs[0]?.id === 'string' ? (aiTabs[0].id as string) : undefined);
			sessionsStore.set('activeSessionId', sessionId);
			setPluginSessionsRaw(
				sessions.map((s) => (s.id === sessionId ? { ...s, ...pluginAiFocusFields(target) } : s))
			);
			emitPluginSessionActivated(sessionId);
			// The store write above is only the persistence path: the renderer's
			// Zustand session store is canonical and reads main's store only at
			// startup, then flushes its own tree back down - so a main-side write is
			// invisible to the live UI and gets clobbered on the next flush. Push a
			// focus-request event alongside it so a renderer listener applies the
			// jump through the same canonical helpers, moving the visible workspace.
			safeSend('sessions:focus-request', { sessionId, tabId: target });
			return true;
		};
		const pluginTabsClose = async (tabId: string): Promise<boolean> => {
			const sessions = pluginSessionsRaw();
			let closed = false;
			const next = sessions.map((session) => {
				const aiTabs = Array.isArray(session.aiTabs) ? session.aiTabs : [];
				const terminalTabs = Array.isArray(session.terminalTabs) ? session.terminalTabs : [];
				if (aiTabs.some((t) => t?.id === tabId)) {
					closed = true;
					const remaining = aiTabs.filter((t) => t?.id !== tabId);
					return {
						...session,
						aiTabs: remaining,
						activeTabId:
							session.activeTabId === tabId
								? ((remaining[0] as Record<string, unknown> | undefined)?.id ?? '')
								: session.activeTabId,
						unifiedTabOrder: Array.isArray(session.unifiedTabOrder)
							? session.unifiedTabOrder.filter((t) => t?.id !== tabId)
							: [],
					};
				}
				if (terminalTabs.some((t) => t?.id === tabId)) {
					closed = true;
					const remaining = terminalTabs.filter((t) => t?.id !== tabId);
					return {
						...session,
						terminalTabs: remaining,
						activeTerminalTabId:
							session.activeTerminalTabId === tabId ? null : session.activeTerminalTabId,
						unifiedTabOrder: Array.isArray(session.unifiedTabOrder)
							? session.unifiedTabOrder.filter((t) => t?.id !== tabId)
							: [],
					};
				}
				return session;
			});
			if (closed) setPluginSessionsRaw(next);
			return closed;
		};
		const pluginSessionsGet = (sessionId: string): PluginSessionMetadata | null =>
			pluginSessionsList().find((s) => s.id === sessionId) ?? null;
		const { create: pluginSessionsCreate, remove: pluginSessionsDelete } =
			createPluginSessionLifecycle({
				readSessions: pluginSessionsRaw,
				writeSessions: setPluginSessionsRaw,
				flush: flushPendingSessionWrites,
				getActiveSessionId: () => sessionsStore.get('activeSessionId', ''),
				setActiveSessionId: (id) => sessionsStore.set('activeSessionId', id),
				getSupervisor: () => pianolaSupervisor,
			});
		const pluginSessionsUpdate = async (
			sessionId: string,
			patch: Record<string, unknown>
		): Promise<PluginSessionMetadata | null> => {
			const sessions = pluginSessionsRaw();
			let updated: Record<string, unknown> | null = null;
			const next = sessions.map((session) => {
				if (session.id !== sessionId) return session;
				updated = {
					...session,
					...(typeof patch.title === 'string' ? { name: patch.title } : {}),
					...(typeof patch.name === 'string' ? { name: patch.name } : {}),
					...(typeof patch.status === 'string' ? { state: patch.status } : {}),
					updatedAt: Date.now(),
				};
				return updated;
			});
			if (!updated) return null;
			setPluginSessionsRaw(next);
			return pluginSessionsGet(sessionId);
		};
		const pluginListHistoryEntries = async () => {
			const all = [];
			for (const session of pluginSessionsList()) {
				all.push(...(await getHistoryManager().getEntries(session.id)));
			}
			return all;
		};
		const pluginGetHistoryEntry = async (entryId: string) => {
			for (const entry of await pluginListHistoryEntries()) {
				if (entry.id === entryId) return entry;
			}
			return null;
		};
		const pluginRecordDecision = async (pluginId: string, decision: Record<string, unknown>) => {
			const id = crypto.randomUUID();
			const at = Date.now();
			pluginSettingsSet(`plugins.${pluginId}.decisions.${id}`, { ...decision, id, at });
			return { id, at };
		};

		const eventBus = new PluginEventBusImpl({
			isPermitted: (pluginId) => isPermitted(grantsOf(pluginId), 'events:subscribe'),
			hasCapability: (pluginId, capability) => isPermitted(grantsOf(pluginId), capability),
			push: (pluginId, event) => pluginSandboxHost?.pushEvent(pluginId, event) ?? false,
		});
		pluginEventBus = eventBus;

		// Background-service supervision (FC5): registered services survive sandbox
		// crashes via bounded-backoff restart of the owning plugin; the restarted
		// plugin's activate path re-registers. pluginManager is assigned later in
		// this function; both closures read it lazily (never before app-ready use).
		const backgroundSupervisor = new PluginBackgroundSupervisor({
			// refresh() re-reads disk and reconciles sandboxes: it starts every
			// runnable plugin that is not running - i.e. the crashed one.
			restartPlugin: () => pluginManager?.refresh(),
			isPluginEnabled: (pluginId) =>
				pluginManager?.getRegistry().records.some((r) => r.id === pluginId && r.enabled) ?? false,
		});
		pluginBackgroundSupervisor = backgroundSupervisor;

		// Shared FC2/FC3 dispatch sink: resolve a runtime session FAIL-CLOSED
		// (exact session id, else exact UNIQUE name - ambiguity is an error, never
		// a guess), audit the resolved id, then hand the prompt to the renderer -
		// the same single source of truth the web remote path uses. SYNCHRONOUS by
		// design: resolution/renderer failures throw INTO the caller (the scheduler
		// tick's try/catch, the handler's promise chain), never after a false
		// "dispatched" success.
		const dispatchPromptToSession = (
			agentId: string,
			prompt: string
		): { dispatched: true; sessionId: string } => {
			const sessions = getLiveSessions() as Array<{
				id?: string;
				name?: string;
			}>;
			const byId = sessions.find((s) => s.id === agentId);
			const byName = sessions.filter((s) => s.name === agentId);
			const target = byId ?? (byName.length === 1 ? byName[0] : undefined);
			if (!target?.id) {
				throw new Error(
					byName.length > 1
						? `agents.dispatch: "${agentId}" matches ${byName.length} sessions - use the session id`
						: `agents.dispatch: no session "${agentId}"`
				);
			}
			logger.info(
				`agents.dispatch -> session ${target.id} (requested "${agentId}", ${prompt.length} chars)`,
				'[PluginAudit]'
			);
			const win = mainWindow;
			if (!win || win.isDestroyed() || !isWebContentsAvailable(win)) {
				throw new Error('agents.dispatch: no renderer available to run the agent');
			}
			win.webContents.send('remote:executeCommand', target.id, prompt, 'ai');
			return { dispatched: true, sessionId: target.id };
		};

		// Host-owned spawn binary allowlist (FC2 / phase-4 §2). Ships EMPTY -
		// Maestro blesses no helper binaries by default. DEMO_MODE lets the e2e
		// harness bless ONE binary ('e2e-selftest') via an env-supplied absolute
		// path; the registry still enforces every invariant (absolute path, no
		// shells/interpreters, closed env), so the harness cannot bless bash.
		const spawnBinaryRegistry = new SpawnBinaryRegistry({
			onRegister: (entry) =>
				logger.info(
					`[Plugins] spawn binary blessed: ${entry.name} -> ${entry.binaryPath}`,
					'[PluginAudit]'
				),
		});
		if (DEMO_MODE && process.env.MAESTRO_E2E_SPAWN_BINARY) {
			try {
				spawnBinaryRegistry.register({
					name: 'e2e-selftest',
					binaryPath: process.env.MAESTRO_E2E_SPAWN_BINARY,
				});
			} catch (err) {
				logger.warn(`[Plugins] demo spawn blessing rejected: ${String(err)}`, '[Plugins]');
			}
		}

		let serviceAvailable: ((pluginId: string, requirementId: string) => boolean) | undefined;
		let serviceReconcileQueued = false;
		let serviceReconcile: (() => void) | undefined;
		let pluginResourceCleanup: ((pluginId: string) => Promise<void>) | undefined;
		const groupingRegistry = new PluginGroupingRegistry(() => {
			try {
				mainWindow?.webContents.send('plugins:groupings-changed');
			} catch {
				// Renderer may be gone during shutdown; ignore.
			}
		});
		pluginGroupingRegistry = groupingRegistry;
		const runHeadlessAgent: HeadlessAgentRunner = createPluginHeadlessAgentRunner({
			getAgent: (agentId) =>
				(getLiveSessions() as SessionInfo[]).find((session) => session.id === agentId),
			detectAgent: async (type) => {
				const detected = await agentDetector?.getAgent(type);
				return {
					available: detected?.available === true,
					path: detected?.path,
					customPath: detected?.customPath,
				};
			},
			getAgentConfig: getAgentConfigForAgent,
			getGlobalEnvVars: () => store.get('shellEnvVars', {}),
			hasPluginTools: () => (pluginManager?.getContributions().tools.length ?? 0) > 0,
			spawn: (...args) => {
				const mod =
					require('../cli/services/agent-spawner') as typeof import('../cli/services/agent-spawner');
				return mod.spawnAgent(...args);
			},
			recordRelayOrigin: markRelaySession,
			// This builder runs in the main process here, so it asks the System One
			// service directly instead of the WS bridge the CLI goes through, and it
			// reads the agent list from the store instead of the sessions file.
			prepareSystemPrompt: (agent, consultChain) =>
				prepareMaestroSystemPromptCli(agent, {
					readSystemOneAccess: localSystemOneAccess,
					readAgents: () => sessionsStore.get('sessions', []) as SessionInfo[],
					readGroups: () => groupsStore.get('groups', []),
					consultChain,
				}),
			issueRunToken: (agentId, ttlMs, receiptToolId, unattended) =>
				pluginToolRunIdentity.issue(agentId, ttlMs, receiptToolId, unattended),
			getRunReceipts: (token) => pluginToolRunIdentity.getReceipts(token),
			hasRunReceiptOverflow: (token) => pluginToolRunIdentity.hasReceiptOverflowed(token),
			getRunEvidence: (token) => pluginToolRunIdentity.getEvidence(token),
			revokeRunToken: (token) => pluginToolRunIdentity.revoke(token),
			cliScriptPath: resolveMaestroCliScriptPath,
			audit: (agentId, resumed) =>
				logger.info(
					`agents.send -> agent ${agentId} providerSession=${resumed ? 'resume' : 'fresh'}`,
					'[PluginAudit]'
				),
			resolveAutoTurn: resolveAgentAutoTurn,
			noteAutoSessionLaunch,
		});
		const updateRelayAgent = (
			agentId: string,
			update: (
				agent: import('./stores/types').StoredSession
			) => import('./stores/types').StoredSession
		): void => {
			const sessions = sessionsStore.get('sessions', []);
			const baseline = sessions.find((agent) => agent.id === agentId);
			if (!baseline) throw new Error('Relay agent no longer exists');
			const updated = update(baseline);
			sessionsStore.set(
				'sessions',
				sessions.map((agent) => (agent.id === agentId ? updated : agent))
			);
			broadcastSessionLifecycle(undefined, {
				added: [],
				removedIds: [],
				updated: [updated],
				baselines: [baseline],
			});
		};
		const relayConversations = new RelayConversations({
			baseDir: path.join(app.getPath('userData'), 'relay-conversations'),
			getAgent: (id) => sessionsStore.get('sessions', []).find((agent) => agent.id === id),
			updateAgent: updateRelayAgent,
			flush: flushPendingSessionWrites,
			run: runHeadlessAgent,
			loadTranscript: async (agentId, providerSessionId) => {
				const agent = (sessionsStore.get('sessions', []) as unknown as SessionInfo[]).find(
					(candidate) => candidate.id === agentId
				);
				if (!agent) throw new Error('Relay agent not found');
				const storage = getSessionStorage(agent.toolType);
				if (!storage) throw new Error('Relay provider transcript unavailable');
				const remoteId = agent.sessionSshRemoteConfig?.enabled
					? agent.sessionSshRemoteConfig.remoteId
					: null;
				const ssh = remoteId ? getSshRemoteById(remoteId) : undefined;
				const transcript = await storage.readSessionMessages(
					relayProjectPath(agent),
					providerSessionId,
					{ offset: 0, limit: 500 },
					ssh
				);
				return transcriptMessagesToLogEntries(stripSynopsisTurns(transcript.messages));
			},
		});
		// Only spawn the relay ledger worker if plugins are enabled or a persisted
		// relay-conversations directory already exists on disk; run non-blocking so
		// it never delays creating the main BrowserWindow.
		const relayBaseDir = path.join(app.getPath('userData'), 'relay-conversations');
		if (isEncoreFeatureEnabled(store, 'plugins') || existsSync(relayBaseDir)) {
			void relayConversations
				.reconcileInterrupted()
				.catch(() =>
					logger.warn('Relay receipts unavailable; continuity remains closed', 'Plugins')
				);
		}
		onHeadlessAgentActivityChange(() => {
			safeSend('process:headlessActivity', getHeadlessAgentActivity());
		});
		setHeadlessAgentRunner(runHeadlessAgent);
		const primitiveIdentityFor = (id: string, allowStopped = false) => {
			if (
				!isEncoreFeatureEnabled(store, 'plugins') ||
				(!allowStopped && !pluginSandboxHost?.isAcceptingServiceCalls(id))
			)
				throw new PluginAuthorityError('PLUGIN_DENIED');
			const record = pluginManager
				?.getActiveRecords()
				.find((r) => r.id === id && r.signature?.status === 'trusted');
			if (!record) throw new PluginAuthorityError('PLUGIN_DENIED');
			const identity = authStore.entryIdentity(record.id);
			if (
				!identity ||
				!authStore.verify(
					id,
					identity,
					(record.manifest?.permissions ?? []).map((p) => p.capability)
				).authorized
			)
				throw new PluginAuthorityError('PLUGIN_DENIED');
			return identity;
		};
		const preparePrimitive = async (id: string, allowStopped = false) => {
			const prior = primitiveIdentityFor(id, allowStopped);
			const record = pluginManager?.getActiveRecords().find((r) => r.id === id);
			if (!record) throw new PluginAuthorityError('PLUGIN_DENIED');
			const identity = await pluginManager!.prepareToolRecordCurrent(record);
			const current = primitiveIdentityFor(id, allowStopped);
			if (
				!identity ||
				canonicalJson(identity) !== canonicalJson(current) ||
				canonicalJson(prior) !== canonicalJson(current)
			)
				throw new PluginAuthorityError('PLUGIN_DENIED');
			return identity;
		};
		const capturePrimitive = (id: string) => {
			const identity = primitiveIdentityFor(id);
			const lifetime = pluginSandboxHost!.capturePrimitiveLifetime(id);
			return {
				...lifetime,
				prepare: async () => {
					lifetime.assertActive();
					const fresh = await preparePrimitive(id);
					if (canonicalJson(fresh) !== canonicalJson(identity))
						throw new PluginAuthorityError('PLUGIN_DENIED');
					lifetime.assertActive();
				},
				assertActive: () => {
					lifetime.assertActive();
					const current = primitiveIdentityFor(id);
					if (
						current.contentHash !== identity.contentHash ||
						current.signerKey !== identity.signerKey ||
						current.signatureStatus !== identity.signatureStatus
					)
						throw new PluginAuthorityError('PLUGIN_DENIED');
					lifetime.assertActive();
				},
			};
		};
		const assertPrimitiveAllowed = (
			id: string,
			capability: PluginCapability,
			target: string,
			allowStopped = false
		) => {
			primitiveIdentityFor(id, allowStopped);
			if (!isPermitted(grantsOf(id), capability, target))
				throw new PluginAuthorityError('PLUGIN_DENIED');
		};
		const primitiveState: PluginPrivateState = new PluginPrivateState({
			store: authStore,
			identity: pluginToolRunIdentity,
			confirmation: new PluginConfirmationWindows(__dirname),
			identityFor: primitiveIdentityFor,
			capture: capturePrimitive,
			assertAllowed: assertPrimitiveAllowed,
			assertDeclared: (id, cap) => {
				if (!pluginManager?.getRequestedPermissions(id)?.some((p) => p.capability === cap))
					throw new PluginAuthorityError('PLUGIN_DENIED');
			},
			stopTls: (id) => primitiveTls.stopPlugin(id),
		});
		const primitiveTls: PluginTlsHost = new PluginTlsHost({
			generation: (id) => pluginSandboxHost!.getToolGeneration(id),
			identity: pluginToolRunIdentity,
			egress: pluginEgressGuard,
			capture: capturePrimitive,
			assertEndpoint: (id, scope) => assertPrimitiveAllowed(id, 'net:tls', scope),
			encodeSecret: (id, endpoint, ref, check) =>
				primitiveState.encodeSecret(id, endpoint, ref, check),
		});
		const primitiveEvents = new PluginCueEvents({
			store: authStore,
			identity: pluginToolRunIdentity,
			identityFor: primitiveIdentityFor,
			prepareIdentityFor: preparePrimitive,
			capture: capturePrimitive,
			generation: (id) => pluginSandboxHost!.getToolGeneration(id),
			assertAllowed: (id, topic, queued) =>
				assertPrimitiveAllowed(id, 'events:publish', topic, queued),
			receipts: new CueReceiptStore(
				path.join(app.getPath('userData'), 'cue-plugin-receipts'),
				path.join(app.getPath('userData'), 'cue.db'),
				authStore,
				(id) => authenticatedPluginReceiptBaseline(id, authStore)
			),
		});
		configurePluginCueHost(primitiveEvents);
		authStore.onPluginAuthorizationChange((id) => {
			// Preserve authenticated history before revoke/reconsent removes its identity.
			// Failure can never prevent authority reduction; unknown rows stay fail-closed.
			try {
				checkpointPluginEventReceipts(id, authStore);
			} catch {
				logger.warn('Plugin receipt checkpoint unavailable; history retained', 'Plugins');
			}
			pluginToolRunIdentity.revokePlugin(id);
			primitiveEvents.stopPlugin(id);
			void primitiveTls.stopPlugin(id).catch(() => {});
		});
		const pluginPrimitives = new PluginPrimitives({
			identity: pluginToolRunIdentity,
			state: primitiveState,
			tls: primitiveTls,
			events: primitiveEvents,
			capture: capturePrimitive,
		});

		const sandboxHost = new PluginSandboxHost({
			toolIdentity,
			prepareToolPluginActive: async (id) => {
				await preparePrimitive(id);
			},
			assertToolPluginActive: (pluginId) => {
				assertToolOwnerActive();
				const record = getRecord(toolOwner!.getRegistry(), pluginId);
				if (!record) throw new PluginAuthorityError('PLUGIN_DENIED');
				assertToolRecordActive(record);
			},
			broker: pluginBroker,
			handlers: buildHostCallHandlers({
				primitives: pluginPrimitives,
				serviceManifest: (id) =>
					pluginManager
						?.getActiveRecords()
						.find((r) => r.id === id && r.signature?.status === 'trusted')?.manifest ?? undefined,
				serviceCancelProvider: (id, callId) => {
					pluginSandboxHost?.pushEvent(id, {
						topic: 'services.cancel',
						at: new Date().toISOString(),
						payload: { callId },
					});
				},
				serviceRunning: (id) => pluginSandboxHost?.isAcceptingServiceCalls(id) === true,
				serviceAllowed: (id, capability, target) => isPermitted(grantsOf(id), capability, target),
				serviceInvoke: (id, command, request, signal, timeoutMs) =>
					pluginSandboxHost
						? pluginSandboxHost.invokeTool(id, command, request, {
								signal,
								timeoutMs,
								service: true,
							})
						: Promise.reject(new Error('ServiceUnavailable')),
				registerServiceReconcile: (reconcile) => {
					serviceReconcile = reconcile;
				},
				registerServiceAvailability: (available) => {
					serviceAvailable = available;
				},
				serviceChanged: () => {
					if (serviceReconcileQueued) return;
					serviceReconcileQueued = true;
					queueMicrotask(() => {
						serviceReconcileQueued = false;
						pluginManager?.reconcileServiceDependencies();
						cueEngine?.retryPendingPluginEvents();
					});
				},
				broker: pluginBroker,
				actionGuard: pluginActionGuard,
				kvStore: pluginKvStore,
				eventBus,
				egressGuard: pluginEgressGuard,
				settingsGet: pluginSettingsGet,
				settingsSet: pluginSettingsSet,
				settingsDeleteNamespace: pluginSettingsDeleteNamespace,
				sessionsList: pluginSessionsList,
				sessionsGet: pluginSessionsGet,
				groupingRegistry,
				isDeclaredGrouping: (pluginId, localId) =>
					pluginManager
						?.getContributions()
						.groupings.some(
							(grouping) => grouping.pluginId === pluginId && grouping.localId === localId
						) ?? false,
				sessionsCreate: pluginSessionsCreate,
				sessionsUpdate: pluginSessionsUpdate,
				sessionsDelete: pluginSessionsDelete,
				sessionsFocus: pluginSessionsFocus,
				tabsList: pluginTabsList,
				tabsCreate: pluginTabsCreate,
				tabsFocus: pluginTabsFocus,
				tabsClose: pluginTabsClose,
				listHistoryEntries: pluginListHistoryEntries,
				getHistoryEntry: pluginGetHistoryEntry,
				readSessionTranscript: (sessionId) => getHistoryManager().getEntries(sessionId),
				assertTranscriptReadAllowed: (pluginId) => {
					const reg = pluginManager?.getRegistry();
					const rec = reg?.records?.find((r) => r.id === pluginId);
					const trusted = rec?.signature?.status === 'trusted';
					const reason = transcriptReadEgressConflict(grantsOf(pluginId), { trusted });
					if (reason) throw new Error(reason);
				},
				auditTranscriptRead: (pluginId, info) => {
					logger.info(
						`transcripts.read by "${pluginId}" session=${info.sessionId} project=${info.projectPath ?? '(none)'} fields=[${info.fields.join(',')}] rows=${info.count}`,
						'[PluginAudit]'
					);
				},
				appendSessionTranscript: async (sessionId, projectPath, entries) => {
					for (const entry of entries) {
						await getHistoryManager().addEntry(sessionId, projectPath, entry);
					}
				},
				auditTranscriptWrite: (pluginId, info) => {
					logger.info(
						`transcripts.append by "${pluginId}" session=${info.sessionId} project=${info.projectPath} rows=${info.count}`,
						'[PluginAudit]'
					);
				},
				recordDecision: pluginRecordDecision,
				openExternal: async (url, opts) => {
					if (DEMO_MODE) {
						// [E2eGaps] An isolated demo instance must not open real browsers;
						// the audit line is what the e2e PASS row asserts.
						logger.info(`shell.openExternal by plugin -> ${url} (demo no-op)`, '[PluginAudit]');
						return;
					}
					// A `file:` URL (the broker passes one only under a `file:` scope)
					// opens like a clicked link: an app, script or installer is revealed.
					await openExternalUrl(url, opts as OpenExternalOptions);
				},
				powerPreventSleep: (reason) => powerManager.addBlockReason(reason),
				powerReleaseSleep: (reason) => powerManager.removeBlockReason(reason),
				registerResourceCleanup: (cleanup) => {
					pluginResourceCleanup = cleanup;
				},
				backgroundRegister: async (pluginId, service) =>
					backgroundSupervisor.register(pluginId, service),
				backgroundUnregister: async (pluginId, serviceId) =>
					backgroundSupervisor.unregister(pluginId, serviceId),
				backgroundList: (pluginId) => backgroundSupervisor.health(pluginId),
				storageSqlBaseDir: path.join(app.getPath('userData'), 'plugin-data', 'sql'),
				pushPluginEvent: (pluginId, event) =>
					pluginSandboxHost?.pushEvent(pluginId, event) ?? false,
				// [UiCommandeer] TEMP self-verify wiring for WS-ui-command. Main to
				// integrate canonically (index.ts also takes act-verbs). The dep type
				// is now (commandId, args?) => Promise<boolean>, so the old `() => false`
				// stub no longer type-checks; this round-trips to the renderer's shared
				// command registry (the SAME registry the command palette is built from).
				runUiCommand: createRunUiCommand(() => mainWindow),
				isHostViewsEnabled: arePluginHostViewsEnabled,
				getHostView: (pluginId, localId) => pluginHostViews.getDeclared(pluginId, localId),
				forwardHostView: (pluginId, operation, localId, blocks) => {
					if (operation === 'remove') return pluginHostViews.remove(pluginId, localId);
					return blocks === undefined ? false : pluginHostViews.update(pluginId, localId, blocks);
				},
				// ui.panelPost: resolve the caller's LOCAL panel id against its own
				// declarations (a foreign or already-namespaced id never matches), then
				// broadcast the validated, size-capped JSON to every renderer. The
				// renderer hands it to the matching panel webview; nothing evaluates it.
				getPanel: (pluginId, localId) =>
					pluginManager
						?.getContributions()
						.panels.find((p) => p.pluginId === pluginId && p.localId === localId) ?? null,
				panelPost: (pluginId, panelId, data) => {
					safeSend('plugins:panel-data', { pluginId, panelId, data });
				},
				// ui.openPanel/closePanel/togglePanel: a pure show/hide signal for the
				// caller's own modal panel, already resolved and namespaced by the
				// handler. The renderer owns the single modal-panel mount, so all main
				// does is broadcast the requested action.
				panelVisibility: (pluginId, panelId, action) => {
					safeSend('plugins:panel-visibility', { pluginId, panelId, action });
				},
				listAgents: () => {
					const sessions = getLiveSessions() as Array<{
						id?: string;
						name?: string;
						cwd?: string;
						toolType?: string;
						parentSessionId?: string;
					}>;
					return sessions
						.filter((s) => typeof s?.id === 'string')
						.map((s) => ({
							id: s.id as string,
							name: s.name ?? '',
							...(s.cwd ? { cwd: s.cwd } : {}),
							...(s.toolType ? { toolType: s.toolType } : {}),
							...(typeof s.parentSessionId === 'string' && s.parentSessionId
								? { parentSessionId: s.parentSessionId }
								: {}),
						}));
				},
				// agents.dispatch + process.spawn (FC2, Plans/feature-complete-workplan.md):
				// LIVE as of the FC1 trusted-to-run gate landing. Every call still
				// traverses the full phase-4 pipeline in plugin-host-handlers:
				// trusted-signed plugin + allowlist-scoped grant naming the exact
				// target + separate high-risk consent (+ unattended for scheduler
				// paths) + ActionGuard high caps + audit-before-effect. These sinks
				// are the LAST hop, not a gate.
				// Trust source for assertTrustedActVerb: the live registry's verified
				// signature status. Lazy - pluginManager is assigned below; handlers
				// only run once the sandbox is up. Fail-closed when absent.
				isPluginTrusted: (pluginId) =>
					pluginManager?.getRegistry().records.find((r) => r.id === pluginId)?.signature?.status ===
					'trusted',
				getPluginSignature: (pluginId) =>
					pluginManager?.getRegistry().records.find((record) => record.id === pluginId)?.signature,
				dispatch: async (agentId, prompt) => dispatchPromptToSession(agentId, prompt),
				sendAgent: runHeadlessAgent,
				generateTitle: async (agentId, firstMessage, signal) => {
					const session = (getLiveSessions() as SessionInfo[]).find(
						(candidate) => candidate.id === agentId
					);
					if (!session) throw new Error(`agents.generateTitle: no agent "${agentId}"`);
					return generateTabName(
						{
							getProcessManager: () => processManager,
							getAgentDetector: () => agentDetector,
							agentConfigsStore,
							settingsStore: store,
						},
						{
							userMessage: firstMessage,
							agentType: session.toolType,
							cwd: session.cwd,
							sessionSshRemoteConfig: session.sessionSshRemoteConfig,
							sessionCustomEnvVars: session.customEnvVars,
							sessionCustomPath: session.customPath,
							enableMaestroP: session.enableMaestroP,
							maestroPMode: session.maestroPMode,
							maestroPPath: session.maestroPPath,
							useModelMap: false,
						},
						signal
					);
				},
				providerSessions: pluginProviderSessions,
				relayConversations,
				recordRelayTurn: async (agentId, prompt, result, beforeWrite) => {
					beforeWrite?.();
					const agent = (sessionsStore.get('sessions', []) as SessionInfo[]).find(
						(session) => session.id === agentId
					);
					if (!agent) return;
					if (result.sessionId) markRelaySession(agent, result.sessionId);
					const projectPath = relayProjectPath(agent);
					await getHistoryManager().addEntry(
						agent.id,
						projectPath,
						{
							id: crypto.randomUUID(),
							type: 'RELAY',
							timestamp: Date.now(),
							summary: (result.response || result.error || prompt).slice(0, 500),
							fullResponse: result.response || undefined,
							projectPath,
							sessionId: agent.id,
							agentSessionId: result.sessionId || undefined,
							success: result.success,
						},
						undefined,
						beforeWrite
					);
				},
				// Direct plugin dispatch is never user-present, so it requires the
				// separate unattended consent on TOP of the interactive allowlist grant
				// - the same grant source and check the time-based scheduler uses.
				dispatchUnattendedAllowed: (pluginId, agentId) =>
					isPermittedUnattended(grantsOf(pluginId), 'agents:dispatch', agentId),
				spawn: async (pluginId, spec) => {
					logger.info(
						`process.spawn by "${pluginId}": ${spec.name} (${spec.binaryPath}) argv=${JSON.stringify(spec.args)}`,
						'[PluginAudit]'
					);
					// Shell-less by construction: execFile(binary, argv). Env/cwd are
					// host-owned registry values; output is bounded; never shell:true.
					return await new Promise((resolve, reject) => {
						execFile(
							spec.binaryPath,
							spec.args,
							{
								env: spec.env,
								...(spec.cwd ? { cwd: spec.cwd } : {}),
								timeout: 30_000,
								maxBuffer: 1024 * 1024,
								windowsHide: true,
								shell: false,
							},
							(error, stdout, stderr) => {
								if (error && error.code === undefined) {
									// Spawn-level failure (missing binary, timeout kill).
									reject(new Error(`process.spawn: ${error.message}`));
									return;
								}
								resolve({
									exitCode: typeof error?.code === 'number' ? error.code : 0,
									stdout: String(stdout).slice(0, 64 * 1024),
									stderr: String(stderr).slice(0, 64 * 1024),
								});
							}
						);
					});
				},
				resolveSpawnBinary: (name) => spawnBinaryRegistry.resolve(name),
				// net:connect (persistent wss socket) sinks. Wired together so the
				// handler surface is never partial. The handler enforces wss-only,
				// trust, the broker host-scope grant, the per-plugin socket cap, and
				// the outbound frame cap; these sinks own the raw ws objects and pin
				// the connect to pluginEgressGuard.lookup.
				netConnect: pluginNetConnect,
				netSend: pluginNetSend,
				netClose: pluginNetClose,
				registerNetSocketRelease: (release) => {
					pluginNetSocketRelease = release;
				},
			}),
			onLog: (pluginId, level, message) => {
				logger.info(`[Plugin:${pluginId}] ${level}: ${message}`, '[Plugins]');
			},
			onCrash: (pluginId, code) => {
				const drain = pluginResourceCleanup?.(pluginId);
				pluginHostViews.purge(pluginId);
				groupingRegistry.removePlugin(pluginId);
				logger.warn(`[Plugins] plugin "${pluginId}" crashed (code ${code})`, '[Plugins]');
				backgroundSupervisor.onPluginCrash(
					pluginId,
					code,
					drain ? Promise.resolve(drain) : undefined
				);
				return drain;
			},
			onStop: (pluginId) => {
				const drain = pluginResourceCleanup?.(pluginId);
				pluginHostViews.purge(pluginId);
				groupingRegistry.removePlugin(pluginId);
				backgroundSupervisor.onPluginStopped(pluginId);
				return drain;
			},
		});
		pluginSandboxHost = sandboxHost;
		pluginManager = new PluginManager({
			relayMailReader: createRelayMailReader(pluginPrimitives, pluginBroker),
			toolIdentity,
			toolProofFiles,
			assertToolProofStorageActive,
			assertToolRecordActive,
			prepareToolRecordActive: async (record) => {
				assertToolRecordActive(record);
				const identity = await toolOwner.prepareToolRecordCurrent(record);
				assertToolRecordActive(record);
				const expected = authStore.entryIdentity(record.id);
				if (!expected || canonicalJson(identity) !== canonicalJson(expected))
					throw new PluginAuthorityError('PLUGIN_DENIED');
			},
			serviceAvailable: (id, requirement) => serviceAvailable?.(id, requirement) === true,
			isEnabled: () => isEncoreFeatureEnabled(store, 'plugins'),
			trustedKeys: trustedKeysFor,
			sandbox: sandboxHost,
			// Gate capability-scoped contributions by the SAME live grant source the
			// broker uses: the sealed authorization ledger.
			getGrants: (pluginId) => grantsOf(pluginId),
			// Refresh-time verifier: force-disable an enabled code-tier plugin whose
			// consented identity no longer matches the bytes on disk (tamper), or that
			// was removed, by checking it against the sealed ledger.
			verifyRecord: (record, identity) => {
				if (!identity) return { disable: true };
				const requested = (record.manifest?.permissions ?? []).map((p) => p.capability);
				const result = authStore.verify(record.id, identity, requested);
				return {
					disable: shouldDisablePluginForVerifyResult(result),
				};
			},
			// Complete uninstall (invariant #8): purge the plugin's KV store, its
			// plugins.<id>.* settings, and its event subscriptions.
			purgePluginData: async (id) => {
				authStore.uninstall(id);
				try {
					try {
						primitiveState.purgePlugin(id);
					} finally {
						if (id === RELAY_PLUGIN_ID) await relayConversations.purge();
					}
				} finally {
					pluginProviderSessions.purge(id);
					purgePluginData(id, {
						kvStore: pluginKvStore,
						settingsDeleteNamespace: pluginSettingsDeleteNamespace,
						eventBus,
						hostViews: pluginHostViews,
					});
					groupingRegistry.removePlugin(id);
					backgroundSupervisor.teardown(id);
					purgePluginEventReceipts(id);
				}
			},
			onChange: (registry) => {
				serviceReconcile?.();
				pluginManager?.reconcileServiceDependencies();
				cueEngine?.retryPendingPluginEvents();
				pluginHostViews.sync();
				try {
					mainWindow?.webContents.send(
						'plugins:changed',
						registry,
						pluginManager?.getContributions().panels.map((panel) => panel.id) ?? []
					);
				} catch {
					// Renderer may be gone during shutdown; ignore.
				}
			},
		});
		const toolOwner = pluginManager;

		let consentWindowRef: OpenedConsentWindow | null = null;
		const closeConsentWindow = (): void => {
			try {
				consentWindowRef?.window.close();
			} catch {
				// Already destroyed; ignore.
			}
			consentWindowRef = null;
		};
		// The isolated authorization minter: issues a one-time nonce inside this
		// main-owned open path, opens the dedicated consent window, and accepts a
		// confirm ONLY from that window's frame before minting the approved subset.
		const consentMinter = new ConsentMinter({
			registry: new ConsentNonceRegistry(),
			store: authStore,
			requested: (pluginId) => pluginManager?.getRequestedPermissions(pluginId) ?? [],
			senderStillCurrent: (sender) => {
				const contents = consentWindowRef?.window.webContents;
				return (
					!!contents &&
					!contents.isDestroyed() &&
					contents.id === sender.webContentsId &&
					contents.mainFrame.routingId === sender.frameId &&
					contents.mainFrame.url === sender.url
				);
			},
			identityOf: async (pluginId) => {
				checkpointPluginEventReceipts(pluginId, authStore);
				const record = pluginManager?.getRegistry().records.find((r) => r.id === pluginId);
				if (!record) return null;
				const keys = trustedKeysFor();
				const identity = (await scanPluginFiles(record.source, keys)).identity;
				if (
					pluginManager?.getRegistry().records.find((r) => r.id === pluginId) !== record ||
					canonicalJson(keys) !== canonicalJson(trustedKeysFor())
				)
					return null;
				return identity;
			},
			openPrompt: async ({ pluginId, offered, requested, nonce }) => {
				const record = pluginManager?.getRegistry().records.find((r) => r.id === pluginId);
				// [FC1Finish] Full-trust banner for a CODE plugin (tier >= 1 with an
				// entry file): under Option-B trusted-to-run there is no OS sandbox,
				// so consent must say what enabling actually does.
				const isCodePlugin =
					(record?.manifest?.tier ?? 0) >= 1 &&
					typeof record?.manifest?.entry === 'string' &&
					record.manifest.entry !== '';
				const offer: ConsentOffer = {
					pluginId,
					pluginName: record?.manifest?.name ?? pluginId,
					nonce,
					...(isCodePlugin
						? {
								codeBanner:
									"This plugin's code will run with your account's privileges on this machine.",
							}
						: {}),
					offered: offered.map((cap) => {
						const req = requested.find((r) => r.capability === cap);
						// Phase-4 act verbs render in the consent page's SEPARATE
						// high-risk section (unchecked by default) with the nested,
						// separately-approvable unattended consent line.
						const actVerb = isHighRiskActCapability(cap);
						return {
							capability: cap,
							risk: capabilityRisk(cap),
							...(req?.scope ? { scope: req.scope } : {}),
							...(req?.reason ? { reason: req.reason } : {}),
							description: describeCapability(cap),
							...(actVerb ? { actVerb: true, unattended: describeUnattendedConsent(cap) } : {}),
						};
					}),
				};
				// Supersede any consent window still open (its nonce is now stale) so a
				// second request can never leave a live window that closes the new one.
				closeConsentWindow();
				const paths = consentSurfacePaths(__dirname);
				const opened = await openConsentWindow(offer, {
					parent: mainWindow ?? null,
					preloadPath: paths.preloadPath,
					htmlPath: paths.htmlPath,
				});
				consentWindowRef = opened;
				return opened.sender;
			},
		});
		const senderTokenOf = (event: IpcMainInvokeEvent) => ({
			webContentsId: event.sender.id,
			frameId: event.senderFrame?.routingId ?? -1,
			url: event.senderFrame?.url,
		});
		// Open the consent window. Only the trusted main renderer may ask.
		ipcMain.handle('plugins:request-consent', async (event, pluginId: unknown) => {
			if (event.sender !== mainWindow?.webContents) throw new Error('UntrustedConsentRequester');
			requireEncoreFeature(store, 'plugins', 'PluginsDisabled');
			if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
				throw new Error('InvalidPluginId');
			}
			await consentMinter.requestConsent(pluginId);
			return { opened: true };
		});
		// Confirm from the consent window: the minter validates the sender frame +
		// one-time nonce before minting. The window is closed either way.
		ipcMain.handle('plugins:confirm-consent', async (event, payload: unknown) => {
			const p = (payload ?? {}) as {
				pluginId?: unknown;
				nonce?: unknown;
				approved?: unknown;
				approvedHighRisk?: unknown;
				unattended?: unknown;
				originalAudioExport?: unknown;
			};
			const pluginId = typeof p.pluginId === 'string' ? p.pluginId : '';
			const nonce = typeof p.nonce === 'string' ? p.nonce : '';
			const approved = Array.isArray(p.approved) ? p.approved.filter(isPluginCapability) : [];
			// Distinct Phase-4 channels: act verbs arrive ONLY on approvedHighRisk
			// (the minter rejects one smuggled into approved), and the revocable
			// unattended flag is minted only from the explicit unattended list.
			const approvedHighRisk = Array.isArray(p.approvedHighRisk)
				? p.approvedHighRisk.filter(isPluginCapability)
				: [];
			const unattended = Array.isArray(p.unattended) ? p.unattended.filter(isPluginCapability) : [];
			const outcome = await consentMinter.confirm(senderTokenOf(event), {
				pluginId,
				nonce,
				approved,
				approvedHighRisk,
				unattended,
				originalAudioExport: p.originalAudioExport === true,
			});
			closeConsentWindow();
			if (outcome.ok) {
				logger.info(
					`[Plugins] consent minted for "${pluginId}": ${outcome.grants.map((g) => g.capability).join(', ') || '(none)'}`,
					'[Plugins]'
				);
				try {
					// Minting IS consent: flip the enable toggle + reconcile the sandbox now
					// that the plugin holds sealed ledger grants. setEnabled fires onChange
					// -> plugins:changed for the renderer.
					await pluginManager?.setEnabled(pluginId, true);
				} catch {
					// Best-effort; the grant is already minted.
				}
				return { ok: true, granted: outcome.grants };
			}
			logger.warn(`[Plugins] consent confirm rejected: ${outcome.reason}`, '[Plugins]');
			// The consent window has already closed, so the rejection would otherwise be
			// silent. Surface why, and leave the plugin disabled (no setEnabled here).
			const reasonMsg =
				outcome.reason === 'conflict'
					? `an untrusted plugin can't combine transcripts:read with net:fetch or process:spawn (only a trusted, signed plugin can).`
					: outcome.reason === 'bad-nonce'
						? `the consent request expired or was superseded - try again.`
						: `consent was rejected (${outcome.reason}).`;
			logger.toast(
				`Couldn't enable "${pluginId}": ${reasonMsg} Re-enable it to choose a different set.`,
				'Plugins'
			);
			return { ok: false, reason: outcome.reason };
		});
		ipcMain.handle('plugins:cancel-consent', () => {
			closeConsentWindow();
			return { ok: false, reason: 'cancelled' as const };
		});

		// Host-managed dispatch allowlist (issue #1250). The USER, a DIFFERENT
		// principal from the plugin, edits which agents an already-consented
		// agents:dispatch grant may target. The host re-mints the grant's SCOPE
		// into the sealed ledger through the same authoritative path as
		// consent/revoke; the plugin is never involved and can never reach this.
		// Only the trusted main renderer may ask (like request-consent). The
		// capability, the unattended flag, and the plugin identity are untouched -
		// this only widens/narrows the scope of a capability the user already
		// granted, so a new agent needs no plugin re-pack or re-sign.
		ipcMain.handle(
			'plugins:set-agent-allowlist',
			async (event, pluginId: unknown, agentIds: unknown) => {
				if (event.sender !== mainWindow?.webContents) {
					throw new Error('UntrustedAllowlistRequester');
				}
				requireEncoreFeature(store, 'plugins', 'PluginsDisabled');
				if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
					throw new Error('InvalidPluginId');
				}
				if (!Array.isArray(agentIds)) throw new Error('InvalidAgentIds');
				// The manifest must actually declare agents:dispatch - the host manages
				// the SCOPE of a declared capability, never one the plugin never asked for.
				const requested = pluginManager?.getRequestedPermissions(pluginId) ?? [];
				if (!requested.some((r) => r.capability === 'agents:dispatch')) {
					throw new Error('DispatchNotRequested');
				}
				// Intersect the submitted ids with the live session set (only a real
				// agent is dispatchable) and drop any token that could corrupt the
				// comma-joined scope. Deduped, order-stable.
				const idsOf = (list: unknown[]): Set<string> =>
					new Set(
						(list as Array<{ id?: unknown }>)
							.map((s) => s?.id)
							.filter((id): id is string => typeof id === 'string')
					);
				const existing = idsOf(getLiveSessions());
				// A dormant agent (Pianola with its flag off) cannot be newly granted,
				// but a grant it already holds is kept: saving the list while the
				// feature is off must not silently revoke it for when it comes back.
				const stored = getSessionsStore().get('sessions', []);
				const allIds = idsOf(Array.isArray(stored) ? stored : []);
				const currentScope = new Set(
					parseAllowlistScope(
						authStore.readGrants(pluginId).find((g) => g.capability === 'agents:dispatch')?.scope
					) ?? []
				);
				const keepsDormant = (id: string): boolean =>
					allIds.has(id) && !existing.has(id) && currentScope.has(id);
				const seen = new Set<string>();
				const members: string[] = [];
				for (const raw of agentIds) {
					if (!isValidAllowlistMember(raw) || seen.has(raw)) continue;
					if (!existing.has(raw) && !keepsDormant(raw)) continue;
					seen.add(raw);
					members.push(raw);
				}
				// Fails when the plugin holds no agents:dispatch grant yet (not
				// consented) - the user must approve the capability at the consent
				// window before its scope can be edited here.
				if (!authStore.setAllowlistScope(pluginId, 'agents:dispatch', members)) {
					throw new Error('DispatchNotGranted');
				}
				logger.info(
					`[Plugins] agents:dispatch allowlist for "${pluginId}" set to ${members.length} agent(s): ${members.join(', ') || '(none)'}`,
					'[PluginAudit]'
				);
				return { requested, granted: authStore.readGrants(pluginId) };
			}
		);

		// Supervised plugin scheduler: fires plugins' declarative cue triggers
		// (interval / daily-time) on a poll loop. Self-gates on the plugins flag.
		// notify -> toast. Dispatch is risk-gated (evaluateScheduledDispatch): a
		// trigger is auto-eligible only when low/medium risk AND the plugin holds
		// agents:dispatch AND is trusted (signed). Eligible triggers are surfaced to
		// the user (notify); a blind auto-send sink is deliberately NOT wired because
		// a static manifest cueTrigger cannot safely address a runtime session id.
		const schedulerManager = pluginManager;
		// Expose the live manager + plugins-flag predicate to the web-server
		// message handlers (the MCP tool bridge) without threading it through
		// their constructor; mirrors the StatsDB singleton.
		setActivePluginManager(pluginManager, () => isEncoreFeatureEnabled(store, 'plugins'));
		pluginScheduler = new PluginSchedulerHost({
			isEnabled: () => isEncoreFeatureEnabled(store, 'plugins'),
			getTriggers: () => schedulerManager.getContributions().cueTriggers,
			notify: (trigger) => logger.toast(trigger.payload, `Plugin: ${trigger.pluginId}`),
			// FC3: the auto-dispatch sink. Only reached when evaluateDispatch judged
			// the trigger eligible (allowlist grant naming trigger.agentId + trusted
			// signature + separate unattended consent). Session addressing resolves
			// AT FIRE TIME through the same fail-closed helper as agents.dispatch;
			// a vanished/ambiguous target throws, the scheduler catches + logs, and
			// the trigger is skipped loudly rather than silently dropped.
			dispatch: (trigger) => {
				if (!trigger.agentId) {
					throw new Error(`cue trigger "${trigger.id}" has no agentId to dispatch to`);
				}
				// Synchronous: a vanished/ambiguous session or missing renderer throws
				// HERE, into the scheduler tick's try/catch - never a false success.
				dispatchPromptToSession(trigger.agentId, trigger.payload);
			},
			evaluateDispatch: (trigger) => {
				const rec = pluginManager?.getRegistry().records.find((r) => r.id === trigger.pluginId);
				const grants = grantsOf(trigger.pluginId);
				// Allowlist scope: the grant must NAME the trigger's target agent; a
				// scheduler tick is unattended, so the separate unattended consent on
				// that grant is also required (FC3 / phase-4 §8). Without either, the
				// verdict is ineligible and the trigger falls back to notify-only.
				return evaluateScheduledDispatch(trigger.payload, {
					hasDispatchGrant: isPermitted(grants, 'agents:dispatch', trigger.agentId),
					trusted: rec?.signature?.status === 'trusted',
					hasUnattendedConsent: isPermittedUnattended(grants, 'agents:dispatch', trigger.agentId),
				});
			},
		});

		logger.info('Core services initialized', 'Startup');

		// Initialize StatsDB and start HistoryManager initialization BEFORE wiring
		// IPC handlers and creating windows so early stats:* and history:* IPCs
		// never race ahead of initialization. HistoryManager.initialize() sets
		// this.initPromise synchronously before its first await, so early IPCs
		// wait cleanly without blocking BrowserWindow creation.
		logger.info('Initializing stats database', 'Startup');
		try {
			initializeStatsDB();
			logger.info('Stats database initialized', 'Startup');
		} catch (error) {
			void captureException(error);
			logger.error(`Failed to initialize stats database: ${error}`, 'Startup');
			logger.warn('Continuing without stats - usage tracking will be unavailable', 'Startup');
		}

		// Move model and runtime installs out of the legacy A Cappella roots before
		// any IPC handler can read the stores. Runs whether or not voice is enabled:
		// the stores belong to the core Local Models service. A failure leaves the
		// installs where they were (nothing is deleted), so startup continues.
		try {
			await migrateLegacyLocalModelStorage();
		} catch (error) {
			void captureException(error);
			logger.error(`Local model storage migration failed: ${error}`, 'Migration');
		}

		// Put the models the user added from Hugging Face into the catalog before
		// any handler lists, serves or loads one: every catalog lookup is
		// synchronous. A file that cannot be read leaves the curated catalog alone.
		try {
			hydrateUserLocalModels();
		} catch (error) {
			void captureException(error);
			logger.error(`Could not read the user's added models: ${error}`, 'Startup');
		}

		logger.info('Initializing history manager', 'Startup');
		const historyManager = getHistoryManager();
		// Before initialize(): every writer that passes no explicit cap - and the
		// legacy-format migration, which never does - must trim to the user's
		// maxLogBuffer. A writer using the lower built-in fallback silently
		// truncates history the user raised the cap to keep.
		historyManager.setMaxEntriesResolver(() => store.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION));
		const historyInitPromise = historyManager.initialize();

		// Set up IPC handlers and application menu, then restore the BrowserWindow(s)
		// BEFORE background engines so the renderer process spawns and loads HTML/JS
		// in parallel with remaining main-process boot.
		logger.debug('Setting up IPC handlers', 'Startup');
		setupIpcHandlers({
			debugPackageDeps,
			getMainWindow: () => mainWindow,
			ensureMainWindow: () => {
				if (!mainWindow || mainWindow.isDestroyed()) createWindow();
			},
			getProcessManager: () => processManager,
			getWebServer: () => webServer,
			setWebServer: (server) => {
				webServer = server;
			},
			getAgentDetector: () => agentDetector,
			getCueEngine: () => getOrCreateCueEngine(),
			getPianolaSupervisor: () => pianolaSupervisor,
			getPluginManager: () => pluginManager,
			getPluginSandboxHost: () => pluginSandboxHost,
			getPluginGroupingRegistry: () => pluginGroupingRegistry,
			getPluginAuthStore: () => pluginAuthStore,
			getPluginEventBus: () => pluginEventBus,
			getInteractiveReplayController: () => interactiveReplayController,
			setReleaseQueueItem: (fn) => {
				releaseQueueItemInPersistence = fn;
			},
			setConfirmQueueItem: (fn) => {
				confirmQueueItemInPersistence = fn;
			},
			setNoteSessionActivated: (fn) => {
				noteSessionActivatedInPersistence = fn;
			},
			app,
			settingsStore: store,
			sessionsStore,
			groupsStore,
			agentConfigsStore,
			windowStateStore,
			claudeSessionOriginsStore,
			agentSessionOriginsStore,
			bootstrapStore,
			safeSend,
			windowRegistry,
			acappellaAudioHostDeps,
			windowManager,
			createWebServer,
			wakatimeManager,
			maestroCliManager,
			getAgentConfigForAgent,
			getCustomEnvVarsForAgent,
		});

		// Install the application menu (File / Edit / View / Window on macOS,
		// removed entirely on Windows/Linux).
		setMenuEncoreFeatures(store.get('encoreFeatures'));
		const cycle = (direction: WindowCycleDirection) => cycleWindows(windowRegistry, direction);
		setMenuWindowCycler(cycle);
		if (isMacOS()) {
			app.on('browser-window-created', (_event, win) =>
				attachWindowCycleShortcut(win.webContents, cycle)
			);
		}
		installApplicationMenu();
		store.onDidChange('encoreFeatures', (value) => {
			setMenuEncoreFeatures(value);
		});

		logger.info('Restoring window layout', 'Startup');
		restoreWindows();

		// Yield one turn so Chromium starts loading the renderer immediately while
		// main finishes HistoryManager watchers and background services.
		await new Promise<void>((resolve) => setImmediate(resolve));

		void historyInitPromise
			.then(() => {
				logger.info('History manager initialized', 'Startup');
				// Start watching history directory for external changes (from CLI, etc.)
				historyManager.startWatching((sessionId) => {
					logger.debug(
						`History file changed for session ${sessionId}, notifying renderer`,
						'HistoryWatcher'
					);
					safeSend('history:externalChange', sessionId);
					// Surface a metadata-only update to subscribed plugins (events:subscribe).
					pluginEventBus?.emit({
						topic: 'session.updated',
						at: new Date().toISOString(),
						payload: { sessionId },
					});
				});
				// Restore Claude tab names the origins store lost; history is the source.
				migrateClaudeSessionNamesFromHistory(
					store,
					claudeSessionOriginsStore,
					historyManager
				).catch((error) => {
					void captureException(error);
					logger.error(`Claude session names backfill failed: ${error}`, 'Migration');
				});
			})
			.catch((error) => {
				void captureException(error);
				logger.error(`Failed to initialize history manager: ${error}`, 'Startup');
				logger.warn('Continuing without history - history features will be unavailable', 'Startup');
			});

		// Older Relay turns predate origin recording. The private host binding is
		// the proof: only a session owned by this exact plugin and agent qualifies.
		// A real CLI session has no such binding, so it is never relabeled.
		if (pluginProviderSessions.hasBindings(RELAY_PLUGIN_ID)) {
			void (async () => {
				for (const agent of sessionsStore.get('sessions', []) as SessionInfo[]) {
					const storage = getSessionStorage(agent.toolType);
					if (!storage) continue;
					try {
						const remoteId = agent.sessionSshRemoteConfig?.enabled
							? agent.sessionSshRemoteConfig.remoteId
							: null;
						const ssh = remoteId ? getSshRemoteById(remoteId) : undefined;
						if (agent.sessionSshRemoteConfig?.enabled && (!ssh || !ssh.enabled)) continue;
						const projectPath = relayProjectPath(agent);
						const profileEnvVar = getProviderProfileConfig(agent.toolType)?.envVar;
						const sessions = await storage.listSessions(
							projectPath,
							ssh,
							profileEnvVar ? agent.customEnvVars?.[profileEnvVar] : undefined
						);
						for (const session of sessions) {
							if (!pluginProviderSessions.isOwned(RELAY_PLUGIN_ID, agent.id, session.sessionId)) {
								continue;
							}
							markRelaySession(agent, session.sessionId, true);
						}
					} catch (error) {
						logger.warn(`Relay origin backfill skipped ${agent.id}: ${String(error)}`, 'Migration');
					}
				}
			})().catch((error) =>
				logger.warn(`Relay origin backfill failed: ${String(error)}`, 'Migration')
			);
		}

		// Set up process event listeners
		logger.debug('Setting up process event listeners', 'Startup');
		wireProcessListeners({
			getProcessManager: () => processManager,
			getWebServer: () => webServer,
			getAgentDetector: () => agentDetector,
			getCueEngine: () => cueEngine,
			getPluginEventBus: () => pluginEventBus,
			safeSend,
			settingsStore: store,
			wakatimeManager,
		});

		// Wire agent-run lifecycle capture to the ProcessManager (F1). Always-on
		// per D1: minimal metadata capture is observability, not an opt-in feature.
		if (processManager) {
			try {
				setupAgentRunCapture(processManager);
				// F3 live push: forward every ledger write to the renderer + web clients.
				setAgentRunSink({
					runUpdated: (run) => {
						if (isWebContentsAvailable(mainWindow)) {
							mainWindow!.webContents.send('agentRun:updated', run);
						}
						webServer?.broadcastToAll({ type: 'agentRun:updated', run });
					},
					eventAppended: (event) => {
						if (isWebContentsAvailable(mainWindow)) {
							mainWindow!.webContents.send('agentRun:eventAppended', event);
						}
						webServer?.broadcastToAll({ type: 'agentRun:eventAppended', event });
					},
				});
				// F3: also watch the store files so CLI-origin writes (pianola/send/batch)
				// reach the renderer when the app is running (ISC-3.1).
				// The same change also tells the per-agent turn log which runs the
				// command line finished, including those that ended while the app
				// was closed (the watcher reports once when it starts).
				startAgentRunStoreWatcher({ onRunsChanged: recordCommandLineRuns });
				// F1/ISC-1.10 crash recovery: settle runs left non-terminal by a previous
				// crash. Runs once, before any new agent spawns; error-tolerant inside.
				setupAgentRunRecovery(processManager);
			} catch (err) {
				logger.warn('Failed to wire agent-run capture', 'Startup', { error: String(err) });
			}
		}

		// Start background services (Cue engine, Computer History, MaestroRun, Encore
		// lifecycle, CLI Fastify server) after the renderer finishes its initial page
		// load (or a 400ms fallback) so Fastify/SQLite/plugin initialization never
		// competes with the app:// protocol handler or initial settings/sessions IPCs.
		const waitForRendererLoad = new Promise<boolean>((resolve) => {
			let settled = false;
			const targetWebContents =
				mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
			const settle = (proceed: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(fallback);
				targetWebContents?.removeListener('did-finish-load', onFinishLoad);
				cancelDeferredStartup = null;
				resolve(proceed);
			};
			const onFinishLoad = () => settle(true);
			const fallback = setTimeout(() => settle(true), 400);
			cancelDeferredStartup = () => settle(false);
			if (targetWebContents && targetWebContents.isLoading()) {
				targetWebContents.once('did-finish-load', onFinishLoad);
			} else {
				clearTimeout(fallback);
				setImmediate(() => settle(true));
			}
		});

		void waitForRendererLoad.then(async (shouldStart) => {
			if (!shouldStart || quitHandler?.isQuitConfirmed()) return;
			const promptsReady = await promptsReadyPromise;
			if (!promptsReady || quitHandler?.isQuitConfirmed()) return;
			// Start Cue engine only if Maestro Cue is enabled
			if (isEncoreFeatureEnabled(store, 'maestroCue')) {
				const engine = getOrCreateCueEngine();
				if (engine) {
					logger.info('Maestro Cue Encore Feature enabled - starting Cue engine', 'Startup');
					// start() is async; a failure must reach the same log/Sentry path as
					// before instead of surfacing as an unhandled rejection.
					engine.start('system-boot').catch((err: unknown) => {
						void captureException(err);
						logger.error(
							`Cue engine failed to start at boot - will remain available for retry via Settings: ${err}`,
							'Startup'
						);
					});
				}
			}

			// Start Computer History when its Encore flag is on. start() re-checks the
			// flag itself; a missing helper binary is reported in status, not thrown.
			void getComputerHistoryService()
				?.start()
				.catch((err) => {
					void captureException(err, { operation: 'computerHistory:boot' });
					logger.error(`Computer History failed to start at boot: ${err}`, 'Startup');
				});

			// Inspect MaestroRun when its Encore flag is on, so the first agent
			// spawned after launch already knows whether the launcher is ready.
			void getMaestroRunService()
				?.reconcile()
				.catch((err) => {
					void captureException(err, { operation: 'maestroRun:boot' });
					logger.error(`MaestroRun check failed at boot: ${err}`, 'Startup');
				});

			// Start Pianola (the supervisor's store-file watch + relaunch of enabled
			// targets, and the scheduled re-learn cadence) and the community-plugin
			// runtime (bundled seeding, discovery, hot reload, trigger scheduler) only
			// while their flags are on. Off, neither touches disk nor arms a timer; a
			// later flag change starts or stops them through the Encore lifecycle.
			const bootEncoreFeatures = store.get('encoreFeatures');
			encoreLifecycle.startIfEnabled('pianola', bootEncoreFeatures);
			encoreLifecycle.startIfEnabled('plugins', bootEncoreFeatures);

			// Start CLI web server + discovery watchdog in the background after the
			// window has loaded so Fastify/WebServer init is off the critical path.
			const cliServerDepsWithQuit = {
				...cliServerDeps,
				isShuttingDown: () => Boolean(quitHandler?.isQuitConfirmed()),
			};
			void ensureCliServer(cliServerDepsWithQuit)
				.then(async () => {
					if (quitHandler?.isQuitConfirmed()) return;
					startCliDiscoveryWatchdog(cliServerDepsWithQuit);
					// A Persistent Web Link that was live when Maestro last ran (quit,
					// crash, or update restart) comes back on, at the same URL. Without
					// this the link reads as "off" after every update. Its own failure is
					// logged inside; it must not stop the rest of startup. The controller
					// is registered with the web IPC handlers, long before this point.
					await getLiveModeController()?.restorePersistent();
				})
				.catch((err: unknown) => {
					logger.warn('Deferred CLI server startup failed', 'Startup', {
						error: err instanceof Error ? err.message : String(err),
					});
					if (!quitHandler?.isQuitConfirmed()) {
						startCliDiscoveryWatchdog(cliServerDepsWithQuit);
						void getLiveModeController()?.restorePersistent();
					}
				});
		});

		// Federation runs only while hosted agents are on: then the peer mirror probes each
		// enabled SSH remote that has not opted out, one at a time, and mirrors the ones that run
		// a host. Off (the default), the federation module is not even loaded until enabled.
		const hostingSetting = hostingSettingOf(store);
		let stopFederation: (() => void) | null = null;
		const ensureFederationStarted = (): void => {
			if (stopFederation) return;
			wireMirrorPushOnce();
			stopFederation = loadFederation().startFederationWhileHosting({
				readRemotes: () => (store.get('sshRemotes', []) ?? []) as SshRemoteConfig[],
				watchRemotes: (onChange) => store.onDidChange('sshRemotes', () => onChange()),
				safeSend,
				// A host nothing here is hosted on redials slowly while it stays down.
				hostsAgents: hostsAgentsOn,
				hosting: hostingSetting,
			});
		};
		if (hostingSetting.isOn()) {
			ensureFederationStarted();
		}
		// Hosted agents switched on or off (via Settings UI or external CLI file edit):
		// watch through hostingSetting so settleHostingAfterExternalChange reaches us even
		// when Federation was not loaded at boot.
		const unwatchHostingSetting = hostingSetting.watch(() => {
			if (hostingSetting.isOn()) {
				ensureFederationStarted();
			}
			federationModule?.noteHostedAgentsChanged();
		});
		app.on('will-quit', () => {
			unwatchHostingSetting();
			stopFederation?.();
		});

		// Wire the global "summon Maestro" hotkey. Register the saved binding (if
		// any) and re-register live when the setting changes from any source
		// (settings UI, CLI, external file edit).
		initGlobalHotkey(() => mainWindow);
		// One failure path for every id, so a voice hotkey the OS refused reports
		// itself the same way the "show Maestro" one always has.
		getGlobalHotkeyRegistry().onFailure((status) => {
			// intentionally not bridged: window-specific
			if (mainWindow && isWebContentsAvailable(mainWindow)) {
				mainWindow.webContents.send('globalHotkey:registrationFailed', status);
			}
		});
		const initialHotkey = store.get('globalShowHotkey', []) as string[];
		if (Array.isArray(initialHotkey) && initialHotkey.length > 0) {
			setGlobalShowHotkey(initialHotkey);
		}
		store.onDidChange('globalShowHotkey', (value) => {
			setGlobalShowHotkey(Array.isArray(value) ? (value as string[]) : []);
		});
		// Quick Chat registers its own hotkey through the same manager.
		quickChatController.init();
		floatingWidgetRelay.init();
		// The media window owns the saved play queue: create it (hidden) now when
		// there is one, or no window would show it until the next open-file.
		restoreMediaWindowAtLaunch(
			store.get('mediaPlayerQueue'),
			floatingWidgetControllers['media-player']
		);
		// Electron auto-unregisters globalShortcuts on quit, but be explicit so the
		// behavior survives any future change to that policy.
		app.on('will-quit', disposeAllGlobalHotkeys);
		app.on('will-quit', () => {
			try {
				hostCallerRuns.stop();
			} catch (error) {
				captureException(error, { context: 'caller run shutdown' });
			}
		});
		// Release parquet file descriptors and read-only SQLite viewer connections
		// synchronously on quit ONLY if their lazy modules were actually loaded
		// during this session (never load unused heavy modules during shutdown).
		const getLoadedMainModule = <T>(modulePath: string): T | null => {
			if (typeof require === 'undefined' || !require.cache) return null;
			try {
				const resolved = require.resolve(modulePath);
				const cached = require.cache[resolved];
				return cached ? (cached.exports as T) : null;
			} catch {
				return null;
			}
		};
		app.on('will-quit', () => {
			const parquetMod =
				getLoadedMainModule<typeof import('./parquet/parquet-file')>('./parquet/parquet-file');
			parquetMod?.closeAllParquetFiles();
		});
		app.on('will-quit', () => {
			const sqliteMod = getLoadedMainModule<typeof import('./sqlite/sqlite-database')>(
				'./sqlite/sqlite-database'
			);
			sqliteMod?.closeAllSqliteDatabases();
		});

		// Flush any deep link URL that arrived before the window was ready (cold start)
		flushPendingDeepLink(() => mainWindow);

		// Note: History file watching is handled by HistoryManager.startWatching() above
		// which uses the new per-session file format in the history/ directory

		// Start CLI activity watcher (Phase 4 refactoring)
		cliWatcher.start();

		// Start settings file watcher for external changes (e.g., maestro-cli settings set)
		settingsWatcher.start();

		// The semantic index's background indexer. Free to start: it arms its
		// first pass for a minute from now, and only when Semantic search is
		// assigned a source.
		startSemanticIndex({
			settingsStore: store,
			sessionsStore,
			historyManager: getHistoryManager(),
		});

		// Model routing notes which router is assigned and follows the setting.
		// It loads nothing here: the embedding router is warmed on a change of
		// assignment, never at a start.
		startModelRouting(store);

		// Tab cleanup suggestions read the tabs from the sessions store and ask
		// the process manager which of them are running a turn. Wiring it reads
		// nothing: the task is off until it is assigned a source.
		configureTabCleanup({
			sessions: () =>
				(sessionsStore.get('sessions', []) as unknown as Array<Record<string, unknown>>).filter(
					(record) => typeof record === 'object' && record !== null
				),
			processManager: () => processManager,
		});

		// The token proxy listens only while a local agent's gateway points at
		// it. Wiring it reads one small file at most, and nothing at all for a
		// user who has never asked for the proxy's address. After this first
		// pass it is kept in step by every write of the sessions store.
		configureTokenProxy({
			sessions: () =>
				(sessionsStore.get('sessions', []) as unknown as Array<Record<string, unknown>>).filter(
					(record) => typeof record === 'object' && record !== null
				),
			safeSend,
		});
		void syncTokenProxy();

		// The model server starts only because the user chose it: Start, a feature
		// they turned on that needs it, or having left it on when Maestro last ran
		// (Start records that, Stop clears it). App quit stops it.
		configureModelServer({ safeSend });
		void resumeModelServerAtLaunch();

		// System One is off until the user chooses an engine. Wiring it reads no
		// key and sends nothing: only a task assigned to it, or Test, asks.
		configureSystemOne({ safeSend });

		// An agent's own System One requests (`maestro-cli s1`) read one thing
		// from the stores: whether that agent is switched off in its settings.
		// Wiring it asks nothing; a request is answered only when one arrives.
		configureAgentSystemOne({
			sessions: () =>
				(sessionsStore.get('sessions', []) as unknown as Array<Record<string, unknown>>).filter(
					(record) => typeof record === 'object' && record !== null
				),
		});

		// An agent's Run on target is resolved at each launch from these stores.
		// Wiring it reads nothing and starts nothing: the model server starts
		// only for a launch whose agent the user pointed at it.
		configureAgentRunOn({
			sessions: () =>
				(sessionsStore.get('sessions', []) as unknown as Array<Record<string, unknown>>).filter(
					(record) => typeof record === 'object' && record !== null
				),
			endpoints: getConfiguredLocalModelEndpoints,
			shellEnvVars: () => store.get('shellEnvVars', {}) as Record<string, string>,
			modelServer: modelServerForHarness,
		});
		// The Run on Test button and `maestro-cli agent test-run-on`. Wiring it
		// spawns nothing: a test runs only when a person asks for one.
		configureRunOnTest({
			agentConfig: getAgentConfigForAgent,
			detectedAgentPath: async (toolType) => {
				const detected = await agentDetector?.getAgent(toolType);
				return detected?.available ? detected.path : undefined;
			},
			sshStore: () => createSshRemoteStoreAdapter(store),
			shellEnvVars: () => store.get('shellEnvVars', {}) as Record<string, string>,
		});
		// The Tier defaults table and `maestro-cli models tiers`. Wiring it asks
		// no harness and no source: a listing runs only when one of them asks.
		configureHarnessTierOptions({
			installed: async (harness) => (await agentDetector?.getAgent(harness))?.available === true,
			catalog: async (harness, forceRefresh) =>
				(await agentDetector?.discoverModelCatalog(harness, forceRefresh)) ?? [],
		});

		// Start timezone watcher unconditionally so main-process V8 date caches
		// (stats bucketing, timestamps, and Cue schedules) track OS timezone changes;
		// only cueEngine.handleTimeZoneChange() is gated on Cue being enabled.
		timeZoneWatcher.start();

		app.on('activate', () => {
			// A floating widget left on screen is not an app window: the dock click
			// must still bring the main window back.
			const appWindowOpen = BrowserWindow.getAllWindows().some(
				(window) => !windowRegistry.isFeatureWindow(window)
			);
			if (!appWindowOpen) {
				createWindow();
			}
		});

		// A GPU process that wakes up mute leaves the window black while the
		// renderer keeps working (macOS 27 + Electron 41, reproduced 2026-10-14).
		// Probe the window after each wake and restart the GPU process if it is
		// showing nothing. Renderer state survives; no reload is involved.
		const gpuWakeRecovery = createGpuWakeRecovery({ getMainWindow: () => mainWindow });

		// The display can sleep and wake on its own while the system stays up
		// (an idle laptop on power). That mutes the GPU process the same way and
		// never fires `powerMonitor` `resume` (reproduced 2026-10-26), so the
		// screens-did-wake notification is a second trigger for the same probe.
		if (isMacOS()) {
			systemPreferences.subscribeWorkspaceNotification(
				'NSWorkspaceScreensDidWakeNotification',
				() => {
					logger.debug('Displays woke; probing the window', 'PowerMonitor');
					gpuWakeRecovery.onDisplayWake();
				}
			);
		}

		// Turns that were waiting on their provider across a sleep can come back
		// holding a dead connection and never finish. The guard watches them after
		// wake and fails the silent ones so Agent Resilience resends them.
		const wakeStallGuard = processManager ? createWakeStallGuard({ processManager, logger }) : null;

		// The main process is the only place that can measure a sleep gap: the
		// renderer is frozen through the whole suspend and its Page Visibility
		// state never changes, so a renderer-side `Date.now()` span silently
		// counts an overnight sleep as work time.
		powerMonitor.on('suspend', () => {
			logger.info('System suspending', 'PowerMonitor');
			noteSystemSuspend();
			gpuWakeRecovery.onSuspend();
			wakeStallGuard?.noteSuspend();
			webServer?.onSystemSuspend();
		});

		// Listen for system resume (after sleep/suspend) and notify renderer
		// This allows the renderer to refresh settings that may have been reset
		// and to subtract the sleep gap from Auto Run / achievement durations.
		powerMonitor.on('resume', () => {
			const sleptMs = noteSystemResume();
			logger.info(
				`System resumed from sleep/suspend (slept ${Math.round(sleptMs / 1000)}s)`,
				'PowerMonitor'
			);
			gpuWakeRecovery.onResume();
			wakeStallGuard?.noteResume(sleptMs);
			// Broadcast: every app window runs its own Auto Run timers, so a secondary
			// app window must hear about the sleep too. Feature windows and offscreen
			// host browser pages do not listen to app:systemResume.
			for (const win of BrowserWindow.getAllWindows()) {
				if (
					isWebContentsAvailable(win) &&
					!isHostBrowserPageWindow(win) &&
					!windowRegistry.isFeatureWindow(win)
				) {
					win.webContents.send('app:systemResume', { sleptMs });
				}
			}
			// A laptop that woke up on a different network is serving the web
			// interface on a new LAN address. Re-detect it now so the URL and QR
			// code are right before the user looks, instead of up to one poll
			// interval later.
			// Re-detect the LAN address and refresh direct Tailscale/LAN Lite
			// transports immediately on wake so paired Lite clients do not get
			// evicted by a stale snapshot before the 15s poll fires.
			void webServer?.onSystemResume();

			// Apply any timezone change BEFORE reconciling: a laptop that flew
			// across zones while asleep must measure the sleep gap and its missed
			// local-time slots in the zone it woke up in, not the one it left.
			timeZoneWatcher.check();
			// Replay missed time-based Cue triggers and kick GitHub pollers so a
			// laptop that's been asleep doesn't sit on stale subscriptions until
			// the next scheduled tick. Idempotent against multiple resume events
			// from the same wake (lid + display + monitor).
			if (cueEngine?.isEnabled()) {
				try {
					cueEngine.reconcileAfterWake();
				} catch (err) {
					logger.error(`Cue reconcileAfterWake failed: ${err}`, 'PowerMonitor');
					void captureException(err, { operation: 'cue.reconcileAfterWake' });
				}
			}
			// Federation: reconnect every mirrored peer in turn and reload its agents.
			// Idempotent against the several resume events one wake raises.
			federationModule?.getPeerMirrorService()?.reloadAfterWake();
		});
	})
	.catch(async (err) => {
		// Without this, an unhandled rejection anywhere in the long startup chain
		// silently aborts initialization - historically the cause of the missing
		// CLI discovery file. Log loudly and report to Sentry so we can actually
		// diagnose future regressions instead of guessing.
		logger.error(`Fatal error during app startup: ${err}`, 'Startup');
		await captureException(err instanceof Error ? err : new Error(String(err)), {
			operation: 'startup:whenReady',
		});
	});

app.on('window-all-closed', () => {
	// This fires only when every window (primary + any secondary windows) is
	// closed, so the primary is necessarily gone by now. Closing a single
	// secondary window while the primary stays open does NOT fire this event, so
	// secondary windows never trigger a quit here (the primary's own `closed`
	// handler covers the "primary gone, secondaries still open" case above).
	if (!isMacOS()) {
		app.quit();
	} else {
		// On macOS the app stays alive after all windows close (dock click reopens).
		// Kill all managed PTY/child processes now so they don't leak - session
		// restoration will re-spawn fresh PTYs when the window is reopened.
		processManager?.killAll();
	}
});

// Create and setup quit handler with dependency injection (Phase 4 refactoring)
quitHandler = createQuitHandler({
	stopPluginToolAuthority: () => {
		const manager = pluginManager;
		const activeManager = getActivePluginManager();
		try {
			// Permanently detach ingress before any retirement callback can reenter.
			stopActivePluginManager();
		} finally {
			// Also retire a constructed manager that has not yet reached registration.
			if (manager && manager !== activeManager) manager.stopToolAuthority();
		}
	},
	getMainWindow: () => mainWindow,
	getProcessManager: () => processManager,
	getWebServer: () => webServer,
	getHistoryManager,
	tunnelManager,
	closeStatsDB,
	stopModelServer: stopModelServerNow,
	// The indexer first, so no batch is mid-write when the file is released.
	closeEmbeddingStore: () => {
		stopSemanticIndexer();
		closeEmbeddingStore();
	},
	flushPendingRemoteWrites: flushRemoteCopyWriteBack,
	listPendingRemoteWrites: pendingRemoteCopyWrites,
	stopCliWatcher: () => {
		// Cancel deferred startup timers before tearing down services so a fast quit
		// during the boot grace window cannot spin Cue/CLI/provider probes back up.
		cancelDeferredStartup?.();
		if (deferredProbeTimer) {
			clearTimeout(deferredProbeTimer);
			deferredProbeTimer = null;
		}
		cliWatcher.stop();
		// Tear down the discovery-file watchdog so it doesn't try to rewrite
		// the file after the quit handler has just deleted it.
		stopCliDiscoveryWatchdog();
		// Stop Cue engine on app quit
		if (cueEngine?.isEnabled()) {
			cueEngine.stop();
		}
		// Kill all Pianola supervised children (watchers/orchestrations) and tear
		// down the store-file watcher so nothing is orphaned on quit. Idempotent.
		pianolaSupervisor?.stopAll();
		// Stop the Pianola re-learn cadence.
		pianolaRelearnScheduler?.stop();
		void pianolaMemoryHost?.stop().catch((error) => {
			logger.error(`Pianola memory drain failed: ${String(error)}`, '[Pianola]');
		});
		// Stop the Computer History helper (it also exits on stdin EOF) and close
		// the open segment. If quit outruns the close, the next start indexes it.
		void getComputerHistoryService()
			?.stop()
			.catch((error) => {
				void captureException(error, { operation: 'shutdown:computerHistory' });
			});
		// Stop polling for the MaestroRun grant.
		getMaestroRunService()?.dispose();
		// Tear down plugin hot-reload watching and running sandboxes.
		pluginManager?.stopWatching();
		pluginManager?.stopAllSandboxes();
		// Clear background-service supervision state + pending restart timers
		// (after stopAllSandboxes so per-plugin onStop hooks fire first).
		pluginBackgroundSupervisor?.stopAll();
		// Stop the plugin scheduler poll loop.
		pluginScheduler?.stop();
		// Stop the coworking bridge socket so the file/pipe doesn't outlive the app.
		// Best-effort on quit, but capture unexpected failures so a stale socket on the
		// next launch is at least observable in Sentry.
		void stopCoworkingBridge().catch((error) => {
			void captureException(error instanceof Error ? error : new Error(String(error)), {
				operation: 'shutdown:coworkingBridge',
			});
			logger.warn(`Failed to stop coworking bridge: ${String(error)}`, 'Shutdown');
		});
		// Tear down the background quota refresh timers.
		usageRefreshScheduler?.stop();
		claudeTuiCanary?.stop();
		harnessRulesService?.stop();
	},
	stopSettingsWatcher: () => {
		settingsWatcher.stop();
		timeZoneWatcher.stop();
	},
	releaseDataDirLock,
	powerManager,
	stopSessionCleanup,
	getPersistedSessions: () => sessionsStore.get('sessions', []) as Array<Record<string, unknown>>,
	// Multi-window persistence: snapshot every window's layout to the window-state
	// store on quit so the next launch can restore it (see window-state-persistence).
	windowStateStore,
	getWindowRegistry: () => windowRegistry,
});
quitHandler.setup();
