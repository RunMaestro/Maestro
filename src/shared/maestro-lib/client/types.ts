import type { AutoDrivePatch } from '../../autoDrive';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowRun,
} from '../../group-chat-workflow-types';
import type { ChatShellCommandRequest, ChatShellRun } from '../../chatShellCommands';
import type { AdditionalDirectory } from '../../types';
import type { ClosedTabSummary, ClosedTabTarget } from '../../closedTabCommands';
import type { PianolaDispatchReceipt } from '../../pianola/pianola-dispatch';
/**
 * The `MaestroClient` interface: the one surface the TUI programs against.
 *
 * Types only. No runtime code and no Node imports, so an in-process
 * implementation (`createMaestroRuntime`, Phase 5) and the WebSocket one
 * (`createWsMaestroClient`, `./ws-client`) satisfy the same contract. The
 * design, the bridge mapping for every method, and the gaps the bridge leaves
 * are in `Plans/maestro-tui-client-api.md`; this file is section 4 of it.
 *
 * Rules the types encode:
 *   - transport-free: records and library types only (R1);
 *   - results, not exceptions: every method resolves to `ClientResult<T>` (R2);
 *   - records are the on-disk shapes without transcripts (R6).
 */

import type { AgentRecord, AITabRecord, GroupRecord } from '../store/records';
import type { LogEntryRecord } from '../store/transcript';
import type { TurnOutcome } from '../streaming/turn-outcome';
import type {
	AgentError,
	HistoryEntry,
	SshRemoteConfig,
	ThinkingMode,
	UsageStats,
} from '../../types';
import type { CodexTransport } from '../../codexTransport';
import type { QueueSteerResult } from '../../chatSteering';
import type { ConsultChain } from '../../consultBudget';
import type { GroupChatSteerResult } from '../../groupChatSteering';
import type { MessagePin } from '../../messagePins';
import type { SteeringCommandInput, SteeringCommandResult } from '../../autoRunSteeringCommands';
import type { PoolJob } from '../../local-models/pool';
import type { RunOnTarget } from '../../local-models/run-on';
import type { ProjectTokenUsage, ProjectTokenUsageProject } from '../../projectTokenUsage';
import type { HarnessControlMode } from '../providers/native-control';
import type { PeerAccess, PeerAgent } from '../../types';
import type { AutoRunLaunchInput, GoalRunLaunchInput } from '../autorun/launch';
import type { AutoRunRunEvent } from '../autorun/run-tracker';
import type { GroupChatCreateInput, GroupChatEvent, GroupChatRecord } from '../groupchat/chat';
import type { AgentRunRequest, ShellRunResult } from './agent-run';
import type { ExplicitHostEndpointSource } from './discovery';
import type { CrossAgentTranscriptEntry } from '../../crossAgentTypes';
import type { AgentLinkFrame } from '../../agentLinks';
import { isCodexCyberAccessProgram, type CodexCyberAccessProgram } from '../../codexCyberAccess';

// ---------------------------------------------------------------------------
// Results and errors
// ---------------------------------------------------------------------------

/** Every method resolves to one of these. Nothing throws for an expected failure. */
export type ClientResult<T> = { ok: true; value: T } | { ok: false; error: ClientError };

export type ClientErrorCode =
	/** The host cannot do this: no mapping exists yet, or the host build is too old. */
	| 'unsupported'
	/** No host is attached: none is running, or the connection is down. */
	| 'host-unavailable'
	/** The connection dropped while the call was in flight. It may or may not have been applied. */
	| 'host-lost'
	/** The host refused this client (Web Login gate, a secret from an earlier boot). */
	| 'unauthorized'
	/** The paired device credential was revoked or is not authorized for Federation. */
	| 'pairing-revoked'
	/** The host did not answer in time. It may or may not have been applied. */
	| 'timeout'
	/** The agent, tab, group, or queued item does not exist. */
	| 'not-found'
	/** The input failed validation, in the client or on the host. */
	| 'invalid'
	/** The host refused for a reason of state; `message` says which (a live process blocks a cwd move). */
	| 'rejected'
	/** The host reported a failure that fits none of the above. */
	| 'failed';

export interface ClientError {
	dispatchId?: string;
	admission?: PianolaDispatchReceipt;
	unknown?: boolean;
	code: ClientErrorCode;
	/** Safe to show a person. Never holds a token or a secret. */
	message: string;
	/** The method that failed. */
	method: ClientMethod;
	/** `agents.update` only: the fields applied before the failure. */
	appliedFields?: AgentPatchField[];
}

export type ClientMethod =
	| 'connection.discover'
	| 'connection.connect'
	| 'connection.reconnect'
	| 'connection.capabilities'
	| 'agents.list'
	| 'agents.get'
	| 'agents.create'
	| 'agents.import'
	| 'agents.update'
	| 'agents.rename'
	| 'agents.remove'
	| 'groups.list'
	| 'groups.create'
	| 'groups.rename'
	| 'groups.remove'
	| 'groups.moveAgent'
	| 'tabs.list'
	| 'tabs.create'
	| 'tabs.rename'
	| 'tabs.close'
	| 'tabs.star'
	| 'tabs.update'
	| 'tabs.transcript'
	| 'tabs.closed'
	| 'tabs.reopen'
	| 'tabs.deleteMessage'
	| 'tabs.shellCommand'
	| 'turns.send'
	| 'turns.interrupt'
	| 'turns.queue.list'
	| 'turns.queue.listAll'
	| 'turns.queue.remove'
	| 'turns.queue.setPaused'
	| 'turns.queue.merge'
	| 'turns.queue.steer'
	| 'turns.queue.edit'
	| 'turns.queue.move'
	| 'turns.queue.sendNow'
	| 'history.list'
	| 'history.remove'
	| 'usage.projectTokens'
	| 'crewMirror.getSnapshot'
	| 'inference.offer'
	| 'inference.run'
	| 'inference.cancel'
	| 'autoRun.launch'
	| 'autoRun.launchGoal'
	| 'autoRun.stop'
	| 'autoRun.resume'
	| 'autoRun.skip'
	| 'autoRun.abort'
	| 'autoRun.steer'
	| 'groupChats.list'
	| 'groupChats.get'
	| 'groupChats.create'
	| 'groupChats.send'
	| 'groupChats.steer'
	| 'groupChats.stop'
	| 'groupChats.workflow'
	| 'groupChats.rename'
	| 'groupChats.remove'
	| 'consults.ask'
	| 'consults.cancel'
	| 'settings.get'
	| 'settings.sshRemotes'
	| 'providers.list'
	| 'providers.models';

export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export type HostKind = 'desktop' | 'headless' | 'in-process';

export interface HostInfo {
	kind: HostKind;
	/** The host's process id. Absent when the host is this process. */
	pid?: number;
	/** The host build's version, when it reports one. */
	version?: string;
	/** When the host started serving, epoch ms. */
	startedAt?: number;
	/** What the status bar prints after `host: `: `desktop pid 4121`, `headless pid 812`, `this TUI`. */
	label: string;
}

export type ConnectionState =
	/** Not attached: never connected, or closed by the caller. */
	| 'idle'
	/** The first attempt is in flight. */
	| 'connecting'
	| 'connected'
	/** The host was lost; retrying with backoff. */
	| 'reconnecting'
	/** No host is running; watching for one to start. */
	| 'waiting-for-host';

