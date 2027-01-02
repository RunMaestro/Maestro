import * as acp from '@agentclientprotocol/sdk';
import type {
	ClientConnection,
	InitializeResponse,
	McpServer,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import { logger } from '../../utils/logger';
import {
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	withoutCallerIdentityEnv,
} from '../../../shared/agentDelegation';
import { canonicalJson } from '../../../shared/canonicalJson';
import { stripAnsiCodes } from '../../../shared/stringUtils';
import type { TurnExit, TurnHandle } from '../../../shared/maestro-lib/run/start-turn';
import type { ProcessConfig } from '../types';
import {
	ACP_INITIALIZE_TIMEOUT_MS,
	ACP_SESSION_TIMEOUT_MS,
	acpAgentSupport,
	AcpSetupError,
	assertAcpProtocolVersion,
	cancelAcpPrompt,
	connectAcpClient,
	initializeAcpAgent,
	isAcpRefusal,
	openAcpSession,
} from '../../../shared/maestro-lib/harness/acp/client';
import {
	acpPermissionResponse,
	askAcpPermission,
	type AcpPermissionOwner,
} from '../../../shared/maestro-lib/harness/acp/interactions';
import {
	acpDirectoryRoots,
	acpMcpLocalOnlyNotice,
	acpMcpRefusedNotice,
	reachableAcpMcpServers,
	sameAcpDirectoryRoots,
} from '../../../shared/maestro-lib/harness/acp/workspace';
import { AcpLaunchRecord } from '../../../shared/maestro-lib/harness/acp/failure';
import { stopAcpRemote } from '../../../shared/maestro-lib/harness/acp/ssh-launch';
import {
	findAcpEffortOption,
	findAcpModelOption,
	parseAcpConfigOptions,
	parseAcpSessionBootstrap,
} from '../../../shared/maestro-lib/harness/acp/session-config';
import type { AcpModeChoice, AcpTabModeChange } from '../../../shared/acp/capabilities';
import { requestAcpMode } from '../../../shared/maestro-lib/harness/acp/session-mode';
import { AcpSessionRecord } from '../../../shared/maestro-lib/harness/acp/session-record';
import { isNativeOnlyProvider } from '../../../shared/maestro-lib/providers/native-control';
import { harnessInteractionBroker } from '../../harness-control/integration';
import { noteSshExit } from '../../ssh-reachability';
import { ompWorkbenchRuntime } from '../../omp-workbench/OmpWorkbenchRuntime';
import { ANTIGRAVITY_READ_ONLY_SETTINGS } from '../../../shared/maestro-lib/providers/definitions';
import type {
	OmpBackgroundJob,
	OmpLiveSessionState,
	OmpSlashCommand,
	OmpSubagentPreview,
	OmpTodoTask,
	OmpWorkbenchRuntimeEvent,
} from '../../../shared/ompWorkbench';
import {
	asNonEmptyString,
	normalizeWorkbenchStatus,
	parseSlashCommands,
	WarmSessionManagerBase,
	type WarmLeaseBase,
	type WarmLeaseHandlersBase,
} from './WarmSessionManagerBase';

const LOG_CONTEXT = 'WarmAcp';

/** How long an idle `acp` process is kept when the agent can reopen the conversation. */
export const ACP_IDLE_LIMIT_MS = 30 * 60_000;
/** The same when it cannot. Closing that process ends the conversation, so it waits a day. */
export const ACP_IDLE_LIMIT_NO_REOPEN_MS = 24 * 60 * 60_000;
/** How many `acp` processes may stay open. More run only while that many turns are running. */
export const ACP_MAX_PROCESSES = 10;

export interface WarmAcpLeaseHandlers extends WarmLeaseHandlersBase {
	onNotification: (notification: SessionNotification) => void;
	/** Who answers a permission request of this turn now, and how. Nobody once it was stopped. */
	permissionOwner: () => AcpPermissionOwner | undefined;
	/** Filled as a new process starts, so the turn can explain a failure before it has a lease. */
	launch?: AcpLaunchRecord;
}

export interface WarmAcpLease extends WarmLeaseBase<WarmAcpLeaseHandlers> {
	connection: ClientConnection;
	launch: AcpLaunchRecord;
	initialized?: InitializeResponse;
	defaultModelId?: string;
	defaultEffort?: string;
	supportsLoadSession: boolean;
	supportsResumeSession: boolean;
	supportsImagePrompts: boolean;
	supportsAdditionalDirectories: boolean;
	supportsFork: boolean;
	liveState: OmpLiveSessionState;
	/** What the open session told outside its answers, across turns. Only an `acp` lease has it. */
	record?: AcpSessionRecord;
	/** Started for the OMP Workbench, which shows its events and closes it when switched off. */
	feedsWorkbench: boolean;
	/** An `acp` process: it has an idle limit and counts toward {@link ACP_MAX_PROCESSES}. */
	pooled: boolean;
	idleSince: number;
	idleTimer?: ReturnType<typeof setTimeout>;
	/** What the next turn must tell the user, because it happened as the session opened. */
	notices: string[];
	/** The additional directories its session was opened with. */
	additionalDirectories: readonly string[];
	/** End the proof that tells the host which agent this process runs for. */
	revokeCallerProof?: () => void;
	/** End the access of the MCP servers its session was given. */
	revokeMcpServers?: () => void;
}

function canReopen(lease: WarmAcpLease): boolean {
	return lease.supportsLoadSession || lease.supportsResumeSession;
}

function leaseIdentity(config: ProcessConfig): string {
	if (config.acpSsh) return config.acpSsh.identity;
	if (isNativeOnlyProvider(config.toolType)) {
		// Only what the process was started with. Permission mode is answered over the
		// protocol, and which turn is calling is no reason to end a conversation.
		return canonicalJson({
			toolType: config.toolType,
			cwd: config.cwd,
			command: config.command,
			nativeAcpArgs: config.nativeAcpArgs ?? [],
			env: withoutCallerIdentityEnv(config.customEnvVars) ?? {},
			shellEnv: config.shellEnvVars ?? {},
		});
	}
	return canonicalJson({
		toolType: config.toolType,
		cwd: config.cwd,
		command: config.command,
		nativeAcpArgs: config.nativeAcpArgs ?? [],
		permissionMode: config.permissionMode ?? 'full',
		env: config.customEnvVars ?? {},
		shellEnv: config.shellEnvVars ?? {},
	});
}

export function parseAcpAvailableCommands(raw: unknown): OmpSlashCommand[] {
	return parseSlashCommands(raw, { fixedSource: 'acp' });
}

export function buildAntigravityAcpArgs(
	permissionMode?: 'full' | 'standard' | 'readonly',
	additionalDirectories?: string[]
): string[] {
	const args = ['acp', '--stdio'];
	if (permissionMode === 'full') {
		args.push('--dangerously-skip-permissions');
	} else if (permissionMode === 'readonly') {
		// Use Antigravity's canonical CLI-enforced permission deny list (never `--sandbox`,
		// which is documented in definitions.ts as NOT a write fence).
		args.push('--settings', ANTIGRAVITY_READ_ONLY_SETTINGS);
	}
	for (const dir of additionalDirectories ?? []) {
		if (dir && dir.trim()) {
			args.push('--add-dir', dir.trim());
		}
	}
	return args;
}

function extractAcpToolPreview(update: Record<string, unknown>): string {
	const chunks: string[] = [];
	if (Array.isArray(update.content)) {
		for (const item of update.content) {
			if (!item || typeof item !== 'object') continue;
			const c = item as Record<string, unknown>;
			if (c.content && typeof c.content === 'object') {
				const inner = c.content as Record<string, unknown>;
				if (typeof inner.text === 'string' && inner.text.trim()) {
					chunks.push(inner.text);
				}
			} else if (typeof c.text === 'string' && c.text.trim()) {
				chunks.push(c.text);
			}
		}
	}
	if (chunks.length > 0) return stripAnsiCodes(chunks.join('\n')).slice(0, 4_000);
	if (update.rawOutput) {
		if (typeof update.rawOutput === 'string') {
			return stripAnsiCodes(update.rawOutput).slice(0, 4_000);
		}
		if (typeof update.rawOutput === 'object') {
			const ro = update.rawOutput as Record<string, unknown>;
			const text =
				asNonEmptyString(ro.output) ??
				asNonEmptyString(ro.stdout) ??
				asNonEmptyString(ro.stderr) ??
				asNonEmptyString(ro.text);
			if (text) return stripAnsiCodes(text).slice(0, 4_000);
		}
	}
	return '';
}

function isSubagentToolName(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower.includes('subagent') ||
		lower === 'task' ||
		lower === 'agent' ||
		lower.includes('delegate') ||
		lower.includes('swarm')
	);
}

