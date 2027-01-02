import { isGuardedTurn, prepareDrivenTurn } from '../../../pianola/pianola-driven-turn';
import { pianolaNewTabSpawns } from '../../../pianola/pianola-new-tab-dispatch';
import {
	acquireProviderSessionWriter,
	bindProviderSessionWriter,
} from '../../../utils/provider-session-writer';
import { migrationHoldsTurns } from '../../../../shared/maestro-lib/translation/session';
import { app, BrowserWindow } from 'electron';
import Store from 'electron-store';
import * as os from 'os';
import * as fsp from 'fs/promises';
import { realpathSync } from 'fs';
import * as path from 'path';
import { ProcessManager } from '../../../process-manager';
import { RESTART_COMMITTED_SPAWN_ERROR } from '../../../process-manager/constants';
import { AgentDetector } from '../../../agents';
import { checkBinaryExists, checkCustomPath } from '../../../agents/path-prober';
import { withOpenCodeUserDenyRules } from '../../../agents/opencode-config';
import { withEffortSupport } from '../../../agents/opencode-effort';
import { resolveMaestroCliScriptPath } from '../../../cue/cue-cli-executor';
import { hostCallerRuns } from '../../../agent-run/caller-identity';
import { getAutoRunStateTracker } from '../../../autorun/autorun-state-tracker';
import type { PluginToolRunProofFile } from '../../../plugins/plugin-tool-run-proof-file';
import { PluginAuthorityError } from '../../../plugins/plugin-authority';
import { generateUUID } from '../../../../shared/uuid';
import {
	pluginToolRunIdentity,
	createPluginRunProofFile,
	removePluginRunProofFile,
} from '../../../plugins/plugin-tool-run-identity';
import {
	getActivePluginManager,
	isPluginsFeatureEnabled,
} from '../../../plugins/plugin-manager-singleton';
import {
	buildMcpInjection,
	mcpInjectionProblem,
	mergeMcpInjectionArgs,
	MCP_CONFIG_BY_AGENT,
	pluginBridgeServerSpec,
	type NativeMcpConfigFacts,
} from '../../../../shared/plugins/mcp-agent-config';
import { parse as parseToml } from 'smol-toml';
import { resolveAgentOwnCommand } from '../../../../shared/maestro-lib/launch/agent-binary';
import {
	acpSpawnAudience,
	acpTurnFields,
	type SavedAcpAgent,
} from '../../../agents/acp-background-turn';
import { openAcpMcpServers } from '../../../agents/acp-mcp-servers';
import { presentDirectories } from '../../../../shared/maestro-lib/launch/cwd';
import type { InteractiveReplayController } from '../../../agents/claude-interactive-replay';
import type {
	NativeSessionLaunchScope,
	ProcessConfig as ProcessSpawnConfig,
} from '../../../process-manager/types';
import type { AgentConfigsData, StoredSession } from '../../../stores/types';
import { logger } from '../../../utils/logger';
import { errorText } from '../../../../shared/serializeError';
import { isRecord, nonEmptyString } from '../../../../shared/typeGuards';
import { readOpenCodeAgentArg } from '../../../../shared/opencodeAgentArg';
import { isWindows } from '../../../../shared/platformDetection';
import {
	applySystemPromptDelivery,
	redactSystemPromptArg,
} from '../../../utils/system-prompt-delivery';
import {
	buildAutoRunCallerEnv,
	buildCallerIdentityEnv,
	withoutCallerIdentityEnv,
	CALLER_RUN_PROOF_FILE_ENV_VAR,
} from '../../../../shared/agentDelegation';
import { grokLaunchArgsProblem, requestedPermissionMode } from '../../../process-manager/types';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { fingerprintGrokSpawnSelection } from '../../../../shared/grokSpawnSelection';
import { grokInstallationId, sha256Hex } from '../../../../shared/maestro-lib/grok/host-seams';
import {
	validateGrokNativeCommand,
	type GrokNativeCommandRefusal,
} from '../../../../shared/maestro-lib/grok/acp-turn';
import { GROK_ACP_PORT_SUPPORT } from '../../../../shared/maestro-lib/grok/route';
import { isEncoreFeatureEnabled } from '../../../../shared/encoreFeatureDefaults';
import {
	isWorkbenchNativeHarness,
	OMP_WORKBENCH_SETTINGS_KEY,
	resolveOmpWorkbenchSettings,
} from '../../../../shared/ompWorkbench';
import { QUERY_USER_ENV_VAR } from '../../../../shared/webLogin';
import { getActingUser } from '../../../web-server/auth/acting-user';
import { noteTurnActor } from '../../../web-server/auth/turn-attribution';
import { REGEX_AI_SUFFIX, REGEX_AI_TAB_ID } from '../../../constants';
import { addBreadcrumb, captureException } from '../../../utils/sentry';
import {
	DORMANT_PIANOLA_MESSAGE,
	isAgentDormant,
	isPianolaEnabled,
} from '../../../../shared/agentVisibility';
import { providerDisabledReason } from '../../../../shared/providerEncoreGate';
import { readSupervisorTargets } from '../../../pianola/pianola-store-main';
import { isWebContentsAvailable } from '../../../utils/safe-send';
import {
	buildAgentArgs,
	applyAgentConfigOverrides,
	getContextWindowValue,
	inheritedSpawnEnv,
} from '../../../utils/agent-args';
import { requireProcessManager, requireDependency } from '../../../utils/ipcHandler';
import { getPrompt } from '../../../prompt-manager';
import { getWindowsShellForAgentExecution } from '../../../process-manager/utils/shellEscape';
import { buildChildProcessEnv } from '../../../process-manager/utils/envBuilder';
import { awaitSynopsisWriters } from '../../../process-manager/utils/synopsisWriterGate';
import { probeClaudeSlashCommandsCached } from '../../../agents/claude-slash-command-probe';
import { buildExpandedEnv } from '../../../../shared/pathUtils';
import { observeGrokLaunchScope as observeSharedGrokLaunchScope } from '../../../../shared/agentAccountDir';
import type {
	NativeSessionBinding,
	ProviderSwitchTab,
} from '../../../../shared/maestro-lib/agents/providerSwap';
import { getProductionDataPath } from '../../../stores';
import { observePathRemote } from '../../../utils/remote-fs';
import { isExpectedSessionReadError } from '../../../utils/session-read-errors';
import { isExpectedRemoteError } from '../../../storage/remote-error-utils';
import type { SshRemoteConfig } from '../../../../shared/types';
import { MaestroSettings } from '../persistence';
import { getDefaultShell } from '../../../stores/defaults';
import { sanitizeClaudeTranscriptBeforeApiResume } from './claude-transcript-sanitize';
import { findOwningSessionRecord, resolveClaudeSpawnContext } from './resolve-claude-spawn-context';
import { resolveCodexSpawnTransport } from './resolve-codex-spawn-transport';
import {
	bindProjectKnowledge,
	projectKnowledgePrompt,
	readProjectKnowledge,
} from '../../../../shared/maestro-lib/translation/knowledge-binding';
import { resolveHarnessControlSpawnMode } from './resolve-harness-control-mode';
import {
	controlModeForTurn,
	nativeTransport,
	selectsOverAcpProtocol,
	buildNativeAcpBaseArgs,
	buildNativeRpcBaseArgs,
	isNativeOnlyProvider,
	nativeRpcProtocol,
} from '../../../../shared/maestro-lib/providers/native-control';
import {
	isMaestroPBinaryPath,
	mergeClaudeSpawnEnvLayers,
	type ClaudeSpawnEnvLayers,
} from '../../../agents/claudeSpawnCore';
import { resolveConfigDirKey } from '../../../stores/claudeUsageStore';
import { hasStandardApprovalChannel } from '../../../../shared/agentMetadata';
import { applyLocalInteractiveSpawnDecision } from './apply-local-interactive-spawn';
import { persistClaudeInteractiveMode } from './persist-claude-interactive-mode';
import { holdAwakeForTurn } from './spawn-turn';
import { wrapSpawnForSsh } from './wrap-spawn-for-ssh';
import {
	createSshRemoteStoreAdapter,
	resolveSshLaunchTarget,
} from '../../../utils/ssh-remote-resolver';
import { sshUnresolvedRemoteMessage } from '../../../utils/ssh-spawn-wrapper';
import {
	buildAgentLaunchPlan,
	type LaunchPermissionDecision,
	type AgentLaunchInput,
} from '../../../../shared/maestro-lib/launch/launch-plan';
import {
	resolvePromptDelivery,
	type PromptDelivery,
} from '../../../../shared/maestro-lib/launch/prompt-delivery';
import { newRemotePromptFileDestination } from '../../../utils/ssh-command-builder';
import {
	applySystemPromptDelivery as placeSystemPrompt,
	applyCopilotPreamble,
} from '../../../../shared/maestro-lib/turns/args';
import {
	cleanupSessionRelay,
	preparePermissionRelayArgs,
	prepareToolGuardArgs,
} from '../../../permission-relay';
import {
	primeOmpModelCatalog,
	computeOmpCatalogKey,
	buildOmpPrimeEnv,
} from '../../../agents/omp-model-catalog';
import type { SpawnProcessConfig } from './spawn-types';

const LOG_CONTEXT = '[ProcessManager]';

const pendingDesktopSpawns = new Map<string, Set<AbortController>>();

/** Whether this ordinary agent was chosen to judge questions for a watch list. */
function judgesForPianola(agentId: string): boolean {
	try {
		return readSupervisorTargets().some((target) => target.managerAgentId === agentId);
	} catch (error) {
		// An unreadable list is reported on its own page and must not stop an agent.
		logger.warn('Could not read the Pianola watch lists', LOG_CONTEXT, { error: String(error) });
		return false;
	}
}

/** Register a desktop launch before it waits, so Stop can cancel it. */
export function registerPendingDesktopSpawn(processId: string) {
	const controller = new AbortController();
	const pending = pendingDesktopSpawns.get(processId) ?? new Set<AbortController>();
	pending.add(controller);
	pendingDesktopSpawns.set(processId, pending);
	return {
		signal: controller.signal,
		release: () => {
			pending.delete(controller);
			if (!pending.size && pendingDesktopSpawns.get(processId) === pending)
				pendingDesktopSpawns.delete(processId);
		},
	};
}

/** Stop a desktop launch that is still waiting for preflight. */
export function cancelPendingDesktopSpawns(processId: string): boolean {
	const pending = pendingDesktopSpawns.get(processId);
	if (!pending?.size) return false;
	for (const controller of pending) controller.abort();
	return true;
}

export { RESTART_COMMITTED_SPAWN_ERROR } from '../../../process-manager/constants';

/** Dependencies injected into the `process:spawn` orchestration handler. */
export interface SpawnHandlerDependencies {
	assertQueueOwner?: () => void;
	isRestartCommitted?: () => boolean;
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
	getMainWindow: () => BrowserWindow | null;
	safeSend?: (channel: string, ...args: unknown[]) => void;
	sessionsStore: Store<{ sessions: unknown[] }>;
	interactiveReplayController?: InteractiveReplayController<ProcessSpawnConfig>;
}

/**
 * The full env a local Windows agent is spawned with, so PATH covers every
 * binary location.
 *
 * The expanded env carries every INHERITED variable, and custom vars are applied
 * after the global shell layer. An inherited copy of a key the global layer sets
 * would therefore beat it, which no other platform does (and which sent the
 * API-resume sanitizer, keyed off the global CLAUDE_CONFIG_DIR, to a different
 * transcript than claude used). Drop those inherited copies so the global value
 * wins. PATH stays expanded.
 */
function expandWindowsAgentEnv(
	customEnvVars: Record<string, string> | undefined,
	globalShellEnvVars: Record<string, string>
): Record<string, string> {
	const explicitKeys = new Set(Object.keys(customEnvVars ?? {}).map((k) => k.toUpperCase()));
	const globalKeys = new Set(Object.keys(globalShellEnvVars).map((k) => k.toUpperCase()));
	return Object.fromEntries(
		Object.entries(buildExpandedEnv(customEnvVars)).filter(([key, value]) => {
			if (value === undefined) return false;
			const upper = key.toUpperCase();
			return upper === 'PATH' || explicitKeys.has(upper) || !globalKeys.has(upper);
		})
	) as Record<string, string>;
}

/**
 * Orchestrate a full agent/terminal spawn: resolve Claude mode, build args,
 * apply config overrides, wrap SSH, and delegate to ProcessManager.spawn().
 */
