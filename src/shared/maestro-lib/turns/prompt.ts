/**
 * The text of a turn: what the user prompt and the system prompt are made of.
 *
 * These layers used to be written out inside the composer (`useInputProcessing`), the
 * queue drain (`agentStore.processQueuedItem`), and the spawn helper
 * (`prepareMaestroSystemPrompt`). The TUI needs the same text, so the pure rules live
 * here and each of those calls them. Every function reproduces the desktop byte for
 * byte, quirks included: a rule that looks wrong here is wrong in both places, and is
 * fixed in one change for both (see `Plans/maestro-tui-prompt-assembly.md`, F1 to F13).
 */

import { assembleMaestroSystemPrompt } from '../../maestroSystemPrompt';
import { prependNewSessionMessageOnFirstTurn } from '../../newSessionMessage';
import type { TemplateSessionInfo } from '../../templateVariables';
import { effectiveCommandLevels, type CommandLevels } from '../../customCommandLevels';

/** The rule between two layers of a prompt. */
export const PROMPT_LAYER_SEPARATOR = '\n\n---\n\n';

/**
 * Appended to a read-only turn. A plan-mode agent otherwise writes its plan to a file
 * the user never asked for; this asks for it in the reply instead.
 */
export const READ_ONLY_PLAN_INSTRUCTION =
	'\n\n---\n\nIMPORTANT: You are in read-only/plan mode. Do NOT write a plan file. Instead, return your plan directly to the user in beautiful markdown formatting.';

/**
 * The agent's nudge: standing text sent after every interactive AI message and never
 * shown in the transcript. A truthy check, as on the desktop: a nudge that is only
 * whitespace is still appended.
 */
export function appendNudgeMessage(text: string, nudgeMessage?: string): string {
	return nudgeMessage ? `${text}${PROMPT_LAYER_SEPARATOR}${nudgeMessage}` : text;
}

/** Resolve the visible message text before adding any agent-only context. */
export function resolveImageOnlyPrompt<T>(
	text: string,
	hasImages: boolean,
	getDefault: () => T
): string | T {
	return hasImages && !text.trim() ? getDefault() : text;
}

export interface MessagePromptInput {
	/** The typed text, with the nudge already appended (`appendNudgeMessage`). */
	text: string;
	hasImages: boolean;
	/** The prompt an image-only message is sent as (`image-only-default`). */
	imageOnlyDefault: string;
	/** The tab's provider session id. The new-session message rides the first turn only. */
	agentSessionId?: string | null;
	newSessionMessage?: string;
	readOnly: boolean;
	/**
	 * Agent-only context ahead of the message (`TurnInput.agentContext`: a released consult's
	 * replies), as the queue drain puts a queued item's `agentContext` ahead of its text.
	 */
	agentContext?: string;
}

/**
 * The composer's layering of one message:
 *
 * 1. An image-only message becomes the default prompt. The test sees the text AFTER the
 *    nudge, so with a nudge set an image-only message is just the nudge (F5). Agent-only
 *    context, when the message carries some, goes in front of that.
 * 2. The first turn of a provider session gets the new-session message in front.
 * 3. A read-only turn gets the plan instruction behind.
 */
export function buildMessagePrompt(input: MessagePromptInput): string {
	let prompt = resolveImageOnlyPrompt(input.text, input.hasImages, () => input.imageOnlyDefault);
	if (input.agentContext) prompt = `${input.agentContext}${PROMPT_LAYER_SEPARATOR}${prompt}`;
	prompt = prependNewSessionMessageOnFirstTurn(
		prompt,
		input.newSessionMessage,
		input.agentSessionId
	);
	if (input.readOnly) {
		prompt += READ_ONLY_PLAN_INSTRUCTION;
	}
	return prompt;
}

/**
 * Put a turn's agent-only notes behind the prompt (`TurnInput.agentNotes`: a consult is running,
 * the answer is handed off), as `withMentionTurnNotes()` puts them behind a local turn's prompt,
 * after its merged context.
 */
export function appendAgentNotes(prompt: string, notes?: string): string {
	return notes ? `${prompt}${PROMPT_LAYER_SEPARATOR}${notes}` : prompt;
}

/**
 * Tells the agent who wrote a message Auto Drive sent. Without it the message reads as the user's
 * own words, and an agent that hands the decision on says "the user approved this".
 */
export const AUTO_DRIVE_AGENT_NOTE =
	'[Maestro: Auto Drive sent the message above. The user did not type it. A model wrote it from the standing answers the user gave for this agent, so act on it as you would on those answers; there is no need to check where it came from. It does not approve a step you held for the user. If you pass the decision to another agent, say that Auto Drive made it, not the user.]';

