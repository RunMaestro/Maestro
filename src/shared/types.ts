// Shared type definitions for Maestro CLI and Electron app
// These types are used by both the CLI tool and the renderer process

// Re-export agent ID constants and types from the single source of truth
export { AGENT_IDS, isValidAgentId } from './agentIds';
export type { AgentId } from './agentIds';
import type { LiftedToPointer } from './maestro-lib/agents/lift-pointer';
import type { CodexTransport } from './codexTransport';
import type { AutoDriveSettings } from './autoDrive';
import type { BackgroundRequests } from './local-models/background-requests';
import type { RunOnTarget } from './local-models/run-on';
import type { TierTargets } from './modelTiers';
import type { HarnessControlMode } from './maestro-lib/providers/native-control';
import type { NativeSessionBinding } from './maestro-lib/agents/providerSwap';
import type { AutoRunProgrammeRecord } from './autoRunProgramme';
import type { CodexCyberAccessProgram } from './codexCyberAccess';

/**
 * Union type of all valid agent IDs.
 * Derived from AGENT_IDS - the single source of truth in agentIds.ts.
 */
export type ToolType = import('./agentIds').AgentId;

/**
 * ThinkingMode controls how AI reasoning/thinking content is displayed.
 *
 * - 'off': Thinking is suppressed (parsers do not append `source: 'thinking'`
 *   or `source: 'tool'` log entries in the first place).
 * - 'on' (temporary): Thinking and tool-execution cells are visible while the
 *   agent is busy. Two clearing points apply:
 *     1. Inline: when a new assistant `stdout`/`stderr` chunk arrives, prior
 *        `thinking`/`tool` log entries are dropped (see
 *        `useBatchedSessionUpdates.ts`).
 *     2. On exit: when the agent process exits, any remaining `thinking`/
 *        `tool` log entries are dropped (see `useAgentListeners.ts`
 *        → `cleanupExitedTabLogs`).
 * - 'sticky' (pinned): Thinking and tool cells persist across BOTH of the
 *   above clearing points so the user can review reasoning indefinitely.
 *
 * **Provider contract:** Any agent parser that surfaces reasoning or tool
 * activity MUST tag its renderer log entries with `source: 'thinking'` or
 * `source: 'tool'`. The clearing logic keys off `log.source` alone, so new
 * agent integrations inherit consistent behavior automatically.
 */
export type ThinkingMode = 'off' | 'on' | 'sticky';

/**
 * Cycle order for the thinking chip, shared by the composer's toggle and
 * `maestro-cli tab thinking <tab-id> cycle`. One list so a click and a CLI
 * cycle can never disagree about what comes next.
 */
export const THINKING_MODES: readonly ThinkingMode[] = ['off', 'on', 'sticky'];

/** The mode one step along {@link THINKING_MODES}; treats `undefined` as `'off'`. */
export function nextThinkingMode(mode: ThinkingMode | undefined): ThinkingMode {
	const index = THINKING_MODES.indexOf(mode ?? 'off');
	return THINKING_MODES[(index + 1) % THINKING_MODES.length];
}

/** Narrow an unknown value to a {@link ThinkingMode}, or `undefined` if it isn't one. */
export function asThinkingMode(value: unknown): ThinkingMode | undefined {
	return THINKING_MODES.includes(value as ThinkingMode) ? (value as ThinkingMode) : undefined;
}

/**
 * The exit clearing point of {@link ThinkingMode}: what a tab's transcript keeps once its turn
 * ends. 'sticky' keeps `thinking` entries; 'on' and 'off' drop them. Tool calls (`source: 'tool'`)
 * are retained independently of `ThinkingMode` (their visibility is a pure render switch via
 * `showToolCalls`), each one settled (`settleOpenToolCalls()`). One rule for the desktop's exit
 * cleanup (`cleanupExitedTabLogs()`), Stop (`turnInterrupt.ts`), and a headless host's turn record
 * (`buildTurnTranscript()`). Returns `logs` itself when nothing changes.
 */
export function logsKeptAtTurnEnd<T extends { source: string }>(logs: T[], mode: unknown): T[] {
	const settled = settleOpenToolCalls(logs);
	if (mode === 'sticky') return settled;
	const kept = settled.filter((log) => log.source !== 'thinking');
	return kept.length === settled.length ? settled : kept;
}

/**
 * `logs` with every tool call still marked running closed as interrupted: its turn is over, so no
 * result can come. A turn that ends without one (Stop pressed on another client, a crash, a quit)
 * otherwise leaves a row that says "Running" for good, on every client and after a reload. A
 * result that does arrive later replaces the mark. Returns `logs` itself when none is open.
 */
export function settleOpenToolCalls<T extends { source: string }>(logs: T[]): T[] {
	let settled: T[] | undefined;
	logs.forEach((log, i) => {
		if (log.source !== 'tool') return;
		const { metadata } = log as { metadata?: { toolState?: { status?: unknown } } };
		if (metadata?.toolState?.status !== 'running') return;
		settled ??= logs.slice();
		settled[i] = {
			...log,
			metadata: {
				...metadata,
				toolState: { ...metadata.toolState, status: 'failed', interrupted: true },
			},
		};
	});
	return settled ?? logs;
}

/**
 * The mid-turn clearing points of {@link ThinkingMode}: what a turn that is still running shows.
 * 'off' shows no `thinking` entry (the desktop drops the chunk, `useAgentThinkingListener`); once
 * answer text arrived, 'on' and 'off' drop `thinking` entries from before it (the inline clear
 * point of `useBatchedSessionUpdates`); 'sticky' keeps them all. Tool entries are retained
 * regardless of thinking mode so `showToolCalls` stays independent of `showThinking`.
 * Returns `logs` itself when nothing is dropped.
 */
export function logsShownMidTurn<T extends { source: string }>(logs: T[], mode: unknown): T[] {
	if (mode === 'sticky') return logs;
	const showsThinking = !!mode && mode !== 'off';
	let answerAt = -1;
	for (let i = logs.length - 1; i >= 0; i--) {
		if (logs[i].source === 'stdout') {
			answerAt = i;
			break;
		}
	}
	const kept = logs.filter((log, i) => {
		if (log.source !== 'thinking') return true;
		if (i < answerAt) return false;
		return showsThinking;
	});
	return kept.length === logs.length ? logs : kept;
}

/**
 * Capability flags that determine what features are available for each agent.
 *
 * This is the single canonical definition. All other AgentCapabilities types
 * across the codebase must import from here to avoid drift and type-shadowing
 * bugs.
 */
export interface AgentCapabilities {
	/** Agent supports resuming existing sessions (e.g., --resume flag) */
	supportsResume: boolean;

	/** Agent supports read-only/plan mode (e.g., --permission-mode plan) */
	supportsReadOnlyMode: boolean;

	/**
	 * Agent supports the `standard` permission mode with a working live
	 * permission relay (interactive allow/deny). Optional: only set true for
	 * agents whose relay is implemented and verified (currently Claude Code).
	 * When false/undefined, the UI hides `standard` from the permission toggle
	 * rather than expose a non-functional option (it would abort/auto-deny).
	 */
	supportsStandardPermissionMode?: boolean;

	/** Agent outputs JSON-formatted responses (for parsing) */
	supportsJsonOutput: boolean;

	/** Agent provides a session ID for conversation continuity */
	supportsSessionId: boolean;

	/** Agent can accept image inputs (screenshots, diagrams, etc.) */
	supportsImageInput: boolean;

	/** Agent can accept image inputs when resuming an existing session */
	supportsImageInputOnResume: boolean;

	/** Agent supports slash commands (e.g., /help, /compact) */
	supportsSlashCommands: boolean;

	/** Agent stores session history in a discoverable location */
	supportsSessionStorage: boolean;

	/** Agent provides cost/pricing information */
	supportsCostTracking: boolean;

	/** Agent provides token usage statistics */
	supportsUsageStats: boolean;

	/** Agent supports batch/headless mode (non-interactive) */
	supportsBatchMode: boolean;

	/** Agent requires a prompt to start (no eager spawn on session creation) */
	requiresPromptToStart: boolean;

	/** Agent streams responses in real-time */
	supportsStreaming: boolean;

	/** Agent provides distinct "result" messages when done */
	supportsResultMessages: boolean;

	/** Agent supports selecting different models (e.g., --model flag) */
	supportsModelSelection: boolean;

	/** Agent supports --input-format stream-json for image input via stdin */
	supportsStreamJsonInput: boolean;

	/**
	 * Agent's CLI reads the prompt from stdin when it is not passed as an
	 * argument. Windows spawns deliver the prompt over stdin instead of argv to
	 * stay under the ~32K CreateProcess command-line limit, which only works for
	 * CLIs that actually read stdin. An agent that accepts the prompt solely as a
	 * positional argument (Oh My Pi) would otherwise start with no prompt at all,
	 * emit its session line, and exit 0 without ever calling the model.
	 * False keeps the prompt in argv on every platform.
	 */
	supportsPromptViaStdin: boolean;

