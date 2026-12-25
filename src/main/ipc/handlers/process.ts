import { buildMaestroSystemPromptForSession } from '../../utils/maestro-system-prompt';
import { queueLocalPrompt } from '../../pianola/pianola-queue-routing';
import type { PianolaQueueItem } from '../../../shared/pianola/pianola-dispatch';
import {
	cancelRelayConversationTurn,
	getLiveRelayConversationTurns,
} from '../../plugins/relay-conversations';
import { canonicalJson } from '../../../shared/canonicalJson';
import {
	queuedItemRunsReadOnly,
	queuedCyberAccessProgram,
} from '../../../shared/queuedTurnSettings';
import { prependNewSessionMessageOnFirstTurn } from '../../../shared/newSessionMessage';
import { prependProviderHandoff } from '../../../shared/maestro-lib/turns/prompt';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { getPrompt } from '../../prompt-manager';
import { getPendingPermissionSnapshot } from '../../permission-relay/registry';
import { getHeadlessAgentActivity } from '../../utils/headless-agent-activity';
import { ipcMain, BrowserWindow } from 'electron';
import Store from 'electron-store';
import type { AgentConfigsData, GroupsData } from '../../stores/types';
import * as os from 'os';
import * as path from 'path';
import { ProcessManager } from '../../process-manager';
import { AgentDetector } from '../../agents';
import type { InteractiveReplayController } from '../../agents/claude-interactive-replay';
import type { ProcessConfig as ProcessSpawnConfig, SpawnResult } from '../../process-manager/types';
import { logger } from '../../utils/logger';
import {
	getChildProcesses,
	type ChildProcessInfo,
} from '../../process-manager/utils/childProcessInfo';
import { sampleProcessUsage } from '../../process-manager/utils/processUsage';
import { REMOTE_SHELL_PID_REPORT } from '../../process-manager/utils/remoteShellPid';
import { getRemoteChildProcesses } from '../../utils/remote-process-info';
import { addBreadcrumb } from '../../utils/sentry';
import { isWebContentsAvailable } from '../../utils/safe-send';
import {
	withIpcErrorLogging,
	requireProcessManager,
	createHandlerOpts,
} from '../../utils/ipcHandler';
import { getSshRemoteConfig, createSshRemoteStoreAdapter } from '../../utils/ssh-remote-resolver';
import { shellEscape, shellEscapeRemotePath } from '../../utils/shell-escape';
import { takeShellRunEnv } from '../../utils/shell-run-env';
import { resolveSshPath } from '../../utils/cliDetection';
import type { SshRemoteConfig } from '../../../shared/types';
import { buildSshOptionArgs } from '../../../shared/sshOptions';
import { sshRemoteLabel } from '../../../shared/sshConnection';
import { noteSshExit } from '../../ssh-reachability';
import { readHostingSwitches } from '../../federation/hosting-gate';
import { MaestroSettings } from './persistence';
import { getDefaultShell, resolveConfiguredShell } from '../../stores/defaults';
import {
	handleProcessSpawn,
	cancelPendingDesktopSpawns,
	RESTART_COMMITTED_SPAWN_ERROR,
	registerPendingDesktopSpawn,
} from './process/handle-spawn';
import type { SpawnProcessConfig } from './process/spawn-types';
import {
	HOSTED_AGENTS_SETTING,
	isStationPointer,
	liftedOwnerOfProcess,
	liftedSendRefusal,
} from '../../../shared/maestro-lib/agents/lift-pointer';
import {
	isPairedStationRemoteId,
	isPairedStationSession,
	isProcessOfAgent,
	PAIRED_STATION_LOCAL_OP_UNAVAILABLE,
} from '../../../shared/executionTarget';
import { statelessHelperOfProcess } from '../../../shared/maestro-lib/agents/hosted-launch';
import {
	TRANSCRIPT_CHANGED_CHANNEL,
	transcriptChangedArgs,
} from '../../../shared/maestro-lib/client/bridge-frames';
import { installHostedLaunchGuard } from '../../utils/hosted-launch-guard';
import { movedAgentWaitRefusal } from '../../federation/come-home';
import {
	initPermissionRelay,
	resolvePermissionResponse,
	type PermissionDecision,
} from '../../permission-relay';
import {
	initHarnessControl,
	pendingHarnessInteractions,
	resolveHarnessInteractionResponse,
} from '../../harness-control/integration';
import { releaseConcertoHtmlDocument, restoreConcertoHtmlDocument } from '../../concerto-html';
import { displayHostName } from '../../../shared/hostName';

const LOG_CONTEXT = '[ProcessManager]';

/**
 * Helper to create handler options with consistent context
 */
const handlerOpts = createHandlerOpts(LOG_CONTEXT);

/** Extract a fail-closed owner from either an Electron or bridge invocation event. */
function harnessControlOwner(event: { sender?: { id: number }; clientId?: unknown }): {
	webContentsId?: number;
	bridgeClientId?: string;
} {
	if (typeof event.clientId === 'string') return { bridgeClientId: event.clientId };
	return { webContentsId: event.sender?.id };
}

/**
 * How long a terminal spawn waits for its real PID. node-pty on Windows reports
 * pid 0 until ConPTY has connected, which happens asynchronously and gives up
 * after node-pty's own 5 s timeout; a little longer than that covers it.
 */
const TERMINAL_PID_WAIT_MS = 6000;
const TERMINAL_PID_POLL_MS = 25;

/**
 * Resolve a terminal spawn to its real PID before it reaches the renderer.
 *
 * On Windows, node-pty's `IPty.pid` is 0 until the ConPTY connection completes
 * ("Not available until `ready` event emitted", node-pty windowsTerminal), but
 * PtySpawner reads it synchronously. The renderer treats `pid === 0` as "this
 * tab never spawned" (terminalSpawn.ts: "`pid !== 0` is the durable guard"), so
 * a successful Windows spawn reported as pid 0 is spawned again on the next
 * render, which kills the previous PTY, which reports pid 0 again: a respawn
 * loop at render rate that ends with the app crashing.
 *
 * Waits for the PTY this call created (not a successor that may have taken the
 * session id meanwhile), records the PID on the managed process so kill paths
 * that use it (`taskkill /pid`) see the real one, and turns a PTY that never
 * produced a PID, or exited first, into a failed spawn, which the renderer
 * handles without retrying.
 */