export async function handleProcessSpawn(
	config: SpawnProcessConfig,
	deps: SpawnHandlerDependencies
) {
	const admissionGuard = pianolaNewTabSpawns.claim(
		config.sessionId,
		config.pianolaDispatchId,
		config.pianolaQueueItemId,
		config.transcriptBoundaryId
	);
	const proofCleanup: { release?: () => void; privatePrompt?: boolean; notStarted: boolean } = {
		notStarted: true,
	};
	const pending = registerPendingDesktopSpawn(config.sessionId);
	try {
		const manager = requireProcessManager(deps.getProcessManager);
		const records = () =>
			(deps.sessionsStore?.get('sessions', []) ?? []) as Array<{
				id: string;
				toolType?: string;
				aiTabs?: Array<{ id: string; agentSessionId?: string; relayConversation?: unknown }>;
			}>;
		const relayTab =
			config.toolType !== 'terminal'
				? records()
						.flatMap((agent) => (agent.aiTabs ?? []).map((tab) => ({ agentId: agent.id, tab })))
						.find(
							({ agentId, tab }) =>
								tab.relayConversation &&
								(config.sessionId === `${agentId}-ai-${tab.id}` ||
									(!!config.agentSessionId && tab.agentSessionId === config.agentSessionId))
						)
				: undefined;
		// The existing queue decides order. Reserve every desktop writer before any
		// awaits, including an unmarked conversation that Relay may adopt mid-turn.
		const resolveCurrentSessionId = relayTab
			? () => {
					const owner = records().find((agent) => agent.id === relayTab.agentId);
					if (!owner || (owner.toolType && owner.toolType !== config.toolType))
						throw new Error('Relay provider changed while waiting');
					return (
						owner.aiTabs?.find((tab) => tab.id === relayTab.tab.id)?.agentSessionId ??
						config.agentSessionId
					);
				}
			: undefined;
		let release = () => {};
		if (config.toolType !== 'terminal') {
			let requestedId = config.agentSessionId;
			for (;;) {
				// The helper may retry internally; track the identity it actually reserves.
				let protectedId = requestedId;
				release = await acquireProviderSessionWriter(
					config.toolType,
					config.sessionId,
					requestedId,
					pending.signal,
					resolveCurrentSessionId ? () => (protectedId = resolveCurrentSessionId()) : undefined
				);
				let currentId: string | undefined;
				try {
					if (pending.signal.aborted) throw new Error('Provider writer wait cancelled');
					currentId = resolveCurrentSessionId?.() ?? requestedId;
				} catch (error) {
					release();
					throw error;
				}
				if (currentId === protectedId) {
					requestedId = protectedId;
					break;
				}
				// The ID changed after acquisition resolved. Drop all stale keys before
				// reacquiring in the canonical order; binding alone does not wait.
				release();
				requestedId = currentId;
			}
			if (relayTab && requestedId) config = { ...config, agentSessionId: requestedId };
		}
		const onSessionId = (id: string, providerId: string) => {
			if (id === config.sessionId) bindProviderSessionWriter(id, providerId);
		};
		const onExit = (id: string, code?: number) => {
			if (id !== config.sessionId) return;
			// ExitHandler removes the old process before emitting exit. The
			// interactive replay may claim that same key; retain its writer and
			// provider-id binding until its final exit. Skipped/failed replay leaves
			// no replacement. Preflight cleanup calls this without an exit code and
			// must release unconditionally.
			const settle = () => {
				if (code !== undefined && manager.get(config.sessionId)) return;
				if (config.toolType !== 'terminal') {
					manager.off('exit', onExit);
					manager.off('session-id', onSessionId);
				}
				release();
			};
			queueMicrotask(() => {
				// The replay builds its config asynchronously (it awaits the transcript
				// sanitize), so decide only once it has spawned, been skipped, or failed.
				const replaying =
					code !== undefined
						? deps.interactiveReplayController?.replayInFlight(config.sessionId)
						: null;
				if (replaying) void replaying.then(settle);
				else settle();
			});
		};
		if (config.toolType !== 'terminal') {
			manager.on('exit', onExit);
			manager.on('session-id', onSessionId);
		}
		try {
			const result = await handleProcessSpawnImpl(
				config,
				deps,
				proofCleanup,
				pending.signal,
				admissionGuard
			);
			if (!result.success) cleanupSessionRelay(config.sessionId);
			if (!result.success || config.toolType === 'terminal') onExit(config.sessionId);
			return result;
		} catch (error) {
			onExit(config.sessionId);
			cleanupSessionRelay(config.sessionId);
			try {
				proofCleanup.release?.();
			} catch (cleanupError) {
				captureException(
					cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
					{ context: 'agent run proof cleanup', sessionId: config.sessionId }
				);
			}
			if (proofCleanup.privatePrompt) throw new Error('Private prompt-file launch failed.');
			throw error;
		}
	} finally {
		if (proofCleanup.notStarted) admissionGuard.notStarted();
		pending.release();
	}
}