export interface ConnectionApi {
	/** Is a host serving this data dir? Reads only; opens no connection. */
	discover(): Promise<ClientResult<HostInfo>>;
	/**
	 * Attach to the host. One attempt. Once it succeeds, the client keeps the
	 * connection itself (heartbeat, reconnect, resync) until `close()`.
	 */
	connect(): Promise<ClientResult<HostInfo>>;
	/** Try now instead of waiting out the backoff. */
	reconnect(): Promise<ClientResult<HostInfo>>;
	/**
	 * Detach. A call in flight ends with `host-lost`: the host may have acted on it. A call made
	 * after this ends with `host-unavailable`: nothing was sent. Safe to call twice.
	 */
	close(): Promise<void>;
	state(): ConnectionState;
	/** The attached host, or undefined while not connected. */
	host(): HostInfo | undefined;
	/**
	 * What the attached host does beyond the base protocol (`host_capabilities`). An older host
	 * that echoes the request has none. Optional: a client without it is taken to know none.
	 */
	capabilities?(): Promise<ClientResult<HostCapability[]>>;
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** Where an agent's turns run when they run over SSH. */
export interface AgentSshSettings {
	enabled: boolean;
	/** An id from `settings.sshRemotes()`, or null for none. */
	remoteId: string | null;
	workingDirOverride?: string;
}

/** AG-2 and AG-3. */
export interface AgentCreateInput {
	name: string;
	/** Provider id, e.g. `claude-code`: one `providers.list()` reports as available. */
	provider: string;
	cwd: string;
	groupId?: string;
	model?: string;
	effort?: string;
	/** A context window the person chose; recorded as user-edited. */
	contextWindow?: number;
	customPath?: string;
	customArgs?: string;
	/** Blank values (`isBlankEnvValue`) are dropped before sending: blank means unset. */
	env?: Record<string, string>;
	ssh?: AgentSshSettings;
	/** Absent means the default, `.maestro/playbooks` under `cwd`. */
	autoRunFolderPath?: string;
	nudgeMessage?: string;
	newSessionMessage?: string;
	/** Studio Left Bar kind: omitted or `'agent'` = long-lasting agent; `'conversation'` = quick project thread. */
	sessionKind?: 'agent' | 'conversation';
	/** Auto Drive on the host's own copy of the agent (`shared/autoDrive.ts`). */
	autoDrive?: AutoDrivePatch;
	/**
	 * Control Mode, as New Agent offers it. Only `'native'` is stored, and only for a provider with
	 * native control (`supportsNativeControl`); omitted or `'current'` is the default.
	 */
	harnessControlMode?: HarnessControlMode;
}

/**
 * One tab an imported agent brings with it (Federation lift): its chips, its transcript, and the
 * provider session its next turn resumes. Absent fields take the host's defaults for a new tab.
 */
export interface AgentImportTab {
	/** Kept on the host, so a queued message, a pin, or a link that names the tab still finds it. */
	id: string;
	name?: string | null;
	starred?: boolean;
	pinnedMessages?: MessagePin[];
	/**
	 * The provider session id. The SAME id on the host, so the next turn resumes the conversation
	 * from the provider's own session files, which already sit on the host.
	 */
	agentSessionId?: string | null;
	createdAt?: number;
	saveToHistory?: boolean;
	showThinking?: ThinkingMode;
	readOnlyMode?: boolean;
	model?: string;
	effort?: string;
	cyberAccessProgram?: CodexCyberAccessProgram;
	usageStats?: UsageStats;
	/** The transcript, oldest first, as the source persisted it. */
	logs: LogEntryRecord[];
}

/** A message that was waiting on the source agent. It runs on the host in the order given. */
export interface AgentImportQueuedMessage {
	/** The tab it waits for: an `id` from `AgentImportInput.tabs`. */
	tabId: string;
	text: string;
	/** Images as data URLs. */
	images?: string[];
	/**
	 * Held by the person (paused in the queue it moved from): it waits paused on the host too,
	 * until someone resumes it (`TurnInput.held`). A host older than this field queues it ready.
	 */
	held?: boolean;
	/**
	 * The choices it froze when it was queued (model, effort, read-only, save to History), so it
	 * runs on the host as it would have here (`TurnInput.overrides`). The host checks them
	 * (`normalizeTurnOverrides()`). A host older than this field runs it on the host tab's settings.
	 */
	overrides?: TurnOverrides;
	/** The computer the person sent it from (`TurnInput.originHost`). */
	originHost?: string;
}

/**
 * An agent moved onto this host from another Maestro (Federation lift). The agent runs locally on
 * the host, so `agent.ssh` is refused, and `agent.cwd` must exist here.
 */
export interface AgentImportInput {
	agent: Omit<AgentCreateInput, 'ssh'>;
	/** At least one tab, in strip order. */
	tabs: AgentImportTab[];
	/** The tab the person was looking at. Absent, or not one of `tabs`: the first tab. */
	activeTabId?: string;
	queue?: AgentImportQueuedMessage[];
	/**
	 * The id of this agent's earlier copy on the host, left there by a Move Back while the host was
	 * down. The host replaces that copy with this import in one write: its name and directory do
	 * not refuse the import. A host that does not know the field refuses on the name as before.
	 */
	replacesAgentId?: string;
	/**
	 * The id of the agent this import moves, on the machine it moves from. The host stores it on
	 * the record (`liftedFromAgentId`) and replaces a copy (`replacesAgentId`) only when that copy
	 * carries the same id and the same name: a wrong `replacesAgentId` never removes another agent.
	 */
	liftedFromAgentId?: string;
}

export interface AgentImportReceipt {
	agentId: string;
	/** How many of the queued messages the host accepted. */
	queued: number;
	/** A queued message the host could not accept, one line each. The agent itself was imported. */
	notices?: string[];
	/**
	 * Which messages of `AgentImportInput.queue` the host did not accept, by their place in it. The
	 * machine that moves the agent keeps those. A host from before this field sends only the count.
	 */
	refusedQueue?: number[];
}

/**
 * AG-4. Absent means unchanged; `null` clears the field so it inherits again.
 * `env` replaces the whole map, because it is one field on the host.
 */
export interface AgentPatch {
	name?: string;
	cwd?: string;
	/** null moves the agent to ungrouped. */
	groupId?: string | null;
	/** PS-1. The host parks every tab's provider session and the agent's overrides; nothing is dropped. */
	provider?: string;
	model?: string | null;
	effort?: string | null;
	contextWindow?: number | null;
	customPath?: string | null;
	customArgs?: string | null;
	env?: Record<string, string> | null;
	/**
	 * Goes with `env`, from a caller that could not see the host's whole map: the host keeps these
	 * vars, and every secret one `env` does not set, as they are (`withKeptEnvVars()`).
	 */
	envKeep?: string[];
	/** Merged onto the stored settings. */
	ssh?: Partial<AgentSshSettings>;
	autoRunFolderPath?: string;
	nudgeMessage?: string | null;
	newSessionMessage?: string | null;
	bookmarked?: boolean;
	/**
	 * Provenance of `contextWindow`. Setting the window marks it `user-edited` and
	 * clearing the window clears it, so this is only for a caller that states it itself.
	 */
	contextWindowSource?: string | null;
	enableMaestroP?: boolean | null;
	maestroPMode?: 'interactive' | 'dynamic' | null;
	maestroPPath?: string | null;
	/** Codex only. `exec` is the default and is stored as an unset field, as is `null`. */
	codexTransport?: CodexTransport | null;
	/** Optional native protocol mode. `current` and `null` are stored as unset. */
	harnessControlMode?: HarnessControlMode | null;
	/**
	 * Peer Agents: the explicit rows, replaced whole, naming agents by their id on THIS host.
	 * `null` clears them. A conductor sends only the rows it can name here
	 * (`splitPeerRowsForHost()`); a row for an agent on another machine stays with it.
	 */
	peerAgents?: PeerAgent[] | null;
	/** The group grant: every other agent in this agent's group on the host. `null` is off. */
	groupPeerAccess?: PeerAccess | null;
	/** The worktree grant: the worktree family on the host. `null` is off. */
	worktreePeerAccess?: PeerAccess | null;
	/** The all-agents grant: every other agent on the host. `null` is off. */
	allPeerAccess?: PeerAccess | null;
	/** How peers see this agent: its advertised specialty. */
	peerDescription?: string | null;
	/** Studio Left Bar kind. `'agent'` and `null` are stored as unset (default long-lasting agent). */
	sessionKind?: 'agent' | 'conversation' | null;
	/** Browser tabs load through the machine the agent runs on. `true` and `null` are stored as unset (on). */
	remoteBrowserTunnel?: boolean | null;
	/**
	 * Auto Drive on the host's own copy of the agent; null removes it. Only `maestro-cli` beside the
	 * host sets it: a conductor keeps its own answers and never sends them.
	 */
	autoDrive?: AutoDrivePatch | null;
	/**
	 * The run settings (`AGENT_RUN_SETTINGS`): a host without `agent-run-settings` in its
	 * capabilities is not asked, the update answers `unsupported`. A directory the host does not
	 * have is kept and left out of its launches.
	 */
	additionalDirectories?: AdditionalDirectory[] | null;
	/** Agent Resilience: retry on 529 and outages. Unset means on. */
	retryOnAvailabilityErrors?: boolean | null;
	/** Agent Resilience: retry when the quota comes back. Unset means on. */
	retryOnTokenExhaustion?: boolean | null;
	/** Codex only: spend a saved limit reset when the quota runs out. A desktop host does it. */
	codexAutoResetOnExhaustion?: boolean | null;
	/** Codex only: the agent's own program. A tab's choice is `TabPatch.cyberAccessProgram`. */
	cyberAccessProgram?: CodexCyberAccessProgram | null;
}

/** A setting of the agent. `envKeep` is not one: it says how `env` is written. */
export type AgentPatchField = Exclude<keyof AgentPatch, 'envKeep'>;

export interface AgentUpdateReceipt {
	/** The fields applied, in the order they were applied. */
	applied: AgentPatchField[];
	/** Provider swap: what the host could not park and cleared, one line each, for a notice. */
	notices?: string[];
}

export interface AgentsApi {
	/** Every agent, in host order, without transcripts. */
	list(): Promise<ClientResult<AgentRecord[]>>;
	/** One agent, read fresh from the host. An edit form opens on this. */
	get(agentId: string): Promise<ClientResult<AgentRecord>>;
	create(
		input: AgentCreateInput,
		options?: { timeoutMs?: number }
	): Promise<ClientResult<{ agentId: string }>>;
	/**
	 * Create an agent from one another Maestro hands over, with its tabs, transcripts, provider
	 * session ids, and queued messages (Federation lift). Same checks as `create`.
	 */
	import(input: AgentImportInput): Promise<ClientResult<AgentImportReceipt>>;
	update(agentId: string, patch: AgentPatch): Promise<ClientResult<AgentUpdateReceipt>>;
	/** Same as `update(agentId, { name })`. */
	rename(agentId: string, name: string): Promise<ClientResult<void>>;
	/**
	 * AG-5. Removes the agent record, its tabs, and the transcripts stored in
	 * them. Kept: the agent's History entries, the provider's own session files,
	 * and the working directory.
	 */
	remove(agentId: string): Promise<ClientResult<void>>;
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

export interface GroupCreateInput {
	name: string;
	emoji?: string;
	/** Nest under this group. One level only; the host enforces it. */
	parentGroupId?: string;
}

export interface GroupsApi {
	list(): Promise<ClientResult<GroupRecord[]>>;
	create(input: GroupCreateInput): Promise<ClientResult<{ groupId: string }>>;
	rename(groupId: string, name: string): Promise<ClientResult<void>>;
	/** GR-1. Members become ungrouped and child groups move up a level. No agent is deleted. */
	remove(groupId: string): Promise<ClientResult<void>>;
	/** GR-2. `null` moves the agent to ungrouped. */
	moveAgent(agentId: string, groupId: string | null): Promise<ClientResult<void>>;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

/** A tab's composer settings (the desktop's tab chips). Absent: unchanged. `null`: inherit. */
export interface TabPatch {
	readOnly?: boolean;
	thinking?: ThinkingMode;
	model?: string | null;
	effort?: string | null;
	/** Codex only: the tab's Daybreak choice; `null` inherits the agent's. */
	cyberAccessProgram?: CodexCyberAccessProgram | null;
	saveToHistory?: boolean;
	enterToSend?: boolean | null;
	/**
	 * The provider session the tab's next turn resumes. Set when a conversation that ran elsewhere
	 * for this tab (an inline wizard, over the SSH remote) hands its session to the tab, as a local
	 * wizard promotes its session into its tab when it ends.
	 */
	agentSessionId?: string;
	/**
	 * Context the tab's next turn carries ahead of the typed message (`pendingMergedContext`), set
	 * by Merge context, Send to Agent, and session recovery. The host prepends it to that turn's
	 * prompt and clears it, as a local send does, so the transcript shows only the typed message.
	 */
	mergedContext?: string;
	/**
	 * The tab's pinned messages, the whole list; empty when the last one goes. A host without
	 * `message-pins` in its capabilities is not asked: the update answers `unsupported`.
	 */
	pinnedMessages?: MessagePin[];
}

export interface TranscriptOptions {
	/** Only entries with a timestamp after this, epoch ms. */
	sinceMs?: number;
	/** At most this many of the newest entries. 0 returns none. */
	tail?: number;
	/** How long to wait for the read, ms. A long transcript is a large frame. */
	timeoutMs?: number;
}

export interface TabsApi {
	/** CH-1. The AI tabs a person sees, in strip order. Hidden consult tabs are left out. */
	list(agentId: string): Promise<ClientResult<AITabRecord[]>>;
	/**
	 * `opts.tabId`: the id the new tab takes, when no tab of the agent has it (a client that drew
	 * the tab while the host was not connected, R15), so nothing it keyed on the tab moves. A host
	 * that does not know the field, or finds the id taken, answers its own id.
	 */
	create(agentId: string, opts?: { tabId?: string }): Promise<ClientResult<{ tabId: string }>>;
	/** An empty name clears it, so the tab shows its session id label again. */
	rename(agentId: string, tabId: string, name: string): Promise<ClientResult<void>>;
	/** The tab moves to the host's closed-tab history. */
	close(agentId: string, tabId: string): Promise<ClientResult<void>>;
	/**
	 * The agent's closed-tab stack, newest first (what Cmd+Shift+T reopens next is index 0),
	 * bounded as a stack here is (`parseWireClosedTabs()`). A host that keeps none answers
	 * `unsupported`.
	 */
	closed?(agentId: string): Promise<ClientResult<ClosedTabSummary[]>>;
	/**
	 * Reopen one closed AI tab in the background (the host's view does not move): the newest, or the
	 * one closed as `tabId`. `wasDuplicate`: the conversation was already open, and `tabId` names
	 * that tab. A scoped target requires the exact retained tab ID and its bound native-session
	 * binding. WebSocket clients require the host to advertise `scoped-tab-reopen`.
	 */
	reopen?(
		agentId: string,
		target: ClosedTabTarget
	): Promise<ClientResult<{ tabId: string; wasDuplicate?: boolean }>>;
	star(agentId: string, tabId: string, starred: boolean): Promise<ClientResult<void>>;
	update(agentId: string, tabId: string, patch: TabPatch): Promise<ClientResult<void>>;
	/**
	 * Delete the message the person sent as transcript entry `messageId`, with the reply that
	 * followed it, from the tab and from the agent's provider session, so the agent forgets it too.
	 * The removed ids are named on the tab record (`AITabRecord.deletedEntryIds`), so every client
	 * drops them. A host that cannot answers `unsupported`.
	 */
	deleteMessage?(
		agentId: string,
		tabId: string,
		messageId: string
	): Promise<ClientResult<{ removedIds: string[] }>>;
	/**
	 * Command mode (`!`) of a tab on the host: run a command in the agent's directory there, read a
	 * run's output, or stop it. The command is the host's own process and its card is in the host's
	 * transcript, so every client sees it and no client's link ends it. A `run` whose `runId` the tab
	 * already has is answered, not started again. Refused as `unsupported`, with nothing sent, on a
	 * host without the `shell-command` capability.
	 */
	shellCommand?(
		agentId: string,
		request: Omit<ChatShellCommandRequest, 'sessionId'>
	): Promise<ClientResult<ChatShellRun>>;
	/** CH-5. The tab's transcript as the host persisted it, oldest first. */
	transcript(
		agentId: string,
		tabId: string,
		options?: TranscriptOptions
	): Promise<ClientResult<LogEntryRecord[]>>;
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

export interface TurnInput {
	/** Reconcile a prior send with the same ID; changed intent is refused. */
	dispatchId?: string;
	/**
	 * What the person typed. The host adds the system prompt, conductor
	 * profile, nudge, and template variables (CH-2).
	 */
	text: string;
	/**
	 * No person typed it (`maestro-cli dispatch`): the host leaves the agent's Nudge Message off.
	 * A host that does not know the field ignores it, and adds the nudge.
	 */
	automated?: boolean;
	/**
	 * The place in a consult chain `maestro-cli dispatch` admitted this message at. The host puts it
	 * in the turn's environment, so what the agent asks and delegates spends from the same budget. A
	 * host that does not know the field ignores it.
	 */
	consultChain?: ConsultChain;
	/** P2 (CH-8): images as data URLs. */
	images?: string[];
	/**
	 * The hostname of the machine the person sent this from. A host stamps the message's transcript
	 * entry (`LogEntryRecord.sentFrom`) and the turn's History entry with it, so every computer that
	 * shares the agent sees whose work it was (`normalizeOriginHost()`).
	 * A host that does not know the field ignores it.
	 */
	originHost?: string;
	/**
	 * The sender's own tab choices (model, effort, read-only, save to History) for this one turn.
	 * They ride on the message rather than on the host tab, because on a shared agent each person
	 * keeps their own; a queued message keeps them until it runs. A host that does not know the
	 * field ignores it, and the turn runs on the host tab's settings.
	 */
	overrides?: TurnOverrides;
	/**
	 * Queue Held: the host queues the message paused, even on an idle tab, until someone resumes
	 * it. The same `held` flag `maestro-cli dispatch --held` sends. A headless host older than this
	 * field refuses it; a newer one queues it paused, as a desktop host does.
	 */
	held?: boolean;
	/**
	 * Agent-only text this one turn's prompt carries AHEAD of `text`, joined by a `---` rule, as a
	 * local turn carries a queued item's `agentContext` (a released consult's replies). Never drawn
	 * in the transcript, which shows `text` alone. A host that does not know the field ignores it.
	 */
	agentContext?: string;
	/** Decision id when Pianola sent this turn automatically; stamped on `LogEntryRecord.byPianola`. */
	byPianola?: string;
	/**
	 * Atomic guard: admit the turn only when the tab is idle and its latest transcript entry still
	 * has this id. Used by headless host Pianola so a concurrent user message aborts the send.
	 */
	expectedLastMessageId?: string;
	/**
	 * Agent-only notes this one turn's prompt carries AFTER `text`, joined by a `---` rule, as a
	 * local turn carries its `@mention` notes (`withMentionTurnNotes()`: a consult is running, the
	 * answer is handed off). Never drawn in the transcript. A host that does not know it ignores it.
	 */
	agentNotes?: string;
	/**
	 * The id the host gives this message's transcript entry (`readTurnEntryId()`). The resend of a
	 * message the host already wrote down (a turn cut by a lost link that died with the host) names
	 * that entry, so the message stays one entry: the host writes no second one. A message drawn on
	 * the sender before it reached the host names the entry drawn there, so the host's copy stands
	 * in for it. A host that does not know the field ignores it, and writes a new entry.
	 */
	entryId?: string;
}

/** A `TurnInput.entryId` the host can take: an id of letters, digits, `-` and `_`, 1 to 128 long. */
export function readTurnEntryId(value: unknown): string | undefined {
	return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

/** A requested tab id (`TabsApi.create` `tabId`): the same shape as a `TurnInput.entryId`. */
export const readRequestedTabId = readTurnEntryId;

/** The most characters `TurnInput.agentContext` or `agentNotes` may hold, each. */
export const MAX_TURN_AGENT_TEXT_CHARS = 1_000_000;

/**
 * The agent-only text (`agentContext`, `agentNotes`) a client sent: `{ ok, value }` with a blank
 * or absent field as no value, or the reason a present field cannot be taken (not text, too long).
 * Never dropped silently: a turn without the context it was sent with answers the wrong question.
 */
export function readTurnAgentText(
	value: unknown,
	field: 'agentContext' | 'agentNotes'
): { ok: true; value?: string } | { ok: false; error: string } {
	if (value === undefined || value === null) return { ok: true };
	if (typeof value !== 'string') return { ok: false, error: `${field} must be text.` };
	if (value.length > MAX_TURN_AGENT_TEXT_CHARS) {
		return {
			ok: false,
			error: `${field} is longer than ${MAX_TURN_AGENT_TEXT_CHARS} characters.`,
		};
	}
	return value.trim() ? { ok: true, value } : { ok: true };
}

/** How a waiting item left a host's queue, as a host that names it says (`queue.changed`). */
export interface QueueExit {
	itemId: string;
	exit: 'started' | 'removed';
}

/** A turn's agent-only text (`TurnInput.agentContext`, `agentNotes`), as one value. */
export type TurnAgentText = Pick<TurnInput, 'agentContext' | 'agentNotes'>;

/**
 * What a host does beyond the base protocol, as its reply to `host_capabilities` names it. A host
 * that echoes the request (an older build) has none of them.
 * - `turn-agent-text`: it puts a turn's `agentContext` and `agentNotes` into the prompt.
 * - `import-held`: an imported agent's held queued message (`AgentImportQueuedMessage.held`)
 *   waits paused there; a host without it runs that message at once (R57).
 * - `auto-drive-mark`: it marks a message the sender's Auto Drive wrote (`TurnOverrides.autoDrive`).
 *   The limit on Auto Drive messages in a row is counted from those marks.
 * - `import-durable`: an `ok` to an import means the agent is in the host's sessions file. A desktop
 *   host without it answered from memory, and a restart there could lose the agent. A headless host
 *   has always written first.
 * - `agent-run`: it runs one unattended turn for another machine (`ConsultAskInput.agentRun`); a
 *   host without it would answer a read-only consult instead.
 * - `agent-run-images`: that turn can carry images (`AgentRunRequest.images`); a host without it
 *   would drop them.
 * - `shell-command`: it runs a shell command for a hosted agent (`TabsApi.shellCommand`, and an
 *   agent run's `shell`); a host without it would give a Cue command to the agent as a prompt.
 * - `agent-run-settings`: it stores the settings in `AGENT_RUN_SETTINGS` (additional directories,
 *   Agent Resilience, two Codex choices); a host without it drops them and still answers that they
 *   were applied.
 * - `goal-verify`: it enforces a goal run's verify command (`GoalRunLaunchInput.verifyCommand`); a
 *   host without it would drop the command and end the run on the agent's word.
 */
export type HostCapability =
	| 'turn-agent-text'
	| 'import-held'
	| 'import-durable'
	| 'scoped-tab-reopen'
	| 'auto-drive-mark'
	| 'agent-run'
	| 'agent-run-images'
	| 'shell-command'
	| 'message-pins'
	| 'agent-run-settings'
	| 'goal-verify';

/** Every capability a host of this build has: both host kinds answer `host_capabilities` with it. */
export const HOST_CAPABILITIES: readonly HostCapability[] = [
	'turn-agent-text',
	'import-held',
	'import-durable',
	'scoped-tab-reopen',
	'auto-drive-mark',
	'agent-run',
	'agent-run-images',
	'shell-command',
	'message-pins',
	'agent-run-settings',
	'goal-verify',
];

/** The capabilities a host's `host_capabilities_result` names; anything this build does not know goes. */
export function parseHostCapabilities(raw: unknown): HostCapability[] {
	if (!Array.isArray(raw)) return [];
	return HOST_CAPABILITIES.filter((capability) => raw.includes(capability));
}

/** One sender's own tab choices, applied to this one turn only; never stored on the host tab. */
export interface TurnOverrides {
	model?: string;
	effort?: string;
	/** Codex only: the sender's Daybreak choice. */
	cyberAccessProgram?: CodexCyberAccessProgram;
	readOnly?: boolean;
	saveToHistory?: boolean;
	/**
	 * The sender's Auto Drive wrote this message, not the person (`shared/autoDrive.ts`). Its entry
	 * and its queued card say so. Only sent to a host that keeps the mark (`auto-drive-mark`).
	 */
	autoDrive?: true;
}

/**
 * The overrides a client sent, keeping only the well-formed fields: a non-empty model or effort
 * (trimmed) and boolean flags. Undefined when nothing is left, so an empty object is never sent
 * or stored.
 */
export function normalizeTurnOverrides(value: unknown): TurnOverrides | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const overrides: TurnOverrides = {};
	if (typeof raw.model === 'string' && raw.model.trim()) overrides.model = raw.model.trim();
	if (typeof raw.effort === 'string' && raw.effort.trim()) overrides.effort = raw.effort.trim();
	if (isCodexCyberAccessProgram(raw.cyberAccessProgram)) {
		overrides.cyberAccessProgram = raw.cyberAccessProgram;
	}
	if (typeof raw.readOnly === 'boolean') overrides.readOnly = raw.readOnly;
	if (typeof raw.saveToHistory === 'boolean') overrides.saveToHistory = raw.saveToHistory;
	if (raw.autoDrive === true) overrides.autoDrive = true;
	return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/** A hostname a client sent, as a History label: trimmed, printable, at most 253 characters. */
export function normalizeOriginHost(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 253 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
	return trimmed;
}

export type TurnSendReceipt =
	/** The agent was idle; the turn is running now. */
	| { status: 'started' }
	/**
	 * The text was one of Maestro's own commands (`/history`, `/skills`,
	 * `parseMaestroBuiltinCommand()`), and the host ran it for the tab as its composer would. No
	 * turn started: what it writes reaches the tab's transcript.
	 */
	| { status: 'ran' }
	/**
	 * The send named a message the tab already holds with an answer after it (`TurnInput.entryId`,
	 * `userEntryAnswered()`): it ran once, so nothing ran now. The resend of a turn its sender lost
	 * track of (a cut link, a restart) reads this as "already ran". An older host never says it.
	 */
	| { status: 'answered' }
	/**
	 * The send named a message whose turn ended on an error the host retries itself (its
	 * Agent Resilience holds it, `TurnInput.entryId`): the host's own retry sends it, so
	 * nothing ran now and the sender keeps no copy of its own. An older host never says it.
	 */
	| { status: 'retrying' }
	/** The agent was busy; the message waits in the host's execution queue (CH-4). */
	| {
			status: 'queued';
			itemId: string;
			position: number;
			queueLength: number;
			dispatchId?: string;
			admission?: PianolaDispatchReceipt;
			durable?: boolean;
	  };

export interface QueuedTurn {
	itemId: string;
	tabId: string;
	queuedAt: number;
	kind: 'message' | 'command';
	/** The message, or the command line of a slash command. */
	text: string;
	/** The host paused the queue on this item. */
	paused: boolean;
	/**
	 * Whether the message runs read-only, as the sender chose it (or the tab was when it was
	 * queued). Absent: the host did not say (a host older than this field).
	 */
	readOnly?: boolean;
	/**
	 * `'sender'`: `readOnly` is the sender's own choice for this one message, and it stands in for
	 * the tab's setting. Absent: `readOnly` is only the state the host saw, so wherever the message
	 * runs later its tab decides, and a read-only value still holds (only a sender's choice may lift
	 * a tab's read-only).
	 */
	readOnlyChoice?: 'sender';
	/** The sender's save to History choice for this one message. Absent: the tab's own chip. */
	saveToHistory?: boolean;
	/** The sender's Auto Drive wrote it (`TurnOverrides.autoDrive`). */
	autoDrive?: true;
	/** The computer the person sent it from. Absent: the host did not say, or it was sent there. */
	originHost?: string;
	/**
	 * The item waits for its own tab alone (the hand-over, `handOverItem()`): it starts the moment
	 * the tab's own hold ends, so a client draws the tab busy and a Stop there ends it as it starts.
	 * False: it waits for something else (or a desktop host, which starts it in the moment the turn
	 * before ends). Absent: an older host that does not say (`hostQueueHandOver()`).
	 */
	handOver?: boolean;
	/** With `handOver`: since when it waits that way. */
	handOverSince?: number;
	/**
	 * Model and effort captured when it was queued (an absent field: the agent's default applies).
	 * Absent when the host did not say, so the card and the editor fall back to the tab's own.
	 */
	turnSettings?: QueuedTurnSettingsWire;
	/**
	 * The images it was queued with, as data URLs (the host resolves its own store refs before they
	 * leave), so the card draws the thumbnails and its editor opens with them. Absent: none.
	 */
	images?: string[];
	/**
	 * A desktop host's `queue_changed` sent no images for this item because they are the ones it
	 * sent before for it (M26): the reader keeps the images it holds for the item id
	 * (`setAgentQueue()`). Never set together with `images`.
	 */
	imagesKept?: true;
}

/**
 * A waiting message's images off the wire: data URLs only, or `undefined` when there are none. A
 * ref into another machine's image store cannot be drawn here, so anything else is dropped.
 */
export function parseQueuedTurnImages(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const images = raw.filter(
		(image): image is string => typeof image === 'string' && image.startsWith('data:image/')
	);
	return images.length > 0 ? images : undefined;
}

/** A waiting message's own model, effort and Cyber Access Program, as the queue wire carries them. */
export interface QueuedTurnSettingsWire {
	model?: string;
	effort?: string;
	/**
	 * Codex Cyber Access Program in force when the item was queued. `null` means
	 * none was set (Codex follows config.toml); absent means the item was queued
	 * by a build that did not capture it, so the live value applies.
	 */
	cyberAccessProgram?: CodexCyberAccessProgram | null;
}

/**
 * A waiting message's `turnSettings` off the wire: only its well-formed fields, or
 * `undefined` when there is no object at all (the host did not say).
 */
export function parseQueuedTurnSettings(raw: unknown): QueuedTurnSettingsWire | undefined {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
	const { model, effort, cyberAccessProgram } = raw as Record<string, unknown>;
	return {
		...(typeof model === 'string' && model ? { model } : {}),
		...(typeof effort === 'string' && effort ? { effort } : {}),
		...(cyberAccessProgram === null || isCodexCyberAccessProgram(cyberAccessProgram)
			? { cyberAccessProgram }
			: {}),
	};
}

/**
 * What an edit to a waiting message writes (the queued card's Edit). `text` replaces the item's.
 * `turnSettings`, when present, is assigned whole, so a field left out means the agent's default;
 * absent, the item keeps its own (a script that only rewrites the text). `images` likewise
 * replaces the item's images when present and keeps them when absent.
 *
 * `turnSettings.runOn` moves the message to another place to run; absent, a message frozen on a
 * Local Models source stays on it. Only `{ type: 'provider' }` crosses the wire: a source belongs
 * to the machine that saved it.
 */
export interface QueuedTurnEdit {
	text: string;
	turnSettings?: QueuedTurnSettingsWire & { runOn?: RunOnTarget };
	images?: string[];
}

/**
 * An edit off the wire (`edit_queue_item`, the `edit-queued` peer action), checked: the text is a
 * string with something in it, `turnSettings` an object, and `images` (when given) a list of
 * strings. Returns the reason in `error` when it is not one.
 */
export function parseQueuedTurnEdit(
	raw: Record<string, unknown>
): { edit: QueuedTurnEdit } | { error: string } {
	// An image-only message is a message: its Edit may keep the text empty while it keeps images.
	const keepsImages = Array.isArray(raw.images) && raw.images.length > 0;
	if (typeof raw.text !== 'string' || (!raw.text.trim() && !keepsImages)) {
		return { error: 'Missing text' };
	}
	const turnSettings = parseQueuedTurnSettings(raw.turnSettings);
	if (raw.turnSettings !== undefined && !turnSettings) {
		return { error: 'turnSettings must be an object' };
	}
	const runOn = (raw.turnSettings as { runOn?: { type?: unknown } | null } | undefined)?.runOn;
	const toProvider = runOn?.type === 'provider';
	if (
		raw.images !== undefined &&
		(!Array.isArray(raw.images) || !raw.images.every((image) => typeof image === 'string'))
	) {
		return { error: 'images must be a list of strings' };
	}
	return {
		edit: {
			text: raw.text,
			...(turnSettings
				? {
						turnSettings: {
							...turnSettings,
							...(toProvider ? { runOn: { type: 'provider' as const } } : {}),
						},
					}
				: {}),
			...(raw.images !== undefined ? { images: raw.images as string[] } : {}),
		},
	};
}

export interface TurnToolCall {
	/** The provider's call id. A call's running and finished events share it. */
	id?: string;
	name: string;
	status: 'running' | 'completed' | 'error';
	/** Provider-specific input and output. Not validated. */
	detail?: unknown;
	/** Inside a subagent: the parent call's id. */
	parentId?: string;
}

export type TurnEvent =
	/** A message was accepted for this tab, from any surface (CO-2). */
	| { kind: 'user'; at: number; entry: LogEntryRecord }
	/** The tab's agent began working on a turn. */
	| { kind: 'started'; at: number }
	/** The provider assigned or confirmed its session id (CH-5 resume). */
	| { kind: 'session'; at: number; providerSessionId: string }
	/**
	 * The live stream the desktop shows as thinking. Show it per the tab's thinking mode.
	 * `answer`: this chunk is also answer text (a provider that streams its reply as thinking:
	 * Claude), what a desktop holds as the turn's streamed answer and draws as a reply row when the
	 * turn ends with no result (a cut). Absent from an older host: reasoning only, as far as a
	 * client can tell.
	 */
	| { kind: 'thinking'; at: number; text: string; answer?: boolean }
	/** Answer text, in order. Append it. */
	| { kind: 'text'; at: number; text: string }
	| { kind: 'tool'; at: number; tool: TurnToolCall }
	/**
	 * One usage report, exactly as the host's own UI receives it. Do not sum
	 * these into totals: the tab record's `usageStats` is the host's folded
	 * total (refreshed after `outcome`). A live gauge may show the latest report.
	 */
	| { kind: 'usage'; at: number; usage: UsageStats }
	| { kind: 'error'; at: number; error: AgentError }
	/** The turn ended. Always the last event of a turn. */
	| {
			kind: 'outcome';
			at: number;
			outcome: TurnOutcome;
			exitCode: number | null;
			error?: AgentError;
	  }
	/**
	 * Re-read the tab and its transcript. Events were missed (the host was lost and could not replay)
	 * or, with `transcriptChanged`, the transcript changed outside a turn (`/skills`, a deleted message).
	 */
	| { kind: 'gap'; at: number; transcriptChanged?: true };

export interface TurnsApi {
	/** CH-2, CH-4. Runs now when the agent is idle; otherwise queues behind its current turn. */
	send(agentId: string, tabId: string, input: TurnInput): Promise<ClientResult<TurnSendReceipt>>;
	/**
	 * CH-4. Stop the tab's running turn. `stopped: false` when nothing was running.
	 * `stoppedItemIds`: the host's queue items whose turn the stop ended, when the host names
	 * them (a desktop host of this build, whose queue frames can trail its answer); absent when
	 * it does not.
	 */
	interrupt(
		agentId: string,
		tabId: string
	): Promise<ClientResult<{ stopped: boolean; stoppedItemIds?: string[] }>>;
	readonly queue: {
		list(agentId: string): Promise<ClientResult<QueuedTurn[]>>;
		/**
		 * Read every agent's waiting queue in a single `list_queue` RPC. Agents with empty
		 * queues may be omitted from the returned map. Optional for mocks and older clients.
		 */
		listAll?(): Promise<ClientResult<Record<string, QueuedTurn[]>>>;
		remove(agentId: string, itemId: string): Promise<ClientResult<{ removed: boolean }>>;
		/**
		 * Hold a waiting message (it keeps its place, nothing starts it) or release it: the queued
		 * card's Hold / Resume. `found: false` when no waiting message has that id.
		 */
		setPaused(
			agentId: string,
			itemId: string,
			paused: boolean
		): Promise<ClientResult<{ found: boolean; paused: boolean }>>;
		/**
		 * Fold a waiting message into the waiting message above it on the same tab: the queued
		 * card's Merge. The upper message keeps its id, place, hold, and settings; the texts join
		 * with one blank line between. `merged: false` when there is nothing above it to merge into
		 * (or it no longer waits).
		 */
		merge(
			agentId: string,
			itemId: string
		): Promise<ClientResult<{ merged: boolean; mergedIntoId?: string }>>;
		/**
		 * Hand a waiting message to the turn already running on its tab: the queued card's Steer.
		 * The host runs its own steer (the same `steerQueuedItem()` its Steer button runs), so the
		 * message leaves its queue only once the agent has it, and comes back if it never takes it.
		 * `outcome` says what happened. A headless host types it into the Claude TUI turn it runs
		 * (`runtime/steering.ts`) and answers `not-steerable` for a turn that takes no input; an older
		 * headless host answers `unsupported`.
		 */
		steer(agentId: string, itemId: string): Promise<ClientResult<QueueSteerResult>>;
		/**
		 * Rewrite a waiting message in place: the queued card's Edit. It keeps its id, place, and
		 * hold. `found: false` when no waiting message has that id (it may have started).
		 */
		edit(
			agentId: string,
			itemId: string,
			edit: QueuedTurnEdit
		): Promise<ClientResult<{ found: boolean }>>;
		/**
		 * Move a waiting message to `toIndex` (the queued card's drag). With `tabId`, the index
		 * counts only that tab's waiting messages. `moved: false` when no waiting message has that
		 * id or the index is out of range.
		 */
		move(
			agentId: string,
			itemId: string,
			toIndex: number,
			tabId?: string
		): Promise<ClientResult<{ moved: boolean }>>;
		/**
		 * Run a waiting message now instead of in its turn (the queued card's Force Send). Beside
		 * another tab's turn it runs in parallel. `sent: false` when no waiting message has that
		 * id or its own tab is mid-turn.
		 */
		sendNow(agentId: string, itemId: string): Promise<ClientResult<{ sent: boolean }>>;
	};
	/** The tab's turn events, live: the `turn` events of `events.subscribe`, filtered to one tab. */
	subscribe(agentId: string, tabId: string, listener: (event: TurnEvent) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// Auto Run
// ---------------------------------------------------------------------------

/**
 * AR-4 to AR-7. The run is owned by one desktop window: a launch asks that
 * window to start it, and the controls ask it to act. Nothing here drives the
 * run from this client, and none of it moves the desktop's view (CO-4).
 *
 * There is no `state()` read: the host's `get_auto_run_state` always answers
 * `null` (gap G14), so a run is known only from the `autorun` events, which
 * the host also replays for every live run when a client connects.
 */
export interface AutoRunApi {
	/**
	 * AR-4. Start a spec-driven run over `input.documents`, in that order. Answers
	 * once the desktop has accepted the launch, not when the run ends: watch the
	 * `autorun` events. A busy agent or a missing Auto Run folder is `rejected`.
	 */
	launch(agentId: string, input: AutoRunLaunchInput): Promise<ClientResult<void>>;
	/** AR-5. Start a goal-driven run. `tabId` is the tab the desktop shows it on, when it says. */
	launchGoal(agentId: string, input: GoalRunLaunchInput): Promise<ClientResult<{ tabId?: string }>>;
	/**
	 * AR-7. Ask the owning window to stop after the current task. `ok` means the
	 * request was delivered, as for a tab close: watch the `autorun` events to
	 * see it land.
	 */
	stop(agentId: string): Promise<ClientResult<void>>;
	/** AR-7. Continue a run parked on an error, or pass a HITL gate (the desktop writes the acknowledgement). */
	resume(agentId: string): Promise<ClientResult<void>>;
	/** AR-7. Leave the failing document and go on to the next. */
	skip(agentId: string): Promise<ClientResult<void>>;
	/** AR-7. End a run parked on an error. */
	abort(agentId: string): Promise<ClientResult<void>>;
	/**
	 * The Thought Stream's Steer: send a note for the run's next task, list what waits and what
	 * came back, take a waiting note back, or dismiss a delivered one. The host answers with the
	 * desktop's own result (`auto_run_steering_command`); a refusal (no run, the cap) is a result
	 * with `success: false`, not an error. An older host answers `unsupported`.
	 */
	steer(agentId: string, input: SteeringCommandInput): Promise<ClientResult<SteeringCommandResult>>;
}

/**
 * How an Auto Run ended, as the engine itself said it. A run's progress frames
 * stop at `null` whatever happened, so this is the only place a completed run,
 * a stopped one, and one that died can be told apart.
 */
export type AutoRunOutcome =
	/** Every task was worked, or the goal was met. */
	| { status: 'completed' }
	/** A person ended it: a stop, an `abort` answered to a pause, or the host shutting down. */
	| { status: 'stopped' }
	/** The run ended short of its work and the engine said why: a halt marker, a goal that stalled. */
	| { status: 'failed'; reason: string }
	/** The engine itself threw. `reason` is what it threw. */
	| { status: 'error'; reason: string };

// ---------------------------------------------------------------------------
// Group chats
// ---------------------------------------------------------------------------

/**
 * GC-1 to GC-4. The chats are the desktop's own (same storage, GC-4): one
 * started here continues on the desktop and the other way round. A chat is
 * driven by its moderator, which routes a message to participants, collects
 * their replies, and posts a synthesis; none of that runs in this client.
 *
 * Progress arrives as `groupChat` events (a line landing, the moderator's state,
 * a participant starting or finishing). A participant's reply lands as one
 * line when its turn ends: the bridge carries no partial text for a chat.
 */
/** What `GroupChatsApi.steer` types into a running round. */
export interface GroupChatSteerRequest {
	/** A message already in the chat's queue. */
	itemId?: string;
	/** New text. */
	message?: string;
	/** Only into a read-only round (new text only). */
	readOnly?: boolean;
}

export interface GroupChatsApi {
	/** Every chat, without its lines. */
	list(): Promise<ClientResult<GroupChatRecord[]>>;
	/** One chat with its log, read fresh from the host. */
	get(chatId: string): Promise<ClientResult<GroupChatRecord>>;
	/**
	 * GC-1. Creates the chat and sends the moderator its opening message, so the
	 * chat is already running when this answers. Every participant is addressed
	 * by name in that message, which is what makes the router add them.
	 */
	create(input: GroupChatCreateInput): Promise<ClientResult<{ chatId: string }>>;
	/**
	 * GC-2. Send a message to the moderator. A chat takes one round at a time:
	 * while the moderator or a participant is working this is `rejected`, and the
	 * message is not queued.
	 */
	send(chatId: string, message: string): Promise<ClientResult<void>>;
	/**
	 * Type a message into the round running now instead of waiting for it to end: new text
	 * (`message`), or a message already in the chat's queue (`itemId`), never both. The turn that
	 * takes it is the shared engine's pick (`pickGroupChatSteerTarget`). Every refusal is an
	 * outcome in the result, not an error: a host with no queue answers `itemId` `unavailable`.
	 */
	steer(
		chatId: string,
		request: GroupChatSteerRequest
	): Promise<ClientResult<GroupChatSteerResult>>;
	/** GC-3. Stop the moderator, every participant, and any Auto Run the chat started. */
	stop(chatId: string): Promise<ClientResult<void>>;
	/**
	 * The chat's staged workflow run (null: none): read it, approve its plan (the
	 * moderator is sent `go`, so the chat must be idle), cancel it, or change a stage
	 * that has not started (`edit-stage`, with `edit` a `GroupChatWorkflowStageEdit`).
	 * A plan that is not waiting, no run to cancel, or a stage that started is `rejected`.
	 */
	workflow(
		chatId: string,
		action: GroupChatWorkflowAction,
		edit?: unknown
	): Promise<ClientResult<GroupChatWorkflowRun | null>>;
	/** GC-1. The desktop's Left Bar reads the new name after its next load (gap G15). */
	rename(chatId: string, name: string): Promise<ClientResult<void>>;
	/**
	 * GC-1. Stops the chat's processes, then deletes its log and images. The
	 * desktop's Left Bar still lists the chat until its next load (gap G15).
	 */
	remove(chatId: string): Promise<ClientResult<void>>;
}

// ---------------------------------------------------------------------------
// Consults
// ---------------------------------------------------------------------------

export interface ConsultAskInput {
	/** Place already admitted by the calling CLI, forwarded across hosts. */
	consultChain?: ConsultChain;
	/** The agent to ask. */
	targetAgentId: string;
	/** A self-contained question: no transcript is forwarded unless `withContext`. */
	question: string;
	/** The asking agent, for attribution and for the consult tab the target keeps per asker. */
	fromAgentId?: string;
	/** The asking agent's tab, so the desktop can place its hand-off marker there. */
	fromTabId?: string;
	/** Forward the asking tab's transcript as context. Off by default. */
	withContext?: boolean;
	/**
	 * The context itself, for an asker the host does not hold (an agent on another machine
	 * consulting this host's agent): already windowed, it wins over `withContext`.
	 */
	transcript?: CrossAgentTranscriptEntry[];
	/** The asker's display name, for an asker the host does not hold: names the consult tab. */
	fromAgentName?: string;
	/**
	 * For an asker the host does not hold: who it is, as (machine, agent, tab)
	 * (`buildRemoteAskerKey()`). The host keeps one consult tab per key; without one, every such
	 * asker shares one.
	 */
	askerKey?: string;
	/** How long to wait for the answer. The host clamps it to 10 seconds through an hour. Default 600000. */
	timeoutMs?: number;
	/**
	 * Makes it a HAND-OFF: the asking agent's final answer, which the target acts on instead of
	 * answering a question. `question` is then the person's instruction.
	 */
	handoffAnswer?: string;
	/**
	 * Ask a `/btw` side question instead of consulting: the host answers from a throwaway fork of
	 * the target's tab (`targetTabId`, or its active tab), with tools off, and nothing lands in that
	 * tab's transcript. A headless host answers it as a desktop host does (`runtime/side-questions.ts`);
	 * one older than that refuses it with a message that says so.
	 */
	sideQuestion?: boolean;
	/** With `sideQuestion`: the target's AI tab to fork. */
	targetTabId?: string;
	/**
	 * Run `question` as one unattended turn of the target instead of consulting it
	 * (`client/agent-run.ts`). `askerKey` names the run and is required; `cancel` with it stops the
	 * run. Refused as `unsupported`, with nothing sent, on a host without the `agent-run` capability.
	 */
	agentRun?: AgentRunRequest;
}

export interface ConsultAnswer {
	/** What the consulted agent said. Empty when it answered with nothing. */
	answer: string;
	/** The consulted agent's name, as the host reports it. */
	agentName?: string;
	/** Provider captured from the destination consult's launch. */
	provider?: string;
	/** An agent run's provider session and usage, when the provider reported them. */
	agentSessionId?: string;
	usage?: UsageStats;
	/** How an agent run's shell command ended (`AgentRunRequest.shell`); `answer` is then empty. */
	shell?: ShellRunResult;
}

/**
 * XM-1 to XM-3. A consult is one question to one agent, read-only, and fully in
 * the background on the consulted agent: it runs in a hidden tab of its own, with
 * no tab chip, no unread mark, and no change to the desktop's view. It is NOT a
 * `turns.send` to the target, which would land in whatever conversation the
 * person has open there.
 */
export interface ConsultsApi {
	/**
	 * Ask `targetAgentId` and wait for the answer, which can take minutes. Not
	 * `ok` when the agent is gone, did not answer in time, or the consult was
	 * stopped; the error message says which. A partial answer is not returned.
	 */
	ask(input: ConsultAskInput): Promise<ClientResult<ConsultAnswer>>;
	/**
	 * Stop the consults one asker on another machine (`askerKey`, `buildRemoteAskerKey()`) has
	 * running here, as Stop on a local asker ends the consults it started. Each ends as a stopped
	 * consult on its consult tab and in History. Answers how many were stopped; a host that cannot
	 * stop them answers `unsupported`.
	 */
	cancel?(input: { askerKey: string }): Promise<ClientResult<{ canceled: number }>>;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface SettingsChange {
	/** The keys that changed, or 'unknown' when the host only said that something did. */
	keys: string[] | 'unknown';
}

export interface HistoryListOptions {
	/** The newest this many entries. Default: the agent's whole History. */
	limit?: number;
	/** How long to wait for the host. Default: the client's own wait. */
	timeoutMs?: number;
}

export interface HistoryApi {
	/**
	 * The agent's History, newest first: the entries this host recorded, and the entries every
	 * other Maestro wrote to the shared History of the agent's working directory
	 * (`.maestro/history/`), each carrying the `hostname` of the machine it came from.
	 */
	list(agentId: string, options?: HistoryListOptions): Promise<ClientResult<HistoryEntry[]>>;
	/**
	 * Delete one entry from the agent's own History (the History panel's Delete). `removed` is
	 * false when the agent's own History has no such entry: a shared entry from another Maestro is
	 * not this host's to delete.
	 */
	remove(agentId: string, entryId: string): Promise<ClientResult<{ removed: boolean }>>;
}

export interface SettingsApi {
	/** ST-1. The values of `keys` as the host holds them. A key the host does not hold is absent. */
	get(keys: readonly string[]): Promise<ClientResult<Record<string, unknown>>>;
	/**
	 * Fires when any of `keys` may have changed; re-read with `get`. A change
	 * with `keys: 'unknown'` reaches every subscriber.
	 */
	subscribe(keys: readonly string[], listener: (change: SettingsChange) => void): Unsubscribe;
	/** AG-3. The SSH remotes configured on the host. */
	sshRemotes(): Promise<ClientResult<SshRemoteConfig[]>>;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export interface ProviderInfo {
	/** Provider id, e.g. `claude-code`. */
	id: string;
	/** Display name, e.g. `Claude Code`. */
	name: string;
	/** Installed and runnable where the agent will run. */
	available: boolean;
	/** From the host's capability probe; absent until probed. */
	version?: string;
	/** The binary the host resolved. */
	path?: string;
	/** Why it is unavailable, when the host knows. */
	unavailableReason?: string;
}

export interface ProvidersApi {
	/** AG-2, PS-4. Every provider the host knows, installed or not. Pass an SSH remote to probe that host. */
	list(options?: { sshRemoteId?: string }): Promise<ClientResult<ProviderInfo[]>>;
	/** Model ids the provider reports, for a picker. Empty when it reports none. */
	models(
		providerId: string,
		options?: { sshRemoteId?: string; refresh?: boolean }
	): Promise<ClientResult<string[]>>;
}

// ---------------------------------------------------------------------------
// Events and the client
// ---------------------------------------------------------------------------

export type MaestroEvent =
	| { type: 'host.connected'; host: HostInfo; resumed: boolean }
	| { type: 'host.lost'; reason: string; code?: ClientErrorCode }
	/** `reason`: why the attempt before this one failed. Absent on the first, which follows a `host.lost`. */
	| { type: 'host.reconnecting'; attempt: number; delayMs: number; reason?: string }
	/** The whole state. Follows every `host.connected` with `resumed: false`, before any delta. */
	| { type: 'snapshot'; agents: AgentRecord[]; groups: GroupRecord[] }
	| { type: 'agent.added'; agent: AgentRecord }
	| { type: 'agent.updated'; agent: AgentRecord }
	| { type: 'agent.removed'; agentId: string }
	/** Groups are few and written wholesale, so a change carries the whole list. */
	| { type: 'groups.changed'; groups: GroupRecord[] }
	/** Tab events follow `tabs.list`: hidden consult tabs raise none. */
	| { type: 'tab.added'; agentId: string; tab: AITabRecord }
	| { type: 'tab.updated'; agentId: string; tab: AITabRecord }
	| { type: 'tab.removed'; agentId: string; tabId: string }
	| { type: 'settings.changed'; keys: string[] | 'unknown' }
	| { type: 'turn'; agentId: string; tabId: string; event: TurnEvent }
	/**
	 * The agent's execution queue changed (a message waits, starts, is removed, held, or released).
	 * Carries every waiting item, in order, so a listener replaces what it held. A headless host
	 * says it as its runtime's queue changes; a desktop says it as its stored agents are written
	 * (`broadcastDesktopQueueChanges()`), and an older desktop not at all, so a client reads the
	 * queue with `turns.queue.list` on attach.
	 */
	| {
			type: 'queue.changed';
			agentId: string;
			items: QueuedTurn[];
			/** How the item this change took out of the queue left it: its turn started, or it went. */
			exit?: QueueExit;
			/**
			 * This host names every item that leaves its queue (`exit`), so one that is gone from a
			 * list without a name is still on its way (its start is in flight). An older headless
			 * host, and an older desktop host, do not say it.
			 */
			namesExits?: true;
	  }
	/**
	 * A run's progress, from the host's `autorun_state` and the run's own
	 * process stream (its output and usage). Fold them with `reduceAutoRun`.
	 */
	| { type: 'autorun'; agentId: string; event: AutoRunRunEvent }
	/**
	 * How a run ended. Raised once per run, just before the `null` state that is
	 * its last `autorun` event. Only a host that drives the run itself says this:
	 * the in-process runtime and a headless host do, the desktop's bridge does
	 * not, so a client attached to a desktop still sees only the `null`.
	 */
	| { type: 'autorun.ended'; agentId: string; at: number; outcome: AutoRunOutcome }
	/**
	 * The host wrote the agent's History: a turn's entry (a synopsis is written after its turn
	 * ends), a Delete, or a Validate. A client that holds the agent's History reads it again. A
	 * desktop host says it as its History files change (`history:externalChange`), a headless host
	 * as its writer writes (the same frame); an older headless host does not say it, so a client
	 * keeps a list read from a host that never said it only briefly.
	 */
	| { type: 'history.changed'; agentId: string }
	/**
	 * Something happened in a group chat. Fold it with `reduceGroupChat`. A `gap`
	 * follows a connection that could not resume: re-read the chats you hold.
	 */
	| { type: 'groupChat'; chatId: string; event: GroupChatEvent }
	/** A paired host's frame of the agent link (`shared/agentLinks.ts`), unread. */
	| { type: 'agentLink.frame'; frame: Record<string, unknown> };

export type MaestroEventType = MaestroEvent['type'];

export interface EventFilter {
	/** Only these event types. */
	types?: readonly MaestroEventType[];
	/** Only agent, tab, and turn events about this agent. */
	agentId?: string;
}

export interface EventsApi {
	subscribe(listener: (event: MaestroEvent) => void, filter?: EventFilter): Unsubscribe;
}

/**
 * Reads about what the host's providers used, computed on the host where the transcripts are. A
 * host older than this answers `unsupported`.
 */
export interface UsageApi {
	/**
	 * The token usage of these projects' conversations on the host, one numeric breakdown per
	 * conversation (`get_project_token_usage`). The reply is parsed as untrusted input
	 * (`parseProjectTokenUsageReply()`); no transcript text is sent.
	 */
	projectTokens(
		projects: readonly ProjectTokenUsageProject[],
		options?: { timeoutMs?: number }
	): Promise<ClientResult<ProjectTokenUsage>>;
}

export interface CrewMirrorApi {
	/**
	 * Fetch a bounded (`<= 256 KB`), read-only, DLP-scrubbed Crew mirror snapshot from a
	 * federated remote Maestro host. Older hosts without the handler return `unsupported`.
	 */
	getSnapshot(options?: {
		maxTasks?: number;
		includeRoster?: boolean;
		timeoutMs?: number;
	}): Promise<ClientResult<{ supported: boolean; snapshot?: Record<string, unknown> }>>;
}

/**
 * Maestro Pool: asking another of the user's desktops to run a local model. A reply
 * is the host's own words, unread: the caller parses it (`parsePoolOffer()`,
 * `parsePoolJobReply()`). A host with no pool answers `unsupported`.
 */
export interface InferencePoolApi {
	offer(options?: { timeoutMs?: number }): Promise<ClientResult<unknown>>;
	run(job: PoolJob, options?: { timeoutMs?: number }): Promise<ClientResult<unknown>>;
	cancel(jobId: string): Promise<ClientResult<unknown>>;
}

/**
 * The agent link with a paired host: the host's frames arrive as `agentLink.frame` events, and may
 * ask something of this computer. A host that does not know the link ignores what is sent.
 */
export interface AgentLinkApi {
	/** False when the connection is not open. */
	send(frame: AgentLinkFrame): boolean;
}

export interface MaestroClient {
	readonly connection: ConnectionApi;
	readonly agents: AgentsApi;
	readonly groups: GroupsApi;
	readonly tabs: TabsApi;
	readonly turns: TurnsApi;
	readonly autoRun: AutoRunApi;
	readonly groupChats: GroupChatsApi;
	readonly consults: ConsultsApi;
	readonly history: HistoryApi;
	/** Served by the WebSocket client; an in-process runtime has no remote usage to read. */
	readonly usage?: UsageApi;
	/** Served by the WebSocket client for read-only Federation Crew mirroring (Floor #7). */
	readonly crewMirror?: CrewMirrorApi;
	/** Served by the WebSocket client: the Maestro Pool on another desktop. */
	readonly inference?: InferencePoolApi;
	/** Served by the WebSocket client: linked agents, both ways over one pairing. */
	readonly agentLink?: AgentLinkApi;
	readonly settings: SettingsApi;
	readonly providers: ProvidersApi;
	readonly events: EventsApi;
}

// ---------------------------------------------------------------------------
// The WebSocket factory's options
// ---------------------------------------------------------------------------

/**
 * Transport options, kept off the interface (R1). The host is found one of two ways: the local
 * `cli-server.json` in `userDataDir` (the default), or an explicit `endpoint` (a Federation
 * remote's SSH forward). Exactly one is given.
 */
export type WsMaestroClientOptions = WsMaestroClientTransportOptions &
	(
		| {
				/** The data dir the caller resolved. Discovery reads `cli-server.json` here. */
				userDataDir: string;
				endpoint?: undefined;
		  }
		| {
				/**
				 * Dial this bridge on 127.0.0.1 instead of reading `cli-server.json`. A function is
				 * called before every connection attempt, reconnects included, so a host that came
				 * back on a new port is found again.
				 */
				endpoint: ExplicitHostEndpointSource;
				userDataDir?: undefined;
		  }
	);

export interface WsMaestroClientTransportOptions {
	/** Per call. Default 10000. A call waits longer while a frame is part way in. */
	requestTimeoutMs?: number;
	/** Default 500, doubling to 15000, with 20% jitter. */
	reconnect?: { initialDelayMs?: number; maxDelayMs?: number };
	/** A `ping` every this many ms. Default 15000. */
	heartbeatIntervalMs?: number;
	/** Time with no byte received after which the host counts as lost. Default 10000. */
	heartbeatTimeoutMs?: number;
	/** The reconcile poll's period. Default 5000. 0 turns the poll off. */
	reconcileIntervalMs?: number;
	/** Test seams. */
	WebSocketImpl?: typeof import('ws').WebSocket;
	now?: () => number;
}
