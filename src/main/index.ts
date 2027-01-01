import type { ConfirmQueueItem, ReleaseQueueItem } from './stores/queue-item-receipt';
import { existsSync } from 'fs';
import { open as openFile, readFile, stat } from 'fs/promises';
import { Readable } from 'stream';
import {
	app,
	BrowserWindow,
	nativeImage,
	powerMonitor,
	protocol,
	safeStorage,
	session,
	systemPreferences,
	ipcMain,
	type IpcMainInvokeEvent,
	type Session,
} from 'electron';
import { parseLoopbackTarget } from '../shared/devServer';
import { devServerManager } from './dev-server';
import { isMacOS } from '../shared/platformDetection';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
// Sentry is imported dynamically below to avoid module-load-time access to electron.app
// which causes "Cannot read properties of undefined (reading 'getAppPath')" errors
import type { ProcessManager } from './process-manager';
import type { WebServer } from './web-server';
import type { AgentDetector } from './agents';
import { getBuildProvenance } from './utils/build-provenance';
import type { CueEngine } from './cue/cue-engine';
import { HOUR_MS } from '../shared/cue/fleet-summary';
import type { SshRemoteConfig, ToolType } from '../shared/types';
import type { PianolaSupervisor } from './pianola/pianola-supervisor';
import type { PianolaRelearnScheduler } from './pianola/pianola-relearn-scheduler';
import type { PianolaMemoryHost } from './pianola/memory-host';
import type { WindowCycleDirection } from './window-cycle';
import {
	configureCrewBootstrap,
	createLazyCrewSupervisorHooks,
	ensureCrewLoaded,
	getLoadedCrewService,
} from './crew/lifecycle';
import type { MaestroTapCallbacks } from './crew/ingestors/maestro-session-tap';
import { appendNotificationHistoryRecord } from './ipc/handlers/notification-history';
// Computer History and MaestroRun are lazy-loaded (MaestroRun is macOS-only
// and skipped entirely on non-darwin platforms).
type ComputerHistoryModule = typeof import('./computer-history');
let computerHistoryModule: ComputerHistoryModule | null = null;
function loadComputerHistory(): ComputerHistoryModule {
	if (!computerHistoryModule) {
		computerHistoryModule = require('./computer-history') as ComputerHistoryModule;
	}
	return computerHistoryModule;
}
function getLoadedComputerHistoryService() {
	return computerHistoryModule?.getComputerHistoryService() ?? null;
}

type MaestroRunModule = typeof import('./maestro-run');
let maestroRunModule: MaestroRunModule | null = null;
function loadMaestroRun(): MaestroRunModule | null {
	if (process.platform !== 'darwin') return null;
	if (!maestroRunModule) {
		maestroRunModule = require('./maestro-run') as MaestroRunModule;
	}
	return maestroRunModule;
}
function getLoadedMaestroRunService() {
	return maestroRunModule?.getMaestroRunService() ?? null;
}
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
	const { noteHostConnection, forgetHostPeer } =
		require('./ssh-reachability') as typeof import('./ssh-reachability');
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
			getLoadedCrewService()?.getFederationMirror().handlePeerRemoved(peerId);
		}
	});
}
// Plugin runtime modules are lazy-loaded via `./plugins/bootstrap-plugins` only
// when `encoreFeatures.plugins` is enabled (type-only imports here).
import type { PluginManager } from './plugins/plugin-manager';
import type { PluginSandboxHost } from './plugins/plugin-sandbox-host';
import type { PluginGroupingRegistry } from './plugins/plugin-grouping-registry';
import type { PluginEventBusImpl } from './plugins/plugin-event-bus';
import type { AuthorizationStore } from './plugins/authorization-ledger';
import type { FirstPartyPluginBridge } from './plugins/first-party-bridge';
import type { FirstPartyEncoreFlag } from '../shared/plugins/first-party';
import type { BootstrappedPluginsRuntime } from './plugins/bootstrap-plugins';
import type { EncoreServiceHooks } from './encore-feature-lifecycle';
import type { createPluginHostViewBridge } from './plugin-host-view-bridge';
import type { createCadenzaDelivery } from './cadenza-bridge';
import { setMaestroLibCrewMirrorProvider } from '../shared/maestro-lib/host';
import { logger } from './utils/logger';
import { powerManager } from './power-manager';
import { installPowerSource } from './power-source';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	resolveEncoreFeatures,
	type EncoreFeatureDefaults,
} from '../shared/encoreFeatureDefaults';
import { getAutoRunStateTracker } from './autorun/autorun-state-tracker';
import { initAutoRunLaunchQueue } from './autorun/autorun-launch-queue';
import { createConfigureAutoRunBridge } from './web-server/callbacks/autoRunConfigCallbacks';
import {
	initializeStores,
	getEarlySettings,
	getSettingsStore,
	getSessionsStore,
	flushPendingSessionWritesSync,
	getGroupsStore,
	getAgentConfigsStore,
	getAgentCapabilitiesStore,
	getWindowStateStore,
	getClaudeSessionOriginsStore,
	getAgentSessionOriginsStore,
	getSshRemoteById,
	getLiveSessions,
} from './stores';
import { isSshRemoteSession } from './agents/quota-startup-shared';
import { hostedTurnRunner } from './utils/hosted-launch-guard';
import { createReadOnlyStoreView } from './stores/cached-reads';
import { importHostQueue } from './stores/host-queue-import';
import { readCustomCommands } from '../shared/maestro-lib/turns/prompt';
import { runSettingsMigrations } from './stores/migrations';
import { watchStoreValue } from './stores/store-watch';
import {
	captureException,
	attachSentryScopeTags,
	noteSentryAgentInventory,
	noteSentryWorkReasons,
} from './utils/sentry';
import { createSketchPresence } from './sketch/sketch-presence';
import {
	resolveToFilePath,
	configureImageStore,
	parseThumbnailRequest,
} from './storage/session-image-store';
import { configureParkedTranscripts } from './storage/parked-transcript-store';
import { CONCERTO_HTML_SCHEME } from '../shared/concerto-html';
import { MEDIA_SCHEME } from '../shared/mediaTypes';
import { DEMO_MODE, DEMO_DATA_PATH, DEMO_SHOW_INACTIVE } from './constants';
import { setupDeepLinkHandling, flushPendingDeepLink } from './deep-links';
import {
	createSafeSend,
	isWebContentsAvailable,
	setSafeSendRecipientFilter,
} from './utils/safe-send';
import type {
	createWebServerFactory,
	WebServerFactoryDependencies,
} from './web-server/web-server-factory';
import type { DebugPackageDependencies } from './debug-package';
// Direct imports of pre-ready lifecycle primitives so the app-lifecycle barrel
// does not eagerly pull in quit-handler / cue-executor / watchers before
// BrowserWindow shell creation.
import { setupGlobalErrorHandlers } from './app-lifecycle/error-handlers';
import { createWindowManager, type WindowShellHandle } from './app-lifecycle/window-manager';
import { claimStartupDataDir } from './app-lifecycle/startup-data-dir';
import { isLocalStation } from '../shared/federationCommands';
import type { CliWatcher } from './app-lifecycle/cli-watcher';
import type { SettingsWatcher } from './app-lifecycle/settings-watcher';
import type { QuitHandler } from './app-lifecycle/quit-handler';
// Multi-window registry (single source of truth for window<->session ownership)
import { WindowRegistry } from './window-registry';
import type { QuickChatController } from './quick-chat';
import type { FloatingWidgetController } from './floating-widgets/floating-widget-window';
import type { FloatingWidgetRelay } from './floating-widgets/floating-widget-relay';
import type { FloatingWidgetId, VoiceWidgetState } from '../shared/floatingWidgets';
// Multi-window startup restore: turn the persisted MultiWindowState back into
// window-creation specs (pruning agents that no longer exist).
import { planWindowRestore, pickFocusWindowSpec } from './window-state-persistence';
import type { WindowState as SharedWindowState } from '../shared/window-types';
import { readLiftedTo } from '../shared/maestro-lib/agents/lift-pointer';
import type { WakaTimeManager } from './wakatime-manager';
import type { MaestroCliManager } from './maestro-cli-manager';
import type { InteractiveReplayController } from './agents/claude-interactive-replay';
import { writeClaudeInteractiveState } from './ipc/handlers/process/persist-claude-interactive-mode';
import { spawnTurn } from './ipc/handlers/process/spawn-turn';
import type { UsageRefreshScheduler } from './agents/usage-refresh-scheduler';
import type { ClaudeTuiCanary } from './agents/claude-tui-canary';
import type { CodexKeepAlive } from './agents/codex-keep-alive';
import type { HarnessRulesService } from './harness-rules/harness-rules-service';
import { setHarnessRulesDir } from '../shared/harness-rules/handoff';
import { HARNESS_RULES_DIR_NAME } from '../shared/harness-rules/contract';
import {
	HARNESS_RULE_UPDATES_DEFAULT,
	HARNESS_RULE_UPDATES_SETTING,
	HARNESS_RULES_FAILURE_CUE_SETTING,
	anyClaudeAgentUsesTui,
	type HarnessRulesAgentFields,
} from '../shared/harness-rules/status';
import type { ProcessConfig as ProcessSpawnConfig } from './process-manager/types';

/**
 * Return the cached exports of a main-process module ONLY if it was already
 * loaded earlier in this process. Used on shutdown and hot filters so unused
 * optional subsystems are never loaded just to check or close them.
 */
function getLoadedMainModule<T>(modulePath: string): T | null {
	if (typeof require === 'undefined' || !require.cache) return null;
	try {
		const resolved = require.resolve(modulePath);
		const cached = require.cache[resolved];
		return cached ? (cached.exports as T) : null;
	} catch {
		return null;
	}
}

function isHostBrowserPageWindow(window: BrowserWindow): boolean {
	return (
		getLoadedMainModule<typeof import('./browser/browser-pages')>(
			'./browser/browser-pages'
		)?.isHostBrowserPageWindow(window) ?? false
	);
}

/**
 * Files above 256 KB stream through custom protocols (`app://`, `maestro-image://`)
 * with 64 KB chunks so large renderer bundles and images do not double-buffer
 * in external memory. Smaller files and entries inside a packed `.asar` archive
 * read once and wrap a zero-copy Uint8Array view over the Buffer's backing slice
 * (calling `fsp.open` on a packed `.asar` entry triggers Electron's ASAR temp-file
 * extraction path, which can 404 if macOS cleans up the extracted temp file).
 */
const PROTOCOL_STREAM_THRESHOLD_BYTES = 256 * 1024;
const PROTOCOL_STREAM_HIGH_WATER_MARK = 64 * 1024;
// Matches paths inside an `.asar` archive on POSIX or Windows while excluding
// `.asar.unpacked` (ordinary files on disk, safe to stream with `fsp.open`).
const ASAR_ARCHIVE_PATH_RE = /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i;

function isAsarPath(filePath: string): boolean {
	return ASAR_ARCHIVE_PATH_RE.test(filePath);
}

async function createFileProtocolResponse(
	filePath: string,
	headers: Record<string, string>,
	signal?: AbortSignal
): Promise<Response> {
	if (signal?.aborted) {
		return new Response(null, { status: 499, statusText: 'Client Closed Request' });
	}
	const fileStat = await stat(filePath);
	if (!fileStat.isFile()) {
		const err = Object.assign(
			new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`),
			{ code: 'EISDIR' }
		);
		throw err;
	}
	if (!isAsarPath(filePath) && fileStat.size > PROTOCOL_STREAM_THRESHOLD_BYTES) {
		// Open the file descriptor first so ENOENT / EACCES / EISDIR errors propagate
		// synchronously into the caller's catch block (404/error mapping) before we
		// construct the 200 Response, and stat the live fd for an exact content-length.
		const fh = await openFile(filePath, 'r');
		let fdSize = fileStat.size;
		try {
			if (signal?.aborted) {
				await fh.close();
				return new Response(null, { status: 499, statusText: 'Client Closed Request' });
			}
			const fdStat = await fh.stat();
			if (!fdStat.isFile()) {
				const err = Object.assign(
					new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`),
					{ code: 'EISDIR' }
				);
				throw err;
			}
			fdSize = fdStat.size;
		} catch (openErr) {
			await fh.close().catch(() => {});
			throw openErr;
		}
		const nodeStream = fh.createReadStream({
			highWaterMark: PROTOCOL_STREAM_HIGH_WATER_MARK,
			autoClose: true,
		});
		if (signal) {
			const onAbort = () => {
				nodeStream.destroy();
			};
			signal.addEventListener('abort', onAbort, { once: true });
			nodeStream.once('close', () => {
				signal.removeEventListener('abort', onAbort);
			});
		}
		const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
		return new Response(webStream, {
			status: 200,
			headers: {
				...headers,
				'content-length': String(fdSize),
			},
		});
	}
	const data = await readFile(filePath);
	// Zero-copy view over the exact Buffer slice (avoids the full-file copy that
	// `new Uint8Array(data)` allocates).
	const body = new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
	return new Response(body, {
		status: 200,
		headers: {
			...headers,
			'content-length': String(data.byteLength),
		},
	});
}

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
			privileges: {
				standard: true,
				secure: true,
				supportFetchAPI: true,
				corsEnabled: true,
				stream: true,
			},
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

