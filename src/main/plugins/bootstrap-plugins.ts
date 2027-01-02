/**
 * Lazy bootstrap for the community plugin subsystem.
 *
 * Extracted out of `src/main/index.ts` so cold startup does not parse, load,
 * or instantiate the plugin runtime (PluginManager, sandbox host, primitives,
 * relay conversations, consent minter, ws, child_process, Cue receipt store,
 * etc.) while `encoreFeatures.plugins` is disabled.
 *
 * Loaded dynamically via `await import('./plugins/bootstrap-plugins')` only
 * when `encoreFeatures.plugins` is enabled (after `restoreWindows()` on boot,
 * or on-demand when toggled on at runtime).
 */

import {
	ipcMain,
	type App,
	type BrowserWindow,
	type IpcMainInvokeEvent,
	type OpenExternalOptions,
} from 'electron';
import path from 'path';
import crypto from 'crypto';
import * as https from 'https';
import type { LookupFunction } from 'net';
import { execFile } from 'child_process';
import { realpathSync, lstatSync, existsSync } from 'fs';
import WebSocket from 'ws';
import type Store from 'electron-store';

import { createPluginAiTab } from './plugin-ai-tab';
import { createPluginSessionLifecycle } from './plugin-session-lifecycle';
import { RelayConversations } from './relay-conversations';
import { PluginAuthorityError } from './plugin-authority';
import { PluginPrivateState } from './plugin-private-state';
import { PluginTlsHost } from './plugin-tls';
import { PluginCueEvents } from './plugin-cue-events';
import { PluginPrimitives } from './plugin-primitives';
import { createRelayMailReader } from './relay-mail/reader';
import { PluginConfirmationWindows } from './plugin-confirmation-window';
import { getPluginRunProofProtectedPaths, pluginToolRunIdentity } from './plugin-tool-run-identity';
import { PluginManager } from './plugin-manager';
import { PluginToolRunProofFiles } from './plugin-tool-run-proof-file';
import { seedBundledPlugins } from './bundled-plugins';
import { SpawnBinaryRegistry } from './spawn-binary-registry';
import { PermissionBroker } from './permission-broker';
import { PluginSandboxHost } from './plugin-sandbox-host';
import { PluginBackgroundSupervisor } from './plugin-background-supervisor';
import { PluginGroupingRegistry } from './plugin-grouping-registry';
import {
	getActivePluginManager,
	setActivePluginManager,
	stopActivePluginManager,
	setHeadlessAgentRunner,
	type HeadlessAgentRunner,
} from './plugin-manager-singleton';
import { PluginSchedulerHost } from './plugin-scheduler-host';
import {
	buildHostCallHandlers,
	purgePluginData,
	type PluginSessionMetadata,
	type PluginTabMetadata,
} from './plugin-host-handlers';
import { ActionGuard } from './action-guard';
import { PluginKvStore } from './plugin-kv-store';
import { PluginAgentSessionBindings } from './plugin-agent-session-bindings';
import { PluginEventBusImpl } from './plugin-event-bus';
import type { EgressGuard } from './net-egress-guard';
import { createRunUiCommand } from './run-ui-command';
import {
	shouldDisablePluginForVerifyResult,
	type AuthorizationStore,
} from './authorization-ledger';
import { scanPluginFiles } from './plugin-scan';
import { ConsentNonceRegistry, ConsentMinter } from './consent-minter';
import {
	openConsentWindow,
	consentSurfacePaths,
	type ConsentOffer,
	type OpenedConsentWindow,
} from './consent-window';
import { createPluginHeadlessAgentRunner } from './plugin-headless-agent-runner';
import type { PluginHostViewRegistry } from './plugin-host-view-registry';

