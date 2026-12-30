/**
 * One routing path from a fired Cue subscription to the executor that runs it
 * (notify / shell command / maestro-cli command / agent prompt), shared by the
 * desktop app (`src/main/index.ts`) and the standalone runner
 * (`src/cli/services/cue-standalone-engine.ts`). The two used to carry their
 * own copies of this closure, and the copies had already drifted (the
 * standalone one never passed the conductor profile to templates).
 *
 * What genuinely differs between the two runners is injected, never branched
 * on here: where sessions come from, how a toast is delivered (a desktop
 * window, or a log line on a headless host), how a local agent binary is found,
 * and what an auth failure does.
 *
 * Two import rules keep this file usable from both runners:
 * - No Electron, not even as a type. `cue-electron-imports.test.ts` is a
 *   shrink-only ratchet, so the notify path is an `onNotify` callback rather
 *   than a `BrowserWindow` parameter.
 * - Executors are TYPE imports only and arrive through
 *   {@link CueRunActionDeps}. The standalone runner loads them dynamically so
 *   `electron-store` stays out of the CLI bundle's static graph (see
 *   `loadExecutors()` in `cue-standalone-engine.ts`).
 */

import * as os from 'os';
import type { CueEngineDeps } from './cue-engine';
import type {
	executeCuePrompt as ExecuteCuePrompt,
	stopCueRun as StopCueRun,
	CueExecutionConfig,
	CueProviderLaunch,
	CueSideStepDeps,
	CueRunTranscript,
} from './cue-executor';
import type { executeCueShell as ExecuteCueShell } from './cue-shell-executor';
import type { executeCueCli as ExecuteCueCli } from './cue-cli-executor';
import type { CueNotifyExecutionConfig } from './cue-notify-executor';
import type { SshRemoteSettingsStore } from '../utils/ssh-remote-resolver';
import type { TemplateContext } from '../../shared/templateVariables';
import type { CueRunResult } from '../../shared/cue/contracts';
import type { SessionInfo, ToolType } from '../../shared/types';
import type { CodexCyberAccessProgram } from '../../shared/codexCyberAccess';
import type { CueAutoRunConfig, CueEvent, CueSubscription } from './cue-types';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { isLaunchCancelled, stoppedBeforeLaunchResult } from './cue-launch-cancel';
import {
	cueAutoMarker,
	cueRunIsAutoRouted,
	cueTurnLaunch,
	resolveCueTurnSettings,
} from '../../shared/cue/turn-settings';
import type { ProviderOverridesHolder } from '../../shared/maestro-lib/agents/providerOverrides';
import type { ProjectKnowledge } from '../../shared/maestro-lib/translation/types';
import { projectTabProvider } from '../../shared/maestro-lib/agents/providerSwap';
import { resolveAgentBinary } from '../../shared/maestro-lib/launch/agent-binary';
import { describeTurnSettings, type ResolvedTurnSettings } from '../../shared/autorunTurnSettings';
import {
	tierNeedsOfferedModels,
	type HarnessTierDefaults,
	type TierTargets,
} from '../../shared/modelTiers';
import type { RunOnTarget } from '../../shared/local-models/run-on';
import type { ModelHint } from '../../shared/autorunModelHints';
import { projectCueEventPaths } from './cue-template-context-builder';

/** What `CueEngine` hands its `onCueRun` dependency for one run. */
export type OnCueRunParams = Parameters<CueEngineDeps['onCueRun']>[0];

/** The persisted agent fields a Cue run reads. Both runners' stored session records satisfy it. */
export interface CueRunSessionRecord {
	id: string;
	name: string;
	toolType: ToolType;
	cwd?: string;
	projectRoot?: string;
	fullPath?: string;
	autoRunFolderPath?: string;
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** Secret names this agent needs; resolved per launch (see `SessionInfo.requiredSecrets`). */
	requiredSecrets?: string[];
	gatewayUrl?: string;
	runOn?: RunOnTarget;
	tierTargets?: TierTargets;
	customModel?: string;
	customEffort?: string;
	/** Codex Cyber Access Program; appended as `--cyber-access-program` (Codex only). */
	cyberAccessProgram?: CodexCyberAccessProgram;
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	maestroPPath?: string;
	/** The agent's settings for the providers it is not on, for a refusal asked again there. */
	providerOverrides?: ProviderOverridesHolder['providerOverrides'];
	projectKnowledge?: ProjectKnowledge;
	/** Prefixed to every Cue prompt run, since each one starts a new provider session. */
	newSessionMessage?: string;
}