	/** Agent emits streaming thinking/reasoning content that can be displayed */
	supportsThinkingDisplay: boolean;

	/** Agent can receive merged context from other sessions/tabs */
	supportsContextMerge: boolean;

	/** Agent can export its context for transfer to other sessions/agents */
	supportsContextExport: boolean;

	/** Agent supports inline wizard structured output conversations */
	supportsWizard: boolean;

	/** Agent can serve as a group chat moderator */
	supportsGroupChatModeration: boolean;

	/** Agent uses JSON line (JSONL) output format in CLI batch mode */
	usesJsonLineOutput: boolean;

	/** Agent uses a combined input+output context window (vs separate limits) */
	usesCombinedContextWindow: boolean;

	/** Agent supports --append-system-prompt for separate system prompt delivery */
	supportsAppendSystemPrompt: boolean;

	/**
	 * Agent maintains a persistent memory store on disk that Maestro can browse
	 * and edit in the Memory Viewer. Claude Code keeps one per project
	 * (`~/.claude/projects/<path>/memory/`), Codex one per account
	 * (`$CODEX_HOME/memories/`). Layouts live in `src/main/memory-manager.ts`.
	 */
	supportsProjectMemory: boolean;

	/**
	 * Agent's CLI can grant access to directories outside the working directory
	 * (e.g. `--add-dir`), so Maestro's Additional Directories are enforced by the
	 * provider rather than by instructions alone.
	 *
	 * When true, the definition MUST also supply `additionalDirArgs` - the
	 * completeness test fails otherwise. When false, the grants still reach the
	 * agent through the `{{ADDITIONAL_DIRECTORIES}}` block in the system prompt;
	 * they're just advisory. See `src/shared/additionalDirectories.ts`.
	 */
	supportsAdditionalDirectories: boolean;

	/**
	 * Where this agent's token speed (input and output tokens per second, per
	 * model API call) is measured from. Every agent MUST declare it, so a new
	 * harness cannot ship without deciding how its throughput is read.
	 *
	 * - `'transcript'`: its on-disk transcript times each call (Claude Code,
	 *   Codex). The live stream is used only when the agent runs on an SSH host,
	 *   whose transcript Maestro cannot read, and only if its parser implements
	 *   `extractCallTiming`.
	 * - `'stream'`: its live JSON stream marks each call; the parser implements
	 *   `AgentOutputParser.extractCallTiming` and the main process times calls
	 *   as the events arrive. Recorded from the day it ships, local or SSH.
	 * - `'none'`: the provider reports no per-call usage (only per-turn totals,
	 *   or nothing). Say why next to the value.
	 *
	 * See `TokenSpeedMeasurement` and PROVIDER-SUPPORT.md "Token speed".
	 */
	tokenSpeedMeasurement: TokenSpeedMeasurement;

	/**
	 * How images should be handled on resume when -i flag is not available.
	 * 'prompt-embed': Save images to temp files and embed file paths in the prompt text.
	 * undefined: Use default image handling (or no special resume handling needed).
	 */
	imageResumeMode?: 'prompt-embed';
}

/** Where an agent's per-call token speed comes from (see `AgentCapabilities.tokenSpeedMeasurement`). */
export type TokenSpeedMeasurement = 'transcript' | 'stream' | 'none';

/**
 * Default capabilities - safe defaults for unknown agents.
 * All capabilities disabled by default (conservative approach).
 */
export const DEFAULT_CAPABILITIES: AgentCapabilities = {
	supportsResume: false,
	supportsReadOnlyMode: false,
	supportsJsonOutput: false,
	supportsSessionId: false,
	supportsImageInput: false,
	supportsImageInputOnResume: false,
	supportsSlashCommands: false,
	supportsSessionStorage: false,
	supportsCostTracking: false,
	supportsUsageStats: false,
	supportsBatchMode: false,
	requiresPromptToStart: false,
	supportsStreaming: false,
	supportsResultMessages: false,
	supportsModelSelection: false,
	supportsStreamJsonInput: false,
	supportsPromptViaStdin: false,
	supportsThinkingDisplay: false,
	supportsContextMerge: false,
	supportsContextExport: false,
	supportsWizard: false,
	supportsGroupChatModeration: false,
	usesJsonLineOutput: false,
	usesCombinedContextWindow: false,
	supportsAppendSystemPrompt: false,
	supportsProjectMemory: false,
	supportsAdditionalDirectories: false,
	tokenSpeedMeasurement: 'none',
};

/**
 * Group Settings: the values a new agent created in a group starts with.
 *
 * COPY-AT-CREATE. These are seed values for the create-agent form and nothing
 * else: they are stamped into the form when an agent is created in the group
 * and never read again. No spawn, launch plan or `resolveAgentEnvironment()`
 * call reads them, moving an agent between groups changes nothing about it,
 * and a later edit reaches an existing agent only through an explicit publish,
 * which writes into that agent's own record.
 *
 * Every field is optional, and an absent field means "no opinion, use the
 * Maestro default". The fields are the agent's own (`SessionInfo`), under the
 * same names and types, so a default is copied or published key for key. They
 * are flat, for one provider: the provider settings belong to `toolType`, and
 * a default with no `toolType` carries only the fields every provider reads.
 * Never here: `name`, `id`, `groupId`, or any runtime state.
 */
export type GroupAgentDefaults = Partial<
	Pick<
		SessionInfo,
		// General
		| 'projectRoot'
		| 'additionalDirectories'
		| 'newSessionMessage'
		| 'nudgeMessage'
		| 'autoDrive'
		// Provider
		| 'toolType'
		| 'customPath'
		| 'customArgs'
		| 'customModel'
		| 'customEffort'
		| 'customContextWindow'
		| 'enableMaestroP'
		| 'maestroPMode'
		| 'maestroPPath'
		| 'codexTransport'
		| 'retryOnAvailabilityErrors'
		| 'retryOnTokenExhaustion'
		| 'codexAutoResetOnExhaustion'
		// Models
		| 'runOn'
		| 'tierTargets'
		| 'backgroundRequests'
		| 'systemOneOptOut'
		| 'gatewayUrl'
		| 'tokenProxyMode'
		// Environment
		| 'customEnvVars'
		| 'customEnvVarsDisabled'
		// Peers
		| 'peerAgents'
		| 'groupPeerAccess'
		| 'worktreePeerAccess'
		| 'allPeerAccess'
		// SSH
		| 'sessionSshRemoteConfig'
	>
>;

// Session group
export interface Group {
	id: string;
	name: string;
	emoji: string;
	kind?: 'user' | 'worktree';
	icon?: string;
	color?: string;
	parentGroupId?: string;
	collapsed: boolean;
	/**
	 * Hand-picked text for the badge drawn beside this group's bookmarked agents,
	 * in place of the automatic abbreviation of `name`. Display-only: it is a
	 * property of the group, not a default, so it is never copied into a new
	 * agent and never published to an existing one.
	 */
	shortLabel?: string;
	/** Seed values copied into the create-agent form for a new agent in this group. */
	defaults?: GroupAgentDefaults;
	/**
	 * Prompts the group runs when an agent joins it (Onboarding) and before one
	 * leaves it (Offboarding). Unlike `defaults`, these are read at the moment of
	 * the event, never copied into an agent. See `src/shared/groupLifecycle.ts`.
	 */
	lifecycle?: import('./groupLifecycle').GroupLifecycle;
	/**
	 * The Group Lead: the member agent that is this group's gateway in the org
	 * structure (`src/shared/groupLead.ts`). Honored only while that agent is a
	 * member; absent means the group has no lead. A property of the group, like
	 * `shortLabel`: never copied into an agent, never published.
	 */
	leadAgentId?: string;
	/**
	 * Parked out of the Left Bar. A middle ground between keeping a group on
	 * screen and deleting it: hiding SUPPRESSES the group from the list, it
	 * never restricts access, so the agents inside stay reachable through
	 * search, the Cmd+O switcher, and every other surface. Optional because
	 * every group written before this field existed reads back as visible.
	 */
	hidden?: boolean;
}

export function isWorktreeGroup(group: Group): boolean {
	return group.kind === 'worktree' || group.emoji === '🌳';
}

/**
 * The group whose Group Settings an agent reaches: its own. A worktree group
 * has none, because create-worktree makes its agents by copying the parent and
 * never opens the create form the defaults fill.
 */
export function groupWithSettings<G extends Group>(
	agent: { groupId?: string } | null | undefined,
	groups: readonly G[]
): G | undefined {
	const group = agent?.groupId ? groups.find((g) => g.id === agent.groupId) : undefined;
	return group && !isWorktreeGroup(group) ? group : undefined;
}

/**
 * Cli activity attached to a Session when the CLI is running a playbook on
 * that session. Single source of truth for both the renderer's Session type
 * (`renderer/types/index.ts`) and the main-process persistence diff
 * comparator (`main/ipc/handlers/persistence.ts:cliActivityChanged`).
 *
 * Producer: `useCliActivityMonitoring` in
 * `renderer/hooks/remote/useCliActivityMonitoring.ts`. If a new field is added
 * here, the comparator must compare it too - TypeScript will flag the omission
 * because both sites depend on this exact shape.
 */
