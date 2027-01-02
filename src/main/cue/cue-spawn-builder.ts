/**
 * Cue Spawn Builder - constructs a fully resolved spawn specification
 * from a CueExecutionConfig.
 *
 * Single responsibility: given session/agent/prompt/SSH config, produce a
 * SpawnSpec (command, args, cwd, env, stdin data). Owns plugin run proofs
 * during preparation; a successful spec transfers them to the executor.
 */

import type { CueExecutionConfig } from './cue-executor';
import type { CueSubscription } from './cue-types';
import type { CueDispatchPolicyContext } from './cue-queue-persistence';
import type { SessionInfo } from '../../shared/types';
import { getAgentDefinition, getAgentCapabilities } from '../agents';
import { withEffortSupport } from '../agents/opencode-effort';
import { buildAgentArgs, applyAgentConfigOverrides, inheritedSpawnEnv } from '../utils/agent-args';
import {
	wrapSpawnWithSsh,
	sshUnresolvedRemoteMessage,
	type SshSpawnWrapConfig,
} from '../utils/ssh-spawn-wrapper';
import {
	buildAgentLaunchPlan,
	describeUndeliveredSecrets,
} from '../../shared/maestro-lib/launch/launch-plan';
import {
	ensureTokenProxyForGateway,
	tokenProxyLaunchGatewayUrl,
} from '../local-models/proxy/service';
import { logRunOnLaunch, prepareLaunchRunOn } from '../local-models/run-on';
import { runOnHarnessMode } from '../../shared/local-models/run-on';
import { buildSpawnPath } from '../utils/spawnPath';
import {
	cmdShellArgsRefusal,
	windowsShellReason,
} from '../../shared/maestro-lib/launch/windows-command';
import { isWindows } from '../../shared/platformDetection';
import { QUERY_SOURCE_ENV_VAR } from '../../shared/querySource';
import { ensureRemoteMaestroPProbed } from '../agents/probeRemoteMaestroP';
import { withOpenCodeUserDenyRules } from '../agents/opencode-config';
import { sanitizeCustomEnvVars, sanitizeInheritedEnv } from './cue-env-sanitizer';
import {
	resolveClaudeSpawnMode,
	applyClaudeSpawnDecision,
	buildRemoteInteractiveSpawn,
} from '../agents/resolveClaudeSpawnMode';
import { getClaudeTokenMode } from '../../shared/claudeTokenMode';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { redactedErrorFields } from '../../shared/processErrors';
import os from 'os';
import path from 'path';
import * as yaml from 'js-yaml';
import { readCueConfigFile } from './config/cue-config-repository';
import { readContainedCuePromptFile } from './config/cue-config-normalizer';
import type {
	CueConfigPolicyInput,
	CuePolicyService,
	CueSubscriptionPolicyInput,
} from './policy/cue-policy-service';
import {
	buildMcpInjection,
	mergeMcpInjectionArgs,
	MCP_CONFIG_BY_AGENT,
} from '../../shared/plugins/mcp-agent-config';
import {
	getActivePluginManager,
	isPluginsFeatureEnabled,
} from '../plugins/plugin-manager-singleton';
import {
	pluginToolRunIdentity,
	createPluginRunProofFile,
	removePluginRunProofFile,
} from '../plugins/plugin-tool-run-identity';
import { resolveMaestroCliScriptPath } from './cue-cli-executor';
import { applySystemPromptDelivery } from '../utils/system-prompt-delivery';
import { resolveSshLaunchTarget } from '../../shared/maestro-lib/launch/ssh-remote-resolver';
import { newRemotePromptFileDestination } from '../../shared/maestro-lib/launch/ssh-command-builder';
import type { TurnProcessSpec } from '../../shared/maestro-lib/run/start-turn';
import { cuePolicyPinsAccessOnly } from '../../shared/cue/policy-registry';
import {
	isUntrustedExternalTrigger,
	type CuePermissionMode,
} from '../../shared/cue/policy-contracts';
import {
	getActiveCueEscalationGate,
	getDesktopCuePolicyService,
} from './policy/cue-policy-runtime';
import { buildRuntimeEscalationViolation } from './policy/cue-escalation-gate';

export { isUntrustedExternalTrigger };

export function normalizeCuePermissionMode(raw: unknown): CuePermissionMode | undefined {
	if (typeof raw !== 'string') return undefined;
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === 'readonly' || trimmed === 'read-only') return 'readonly';
	if (trimmed === 'standard' || trimmed === 'workspace-write') return 'standard';
	if (trimmed === 'full') return 'full';
	return undefined;
}

export type CueSpawnPermissionResolution =
	| { ok: true; mode: CuePermissionMode; policyReceiptId?: string }
	| { ok: false; message: string };

export interface CuePolicyIdentityInput {
	subscription: CueSubscription;
	session: Pick<SessionInfo, 'id' | 'autoRunFolderPath'>;
	projectRoot: string;
	pipelineName?: string;
	shellCommand?: string;
	promptPath?: string;
	permissionMode?: CuePermissionMode;
	policySessionId?: string;
	policyProjectRoot?: string;
	policyAutoRunFolderPath?: string;
}