function isJobToolName(name: string, kind?: string): boolean {
	if (kind === 'execute') return true;
	const lower = name.toLowerCase();
	return (
		lower.includes('bash') ||
		lower.includes('command') ||
		lower.includes('shell') ||
		lower.includes('terminal') ||
		lower === 'eval' ||
		lower === 'run_command'
	);
}

/**
 * Returns true when an existing warm ACP lease must be recycled rather than
 * reused because the user cleared a previous model/effort override back to
 * Default and we do not have a known default value to restore via RPC.
 */
export function shouldRecycleWarmAcpLeaseForSelection(
	existing: Pick<WarmAcpLease, 'defaultModelId' | 'defaultEffort' | 'lastModelId' | 'lastEffort'>,
	config: Pick<ProcessConfig, 'modelId' | 'effort'>
): boolean {
	const modelClearedWithoutKnownDefault =
		!config.modelId &&
		Boolean(existing.lastModelId) &&
		existing.lastModelId !== existing.defaultModelId &&
		!existing.defaultModelId;
	const effortClearedWithoutKnownDefault =
		!config.effort &&
		Boolean(existing.lastEffort) &&
		existing.lastEffort !== existing.defaultEffort &&
		!existing.defaultEffort;
	return modelClearedWithoutKnownDefault || effortClearedWithoutKnownDefault;
}

function directoriesChanged(lease: WarmAcpLease, config: ProcessConfig): boolean {
	const wanted = acpDirectoryRoots(config.sessionAdditionalDirectories);
	return !sameAcpDirectoryRoots(lease.additionalDirectories, wanted);
}

/** Why an idle `acp` process cannot take this turn, or undefined when it can. */
function pooledRecycleReason(existing: WarmAcpLease, config: ProcessConfig): string | undefined {
	const { exitCode, signalCode } = existing.turn.child;
	if (exitCode !== null || signalCode !== null) return 'exited';
	// A tab with no conversation wants a new one, not the one this process still holds.
	if (!config.agentSessionId && existing.providerSessionId) return 'new-conversation';
	// ACP takes the directories only as a session opens, so the conversation has to be reopened.
	if (existing.providerSessionId && canReopen(existing) && directoriesChanged(existing, config)) {
		return 'directories-changed';
	}
	return undefined;
}