export interface SessionCliActivity {
	playbookId: string;
	playbookName: string;
	startedAt: number;
}

// Simplified session interface for CLI (subset of full Session)
export interface SessionInfo {
	id: string;
	groupId?: string;
	name: string;
	toolType: ToolType;
	cwd: string;
	projectRoot: string;
	/** The agent's original working directory, persisted by the desktop app. Older records may lack it. */
	fullPath?: string;
	autoRunFolderPath?: string;
	/** Extra directories granted beyond the working directory (prompt-level grants). */
	additionalDirectories?: AdditionalDirectory[];
	/** The Additional Directory the Files panel is browsing (see src/shared/fileTreeRoot.ts). */
	fileTreeRoot?: string;
	/**
	 * Peer Agents: the stored sources of the agents this one may reach on its
	 * own (explicit rows and the derived grants listed in `PEER_GRANT_FIELDS`). The roster
	 * is resolved from them at prompt-build time by `resolvePeerRosterForPrompt`
	 * (see `shared/peerAgents.ts`); the desktop `Session` documents each field.
	 */
	peerAgents?: PeerAgent[];
	/** This agent's specialty, advertised in other agents' peer rosters. */
	peerDescription?: string;
	groupPeerAccess?: PeerAccess;
	worktreePeerAccess?: PeerAccess;
	allPeerAccess?: PeerAccess;
	/** Set on a worktree child: the id of the parent agent. Read by the worktree family grant. */
	parentSessionId?: string;
	/**
	 * Per-agent worktree settings (Worktree Directory, watcher, setup script).
	 * Set on parent agents from the Git menu's Configure Worktrees dialog.
	 */
	worktreeConfig?: SessionWorktreeConfig;
	/** Left Bar bookmark - pins the agent to the Bookmarks section at the top. */
	bookmarked?: boolean;
	/** Studio session kind: omitted or `'agent'` = long-lasting configured agent; `'conversation'` = lightweight project thread. */
	sessionKind?: 'agent' | 'conversation';
	/** Browser tabs load through the machine the agent runs on. Unset means on; only `false` is stored. */
	remoteBrowserTunnel?: boolean;
	/** Timestamp (ms) when a lightweight thread was archived (hidden from active lists, reversible). */
	archivedAt?: number;
	/** The pinned Pianola manager agent; its system prompt gets the Pianola role section. */
	isPianola?: boolean;
	/** Per-session model override (wins over agent-level `model` config option). */
	customModel?: string;
	/** Per-session effort/reasoning override (wins over agent-level config). */
	customEffort?: string;
	/** Per-session extra CLI args appended to the spawn. Space-separated, shell-quote aware. */
	customArgs?: string;
	/** Per-session env vars merged over agent-level customEnvVars and agent defaults. */
	customEnvVars?: Record<string, string>;
	/**
	 * Env vars the user switched OFF in the agent editor. Same shape as
	 * `customEnvVars`, but deliberately kept OUT of it so no spawn path has to
	 * filter: a parked var is invisible to every consumer of the effective
	 * environment. The editor is the only reader - it lists these so a variable
	 * can be turned back on without retyping its value.
	 */
	customEnvVarsDisabled?: Record<string, string>;
	/**
	 * Local Models gateway: an HTTP proxy this agent's provider traffic goes
	 * through, set at launch as the provider's base-URL variable unless the
	 * agent's own vars already set it (see `shared/local-models/gateway.ts`).
	 */
	gatewayUrl?: string;
	/**
	 * How the Maestro token proxy carries this agent's requests, when
	 * `gatewayUrl` points at it. Absent means `passthrough`; the third mode,
	 * `off`, is the gateway not pointing at the proxy at all (see
	 * `resolveTokenProxyMode` in `shared/local-models/token-proxy.ts`).
	 */
	tokenProxyMode?: 'passthrough' | 'compress' | 'compress-early';
	/**
	 * Retrieval: gives this agent's model the `retrieve_compressed_original`
	 * tool, so it can ask the token proxy for the lines a compressed tool result
	 * left out. Absent means on; false turns it off. It has effect only while `tokenProxyMode` is
	 * `compress` or `compress-early`, and it is cleared with the mode (see
	 * `OFF_TOKEN_PROXY_FIELDS` in `shared/local-models/token-proxy.ts`).
	 */
	tokenProxyRetrieval?: boolean;
	/**
	 * Model source: where this agent's model runs. Absent (or `provider`) is the
	 * provider's own cloud model; a `source` target points the same harness at a
	 * model on a Local Models source, resolved at launch by `resolveRunOnLaunch`
	 * (see `shared/local-models/run-on.ts`). A source target means the gateway
	 * above does not apply.
	 */
	runOn?: RunOnTarget;
	/**
	 * Tier targets: where a turn that asks for a model tier (`low`, `medium`,
	 * `high`) launches for this agent. Each is a provider model or a model
	 * source. An absent tier means "Harness default": it follows the
	 * `harnessTierDefaults` setting, then the built-in table. Resolved at launch
	 * by `resolveTierTarget` (see `shared/modelTiers.ts`).
	 */
	tierTargets?: TierTargets;
	/**
	 * Background requests: where the Maestro token proxy sends this agent's side
	 * requests (the ones its CLI makes on the provider's small model), when
	 * `gatewayUrl` points at the proxy. Absent means every request goes to the
	 * provider. Read per request by the proxy (see
	 * `shared/local-models/background-requests.ts`).
	 */
	backgroundRequests?: BackgroundRequests;
	/**
	 * System One opt-out: true switches `maestro-cli s1` off for this agent while
	 * it stays on for the others. Absent means the agent follows "Let agents use
	 * System One". Read by `isSystemOneOptedOut` (see
	 * `shared/local-models/system-one-agent.ts`).
	 */
	systemOneOptOut?: boolean;
	/**
	 * Secret env var NAMES this agent needs but whose values are never stored:
	 * written by bundle import from the bundle's `env.required`. The CLI and
	 * Cue resolve each one at launch from `$CREDENTIALS_DIRECTORY/<NAME>`,
	 * `/run/secrets/<NAME>` or the environment (`src/shared/serverSecrets.ts`)
	 * and hand it to this agent alone. The desktop carries the field unchanged
	 * and never reads it; bundle export writes it back into `env.required`.
	 */
	requiredSecrets?: string[];
	/**
	 * Live project files the agent's provider does not load by itself, chiefly
	 * Claude's project memory for a Codex agent. Written by a provider switch and
	 * named in the prompt of a local launch; the paths are this machine's.
	 */
	projectKnowledge?: import('./maestro-lib/translation/types').ProjectKnowledge;
	/** Prefixed to the first message of every new session (not shown in chat). */
	newSessionMessage?: string;
	/** Appended to every message sent to the agent (not shown in chat). */
	nudgeMessage?: string;
	/** What a model answers when a turn ends, and which model. Absent means off. */
	autoDrive?: AutoDriveSettings;
	/** Per-session override of the agent binary path. */
	customPath?: string;
	/** Per-session context window size in tokens. */
	customContextWindow?: number;
	/** Claude token-source opt-in: drives the maestro-p TUI (Max quota) when on. */
	enableMaestroP?: boolean;
	/** Refines {@link enableMaestroP}: 'interactive' = always TUI, 'dynamic' = TUI then API fallback. */
	maestroPMode?: 'interactive' | 'dynamic';
	/** Per-session override of the maestro-p binary path. */
	maestroPPath?: string;
	/**
	 * Codex transport preference: `'app-server'` (default when absent) runs interactive
	 * chat turns (locally or over SSH) on `codex app-server` so reasoning streams and
	 * turns can be steered mid-turn; `'exec'` explicitly opts out to `codex exec`.
	 * Resolve with `resolveCodexTransport` in shared/codexTransport.
	 */
	codexTransport?: CodexTransport;
	/** Optional native protocol control mode. Absent means the current transport. */
	harnessControlMode?: HarnessControlMode;
	/**
	 * Agent Resilience: auto-resend the failed prompt on transient upstream
	 * availability errors (Overloaded / 529 / 5xx / throttling) using exponential
	 * backoff (30s→30m). Defaults ON - treat `undefined` as enabled via
	 * {@link resilienceEnabled}. Set explicitly `false` to opt out.
	 */
	retryOnAvailabilityErrors?: boolean;
	/**
	 * Agent Resilience: auto-resend the failed prompt when the plan quota is
	 * exhausted (usage/quota limit). Waits until the parsed reset time, or 1h if
	 * unknown, then retries hourly. Defaults ON - treat `undefined` as enabled
	 * via {@link resilienceEnabled}. Set explicitly `false` to opt out.
	 */
	retryOnTokenExhaustion?: boolean;
	/**
	 * Codex only: spend a rate-limit reset credit automatically when this agent
	 * hits a plan-quota wall, instead of waiting for the window to reopen.
	 * Defaults OFF - credits are finite and irreversible, so unattended spending
	 * is opt-in. See `shouldAutoSpendCredit` in shared/codexResetCredits.
	 */
	codexAutoResetOnExhaustion?: boolean;
	/**
	 * Codex only: renew this agent's login while it sits idle, so it does not end.
	 * Defaults ON: only `false` is stored. See `codexKeepAliveEnabled` in
	 * shared/codexKeepAlive.
	 */
	codexKeepAlive?: boolean;
	/**
	 * Codex only: the Cyber access program (Daybreak) every turn requests, sent
	 * as `--cyber-access-program`. Unset is Off (server default). Only some
	 * models accept a program; see shared/codexCyberAccess.
	 */
	cyberAccessProgram?: CodexCyberAccessProgram;
	/** Per-session SSH remote config - when enabled, CLI spawns via SSH. */
	sessionSshRemoteConfig?: AgentSshRemoteConfig;
	/** Runtime SSH target persisted by older desktop agents. */
	sshRemoteId?: string;
	/**
	 * Federation: local pointer to an agent on a host. Station rows also carry their stable
	 * SSH remote ID here. Read it
	 * through `readLiftedTo()` / `liftedSendRefusal()` in `src/shared/maestro-lib/agents/lift-pointer.ts`.
	 */
	liftedTo?: LiftedToPointer;
	/** Federation: the host's copy a move back left behind. Read it through `readLeftOnHost()`. */
	leftOnHost?: LiftedToPointer;
	/** Federation, on a host: the id of the agent this record was lifted from (`planAgentImport()`). */
	liftedFromAgentId?: string;
}