import { CueReceiptStore } from '../cue/cue-receipt-store';
import { configurePluginCueHost } from '../cue/triggers/cue-plugin-trigger-source';
import {
	authenticatedPluginReceiptBaseline,
	checkpointPluginEventReceipts,
	purgePluginEventReceipts,
} from '../cue/cue-db';
import { resolveMaestroCliScriptPath } from '../cue/cue-cli-executor';
import type { CueEngine } from '../cue/cue-engine';
import type { PianolaSupervisor } from '../pianola/pianola-supervisor';
import type { ProcessManager } from '../process-manager';
import type { AgentDetector } from '../agents';
import { getSessionStorage } from '../agents';
import type { WebServer } from '../web-server';
import { broadcastSessionLifecycle } from '../ipc/handlers/persistence';
import { generateTabName } from '../ipc/handlers/tabNaming';
import { registerPluginsHandlers } from '../ipc/handlers/plugins';
import { flushPendingSessionWrites } from '../stores/instances';
import { getGroupsStore, getLiveSessions, getSessionsStore, getSshRemoteById } from '../stores';
import type {
	MaestroSettings,
	SessionsData,
	StoredSession,
	AgentConfigsData,
	ClaudeSessionOriginsData,
	AgentSessionOriginsData,
} from '../stores/types';
import { setClaudeSessionOrigin } from '../storage/claude-session-origins';
import { getHistoryManager } from '../history-manager';
import { powerManager } from '../power-manager';
import { logger } from '../utils/logger';
import { openExternalUrl } from '../utils/open-local-path';
import { isWebContentsAvailable } from '../utils/safe-send';
import { captureException, noteSentryAgentInventory } from '../utils/sentry';
import { isAgentBusy } from '../utils/agent-busy';
import {
	getHeadlessAgentActivity,
	onHeadlessAgentActivityChange,
} from '../utils/headless-agent-activity';
import { DEMO_MODE } from '../constants';

import { prepareMaestroSystemPromptCli } from '../../cli/services/system-prompt';
import { getAgentLinkService } from '../federation/agent-links';
import { localSystemOneAccess } from '../utils/maestro-system-prompt';
import { noteAutoSessionLaunch, resolveAgentAutoTurn } from '../local-models/auto-turn';
import {
	transcriptMessagesToLogEntries,
	stripSynopsisTurns,
} from '../../shared/transcriptMessages';
import { canonicalJson } from '../../shared/canonicalJson';
import { getRecord, type PluginRecord } from '../../shared/plugins/plugin-registry';
import { isValidAgentId } from '../../shared/agentIds';
import { RELAY_PLUGIN_ID } from '../../shared/plugins/relay-identity';
import { resolveTrustedKeys } from '../../shared/plugins/publisher-keys';
import { transcriptReadEgressConflict } from '../../shared/plugins/capability-policy';
import { evaluateScheduledDispatch } from '../../shared/plugins/plugin-dispatch-gate';
import { HOST_API_VERSION } from '../../shared/plugins/host-api';
import { PLUGIN_ID_PATTERN } from '../../shared/plugins/plugin-manifest';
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
} from '../../shared/plugins/permissions';
import { getProviderProfileConfig } from '../../shared/providerProfiles';
import { getSessionIdsBusyWithCli } from '../../shared/cli-activity';
import {
	isEncoreFeatureEnabled,
	requireEncoreFeature,
	resolveEncoreFeatures,
} from '../../shared/encoreFeatureDefaults';
import type { SessionInfo } from '../../shared/types';

export interface PluginBootstrapDeps {
	app: App;
	store: Store<MaestroSettings>;
	sessionsStore: Store<SessionsData>;
	agentConfigsStore: Store<AgentConfigsData>;
	claudeSessionOriginsStore: Store<ClaudeSessionOriginsData>;
	agentSessionOriginsStore: Store<AgentSessionOriginsData>;
	safeSend: (channel: string, ...args: unknown[]) => void;
	getMainWindow: () => BrowserWindow | null;
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	getWebServer: () => WebServer | null;
	getCueEngine: () => CueEngine | null;
	getPianolaSupervisor: () => PianolaSupervisor | null;
	getAgentConfigForAgent: (agentId: string) => Record<string, unknown>;
	getNoteSessionActivated: () => ((sessionId: string) => void) | null;
	arePluginHostViewsEnabled: () => boolean;
	pluginHostViews: PluginHostViewRegistry;
	/** Base directory where `dist/main/index.js` and consent preload/html live. */
	mainDir: string;
	/** Shared sealed authorization ledger (also used by first-party bridges). */
	authStore: AuthorizationStore;
	/** Lazy IPC channels registered at boot to replace with the real handlers. */
	lazyIpcChannels: readonly string[];
	/** True once app shutdown has begun so bootstrap never reopens authority. */
	isShuttingDown: () => boolean;
}