async function handleProcessSpawnImpl(
	config: SpawnProcessConfig,
	deps: SpawnHandlerDependencies,
	proofCleanup: { release?: () => void; privatePrompt?: boolean; notStarted: boolean },
	signal: AbortSignal,
	admissionGuard: () => void
) {
	const callerSpawnGeneration = generateUUID();
	const {
		getProcessManager,
		getAgentDetector,
		agentConfigsStore,
		settingsStore,
		getMainWindow,
		safeSend,
	} = deps;

	// IPC records are mutable while discovery and preparation await. Retain this turn's
	// request, not references that a later settings or tab change can relabel.
	if (config.toolType === 'grok') config = structuredClone(config);
	// A queued command carries its enqueue-time configuration, including on a
	// fresh tab with no native binding. Check main's stores before discovery or
	// preparation; renderer equality cannot close the IPC handoff race.
	const grokSelectionProblem = () => {
		if (
			config.toolType !== 'grok' ||
			!Object.prototype.hasOwnProperty.call(config, 'expectedGrokSpawnSelection')
		)
			return undefined;
		const refusal =
			'Queued Grok command configuration is unavailable or changed. Requeue it with the intended settings.';
		const expected = config.expectedGrokSpawnSelection;
		if (typeof expected !== 'string' || !/^grok-spawn-selection-v1:[a-f0-9]{64}$/.test(expected))
			return refusal;
		const target = resolveSshLaunchTarget(
			createSshRemoteStoreAdapter(settingsStore),
			config.sessionSshRemoteConfig
		);
		if (target.kind === 'unresolved') return refusal;
		const actual = fingerprintGrokSpawnSelection(
			{
				providerConfig: agentConfigsStore.get('configs', {}).grok || {},
				shellEnvVars: settingsStore.get('shellEnvVars', {}),
				sshRemote: target.kind === 'remote' ? target.remote : null,
			},
			sha256Hex
		);
		return expected === actual ? undefined : refusal;
	};
	const refuseSpawn = (
		message: string,
		options?: {
			withError?: boolean;
			cleanup?: boolean;
			log?: [string, Record<string, unknown>];
		}
	) => {
		if (options?.log) logger.error(options.log[0], LOG_CONTEXT, options.log[1]);
		if (options?.cleanup) proofCleanup.release?.();
		reportSpawnRefusal(deps, config.sessionId, message);
		return options?.withError
			? { success: false as const, pid: 0, error: message }
			: { success: false as const, pid: 0 };
	};
	const refuseGrokSelection = (cleanup = false) => {
		const problem = grokSelectionProblem();
		return problem ? refuseSpawn(problem, { withError: true, cleanup }) : null;
	};
	const entryRefusal = refuseGrokSelection();
	if (entryRefusal) return entryRefusal;
	const grokOwner =
		config.toolType === 'grok' ? grokSpawnOwner(config, deps.sessionsStore) : undefined;
	const retainedBinding = grokOwner?.binding;
	if (config.toolType === 'grok' && config.agentSessionId && !retainedBinding) {
		return refuseSpawn(
			'Grok resume has no retained native ownership. Reopen it from scoped native history.',
			{ withError: true }
		);
	}
	const processManager = requireProcessManager(getProcessManager);
	// A native command rides this request and is checked before discovery or
	// preparation; every refusal here is final, never an ordinary prompt.
	const nativeCommandProblem = grokNativeCommandRequestProblem(config);
	if (nativeCommandProblem) {
		return refuseSpawn(
			`Native Grok command refused (native-command-${nativeCommandProblem}). Nothing was started.`,
			{ withError: true }
		);
	}
	const agentDetector = requireDependency(getAgentDetector, 'Agent detector');
	const getStoredSessions = () =>
		deps.sessionsStore.get('sessions', []) as Array<
			SavedAcpAgent & {
				projectKnowledge?: unknown;
				isPianola?: boolean;
				providerMigration?: import('../../../../shared/maestro-lib/translation/types').ProviderMigrationState;
				aiTabs?: Array<{ id?: string; agentSessionId?: string | null }>;
			}
		>;
	const migrationAgentId = config.sessionId.replace(/-ai(?:-.+)?$/, '');
	const migrationAgent = getStoredSessions().find((s) => s.id === migrationAgentId);
	// A dormant agent (Pianola with its Encore flag off) never runs: it stays in
	// the store only so turning the feature back on restores it.
	const encoreFeatures = settingsStore.get('encoreFeatures');
	if (isAgentDormant(migrationAgent, encoreFeatures)) {
		throw new Error(DORMANT_PIANOLA_MESSAGE);
	}
	// The agent stays listed while its provider's Encore Feature is off, so say why it will not run.
	const providerOff = providerDisabledReason(config.toolType, encoreFeatures);
	if (providerOff) return refuseSpawn(providerOff, { withError: true });
	if (config.toolType !== 'terminal' && migrationHoldsTurns(migrationAgent?.providerMigration)) {
		throw new Error(
			'Provider migration is pending; the next turn remains queued until migration settles'
		);
	}

	// Get agent definition to access config options and argument builders
	const agent = await agentDetector.getAgent(config.toolType);
	signal.throwIfAborted();
	const discoveryRefusal = refuseGrokSelection();
	if (discoveryRefusal) return discoveryRefusal;
	proofCleanup.privatePrompt = !!agent?.promptFile;
	if (
		agent?.promptFile &&
		(agent.requiresPty || config.toolType === 'opencode' || config.toolType === 'codex')
	) {
		return refuseSpawn(
			'Prompt-file delivery is unavailable on this transport. Nothing was started.'
		);
	}
	let invalidLocalCustomPath = false;
	if (isNativeOnlyProvider(config.toolType) && !config.sessionSshRemoteConfig?.enabled) {
		// The agent's own command is the only program there is, found or not.
		const command = await resolveAgentOwnCommand(config.sessionCustomPath ?? '');
		signal.throwIfAborted();
		config = { ...config, command, sessionCustomPath: command || undefined };
	} else if (config.sessionCustomPath && !config.sessionSshRemoteConfig?.enabled) {
		const requestedCustomPath = config.sessionCustomPath;
		const detection = await checkCustomPath(requestedCustomPath);
		signal.throwIfAborted();
		if (detection.exists && detection.path) {
			config = { ...config, sessionCustomPath: detection.path };
			if (detection.path !== requestedCustomPath) {
				logger.info(`Resolved updated local custom path for ${config.toolType}`, LOG_CONTEXT, {
					requestedCustomPath,
					resolvedCustomPath: detection.path,
				});
			}
		} else {
			invalidLocalCustomPath = true;
			config = { ...config, sessionCustomPath: undefined };
			logger.warn(`Ignoring invalid local custom path for ${config.toolType}`, LOG_CONTEXT, {
				requestedCustomPath,
				fallbackPath: agent?.path || config.command,
			});
		}
	}
	// Grok refuses every grant, present or not, so its request goes to the planner as it came.
	if (config.sessionAdditionalDirectories?.length && config.toolType !== 'grok') {
		if (!config.sessionSshRemoteConfig?.enabled) {
			config = {
				...config,
				sessionAdditionalDirectories: presentDirectories(config.sessionAdditionalDirectories),
			};
		}
	}
	const pathRefusal = refuseGrokSelection();
	if (pathRefusal) return pathRefusal;
	// Use INFO level on Windows for better visibility in logs

	const logFn = isWindows() ? logger.info.bind(logger) : logger.debug.bind(logger);
	logFn(`Spawn config received`, LOG_CONTEXT, {
		platform: process.platform,
		configToolType: config.toolType,
		configCommand: config.command,
		agentId: agent?.id,
		agentCommand: agent?.command,
		agentPath: agent?.path,
		agentPathExtension: agent?.path ? path.extname(agent.path) : 'none',
		hasAgentSessionId: !!config.agentSessionId,
		hasPrompt: !!config.prompt,
		promptLength: config.prompt?.length,
		// On Windows, show prompt preview to help debug truncation issues
		promptPreview:
			config.prompt && isWindows() && !agent?.promptFile
				? {
						first50: config.prompt.substring(0, 50),
						last50: config.prompt.substring(Math.max(0, config.prompt.length - 50)),
						containsHash: config.prompt.includes('#'),
						containsNewline: config.prompt.includes('\n'),
					}
				: undefined,
		// SSH remote config logging
		hasSessionSshRemoteConfig: !!config.sessionSshRemoteConfig,
		sessionSshRemoteConfig: config.sessionSshRemoteConfig
			? {
					enabled: config.sessionSshRemoteConfig.enabled,
					remoteId: config.sessionSshRemoteConfig.remoteId,
					hasWorkingDirOverride: !!config.sessionSshRemoteConfig.workingDirOverride,
				}
			: null,
	});

	// An SSH remote that was deleted or disabled is refused by the launch plan
	// below, before anything with a side effect. resolveClaudeSpawnContext
	// persists nothing and skips the remote probe and the transcript sanitizer
	// for such a spawn, so running it first is safe.

	// Env layers the spawned process receives beyond its own custom vars:
	// the provider-level config (`agentConfigValues.customEnvVars`) and the
	// global Shell Configuration vars. Read once here because the Claude
	// config-dir lookups in resolveClaudeSpawnContext (spawn-mode resolution
	// and the API-resume sanitizer) must see the same env the child will, and
	// both layers are applied again at spawn further down.
	const allConfigs = agentConfigsStore.get('configs', {});
	const agentConfigValues = structuredClone(allConfigs[config.toolType] || {});
	const globalShellEnvVars = structuredClone(settingsStore.get('shellEnvVars', {})) as Record<
		string,
		string
	>;
	const claudeEnvLayers: ClaudeSpawnEnvLayers = {
		agentDefaultEnvVars: agent?.defaultEnvVars,
		globalShellEnvVars,
		agentCustomEnvVars: agentConfigValues.customEnvVars as Record<string, string> | undefined,
		sessionCustomEnvVars: config.sessionCustomEnvVars,
	};

	const claudeContext = await resolveClaudeSpawnContext(config, agent, {
		sessionsStore: deps.sessionsStore,
		settingsStore,
		envLayers: claudeEnvLayers,
	});
	signal.throwIfAborted();
	const contextRefusal = refuseGrokSelection();
	if (contextRefusal) return contextRefusal;
	const {
		baseSessionId,
		claudeResolvedMode,
		resolvedMaestroPBinPath,
		resolvedConfigDirKey,
		isClaudeCode,
		isSshEnabled,
	} = claudeContext;
	// Read from the saved record, like the Codex transport below. A utility turn
	// on another provider is not the agent, so it gets none.
	const knowledgeAgent = getStoredSessions().find((session) => session?.id === baseSessionId);
	const projectKnowledge =
		knowledgeAgent?.toolType === config.toolType && !isSshEnabled
			? readProjectKnowledge(knowledgeAgent.projectKnowledge)
			: undefined;
	const codexTransport = resolveCodexSpawnTransport(config, baseSessionId, deps.sessionsStore);
	const ompWorkbenchEnabled = isEncoreFeatureEnabled(deps.settingsStore, 'ompWorkbench');
	const ompWorkbenchSettings = ompWorkbenchEnabled
		? resolveOmpWorkbenchSettings(deps.settingsStore.get(OMP_WORKBENCH_SETTINGS_KEY))
		: null;
	let harnessControlMode = resolveHarnessControlSpawnMode(
		config,
		baseSessionId,
		deps.sessionsStore,
		config.sessionId
	);
	const effectivePermissionMode =
		config.permissionMode ?? (config.readOnlyMode === true ? 'readonly' : undefined);
	const isReadOnly = effectivePermissionMode === 'readonly';
	const isLocalWorkbenchNative =
		ompWorkbenchEnabled && isWorkbenchNativeHarness(agent?.id) && !isSshEnabled;
	if (isLocalWorkbenchNative && ompWorkbenchSettings?.autoNativeOmp) {
		harnessControlMode = 'native';
	}
	// A Read-Only turn keeps the CLI where that launch holds the write fence, whatever
	// the agent or the Workbench chose.
	harnessControlMode = controlModeForTurn(config.toolType, harnessControlMode, isReadOnly);
	config = prepareDrivenTurn(config, { native: harnessControlMode === 'native' });
	const drivenEffectivePermissionMode =
		config.permissionMode ?? (config.readOnlyMode === true ? 'readonly' : undefined);
	const ompWorkbenchWarmRpc =
		isLocalWorkbenchNative &&
		ompWorkbenchSettings?.warmRpc === true &&
		harnessControlMode === 'native';
	const ompWorkbenchLeanWrapper =
		isLocalWorkbenchNative &&
		ompWorkbenchSettings?.leanInteractiveWrapper === true &&
		config.querySource === 'user';

	const buildArgsInput = {
		baseArgs: config.args,
		prompt: config.prompt,
		forceBatchMode:
			!!agent?.promptFile &&
			(config.prompt !== undefined || (!config.agentSessionId && !!config.appendSystemPrompt)),
		cwd: config.cwd,
		readOnlyMode: config.readOnlyMode,
		modelId: config.modelId,
		yoloMode: config.yoloMode,
		permissionMode: config.permissionMode,
		agentSessionId: config.agentSessionId,
		additionalDirectories: config.sessionAdditionalDirectories,
	};

	// Agent config options and session overrides (session-level wins). Read once:
	// a quota replay may run minutes later and has to be the turn the user sent,
	// not one built from settings they changed since.
	// `agentBinary` is the binary before any TUI, shell or SSH transform further down.
	const agentBinary =
		config.sessionCustomPath ||
		(invalidLocalCustomPath ? agent?.path : undefined) ||
		config.command;
	const overrideInput = await withEffortSupport(
		config.toolType,
		{ command: agentBinary, remote: isSshEnabled },
		{
			agentConfigValues,
			sessionCustomModel: config.sessionCustomModel,
			sessionCustomEffort: config.sessionCustomEffort,
			sessionCustomArgs: config.sessionCustomArgs,
			sessionCustomEnvVars: config.sessionCustomEnvVars,
			sessionCyberAccessProgram: config.sessionCyberAccessProgram,
			readOnlyMode: isReadOnly,
			inheritedEnv: inheritedSpawnEnv({ remote: isSshEnabled, globalShellEnvVars }),
		}
	);
	signal.throwIfAborted();
	const configResolution = applyAgentConfigOverrides(
		agent,
		buildAgentArgs(agent, buildArgsInput),
		overrideInput
	);
	let finalArgs = configResolution.args;
	const nativeAcpBaseArgs =
		harnessControlMode === 'native' && agent
			? buildNativeAcpBaseArgs(
					agent,
					drivenEffectivePermissionMode,
					config.sessionAdditionalDirectories?.map((dir) => dir.path)
				)
			: null;
	const choosesOverAcp = !!nativeAcpBaseArgs && selectsOverAcpProtocol(config.toolType);
	const nativeAcpArgs = nativeAcpBaseArgs
		? choosesOverAcp
			? nativeAcpBaseArgs
			: applyAgentConfigOverrides(agent, nativeAcpBaseArgs, overrideInput).args
		: undefined;
	// OpenCode's own agent ("build", "plan", a plugin's) is its session mode over ACP.
	const acpModeId =
		choosesOverAcp && config.toolType === 'opencode'
			? readOpenCodeAgentArg(
					config.sessionCustomArgs ?? nonEmptyString(agentConfigValues.customArgs)
				) || undefined
			: undefined;
	const nativeRpcProtocolId =
		(harnessControlMode === 'native' && agent ? nativeRpcProtocol(agent.id) : null) ?? undefined;
	const nativeRpcBaseArgs =
		nativeRpcProtocolId && agent
			? buildNativeRpcBaseArgs(agent, drivenEffectivePermissionMode)
			: null;
	let nativeRpcArgs = nativeRpcBaseArgs
		? applyAgentConfigOverrides(agent, nativeRpcBaseArgs, overrideInput).args
		: undefined;

	if (configResolution.modelSource === 'session' && config.sessionCustomModel) {
		logger.debug(`Using session-level model for ${config.toolType}`, LOG_CONTEXT, {
			model: config.sessionCustomModel,
		});
	}

	if (configResolution.customArgsSource !== 'none') {
		logger.debug(
			`Appending custom args for ${config.toolType} (${configResolution.customArgsSource}-level)`,
			LOG_CONTEXT
		);
	}

	// Settings -> Environment (`globalShellEnvVars`, read above before
	// resolveClaudeSpawnContext). Loaded for every process type: terminals get it
	// through buildPtyTerminalEnv(), agents through the launch plan below.

	// ========================================================================
	// Launch plan (shared with Cue and the CLI): where this agent runs and the
	// env vars Maestro sets on it:
	//   provider defaults < (agent's own ?? provider-level) < read-only overrides.
	// The global Settings vars are not in that record. For a local process they
	// are handed to the process manager separately (`shellEnvVars`), which
	// applies them BENEATH it. For an SSH remote, `wrapSpawnForSsh` merges them
	// beneath the record into the remote environment, as `rc` does.
	// Planned BEFORE anything with a side effect (MCP temp dirs, the permission
	// relay, system prompt files), so an SSH remote that cannot be resolved fails
	// the spawn up front instead of silently running the agent on this machine.
	// The prompt delivery the plan reports is decided again at spawn time from
	// the FINAL prompt (system prompt and preambles folded in), with the same
	// shared function.
	// ========================================================================
	let effectiveCustomEnvVars: Record<string, string> | undefined;
	let launchPermission: LaunchPermissionDecision | undefined;
	let launchInput: AgentLaunchInput | undefined;
	let plannedFile: Extract<PromptDelivery, { via: 'file' }> | undefined;
	let plannedTarget: string | undefined;
	let promptRemote: SshRemoteConfig | undefined;
	let grokLaunchRemote: SshRemoteConfig | undefined;
	let copilotPreamble: string | undefined;
	if (agent?.id === 'copilot-cli') {
		try {
			copilotPreamble = getPrompt('copilot-preamble');
		} catch {
			logger.debug('copilot-preamble unavailable; skipping injection', LOG_CONTEXT);
		}
	}
	// Predict the same composition without creating the legacy Windows system
	// file. The early plan snapshots knowledge and bytes; final planning below
	// must reproduce them at this attempt's single owned destination.
	const placed = agent?.promptFile
		? placeSystemPrompt({
				args: finalArgs,
				prompt: config.prompt,
				systemPrompt: config.appendSystemPrompt,
				supportsAppendSystemPrompt: !!agent.capabilities?.supportsAppendSystemPrompt,
				isResume: !!config.agentSessionId,
				sshRemote: !!config.sessionSshRemoteConfig?.enabled,
			})
		: undefined;
	if (config.toolType !== 'terminal') {
		launchInput = {
			surface: 'desktop',
			agent: agent ?? undefined,
			command: config.sessionCustomPath || agent?.path || config.command,
			remoteCommand: config.sessionCustomPath,
			args: placed?.args ?? finalArgs,
			cwd: config.cwd,
			// Keep typed grants for planner validation even without a native arg builder.
			// The final file replan below retains them through this captured input.
			additionalDirectories: config.sessionAdditionalDirectories,
			projectKnowledge,
			prompt: placed
				? applyCopilotPreamble(agent?.id ?? config.toolType, placed.prompt, copilotPreamble)
				: config.prompt,
			promptFileDestination:
				agent?.promptFile &&
				config.sessionSshRemoteConfig?.enabled &&
				config.sessionSshRemoteConfig.remoteId
					? newRemotePromptFileDestination(
							config.sessionSshRemoteConfig.remoteId,
							agent.promptFile.format
						)
					: undefined,
			hasImages: !!config.images?.length,
			globalShellEnvVars,
			agentCustomEnvVars: agentConfigValues.customEnvVars as Record<string, string> | undefined,
			sessionCustomEnvVars: config.sessionCustomEnvVars,
			readOnlyMode: isReadOnly,
			permissionMode: requestedPermissionMode(config),
			sshRemoteConfig: config.sessionSshRemoteConfig,
			sshStore: createSshRemoteStoreAdapter(settingsStore),
		};
		const planResult = buildAgentLaunchPlan(launchInput);
		if (!planResult.ok) {
			const PLAN_REFUSAL_LOGS: Partial<Record<string, string>> = {
				'grok-model-effort-refused': 'Grok model/effort selection refused; not spawning',
				'grok-directory-grants-refused': 'Grok directory-grant configuration refused; not spawning',
				'prompt-delivery-refused': 'Prompt delivery refused; not spawning',
			};
			const refusalLog = PLAN_REFUSAL_LOGS[planResult.reason];
			return refuseSpawn(planResult.error, {
				withError: true,
				log: refusalLog
					? [
							refusalLog,
							{ sessionId: config.sessionId, toolType: config.toolType, reason: planResult.reason },
						]
					: [
							'SSH remote could not be resolved; not spawning',
							{
								sessionId: config.sessionId,
								remoteId: config.sessionSshRemoteConfig?.remoteId,
								reason: planResult.reason,
							},
						],
			});
		}
		if (config.toolType === 'grok' && planResult.plan.target.kind === 'remote') {
			grokLaunchRemote = structuredClone(planResult.plan.target.remote);
		}
		effectiveCustomEnvVars = planResult.plan.envVars;
		launchPermission = planResult.plan.permission;
		if (planResult.plan.prompt.via === 'file') {
			plannedFile = planResult.plan.prompt;
			plannedTarget = canonicalJson(planResult.plan.target);
			if (planResult.plan.target.kind === 'remote')
				promptRemote = structuredClone(planResult.plan.target.remote);
		}
	} else {
		effectiveCustomEnvVars = configResolution.effectiveCustomEnvVars;
	}

	const preparationRefusal = refuseGrokSelection();
	if (preparationRefusal) return preparationRefusal;
	// Keep the user's own OpenCode deny rules in force (#2265): Maestro's blanket
	// auto-approve would otherwise override every deny in their opencode.json.
	// Local only: an SSH spawn's OpenCode reads the remote host's config.
	if (
		config.toolType === 'opencode' &&
		effectiveCustomEnvVars &&
		!config.sessionSshRemoteConfig?.enabled
	) {
		effectiveCustomEnvVars = await withOpenCodeUserDenyRules(
			effectiveCustomEnvVars,
			config.cwd,
			globalShellEnvVars
		);
	}
	if (configResolution.customEnvSource !== 'none' && effectiveCustomEnvVars) {
		logger.debug(
			`Custom env vars configured for ${config.toolType} (${configResolution.customEnvSource}-level)`,
			LOG_CONTEXT,
			{ keys: Object.keys(effectiveCustomEnvVars) }
		);
	}

	const callerAgentExists = () =>
		getStoredSessions().some((session) => session?.id === baseSessionId);
	const isPianolaSession =
		isPianolaEnabled(encoreFeatures) &&
		getStoredSessions().some((s) => s?.id === baseSessionId && s?.isPianola === true);
	if (isPianolaSession) {
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			MAESTRO_CLI_JS: resolveMaestroCliScriptPath(),
			MAESTRO_AGENT_ID: baseSessionId,
		};
	} else if (isPianolaEnabled(encoreFeatures) && judgesForPianola(baseSessionId)) {
		// The question handed to it names this path as the way to reply.
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			MAESTRO_CLI_JS: resolveMaestroCliScriptPath(),
		};
	}

	const callerTabId = config.tabId ?? config.sessionId.match(REGEX_AI_TAB_ID)?.[1];
	const isChatTabTurn = !!callerTabId && config.sessionId === `${baseSessionId}-ai-${callerTabId}`;
	// An `acp` agent may hold a conversation only while its process lives, so a chat tab
	// keeps one. Auto Run, synopsis and forced-parallel turns get a process of their own.
	const persistentNativeProcess = isNativeOnlyProvider(config.toolType) && isChatTabTurn;
	if (config.toolType !== 'terminal') {
		// Kept for a dispatch from a CLI too old to send the run id beside
		// `--notify-on-complete`: main still hands that result to the run.
		const taskRunId = config.querySource === 'auto' ? config.autoRunId?.trim() : undefined;
		if (taskRunId) getAutoRunStateTracker().noteTaskRunId(baseSessionId, taskRunId);
		effectiveCustomEnvVars = {
			...(effectiveCustomEnvVars || {}),
			...buildCallerIdentityEnv(baseSessionId, callerTabId),
			...(config.querySource === 'auto' ? buildAutoRunCallerEnv(config.autoRunId) : {}),
		};

		const actingUser = getActingUser();
		noteTurnActor(baseSessionId, config.tabId, actingUser);
		if (actingUser) {
			effectiveCustomEnvVars = {
				...effectiveCustomEnvVars,
				[QUERY_USER_ENV_VAR]: actingUser.username,
			};
		}
	}

	// Host caller proofs and optional plugin proofs share exact-process cleanup.
	// Their registries and authority stay separate, including with Plugins off.
	let pluginRunToken: string | undefined;
	let pluginRunProofFile: string | undefined;
	// The per-spawn directory holding an owned MCP config file. It lives as long
	// as the process (a native CLI may re-read its config mid-run) and goes with
	// the run proof on exit, stop, spawn failure or an early refusal.
	let mcpTmpDir: string | undefined;
	let callerRunProof: PluginToolRunProofFile | undefined;
	let spawnReturned = false;
	const exitListener: { current?: (sessionId: string) => void } = {};
	const cleanupRunProofs = (): void => {
		const callerProof = callerRunProof;
		callerRunProof = undefined;
		signal.removeEventListener('abort', cleanupRunProofs);
		const token = pluginRunToken;
		const file = pluginRunProofFile;
		const ownedMcpDir = mcpTmpDir;
		pluginRunToken = undefined;
		pluginRunProofFile = undefined;
		mcpTmpDir = undefined;
		if (ownedMcpDir) {
			fsp.rm(ownedMcpDir, { recursive: true, force: true }).catch((err: unknown) => {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
					captureException(err instanceof Error ? err : new Error(String(err)), {
						context: 'mcp config temp dir cleanup',
						dir: ownedMcpDir,
					});
				}
			});
		}
		if (exitListener.current) processManager.off('exit', exitListener.current);
		if (token) pluginToolRunIdentity.revoke(token);
		callerProof?.dispose();
		if (file) {
			try {
				removePluginRunProofFile(file);
			} catch (error) {
				logger.warn('Could not remove plugin run proof file', LOG_CONTEXT, {
					error: String(error),
				});
			}
		}
	};
	proofCleanup.release = cleanupRunProofs;
	// Clear inherited/configured delivery paths. Only this host may issue one,
	// and an SSH process cannot use a local private file or localhost bridge.
	effectiveCustomEnvVars = { ...effectiveCustomEnvVars, [CALLER_RUN_PROOF_FILE_ENV_VAR]: '' };
	const issueCallerRunProof = (
		authority: Parameters<typeof hostCallerRuns.issue>[1]
	): PluginToolRunProofFile | undefined => {
		if (!isChatTabTurn || isSshEnabled || !callerAgentExists()) return undefined;
		try {
			return hostCallerRuns.issue(
				{ agentId: baseSessionId, tabId: callerTabId, spawnGeneration: callerSpawnGeneration },
				authority,
				app.getPath('userData')
			);
		} catch (error) {
			if (!(error instanceof PluginAuthorityError)) throw error;
			// Unsupported private storage leaves a normal human turn unverified
			// for admission. Never substitute env IDs or expose a raw path/error.
			logger.warn('Caller run identity unavailable', LOG_CONTEXT);
			return undefined;
		}
	};
	// A process that outlives the turn needs a proof that does too. Without one the host
	// would take its `maestro-cli` calls for a person's. The process owner asks for it at
	// launch and revokes it when the process ends. Turns of any source share the process,
	// so none of them counts as attended.
	const issueProcessCallerProof = persistentNativeProcess
		? () =>
				issueCallerRunProof({
					signal: new AbortController().signal,
					unattended: true,
					assertActive: () => {
						if (!callerAgentExists()) throw new Error('CallerRunUnavailable');
					},
				})
		: undefined;
	if (config.toolType !== 'terminal' && !persistentNativeProcess) {
		callerRunProof = issueCallerRunProof({
			signal,
			unattended: config.querySource !== 'user',
			assertActive: () => {
				if (
					!callerAgentExists() ||
					(spawnReturned &&
						(!callerProcess || processManager.get(config.sessionId) !== callerProcess))
				)
					throw new Error('CallerRunUnavailable');
			},
		});
		if (callerRunProof) {
			effectiveCustomEnvVars[CALLER_RUN_PROOF_FILE_ENV_VAR] = callerRunProof.runTokenFile;
			signal.addEventListener('abort', cleanupRunProofs, { once: true });
		}
	}
	// MCP plugin tools remain gated separately. Only verified local provider
	// configs can reach the localhost bridge; SSH and maestro-p are skipped.
	const mcpCap = MCP_CONFIG_BY_AGENT[config.toolType];
	// One pure admission rule (`mcpInjectionProblem`; the CLI and Cue spawners
	// still gate on `verified` alone, which refuses Grok the same way): unverified or
	// version-unqualified strategies, remote targets and a user-owned config
	// path all mean no injection. No version is observed before the spawn, so a
	// version-bound strategy (grok) is never injected here until it is qualified.
	const mcpContext = {
		remote: !!config.sessionSshRemoteConfig?.enabled,
		version: null,
		env: { ...process.env, ...(effectiveCustomEnvVars || {}) },
	};
	let mcpProblem = mcpInjectionProblem(mcpCap, mcpContext);
	// An overlay joins the native configuration: read the user's disabled servers
	// and the project servers that would shadow the bridge only when that is the
	// one remaining question, so a refused spawn never touches the user's files.
	if (mcpProblem === 'native-config-unread') {
		const nativeConfig = await readGrokNativeMcpConfigFacts(mcpContext.env, config.cwd);
		mcpProblem = mcpInjectionProblem(mcpCap, { ...mcpContext, nativeConfig });
	}
	if (
		mcpCap &&
		!mcpProblem &&
		isPluginsFeatureEnabled() &&
		// Skip the electron-as-node interactive path (claude maestro-p): there
		// argv[0] is a script path, so prepending global flags ahead of it would
		// make Node reject the launch. API-mode/codex spawn the agent binary
		// directly, where leading flags are valid.
		!(claudeResolvedMode === 'interactive' && resolvedMaestroPBinPath)
	) {
		const mcpTools = getActivePluginManager()?.getContributions().tools ?? [];
		if (mcpTools.length > 0 && callerAgentExists()) {
			pluginRunToken = pluginToolRunIdentity.issue(
				baseSessionId,
				undefined,
				undefined,
				config.querySource !== 'user'
			);
			try {
				pluginRunProofFile = createPluginRunProofFile(pluginRunToken);
			} catch (error) {
				cleanupRunProofs();
				throw error;
			}
			const mcpSpec = pluginBridgeServerSpec({
				execPath: process.execPath,
				cliScriptPath: resolveMaestroCliScriptPath(),
				runProofFile: pluginRunProofFile,
				hostEnv: process.env,
				tabId: baseSessionId,
			});
			// Cheap pure pre-build to learn whether this strategy needs temp
			// files; only then allocate a unique per-spawn dir (so concurrent
			// spawns never share/clobber a config) and rebuild with real paths.
			let mcpInjection = buildMcpInjection(mcpCap, mcpSpec, {
				tmpDir: os.tmpdir(),
				join: path.join,
			});
			if (mcpInjection.files.length > 0) {
				try {
					mcpTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'maestro-mcp-'));
					mcpInjection = buildMcpInjection(mcpCap, mcpSpec, {
						tmpDir: mcpTmpDir,
						join: path.join,
					});
					for (const file of mcpInjection.files) {
						await fsp.writeFile(file.path, file.content, { encoding: 'utf-8', mode: 0o600 });
					}
				} catch (error) {
					cleanupRunProofs();
					throw error;
				}
			}
			finalArgs = mergeMcpInjectionArgs(mcpCap, finalArgs, mcpInjection.globalArgs);
			effectiveCustomEnvVars = {
				...(effectiveCustomEnvVars || {}),
				...mcpInjection.env,
			};
			logger.debug(
				`[Plugins] MCP tool bridge enabled for ${config.toolType} (${mcpTools.length} tools)`,
				LOG_CONTEXT
			);
		}
	}

	// ========================================================================
	// Standard permission mode (Claude Code): route tool permission prompts
	// through the Maestro relay. The relay injects `--permission-prompt-tool` +
	// `--mcp-config` pointing at a stdio bridge that dials Maestro's loopback
	// socket for a user decision. On the API/print path claude calls the tool
	// itself; without it, claude refuses every non-allowed tool call. On the
	// TUI path claude ignores the flag and shows its own prompt, which nobody
	// at the terminal answers: maestro-p calls the same tool and answers the
	// prompt with the decision (src/maestro-p/permission-tool.ts), and without
	// the flag it bypasses permissions, so a Standard-mode turn would run every
	// tool unasked. Not applicable to full/read-only modes or non-claude agents.
	// ========================================================================
	const needsPermissionRelay =
		harnessControlMode !== 'native' && isClaudeCode && config.permissionMode === 'standard';
	// A relay token is bound to a single spawn, so each spawn prepares its own.
	const preparePermissionRelay = () =>
		preparePermissionRelayArgs({
			sessionId: config.sessionId,
			tabId: config.tabId,
			userDataDir: app.getPath('userData'),
			execPath: process.execPath,
		});
	const relayFailedMessage =
		'Could not start the permission relay for Standard mode. ' +
		'Switch to Full Access or Read-Only to continue.';
	if (needsPermissionRelay) {
		if (isSshEnabled) {
			return refuseSpawn(
				'Standard permission mode is not available for Claude Code over SSH. ' +
					'Switch this agent to Full Access or Read-Only, or disable SSH.',
				{
					cleanup: true,
					log: [
						'Claude Code standard permission mode is not supported over SSH',
						{ sessionId: config.sessionId },
					],
				}
			);
		}
		signal.throwIfAborted();
		try {
			finalArgs = [...finalArgs, ...(await preparePermissionRelay())];
		} catch (e) {
			return refuseSpawn(relayFailedMessage, {
				cleanup: true,
				log: [
					'Failed to prepare permission relay',
					{ sessionId: config.sessionId, error: errorText(e) },
				],
			});
		}
	}

	// A turn of Pianola's on Oh My Pi asks Maestro before each call, or it does not start.
	if (config.toolType === 'omp' && isGuardedTurn(config.sessionId)) {
		try {
			const guardArgs = await prepareToolGuardArgs({
				sessionId: config.sessionId,
				tabId: config.tabId,
				userDataDir: app.getPath('userData'),
			});
			finalArgs = [...finalArgs, ...guardArgs];
			if (nativeRpcArgs) {
				nativeRpcArgs = [...nativeRpcArgs, ...guardArgs];
			}
		} catch (e) {
			return refuseSpawn('Pianola could not guard this turn, so it was not started.', {
				cleanup: true,
				log: [
					'Failed to guard a driven turn',
					{ sessionId: config.sessionId, error: errorText(e) },
				],
			});
		}
	}

	if (
		config.toolType === 'grok' &&
		isSshEnabled &&
		launchPermission?.requested === 'standard' &&
		!GROK_ACP_PORT_SUPPORT.remote
	) {
		return refuseSpawn(
			'Standard permission mode is not available for Grok over SSH (acp-remote-route): ' +
				'tool approvals run over the local ACP route only. Switch this agent to Full Access ' +
				'or Read-Only, or disable SSH. Nothing was started.',
			{
				cleanup: true,
				log: [
					'Grok standard permission mode is not supported over SSH',
					{ sessionId: config.sessionId, gap: 'acp-remote-route' },
				],
			}
		);
	}

	const standardApprovalChannel = hasStandardApprovalChannel({
		toolType: config.toolType,
		harnessControlMode,
		codexTransport,
		opencodeServer: encoreFeatures?.opencodeServer === true,
		hasPrompt: !!config.prompt,
		sshEnabled: isSshEnabled,
		hasImages: (config.images?.length ?? 0) > 0,
	});
	if (
		config.toolType !== 'grok' &&
		config.permissionMode === 'standard' &&
		!standardApprovalChannel
	) {
		return refuseSpawn(
			'Standard permission mode needs a native approval channel. Select Native ACP or switch to Full Access or Read-Only.',
			{ cleanup: true }
		);
	}

	// An ACP agent has no other transport, and its launch below runs it on the remote.
	if (harnessControlMode === 'native' && isSshEnabled && !isNativeOnlyProvider(config.toolType)) {
		return refuseSpawn(
			`${nativeTransport(config.toolType) ?? 'Native control'} runs only on this machine. Turn off SSH for this agent, or set Drive with to CLI.`,
			{ cleanup: true }
		);
	}

	signal.throwIfAborted();
	// ========================================================================
	// System prompt delivery (temp file / SSH flag / embed / resume skip).
	// The rules live in applySystemPromptDelivery so Cue and Group Chat spawns
	// deliver the prompt exactly the way an interactive tab does.
	// ========================================================================
	const systemPrompt = ompWorkbenchLeanWrapper ? undefined : config.appendSystemPrompt;
	// A provider with a system-prompt flag takes the project knowledge there; the
	// others carry it in the prompt. A prompt-file launch gets it from its plan.
	const knowledgeInSystemPrompt =
		!!agent?.capabilities?.supportsAppendSystemPrompt && !agent.promptFile;
	const systemPromptInput = {
		prompt: config.prompt,
		systemPrompt: knowledgeInSystemPrompt
			? [systemPrompt, projectKnowledgePrompt(projectKnowledge)].filter(Boolean).join('\n\n') ||
				undefined
			: systemPrompt,
		supportsAppendSystemPrompt: !!agent?.capabilities?.supportsAppendSystemPrompt,
		isSshSession: !!config.sessionSshRemoteConfig?.enabled,
		sessionId: config.sessionId,
		agentId: agent?.id,
		logContext: LOG_CONTEXT,
	};
	const delivered = await applySystemPromptDelivery({
		...systemPromptInput,
		args: finalArgs,
		isResume: !!config.agentSessionId,
	});
	signal.throwIfAborted();
	finalArgs = delivered.args;
	let effectivePrompt =
		knowledgeInSystemPrompt || agent?.promptFile
			? delivered.prompt
			: bindProjectKnowledge(delivered.prompt, projectKnowledge);
	const systemPromptTempFile = delivered.tempFile;

	// Copilot-CLI batch-mode preamble.
	//
	// Copilot's `-p` mode auto-flips into autopilot, where the model ends
	// each run by calling the `task_complete` tool. The built-in autopilot
	// system prompt biases the model toward calling that tool *early*,
	// which manifests in Maestro as "the turn came back to me but the
	// task wasn't actually done". The remedy isn't a CLI flag - it's a
	// user-message preamble injected on every batch invocation that
	// pushes back on premature completion and instructs the model to
	// put its real conclusion in `task_complete.summary` (which is what
	// CopilotShutdownWaiter.readCopilotFinalAnswer surfaces to the user).
	//
	// Repeated every turn intentionally: each batch spawn is a fresh
	// Copilot process with its own system prompt reload, and the
	// preamble has to ride in the user prompt to be in-context for
	// that turn's reasoning. The text is user-editable via Maestro
	// Prompts (`copilot-preamble`); an empty customization disables it.
	effectivePrompt = applyCopilotPreamble(
		agent?.id ?? config.toolType,
		effectivePrompt,
		copilotPreamble
	);

	let promptDelivery: PromptDelivery;
	if (plannedFile && launchInput) {
		const finalPlan = buildAgentLaunchPlan({
			...launchInput,
			args: finalArgs,
			prompt: effectivePrompt,
			promptFileDestination: plannedFile.artifact,
		});
		if (!finalPlan.ok) return refuseSpawn(finalPlan.error, { cleanup: true });
		promptDelivery = finalPlan.plan.prompt;
		if (
			promptDelivery.via !== 'file' ||
			canonicalJson(promptDelivery.artifact) !== canonicalJson(plannedFile.artifact) ||
			canonicalJson(finalPlan.plan.target) !== plannedTarget
		) {
			return refuseSpawn(
				'Prompt-file content or target changed during launch preparation. Nothing was started.',
				{ cleanup: true }
			);
		}
		finalArgs = finalPlan.plan.args;
		launchPermission = finalPlan.plan.permission;
	} else {
		promptDelivery = resolvePromptDelivery({
			agent,
			prompt: effectivePrompt,
			isWindowsHost: isWindows(),
			sshRemote: !!config.sessionSshRemoteConfig?.enabled,
			hasImages: !!config.images?.length,
			args: finalArgs,
		});
		if (promptDelivery.via === 'refused')
			return refuseSpawn(promptDelivery.error, { cleanup: true });
	}
	const promptArtifact = promptDelivery.via === 'file' ? promptDelivery.artifact : undefined;

	// If no shell is specified and this is a terminal session, use the default shell from settings
	// For terminal sessions, we also load custom shell path, args, and env vars
	let shellToUse =
		config.shell ||
		(config.toolType === 'terminal'
			? settingsStore.get('defaultShell', getDefaultShell())
			: undefined);
	let shellArgsStr: string | undefined;

	// Debug logging when global env vars are configured
	if (Object.keys(globalShellEnvVars).length > 0) {
		logger.debug(
			`Applying ${Object.keys(globalShellEnvVars).length} global environment variables to ${config.toolType}`,
			LOG_CONTEXT,
			{
				sessionId: config.sessionId,
				toolType: config.toolType,
				globalEnvVarKeys: Object.keys(globalShellEnvVars).join(', '),
			}
		);
	}

	if (config.toolType === 'terminal') {
		// Custom shell path overrides the detected/selected shell path
		const customShellPath = settingsStore.get('customShellPath', '');
		if (customShellPath && customShellPath.trim()) {
			shellToUse = customShellPath.trim();
			logger.debug('Using custom shell path for terminal', LOG_CONTEXT, { customShellPath });
		}
		// Load additional shell args (env vars are loaded globally for both terminals and agents)
		shellArgsStr = settingsStore.get('shellArgs', '');
	}

	// Extract session ID from args for logging (supports both --resume and --session flags)
	const resumeArgIndex = finalArgs.indexOf('--resume');
	const sessionArgIndex = finalArgs.indexOf('--session');
	const agentSessionId =
		resumeArgIndex !== -1
			? finalArgs[resumeArgIndex + 1]
			: sessionArgIndex !== -1
				? finalArgs[sessionArgIndex + 1]
				: config.agentSessionId;

	// Redact system prompt content from logged args (can be large and sensitive)
	const argsToLog = promptArtifact ? ['[private prompt file]'] : redactSystemPromptArg(finalArgs);

	logger.info(`Spawning process: ${config.command}`, LOG_CONTEXT, {
		sessionId: config.sessionId,
		toolType: config.toolType,
		cwd: config.cwd,
		command: config.command,
		fullCommand: `${config.command} ${argsToLog.join(' ')}`,
		args: argsToLog,
		requiresPty: agent?.requiresPty || false,
		shell: shellToUse,
		...(agentSessionId && { agentSessionId }),
		...(config.readOnlyMode && { readOnlyMode: true }),
		...(config.yoloMode && { yoloMode: true }),
		...(config.permissionMode && { permissionMode: config.permissionMode }),
		...(config.modelId && { modelId: config.modelId }),
		...(!agent?.promptFile &&
			config.prompt && {
				prompt:
					config.prompt.length > 500 ? config.prompt.substring(0, 500) + '...' : config.prompt,
			}),
		...(config.appendSystemPrompt && {
			systemPromptDelivery: delivered.delivery,
			...(systemPromptTempFile && { systemPromptFile: systemPromptTempFile }),
			effectivePromptLength: effectivePrompt?.length ?? 0,
		}),
	});

	// Add breadcrumb for crash diagnostics (MAESTRO-5A/4Y)
	await addBreadcrumb('agent', `Spawn: ${config.toolType}`, {
		sessionId: config.sessionId,
		toolType: config.toolType,
		command: config.command,
		hasPrompt: !!config.prompt,
	});

	signal.throwIfAborted();
	// Get contextWindow: session-level override takes priority over agent-level config
	// Falls back to the agent's configOptions default (e.g., 400000 for Codex, 128000 for OpenCode)
	const contextWindow = getContextWindowValue(
		agent,
		agentConfigValues,
		config.sessionCustomContextWindow
	);

	// ========================================================================
	// Command Resolution: Apply session-level custom path override if set
	// This allows users to override the detected agent path per-session
	//
	// NEW: Always use shell execution for agent processes on Windows (except SSH),
	// so PATH and other environment variables are available. This ensures cross-platform
	// compatibility and correct agent behavior.
	// ========================================================================
	let commandToSpawn = agentBinary;
	let argsToSpawn = finalArgs;
	let useShell = false;
	let sshRemoteUsed: SshRemoteConfig | null = null;
	let customEnvVarsToPass: Record<string, string> | undefined = effectiveCustomEnvVars;

	const interactiveSpawn = applyLocalInteractiveSpawnDecision({
		config,
		agent,
		claudeContext,
		commandToSpawn,
		argsToSpawn,
		customEnvVarsToPass,
		harnessControlMode,
	});
	({ commandToSpawn, argsToSpawn, customEnvVarsToPass } = interactiveSpawn);
	const interactiveClaudeBinPath = interactiveSpawn.claudeBinPath;

	if (harnessControlMode !== 'native') {
		persistClaudeInteractiveMode(config, claudeContext, {
			sessionsStore: deps.sessionsStore,
			safeSend,
			getMainWindow,
		});
	}

	if (config.sessionCustomPath) {
		logger.debug(`Using session-level custom path for ${config.toolType}`, LOG_CONTEXT, {
			customPath: config.sessionCustomPath,
			originalCommand: config.command,
		});
	}

	// On Windows (except SSH), always use shell execution for agents
	// This avoids cmd.exe command line length limits (~8191 chars) which can cause
	// "Die Befehlszeile ist zu lang" errors with long prompts
	const isLocalWindows = isWindows() && !config.sessionSshRemoteConfig?.enabled;
	if (isLocalWindows) {
		customEnvVarsToPass = expandWindowsAgentEnv(customEnvVarsToPass, globalShellEnvVars);

		// Get the preferred shell for Windows (custom -> current -> PowerShell)
		// PowerShell is preferred over cmd.exe to avoid command line length limits
		const customShellPath = settingsStore.get('customShellPath', '') as string;
		const shellConfig = getWindowsShellForAgentExecution({
			customShellPath,
			currentShell: shellToUse,
		});
		shellToUse = shellConfig.shell;
		useShell = shellConfig.useShell;

		logger.info(`Forcing shell execution for agent on Windows for PATH access`, LOG_CONTEXT, {
			agentId: agent?.id,
			command: commandToSpawn,
			args: promptArtifact ? ['[private prompt file]'] : argsToSpawn,
			shell: shellToUse,
			shellSource: shellConfig.source,
		});
	}

	if (config.toolType === 'grok') {
		const error = grokLaunchArgsProblem(finalArgs, config.agentSessionId, config.cwd);
		if (error) return refuseSpawn(error, { withError: true });
	}
	const sshWrap = await wrapSpawnForSsh({
		config,
		agent,
		claudeContext,
		commandToSpawn,
		argsToSpawn,
		headlessArgs: finalArgs,
		customEnvVarsToPass,
		effectiveCustomEnvVars,
		effectivePrompt: promptArtifact ? undefined : effectivePrompt,
		promptArtifact,
		resolvedRemote: grokLaunchRemote ?? promptRemote,
		globalShellEnvVars,
		useShell,
		shellToUse,
		settingsStore,
		codexTransport,
		acpArgs: isNativeOnlyProvider(config.toolType) ? nativeAcpArgs : undefined,
	});
	signal.throwIfAborted();
	if (sshWrap.refusal) return refuseSpawn(sshWrap.refusal, { cleanup: true });
	const { acpSsh } = sshWrap;
	const sshStdinScript = sshWrap.sshStdinScript;
	const sshRemoteCommand = sshWrap.sshRemoteCommand;
	commandToSpawn = sshWrap.commandToSpawn;
	argsToSpawn = sshWrap.argsToSpawn;
	sshRemoteUsed = sshWrap.sshRemoteUsed;
	customEnvVarsToPass = sshWrap.customEnvVarsToPass;
	useShell = sshWrap.useShell;
	shellToUse = sshWrap.shellToUse;

	// The launch plan resolved this remote above; if the wrapper could not use it
	// after all, fail rather than run the agent locally against the remote's cwd.
	if (config.toolType !== 'terminal' && config.sessionSshRemoteConfig?.enabled && !sshRemoteUsed) {
		return refuseSpawn(sshUnresolvedRemoteMessage(config.sessionSshRemoteConfig), {
			log: [
				'SSH remote was lost between planning and wrapping; not spawning',
				{ sessionId: config.sessionId, remoteId: config.sessionSshRemoteConfig.remoteId },
			],
		});
	}

	// Debug logging for shell configuration
	logger.info(`Shell configuration before spawn`, LOG_CONTEXT, {
		sessionId: config.sessionId,
		useShell,
		shellToUse,
		isWindows: isWindows(),
		isSshCommand: !!sshRemoteUsed,
		globalEnvVarsCount: Object.keys(globalShellEnvVars).length,
	});

	// For local (non-SSH) spawns, prepend the parent dir of the binary
	// we're actually about to spawn to PATH. Covers npm-style script
	// agents (codex, claude, etc.) installed alongside a non-standard
	// `node` that's outside our hardcoded version-manager paths -
	// the script's `#!/usr/bin/env node` shebang needs that node on
	// PATH. SSH path is built separately on the remote and must not
	// inherit any local directories.
	//
	// Prefer the session's effective custom path over the detected
	// agent path: if the user overrode the binary, the co-located
	// runtime belongs to *that* dir, not the auto-detected one.
	// Skip non-absolute paths so `path.dirname("codex")` doesn't
	// inject "." into PATH (which would let a binary in cwd shadow
	// system tools).
	const localSpawnBinaryPath = !sshRemoteUsed ? config.sessionCustomPath || agent?.path : undefined;
	const localAgentBinDir =
		localSpawnBinaryPath && path.isAbsolute(localSpawnBinaryPath)
			? path.dirname(localSpawnBinaryPath)
			: undefined;

	// Warm the omp model -> context-window catalog for local runs so the first
	// turn's usage can resolve the model's real window (e.g. opus 1M) rather than
	// the static fallback. Keyed to this binary + env overrides so one config's
	// catalog is never served to another (see computeOmpCatalogKey). SSH remotes
	// are skipped (their catalog may differ) and fall back to the configured window.
	let ompModelCatalogKey: string | undefined;
	// Set only when the prime outran the spawn cap: the spawn continues without a
	// catalog, so the first turn emits the fallback window and we push a corrected
	// one once this settles (see below, after the process exists).
	let ompLatePrime: Promise<void> | undefined;
	if (config.toolType === 'omp' && !sshRemoteUsed) {
		// The prime needs an ABSOLUTE binary path (buildOmpPrimeEnv prepends its
		// dirname, and the catalog key must identify one binary). A bare or
		// relative path used to skip the whole block silently, which left
		// ompModelCatalogKey undefined and latched the 200k fallback for the life
		// of the process. Resolve it instead, reusing the same probes detection
		// uses (they already cover ~/.bun/bin), and warn if it still cannot be.
		let ompPrimeBinaryPath =
			localSpawnBinaryPath && path.isAbsolute(localSpawnBinaryPath)
				? localSpawnBinaryPath
				: undefined;
		if (!ompPrimeBinaryPath) {
			const relativeDetection = localSpawnBinaryPath
				? await checkCustomPath(localSpawnBinaryPath)
				: undefined;
			signal.throwIfAborted();
			if (relativeDetection?.exists && relativeDetection.path) {
				ompPrimeBinaryPath = relativeDetection.path;
			} else {
				const probed = await checkBinaryExists(agent?.binaryName || localSpawnBinaryPath || 'omp');
				signal.throwIfAborted();
				if (probed.exists && probed.path && path.isAbsolute(probed.path)) {
					ompPrimeBinaryPath = probed.path;
				}
			}
		}

		if (!ompPrimeBinaryPath) {
			logger.warn(`Skipped omp model catalog prime: no absolute binary path`, LOG_CONTEXT, {
				sessionId: config.sessionId,
				sessionCustomPath: config.sessionCustomPath,
				agentPath: agent?.path,
				binaryName: agent?.binaryName,
			});
		} else {
			// Identity uses the session's stable custom env overrides (not the
			// platform-expanded `customEnvVarsToPass`, which on Windows is the whole
			// env) so the same logical config maps to one catalog across platforms and
			// matches the detector's default-identity warm-up. The caller identity is
			// dropped for the same reason: it names the agent, not its configuration.
			ompModelCatalogKey = computeOmpCatalogKey(
				ompPrimeBinaryPath,
				withoutCallerIdentityEnv(effectiveCustomEnvVars)
			);
			// Bounded await: block the spawn only briefly so the first turn resolves
			// correctly on a warm/fast catalog, and proceed (letting the prime finish
			// in the background for later turns) when it is slow or fails.
			const OMP_PRIME_SPAWN_CAP_MS = 3500;
			// Prime with the platform-expanded env (mirroring the Windows agent path
			// above) so the bun-based `omp` binary resolves in a packaged app: packaged
			// Electron apps do not inherit the shell PATH, so a raw `process.env` lacks
			// user-local bin dirs like `~/.bun/bin`. buildOmpPrimeEnv also prepends the
			// binary's own dir so a co-located runtime is found first, and the detector's
			// warm-up shares it so both prime sites build an identical env.
			const primeEnv = buildOmpPrimeEnv(ompPrimeBinaryPath, customEnvVarsToPass);
			const primeStartedAt = Date.now();
			// retryFailedPrime: a user starting an agent must get a fresh attempt
			// rather than inheriting a negative-cached failure (e.g. from a cold
			// packaged start) that would pin the fallback window for 5 minutes.
			const prime = primeOmpModelCatalog(ompPrimeBinaryPath, primeEnv, ompModelCatalogKey, {
				retryFailedPrime: true,
			});
			const primeExceededCap = await Promise.race([
				prime.then(() => false),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(true), OMP_PRIME_SPAWN_CAP_MS)),
			]);
			signal.throwIfAborted();
			if (primeExceededCap) {
				// Makes the cold-start theory checkable in the packaged app's log:
				// the first turn will show the fallback window until the prime lands.
				logger.warn(`omp prime exceeded spawn cap, continuing in background`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					command: ompPrimeBinaryPath,
					elapsedMs: Date.now() - primeStartedAt,
					capMs: OMP_PRIME_SPAWN_CAP_MS,
				});
				ompLatePrime = prime;
			}
		}
	}

	exitListener.current = (sessionId: string): void => {
		if (sessionId !== config.sessionId) return;
		cleanupRunProofs();
	};
	if ((pluginRunToken || callerRunProof) && exitListener.current)
		processManager.on('exit', exitListener.current);
	const sendPromptViaStdin =
		promptDelivery.via === 'stdin' && promptDelivery.format === 'stream-json';
	const sendPromptViaStdinRaw = promptDelivery.via === 'stdin' && promptDelivery.format === 'raw';

	// A background synopsis may still be writing the provider session this
	// spawn resumes. Two writers on one session fail the turn on Codex and
	// interleave the transcript on Claude, so wait it out (see the helper).
	if (agentSessionId) {
		const gate = await awaitSynopsisWriters(processManager, agentSessionId, { signal });
		if (gate.waitedFor.length > 0) {
			logger.info('Spawn waited for a synopsis writing the same provider session', LOG_CONTEXT, {
				sessionId: config.sessionId,
				agentSessionId,
				waitedFor: gate.waitedFor,
				killed: gate.killed,
				elapsedMs: gate.elapsedMs,
			});
		}
	}

	const observationRefusal = refuseGrokSelection(true);
	if (observationRefusal) return observationRefusal;
	const grokLaunchEnv =
		config.toolType === 'grok'
			? sshRemoteUsed
				? { ...sshRemoteUsed.remoteEnv, ...globalShellEnvVars, ...effectiveCustomEnvVars }
				: buildChildProcessEnv(customEnvVarsToPass, !!agentSessionId, globalShellEnvVars)
			: undefined;
	const nativeObservation =
		config.toolType === 'grok'
			? await observeGrokLaunchScope(config, sshRemoteUsed, grokLaunchEnv!, finalArgs)
			: undefined;
	const nativeSessionScope = nativeObservation?.scope;
	const beforeSpawn =
		config.toolType === 'grok'
			? () => {
					const selectionProblem = () => {
						const expectedSelectionProblem = grokSelectionProblem();
						if (expectedSelectionProblem) return expectedSelectionProblem;
						const current = grokSpawnOwner(config, deps.sessionsStore);
						if (
							current.key !== grokOwner?.key ||
							canonicalJson(agentConfigsStore.get('configs', {}).grok || {}) !==
								canonicalJson(agentConfigValues) ||
							canonicalJson(settingsStore.get('shellEnvVars', {})) !==
								canonicalJson(globalShellEnvVars) ||
							(sshRemoteUsed &&
								canonicalJson(
									createSshRemoteStoreAdapter(settingsStore)
										.getSshRemotes()
										.find((remote) => remote.id === sshRemoteUsed.id) ?? null
								) !== canonicalJson(sshRemoteUsed))
						)
							return 'Grok launch ownership changed during preparation. Retry with the intended account, host and tab.';
						if (!sshRemoteUsed) {
							const env = buildChildProcessEnv(
								customEnvVarsToPass,
								!!agentSessionId,
								globalShellEnvVars
							);
							if (
								['GROK_HOME', 'HOME', 'USERPROFILE'].some(
									(key) => env[key] !== grokLaunchEnv?.[key]
								)
							)
								return 'Grok account environment changed before spawn. Nothing was started.';
						}
						return undefined;
					};
					const selectionRefusal = selectionProblem();
					if (selectionRefusal) return selectionRefusal;
					const checked = nativeObservation?.recheck?.();
					const error = 'Grok account, cwd or endpoint changed before spawn. Nothing was started.';
					return typeof checked === 'object'
						? checked.then((valid) => (valid ? selectionProblem() : error))
						: checked === false
							? error
							: undefined;
				}
			: undefined;

	// The selection fingerprint was checked above; it never reaches the process.
	// A native command passed the request checks above and is forwarded:
	// ProcessManager routes it to GrokAcpSpawner, which submits it through the
	// ACP driver after revalidating it against the new process, or refuses.
	const { expectedGrokSpawnSelection: _checkedGrokSelection, ...spawnConfig } = config;
	if (signal.aborted) throw new Error('Agent run cancelled');
	if (promptArtifact) delete spawnConfig.appendSystemPrompt;
	// By prefix too: Auto Run, a synopsis and the Cue assistant run under ids of their own.
	const acpAgent = findOwningSessionRecord(getStoredSessions(), config.sessionId, baseSessionId);
	const finalSpawnConfig: ProcessSpawnConfig = {
		...spawnConfig,
		// The launch plan's permission decision, host-authoritative:
		// the sinks that map access flags read it, never the renderer's word.
		permission: launchPermission,
		agentSessionId,
		command: commandToSpawn,
		args: argsToSpawn,
		// When using SSH, use user's home directory as local cwd
		// The remote working directory is embedded in the SSH stdin script
		// This fixes ENOENT errors when session.cwd is a remote-only path
		cwd: sshRemoteUsed ? os.homedir() : config.cwd,
		// When using SSH, disable PTY (SSH provides its own terminal handling)
		requiresPty: sshRemoteUsed ? false : agent?.requiresPty,
		// For SSH, prompt is included in the stdin script, not passed separately
		// For local execution, pass prompt (with system prompt embedded for non-append-system-prompt agents)
		// An ACP agent takes its prompt over the protocol, on a remote as well.
		prompt: (sshRemoteUsed && !acpSsh) || promptArtifact ? undefined : effectivePrompt,
		promptArtifact,
		images: promptArtifact ? undefined : config.images,
		// Host-authoritative (see above): overrides whatever the caller sent.
		sendPromptViaStdin,
		sendPromptViaStdinRaw,
		shell: shellToUse,
		runInShell: useShell,
		shellArgs: shellArgsStr, // Shell-specific CLI args (for terminal sessions)
		shellEnvVars: globalShellEnvVars, // Global shell env vars (for both terminals and agents)
		contextWindow, // Pass configured context window to process manager
		ompModelCatalogKey, // Identity for the omp model catalog (local omp only)
		// When using SSH, env vars are passed in the stdin script, not locally
		customEnvVars: customEnvVarsToPass,
		imageArgs: promptArtifact ? undefined : agent?.imageArgs, // Function to build image CLI args (for Codex, OpenCode)
		imagePromptBuilder: promptArtifact ? undefined : agent?.imagePromptBuilder, // Function to embed image refs into prompts (for Copilot)
		harnessControlMode,
		nativeAcpArgs: acpSsh?.args ?? nativeAcpArgs,
		acpModeId,
		acpSsh,
		nativeRpcProtocol: nativeRpcProtocolId,
		nativeRpcArgs,
		ompWorkbenchWarmRpc,
		persistentNativeProcess,
		issueProcessCallerProof,
		openAcpMcpServers:
			config.toolType === 'acp'
				? () =>
						openAcpMcpServers({
							onRemote: acpSsh !== undefined,
							agentId: baseSessionId,
							agentExists: callerAgentExists(),
							coworkingEnabled: isEncoreFeatureEnabled(settingsStore, 'coworking'),
							// Turns of any source share a process that stays open.
							unattended: persistentNativeProcess || config.querySource !== 'user',
							processBinding:
								persistentNativeProcess && callerTabId
									? {
											agentId: baseSessionId,
											tabId: callerTabId,
											spawnGeneration: callerSpawnGeneration,
										}
									: undefined,
						})
				: undefined,
		effort: config.sessionCustomEffort,
		...(harnessControlMode === 'native'
			? {
					modelId: configResolution.modelId ?? config.modelId,
					effort: configResolution.effort ?? config.sessionCustomEffort,
					permissionMode: effectivePermissionMode,
				}
			: {}),
		...(config.toolType === 'acp'
			? acpTurnFields({
					savedAgent: acpAgent,
					permissionMode: requestedPermissionMode(config),
					audience: acpSpawnAudience({
						tabId: callerTabId,
						querySource: config.querySource,
						savedAgent: acpAgent,
					}),
					sshRemoteId: sshRemoteUsed?.id,
				})
			: {}),
		promptArgs: promptArtifact ? undefined : agent?.promptArgs, // Function to build prompt args (e.g., ['-p', prompt] for OpenCode)
		promptFileArgs: promptArtifact ? undefined : agent?.promptFileArgs, // Prompt-in-a-file delivery for CLIs that accept it (omp @path)
		noPromptSeparator: agent?.noPromptSeparator, // Some agents don't support '--' before prompt
		// Stats tracking: use cwd as projectPath if not explicitly provided
		projectPath: config.cwd,
		// SSH remote context (for SSH-specific error messages)
		sshRemoteId: sshRemoteUsed?.id,
		sshRemoteHost: sshRemoteUsed?.host,
		// SSH stdin script - the entire command is sent via stdin to /bin/bash on remote
		sshStdinScript,
		// The remote's switch: the turn outlives a lost link (off by default).
		sshKeepTurnsOnDisconnect: sshRemoteUsed?.keepTurnsOnDisconnect === true,
		// Human-readable remote agent invocation (shown in Process Details)
		sshRemoteCommand,
		// Extra dirs to prepend to spawn PATH (local non-SSH only)
		extraPathDirs: localAgentBinDir ? [localAgentBinDir] : undefined,
		// Host-authoritative (see above): overrides whatever the caller sent.
		codexTransport,
		// Never trust ownership fields supplied in an untyped IPC payload.
		nativeSessionScope,
		nativeSessionBinding: retainedBinding,
		tabId: spawnTabId(config),
		// SSH app-server launch, when this Codex turn wants app-server.
		codexAppServerSsh: sshWrap.codexAppServerSsh,
		// Steering channel of a Claude TUI turn on an SSH remote (maestro-p serves it there).
		remoteSteering: sshWrap.remoteSteering,
	};
	const assertSpawnAllowed = () => {
		signal.throwIfAborted();
		if (deps.isRestartCommitted?.()) {
			throw new Error(RESTART_COMMITTED_SPAWN_ERROR);
		}
		deps.assertQueueOwner?.();
		admissionGuard();
		// Exceptions after entering native spawn are uncertain; retain the fence.
		proofCleanup.notStarted = false;
	};
	const result = beforeSpawn
		? await processManager.spawnChecked(finalSpawnConfig, { beforeSpawn, assertSpawnAllowed })
		: (assertSpawnAllowed(), processManager.spawn(finalSpawnConfig));
	if (!result.success && result.error) reportSpawnRefusal(deps, config.sessionId, result.error);
	proofCleanup.notStarted = !result.success;
	const pianolaRunId = result.success
		? pianolaNewTabSpawns.started(
				config.sessionId,
				undefined,
				config.pianolaDispatchId,
				config.pianolaQueueItemId
			)
		: undefined;
	const callerProcess = processManager.get(config.sessionId);
	spawnReturned = true;
	if (!result.success) exitListener.current?.(config.sessionId);
	if (
		result.success &&
		harnessControlMode === 'native' &&
		config.toolType === 'claude-code' &&
		processManager.getHarnessControlCapabilities(config.sessionId)
	) {
		persistClaudeInteractiveMode(
			config,
			{
				...claudeContext,
				isClaudeCode: true,
				claudeResolvedMode: 'api',
				claudeResolvedReason: 'auto',
				resolvedConfigDirKey:
					claudeContext.resolvedConfigDirKey ??
					resolveConfigDirKey(mergeClaudeSpawnEnvLayers(claudeEnvLayers)),
			},
			{ sessionsStore: deps.sessionsStore, safeSend, getMainWindow }
		);
	}
	if (result.success) proofCleanup.release = undefined;

	// The prime outran the spawn cap, so the process started without a usable
	// catalog and its first usage event carries the 200k fallback. Close the loop:
	// when the prime lands, re-emit that turn's usage with the real window instead
	// of leaving the gauge wrong until the next turn. Attached AFTER spawn so the
	// managed process exists; the push itself no-ops if it already exited.
	if (ompLatePrime && ompModelCatalogKey) {
		const latePrimeCatalogKey = ompModelCatalogKey;
		void ompLatePrime
			.then(() => {
				processManager.pushResolvedOmpContextWindow(config.sessionId, latePrimeCatalogKey);
			})
			.catch(() => {
				// primeOmpModelCatalog already warn-logs its own failures.
			});
	}

	// Report what actually happened. This used to log success
	// unconditionally, so a refused spawn (pid -1) read as a healthy one
	// and the real reason had to be dug out of the ProcessManager line
	// above it.
	logger[result.success ? 'info' : 'error'](
		result.success ? `Process spawned successfully` : `Process spawn failed`,
		LOG_CONTEXT,
		{
			sessionId: config.sessionId,
			pid: result.pid,
			...(sshRemoteUsed && {
				sshRemoteId: sshRemoteUsed.id,
				sshRemoteName: sshRemoteUsed.name,
			}),
		}
	);
	if (!result.success) {
		throw new Error(
			result.error || `Failed to spawn ${config.toolType}: agent process did not start`
		);
	}

	// A `claude --print` turn names the folder's slash commands in its init
	// event; a maestro-p turn drives the TUI, which names none. Probe for them
	// (cached, so once per folder in a while, not once per turn) and hand them
	// to the renderer on the same channel the init event uses. Local only: the
	// probe would run this machine's claude, not the remote host's.
	if (interactiveClaudeBinPath && !sshRemoteUsed && safeSend) {
		// The probe runs claude itself, never maestro-p driving claude, so the
		// wrapper's pointer is stripped from the FINAL env: it can arrive through
		// the user's custom vars or be inherited from whatever launched Maestro.
		const probeEnv = buildChildProcessEnv(customEnvVarsToPass, false, globalShellEnvVars);
		delete probeEnv.MAESTRO_CLAUDE_BIN;
		delete probeEnv[CALLER_RUN_PROOF_FILE_ENV_VAR];
		void probeClaudeSlashCommandsCached(interactiveClaudeBinPath, config.cwd, probeEnv).then(
			(commands) => {
				if (commands && commands.length > 0) {
					safeSend('process:slash-commands', config.sessionId, commands);
				}
			}
		);
	}

	// Arm the interactive-mode replay controller when this turn ran
	// through maestro-p. If the wrapper exits with code 2 (Max-plan
	// quota hit mid-turn), the controller re-spawns the same prompt
	// under `claude --print` so the user sees one continuous response
	// after a single visible mode switch. A refused spawn emits no exit and
	// threw above, so a prompt is never left waiting on another turn's exit.
	if (
		claudeResolvedMode === 'interactive' &&
		resolvedMaestroPBinPath &&
		resolvedConfigDirKey &&
		deps.interactiveReplayController &&
		harnessControlMode !== 'native' &&
		agent
	) {
		// maestro-p's claude, so the rerun is the same binary. Only a setup whose
		// every path points at maestro-p leaves that name here.
		const headlessCommand =
			interactiveClaudeBinPath && !isMaestroPBinaryPath(interactiveClaudeBinPath)
				? interactiveClaudeBinPath
				: (agent.apiCommand ?? 'claude');

		deps.interactiveReplayController.registerInteractiveReplay(config.sessionId, {
			configDirKey: resolvedConfigDirKey,
			prompt: config.prompt ?? '',
			buildApiSpawnConfig: async (): Promise<ProcessSpawnConfig | null> => {
				// Pull the freshest agentSessionId for this session/tab off the
				// sessions store - maestro-p's session-id watcher may have stamped
				// one between spawn and exit.
				let freshAgentSessionId: string | undefined = config.agentSessionId;
				try {
					const sessions = deps.sessionsStore.get('sessions', []) as Array<{
						id?: string;
						aiTabs?: Array<{ id?: string; agentSessionId?: string | null }>;
					}>;
					// Same compound-id caveat as the token-mode lookup above: the
					// replay config carries the `{agentId}-ai-{tabId}` spawn id, but
					// sessions are keyed by the bare agent id. Strip the suffix or the
					// owner lookup misses and we never pick up the fresh agentSessionId.
					const ownerSessionId = config.sessionId.replace(REGEX_AI_SUFFIX, '');
					const ownerSession = sessions.find((s) => s?.id === ownerSessionId);
					const targetTab = ownerSession?.aiTabs?.find((t) => t?.id === config.tabId);
					if (targetTab?.agentSessionId) {
						freshAgentSessionId = targetTab.agentSessionId;
					}
				} catch {
					// Best-effort: stale agentSessionId is fine; resume will fall back to a new session.
				}

				// Sanitize the transcript we're about to `--resume` before the API
				// turn re-sends it (see helper for the full thinking-block 400
				// rationale). Best-effort: a failure must not abort the replay.
				if (freshAgentSessionId) {
					await sanitizeClaudeTranscriptBeforeApiResume({
						configDirKey: resolvedConfigDirKey,
						cwd: config.cwd,
						agentSessionId: freshAgentSessionId,
						sessionId: config.sessionId,
					});
				}

				// The same argument steps as the first spawn, for the session to resume.
				// The plugin tool bridge stays off: the TUI turn being rerun had none,
				// and its run proof was revoked when it exited.
				let replayArgs = applyAgentConfigOverrides(
					agent,
					buildAgentArgs(agent, { ...buildArgsInput, agentSessionId: freshAgentSessionId }),
					overrideInput
				).args;
				if (needsPermissionRelay) {
					try {
						replayArgs = [...replayArgs, ...(await preparePermissionRelay())];
					} catch (e) {
						refuseSpawn(relayFailedMessage, {
							log: [
								'Failed to prepare permission relay for a quota replay',
								{ sessionId: config.sessionId, error: errorText(e) },
							],
						});
						return null;
					}
				}
				const replayDelivery = await applySystemPromptDelivery({
					...systemPromptInput,
					args: replayArgs,
					isResume: !!freshAgentSessionId,
				});

				// Built from the turn's env, not the spawned one: that carries what
				// maestro-p needs (Electron as Node, its claude pointer).
				const replayEnv = isLocalWindows
					? expandWindowsAgentEnv(effectiveCustomEnvVars, globalShellEnvVars)
					: { ...effectiveCustomEnvVars };
				delete replayEnv.MAESTRO_CLAUDE_BIN;
				// This replay bypasses handleProcessSpawn. It cannot inherit the
				// completed generation's authority; admission must see it as unmanaged.
				delete replayEnv[CALLER_RUN_PROOF_FILE_ENV_VAR];

				// The original spawn with the token source swapped. Anything else that
				// spawn carries (images, stdin delivery, shell, PATH) comes along.
				return {
					...finalSpawnConfig,
					command: headlessCommand,
					args: replayDelivery.args,
					prompt: replayDelivery.prompt,
					customEnvVars: replayEnv,
					agentSessionId: freshAgentSessionId,
				};
			},
		});
	}

	// Temp file cleanup is scheduled at creation time (30s safety net)
	// so it's cleaned up even if spawn fails above.

	holdAwakeForTurn(config);

	const sshRemoteInfo = sshRemoteUsed
		? { id: sshRemoteUsed.id, name: sshRemoteUsed.name, host: sshRemoteUsed.host }
		: null;
	if (safeSend) {
		safeSend('process:ssh-remote', config.sessionId, sshRemoteInfo);
	} else {
		const mainWindow = getMainWindow();
		if (isWebContentsAvailable(mainWindow)) {
			mainWindow.webContents.send('process:ssh-remote', config.sessionId, sshRemoteInfo);
		}
	}

	return {
		...result,
		...(config.pianolaQueueItemId ? { pianolaRunId } : {}),
		sshRemote: sshRemoteInfo ?? undefined,
	};
}

