/**
 * The shapes a group chat is stored as.
 *
 * `metadata.json` holds a `GroupChat`; the desktop and the headless runtime read
 * and write the same file, so these are the on-disk contract rather than a
 * view model. `src/shared/group-chat-types.ts` carries the renderer-facing
 * types (two fields differ, see `Plans/maestro-tui-group-chat.md` W8); this
 * module is the storage side and is re-exported by the desktop's
 * `group-chat-storage.ts`.
 */

import type { HostedLaunchFeature } from '../agents/hosted-launch';
import type { GroupChatWorkflowRun } from '../../group-chat-workflow-types';
import type {
	GroupChatHistoryEntry,
	GroupChatMessage as GroupChatRoomMessage,
	GroupChatState,
	ModeratorConfig,
} from '../../group-chat-types';
import type { AgentSshRemoteConfig } from '../../types';
import type { ClaudeTokenMode } from '../../claudeTokenMode';
import type { SshRemoteSettingsStore } from '../launch/ssh-remote-resolver';
import type { AgentConfig } from '../providers/definitions';
import type { ProjectKnowledge } from '../translation/types';

/**
 * Group chat participant
 * Note: This should stay in sync with shared/group-chat-types.ts
 */
export interface GroupChatParticipant {
	name: string;
	/** Provider type (e.g. `claude-code`), NOT the Maestro agent. See `sourceSessionId`. */
	agentId: string;
	/** GUID of the Maestro agent this participant was added from (survives a rename). */
	sourceSessionId?: string;
	/** Internal process session ID (used for routing) */
	sessionId: string;
	/** Agent's session ID (e.g., Claude Code's session GUID for continuity) */
	agentSessionId?: string;
	addedAt: number;
	lastActivity?: number;
	lastSummary?: string;
	contextUsage?: number;
	// Color for this participant (assigned on join)
	color?: string;
	// Stats tracking
	tokenCount?: number;
	messageCount?: number;
	processingTimeMs?: number;
	/** Total cost in USD (optional, depends on provider) */
	totalCost?: number;
	/** SSH remote name (displayed as pill when running on SSH remote) */
	sshRemoteName?: string;
}

/**
 * Group chat metadata
 */
export interface GroupChat {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	moderatorAgentId: string;
	/** Internal session ID prefix used for routing (e.g., 'group-chat-{id}-moderator') */
	moderatorSessionId: string;
	/** Claude Code agent session UUID (set after first message is processed) */
	moderatorAgentSessionId?: string;
	/** Custom configuration for the moderator agent */
	moderatorConfig?: ModeratorConfig;
	participants: GroupChatParticipant[];
	logPath: string;
	imagesDir: string;
	archived?: boolean;
	/**
	 * When true (the default), the moderator only hands work to an agent whose
	 * Maestro agent is idle. Undefined means enabled - read it through
	 * `requiresIdleParticipants()` in shared/group-chat-types.
	 */
	requireIdleParticipants?: boolean;
}

/**
 * Partial update for group chat metadata
 */
export type GroupChatUpdate = Partial<
	Pick<
		GroupChat,
		| 'name'
		| 'moderatorSessionId'
		| 'moderatorAgentSessionId'
		| 'moderatorAgentId'
		| 'moderatorConfig'
		| 'participants'
		| 'updatedAt'
		| 'archived'
		| 'requireIdleParticipants'
	>
>;

export interface ParticipantRemovalResult {
	chat: GroupChat;
	removed: boolean;
}

/**
 * Partial update for a participant
 */
export type ParticipantUpdate = Partial<
	Pick<
		GroupChatParticipant,
		| 'lastActivity'
		| 'lastSummary'
		| 'contextUsage'
		| 'tokenCount'
		| 'messageCount'
		| 'processingTimeMs'
		| 'agentSessionId'
		| 'totalCost'
		| 'sourceSessionId'
	>
>;

// ---------------------------------------------------------------------------
// The engine's ports (`Plans/maestro-tui-group-chat.md` 5.3)
//
// The engine (`router.ts`) owns rounds: routing, delegation, synthesis,
// recovery, watchdogs. Everything it reaches outside itself for is one of
// these, so the desktop and the headless runtime can each answer them.
// ---------------------------------------------------------------------------

/**
 * Session info for matching @mentions to available Maestro agents.
 */
