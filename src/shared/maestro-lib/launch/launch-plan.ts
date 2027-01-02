import { resolveAntigravityModelEffortArgs } from '../../antigravityModels';
import { bindProjectKnowledge, projectKnowledgePrompt } from '../translation/knowledge-binding';
import type { ProjectKnowledge } from '../translation/types';
/**
 * The launch plan: one answer to "what exactly do we start for this agent?",
 * shared by desktop chat, Cue and the CLI.
 *
 * Each surface still builds its own argument list (desktop's interactive
 * Claude modes, Cue's forced batch mode and the CLI's per-provider shapes are
 * genuinely different), but everything AFTER the arguments is decided here,
 * once: where the process runs, which command it execs, what environment it
 * gets, and how the prompt reaches it.
 *
 * One place does not mean one behavior. Desktop, the CLI and Cue layer an
 * agent's environment differently and deliver its prompt differently, and have
 * since before this module existed. The plan reproduces each surface as it was
 * (`surface`); it does not make them agree. The one thing it does change is an
 * SSH remote that cannot be resolved: that fails on every surface, where
 * desktop and Cue used to run the agent LOCALLY against the remote's path.
 *
 * An agent's Local Models gateway is applied here too, the same way on every
 * surface: its base-URL variable is set unless the agent's own vars already
 * set it, and a gateway that cannot work (a loopback URL for an SSH remote, a
 * provider with no base-URL variable) fails the launch by name rather than
 * sending the turn to another endpoint.
 *
 * So is an agent's model source (`resolveRunOnLaunch`): the variables and root
 * arguments that point the harness at the source, and the model, which takes
 * the place of the agent's own in its model flag. A target that cannot run
 * fails the launch by name; it never runs the turn on the provider's model. A
 * model source takes the gateway's place: the gateway routes to the provider's
 * cloud, which is not where the turn is going, so the plan skips it and says so
 * (`runOn.skippedGatewayUrl`).
 *
 * No spawning. Reads include process env, local translated knowledge and,
 * for CLI/Cue agents declaring `requiredSecrets`, secret files. An SSH plan
 * validates the knowledge host binding without reading remote files; the SSH
 * wrapper reads the remote index before building the invocation.
 */

import { isWindows } from '../../platformDetection';
import {
	dirsWithAnyAccess,
	dirsWithWriteAccess,
	normalizeAdditionalDirectories,
} from '../../additionalDirectories';
import {
	gatedDefaultEnvVars,
	GrokModelEffortError,
	inheritedSpawnEnv,
	resolveGrokModelEffortArgs,
	type GrokEffortMenu,
} from './agent-args';
import type { QuerySource } from '../../querySource';
import type { AdditionalDirectory, AgentSshRemoteConfig, SshRemoteConfig } from '../../types';
import { resolveAgentGateway, type AgentGatewayRefusalCode } from '../../local-models/gateway';
import {
	resolveRunOnLaunch,
	type ResolvedRunOn,
	type RunOnLaunchResolution,
	type RunOnRefusalCode,
} from '../../local-models/run-on';
import { withoutProviderFallback } from '../../refusalSideStep';
import { placeSubcommandArgs, replaceModelArg } from './agent-args';
import {
	describeSecretProblem,
	resolveSecrets,
	type SecretLookupOptions,
	type SecretProblem,
	type SecretSource,
} from '../../serverSecrets';
import {
	buildAgentEnvironment,
	resolveAgentEnvVars,
	type AgentEnvSurface,
	type LaunchPermissionMode,
} from './env';
import {
	resolvePromptDelivery,
	selectPromptFileDestination,
	type PromptDelivery,
	type PromptDeliveryAgent,
	type PromptFileDestination,
	encodeStdinPrompt,
} from './prompt-delivery';
import type { AcpPromptBlock, EmbeddedImageSupport } from './image-refs';
import {
	resolveSshLaunchTarget,
	type SshLaunchTarget,
	type SshRemoteSettingsStore,
} from './ssh-remote-resolver';