/** Exact persisted owner/tab, never another tab with the same native ID. */
function grokSpawnOwner(
	config: SpawnProcessConfig,
	store: SpawnHandlerDependencies['sessionsStore']
) {
	const owner = findOwningSessionRecord(
		store.get('sessions', []) as StoredSession[],
		config.sessionId,
		config.sessionId.replace(REGEX_AI_SUFFIX, '')
	);
	const tabs = (Array.isArray(owner?.aiTabs) ? owner.aiTabs : []) as Array<
		ProviderSwitchTab & { id: string }
	>;
	const tab = tabs.find((candidate) => candidate?.id === spawnTabId(config));
	const binding: NativeSessionBinding | undefined =
		owner?.toolType === 'grok' &&
		(!tab?.turnProvider || tab.turnProvider === 'grok') &&
		tab?.agentSessionId === config.agentSessionId
			? tab?.nativeSessionBinding
			: undefined;
	return {
		binding: binding && structuredClone(binding),
		// Private mutation fence. Never persist or log environment values.
		key: canonicalJson({
			owner: owner && {
				id: owner.id,
				provider: owner.toolType,
				cwd: owner.cwd,
				projectRoot: owner.projectRoot,
				ssh: owner.sessionSshRemoteConfig,
				remoteCwd: owner.remoteCwd,
				env: owner.customEnvVars,
				customPath: owner.customPath,
				customArgs: owner.customArgs,
			},
			tab: tab && {
				id: tab.id,
				provider: tab.turnProvider,
				idOnProvider: tab.agentSessionId,
				binding: tab.nativeSessionBinding,
			},
		}),
	};
}