export interface BootstrappedPluginsRuntime {
	pluginManager: PluginManager;
	sandboxHost: PluginSandboxHost;
	groupingRegistry: PluginGroupingRegistry;
	backgroundSupervisor: PluginBackgroundSupervisor;
	authStore: AuthorizationStore;
	eventBus: PluginEventBusImpl;
	scheduler: PluginSchedulerHost;
	reconcile: () => void;
	stopAll: () => void;
	shutdown: () => void;
	stopToolAuthority: () => void;
	invokeCommunityChannel: (
		channel: string,
		event: IpcMainInvokeEvent,
		...args: unknown[]
	) => Promise<unknown>;
	handleRequestConsent: (event: IpcMainInvokeEvent, pluginId: unknown) => Promise<{ opened: true }>;
	handleConfirmConsent: (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>;
	handleCancelConsent: () => { ok: false; reason: 'cancelled' };
	handleSetAgentAllowlist: (
		event: IpcMainInvokeEvent,
		pluginId: unknown,
		agentIds: unknown
	) => Promise<unknown>;
}

/** Per-data-dir coordination so dormant Relay recovery never overlaps live bootstrap. */
const liveBootstrappedDataDirs = new Set<string>();
const inFlightRelayRecovery = new Map<string, Promise<void>>();

/**
 * Construct and wire the full community plugin host on demand.
 *
 * Awaits any in-flight dormant Relay recovery for the same data directory
 * before constructing live Relay operations, and replaces the lightweight
 * lazy IPC placeholders with the real `registerPluginsHandlers(...)` and
 * consent/allowlist handlers.
 */
export async function bootstrapPlugins(
	deps: PluginBootstrapDeps
): Promise<BootstrappedPluginsRuntime> {
	const {
		app,
		store,
		sessionsStore,
		agentConfigsStore,
		claudeSessionOriginsStore,
		agentSessionOriginsStore,
		safeSend,
		getMainWindow,
		getProcessManager,
		getAgentDetector,
		getWebServer,
		getCueEngine,
		getPianolaSupervisor,
		getAgentConfigForAgent,
		getNoteSessionActivated,
		arePluginHostViewsEnabled,
		pluginHostViews,
		mainDir,
		authStore,
		lazyIpcChannels,
		isShuttingDown,
	} = deps;

	const dataDirKey = path.resolve(app.getPath('userData'));
	if (isShuttingDown()) {
		stopActivePluginManager();
		throw new Error('PluginsShuttingDown');
	}

	// Mark live bootstrap started BEFORE awaiting dormant recovery so any
	// concurrent or subsequent dormant recovery call skips immediately.
	liveBootstrappedDataDirs.add(dataDirKey);
	const pendingDormantRecovery = inFlightRelayRecovery.get(dataDirKey);
	if (pendingDormantRecovery) {
		await pendingDormantRecovery.catch(() => {});
	}
	if (isShuttingDown()) {
		liveBootstrappedDataDirs.delete(dataDirKey);
		stopActivePluginManager();
		throw new Error('PluginsShuttingDown');
	}

	let pluginManager: PluginManager | null = null;
	let pluginStartupToken: object = {};
	let pluginScheduler: PluginSchedulerHost | null = null;
	let pluginSandboxHost: PluginSandboxHost | null = null;
	let pluginGroupingRegistry: PluginGroupingRegistry | null = null;
	let pluginBackgroundSupervisor: PluginBackgroundSupervisor | null = null;
	let pluginEventBus: PluginEventBusImpl | null = null;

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
			if (!session || typeof session !== 'object') throw new PluginAuthorityError('PLUGIN_DENIED');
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

	const pluginLifecycle = {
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
	};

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
			const mainWindow = getMainWindow();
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

	// Phase 1+2 host services backing the brokered verbs.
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
				require('./net-egress-guard') as typeof import('./net-egress-guard');
			resolvedPluginEgressGuard = createEgressGuard({
				// The app's own web/CLI server. Loopback + RFC1918 are already blocked by
				// IP classification; this is belt-and-suspenders for a public-bind setup.
				blockedPorts: () => {
					const p = getWebServer()?.getPort();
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
					getProcessManager(),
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
	const pluginNewTabSettings = () => ({
		defaultSaveToHistory: store.get('defaultSaveToHistory', true),
		defaultShowThinking: store.get('defaultShowThinking', 'off'),
	});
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
		const tab = createPluginAiTab({
			id: tabId,
			name,
			createdAt: now,
			settings: pluginNewTabSettings(),
		});
		const nextSession = {
			...session,
			aiTabs: [...(Array.isArray(session.aiTabs) ? session.aiTabs : []), tab],
			activeTabId: tabId,
			activeFileTabId: null,
			activeBrowserTabId: null,
			activeSketchTabId: null,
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
		activeSketchTabId: null,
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
		getNoteSessionActivated()?.(sessionId);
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
					activeSketchTabId: null,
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
			getSupervisor: getPianolaSupervisor,
			getNewTabSettings: pluginNewTabSettings,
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
		const win = getMainWindow();
		if (!win || win.isDestroyed() || !isWebContentsAvailable(win)) {
			throw new Error('agents.dispatch: no renderer available to run the agent');
		}
		win.webContents.send('remote:executeCommand', target.id, prompt, 'ai');
		return { dispatched: true, sessionId: target.id };
	};

	// Host-owned spawn binary allowlist (FC2 / phase-4 section 2). Ships EMPTY -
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
			getMainWindow()?.webContents.send('plugins:groupings-changed');
		} catch {
			// Renderer may be gone during shutdown; ignore.
		}
	});
	pluginGroupingRegistry = groupingRegistry;
	const runHeadlessAgent: HeadlessAgentRunner = createPluginHeadlessAgentRunner({
		getAgent: (agentId) =>
			(getLiveSessions() as SessionInfo[]).find((session) => session.id === agentId),
		detectAgent: async (type) => {
			const detected = await getAgentDetector()?.getAgent(type);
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
				require('../../cli/services/agent-spawner') as typeof import('../../cli/services/agent-spawner');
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
				readGroups: () => getGroupsStore().get('groups', []),
				readLinkedAgents: async () => getAgentLinkService()?.roster() ?? [],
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
		update: (agent: StoredSession) => StoredSession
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
	// it never delays creating the main BrowserWindow. Any dormant recovery for
	// this data directory has already settled above.
	const relayBaseDir = path.join(app.getPath('userData'), 'relay-conversations');
	if (!isShuttingDown() && (isEncoreFeatureEnabled(store, 'plugins') || existsSync(relayBaseDir))) {
		const liveRecovery = relayConversations
			.reconcileInterrupted()
			.catch(() => logger.warn('Relay receipts unavailable; continuity remains closed', 'Plugins'))
			.finally(() => {
				if (inFlightRelayRecovery.get(dataDirKey) === liveRecovery) {
					inFlightRelayRecovery.delete(dataDirKey);
				}
			});
		inFlightRelayRecovery.set(dataDirKey, liveRecovery);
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
		confirmation: new PluginConfirmationWindows(mainDir),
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
					getCueEngine()?.retryPendingPluginEvents();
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
			pushPluginEvent: (pluginId, event) => pluginSandboxHost?.pushEvent(pluginId, event) ?? false,
			// [UiCommandeer] WS-ui-command host bridge (round-trips to renderer command registry).
			runUiCommand: createRunUiCommand(getMainWindow),
			isHostViewsEnabled: arePluginHostViewsEnabled,
			getHostView: (pluginId, localId) => pluginHostViews.getDeclared(pluginId, localId),
			forwardHostView: (pluginId, operation, localId, blocks) => {
				if (operation === 'remove') return pluginHostViews.remove(pluginId, localId);
				return blocks === undefined ? false : pluginHostViews.update(pluginId, localId, blocks);
			},
			// ui.panelPost: resolve the caller's LOCAL panel id against its own
			// declarations (a foreign or already-namespaced id never matches), then
			// broadcast the validated, size-capped JSON to every renderer.
			getPanel: (pluginId, localId) =>
				pluginManager
					?.getContributions()
					.panels.find((p) => p.pluginId === pluginId && p.localId === localId) ?? null,
			panelPost: (pluginId, panelId, data) => {
				safeSend('plugins:panel-data', { pluginId, panelId, data });
			},
			// ui.openPanel/closePanel/togglePanel: pure show/hide signal for modal panel.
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
						getProcessManager,
						getAgentDetector,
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
			// separate unattended consent on TOP of the interactive allowlist grant.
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
			getCueEngine()?.retryPendingPluginEvents();
			pluginHostViews.sync();
			try {
				getMainWindow()?.webContents.send(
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
			const paths = consentSurfacePaths(mainDir);
			const opened = await openConsentWindow(offer, {
				parent: getMainWindow() ?? null,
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
	const handleRequestConsent = async (
		event: IpcMainInvokeEvent,
		pluginId: unknown
	): Promise<{ opened: true }> => {
		if (isShuttingDown()) throw new Error('PluginsShuttingDown');
		if (event.sender !== getMainWindow()?.webContents) throw new Error('UntrustedConsentRequester');
		requireEncoreFeature(store, 'plugins', 'PluginsDisabled');
		if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
			throw new Error('InvalidPluginId');
		}
		await consentMinter.requestConsent(pluginId);
		return { opened: true };
	};
	const handleConfirmConsent = async (event: IpcMainInvokeEvent, payload: unknown) => {
		if (isShuttingDown()) throw new Error('PluginsShuttingDown');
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
	};
	const handleCancelConsent = (): { ok: false; reason: 'cancelled' } => {
		closeConsentWindow();
		return { ok: false, reason: 'cancelled' as const };
	};
	const handleSetAgentAllowlist = async (
		event: IpcMainInvokeEvent,
		pluginId: unknown,
		agentIds: unknown
	) => {
		if (isShuttingDown()) throw new Error('PluginsShuttingDown');
		if (event.sender !== getMainWindow()?.webContents) {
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
	};

	const schedulerManager = pluginManager;
	pluginScheduler = new PluginSchedulerHost({
		isEnabled: () => isEncoreFeatureEnabled(store, 'plugins'),
		getTriggers: () => schedulerManager.getContributions().cueTriggers,
		notify: (trigger) => logger.toast(trigger.payload, `Plugin: ${trigger.pluginId}`),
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
			return evaluateScheduledDispatch(trigger.payload, {
				hasDispatchGrant: isPermitted(grants, 'agents:dispatch', trigger.agentId),
				trusted: rec?.signature?.status === 'trusted',
				hasUnattendedConsent: isPermittedUnattended(grants, 'agents:dispatch', trigger.agentId),
			});
		},
	});

	const stopToolAuthority = (): void => {
		const manager = pluginManager;
		const activeManager = getActivePluginManager();
		try {
			// Permanently detach ingress before any retirement callback can reenter.
			stopActivePluginManager();
		} finally {
			// Also retire a constructed manager that has not yet reached registration.
			if (manager && manager !== activeManager) manager.stopToolAuthority();
		}
	};

	const shutdown = (): void => {
		pluginStartupToken = {};
		closeConsentWindow();
		pluginManager?.stopWatching();
		pluginManager?.stopAllSandboxes();
		pluginBackgroundSupervisor?.stopAll();
		pluginScheduler?.stop();
	};

	// Fallback delegator ONLY for any in-flight community IPC call that entered a
	// lazy wrapper before `registerPluginsHandlers` replaced the channels below.
	const invokeCommunityChannel = async (
		channel: string,
		_event: IpcMainInvokeEvent,
		...args: unknown[]
	): Promise<unknown> => {
		if (isShuttingDown()) throw new Error('PluginsShuttingDown');
		if (!isEncoreFeatureEnabled(store, 'plugins')) throw new Error('PluginsDisabled');
		const manager = pluginManager!;
		const snapshotOf = (registry: ReturnType<PluginManager['getRegistry']>) => ({
			hostApiVersion: HOST_API_VERSION,
			plugins: registry.records,
		});
		switch (channel) {
			case 'plugins:list':
				return snapshotOf(manager.getRegistry());
			case 'plugins:set-enabled': {
				const [id, enabled] = args;
				if (typeof id !== 'string' || id.length === 0 || !PLUGIN_ID_PATTERN.test(id)) {
					throw new Error('InvalidPluginId');
				}
				if (typeof enabled !== 'boolean') throw new Error('InvalidEnabledFlag');
				if (enabled) {
					const record = manager.getRegistry().records.find((r) => r.id === id);
					const tier = record?.manifest?.tier ?? 0;
					if (tier >= 1 && !authStore.isEnabled(id)) throw new Error('PluginNotAuthorized');
				}
				const registry = await manager.setEnabled(id, enabled);
				if (!enabled) await manager.stopAndDrain(id);
				return snapshotOf(registry);
			}
			case 'plugins:install': {
				const [sourceDir] = args;
				if (typeof sourceDir !== 'string' || sourceDir.length === 0) {
					throw new Error('InvalidSourceDir');
				}
				return manager.install(sourceDir);
			}
			case 'plugins:update': {
				const [sourcePath, expectedId] = args;
				if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
					throw new Error('InvalidSourceDir');
				}
				if (
					expectedId !== undefined &&
					(typeof expectedId !== 'string' || !PLUGIN_ID_PATTERN.test(expectedId))
				) {
					throw new Error('InvalidPluginId');
				}
				return snapshotOf(await manager.update(sourcePath, expectedId));
			}
			case 'plugins:uninstall': {
				const [id] = args;
				if (typeof id !== 'string' || id.length === 0 || !PLUGIN_ID_PATTERN.test(id)) {
					throw new Error('InvalidPluginId');
				}
				const result = await manager.uninstall(id);
				authStore.uninstall(id);
				return result;
			}
			case 'plugins:contributions':
				return manager.getContributions();
			case 'plugins:get-grants': {
				const [id] = args;
				if (typeof id !== 'string' || id.length === 0 || !PLUGIN_ID_PATTERN.test(id)) {
					throw new Error('InvalidPluginId');
				}
				return {
					requested: manager.getRequestedPermissions(id) ?? [],
					granted: authStore.readGrants(id),
				};
			}
			case 'plugins:revoke-grants': {
				const [id] = args;
				if (typeof id !== 'string' || id.length === 0 || !PLUGIN_ID_PATTERN.test(id)) {
					throw new Error('InvalidPluginId');
				}
				authStore.revoke(id);
				await manager.setEnabled(id, false);
				await manager.stopAndDrain(id);
				return { requested: manager.getRequestedPermissions(id) ?? [], granted: [] };
			}
			case 'plugins:invoke-command': {
				const [commandId, commandArgs] = args;
				if (typeof commandId !== 'string' || commandId.length === 0) {
					throw new Error('InvalidCommandId');
				}
				return { dispatched: manager.invokeCommand(commandId, commandArgs) };
			}
			case 'plugins:invoke-tool': {
				const [toolId, toolArgs] = args;
				if (typeof toolId !== 'string' || toolId.length === 0) {
					throw new Error('InvalidToolId');
				}
				return { result: await manager.invokeTool(toolId, toolArgs) };
			}
			case 'plugins:get-activity':
				return sandboxHost.getActivity();
			case 'plugins:get-groupings':
				return groupingRegistry.snapshot();
			default:
				throw new Error(`Unknown plugin IPC channel: ${channel}`);
		}
	};

	// If app quit started while bootstrap or dormant recovery was in flight,
	// never open ingress, install Cue host, or swap IPC handlers; retire and
	// reject so waiting IPC callers never receive a retired runtime.
	if (isShuttingDown()) {
		liveBootstrappedDataDirs.delete(dataDirKey);
		stopToolAuthority();
		shutdown();
		throw new Error('PluginsShuttingDown');
	}

	// Install the Cue plugin host once authority is live so any pending
	// `plugin.event` trigger sources started before plugins were enabled
	// register immediately.
	configurePluginCueHost(primitiveEvents);

	// Expose the live manager + plugins-flag predicate to the web-server
	// message handlers (the MCP tool bridge).
	setActivePluginManager(pluginManager, () => isEncoreFeatureEnabled(store, 'plugins'));

	// Replace lazy boot placeholders with the real plugin IPC handlers.
	for (const channel of lazyIpcChannels) {
		ipcMain.removeHandler(channel);
	}
	registerPluginsHandlers({
		settingsStore: store,
		manager: pluginManager,
		sandboxHost,
		authStore,
		groupingRegistry,
	});
	ipcMain.handle('plugins:request-consent', handleRequestConsent);
	ipcMain.handle('plugins:confirm-consent', handleConfirmConsent);
	ipcMain.handle('plugins:cancel-consent', handleCancelConsent);
	ipcMain.handle('plugins:set-agent-allowlist', handleSetAgentAllowlist);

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

	return {
		pluginManager,
		sandboxHost,
		groupingRegistry,
		backgroundSupervisor,
		authStore,
		eventBus,
		scheduler: pluginScheduler,
		reconcile: pluginLifecycle.reconcile,
		stopAll: pluginLifecycle.stopAll,
		shutdown,
		stopToolAuthority,
		invokeCommunityChannel,
		handleRequestConsent,
		handleConfirmConsent,
		handleCancelConsent,
		handleSetAgentAllowlist,
	};
}

/**
 * Reconcile interrupted Relay conversations when plugins are currently disabled
 * but persisted relay state exists on disk from a prior session.
 *
 * Serialized per data directory with `bootstrapPlugins()` via
 * `inFlightRelayRecovery` and `liveBootstrappedDataDirs` so dormant recovery
 * never races the live runtime over the same Relay ledger.
 */
export function reconcileDormantRelayState(deps: {
	userDataPath: string;
	sessionsStore: Store<SessionsData>;
	claudeSessionOriginsStore: Store<ClaudeSessionOriginsData>;
	agentSessionOriginsStore: Store<AgentSessionOriginsData>;
	isShuttingDown?: () => boolean;
}): Promise<void> {
	const {
		userDataPath,
		sessionsStore,
		claudeSessionOriginsStore,
		agentSessionOriginsStore,
		isShuttingDown,
	} = deps;
	const dataDirKey = path.resolve(userDataPath);
	if (isShuttingDown?.() || liveBootstrappedDataDirs.has(dataDirKey)) {
		return Promise.resolve();
	}
	const existingRecovery = inFlightRelayRecovery.get(dataDirKey);
	if (existingRecovery) {
		return existingRecovery;
	}

	let recoveryPromise: Promise<void> = Promise.resolve();
	const relayBaseDir = path.join(userDataPath, 'relay-conversations');
	if (existsSync(relayBaseDir)) {
		const relayConversations = new RelayConversations({
			baseDir: relayBaseDir,
			getAgent: (id) => sessionsStore.get('sessions', []).find((agent) => agent.id === id),
			updateAgent: (agentId, update) => {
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
			},
			flush: flushPendingSessionWrites,
			run: async () => ({
				success: false,
				response: null,
				sessionId: null,
				error: 'PluginsDisabled',
			}),
			loadTranscript: async () => [],
		});
		recoveryPromise = relayConversations
			.reconcileInterrupted()
			.catch(() => logger.warn('Relay receipts unavailable; continuity remains closed', 'Plugins'))
			.finally(() => {
				if (inFlightRelayRecovery.get(dataDirKey) === recoveryPromise) {
					inFlightRelayRecovery.delete(dataDirKey);
				}
			});
		inFlightRelayRecovery.set(dataDirKey, recoveryPromise);
	}

	const bindingsDir = path.join(userDataPath, 'plugin-agent-sessions');
	if (!existsSync(bindingsDir)) return recoveryPromise;
	const pluginProviderSessions = new PluginAgentSessionBindings(bindingsDir);
	if (!pluginProviderSessions.hasBindings(RELAY_PLUGIN_ID)) return recoveryPromise;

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

	void (async () => {
		for (const agent of sessionsStore.get('sessions', []) as SessionInfo[]) {
			if (isShuttingDown?.() || liveBootstrappedDataDirs.has(dataDirKey)) return;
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
	})().catch((error) => logger.warn(`Relay origin backfill failed: ${String(error)}`, 'Migration'));
	return recoveryPromise;
}