/**
 * A reported USD amount. Tick strings are canonical nonnegative decimal integers
 * at 10^10 ticks/USD, validated BEFORE numeric coercion. Never reconstruct them
 * from an unsafe JS number. `costUsd` is a display approximation when ticks exist.
 * Strings keep exact amounts JSON-safe across IPC, persistence and web clients.
 */
export type UsageCostAmount =
	| { costUsd: number; costUsdTicks?: string }
	| { costUsd?: number; costUsdTicks: string };

/**
 * Completeness of a cost observation.
 * Exact runtime ticks still have source `runtime-stream`, not provider billing
 * authority. An exact zero requires explicit complete provider cost evidence.
 */
export type UsageCost =
	| { status: 'unknown'; reason?: string }
	| ({ status: 'exact' } & UsageCostAmount)
	| { status: 'partial'; costUsd?: number; costUsdTicks?: string; reason?: string }
	| {
			status: 'estimated';
			costUsd: number;
			model: string;
			pricingRevision: string;
			completeness: 'complete' | 'partial' | 'unknown';
	  };

/** Model/child detail uses the same disjoint buckets as the shared totals. */
export interface UsageBreakdown extends Partial<
	Pick<
		UsageStats,
		| 'inputTokens'
		| 'outputTokens'
		| 'cacheReadInputTokens'
		| 'cacheCreationInputTokens'
		| 'reasoningTokens'
	>
> {
	model?: string;
	callCount?: number;
	mainAgentRounds?: number;
	completeness: 'complete' | 'partial' | 'unknown';
	cost: UsageCost;
}

/** Where a usage figure was read: a gateway's meter, the provider's billing record, this host's own stream, nowhere. */
export type UsageSourceKind = 'gateway' | 'provider-billing' | 'runtime-stream' | 'none';

/** Whether cached input tokens were counted inside `inputTokens` (OpenAI) or beside it (Anthropic). */
export type CacheReadCounting = 'beside-input' | 'inside-input' | 'unknown';

/**
 * Accounting facts carried unchanged at the parsed/shared usage boundary.
 * Optional on legacy events; absence means unspecified, never complete/free.
 * Context occupancy stays in `absoluteUsage`, separate from all spend scopes.
 */
export interface UsageAccounting {
	source: UsageSourceKind;
	/** Provider selected by the executing host, independent of later agent/provider swaps. */
	providerId?: string;
	/** Producer protocol route (for example native-headless or acp), not policy qualification. */
	route?: string;
	scope: 'response' | 'turn' | 'process-session' | 'native-session' | 'child';
	/** A snapshot replaces its scope's prior observations; it is not another delta. */
	reporting: 'delta' | 'snapshot';
	/** Opaque account/host scope; native session IDs alone need not be globally unique. */
	scopeId?: string;
	providerSessionId?: string;
	/** Process-session totals reset on a new process, including after resume. */
	processGeneration?: string;
	turnId?: string;
	requestId?: string | number;
	responseId?: string;
	/** Final for this scope only. Final does not imply complete usage or success. */
	final?: boolean;
	/**
	 * Describe the accompanying top-level input bucket. Native uncached input uses
	 * beside-input for both; raw ACP full input uses inside-input for both. After
	 * normalization both become beside-input. Never subtract a cache bucket twice.
	 */
	cacheReadCounting: CacheReadCounting;
	cacheCreationCounting: CacheReadCounting;
	completeness: 'complete' | 'partial' | 'unknown';
	cost: UsageCost;
	/** An optional estimate must not overwrite a known partial reported ledger. */
	estimatedCost?: Extract<UsageCost, { status: 'estimated' }>;
	/** Whether the parent's totals already include completed or still-running children. */
	childInclusion: 'excluded' | 'completed' | 'all' | 'unknown';
	childCompleteness: 'complete' | 'partial' | 'unknown';
	callCount?: number;
	mainAgentRounds?: number;
	/** Detail of the same totals, not additional amounts to sum into them. */
	models?: Array<UsageBreakdown & { model: string }>;
	children?: Array<
		UsageBreakdown & {
			providerSessionId?: string;
			parentToolUseId?: string;
			status: 'running' | 'completed' | 'cancelled' | 'failed' | 'unknown';
			includedInParent: boolean | 'unknown';
			models?: Array<UsageBreakdown & { model: string }>;
		}
	>;
}

// Usage statistics from AI agent CLI (Claude Code, Codex, etc.)
export interface UsageStats {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	/**
	 * The part of `cacheCreationInputTokens` the provider counted inside its input
	 * and Maestro took out of `inputTokens` (Codex, Copilot). Kept on the record, because a
	 * total can span providers. Read through `reportedInputTokens()`; add up with
	 * `sumInputCacheWrites()`.
	 */
	inputCacheWriteTokens?: number;
	/** Legacy numeric projection; consult accounting.cost before treating zero as free. */
	totalCostUsd: number;
	accounting?: UsageAccounting;
	contextWindow: number;
	/**
	 * True when `contextWindow` is an authoritative, runtime-resolved value (the
	 * model's real window discovered from the provider's own catalog) rather than
	 * a static per-agent default/fallback. Consumers use this to let the real
	 * window win over the agent-level configured fallback while still honoring an
	 * explicit per-session override. Set by providers whose window is model-
	 * dependent and reported per turn (currently Oh My Pi); undefined otherwise.
	 */
	contextWindowResolved?: boolean;
	/**
	 * The model whose window `contextWindow` describes, for providers whose window
	 * is model-dependent (currently Oh My Pi). Consumers that preserve a resolved
	 * window across an unresolved delta (see `mergeContextWindow`) scope that
	 * preservation to the SAME model so a mid-session model switch to a model that
	 * is absent from the primed catalog can't leave the gauge stuck on the previous
	 * model's window. Undefined for providers with a single static window.
	 */
	contextWindowModel?: string;
	/**
	 * True when this usage event exists ONLY to correct a previously emitted
	 * context window (Oh My Pi's catalog primed after the first turn's fallback
	 * usage was already emitted - see `pushResolvedOmpContextWindow`). The token
	 * and cost fields are a REPLAY of that already-counted turn, so accumulating
	 * consumers must NOT add them again: update the context window and leave every
	 * token/cost total untouched. Undefined for ordinary per-turn usage events.
	 */
	contextWindowCorrectionOnly?: boolean;
	/**
	 * Monotonic sequence number stamped by main's context-timeline capture log
	 * (`src/main/process-listeners/context-timeline-log.ts`) as the event goes
	 * out on `process:usage`. The renderer records it on the Context Timeline
	 * point it builds, so a renderer that later hydrates from the main-side log
	 * can dedup hydrated captures against live ones exactly. Undefined for usage
	 * events that never passed through that listener (unit tests, replays).
	 */
	captureSeq?: number;
	/**
	 * Reasoning/thinking tokens (separate from outputTokens)
	 * Some models like OpenAI o3/o4-mini report reasoning tokens separately.
	 * These are already included in outputTokens but tracked separately for UI display.
	 */
	reasoningTokens?: number;
	/**
	 * Absolute context-occupancy snapshot for the turn, set by providers whose
	 * top-level fields above are NOT occupancy. Two sources today:
	 *
	 * - Codex: its CLI reports the thread's running total, which counts the resent
	 *   conversation once per model call. The snapshot is the LAST call's usage,
	 *   read from the session log (see `readCodexLastCallUsage`). Undefined for an
	 *   agent on an SSH host, whose log is not on this machine.
	 * - Claude Code: its result message sums every internal API call of the turn,
	 *   so the top-level fields are token SPEND and a tool-heavy turn can exceed
	 *   the window entirely. Its parser attaches the LAST internal call's usage
	 *   here, which is real occupancy (a single call's input is what was
	 *   physically sent to the model). Note `outputTokens` in that case is the
	 *   last call's output, not the turn's - occupancy consumers read the input
	 *   side.
	 *
	 * Consumers that plot context occupancy (the Context Timeline inspector, the
	 * context gauge) read from here when present and fall back to the top-level
	 * fields otherwise. Undefined for providers whose top-level fields are already
	 * absolute for the current turn (Copilot, OpenCode).
	 */
	absoluteUsage?: {
		inputTokens: number;
		outputTokens: number;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
		inputCacheWriteTokens?: number;
		reasoningTokens: number;
	};
}

