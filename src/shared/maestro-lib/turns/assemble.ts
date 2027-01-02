/**
 * `assembleTurn`: the final prompt and launch request for one message to one tab.
 *
 * A desktop chat turn is shaped by about thirty inputs spread over three processes (the
 * renderer builds the user prompt and the system prompt, the main process builds the
 * arguments and the environment, the process manager places the prompt). This is the same
 * assembly as one pure function, so a turn started from the TUI is the same agent as one
 * started from the desktop: same system prompt text, same arguments, same environment.
 * `Plans/maestro-tui-prompt-assembly.md` maps every input and records the decisions
 * (PA1 to PA17) this follows.
 *
 * Pure: no I/O, no clock beyond `context.now`, no `process.env`. Everything that has to be
 * read (prompts, settings, git branch, binary) is gathered by `loadTurnContext`; everything
 * with a side effect (the Windows temp file, SSH wrapping, process start) belongs to
 * `runAgentTurn`.
 */

import * as path from 'path';
import { buildCallerIdentityEnv } from '../../agentDelegation';
import { buildConsultChainEnv, type ConsultChain } from '../../consultBudget';
import { hostedTurnEnv } from '../agents/lift-pointer';
import { resolveTabPermissionMode } from '../../agentMetadata';
import { prependNewSessionMessageOnFirstTurn } from '../../newSessionMessage';
import { buildSideQuestionPrompt, sideQuestionForkRefusal } from '../../sideQuestion';
import { substituteTemplateVariables } from '../../templateVariables';
import type { OpenCodeEffortSupport } from '../../opencodeModelVariant';
import type { AdditionalDirectory, AgentSshRemoteConfig } from '../../types';
import { filterYoloArgs, getContextWindowValue, inheritedSpawnEnv } from '../launch/agent-args';
import type { AgentLaunchInput } from '../launch/launch-plan';
import type { SystemPromptDelivery } from '../launch/prompt-delivery';
import type { AgentConfig } from '../providers/definitions';
import { applyCopilotPreamble, applySystemPromptDelivery, buildTurnArgs } from './args';
import {
	appendNudgeMessage,
	buildAgentSystemPrompt,
	buildMessagePrompt,
	expandCommandArguments,
	prependMergedContext,
	prependProviderHandoff,
	appendAgentNotes,
	PROMPT_LAYER_SEPARATOR,
} from './prompt';
import { queuedCyberAccessProgram } from '../../queuedTurnSettings';
import type { QueuedTurnSettingsWire } from '../client/types';
import type { CodexCyberAccessProgram } from '../../codexCyberAccess';
import type { ProjectKnowledge } from '../translation/types';
import type { QuerySource } from '../../querySource';

/** The environment variable that names the data directory a process should use. */
const USER_DATA_ENV_VAR = 'MAESTRO_USER_DATA';

/** The agent fields assembly reads. A renderer `Session` and a validated `AgentRecord` both fit. */
export interface TurnAgent {
	id: string;
	name: string;
	toolType: string;
	cwd: string;
	projectRoot?: string;
	fullPath?: string;
	groupId?: string;
	autoRunFolderPath?: string;
	additionalDirectories?: AdditionalDirectory[];
	worktreeConfig?: { basePath?: string };
	isGitRepo?: boolean;
	contextUsage?: number;
	/**
	 * Deprecated agent-level id. A chat turn names its tab's provider session in
	 * `{{AGENT_SESSION_ID}}` instead (`prepareMaestroSystemPrompt`); this is read only by a
	 * caller with no tab.
	 */
	agentSessionId?: string;
	isPianola?: boolean;
	nudgeMessage?: string;
	newSessionMessage?: string;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/** Live project files this provider does not load by itself, set by a provider switch. */
	projectKnowledge?: ProjectKnowledge;
	customModel?: string;
	customEffort?: string;
	cyberAccessProgram?: CodexCyberAccessProgram;
	customContextWindow?: number;
	sessionSshRemoteConfig?: AgentSshRemoteConfig | null;
	/** Commands the provider discovered that carry a prompt (`resolveSlashCommand`). */
	agentCommands?: { command: string; description?: string; prompt?: string }[];
}

export interface TurnTab {
	tabProvider?: import('../../types').ToolType;
	id: string;
	agentSessionId?: string | null;
	customModel?: string;
	customEffort?: string;
	cyberAccessProgram?: CodexCyberAccessProgram;
	readOnlyMode?: boolean;
	permissionMode?: 'full' | 'standard' | 'readonly';
	pendingMergedContext?: string;
	/** Plain-text context waiting for one provider (a tab continued with no converter). */
	pendingProviderHandoff?: { toProvider?: string; context?: string };
}