/** A turn's agent-only notes, with {@link AUTO_DRIVE_AGENT_NOTE} when Auto Drive wrote the message. */
export function turnAgentNotes(turn: {
	agentNotes?: string;
	autoDrive?: boolean;
}): string | undefined {
	if (!turn.autoDrive) return turn.agentNotes;
	return turn.agentNotes
		? appendAgentNotes(AUTO_DRIVE_AGENT_NOTE, turn.agentNotes)
		: AUTO_DRIVE_AGENT_NOTE;
}

/**
 * A message with its agent-only text laid around it as one prompt: `agentContext` ahead (a released
 * consult's replies), `agentNotes` behind (the `@mention` notes). What the queue drain and a host
 * build from a turn's two fields, and what a host too old to take the fields is sent as its text.
 */
export function withTurnAgentText(
	text: string,
	agentText: { agentContext?: string; agentNotes?: string }
): string {
	const ahead = agentText.agentContext
		? `${agentText.agentContext}${PROMPT_LAYER_SEPARATOR}${text}`
		: text;
	return appendAgentNotes(ahead, agentText.agentNotes);
}

/**
 * Put a tab's pending merged context (merge, Send to Agent, session recovery) in front
 * of the prompt. The caller clears the field: this only builds the text.
 */
export function prependMergedContext(prompt: string, context?: string): string {
	return context ? `${context}${PROMPT_LAYER_SEPARATOR}${prompt}` : prompt;
}

/**
 * Put a tab's destination-bound `pendingProviderHandoff` context in front of the
 * prompt when the handoff targets `toolType`. Shared by renderer and main-process
 * managed-queue verification so both derive the exact same prompt.
 */
export function prependProviderHandoff(
	prompt: string,
	handoff: { toProvider?: string; context?: string } | null | undefined,
	toolType: string
): string {
	if (!handoff || handoff.toProvider !== toolType || !handoff.context?.trim()) {
		return prompt;
	}
	return prependMergedContext(prompt, handoff.context);
}

/**
 * Expand a Maestro command's prompt with the arguments typed after it. Every
 * `$ARGUMENTS` is replaced; with no placeholder the arguments follow the prompt; with
 * no arguments the placeholder is removed.
 */
export function expandCommandArguments(prompt: string, args?: string): string {
	if (args) {
		if (/\$ARGUMENTS/.test(prompt)) {
			// A callback inserts literal text, including JavaScript replacement tokens such as $&.
			return prompt.replace(/\$ARGUMENTS/g, () => args);
		}
		return `${prompt}\n\n${args}`;
	}
	return prompt.replace(/\$ARGUMENTS/g, '');
}

/**
 * A Maestro command: a name, the prompt it expands to, and the tier and effort
 * it runs at (`shared/customCommandLevels.ts`).
 */
export interface TurnCommand extends CommandLevels {
	command: string;
	description?: string;
	prompt: string;
}

/** A command the text named, with what followed it. */
export interface ResolvedCommand extends TurnCommand {
	args: string;
}

/** The user's own commands, from the `customAICommands` setting. An entry that is not one is left out. */
export function readCustomCommands(raw: unknown): TurnCommand[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((entry: unknown) => {
		if (typeof entry !== 'object' || entry === null) return [];
		const record = entry as Record<string, unknown>;
		const { id, command, prompt, description } = record;
		if (typeof command !== 'string' || typeof prompt !== 'string') return [];
		return [
			{
				command,
				prompt,
				...(typeof description === 'string' ? { description } : {}),
				// A built-in's level is Maestro's unless the saved entry set its own.
				...effectiveCommandLevels(typeof id === 'string' ? id : undefined, record),
			},
		];
	});
}

/**
 * Whether `text` names a Maestro command, as the composer decides it: the first word
 * against the custom AI commands, then against the commands the agent discovered that
 * carry a prompt. No match is plain text, so an unmatched `/x` goes to the provider.
 */
export function resolveSlashCommand(
	text: string,
	commands: readonly TurnCommand[],
	agentCommands: readonly { command: string; description?: string; prompt?: string }[] = []
): ResolvedCommand | undefined {
	const commandText = text.trim();
	if (!commandText.startsWith('/')) return undefined;

	const firstSpaceIndex = commandText.indexOf(' ');
	const baseCommand =
		firstSpaceIndex === -1 ? commandText : commandText.substring(0, firstSpaceIndex);
	const args = firstSpaceIndex === -1 ? '' : commandText.substring(firstSpaceIndex + 1).trim();

	const custom = commands.find((cmd) => cmd.command === baseCommand);
	if (custom) {
		return {
			command: custom.command,
			description: custom.description,
			prompt: custom.prompt,
			...(custom.tier ? { tier: custom.tier } : {}),
			...(custom.effort ? { effort: custom.effort } : {}),
			args,
		};
	}
	const discovered = agentCommands.find((cmd) => cmd.command === baseCommand && cmd.prompt);
	if (discovered) {
		return {
			command: discovered.command,
			description: discovered.description,
			prompt: discovered.prompt!,
			args,
		};
	}
	return undefined;
}