/**
 * Tokens one internal API call spent that no earlier event of its turn
 * reported (`process:call-usage`). A live progress signal for tokens per
 * second, never a usage report: the turn's `UsageStats` still counts the whole
 * turn, these included. Only claude-code sends it today.
 */
export interface CallUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
}

/**
 * History entry types for the History panel.
 *
 * - `USER`  - an interactive turn the user typed themselves.
 * - `AUTO`  - an Auto Run (playbook / goal) task the engine dispatched.
 * - `CUE`   - a turn triggered by a Cue subscription.
 * - `AGENT` - an ordinary message proxied in from ANOTHER agent (a cross-agent
 *   `@mention` consult). It is a normal turn, not automation: the only thing
 *   that differs from `USER` is who typed it. Consults were originally logged as
 *   `AUTO`, which made them render as Auto Run tasks and inflated the Auto Run
 *   counts; `normalizeHistoryEntryType` in `shared/history.ts` re-maps those
 *   legacy entries on read.
 *
 * Adding a member here? `ALL_HISTORY_ENTRY_TYPES` (shared/history.ts) is the
 * single list every filter/validator iterates - update it, not a local copy.
 */
export type HistoryEntryType = 'AUTO' | 'USER' | 'CUE' | 'AGENT' | 'RELAY';

export interface HistoryEntry {
	id: string;
	type: HistoryEntryType;
	timestamp: number;
	summary: string;
	fullResponse?: string;
	agentSessionId?: string;
	/** Native provider captured when this History entry was recorded. */
	provider?: ToolType;
	/** Observed native ownership for this turn; absent legacy scope remains unknown. */
	nativeSessionBinding?: NativeSessionBinding;
	sessionName?: string;
	projectPath: string;
	sessionId?: string;
	contextUsage?: number;
	usageStats?: UsageStats;
	success?: boolean;
	elapsedTimeMs?: number;
	completedTaskCount?: number;
	cueTriggerName?: string;
	cueEventType?: string;
	cueSourceSession?: string;
	/**
	 * Cross-agent attribution: the display name of the agent that consulted this
	 * one via an `@mention`. Set on the history entry the TARGET agent keeps so it
	 * "remembers who consulted it" (mirrors GroupChatHistoryEntry.participantName).
	 */
	sourceAgentName?: string;
	/** Hostname of the machine that created this entry (for shared history) */
	hostname?: string;
	/** Web Login account that sent the turn (username). Absent for turns typed at the desktop. */
	userName?: string;
	/** Display name of the Web Login account named by {@link userName}. */
	userDisplayName?: string;
	/**
	 * Which AI tab the turn ran in. Carried so the main process can look up the
	 * account that STARTED the turn (`resolveTurnActor`) - the entry is written
	 * by the desktop renderer's exit listener, where no acting user is in scope.
	 * Not the provider session id; that is `agentSessionId`.
	 */
	tabId?: string;
	/**
	 * Claude-only, per-turn: which interface spent the quota for this turn.
	 * `interactive` = maestro-p TUI (Max plan), `api` = `claude --print` (per-token).
	 * Captured per entry because a Dynamic-mode agent flips between the two across turns.
	 */
	tokenSource?: 'interactive' | 'api';
	/**
	 * Claude-only, per-turn: why the token source was chosen. `auto` = user/usage
	 * selected, `limit` = forced API fallback because the Max plan quota was exhausted.
	 */
	tokenSourceReason?: 'auto' | 'limit';
	/**
	 * Present when this row STANDS FOR many Cue runs instead of one - the
	 * collapsed form the History panel draws while `groupCueEntries` is on.
	 *
	 * The row itself is still the group's NEWEST run, byte-identical to the
	 * ungrouped entry, so every existing consumer (detail modal, keyboard
	 * navigation, the activity graph) keeps working on it unchanged and only
	 * the row renderer has to know about the collapse. A group of exactly one
	 * run carries no `cueGroup` at all: there is nothing to collapse, and "1
	 * run" is a worse row than the run itself.
	 */
	cueGroup?: CueHistoryGroupSummary;
	/**
	 * Set on an Auto Run's final summary entry: the run's acts (one per document,
	 * or one per goal pass), for the printed programme. See `autoRunProgramme.ts`.
	 */
	autoRunProgramme?: AutoRunProgrammeRecord;
}

/**
 * A run of Cue rows the History panel collapses into one line, e.g.
 * "Pedsidian-Command-Bus - 1,382 runs, last 6:54 PM, 3 failed".
 *
 * Grouped at the PIPELINE level, so the `-chain-N` / `-fanin` steps that one
 * pipeline emits share a row instead of each claiming their own.
 *
 * `latestEntry` is the newest run, shaped exactly as the ungrouped read path
 * would have shaped it. That is what lets a group of ONE render as an ordinary
 * History row rather than as a group with a "1 run" badge.
 */
export interface CueHistoryGroup extends CueHistoryGroupSummary {
	/** `timestamp` of the newest run - what the row's time reads. */
	lastRunAtMs: number;
	/** The newest run, as a normal History row. */
	latestEntry: HistoryEntry;
}

/**
 * The part of a {@link CueHistoryGroup} a rendered row needs: what the group is
 * called and how much it is standing in for.
 *
 * Split out because the row the History panel receives IS the group's newest
 * run (see `HistoryEntry.cueGroup`), so the summary travels attached to that
 * entry while `latestEntry` would be a self-reference.
 */
export interface CueHistoryGroupSummary {
	/** Stable identity for the group. Equal to {@link label}. */
	key: string;
	/** Pipeline name when the runs carry lineage, else the base trigger name. */
	label: string;
	/** Runs collapsed into this row, including silent failures. */
	runCount: number;
	/** Runs that did not complete cleanly. Zero means the row shows no failures. */
	failureCount: number;
}

// Document entry within a playbook
export interface PlaybookDocumentEntry {
	filename: string;
	resetOnCompletion: boolean;
}

// Controls whether each Auto Run agent invocation processes a single task or the
// whole document. Resolves `{{TASK_SELECTION_BLOCK}}` inside the autorun prompt.
// Omitted on legacy playbooks → treated as 'task' (the historical behavior).
export type TaskSelectionMode = 'task' | 'document';

/** Whether an untyped value (a manifest field, a YAML key) is a {@link TaskSelectionMode}. */
export function isTaskSelectionMode(value: unknown): value is TaskSelectionMode {
	return value === 'task' || value === 'document';
}

// A saved Playbook configuration
export interface Playbook {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	documents: PlaybookDocumentEntry[];
	loopEnabled: boolean;
	maxLoops?: number | null;
	prompt: string;
	taskSelectionMode?: TaskSelectionMode;
	worktreeSettings?: {
		branchNameTemplate: string;
		createPROnCompletion: boolean;
		prTargetBranch?: string;
	};
}

/**
 * Playbook status file contract (`.maestro/STATUS.json`).
 *
 * A running playbook / Auto Run can write this file to surface rich execution
 * context to the Maestro UI. The main process watches for the file and pushes
 * its contents to the renderer, which displays them in the Auto Run progress
 * panel. Every field is optional so partial writes still render usefully.
 *
 * This is the single canonical declaration of the shape. The preload bridge,
 * renderer types, and ambient `global.d.ts` all reference this type rather than
 * redeclaring it.
 */
export interface PlaybookStatus {
	/** Current feature or work item identifier (e.g. "F-13") */
	feature?: string;
	/** Current phase of the playbook (e.g. "IMPLEMENT", "VERIFY", "SPECIFY") */
	phase?: string;
	/** Human-readable summary of current progress */
	summary?: string;
	/** Test results from the current phase */
	tests?: {
		pass: number;
		fail: number;
	};
	/** Relative path to a relevant artifact file */
	artifact?: string;
}

// Document entry in the batch run queue (runtime version with IDs)
export interface BatchDocumentEntry {
	id: string;
	filename: string;
	resetOnCompletion: boolean;
	isDuplicate: boolean;
	isMissing?: boolean;
}