async function settleTerminalPid(
	processManager: ProcessManager,
	sessionId: string,
	result: SpawnResult
): Promise<SpawnResult> {
	if (!result.success || result.pid > 0) return result;
	const proc = processManager.get(sessionId);
	const pty = proc?.ptyProcess;
	if (!proc || !pty) return { success: false, pid: 0 };
	const deadline = Date.now() + TERMINAL_PID_WAIT_MS;
	while (Date.now() < deadline) {
		if (processManager.get(sessionId) !== proc) {
			// Exited (or was replaced) before its PID arrived.
			return { success: false, pid: 0 };
		}
		if (pty.pid > 0) {
			proc.pid = pty.pid;
			// Spread keeps `attached` when the spawn reused a live terminal.
			return { ...result, pid: pty.pid };
		}
		await new Promise((resolve) => setTimeout(resolve, TERMINAL_PID_POLL_MS));
	}
	logger.warn('Terminal PTY reported no PID; treating the spawn as failed', LOG_CONTEXT, {
		sessionId,
		waitedMs: TERMINAL_PID_WAIT_MS,
	});
	if (processManager.get(sessionId) === proc) processManager.kill(sessionId);
	return { success: false, pid: 0 };
}

// AgentConfigsData imported from stores/types

/**
 * Name the computer a started terminal's shell is on. Read from the live terminal, never from the
 * request: an attached one stays where it was started, whatever its agent is configured for now.
 * `requested` covers a shell that is gone already, which must not be named after this computer.
 */
function withTerminalComputer(
	processManager: ProcessManager,
	sessionId: string,
	result: SpawnResult,
	requested?: SshRemoteConfig
): SpawnResult {
	if (!result.success) return result;
	const live = processManager.get(sessionId);
	const remote = live ? live.terminalSshRemote : requested;
	return {
		...result,
		computer: remote ? sshRemoteLabel(remote) : displayHostName(os.hostname()),
	};
}

/**
 * Dependencies required for process handler registration
 */
/** Cue process info returned by the getCueProcesses callback */
export interface CueProcessEntry {
	runId: string;
	pid: number;
	command: string;
	args: string[];
	cwd: string;
	toolType: string;
	startTime: number;
	sessionName: string;
	subscriptionName: string;
	eventType: string;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
}

interface ProcessQuery {
	includeChildProcesses?: boolean;
	/** Also return each AI turn's answer text main still holds (`unsentAnswer`), for a quit. */
	includeUnsentAnswer?: boolean;
	/** Skip the 1s TTL cache and perform a fresh scan (used by Process Monitor manual Refresh). */
	bypassCache?: boolean;
	/**
	 * For SSH terminal tabs, ask the remote what the shell is running instead of
	 * scanning the local `ssh` client (which never has children). One ssh round
	 * trip per SSH terminal, so only fail-closed quit and restart checks ask for
	 * it, and the result is never cached.
	 */
	includeRemoteTerminalWork?: boolean;
	/** Sample CPU and memory too. Off by default: only the Process Monitor shows them. */
	includeUsage?: boolean;
}

export interface ProcessHandlerDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
	getMainWindow: () => BrowserWindow | null;
	safeSend?: (channel: string, ...args: unknown[]) => void;
	getWindowForSession?: (sessionId: string) => BrowserWindow | null;
	getWebServer?: () => import('../../web-server/WebServer').WebServer | null;
	sessionsStore: Store<{ sessions: any[] }>;
	groupsStore?: Store<GroupsData>;
	/** Optional callback to get active Cue run processes for Process Monitor */
	getCueProcesses?: () => CueProcessEntry[];
	/**
	 * Optional reactive limit replay controller. When `maestro-p` exits with
	 * code 2 (Max-plan quota hit mid-turn), the controller respawns the same
	 * turn under `claude --print` so the user sees one continuous response.
	 * Optional so test harnesses and CLI paths that don't run the replay flow
	 * can omit it cleanly.
	 */
	interactiveReplayController?: InteractiveReplayController<ProcessSpawnConfig>;
	/** Returns true once a restart or update install is committed in main. */
	isRestartCommitted?: () => boolean;
}

/**
 * Register all Process-related IPC handlers.
 *
 * These handlers manage process lifecycle operations:
 * - spawn: Start a new process for a session
 * - write: Send input to a process
 * - interrupt: Send SIGINT to a process
 * - kill: Terminate a process
 * - resize: Resize PTY dimensions
 * - getActiveProcesses: List all running processes
 * - runCommand: Execute a single command and capture output
 */