export interface TurnMessage {
	/** What the person sent, after the composer's own escapes. */
	text: string;
	images?: readonly string[];
	/** Set when the text named a Maestro command (`resolveSlashCommand`). */
	command?: { command: string; description?: string; prompt: string; args: string };
	/** Frozen when the message was queued. Absent: read the live tab. */
	turnSettings?: QueuedTurnSettingsWire;
	/** The queue item was read-only when it was queued. */
	readOnly?: boolean;
	/**
	 * The sender's own read-only chip for this turn (`TurnOverrides.readOnly`), read in place of
	 * the tab's `readOnlyMode`, so `false` lifts the host tab's chip for this one turn. Absent: the
	 * tab's chip decides. An explicit `permissionMode: 'readonly'`, a read-only queue item and an
	 * Auto Run holding the tree still make the turn read-only.
	 */
	tabReadOnly?: boolean;
	/**
	 * A `/btw` side question (`assembleSideQuestionTurn`): `text` is the finished prompt, sent as
	 * it is. The turn is read-only, resumes the tab as a throwaway fork with every tool off, and
	 * carries no system prompt, as the desktop's `groomContext` runs one.
	 */
	sideQuestion?: true;
	/**
	 * One answer for Maestro itself (`assembleHelperTurn`): like a side question it is read-only, has
	 * every tool off and carries `text` alone, but it is a session of its own, never a fork.
	 */
	helper?: true;
	/**
	 * Agent-only text ahead of the message (`TurnInput.agentContext`): a released consult's
	 * replies. The prompt carries it; the transcript entry shows `text` alone.
	 */
	agentContext?: string;
	/**
	 * Agent-only notes behind the message (`TurnInput.agentNotes`): the `@mention` notes of a
	 * consult that is running or an answer that is handed off. The transcript never shows them.
	 */
	agentNotes?: string;
	/** No person typed it (`TurnInput.automated`): the nudge stays off, as on a desktop dispatch. */
	automated?: boolean;
	/** The consult chain it was dispatched in (`TurnInput.consultChain`). Absent: the turn is in none. */
	consultChain?: ConsultChain;
}

export interface TurnContext {
	/** The provider with its capabilities (`AgentConfig`: definition, capabilities, path). */
	provider: AgentConfig;
	/** The binary to run on this machine: the agent's valid custom path, the provider's, or the probed one. */
	command: string;
	/** `maestro-agent-configs.json` `configs[toolType]`. */
	providerConfig: Readonly<Record<string, unknown>>;
	/** What `command` can do with this turn's effort (`readTurnEffortSupport()`). */
	effortSupport?: OpenCodeEffortSupport;
	/** Settings -> Environment (`shellEnvVars`). */
	globalEnvVars?: Readonly<Record<string, string>>;
	/** This machine's environment, which a local agent inherits. */
	processEnv?: Readonly<NodeJS.ProcessEnv>;
	conductorProfile?: string;
	prompts: {
		/** Absent when it could not be loaded: the turn goes without one, as on desktop. */
		maestroSystem?: string;
		pianolaSystem?: string;
		/**
		 * The enabled first-party plugin sections (Computer History, MaestroRun, ...), in
		 * `systemPromptSectionsFor` order and already chosen for this agent: `loadTurnContext`
		 * leaves the `localOnly` ones out for an SSH agent.
		 */
		pluginSections?: readonly string[];
		imageOnlyDefault: string;
		copilotPreamble?: string;
	};
	/** Read only when `agent.isGitRepo`, local agents only (PA5). */
	gitBranch?: string;
	/** The agent's history file when it exists. Ignored for SSH. */
	historyFilePath?: string;
	/** The agent's User Journey file. Ignored for SSH. */
	journeyFilePath?: string;
	/** The `maestro-cli.js` script agents should call (PA6). */
	maestroCliPath?: string;
	/**
	 * The `pianola` Encore flag. Off (or absent): a Pianola agent is dormant and gets none of
	 * the manager env (`MAESTRO_CLI_JS`, `MAESTRO_AGENT_ID`).
	 */
	pianolaEnabled?: boolean;
	/**
	 * `<userData>/computer-history` on this machine, which the Computer History section names.
	 * Ignored for SSH.
	 */
	computerHistoryDir?: string;
	/**
	 * The MaestroRun launcher while it is installed, verified, and granted on this machine. The
	 * MaestroRun section is loaded under the same condition. Ignored for SSH.
	 */
	maestroRunPath?: string;
	/** The data dir the host serves, stamped as `MAESTRO_USER_DATA` (PA8). */
	userDataDir?: string;
	/** An Auto Run on this agent holds its working tree. Always false until L6 (PA13). */
	autoRunHoldsTree?: boolean;
	/** The person forced this send past the queue. */
	forceParallel?: boolean;
	isWindowsHost: boolean;
	/** Clock for date variables. */
	now: Date;
}