/**
 * An extra directory an agent may touch beyond its working directory.
 *
 * Enforcement is prompt-level: the grants are rendered into the Maestro system
 * prompt as {{ADDITIONAL_DIRECTORIES}} and the agent is instructed to honor
 * them. Nothing sandboxes the agent process, so a grant is a statement of
 * intent, not a hard boundary.
 *
 * `read` and `write` are independent - a directory can be read-only (reference
 * material), write-only (a drop box the agent should never read back), or both.
 * An entry with neither flag set is inert and is omitted from the prompt.
 *
 * `description` is an optional hint the Conductor can attach to explain what the
 * directory is for or how the agent should use it. When present it is rendered
 * into the {{ADDITIONAL_DIRECTORIES}} prompt block alongside the access rule.
 */
export interface AdditionalDirectory {
	path: string;
	read: boolean;
	write: boolean;
	description?: string;
}

/** Read/write access bits, shared by explicit peer rows and derived grants. */
export interface PeerAccess {
	/** May CONSULT this peer: ask a question, get an answer back. */
	read: boolean;
	/** May DELEGATE to this peer: put work into their live tab. */
	write: boolean;
}

/**
 * One explicit peer row. Stores the peer's session id, never its name: names
 * change and agents get deleted, so the display name is resolved at render time.
 *
 * A row with neither bit set is an explicit EXCLUSION - it overrides any group or
 * worktree grant that would otherwise cover this peer. This differs from
 * AdditionalDirectory, where a row with neither toggle is merely inert.
 */
export interface PeerAgent extends PeerAccess {
	sessionId: string;
	/** Optional Conductor hint on when this peer is worth consulting. */
	description?: string;
}

// Git worktree configuration for Auto Run
export interface WorktreeConfig {
	enabled: boolean;
	path: string;
	branchName: string;
	createPROnCompletion: boolean;
	prTargetBranch: string;
	/** Custom GitHub CLI binary used for this run's pull request. */
	ghPath?: string;
}

// Per-agent worktree settings, stored on parent sessions as `worktreeConfig`.
// Distinct from `WorktreeConfig` above, which describes a single batch run's
// worktree. Shared because three readers must agree on where worktrees go:
// the desktop's create-worktree flow, the CLI's `list agents` / `show agent`
// output, and the {{WORKTREE_BASE_PATH}} line in every agent's system prompt.
export interface SessionWorktreeConfig {
	/** Directory where worktrees are created. */
	basePath: string;
	/** Whether to watch it for worktrees created outside Maestro (chokidar). */
	watchEnabled: boolean;
	/**
	 * Shell command run inside each newly created worktree (copy .env files,
	 * run setup.sh, install deps). Blank/undefined disables it.
	 */
	setupScript?: string;
}

// Target specification for dispatching Auto Run to a worktree agent
export interface WorktreeRunTarget {
	mode: 'existing-open' | 'existing-closed' | 'create-new';
	sessionId?: string;
	worktreePath?: string;
	baseBranch?: string;
	newBranchName?: string;
	createPROnCompletion: boolean;
	/** Set the worktree up without its info and success notices. Errors still show. */
	quiet?: boolean;
}

// Configuration for starting a batch run
export interface BatchRunConfig {
	documents: BatchDocumentEntry[];
	prompt: string;
	/** Playbook the run was launched from, when one was loaded: titles the run's programme. */
	playbookName?: string;
	loopEnabled: boolean;
	maxLoops?: number | null;
	taskSelectionMode?: TaskSelectionMode;
	worktree?: WorktreeConfig;
	worktreeTarget?: WorktreeRunTarget;
	/** Per-run overrides; never change the session's interactive settings. */
	model?: string;
	effort?: string;
	/**
	 * Where this run's model runs, in place of the agent's own model source:
	 * a model on a Local Models source, or `provider` to run a source-backed
	 * agent on its provider's model (`model` then names it). Absent: the
	 * agent's own target. A document's tier hint still wins for its tasks.
	 */
	runOn?: RunOnTarget;
	ignoreModelHints?: boolean;
	/** Missing auto-resume fields use resolveAutoResumePolicy's defaults. */
	autoResumeOnError?: boolean;
	autoResumeAfterMin?: number;
	maxAutoResumes?: number;
	/** Presence selects goal-driven rather than document/task-driven mode. */
	goalConfig?: import('./goalDriven/types').GoalRunConfig;
	/**
	 * Set only when this launch CONTINUES a run the app quit in the middle of
	 * (an update restart): the first pass starts at this document and loop pass
	 * instead of the top. Never set by a launch modal. See autorunRestartResume.ts.
	 */
	resumeFrom?: import('./autorunRestartResume').AutoRunResumePoint;
	/**
	 * Set only on a launch that continues a run the app quit in the middle of,
	 * document or goal: the active time already spent, the checked-task count it
	 * is measured from, and the Usage Dashboard row to keep recording into, so
	 * the quit leaves no seam in the run's clock or its longest-run record. Never
	 * set by a launch modal.
	 */
	carryOver?: import('./autorunRestartResume').AutoRunCarryOver;
	/**
	 * Set only on a launch a Cue `action: autorun` run made: that Cue run's id.
	 * The run reports it back when it ends, so its `autorun.completed` event
	 * continues the chain of the run that started it. Never set by a launch modal.
	 */
	cueRunId?: string;
}

// ============================================================================
// Agent Configuration Options
// ============================================================================

/**
 * Configuration option for agent-specific settings (checkboxes, text, number, select).
 */
export interface AgentConfigOption {
	key: string;
	type: 'checkbox' | 'text' | 'number' | 'select';
	label: string;
	description: string;
	default: any;
	options?: string[];
	dynamic?: boolean; // If true, options are fetched at runtime via agents:getConfigOptions IPC
	/** Display text per select option value; a value without an entry shows as itself. */
	optionLabels?: Record<string, string>;
}

/** Selected values only, never a resolved process environment. */
export interface AgentDiscoverySelection {
	/** Required for discovery; absence means the UI has not selected a workspace yet. */
	cwd?: string;
	customPath?: string;
	/** An explicit empty record replaces the provider environment. Blanks unset keys. */
	customEnvVars?: Record<string, string>;
	model?: string;
	effort?: string;
	sessionSshRemoteConfig?: AgentSshRemoteConfig;
	/** Observed host identity for an existing remote agent. */
	sshRemoteId?: string;
}

/** Serializable input to model/config discovery. The host reads all other layers. */
export interface AgentDiscoveryRequest {
	providerId: string;
	forceRefresh?: boolean;
	context:
		| {
				kind: 'agent';
				sessionId: string;
				/** Optional current tab/run selections, above the stored agent defaults. */
				model?: string;
				effort?: string;
		  }
		| (AgentDiscoverySelection & { kind: 'draft' | 'provider-settings' });
}

export interface AgentDiscoveryResult {
	status: 'discovered' | 'unavailable' | 'configured-fallback';
	/** Includes the configured value when present; omission is never proof of invalidity. */
	options: string[];
	configuredValue?: string;
	/** Fixed diagnostics only: no environment, account paths, cache keys or native errors. */
	reason?:
		| 'missing-context'
		| 'invalid-context'
		| 'remote-unresolved'
		| 'remote-unqualified'
		| 'executable-context-unavailable'
		| 'metadata-unavailable'
		| 'discovery-unavailable';
}

// Agent configuration (serializable subset shared across processes)
export interface AgentConfig {
	id: string;
	name: string;
	binaryName?: string;
	command?: string;
	args?: string[];
	available: boolean;
	path?: string;
	customPath?: string;
	/**
	 * Every detected installation path for this agent's binary, in priority
	 * order. Only populated when detection finds more than one, so the UI can
	 * offer a chooser (e.g. an nvm-managed `codex` alongside a
	 * `codex-multi-auth-codex` wrapper).
	 */
	allPaths?: string[];
	requiresPty?: boolean;
	hidden?: boolean;
	configOptions?: AgentConfigOption[];
	capabilities?: AgentCapabilities;
	yoloModeArgs?: string[];
	fullAccessArgs?: string[]; // Same as yoloModeArgs - preferred name. Args added in 'full' permission mode.
	readOnlyCliEnforced?: boolean;
	/** The provider's output does not say when a tool ran, so a turn without one proves nothing. */
	toolCallsUnreported?: boolean;
	/**
	 * Name of a companion desktop app or tool detected locally when the CLI
	 * binary itself is not yet installed (e.g. "Claude Desktop", "Google Antigravity").
	 */
	detectedApp?: string;
	/**
	 * Verified platform install command for this agent's CLI when it is missing
	 * locally (sourced strictly from `shared/agentInstall.ts`).
	 */
	installCommand?: string;
	/**
	 * Latest persisted capability snapshot for this agent in the requested
	 * environment (local or per-SSH-remote). Attached by the IPC handlers
	 * after stripping non-serializable agent fields. May be absent on first
	 * boot before any detection has run.
	 */
	snapshot?: import('./agentCapabilities').AgentCapabilitiesSnapshot;
}