/** Observe directories only; never open account credentials or historical output. */
async function observeGrokLaunchScope(
	config: SpawnProcessConfig,
	remote: SshRemoteConfig | null,
	env: NodeJS.ProcessEnv,
	args: readonly string[]
): Promise<{ scope: NativeSessionLaunchScope; recheck?: () => boolean | Promise<boolean> }> {
	return observeSharedGrokLaunchScope(config, remote, env, args, {
		local: {
			homedir: () => os.homedir(),
			realpath: (directory) => fsp.realpath(directory),
			stat: (directory) => fsp.stat(directory),
			realpathSync: (directory) => realpathSync(directory),
			isExpectedError: isExpectedSessionReadError,
			installationId: () =>
				grokInstallationId({
					hostname: os.hostname(),
					productionDataDir: getProductionDataPath(),
				}),
		},
		remote: {
			observe: (cwd, target, launch) => observePathRemote(cwd, target, undefined, launch),
			// No host here attests a remote installation identity, so a remote
			// launch scope stays unknown (and an unknown scope refuses native resume).
			qualify: async () => undefined,
			isExpectedError: isExpectedRemoteError,
		},
	});
}

/** Request-contract refusals a native command gets before any host work. */
export type GrokNativeCommandRequestProblem =
	| GrokNativeCommandRefusal
	| 'not-grok'
	| 'prompt-mismatch'
	| 'images-unsupported'
	| 'route-unavailable';