/** The parts of a provider definition a launch plan reads. */
export interface LaunchPlanAgent extends PromptDeliveryAgent {
	id?: string;
	/** Bare binary name, run on an SSH remote where local paths mean nothing. */
	binaryName?: string;
	defaultEnvVars?: Record<string, string>;
	envGatedArgs?: { envVar: string; args: string[] };
	batchModeEnvVars?: Record<string, string>;
	readOnlyEnvOverrides?: Record<string, string>;
	/** The provider's model flag, which a model source's model goes through. */
	modelArgs?: (modelId: string) => string[];
	/** The provider's batch subcommand, which a model source's own arguments follow. */
	batchModePrefix?: string[];
}

/** What an agent's model source did to a launch. */
export interface LaunchPlanRunOn {
	/** The model the harness was told to use, in place of the agent's own. */
	model: string;
	/** The context size the harness was told it has. */
	contextTokens: number;
	/** The root arguments that point the harness at the source (Codex). */
	args: string[];
	/** The arguments added after the provider's batch subcommand (OpenCode). */
	subcommandArgs: string[];
	/**
	 * The NAMES of the variables set for it, a variable it added to
	 * (`envVarMerges`) included. Never the values: one is a key.
	 */
	envVarNames: string[];
	/** Recipe variables the agent sets itself, which were left alone. */
	userOverrides: string[];
	/** The provider's own key variables, set blank so they do not reach the source. */
	clearedEnvVars: string[];
	/** The agent's stored gateway, which this launch did not go through. */
	skippedGatewayUrl?: string;
}

/**
 * Turn a resolved model source into what a launch carries: its arguments, and
 * the record of what was done. The arguments get the target's root arguments in
 * front, where a CLI reads a global option, its subcommand arguments after the
 * provider's batch subcommand (`placeSubcommandArgs`), and its model in the
 * provider's own flag in place of the agent's (`replaceModelArg`). Shared by
 * the plan and by the spawns that build none (`applyAgentRunOnToSpawn`), so
 * both refuse the same way.
 */
export function applyRunOnToLaunch(input: {
	agent: Pick<LaunchPlanAgent, 'modelArgs' | 'batchModePrefix'> | null | undefined;
	toolType: string;
	args: readonly string[];
	runOn: Extract<RunOnLaunchResolution, { kind: 'inject' }>;
	/** The agent's stored gateway, which a model source takes the place of. */
	gatewayUrl?: string | null;
}):
	| { ok: true; args: string[]; runOn: LaunchPlanRunOn }
	| { ok: false; reason: RunOnRefusalCode; error: string } {
	const { runOn } = input;
	const withModel = replaceModelArg(input.agent, input.args, runOn.harnessModel);
	if (!withModel) {
		// A recipe with no model flag to carry its model: the harness would ask
		// the source for whatever model the agent names on its own.
		return {
			ok: false,
			reason: 'run-on-unsupported-provider',
			error: `This agent is set to run on ${runOn.model}, but Maestro has no model flag for "${input.toolType}" to name it with. Set the model source to Provider to run the agent.`,
		};
	}
	const skippedGatewayUrl = input.gatewayUrl?.trim();
	return {
		ok: true,
		args: [...runOn.args, ...placeSubcommandArgs(input.agent, withModel, runOn.subcommandArgs)],
		runOn: {
			model: runOn.model,
			contextTokens: runOn.contextTokens,
			args: runOn.args,
			subcommandArgs: runOn.subcommandArgs,
			envVarNames: [...Object.keys(runOn.envVars), ...Object.keys(runOn.envVarMerges)],
			userOverrides: runOn.userOverrides,
			clearedEnvVars: runOn.clearedEnvVars,
			...(skippedGatewayUrl ? { skippedGatewayUrl } : {}),
		},
	};
}