function collectSavedPromptBodies(
	savedSub: CueSubscriptionPolicyInput,
	policyProjectRoot: string | undefined,
	isOutputPhase: boolean
): Set<string> {
	const allowed = new Set<string>();
	const addNonEmpty = (value: unknown): void => {
		if (typeof value === 'string' && value.length > 0) {
			allowed.add(value);
		}
	};
	const addFromFile = (fileRef: unknown): void => {
		if (typeof fileRef !== 'string' || fileRef.trim().length === 0 || !policyProjectRoot) return;
		const content = readContainedCuePromptFile(policyProjectRoot, fileRef);
		if (typeof content === 'string' && content.length > 0) {
			allowed.add(content);
		}
	};

	if (typeof savedSub.prompt === 'string' && savedSub.prompt.length > 0) {
		allowed.add(savedSub.prompt);
	} else {
		addFromFile(savedSub.prompt_file ?? savedSub.promptSpec?.file);
	}

	if (isOutputPhase) {
		if (typeof savedSub.output_prompt === 'string' && savedSub.output_prompt.length > 0) {
			allowed.add(savedSub.output_prompt);
		} else {
			addFromFile(savedSub.output_prompt_file ?? savedSub.outputPromptSpec?.file);
		}
	}

	const fanOutFiles = savedSub.fan_out_prompt_files;
	if (Array.isArray(fanOutFiles)) {
		for (const fileRef of fanOutFiles) addFromFile(fileRef);
	} else if (fanOutFiles && typeof fanOutFiles === 'object') {
		for (const fileRef of Object.values(fanOutFiles)) addFromFile(fileRef);
	}

	const fanOutInline = savedSub.fan_out_prompts;
	if (Array.isArray(fanOutInline)) {
		for (const promptText of fanOutInline) addNonEmpty(promptText);
	} else if (fanOutInline && typeof fanOutInline === 'object') {
		for (const promptText of Object.values(fanOutInline)) addNonEmpty(promptText);
	}

	return allowed;
}

/**
 * Verify that an in-flight/queued execution payload still matches the saved
 * subscription currently stored in `.maestro/cue.yaml` before borrowing that
 * saved subscription's policy hashes. Prevents an older queued command or prompt
 * from reusing an approval granted after the subscription was edited on disk.
 */
function savedSubscriptionMatchesExecution(
	config: CuePolicyIdentityInput,
	savedSub: CueSubscriptionPolicyInput,
	policyProjectRoot: string | undefined,
	isOutputPhase: boolean
): boolean {
	if (
		typeof savedSub.event === 'string' &&
		savedSub.event.length > 0 &&
		config.subscription.event &&
		savedSub.event !== config.subscription.event
	) {
		return false;
	}

	const isShellExecution =
		config.shellCommand !== undefined ||
		(config.subscription.action === 'command' && config.subscription.command?.mode === 'shell');
	if (isShellExecution) {
		if (savedSub.action !== 'command') return false;
		const savedCmd = savedSub.command as Record<string, unknown> | undefined;
		if (!savedCmd || typeof savedCmd !== 'object' || Array.isArray(savedCmd)) return false;
		if (savedCmd.mode !== 'shell' || typeof savedCmd.shell !== 'string') return false;

		const queuedShell =
			config.shellCommand ??
			(config.subscription.command?.mode === 'shell'
				? config.subscription.command.shell
				: undefined);
		if (typeof queuedShell !== 'string' || queuedShell !== savedCmd.shell) {
			return false;
		}

		const queuedMode =
			config.subscription.shell_arg_mode ??
			(config.subscription.command?.mode === 'shell'
				? config.subscription.command.shell_arg_mode
				: undefined) ??
			'env-only';
		const savedMode =
			(typeof savedSub.shell_arg_mode === 'string' ? savedSub.shell_arg_mode : undefined) ??
			(typeof savedCmd.shell_arg_mode === 'string' ? savedCmd.shell_arg_mode : undefined) ??
			'env-only';
		if (queuedMode !== savedMode) {
			return false;
		}
		return true;
	}

	if (config.subscription.action === undefined || config.subscription.action === 'prompt') {
		if (savedSub.action !== undefined && savedSub.action !== 'prompt') {
			return false;
		}
		const queuedPerm = normalizeCuePermissionMode(
			config.permissionMode ?? config.subscription.permission_mode
		);
		const savedPerm = normalizeCuePermissionMode(savedSub.permission_mode);
		if (queuedPerm === 'full' && savedPerm !== 'full') {
			return false;
		}
		if (queuedPerm !== undefined && savedPerm !== undefined && queuedPerm !== savedPerm) {
			return false;
		}

		const queuedPrompt = config.subscription.prompt || config.promptPath || '';
		if (queuedPrompt.length > 0) {
			const allowedPrompts = collectSavedPromptBodies(savedSub, policyProjectRoot, isOutputPhase);
			if (!allowedPrompts.has(queuedPrompt)) {
				return false;
			}
		}
		return true;
	}

	return true;
}