export function registerProcessHandlers(deps: ProcessHandlerDependencies): void {
	const ACTIVE_PROCESSES_CACHE_TTL_MS = 1000;
	type ActiveProcessCacheKey = 'with-children' | 'no-children';
	interface ActiveProcessCacheEntry {
		signature: string;
		expiresAt: number;
		promise?: Promise<Array<Record<string, unknown>>>;
		result?: Array<Record<string, unknown>>;
	}
	const activeProcessesCache = new Map<ActiveProcessCacheKey, ActiveProcessCacheEntry>();
	const watchedProcessManagers = new WeakSet<object>();
	const invalidateActiveProcessesCache = (): void => {
		activeProcessesCache.clear();
	};
	const watchProcessManagerForCacheInvalidation = (processManager: ProcessManager): void => {
		if (watchedProcessManagers.has(processManager)) return;
		watchedProcessManagers.add(processManager);
		if (typeof processManager.on === 'function') {
			processManager.on('exit', invalidateActiveProcessesCache);
		}
	};
	const computeActiveProcessesSignature = (
		processes: ReturnType<ProcessManager['getAll']>,
		relayTurns: ReturnType<typeof getLiveRelayConversationTurns>,
		cueProcesses: CueProcessEntry[]
	): string => {
		const parts: string[] = [];
		for (let i = 0; i < processes.length; i++) {
			const p = processes[i];
			parts.push(
				`m:${p.sessionId}:${p.pid ?? ''}:${p.isTerminal ? 1 : 0}:${p.startTime ?? ''}:${p.toolType ?? ''}`
			);
		}
		for (let i = 0; i < relayTurns.length; i++) {
			const r = relayTurns[i];
			parts.push(`r:${r.sessionId}:${r.pid ?? ''}:${r.startTime ?? ''}`);
		}
		for (let i = 0; i < cueProcesses.length; i++) {
			const c = cueProcesses[i];
			parts.push(`c:${c.runId}:${c.pid}:${c.startTime}`);
		}
		return parts.join('|');
	};

	// One observer per actual SSH terminal, rather than per attach request.
	const sshTerminalExits = new Map<
		string,
		{
			process: NonNullable<ReturnType<ProcessManager['get']>>;
			dispose: () => void;
		}
	>();
	ipcMain.handle('process:getHeadlessActivity', () => getHeadlessAgentActivity());
	const {
		getProcessManager,
		getAgentDetector,
		agentConfigsStore,
		settingsStore,
		getMainWindow,
		safeSend,
	} = deps;

	/**
	 * What an SSH terminal tab's shell is running on its remote, or `null` when
	 * that cannot be told: the remote is gone or disabled, the shell never
	 * reported its pid, or the remote did not answer. Fail-closed callers read
	 * `null` as busy, as they do for a local scan that fails.
	 *
	 * The question goes to the host the terminal connected to (`connectedWith`),
	 * not the remote's current settings: after an edit to its host, port or
	 * user, the saved pid would be looked up on another machine, which could
	 * report nothing and let a restart cut the running command.
	 */
	const getSshTerminalChildProcesses = async (
		connectedWith: SshRemoteConfig,
		remoteShellPid: number | undefined
	): Promise<ChildProcessInfo[] | null> => {
		if (!remoteShellPid) return null;
		const stillConfigured = getSshRemoteConfig(createSshRemoteStoreAdapter(settingsStore), {
			sessionSshConfig: { enabled: true, remoteId: connectedWith.id },
		}).config;
		if (!stillConfigured) return null;
		return getRemoteChildProcesses(connectedWith, remoteShellPid);
	};

	// The launches that skip process:spawn (group chat, consults, Cue, groomed one-shots) check a
	// hosted agent against the same records this handler's backstop reads.
	installHostedLaunchGuard({
		sessions: () => deps.sessionsStore.get('sessions', []),
		hostedEnabled: () => readHostingSwitches(settingsStore)[HOSTED_AGENTS_SETTING],
		runTurn: async (turn) =>
			(await import('../../utils/hosted-agent-turn')).runHostedAgentTurn(turn),
	});

	// Wire the Claude Code permission relay: surface requests to the renderer
	// and clean up per-spawn bindings when a process exits.
	initPermissionRelay(getMainWindow, getProcessManager());
	initHarnessControl(
		{
			getMainWindow,
			getWindowForSession: deps.getWindowForSession,
		},
		getProcessManager()
	);

	// Manual renderer closes are ownership events, not remote Movement/Cadenza
	// mutations. Release their isolated documents explicitly so closed mockups do
	// not retain memory or consume the bounded registry.
	ipcMain.on('concerto-html:release', (_event, surface: unknown, id: unknown) => {
		if ((surface !== 'movement' && surface !== 'cadenza') || typeof id !== 'string' || !id) {
			return;
		}
		releaseConcertoHtmlDocument(surface, id);
	});

	ipcMain.handle(
		'concerto-html:restore',
		withIpcErrorLogging(
			handlerOpts('restoreConcertoHtmlDocument'),
			async (surface: unknown, id: unknown, html: unknown) => {
				if (
					(surface !== 'movement' && surface !== 'cadenza') ||
					typeof id !== 'string' ||
					!id ||
					typeof html !== 'string'
				) {
					throw new Error('Invalid Concerto HTML restore request');
				}
				return restoreConcertoHtmlDocument(surface, id, html);
			}
		)
	);

	ipcMain.handle('process:getPendingPermissions', () => getPendingPermissionSnapshot());

	// Renderer -> main: the user's allow/deny decision for a relayed request.
	ipcMain.handle(
		'permission:respond',
		(_event, requestId: string, decision: PermissionDecision) => {
			return resolvePermissionResponse(requestId, decision);
		}
	);
	ipcMain.handle('harnessControl:listPending', (event) =>
		pendingHarnessInteractions(harnessControlOwner(event))
	);
	ipcMain.handle('harnessControl:respond', (event, response: unknown) =>
		resolveHarnessInteractionResponse(response, harnessControlOwner(event))
	);

	const isPairedStationProcess = (
		processSessionId: string,
		sessionSshRemoteConfig?: { enabled?: boolean; remoteId?: string | null }
	): boolean => {
		if (isPairedStationRemoteId(sessionSshRemoteConfig?.remoteId)) return true;
		const sessions = deps.sessionsStore?.get('sessions', []) ?? [];
		return sessions.some(
			(session) =>
				!!session &&
				typeof session.id === 'string' &&
				isProcessOfAgent(processSessionId, session.id) &&
				isPairedStationSession(session)
		);
	};

	// Spawn a new process for a session
	// Supports agent-specific argument builders for batch mode, JSON output, resume, read-only mode, YOLO mode
	ipcMain.handle('process:spawn', async (event, config: SpawnProcessConfig) => {
		if (deps.isRestartCommitted?.()) {
			throw new Error(RESTART_COMMITTED_SPAWN_ERROR);
		}
		// Paired Zero-SSH Federation station sessions never spawn local or SSH processes on the hub.
		if (isPairedStationProcess(config.sessionId, config.sessionSshRemoteConfig)) {
			throw new Error(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
		}
		// A lifted agent runs on its Federation host now. Its local copy keeps every tab, but no turn
		// of it may start here: it would resume the provider session the host owns. Shell tabs stay,
		// and so does a named stateless helper (`HOSTED_STATELESS_HELPERS`): it writes nothing into
		// the agent, so it runs over the record's SSH remote exactly as it does for an SSH agent.
		// With hosting off the agent is on its way home (`src/main/federation/come-home.ts`): the
		// window holds its messages in the queue until then, and this refuses any other path.
		if (config.toolType !== 'terminal') {
			const lifted = liftedOwnerOfProcess(deps.sessionsStore.get('sessions', []), config.sessionId);
			const refusal =
				lifted &&
				(isStationPointer(lifted.liftedTo) ||
					!statelessHelperOfProcess(config.sessionId, lifted.id)) &&
				(liftedSendRefusal(lifted, readHostingSwitches(settingsStore)[HOSTED_AGENTS_SETTING]) ??
					movedAgentWaitRefusal(lifted));
			if (refusal) throw new Error(refusal);
		}
		// A web/CLI caller cannot assert the native renderer's submitted log boundary.
		if ('clientId' in event || (event as { type?: string }).type === 'bridge')
			config = { ...config, transcriptBoundaryId: undefined };
		if (config.transcriptBoundaryId) {
			const agent = deps.sessionsStore
				.get('sessions', [])
				.find((session) =>
					session.aiTabs?.some(
						(tab: { id: string }) => `${session.id}-ai-${tab.id}` === config.sessionId
					)
				);
			const owner = agent && deps.getWindowForSession?.(agent.id);
			if (
				!owner ||
				!event.sender ||
				event.sender.id !== owner.webContents.id ||
				event.sender.isDestroyed()
			)
				config = { ...config, transcriptBoundaryId: undefined };
		}
		let hostQueueAgent: Awaited<ReturnType<AgentDetector['getAgent']>> | undefined;
		let hostLocalConfig: string | undefined;
		let hostSystemPrompt: string | undefined;
		const assertOwner = () => {
			const agent = deps.sessionsStore
				.get('sessions', [])
				.find((s) =>
					s.aiTabs?.some((t: { id: string }) => `${s.id}-ai-${t.id}` === config.sessionId)
				);
			const owner = agent && deps.getWindowForSession?.(agent.id);
			if (
				!agent ||
				!owner ||
				!event.sender ||
				'clientId' in event ||
				event.sender.id !== owner.webContents.id ||
				event.sender.isDestroyed()
			)
				throw new Error('DispatchWindowOwnerMismatch');
			const tab = agent.aiTabs.find(
				(t: { id: string }) => `${agent.id}-ai-${t.id}` === config.sessionId
			);
			const item = agent.executionQueue?.find(
				(i: { id: string }) => i.id === config.pianolaQueueItemId
			);
			const readOnly = queuedItemRunsReadOnly(item, tab);
			let expected = item?.text?.trim() ? item.text : getPrompt('image-only-default');
			if (item?.crossAgentMention) {
				if (!hostQueueAgent || hostQueueAgent.id !== agent.toolType)
					throw new Error('DispatchAgentUnavailable');
				expected = queueLocalPrompt(item as PianolaQueueItem, agent.id, {
					agents: deps.sessionsStore.get('sessions', []),
					groups: (deps.groupsStore?.get('groups', []) ?? []).map((group) => ({ ...group })),
				});
				const settings = item.turnSettings;
				// The owner transports a request. Every executable field is host-derived;
				// renderer prompt/context/args/system-prompt overrides confer no authority.
				const local: SpawnProcessConfig = {
					sessionId: config.sessionId,
					pianolaDispatchId: config.pianolaDispatchId,
					pianolaQueueItemId: config.pianolaQueueItemId,
					pianolaQueueStepId: config.pianolaQueueStepId,
					transcriptBoundaryId: config.transcriptBoundaryId,
					tabId: tab.id,
					toolType: agent.toolType,
					cwd: agent.cwd,
					command: hostQueueAgent.path || hostQueueAgent.binaryName,
					args: [...(hostQueueAgent.apiModeArgs ?? hostQueueAgent.args)],
					agentSessionId: tab.agentSessionId ?? undefined,
					prompt: prependProviderHandoff(
						prependNewSessionMessageOnFirstTurn(
							expected,
							agent.newSessionMessage,
							tab.agentSessionId
						),
						tab.pendingProviderHandoff,
						agent.toolType
					),
					images: item.images,
					sessionCustomModel: settings ? settings.model : (tab.customModel ?? agent.customModel),
					sessionCustomEffort: settings
						? settings.effort
						: (tab.customEffort ?? agent.customEffort),
					sessionCyberAccessProgram: queuedCyberAccessProgram(
						settings,
						tab.cyberAccessProgram ?? agent.cyberAccessProgram
					),
					readOnlyMode: readOnly,
					permissionMode: readOnly ? 'readonly' : resolveTabPermissionMode(tab),
					sessionCustomPath: agent.customPath,
					sessionCustomArgs: agent.customArgs,
					sessionCustomEnvVars: agent.customEnvVars,
					sessionCustomContextWindow: agent.customContextWindow,
					sessionAdditionalDirectories: agent.additionalDirectories,
					sessionSshRemoteConfig: agent.sessionSshRemoteConfig,
				};
				if (hostLocalConfig !== undefined && hostLocalConfig !== canonicalJson(local))
					throw new Error('DispatchQueueSpawnIntentMismatch');
				hostLocalConfig = canonicalJson(local);
				config = { ...local, appendSystemPrompt: hostSystemPrompt };
			}
			const settings = item?.turnSettings;
			if (
				!item ||
				item.pendingAdmissionId !== config.pianolaDispatchId ||
				item.type !== 'message' ||
				item.agentContext ||
				config.toolType !== agent.toolType ||
				config.cwd !== agent.cwd ||
				config.agentSessionId !== (tab.agentSessionId ?? undefined) ||
				config.prompt !==
					prependProviderHandoff(
						prependNewSessionMessageOnFirstTurn(
							expected,
							agent.newSessionMessage,
							tab.agentSessionId
						),
						tab.pendingProviderHandoff,
						agent.toolType
					) ||
				config.sessionCustomModel !==
					(settings ? settings.model : (tab.customModel ?? agent.customModel)) ||
				config.sessionCustomEffort !==
					(settings ? settings.effort : (tab.customEffort ?? agent.customEffort)) ||
				config.sessionCyberAccessProgram !==
					queuedCyberAccessProgram(settings, tab.cyberAccessProgram ?? agent.cyberAccessProgram) ||
				config.readOnlyMode !== readOnly ||
				config.permissionMode !== (readOnly ? 'readonly' : resolveTabPermissionMode(tab)) ||
				canonicalJson(config.images ?? []) !== canonicalJson(item.images ?? []) ||
				[
					'customPath',
					'customArgs',
					'customEnvVars',
					'customContextWindow',
					'additionalDirectories',
					'sessionSshRemoteConfig',
				].some(
					(key) =>
						canonicalJson(
							config[
								key === 'sessionSshRemoteConfig'
									? key
									: (`session${key[0].toUpperCase()}${key.slice(1)}` as keyof SpawnProcessConfig)
							] ?? null
						) !== canonicalJson(agent[key] ?? null)
				)
			)
				throw new Error('DispatchQueueSpawnIntentMismatch');
		};
		return withIpcErrorLogging(handlerOpts('spawn'), async () => {
			if (config.pianolaQueueItemId) {
				hostQueueAgent = await getAgentDetector()?.getAgent(config.toolType);
				assertOwner();
				if (config.pianolaDispatchId !== config.pianolaQueueItemId)
					throw new Error('DispatchIdentityMismatch');
				const server = deps.getWebServer?.();
				if (!server) throw new Error('DispatchQueueDrainUnavailable');
				const agent = deps.sessionsStore
					.get('sessions', [])
					.find((s) =>
						s.aiTabs?.some((t: { id: string }) => `${s.id}-ai-${t.id}` === config.sessionId)
					);
				const tab = agent?.aiTabs?.find(
					(t: { id: string }) => `${agent.id}-ai-${t.id}` === config.sessionId
				);
				if (hostLocalConfig) {
					hostSystemPrompt = await buildMaestroSystemPromptForSession(agent, {
						activeTabId: tab.id,
					});
					assertOwner();
				}
				const prepared = await server.prepareQueueSpawnFromMain(
					agent.id,
					tab.id,
					config.pianolaQueueItemId,
					assertOwner,
					undefined,
					config.pianolaQueueStepId
				);
				if (prepared.reconciled)
					return {
						success: true,
						pid: -1,
						pianolaRunId: prepared.runId,
						pianolaQueueReconciled: true,
					};
			}
			const spawned = await handleProcessSpawn(config, {
				getProcessManager,
				getAgentDetector,
				agentConfigsStore,
				settingsStore,
				getMainWindow,
				safeSend,
				sessionsStore: deps.sessionsStore,
				groupsStore: deps.groupsStore,
				interactiveReplayController: deps.interactiveReplayController,
				assertQueueOwner: config.pianolaQueueItemId ? assertOwner : undefined,
				isRestartCommitted: deps.isRestartCommitted,
			});
			invalidateActiveProcessesCache();
			return spawned;
		})(event);
	});

	// Write data to a process
	ipcMain.handle(
		'process:write',
		withIpcErrorLogging(handlerOpts('write'), async (sessionId: string, data: string) => {
			const processManager = requireProcessManager(getProcessManager);
			logger.debug(`Writing to process: ${sessionId}`, LOG_CONTEXT, {
				sessionId,
				dataLength: data.length,
			});
			return processManager.write(sessionId, data);
		})
	);

	// Chat steering: hand text to a Claude turn that is ALREADY RUNNING so claude can
	// fold it into the loop in flight. Distinct from `process:write`, which writes
	// raw bytes to stdin - a maestro-p turn's stdin is already closed, and the TUI
	// needs the text typed into its composer with the screen checked first. See
	// src/shared/chatSteering.ts.
	ipcMain.handle(
		'process:steer',
		withIpcErrorLogging(handlerOpts('steer'), async (sessionId: string, text: string) => {
			const processManager = requireProcessManager(getProcessManager);
			logger.debug(`Steering running turn: ${sessionId}`, LOG_CONTEXT, {
				sessionId,
				textLength: text.length,
			});
			return processManager.steer(sessionId, text);
		})
	);

	ipcMain.handle(
		'process:broadcast-user-input',
		withIpcErrorLogging(
			handlerOpts('broadcast-user-input'),
			async (payload: {
				originId: string;
				sessionId: string;
				tabId?: string;
				inputMode: 'ai' | 'terminal';
				entry: {
					id: string;
					timestamp: number;
					source: 'user';
					text: string;
					images?: string[];
					readOnly?: boolean;
					forceParallel?: boolean;
				};
			}) => {
				if (safeSend) {
					safeSend('process:user-input', payload);
					return;
				}
				const mainWindow = getMainWindow();
				if (mainWindow && isWebContentsAvailable(mainWindow)) {
					mainWindow.webContents.send('process:user-input', payload);
				}
			}
		)
	);

	// A tab's transcript grew outside a turn (`/skills`, `/history` run for a Federation client):
	// tell this host's clients to read the tab again, as a headless host does.
	ipcMain.handle(
		'process:broadcast-transcript-changed',
		withIpcErrorLogging(
			handlerOpts('broadcast-transcript-changed'),
			async (sessionId: unknown, tabId: unknown) => {
				if (typeof sessionId !== 'string' || typeof tabId !== 'string') return;
				if (!sessionId || !tabId) return;
				safeSend?.(TRANSCRIPT_CHANGED_CHANNEL, ...transcriptChangedArgs(sessionId, tabId));
			}
		)
	);

	// Send SIGINT to a process
	ipcMain.handle(
		'process:interrupt',
		withIpcErrorLogging(handlerOpts('interrupt'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			invalidateActiveProcessesCache();
			const cancelledPendingSpawn = cancelPendingDesktopSpawns(sessionId);
			if (
				!processManager.get(sessionId) &&
				(cancelledPendingSpawn || cancelRelayConversationTurn(sessionId))
			)
				return true;
			logger.info(`Interrupting process: ${sessionId}`, LOG_CONTEXT, { sessionId });
			return processManager.interrupt(sessionId);
		})
	);

	// Kill a process
	ipcMain.handle(
		'process:kill',
		withIpcErrorLogging(handlerOpts('kill'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			invalidateActiveProcessesCache();
			const cancelledPendingSpawn = cancelPendingDesktopSpawns(sessionId);
			if (
				!processManager.get(sessionId) &&
				(cancelledPendingSpawn || cancelRelayConversationTurn(sessionId))
			)
				return true;
			logger.info(`Killing process: ${sessionId}`, LOG_CONTEXT, { sessionId });
			// Detach any interactive replay listener. A user-initiated kill
			// shouldn't trigger an API-mode replay even if it happens to exit 2.
			deps.interactiveReplayController?.clearInteractiveReplay(sessionId);
			// Add breadcrumb for crash diagnostics (MAESTRO-5A/4Y)
			await addBreadcrumb('agent', `Kill: ${sessionId}`, { sessionId });
			return processManager.kill(sessionId);
		})
	);
	ipcMain.handle('process:closeAgent', (_event, agentId: string) => {
		const processManager = requireProcessManager(getProcessManager);
		invalidateActiveProcessesCache();
		processManager.closeAgent(agentId);
		return true;
	});

	// Resize PTY dimensions
	ipcMain.handle(
		'process:resize',
		withIpcErrorLogging(
			handlerOpts('resize'),
			async (sessionId: string, cols: number, rows: number) => {
				const processManager = requireProcessManager(getProcessManager);
				return processManager.resize(sessionId, cols, rows);
			}
		)
	);

	// Get all active processes managed by the ProcessManager (and Cue runs if available)
	ipcMain.handle(
		'process:getActiveProcesses',
		withIpcErrorLogging(handlerOpts('getActiveProcesses'), async (options?: ProcessQuery) => {
			const processManager = requireProcessManager(getProcessManager);
			watchProcessManagerForCacheInvalidation(processManager);
			const includeChildProcesses = options?.includeChildProcesses !== false;
			const includeUnsentAnswer = options?.includeUnsentAnswer === true;
			const includeRemoteTerminalWork = options?.includeRemoteTerminalWork === true;
			const bypassCache = options?.bypassCache === true;
			const processes = processManager.getAll();
			const relayTurns = getLiveRelayConversationTurns();
			const cueProcesses = deps.getCueProcesses?.() ?? [];

			const buildResult = async (): Promise<Array<Record<string, unknown>>> => {
				// Return serializable process info (exclude non-serializable PTY/child process objects)
				// For terminal processes, also fetch child processes to show what's running inside the shell
				const result: Array<Record<string, unknown>> = await Promise.all(
					processes.map(async (p) => {
						const entry: Record<string, unknown> = {
							sessionId: p.sessionId,
							toolType: p.toolType,
							pid: p.pid,
							cwd: p.cwd,
							isTerminal: p.isTerminal,
							isBatchMode: p.isBatchMode || false,
							...(p.toolType === 'codex' && {
								codexTransport: p.codexAppServer ? 'app-server' : 'exec',
							}),
							startTime: p.startTime,
							command: p.command,
							args: p.args,
							maestroEnvVars: p.maestroEnvVars,
							sshRemoteCommand: p.sshRemoteCommand,
						};
						// A stream-json provider's answer reaches the tab only when its turn ends: a confirmed
						// quit reads it here so the cut turn keeps what it streamed (F-H6-4).
						if (includeUnsentAnswer && !p.resultEmitted && p.streamedText) {
							entry.unsentAnswer = p.streamedText;
						}
						// A durable SSH turn the quit detaches keeps running on its remote and
						// reattaches at the next launch (ProcessManager.kill): it is not cut.
						if (includeUnsentAnswer && p.detachDurableTurn && p.interrupted !== true) {
							entry.outlivesQuit = true;
						}
						if (includeChildProcesses && p.isTerminal) {
							// A Windows ConPTY terminal has pid 0 until settleTerminalPid fills it
							// in. Its children cannot be scanned yet, so report them unknown and let
							// a fail-closed caller hold the restart instead of reading it as idle.
							const children =
								includeRemoteTerminalWork && p.terminalSshRemote
									? await getSshTerminalChildProcesses(p.terminalSshRemote, p.remoteShellPid)
									: p.pid
										? await getChildProcesses(p.pid, { reportUnknown: true })
										: null;
							if (children === null) {
								entry.childProcessesUnknown = true;
							} else if (children.length > 0) {
								entry.childProcesses = children;
							}
						}
						return entry;
					})
				);

				// Direct Host Relay runners do not spawn through ProcessManager. Include
				// their authoritative registry so renderer reloads can restore Stop.
				const managedIds = new Set(result.map((entry) => entry.sessionId));
				for (const turn of relayTurns) {
					if (!managedIds.has(turn.sessionId)) result.push(turn);
				}

				// Append active Cue run processes if available
				for (const cue of cueProcesses) {
					result.push({
						sessionId: `cue-run-${cue.runId}`,
						toolType: cue.toolType,
						pid: cue.pid,
						cwd: cue.cwd,
						isTerminal: false,
						isBatchMode: false,
						startTime: cue.startTime,
						command: cue.command,
						args: cue.args,
						sshRemoteCommand: cue.sshRemoteCommand,
						isCueRun: true,
						cueRunId: cue.runId,
						cueSessionName: cue.sessionName,
						cueSubscriptionName: cue.subscriptionName,
						cueEventType: cue.eventType,
					});
				}
				return result;
			};

			let result: Array<Record<string, unknown>>;
			if (includeUnsentAnswer || includeRemoteTerminalWork) {
				// Quit-time unsent answer snapshots must always reflect live streamedText state,
				// and a remote terminal check answers a fail-closed check that must be fresh.
				result = await buildResult();
			} else {
				const cacheKey: ActiveProcessCacheKey = includeChildProcesses
					? 'with-children'
					: 'no-children';
				const signature = computeActiveProcessesSignature(processes, relayTurns, cueProcesses);
				const now = Date.now();
				const cached = activeProcessesCache.get(cacheKey);
				if (
					!bypassCache &&
					cached &&
					cached.signature === signature &&
					cached.result &&
					now < cached.expiresAt
				) {
					result = cached.result.slice();
				} else if (!bypassCache && cached && cached.signature === signature && cached.promise) {
					result = (await cached.promise).slice();
				} else {
					const entry: ActiveProcessCacheEntry = { signature, expiresAt: 0 };
					const pending = buildResult()
						.then((built) => {
							if (activeProcessesCache.get(cacheKey) === entry) {
								entry.result = built;
								entry.promise = undefined;
								entry.expiresAt = Date.now() + ACTIVE_PROCESSES_CACHE_TTL_MS;
							}
							return built;
						})
						.catch((error) => {
							if (activeProcessesCache.get(cacheKey) === entry) {
								activeProcessesCache.delete(cacheKey);
							}
							throw error;
						});
					entry.promise = pending;
					activeProcessesCache.set(cacheKey, entry);
					result = (await pending).slice();
				}
			}

			if (options?.includeUsage) {
				// An SSH process is only the local ssh client. Its figures would pass for
				// the remote agent's, so it reports none.
				const remotePids = new Set([
					...processes.filter((p) => p.sshRemoteCommand || p.sshRemoteId).map((p) => p.pid),
					...cueProcesses.filter((cue) => cue.sshRemoteCommand).map((cue) => cue.pid),
				]);
				const localPids = result
					.map((entry) => entry.pid as number)
					// 0 is a turn with no process of its own (a relay turn) or a terminal still starting.
					.filter((pid) => pid > 0 && !remotePids.has(pid));
				const usage = await sampleProcessUsage(localPids);
				// Copies: the entries are shared with the result cache, whose other readers
				// did not ask for figures and would get stale ones.
				result = result.map((entry) => ({ ...entry, ...usage.get(entry.pid as number) }));
			}

			// A renderer asking for the live turns has restored its tabs and can
			// hear their output: durable SSH turns from the last run reattach once
			// this answer, which shows their tabs busy, is built and on its way.
			setImmediate(() => processManager.startRestoredDurableTurns());
			return result;
		})
	);

	// Check whether a terminal tab's PTY currently has a non-shell foreground process.
	// Compares node-pty's `process` (foreground process name) to the basename of the
	// shell we spawned. Used by Cmd+W to warn before closing a busy terminal.
	ipcMain.handle(
		'process:isTerminalBusy',
		withIpcErrorLogging(handlerOpts('isTerminalBusy'), async (sessionId: string) => {
			const processManager = requireProcessManager(getProcessManager);
			const managed = processManager.get(sessionId);
			if (!managed?.ptyProcess || !managed.command) return false;
			const foreground = managed.ptyProcess.process;
			if (!foreground) return false;
			return path.basename(managed.command) !== foreground;
		})
	);

	// Spawn a terminal tab PTY process.
	// Uses session ID format {sessionId}-terminal-{tabId} so PtySpawner forwards raw output.
	// SSH remote support: if the session has SSH config enabled, the shell command is
	// wrapped with ssh to execute on the remote host.
	ipcMain.handle(
		'process:spawnTerminalTab',
		withIpcErrorLogging(
			handlerOpts('spawnTerminalTab'),
			async (config: {
				sessionId: string;
				cwd: string;
				oneShotCommand?: unknown;
				oneShotSshBinding?: unknown;
				shell?: string;
				shellArgs?: string;
				shellEnvVars?: Record<string, string>;
				cols?: number;
				rows?: number;
				// Agent type (e.g. 'claude-code') - used to resolve agent-level customEnvVars
				toolType?: string;
				// Session-level custom env vars (override agent-level)
				sessionCustomEnvVars?: Record<string, string>;
				// Leave out this machine's global and agent-level env: a login on the host
				// of a hosted agent, whose turns never get them
				ownEnvOnly?: boolean;
				// Per-session SSH remote config
				sessionSshRemoteConfig?: {
					enabled: boolean;
					remoteId: string | null;
					workingDirOverride?: string;
				};
			}) => {
				if (deps.isRestartCommitted?.()) {
					throw new Error(RESTART_COMMITTED_SPAWN_ERROR);
				}
				const { oneShotCommand, oneShotSshBinding } = config;
				if (oneShotCommand !== undefined && typeof oneShotCommand !== 'string') {
					return {
						success: false,
						pid: 0,
						error: 'The one-shot terminal command must be a string.',
					};
				}
				const changedDestination = {
					success: false,
					pid: 0,
					error: 'The terminal destination changed or is unavailable. Run the code block again.',
				};
				if (
					oneShotCommand &&
					oneShotSshBinding !== undefined &&
					!config.sessionSshRemoteConfig?.enabled
				) {
					return changedDestination;
				}
				if (isPairedStationProcess(config.sessionId, config.sessionSshRemoteConfig)) {
					logger.warn(
						'Refusing terminal tab spawn for paired Zero-SSH station session',
						LOG_CONTEXT,
						{
							sessionId: config.sessionId,
						}
					);
					throw new Error(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
				}
				const processManager = requireProcessManager(getProcessManager);

				// Resolve shell: prefer config.shell, then settings default
				const globalShellEnvVars = config.ownEnvOnly
					? {}
					: (settingsStore.get('shellEnvVars', {}) as Record<string, string>);
				let shellToUse = config.shell || settingsStore.get('defaultShell', getDefaultShell());
				const customShellPath = settingsStore.get('customShellPath', '');
				if (customShellPath && (customShellPath as string).trim()) {
					shellToUse = (customShellPath as string).trim();
				}

				// Resolve agent-level custom env vars from agent config store
				let agentCustomEnvVars: Record<string, string> = {};
				if (config.toolType && !config.ownEnvOnly) {
					const allConfigs = agentConfigsStore.get('configs', {});
					const agentConfig = allConfigs[config.toolType];
					if (agentConfig?.customEnvVars) {
						agentCustomEnvVars = agentConfig.customEnvVars;
					}
				}

				// Merge env vars: global → agent-level → session-level → per-invocation
				// Each layer takes precedence over the previous
				const mergedEnvVars = {
					...globalShellEnvVars,
					...agentCustomEnvVars,
					...(config.sessionCustomEnvVars || {}),
					...(config.shellEnvVars || {}),
				};

				logger.info(`Spawning terminal tab: ${config.sessionId}`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cwd: config.cwd,
					shell: shellToUse,
					cols: config.cols,
					rows: config.rows,
					hasSshConfig: !!config.sessionSshRemoteConfig?.enabled,
				});

				// SSH remote support for terminal tabs
				if (config.sessionSshRemoteConfig?.enabled) {
					const sshStoreAdapter = createSshRemoteStoreAdapter(settingsStore);
					const sshResult = getSshRemoteConfig(sshStoreAdapter, {
						sessionSshConfig: config.sessionSshRemoteConfig,
					});
					if (
						oneShotCommand &&
						(!sshResult.config ||
							oneShotSshBinding !==
								canonicalJson({
									remote: sshResult.config,
									cwd: config.sessionSshRemoteConfig.workingDirOverride,
								}))
					) {
						return changedDestination;
					}
					if (sshResult.config) {
						logger.info(`Terminal tab will connect via SSH`, LOG_CONTEXT, {
							sessionId: config.sessionId,
							remoteName: sshResult.config.name,
							remoteHost: sshResult.config.host,
							hasWorkingDirOverride: !!config.sessionSshRemoteConfig.workingDirOverride,
						});
						// For SSH terminal tabs we spawn ssh interactively so xterm.js can interact
						const sshArgs: string[] = [];

						// SSH options for reliable connection, plus this remote's overrides.
						// The 'interactive' context deliberately drops BatchMode (the user is
						// at the keyboard and may need to answer a passphrase prompt),
						// RequestTTY (the -t below does that job), and LogLevel (someone is
						// watching this terminal, so SSH's own warnings are the diagnostics).
						sshArgs.push(
							...buildSshOptionArgs(sshResult.config.sshOptions, { context: 'interactive' })
						);

						if (sshResult.config.privateKeyPath) {
							sshArgs.push('-i', sshResult.config.privateKeyPath);
						}
						// Match agent launches so a default Port in ~/.ssh/config cannot
						// redirect commands for a remote configured with an explicit port.
						const port = sshResult.config.port ?? 22;
						if (!sshResult.config.useSshConfig || port !== 22) {
							sshArgs.push('-p', String(port));
						}

						// -t forces PTY allocation, required for interactive SSH terminals
						// regardless of whether a remote command is specified.
						sshArgs.push('-t');

						const workingDirOverride = config.sessionSshRemoteConfig.workingDirOverride;

						// Destination: user@host or just host
						sshArgs.push(
							sshResult.config.username
								? `${sshResult.config.username}@${sshResult.config.host}`
								: sshResult.config.host
						);

						// Build remote command parts
						const remoteParts: string[] = [];

						// Remote command (must come after destination)
						if (workingDirOverride) {
							// Tilde-aware: `~/proj` reaches the remote as `"$HOME/proj"` so the
							// shell expands it. The same rule every other remote `cd` uses.
							remoteParts.push(`cd ${shellEscapeRemotePath(workingDirOverride)}`);
						}

						// Export merged env vars on the remote side
						const envExports: string[] = [];
						for (const [key, value] of Object.entries(mergedEnvVars)) {
							if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key)) {
								envExports.push(`export ${key}=${shellEscape(value)}`);
							}
						}
						if (envExports.length > 0) {
							remoteParts.push(envExports.join(' && '));
						}

						// Report the remote shell's pid (the shell `exec` keeps it) so a quit
						// or restart check can ask the remote what the terminal is running.
						remoteParts.push(REMOTE_SHELL_PID_REPORT);
						// `-l` makes the remote shell a LOGIN shell, matching what the user gets from
						// a plain `ssh host`. Because we pass a remote command, sshd runs it under a
						// non-login shell, so without `-l` the login profiles never run. On macOS that
						// means /etc/zprofile never calls /usr/libexec/path_helper, and the terminal is
						// missing every /etc/paths + /etc/paths.d entry (/opt/homebrew/bin, TeX, etc.)
						// while still having the ~/.zshrc additions. Local terminals already spawn with
						// `-l -i` (see PtySpawner), so this keeps remote terminals consistent.
						remoteParts.push(
							oneShotCommand
								? `exec "$SHELL" -l -i -c ${shellEscape(oneShotCommand)}`
								: 'exec "$SHELL" -l'
						);
						sshArgs.push(remoteParts.join(' && '));

						// The terminal shows ssh's own error text; also tell the reachability
						// tracker, so a host that dropped raises the same dialog as an agent.
						const terminalSessionId = config.sessionId;
						const remoteId = sshResult.config.id;
						const pending = oneShotCommand
							? registerPendingDesktopSpawn(terminalSessionId)
							: undefined;
						let dispose: (() => void) | undefined;
						let settledSuccessfully = false;
						try {
							const command = await resolveSshPath();
							if (deps.isRestartCommitted?.()) {
								throw new Error(RESTART_COMMITTED_SPAWN_ERROR);
							}
							if (pending?.signal.aborted) {
								return { success: false, pid: 0, error: 'The terminal command was cancelled.' };
							}
							const result = processManager.spawn({
								sessionId: config.sessionId,
								reuseTerminal: true,
								toolType: 'terminal',
								cwd: os.homedir(),
								command,
								args: sshArgs,
								terminalSshRemote: { ...sshResult.config },
								...(oneShotCommand && { oneShotCommand }),
								shellEnvVars: mergedEnvVars,
								cols: config.cols || 80,
								rows: config.rows || 24,
							});
							const ownedProcess = processManager.get(terminalSessionId);
							const previous = sshTerminalExits.get(terminalSessionId);
							if (previous && previous.process !== ownedProcess) previous.dispose();
							// A reused process keeps its original host's observer. A new
							// process must actually exist before we can observe its exit.
							if (result.success && !result.attached && ownedProcess) {
								let active = true;
								const release = () => {
									if (!active) return;
									active = false;
									processManager.off('exit', onTerminalExit);
									if (sshTerminalExits.get(terminalSessionId)?.dispose === release) {
										sshTerminalExits.delete(terminalSessionId);
									}
								};
								const onTerminalExit = (exitedId: string, exitCode: number) => {
									if (exitedId !== terminalSessionId || !active) return;
									const current = processManager.get(terminalSessionId);
									release();
									// ExitHandler removes an exited process before emitting.
									// A successor with this ID is not the captured terminal.
									if (!current || current === ownedProcess) noteSshExit(remoteId, exitCode);
								};
								dispose = release;
								sshTerminalExits.set(terminalSessionId, {
									process: ownedProcess,
									dispose: release,
								});
								processManager.on('exit', onTerminalExit);
							}
							const settled = await settleTerminalPid(processManager, terminalSessionId, result);
							settledSuccessfully = settled.success;
							invalidateActiveProcessesCache();
							return withTerminalComputer(
								processManager,
								terminalSessionId,
								settled,
								sshResult.config
							);
						} finally {
							pending?.release();
							if (!settledSuccessfully) dispose?.();
							const current = sshTerminalExits.get(terminalSessionId);
							if (current && current.process !== processManager.get(terminalSessionId))
								current.dispose();
						}
					}
					// SSH is enabled but the remote config was not found (deleted or disabled).
					// Fail explicitly rather than silently falling through to a local terminal,
					// which would give the user a local shell they didn't ask for.
					logger.error(`Terminal tab SSH config not found or disabled`, LOG_CONTEXT, {
						sessionId: config.sessionId,
						remoteId: config.sessionSshRemoteConfig.remoteId,
					});
					return { success: false, pid: 0 };
				}

				if (deps.isRestartCommitted?.()) {
					throw new Error(RESTART_COMMITTED_SPAWN_ERROR);
				}
				const settled = await settleTerminalPid(
					processManager,
					config.sessionId,
					processManager.spawnTerminalTab({
						sessionId: config.sessionId,
						cwd: config.cwd,
						shell: shellToUse,
						...(oneShotCommand && { oneShotCommand }),
						shellArgs: config.shellArgs || settingsStore.get('shellArgs', ''),
						shellEnvVars: mergedEnvVars,
						cols: config.cols || 80,
						rows: config.rows || 24,
					})
				);
				invalidateActiveProcessesCache();
				return withTerminalComputer(processManager, config.sessionId, settled);
			}
		)
	);

	// Run a single command and capture only stdout/stderr (no PTY echo/prompts)
	// Supports SSH remote execution when sessionSshRemoteConfig is provided
	// TODO: Remove this handler once all callers migrate to process:spawnTerminalTab for persistent PTY sessions
	ipcMain.handle(
		'process:runCommand',
		withIpcErrorLogging(
			handlerOpts('runCommand'),
			async (config: {
				sessionId: string;
				command: string;
				cwd: string;
				shell?: string;
				// Per-session SSH remote config (same as process:spawn)
				sessionSshRemoteConfig?: {
					enabled: boolean;
					remoteId: string | null;
					workingDirOverride?: string;
				};
				/** The run another computer asked for, whose variables wait in `shell-run-env.ts`. */
				runId?: string;
			}) => {
				if (isPairedStationProcess(config.sessionId, config.sessionSshRemoteConfig)) {
					logger.warn('Refusing runCommand for paired Zero-SSH station session', LOG_CONTEXT, {
						sessionId: config.sessionId,
					});
					throw new Error(PAIRED_STATION_LOCAL_OP_UNAVAILABLE);
				}

				logger.warn(
					'process:runCommand is deprecated - use process:spawnTerminalTab for persistent PTY sessions'
				);
				const processManager = requireProcessManager(getProcessManager);

				// Get the shell from settings if not provided. Shared with AI command
				// mode, which has to name this exact shell to the model.
				const shell = config.shell || resolveConfiguredShell(settingsStore);

				// Get shell env vars for passing to runCommand
				const shellEnvVars = {
					...(settingsStore.get('shellEnvVars', {}) as Record<string, string>),
					...takeShellRunEnv(config.runId),
				};

				// ========================================================================
				// SSH Remote Execution: Resolve SSH config if provided
				// ========================================================================
				let sshRemoteConfig: SshRemoteConfig | null = null;

				if (config.sessionSshRemoteConfig?.enabled && config.sessionSshRemoteConfig?.remoteId) {
					const sshStoreAdapter = createSshRemoteStoreAdapter(settingsStore);
					const sshResult = getSshRemoteConfig(sshStoreAdapter, {
						sessionSshConfig: config.sessionSshRemoteConfig,
					});

					if (sshResult.config) {
						sshRemoteConfig = sshResult.config;
						logger.info(`Terminal command will execute via SSH`, LOG_CONTEXT, {
							sessionId: config.sessionId,
							remoteName: sshResult.config.name,
							remoteHost: sshResult.config.host,
							source: sshResult.source,
						});
					}
				}

				logger.debug(`Running command: ${config.command}`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cwd: config.cwd,
					shell,
					hasCustomEnvVars: Object.keys(shellEnvVars).length > 0,
					sshRemote: sshRemoteConfig?.name || null,
				});

				return processManager.runCommand(
					config.sessionId,
					config.command,
					config.cwd,
					shell,
					shellEnvVars,
					sshRemoteConfig
				);
			}
		)
	);

	// Terminate an in-flight process:runCommand. Needed because a one-shot
	// command can block forever (a program waiting on stdin, `tail -f`, a
	// runaway build) and runCommand's child isn't in the ProcessManager's
	// process map, so process:kill can't reach it.
	ipcMain.handle(
		'process:cancelCommand',
		withIpcErrorLogging(
			handlerOpts('cancelCommand'),
			async (config: { sessionId: string }): Promise<boolean> => {
				const processManager = requireProcessManager(getProcessManager);
				const cancelled = processManager.cancelCommand(config.sessionId);
				logger.debug(`Cancel command requested`, LOG_CONTEXT, {
					sessionId: config.sessionId,
					cancelled,
				});
				return cancelled;
			}
		)
	);
}