export interface TurnUserEntry {
	/** The transcript's user entry (CH-5): what was sent, never the hidden layers. */
	text: string;
	images?: string[];
	readOnly?: true;
	aiCommand?: { command: string; description?: string };
}

export interface AssembledTurn {
	/** The provider the turn runs on, with its capabilities: what `runAgentTurn` reads about it. */
	provider: AgentConfig;
	entry: TurnUserEntry;
	/**
	 * The prompt before the system prompt and the Copilot preamble are folded in: every
	 * hidden layer of the message (nudge, new-session message, read-only instruction,
	 * merged context), or a command's prompt behind the new-session message. The desktop's
	 * renderer hands the spawn exactly this as `prompt`.
	 */
	userPrompt: string;
	/** The prompt the provider receives: `userPrompt` with the embedded system prompt and the Copilot preamble. */
	prompt: string;
	/** Maestro's system prompt after substitution. */
	systemPrompt?: string;
	systemPromptDelivery: SystemPromptDelivery;
	/** What the turn is attributed to (turn setting pills), frozen at send. */
	settings: { provider: string; model?: string; effort?: string };
	readOnly: boolean;
	permissionMode: 'full' | 'standard' | 'readonly';
	resumeSessionId?: string;
	/** `tab.pendingMergedContext` went into `prompt`: clear it when the turn starts (PA17). */
	consumedMergedContext: boolean;
	/** `tab.pendingProviderHandoff` went into `prompt`: clear it when the turn starts. */
	consumedProviderHandoff: boolean;
	/** For usage reports. */
	contextWindow: number;
	/**
	 * Everything `buildAgentLaunchPlan` needs except `sshStore`, which `runAgentTurn`
	 * supplies from the stored settings. For `file` delivery the caller writes the
	 * system prompt and appends `--append-system-prompt-file <path>` to `args`.
	 */
	launch: Omit<AgentLaunchInput, 'sshStore'>;
}

export type AssembleTurnResult =
	| { ok: true; turn: AssembledTurn }
	| { ok: false; reason: 'empty' | 'no-batch-mode' | 'no-fork'; message: string };