export function resolveSavedSubscriptionPolicyIdentity(
	config: CuePolicyIdentityInput,
	policyService: CuePolicyService,
	policyId: string
): {
	subscriptionName: string;
	pipelineName?: string;
	subscriptionHash: string;
	configHash?: string;
	/**
	 * True when `.maestro/cue.yaml` holds a subscription with the same name
	 * whose saved command/mode/prompt/permission_mode/event no longer matches
	 * this queued execution payload. Callers must fail closed rather than letting
	 * stale queued work reuse the edited subscription's approval.
	 */
	savedMismatch: boolean;
} {
	const policyProjectRoot = config.policyProjectRoot ?? config.projectRoot;
	const policyAutoRunFolderPath =
		config.policyAutoRunFolderPath ??
		(config.policySessionId && config.policySessionId !== config.session.id
			? undefined
			: config.session.autoRunFolderPath);
	const hashOpts = {
		projectRoot: policyProjectRoot,
		autoRunFolderPath: policyAutoRunFolderPath,
	};
	const rawName = config.subscription.name;
	const isOutputPhase = rawName.endsWith(':output');
	const baseName = isOutputPhase ? rawName.slice(0, -':output'.length) : rawName;
	let savedMismatch = false;

	if (policyProjectRoot) {
		try {
			const file = readCueConfigFile(policyProjectRoot);
			if (file) {
				const loaded = yaml.load(file.raw);
				if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
					const doc = loaded as Record<string, unknown>;
					const subs = Array.isArray(doc.subscriptions)
						? (doc.subscriptions.filter(
								(s) => s && typeof s === 'object' && !Array.isArray(s)
							) as CueSubscriptionPolicyInput[])
						: [];
					const parsedConfig: CueConfigPolicyInput = {
						settings:
							doc.settings && typeof doc.settings === 'object' && !Array.isArray(doc.settings)
								? (doc.settings as CueConfigPolicyInput['settings'])
								: {},
						subscriptions: subs,
					};
					const savedSub =
						subs.find((s) => s.name === rawName) ??
						(baseName !== rawName ? subs.find((s) => s.name === baseName) : undefined);
					if (savedSub && savedSub.name) {
						if (
							savedSubscriptionMatchesExecution(config, savedSub, policyProjectRoot, isOutputPhase)
						) {
							return {
								subscriptionName: savedSub.name,
								pipelineName:
									savedSub.pipeline_name ??
									config.pipelineName ??
									config.subscription.pipeline_name,
								subscriptionHash: policyService.computePolicySubscriptionHash(policyId, savedSub, {
									...hashOpts,
									settings: parsedConfig.settings,
								}),
								...(cuePolicyPinsAccessOnly(policyId)
									? {}
									: { configHash: policyService.computeConfigHash(parsedConfig, hashOpts) }),
								savedMismatch: false,
							};
						}
						savedMismatch = true;
					}
				}
			}
		} catch {
			// Fall back to the in-memory subscription when cue.yaml cannot be read or parsed.
		}
	}

	const fallbackSub: CueSubscriptionPolicyInput =
		config.shellCommand !== undefined
			? {
					...config.subscription,
					action: 'command',
					command: {
						mode: 'shell',
						shell: config.shellCommand,
						...(config.subscription.shell_arg_mode
							? { shell_arg_mode: config.subscription.shell_arg_mode }
							: config.subscription.command?.mode === 'shell' &&
								  config.subscription.command.shell_arg_mode
								? { shell_arg_mode: config.subscription.command.shell_arg_mode }
								: {}),
					},
				}
			: config.subscription;

	return {
		subscriptionName: rawName,
		pipelineName: config.pipelineName ?? config.subscription.pipeline_name,
		subscriptionHash: policyService.computePolicySubscriptionHash(policyId, fallbackSub, hashOpts),
		savedMismatch,
	};
}

/**
 * Resolve the effective `permission_mode` for a Cue prompt spawn (F-04).
 *
 * - Internal triggers (`file.changed`, `time.*`, `task.pending`, `app.startup`,
 *   `agent.completed`, `cli.trigger`) honor `subscription.permission_mode` when
 *   set and default to `'full'` for backwards compatibility.
 * - Untrusted external triggers (`github.*`, `webhook.received`, `plugin.event`)
 *   default to the active preset's safe non-YOLO mode (`'standard'` on
 *   `balanced`/`power-user`, `'readonly'` on `strict`, clamped to any managed
 *   enterprise ceiling).
 * - Requesting `permission_mode: 'full'` on an untrusted external trigger
 *   requires an active, verified Tier 3 `cue.critical.unattended-full-access`
 *   waiver (and enterprise ceiling permission); otherwise spawn fails closed.
 *   The desktop keeps the run and asks once per job; the approval lasts until
 *   the job's trigger or access changes.
 */
