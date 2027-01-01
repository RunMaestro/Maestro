/**
 * The persisted shapes of Maestro's store files, as a library client sees them.
 *
 * These are the ON-DISK records, not the renderer's in-memory types. The
 * renderer's `Session`, `AITab`, and `Group` (`src/renderer/types/index.ts`,
 * `src/shared/types.ts`) describe what the desktop holds after hydration; a
 * file on disk may predate a field, come from a newer build (rc carries fields
 * main does not), or come from another machine through a sync folder. So:
 *
 *   - only the fields a client actually reads are named, and only the ones the
 *     readers validate are required;
 *   - every record keeps EVERY other key through an index signature, and the
 *     readers never copy, normalize, or strip a record. A client that later
 *     writes a record back must write the object it read, so a field it has
 *     never heard of survives the round trip (requirement DD-5);
 *   - provider ids stay `string`, not `ToolType`: a provider this build does
 *     not know is still the user's agent, and must still be listed.
 */

import type { NativeSessionBinding, ProviderTabSession } from '../agents/providerSwap';
import type { CodexCyberAccessProgram } from '../../codexCyberAccess';

/** Keys a record carries that this build does not name. Kept, never dropped. */
export interface UnknownFields {
	[key: string]: unknown;
}

/** An agent's lifecycle state, as the desktop color-codes it. */
export type AgentRecordState = 'idle' | 'busy' | 'waiting_input' | 'connecting' | 'error';

/** One entry of an agent's unified tab order: which strip a tab lives in, and its id. */
export interface TabRefRecord extends UnknownFields {
	type: string;
	id: string;
}

/** One AI tab, mirroring the persisted fields of the renderer's `AITab`. */
export interface AITabRecord extends UnknownFields {
	id: string;
	/** Provider session id; null for a tab that has not sent a turn yet. */
	agentSessionId?: string | null;
	/**
	 * Observed native ownership. Absent legacy scope is unknown; readers must
	 * validate persisted values before resume, never infer scope from an ID.
	 */
	nativeSessionBinding?: NativeSessionBinding;
	/**
	 * Parked provider slots. Keep unknown provider keys and fields; legacy slots
	 * may omit fields, so this declaration does not assert validated ownership.
	 */
	providerSessions?: Partial<Record<string, Partial<ProviderTabSession> & UnknownFields>>;
	/** User-assigned name; null or absent means "show the session id octet". */
	name?: string | null;
	starred?: boolean;
	/**
	 * The tab's pinned messages, unchecked (`normalizeMessagePins()`). Absent: this store never held
	 * pins for the tab; an empty list: the last one was removed. A Federation client keeps its own
	 * pins only in the first case.
	 */
	pinnedMessages?: unknown[];
	/**
	 * The tab's transcript. Left `unknown[]` because an entry is not validated
	 * until it is read: use `transcriptOf` (`transcript.ts`) for typed entries.
	 */
	logs?: unknown[];
	createdAt?: number;
	state?: 'idle' | 'busy';
	/**
	 * When the running turn started, epoch ms. A headless host sets it, with `state: 'busy'`, from
	 * its live process registry on every record it sends (`withLiveTabState`); it is never stored.
	 */
	thinkingStartTime?: number;
	/**
	 * The host's own Agent Resilience holds this tab's failed turn for a resend right now
	 * (`isAiTabRetryPending()` on a desktop host, `RuntimeTurns.retryingTabs` on a headless one), as
	 * it reports it on every agent list it sends; never stored. Absent: an older host, which does not
	 * report it, so a reader falls back to the transcript's retry card
	 * (`hostRetriesTurn()`, R56).
	 */
	retryPending?: boolean;
	/**
	 * Transcript entry ids a delete removed from this tab, oldest first, bounded
	 * (`withDeletedEntryIds()`). A client that drew them drops them (`withoutDeletedEntries()`): a
	 * host's transcript read is a tail, so an entry missing from it is not proof of a delete.
	 */
	deletedEntryIds?: string[];
	hasUnread?: boolean;
	/** A consult tab not drawn in the tab strip (see `isAiTabHidden`). */
	hidden?: boolean;
	/** On a consult tab: the (agent, tab) pairing that consults this agent through it. */
	consultOrigin?: { sourceSessionId: string; sourceTabId: string };
	customModel?: string;
	customEffort?: string;
	/** Explicit harness pin. Absent follows the agent default; unknown ids survive reads. */
	tabProvider?: string;
	/** Codex only: the Cyber Access Program (Daybreak). A tab's own value wins over its agent's. */
	cyberAccessProgram?: CodexCyberAccessProgram;
	/** Composer chips: what a turn sent from this tab saves, shows, and allows. */
	saveToHistory?: boolean;
	showThinking?: string;
	readOnlyMode?: boolean;
	enterToSend?: boolean;
	/** Set while the desktop is generating this tab's name. */
	isGeneratingName?: boolean;
}

/**
 * Where an agent's turns run when they run over SSH (`sessionSshRemoteConfig`). Not a named field of
 * `AgentRecord`: a record read from disk is not trusted, so readers go through `sshRecordOf`.
 */
export interface AgentSshRecord extends UnknownFields {
	enabled?: boolean;
	remoteId?: string | null;
	workingDirOverride?: string;
}