/**
 * Persistent per-tab manager for warm ACP v1 stdio children: `acp` always, and
 * `antigravity`, `grok`, `qwen3-coder`, `factory-droid` for the OMP Workbench.
 *
 * Keeps one ACP process warm per tab across turns, translates pre-prompt and
 * in-turn ACP notifications (`available_commands_update`, `plan`,
 * `current_mode_update`, `config_option_update`, `tool_call`/`tool_call_update`)
 * into `ompWorkbenchRuntime`, and handles Stop as non-destructive `session/cancel`.
 */
export class WarmAcpSessionManager extends WarmSessionManagerBase<
	WarmAcpLease,
	WarmAcpLeaseHandlers
> {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly logTag = '[WarmAcpSessionManager]';
	protected readonly defaultCloseLabel = 'warm-acp-close';
	protected override readonly abortFailReason = 'cancel-failed';
	protected override readonly abortTimeoutReason = 'cancel-timeout';

	constructor() {
		super();
		// ACP v1 only supports whole-session `session/cancel`, not targeted per-job
		// or per-subagent cancellation. Do NOT register `cancelActiveTurnBySession`
		// as a per-item cancel handler; callers use explicit whole-turn `abort`.
	}

	async acquire(
		config: ProcessConfig,
		handlers: WarmAcpLeaseHandlers,
		clientVersion = '0.0.0'
	): Promise<{ lease: WarmAcpLease; reused: boolean }> {
		const ownerKey = this.ownerKeyFor(config);
		const identity = leaseIdentity(config);
		const pooled = isNativeOnlyProvider(config.toolType);
		let callerProof: ReturnType<NonNullable<ProcessConfig['issueProcessCallerProof']>>;
		// A process can start with no proof, for example before its agent is saved. Replace it
		// once there is a proof to give, unless that would end the conversation.
		const canNowProveCaller = (existing: WarmAcpLease): boolean => {
			if (existing.busy || existing.revokeCallerProof || !canReopen(existing)) return false;
			callerProof = config.issueProcessCallerProof?.();
			return callerProof !== undefined;
		};
		const reused = await this.tryReuseLease(ownerKey, identity, config, handlers, (existing) =>
			pooled
				? (pooledRecycleReason(existing, config) ??
					(canNowProveCaller(existing) ? 'caller-unproven' : undefined))
				: shouldRecycleWarmAcpLeaseForSelection(existing, config)
					? 'selection-reset-default'
					: undefined
		);
		if (reused) {
			return { lease: reused, reused: true };
		}
		if (pooled) await this.trimPool(ACP_MAX_PROCESSES - 1);

		const closedResolvers = Promise.withResolvers<void>();
		const leaseHolder: { current?: WarmAcpLease } = {};

		if (pooled) callerProof ??= config.issueProcessCallerProof?.();
		let turn: TurnHandle;
		try {
			turn = this.spawnWarmProcess(
				callerProof
					? {
							...config,
							customEnvVars: {
								...config.customEnvVars,
								[CALLER_RUN_PROOF_FILE_ENV_VAR]: callerProof.runTokenFile,
							},
						}
					: config,
				config.nativeAcpArgs!,
				ownerKey,
				`warm-acp-${config.toolType}`,
				leaseHolder
			);
		} catch (error) {
			callerProof?.dispose();
			throw error;
		}
		const launch = handlers.launch ?? new AcpLaunchRecord(config.acpSsh);
		launch.observe(turn);

		const connection = connectAcpClient(
			acp,
			turn.child,
			'maestro',
			{
				onPermission: (request, signal) => {
					const current = leaseHolder.current;
					const owner =
						current && !current.closed ? current.activeHandlers?.permissionOwner() : undefined;
					return askAcpPermission(
						harnessInteractionBroker,
						request,
						owner,
						current?.providerSessionId,
						signal
					);
				},
				onSessionUpdate: (notification) => {
					const current = leaseHolder.current;
					if (!current || current.closed) return;
					current.record?.observe(notification);
					this.observeNotification(current, notification);
					current.activeHandlers?.onNotification(notification);
				},
			},
			config.acpSsh
		);

		const lease: WarmAcpLease = {
			ownerKey,
			agentId: this.agentIdFor(config.sessionId),
			provider: config.toolType,
			identity,
			turn,
			connection,
			launch,
			supportsLoadSession: false,
			supportsResumeSession: false,
			supportsImagePrompts: false,
			supportsAdditionalDirectories: false,
			supportsFork: false,
			busy: true,
			closed: false,
			activeHandlers: handlers,
			lastSessionId: config.sessionId,
			lastTabId: config.tabId,
			cwd: config.cwd,
			liveState: { provider: config.toolType },
			feedsWorkbench: config.ompWorkbenchWarmRpc === true,
			pooled,
			idleSince: Date.now(),
			notices: [],
			additionalDirectories: [],
			revokeCallerProof: callerProof && (() => callerProof?.dispose()),
			closedPromise: closedResolvers.promise,
			resolveClosed: closedResolvers.resolve,
		};
		leaseHolder.current = lease;
		this.leases.set(ownerKey, lease);

		void turn.done.then((exit) => {
			this.handleChildExit(lease, exit);
		});

		let initialized: InitializeResponse;
		try {
			initialized = await initializeAcpAgent(
				acp,
				connection,
				{ name: 'maestro', version: clientVersion },
				pooled ? ACP_INITIALIZE_TIMEOUT_MS : undefined
			);
			launch.initialized = initialized;
			assertAcpProtocolVersion(initialized);
		} catch (error) {
			// The caller gets no lease, so nothing else would stop this process. Read how a
			// dying one ended first: stopping it would hide that.
			if (pooled) await launch.awaitExit(error);
			await this.closeLease(lease, { reason: 'handshake-failed' });
			throw error;
		}
		lease.initialized = initialized;
		const caps = initialized.agentCapabilities as Record<string, unknown> | undefined;
		const sessionCaps = (caps?.sessionCapabilities ?? caps?.session_capabilities) as
			| Record<string, unknown>
			| undefined;
		const support = acpAgentSupport(initialized);
		lease.supportsLoadSession = support.loadSession;
		lease.supportsResumeSession = pooled && support.resumeSession;
		lease.supportsImagePrompts = support.imagePrompts;
		lease.supportsAdditionalDirectories = support.additionalDirectories;
		lease.supportsFork = Boolean(sessionCaps && 'fork' in sessionCaps);

		this.emitWorkbench(lease, {
			sessionId: config.sessionId,
			tabId: config.tabId,
			provider: config.toolType,
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: true,
		});

		return { lease, reused: false };
	}

	async ensureSession(
		lease: WarmAcpLease,
		config: ProcessConfig,
		additionalDirectories: string[] = []
	): Promise<string> {
		if (lease.providerSessionId) {
			if (lease.pooled && directoriesChanged(lease, config)) {
				throw new AcpSetupError('directories-changed', 'the additional directories changed');
			}
			return lease.providerSessionId;
		}
		// Before the request: an agent can report its state while it opens the session.
		if (lease.pooled) lease.record = new AcpSessionRecord(config.agentSessionId);
		const mcpServers = lease.pooled ? await this.openMcpServers(lease, config) : [];
		const { sessionId, response, mcpServersRefused } = await openAcpSession(acp, lease.connection, {
			...lease.launch.workspace(config.cwd, additionalDirectories),
			resumeSessionId: config.agentSessionId,
			loadSession: lease.supportsLoadSession,
			resumeSession: lease.supportsResumeSession,
			mcpServers,
			limitMs: lease.pooled ? ACP_SESSION_TIMEOUT_MS : undefined,
		});
		lease.providerSessionId = sessionId;
		lease.additionalDirectories = additionalDirectories;
		if (mcpServersRefused) {
			lease.notices.push(acpMcpRefusedNotice(mcpServers, config.acpPresetId));
		}
		if (lease.record) {
			lease.record.mode.onReport = (modeId) => this.reportTabMode(lease, modeId);
			lease.record.open(sessionId, response);
			await this.restoreTabMode(lease, lease.record);
		}

		const bootstrapped = parseAcpSessionBootstrap(response, lease.provider, lease.supportsFork);
		lease.liveState = { ...lease.liveState, ...bootstrapped };
		if (bootstrapped.modelId) {
			lease.defaultModelId ??= bootstrapped.modelId;
			lease.lastModelId = bootstrapped.modelId;
		}
		if (bootstrapped.thinkingLevel) {
			lease.defaultEffort ??= bootstrapped.thinkingLevel;
			lease.lastEffort = bootstrapped.thinkingLevel;
		}

		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: lease.liveState,
		});
		if (bootstrapped.currentModeId) {
			this.emitWorkbench(lease, {
				sessionId: lease.lastSessionId,
				tabId: lease.lastTabId,
				provider: lease.provider,
				kind: 'mode',
				timestamp: Date.now(),
				mode: bootstrapped.currentModeId,
			});
		}

		return sessionId;
	}

	private async openMcpServers(lease: WarmAcpLease, config: ProcessConfig): Promise<McpServer[]> {
		const grant = await config.openAcpMcpServers?.();
		if (!grant) return [];
		lease.revokeMcpServers = () => grant.dispose();
		if (grant.unreachable?.length) {
			lease.notices.push(acpMcpLocalOnlyNotice(grant.unreachable, config.acpPresetId));
		}
		// The process ended while the servers were made ready, so nothing else would end them.
		if (lease.closed) this.revokeAccess(lease);
		return lease.initialized
			? reachableAcpMcpServers(grant.servers, acpAgentSupport(lease.initialized))
			: [];
	}

	/** Hears of the mode of every `acp` tab. Installed once, by the host. */
	onTabMode?: (change: AcpTabModeChange) => void;
	/**
	 * The mode each `acp` tab is to be in when its next process opens the conversation: what
	 * the user picked while none was running, or what the last process was in. A process that
	 * closed for being idle must not put a tab that plans back to one that writes.
	 */
	private readonly tabModes = new Map<string, string>();

	/**
	 * The mode of an `acp` tab: what its open session says, or what the next one will be put
	 * in. `offered` is there only while a session is open.
	 */
	getTabMode(tabId: string): { current?: string; offered?: readonly AcpModeChoice[] } {
		const lease = this.leases.get(tabId);
		const mode = lease?.providerSessionId ? lease.record?.mode : undefined;
		return { current: mode?.current ?? this.tabModes.get(tabId), offered: mode?.offered };
	}

	/** Put an `acp` tab in a mode: now when its session is open, else when it opens. */
	async setTabMode(agentId: string, tabId: string, modeId: string): Promise<void> {
		const lease = this.leases.get(tabId);
		const { record, providerSessionId } = lease ?? {};
		if (!lease || !record || !providerSessionId) {
			this.tabModes.set(tabId, modeId);
			this.onTabMode?.({ agentId, tabId, modeId });
			return;
		}
		if (record.mode.isHeld) {
			throw new Error('A Read-Only message is running. Change the mode when it ends.');
		}
		if (!record.mode.offers(modeId)) {
			throw new Error(`The agent does not offer the mode "${modeId}".`);
		}
		if (!(await this.changeMode(lease, record, modeId))) {
			throw new Error('The agent did not change its mode.');
		}
	}

	private changeMode(
		lease: WarmAcpLease,
		record: AcpSessionRecord,
		modeId: string
	): Promise<boolean> {
		return record.mode.change(modeId, () =>
			requestAcpMode(
				acp,
				lease.connection,
				{
					sessionId: lease.providerSessionId!,
					record,
					limitMs: ACP_SESSION_TIMEOUT_MS,
				},
				modeId
			)
		);
	}

	private async restoreTabMode(lease: WarmAcpLease, record: AcpSessionRecord): Promise<void> {
		const wanted = this.tabModes.get(lease.ownerKey);
		if (!wanted) return;
		let done = wanted === record.mode.current;
		if (!done && record.mode.offers(wanted)) {
			try {
				done = await this.changeMode(lease, record, wanted);
			} catch (error) {
				if (!isAcpRefusal(error)) throw error;
			}
		}
		this.tabModes.delete(lease.ownerKey);
		if (!done) {
			const { current } = record.mode;
			lease.notices.push(
				`The agent could not go to the mode "${wanted}" of this tab${current ? `, so it is in "${current}"` : ''}.`
			);
		}
	}

	private reportTabMode({ agentId, ownerKey: tabId }: WarmAcpLease, modeId: string): void {
		this.onTabMode?.({ agentId, tabId, modeId });
	}

	/** Remember the mode of a conversation whose process ends, unless Read-Only set it. */
	private keepTabMode({ ownerKey, record }: WarmAcpLease): void {
		// Still there when the process ended before it could be put in that mode.
		if (this.tabModes.has(ownerKey)) return;
		const modeId = record?.mode.modeBeforeReadOnly ?? record?.mode.current;
		if (modeId) this.tabModes.set(ownerKey, modeId);
	}

	override async closeTab(tabId: string): Promise<void> {
		await super.closeTab(tabId);
		this.tabModes.delete(tabId);
	}

	override async closeAgent(agentId: string): Promise<void> {
		const tabIds = [...this.leases.values()]
			.filter((lease) => lease.agentId === agentId)
			.map((lease) => lease.ownerKey);
		await super.closeAgent(agentId);
		for (const tabId of tabIds) this.tabModes.delete(tabId);
	}

	async applyTurnSelection(lease: WarmAcpLease, config: ProcessConfig): Promise<void> {
		if (!lease.providerSessionId || lease.closed) return;
		const desiredModelId = config.modelId || lease.defaultModelId;
		if (desiredModelId && desiredModelId !== lease.lastModelId) {
			try {
				await this.setModel(lease, desiredModelId);
			} catch (error) {
				// If the user explicitly cleared an override back to Default and the
				// provider refused to switch back, propagate so the caller falls back
				// or recycles the lease instead of silently keeping the old model.
				if (!config.modelId) {
					throw error;
				}
				logger.debug('[WarmAcpSessionManager] setModel skipped', LOG_CONTEXT, {
					provider: lease.provider,
					modelId: desiredModelId,
					error: String(error),
				});
			}
		}
		const desiredEffort = config.effort || lease.defaultEffort;
		if (desiredEffort && desiredEffort !== lease.lastEffort) {
			const effortOpt = findAcpEffortOption(lease.liveState.configOptions);
			if (effortOpt) {
				try {
					await this.setConfigOption(lease, effortOpt.id, desiredEffort);
				} catch (error) {
					if (!config.effort) {
						throw error;
					}
					logger.debug('[WarmAcpSessionManager] setEffort skipped', LOG_CONTEXT, {
						provider: lease.provider,
						effort: desiredEffort,
						error: String(error),
					});
				}
			} else if (!config.effort) {
				throw new Error(
					'Cannot restore default thinking level without an advertised effort option'
				);
			}
		}
	}

	private observeNotification(lease: WarmAcpLease, notification: SessionNotification): void {
		const update = notification.update as unknown as Record<string, unknown>;
		const kind = asNonEmptyString(update?.sessionUpdate);
		if (!kind) return;
		const now = Date.now();
		const sessionId = lease.lastSessionId;
		const tabId = lease.lastTabId;

		if (kind === 'available_commands_update') {
			const commands = parseAcpAvailableCommands(update.availableCommands);
			if (commands.length > 0) {
				this.emitWorkbench(lease, {
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'commands',
					timestamp: now,
					commands,
				});
			}
			return;
		}

		if (kind === 'current_mode_update') {
			const modeId =
				asNonEmptyString(update.currentModeId) ?? asNonEmptyString(update.modeId) ?? 'default';
			lease.liveState = { ...lease.liveState, currentModeId: modeId };
			this.emitWorkbench(lease, {
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'mode',
				timestamp: now,
				mode: modeId,
			});
			this.emitWorkbench(lease, {
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'state',
				timestamp: now,
				liveState: { currentModeId: modeId },
			});
			return;
		}

		if (kind === 'session_info_update') {
			// Left out means unchanged. Null means the agent removed the title.
			if (update.title !== undefined) {
				const sessionTitle = asNonEmptyString(update.title);
				lease.liveState = { ...lease.liveState, sessionTitle };
			}
			return;
		}

		if (kind === 'config_option_update') {
			const configOptions = parseAcpConfigOptions(update.configOptions);
			if (configOptions.length > 0) {
				const modelOpt = findAcpModelOption(configOptions);
				const thoughtOpt = findAcpEffortOption(configOptions);
				const patch: OmpLiveSessionState = {
					configOptions,
					...(modelOpt ? { modelId: modelOpt.currentValue } : {}),
					...(thoughtOpt
						? {
								thinkingLevel: thoughtOpt.currentValue,
								thinkingLevels: thoughtOpt.options.map((o) => o.value),
							}
						: {}),
				};
				lease.liveState = { ...lease.liveState, ...patch };
				this.emitWorkbench(lease, {
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'state',
					timestamp: now,
					liveState: patch,
				});
			}
			return;
		}

		if (kind === 'plan' && Array.isArray(update.entries)) {
			const tasks: OmpTodoTask[] = [];
			for (let i = 0; i < update.entries.length; i++) {
				const rawEntry = update.entries[i];
				if (!rawEntry || typeof rawEntry !== 'object') continue;
				const entry = rawEntry as Record<string, unknown>;
				const content = asNonEmptyString(entry.content);
				if (!content) continue;
				const rawStatus = asNonEmptyString(entry.status);
				const status: OmpTodoTask['status'] =
					rawStatus === 'completed' || rawStatus === 'done'
						? 'completed'
						: rawStatus === 'in_progress'
							? 'in_progress'
							: 'pending';
				tasks.push({ id: `acp-plan-${i}`, content, status });
			}
			const todoPhases = tasks.length > 0 ? [{ name: 'Plan', tasks }] : [];
			lease.liveState = { ...lease.liveState, todoPhases };
			this.emitWorkbench(lease, {
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'state',
				timestamp: now,
				liveState: { todoPhases },
			});
			return;
		}

		if (kind === 'tool_call' || kind === 'tool_call_update') {
			const toolCallId = asNonEmptyString(update.toolCallId);
			if (!toolCallId) return;
			const toolName =
				asNonEmptyString(update.title) ??
				asNonEmptyString(update.name) ??
				asNonEmptyString(update.kind) ??
				'tool';
			const toolKind = asNonEmptyString(update.kind);
			const status = normalizeWorkbenchStatus(asNonEmptyString(update.status) ?? 'in_progress');

			if (isSubagentToolName(toolName)) {
				const rawInput =
					update.rawInput && typeof update.rawInput === 'object'
						? (update.rawInput as Record<string, unknown>)
						: undefined;
				const subagent: OmpSubagentPreview = {
					id: toolCallId,
					sessionId,
					tabId,
					label:
						asNonEmptyString(rawInput?.Role) ??
						asNonEmptyString(rawInput?.role) ??
						asNonEmptyString(rawInput?.description) ??
						toolName,
					model: asNonEmptyString(rawInput?.Model) ?? asNonEmptyString(rawInput?.model),
					status,
					latestActivity: extractAcpToolPreview(update) || asNonEmptyString(update.title),
					startedAt: now,
					...(status !== 'running' ? { endedAt: now } : {}),
				};
				this.emitWorkbench(lease, {
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'subagent',
					timestamp: now,
					subagent,
				});
			} else if (isJobToolName(toolName, toolKind)) {
				const rawInput =
					update.rawInput && typeof update.rawInput === 'object'
						? (update.rawInput as Record<string, unknown>)
						: undefined;
				const command =
					asNonEmptyString(rawInput?.CommandLine) ??
					asNonEmptyString(rawInput?.command) ??
					asNonEmptyString(rawInput?.script) ??
					asNonEmptyString(update.title);
				const job: OmpBackgroundJob = {
					id: toolCallId,
					sessionId,
					tabId,
					type: toolKind ?? 'execute',
					label:
						asNonEmptyString(rawInput?.toolSummary) ??
						asNonEmptyString(update.title) ??
						command?.slice(0, 120) ??
						toolName,
					command,
					cwd: asNonEmptyString(rawInput?.cwd) ?? lease.cwd,
					status,
					startedAt: now,
					...(status !== 'running' ? { endedAt: now } : {}),
					outputTail: extractAcpToolPreview(update),
				};
				this.emitWorkbench(lease, {
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'job',
					timestamp: now,
					job,
				});
			}
		}
	}

	protected override emitWorkbench(lease: WarmAcpLease, event: OmpWorkbenchRuntimeEvent): void {
		if (lease.feedsWorkbench) super.emitWorkbench(lease, event);
	}

	override release(lease: WarmAcpLease): void {
		super.release(lease);
		if (!lease.pooled || lease.closed) return;
		clearTimeout(lease.idleTimer);
		lease.idleSince = Date.now();
		lease.idleTimer = setTimeout(
			() => {
				if (!lease.busy) void this.closeLease(lease, { reason: 'idle' });
			},
			canReopen(lease) ? ACP_IDLE_LIMIT_MS : ACP_IDLE_LIMIT_NO_REOPEN_MS
		);
		lease.idleTimer.unref?.();
		void this.trimPool(ACP_MAX_PROCESSES);
	}

	/**
	 * Close idle `acp` processes until `max` are left, those that lose no conversation first
	 * and then the longest idle. A running turn is never closed.
	 */
	private async trimPool(max: number): Promise<void> {
		const pool = [...this.leases.values()].filter((lease) => lease.pooled);
		const idle = pool
			.filter((lease) => !lease.busy)
			.sort((a, b) => Number(canReopen(b)) - Number(canReopen(a)) || a.idleSince - b.idleSince);
		const extra = idle.slice(0, Math.max(0, pool.length - max));
		await Promise.all(extra.map((lease) => this.closeLease(lease, { reason: 'pool-full' })));
	}

	/** Close an agent's idle processes, because its settings now start a different one. */
	async closeIdleOfAgent(agentId: string): Promise<void> {
		await this.closeWhere((lease) => lease.agentId === agentId && !lease.busy, 'settings-changed');
	}

	/** Close every `acp` process, because the ACP Agents feature was switched off. */
	async closePool(): Promise<void> {
		await this.closeWhere((lease) => lease.pooled, 'feature-off');
	}

	/** Close every process of the OMP Workbench, and no other. */
	async closeWorkbenchSessions(): Promise<void> {
		await this.closeWhere((lease) => lease.feedsWorkbench, 'workbench-off');
	}

	private async closeWhere(match: (lease: WarmAcpLease) => boolean, reason: string): Promise<void> {
		const leases = [...this.leases.values()].filter(match);
		await Promise.all(leases.map((lease) => this.closeLease(lease, { reason })));
	}

	protected override canAbortTurn(lease: WarmAcpLease): boolean {
		return Boolean(lease.providerSessionId);
	}

	protected override async sendTurnAbort(lease: WarmAcpLease): Promise<void> {
		await cancelAcpPrompt(acp, lease.connection, lease.providerSessionId!);
	}

	async setMode(lease: WarmAcpLease, modeId: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await lease.connection.agent.request(acp.methods.agent.session.setMode, {
			sessionId: lease.providerSessionId,
			modeId,
		});
		lease.record?.mode.report(modeId);
		lease.liveState = { ...lease.liveState, currentModeId: modeId };
		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'mode',
			timestamp: Date.now(),
			mode: modeId,
		});
		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: { currentModeId: modeId },
		});
		return res;
	}

	async setModel(lease: WarmAcpLease, modelId: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		let res: unknown;
		try {
			res = await (
				lease.connection.agent.request as (method: string, params: unknown) => Promise<unknown>
			)('session/set_model', { sessionId: lease.providerSessionId, modelId });
		} catch {
			res = await this.setConfigOption(lease, 'model', modelId);
		}
		lease.lastModelId = modelId;
		lease.liveState = { ...lease.liveState, modelId };
		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: { modelId },
		});
		return res;
	}

	async setConfigOption(lease: WarmAcpLease, configId: string, value: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await lease.connection.agent.request(acp.methods.agent.session.setConfigOption, {
			sessionId: lease.providerSessionId,
			configId,
			value,
		});
		if (
			configId.includes('effort') ||
			configId.includes('thinking') ||
			configId.includes('reasoning')
		) {
			lease.lastEffort = value;
			lease.liveState = { ...lease.liveState, thinkingLevel: value };
		}
		if (
			res &&
			typeof res === 'object' &&
			Array.isArray((res as Record<string, unknown>).configOptions)
		) {
			const parsed = parseAcpConfigOptions((res as Record<string, unknown>).configOptions);
			if (parsed.length > 0) {
				lease.liveState = { ...lease.liveState, configOptions: parsed };
			}
		}
		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: lease.liveState,
		});
		return res;
	}

	async forkSession(lease: WarmAcpLease): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await (
			lease.connection.agent.request as (method: string, params: unknown) => Promise<unknown>
		)('session/fork', { sessionId: lease.providerSessionId, cwd: lease.cwd });
		if (res && typeof res === 'object') {
			const newId = asNonEmptyString((res as Record<string, unknown>).sessionId);
			if (newId) {
				lease.providerSessionId = newId;
				return { ...(res as Record<string, unknown>), sessionId: newId };
			}
		}
		return res;
	}

	async sendCommand(
		sessionId: string,
		tabId: string | undefined,
		method: string,
		params?: Record<string, unknown>
	): Promise<unknown> {
		const lease = this.getLeaseBySessionOrTab(sessionId, tabId);
		if (!lease || lease.closed) {
			throw new Error('No warm ACP session is active for this tab.');
		}
		switch (method) {
			case 'set_mode': {
				const modeId = asNonEmptyString(params?.modeId) ?? asNonEmptyString(params?.mode);
				if (!modeId) throw new Error('modeId is required');
				return this.setMode(lease, modeId);
			}
			case 'set_model': {
				const modelId =
					asNonEmptyString(params?.modelId) ??
					asNonEmptyString(params?.model) ??
					(asNonEmptyString(params?.provider) && asNonEmptyString(params?.modelId)
						? `${params?.provider}/${params?.modelId}`
						: undefined);
				if (!modelId) throw new Error('modelId is required');
				return this.setModel(lease, modelId);
			}
			case 'set_config_option': {
				const configId = asNonEmptyString(params?.configId);
				const value = asNonEmptyString(params?.value);
				if (!configId || !value) throw new Error('configId and value are required');
				return this.setConfigOption(lease, configId, value);
			}
			case 'set_thinking_level': {
				const level = asNonEmptyString(params?.level);
				if (!level) throw new Error('level is required');
				const thoughtOpt = findAcpEffortOption(lease.liveState.configOptions);
				if (!thoughtOpt)
					throw new Error('This ACP agent does not advertise a thinking level option.');
				return this.setConfigOption(lease, thoughtOpt.id, level);
			}
			case 'fork':
				return this.forkSession(lease);
			case 'abort':
				if (!lease.providerSessionId) return { ok: true };
				await cancelAcpPrompt(acp, lease.connection, lease.providerSessionId);
				ompWorkbenchRuntime.markAllRunningCancelled(lease.lastSessionId);
				return { ok: true };
			default:
				throw new Error(`Unsupported ACP live method: ${method}`);
		}
	}

	/**
	 * Preload an ACP provider's full slash-command catalog (`available_commands_update`)
	 * with a single short-lived probe so cold tabs autocomplete immediately on `/`.
	 */
	async preloadCommands(options: {
		provider: string;
		command: string;
		args: string[];
		cwd?: string;
		force?: boolean;
		clientVersion?: string;
	}): Promise<OmpSlashCommand[]> {
		return this.runPreloadProbe({
			provider: options.provider,
			command: options.command,
			args: options.args,
			cwd: options.cwd,
			force: options.force,
			timeoutMs: 20_000,
			probeLabel: `acp-preload-${options.provider}`,
			probe: async (ctx) => {
				if (!ctx.turn.child.stdin || !ctx.turn.child.stdout) return [];
				let postSessionTimeout: ReturnType<typeof setTimeout> | undefined;
				ctx.registerCleanup(() => {
					if (postSessionTimeout) clearTimeout(postSessionTimeout);
				});

				const connection = connectAcpClient(acp, ctx.turn.child, 'maestro', {
					onPermission: async () =>
						acpPermissionResponse({ outcome: 'cancelled', reason: 'cancelled' }),
					onSessionUpdate: ({ update }) => {
						if (update.sessionUpdate !== 'available_commands_update') return;
						const commands = parseAcpAvailableCommands(update.availableCommands);
						if (commands.length > 0) ctx.finish(commands);
					},
				});

				const initOk = await Promise.race([
					initializeAcpAgent(acp, connection, {
						name: 'maestro',
						version: options.clientVersion ?? '0.0.0',
					}).then(() => true),
					ctx.deadlinePromise.then(() => false),
				]);
				if (!initOk || ctx.isTimedOut()) return [];

				const session = await Promise.race([
					connection.agent.request(acp.methods.agent.session.new, {
						cwd: ctx.cwd,
						mcpServers: [],
					}) as Promise<{ sessionId?: string }>,
					ctx.deadlinePromise.then(() => null),
				]);
				if (!session || ctx.isTimedOut()) return [];
				const sessionId = session?.sessionId;
				if (sessionId) {
					ctx.registerCleanup(async () => {
						if (ctx.isTimedOut()) return;
						// Bound graceful close so an unresponsive provider cannot hold the preload slot forever.
						let closeTimer: ReturnType<typeof setTimeout> | undefined;
						try {
							await Promise.race([
								(connection.agent.request as (m: string, p: unknown) => Promise<unknown>)(
									'session/close',
									{ sessionId }
								),
								new Promise<void>((resolve) => {
									closeTimer = setTimeout(resolve, 1_500);
								}),
							]);
						} catch {
							// Best-effort close
						} finally {
							if (closeTimer) clearTimeout(closeTimer);
						}
					});
				}
				if (!ctx.isSettled()) {
					postSessionTimeout = setTimeout(() => ctx.finish([]), 4_000);
				}

				return Promise.race([ctx.resolvedPromise, ctx.deadlinePromise]);
			},
		});
	}

	protected override onChildExited(lease: WarmAcpLease): void {
		clearTimeout(lease.idleTimer);
		this.keepTabMode(lease);
		this.revokeAccess(lease);
	}

	/** Each proof is revoked before its file is deleted, so a failed delete must not stop a close. */
	private revokeAccess(lease: WarmAcpLease): void {
		for (const revoke of [lease.revokeCallerProof, lease.revokeMcpServers]) {
			try {
				revoke?.();
			} catch (error) {
				logger.warn('[WarmAcpSessionManager] could not remove a proof file', LOG_CONTEXT, {
					error: String(error),
				});
			}
		}
	}

	/** The turn reports the end of a process it uses. Nobody else sees an idle one lose its remote. */
	protected override handleChildExit(lease: WarmAcpLease, exit: TurnExit): void {
		const { ssh, remoteLost } = lease.launch;
		if (ssh && remoteLost && !lease.closed) {
			if (!lease.activeHandlers) noteSshExit(ssh.remote.id, exit.exitCode);
			stopAcpRemote(lease.launch, lease.lastSessionId);
		}
		super.handleChildExit(lease, exit);
	}

	/**
	 * The SDK writes in later microtasks. Ending stdin at once would drop what was just sent:
	 * `session/close`, and the answer to a permission request that the agent waits for.
	 */
	protected override endInput(
		lease: WarmAcpLease,
		options?: { sync?: boolean; shutdown?: boolean }
	): void {
		if (options?.sync || options?.shutdown) super.endInput(lease);
		else setImmediate(() => super.endInput(lease));
	}

	protected override onLeaseClosing(lease: WarmAcpLease): void {
		stopAcpRemote(lease.launch, lease.lastSessionId);
		clearTimeout(lease.idleTimer);
		this.keepTabMode(lease);
		this.revokeAccess(lease);
		if (lease.providerSessionId) {
			void (lease.connection.agent.request as (m: string, p: unknown) => Promise<unknown>)(
				'session/close',
				{ sessionId: lease.providerSessionId }
			).catch(() => undefined);
		}
	}
}

export const warmAcpSessionManager = new WarmAcpSessionManager();