export async function resolveCueSpawnPermissionMode(
	config: CueExecutionConfig
): Promise<CueSpawnPermissionResolution> {
	const requested = normalizeCuePermissionMode(
		config.permissionMode ?? config.subscription?.permission_mode
	);
	const eventType = config.event?.type ?? config.subscription?.event ?? '';

	if (!isUntrustedExternalTrigger(eventType)) {
		return { ok: true, mode: requested ?? 'full' };
	}

	const policyService = config.policyService ?? getDesktopCuePolicyService();
	const defaults = policyService
		? policyService.resolveExternalPermissionDefaults()
		: {
				defaultMode: 'standard' as CuePermissionMode,
				maxExternalMode: 'full' as CuePermissionMode,
			};

	if (requested === undefined) {
		return { ok: true, mode: defaults.defaultMode };
	}

	if (requested === 'readonly') {
		return { ok: true, mode: 'readonly' };
	}

	if (requested === 'standard') {
		const effective: CuePermissionMode =
			defaults.maxExternalMode === 'readonly' ? 'readonly' : 'standard';
		return { ok: true, mode: effective };
	}

	// requested === 'full' on an untrusted external trigger
	if (defaults.maxExternalMode !== 'full') {
		return {
			ok: false,
			message: `External trigger "${eventType}" on "${config.subscription.name}" requested permission_mode: 'full', which exceeds the managed ceiling ('${defaults.maxExternalMode}').`,
		};
	}

	if (!policyService) {
		return {
			ok: false,
			message: `External trigger "${eventType}" on "${config.subscription.name}" requested permission_mode: 'full' without an active Tier 3 cue.critical.unattended-full-access waiver.`,
		};
	}

	const policySessionId = config.policySessionId ?? config.session.id;
	const policyProjectRoot = config.policyProjectRoot ?? config.projectRoot;
	const { subscriptionName, pipelineName, subscriptionHash, savedMismatch } =
		resolveSavedSubscriptionPolicyIdentity(
			config,
			policyService,
			'cue.critical.unattended-full-access'
		);
	if (savedMismatch) {
		return {
			ok: false,
			message: `External trigger "${eventType}" on "${subscriptionName}" cannot run with permission_mode: 'full' because the queued prompt or permission mode no longer matches the saved subscription in cue.yaml.`,
		};
	}
	const decision = await policyService.evaluateAction({
		policyId: 'cue.critical.unattended-full-access',
		chokePoint: 'execute',
		projectRoot: policyProjectRoot,
		sessionId: policySessionId,
		subscriptionName,
		pipelineName,
		subscriptionHash,
		currentValue: 'full',
		consumeOnceWaiver: true,
		runId: config.runId,
		blastRadius: {
			summary: `Unattended external trigger "${eventType}" running with permission_mode=full on "${subscriptionName}"`,
			affectedAgents: [config.session.name || config.session.id],
			affectedSubscriptions: [subscriptionName],
			triggerSource: eventType,
			permissionMode: 'full',
		},
	});

	if (!decision.allowed) {
		const primaryViolation = decision.evaluation.violations[0];
		const reason =
			primaryViolation?.message ??
			`External trigger "${eventType}" on "${subscriptionName}" requires an active Tier 3 cue.critical.unattended-full-access waiver for permission_mode: 'full'.`;

		// Route runtime unattended-full-access block to CP5 escalation gate (parks on Desktop,
		// fails closed + notifies webhook on standalone headless) without ever spawning unguarded.
		const gate = getActiveCueEscalationGate();
		if (gate && primaryViolation && !primaryViolation.enterpriseLocked && config.event) {
			const violation = primaryViolation.remediation
				? primaryViolation
				: buildRuntimeEscalationViolation({
						policyId: 'cue.critical.unattended-full-access',
						message: reason,
						subscriptionName,
						sessionName: config.session.name,
						triggerSource: eventType,
						subscriptionHash,
					});
			const isCrossSession =
				policySessionId !== config.session.id || policyProjectRoot !== config.projectRoot;
			const mergedDispatchPolicy: CueDispatchPolicyContext | undefined =
				config.dispatchPolicy || isCrossSession
					? {
							...(config.dispatchPolicy ?? {}),
							...(isCrossSession
								? {
										sourceSessionId: config.dispatchPolicy?.sourceSessionId ?? policySessionId,
										...(config.dispatchPolicy?.sourceProjectRoot || policyProjectRoot
											? {
													sourceProjectRoot:
														config.dispatchPolicy?.sourceProjectRoot ?? policyProjectRoot,
												}
											: {}),
										permissionMode: config.dispatchPolicy?.permissionMode ?? ('full' as const),
									}
								: {}),
						}
					: undefined;
			const resolvedOutputPrompt = config.outputPrompt ?? config.subscription.output_prompt;
			const resolvedCliOutput = config.cliOutput ?? config.subscription.cli_output;
			await gate
				.parkOrBlock({
					policyId: 'cue.critical.unattended-full-access',
					tier: 3,
					chokePoint: 'execute',
					sessionId: config.session.id,
					sessionName: config.session.name,
					toolType: config.session.toolType,
					subscriptionName,
					pipelineName: config.pipelineName ?? pipelineName,
					projectRoot: policyProjectRoot,
					event: config.event,
					dispatchContext: {
						prompt: config.subscription.prompt ?? '',
						...(resolvedOutputPrompt !== undefined ? { outputPrompt: resolvedOutputPrompt } : {}),
						...(resolvedCliOutput !== undefined ? { cliOutput: resolvedCliOutput } : {}),
						action: config.subscription.action,
						command: config.subscription.command,
						notify: config.subscription.notify,
						autoRun: config.subscription.auto_run,
						...(config.turnSettings !== undefined ? { turnSettings: config.turnSettings } : {}),
						...(config.chainDepth !== undefined ? { chainDepth: config.chainDepth } : {}),
						...(config.chainRootId !== undefined ? { chainRootId: config.chainRootId } : {}),
						...(config.parentEventId !== undefined ? { parentEventId: config.parentEventId } : {}),
						projectRoot: policyProjectRoot,
						guardKind: 'unattended_full_access',
						...(mergedDispatchPolicy ? { dispatchPolicy: mergedDispatchPolicy } : {}),
					},
					violation,
					subscriptionHash,
					guardKind: 'unattended_full_access',
				})
				.catch(() => {
					/* never fail open if escalation recording fails */
				});
		}

		return { ok: false, message: reason };
	}

	return {
		ok: true,
		mode: 'full',
		...(decision.policyReceiptId ? { policyReceiptId: decision.policyReceiptId } : {}),
	};
}

// ─── Types ──────���────────────────────────────────────────────────────────────

/** Fully resolved spawn specification - everything needed to call spawn(). */
export interface SpawnSpec {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	/** For SSH stdin-script mode: full bash script to send via stdin */
	sshStdinScript?: string;
	/** Human-readable remote agent invocation (shown in Process Details for SSH spawns) */
	sshRemoteCommand?: string;
	/** For SSH small-prompt mode: raw prompt to send via stdin */
	stdinPrompt?: string;
	/** Private file source. Only a local artifact may reach the local turn sink. */
	promptArtifact?: TurnProcessSpec['promptArtifact'];
	/** Whether SSH remote execution was actually used */
	sshRemoteUsed?: { id?: string; name?: string; host: string };
	/** Main-process proof to revoke after this Cue run. Never logged. */
	pluginRunToken?: string;
	pluginRunProofFile?: string;
	/** Effective permission mode resolved for this Cue spawn. */
	permissionMode?: CuePermissionMode;
	/** Authenticated policy receipt ID when a Tier 3 waiver authorized `'full'` on an external trigger. */
	policyReceiptId?: string;
}

/** Error result when the spawn spec cannot be built (e.g. unknown agent). */
export interface SpawnBuildError {
	ok: false;
	message: string;
}

/** Successful build result. */
export interface SpawnBuildSuccess {
	ok: true;
	spec: SpawnSpec;
}