export interface GroupChatSessionInfo {
	id: string;
	name: string;
	toolType: string;
	cwd: string;
	/** The agent's own binary (`Session.customPath`); see `resolveAgentBinary`. */
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	/** Live project files this agent's provider must be told about (`Session.projectKnowledge`). */
	projectKnowledge?: ProjectKnowledge;
	/** The agent's own effort override (`Session.customEffort`); unset uses the provider's. */
	customEffort?: string;
	/** Codex Cyber access program (Daybreak); unset is Off. */
	cyberAccessProgram?: string;
	/** Claude token-source opt-in (Claude Code participants only). See getClaudeTokenMode. */
	enableMaestroP?: boolean;
	/** Refines enableMaestroP: 'interactive' (always TUI) vs 'dynamic' (auto-switch). */
	maestroPMode?: 'interactive' | 'dynamic';
	/** Optional maestro-p script override. */
	maestroPPath?: string;
	/** SSH remote name for display in participant card */
	sshRemoteName?: string;
	/** Full SSH remote config for remote execution */
	sshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	/** Auto Run folder path for this session */
	autoRunFolderPath?: string;
	/**
	 * True when this agent is running a turn right now (any AI tab, or a CLI
	 * playbook). Computed live by the provider callback - the persisted session
	 * record always reads idle, so it can never answer this. Group chats with
	 * "only engage idle agents" on hold the delegation until this reads false.
	 */
	isBusy?: boolean;
	/** The name of the agent's group, for the moderator's roster. Absent when it has none. */
	groupName?: string;
	/**
	 * True when the agent's group (or its parent) is parked out of the Left Bar. The moderator's
	 * roster leaves such an agent out; it stays reachable by name, as hiding never restricts access.
	 */
	groupHidden?: boolean;
	/** True when the agent is its group's lead (`src/shared/groupLead.ts`). */
	isGroupLead?: boolean;
}

/**
 * Moderator usage for the moderator card. Context/token observations use nonnegative
 * measurements, -1 for accumulated usage that preserves the previous measurement,
 * and -2 for an unknown window that clears it. Total cost advances in every case.
 */
export interface ModeratorUsage {
	/** Context percentage, or the unavailable observation sentinel described above. */
	contextUsage: number;
	totalCost: number;
	/** Context tokens, or the same sentinel as contextUsage. */
	tokenCount: number;
}

/** A participant's working state, for its card. */
export type ParticipantState = 'idle' | 'working';

/** The prompts a group chat reads (`src/prompts/group-chat-*.md`). */
export type GroupChatPromptId =
	| 'group-chat-moderator-system'
	| 'group-chat-moderator-synthesis'
	| 'group-chat-participant'
	| 'group-chat-participant-request'
	| 'group-chat-participant-continuation'
	| 'group-chat-workflow-planning'
	| 'group-chat-workflow-stage';

/**
 * One spawn as the router describes it. The runner turns it into a process
 * (SSH wrap, Claude spawn mode, Windows shell, then the process manager on the
 * desktop or the run layer headless).
 */
export interface GroupChatSpawn {
	/** Stored agent whose per-agent routing applies to this turn. */
	maestroAgentId?: string;
	/** Process id; the shapes are in `session-ids.ts`. */
	processId: string;
	providerId: string;
	agent: AgentConfig;
	command?: string;
	/**
	 * The binary on an SSH remote, when the agent names its own (`customPath`). Absent: the
	 * provider's bare binary name, which the remote resolves on its own PATH.
	 */
	remoteCommand?: string;
	args: string[];
	cwd: string;
	prompt?: string;
	customEnvVars?: Record<string, string>;
	/** Named in the turn's prompt; over SSH, only once the host has confirmed the folder. */
	projectKnowledge?: ProjectKnowledge;
	agentConfigValues?: Record<string, unknown>;
	sshRemoteConfig?: AgentSshRemoteConfig | null;
	tokenMode?: ClaudeTokenMode;
	maestroPPath?: string;
	readOnlyMode?: boolean;
	/** Label for debug logs (e.g. 'moderator', 'participant: Alice'). */
	debugLabel?: string;
	/** The silence budget a maestro-p run is told, in seconds (`--max-wait`). */
	maxWaitSeconds?: number;
	/**
	 * The Maestro system prompt this turn carries, when the host built one. The
	 * host delivers it exactly like a tab spawn: the native flag when the agent
	 * has one, otherwise embedded into `prompt`, and not re-embedded when
	 * `isResume`.
	 */
	appendSystemPrompt?: string;
	/** True when `args` resume an existing provider session. */
	isResume?: boolean;
	/** The provider session `args` resume, for a turn that runs without them (on an agent's host). */
	resumeProviderSessionId?: string;
	/**
	 * The Maestro agent record this process runs as (a participant's or a consulted agent's id),
	 * and the feature launching it. The host checks a hosted agent's launch against
	 * `HOSTED_STATELESS_HELPERS` with them. Absent for a process that runs as no agent (the
	 * moderator, a synthesis).
	 */
	ownerAgentId?: string;
	launchFeature?: HostedLaunchFeature;
	/**
	 * Set by a group chat round turn (moderator, participant, synthesis, recovery): the turn
	 * asks for a transport the user can steer mid-turn, and these are the settings a native
	 * control adapter reads in place of the CLI args. Absent (a consult): the CLI transport.
	 * Built by `groupChatNativeTurn`; `prepareGroupChatSpawn` decides whether it is used.
	 */
	nativeTurn?: GroupChatNativeTurn;
}