export interface AgentLaunchInput {
	/**
	 * Who is launching. Decides the environment order (see `AgentEnvSurface`)
	 * and whether a Windows host moves the prompt to stdin: desktop does, for an
	 * agent that reads it there; the CLI and Cue keep it on the command line.
	 */
	surface: AgentEnvSurface;
	agent: LaunchPlanAgent | null | undefined;
	/** The command to exec locally (a resolved path, ideally). */
	command: string;
	/**
	 * The command to run on an SSH remote. Defaults to the agent's `binaryName`,
	 * then `command`; a path resolved on THIS machine names nothing over there.
	 */
	remoteCommand?: string;
	/** Every argument except the prompt. */
	args: string[];
	/** Host-scoped native wire menu; picker options are not validation evidence. */
	grokEffortMenu?: GrokEffortMenu;
	cwd: string;
	/**
	 * Explicit grants on the selected host, separate from cwd and prompt paths.
	 * Other providers retain their existing argument builders. Grok refuses active
	 * grants until a native mechanism is qualified; never expand remote roots here.
	 */
	additionalDirectories?: AdditionalDirectory[];
	/** The agent record's `projectKnowledge`. */
	projectKnowledge?: ProjectKnowledge;
	/** The user prompt, already final (system prompt embedded if that applies). */
	prompt?: string;
	hasImages?: boolean;
	/** Ordered, resolved content, including composed instructions, instead of prompt text. */
	promptBlocks?: readonly AcpPromptBlock[];
	/** Executing host's admission for embedded images on this route/model/turn. */
	embeddedImageSupport?: EmbeddedImageSupport;
	/** Fresh executing-host path; the launch owner materializes and cleans the planned artifact. */
	promptFileDestination?: PromptFileDestination;

	/** Settings -> Environment. Applied on desktop only. */
	globalShellEnvVars?: Record<string, string>;
	/** Settings -> Agents, per provider. */
	agentCustomEnvVars?: Record<string, string>;
	/** The agent's own vars; replaces `agentCustomEnvVars` when present. */
	sessionCustomEnvVars?: Record<string, string>;
	/** Applies the provider's `readOnlyEnvOverrides` on top of every user layer. */
	readOnlyMode?: boolean;
	/**
	 * The permission mode this launch asks for, by the surface's own rule: the
	 * CLI's unattended default is `full`, the desktop's is what the request
	 * named. Absent derives `readonly` from `readOnlyMode` and `standard`
	 * otherwise, so a surface whose default is full access must say so.
	 * Reported back as `plan.permission`.
	 */
	permissionMode?: LaunchPermissionMode;
	/**
	 * Keep the provider from answering a refusal on a model of its own choice, because
	 * Maestro will ask again (`refusal/unattended.ts`). The user's own value wins.
	 */
	disableRefusalFallback?: boolean;
	/** Adds the provider's `batchModeEnvVars` (CLI batch spawns only). */
	batchMode?: boolean;
	/** Vars Maestro states about this spawn (caller identity and the like). */
	maestroEnvVars?: Record<string, string>;
	isResuming?: boolean;
	querySource?: QuerySource;
	/** Local only: directories to put in front of PATH. */
	extraPathDirs?: string[];
	/**
	 * The agent's Local Models gateway: its provider and its stored URL. Omit
	 * (or leave the URL blank) for an agent with none.
	 */
	gateway?: { toolType: string; url?: string | null };
	/**
	 * The agent's model source with its source looked up (`prepareAgentRunOn`).
	 * Omit for an agent that runs on its provider's model.
	 */
	runOn?: ResolvedRunOn;
	/** Cue only: inherit just the server-mode allowlist (see `filterServerProcessEnv`). */
	isServerMode?: boolean;
	/**
	 * Secret names this agent needs (the agent record's `requiredSecrets`,
	 * written by bundle import). CLI and Cue resolve them from systemd
	 * credentials, `/run/secrets` or the environment and put the values in this
	 * launch's environment only; desktop never reads them. Local launches only:
	 * a value is never sent to an SSH remote.
	 */
	requiredSecrets?: readonly string[];
	/** Where secrets are looked up. Defaults to the real paths and `process.env`; tests inject. */
	secretLookup?: SecretLookupOptions;

	/** The agent's SSH setting, and where to look its remote up. */
	sshRemoteConfig?: AgentSshRemoteConfig | null;
	sshStore?: SshRemoteSettingsStore;

	/** Defaults to the real host. Injected by tests. */
	isWindowsHost?: boolean;
	/**
	 * The command will run through cmd.exe (a Windows `.cmd` shim, see
	 * `windowsShellReason`), which cannot carry a multi-line prompt. The prompt
	 * then goes over stdin on every surface, for a provider that reads it there.
	 */
	cmdShellLaunch?: boolean;
}