function stringRecord(value: unknown): Record<string, string> | undefined {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const entries = Object.entries(value).filter(
		(entry): entry is [string, string] => typeof entry[1] === 'string'
	);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * The model and effort of a turn: frozen at queue time when the message carries them, even where
 * a field inside is undefined (the agent default was chosen then); else the live tab, then the
 * agent.
 */
export function turnModelEffort(
	agent: Pick<TurnAgent, 'customModel' | 'customEffort'>,
	tab: Pick<TurnTab, 'customModel' | 'customEffort'>,
	frozen?: { model?: string; effort?: string }
): { model?: string; effort?: string } {
	if (frozen) return { model: frozen.model, effort: frozen.effort };
	return {
		model: tab.customModel ?? agent.customModel,
		effort: tab.customEffort ?? agent.customEffort,
	};
}

/**
 * Assemble one turn. Refuses a provider that cannot run a single turn without a terminal,
 * and a message with nothing in it (no text, no image, no command).
 */
export function assembleTurn(
	agent: TurnAgent,
	tab: TurnTab,
	message: TurnMessage,
	context: TurnContext
): AssembleTurnResult {
	const provider = context.provider;
	if (!provider.capabilities.supportsBatchMode) {
		return {
			ok: false,
			reason: 'no-batch-mode',
			message: `${provider.name} cannot run a single turn without a terminal`,
		};
	}
	const images = message.images ? [...message.images] : [];
	const hasImages = images.length > 0;
	if (!message.text.trim() && !hasImages && !message.command) {
		return { ok: false, reason: 'empty', message: 'There is nothing to send' };
	}

	const sshEnabled = agent.sessionSshRemoteConfig?.enabled === true;

	// Read-only: the message, the tab (or the sender's own chip in its place), or an Auto Run
	// holding the working tree.
	const chipTab =
		message.tabReadOnly === undefined ? tab : { ...tab, readOnlyMode: message.tabReadOnly };
	const sideQuestion = message.sideQuestion === true;
	// The caller built the whole prompt: no nudge, no new-session message, no system prompt, no tools.
	const bare = sideQuestion || message.helper === true;
	const readOnly =
		bare ||
		message.readOnly === true ||
		chipTab.readOnlyMode === true ||
		chipTab.permissionMode === 'readonly' ||
		(context.autoRunHoldsTree === true && context.forceParallel !== true);
	const permissionMode = readOnly ? 'readonly' : resolveTabPermissionMode(chipTab);

	const { model, effort } = turnModelEffort(agent, tab, message.turnSettings);
	const cyberAccessProgram = queuedCyberAccessProgram(
		message.turnSettings,
		tab.cyberAccessProgram ?? agent.cyberAccessProgram
	);
	const resumeSessionId = tab.agentSessionId || undefined;

	// The user prompt.
	let userPrompt: string;
	let consumedMergedContext = false;
	// Text a tab carries to a provider its conversation could not be converted for. It rides
	// typed messages and commands alike, as on the desktop.
	const handoff = bare ? undefined : tab.pendingProviderHandoff;
	const consumedProviderHandoff =
		!!handoff?.context?.trim() && handoff.toProvider === agent.toolType;
	let entry: TurnUserEntry;
	if (bare) {
		userPrompt = message.text;
		entry = { text: message.text };
	} else if (message.command) {
		// A Maestro command follows the desktop's command path: arguments expanded, then template
		// variables (without the history path, F13). No nudge, no merged context, and no
		// read-only instruction.
		const commandPrompt = substituteTemplateVariables(
			expandCommandArguments(message.command.prompt, message.command.args),
			{
				session: agent,
				gitBranch: sshEnabled ? undefined : context.gitBranch,
				groupId: agent.groupId,
				activeTabId: tab.id,
				conductorProfile: context.conductorProfile,
				maestroCliPath: context.maestroCliPath,
				now: context.now,
			}
		);
		// A command that is the tab's first turn opens a provider session, so the agent's standing
		// instructions ride it like a typed message. Agent-only: the transcript keeps the bare
		// command prompt.
		userPrompt = appendAgentNotes(
			prependProviderHandoff(
				prependNewSessionMessageOnFirstTurn(
					message.agentContext
						? `${message.agentContext}${PROMPT_LAYER_SEPARATOR}${commandPrompt}`
						: commandPrompt,
					agent.newSessionMessage,
					tab.agentSessionId
				),
				handoff,
				agent.toolType
			),
			message.agentNotes
		);
		entry = {
			text: commandPrompt,
			aiCommand: {
				command: message.command.command,
				...(message.command.description ? { description: message.command.description } : {}),
			},
		};
	} else {
		const layered = buildMessagePrompt({
			text: appendNudgeMessage(message.text, message.automated ? undefined : agent.nudgeMessage),
			hasImages,
			imageOnlyDefault: context.prompts.imageOnlyDefault,
			agentSessionId: tab.agentSessionId,
			newSessionMessage: agent.newSessionMessage,
			readOnly,
			...(message.agentContext ? { agentContext: message.agentContext } : {}),
		});
		userPrompt = appendAgentNotes(
			prependProviderHandoff(
				prependMergedContext(layered, tab.pendingMergedContext),
				handoff,
				agent.toolType
			),
			message.agentNotes
		);
		consumedMergedContext = !!tab.pendingMergedContext;
		entry = { text: message.text };
	}
	if (hasImages) entry.images = images;
	if (readOnly) entry.readOnly = true;

	// The system prompt. The template not loading means the turn goes without one.
	// `{{AGENT_SESSION_ID}}` is this tab's provider session, as the desktop's
	// `prepareMaestroSystemPrompt` reads it: a new tab never inherits another tab's
	// (or the deprecated agent-level) identity.
	const systemPrompt = bare
		? undefined
		: buildAgentSystemPrompt(
				{ ...agent, agentSessionId: tab.agentSessionId ?? undefined },
				tab.id,
				context
			);

	// Arguments: the provider's own, minus bypass flags when read-only, then the system prompt.
	const providerArgs = provider.args ?? [];
	const turnArgs = buildTurnArgs({
		provider,
		baseArgs: readOnly ? filterYoloArgs(providerArgs, provider) : [...providerArgs],
		prompt: userPrompt,
		cwd: agent.cwd,
		readOnly,
		permissionMode,
		resumeSessionId,
		additionalDirectories: agent.additionalDirectories,
		providerConfig: context.providerConfig,
		sessionCustomModel: model,
		sessionCustomEffort: effort,
		effortSupport: context.effortSupport,
		sessionCyberAccessProgram: cyberAccessProgram,
		sessionCustomArgs: agent.customArgs,
		sessionCustomEnvVars: agent.customEnvVars,
		inheritedEnv: inheritedSpawnEnv({
			remote: sshEnabled,
			globalShellEnvVars: context.globalEnvVars,
			processEnv: context.processEnv ?? {},
		}),
		...(sideQuestion ? { ephemeralFork: true } : {}),
		...(bare ? { disableTools: true } : {}),
	});
	const placement = applySystemPromptDelivery({
		systemPrompt,
		args: turnArgs.args,
		prompt: userPrompt,
		supportsAppendSystemPrompt: !!provider.capabilities.supportsAppendSystemPrompt,
		isResume: !!resumeSessionId,
		sshRemote: sshEnabled,
	});
	const finalPrompt =
		applyCopilotPreamble(provider.id, placement.prompt, context.prompts.copilotPreamble) ??
		userPrompt;

	// What Maestro states about this spawn.
	const maestroEnvVars: Record<string, string> = {
		...buildCallerIdentityEnv(agent.id, tab.id),
		// Only a runtime without a desktop assembles turns here: its agents are hosted agents.
		...hostedTurnEnv(),
		...(message.consultChain ? buildConsultChainEnv(message.consultChain) : {}),
		...(agent.isPianola && context.pianolaEnabled === true && context.maestroCliPath
			? { MAESTRO_CLI_JS: context.maestroCliPath, MAESTRO_AGENT_ID: agent.id }
			: {}),
		...(context.userDataDir ? { [USER_DATA_ENV_VAR]: context.userDataDir } : {}),
	};

	const extraPathDirs =
		!sshEnabled && path.isAbsolute(context.command) ? [path.dirname(context.command)] : undefined;

	return {
		ok: true,
		turn: {
			provider,
			entry,
			userPrompt,
			prompt: finalPrompt,
			systemPrompt,
			systemPromptDelivery: placement.delivery,
			settings: { provider: agent.toolType, model, effort },
			readOnly,
			permissionMode,
			resumeSessionId,
			consumedMergedContext,
			consumedProviderHandoff,
			contextWindow: getContextWindowValue(
				provider,
				context.providerConfig as Record<string, unknown>,
				agent.customContextWindow
			),
			launch: {
				surface: 'desktop',
				agent: provider,
				command: context.command,
				remoteCommand: agent.customPath || provider.binaryName,
				args: placement.args,
				cwd: agent.cwd,
				// Keep the selected grants with this turn even if the session is edited later.
				additionalDirectories: agent.additionalDirectories?.map((directory) => ({ ...directory })),
				projectKnowledge: agent.projectKnowledge,
				prompt: finalPrompt,
				hasImages,
				globalShellEnvVars: context.globalEnvVars ? { ...context.globalEnvVars } : undefined,
				agentCustomEnvVars: stringRecord(context.providerConfig.customEnvVars),
				sessionCustomEnvVars: agent.customEnvVars,
				readOnlyMode: readOnly,
				maestroEnvVars,
				isResuming: !!resumeSessionId,
				querySource: 'user',
				extraPathDirs,
				sshRemoteConfig: agent.sessionSshRemoteConfig,
				isWindowsHost: context.isWindowsHost,
			},
		},
	};
}

/** What an Auto Run turn is made of. The engine has already built the prompt. */
export interface AutoRunTurnInput {
	/**
	 * The finished prompt: template variables expanded, the new-session message already in front.
	 * Nothing is layered on top of it.
	 */
	prompt: string;
	/** Resume this provider session (a synopsis or handoff turn). Absent: a fresh session. */
	resumeSessionId?: string;
	/** Resolved by the engine for this turn: the document's hint, the run override, the agent. */
	model?: string;
	effort?: string;
	/** An agent run another machine asked for (`client/agent-run.ts`). Default `full`, as a run has. */
	permissionMode?: 'full' | 'standard' | 'readonly';
	/** Default `auto`. */
	querySource?: QuerySource;
	/** Images an agent run carries, as data URLs. */
	images?: string[];
}

/**
 * Assemble one Auto Run turn: the same arguments, environment, and system prompt a desktop
 * Auto Run task gets (`spawnAgentForSession`), and none of a chat message's layers.
 *
 * It is `assembleTurn` with the differences a run has, so a chat turn and a run turn cannot drift
 * on how the provider is launched. The run has no tab, so there is no nudge (the engine's prompt
 * is a finished prompt, and the nudge belongs to what a person types), and the agent's
 * new-session message is the engine's to place (it prepends it to every task, as the desktop
 * does), so it is not added twice. The run always writes: `permissionMode: 'full'`, never
 * read-only (unless `input.permissionMode` says otherwise), and the turn is marked `querySource: 'auto'` so delegation reporting downstream does
 * not count it as hands-on work.
 */
export function assembleAutoRunTurn(
	agent: TurnAgent,
	input: AutoRunTurnInput,
	context: TurnContext
): AssembleTurnResult {
	const permissionMode = input.permissionMode ?? 'full';
	const readOnly = permissionMode === 'readonly';
	const result = assembleTurn(
		{ ...agent, nudgeMessage: undefined, newSessionMessage: undefined },
		{
			id: '',
			agentSessionId: input.resumeSessionId ?? null,
			permissionMode,
		},
		{
			text: input.prompt,
			...(input.images?.length ? { images: input.images } : {}),
			// Present even when a field inside is undefined: the engine resolved "the agent's own".
			turnSettings: { model: input.model, effort: input.effort },
		},
		// The run is the holder of the tree; its own turns must not be read-only for that.
		{ ...context, autoRunHoldsTree: false }
	);
	if (!result.ok) return result;
	return {
		ok: true,
		turn: {
			...result.turn,
			readOnly,
			permissionMode,
			launch: {
				...result.turn.launch,
				readOnlyMode: readOnly,
				querySource: input.querySource ?? 'auto',
			},
		},
	};
}

/** What a `/btw` side question turn is made of. */
export interface SideQuestionTurnInput {
	/** What the person asked, after `/btw`. */
	question: string;
	/** The tab's provider session, forked and never written. Absent: a turn that saves none. */
	resumeSessionId?: string;
	/** The tab's model, effort and Cyber Access Program, codified when the question was asked. */
	model?: string;
	effort?: string;
	cyberAccessProgram?: CodexCyberAccessProgram | null;
}

/**
 * Assemble a `/btw` side question about a tab: the turn the desktop's `sideQuestion:ask` handler
 * runs through `groomContext`. The tab's session resumes as a throwaway fork, read-only, with
 * every tool off and no system prompt, and the prompt is `buildSideQuestionPrompt`, so the model
 * answers from the conversation and the conversation never sees the question. A provider that
 * cannot fork is refused (`no-fork`) rather than resumed into the real session.
 */
export function assembleSideQuestionTurn(
	agent: TurnAgent,
	input: SideQuestionTurnInput,
	context: TurnContext
): AssembleTurnResult {
	const refusal = sideQuestionForkRefusal(context.provider, !!input.resumeSessionId);
	if (refusal) return { ok: false, reason: 'no-fork', message: refusal };
	return assembleTurn(
		{ ...agent, nudgeMessage: undefined, newSessionMessage: undefined },
		{ id: '', agentSessionId: input.resumeSessionId ?? null, permissionMode: 'readonly' },
		{
			text: buildSideQuestionPrompt(input.question),
			turnSettings: {
				model: input.model,
				effort: input.effort,
				cyberAccessProgram: input.cyberAccessProgram,
			},
			sideQuestion: true,
		},
		{ ...context, autoRunHoldsTree: false }
	);
}

export interface HelperTurnInput {
	/** The whole prompt, sent as it is. */
	prompt: string;
	model?: string;
	effort?: string;
}

/** A turn that answers one question for Maestro itself, about the agent and never in its tabs. */
export function assembleHelperTurn(
	agent: TurnAgent,
	input: HelperTurnInput,
	context: TurnContext
): AssembleTurnResult {
	return assembleTurn(
		{ ...agent, nudgeMessage: undefined, newSessionMessage: undefined },
		{ id: '', agentSessionId: null, permissionMode: 'readonly' },
		{
			text: input.prompt,
			turnSettings: { model: input.model, effort: input.effort },
			helper: true,
		},
		{ ...context, autoRunHoldsTree: false }
	);
}