/**
 * Check a `process:spawn` request carrying `grokNativeCommand` against what the
 * request alone can prove, before discovery or preparation. Reuses
 * `validateGrokNativeCommand()` with no catalog: anything short of
 * `catalog-unavailable` is a refusal the live process could never cure. The
 * catalog, config generation and process generation are the driver's to check
 * immediately before submission. Undefined when the request carries none.
 */
export function grokNativeCommandRequestProblem(
	config: SpawnProcessConfig
): GrokNativeCommandRequestProblem | undefined {
	if (!Object.prototype.hasOwnProperty.call(config, 'grokNativeCommand')) return undefined;
	if (config.toolType !== 'grok') return 'not-grok';
	const intent = config.grokNativeCommand;
	const tabId = spawnTabId(config);
	const checked = validateGrokNativeCommand(intent!, undefined, {
		tabId: tabId ?? '',
		// The binding's own generation: the host's current one is compared at submission.
		configGeneration:
			typeof intent?.binding?.configGeneration === 'string' ? intent.binding.configGeneration : '',
		processGeneration: '',
		resumeSessionId: config.agentSessionId,
		cancelled: false,
	});
	if (checked.ok) return 'invalid-intent';
	if (checked.reason !== 'catalog-unavailable') return checked.reason;
	// The tab is a request fact, so a wrong one is final here as well.
	if (!tabId || tabId !== intent!.binding.tabId) return 'scope-mismatch';
	// The binding's target is the sender's word; the request's own SSH choice decides.
	if (config.sessionSshRemoteConfig?.enabled) return 'remote-unqualified';
	const text = intent!.arguments ? `/${intent!.name} ${intent!.arguments}` : `/${intent!.name}`;
	if (config.prompt !== text) return 'prompt-mismatch';
	if (config.images?.length) return 'images-unsupported';
	// Only the negotiated ACP route submits native commands; full and read-only
	// requests are planned onto the native headless CLI.
	if (config.permissionMode !== undefined && config.permissionMode !== 'standard')
		return 'route-unavailable';
	// Forwarded: GrokAcpSpawner refuses any plan that is not standard, and the
	// driver checks catalog, config and process generation before submission.
	return undefined;
}