/** A notify run's executor config minus the delivery target, which only the runner knows. */
export type CueNotifyParams = Omit<CueNotifyExecutionConfig, 'mainWindow'>;

export interface CueRunActionDeps {
	executeCuePrompt: typeof ExecuteCuePrompt;
	executeCueShell: typeof ExecuteCueShell;
	executeCueCli: typeof ExecuteCueCli;
	/** Not called by the router; carried so each runner's executor set travels as one object (see `onStopCueRun`). */
	stopCueRun: typeof StopCueRun;
	/** Look up the target agent's persisted record. Read per run, so an edit made while the engine runs is honored. */
	findSession: (sessionId: string) => CueRunSessionRecord | undefined;
	/**
	 * Local fallback binary lookup when the agent's config sets no `customPath`.
	 * The desktop probes with its agent detector; without one, the bare command
	 * name is left to `spawn()`'s own PATH search. SSH bypasses this callback.
	 */
	resolveAgentPath?: (toolType: string) => Promise<string | undefined> | string | undefined;
	/**
	 * The account's discovered models for a provider (`discoverAgentModels`), so a
	 * tier model the account does not offer falls back with a warning instead of
	 * failing the run by name. Absent or failing: no evidence, the tier stands.
	 */
	getOfferedModels?: (toolType: string, sshRemoteId?: string) => Promise<string[] | undefined>;
	/** Local binary resolution; SSH selects explicit paths through the canonical resolver. */
	resolveAgentBinary?: (options: {
		session: CueRunSessionRecord;
		agentConfigValues: Record<string, unknown>;
	}) => Promise<string | undefined>;
	sshStore: SshRemoteSettingsStore;
	getAgentConfigValues: (toolType: string) => Record<string, unknown>;
	onLog: (level: string, message: string) => void;
	getHarnessTierDefaults?: () => HarnessTierDefaults;
	resolveAutoTurn?: (options: {
		agent: CueRunSessionRecord;
		prompt: string;
		marker: ModelHint | null;
	}) => Promise<ResolvedTurnSettings>;
	/** Read on EVERY run, never cached at boot, so a profile edit applies to the next run. */
	getConductorProfile?: () => string | undefined;
	onNotify: (params: CueNotifyParams) => Promise<CueRunResult>;
	/**
	 * A CLI send's `tab` was closed before the run fired, so the message went to
	 * a new tab (`newTabId`, null when that failed too). The desktop raises a
	 * toast so the move is not silent; a runner without a UI may omit it.
	 */
	onCliTabFallback?: (info: {
		subscriptionName: string;
		agentId: string;
		requestedTab: string;
		newTabId: string | null;
	}) => void;
	onAutoRun?: (params: {
		runId: string;
		session: SessionInfo;
		subscription: CueSubscription;
		event: CueEvent;
		autoRun?: CueAutoRunConfig;
	}) => Promise<CueRunResult>;
	getAppendSystemPrompt?: (sessionId: string) => Promise<string | undefined>;
	getOnRunTranscript?: (sessionId: string) => ((run: CueRunTranscript) => void) | undefined;
	/** Record that the model refused in a run (see `CueExecutionConfig`). */
	onTurnRefusal?: CueExecutionConfig['onTurnRefusal'];
	/** The settings and records behind side-stepping a refusal. Absent: never side-stepped. */
	sideStep?: Omit<CueSideStepDeps, 'providerLaunch'>;
	/**
	 * Hand prompt and shell runs only the server-mode env allowlist. Omit to
	 * leave it to `MAESTRO_SERVER_MODE` (see `isServerModeActive`).
	 */
	isServerMode?: boolean;
	reportAuthFailure?: (
		result: CueRunResult,
		toolType: string,
		sshRemoteId?: string
	) => Promise<void>;
}