// The data directory this launch uses, taken before any store is written: store setup below writes at
// module load. `bootstrap.ts` asked first, and opened the hand-over window if a headless host has it.
const { productionDataPath, claim: dataDirClaim, attachedHostDir } = claimStartupDataDir();
if (dataDirClaim.outcome === 'blocked') {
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
// The logs of idle hidden tabs live beside it, one file each (<syncPath>/parked-transcripts/).
configureParkedTranscripts(syncPath);

// Get early settings before Sentry init (for crash reporting and GPU acceleration),
// reusing the already-initialized settingsStore instead of opening a duplicate Store.
const store = getSettingsStore();
// Zero-clone read-only view for hot Encore flag lookups (isEncoreFeatureEnabled /
// requireEncoreFeature), avoiding structuredClone on every check.
const readOnlyStore = createReadOnlyStoreView(store);
const { crashReportingEnabled, disableGpuAcceleration, useNativeTitleBar, autoHideMenuBar } =
	getEarlySettings(syncPath, store);

// Disable GPU hardware acceleration if user has opted out or in WSL environment
// Must be called before app.ready event
// In WSL, GPU acceleration is auto-disabled due to EGL/GPU process crash issues
if (disableGpuAcceleration) {
	app.disableHardwareAcceleration();
	console.log('[STARTUP] GPU hardware acceleration disabled');
}

// Messages a headless host left waiting move into the agents' own queues before any window reads them.
if (dataDirClaim.outcome === 'claimed') {
	importHostQueue({
		userDataDir: app.getPath('userData'),
		readSessions: () => getSessionsStore().get('sessions', []),
		writeSessions: (sessions) => {
			getSessionsStore().set('sessions', sessions);
			flushPendingSessionWritesSync();
		},
		customCommands: readCustomCommands(store.get('customAICommands' as never)),
		log: (level, message) => logger[level](message, 'HostQueueImport'),
	});
}

// Generate installation ID on first run (one-time generation)
// This creates a unique identifier per Maestro installation for telemetry differentiation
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

// WakaTime and Maestro CLI managers are lazy-required and constructed inside
// `app.whenReady()` after the primary window shell appears, and their disk/CLI
// startup work (`healAppImageShim`, `ensureCliInstalled`) is deferred past
// `loadWindow()`.
let wakatimeManager: WakaTimeManager | null = null;
let maestroCliManager: MaestroCliManager | null = null;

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
			const { shouldDropSentryEvent } =
				require('../shared/sentryFilters') as typeof import('../shared/sentryFilters');
			const { sentryUserForInstallation } =
				require('../shared/sentryContext') as typeof import('../shared/sentryContext');
			const { v8OomFingerprint } =
				require('../shared/sentryGrouping') as typeof import('../shared/sentryGrouping');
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

let agentConfigLookup: ReturnType<
	typeof import('./agents/agent-config-lookup').createAgentConfigLookup
> | null = null;
function ensureAgentConfigLookup() {
	if (!agentConfigLookup) {
		const { createAgentConfigLookup } =
			require('./agents/agent-config-lookup') as typeof import('./agents/agent-config-lookup');
		agentConfigLookup = createAgentConfigLookup(agentConfigsStore);
	}
	return agentConfigLookup;
}
const getAgentConfigForAgent = (agentId: string) =>
	ensureAgentConfigLookup().getAgentConfigForAgent(agentId);
const getCustomEnvVarsForAgent = (agentId: string) =>
	ensureAgentConfigLookup().getCustomEnvVarsForAgent(agentId);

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
/** Set once startup has registered its handlers: Pianola's are missing when it was off then. */
let registerLatePianolaIpc: (() => void) | null = null;
let pluginRuntime: BootstrappedPluginsRuntime | null = null;
let pluginBootstrapPromise: Promise<BootstrappedPluginsRuntime> | null = null;
let pluginsShuttingDown = false;
let pluginManager: PluginManager | null = null;
let pluginStartupToken: object = {};
let pluginSandboxHost: PluginSandboxHost | null = null;
let pluginGroupingRegistry: PluginGroupingRegistry | null = null;
let pluginAuthStore: AuthorizationStore | null = null;
let pluginEventBus: PluginEventBusImpl | null = null;
// Host-only receipt implementation, assigned during IPC bootstrap.
let releaseQueueItemInPersistence: ReleaseQueueItem | null = null;
let confirmQueueItemInPersistence: ConfirmQueueItem | null = null;
// Set by registerPersistenceHandlers (in setupCriticalIpcHandlers). Lets the plugin
// focus verbs record into the persistence layer's `session.activated` dedupe so
// the two emit paths never desync. Null before IPC setup / when unavailable.
let noteSessionActivatedInPersistence: ((sessionId: string) => void) | null = null;
let usageRefreshScheduler: UsageRefreshScheduler | null = null;
let claudeTuiCanary: ClaudeTuiCanary | null = null;
let codexKeepAlive: CodexKeepAlive | null = null;
let harnessRulesService: HarnessRulesService | null = null;
let interactiveReplayController: InteractiveReplayController<ProcessSpawnConfig> | null = null;
let cliWatcher: CliWatcher | null = null;
let settingsWatcher: SettingsWatcher | null = null;
let timeZoneWatcher: ReturnType<
	typeof import('./utils/timezone-watcher').createTimeZoneWatcher
> | null = null;
let deliverCadenzaFn: ReturnType<typeof createCadenzaDelivery>['deliverCadenza'] | null = null;
let pluginHostViewBridge: ReturnType<typeof createPluginHostViewBridge> | null = null;
let quickChatController: QuickChatController | null = null;
let floatingWidgetControllers: Record<FloatingWidgetId, FloatingWidgetController> | null = null;
let floatingWidgetRelay: FloatingWidgetRelay | null = null;

// Create safeSend with dependency injection (Phase 2 refactoring).
// Broadcasts to EVERY open window, not just the primary one - see the
// MULTI-WINDOW INVARIANT in safe-send.ts. Renderers filter agent-scoped
// process:* events to the agents they own.
const safeSend = createSafeSend(() => BrowserWindow.getAllWindows());

// Sketch Book bot presence: sleep and quit take every shared sketch's bot
// offline before its room socket closes, wake reconnects (spec section 5).
const sketchPresence = createSketchPresence({
	publish: safeSend,
	isEnabled: () => isEncoreFeatureEnabled(store, 'sketchBook'),
});

/**
 * Whether an agent on this machine runs on the Maestro host behind `peerId` (a hosted agent, with
 * hosted agents on). The one predicate the host outage and the mirror's redial pace both read.
 */
const hostsAgentsOn = (peerId: string, remoteId: string): boolean => {
	// The Federation gate's own rule: on only with the default-off migration's marker written.
	const { hostingSettingOf } =
		require('./federation/hosting-gate') as typeof import('./federation/hosting-gate');
	if (!hostingSettingOf(store).isOn()) return false;
	const sessions = sessionsStore.get('sessions', []) as Array<{ liftedTo?: unknown }>;
	return sessions.some((session) => {
		const pointer = readLiftedTo(session?.liftedTo);
		return pointer?.stationRemoteId
			? pointer.stationRemoteId === remoteId
			: pointer?.peer === peerId;
	});
};

// Fallback must match DEFAULT_START_PORT in scripts/dev-port.mjs. Never 5173
// (Vite's default) - sharing it lets an agent-built dev server hijack the port
// and replace the whole app window. See scripts/dev-port.mjs for the rationale.
const devServerPort = process.env.VITE_PORT ? parseInt(process.env.VITE_PORT, 10) : 17173;
const devServerUrl = `http://localhost:${devServerPort}`;

// Forward declaration: quitHandler is constructed right after the primary window
// shell appears, but the window manager needs a lazy reference so the
// auto-updater install path can bypass the busy-agent quit confirmation gate
// (otherwise on Windows the installer is orphaned by before-quit preventDefault).
let quitHandler: QuitHandler | null = null;

// Registry that tracks every BrowserWindow and which agents (sessions) live in
// each - the single source of truth for window<->session ownership. The object
// is constructed here (it has no app-ready dependencies); it stays empty until
// the primary window registers itself as `isMain` when createWindowShell() runs
// on app-ready, and secondary windows register via createSecondaryWindow.
const windowRegistry = new WindowRegistry();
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

const getActiveMainWorkReason = (): string | null => {
	if ((cueEngine?.getActiveRuns().length ?? 0) > 0) {
		return 'A Maestro Cue run is currently active.';
	}
	if (processManager?.hasActiveCommands()) {
		return 'A shell command is currently active.';
	}
	return null;
};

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
	getResetInstallConfirmation: () => quitHandler?.resetInstallConfirmation,
	getActiveWorkReason: getActiveMainWorkReason,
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

function closeCadenzaHudWindowIfLoaded(): void {
	getLoadedMainModule<typeof import('./app-lifecycle/cadenza-hud-window')>(
		'./app-lifecycle/cadenza-hud-window'
	)?.closeCadenzaHudWindow();
}

function closeQuickChatWindowIfLoaded(): void {
	getLoadedMainModule<typeof import('./quick-chat')>('./quick-chat')?.closeQuickChatWindow();
}

function closeFloatingWidgetWindows(): void {
	if (!floatingWidgetControllers) return;
	for (const controller of Object.values(floatingWidgetControllers)) controller.close();
}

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
	requestAutoRunSnapshots: () => {
		const { requestAutoRunSnapshots } =
			require('./debug-package/autorun-snapshots') as typeof import('./debug-package/autorun-snapshots');
		return requestAutoRunSnapshots(windowRegistry.getAppWindows(), {
			ownerOf: (sessionId) => windowRegistry.getWindowForSession(sessionId),
		});
	},
};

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
	deliverCadenza: (...args) => (deliverCadenzaFn ? deliverCadenzaFn(...args) : false),
	getProcessManager: () => processManager,
	getCueEngine: () => getOrCreateCueEngine(),
	// Cue writes refuse while Maestro Cue is off (the IPC handlers do the same),
	// so `maestro-cli cue trigger|enable|disable` cannot act on a disabled
	// feature. The web handler reports the thrown message to the caller.
	triggerCueSubscription: (subscriptionName, prompt, sourceAgentId, origin) => {
		requireEncoreFeature(store, 'maestroCue', CUE_DISABLED_MESSAGE);
		if (!cueEngine) return { success: false };
		let waitingForPower = false;
		const success = cueEngine.triggerSubscription(subscriptionName, prompt, sourceAgentId, {
			origin,
			onWaiting: () => {
				waitingForPower = true;
			},
		});
		return waitingForPower ? { success, waitingForPower } : { success };
	},
	getCueBattery: () => (cueEngine?.isEnabled() ? cueEngine.getBatteryList() : null),
	getCueStatus: () => ({
		enabled: cueEngine?.isEnabled() ?? false,
		leaseBlockedReason: cueEngine?.getLeaseBlockedReason() ?? null,
		battery: cueEngine?.isEnabled() ? cueEngine.getBatteryStatus() : null,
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
	setCueSubscriptionOnBattery: async (subscriptionId, onBattery) => {
		if (!cueEngine) return { ok: false, error: 'The Cue engine is not running.' };
		return cueEngine.setSubscriptionOnBattery(subscriptionId, onBattery);
	},
	getCueActivityLog: () => {
		if (!cueEngine) return [];
		return cueEngine.getActivityLog();
	},
	getCueSubscriptionTriggerStats: (...args) =>
		(require('./cue/cue-db') as typeof import('./cue/cue-db')).getCueSubscriptionTriggerStats(
			...args
		),
	getCueFailureStreaks: () => {
		if (!cueEngine) return [];
		return cueEngine.getFailureStreaks();
	},
	getCueFleet: (request) => {
		if (!cueEngine) return null;
		const summary = cueEngine.getFleetSummary();
		if (request.hourStartMs === undefined) return { summary };
		return {
			summary,
			hourRuns: cueEngine.getFleetHourRuns({
				startMs: request.hourStartMs,
				endMs: request.hourStartMs + HOUR_MS,
				includeHeartbeats: request.includeHeartbeats === true,
			}),
		};
	},
	addGroupChatParticipant: async (chatId, agentId) => {
		try {
			const { addParticipantByAgentId } =
				require('./group-chat/group-chat-router') as typeof import('./group-chat/group-chat-router');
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

function attachMainWindowListeners(win: BrowserWindow): void {
	mainWindow = win;
	// The plugin registry may have discovered static views before the renderer
	// existed. Re-forward host-owned data after every renderer load/reload.
	mainWindow.webContents.on('did-finish-load', () =>
		pluginHostViewBridge?.pluginHostViews.replay()
	);
	// Closing the main window ends every running agent (macOS kills them in
	// 'window-all-closed'; Windows and Linux quit), so it asks first, like a quit.
	mainWindow.on('close', (event) => quitHandler?.handleMainWindowClose(event));
	// Handle closed event to clear the reference
	mainWindow.on('closed', () => {
		mainWindow = null;
		// The cadenza HUD isn't an OS child of the main window (so card clicks
		// can't steal focus), so tear it down explicitly when Maestro closes.
		// It deliberately stays visible while Maestro is merely minimized - the
		// whole point of a HUD is to watch things while working in other apps.
		closeCadenzaHudWindowIfLoaded();
		// Same for Quick Chat: it is a feature window, not a reason to keep running.
		closeQuickChatWindowIfLoaded();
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
		const { isRetiredOnRendererCrash } =
			require('./process-manager/utils/rendererCrashCleanup') as typeof import('./process-manager/utils/rendererCrashCleanup');
		for (const proc of processManager.getAll()) {
			if (isRetiredOnRendererCrash(proc)) processManager.kill(proc.sessionId, { sync: true });
		}
	});
}

// createWindow is now handled by windowManager (Phase 4 refactoring)
// The window manager creates and configures the BrowserWindow with:
// - Window state persistence (position, size, maximized/fullscreen)
// - DevTools installation in development
// - Auto-updater initialization in production
function createWindow(options?: { sessionIds?: string[]; bounds?: Partial<SharedWindowState> }) {
	attachMainWindowListeners(windowManager.createWindow(options));
}

/**
 * Phase 1 of window-shell-first startup: plan the saved layout and immediately
 * create/show the primary dark BrowserWindow shell without calling `loadURL()`.
 * Secondary windows and `loadWindow()` run in {@link loadRestoredWindows} right
 * after critical IPC handlers are registered.
 */
function openPrimaryWindowShell(): {
	primaryShell: WindowShellHandle;
	specs: ReturnType<typeof planWindowRestore>;
} {
	// The set of agents that still exist, so a window never tries to restore a
	// tab strip for an agent the user has since deleted.
	const existingAgentIds = new Set<string>();
	for (const session of sessionsStore.get('sessions', []) as Array<{ id?: unknown }>) {
		if (typeof session?.id === 'string') existingAgentIds.add(session.id);
	}

	const specs = planWindowRestore(windowStateStore.get('multiWindow'), existingAgentIds);
	const primarySpec = specs.find((spec) => spec.isPrimary);
	const primaryShell = windowManager.createWindowShell(
		primarySpec ? { sessionIds: primarySpec.sessionIds, bounds: primarySpec.bounds } : undefined
	);
	attachMainWindowListeners(primaryShell.browserWindow);
	return { primaryShell, specs };
}

/**
 * Phase 2 of window-shell-first startup: load the renderer into the already-visible
 * primary shell, recreate any saved secondary windows, and focus whichever window
 * owns the globally-active agent.
 */
function loadRestoredWindows(
	primaryShell: WindowShellHandle,
	specs: ReturnType<typeof planWindowRestore>
): void {
	if (specs.length === 0) {
		windowManager.loadWindow(primaryShell);
		return;
	}

	logger.info(`Restoring ${specs.length} window(s) from saved layout`, 'Startup');

	const activeSessionId = sessionsStore.get('activeSessionId') as string | undefined;
	const focusSpec = pickFocusWindowSpec(specs, activeSessionId);
	const created: BrowserWindow[] = [];
	for (const spec of specs) {
		if (spec.isPrimary) {
			windowManager.loadWindow(primaryShell);
			created.push(primaryShell.browserWindow);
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
	const { startMainRuntimeDiagnostics } =
		require('./utils/main-runtime-diagnostics') as typeof import('./utils/main-runtime-diagnostics');
	void startMainRuntimeDiagnostics(app.getPath('userData'), app.getVersion(), () => {
		return powerManager.getStatus().reasons;
	})
		.then((stop) => app.once('will-quit', () => void stop()))
		.catch((error: unknown) => {
			const { serializeError } =
				require('../shared/serializeError') as typeof import('../shared/serializeError');
			logger.warn(
				'Could not start local main runtime diagnostics',
				'Startup',
				serializeError(error)
			);
		});
}

app
	.whenReady()
	.then(async () => {
		// Allow self-signed TLS certificates strictly for local loopback / *.local.* dev
		// servers (e.g. https://app.local.corva.ai:8089/) across ALL session partitions
		// (default, shared browser, per-agent, incognito, and HostBrowserPages remote tabs)
		// and ALL request types (documents, lazy ES chunks, fetch/XHR, and wss:// HMR).
		const isLocalDevHostname = (hostname: string): boolean => {
			const h = hostname
				.trim()
				.toLowerCase()
				.replace(/^\[|\]$/g, '');
			return (
				h === 'localhost' ||
				h === '127.0.0.1' ||
				h === '::1' ||
				h.endsWith('.localhost') ||
				/(?:^|\.)local(?:\.[a-z0-9-]+)+$/.test(h)
			);
		};
		const installLocalDevCertVerifier = (ses: Session): void => {
			ses.setCertificateVerifyProc((request, callback) => {
				if (request.verificationResult !== 'net::OK' && isLocalDevHostname(request.hostname)) {
					callback(0);
					return;
				}
				callback(-3);
			});
		};
		installLocalDevCertVerifier(session.defaultSession);
		app.on('session-created', installLocalDevCertVerifier);
		app.on('certificate-error', (event, _webContents, url, _error, _certificate, callback) => {
			if (parseLoopbackTarget(url)) {
				event.preventDefault();
				callback(true);
				return;
			}
			callback(false);
		});
		devServerManager.configurePersistence(path.join(app.getPath('userData'), 'dev-servers.json'));
		void devServerManager.restorePersistedServers().catch((err) => {
			logger.warn(
				`Failed to restore persisted dev servers: ${err instanceof Error ? err.message : String(err)}`,
				'DevServerManager'
			);
		});

		// ================================================================
		// Phase 1: Essential custom protocols + immediate dark window shell
		// ================================================================

		// Serve agent-authored Concerto mockups as real documents with their own
		// CSP. A srcdoc frame would inherit Maestro's renderer CSP and block the
		// inline scripts that make mockups interactive.
		protocol.handle(CONCERTO_HTML_SCHEME, (request) => {
			const { createConcertoHtmlResponse } =
				require('./concerto-html') as typeof import('./concerto-html');
			return createConcertoHtmlResponse(request.url);
		});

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
					const { getOrCreateThumbnail } =
						require('./storage/session-image-thumbnails') as typeof import('./storage/session-image-thumbnails');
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
				return await createFileProtocolResponse(
					filePath,
					{ 'content-type': contentType, 'cache-control': 'max-age=31536000, immutable' },
					request.signal
				);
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
		protocol.handle(MEDIA_SCHEME, (request) => {
			const { handleMediaStreamRequest } =
				require('./media/media-stream') as typeof import('./media/media-stream');
			return handleMediaStreamRequest(request);
		});

		// Serve the production renderer over `app://` so static and dynamic ES
		// module imports succeed on Electron 41 (Chromium 138 blocks both under
		// file://). `net.fetch` cannot read file:// URLs in Electron 41 either, so
		// we serve assets directly via fs (streaming > 256 KB, zero-copy view <= 256 KB).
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
					const ext = path.extname(resolved).toLowerCase();
					const contentType = mimeByExt[ext] ?? 'application/octet-stream';
					const normalizedRel = rel.replace(/\\/g, '/');
					const cacheControl = normalizedRel.startsWith('assets/')
						? 'public, max-age=31536000, immutable'
						: 'no-cache';
					return await createFileProtocolResponse(
						resolved,
						{
							'content-type': contentType,
							'cache-control': cacheControl,
						},
						request.signal
					);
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
		const { MAX_ENTRIES_PER_SESSION } =
			require('../shared/history') as typeof import('../shared/history');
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

		// Create and show the primary dark BrowserWindow shell immediately so the
		// user sees visual feedback while main loads core services and critical IPC
		// handlers before calling `loadURL()`.
		const { primaryShell, specs: restoredWindowSpecs } = openPrimaryWindowShell();

		// Yield one event-loop turn so Chromium/OS presents the dark window shell
		// before synchronous core-service and IPC handler module loads run.
		await new Promise<void>((resolve) => setImmediate(resolve));

		// Before any window, Cue run or CLI turn reads an agent: agents an older
		// build pointed at a copied memory folder go back to the real one.
		const { migrateProviderKnowledgeBindings } =
			require('./stores/migrations/provider-knowledge-binding') as typeof import('./stores/migrations/provider-knowledge-binding');
		await migrateProviderKnowledgeBindings();

		// ================================================================
		// Phase 2: Quit handler, core services, and boot-critical IPC
		// ================================================================
		const { createQuitHandler } =
			require('./app-lifecycle/quit-handler') as typeof import('./app-lifecycle/quit-handler');
		const { tunnelManager } = require('./tunnel-manager') as typeof import('./tunnel-manager');
		quitHandler = createQuitHandler({
			getActiveWorkReason: getActiveMainWorkReason,
			stopPluginToolAuthority: () => {
				pluginsShuttingDown = true;
				pluginStartupToken = {};
				// Only tear down plugin authority if the plugin subsystem was actually initialized.
				pluginRuntime?.stopToolAuthority();
			},
			notifySketchRoomsQuitting: () => sketchPresence.quit(),
			getMainWindow: () => mainWindow,
			getProcessManager: () => processManager,
			getWebServer: () => webServer,
			getHistoryManager: () =>
				(require('./history-manager') as typeof import('./history-manager')).getHistoryManager(),
			tunnelManager,
			closeStatsDB: () => {
				getLoadedMainModule<typeof import('./stats/singleton')>(
					'./stats/singleton'
				)?.closeStatsDB();
			},
			// Both only when this session loaded them: a model server that never ran
			// and an index never opened have nothing to stop.
			stopModelServer: () => {
				getLoadedMainModule<typeof import('./local-models/server/supervisor')>(
					'./local-models/server/supervisor'
				)?.stopModelServerNow();
				getLoadedMainModule<typeof import('./local-models/pool/pool-connections')>(
					'./local-models/pool/pool-connections'
				)?.closePoolConnections();
			},
			// The indexer first, so no batch is mid-write when the file is released.
			closeEmbeddingStore: () => {
				getLoadedMainModule<typeof import('./local-models/semantic-indexer')>(
					'./local-models/semantic-indexer'
				)?.stopSemanticIndexer();
				getLoadedMainModule<typeof import('./local-models/embedding-store')>(
					'./local-models/embedding-store'
				)?.closeEmbeddingStore();
			},
			flushPendingRemoteWrites: () =>
				getLoadedMainModule<typeof import('./ipc/handlers/filesystem')>(
					'./ipc/handlers/filesystem'
				)?.flushRemoteCopyWriteBack() ?? Promise.resolve(),
			listPendingRemoteWrites: () =>
				getLoadedMainModule<typeof import('./ipc/handlers/filesystem')>(
					'./ipc/handlers/filesystem'
				)?.pendingRemoteCopyWrites() ?? [],
			stopCliWatcher: () => {
				// Cancel deferred startup timers before tearing down services so a fast quit
				// during the boot grace window cannot spin Cue/CLI/provider probes back up.
				cancelDeferredStartup?.();
				if (deferredProbeTimer) {
					clearTimeout(deferredProbeTimer);
					deferredProbeTimer = null;
				}
				cliWatcher?.stop();
				// Tear down the discovery-file watchdog so it doesn't try to rewrite
				// the file after the quit handler has just deleted it.
				getLoadedMainModule<typeof import('./ipc/handlers/web')>(
					'./ipc/handlers/web'
				)?.stopCliDiscoveryWatchdog();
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
				void getLoadedComputerHistoryService()
					?.stop()
					.catch((error) => {
						void captureException(error, { operation: 'shutdown:computerHistory' });
					});
				// Stop polling for the MaestroRun grant (only if loaded on macOS).
				getLoadedMaestroRunService()?.dispose();
				// Tear down plugin hot-reload watching, sandboxes, supervision, and
				// scheduler ONLY if the lazy plugin subsystem was actually initialized.
				pluginsShuttingDown = true;
				pluginStartupToken = {};
				pluginRuntime?.shutdown();
				// Stop the coworking bridge socket so the file/pipe doesn't outlive the app.
				// Best-effort on quit, but capture unexpected failures so a stale socket on the
				// next launch is at least observable in Sentry.
				const coworkingBridge = getLoadedMainModule<typeof import('./coworking/coworking-bridge')>(
					'./coworking/coworking-bridge'
				);
				if (coworkingBridge) {
					void coworkingBridge.stopCoworkingBridge().catch((error) => {
						void captureException(error instanceof Error ? error : new Error(String(error)), {
							operation: 'shutdown:coworkingBridge',
						});
						logger.warn(`Failed to stop coworking bridge: ${String(error)}`, 'Shutdown');
					});
				}
				// Stop the Sketch Book bridge socket too (stopSketchMcpBridge never throws).
				void getLoadedMainModule<typeof import('./sketch/sketch-mcp-bridge')>(
					'./sketch/sketch-mcp-bridge'
				)?.stopSketchMcpBridge();
				// Tear down the background quota refresh timers.
				usageRefreshScheduler?.stop();
				claudeTuiCanary?.stop();
				codexKeepAlive?.stop();
				harnessRulesService?.stop();
			},
			stopSettingsWatcher: () => {
				settingsWatcher?.stop();
				timeZoneWatcher?.stop();
			},
			releaseDataDirLock,
			powerManager,
			stopSessionCleanup: () => {
				getLoadedMainModule<typeof import('./group-chat/group-chat-moderator')>(
					'./group-chat/group-chat-moderator'
				)?.stopSessionCleanup();
			},
			getPersistedSessions: () =>
				sessionsStore.get('sessions', []) as Array<Record<string, unknown>>,
			// Multi-window persistence: snapshot every window's layout to the window-state
			// store on quit so the next launch can restore it (see window-state-persistence).
			windowStateStore,
			getWindowRegistry: () => windowRegistry,
		});
		quitHandler.setup();

		if (quitHandler.isQuitConfirmed()) return;

		// Agent lifecycle deltas go to app windows only: feature windows and offscreen
		// browser pages never mount the listener, and every send clones the payload.
		const { setSessionLifecycleRecipientFilter } =
			require('./ipc/handlers/persistence') as typeof import('./ipc/handlers/persistence');
		setSessionLifecycleRecipientFilter(
			(window) => !isHostBrowserPageWindow(window) && !windowRegistry.isFeatureWindow(window)
		);

		const { nativeCurrentTurns } =
			require('./pianola/current-turn') as typeof import('./pianola/current-turn');
		nativeCurrentTurns.setEnabled(isEncoreFeatureEnabled(readOnlyStore, 'pianola'));

		// Hydrate capability snapshots from disk and wire IPC broadcaster so the
		// renderer status pills update live as detection / spawn-error events fire.
		const { capabilitySnapshots, createSnapshotBroadcaster } =
			require('./agents/capability-snapshot') as typeof import('./agents/capability-snapshot');
		capabilitySnapshots.init(agentCapabilitiesStore, createSnapshotBroadcaster(safeSend));

		// A forced model discovery pushes the fresh list to every open model picker.
		const { setModelsRefreshedBroadcaster } =
			require('./agents/model-discovery') as typeof import('./agents/model-discovery');
		setModelsRefreshedBroadcaster(safeSend);

		// One dialog per unreachable SSH remote, in every window and web client, fed by
		// every path that runs ssh (agent turns, remote-fs, remote git, shell commands).
		const { configureSshReachability } =
			require('./ssh-reachability') as typeof import('./ssh-reachability');
		const { sshRemoteManager } =
			require('./ssh-remote-manager') as typeof import('./ssh-remote-manager');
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

		// See src/main/cadenza-bridge/ and src/main/plugin-host-view-bridge/ for what
		// each of these does (Phase 5 refactoring).
		const { createCadenzaDelivery, registerCadenzaIpcHandlers } =
			require('./cadenza-bridge') as typeof import('./cadenza-bridge');
		const { createPluginHostViewBridge } =
			require('./plugin-host-view-bridge') as typeof import('./plugin-host-view-bridge');
		const { deliverCadenza } = createCadenzaDelivery({
			getMainWindow: () => mainWindow,
			sessionsStore,
			settingsStore: store,
			cadenzaHudDeps,
		});
		deliverCadenzaFn = deliverCadenza;
		const { arePluginHostViewsEnabled, pluginHostViews } = createPluginHostViewBridge({
			getMainWindow: () => mainWindow,
			getPluginManager: () => pluginManager,
			settingsStore: store,
			deliverCadenza,
		});
		pluginHostViewBridge = { arePluginHostViewsEnabled, pluginHostViews };
		registerCadenzaIpcHandlers({ getMainWindow: () => mainWindow, settingsStore: store });

		const { registerBrowserRelayHandlers } =
			require('./browser/browser-relay') as typeof import('./browser/browser-relay');
		registerBrowserRelayHandlers({ getMainWindow: () => mainWindow, getWindowForSession });

		// What the main process itself holds open for a feature, released when its flag
		// goes off. Called through `settleEncoreFeatures` below.
		//
		// Disabling either side of the bridge purges any live views immediately. If both
		// are enabled after a flag change, re-sync static data without asking a renderer
		// read path to refresh plugin discovery.
		const releaseSwitchedOffFeatures = (resolvedEncore: EncoreFeatureDefaults): void => {
			nativeCurrentTurns.setEnabled(resolvedEncore.pianola);
			if (resolvedEncore.pianola) {
				ensurePianolaLifecycle?.();
			}
			pianolaMemoryHost?.reconcile();
			if (!resolvedEncore.concerto) closeCadenzaHudWindowIfLoaded();
			// Switching A Cappella off releases the microphone immediately rather than at
			// quit: a hidden window holding an open capture device is exactly the thing a
			// user turning the feature off is asking to be rid of. Only modules a voice
			// session already loaded are touched; a feature never used loads nothing here.
			if (resolvedEncore.aCappella) {
				getLoadedMainModule<typeof import('./acappella')>('./acappella')
					?.getACappellaTransport()
					?.syncFeatureEnabled();
			} else {
				floatingWidgetControllers?.['acappella-voice'].close();
				// The full stand-down: session, audio bridge, inference pipeline, Bonjour
				// advert, and every connected device. Awaited only for its own ordering -
				// the window is closed after it, because the bridge stops capture through
				// the window it is about to lose, and closing first would leave the pipeline
				// counting frames from a device nobody owns any more.
				const closeAudioHost = () =>
					getLoadedMainModule<typeof import('./acappella/audio-host-window')>(
						'./acappella/audio-host-window'
					)?.closeAcappellaAudioHostWindow();
				const voiceHandlers = getLoadedMainModule<typeof import('./ipc/handlers/acappella')>(
					'./ipc/handlers/acappella'
				);
				if (voiceHandlers) void voiceHandlers.shutdownACappellaForDisable().finally(closeAudioHost);
				else closeAudioHost();
			}
			// A switched-off Throughput Gauge leaves no widget window behind.
			if (!resolvedEncore.throughputGauge) {
				floatingWidgetControllers?.['throughput-gauge'].close();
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
		};

		// Every Encore Feature's background services follow its flag through ONE path.
		const { createEncoreFeatureLifecycle } =
			require('./encore-feature-lifecycle') as typeof import('./encore-feature-lifecycle');
		const encoreLifecycle = createEncoreFeatureLifecycle({
			onError: (flag, phase, error) => {
				void captureException(error, { operation: `encore:${flag}:${phase}` });
				logger.error(`Encore feature "${flag}" failed to ${phase}: ${String(error)}`, 'Encore');
			},
		});

		// The store's change event fires only for a write made inside the app. A write
		// to the settings file from outside (`maestro-cli settings set`, a hand edit)
		// reaches this through the settings watcher instead, and the next in-app write
		// then raises the event for a change already settled, so an unchanged set is a
		// no-op.
		let settledEncoreFeatures = resolveEncoreFeatures(store.get('encoreFeatures'));
		const settleEncoreFeatures = (raw: unknown): void => {
			const resolved = resolveEncoreFeatures(raw);
			const flags = Object.keys(resolved) as (keyof EncoreFeatureDefaults)[];
			if (flags.every((flag) => resolved[flag] === settledEncoreFeatures[flag])) return;
			settledEncoreFeatures = resolved;
			releaseSwitchedOffFeatures(resolved);
			encoreLifecycle.apply(resolved);
		};
		store.onDidChange('encoreFeatures', settleEncoreFeatures);

		// Initialize WakaTime and Maestro CLI managers lazily (their disk/CLI
		// startup tasks run after `loadRestoredWindows()`).
		const { WakaTimeManager } =
			require('./wakatime-manager') as typeof import('./wakatime-manager');
		const { setWakaTimeManager } =
			require('./wakatime-instance') as typeof import('./wakatime-instance');
		const { MaestroCliManager } =
			require('./maestro-cli-manager') as typeof import('./maestro-cli-manager');
		wakatimeManager = new WakaTimeManager(store, app.getVersion());
		setWakaTimeManager(wakatimeManager);
		maestroCliManager = new MaestroCliManager();

		// Initialize core services
		logger.info('Initializing core services', 'Startup');
		const { ProcessManager: ProcessManagerCtor } =
			require('./process-manager') as typeof import('./process-manager');
		const { AgentDetector: AgentDetectorCtor } = require('./agents') as typeof import('./agents');
		// Gate the OpenCode SDK-serve path behind the default-off
		// `encoreFeatures.opencodeServer` plugin, the coworking env vars behind
		// `encoreFeatures.coworking`, and the sketch env vars behind
		// `encoreFeatures.sketchBook`. Read live on every spawn so a toggle (UI or
		// `maestro-cli encore`) takes effect without an app restart.
		processManager = new ProcessManagerCtor(() => isEncoreFeatureEnabled(store, 'opencodeServer'), {
			appVersion: app.getVersion(),
			isCoworkingEnabled: () => isEncoreFeatureEnabled(store, 'coworking'),
			isSketchBookEnabled: () => isEncoreFeatureEnabled(store, 'sketchBook'),
		});
		processManager.setRestartCommittedCheck(() => quitHandler?.isRestartCommitted() ?? false);
		// Durable SSH turns the last run left running at quit: their tabs are busy
		// from the first look, and they reattach only when a renderer asks for
		// them, so their output and their end reach a tab. Until then the remote
		// keeps the turn and this machine keeps its record.
		processManager.restoreRecordedDurableTurns();
		// Note: webServer is created on-demand when user enables web interface (see setupWebServerCallbacks)
		agentDetector = new AgentDetectorCtor();

		// Reactive limit replay controller: armed when a Claude tab spawns in
		// interactive mode, fires the API-mode replay flow on exit code 2.
		// Decoupled from the process handler so its dependencies (sampleUsage,
		// snapshot store write, mode-resolved emit, processManager.spawn) live
		// in one place instead of being threaded through registerProcessHandlers.
		const { createInteractiveReplayController } =
			require('./agents/claude-interactive-replay') as typeof import('./agents/claude-interactive-replay');
		interactiveReplayController = createInteractiveReplayController<ProcessSpawnConfig>({
			emitter: processManager,
			sampleUsage: async (configDirKey) => {
				// Re-run sampleUsage for the relevant config dir so the renderer's
				// dashboard reflects the post-fallback quota state.
				const [
					{ getMaestroPBinPath },
					{ sampleUsage: sampleClaudeUsage },
					{ getStoredExplicitConfigDir, setSnapshot: setClaudeUsageSnapshot },
					{ rememberQuotaAccounts },
				] = await Promise.all([
					import('./agents/claude-usage-startup'),
					import('./agents/claude-usage-sampler'),
					import('./stores/claudeUsageStore'),
					import('./stores/quotaAccountsStore'),
				]);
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
			updateSessionInteractive: (sessionId, update) =>
				writeClaudeInteractiveState(sessionsStore, sessionId, update),
			emitModeResolved: (sessionId, resolution) => {
				safeSend('process:claude-mode-resolved', sessionId, resolution);
			},
			spawnReplay: (_sessionId, replayConfig) =>
				processManager ? spawnTurn(processManager, replayConfig) : { success: false },
			logger: {
				debug: (message, ...args) =>
					logger.debug(message, 'ClaudeInteractiveReplay', ...(args as [])),
				info: (message, ...args) =>
					logger.info(message, 'ClaudeInteractiveReplay', ...(args as [])),
				warn: (message, ...args) =>
					logger.warn(message, 'ClaudeInteractiveReplay', ...(args as [])),
			},
		});

		// Bring up the CLI server and publish the discovery file after renderer
		// load so Fastify/WebServer startup never blocks opening the main window.
		const cliServerDeps = {
			getWebServer: () => webServer,
			setWebServer: (server: WebServer | null) => {
				webServer = server;
			},
			createWebServer,
			settingsStore: store,
			// userData, never the synced Storage Location: Remote Control's
			// restart memory must stay on the machine that turned it on.
			machineLocalStore: bootstrapStore,
		};

		// dispatch --notify-on-complete. Wired here because it needs the same
		// web-server handle the CLI round-trips through: the callback is
		// delivered as a real turn in the caller's tab via the renderer's
		// execution queue (or in a new tab when it has none), not as a fresh
		// headless process.
		const { initDispatchCallbacks, selectDispatchTargetOutput } =
			require('./dispatch-callbacks') as typeof import('./dispatch-callbacks');
		const { AUTORUN_DELEGATION_CHANNEL } =
			require('../shared/autoRunDelegation') as typeof import('../shared/autoRunDelegation');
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
				const { getHistoryManager } =
					require('./history-manager') as typeof import('./history-manager');
				const entries = await getHistoryManager().getEntries(agentId);
				return selectDispatchTargetOutput(entries, since, scope);
			},
			isItemQueued: (agentId, queueItemId) =>
				sessionsStore
					.get('sessions', [])
					.find((s) => s.id === agentId)
					?.executionQueue?.some((item: { id?: string }) => item.id === queueItemId) === true,
			logger: {
				info: (msg, context) => logger.info(msg, context ?? 'DispatchCallback'),
				warn: (msg, context) => logger.warn(msg, context ?? 'DispatchCallback'),
			},
		});

		// maestro-cli auto-run --queue: document runs stacked behind an agent's
		// current Auto Run, replayed through the same renderer entry point a
		// direct `auto-run --launch` uses once the run in front of them ends.
		const autoRunQueueWindow = () => mainWindow;
		initAutoRunLaunchQueue({
			tracker: getAutoRunStateTracker(),
			launch: createConfigureAutoRunBridge(autoRunQueueWindow),
			notify: ({ agentId, title, message, color }) => {
				const win = autoRunQueueWindow();
				if (!win || !isWebContentsAvailable(win)) return;
				win.webContents.send('remote:notifyToast', {
					title,
					message,
					color,
					sessionId: agentId,
					dismissible: true,
				});
			},
			storePath: path.join(app.getPath('userData'), 'autorun-launch-queue.json'),
			logger: {
				info: (msg) => logger.info(msg, 'AutoRunQueue'),
				warn: (msg) => logger.warn(msg, 'AutoRunQueue'),
			},
		});

		// Initialize core prompts (and run the one-time legacy standing-instructions
		// migration) under ONE readiness promise so disk reads overlap with IPC setup
		// and `loadRestoredWindows()` while prompt and group-chat handlers await
		// combined readiness via `waitForPromptsReady()`.
		const { initializePrompts } = require('./prompt-manager') as typeof import('./prompt-manager');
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
		const { customPathsFromAgentConfigs } =
			require('./agents/agent-config-lookup') as typeof import('./agents/agent-config-lookup');
		const customPaths = customPathsFromAgentConfigs(agentConfigsStore.get('configs', {}));
		if (Object.keys(customPaths).length > 0) {
			agentDetector.setCustomPaths(customPaths);
			logger.info(`Loaded custom agent paths: ${JSON.stringify(customPaths)}`, 'Startup');
		}

		// Background quota refresh, canary, and harness rules: lazy-load and
		// defer spawning external provider CLIs (maestro-p / claude / codex)
		// until after the window is up and interactive so startup does not pay
		// their require() cost or burn hundreds of MB of RAM and CPU.
		const harnessRulesDir = path.join(app.getPath('userData'), HARNESS_RULES_DIR_NAME);
		setHarnessRulesDir(harnessRulesDir);

		const ensureUsageRefreshScheduler = (): UsageRefreshScheduler => {
			if (!usageRefreshScheduler) {
				const { UsageRefreshScheduler: Scheduler } =
					require('./agents/usage-refresh-scheduler') as typeof import('./agents/usage-refresh-scheduler');
				usageRefreshScheduler = new Scheduler({
					sessionsStore,
					agentConfigsStore,
					settingsStore: store,
					agentDetector: agentDetector!,
				});
			}
			return usageRefreshScheduler;
		};

		// The publisher's machine names its publisher cycle here: a failure no pack
		// cures fires it at once instead of on its schedule.
		const fireHarnessRulesFailureCue = (): void => {
			const name = store.get(HARNESS_RULES_FAILURE_CUE_SETTING, '');
			if (typeof name !== 'string' || name.trim() === '') return;
			if (!isEncoreFeatureEnabled(store, 'maestroCue') || !cueEngine) {
				logger.warn(
					`A Claude TUI failure no pack cures could not fire "${name}": Maestro Cue is not running.`,
					'[HarnessRules]'
				);
				return;
			}
			const fired = cueEngine.triggerSubscription(name.trim());
			logger[fired ? 'info' : 'warn'](
				fired
					? `A Claude TUI failure no pack cures fired the Cue subscription "${name}".`
					: `A Claude TUI failure no pack cures could not fire "${name}": no enabled Cue subscription has that name.`,
				'[HarnessRules]'
			);
		};

		const ensureHarnessRulesService = (): HarnessRulesService => {
			if (!harnessRulesService) {
				const { HarnessRulesService: RulesService, setHarnessRulesService } =
					require('./harness-rules/harness-rules-service') as typeof import('./harness-rules/harness-rules-service');
				harnessRulesService = new RulesService({
					dir: harnessRulesDir,
					isSettingEnabled: () =>
						store.get(HARNESS_RULE_UPDATES_SETTING, HARNESS_RULE_UPDATES_DEFAULT) !== false,
					getAgents: () => getLiveSessions() as HarnessRulesAgentFields[],
					maestroVersion: app.getVersion(),
					readClaudeVersion: async () => {
						const { readClaudeVersion } =
							require('./agents/claude-tui-canary') as typeof import('./agents/claude-tui-canary');
						const claude = await agentDetector?.getAgent('claude-code');
						return claude?.available ? readClaudeVersion(claude.path || claude.command) : null;
					},
					onUncuredFailure: fireHarnessRulesFailureCue,
				});
				setHarnessRulesService(harnessRulesService);
			}
			return harnessRulesService;
		};
		const { setHarnessRulesServiceFactory } =
			require('./ipc/handlers/harnessRules') as typeof import('./ipc/handlers/harnessRules');
		setHarnessRulesServiceFactory(ensureHarnessRulesService);

		const ensureClaudeTuiCanary = (): ClaudeTuiCanary => {
			if (!claudeTuiCanary) {
				const { ClaudeTuiCanary: Canary, setClaudeTuiCanary } =
					require('./agents/claude-tui-canary') as typeof import('./agents/claude-tui-canary');
				claudeTuiCanary = new Canary({
					agentDetector: agentDetector!,
					maestroVersion: app.getVersion(),
					notifyToast: (toast) => safeSend('remote:notifyToast', toast),
					onFailure: () => void ensureHarnessRulesService().recoverFromCanaryFailure(),
				});
				setClaudeTuiCanary(claudeTuiCanary);
			}
			return claudeTuiCanary;
		};

		store.onDidChange(HARNESS_RULE_UPDATES_SETTING, () =>
			ensureHarnessRulesService().applySetting()
		);
		watchStoreValue({
			store: sessionsStore,
			key: 'sessions',
			read: () => anyClaudeAgentUsesTui(getLiveSessions() as HarnessRulesAgentFields[]),
			onChange: () => harnessRulesService?.noteAgentsChanged(),
		});

		const startDeferredProviderProbes = () => {
			deferredProbeTimer = null;
			if (quitHandler?.isQuitConfirmed()) return;
			if (isEncoreFeatureEnabled(store, 'usageStats')) {
				ensureUsageRefreshScheduler().start();
			}
			ensureClaudeTuiCanary().start();
			if (!codexKeepAlive) {
				const { CodexKeepAlive: KeepAlive } =
					require('./agents/codex-keep-alive') as typeof import('./agents/codex-keep-alive');
				codexKeepAlive = new KeepAlive({
					agentDetector: agentDetector!,
					notifyToast: (toast) => safeSend('remote:notifyToast', toast),
				});
			}
			codexKeepAlive.start();
			ensureHarnessRulesService().start();

			const { runStartupUsageSampling } =
				require('./agents/claude-usage-startup') as typeof import('./agents/claude-usage-startup');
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
					if (isEncoreFeatureEnabled(store, 'usageStats'))
						return ensureUsageRefreshScheduler().warmUp();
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

		// Lazy Cue runtime initialization: none of the Cue engine, executor,
		// SusFactor, presence monitor, escalation gate, or SQLite modules load at
		// startup while Cue is disabled or before the window finishes rendering.
		// All process-global Cue hooks wire once on first `getOrCreateCueEngine()`.
		let cueRuntimeWired = false;
		const cueHealthToastAt = new Map<string, number>();
		const cueGateToastAt = new Map<string, number>();
		const cueScreenToastAt = new Map<string, number>();
		const cueBlockToastAt = new Map<string, number>();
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

		ensureCueEngineFactory = () => {
			const { DURATION_MS } = require('../shared/duration') as typeof import('../shared/duration');
			const CUE_HEALTH_NOTICE_INTERVAL_MS = 5 * DURATION_MS.minute;
			const CUE_GATE_NOTICE_INTERVAL_MS = 30 * DURATION_MS.minute;
			const CUE_BLOCK_NOTICE_INTERVAL_MS = 5 * DURATION_MS.minute;
			// The Local Models hooks Cue is handed (tier defaults, Auto turns, the
			// gate, the injection screen). Loaded with the engine, never at startup.
			const { parseHarnessTierDefaults } =
				require('../shared/modelTiers') as typeof import('../shared/modelTiers');
			const { resolveAgentAutoTurn } =
				require('./local-models/auto-turn') as typeof import('./local-models/auto-turn');
			const { evaluateCueGate } =
				require('./local-models/cue-gate') as typeof import('./local-models/cue-gate');
			const { scoreCueInjectionText } =
				require('./local-models/cue-injection-screen') as typeof import('./local-models/cue-injection-screen');
			const { askCueSecondOpinion } =
				require('./local-models/cue-second-opinion') as typeof import('./local-models/cue-second-opinion');
			const { lookupGhLogin } =
				require('./cue/cue-gh-account') as typeof import('./cue/cue-gh-account');
			const { hostVisibleProjectRoot } =
				require('../shared/hostVisibleProjectRoot') as typeof import('../shared/hostVisibleProjectRoot');
			const { DEFAULT_CUE_SAVE_BATTERY } =
				require('../shared/cue/battery-hold') as typeof import('../shared/cue/battery-hold');
			const { DEFAULT_CUE_HISTORY_RETENTION_DAYS } =
				require('../shared/cue/retention') as typeof import('../shared/cue/retention');
			const { createSshRemoteStoreAdapter } =
				require('./utils/ssh-remote-resolver') as typeof import('./utils/ssh-remote-resolver');
			const { discoverAgentModels } =
				require('./agents/model-discovery') as typeof import('./agents/model-discovery');
			const { CueEngine: CueEngineCtor } =
				require('./cue/cue-engine') as typeof import('./cue/cue-engine');
			const { createCueEngineLease, cueEngineLeasePath } =
				require('./cue/cue-engine-lease') as typeof import('./cue/cue-engine-lease');
			const { executeCuePrompt, stopCueRun } =
				require('./cue/cue-executor') as typeof import('./cue/cue-executor');
			const { recordRefusal, settleRefusal } =
				require('./stats/record-refusal') as typeof import('./stats/record-refusal');
			const { modelDeclinedEvent } =
				require('../shared/maestro-lib/stats/refusal-event-insert') as typeof import('../shared/maestro-lib/stats/refusal-event-insert');
			const { beginCueRunCapture } =
				require('./cot-export/runtime') as typeof import('./cot-export/runtime');
			const { executeCueShell } =
				require('./cue/cue-shell-executor') as typeof import('./cue/cue-shell-executor');
			const { executeCueCli } =
				require('./cue/cue-cli-executor') as typeof import('./cue/cue-cli-executor');
			const { executeCueNotify } =
				require('./cue/cue-notify-executor') as typeof import('./cue/cue-notify-executor');
			const { executeCueAutoRun } =
				require('./cue/cue-autorun-executor') as typeof import('./cue/cue-autorun-executor');
			const { launchCueAutoRun } =
				require('./cue-autorun-launcher') as typeof import('./cue-autorun-launcher');
			const { reportCueAuthFailure } =
				require('./cue/cue-auth-detector') as typeof import('./cue/cue-auth-detector');
			const { executeCueRunAction } =
				require('./cue/cue-run-router') as typeof import('./cue/cue-run-router');
			const { emitCueNotifyToast } =
				require('./cue/cue-notify-bridge') as typeof import('./cue/cue-notify-bridge');
			const { failureStreakToast } =
				require('./cue/cue-failure-streak') as typeof import('./cue/cue-failure-streak');
			const { CueEscalationGate } =
				require('./cue/policy/cue-escalation-gate') as typeof import('./cue/policy/cue-escalation-gate');
			const {
				createSettingsStorePresetAdapter,
				ensureDesktopCuePolicyService,
				setActiveCueEscalationGate,
				setCueQuarantineChangeListener,
			} =
				require('./cue/policy/cue-policy-runtime') as typeof import('./cue/policy/cue-policy-runtime');

			if (!cueRuntimeWired) {
				cueRuntimeWired = true;
				const {
					enableSusFactorKeyringFallback,
					FAIL_OPEN_STREAK_NOTICE,
					ODIN_TOKEN_KEYRING_SERVICE,
					setSusFactorNotifier,
					setSusFactorStatusNotifier,
				} = require('./cue/cue-susfactor') as typeof import('./cue/cue-susfactor');
				const { createPowerMonitorPresenceProvider, installCuePresenceProvider } =
					require('./cue/cue-presence-monitor') as typeof import('./cue/cue-presence-monitor');
				const { configureCueTelemetry } =
					require('./cue/cue-telemetry') as typeof import('./cue/cue-telemetry');

				// SusFactor blocks are raised deep in the GitHub poll path, which has no
				// BrowserWindow in scope. Register the emitter here so the block notice
				// reuses the existing Cue toast channel.
				enableSusFactorKeyringFallback();
				setSusFactorNotifier((notice) => {
					emitCueNotifyToast(mainWindow, {
						agentId: notice.sessionId,
						title: 'Cue blocked a suspicious item',
						message: `${notice.itemRef} scored ${notice.score.toFixed(2)} on the 0DIN SusFactor check and was NOT sent to the agent. Subscription "${notice.subscriptionName}". Review it before overriding.`,
						sticky: true,
						color: 'red',
						clickAction: notice.url
							? { kind: 'open-url', url: notice.url }
							: { kind: 'jump-session', sessionId: notice.sessionId },
					});
				});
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

				// Battery or mains, for the hold on background model work and the Maestro Pool.
				installPowerSource(powerMonitor);

				// Presence signals (lock/unlock, suspend/resume, idle time) for the
				// presence.return / presence.leave triggers. Stays inert until a
				// presence subscription exists.
				installCuePresenceProvider(createPowerMonitorPresenceProvider(powerMonitor));

				// What an agent is doing or has waiting, for the agent.idle trigger. The
				// monitor samples it only while an agent.idle subscription exists.
				const { installCueIdleMonitor } =
					require('./cue/cue-idle-monitor') as typeof import('./cue/cue-idle-monitor');
				const { collectAgentWork } =
					require('./cue/cue-agent-work') as typeof import('./cue/cue-agent-work');
				installCueIdleMonitor((agentId) =>
					collectAgentWork(agentId, {
						processes: processManager?.getAll() ?? [],
						queuedMessages:
							sessionsStore.get('sessions', []).find((s) => s.id === agentId)?.executionQueue ?? [],
						isAutoRunning: getAutoRunStateTracker().isRunning(agentId),
						cueWork: cueEngine?.getSessionWork(agentId) ?? [],
					})
				);

				configureCueTelemetry({
					getInstallationId: () => store.get('installationId') as string | null,
					getAppVersion: () => app.getVersion(),
					getPlatform: () => process.platform,
					isEncoreEnabled: () => {
						const ef = resolveEncoreFeatures(readOnlyStore.get('encoreFeatures'));
						return ef.maestroCue && ef.usageStats;
					},
				});
			}

			const cueRunLog = (level: string, message: string) => {
				if (level === 'error') logger.error(message, 'Cue');
				else if (level === 'warn') logger.warn(message, 'Cue');
				else if (level === 'debug') logger.debug(message, 'Cue');
				else logger.cue(message, 'Cue');
			};
			const cueRunDeps: import('./cue/cue-run-router').CueRunActionDeps = {
				executeCuePrompt,
				executeCueShell,
				executeCueCli,
				stopCueRun,
				findSession: (sessionId) =>
					(sessionsStore.get('sessions', []) as Array<Record<string, any>>).find(
						(s) => s.id === sessionId
					) as import('./cue/cue-run-router').CueRunSessionRecord | undefined,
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
				onTurnRefusal: ({ runId, agentId, toolType, startedAt }, turn) =>
					recordRefusal(
						modelDeclinedEvent(turn, {
							sessionId: agentId,
							agentType: toolType,
							surface: 'cue',
							runId,
							turnStartedAt: startedAt,
						}),
						store
					),
				sideStep: {
					read: (key) => store.get(key as never),
					recordOutcome: (id, outcome) => settleRefusal(id, outcome, store),
				},
				reportAuthFailure: async (result, toolType, sshRemoteId) => {
					reportCueAuthFailure(mainWindow, result, toolType as ToolType, sshRemoteId);
				},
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
			setCueQuarantineChangeListener(() =>
				safeSend('cue:activityUpdate', {
					type: 'quarantineChanged',
				} satisfies import('../shared/cue-log-types').CueLogPayload)
			);

			return new CueEngineCtor({
				escalationGate: desktopCueEscalationGate,
				hasStoredSession: (id) => {
					const stored = getSessionsStore().get('sessions', []);
					return !Array.isArray(stored) || stored.some((session) => session.id === id);
				},
				getSessions: () => {
					// Live agents only: a dormant Pianola (flag off) is never watched.
					const stored = getLiveSessions();
					const remotes = (readOnlyStore.get('sshRemotes', []) ?? []) as SshRemoteConfig[];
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
						// could not run, and the agent turn started anyway (text from
						// the user's own workspace fails open; an outside event is
						// held instead). Without this notice, text the user wanted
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
					if (payload?.type === 'injectionBlocked' && !payload.repeat) {
						// A run that did not start is a security decision the user
						// has to make, so the notice is sticky and opens the list it
						// waits in. Every one is there; the notice is coalesced per
						// subscription so a burst of hostile comments cannot bury
						// the screen under one notice each.
						const key = `${payload.sessionId}\u0000${payload.subscriptionName}`;
						if (cueNoticeDue(cueBlockToastAt, key, CUE_BLOCK_NOTICE_INTERVAL_MS)) {
							const delivered = emitCueNotifyToast(mainWindow, {
								agentId: payload.sessionId,
								sourceAgent: payload.sessionName,
								title: payload.held ? 'Cue is holding an event' : 'Cue blocked a run',
								message: `"${payload.subscriptionName}" was NOT started. ${payload.reason} Allow it once or dismiss it on the Cue Dashboard.`,
								sticky: true,
								color: payload.held ? 'orange' : 'red',
								clickAction: { kind: 'open-surface', surface: 'cue', tab: 'dashboard' },
							});
							if (delivered) cueBlockToastAt.set(key, Date.now());
						}
					}
					if (payload?.type === 'batteryHoldStarted' || payload?.type === 'batteryHoldEnded') {
						emitCueNotifyToast(mainWindow, {
							agentId: payload.sessionId,
							title:
								payload.type === 'batteryHoldStarted'
									? 'Cue is saving battery'
									: 'Cue stopped saving battery',
							message: payload.message,
							clickAction: { kind: 'open-surface', surface: 'cue', tab: 'battery' },
						});
					}
					const streakToast = failureStreakToast(payload);
					if (streakToast) emitCueNotifyToast(mainWindow, streakToast);
					if (data) {
						safeSend('cue:activityUpdate', data);
					}
				},
				onPreventSleep: (reason) => powerManager.addBlockReason(reason),
				onAllowSleep: (reason) => powerManager.removeBlockReason(reason),
				onTriggerFired: (cueType) =>
					pluginEventBus?.emit({
						topic: 'cue.fired',
						at: new Date().toISOString(),
						payload: { cueType },
					}),
				emitPluginEvent: (event) => pluginEventBus?.emit(event),
				getUsageStatsEnabled: () => isEncoreFeatureEnabled(readOnlyStore, 'usageStats'),
				// A subscription's `gate` is answered by the `cue-gate` Local Models
				// task. Passed in rather than imported by the engine, so the
				// standalone runner never loads the model stack.
				evaluateGate: evaluateCueGate,
				// Untrusted text a subscription substitutes is scored by the
				// `injection-screen` Local Models task, injected the same way.
				scoreInjection: scoreCueInjectionText,
				// What the user wrote on GitHub is not outside text, so it is not scored.
				lookupGitHubLogin: lookupGhLogin,
				// A local hit is reviewed by System One before it stops a run, when the
				// user turned that on (`cueInjectionSecondOpinion`).
				secondOpinion: askCueSecondOpinion,
				// An SSH agent, or one hosted by another Maestro, works on that computer.
				isAgentElsewhere: (id) => {
					const agent = getLiveSessions().find((session) => session.id === id);
					return Boolean(agent && (isSshRemoteSession(agent) || hostedTurnRunner(id)));
				},
				isSaveBatteryOn: () => store.get('cueSaveBattery', DEFAULT_CUE_SAVE_BATTERY) === true,
				getCueHistoryRetentionDays: () =>
					store.get('cueHistoryRetentionDays', DEFAULT_CUE_HISTORY_RETENTION_DAYS),
				// Runs find their provider through the stats DB. Without it every token
				// figure would be rolled up as zero for good, so refuse instead: the
				// prune then waits for the next engine start.
				resolveRunAttribution: async (runs) => {
					const { getStatsDB } = await import('./stats');
					if (!getStatsDB().isReady()) throw new Error('Stats database is not ready');
					const { resolveCueRunAttribution } = await import('./cue/stats/cue-run-attribution');
					return resolveCueRunAttribution(runs);
				},
				engineLease: createCueEngineLease({
					lockPath: cueEngineLeasePath(app.getPath('userData')),
					version: app.getVersion(),
					ownsDataDirectory: () => app.hasSingleInstanceLock(),
				}),
			});
		};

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
			registerLatePianolaIpc?.();
		};
		// Resume a configured durable queue at boot without waiting for the Memory UI.
		if (isEncoreFeatureEnabled(store, 'pianola')) {
			ensurePianolaLifecycle();
			void pianolaMemoryHost
				?.request({ action: 'status' })
				.catch((error) => logger.error(`Pianola memory failed to resume: ${error}`, 'Startup'));
		}

		// Computer History: lazily construct the one service when enabled or on
		// first IPC status/read/clear request so cold boot skips loading while off.
		const ensureComputerHistoryService = () => {
			const existing = getLoadedComputerHistoryService();
			if (existing) return existing;
			const { createComputerHistoryForApp } =
				require('./computer-history/bootstrap') as typeof import('./computer-history/bootstrap');
			loadComputerHistory();
			return createComputerHistoryForApp({
				settingsStore: store as unknown as { get: (key: string) => unknown },
				safeSend,
				getWindowForSession,
			});
		};
		const { setComputerHistoryServiceFactory } =
			require('./ipc/handlers/computerHistory') as typeof import('./ipc/handlers/computerHistory');
		setComputerHistoryServiceFactory(ensureComputerHistoryService);

		// MaestroRun: macOS only; skip loading completely on non-darwin platforms.
		// On macOS, status/refresh lazily construct the service even when disabled
		// without starting the access-grant watcher.
		const ensureMaestroRunService = () => {
			if (process.platform !== 'darwin') return null;
			const existing = getLoadedMaestroRunService();
			if (existing) return existing;
			const { createMaestroRunForApp } =
				require('./maestro-run/bootstrap') as typeof import('./maestro-run/bootstrap');
			loadMaestroRun();
			return createMaestroRunForApp({
				settingsStore: store as unknown as { get: (key: string) => unknown },
				safeSend,
			});
		};
		const { setMaestroRunServiceFactory } =
			require('./ipc/handlers/maestroRun') as typeof import('./ipc/handlers/maestroRun');
		setMaestroRunServiceFactory(ensureMaestroRunService);

		// Maestro Crew (`com.maestro.crew`): lazy-loaded on first enable via
		// `configureCrewBootstrap` + `createLazyCrewSupervisorHooks`. While
		// `encoreFeatures.crew` is `false`, ZERO Crew modules and ZERO Crew
		// `better-sqlite3` handles are loaded during startup or runtime.
		configureCrewBootstrap((crewMod) => {
			const isRemoteOrSshSession = (rawSessionId: string): boolean => {
				const proc = processManager?.get(rawSessionId);
				if (proc && (proc.sshRemoteId || proc.sshRemoteHost || proc.durableSshTurn)) {
					return true;
				}
				const sessions = (sessionsStore.get('sessions', []) ?? []) as Array<{
					id?: string;
					liftedTo?: unknown;
					sessionSshRemoteConfig?: { enabled?: boolean };
					sshRemoteConfig?: { enabled?: boolean };
				}>;
				const baseId = rawSessionId.includes('-ai-') ? rawSessionId.split('-ai-')[0] : rawSessionId;
				const match = sessions.find((s) => s.id === rawSessionId || s.id === baseId);
				if (
					match &&
					(match.liftedTo ||
						match.sessionSshRemoteConfig?.enabled ||
						match.sshRemoteConfig?.enabled)
				) {
					return true;
				}
				return false;
			};
			const resolveLocalSessionCwd = (sessionId: string): string | null => {
				if (isRemoteOrSshSession(sessionId)) return null;
				const proc = processManager?.get(sessionId);
				if (proc && typeof proc.cwd === 'string' && proc.cwd.length > 0) {
					return proc.cwd;
				}
				const sessions = (sessionsStore.get('sessions', []) ?? []) as Array<{
					id?: string;
					cwd?: string;
					liftedTo?: unknown;
					sessionSshRemoteConfig?: { enabled?: boolean };
					sshRemoteConfig?: { enabled?: boolean };
				}>;
				const baseId = sessionId.includes('-ai-') ? sessionId.split('-ai-')[0] : sessionId;
				const match = sessions.find((s) => s.id === sessionId || s.id === baseId);
				if (
					!match ||
					match.liftedTo ||
					match.sessionSshRemoteConfig?.enabled ||
					match.sshRemoteConfig?.enabled
				) {
					return null;
				}
				return typeof match.cwd === 'string' && match.cwd.length > 0 ? match.cwd : null;
			};
			const splitProcessSessionId = (
				rawSessionId: string
			): { sessionId: string; tabId: string | null } => {
				if (!rawSessionId.includes('-ai-')) {
					return { sessionId: rawSessionId, tabId: null };
				}
				const idx = rawSessionId.indexOf('-ai-');
				const baseSessionId = rawSessionId.slice(0, idx);
				const rest = rawSessionId.slice(idx + 4);
				const fpIdx = rest.indexOf('-fp-');
				const tabId = fpIdx >= 0 ? rest.slice(0, fpIdx) : rest;
				return { sessionId: baseSessionId || rawSessionId, tabId: tabId || null };
			};
			const crewTapCallbacks: MaestroTapCallbacks = {
				subscribeProcessChunk: (listener) => {
					const pm = processManager;
					if (!pm) return () => {};
					const onData = (rawSessionId: string, chunk: unknown) => {
						if (typeof chunk !== 'string' || chunk.length === 0) return;
						if (isRemoteOrSshSession(rawSessionId)) return;
						const parsed = splitProcessSessionId(rawSessionId);
						listener({
							sessionId: parsed.sessionId,
							tabId: parsed.tabId,
							projectPath: resolveLocalSessionCwd(rawSessionId),
							chunk,
							timestampMs: Date.now(),
						});
					};
					pm.on('data', onData);
					return () => {
						pm.off('data', onData);
					};
				},
				subscribeToolExecution: (listener) => {
					const pm = processManager;
					if (!pm) return () => {};
					const onTool = (rawSessionId: string, toolEvent: unknown) => {
						if (!toolEvent || typeof toolEvent !== 'object') return;
						if (isRemoteOrSshSession(rawSessionId)) return;
						const ev = toolEvent as { toolName?: unknown; name?: unknown; input?: unknown };
						const toolName =
							typeof ev.toolName === 'string'
								? ev.toolName
								: typeof ev.name === 'string'
									? ev.name
									: '';
						if (!toolName) return;
						const inputText =
							typeof ev.input === 'string'
								? ev.input
								: ev.input !== undefined
									? JSON.stringify(ev.input).slice(0, 1024)
									: undefined;
						const parsed = splitProcessSessionId(rawSessionId);
						listener({
							sessionId: parsed.sessionId,
							tabId: parsed.tabId,
							projectPath: resolveLocalSessionCwd(rawSessionId),
							toolName,
							inputText,
							timestampMs: Date.now(),
						});
					};
					pm.on('tool-execution', onTool);
					return () => {
						pm.off('tool-execution', onTool);
					};
				},
				subscribeUsage: (listener) => {
					const pm = processManager;
					if (!pm) return () => {};
					const onUsage = (rawSessionId: string, usage: unknown) => {
						if (!usage || typeof usage !== 'object') return;
						if (isRemoteOrSshSession(rawSessionId)) return;
						const u = usage as Record<string, unknown>;
						const parsed = splitProcessSessionId(rawSessionId);
						const proc = pm.get(rawSessionId);
						const costIsCumulative =
							proc?.usageIsCumulative === true
								? true
								: proc?.usageIsCumulative === false
									? false
									: undefined;
						listener({
							sessionId: parsed.sessionId,
							tabId: parsed.tabId,
							projectPath: resolveLocalSessionCwd(rawSessionId),
							inputTokens: typeof u.inputTokens === 'number' ? u.inputTokens : null,
							outputTokens: typeof u.outputTokens === 'number' ? u.outputTokens : null,
							cacheReadTokens:
								typeof u.cacheReadInputTokens === 'number'
									? u.cacheReadInputTokens
									: typeof u.cacheReadTokens === 'number'
										? u.cacheReadTokens
										: null,
							cacheCreationTokens:
								typeof u.cacheCreationInputTokens === 'number'
									? u.cacheCreationInputTokens
									: typeof u.cacheCreationTokens === 'number'
										? u.cacheCreationTokens
										: null,
							costUsd:
								typeof u.totalCostUsd === 'number'
									? u.totalCostUsd
									: typeof u.costUsd === 'number'
										? u.costUsd
										: null,
							costIsCumulative,
							timestampMs: Date.now(),
						});
					};
					pm.on('usage', onUsage);
					return () => {
						pm.off('usage', onUsage);
					};
				},
				subscribeHistoryAdded: (listener) =>
					getHistoryManager().onEntryAdded((sessionId, entry) => {
						if (isRemoteOrSshSession(sessionId)) return;
						listener({
							entryId: entry.id,
							sessionId,
							tabId: entry.tabId ?? null,
							projectPath: entry.projectPath ?? resolveLocalSessionCwd(sessionId),
							summary: entry.summary,
							fullResponse: entry.fullResponse,
							inputTokens: entry.usageStats?.inputTokens ?? null,
							outputTokens: entry.usageStats?.outputTokens ?? null,
							cacheReadTokens: entry.usageStats?.cacheReadInputTokens ?? null,
							cacheCreationTokens: entry.usageStats?.cacheCreationInputTokens ?? null,
							costUsd: entry.usageStats?.totalCostUsd ?? null,
							durationMs: entry.elapsedTimeMs,
							timestampMs: entry.timestamp,
						});
					}),
				subscribeSessionExit: (listener) => {
					const pm = processManager;
					if (!pm) return () => {};
					const onExit = (rawSessionId: string, code: unknown) => {
						if (isRemoteOrSshSession(rawSessionId)) return;
						const parsed = splitProcessSessionId(rawSessionId);
						listener({
							sessionId: parsed.sessionId,
							tabId: parsed.tabId,
							exitCode: typeof code === 'number' ? code : null,
							timestampMs: Date.now(),
						});
					};
					pm.on('exit', onExit);
					return () => {
						pm.off('exit', onExit);
					};
				},
			};
			const crewAiAdapters = crewMod.createCrewSynthesizer({
				getSettings: () => {
					try {
						return crewMod.getCrewService()?.getSettings() ?? crewMod.DEFAULT_CREW_SETTINGS;
					} catch {
						return crewMod.DEFAULT_CREW_SETTINGS;
					}
				},
				getProcessManager: () => processManager,
				getAgentDetector: () => agentDetector,
			});
			return crewMod.initCrewService({
				settingsStore: store as unknown as {
					get: (key: string) => unknown;
					set: (key: string, value: unknown) => void;
				},
				cacheDbPath: path.join(app.getPath('userData'), 'crew-cache.sqlite'),
				statsDbPath: path.join(app.getPath('userData'), 'stats.db'),
				encodeRasterArtwork: (buffer, mime) => {
					try {
						// Electron nativeImage only decodes PNG/JPEG (returns empty for WebP).
						// crew-registry-reader already enforces containment, size cap, and RIFF/WEBP magic bytes.
						if (mime === 'image/webp') {
							return `data:image/webp;base64,${buffer.toString('base64')}`;
						}
						const img = nativeImage.createFromBuffer(buffer);
						if (img.isEmpty()) return null;
						const { width, height } = img.getSize();
						const resized =
							width > 160 || height > 160
								? img.resize(
										width >= height
											? { width: 160, quality: 'good' }
											: { height: 160, quality: 'good' }
									)
								: img;
						const dataUrl = resized.toDataURL();
						return dataUrl.startsWith('data:image/png;base64,') ? dataUrl : null;
					} catch {
						return null;
					}
				},
				synthesizer: crewAiAdapters.synthesizer,
				standupAiPolishDeps: crewAiAdapters.standupAiPolishDeps,
				getActiveWorkspaces: () => {
					const sessions = (sessionsStore.get('sessions', []) ?? []) as Array<{
						id?: string;
						cwd?: string;
						liftedTo?: unknown;
						sessionSshRemoteConfig?: { enabled?: boolean };
						sshRemoteConfig?: { enabled?: boolean };
					}>;
					const seen = new Set<string>();
					const targets: Array<{ workspaceId: string; workspaceRoot: string }> = [];
					for (const s of sessions) {
						if (s.liftedTo) continue;
						if (s.sessionSshRemoteConfig?.enabled || s.sshRemoteConfig?.enabled) continue;
						if (typeof s.id !== 'string' || typeof s.cwd !== 'string' || !s.cwd.trim()) continue;
						const resolved = path.resolve(s.cwd);
						if (seen.has(resolved)) continue;
						seen.add(resolved);
						targets.push({ workspaceId: s.id, workspaceRoot: resolved });
					}
					return targets;
				},
				getDetectedProviders: () => {
					const detected = new Set<string>(agentDetector?.getCachedAvailableAgentIds() ?? []);
					const sessions = (sessionsStore.get('sessions', []) ?? []) as Array<{
						toolType?: unknown;
					}>;
					for (const s of sessions) {
						if (typeof s.toolType === 'string' && s.toolType.trim().length > 0) {
							detected.add(s.toolType.trim());
						}
					}
					return Array.from(detected);
				},
				tapCallbacks: crewTapCallbacks,
				pushNotification: appendNotificationHistoryRecord,
				getRegisteredPersonaPacks: () => {
					const { isPluginsFeatureEnabled: isPluginsOn, getActivePluginManager: getPm } =
						require('./plugins/plugin-manager-singleton') as typeof import('./plugins/plugin-manager-singleton');
					if (!isPluginsOn()) return [];
					const pm = getPm();
					if (!pm) return [];
					const { collectContributions: collectPluginContributions } =
						require('../shared/plugins/contributions') as typeof import('../shared/plugins/contributions');
					const sources: Array<{
						pack: ReturnType<
							typeof import('../shared/plugins/contributions').collectContributions
						>['crewPersonaPacks'][number];
						pluginName: string;
						trustStatus: 'trusted' | 'unsigned' | 'untrusted' | 'invalid';
						pluginEnabled: boolean;
					}> = [];
					for (const record of pm.getRegistry().records) {
						if (record.loadStatus !== 'ok' || !record.manifest) continue;
						const trustStatus = record.signature?.status ?? 'unsigned';
						if (trustStatus === 'invalid') continue;
						const collected = collectPluginContributions(record.manifest);
						for (const pack of collected.crewPersonaPacks) {
							sources.push({
								pack,
								pluginName: record.manifest.name,
								trustStatus,
								pluginEnabled: record.enabled,
							});
						}
					}
					return sources;
				},
				getFederationPeerClients: () =>
					federationModule?.getPeerMirrorService()?.getConnectedPeerClients() ?? [],
			});
		});

		// Floor #7: Register read-only CrewMirrorProvider so federated remote peers can fetch
		// bounded (<= 256 KB), DLP-scrubbed, commercial-only Crew snapshots over SSH-forwarded WS.
		setMaestroLibCrewMirrorProvider((opts) => {
			if (!isEncoreFeatureEnabled(store, 'crew')) {
				return { supported: false, error: 'Crew is disabled on this host.' };
			}
			const svc = ensureCrewLoaded();
			if (!svc) {
				return { supported: false, error: 'CrewService is not initialized.' };
			}
			return {
				supported: true,
				snapshot: svc.buildLocalMirrorEgressSnapshot(opts),
			};
		});

		// First-party and community-plugin Encore feature lifecycle hooks.
		// Community plugins and the sealed authorization ledger are lazy-loaded:
		// - `encoreFeatures.plugins` off (default): zero plugin modules are loaded
		//   at startup; community IPC channels immediately throw `PluginsDisabled`.
		// - First-party toggle (`plugins:first-party-set-enabled`): lazily loads
		//   only the authorization ledger + first-party bridges on first click.
		// - `encoreFeatures.plugins` on (at boot after `restoreWindows()`, or
		//   toggled on at runtime): dynamically imports `./plugins/bootstrap-plugins`
		//   once via single-flight `ensurePluginsBootstrapped()`.
		const COMMUNITY_PLUGIN_IPC_CHANNELS = [
			'plugins:list',
			'plugins:set-enabled',
			'plugins:install',
			'plugins:update',
			'plugins:uninstall',
			'plugins:contributions',
			'plugins:get-grants',
			'plugins:revoke-grants',
			'plugins:invoke-command',
			'plugins:invoke-tool',
			'plugins:get-activity',
			'plugins:get-groupings',
		] as const;
		const ALL_LAZY_PLUGIN_IPC_CHANNELS = [
			...COMMUNITY_PLUGIN_IPC_CHANNELS,
			'plugins:first-party-set-enabled',
			'plugins:request-consent',
			'plugins:confirm-consent',
			'plugins:cancel-consent',
			'plugins:set-agent-allowlist',
		] as const;

		let pluginAuthStorePromise: Promise<AuthorizationStore> | null = null;
		const ensurePluginAuthStore = (): Promise<AuthorizationStore> => {
			if (pluginAuthStore) return Promise.resolve(pluginAuthStore);
			if (pluginAuthStorePromise) return pluginAuthStorePromise;
			pluginAuthStorePromise = import('./plugins/authorization-ledger')
				.then(({ createAuthorizationStore, createKeyringAnchor }) => {
					if (pluginAuthStore) return pluginAuthStore;
					// [E2eGaps] Demo instances must never share (or delete!) the developer's
					// real OS-keyring freshness slot, so DEMO_MODE derives a per-demo-dir
					// account name; the e2e harness derives the identical string to clean up.
					const anchorAccount = DEMO_MODE
						? `freshness:${crypto.createHash('sha256').update(DEMO_DATA_PATH, 'utf8').digest('hex').slice(0, 16)}`
						: 'freshness';
					pluginAuthStore = createAuthorizationStore({
						safeStorage,
						anchor: createKeyringAnchor('com.maestro.plugin-authorization', anchorAccount),
						ledgerPath: path.join(app.getPath('userData'), 'plugin-authorization.bin'),
					});
					return pluginAuthStore;
				})
				.catch((err) => {
					pluginAuthStorePromise = null;
					throw err;
				});
			return pluginAuthStorePromise;
		};

		const isPluginsShuttingDown = (): boolean =>
			pluginsShuttingDown || Boolean(quitHandler?.isQuitConfirmed());
		const isPluginsShuttingDownError = (error: unknown): boolean =>
			error instanceof Error && error.message === 'PluginsShuttingDown';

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
			// [L3MaestroCue] cue engine lifecycle: lazy-loaded so Cue modules never
			// load at startup while disabled.
			maestroCue: (() => {
				let hooks: ReturnType<
					typeof import('./cue/cue-first-party').createCueSupervisorHooks
				> | null = null;
				const ensure = () => {
					if (!hooks) {
						const mod = require('./cue/cue-first-party') as typeof import('./cue/cue-first-party');
						hooks = mod.createCueSupervisorHooks(
							() => getOrCreateCueEngine(),
							() => cueEngine
						);
					}
					return hooks;
				};
				return {
					reconcile: () => ensure().reconcile(),
					stopAll: () => (hooks ? hooks.stopAll() : cueEngine?.stop()),
				};
			})(),
			// L5 usage-stats: background provider-quota sampling loop.
			usageStats: {
				reconcile: () => ensureUsageRefreshScheduler().start(),
				stopAll: () => usageRefreshScheduler?.stop(),
			},
			// Computer History: accessibility helper plus segment writer.
			computerHistory: (() => {
				let hooks: ReturnType<
					typeof import('./computer-history').createComputerHistorySupervisorHooks
				> | null = null;
				const ensure = () => {
					if (!hooks) {
						ensureComputerHistoryService();
						hooks = loadComputerHistory().createComputerHistorySupervisorHooks(() =>
							getLoadedComputerHistoryService()
						);
					}
					return hooks;
				};
				return {
					reconcile: () => ensure().reconcile(),
					stopAll: () => hooks?.stopAll(),
				};
			})(),
			// Dataview: every open vault index with its watcher or poller and idle timer.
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
			// Maestro Crew: lazy-loaded supervised workspace/WAL watchers, live Maestro taps,
			// read-only SQLite handles, and setup install AbortController. While off, ZERO
			// Crew modules or better-sqlite3 bindings are loaded; enable runs only the
			// read-only readiness probe and disable tears everything down synchronously.
			crew: createLazyCrewSupervisorHooks({
				onError: (operation, err) => {
					void captureException(err, { operation: `crew:${operation}` });
					logger.error(`Crew supervisor ${operation} failed: ${err}`, 'Crew');
				},
			}),
			// MaestroRun: bounded poll watching for Full Disk Access grant (macOS only).
			maestroRun: {
				reconcile: () => {
					if (process.platform !== 'darwin') return;
					void ensureMaestroRunService()
						?.reconcile()
						.catch((err) => void captureException(err, { operation: 'maestroRun:reconcile' }));
				},
				stopAll: () => getLoadedMaestroRunService()?.stopWatching(),
			},
			// Coworking: bundled MCP-server script and bridge socket.
			coworking: {
				reconcile: () => {
					const { startCoworkingService } =
						require('./coworking/coworking-lifecycle') as typeof import('./coworking/coworking-lifecycle');
					void startCoworkingService(() => processManager);
				},
				stopAll: () => {
					const { stopCoworkingService } =
						require('./coworking/coworking-lifecycle') as typeof import('./coworking/coworking-lifecycle');
					void stopCoworkingService();
				},
			},
			// Sketch Book: the `maestro-sketch` bridge socket the agents' MCP
			// subprocesses dial for the sketch tools, and the server's entry in each
			// provider's MCP config. Off drops live connections and removes the entry.
			// Lazy-loaded so no sketch module loads at startup while disabled.
			sketchBook: {
				reconcile: () => {
					const bridge =
						require('./sketch/sketch-mcp-bridge') as typeof import('./sketch/sketch-mcp-bridge');
					const { getSketchToolService } =
						require('./sketch/sketch-tools') as typeof import('./sketch/sketch-tools');
					const { syncSketchMcpServerOn } =
						require('./sketch/sketch-mcp-install') as typeof import('./sketch/sketch-mcp-install');
					void bridge.startSketchMcpBridge({
						getProcessManager: () => processManager,
						tools: getSketchToolService(),
						// Every window shows the agent working on the sketch it calls on.
						onToolCall: (activity) => safeSend(bridge.SKETCH_AGENT_ACTIVITY_CHANNEL, activity),
					});
					void syncSketchMcpServerOn();
				},
				stopAll: () => {
					void getLoadedMainModule<typeof import('./sketch/sketch-mcp-bridge')>(
						'./sketch/sketch-mcp-bridge'
					)?.stopSketchMcpBridge();
					const { syncSketchMcpServerOff } =
						require('./sketch/sketch-mcp-install') as typeof import('./sketch/sketch-mcp-install');
					void syncSketchMcpServerOff();
				},
			},
			// OpenCode serve: shared server spawns lazily on first OpenCode turn.
			opencodeServer: {
				reconcile: () => {},
				stopAll: () => {
					getLoadedMainModule<typeof import('./opencode-server/OpencodeServerManager')>(
						'./opencode-server/OpencodeServerManager'
					)?.opencodeServerManager.shutdown();
				},
			},
			// Community plugins: dynamically loads `./plugins/bootstrap-plugins` on
			// first enable; off, neither loads modules nor tears down uninitialized state.
			plugins: {
				reconcile: () => {
					const startupToken = {};
					pluginStartupToken = startupToken;
					if (isPluginsShuttingDown()) return;
					void ensurePluginsBootstrapped()
						.then((runtime) => {
							if (
								pluginStartupToken !== startupToken ||
								isPluginsShuttingDown() ||
								!isEncoreFeatureEnabled(readOnlyStore, 'plugins')
							) {
								return;
							}
							runtime.reconcile();
						})
						.catch((error) => {
							if (isPluginsShuttingDown() && isPluginsShuttingDownError(error)) return;
							void captureException(error, { operation: 'plugins:startup' });
						});
				},
				stopAll: () => {
					pluginStartupToken = {};
					pluginRuntime?.stopAll();
				},
			},
		};
		encoreLifecycle.attach(firstPartySupervisors, readOnlyStore.get('encoreFeatures'));

		let firstPartyBridgesReady = false;
		let firstPartyBridgesPromise: Promise<void> | null = null;
		const ensureFirstPartyBridges = (): Promise<void> => {
			if (firstPartyBridgesReady) return Promise.resolve();
			if (firstPartyBridgesPromise) return firstPartyBridgesPromise;
			firstPartyBridgesPromise = Promise.all([
				ensurePluginAuthStore(),
				import('./plugins/first-party-bridge'),
				import('../shared/plugins/first-party'),
			])
				.then(([authStore, bridgeMod, sharedMod]) => {
					if (firstPartyBridgesReady) return;
					const mintFirstPartyGrants = bridgeMod.createFirstPartyGrantMinter(authStore);
					const grantsOf = (pluginId: string) => authStore.readGrants(pluginId);
					const firstPartyBridges: Partial<Record<FirstPartyEncoreFlag, FirstPartyPluginBridge>> =
						{};
					for (const flag of Object.keys(sharedMod.FIRST_PARTY_PLUGINS) as FirstPartyEncoreFlag[]) {
						firstPartyBridges[flag] = new bridgeMod.FirstPartyPluginBridge(
							sharedMod.FIRST_PARTY_PLUGINS[flag],
							{
								settingsStore: store as unknown as {
									get: (key: string) => unknown;
									set: (key: string, value: unknown) => void;
								},
								readGrants: grantsOf,
								mintFirstPartyGrants,
								revokeGrants: (pluginId) => authStore.revoke(pluginId),
								supervisor: firstPartySupervisors[flag],
							}
						);
					}
					bridgeMod.setFirstPartyBridges(firstPartyBridges);
					firstPartyBridgesReady = true;
				})
				.catch((err) => {
					firstPartyBridgesPromise = null;
					throw err;
				});
			return firstPartyBridgesPromise;
		};

		const ensurePluginsBootstrapped = async (): Promise<BootstrappedPluginsRuntime> => {
			if (isPluginsShuttingDown()) {
				throw new Error('PluginsShuttingDown');
			}
			if (pluginRuntime) return pluginRuntime;
			if (!pluginBootstrapPromise) {
				pluginBootstrapPromise = Promise.all([
					ensurePluginAuthStore(),
					ensureFirstPartyBridges(),
					import('./plugins/bootstrap-plugins'),
				])
					.then(async ([authStore, _bridges, { bootstrapPlugins }]) => {
						if (isPluginsShuttingDown()) {
							throw new Error('PluginsShuttingDown');
						}
						if (pluginRuntime) return pluginRuntime;
						const runtime = await bootstrapPlugins({
							app,
							store,
							sessionsStore,
							agentConfigsStore,
							claudeSessionOriginsStore,
							agentSessionOriginsStore,
							safeSend,
							getMainWindow: () => mainWindow,
							getProcessManager: () => processManager,
							getAgentDetector: () => agentDetector,
							getWebServer: () => webServer,
							getCueEngine: () => cueEngine,
							getPianolaSupervisor: () => pianolaSupervisor,
							getAgentConfigForAgent,
							getNoteSessionActivated: () => noteSessionActivatedInPersistence,
							arePluginHostViewsEnabled,
							pluginHostViews,
							mainDir: __dirname,
							authStore,
							lazyIpcChannels: ALL_LAZY_PLUGIN_IPC_CHANNELS,
							isShuttingDown: isPluginsShuttingDown,
						});
						if (isPluginsShuttingDown()) {
							runtime.stopToolAuthority();
							runtime.shutdown();
							throw new Error('PluginsShuttingDown');
						}
						pluginRuntime = runtime;
						pluginManager = runtime.pluginManager;
						pluginSandboxHost = runtime.sandboxHost;
						pluginGroupingRegistry = runtime.groupingRegistry;
						pluginEventBus = runtime.eventBus;
						pluginAuthStore = runtime.authStore;
						return runtime;
					})
					.catch((err) => {
						pluginBootstrapPromise = null;
						throw err;
					});
			}
			const runtime = await pluginBootstrapPromise;
			if (isPluginsShuttingDown()) {
				throw new Error('PluginsShuttingDown');
			}
			return runtime;
		};

		const registerLazyPluginIpcHandlers = (): void => {
			for (const channel of COMMUNITY_PLUGIN_IPC_CHANNELS) {
				ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
					if (isPluginsShuttingDown()) {
						throw new Error('PluginsShuttingDown');
					}
					if (!isEncoreFeatureEnabled(readOnlyStore, 'plugins')) {
						throw new Error('PluginsDisabled');
					}
					const runtime = await ensurePluginsBootstrapped();
					if (isPluginsShuttingDown()) {
						throw new Error('PluginsShuttingDown');
					}
					return runtime.invokeCommunityChannel(channel, event, ...args);
				});
			}

			const { withIpcErrorLogging, createHandlerOpts } =
				require('./utils/ipcHandler') as typeof import('./utils/ipcHandler');
			const wrappedFirstPartySetEnabled = withIpcErrorLogging(
				createHandlerOpts('[Plugins]')('firstPartySetEnabled'),
				async (flag: unknown, enabled: unknown) => {
					const { FIRST_PARTY_PLUGINS, isFirstPartyPluginAvailableOn } =
						await import('../shared/plugins/first-party');
					if (
						typeof flag !== 'string' ||
						!Object.prototype.hasOwnProperty.call(FIRST_PARTY_PLUGINS, flag)
					) {
						throw new Error('InvalidFirstPartyFlag');
					}
					if (typeof enabled !== 'boolean') throw new Error('InvalidEnabledFlag');
					if (
						enabled &&
						!isFirstPartyPluginAvailableOn(
							FIRST_PARTY_PLUGINS[flag as FirstPartyEncoreFlag],
							process.platform
						)
					) {
						throw new Error('FirstPartyPlatformUnsupported');
					}
					await ensureFirstPartyBridges();
					const { getFirstPartyBridge } = await import('./plugins/first-party-bridge');
					const bridge = getFirstPartyBridge(flag as FirstPartyEncoreFlag);
					if (!bridge) throw new Error('FirstPartyBridgeUnavailable');
					return bridge.setEnabled(enabled);
				}
			);
			ipcMain.handle(
				'plugins:first-party-set-enabled',
				async (event, flag: unknown, enabled: unknown) => {
					if (flag === 'ompWorkbench' && enabled === false) {
						const [{ ompRpcSessionManager }, { warmAcpSessionManager }] = await Promise.all([
							import('./process-manager/spawners/OmpRpcSessionManager'),
							import('./process-manager/spawners/WarmAcpSessionManager'),
						]);
						await Promise.all([ompRpcSessionManager.closeAll(), warmAcpSessionManager.closeAll()]);
					}
					return wrappedFirstPartySetEnabled(event, flag, enabled);
				}
			);

			ipcMain.handle('plugins:request-consent', async (event, pluginId: unknown) => {
				if (isPluginsShuttingDown()) throw new Error('PluginsShuttingDown');
				if (event.sender !== mainWindow?.webContents) throw new Error('UntrustedConsentRequester');
				requireEncoreFeature(readOnlyStore, 'plugins', 'PluginsDisabled');
				const runtime = await ensurePluginsBootstrapped();
				if (isPluginsShuttingDown()) throw new Error('PluginsShuttingDown');
				return runtime.handleRequestConsent(event, pluginId);
			});
			ipcMain.handle('plugins:confirm-consent', async (event, payload: unknown) => {
				if (isPluginsShuttingDown()) throw new Error('PluginsShuttingDown');
				if (!pluginRuntime) return { ok: false, reason: 'bad-nonce' as const };
				return pluginRuntime.handleConfirmConsent(event, payload);
			});
			ipcMain.handle('plugins:cancel-consent', () => {
				if (!pluginRuntime) return { ok: false, reason: 'cancelled' as const };
				return pluginRuntime.handleCancelConsent();
			});
			ipcMain.handle(
				'plugins:set-agent-allowlist',
				async (event, pluginId: unknown, agentIds: unknown) => {
					if (isPluginsShuttingDown()) throw new Error('PluginsShuttingDown');
					if (event.sender !== mainWindow?.webContents) {
						throw new Error('UntrustedAllowlistRequester');
					}
					requireEncoreFeature(readOnlyStore, 'plugins', 'PluginsDisabled');
					const runtime = await ensurePluginsBootstrapped();
					if (isPluginsShuttingDown()) throw new Error('PluginsShuttingDown');
					return runtime.handleSetAgentAllowlist(event, pluginId, agentIds);
				}
			);
		};

		logger.info('Core services initialized', 'Startup');

		// Arm StatsDB for deferred initialization BEFORE registering stats IPC
		// handlers and loading the renderer: `stats.db` is NOT opened on the hot
		// path to `loadURL()`, yet any early `stats:*` IPC or telemetry event
		// transparently triggers synchronous on-demand init so nothing ever sees
		// an uninitialized database.
		const { getStatsDB } = require('./stats/singleton') as typeof import('./stats/singleton');
		const statsDb = getStatsDB();
		const handleStatsInitError = (error: unknown) => {
			void captureException(error);
			logger.error(`Failed to initialize stats database: ${error}`, 'Startup');
			logger.warn('Continuing without stats - usage tracking will be unavailable', 'Startup');
		};
		statsDb.armDeferredInitialize(handleStatsInitError);
		// Persist the leaderboard's lifetime activity counters. Lazy like the
		// singleton above: the sink keeps stats.db off the hot path and its
		// `isReady()` check opens the database on the first bump.
		const { wireActivityCounters } =
			require('./stats/activity-counter-sink') as typeof import('./stats/activity-counter-sink');
		wireActivityCounters(store);
		// Keep the leaderboard's busiest token hour current from every token scan.
		const { observeTokenHourPeaks } =
			require('./stats/token-hour-peaks') as typeof import('./stats/token-hour-peaks');
		observeTokenHourPeaks(store);

		// Move model and runtime installs out of the legacy A Cappella roots before
		// any IPC handler can read the stores. Runs whether or not voice is enabled:
		// the stores belong to the core Local Models service. A failure leaves the
		// installs where they were (nothing is deleted), so startup continues. Both
		// steps are a few stats and one small file read.
		try {
			const { migrateLegacyLocalModelStorage } =
				require('./local-models/storage-migration') as typeof import('./local-models/storage-migration');
			await migrateLegacyLocalModelStorage();
		} catch (error) {
			void captureException(error);
			logger.error(`Local model storage migration failed: ${error}`, 'Migration');
		}

		// Put the models the user added from Hugging Face into the catalog before
		// any handler lists, serves or loads one: every catalog lookup is
		// synchronous. A file that cannot be read leaves the curated catalog alone.
		try {
			const { hydrateUserLocalModels } =
				require('./local-models/user-models') as typeof import('./local-models/user-models');
			hydrateUserLocalModels();
		} catch (error) {
			void captureException(error);
			logger.error(`Could not read the user's added models: ${error}`, 'Startup');
		}

		// Register boot-critical IPC handlers BEFORE `loadWindow()` calls `loadURL()`
		// so the renderer's very first IPC calls never fail with "No handler registered".
		logger.debug('Setting up critical IPC handlers', 'Startup');
		const ipcBootstrapDeps = {
			debugPackageDeps,
			getMainWindow: () => mainWindow,
			isRestartCommitted: () => quitHandler?.isRestartCommitted() ?? false,
			ensureMainWindow: () => {
				if (!mainWindow || mainWindow.isDestroyed()) createWindow();
			},
			getProcessManager: () => processManager,
			getWebServer: () => webServer,
			setWebServer: (server: WebServer | null) => {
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
			setReleaseQueueItem: (fn: ReleaseQueueItem) => {
				releaseQueueItemInPersistence = fn;
			},
			setConfirmQueueItem: (fn: ConfirmQueueItem) => {
				confirmQueueItemInPersistence = fn;
			},
			setNoteSessionActivated: (fn: (sessionId: string) => void) => {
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
		};
		const { registerPianolaIpc, setupCriticalIpcHandlers, setupDeferredIpcHandlers } =
			require('./ipc/bootstrap') as typeof import('./ipc/bootstrap');
		setupCriticalIpcHandlers(ipcBootstrapDeps);
		registerLatePianolaIpc = () => registerPianolaIpc(ipcBootstrapDeps);

		// Register lightweight lazy plugin IPC handlers before loading windows:
		// when `encoreFeatures.plugins` is off, community channels throw
		// `PluginsDisabled` without loading the plugin host; when on (or toggled on
		// at runtime), calls transparently await `ensurePluginsBootstrapped()`.
		registerLazyPluginIpcHandlers();

		// ================================================================
		// Phase 3: Load renderer into visible shell + restore secondaries
		// ================================================================
		logger.info('Loading restored window layout', 'Startup');
		loadRestoredWindows(primaryShell, restoredWindowSpecs);

		// Start HistoryManager initialization synchronously after loadURL() is
		// kicked off (sets `this.initPromise` before its first await so early
		// `history:*` IPCs wait cleanly without blocking window load).
		const { getHistoryManager } =
			require('./history-manager') as typeof import('./history-manager');
		const historyManager = getHistoryManager();
		// Before initialize(): every writer that passes no explicit cap - and the
		// legacy-format migration, which never does - must trim to the user's
		// maxLogBuffer. A writer using the lower built-in fallback silently
		// truncates history the user raised the cap to keep.
		historyManager.setMaxEntriesResolver(() => store.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION));
		const historyInitPromise = historyManager.initialize();

		// Yield one turn so Chromium immediately fetches index.html + JS bundles
		// while main runs deferred IPC registration, StatsDB, menus, and watchers.
		await new Promise<void>((resolve) => setImmediate(resolve));

		if (quitHandler.isQuitConfirmed()) return;

		// ================================================================
		// Phase 4: Deferred IPC, StatsDB, application menu, and watchers
		// ================================================================
		setupDeferredIpcHandlers(ipcBootstrapDeps);

		// Install the application menu (File / Edit / View / Window on macOS,
		// removed entirely on Windows/Linux).
		const { installApplicationMenu, setMenuEncoreFeatures, setMenuWindowCycler } =
			require('./app-menu') as typeof import('./app-menu');
		const { attachWindowCycleShortcut, cycleWindows } =
			require('./window-cycle') as typeof import('./window-cycle');
		setMenuEncoreFeatures(store.get('encoreFeatures'));
		const cycle = (direction: WindowCycleDirection) => cycleWindows(windowRegistry, direction);
		setMenuWindowCycler(cycle);
		if (isMacOS()) {
			for (const win of BrowserWindow.getAllWindows()) {
				attachWindowCycleShortcut(win.webContents, cycle);
			}
			app.on('browser-window-created', (_event, win) =>
				attachWindowCycleShortcut(win.webContents, cycle)
			);
		}
		installApplicationMenu();
		store.onDidChange('encoreFeatures', (value) => {
			setMenuEncoreFeatures(value);
		});

		// Initialize StatsDB asynchronously off the critical window-load path.
		// If an early `stats:*` IPC already triggered on-demand init, this is a no-op.
		logger.info('Initializing stats database', 'Startup');
		void statsDb.ensureStatsInitialized().then((ready) => {
			if (ready) {
				logger.info('Stats database initialized', 'Startup');
			}
		});

		// Check for WSL + Windows mount issues off the critical window path
		const { checkWslEnvironment } =
			require('./utils/wslDetector') as typeof import('./utils/wslDetector');
		checkWslEnvironment(process.cwd());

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

		// Repair an AppImage-installed shim and ensure WakaTime CLI (when enabled)
		// after the window is already loading so disk/spawn work stays off boot.
		void maestroCliManager.healAppImageShim();
		if (store.get('wakatimeEnabled', false)) {
			wakatimeManager.ensureCliInstalled();
		}
		store.onDidChange('wakatimeEnabled', (newValue) => {
			if (newValue === true) {
				wakatimeManager?.ensureCliInstalled();
			}
		});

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
				const { migrateClaudeSessionNamesFromHistory } =
					require('./stores/migrations/claude-session-names-backfill') as typeof import('./stores/migrations/claude-session-names-backfill');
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

		// Set up process event listeners
		logger.debug('Setting up process event listeners', 'Startup');
		const { wireProcessListeners } =
			require('./process-listeners-wiring') as typeof import('./process-listeners-wiring');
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
				const { setupAgentRunCapture } =
					require('./agent-run/setup-capture-listener') as typeof import('./agent-run/setup-capture-listener');
				const { setAgentRunSink } =
					require('./agent-run/broadcast') as typeof import('./agent-run/broadcast');
				const { startAgentRunStoreWatcher } =
					require('./agent-run/store-watcher') as typeof import('./agent-run/store-watcher');
				const { setupAgentRunRecovery } =
					require('./agent-run/setup-recovery') as typeof import('./agent-run/setup-recovery');
				const { recordCommandLineRuns, startCotRetention } =
					require('./cot-export/runtime') as typeof import('./cot-export/runtime');
				setupAgentRunCapture(processManager);
				const { watchDrivenTurns } =
					require('./pianola/pianola-driven-turn') as typeof import('./pianola/pianola-driven-turn');
				const { tellStoppedTurn } =
					require('./pianola/pianola-driver-host') as typeof import('./pianola/pianola-driver-host');
				watchDrivenTurns(processManager, tellStoppedTurn);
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
				startCotRetention();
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

			// If community plugins are enabled at boot, dynamically load and wire
			// the plugin host BEFORE Cue starts so `configurePluginCueHost(...)` is
			// active when Cue arms any `plugin.event` triggers. When disabled, avoid
			// loading the plugin subsystem completely unless persisted Relay state
			// from a prior session needs interrupted-turn recovery.
			const pluginsEnabledAtBoot = isEncoreFeatureEnabled(readOnlyStore, 'plugins');
			if (pluginsEnabledAtBoot) {
				try {
					await ensurePluginsBootstrapped();
				} catch (error) {
					if (isPluginsShuttingDown() && isPluginsShuttingDownError(error)) return;
					void captureException(error, { operation: 'plugins:boot' });
					logger.error(`Failed to bootstrap plugins at boot: ${error}`, 'Startup');
				}
				if (quitHandler?.isQuitConfirmed()) return;
			} else {
				const userDataPath = app.getPath('userData');
				if (
					existsSync(path.join(userDataPath, 'relay-conversations')) ||
					existsSync(path.join(userDataPath, 'plugin-agent-sessions'))
				) {
					void import('./plugins/bootstrap-plugins')
						.then(({ reconcileDormantRelayState }) => {
							if (isPluginsShuttingDown()) return;
							return reconcileDormantRelayState({
								userDataPath,
								sessionsStore,
								claudeSessionOriginsStore,
								agentSessionOriginsStore,
								isShuttingDown: isPluginsShuttingDown,
							});
						})
						.catch((error) => {
							logger.warn(
								`Dormant Relay state reconciliation skipped: ${String(error)}`,
								'Plugins'
							);
						});
				}
			}

			// Start Cue engine only if Maestro Cue is enabled
			if (isEncoreFeatureEnabled(readOnlyStore, 'maestroCue')) {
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
			if (isEncoreFeatureEnabled(readOnlyStore, 'computerHistory')) {
				void ensureComputerHistoryService()
					?.start()
					.catch((err) => {
						void captureException(err, { operation: 'computerHistory:boot' });
						logger.error(`Computer History failed to start at boot: ${err}`, 'Startup');
					});
			}

			// Inspect MaestroRun when its Encore flag is on (macOS only), so the first
			// agent spawned after launch already knows whether the launcher is ready.
			if (process.platform === 'darwin' && isEncoreFeatureEnabled(readOnlyStore, 'maestroRun')) {
				void ensureMaestroRunService()
					?.reconcile()
					.catch((err) => {
						void captureException(err, { operation: 'maestroRun:boot' });
						logger.error(`MaestroRun check failed at boot: ${err}`, 'Startup');
					});
			}

			// Start Pianola (the supervisor's store-file watch + relaunch of enabled
			// targets, and the scheduled re-learn cadence) and the community-plugin
			// runtime (bundled seeding, discovery, hot reload, trigger scheduler) only
			// while their flags are on. Re-read `encoreFeatures` fresh here so a toggle
			// made while awaiting plugin bootstrap is never overridden by a stale boot
			// snapshot. Off, neither touches disk nor arms a timer; a later flag change
			// starts or stops them through the Encore lifecycle.
			const currentEncoreFeatures = readOnlyStore.get('encoreFeatures');
			encoreLifecycle.startIfEnabled('pianola', currentEncoreFeatures);
			encoreLifecycle.startIfEnabled('plugins', currentEncoreFeatures);
			encoreLifecycle.startIfEnabled('crew', currentEncoreFeatures);
			// The Sketch Book MCP bridge socket, only while its flag is on.
			encoreLifecycle.startIfEnabled('sketchBook', currentEncoreFeatures);
			if (!isEncoreFeatureEnabled(readOnlyStore, 'sketchBook')) {
				const { removeLeftoverSketchMcpServer } =
					require('./sketch/sketch-mcp-install') as typeof import('./sketch/sketch-mcp-install');
				void removeLeftoverSketchMcpServer();
			}

			// Start CLI web server + discovery watchdog in the background after the
			// window has loaded so Fastify/WebServer init is off the critical path.
			// Initialize HarnessRulesService (without starting its background timer)
			// before the CLI server accepts commands so early CLI harness-rules calls
			// succeed during the 8s deferred-probe window.
			ensureHarnessRulesService();
			const cliServerDepsWithQuit = {
				...cliServerDeps,
				isShuttingDown: () => Boolean(quitHandler?.isQuitConfirmed()),
			};
			const { ensureCliServer, startCliDiscoveryWatchdog } =
				require('./ipc/handlers/web') as typeof import('./ipc/handlers/web');
			const { getLiveModeController } =
				require('./web-server/live-mode') as typeof import('./web-server/live-mode');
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
		const { hostingSettingOf, settleHostingAfterExternalChange, watchSshRemotes } =
			require('./federation/hosting-gate') as typeof import('./federation/hosting-gate');
		const hostingSetting = hostingSettingOf(store);
		let stopFederation: (() => void) | null = null;
		const ensureFederationStarted = (): void => {
			if (stopFederation) return;
			wireMirrorPushOnce();
			const { getFederationDeviceCredentials } =
				require('./federation/pairing-session') as typeof import('./federation/pairing-session');
			const { getOrCreateHostInstanceId } =
				require('./web-server/host-identity') as typeof import('./web-server/host-identity');
			const sharedDeviceCredentials = getFederationDeviceCredentials(app.getPath('userData'));
			stopFederation = loadFederation().startFederationWhileHosting({
				// Beside a headless host this app shows that host alone: its other peers are the host's.
				readRemotes: () =>
					attachedHostDir ? [] : ((store.get('sshRemotes', []) ?? []) as SshRemoteConfig[]),
				watchRemotes: (onChange) => watchSshRemotes(store, onChange),
				readPairedStations: () =>
					attachedHostDir
						? [loadFederation().localHostStation(attachedHostDir)]
						: loadFederation().getPairedStationsStore().list(),
				watchPairedStations: (onChange) =>
					loadFederation().getPairedStationsStore().watch(onChange),
				acquirePairedTransport: (station) =>
					isLocalStation(station)
						? loadFederation().acquireLocalHostLease(station)
						: loadFederation().acquirePairedTransportLease(station, {
								credentials: sharedDeviceCredentials,
								selfInstanceId: () => getOrCreateHostInstanceId(bootstrapStore),
							}),
				safeSend,
				// A host nothing here is hosted on redials slowly while it stays down.
				hostsAgents: hostsAgentsOn,
				readShellEnvVars: () => store.get('shellEnvVars', {}) ?? {},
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
		const {
			disposeAllGlobalHotkeys,
			getGlobalHotkeyRegistry,
			initGlobalHotkey,
			setGlobalShowHotkey,
		} = require('./global-hotkey-manager') as typeof import('./global-hotkey-manager');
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

		// Lazy-construct Quick Chat and Floating Widgets off the critical path.
		const { createQuickChatController } = require('./quick-chat') as typeof import('./quick-chat');
		const { createFloatingWidgetWindow } =
			require('./floating-widgets/floating-widget-window') as typeof import('./floating-widgets/floating-widget-window');
		const { createFloatingWidgetRelay } =
			require('./floating-widgets/floating-widget-relay') as typeof import('./floating-widgets/floating-widget-relay');
		const { restoreMediaWindowAtLaunch } =
			require('./floating-widgets/media-window-launch') as typeof import('./floating-widgets/media-window-launch');
		const { FLOATING_WIDGET_IDS, FLOATING_WIDGET_SPECS } =
			require('../shared/floatingWidgets') as typeof import('../shared/floatingWidgets');

		quickChatController = createQuickChatController({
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
				// so putting the window away ends it. No voice module loaded, no session.
				onHidden: (windowId) =>
					void getLoadedMainModule<typeof import('./ipc/handlers/acappella')>(
						'./ipc/handlers/acappella'
					)?.stopVoiceSessionForWindow(windowId, 'hidden'),
			},
			getMainWindow: () => mainWindow,
			getWindowForSession,
		});
		floatingWidgetControllers = Object.fromEntries(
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
		const widgetControllers = floatingWidgetControllers;
		const relayAuthority = (id: FloatingWidgetId): BrowserWindow | null => {
			if (id === 'acappella-voice') {
				// The protocol lives in main; HUD preferences and focus belong to the
				// originating app window. Retain that owner after the service goes idle.
				const published = relay.getState(id) as VoiceWidgetState | null;
				const ownerId =
					getLoadedMainModule<typeof import('./acappella')>('./acappella')
						?.getVoiceSessionService()
						?.getSnapshot().windowId ?? published?.session.windowId;
				return (
					(ownerId ? windowRegistry.get(ownerId)?.browserWindow : null) ??
					windowRegistry.getPrimary()?.browserWindow ??
					mainWindow
				);
			}
			// The gauge's rate engine runs in the primary app window; the media player
			// owns its media element in its own window.
			return id === 'throughput-gauge'
				? (windowRegistry.getPrimary()?.browserWindow ?? mainWindow)
				: widgetControllers[id].getWindow();
		};
		const relay: FloatingWidgetRelay = createFloatingWidgetRelay({
			controllers: widgetControllers,
			getAuthorityWindow: relayAuthority,
			canPublishState: (id, senderId) =>
				id !== 'acappella-voice' || relayAuthority(id)?.webContents.id === senderId,
			canControlVisibility: (id, senderId) => {
				if (id !== 'acappella-voice') return true;
				const published = relay.getState(id) as VoiceWidgetState | null;
				const ownerId = published?.session.windowId;
				const owner = (ownerId ? windowRegistry.get(ownerId) : null) ?? windowRegistry.getPrimary();
				return owner?.browserWindow.webContents.id === senderId;
			},
			getAllWindows: () => BrowserWindow.getAllWindows(),
		});
		floatingWidgetRelay = relay;
		// Closing the originating app window also retires its HUD. The existing
		// registry bootstrap stops the voice session and releases its microphone.
		windowRegistry.onChange((change) => {
			if (change.type !== 'removed') return;
			const published = relay.getState('acappella-voice') as VoiceWidgetState | null;
			if (published?.session.windowId === change.windowId) {
				widgetControllers['acappella-voice'].close();
			}
		});

		// Quick Chat registers its own hotkey through the same manager.
		quickChatController.init();
		floatingWidgetRelay.init();
		// The media window owns the saved play queue: create it (hidden) now when
		// there is one, or no window would show it until the next open-file.
		restoreMediaWindowAtLaunch(store.get('mediaPlayerQueue'), widgetControllers['media-player']);
		// Electron auto-unregisters globalShortcuts on quit, but be explicit so the
		// behavior survives any future change to that policy.
		app.on('will-quit', disposeAllGlobalHotkeys);
		app.on('will-quit', () => {
			try {
				getLoadedMainModule<typeof import('./agent-run/caller-identity')>(
					'./agent-run/caller-identity'
				)?.hostCallerRuns.stop();
			} catch (error) {
				captureException(error, { context: 'caller run shutdown' });
			}
		});
		// Release parquet file descriptors and read-only SQLite viewer connections
		// synchronously on quit ONLY if their lazy modules were actually loaded
		// during this session (never load unused heavy modules during shutdown).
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

		// Construct and start background watchers off the critical window-load path
		const { createCliWatcher } =
			require('./app-lifecycle/cli-watcher') as typeof import('./app-lifecycle/cli-watcher');
		const { createSettingsWatcher } =
			require('./app-lifecycle/settings-watcher') as typeof import('./app-lifecycle/settings-watcher');
		const { createTimeZoneWatcher } =
			require('./utils/timezone-watcher') as typeof import('./utils/timezone-watcher');

		cliWatcher = createCliWatcher({
			getMainWindow: () => mainWindow,
			getUserDataPath: () => app.getPath('userData'),
		});
		settingsWatcher = createSettingsWatcher({
			// Broadcast to EVERY open window so a settings change (from maestro-cli or
			// another Maestro window) reloads in all of them - not just the main window.
			getBroadcastWindows: () => BrowserWindow.getAllWindows(),
			getSettingsPath: () => syncPath,
			getAgentConfigsPath: () => productionDataPath,
			onSettingsChangedExternally: () => {
				settleEncoreFeatures(store.get('encoreFeatures'));
				setMenuEncoreFeatures(store.get('encoreFeatures'));
				const enabled = store.get('preventSleepEnabled') === true;
				if (enabled !== powerManager.isEnabled()) {
					powerManager.setEnabled(enabled);
				}
				const keepDisplayAwake = store.get('preventDisplaySleepEnabled') === true;
				if (keepDisplayAwake !== powerManager.isKeepingDisplayAwake()) {
					powerManager.setKeepDisplayAwake(keepDisplayAwake);
				}
				const { clearGhCache } =
					require('./utils/cliDetection') as typeof import('./utils/cliDetection');
				clearGhCache();
				// `maestro-cli models assign semantic-search ...` and `settings set
				// semanticIndexCue ...` edit the file directly. A no-op unless one of
				// those two actually moved. Only if the indexer was started this run.
				getLoadedMainModule<typeof import('./local-models/semantic-indexer')>(
					'./local-models/semantic-indexer'
				)?.refreshSemanticIndexer();
				// `maestro-cli models assign model-routing ...` moves the embedding router
				// to another model, or off. A no-op unless that assignment moved.
				getLoadedMainModule<typeof import('./local-models/route-turn')>(
					'./local-models/route-turn'
				)?.refreshModelRouting();
				// `maestro-cli settings set acappella...` and `voice wake-phrase` edit the
				// A Cappella blob in the file. The always-on wake word and the voice
				// hotkeys follow the store's change event, which an outside write never
				// fires, so they are re-read here.
				getLoadedMainModule<typeof import('./ipc/handlers/acappella')>(
					'./ipc/handlers/acappella'
				)?.syncACappellaAfterExternalSettingsChange();
				// `maestro-cli models assign injection-screen ...` moves the Sketch Book
				// screen's source (a switch to a cloud engine re-asks the conductor while
				// a room is live), and a hand edit can change the stored consent. Only
				// if Sketch Book loaded them this run.
				getLoadedMainModule<typeof import('./sketch/sketch-cloud-consent')>(
					'./sketch/sketch-cloud-consent'
				)?.refreshSketchCloudScreening();
				// The same writes can take B2 away from a room on `writers`.
				getLoadedMainModule<typeof import('./sketch/sketch-bot-policy')>(
					'./sketch/sketch-bot-policy'
				)?.refreshSketchBotPolicies();
				settleHostingAfterExternalChange();
			},
			onAgentConfigsChangedExternally: () => {
				const { canonicalJson } =
					require('../shared/canonicalJson') as typeof import('../shared/canonicalJson');
				const nextCustomPaths = customPathsFromAgentConfigs(agentConfigsStore.get('configs', {}));
				if (
					agentDetector &&
					canonicalJson(agentDetector.getCustomPaths()) !== canonicalJson(nextCustomPaths)
				) {
					agentDetector.setCustomPaths(nextCustomPaths);
					logger.info('Reloaded custom agent paths after an outside change', 'SettingsWatcher');
				}
			},
		});
		timeZoneWatcher = createTimeZoneWatcher({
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

		cliWatcher.start();
		settingsWatcher.start();
		timeZoneWatcher.start();

		// Local Models wiring. Each step below reads at most one small file and
		// starts nothing a user did not choose, so it runs here, after the window
		// is loading, rather than on the path to it.
		const liveSessionRecords = () =>
			(sessionsStore.get('sessions', []) as unknown as Array<Record<string, unknown>>).filter(
				(record) => typeof record === 'object' && record !== null
			);

		// The semantic index's background indexer. Free to start: it arms its
		// first pass for a minute from now, and only when Semantic search is
		// assigned a source.
		const { startSemanticIndex } =
			require('./local-models/semantic-index-startup') as typeof import('./local-models/semantic-index-startup');
		startSemanticIndex({
			settingsStore: store,
			sessionsStore,
			historyManager: historyManager,
		});

		// Model routing notes which router is assigned and follows the setting.
		// It loads nothing here: the embedding router is warmed on a change of
		// assignment, never at a start.
		const { startModelRouting } =
			require('./local-models/route-turn') as typeof import('./local-models/route-turn');
		startModelRouting(store);

		// Tab cleanup suggestions read the tabs from the sessions store and ask
		// the process manager which of them are running a turn. Wiring it reads
		// nothing: the task is off until it is assigned a source.
		const { configureTabCleanup } =
			require('./local-models/tab-cleanup') as typeof import('./local-models/tab-cleanup');
		configureTabCleanup({
			sessions: liveSessionRecords,
			processManager: () => processManager,
		});

		// The token proxy listens only while a local agent's gateway points at
		// it. Wiring it reads one small file at most, and nothing at all for a
		// user who has never asked for the proxy's address. After this first
		// pass it is kept in step by every write of the sessions store.
		const { configureTokenProxy, syncTokenProxy } =
			require('./local-models/proxy/service') as typeof import('./local-models/proxy/service');
		configureTokenProxy({ sessions: liveSessionRecords, safeSend });
		void syncTokenProxy();

		// The model server starts only because the user chose it: Start, a feature
		// they turned on that needs it, or having left it on when Maestro last ran
		// (Start records that, Stop clears it). App quit stops it.
		const { configureModelServer, resumeModelServerAtLaunch } =
			require('./local-models/server/supervisor') as typeof import('./local-models/server/supervisor');
		configureModelServer({ safeSend });
		void resumeModelServerAtLaunch();

		// System One is off until the user chooses an engine. Wiring it reads no
		// key and sends nothing: only a task assigned to it, or Test, asks.
		const { configureSystemOne } =
			require('./local-models/system-one/service') as typeof import('./local-models/system-one/service');
		configureSystemOne({ safeSend });

		// An agent's own System One requests (`maestro-cli s1`) read one thing
		// from the stores: whether that agent is switched off in its settings.
		// Wiring it asks nothing; a request is answered only when one arrives.
		const { configureAgentSystemOne } =
			require('./local-models/system-one/agent-service') as typeof import('./local-models/system-one/agent-service');
		configureAgentSystemOne({ sessions: liveSessionRecords });

		// An agent's Run on target is resolved at each launch from these stores.
		// Wiring it reads nothing and starts nothing: the model server starts
		// only for a launch whose agent the user pointed at it.
		const { configureAgentRunOn } =
			require('./local-models/run-on') as typeof import('./local-models/run-on');
		const { getConfiguredLocalModelEndpoints } =
			require('./local-models/endpoint-service') as typeof import('./local-models/endpoint-service');
		const { modelServerForHarness } =
			require('./local-models/server/server-endpoint') as typeof import('./local-models/server/server-endpoint');
		configureAgentRunOn({
			sessions: liveSessionRecords,
			endpoints: getConfiguredLocalModelEndpoints,
			shellEnvVars: () => store.get('shellEnvVars', {}) as Record<string, string>,
			modelServer: modelServerForHarness,
		});
		// The Run on Test button and `maestro-cli agent test-run-on`. Wiring it
		// spawns nothing: a test runs only when a person asks for one.
		const { configureRunOnTest } =
			require('./local-models/run-on-test') as typeof import('./local-models/run-on-test');
		const { createSshRemoteStoreAdapter: sshStoreAdapter } =
			require('./utils/ssh-remote-resolver') as typeof import('./utils/ssh-remote-resolver');
		configureRunOnTest({
			agentConfig: getAgentConfigForAgent,
			detectedAgentPath: async (toolType) => {
				const detected = await agentDetector?.getAgent(toolType);
				return detected?.available ? detected.path : undefined;
			},
			sshStore: () => sshStoreAdapter(store),
			shellEnvVars: () => store.get('shellEnvVars', {}) as Record<string, string>,
		});
		// The Tier defaults table and `maestro-cli models tiers`. Wiring it asks
		// no harness and no source: a listing runs only when one of them asks.
		const { configureHarnessTierOptions } =
			require('./local-models/tier-options') as typeof import('./local-models/tier-options');
		configureHarnessTierOptions({
			installed: async (harness) => (await agentDetector?.getAgent(harness))?.available === true,
			catalog: async (harness, forceRefresh) =>
				(await agentDetector?.discoverModelCatalog(harness, forceRefresh)) ?? [],
		});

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
		const { createGpuWakeRecovery } =
			require('./app-lifecycle/gpu-wake-recovery') as typeof import('./app-lifecycle/gpu-wake-recovery');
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
		const { createWakeStallGuard } =
			require('./process-manager/wake-stall-guard') as typeof import('./process-manager/wake-stall-guard');
		const { noteSystemSuspend, noteSystemResume } =
			require('./utils/sleep-tracker') as typeof import('./utils/sleep-tracker');
		const wakeStallGuard = processManager ? createWakeStallGuard({ processManager, logger }) : null;

		// The main process is the only place that can measure a sleep gap: the
		// renderer is frozen through the whole suspend and its Page Visibility
		// state never changes, so a renderer-side `Date.now()` span silently
		// counts an overnight sleep as work time.
		powerMonitor.on('suspend', () => {
			logger.info('System suspending', 'PowerMonitor');
			noteSystemSuspend();
			sketchPresence.suspend();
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
			// Shared sketches reconnect; each room's welcome announces the bot again.
			sketchPresence.resume();

			// Apply any timezone change BEFORE reconciling: a laptop that flew
			// across zones while asleep must measure the sleep gap and its missed
			// local-time slots in the zone it woke up in, not the one it left.
			timeZoneWatcher?.check();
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