/** The turn settings a native control adapter (SDK or RPC) reads instead of CLI args. */
export interface GroupChatNativeTurn {
	/** `readonly` for the moderator and a read-only round, `full` otherwise (batch: no relay). */
	permissionMode: 'readonly' | 'full';
	/** The model the CLI args select (`applyAgentConfigOverrides`). */
	modelId?: string;
	/** The effort the CLI args select. */
	effort?: string;
	/** Pi/OMP: the RPC launch args, built from the same overrides as the CLI args. */
	nativeRpcArgs?: string[];
}

/** Starts and stops the processes a round is made of. */
export interface GroupChatTurnRunner {
	/** Start one turn. `success: false` is a refusal: nothing runs and no end will be reported. */
	start(spawn: GroupChatSpawn): Promise<{ success: boolean; pid?: number; error?: string }>;
	/** Stop a turn by its FULL process id. Unknown ids are ignored. */
	stop(processId: string): void;
}

/**
 * What a per-call entry point needs to start a turn. Absent: no turn starts
 * (the message is logged and nothing runs), which is the router's existing
 * "no process manager" branch.
 */
export interface GroupChatLauncher {
	runner: GroupChatTurnRunner;
	/** Resolve a provider to the agent definition a spawn needs, or null when it is not installed. */
	resolveAgent(providerId: string): Promise<AgentConfig | null>;
}

/** Where the engine finds agents, their settings, and the host's shell and SSH setup. */
export interface GroupChatAgentDirectory {
	/** Every agent a mention could resolve to. Empty when the host has none registered. */
	list(): GroupChatSessionInfo[];
	/** The provider's own configuration values (model, effort, context window). */
	providerConfig(providerId: string): Record<string, unknown>;
	/** Environment variables configured for the provider. */
	providerEnvVars(providerId: string): Record<string, string> | undefined;
	/** The conductor profile substituted into the moderator's system prompt. */
	conductorProfile(): string;
	/** The SSH remote store, or null when the host has none. */
	sshStore(): SshRemoteSettingsStore | null;
}

/** The ten UI updates a round raises. Each may be a no-op on a host that renders none of them. */
export interface GroupChatEventSink {
	message(chatId: string, message: GroupChatRoomMessage): void;
	stateChange(chatId: string, state: GroupChatState): void;
	participantsChanged(chatId: string, participants: GroupChatParticipant[]): void;
	moderatorUsage(chatId: string, usage: ModeratorUsage): void;
	historyEntry(chatId: string, entry: GroupChatHistoryEntry): void;
	participantState(chatId: string, name: string, state: ParticipantState): void;
	moderatorSessionIdChanged(chatId: string, sessionId: string): void;
	/** `agentId` is the participant's Maestro agent (`Session.id`) when the router resolved it. */
	autoRunTriggered(chatId: string, name: string, filename?: string, agentId?: string): void;
	autoRunBatchComplete(chatId: string, name: string): void;
	participantLiveOutput(chatId: string, name: string, chunk: string): void;
	/** The chat's staged workflow run changed; null when it no longer holds one. */
	workflowRun?(chatId: string, run: GroupChatWorkflowRun | null): void;
}

/**
 * How a finished turn is reported to the engine (`turnEnded`).
 *
 * The exit code is carried for logs only: a participant that returned text has
 * responded whatever the code was, and one that returned none is closed out
 * silently (B1, B2). The engine never branches on it.
 */
export interface GroupChatTurnEnd {
	/** The process id; the engine parses role, chat, and participant from it. */
	processId: string;
	/** The reply text, already read. A runtime reads it from the turn's answer. */
	text?: string;
	/**
	 * Reads the reply text once the engine knows the provider. The desktop reads
	 * its buffered stream-json, whose parser depends on the agent, and the agent
	 * is only known after the chat loads (which the engine does, with its retry).
	 * Ignored when `text` is given.
	 */
	readText?: (providerId: string | undefined) => string;
	/**
	 * What session-not-found detection reads (B5): the desktop's buffered output,
	 * or a runtime's answer plus the stdout and stderr tails. Empty or absent
	 * means the process produced no output at all.
	 */
	rawOutput?: string;
	exitCode?: number | null;
	/**
	 * Classified provider error emitted by the process manager (e.g. `session_not_found`
	 * reported via stderr or structured error event that never reached ordinary stdout data).
	 */
	agentError?: {
		type: string;
		message: string;
	};
}