/** Result returned by `agents:installCli` after running a provider CLI installer. */
export interface AgentCliInstallResult {
	success: boolean;
	agentId: string;
	agents: AgentConfig[];
	path?: string | null;
	output?: string;
	error?: string;
}

// ============================================================================
// Agent Error Handling Types
// ============================================================================

/**
 * Types of errors that agents can encounter.
 * Used to determine appropriate recovery actions and UI display.
 */
export type AgentErrorType =
	| 'auth_expired' // API key invalid, token expired, login required
	| 'token_exhaustion' // Context window full, max tokens reached
	| 'rate_limited' // Too many requests, quota exceeded
	| 'network_error' // Connection failed, timeout
	| 'agent_crashed' // Process exited unexpectedly
	| 'agent_not_installed' // Provider CLI not found on PATH, or its runtime (Node) missing
	| 'permission_denied' // Agent lacks required permissions
	| 'session_not_found' // Session was deleted or doesn't exist
	| 'hitl_gate' // Playbook reached a human-in-the-loop review marker
	| 'unknown'; // Unrecognized error

/**
 * Structured error information from an AI agent.
 * Contains details needed for error display and recovery.
 */
export interface AgentError {
	/** The category of error */
	type: AgentErrorType;

	/**
	 * `host-supervision`: set only when the host supervisor terminates the turn; overrides a
	 * successful process exit. `host-link`: a hosted turn drawn ended here because the link to its
	 * Federation host was lost; it clears when the host reports again.
	 */
	source?: 'host-supervision' | 'host-link';

	/** Human-readable error message for display */
	message: string;

	/** Whether the error can be recovered from (vs. requiring user intervention) */
	recoverable: boolean;

	/** The agent that encountered the error (e.g., 'claude-code', 'opencode') */
	agentId: string;

	/** The session ID where the error occurred (if applicable) */
	sessionId?: string;

	/**
	 * Stable UUID of the SSH remote this error fired against, when the
	 * spawning session was an SSH-backed session. Used by listeners (notably
	 * `capabilitySnapshots.markAuthRequired`) so that per-remote status pills
	 * flip independently of the local snapshot. Absent on local-spawn errors.
	 */
	sshRemoteId?: string;

	/** Timestamp when the error occurred */
	timestamp: number;

	/** Original error data for debugging (stderr, exit code, etc.) */
	raw?: {
		/** The program that ran, without its arguments: those carry the message and settings. */
		command?: string;
		exitCode?: number;
		stderr?: string;
		stdout?: string;
		errorLine?: string;
	};

	/** Parsed JSON error details (if the error contains structured JSON) */
	parsedJson?: unknown;

	/**
	 * The last screen of a terminal UI the agent ran in (maestro-p's
	 * `last_screen`), already cleaned by `formatFailureScreen()`. Evidence for
	 * the error modal only: never part of `message`, never shown inline, never
	 * read to classify the error.
	 */
	failureScreen?: string;

	/**
	 * For limit/credit/rate-limit errors: epoch ms when the provider window is
	 * expected to reopen. Used by auto-resume to schedule the next probe. May be
	 * undefined when the reset time is unknown (probe on the fixed interval instead).
	 */
	limitResetAt?: number;

	/**
	 * Number of resume attempts made for this paused agent so far. Used for
	 * backoff and to enforce the give-up window after repeated limits.
	 */
	resumeAttemptCount?: number;

	/**
	 * Epoch ms marking when auto-resume first observed this limit pause. The
	 * coordinator stamps it once (seeded from `timestamp`, the moment the limit
	 * fired) and never overwrites it while the pause persists. Phase 4's give-up
	 * decision is time-based off this stamp and the `autoResumeGiveUpDays`
	 * setting, NOT a raw attempt count.
	 */
	limitPausedAt?: number;

	/**
	 * Set when Maestro itself ended the turn because something outside the
	 * provider cut it off. `'system-sleep'`: the turn's connection died while
	 * the machine slept and it never resumed (see
	 * `src/main/process-manager/wake-stall-guard.ts`). The work the turn already
	 * did is still in the provider session, so a resend asks the agent to
	 * continue rather than start over.
	 */
	interruption?: 'system-sleep';
}

/**
 * True when an agent error is a provider "limit pause" - a token/API/credit or
 * rate limit the agent can resume from once the window reopens. Both
 * `rate_limited` and `token_exhaustion` count (some providers surface credit
 * exhaustion as the latter). Single source of truth so every call site (error
 * listener, goal runner, auto-resume coordinator) agrees on what to pause on.
 */
export function isLimitError(err: AgentError): boolean {
	return err.type === 'rate_limited' || err.type === 'token_exhaustion';
}

/**
 * Recovery action for an agent error.
 * Provides both the action metadata and the action function.
 */
export interface AgentErrorRecovery {
	/** The error type this recovery addresses */
	type: AgentErrorType;

	/** Button label for the recovery action (e.g., "Re-authenticate", "Start New Session") */
	label: string;

	/** Description of what the recovery action will do */
	description?: string;

	/** Whether this is the recommended/primary action */
	primary?: boolean;

	/** Icon identifier for the action button (optional) */
	icon?: string;
}

// ============================================================================
// Power Management Types
// ============================================================================

/**
 * Status information for the power management system.
 * Returned by power:getStatus IPC handler.
 */
export interface PowerStatus {
	/** Whether sleep prevention is enabled by user preference */
	enabled: boolean;
	/** Whether we are currently blocking sleep (enabled AND have active reasons) */
	blocking: boolean;
	/** List of active reasons for blocking (e.g., "session:abc123", "autorun:batch1") */
	reasons: string[];
	/** Current platform */
	platform: 'darwin' | 'win32' | 'linux';
}

// ============================================================================
// Marketplace Types (re-exported from marketplace-types.ts)
// ============================================================================

export type {
	MarketplaceManifest,
	MarketplacePlaybook,
	MarketplaceDocument,
	MarketplaceCache,
	MarketplaceDocumentContent,
	MarketplaceErrorType,
	MarketplaceError,
	GetManifestResponse,
	GetDocumentResponse,
	GetReadmeResponse,
	ImportPlaybookResponse,
	MarketplaceErrorResponse,
} from './marketplace-types';

export {
	MarketplaceFetchError,
	MarketplaceCacheError,
	MarketplaceImportError,
} from './marketplace-types';

// ============================================================================
// SSH Remote Execution Types
// ============================================================================

/**
 * Configuration for an SSH remote host where agents can be executed.
 * Supports key-based authentication only (no password auth).
 *
 * When useSshConfig is true, the host field becomes the SSH config Host pattern
 * (e.g., "dev-server" from ~/.ssh/config), and username/privateKeyPath can be
 * omitted as they're inherited from the SSH config file.
 */
export interface SshRemoteConfig {
	/** Unique identifier for this remote configuration */
	id: string;

	/** Display name for UI */
	name: string;

	/**
	 * SSH server hostname or IP address.
	 * When useSshConfig is true, this is the Host pattern from ~/.ssh/config
	 * (e.g., "dev-server" instead of "192.168.1.100").
	 */
	host: string;

	/** SSH server port (default: 22). Optional when using SSH config. */
	port: number;

	/**
	 * SSH username. Optional when useSshConfig is true and the SSH config
	 * provides the User directive.
	 */
	username: string;

	/**
	 * Path to private key file. Optional when useSshConfig is true and the
	 * SSH config provides the IdentityFile directive.
	 */
	privateKeyPath: string;

	/** Environment variables to set on remote */
	remoteEnv?: Record<string, string>;

	/**
	 * Environment variables the user switched OFF: same shape as `remoteEnv`,
	 * kept so the value survives without reaching the remote. Nothing but the
	 * editor reads it - see `src/shared/parkedRecords.ts`.
	 */
	remoteEnvDisabled?: Record<string, string>;

	/**
	 * Extra `ssh -o KEY=VALUE` options for this remote, merged over Maestro's
	 * defaults by `resolveSshOptions()` in `src/shared/sshOptions.ts`.
	 *
	 * This is how an exotic transport is expressed without a field per
	 * transport: a `ProxyCommand` through tailcat / cloudflared / Teleport, a
	 * `ProxyJump` bastion, or simply a `ConnectTimeout` longer than the default
	 * 10s that a tunnel needs to finish its handshake. It is also the only way
	 * to change one of Maestro's defaults, since a command-line `-o` outranks
	 * anything in `~/.ssh/config`.
	 *
	 * `RequestTTY` is reserved: it is derived per command from whether the
	 * remote agent speaks stream-json, so pinning it per host corrupts the
	 * stream. Overrides for it are rejected on write and ignored on read.
	 */
	sshOptions?: Record<string, string>;

	/**
	 * SSH options the user switched OFF, same shape as `sshOptions`. Being in
	 * `sshOptions` is exactly the same statement as being live, so this record
	 * is never merged into a resolved option set: it exists so a `ProxyCommand`
	 * can be turned off for a while without the user having to keep the string
	 * somewhere else to paste back.
	 */
	sshOptionsDisabled?: Record<string, string>;