/**
 * The executable a run starts. SSH paths belong to the remote host: only the agent's
 * own override goes there, never the provider-level path or one detected on this
 * host, which are local files.
 */
async function resolveCueAgentPath(
	deps: Pick<CueRunActionDeps, 'resolveAgentBinary' | 'resolveAgentPath'>,
	session: CueRunSessionRecord,
	agentConfigValues: Record<string, unknown>
): Promise<string | undefined> {
	if (session.sessionSshRemoteConfig?.enabled) {
		return resolveAgentBinary({
			sessionCustomPath: session.customPath,
			sshEnabled: true,
			getDetectedPath: async () => undefined,
		});
	}
	if (deps.resolveAgentBinary) return deps.resolveAgentBinary({ session, agentConfigValues });
	const customPath = agentConfigValues.customPath;
	if (typeof customPath === 'string' && customPath) return customPath;
	return (await deps.resolveAgentPath?.(session.toolType)) || undefined;
}

/** What `session` launches with on another provider: that provider's own parked settings. */
async function cueLaunchOnProvider(
	deps: CueRunActionDeps,
	session: CueRunSessionRecord,
	provider: ToolType
): Promise<CueProviderLaunch> {
	const { agent } = projectTabProvider(session, undefined, provider);
	const agentConfigValues = deps.getAgentConfigValues(provider);
	return {
		customPath: await resolveCueAgentPath(deps, agent, agentConfigValues),
		customArgs: agent.customArgs,
		customEnvVars: agent.customEnvVars,
		gatewayUrl: agent.gatewayUrl,
		cyberAccessProgram: agent.cyberAccessProgram,
		enableMaestroP: agent.enableMaestroP,
		maestroPMode: agent.maestroPMode,
		maestroPPath: agent.maestroPPath,
		agentConfigValues,
		projectKnowledge: agent.projectKnowledge,
	};
}