/** A tab the runtime closed: the desktop's `ClosedTab` shape, so it can load an archive entry as is. */
export interface ClosedTabRecord extends UnknownFields {
	tab: AITabRecord;
	/** Where the tab sat in the agent's `aiTabs` when it closed. */
	index: number;
	closedAt: number;
	/**
	 * The provider the tab's live session fields belong to (the agent's `toolType` at the close). A
	 * reopen after a provider switch parks them under it. Absent in archives written before it was
	 * kept: those are read as the agent's current provider.
	 */
	toolType?: string;
}

/** One agent, mirroring the persisted fields of the renderer's `Session`. */
export interface AgentRecord extends UnknownFields {
	/** Named exclusions override the group and worktree grants. */
	peerAgents?: import('../../types').PeerAgent[];
	groupPeerAccess?: import('../../types').PeerAccess;
	worktreePeerAccess?: import('../../types').PeerAccess;
	allPeerAccess?: import('../../types').PeerAccess;
	id: string;
	name: string;
	/** Provider id (`claude-code`, `codex`, ...). Kept as a string on purpose. */
	toolType: string;
	groupId?: string;
	state?: AgentRecordState;
	cwd?: string;
	projectRoot?: string;
	createdAt?: number;
	bookmarked?: boolean;
	/** Studio Left Bar kind: omitted or `'agent'` = long-lasting agent; `'conversation'` = lightweight project thread. */
	sessionKind?: 'agent' | 'conversation';
	/** Browser tabs load through the machine the agent runs on. Unset means on; only `false` is stored. */
	remoteBrowserTunnel?: boolean;
	/** Timestamp (ms) when a lightweight Studio thread was archived (hidden from active lists, reversible). */
	archivedAt?: number;
	/**
	 * Laid over a record a headless host sends, never stored: that host answers this agent's finished
	 * turns with Auto Drive, so a connected desktop must not answer them too.
	 */
	hostAutoDrives?: boolean;
	/** Set on a worktree agent: the agent it was created from. */
	parentSessionId?: string;
	worktreeBranch?: string;
	aiTabs?: AITabRecord[];
	activeTabId?: string;
	unifiedTabOrder?: TabRefRecord[];
	customModel?: string;
	customEffort?: string;
	/** Codex only: the Cyber Access Program (Daybreak). A tab's own value wins over its agent's. */
	cyberAccessProgram?: CodexCyberAccessProgram;
	/** Where the agent runs; the same directory as `cwd` and `projectRoot` unless a record was hand-edited. */
	fullPath?: string;
	shellCwd?: string;
	/** Absent means `<projectRoot>/.maestro/playbooks`. */
	autoRunFolderPath?: string;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	/**
	 * Federation, on a record read from a desktop host, never stored: the names of the secret env
	 * vars it keeps to itself. Present (even empty) means `customEnvVars` is the host's report.
	 */
	customEnvVarsWithheld?: string[];
	customContextWindow?: number;
	contextWindowSource?: string;
	/** Federation: local pointer to an agent on a host. Read it through `readLiftedTo()`. */
	liftedTo?: import('../agents/lift-pointer').LiftedToPointer;
	/** Federation: moved back from its host by the person; automatic moves leave it here. */
	hostedOptOut?: boolean;
	/** Federation: the host's copy a move back left behind. Read it through `readLeftOnHost()`. */
	leftOnHost?: import('../agents/lift-pointer').LiftedToPointer;
	/**
	 * On a host: the id of the agent this record was lifted from, on the machine it came from
	 * (`AgentImportInput.liftedFromAgentId`). A later lift of that agent may replace this record.
	 */
	liftedFromAgentId?: string;
	/** Federation: home again, with a host copy still to remove. Read it through `readHostCopyLeft()`. */
	hostCopyLeft?: import('../agents/lift-return-record').HostCopyLeft;
	/**
	 * Reported live by a headless host when it drives this agent with Pianola itself, never stored.
	 * Connected desktops leave its turns alone so both never answer the same turn.
	 */
	hostPianolaDrives?: boolean;
}

/** One Left Bar group, mirroring `Group` in `src/shared/types.ts`. */
export interface GroupRecord extends UnknownFields {
	id: string;
	name: string;
	emoji?: string;
	kind?: 'user' | 'worktree';
	parentGroupId?: string;
	collapsed?: boolean;
	/** Parked out of the Left Bar; absent on a visible group. */
	hidden?: boolean;
	/** The Group Lead's agent id (`src/shared/groupLead.ts`); absent when the group has none. */
	leadAgentId?: string;
}

/** `maestro-sessions.json`. */
export interface SessionsDocument extends UnknownFields {
	sessions?: unknown[];
	activeSessionId?: string;
}

/** `maestro-groups.json`. */
export interface GroupsDocument extends UnknownFields {
	groups?: unknown[];
}

/** `maestro-settings.json`: a flat key-value store with hundreds of keys. */
export type SettingsDocument = UnknownFields;

/** `maestro-agent-configs.json`: provider id to that provider's config. */
export interface AgentConfigsDocument extends UnknownFields {
	configs?: Record<string, UnknownFields>;
}