/** The permission mode a planned launch runs with, as the launch asked for it. */
export interface LaunchPermissionDecision {
	requested: LaunchPermissionMode;
}

/**
 * The mode a launch asks for when its surface names none: `readonly` when the
 * read-only layer is on, `standard` (the provider's own prompting) otherwise.
 * Never `full`: a surface whose default bypasses approvals names it.
 */
export function defaultLaunchPermissionMode(input: {
	permissionMode?: LaunchPermissionMode;
	readOnlyMode?: boolean;
}): LaunchPermissionMode {
	if (input.permissionMode) return input.permissionMode;
	return input.readOnlyMode ? 'readonly' : 'standard';
}

interface LaunchPlanCommon {
	/** Command and args to hand the process launcher (or the SSH wrapper, for a remote). */
	command: string;
	args: string[];
	/**
	 * `args` without the prompt: the caller's arguments with the gateway's root
	 * arguments, or the model source's root arguments and model, applied. For a
	 * caller that places the prompt itself (desktop), which must spawn from this
	 * list and not from the one it passed in.
	 */
	launchArgs: string[];
	cwd: string;
	prompt: Exclude<PromptDelivery, { via: 'refused' }>;
	/**
	 * Text to write to the child's stdin and then close it, for a stdin
	 * delivery. Undefined when the prompt travels any other way.
	 */
	stdin: string | undefined;
	/**
	 * The user prompt as this machine delivers it (project knowledge bound), on a local plan.
	 * What a caller that adds its own stdin message (images as stream-json) sends.
	 */
	deliveredPrompt?: string;
	/** On a remote plan: for `wrapSpawnWithSsh`, which checks the files on the host and names them. */
	projectKnowledge?: ProjectKnowledge;
	/**
	 * The vars Maestro sets on top of the inherited environment, merged in tier
	 * order (see `resolveAgentEnvVars`). What crosses to an SSH remote, and what
	 * Process Details shows as "set by Maestro".
	 */
	envVars: Record<string, string> | undefined;
	/**
	 * The gateway this launch goes through, when `envVars` carries its base-URL
	 * variable (or the config document it was added to, OpenCode). Undefined
	 * when the agent has none or sets the variable itself. `gateway.args` are
	 * the provider's config arguments for it (Codex), already placed at the
	 * FRONT of `args` and `launchArgs`; `gateway.subcommandArgs` were placed
	 * right after the batch subcommand (OpenCode's `--standalone`).
	 */
	gateway: { envVar: string; url: string; args: string[]; subcommandArgs: string[] } | undefined;
	/**
	 * The model source this launch uses, when it has one: `envVars` carries its
	 * variables, and `args` and `launchArgs` already carry its root arguments
	 * and its model.
	 */
	runOn: LaunchPlanRunOn | undefined;
	/**
	 * What happened to `requiredSecrets`, by NAME only (safe to log). Absent
	 * when the agent declares none or the surface does not deliver them.
	 */
	secrets?: LaunchSecretsReport;
	/** The mode this launch runs with. */
	permission: LaunchPermissionDecision;
}

export interface LaunchSecretsReport {
	/** Names placed in the environment, with where each value came from. */
	injected: { name: string; source: SecretSource }[];
	/** Names set nowhere. */
	missing: string[];
	/** Names whose file exists but cannot be used. */
	unusable: { name: string; problem: SecretProblem; path?: string }[];
	/** Names not delivered because the agent runs on an SSH remote. */
	notDeliveredToRemote: string[];
}

export type AgentLaunchPlan =
	| (LaunchPlanCommon & {
			target: { kind: 'local' };
			/** The complete local process environment. */
			env: NodeJS.ProcessEnv;
	  })
	| (LaunchPlanCommon & {
			target: { kind: 'remote'; remote: SshRemoteConfig };
			/** No local environment: the remote host has its own, plus `envVars`. */
			env: undefined;
	  });

export type AgentLaunchPlanResult =
	| { ok: true; plan: AgentLaunchPlan }
	| {
			ok: false;
			reason:
				| Extract<SshLaunchTarget, { kind: 'unresolved' }>['reason']
				| AgentGatewayRefusalCode
				| RunOnRefusalCode
				| 'grok-model-effort-refused'
				| 'grok-directory-grants-refused'
				| 'prompt-delivery-refused';
			error: string;
	  };