export async function executeCueRunAction(
	deps: CueRunActionDeps,
	{
		runId,
		sessionId,
		prompt,
		subscriptionName,
		event,
		timeoutMs,
		action,
		command,
		notify,
		autoRun,
		turnSettings,
		outputPrompt,
		cliOutput,
		pipelineName,
		chainDepth,
		chainRootId,
		parentEventId,
		dispatchPolicy,
		permissionMode,
		webhookBodyMaxChars,
		susfactorEnabled,
		susfactorMaxChars,
		sourceSessionId,
		sourceProjectRoot,
		signal,
	}: OnCueRunParams
): Promise<CueRunResult> {
	const storedSession = deps.findSession(sessionId);
	if (!storedSession) {
		throw new Error(`Cue target session not found: ${sessionId}`);
	}
	// Stopped while the runner was still getting here (the standalone runner
	// awaits its executor load first): start nothing. Each executor checks
	// again right before it spawns.
	const stoppedResult = () =>
		stoppedBeforeLaunchResult({
			runId,
			sessionId,
			sessionName: storedSession.name,
			subscriptionName,
			event,
		});
	if (isLaunchCancelled(signal)) return stoppedResult();

	const ssh = storedSession.sessionSshRemoteConfig;
	const projectRoot =
		(ssh?.enabled && ssh.workingDirOverride) ||
		storedSession.projectRoot ||
		storedSession.cwd ||
		storedSession.fullPath ||
		os.homedir();
	if (ssh?.enabled && (event.type === 'task.pending' || event.type === 'file.changed')) {
		const remote = deps.sshStore.getSshRemotes().find((candidate) => candidate.id === ssh.remoteId);
		if (remote) event = projectCueEventPaths(event, remote);
	}
	const templateContext: TemplateContext = {
		session: {
			id: storedSession.id,
			name: storedSession.name,
			toolType: storedSession.toolType,
			cwd: projectRoot,
			projectRoot,
			fullPath: storedSession.fullPath,
			autoRunFolderPath: storedSession.autoRunFolderPath,
		},
		conductorProfile: deps.getConductorProfile?.(),
	};
	const sessionInfo = {
		id: storedSession.id,
		name: storedSession.name,
		toolType: storedSession.toolType,
		cwd: projectRoot,
		projectRoot,
		autoRunFolderPath: storedSession.autoRunFolderPath,
		newSessionMessage: storedSession.newSessionMessage,
	};

	// `action: autorun` launches an Auto Run in the owning agent. Handled
	// before notify/command/prompt for the same reason they are: it never
	// spawns an agent process here, so the agent-path resolution, SSH
	// wrapping, and prompt plumbing below do not apply. The document list
	// travels on the subscription rather than being re-read from the
	// agent's Auto Run folder, so repointing that folder between
	// scheduling and firing cannot swap the run out from under the user.
	if (action === 'autorun') {
		const subscription = {
			name: subscriptionName,
			event: event.type,
			enabled: true,
			prompt,
			action,
			auto_run: autoRun,
			agent_id: storedSession.id,
		};
		if (!deps.onAutoRun) {
			const reason = 'action=autorun is not supported in this runner mode';
			deps.onLog('error', `[CUE] Auto Run "${subscriptionName}" did not start: ${reason}`);
			const startedAt = new Date().toISOString();
			return {
				runId,
				sessionId: storedSession.id,
				sessionName: storedSession.name,
				subscriptionName,
				event,
				status: 'failed' as const,
				stdout: '',
				stderr: `Auto Run launch failed: ${reason}`,
				exitCode: 1,
				durationMs: 0,
				startedAt,
				endedAt: startedAt,
			};
		}
		if (!autoRun || autoRun.documents.length === 0) {
			const reason =
				'no documents on the run - the captured Auto Run payload did not survive the queue';
			deps.onLog('error', `[CUE] Auto Run "${subscriptionName}" did not start: ${reason}`);
			const startedAt = new Date().toISOString();
			return {
				runId,
				sessionId: storedSession.id,
				sessionName: storedSession.name,
				subscriptionName,
				event,
				status: 'failed' as const,
				stdout: '',
				stderr: `Auto Run launch failed: ${reason}`,
				exitCode: 1,
				durationMs: 0,
				startedAt,
				endedAt: startedAt,
			};
		}
		return deps.onAutoRun({
			runId,
			session: sessionInfo,
			subscription,
			event,
			autoRun,
		});
	}

	// `action: notify` surfaces a toast through the owning agent instead of
	// spawning anything - handled before command/prompt so the spawn config,
	// SSH wrap, and history-recording paths below stay agent-only. The
	// notify message is pre-resolved by the dispatch service via the
	// fallback chain (notify.message → label → prompt → name); falling
	// back here to `prompt` (which the dispatcher uses as the carrier)
	// covers the queue-restored corner where the in-memory `notify` was
	// lost but the message survived in the persisted `prompt` slot.
	if (action === 'notify') {
		// No History write here: Cue runs are served to History from
		// `cue_events` (see `getCueHistoryEntries`), so the agent's JSONL
		// file keeps only USER/AUTO entries and CUE rows can no longer
		// evict them.
		return deps.onNotify({
			runId,
			session: sessionInfo,
			subscription: {
				name: subscriptionName,
				event: event.type,
				enabled: true,
				prompt,
				action,
				notify,
				agent_id: storedSession.id,
			},
			event,
			agentId: storedSession.id,
			message: notify?.message?.trim() || prompt,
			sticky: notify?.sticky === true,
			title: storedSession.name || getAgentDisplayName(storedSession.toolType),
			onLog: deps.onLog,
		});
	}

	const policySession =
		sourceSessionId && sourceSessionId !== storedSession.id
			? deps.findSession(sourceSessionId)
			: undefined;
	const policySessionId = sourceSessionId ?? storedSession.id;
	const policyProjectRoot = sourceProjectRoot ?? policySession?.projectRoot ?? projectRoot;
	const policyAutoRunFolderPath =
		policySessionId === storedSession.id
			? storedSession.autoRunFolderPath
			: policySession?.autoRunFolderPath;

	// `action: command` runs a shell command or maestro-cli call instead of an
	// AI prompt - skip agent path resolution and SSH wrapping.
	if (action === 'command') {
		if (!command) {
			// Should be unreachable post-validator, but guard anyway so a
			// misconfigured subscription fails loudly instead of silently
			// executing `prompt` (a shell/cli sentinel) as an AI prompt.
			throw new Error(
				`Cue subscription "${subscriptionName}" has action='command' but no command payload`
			);
		}
		const subscription = {
			name: subscriptionName,
			event: event.type,
			enabled: true,
			prompt,
			action,
			command,
			...(pipelineName ? { pipeline_name: pipelineName } : {}),
			...(webhookBodyMaxChars !== undefined ? { webhook_body_max_chars: webhookBodyMaxChars } : {}),
			...(command.mode === 'shell' && command.shell_arg_mode
				? { shell_arg_mode: command.shell_arg_mode }
				: {}),
		};
		// History reads Cue runs from `cue_events`, not the JSONL file -
		// see the note on the notify path above.
		return command.mode === 'shell'
			? deps.executeCueShell({
					runId,
					session: sessionInfo,
					subscription,
					event,
					shellCommand: command.shell,
					projectRoot,
					templateContext,
					timeoutMs,
					onLog: deps.onLog,
					// Forward SSH config so shell commands run on the remote
					// host when the owning session is SSH-remote-enabled.
					sshRemoteConfig: storedSession.sessionSshRemoteConfig,
					sshStore: deps.sshStore,
					isServerMode: deps.isServerMode,
					...(sourceSessionId ? { policySessionId } : {}),
					...(sourceProjectRoot || policySession?.projectRoot ? { policyProjectRoot } : {}),
					...(policyAutoRunFolderPath !== undefined && policySessionId !== storedSession.id
						? { policyAutoRunFolderPath }
						: {}),
					signal,
				})
			: deps.executeCueCli({
					runId,
					session: sessionInfo,
					subscription,
					event,
					cli: command.cli,
					templateContext,
					timeoutMs,
					onLog: deps.onLog,
					onTabFallback: deps.onCliTabFallback
						? (info) => deps.onCliTabFallback?.({ subscriptionName, ...info })
						: undefined,
					// CLI mode intentionally stays local: `maestro-cli send`
					// targets the local Maestro daemon (routing messages to
					// sessions managed by this app), so SSH wrapping would
					// point at the wrong daemon and `maestro-cli.js` may not
					// exist on the remote host.
					isServerMode: deps.isServerMode,
					signal,
				});
	}

	const agentConfigValues = deps.getAgentConfigValues(storedSession.toolType);

	const resolvedAgentPath = await resolveCueAgentPath(deps, storedSession, agentConfigValues);
	if (isLaunchCancelled(signal)) return stoppedResult();

	const appendSystemPrompt = deps.getAppendSystemPrompt
		? await deps.getAppendSystemPrompt(storedSession.id)
		: undefined;
	if (isLaunchCancelled(signal)) return stoppedResult();

	// The subscription's tier / model / effort outranks the agent's own
	// config for this run only. A tier or effort the provider cannot
	// honor falls back to the agent's value and is logged as a warning,
	// so a run never silently lands on a different model than asked.
	const offeredModels =
		deps.getOfferedModels &&
		!turnSettings?.model?.trim() &&
		tierNeedsOfferedModels(storedSession.toolType, turnSettings?.tier)
			? await deps
					.getOfferedModels(
						storedSession.toolType,
						storedSession.sessionSshRemoteConfig?.enabled
							? (storedSession.sessionSshRemoteConfig.remoteId ?? undefined)
							: undefined
					)
					.catch(() => undefined)
			: undefined;
	if (isLaunchCancelled(signal)) return stoppedResult();
	const turn = resolveCueTurnSettings(
		storedSession.toolType,
		turnSettings,
		storedSession.customModel,
		storedSession.customEffort,
		{
			tierTargets: storedSession.tierTargets,
			runOn: storedSession.runOn,
			harnessDefaults: deps.getHarnessTierDefaults?.(),
			offeredModels,
		}
	);
	const logCueTurn = (resolved: ResolvedTurnSettings) => {
		const note = describeTurnSettings(resolved);
		if (note)
			deps.onLog(
				resolved.warnings.length > 0 ? 'warn' : 'cue',
				`[CUE] "${subscriptionName}" model: ${note}`
			);
	};
	const routed = cueRunIsAutoRouted(turnSettings);
	if (!routed || !deps.resolveAutoTurn) logCueTurn(turn);

	const result = await deps.executeCuePrompt({
		runId,
		session: sessionInfo,
		subscription: {
			name: subscriptionName,
			event: event.type,
			enabled: true,
			prompt,
			...(pipelineName ? { pipeline_name: pipelineName } : {}),
			...(outputPrompt !== undefined ? { output_prompt: outputPrompt } : {}),
			...(cliOutput !== undefined ? { cli_output: cliOutput } : {}),
			...(permissionMode ? { permission_mode: permissionMode } : {}),
			...(webhookBodyMaxChars !== undefined ? { webhook_body_max_chars: webhookBodyMaxChars } : {}),
		},
		event,
		promptPath: prompt,
		toolType: storedSession.toolType,
		projectRoot,
		templateContext,
		timeoutMs,
		sshRemoteConfig: storedSession.sessionSshRemoteConfig,
		customPath: resolvedAgentPath,
		customArgs: storedSession.customArgs,
		customEnvVars: storedSession.customEnvVars,
		requiredSecrets: storedSession.requiredSecrets,
		gatewayUrl: storedSession.gatewayUrl,
		cyberAccessProgram: storedSession.cyberAccessProgram,
		...cueTurnLaunch(turn, storedSession.runOn),
		...(routed && deps.resolveAutoTurn
			? {
					resolveLateTurn: async (routedPrompt: string) => {
						const resolved = await deps.resolveAutoTurn!({
							agent: storedSession,
							prompt: routedPrompt,
							marker: cueAutoMarker(turnSettings),
						});
						logCueTurn(resolved);
						return cueTurnLaunch(resolved, storedSession.runOn);
					},
				}
			: {}),
		// Claude token-source selection (TUI / API / dynamic), read from
		// the same persisted session record that supplies customModel
		// above, so Cue runs honor the triggering agent's choice.
		enableMaestroP: storedSession.enableMaestroP,
		maestroPMode: storedSession.maestroPMode,
		maestroPPath: storedSession.maestroPPath,
		onLog: deps.onLog,
		sshStore: deps.sshStore,
		agentConfigValues,
		onRunTranscript: deps.getOnRunTranscript?.(storedSession.id),
		onTurnRefusal: deps.onTurnRefusal,
		...(deps.sideStep
			? {
					sideStep: {
						...deps.sideStep,
						providerLaunch: (provider) => cueLaunchOnProvider(deps, storedSession, provider),
					},
				}
			: {}),
		appendSystemPrompt,
		isServerMode: deps.isServerMode,
		permissionMode,
		susfactorEnabled,
		susfactorMaxChars,
		...(outputPrompt !== undefined ? { outputPrompt } : {}),
		...(cliOutput !== undefined ? { cliOutput } : {}),
		...(turnSettings !== undefined ? { turnSettings } : {}),
		...(chainDepth !== undefined ? { chainDepth } : {}),
		...(chainRootId !== undefined ? { chainRootId } : {}),
		...(parentEventId !== undefined ? { parentEventId } : {}),
		...(pipelineName !== undefined ? { pipelineName } : {}),
		...(dispatchPolicy !== undefined ? { dispatchPolicy } : {}),
		...(sourceSessionId ? { policySessionId } : {}),
		...(sourceProjectRoot || policySession?.projectRoot ? { policyProjectRoot } : {}),
		...(policyAutoRunFolderPath !== undefined && policySessionId !== storedSession.id
			? { policyAutoRunFolderPath }
			: {}),
		signal,
	});

	// Cue spawns agents outside the ProcessManager, so a failed run is the
	// only place an expired token can surface for a pipeline. Without this
	// the whole board goes quietly red until someone types a message. The
	// remote id is forwarded only while SSH is enabled: a disabled config
	// still carries its old id, and the run happened locally.
	await deps.reportAuthFailure?.(
		result,
		storedSession.toolType,
		ssh?.enabled ? (ssh.remoteId ?? undefined) : undefined
	);

	// History reads Cue runs from `cue_events`, not the JSONL file -
	// see the note on the notify path above.
	return result;
}