export type SpawnBuildResult = SpawnBuildSuccess | SpawnBuildError;

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Build a SpawnSpec from the given execution config.
 *
 * Follows the same pipeline as `process:spawn` IPC handler:
 * 1. Look up agent definition and capabilities
 * 2. Build base args via buildAgentArgs
 * 3. Apply config overrides (custom model, args)
 * 4. Plan the launch (target, command, env, prompt delivery) via
 *    `buildAgentLaunchPlan`, failing on an unresolvable SSH remote, a gateway
 *    that cannot be used, or a model source that cannot run
 * 5. Wrap a remote launch with SSH, or realize a local maestro-p decision
 */
export async function buildSpawnSpec(
	config: CueExecutionConfig,
	substitutedPrompt: string
): Promise<SpawnBuildResult> {
	const {
		session,
		toolType,
		projectRoot,
		sshRemoteConfig,
		customPath,
		customArgs,
		customEnvVars,
		gatewayUrl,
		runOn,
		requiredSecrets,
		customModel,
		customEffort,
		cyberAccessProgram,
		sshStore,
		agentConfigValues,
	} = config;

	// 1. Look up agent definition
	const agentDef = getAgentDefinition(toolType);
	if (!agentDef) {
		return { ok: false, message: `Unknown agent type: ${toolType}` };
	}

	// 1b. Resolve subscription-aware permission_mode & external-trigger gating (F-04)
	const permissionResolution = await resolveCueSpawnPermissionMode(config);
	if (!permissionResolution.ok) {
		return { ok: false, message: permissionResolution.message };
	}
	const effectivePermissionMode = permissionResolution.mode;

	// 2. Build args following the same pipeline as process:spawn
	const agentConfig = {
		...agentDef,
		available: true,
		path: customPath || agentDef.command,
		capabilities: getAgentCapabilities(toolType),
	};

	let finalArgs = buildAgentArgs(agentConfig, {
		baseArgs: agentDef.args,
		prompt: substitutedPrompt,
		cwd: projectRoot,
		// A Cue-triggered run is the same agent doing the same work unattended, so
		// it gets the same directory grants an interactive turn would.
		additionalDirectories: session?.additionalDirectories,
		yoloMode: effectivePermissionMode === 'full',
		readOnlyMode: effectivePermissionMode === 'readonly',
		permissionMode: effectivePermissionMode,
		// Cue spawns with `stdio: ['ignore', 'pipe', 'pipe']` and no TTY, so the
		// agent must run in batch mode every time. Without this, a prompt that
		// substituted to `""` (e.g. `{{CUE_SOURCE_OUTPUT}}` when the upstream
		// agent produced no parseable stdout) would silently drop the batch-mode
		// args - e.g. Codex loses its `exec` subcommand and launches its TUI,
		// which immediately dies with "Error: stdin is not a terminal".
		forceBatchMode: true,
		agentSessionId: config.resumeSessionId,
	});

	// 3. Apply config overrides (custom model, custom args, custom env vars)
	const configResolution = applyAgentConfigOverrides(
		agentConfig,
		finalArgs,
		await withEffortSupport(
			toolType,
			{ command: customPath || agentDef.command, remote: !!sshRemoteConfig?.enabled },
			{
				agentConfigValues: (agentConfigValues ?? {}) as Record<string, any>,
				sessionCustomModel: customModel,
				sessionCustomEffort: customEffort,
				sessionCustomArgs: customArgs,
				sessionCustomEnvVars: customEnvVars,
				readOnlyMode: effectivePermissionMode === 'readonly',
				sessionCyberAccessProgram: cyberAccessProgram,
				inheritedEnv: inheritedSpawnEnv({ remote: !!sshRemoteConfig?.enabled }),
			}
		)
	);
	finalArgs = configResolution.args;

	// 3a. Deliver the Maestro system prompt the way `process:spawn` does: the
	// native flag (a temp file on Windows local) for agents that support it,
	// otherwise embedded into the prompt. Done before the launch plan, which takes
	// the prompt already final, so both the SSH stdin path and the local argv
	// carry it, and before the maestro-p rewrite, which forwards the flag to the
	// TUI. Only a run that continues after a refusal resumes a session, and that
	// session already holds an embedded prompt.
	const delivered = await applySystemPromptDelivery({
		args: finalArgs,
		prompt: substitutedPrompt,
		systemPrompt: config.appendSystemPrompt,
		supportsAppendSystemPrompt: !!agentConfig.capabilities?.supportsAppendSystemPrompt,
		isResume: !!config.resumeSessionId,
		// A remote launch runs from a script, so it never needs the temp file.
		isSshSession: !!sshRemoteConfig?.enabled && !!sshStore,
		sessionId: `cue-${config.runId}`,
		agentId: agentDef.id,
		logContext: '[CueSpawnBuilder]',
	});
	finalArgs = delivered.args;
	const promptToSend = delivered.prompt ?? substitutedPrompt;

	// Sanitize every user-set env layer BEFORE it reaches the spawn environment.
	// This drops blocklisted names (PATH, HOME, USER, SHELL, LD_PRELOAD,
	// DYLD_INSERT_LIBRARIES, NODE_OPTIONS) and any name that does not match the
	// POSIX identifier regex. Provider defaults are Maestro's own and pass as-is.
	const sanitizeLayer = (vars: Record<string, string> | undefined) =>
		vars === undefined ? undefined : sanitizeCustomEnvVars(vars, config.onLog).sanitized;

	// A Windows `.cmd` / `.bat` shim (claude.cmd, codex.cmd) only starts
	// through cmd.exe (cue-process-lifecycle applies the shell), and cmd.exe ends
	// a command at a line break, so its prompt goes over stdin for a provider
	// that reads it there, as the desktop and the CLI session turn send it.
	const cmdShellLaunch =
		isWindows() && windowsShellReason(customPath || agentDef.command).reason !== null;

	// 4. The launch plan decides where the run happens, what it execs, its
	// environment and how the prompt reaches it, as the `cue` surface: the
	// inherited environment, then the provider defaults, then the agent's own
	// vars. Explicit file delivery takes priority over legacy argv; otherwise the
	// prompt rides the command line (on stdin for a cmd.exe launch, above). An
	// SSH remote that cannot be resolved fails the run here: it never falls back
	// to running the agent on this machine.
	const fileTarget = agentDef.promptFile
		? resolveSshLaunchTarget(sshStore, sshRemoteConfig)
		: undefined;
	const sessionEnvVars = sanitizeLayer(customEnvVars);
	const agentEnvVars = sanitizeLayer(
		(agentConfigValues as Record<string, unknown> | undefined)?.customEnvVars as
			| Record<string, string>
			| undefined
	);

	// The agent's model source: its source looked up and asked whether it can
	// serve the model, before the plan. A Cue run is the agent working
	// unattended, so it runs where the agent's own turns run. One that cannot
	// fails the run by name; it never runs on the provider's model.
	const preparedRunOn = await prepareLaunchRunOn({
		toolType,
		target: runOn,
		userEnvVars: sessionEnvVars ?? agentEnvVars,
		sshRemoteConfig,
		sshStore,
	});
	if (preparedRunOn.kind === 'refused') {
		return { ok: false, message: preparedRunOn.message };
	}

	// A gateway that is the Maestro token proxy carries the agent's id in its
	// path for this launch, so the proxy applies the agent's mode and counts the
	// run under it. Any other gateway comes back unchanged.
	const launchGatewayUrl = await tokenProxyLaunchGatewayUrl(session.id, gatewayUrl);
	const planResult = buildAgentLaunchPlan({
		surface: 'cue',
		agent: { ...agentDef, capabilities: agentConfig.capabilities },
		command: customPath || agentDef.command,
		cmdShellLaunch,
		// With no selected path, keep the planner's remote binary-name fallback.
		remoteCommand: customPath,
		args: finalArgs,
		cwd: projectRoot,
		// Preserve grants for planner refusal when the provider has no native builder.
		additionalDirectories: session?.additionalDirectories,
		projectKnowledge: session?.projectKnowledge,
		prompt: promptToSend,
		...(agentDef.promptFile && fileTarget?.kind === 'remote'
			? {
					promptFileDestination: newRemotePromptFileDestination(
						fileTarget.remote.id,
						agentDef.promptFile.format
					),
				}
			: {}),
		agentCustomEnvVars: agentEnvVars,
		sessionCustomEnvVars: sessionEnvVars,
		// The agent's Local Models gateway. A gateway that cannot be used (a
		// loopback URL for an SSH remote) fails the run by name below. A model
		// source takes its place: the plan then skips it.
		gateway: { toolType, url: launchGatewayUrl },
		runOn: preparedRunOn.kind === 'ready' ? preparedRunOn.runOn : undefined,
		// A Cue run is a Cue run no matter what the agent's env overrides say.
		// Without this every downstream consumer of the spawned process (Claude
		// Code hooks, telemetry sidecars) sees a turn indistinguishable from one
		// the user typed, because Cue prompts ARE the user's words from cue.yaml.
		querySource: 'cue',
		isResuming: !!config.resumeSessionId,
		disableRefusalFallback: config.disableRefusalFallback,
		isServerMode: config.isServerMode,
		// The secrets this agent declared, into this run's environment only.
		requiredSecrets,
		sshRemoteConfig,
		sshStore,
	});
	if (!planResult.ok) {
		return { ok: false, message: planResult.error };
	}
	const plan = planResult.plan;
	if (plan.runOn) {
		logRunOnLaunch('[CueSpawnBuilder]', { sessionId: `cue-${config.runId}`, toolType }, plan.runOn);
	}
	// A gateway that is the Maestro token proxy must be up before the run is
	// sent to its port. One that cannot start fails the run by name.
	if (plan.gateway) {
		const proxy = await ensureTokenProxyForGateway(plan.gateway.url);
		if (!proxy.ok) return { ok: false, message: proxy.error };
	}
	const promptArtifact = plan.prompt.via === 'file' ? { ...plan.prompt.artifact } : undefined;
	// Names only: the run still starts, and the agent reports its own auth error.
	const undeliveredSecrets = describeUndeliveredSecrets(session?.name ?? toolType, plan.secrets);
	if (undeliveredSecrets) config.onLog('warn', `[CUE] ${undeliveredSecrets}`);

	let command = plan.command;
	let spawnArgs = plan.args;
	let spawnCwd = plan.cwd;
	// Strip inherited loader/hook env vars (LD_*, DYLD_*, BASH_ENV,
	// NODE_OPTIONS, ELECTRON_RUN_AS_NODE, etc.) while preserving PATH/HOME/COMSPEC
	// and before applyClaudeSpawnDecision stamps Maestro's own maestro-p env.
	let spawnEnv: Record<string, string> = sanitizeInheritedEnv(plan.env ?? process.env).sanitized;
	// Keep the user's own OpenCode deny rules in force (#2265): Maestro's blanket
	// auto-approve would otherwise override every deny in their opencode.json.
	// Local only: an SSH spawn's OpenCode reads the remote host's config.
	if (toolType === 'opencode' && plan.target.kind !== 'remote') {
		spawnEnv = await withOpenCodeUserDenyRules(spawnEnv, spawnCwd);
	}
	let sshStdinScript: string | undefined;
	let sshRemoteCommand: string | undefined;
	let stdinPrompt: string | undefined = plan.stdin;
	let sshRemoteUsed: SpawnSpec['sshRemoteUsed'];

	// 4b. Resolve the Claude token source (TUI / API / dynamic) the same way the
	// desktop `process:spawn` handler does, so a Cue run honors the triggering
	// agent's selection. SSH spawns resolve to `api` (the resolver short-circuits
	// on sshEnabled), because maestro-p needs the local TUI and SSH runs
	// `claude --print`. Over SSH, warm the remote maestro-p probe BEFORE resolving
	// so a headless Cue spawn falls a remote TUI selection back to API instead of
	// exiting 127 when maestro-p isn't installed on the remote (no UI/readiness
	// probe runs first).
	const remoteTarget =
		plan.target.kind === 'remote' ? structuredClone(plan.target.remote) : undefined;
	const remoteMaestroPAvailable = remoteTarget
		? await ensureRemoteMaestroPProbed(remoteTarget)
		: undefined;
	const tokenMode = runOnHarnessMode(
		runOn,
		getClaudeTokenMode(
			{
				enableMaestroP: config.enableMaestroP,
				maestroPMode: config.maestroPMode,
			},
			// Remote agents default to the TUI when the user hasn't chosen, unless the
			// remote has no maestro-p to run it (then API).
			{ sshEnabled: !!remoteTarget, sshMaestroPAvailable: remoteMaestroPAvailable }
		),
		'api'
	);
	const claudeSpawnDecision = resolveClaudeSpawnMode({
		agent: {
			id: agentDef.id,
			interactiveCommand: agentDef.interactiveCommand,
			interactiveModeArgs: agentDef.interactiveModeArgs,
			defaultEnvVars: agentDef.defaultEnvVars,
		},
		tokenMode,
		sshEnabled: !!remoteTarget,
		// Lets the resolver fall a remote TUI spawn back to API when the remote
		// has no maestro-p on its PATH (avoids exit 127).
		sshRemoteId: sshRemoteConfig?.remoteId ?? undefined,
		command: customPath || agentDef.command,
		sessionCustomPath: config.customPath,
		sessionCustomEnvVars: plan.envVars,
		maestroPPath: config.maestroPPath,
		now: new Date(),
	});

	if (remoteTarget && sshRemoteConfig && sshStore) {
		// 5. Remote: hand the plan to the SSH wrapper, which owns the ssh command
		// and places the prompt (inline or through its stdin script). Claude
		// interactive/dynamic over SSH runs maestro-p on the remote host (must be
		// on its PATH) to drive the remote TUI on the Max subscription, honoring
		// the Cue run's configured timeout as the idle budget. Null for the API
		// path, leaving the SSH config on the plain claude binary.
		const remoteInteractive = buildRemoteInteractiveSpawn({
			decision: claudeSpawnDecision,
			interactiveModeArgs: agentDef.interactiveModeArgs,
			remoteClaudeBin: claudeSpawnDecision.claudeRealBinPath,
			maxWaitSeconds: Math.ceil(config.timeoutMs / 1000),
			permissionMode: effectivePermissionMode,
		});
		const sshWrapConfig: SshSpawnWrapConfig = {
			command: plan.command,
			args: remoteInteractive ? [...remoteInteractive.prependArgs, ...plan.args] : plan.args,
			cwd: plan.cwd,
			prompt: promptArtifact ? undefined : promptToSend,
			...(promptArtifact ? { promptArtifact } : {}),
			customEnvVars: remoteInteractive
				? { ...(plan.envVars ?? {}), ...remoteInteractive.env }
				: plan.envVars,
			agentBinaryName: remoteInteractive ? remoteInteractive.command : plan.command,
			promptArgs: agentDef.promptArgs,
			noPromptSeparator: agentDef.noPromptSeparator,
			querySource: 'cue',
			projectKnowledge: plan.projectKnowledge,
			// Every Cue SSH run records its remote pid, so Stop, the timeout and
			// shutdown reach the agent on its host (cue-process-lifecycle.ts).
			launchViaStdinScript: true,
		};

		let sshResult;
		try {
			sshResult = await wrapSpawnWithSsh(
				sshWrapConfig,
				sshRemoteConfig,
				promptArtifact ? { getSshRemotes: () => [remoteTarget] } : sshStore
			);
		} catch (error) {
			if (promptArtifact) return { ok: false, message: 'Remote prompt preparation unavailable.' };
			throw error;
		}
		if (!sshResult.sshRemoteUsed) {
			// The plan resolved this remote a moment ago; losing it now is still a
			// failure, not a reason to run locally.
			return { ok: false, message: sshUnresolvedRemoteMessage(sshRemoteConfig) };
		}
		command = sshResult.command;
		spawnArgs = sshResult.args;
		spawnCwd = sshResult.cwd;
		// The local ssh client inherits this process's env (SSH_AUTH_SOCK and the
		// like) with loader/hook vars stripped; the agent's own vars travel inside
		// the ssh command or script.
		spawnEnv = {
			...sanitizeInheritedEnv(process.env).sanitized,
			PATH: buildSpawnPath(),
			...(sshResult.customEnvVars ?? {}),
			[QUERY_SOURCE_ENV_VAR]: 'cue',
		} as Record<string, string>;
		sshStdinScript = sshResult.sshStdinScript;
		sshRemoteCommand = sshResult.sshRemoteCommand;
		stdinPrompt = sshResult.prompt;
		sshRemoteUsed = sshResult.sshRemoteUsed;
	} else if (claudeSpawnDecision.mode === 'interactive' && claudeSpawnDecision.maestroPBinPath) {
		// 6. Realize an interactive (maestro-p) decision for a local run. Applied
		// to the planned args, which already end with the prompt, so the maestro-p
		// script + interactive flags come FIRST and the prompt stays LAST
		// (maestro-p strips the headless-only flags, forwards the rest to the
		// claude TUI, and reads the trailing positional as the prompt). The vars
		// it adds (MAESTRO_CLAUDE_BIN and its Node settings) are merged over the
		// planned env, which already holds the agent's own.
		// A prompt the plan sent to stdin (a cmd.exe launch, or one too long for
		// the command line) stays there: with no trailing positional, maestro-p
		// reads it from its non-TTY stdin, as in run-agent-turn.
		const applied = applyClaudeSpawnDecision({
			decision: claudeSpawnDecision,
			interactiveModeArgs: agentDef.interactiveModeArgs,
			command,
			args: spawnArgs,
			customEnvVars: {},
			// Honor the Cue run's configured timeout as maestro-p's idle budget
			// (`--max-wait`) instead of its 300s default. Without this a Cue
			// prompt dispatch through maestro-p was capped at 300s regardless of
			// `timeout_minutes`, killing every long-running background turn.
			maxWaitSeconds: Math.ceil(config.timeoutMs / 1000),
			permissionMode: effectivePermissionMode,
		});
		command = applied.command;
		spawnArgs = applied.args;
		spawnEnv = { ...spawnEnv, ...(applied.customEnvVars ?? {}) };
	}

	let pluginRunToken: string | undefined;
	let pluginRunProofFile: string | undefined;
	const mcpCap = MCP_CONFIG_BY_AGENT[toolType];
	if (
		!sshRemoteUsed &&
		mcpCap?.verified &&
		!(toolType === 'claude-code' && claudeSpawnDecision.mode === 'interactive') &&
		isPluginsFeatureEnabled() &&
		(getActivePluginManager()?.getContributions().tools.length ?? 0) > 0
	) {
		// Retain ownership until all injection preparation succeeds. Failed or
		// unused injections must release both the identity and its private file.
		let pluginProofReady = false;
		try {
			pluginRunToken = pluginToolRunIdentity.issue(session.id, config.timeoutMs + 60_000);
			pluginRunProofFile = createPluginRunProofFile(pluginRunToken, config.timeoutMs + 60_000);
			const injection = buildMcpInjection(
				mcpCap,
				{
					command: process.execPath,
					args: [resolveMaestroCliScriptPath(), 'mcp', 'serve'],
					env: {
						ELECTRON_RUN_AS_NODE: '1',
						MAESTRO_PLUGIN_RUN_TOKEN_FILE: pluginRunProofFile,
						...(process.env.MAESTRO_USER_DATA
							? { MAESTRO_USER_DATA: process.env.MAESTRO_USER_DATA }
							: {}),
						...(process.env.XDG_CONFIG_HOME
							? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
							: {}),
					},
				},
				{ tmpDir: os.tmpdir(), join: path.join }
			);
			if (injection.files.length === 0) {
				spawnArgs = mergeMcpInjectionArgs(mcpCap, spawnArgs, injection.globalArgs);
				spawnEnv = {
					...spawnEnv,
					...injection.env,
				};
				pluginProofReady = true;
			}
		} catch (error) {
			// Injection errors can contain prompt-bearing argv or private paths, so
			// only the error's class and code leave this process, never its message.
			const { errorName, errorCode } = redactedErrorFields(error);
			logger.warn(
				`Plugin tool preparation failed (${errorName}${errorCode ? ` ${errorCode}` : ''})`,
				'[PluginRunIdentity]'
			);
			void captureException(new Error(`Cue plugin tool preparation failed: ${errorName}`), {
				operation: 'cue:pluginToolPreparation',
				errorName,
				errorCode,
			});
			return { ok: false, message: 'Plugin tool preparation unavailable.' };
		} finally {
			if (!pluginProofReady) {
				if (pluginRunToken) pluginToolRunIdentity.revoke(pluginRunToken);
				if (pluginRunProofFile) {
					try {
						removePluginRunProofFile(pluginRunProofFile);
					} catch {
						logger.warn('Could not remove plugin run proof file', '[PluginRunIdentity]');
					}
				}
				pluginRunToken = undefined;
				pluginRunProofFile = undefined;
			}
		}
	}

	// 7. A local run whose command only starts through cmd.exe gets the shell in
	// cue-process-lifecycle (applyWindowsShellRules, same condition), and every
	// argument then rides the cmd.exe command line: the agent's own flags, the
	// model, custom args, the MCP injection, and the prompt when the provider
	// cannot read it from stdin (omp). One that cmd.exe would cut off or
	// rewrite fails the run here rather than handing the agent different
	// instructions, as planSessionTurn does.
	if (!sshRemoteUsed && isWindows() && windowsShellReason(command).reason !== null) {
		const promptArgs = plan.prompt.via === 'argv' ? new Set(plan.prompt.args) : new Set<string>();
		const refusal = cmdShellArgsRefusal(spawnArgs, promptArgs);
		if (refusal) {
			// The run never starts, so nothing else would release its MCP identity.
			if (pluginRunToken) pluginToolRunIdentity.revoke(pluginRunToken);
			if (pluginRunProofFile) {
				try {
					removePluginRunProofFile(pluginRunProofFile);
				} catch (error) {
					logger.warn('Could not remove plugin run proof file', '[PluginRunIdentity]', {
						error: String(error),
					});
				}
			}
			return {
				ok: false,
				message: `${agentDef.name} at ${command} only starts through cmd.exe, which ${refusal}`,
			};
		}
	}

	return {
		ok: true,
		spec: {
			command,
			args: spawnArgs,
			cwd: spawnCwd,
			env: spawnEnv,
			sshStdinScript,
			sshRemoteCommand,
			stdinPrompt,
			...(promptArtifact ? { promptArtifact } : {}),
			sshRemoteUsed,
			pluginRunToken,
			pluginRunProofFile,
			permissionMode: effectivePermissionMode,
			...(permissionResolution.policyReceiptId
				? { policyReceiptId: permissionResolution.policyReceiptId }
				: {}),
		},
	};
}