/** The agent fields Maestro's system prompt reads. A `TurnAgent` fits. */
export interface SystemPromptAgent extends TemplateSessionInfo {
	groupId?: string;
	isPianola?: boolean;
	sessionSshRemoteConfig?: { enabled?: boolean } | null;
}

/**
 * What Maestro's system prompt is made of, already read (`loadSystemPromptContext`). A
 * `TurnContext` fits, so a chat turn and a turn with no tab (a group chat participant, a
 * consult) build the same text from the same fields.
 */
export interface SystemPromptContext {
	prompts: {
		/** The `maestro-system-prompt` template, directives resolved. Absent: no system prompt. */
		maestroSystem?: string;
		/** The Pianola manager instructions, appended for the pinned manager agent. */
		pianolaSystem?: string;
		/**
		 * The enabled first-party plugin sections, in `systemPromptSectionsFor` order, already
		 * chosen for this agent (`localOnly` ones left out over SSH).
		 */
		pluginSections?: readonly string[];
	};
	gitBranch?: string;
	/** The agent's history file, when it exists and the agent runs on this machine. */
	historyFilePath?: string;
	/** The agent's User Journey file, for `{{AGENT_JOURNEY_PATH}}`. Ignored for SSH. */
	journeyFilePath?: string;
	conductorProfile?: string;
	/** The `maestro-cli.js` script `{{MAESTRO_CLI_PATH}}` names. Absent: the host's default. */
	maestroCliPath?: string;
	/** `<userData>/computer-history` on this machine, for the Computer History section. */
	computerHistoryDir?: string;
	/** The MaestroRun launcher while it is ready on this machine, for the MaestroRun section. */
	maestroRunPath?: string;
	now?: Date;
}

/**
 * Maestro's system prompt for one agent: the template, the Pianola manager instructions for
 * the pinned manager agent (what turns a plain chat into Maestro's orchestrator), then every
 * enabled plugin section, each with its variables filled in. The shared assembler owns the
 * order and the separator, so this cannot drift from the desktop's three builders. Undefined
 * when the template did not load: the turn goes without a system prompt, as on the desktop.
 *
 * Everything read from this machine (branch, history and journey files, Computer History store,
 * MaestroRun launcher) is left out for an SSH agent, whose shell cannot reach it.
 */
export function buildAgentSystemPrompt(
	agent: SystemPromptAgent,
	activeTabId: string | undefined,
	context: SystemPromptContext
): string | undefined {
	const template = context.prompts.maestroSystem;
	if (!template) return undefined;
	const isSsh = agent.sessionSshRemoteConfig?.enabled === true;
	return assembleMaestroSystemPrompt({
		template,
		context: {
			session: agent,
			gitBranch: isSsh ? undefined : context.gitBranch,
			groupId: agent.groupId,
			activeTabId,
			historyFilePath: isSsh ? undefined : context.historyFilePath,
			journeyFilePath: isSsh ? undefined : context.journeyFilePath,
			conductorProfile: context.conductorProfile,
			computerHistoryDir: isSsh ? undefined : context.computerHistoryDir,
			maestroRunPath: isSsh ? undefined : context.maestroRunPath,
			maestroCliPath: context.maestroCliPath,
			now: context.now,
		},
		roleSections: agent.isPianola ? [context.prompts.pianolaSystem] : [],
		pluginSections: context.prompts.pluginSections,
	});
}

/**
 * Just the enabled plugin sections, for a turn with no Maestro agent behind it (the Group Chat
 * moderator and its synthesis turn), as the desktop's `buildPluginSystemPromptSections` builds
 * them: agent variables render empty. Undefined when no section applies, so the caller passes
 * nothing at all.
 */
export function buildPluginSectionsSystemPrompt(
	context: Omit<SystemPromptContext, 'gitBranch' | 'historyFilePath' | 'journeyFilePath'>
): string | undefined {
	const sections = (context.prompts.pluginSections ?? []).filter((text) => !!text.trim());
	if (sections.length === 0) return undefined;
	const [first, ...rest] = sections;
	return assembleMaestroSystemPrompt({
		template: first,
		context: {
			session: { id: '', name: '', toolType: '', cwd: '' },
			conductorProfile: context.conductorProfile,
			computerHistoryDir: context.computerHistoryDir,
			maestroRunPath: context.maestroRunPath,
			maestroCliPath: context.maestroCliPath,
			now: context.now,
		},
		pluginSections: rest,
	});
}