/**
 * Plan an agent launch. Fails, before anything is spawned, when SSH is on and
 * no usable remote is configured (it never falls back to running locally),
 * when the agent's gateway cannot be used (it never falls back to running
 * without it), and when its model source cannot run (it never falls back to
 * the provider's model).
 */
export function buildAgentLaunchPlan(input: AgentLaunchInput): AgentLaunchPlanResult {
	const target = resolveSshLaunchTarget(input.sshStore, input.sshRemoteConfig);
	if (target.kind === 'unresolved') {
		return { ok: false, reason: target.reason, error: target.message };
	}

	const agent = input.agent;
	const requestedMode = defaultLaunchPermissionMode(input);
	let selectionArgs = [...input.args];
	if (agent?.id === 'antigravity') {
		// Same resolution applyAgentConfigOverrides makes, for direct callers.
		selectionArgs = resolveAntigravityModelEffortArgs(selectionArgs);
	}
	if (agent?.id === 'grok') {
		// --add-dir belongs to other providers. Refuse both spellings even when
		// no typed grant was supplied, rather than forward a fabricated Grok flag.
		if (input.args.some((arg) => arg === '--add-dir' || arg.startsWith('--add-dir='))) {
			return {
				ok: false,
				reason: 'grok-directory-grants-refused',
				error: 'Grok CLI has no qualified --add-dir argument for additional-directory grants.',
			};
		}
		// Reuse saved-row semantics (blank/inert rows, last duplicate wins).
		// No local home, filesystem lookup or cwd substitution: these roots belong
		// to the selected host, including on a resumed turn.
		const grants = dirsWithAnyAccess(normalizeAdditionalDirectories(input.additionalDirectories));
		if (grants.length > 0) {
			const readOnly = input.readOnlyMode || requestedMode === 'readonly';
			if (readOnly && dirsWithWriteAccess(grants).length > 0) {
				return {
					ok: false,
					reason: 'grok-directory-grants-refused',
					error: "Grok CLI writable directory grants exceed this launch's read-only mode.",
				};
			}
			// Read grants are not writable roots. Neither has qualified native
			// support, so refusing the request is the only safe intersection today.
			// Plan mode, approval rules and paths in a prompt are not root grants.
			return {
				ok: false,
				reason: 'grok-directory-grants-refused',
				error:
					'Grok CLI additional-directory read and write grants have no qualified native mechanism. Remove the grants to run with the selected working directory.',
			};
		}
		try {
			// Validate before prompts or secret reads. Direct launch-plan callers
			// receive the same guard as config builders.
			selectionArgs = resolveGrokModelEffortArgs(selectionArgs, input.grokEffortMenu);
		} catch (error) {
			if (!(error instanceof GrokModelEffortError)) throw error;
			return { ok: false, reason: 'grok-model-effort-refused', error: error.message };
		}
	}

	// The same "own vars replace the provider-level set" rule the layers use.
	const userEnvVars = input.sessionCustomEnvVars ?? input.agentCustomEnvVars;
	const remote = target.kind === 'remote' ? { name: target.remote.name } : null;

	const runOn = resolveRunOnLaunch({
		...input.runOn,
		toolType: input.runOn?.toolType ?? '',
		userEnvVars,
		remote,
	});
	if (runOn.kind === 'refused') {
		return { ok: false, reason: runOn.code, error: runOn.message };
	}

	// A model source takes the gateway's place, so the gateway is not resolved
	// at all: one that could not be used must not refuse a launch that was never
	// going through it.
	const gateway =
		runOn.kind === 'inject'
			? ({ kind: 'none' } as const)
			: resolveAgentGateway({
					toolType: input.gateway?.toolType ?? '',
					gatewayUrl: input.gateway?.url,
					userEnvVars,
					remote,
				});
	if (gateway.kind === 'refused') {
		return { ok: false, reason: gateway.code, error: gateway.message };
	}
	const planGateway =
		gateway.kind === 'inject'
			? {
					envVar: gateway.envVar,
					url: gateway.url,
					args: gateway.args,
					subcommandArgs: gateway.subcommandArgs,
				}
			: undefined;

	let launchArgs = selectionArgs;
	let planRunOn: LaunchPlanRunOn | undefined;
	if (runOn.kind === 'inject') {
		const applied = applyRunOnToLaunch({
			agent,
			toolType: input.runOn?.toolType ?? '',
			args: selectionArgs,
			runOn,
			gatewayUrl: input.gateway?.url,
		});
		if (!applied.ok) return applied;
		launchArgs = applied.args;
		planRunOn = applied.runOn;
	} else if (planGateway) {
		// A global option: ahead of the agent's own arguments, subcommand
		// included. A subcommand option: right after the subcommand.
		launchArgs = [
			...planGateway.args,
			...placeSubcommandArgs(agent, selectionArgs, planGateway.subcommandArgs),
		];
	}
	const agentDefaultEnvVars = gatedDefaultEnvVars(
		agent,
		inheritedSpawnEnv({
			remote: target.kind === 'remote',
			globalShellEnvVars: input.globalShellEnvVars,
		})
	);
	const layers = {
		defaultEnvVars: input.disableRefusalFallback
			? withoutProviderFallback(agentDefaultEnvVars)
			: agentDefaultEnvVars,
		batchModeEnvVars: input.batchMode ? agent?.batchModeEnvVars : undefined,
		globalShellEnvVars: input.globalShellEnvVars,
		agentCustomEnvVars: input.agentCustomEnvVars,
		sessionCustomEnvVars: input.sessionCustomEnvVars,
		gatewayEnvVars: gateway.kind === 'inject' ? gateway.envVars : undefined,
		runOnEnvVars: runOn.kind === 'inject' ? runOn.envVars : undefined,
		runOnEnvVarMerges: runOn.kind === 'inject' ? runOn.envVarMerges : undefined,
		gatewayEnvVarMerges: gateway.kind === 'inject' ? gateway.envVarMerges : undefined,
		readOnlyEnvOverrides: input.readOnlyMode ? agent?.readOnlyEnvOverrides : undefined,
	};
	const layered = resolveAgentEnvVars(layers);
	const envVars =
		layered || input.maestroEnvVars
			? { ...(layered ?? {}), ...(input.maestroEnvVars ?? {}) }
			: undefined;

	// Declared secrets: CLI and Cue only, so the desktop never reads a secret
	// file, and never into `envVars`, which crosses to an SSH remote and is
	// shown in Process Details.
	const declaredSecrets =
		input.surface !== 'desktop' && input.requiredSecrets && input.requiredSecrets.length > 0
			? [...new Set(input.requiredSecrets)].sort()
			: undefined;

	// The files are on the machine the agent runs on. A local plan names them here; a
	// remote one hands them to the SSH wrapper, which can check them on the host.
	const knowledge =
		target.kind === 'local' && projectKnowledgePrompt(input.projectKnowledge)
			? input.projectKnowledge
			: undefined;
	const effectivePrompt = bindProjectKnowledge(input.prompt, knowledge);
	let promptBlocks = input.promptBlocks;
	if (knowledge && Array.isArray(promptBlocks)) {
		// Keep ordered content intact, binding the knowledge index once to the
		// first nonempty text block just as the text-only path does. Empty text
		// retains the canonical binder's no-op behavior; never flatten images.
		const textIndex = promptBlocks.findIndex(
			(block) => block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0
		);
		if (textIndex < 0 && promptBlocks.some((block) => block?.type === 'image')) {
			return {
				ok: false,
				reason: 'prompt-delivery-refused',
				error:
					'Image-only content requires a composed text block for the shared project knowledge.',
			};
		}
		promptBlocks = promptBlocks.map((block, index) =>
			index === textIndex && block.type === 'text'
				? { ...block, text: bindProjectKnowledge(block.text, knowledge)! }
				: block
		);
	}
	const sshRemoteId = target.kind === 'remote' ? target.remote.id : undefined;
	const prompt = resolvePromptDelivery({
		agent,
		prompt: effectivePrompt,
		// Only desktop moves a Windows prompt to stdin. The CLI and Cue have
		// always put it on the command line, on every host, unless the caller
		// says the launch goes through cmd.exe.
		isWindowsHost:
			(input.surface === 'desktop' && (input.isWindowsHost ?? isWindows())) ||
			input.cmdShellLaunch === true,
		// A prompt too long for this machine's command line still moves to
		// stdin on every surface: in argv the spawn could only fail.
		hostIsWindows: input.isWindowsHost ?? isWindows(),
		sshRemote: target.kind === 'remote',
		sshRemoteId,
		hasImages: input.hasImages,
		promptBlocks,
		embeddedImageSupport: input.embeddedImageSupport,
		args: launchArgs,
		promptFileDestination:
			input.prompt !== undefined || promptBlocks !== undefined || input.hasImages
				? selectPromptFileDestination(agent, sshRemoteId, input.promptFileDestination)
				: input.promptFileDestination,
	});
	if (prompt.via === 'refused') {
		return { ok: false, reason: 'prompt-delivery-refused', error: prompt.error };
	}

	if (target.kind === 'remote') {
		return {
			ok: true,
			plan: {
				target,
				command: input.remoteCommand || agent?.binaryName || input.command,
				// A file source is final: the SSH wrapper must not append the prompt
				// again. Other deliveries retain the wrapper's script placement.
				args: prompt.via === 'file' ? [...launchArgs, ...prompt.args] : launchArgs,
				launchArgs,
				cwd: input.cwd,
				prompt,
				...(input.projectKnowledge && { projectKnowledge: input.projectKnowledge }),
				stdin: undefined,
				envVars,
				gateway: planGateway,
				runOn: planRunOn,
				...(declaredSecrets
					? {
							secrets: {
								injected: [],
								missing: [],
								unusable: [],
								notDeliveredToRemote: declaredSecrets,
							},
						}
					: {}),
				permission: { requested: requestedMode },
				env: undefined,
			},
		};
	}

	const resolved = declaredSecrets
		? resolveSecrets(declaredSecrets, input.secretLookup)
		: undefined;

	const args =
		prompt.via === 'argv' || prompt.via === 'stdin' || prompt.via === 'file'
			? [...launchArgs, ...prompt.args]
			: [...launchArgs];
	return {
		ok: true,
		plan: {
			target,
			command: input.command,
			args,
			launchArgs,
			cwd: input.cwd,
			prompt,
			stdin:
				prompt.via === 'stdin' && prompt.format === 'raw' && effectivePrompt !== undefined
					? encodeStdinPrompt(agent, effectivePrompt)
					: undefined,
			...(effectivePrompt !== undefined ? { deliveredPrompt: effectivePrompt } : {}),
			envVars,
			gateway: planGateway,
			runOn: planRunOn,
			...(resolved
				? {
						secrets: {
							injected: resolved.found,
							missing: resolved.missing,
							unusable: resolved.unusable,
							notDeliveredToRemote: [],
						},
					}
				: {}),
			permission: { requested: requestedMode },
			env: buildAgentEnvironment({
				...layers,
				secretEnvVars: resolved?.values,
				surface: input.surface,
				maestroEnvVars: input.maestroEnvVars,
				isResuming: input.isResuming,
				querySource: input.querySource,
				extraPathDirs: input.extraPathDirs,
				isServerMode: input.isServerMode,
			}),
		},
	};
}

/**
 * One warning line for the secrets an agent declared but did not get, or
 * `undefined` when every one was delivered. Names, sources and paths only:
 * never a value, so it is safe in any log.
 */
export function describeUndeliveredSecrets(
	agentName: string,
	report: LaunchSecretsReport | undefined
): string | undefined {
	if (!report) return undefined;
	const parts: string[] = [];
	if (report.missing.length > 0) {
		parts.push(
			`not set: ${report.missing.join(', ')} (looked in $CREDENTIALS_DIRECTORY, /run/secrets and the environment)`
		);
	}
	if (report.unusable.length > 0) {
		parts.push(`unusable: ${report.unusable.map(describeSecretProblem).join('; ')}`);
	}
	if (report.notDeliveredToRemote.length > 0) {
		parts.push(
			`not sent to the SSH remote: ${report.notDeliveredToRemote.join(', ')} (set them on the remote host)`
		);
	}
	if (parts.length === 0) return undefined;
	return `Agent "${agentName}" requires secrets it did not receive - ${parts.join('; ')}`;
}