function spawnTabId(config: Pick<SpawnProcessConfig, 'sessionId' | 'tabId'>): string | undefined {
	if (config.tabId) return config.tabId;
	const match = /-ai-(.+)$/.exec(config.sessionId);
	return match ? match[1] : undefined;
}

/**
 * Tell the tab why a spawn was refused, in its own output. Used for failures
 * found before a process exists (an unresolvable SSH remote, the permission
 * relay), which therefore have no exit to report them.
 */
function reportSpawnRefusal(
	deps: SpawnHandlerDependencies,
	sessionId: string,
	message: string
): void {
	const win = deps.getMainWindow();
	if (win && isWebContentsAvailable(win)) {
		// The diagnostic has no live process. Stdout would mark the tab busy.
		win.webContents.send('process:stderr', sessionId, `\r\n[Maestro] ${message}\r\n`);
	}
}

/** A TOML file as a table: `{}` when absent, `null` when present but unreadable or not TOML. */
async function readTomlTable(file: string): Promise<Record<string, unknown> | null> {
	let text: string;
	try {
		text = await fsp.readFile(file, 'utf8');
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
	}
	try {
		const parsed: unknown = parseToml(text);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** The nearest ancestor of `cwd` holding `.git` (the native repo root), else `null`. */
async function findRepoRoot(cwd: string): Promise<string | null> {
	let dir = path.resolve(cwd);
	for (;;) {
		try {
			await fsp.stat(path.join(dir, '.git'));
			return dir;
		} catch {
			const parent = path.dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	}
}

/**
 * What a Grok MCP overlay joins, read and never written. The user config
 * (`$GROK_HOME/config.toml`, else `~/.grok/config.toml`) supplies the disabled
 * servers (`disabled_mcp_servers` and any `[mcp_servers.<name>]` with
 * `enabled = false`, as `grok mcp disable` persists them); `<repo-root>/.grok` and
 * `<cwd>/.grok` supply the project server names, each of which replaces a same-named
 * entry whole. `undefined` when any of those files exists but cannot be read or
 * does not have the documented shape, so the overlay is refused rather than guessed.
 */
export async function readGrokNativeMcpConfigFacts(
	env: Readonly<Record<string, string | undefined>>,
	cwd: string
): Promise<NativeMcpConfigFacts | undefined> {
	const home = env.GROK_HOME?.trim() ? env.GROK_HOME : path.join(os.homedir(), '.grok');
	const userFile = path.resolve(home, 'config.toml');
	const user = await readTomlTable(userFile);
	if (user === null) return undefined;
	const disabled = new Set<string>();
	const list = user.disabled_mcp_servers;
	if (list !== undefined) {
		if (!Array.isArray(list) || !list.every((name) => typeof name === 'string')) return undefined;
		for (const name of list as string[]) disabled.add(name);
	}
	const userServers = user.mcp_servers ?? {};
	if (!isRecord(userServers)) return undefined;
	for (const [name, entry] of Object.entries(userServers)) {
		if (isRecord(entry) && entry.enabled === false) disabled.add(name);
	}
	const projectServers = new Set<string>();
	const repoRoot = await findRepoRoot(cwd);
	const projectFiles = new Set(
		[repoRoot, cwd]
			.filter((dir): dir is string => !!dir)
			.map((dir) => path.resolve(dir, '.grok', 'config.toml'))
			.filter((file) => file !== userFile)
	);
	for (const file of projectFiles) {
		const project = await readTomlTable(file);
		if (project === null) return undefined;
		const servers = project.mcp_servers ?? {};
		if (!isRecord(servers)) return undefined;
		for (const name of Object.keys(servers)) projectServers.add(name);
	}
	return { disabledServers: [...disabled], projectServers: [...projectServers] };
}