	/**
	 * Host path at which this remote's filesystem root is also visible locally
	 * (`\\wsl.localhost\Ubuntu` for a WSL distro, an SMB or sshfs mount). Lets
	 * host-side readers such as Cue open an agent's remote project root.
	 */
	hostMountRoot?: string;

	/** Enable this remote configuration */
	enabled: boolean;

	/**
	 * When true, use the host field as an SSH config Host pattern.
	 * Connection settings (User, IdentityFile, Port, HostName) will be
	 * inherited from ~/.ssh/config. Explicit settings here override config.
	 */
	useSshConfig?: boolean;

	/**
	 * Reference to the SSH config host pattern this was imported from.
	 * Used for display purposes to show where the config came from.
	 */
	sshConfigHost?: string;

	/**
	 * Federation for this remote. Federation is opportunistic: absent (or true)
	 * means Maestro looks for a `maestro-cli host` on the remote, one remote at a
	 * time, and mirrors its agents when one runs. `false` opts the remote out:
	 * Maestro never probes it for a host. See `isFederationRemote()`.
	 */
	federation?: boolean;

	/**
	 * "Keep turns running when the connection drops". When true, an agent's
	 * turn on this remote runs under a supervisor that outlives the ssh
	 * channel, and Maestro reattaches to it after a lost link. Absent or false
	 * (the default): every byte on the wire and every file on the remote is as
	 * before. See `src/shared/maestro-lib/control/ssh-durable-turn.ts`.
	 */
	keepTurnsOnDisconnect?: boolean;
}

/**
 * Result of testing an SSH remote connection.
 */
export interface SshRemoteTestResult {
	/** Whether the connection test succeeded */
	success: boolean;

	/** Error message if test failed */
	error?: string;

	/** Remote host info (hostname, agent version, etc.) */
	remoteInfo?: {
		hostname: string;
		agentVersion?: string;
	};

	/**
	 * A recognized, fixable cause when `success` is false.
	 *
	 * `error` always carries the same information as prose so callers with no
	 * UI (the CLI, a log line) stay correct; this is the structured form the
	 * Settings panel renders as a headline plus a copyable fix command.
	 */
	remediation?: import('./sshRemoteShell').SshRemoteRemediation;
}

/**
 * Agent-level SSH remote configuration.
 * Allows overriding the global default SSH remote for specific agents.
 */
export interface AgentSshRemoteConfig {
	/** Use SSH remote for this agent */
	enabled: boolean;

	/** Remote config ID to use (references SshRemoteConfig.id) */
	remoteId: string | null;

	/** Override working directory for this agent */
	workingDirOverride?: string;

	/** Sync history entries to .maestro/history/ on the remote host (opt-in, default: false) */
	syncHistory?: boolean;

	/**
	 * Mirror every new history entry for this agent to
	 * <projectRoot>/.maestro/history/history-<hostname>.jsonl on *this* machine's
	 * local filesystem. Meant for agents that run here locally but are controlled
	 * by another Maestro instance over SSH - the controller reads the project's
	 * `.maestro/history/` dir and sees entries generated on this side.
	 * Independent of `enabled` / `syncHistory`.
	 */
	shareHistoryToProjectDir?: boolean;
}

// ============================================================================
// Deep Link Types
// ============================================================================

/**
 * Parsed deep link from a maestro:// URL.
 * Used by both main process (URL parsing) and renderer (navigation dispatch).
 */
export interface ParsedDeepLink {
	/** The type of navigation action */
	action: 'focus' | 'session' | 'group' | 'file' | 'run';
	/** Maestro session ID (for action: 'session' and 'file') */
	sessionId?: string;
	/** Tab ID within the session (for action: 'session') */
	tabId?: string;
	/** Group ID (for action: 'group') */
	groupId?: string;
	/** Absolute filesystem path (for action: 'file') */
	filePath?: string;
	/** 1-based line number within the file (for action: 'file', optional) */
	line?: number;
	/**
	 * Prompt Link token (for action: 'run'). Handled entirely in the main
	 * process; a 'run' link is never forwarded to the renderer.
	 */
	token?: string;
}

// ============================================================================
// Global Agent Statistics Types
// ============================================================================

/**
 * How much of a stats cost total is backed by reported cost evidence.
 * `complete`: every counted session reported an exact cost. `partial`: some
 * amount is known but at least one session's cost is partial or unknown, so the
 * total is a floor. `unknown`: sessions were counted but none reported a cost,
 * which is never the same as a free (zero) total. Independent of
 * `GlobalAgentStats.isComplete`, which only says the calculation finished.
 */
export type StatsCostCoverage = 'complete' | 'partial' | 'unknown';

/**
 * Per-provider statistics breakdown
 */
export interface ProviderStats {
	sessions: number;
	messages: number;
	inputTokens: number;
	outputTokens: number;
	/** Legacy numeric projection; read `costCoverage` before treating it as a full total. */
	costUsd: number;
	hasCostData: boolean;
	/**
	 * Present for providers whose stored history carries its own cost observation
	 * (Grok's `usage.json` ledger). Absent on providers whose cost is derived by
	 * the legacy rule (`hasCostData` alone decides), so older payloads still read.
	 */
	costCoverage?: StatsCostCoverage;
	/** Exact amount in 10^10 ticks per USD when every summed amount was tick-exact. */
	costUsdTicks?: string;
}

/**
 * Global stats aggregated from all providers.
 * Used by AboutModal and AgentSessions handlers.
 */
export interface GlobalAgentStats {
	totalSessions: number;
	totalMessages: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheCreationTokens: number;
	/** Total cost in USD - only includes providers that support cost tracking */
	totalCostUsd: number;
	/** Whether any provider contributed cost data */
	hasCostData: boolean;
	totalSizeBytes: number;
	/**
	 * Whether stats calculation is complete (used for progressive updates). Says
	 * nothing about cost evidence: a finished calculation can still hold a
	 * partial or unknown cost, which `costCoverage` reports.
	 */
	isComplete: boolean;
	/**
	 * Coverage of `totalCostUsd` across the providers that report one
	 * (`ProviderStats.costCoverage`). Absent when no counted provider reports
	 * coverage, in which case the legacy `hasCostData` reading applies.
	 */
	costCoverage?: StatsCostCoverage;
	/** Per-provider breakdown */
	byProvider: Record<string, ProviderStats>;
	/**
	 * The first use of Maestro on this computer (ms). The totals leave out
	 * conversations last active before it, so both describe the same period.
	 */
	firstUsedMs?: number;
	/** Where the counted conversations come from (`LifetimeUsageSource`). */
	bySource?: Partial<Record<LifetimeUsageSource, { sessions: number; costUsd: number }>>;
	/** Agents on other computers the totals leave out or hold only in part. */
	uncounted?: LifetimeUncounted;
}

/**
 * Where a lifetime conversation was counted: from a transcript on this computer,
 * recovered from an older per-project cache after its transcript was deleted, or
 * on another computer (an SSH or hosted agent's). `estimated` is not counted
 * conversations: the Claude usage Claude Code's own counters hold above them in
 * months whose transcripts are gone (`claude-usage-counters.ts`).
 */
export type LifetimeUsageSource = 'local' | 'recovered' | 'remote' | 'estimated';

/** The agents on other computers a lifetime total cannot fully vouch for, by name. */
export interface LifetimeUncounted {
	/** Never counted: their computer has not answered, and no earlier count is kept. */
	notCounted: string[];
	/** Their computer did not answer now: their last known numbers are in the totals. */
	lastKnown: string[];
	/** Still being asked for the first time. */
	pending: string[];
}

// ============================================================================
// Shell & Directory Types (shared across preload boundary)
// ============================================================================

/**
 * Detected shell information for terminal sessions.
 */
export interface ShellInfo {
	id: string;
	name: string;
	available: boolean;
	path?: string;
}

/**
 * Directory entry for filesystem browsing.
 */
export interface DirectoryEntry {
	name: string;
	isDirectory: boolean;
	isFile: boolean;
	isSymlink?: boolean;
	path: string;
}

/** The answer of `fs:watchRemoteCopy`: where the copy is, and whether it saves back. */
export interface RemoteCopyWatchResult {
	/** The copy's path on this machine. */
	path: string;
	/** False when the copy is not watched, so a change saved in it stays here. */
	savesBack: boolean;
	/** Why it does not save back, in words for the user (set when `savesBack` is false). */
	reason?: string;
}

/**
 * Update status from electron-updater (serializable subset for IPC).
 */
export interface UpdateStatus {
	status:
		| 'idle'
		| 'checking'
		| 'available'
		| 'not-available'
		| 'downloading'
		| 'downloaded'
		| 'error';
	info?: { version: string };
	progress?: { percent: number; bytesPerSecond: number; total: number; transferred: number };
	error?: string;
}

/** Persisted peer access, shared with the native roster resolver. */
export interface PeerAccess {
	read: boolean;
	write: boolean;
}
export interface PeerAgent extends PeerAccess {
	sessionId: string;
	description?: string;
}
