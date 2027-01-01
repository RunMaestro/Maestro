import type { RefusalSideStepPill } from '../../shared/maestro-lib/refusal/side-step';
import type { TypedMark } from '../../shared/typedWords';
import type { IpcProcessConfig as ProcessConfig } from '../../shared/processConfigTypes';
import type {
	ProviderMigrationState,
	HistoryTranslationMapping,
	ContextMarkerRecord,
	ProjectKnowledge,
} from '../../shared/maestro-lib/translation/types';
import type { ParkedTranscript } from '../../shared/parkedTranscript';
import type { BrowserTab } from '../../shared/browserPage';
import type { SketchTab } from '../../shared/sketch/types';
import type { SymphonySessionMetadata } from '../../shared/symphony-types';
import type { LogEntrySource } from '../../shared/maestro-lib/store/transcript';
import type {
	ProviderAgentOverrides,
	ProviderTabSession,
} from '../../shared/maestro-lib/agents/providerSwap';
import type {
	AdditionalDirectory,
	AgentError,
	HistoryEntry as BaseHistoryEntry,
	PeerAccess,
	PeerAgent,
	PlaybookStatus,
	SessionCliActivity,
	SessionWorktreeConfig,
	ThinkingMode,
	ToolType,
	UsageStats,
} from '../../shared/types';
import type { AgentDelegationKind } from '../../shared/agentDelegation';
import type { DelegationSummaryRecord } from '../../shared/delegationSummary';
import type { MentionRouting } from '../../shared/crossAgentContext';
import type { CodexTransport } from '../../shared/codexTransport';
import type { DirectorNotesSynopsisSource } from '../../shared/directorNotesProvider';
import type { CodexCyberAccessProgram } from '../../shared/codexCyberAccess';
import type { HarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import type { LiftedToPointer } from '../../shared/maestro-lib/agents/lift-pointer';
import type { HostCopyLeft } from '../../shared/maestro-lib/agents/lift-return-record';
import type { DesignPickKind } from '../../shared/designPickCommands';
import type { QueuedTurnSettingsWire } from '../../shared/maestro-lib/client/types';
import type { AutoRouteStamp, AutoTurnStamp } from '../../shared/autoTurn';
import type { ConsultChain } from '../../shared/consultBudget';
import type { AutoDriveSettings } from '../../shared/autoDrive';
import type { BackgroundRequests } from '../../shared/local-models/background-requests';
import type { RunOnSourceTarget, RunOnTarget } from '../../shared/local-models/run-on';
import type { RefusalChain } from '../../shared/refusalSideStep';
import type { TierRouting, TierTargets } from '../../shared/modelTiers';
import type { CommandLevels } from '../../shared/customCommandLevels';
import type { AgentRecordState as SessionState } from '../../shared/maestro-lib/store/records';
import type { EncoreFeatureDefaults } from '../../shared/encoreFeatureDefaults';
import type { ComposerCommandMode } from '../utils/shellCommandInput';
import type { MindMapLayoutType } from '../components/DocumentGraph/layoutTypes';

// Re-export context merge types
export * from './contextMerge';

// Re-export canonical types from shared modules
export type { ProcessConfig, ProviderAgentOverrides, ProviderTabSession, SymphonySessionMetadata };
export type { SessionState, SessionWorktreeConfig };
export type {
	LeaderboardRankingInfo,
	LeaderboardSubmitResponse,
} from '../../shared/ipcContractTypes';
export type { Theme, ThemeId, ThemeMode, ThemeColors } from '../../shared/theme-types';
export { isValidThemeId } from '../../shared/theme-types';
export type { Shortcut } from '../../shared/shortcut-types';
export type {
	BadgeUnlock as BadgeUnlockRecord,
	MergeableAutoRunStats as AutoRunStats,
} from '../../shared/autoRunStatsMerge';
export type { UsagePeaks as MaestroUsageStats } from '../../shared/usagePeaks';
export type {
	AdditionalDirectory,
	AgentError,
	AgentErrorType,
	AgentErrorRecovery,
	AgentCapabilities,
	AgentConfig,
	AgentConfigOption,
	DirectoryEntry,
	HistoryEntryType,
	PeerAccess,
	PeerAgent,
	ShellInfo,
	UpdateStatus,
	ToolType,
	Group,
	GroupAgentDefaults,
	UsageStats,
	BatchDocumentEntry,
	PlaybookDocumentEntry,
	Playbook,
	PlaybookStatus,
	TaskSelectionMode,
	ThinkingMode,
	WorktreeRunTarget,
	BatchRunConfig,
	WorktreeConfig,
} from '../../shared/types';
export type {
	GroupChat,
	GroupChatParticipant,
	GroupChatMessage,
	GroupChatState,
	GroupChatHistoryEntry,
	GroupChatHistoryEntryType,
	ModeratorConfig,
} from '../../shared/group-chat-types';

export type FileChangeType = 'modified' | 'added' | 'deleted';
export type RightPanelTab = 'files' | 'history' | 'autorun';
/**
 * Tabs in the Usage Dashboard modal. Shared so the in-memory uiStore can
 * remember the last-selected tab across dashboard opens (resets on restart).
 */
export type UsageDashboardViewMode =
	| 'overview'
	| 'agents'
	| 'groups'
	| 'agent-overview'
	| 'tokens'
	| 'models'
	| 'activity'
	| 'autorun'
	| 'provider-usage'
	| 'cue'
	| 'refusals'
	| 'shortcuts';
/**
 * Every tab the Settings modal can open on.
 *
 * Kept in step with `SettingsTabId` in `SettingsModal.tsx`, which renders them.
 * This list used to be a stale subset that could not name half the tabs that
 * existed, so a caller asking to deep-link into Plugins, SSH, or Display simply
 * would not compile - and the workaround was to open Settings with no tab and
 * let the user go hunting.
 */
export type SettingsTab =
	| 'about'
	| 'general'
	| 'conversations'
	| 'automation'
	| 'display'
	| 'shortcuts'
	| 'theme'
	| 'notifications'
	| 'aicommands'
	| 'ssh'
	| 'environment'
	| 'encore'
	| 'prompts'
	| 'models';
// Note: ScratchPadMode was removed as part of the Scratchpad → Auto Run migration
export type FocusArea = 'sidebar' | 'main' | 'right';

// Inline wizard types for per-session/per-tab wizard state
export type WizardMode = 'new' | 'iterate' | null;

/**
 * Message in an inline wizard conversation.
 * Stores conversation history for the /wizard command.
 */
export interface WizardMessage {
	id: string;
	role: 'user' | 'assistant' | 'system';
	content: string;
	timestamp: number;
	/** Parsed confidence from assistant responses */
	confidence?: number;
	/** Parsed ready flag from assistant responses */
	ready?: boolean;
	/** Base64-encoded image data URLs attached to this message */
	images?: string[];
}

/**
 * Previous UI state to restore when wizard ends.
 * These settings are temporarily overridden during wizard mode.
 */
export interface WizardPreviousUIState {
	readOnlyMode: boolean;
	saveToHistory: boolean;
	showThinking: ThinkingMode;
}

/**
 * Generated document from wizard.
 * Stores document content and metadata for display and editing.
 */
export interface WizardGeneratedDocument {
	/** Filename (e.g., "phase-01.md") */
	filename: string;
	/** Document content (markdown) */
	content: string;
	/** Number of tasks in the document */
	taskCount: number;
	/** Absolute path after saving */
	savedPath?: string;
}

/**
 * Per-session/per-tab wizard state.
 * Keeps track of inline wizard state for the /wizard command.
 */
export interface SessionWizardState {
	/** Whether wizard is currently active */
	isActive: boolean;
	/** A web client's copy of a wizard that runs on the desktop. Set only by the receiving side. */
	mirrored?: boolean;
	/** Whether the wizard is performing first-load initialization (fetching docs, parsing intent) */
	isInitializing?: boolean;
	/** Whether waiting for AI response */
	isWaiting?: boolean;
	/** Current wizard mode: 'new' for creating documents, 'iterate' for modifying existing */
	mode: WizardMode;
	/** Goal for iterate mode (what the user wants to add/change) */
	goal?: string;
	/** Confidence level from agent responses (0-100) */
	confidence: number;
	/** Whether the AI is ready to proceed with document generation */
	ready?: boolean;
	/** Conversation history for this wizard session */
	conversationHistory: WizardMessage[];
	/** Previous UI state to restore when wizard ends */
	previousUIState: WizardPreviousUIState;

	// Error handling state
	/** Error message if an error occurred during wizard conversation */
	error?: string | null;

	// Document generation state
	/** Whether documents are currently being generated (triggers takeover view) */
	isGeneratingDocs?: boolean;
	/** Wall-clock timestamp when generation began (ms). Persisted so the elapsed counter survives tab switches. */
	docGenerationStartedAt?: number;
	/** Generated documents */
	generatedDocuments?: WizardGeneratedDocument[];
	/** Currently selected document index */
	currentDocumentIndex?: number;
	/** Streaming content for document being generated */
	streamingContent?: string;
	/** Progress message during generation */
	progressMessage?: string;
	/** Index of document currently being generated (for progress indicator) */
	currentGeneratingIndex?: number;
	/** Total number of documents to generate (for progress indicator) */
	totalDocuments?: number;
	/** Folder path for Auto Run docs (base folder, e.g., "/path/Auto Run Docs") */
	autoRunFolderPath?: string;
	/** Full path to the subfolder where documents are saved (e.g., "/path/Auto Run Docs/Maestro-Marketing") */
	subfolderPath?: string;
	/** The Claude agent session ID (from session_id in output) - used to switch tab after wizard completes */
	agentSessionId?: string;
	/** Subfolder name where documents were saved (e.g., "Maestro-Marketing") - used for tab naming */
	subfolderName?: string;
	/** Whether the documents are written as a Crew-compatible playbook */
	crewCompatible?: boolean;

	// Thinking display state
	/** Whether to show AI thinking content instead of filler phrases */
	showWizardThinking?: boolean;
	/** Accumulated thinking content from the AI during conversation */
	thinkingContent?: string;
	/** Tool execution events during conversation (shows what agent is doing) */
	toolExecutions?: Array<{ toolName: string; state?: unknown; timestamp: number }>;
}

export interface FileArtifact {
	path: string;
	type: FileChangeType;
	linesAdded?: number;
	linesRemoved?: number;
}

export interface LogEntry {
	id: string;
	timestamp: number;
	/**
	 * A hosted agent's live entry: part of a turn still streaming on its Federation host. Display
	 * only: every host sync drops these and rebuilds them (`projectHostedSession()`).
	 */
	hostLive?: boolean;
	/**
	 * The key the transcript draws this entry's row under, when it is not `id`: a hosted turn's
	 * answer the host saved under its own id keeps the key of the live row that showed it while it
	 * streamed, so the row is updated in place instead of drawn a second time (`mergeHostedLogs()`).
	 * Display only, never an id: pins, deletes, and lookups use `id`.
	 */
	rowKey?: string;
	/**
	 * A hosted agent's message kept on this machine for its host while the link is down
	 * (`keepTurnForHost()`), drawn here as an SSH agent's send draws its message. The host's own
	 * entry for it replaces it once the host has it (`mergeHostedLogs()`).
	 */
	keptForHost?: boolean;
	/**
	 * When this machine handed a kept message (`keptForHost`) to its host. Only then may a host
	 * message with the same words be taken as its copy; cleared when the host refused it again.
	 */
	keptSentAt?: number;
	/**
	 * The time a kept message's bubble was drawn: the host's entry that replaced it is drawn there,
	 * above the retry card, as an SSH agent's kept message is, not at the host's later time.
	 */
	keptPlace?: number;
	/**
	 * A hosted agent's message drawn here the moment it was sent, before the host recorded it
	 * (`sendHostedTurn()`). The host writes it under the same id, and that copy replaces it. It is
	 * the message itself, never the history before it (`handoffSendBoundary()`).
	 */
	sentToHost?: boolean;
	// One union shared with the on-disk record (`LogEntryRecord`) every client reads.
	source: LogEntrySource;
	text: string;
	interactive?: boolean;
	options?: string[];
	images?: string[];
	// For custom AI commands - stores the command metadata for display
	aiCommand?: {
		command: string; // e.g., '/commit'
		description: string; // e.g., 'Commit outstanding changes and push up'
	};
	// For user messages - tracks if message was successfully delivered to the agent
	delivered?: boolean;
	// For user messages written by a queue dispatch: the id of the QueuedItem
	// this card was written for. A dispatch appends the card BEFORE the spawn,
	// so a spawn that throws leaves a card for a prompt no model ever saw. The
	// stamp lets the failure path remove exactly that card (see
	// applyQueuedItemDispatchFailure) instead of matching on text, which would
	// also delete an identical message the user really did send earlier.
	queuedItemId?: string;
	// The turn this entry belongs to ended here: stamped on a tab's last entry when its turn's
	// process exits (`markTurnEnded()`), so a Federation client asking whether a message ran tells
	// a turn that ended from one its host lost mid-stream (`turnFateAfter()`).
	turnEnded?: boolean;
	// On a user message: when its turn's latest attempt ended with nothing of its own that stays
	turnEndedAt?: number;
	// On a queued steer: its own follow-up turn ended on it with nothing of its own that stays
	// (`markTurnEnded()`); its `turnEnded` may also be the end of the turn it was steered into
	steerTurnEnded?: boolean;
	steerTurnEndedAt?: number;
	// This machine's copy of the reply text a hosted turn streamed before its link was cut, drawn
	// as an SSH turn's partial reply is (R58); dropped when the host turns out to have answered
	cutReply?: boolean;
	// For user messages - the hostname of the computer it was sent from (`sentFromFields()`), so a
	// conversation several computers write to names who sent what. Absent on older entries.
	sentFrom?: string;
	// For user messages - Pianola sent it: the decision or dispatch id, which leads to the reason
	byPianola?: string;
	// For user messages - a person typed it here, and which words (`typedFields()`). Absent for
	// every other sender, so that only a person's words can allow Pianola something.
	typed?: TypedMark;
	// For user messages - tracks if message was sent in read-only mode
	readOnly?: boolean;
	// For user messages - the sender's own save to History choice for this turn (Federation
	// `TurnOverrides`); when set, the exit synopsis follows it instead of the tab's chip
	saveToHistory?: boolean;
	// For user messages - tracks if message was sent via forced parallel execution
	forceParallel?: boolean;
	// For user messages - Auto Drive wrote this one, not the user (shared/autoDrive.ts)
	autoDrive?: boolean;
	// For user messages - tracks if message was steered into a turn that was
	// already running, rather than starting a turn of its own (see chatSteering.ts)
	steered?: boolean;
	// For steered user messages - what the agent did with the steer, stamped as
	// each answer lands. Absent on a bubble steered before the state was recorded,
	// which is drawn as steered with no outcome claimed.
	steerState?: import('../../shared/chatSteering').SteerBubbleState;
	// For error entries - stores the full AgentError for "View Details" functionality
	agentError?: AgentError;
	// For tool execution entries - stores tool state and details
	metadata?: {
		toolState?: {
			status?: 'running' | 'completed' | 'error' | 'failed';
			/** The turn ended (Stop, a crash, a quit) before this call did; it did not fail on its own. */
			interrupted?: boolean;
			input?: unknown;
			output?: unknown;
		};
		/**
		 * For tool entries produced inside a subagent: the `toolCallId` of the
		 * entry to nest under, either the parent tool call that spawned it
		 * (claude-code's Task tool) or, for a Grok child reported by session
		 * lineage, the `Subagent` entry keyed by the child session
		 * (`subagentToolCallId`), never a provider tool-call id. The transcript
		 * nests these badges under the matching parent entry; entries whose parent
		 * is not in the log render flat.
		 */
		parentToolUseId?: string;
		hiddenProgress?: {
			kind: 'thinking' | 'tool';
			toolName?: string;
		};
		// Provenance for a cross-agent (@mention) response entry: this AI entry
		// was produced by a DIFFERENT agent that the user consulted via `@target`.
		// Phase 03 stamps it; Phase 04 renders the attribution pill from it.
		crossAgent?: {
			/** Correlates with the CrossAgentRequest that produced this entry. */
			requestId: string;
			/** The consulted agent's (target) session id. */
			fromSessionId: string;
			/**
			 * The consult tab on the target agent that holds the persisted copy of
			 * this exchange. The jump arrow deep-links to it so it lands on the actual
			 * conversation, not a blank agent. Absent on older entries.
			 */
			fromTabId?: string;
			/** The consulted agent's display name. */
			fromAgentName: string;
			/** The consulted agent's tool type (for the provider icon). */
			fromToolType: ToolType;
			/**
			 * True while chunks are still streaming in (Phase 03 sets `!done`);
			 * flips to false on the terminal chunk. Phase 04's pill shows a
			 * spinner and pulses the bubble border while this is true.
			 */
			streaming?: boolean;
			/**
			 * Set on the terminal failure chunk (Phase 05). When present the
			 * consulted agent could not respond; the bubble renders a red-tinted
			 * error variant instead of the normal accent wash.
			 */
			error?: string;
		};
	};
	// How this turn was captured. 'structured' (default) is the normal JSON-stream
	// pipeline from `claude --print`; 'text-stream' marks entries captured during
	// maestro-p interactive-mode turns. The renderer uses the same tool-card /
	// code-block / diff pipeline for both - the flag's only visible effect is the
	// "Captured via interactive TUI" footer pill on non-user entries. Exists as
	// forward-compatible metadata for any future divergence.
	renderStyle?: 'structured' | 'text-stream';
	// The model and effort this turn ran under, copied from the tab's send-time
	// stamp (`AITab.turnModel` / `turnEffort`) when the entry is created. The
	// transcript is a record of who answered what: a user who switches model or
	// effort mid-conversation can read back which configuration produced each
	// response. Undefined means the agent's own default was in force, and the
	// footer pill is omitted rather than guessed at.
	turnModel?: string;
	turnProvider?: ToolType;
	/** A committed native import, rendered as a standalone transcript marker. */
	contextTranslation?: ContextMarkerRecord;
	turnEffort?: string;
	// Where this turn ran when the agent's model source was a source, copied
	// from `AITab.turnRunOn`. Shown in place of the model pill.
	turnRunOn?: string;
	// Set when this turn was sent on the Auto model, copied from
	// `AITab.turnAuto`: what the router answered and what the turn did with it.
	// The footer draws it as one pill (`Auto → medium · sonnet`) in the model
	// pill's place.
	turnAuto?: AutoTurnStamp;
	// For session_not_found system entries - payload for the inline "Create new
	// session from prior context" action. The button on the entry opens
	// SessionRecoveryModal which re-spawns the agent in place on `tabId`,
	// carrying the prior conversation as merged context and re-sending
	// `lastUserPrompt` (the message that hit the dead session).
	recoveryAction?: {
		lastUserPrompt: string;
		tabId: string;
	};
	// Agent Resilience: anchors a live "outage status" card in the transcript.
	// When set, this (source:'system') entry renders as a RetryStatusCard driven
	// by the persistent outage record `retryStore.outages[retryOutageId]` instead
	// of plain text. One marker is appended per outage (the first failure); the
	// card collapses all subsequent auto-retry attempts into a single live stat
	// readout (attempt count, elapsed, next-retry countdown, Retry now / Stop).
	retryOutageId?: string;
	// The outage of that card was stopped by the user: its retry no longer holds the message,
	// which waits paused. A Federation client reads a stopped card as no retry of the host's own.
	retryStopped?: boolean;
	// Command mode: anchors the live output card for a `!command` the user ran
	// from the AI composer. The command never reaches the agent - Maestro runs
	// it directly and streams stdout/stderr into `text`. See
	// services/shellCommand.ts and components/ShellCommandCard.tsx.
	shellCommand?: {
		/** The command as typed, without the leading `!`. */
		command: string;
		/**
		 * The plain-English request this command was generated from, when it came
		 * from AI command mode. Absent for a command the user typed themselves -
		 * that command IS the intent, with nothing upstream of it.
		 *
		 * Kept because the command alone loses the "why": `find . -newermt '2 days
		 * ago' -type f` does not say it was asked for as "files edited in the past
		 * two days", and a follow-up ("actually just the count") is refining the
		 * REQUEST at least as much as the command line.
		 */
		request?: string;
		/**
		 * Directory the command ran in (the agent's cwd, or the remote's). The remote's name is not
		 * kept: the mode pill is the one mark of where an agent runs.
		 */
		cwd: string;
		status: 'running' | 'finished' | 'cancelled';
		exitCode?: number;
		/** Wall-clock duration in ms, set on finish. */
		durationMs?: number;
		/** True when output hit the size cap and was cut short. */
		truncated?: boolean;
	};
	// Anchors the "back from snooze" card marking where a snoozed tab returned to
	// the conversation. Written once by `wakeSnoozedTab` and never updated, so it
	// freezes into the transcript as a permanent record of the gap - including
	// the note-to-self, which would otherwise live only in a toast that scrolls
	// away. See components/SnoozeReturnCard.tsx.
	snoozeReturn?: {
		/** The note the user left themselves when snoozing, if any. */
		note?: string;
		/** When the tab was put away. */
		snoozedAt: number;
		/** When it was scheduled to come back. */
		wakeAt: number;
		/** Whether it returned on schedule or the user pulled it back early. */
		resolution: 'woke' | 'unsnoozed';
	};
	// Marks a hand-off this agent made to ANOTHER agent from its own shell
	// (`maestro-cli dispatch` / `ask`), the counterpart of the attribution header
	// a typed @mention's reply carries. Written by services/agentDelegation.ts; a
	// dispatch never changes afterwards, an ask is settled once when the answer
	// lands. See components/AgentDelegationCard.tsx.
	delegation?: {
		kind: AgentDelegationKind;
		/** The agent the work or question went to. */
		toSessionId: string;
		/** The tab it landed in, when known. The jump arrow deep-links to it. */
		toTabId?: string;
		/** The target's display name at the time of the hand-off. */
		toAgentName: string;
		/** The target's provider, for the glyph and label. */
		toToolType: ToolType;
		/** One line of what was handed over. */
		subject: string;
		/** The dispatch opened a fresh tab on the target. */
		newTab?: boolean;
		/** The dispatch joined the target's execution queue. */
		queued?: boolean;
		/** The result comes back to this tab as a turn (`--notify-on-complete`). */
		reportsBack?: boolean;
		/** Ask only: `pending` until the answer lands, then how it ended. */
		status?: 'pending' | 'done' | 'error' | 'canceled';
		/** Ask only: why no answer came back. */
		error?: string;
	};
	// Closes the hand-offs above it: which agents were involved, what each got
	// done, and what still needs the user. Written once by
	// services/delegationSummary.ts when the last result is in. See
	// components/DelegationSummaryCard.tsx.
	delegationSummary?: DelegationSummaryRecord;
	// Marks where Maestro compacted this conversation on its own because the
	// turn above it no longer fit the model's context window. The failed prompt
	// is resent once the compaction lands, so this pill is all the user sees of
	// the failure. Written and settled by services/contextCompaction.ts, driven
	// by retryStore. See components/ContextCompactionCard.tsx.
	contextCompaction?: {
		/** `pending` while the provider is compacting, then how it ended. */
		status: 'pending' | 'done' | 'error' | 'canceled';
		/** Why the compaction did not land. */
		error?: string;
	};
	// Marks where a model refused the message above and Maestro asked the Refusal
	// model instead. The refused exchange is gone, so this pill is the record of
	// it. Written by services/refusalSideStep.ts, driven by retryStore. See
	// components/RefusalSideStepCard.tsx.
	refusalSideStep?: RefusalSideStepPill;
	// A step the model above declined in prose, inside a turn that ended normally,
	// with an offer to ask the Refusal model for that step alone. It is sent when the
	// user sends it, or at once with `refusalDeclinedStep: 'ask'`. Written by services/declinedStep.ts. See
	// components/DeclinedStepCard.tsx.
	declinedStep?: {
		/** The step, as a short instruction. */
		step: string;
		/** The reply's own words that declined it. */
		quote: string;
		/** The request's own words that ask for it. Absent: never sent without a click. */
		asked?: string;
		status: 'offered' | 'sent' | 'dismissed';
		/** The model that declined, and once sent, the one asked instead. In words. */
		fromModel?: string;
		toModel?: string;
		/** The declining turn was read-only, so the follow-up is too. */
		readOnly?: boolean;
		/** The declining turn was a Refusal model's own, so the step goes to the next one. */
		chain?: RefusalChain;
	};
}

// Queued item for the session-level execution queue
// Supports both messages and slash commands, processed sequentially
export type QueuedItemType = 'message' | 'command';

/**
 * The settings a queued item was queued WITH: the wire's model and effort
 * (shared/maestro-lib/client/types), plus what this window also codifies at send.
 */
export interface QueuedTurnSettings extends QueuedTurnSettingsWire {
	runOn?: RunOnTarget;
	routing?: TierRouting;
	provider?: ToolType;
	/**
	 * Model in force when the item was queued, or undefined for the default.
	 * `auto` (`AUTO_MODEL`) is a value like any other: the item was queued on the
	 * Auto model, and stays on it whatever the agent is set to when it drains.
	 */
	model?: string;
	/**
	 * What the model router answered for this item, when `model` is Auto. A
	 * queued message is routed when it is queued and never again, so the answer
	 * rides with it. Absent on an Auto item the router has not answered yet: the
	 * dispatch asks then (`settleAutoTurn`).
	 */
	route?: AutoRouteStamp;
}

/**
 * What an edit to a queued message writes back.
 *
 * `turnSettings` is always present and is assigned wholesale rather than
 * merged: clearing a picker back to "Default" must drop the stored field, and
 * an absent field inside a present `turnSettings` means "the agent's default
 * applies" - a different thing from the whole object being missing, which marks
 * an item queued by a build that predates the capture.
 */
export interface QueuedItemEditPatch {
	text: string;
	images: string[];
	turnSettings: QueuedTurnSettings;
	/** A person typed this edit in a modal. A script's edit takes the mark off the message. */
	byPerson?: boolean;
}

/**
 * What a modal's save did, for a modal that sends what the person typed somewhere that can refuse
 * it (a hosted agent's host): Edit Queued Message (`saveQueuedItemEdit()`) and Rename Tab. The
 * modal closes only on `saved`; otherwise it keeps the person's input and shows `reason` in it.
 */
export type ModalSaveOutcome = { saved: true } | { saved: false; reason: string };

/** One agent a held turn is waiting to hear from. */
export interface ConsultHoldTarget {
	targetSessionId: string;
	targetAgentName: string;
}

/** A settled consult: what the target said, or why it could not answer. */
export interface ConsultHoldReply extends ConsultHoldTarget {
	text: string;
	error?: string;
}

/** The consults a {@link QueuedItem} is waiting on (see `awaitingConsult`). */
export interface ConsultHold {
	pending: ConsultHoldTarget[];
	replies: ConsultHoldReply[];
	/**
	 * Set when the message asked for the consult to run FIRST ("check with
	 * @Backend first"): the source agent has not seen the message at all, so the
	 * released hold carries it (and its images) into the turn that answers it.
	 * Absent for a parallel consult, whose local turn is already running.
	 */
	deferred?: { message: string; images?: string[] };
}

/** A hand-off waiting for its turn to end (see `AITab.pendingMentionHandoff`). */
export interface MentionHandoff {
	/** The agents the turn's final answer goes to. */
	targets: ConsultHoldTarget[];
	/** The user's message, verbatim, relayed alongside the answer. */
	message: string;
	/**
	 * The turn's own place in a consult chain, when another agent's
	 * `maestro-cli dispatch` started it. The hand-off is then a delegation that
	 * agent set off, so it spends from that chain when it goes out. Absent when
	 * the user typed the message.
	 */
	sourceConsultChain?: ConsultChain;
	/**
	 * A hosted agent's turn runs on its host, so no local exit releases the hand-off: the host's
	 * tab state does (`followHostedHandoffs()`). `sent` once the host took the turn (`queueItemId`
	 * when it waits in the host's queue; `afterEntryId` the tab's last entry then), `running` once
	 * the host tab reads busy with it.
	 */
	hostTurn?: {
		stage: 'sent' | 'running';
		queueItemId?: string;
		afterEntryId?: string;
		/** The host's queue frame showed `queueItemId` waiting. */
		seenQueued?: boolean;
		/**
		 * The start time of the turn it was queued behind (the tab's `thinkingStartTime` when it was
		 * first seen waiting; never overwritten).
		 */
		turnStartedAt?: number;
		/**
		 * When it left the host queue with no start seen (this machine's clock, compared only with
		 * it): past `HOST_QUEUE_START_GRACE_MS` it counts as removed.
		 */
		goneAt?: number;
		/**
		 * The mirror's count of whole host-queue reads when it was last seen waiting (or sent). A
		 * read since then (a reconnect) may have missed its named exit: the tab's state decides.
		 */
		readsAtSeen?: number;
		/** How many images the message carried (absent: none): an image-only message is matched by it. */
		imageCount?: number;
	};
}

export interface QueuedItem {
	id: string; // Unique item ID
	/** Increases only when a failed dispatch restores this ID. Older removals must not erase it. */
	dispatchRecoveryGeneration?: number;
	timestamp: number; // When it was queued (for ordering)
	tabId: string; // Target tab for this item
	type: QueuedItemType; // 'message' or 'command'
	/** Set by known send paths; absent on legacy/programmatic items, which remain unattended. */
	querySource?: ProcessConfig['querySource'];
	/**
	 * Sent by a dispatch, a scheduled prompt or a snooze wake, not typed by a person: the agent's
	 * Nudge Message stays off it. Not `querySource`, which also decides how a turn is attended.
	 */
	automated?: boolean;
	/** A person typed it here, and which words. Goes with it into the chat (`LogEntry.typed`). */
	typed?: TypedMark;
	// For messages
	text?: string; // Message text
	images?: string[]; // Attached images (base64)
	// For commands
	command?: string; // Slash command (e.g., '/commit')
	commandArgs?: string; // Arguments passed after the command (e.g., 'Blah blah' from '/speckit.plan Blah blah')
	commandDescription?: string; // Command description for display
	// Opaque renderer receipt. Its evidence lives only in queuedPrompt's WeakMap;
	// restored/cloned items must be requeued, never rebound to current settings.
	commandScope?: { readonly provider: ToolType };
	// Display metadata
	// Last-known tab label, snapshotted when the item was queued. This is a
	// FALLBACK only: the queue UI resolves the live tab name first (see
	// resolveQueuedItemTabName in utils/executionQueue.ts), so an item queued
	// into an unnamed tab does not keep reading "New" after auto-naming.
	tabName?: string;
	// Read-only mode tracking (for parallel execution bypass)
	readOnlyMode?: boolean; // True if queued from a read-only tab
	/** A Sketch Book restricted turn: runs read-only with the provider's sketch recipe (restricted-posture.ts). */
	sketchRestricted?: boolean;
	// A sender's own chips for this one message (Federation `TurnOverrides`): when set, they
	// replace the tab's read-only and save to History settings. See `withQueuedTurnOverrides`.
	turnReadOnly?: boolean;
	turnSaveToHistory?: boolean;
	// The message arrived over the Federation client protocol: the turn is a hosted agent's and
	// runs with `MAESTRO_HOSTED_TURN`, so its `ask` and `dispatch` stay on this host.
	hostedTurn?: boolean;
	// Force parallel: dispatches immediately when this tab finishes, skipping cross-tab wait
	forceParallel?: boolean;
	// Held/paused: kept in the queue (preserving order) but skipped by every
	// dispatch path until the user resumes it. See utils/executionQueue.ts.
	paused?: boolean;
	/**
	 * Waits in a hosted agent's HOST queue (`projectHostedSession()`): drawn as a queued card here,
	 * never run here. Remove and Hold / Resume act on the host.
	 */
	hostQueued?: boolean;
	/** The host queue item is a failed turn its host sends again by itself: no second copy. */
	hostHeldForRetry?: boolean;
	/**
	 * A host queue item whose images this window does not hold yet: an older desktop host said they
	 * were unchanged (`imagesKept`) before this window read them (M28). Its card draws none, so an
	 * Edit must not save it without them.
	 */
	hostImagesPending?: boolean;
	/**
	 * A hosted agent's message that is already an entry in its host's transcript (or drawn here):
	 * the send names it (`TurnInput.entryId`), so the message is drawn once. Set on the message of a
	 * turn a lost link cut, kept for a resend (`noteHostedTurnsCut()`).
	 */
	hostEntryId?: string;
	/**
	 * The bubble this machine drew for a hosted agent's message it kept while the host was not
	 * connected (`LogEntry.keptForHost`). Unlike `hostEntryId`, the host never had it: the send names
	 * it (`TurnInput.entryId`) so a host that takes the id writes the same entry, drawn once.
	 */
	keptEntryId?: string;
	/**
	 * On a desktop HOST: the id a Federation client named for this message (`TurnInput.entryId`).
	 * Its user entry takes that id when it runs (`markTabRunningQueuedItem()`), or is the entry
	 * the tab already holds under it, as a headless host writes it, so the client draws it once.
	 */
	entryId?: string;
	/** The computer it was sent from (`TurnInput.originHost`): its entry's `sentFrom`. */
	originHost?: string;
	/** Dispatch ID held until host admission and its pre-start baseline are complete. */
	pendingAdmissionId?: string;
	/** Host-journaled release revision. Pending ID remains provenance and a
	 * renderer safety barrier until the guarded native queue consumer claims it. */
	admissionRelease?: { generation: string };
	// Hold set when the process ownership probe cannot reach main. The
	// item becomes runnable only after bridge reconciliation confirms ownership.
	waitingForConnection?: boolean;
	// This message `@mentions` another agent, and that consult has NOT fired yet.
	// It fires when the item is dispatched (agentStore.processQueuedItem), so the
	// mentioned agent is pulled in at the moment the message becomes the agent's
	// turn - not when the user typed it into a queue that was minutes deep.
	crossAgentMention?: boolean;
	// The page-derived text of each Design Mode chip the send expanded into
	// `text` (each block without its note; see `expandDesignPicks`). It is page
	// content, not the user's words, so every re-plan of this item's `@mentions`
	// (the drain, an edit, a note-only edit too) reads `text` with it removed: a
	// picked page that says `@Other` must not consult Other.
	designPickPageText?: string[];
	// Queued with `planMentions: false` (its text is not the user's words, such
	// as a queued Design Mode pick). It can never consult another agent: an edit
	// keeps both mention flags off instead of re-planning them from the text.
	mentionsDisabled?: boolean;
	// The message is addressed ONLY at the mentioned agent(s) - it leads with an
	// `@agent` mention, so this agent does not answer it. Dispatching the item
	// fires the consult and nothing else: no spawn, no turn. It still occupies a
	// queue slot, because its POSITION is what the user is expressing ("finish
	// that, then ask them"). Always paired with `crossAgentMention`.
	crossAgentOnly?: boolean;
	// How the `@mention` runs, when the user PICKED it in the composer's routing
	// menu instead of leaving it to the wording. The drain re-plans from the text,
	// so without this the pick would be lost the moment the message queued.
	// Absent: the wording decides (`inferMentionTiming`).
	mentionRouting?: MentionRouting;
	// Maestro-generated continuation of a turn that @mentioned other agents
	// mid-message. The local agent answers in parallel with the consult but must
	// not FINISH before the reply arrives, so this item sits at the head of the
	// queue as a barrier for its tab: while set, it is not runnable and no later
	// item for the same tab may overtake it. Cleared (and `agentContext` filled
	// with the replies) once every consult settles. See
	// services/crossAgentConsultHold.ts.
	awaitingConsult?: ConsultHold;
	// Agent-only text prepended to the prompt at spawn and never rendered in the
	// transcript. Carries a consult's replies verbatim without repeating them in
	// the user bubble, where they are already shown as the consult's own reply.
	agentContext?: string;
	// Agent-only notes appended BEHIND the prompt at spawn and never rendered (a Federation
	// sender's `@mention` notes: a consult is running, the answer is handed off), as the drain
	// appends a mention's own notes (`TurnInput.agentNotes`).
	agentNotes?: string;
	// A `dispatch --notify-on-complete` wake that main queued because this tab was
	// mid-turn: another agent reporting back, not the user's message. It runs as
	// its own turn when the tab goes idle and is never steered into the running
	// one (see getSteerEligibility).
	dispatchCallback?: boolean;
	// Model/effort captured when the user queued this item. Both the spawn and
	// the transcript pills read it, so a queued turn runs under - and is labeled
	// with - the configuration it was queued with, not whatever is selected by
	// the time the queue drains. Undefined only on items queued by older builds.
	turnSettings?: QueuedTurnSettings;
	// This item is a refused message being asked again on a Refusal model
	// (services/refusalSideStep.ts). `turnSettings` then names that model and stays as
	// it is through any retry.
	refusalReask?: boolean;
	// What was refused first and which Refusal models were asked since, this item's
	// included. A refusal of this item goes to the next model of the list; without a
	// chain it is shown.
	refusalChain?: RefusalChain;
	// Run this turn in a provider session of its own, and leave the tab's session
	// as it is: the turn carries what it needs in `agentContext`, for a model that
	// cannot hold (or should not be sent) the whole conversation. The answer is
	// handed to the tab's own model with its next message (services/detachedTurn.ts).
	detachedSession?: boolean;
	// The place in a consult chain the turn this item starts takes, set when
	// another agent's `maestro-cli dispatch` put the item here. It rides the item
	// to the spawn, however long the item waits and whichever tab it drains in,
	// so the delegated turn's own consults spend the chain it descends from
	// (shared/consultBudget.ts). Absent on everything the user queued.
	consultChain?: ConsultChain;
	// Auto Drive wrote this message when the tab's last turn ended
	// (services/autoDrive.ts). Its transcript entry and its card say so. Editing
	// the message, or merging one of the user's into it, makes it the user's own.
	autoDrive?: boolean;
}

export interface WorkLogItem {
	id: string;
	title: string;
	description: string;
	timestamp: number;
	relatedFiles?: number;
}

// Renderer-specific HistoryEntry extends the shared base with UI-specific fields
export interface HistoryEntry extends BaseHistoryEntry {
	achievementAction?: 'openAbout'; // If set, this entry has an action button to open the About/achievements panel
}

// Worktree path validation state (used by useWorktreeValidation hook)
export interface WorktreeValidationState {
	checking: boolean; // Currently validating the path
	exists: boolean; // Path exists on disk
	isWorktree: boolean; // Path is an existing git worktree
	currentBranch?: string; // Current branch if it's a git repo
	branchMismatch: boolean; // Target branch differs from current branch
	sameRepo: boolean; // Worktree belongs to the same repository
	hasUncommittedChanges?: boolean; // Has uncommitted changes (blocks checkout)
	error?: string; // Validation error message
}

// GitHub CLI status for worktree PR creation
export interface GhCliStatus {
	installed: boolean; // gh CLI is installed
	authenticated: boolean; // gh CLI is authenticated
}

// Import BatchProcessingState for state machine integration
import type { BatchProcessingState } from '../hooks/batch/batchStateMachine';

// Batch processing state
export interface BatchRunState {
	isRunning: boolean;
	isStopping: boolean; // Waiting for current task to finish before stopping

	/**
	 * True when this entry is a read-only MIRROR of a run owned by a different
	 * Maestro client (see `useAutoRunStateMirror`). The run loop, its cursors,
	 * and the refs the control actions poke all live in the owning client, so a
	 * mirroring client can render the run but cannot steer it. Every mutator in
	 * `useBatchControlActions` / `useBatchKillAction` bails on a mirrored entry,
	 * and the controls that call them are disabled - a Stop button that quietly
	 * did nothing would be worse than no Stop button. Absent (not `false`) on a
	 * run this client actually owns.
	 */
	mirrored?: boolean;

	// State machine integration (Phase 11)
	// Tracks explicit processing state for invariant checking and debugging
	processingState?: BatchProcessingState;

	// Document-level progress (multi-document support)
	documents: string[]; // Ordered list of document filenames to process
	lockedDocuments: string[]; // Documents that should be read-only during this run (subset of documents)
	currentDocumentIndex: number; // Which document we're on (0-based)

	// Task-level progress within current document
	currentDocTasksTotal: number; // Total tasks in current document
	currentDocTasksCompleted: number; // Completed tasks in current document

	// Overall progress (grows as reset docs add tasks back)
	totalTasksAcrossAllDocs: number;
	completedTasksAcrossAllDocs: number;
	// Checked tasks the documents already held when the run first started, before
	// any restart it was resumed after. They count toward percent complete but took
	// no time in this run, so the ETA subtracts them before computing pace (see
	// `estimateAutoRunEta`). Unset when a resumed run's saved entry had no count.
	initialCompletedTasks?: number;

	// Loop mode
	loopEnabled: boolean;
	loopIteration: number; // How many times we've looped (0 = first pass)
	maxLoops?: number | null; // Max loop iterations (null/undefined = infinite)

	// Folder path for file operations
	folderPath: string;

	// Worktree tracking
	worktreeActive: boolean; // Currently running in a worktree
	worktreePath?: string; // Path to the active worktree
	worktreeBranch?: string; // Branch name in the worktree

	// Legacy fields (kept for backwards compatibility during migration)
	totalTasks: number;
	completedTasks: number;
	currentTaskIndex: number;
	scratchpadPath?: string; // Path to temp file
	originalContent: string; // Original scratchpad content for sync back

	// Prompt configuration
	customPrompt?: string; // User's custom prompt if modified
	// Per-run model override chosen in the launch modal (empty/absent = use the
	// session's configured model). Scoped to this run only and never persisted to
	// the session. Read by the exit-path synopsis so per-task synopses spawn under
	// the same model as the run's tasks, matching the CLI batch processor.
	runModelOverride?: string;
	// Resolved auto-resume policy for this run, stored so the agent-error
	// listener can read it back through `getBatchStateRef` at the moment a
	// failure lands. `null` means the run opted out. Resolved once at run start
	// rather than per error so a run keeps the terms it was launched under.
	autoResumePolicy?: import('../../shared/autorunAutoResume').AutoResumePolicy | null;
	// The model and effort the latest turn was sent with. A hint, the Auto model or
	// an agent edit can change them at any task. Unset until the first turn starts.
	currentTurn?: import('../../shared/autoRunTurn').AutoRunTurn;
	sessionIds: string[]; // Claude session IDs from each iteration
	startTime?: number; // Timestamp when batch run started
	cumulativeTaskTimeMs?: number; // Sum of actual task durations (most accurate work time measure)
	accumulatedElapsedMs?: number; // Accumulated active elapsed time (excludes sleep/suspend time)
	lastActiveTimestamp?: number; // Last timestamp when actively tracking (for pause/resume calculation)

	// Error handling state (Phase 5.10)
	error?: AgentError; // Current error if batch is paused due to agent error
	errorPaused?: boolean; // True if batch is paused waiting for error resolution
	errorDocumentIndex?: number; // Which document had the error (for skip functionality)
	errorTaskDescription?: string; // Description of the task that failed (for UI display)

	// Goal-Driven mode (Goal-Driven Auto Run). The following fields are only
	// meaningful when `goalMode` is true; in document/task mode they stay at their
	// defaults and are ignored. See src/shared/goalDriven/types.ts.
	goalMode?: boolean; // True when this run is pursuing a free-text goal (not documents)
	goalText?: string; // The goal being pursued, as the user wrote it. Absent on a mirror of an older host
	goalExitCriteria?: string; // What "done" looks like, as the user wrote it
	goalProgress?: number; // Latest self-reported progress toward the goal (0-100)
	goalRationale?: string; // One-line rationale accompanying the latest progress report
	goalIteration?: number; // Goal loops finished so far (0 while the first loop runs)
	goalLoops?: import('../../shared/goalDriven/types').GoalLoopStats; // Per-loop momentum readout, refreshed after each loop
	goalExitReason?: import('../../shared/goalDriven/types').GoalExitReason; // Why the goal run stopped

	// Work this run handed to other agents that is still running. Set only while
	// the run waits for it before its next turn (both modes); empty otherwise.
	// See src/shared/autoRunDelegation.ts.
	pendingDelegations?: import('../../shared/autoRunDelegation').AutoRunPendingDelegation[];

	// Live playbook status parsed from .maestro/STATUS.json (feature, phase,
	// tests, summary). Populated by the STATUS.json watcher while the run is
	// active; cleared when the file is deleted or the run completes.
	playbookStatus?: PlaybookStatus;
}

/**
 * Which autonomous surface credited a block of Conductor time. Both accrue into
 * `AutoRunStats.cumulativeTimeMs`; 'cue' additionally accrues into `cueTimeMs`
 * so the About card can show the Cue subset of the total.
 */
export type AchievementTimeSource = 'autoRun' | 'cue';

// BadgeUnlockRecord, AutoRunStats, and MaestroUsageStats are re-exported from
// shared/autoRunStatsMerge and shared/usagePeaks above.

// Onboarding analytics statistics (survives app restarts)
// These are stored locally only - no data is sent externally
export interface OnboardingStats {
	// Wizard statistics
	wizardStartCount: number; // Number of times wizard was started
	wizardCompletionCount: number; // Number of times wizard was completed
	wizardAbandonCount: number; // Number of times wizard was abandoned (exited before completion)
	wizardResumeCount: number; // Number of times wizard was resumed from saved state
	averageWizardDurationMs: number; // Average time to complete wizard (0 if none completed)
	totalWizardDurationMs: number; // Total cumulative wizard duration
	lastWizardCompletedAt: number; // Timestamp of last wizard completion (0 if never)

	// Tour statistics
	tourStartCount: number; // Number of times tour was started
	tourCompletionCount: number; // Number of times tour was completed (all steps)
	tourSkipCount: number; // Number of times tour was skipped before completion
	tourStepsViewedTotal: number; // Total tour steps viewed across all tours
	averageTourStepsViewed: number; // Average steps viewed per tour (completed + skipped)

	// Conversation statistics
	totalConversationExchanges: number; // Total user<->AI exchanges across all wizards
	averageConversationExchanges: number; // Average exchanges per completed wizard
	totalConversationsCompleted: number; // Number of wizard conversations that reached ready state

	// Auto Run document generation statistics
	totalPhasesGenerated: number; // Total Auto Run documents generated
	averagePhasesPerWizard: number; // Average documents per completed wizard
	totalTasksGenerated: number; // Total tasks generated across all documents
	averageTasksPerPhase: number; // Average tasks per document
}

/**
 * One browser Design Mode pick staged in a tab's composer as a chip.
 *
 * A pick no longer pastes its selector, computed styles and HTML into the
 * draft: it waits above the textarea as a chip (thumbnail, short label, note)
 * the user can review, annotate or remove. The full `text` block, followed by
 * the `note`, is expanded into the outgoing message at send time, and the
 * `screenshot` rides along after the staged images. The chip owns its
 * screenshot; it is never copied into `stagedImages`.
 */
export interface StagedDesignPick {
	id: string; // generateId()
	kind: DesignPickKind; // 'element' | 'region'
	label: string; // short: `button.cta "Sign up"` or `Region 640 x 220`
	url: string;
	note: string; // editable from the chip
	text: string; // full block from buildDesignModePrompt (note excluded; appended at send)
	screenshot: string | null; // data URL or maestro-image ref; owned by the chip, NOT in stagedImages
	createdAt: number;
}

// AI Tab for multi-tab support within a Maestro session
// Each tab represents a separate AI agent conversation (Claude Code, OpenCode, etc.)
export interface AITab {
	/** Transient native translation progress, shown in the existing busy pill. */
	translatingFrom?: ToolType;
	relayConversation?: import('../../shared/relayConversation').RelayConversationState;
	/** Durable conversation provenance, independent of whether a turn is running. */
	origin?: 'user' | 'auto' | 'relay';
	id: string; // Unique tab ID (generated UUID)
	agentSessionId: string | null; // Agent session UUID (null for new tabs)
	/** Native ownership captured by the host; absent on legacy tabs means unknown. */
	nativeSessionBinding?: ProviderTabSession['nativeSessionBinding'];
	name: string | null; // User-defined name (null = show UUID octet)
	starred: boolean; // Whether session is starred (for pill display)
	logs: LogEntry[]; // Conversation history
	/**
	 * Messages pinned in this tab (see `src/shared/messagePins.ts`). Belongs to
	 * this tab only: forking or sending the tab elsewhere does not copy it. The
	 * closed-tab stack keeps it, and it is mirrored to the provider session's
	 * origin record so a conversation reopened from History gets it back.
	 */
	pinnedMessages?: import('../../shared/messagePins').MessagePin[];
	agentError?: AgentError; // Tab-specific agent error (shown in banner)
	inputValue: string; // Pending input text for this tab
	/**
	 * Which rung of the bang ladder this tab's composer is on: `'shell'` means
	 * `inputValue` is a shell command line, `'ai'` means it is a plain-English
	 * request the model turns into one, and absent/`'off'` means it is a message
	 * for the agent. Persisted alongside inputValue so a draft restored after a
	 * tab switch or restart is still routed the way the user intended - the text
	 * alone can't say which.
	 *
	 * `true` is the legacy encoding of `'shell'`, still written by older builds
	 * and still on disk in existing sessions files. Always read it through
	 * `normalizeComposerCommandMode()` rather than testing it directly.
	 */
	commandMode?: ComposerCommandMode | boolean;
	stagedImages: string[]; // Staged images (base64) for this tab
	/**
	 * Design Mode picks staged in this tab's composer as chips, in the order they
	 * were picked (which is the order they expand at send). Absent means none, so
	 * a fresh tab literal needs no entry. Anything that clears `stagedImages` on
	 * an EXISTING tab must clear this too, or a sent or discarded draft leaves
	 * its chips behind. Persisted with the tab like `stagedImages`;
	 * `relocateSessionImages()` moves each inline `screenshot` out of the
	 * sessions file.
	 */
	stagedDesignPicks?: StagedDesignPick[];
	usageStats?: UsageStats; // Token usage for this tab
	createdAt: number; // Timestamp for ordering
	state: 'idle' | 'busy'; // Tab-level state for write-mode tracking
	readOnlyMode?: boolean; // When true, agent operates in plan/read-only mode
	permissionMode?: 'full' | 'standard' | 'readonly'; // Controls agent permission handling: full (bypass all), standard (default permission model), readonly (plan mode)
	saveToHistory?: boolean; // When true, synopsis is requested after each completion and saved to History
	lastSynopsisTime?: number; // Timestamp of last synopsis generation (for time-window context in prompts)
	showThinking?: ThinkingMode; // Controls thinking display: 'off' | 'on' (temporary) | 'sticky' (persistent)
	enterToSend?: boolean; // Per-tab send-key override; undefined inherits `enterToSendAI` setting. Toggling the chip or palette action stores an override here so new tabs continue using the global default.
	customModel?: string; // Per-tab model override; falls back to session.customModel, then agent default
	customEffort?: string; // Per-tab effort/reasoning override; falls back to session.customEffort, then agent default
	cyberAccessProgram?: CodexCyberAccessProgram; // Codex only: per-tab Daybreak override; falls back to session.cyberAccessProgram, then config.toml
	lastReportedModel?: string; // Provider-reported model for this tab's latest turn, not a spawn override
	awaitingSessionId?: boolean; // True when this tab sent a message and is awaiting its session ID
	thinkingStartTime?: number; // Timestamp when tab started thinking (for elapsed time display)
	scrollTop?: number; // Saved scroll position for this tab's output view
	hasUnread?: boolean; // True when tab has new messages user hasn't seen
	isAtBottom?: boolean; // True when user is scrolled to bottom of output
	pendingMergedContext?: string; // Context from merge that needs to be sent with next message
	/** `logs` already show what `pendingMergedContext` says, so a merge reads it once. Whatever replaces the context clears this. */
	pendingContextInLogs?: boolean;
	/** Destination-bound context queued by an inline mid-thread CLI switch (separate from merge context). */
	pendingProviderHandoff?: {
		fromProvider: ToolType;
		toProvider: ToolType;
		context: string;
		/** Carried across an empty visit (switch back then away without sending) so the parked boundary never advances falsely. */
		previousParkedAtLogId?: string;
		previousParkedAtTimestamp?: number;
	};
	autoSendOnActivate?: boolean; // When true, automatically send inputValue when tab becomes active
	wizardState?: SessionWizardState; // Per-tab inline wizard state for /wizard command
	isGeneratingName?: boolean; // True while automatic tab naming is in progress
	/**
	 * When set, this tab holds the persisted transcript of a cross-agent consult:
	 * another agent (`sourceSessionId` + `sourceTabId`) @mentioned this agent and
	 * the answer was written here. It is the continuity key - a later mention from
	 * the SAME source tab reuses this tab (and resumes its `agentSessionId`), while
	 * a mention from a fresh source tab creates a new consult tab. Absent on normal
	 * user-driven tabs.
	 */
	consultOrigin?: {
		/** The calling agent (session) that consulted this agent. */
		sourceSessionId: string;
		/** The AI tab within the calling agent the mention was typed in. */
		sourceTabId: string;
	};
	/**
	 * When set, this tab holds the persistent chat about one document: the
	 * conversation behind the File Preview's chat bubble.
	 *
	 * It is the continuity key, the same way `consultOrigin` is. There is at most
	 * one chat per (agent, path), so reopening a document - after a tab switch,
	 * after a restart - finds this tab and shows its history rather than starting
	 * over. The binding lives on the tab so it is persisted, migrated and
	 * discarded with the conversation it describes, instead of being a side table
	 * of ids pointing at tabs that may no longer exist.
	 *
	 * A document chat is created `hidden` and stays that way until the user pops
	 * it out (`revealAiTab`), so chatting about a file does not put a chip in the
	 * strip nobody asked for. Resetting the chat archives this binding: the fresh
	 * chat gets a new tab, and the old transcript remains in document history.
	 */
	documentOrigin?: {
		/** Absolute path of the document, as the owning agent sees it. */
		path: string;
		/** Retained in document history; excluded from active text and voice routing. */
		archived?: boolean;
	};
	/**
	 * When set, this tab is the "Sketch: <name>" tab a Sketch Book's `@bot`
	 * turns run in (spec section 5). It is the continuity key, like
	 * `documentOrigin`: one tab per sketch, found again after a restart, on the
	 * sketch's own provider session (Q3), never the tab that created the sketch.
	 */
	sketchOrigin?: {
		sketchId: string;
	};
	/**
	 * When true, the tab exists as a data container but is NOT surfaced in the tab
	 * strip or reachable by tab-cycling shortcuts. Set on consult tabs created by an
	 * inbound `@mention`: the consulted agent's workspace belongs to the user, and a
	 * mention typed in some OTHER agent must not spawn tabs there unprompted.
	 *
	 * The tab is revealed (flag cleared, permanently) the first time the user opens
	 * it deliberately - clicking the attribution header on the response bubble, which
	 * deep-links straight to this tab. See `revealAiTab`.
	 *
	 * Its `unifiedTabOrder` ref is kept while hidden, so revealing restores the tab
	 * to its original position rather than appending it to the end of the strip.
	 */
	hidden?: boolean;
	/**
	 * Set on a hidden tab main opened for work nobody is watching: a dispatch
	 * callback with no caller tab to return to (a Cue or bot run, a closed
	 * `--callback-tab`). While the tab stays hidden its turns end without a
	 * completion toast; the notification still goes to the Notification Center,
	 * the turn still writes History, and an agent error still surfaces as one.
	 * Revealing the tab makes it an ordinary tab again (see `isQuietCompletionTab`).
	 */
	quietCompletion?: boolean;
	/**
	 * On a hosted agent's tab: the `liftedTo.at` of the hosting during which the host reported
	 * this tab (`projectHostedSession()`). A tab the host reported and then stopped listing was
	 * closed on the host, so the record drops it too; a tab without it (or from an earlier
	 * hosting) is a conversation kept from before the move, and stays.
	 */
	hostSeenAt?: number;
	/**
	 * Transcript entry ids a message's Delete removed from this tab, bounded
	 * (`withDeletedEntryIds()`). A Federation client of this desktop drops them from the copy it
	 * drew; on a hosted agent's tab they cover the moment before the host's record names them.
	 */
	deletedEntryIds?: string[];
	/**
	 * Set while this idle hidden tab's transcript is a file on disk and not in `logs`. Rows in `logs`
	 * beside it are new ones, never the whole conversation. Read it through
	 * `isTranscriptParked()` / `tabHasTranscript()`, and bring the rows back with
	 * `ensureTabTranscript()`. See `docs/agent-guides/PARKED-TRANSCRIPTS.md`.
	 */
	parkedTranscript?: ParkedTranscript;
	/**
	 * On a hosted agent's tab: opened here while its host was not connected
	 * (`openHostedTabOrHere()`), and not yet made on the host. It is made there under this id when
	 * the link is back or at its first send (`createPendingHostTab()`); the host's first report of
	 * it clears the flag.
	 */
	pendingHostTab?: boolean;
	/**
	 * Set on a tab Quick Chat created (the hotkey-summoned floating chat window,
	 * see src/shared/quickChat.ts), or reopened. It is also `hidden` until the
	 * user keeps or opens it. A hidden one is deleted when the next chat starts,
	 * except a day's tab (src/shared/quickChatDaily.ts); a kept one is ordinary.
	 * Replies on these tabs never raise a completion toast: the user is reading
	 * them in the Quick Chat window.
	 */
	quickChat?: boolean;
	/**
	 * A hand-off armed by a message that asked for this turn's result to go to
	 * other agents ("then send what you find to @Backend"). When the turn ends
	 * cleanly, its final answer is forwarded to `targets` and this is cleared;
	 * Stop or a failed turn clears it without sending. Persisted with the tab so
	 * a renderer reload mid-turn does not lose it. See
	 * services/crossAgentHandoff.ts.
	 */
	pendingMentionHandoff?: MentionHandoff;
	/**
	 * Parked per-provider state for every provider this tab is NOT currently
	 * using. The live provider's values stay in `agentSessionId` / `nativeSessionBinding` /
	 * `usageStats` / `customModel` / `customEffort` / `runOn`, so this map never holds
	 * an entry for `resolveTabProvider(tab, session)`. Changing the provider swaps the
	 * live values with this map's entry rather than clearing them.
	 */
	providerSessions?: Partial<Record<ToolType, ProviderTabSession>>;
	/** Absent inherits the agent's provider; a named provider explicitly pins this tab. */
	tabProvider?: ToolType;
	/** Per-provider model source choice; absent inherits the matching harness default. */
	runOn?: RunOnTarget;
	/** Latest native owner awaiting lazy translation, even if the destination has an older slot. */
	pendingTranslation?: ToolType;
	/**
	 * The provider the user chose to continue this tab on without a conversion
	 * (`continueWithoutTranslation()`). A provider switch clears it.
	 */
	translationDeclinedFor?: ToolType;
	/**
	 * The provider that owns the turn most recently sent from this tab, captured
	 * at send time. Settings are codified when the user hits send, so a provider
	 * change made while a turn is in flight must not retarget that turn: the
	 * agent process keeps running under the old provider, and its session ID,
	 * usage, and exit events still belong to it when they land. Async handlers
	 * must resolve the owning provider through `resolveTurnProvider()` rather
	 * than reading the live `session.toolType`, or one provider's data gets
	 * written into another's slot. Undefined on a tab that has never sent.
	 */
	turnProvider?: ToolType;
	turnSessionId?: string;
	/**
	 * The latest turn runs, or ran, in a provider session of its own
	 * (`QueuedItem.detachedSession`), named once the provider reports it. Its id,
	 * usage and context reading are that session's and never become the tab's.
	 */
	turnDetached?: { agentSessionId?: string };
	/** The latest turn asked a refused message again (`QueuedItem.refusalChain`). */
	turnRefusalChain?: RefusalChain;
	/**
	 * That turn ran a tool. Kept here because the tool rows leave the transcript when the
	 * turn ends: a message is only handed on by itself when nothing was done for it yet.
	 */
	turnUsedTools?: boolean;
	/** Actual running Codex transport from main, including per-turn exec fallbacks. */
	turnCodexTransport?: CodexTransport;
	turnRunOnTarget?: RunOnTarget;
	turnRouting?: import('../../shared/modelTiers').TierRouting;
	/**
	 * The model and effort the most recent turn from this tab was sent with,
	 * captured at send time next to `turnProvider` and for the same reason:
	 * settings are codified when the user hits send, so changing the model or
	 * effort while a turn is in flight applies from the NEXT message. Assistant
	 * log entries copy these as they stream in, which is what lets the transcript
	 * attribute each response to the configuration that produced it. Undefined
	 * when the agent's own default was in force.
	 */
	turnModel?: string;
	turnEffort?: string;
	/**
	 * Where the most recent turn ran when the agent's model source was a source
	 * (`qwen3:latest · Ollama`), captured with the fields above. A label only:
	 * the launch reads the target itself from the agent record. Undefined for a
	 * turn on the provider's own model.
	 */
	turnRunOn?: string;
	/**
	 * The source behind `turnRunOn`, frozen with it: the agent's model source as
	 * it stood at send, or the place Auto chose. It is what the turn's stats row
	 * names (`query_events.run_on_endpoint` / `run_on_model`), so a target edited
	 * while the turn is in flight does not refile it. Undefined for a turn on the
	 * provider's own model.
	 */
	turnRunOnSource?: RunOnSourceTarget;
	/**
	 * Set when the most recent turn was sent on the Auto model: what the router
	 * answered and what the turn did with it (`shared/autoTurn.ts`). `pending`
	 * from the moment the turn takes the tab until the router answers, which is
	 * when `turnModel`, `turnEffort` and `turnRunOn` above become final. Its
	 * `runOn` is the place the launch uses, and what the NEXT turn's rule 1 reads
	 * as where this session ran. Undefined for a turn on a named model.
	 */
	turnAuto?: AutoTurnStamp;
	/** Codex Cyber Access Program the most recent turn was sent with; see `turnModel`. */
	turnCyberAccessProgram?: CodexCyberAccessProgram;
}

// A single "thinking item" - one busy tab within a session.
// Used by ThinkingStatusPill to show all active work across all agents.
/**
 * The agent fields the Thinking pill reads. An agent passes its `Session`, hosted agents included
 * (their Left Bar record, kept in step with the host).
 */
export type ThinkingItemAgent = Pick<
	Session,
	| 'id'
	| 'name'
	| 'state'
	| 'agentSessionId'
	| 'thinkingStartTime'
	| 'currentCycleTokens'
	// The pill names and stops a tab's turn on the tab's own provider (projectTabProvider).
	| 'toolType'
	| 'providerOverrides'
> &
	Partial<Pick<Session, 'customModel' | 'customEffort'>>;

export interface ThinkingItem<S extends ThinkingItemAgent = ThinkingItemAgent> {
	session: S;
	tab: AITab | null; // null for legacy sessions without tab-level tracking
}

// An Auto Run in progress on an agent other than the one being viewed. Auto Run
// never marks a tab busy, so these are not ThinkingItems; the pill lists them
// separately so work running elsewhere stays visible.
export interface BackgroundAutoRun {
	sessionId: string;
	sessionName: string;
	state: BatchRunState;
}

// Closed tab entry for undo functionality (Cmd+Shift+T)
// Stores tab data with original position for restoration
// This is the legacy interface for AI tabs only - kept for backwards compatibility
export interface ClosedTab {
	tab: AITab; // The closed tab data
	index: number; // Original position in the tab array
	closedAt: number; // Timestamp when closed
}

/**
 * File Preview Tab for in-tab file viewing.
 * Designed to coexist with AITab and future terminal tabs in the unified tab system.
 * File tabs persist across session switches and app restarts.
 */
/**
 * Navigation history entry for file preview breadcrumb navigation.
 * Tracks the files visited within a single file preview tab.
 */
export interface FilePreviewHistoryEntry {
	path: string; // Full file path
	name: string; // Filename for display
	scrollTop?: number; // Optional scroll position to restore
}

export interface FilePreviewTab {
	id: string; // Unique tab ID (UUID)
	path: string; // Full file path
	name: string; // Filename without extension (displayed as tab name)
	// User-assigned tab name. When set, it locks the displayed label and overrides
	// both the filename and the ambiguity-disambiguated label until the user clears it.
	customName?: string;
	extension: string; // File extension with dot (e.g., '.md', '.ts') - shown as badge
	content: string; // File content (stored directly for simplicity - file previews are typically small)
	scrollTop: number; // Saved scroll position
	searchQuery: string; // Preserved search query
	editMode: boolean; // Whether tab was in edit mode
	editContent: string | undefined; // Unsaved edit content (undefined if no pending changes)
	// The file `editContent` was typed for. Written with the draft by `nextEditContentPath()` and
	// read only while a draft exists: Save refuses to write a draft anywhere else. A draft saved
	// before this field existed has none and is taken to belong to `path`.
	editContentPath?: string;
	createdAt: number; // Timestamp for ordering
	// When the tab started showing its current path (ms). Differs from createdAt
	// once an open replaces the file in this tab. The User Journey dwell time on
	// close counts from here; tabs that predate it fall back to createdAt.
	openedAt?: number;
	lastModified: number; // Timestamp (ms) when file was last modified on disk (for refresh detection)
	// SSH remote support
	sshRemoteId?: string; // SSH remote ID for re-fetching content if needed
	isLoading?: boolean; // True while content is being loaded (for SSH remote files)
	loadRequestId?: string; // While isLoading, the in-flight fs:readFile requestId - cancelled if the tab is closed mid-load
	contentEvicted?: boolean; // True when clean inactive tab content was dehydrated LRU and must re-read from disk when shown
	loadError?: string; // Retryable error message when reading/rehydrating file content from disk failed
	// Navigation history for breadcrumb navigation (per-tab)
	navigationHistory?: FilePreviewHistoryEntry[]; // Stack of visited files
	navigationIndex?: number; // Current position in history (-1 or undefined = at end)
	// Preview tier override (per-tab). When set, forces the FilePreview to use
	// this tier regardless of file size. Cleared on tab close. Used by the
	// PreviewTierChip in the header so users can escalate (Rich → Fast for
	// performance) or de-escalate (Fast → Rich for full features) at will.
	previewTierOverride?: 'rich' | 'fast' | 'giant';
	// HTML render mode (per-tab). When true on a .html/.htm file, the preview
	// renders the document in a sandboxed iframe instead of showing source.
	// Toggled via the Globe icon in the FilePreview header.
	htmlRenderMode?: boolean;
	// Transient request to scroll the file editor to a specific 1-based line on
	// next render. Set when a maestro://file/...#L<n> deep link opens this tab;
	// FilePreview consumes it (flips to edit mode if needed, scrolls + places
	// the caret) and then clears it.
	pendingScrollToLine?: number;
	// Transient request to land on a heading, by slug. Set when a link that names
	// one (`[[Note#Heading]]`, `Note.md#heading`) or `open-file --heading` opens
	// this tab; FilePreview scrolls to it in whatever mode it is in, then clears it.
	pendingScrollToHeading?: string;
}

/**
 * Terminal Tab - represents a PTY shell session with full terminal emulation via xterm.js.
 * Unlike AITab (which stores logs), TerminalTab relies on xterm.js to manage its own scrollback
 * buffer; XTerminal snapshots it to disk outside the sessions JSON (terminalScrollback IPC) so
 * it survives a restart. The PTY process is identified by pid (0 = not yet spawned / lazy init).
 */
export interface TerminalTab {
	id: string; // Unique tab ID (UUID)
	name: string | null; // User-defined name; null displays "Terminal N" (auto-numbered)
	shellType: string; // Shell binary name, e.g. 'zsh', 'bash', 'sh'
	pid: number; // PTY process ID; ConPTY may report 0 even after initialization
	/** Runtime-only: successful host PTY creation/attachment, independent of its PID. */
	ptyInitialized?: boolean;
	cwd: string; // Current working directory for this shell session
	createdAt: number; // Unix timestamp (ms) when the tab was created
	state: 'idle' | 'busy' | 'exited'; // PTY lifecycle state
	exitCode?: number; // Exit code when state === 'exited'
	scrollTop?: number; // Saved scroll position (restored on tab re-focus)
	searchQuery?: string; // Preserved search query for the xterm.js search addon
	// Stable, monotonic, per-session readable id used by the coworking MCP server
	// (e.g. shown as "term:3"). Assigned on add, never reused on close. Undefined
	// for tabs that predate the coworking feature; treated as "no pill, no MCP exposure."
	coworkingId?: number;
	// Command to run automatically each time the PTY is spawned for this tab
	// (e.g. on app restart). Empty/undefined disables the feature.
	startupCommand?: string;
	// Working directory for the startup command. When set, the PTY is spawned in
	// this directory. Falls back to tab.cwd / session.cwd when unset.
	startupCommandCwd?: string;
	/** Retain a completed one-shot terminal so its output can be read. */
	keepOpenOnExit?: boolean;
	/** The computer its shell is on, by name, as reported at the last start. Read it through
	 *  `terminalTabComputer()`. */
	computer?: string;
}

/**
 * Reference to any tab in the unified tab system.
 * Used for unified tab ordering across different tab types.
 *
 * The `'group'` kind lets a tiled TabGroup appear as a single entry in the tab
 * strip. Unlike the other kinds (which point at a tab in aiTabs/filePreviewTabs/
 * terminalTabs/browserTabs), a group ref's `id` points at a TabGroup in
 * `Session.tabGroups`; the group's own layout still references the underlying
 * tabs by leaf. See PanelLayoutNode below.
 */
export type UnifiedTabRef = {
	type: 'ai' | 'file' | 'terminal' | 'browser' | 'sketch' | 'group';
	id: string;
};

/**
 * Unified tab entry for rendering in TabBar.
 * Discriminated union that includes the full tab data for each type.
 * Used by TabBar to render both AI and file tabs in a single list.
 */
export type UnifiedTab =
	| { type: 'ai'; id: string; data: AITab }
	| { type: 'file'; id: string; data: FilePreviewTab }
	| { type: 'terminal'; id: string; data: TerminalTab }
	| { type: 'browser'; id: string; data: BrowserTab }
	| { type: 'sketch'; id: string; data: SketchTab }
	| { type: 'group'; id: string; data: TabGroup };

/**
 * A node in a recursive split-pane layout tree (tmux-style tiling).
 *
 * A leaf does NOT own tab data - it references an existing tab by
 * `{ type, id }` (a UnifiedTabRef). The actual tab lives in its current
 * `aiTabs`/`filePreviewTabs`/`terminalTabs`/`browserTabs` array, so tiling a
 * tab never copies or moves its state; the layout only describes where the
 * tab renders. A split arranges its children horizontally (`row`) or
 * vertically (`column`), with `sizes` holding one fractional weight per child
 * (weights sum to 1).
 */
export type PanelLayoutNode =
	| { kind: 'leaf'; id: string; tab: UnifiedTabRef }
	| {
			kind: 'split';
			id: string;
			direction: 'row' | 'column';
			children: PanelLayoutNode[];
			sizes: number[];
	  };

/**
 * A tiled pane's content-box rectangle relative to the main-panel container,
 * published by TiledLayout so keep-alive terminal/browser overlays can be
 * repositioned onto each pane (they live at the panel level and can't render
 * inline). See MainPanelContent / TiledLayout (Phase 04 tab tiling).
 */
export interface PaneRect {
	top: number;
	left: number;
	width: number;
	height: number;
}

/** Pane rects keyed by `tabRefKey` (e.g. `terminal:<id>` / `browser:<id>`). */
export type PaneRects = Map<string, PaneRect>;

/**
 * A tiled group of tabs shown as one entry in the tab strip.
 *
 * `layout` is the recursive split tree whose leaves reference existing tabs
 * (see PanelLayoutNode - leaves never own tab data). `focusedPaneId` is the id
 * of the leaf node that currently has focus within the group (null when none).
 * Groups live on `Session.tabGroups` and are strictly intra-session.
 */
export interface TabGroup {
	id: string;
	name: string;
	/**
	 * Optional emoji shown on the group's chip in place of the default grid glyph.
	 * Picked via the shared emoji selector (the same one agent-list groups use).
	 * Undefined/empty falls back to the grid icon. Rides `Session.tabGroups` through
	 * persistence, so it survives restarts.
	 */
	emoji?: string;
	layout: PanelLayoutNode;
	focusedPaneId: string | null;
	createdAt: number;
}

/**
 * Where a closed tab sat inside a tiled group, captured at close time so
 * Cmd+Shift+T can put the pane back in its tile instead of appending a
 * standalone chip to the end of the strip.
 *
 * The pane is described relative to an ANCHOR (its nearest sibling leaf's tab
 * ref) rather than by leaf id or index: leaf ids are regenerated whenever the
 * tree is rebuilt, and a bare index goes stale as soon as another pane moves.
 * An anchor survives both, and is what the restore re-splits against.
 *
 * `groupName`/`groupEmoji` are kept so a group that AUTO-DISSOLVED on the way
 * down to one pane can be recreated with its original identity intact.
 */
export interface ClosedTabTilePlacement {
	/** Group the pane belonged to at close time (reused when recreating it). */
	groupId: string;
	groupName: string;
	groupEmoji?: string;
	/** Nearest sibling leaf's tab ref - the pane the restore splits against. */
	anchorRef: UnifiedTabRef;
	/** Direction of the split that held the closed pane and its anchor. */
	direction: 'row' | 'column';
	/** True when the closed pane sat before (left of / above) the anchor. */
	before: boolean;
}

/**
 * Unified closed tab entry for undo functionality (Cmd+Shift+T).
 * Can hold an AITab, FilePreviewTab, or TerminalTab with type discrimination.
 * Uses unifiedIndex for restoring position in the unified tab order, or
 * `tilePlacement` when the tab was a pane in a tiled group.
 */
type ClosedTabEntryBase = {
	unifiedIndex: number;
	closedAt: number;
	/** Set only when the tab was tiled at close time; undefined for standalone tabs. */
	tilePlacement?: ClosedTabTilePlacement;
};

export type ClosedTabEntry =
	| ({ type: 'ai'; tab: AITab } & ClosedTabEntryBase)
	| ({ type: 'file'; tab: FilePreviewTab } & ClosedTabEntryBase)
	| ({ type: 'terminal'; tab: TerminalTab } & ClosedTabEntryBase)
	| ({ type: 'browser'; tab: BrowserTab } & ClosedTabEntryBase)
	| ({ type: 'sketch'; tab: SketchTab } & ClosedTabEntryBase);

/**
 * A snoozed AI tab, held out of the tab bar until `wakeAt`.
 *
 * Snoozing removes the tab from `aiTabs` entirely (rather than flagging it in
 * place) so every consumer of the tab list - rendering, Cmd+1..9 navigation,
 * cross-tab search, the thinking pill - hides it with no extra filtering. The
 * shape mirrors {@link ClosedTabEntry} because waking reuses the same
 * restore-at-original-position logic as reopening a closed tab.
 *
 * Both lists persist, but differently: `unifiedClosedTabHistory` stores each
 * closed tab as a pointer (no transcript when the provider can give it back, no
 * file content; see src/shared/closedTabHistory.ts), while a snooze keeps its
 * tab's newest logs, because a snoozed tab comes back verbatim.
 */
/**
 * How a snooze ended. All three mean "no longer snoozed", but the distinction
 * is what makes the history readable: a tab that came back on schedule reads
 * very differently from one the user gave up on.
 */
export type SnoozeResolution = 'woke' | 'unsnoozed' | 'dismissed';

/**
 * A completed snooze, kept for the history log.
 *
 * Deliberately a flat record rather than a reference to the tab: the tab may
 * since have been closed, renamed, or had its agent deleted, and the history
 * should still read correctly. It stores what was true when the snooze ended.
 */
export interface SnoozeHistoryEntry {
	id: string; // History entry ID
	label: string; // Tab label at resolution time
	sessionId: string; // Owning agent (may no longer exist)
	sessionName: string; // Agent name at resolution time
	tabId: string; // Restored tab ID (stale once that tab is closed)
	note?: string; // The reminder message, the reason this mattered
	snoozedAt: number; // When the user snoozed it
	wakeAt: number; // When it was scheduled to return
	resolvedAt: number; // When it actually returned or was discarded
	resolution: SnoozeResolution;
}

/**
 * Fields every snooze carries, whatever kind of tab it parked.
 *
 * Split out so the union below only has to say what differs - the `type` tag
 * and the tab payload it discriminates.
 */
interface SnoozedTabEntryBase {
	id: string; // Snooze ID (stable across edits, used for list keys and wake dedupe)
	unifiedIndex: number; // Position in unifiedTabOrder at snooze time (restore target)
	snoozedAt: number; // When the user snoozed it
	wakeAt: number; // When it should come back (ms epoch)
	note?: string; // Optional note-to-self surfaced in the wake notification
	// Optional prompt sent to the agent the moment the tab is restored. Only an
	// AI tab (or a group with an AI pane) can carry one - see
	// `resolveWakePromptTabId` in utils/snoozeHelpers.ts.
	wakePrompt?: string;
}

/**
 * The free-text a snooze carries. Both fields are optional and both are edited
 * together in the snooze dialog, so they travel as one object rather than as a
 * growing tail of positional arguments.
 *
 * On a reschedule the two are read per field: an absent field keeps whatever
 * the snooze already had, and an empty string clears it.
 */
export interface SnoozeContent {
	/** Note-to-self, surfaced in the wake notification and the return card. */
	note?: string;
	/** Prompt dispatched to the agent the instant the tab comes back. */
	wakePrompt?: string;
}

/**
 * A snoozed tab of any kind, held out of the tab bar until `wakeAt`.
 *
 * Shaped after {@link UnifiedTab} rather than {@link ClosedTabEntry}: the two
 * are near-identical, but `UnifiedTab` is the one whose payload is guaranteed
 * non-null, and a nullable tab here would force a null check at every restore
 * site to describe a state that cannot happen.
 *
 * What survives a snooze differs by kind, and the difference is the point:
 * - `ai` restores verbatim, transcript and provider session intact.
 * - `file` / `browser` restore from persisted state (path, URL). The file's
 *   contents may have changed underneath, and its path may be gone entirely -
 *   the wake path re-validates.
 * - `terminal` restores the tab and its position, NOT the shell. A PTY cannot
 *   be parked; it comes back as a fresh shell at the same cwd. That is the
 *   promise: the layout survives, the process does not.
 * - `group` parks a whole tiled group. See {@link SnoozedGroupPayload}.
 */
export type SnoozedTabEntry =
	| ({ type: 'ai'; tab: AITab } & SnoozedTabEntryBase)
	| ({ type: 'file'; tab: FilePreviewTab } & SnoozedTabEntryBase)
	| ({ type: 'terminal'; tab: TerminalTab } & SnoozedTabEntryBase)
	| ({ type: 'browser'; tab: BrowserTab } & SnoozedTabEntryBase)
	| ({ type: 'sketch'; tab: SketchTab } & SnoozedTabEntryBase)
	| (SnoozedGroupPayload & SnoozedTabEntryBase);

/**
 * One pane of a snoozed group - the same per-kind payload the single-tab
 * variants carry, minus the snooze bookkeeping, which lives on the group.
 * A group never nests, so `group` is not a member kind.
 */
export type SnoozedGroupMember =
	| { type: 'ai'; tab: AITab }
	| { type: 'file'; tab: FilePreviewTab }
	| { type: 'terminal'; tab: TerminalTab }
	| { type: 'browser'; tab: BrowserTab }
	| { type: 'sketch'; tab: SketchTab };

/**
 * A parked tiled group.
 *
 * `group` carries the whole {@link TabGroup} - crucially its `layout` tree and
 * `focusedPaneId` - so the wake replays the arrangement verbatim rather than
 * re-deriving it from a member list. Split direction, sizes and the focused
 * pane are all inside `layout`, which is why nothing extra is stored for them.
 *
 * `members` holds each pane's tab, because the layout tree only references
 * panes by `UnifiedTabRef` and those tabs are removed from the session while
 * the group sleeps. Order is the tree's own leaf order, so a restore that has
 * to drop a member (a file whose path is gone) can still rebuild the rest.
 *
 * Note the shape: this variant has `group`/`members` and NO `tab`. Anything
 * reading `entry.tab` must narrow on `type` first - the compiler enforces it.
 */
export interface SnoozedGroupPayload {
	type: 'group';
	group: TabGroup;
	members: SnoozedGroupMember[];
}

/** The group variant of {@link SnoozedTabEntry}, named so guards can return it. */
export type SnoozedGroupEntry = SnoozedGroupPayload & SnoozedTabEntryBase;

/** A delivered chat steer awaiting its transcript verdict (see Session.pendingSteers). */
export interface PendingSteer {
	/** Captured running owner; legacy records fall back to the queued item/tab. */
	provider?: ToolType;
	/** The steer id the socket answered with; verdicts carry the same id. */
	steerId: string;
	/** `{sessionId}-ai-{tabId}`, the process the text was typed into. */
	processKey: string;
	tabId: string;
	/** The queued item exactly as it left the queue, for putting it back. */
	item: QueuedItem;
	/** The user log entry the steer appended, removed again if the item goes back. */
	logEntryId?: string;
}

export interface Session {
	providerMigration?: ProviderMigrationState;
	providerTranslationQueuedOrigins?: Record<string, ToolType>;
	providerTranslationHistoryMappings?: HistoryTranslationMapping[];
	projectKnowledge?: ProjectKnowledge;
	providerTranslationTabInventory?: Array<
		Pick<
			AITab,
			| 'id'
			| 'agentSessionId'
			| 'nativeSessionBinding'
			| 'providerSessions'
			| 'pendingTranslation'
			| 'tabProvider'
		>
	>;
	id: string;
	/**
	 * Lightweight single-thread conversation (`'conversation'`) vs long-lasting configured
	 * agent (`'agent'` or omitted). Single conversations group by project folder in Studio,
	 * hide multi-tab chrome when only one tab is open, auto-title from the first message,
	 * and can be promoted to a long-lasting agent at any time.
	 */
	sessionKind?: 'agent' | 'conversation';
	/** Browser tabs load through the machine the agent runs on. Unset means on; only `false` is stored. */
	remoteBrowserTunnel?: boolean;
	/** Timestamp (ms) when a lightweight thread was archived (hidden from active lists, reversible). */
	archivedAt?: number;
	/** Browser-only marker. Main restores omitted content on every partial save. */
	deferredContent?: import('../../shared/deferredSessionContent').DeferredSessionContent;
	groupId?: string;
	name: string;
	toolType: ToolType;
	state: SessionState;
	cwd: string;
	fullPath: string;
	projectRoot: string; // The agent's working directory root (used for provider session storage). Moves only through withWorkingDirectory()
	// Extra directories the agent may read from and/or write to beyond its
	// working directory. Prompt-level grants: rendered into the Maestro system
	// prompt as {{ADDITIONAL_DIRECTORIES}}, not enforced by a sandbox.
	additionalDirectories?: AdditionalDirectory[];
	// Peer agents this agent may reach on its own, without an @mention. The three
	// fields below are the stored SOURCES only. The roster the agent sees is
	// resolved from them at prompt-build time (group and worktree membership are
	// read live), so moving, renaming, or deleting an agent reshapes it with no
	// further configuration.
	//
	// Explicit rows. A row replaces any derived grant for that peer, so a row with
	// neither bit set is a deliberate exclusion.
	peerAgents?: PeerAgent[];
	// This agent's specialty, advertised in other agents' peer rosters.
	peerDescription?: string;
	// "Peers in my group": every other agent sharing this agent's groupId is a
	// peer at this access. Absent means the checkbox is off.
	groupPeerAccess?: PeerAccess;
	// "Worktree family": the agent's worktree parent and sibling worktree children
	// are peers at this access. Absent means the checkbox is off.
	worktreePeerAccess?: PeerAccess;
	// "All agents": every other agent in the fleet is a peer at this access,
	// including agents created later. Absent means the checkbox is off.
	allPeerAccess?: PeerAccess;
	/**
	 * The Additional Directory the Files panel is browsing, or undefined for the
	 * working directory. View state only: the agent still runs in `cwd`. Honored
	 * only while it is still one of `additionalDirectories`; resolve it with
	 * `resolveFileTreeRoot()` (src/shared/fileTreeRoot.ts), never read it raw.
	 */
	fileTreeRoot?: string;
	createdAt: number; // Timestamp when the session was created
	aiLogs: LogEntry[];
	// DEPRECATED: Legacy shell output logs - terminal tabs use xterm.js with direct PTY streaming
	shellLogs: LogEntry[];
	workLog: WorkLogItem[];
	contextUsage: number;
	// Usage statistics from AI responses
	usageStats?: UsageStats;
	inputMode: 'terminal' | 'ai';
	// AI process PID (for agents with persistent processes)
	// For batch mode agents, this is 0 since processes spawn per-message
	aiPid: number;
	// DEPRECATED: Replaced by terminalTabs[].pid - each terminal tab now has its own PTY pid
	terminalPid: number;
	port: number;
	// Live mode - makes session accessible via web interface
	isLive: boolean;
	liveUrl?: string;
	changedFiles: FileArtifact[];
	isGitRepo: boolean;
	// Git branches and tags cache (for tab completion)
	gitBranches?: string[];
	gitTags?: string[];
	gitRefsCacheTime?: number; // Timestamp when branches/tags were last fetched
	// Worktree configuration (only set on parent sessions that manage worktrees)
	worktreeConfig?: SessionWorktreeConfig;
	// Worktree child indicator (only set on worktree child sessions)
	parentSessionId?: string; // Links back to parent agent session
	worktreeBranch?: string; // The git branch this worktree is checked out to
	/** Studio: the checkout a thread's own worktree was made from, whose project it stays listed under. */
	worktreeOf?: string;
	// Whether worktree children are expanded in the sidebar (only on parent sessions)
	worktreesExpanded?: boolean;
	// Legacy: Worktree parent path for auto-discovery (will be migrated to worktreeConfig)
	// TODO: Remove after migration to new parent/child model
	worktreeParentPath?: string;
	// File Explorer per-session state
	fileTree: any[];
	fileExplorerExpanded: string[];
	fileExplorerScrollPos: number;
	fileTreeError?: string;
	/** Timestamp when file tree should be retried after an error (for backoff) */
	fileTreeRetryAt?: number;
	fileTreeStats?: {
		fileCount: number;
		folderCount: number;
		totalSize: number;
	};
	/** True when the last file tree load hit the entry cap and stopped early. */
	fileTreeTruncated?: boolean;
	/** Entry cap that was in effect when the file tree was last loaded. */
	fileTreeLoadedCap?: number;
	/**
	 * When the scan stopped solely at the `.maestro` always-visible ceiling
	 * rather than `fileTreeLoadedCap`, holds that `.maestro` cap so the banner
	 * reports the actual limit and Load more raises past it.
	 */
	fileTreeMaestroTruncatedCap?: number;
	/** The initial walk was stopped before a complete tree arrived. */
	fileTreeLoadStopped?: boolean;
	/** Loading progress for file tree (shown during slow SSH connections) */
	fileTreeLoadingProgress?: {
		directoriesScanned: number;
		filesFound: number;
		currentDirectory: string;
	};
	/** Whether file tree is currently loading (true = initial load, false = loaded or error) */
	fileTreeLoading?: boolean;
	/** Unix timestamp (seconds) of last successful file tree scan - used for incremental refresh */
	fileTreeLastScanTime?: number;
	// Shell state tracking
	shellCwd?: string;
	// Command history (separate for each mode)
	aiCommandHistory?: string[];
	shellCommandHistory?: string[];
	// Agent session ID for conversation continuity
	// DEPRECATED: Use aiTabs[activeIndex].agentSessionId instead
	agentSessionId?: string;
	// Pending jump path for /jump command (relative path within file tree)
	pendingJumpPath?: string;
	// Custom status message for the thinking indicator (e.g., "Agent is synopsizing...")
	statusMessage?: string;
	// Timestamp when agent started processing (for elapsed time display)
	thinkingStartTime?: number;
	// Token count for current thinking cycle (reset when new request starts)
	currentCycleTokens?: number;
	// Bytes received during current thinking cycle (for real-time progress display)
	currentCycleBytes?: number;
	// Tracks which mode (ai/terminal) triggered the busy state
	// Used to show the correct busy indicator message when user switches modes
	busySource?: 'ai' | 'terminal';
	// Execution queue for sequential processing within this session
	// All messages and commands are queued here and processed one at a time
	executionQueue: QueuedItem[];
	// Queued messages STEERED into a running turn whose transcript verdict has not
	// arrived yet. The item left executionQueue on `delivered`, so this is the only
	// copy until the verdict says it was taken (drop the record) or not (put it back
	// in the queue). Persisted so a reload cannot lose it. See services/chatSteering.ts.
	pendingSteers?: PendingSteer[];
	// Active time tracking - cumulative milliseconds of active use
	activeTimeMs: number;
	// Agent slash commands available for this session (fetched per session based on cwd)
	/** Discovery scope for agentCommands; an unscoped legacy list must be refreshed. */
	agentCommandsScope?: string;
	agentCommands?: { command: string; description: string; prompt?: string }[];
	/** Whether the full agent CLI slash-command probe has completed for this session. */
	agentCommandsProbed?: boolean;
	// Bookmark flag - bookmarked sessions appear in a dedicated section at the top
	bookmarked?: boolean;
	// Pianola flag - the single pinned autonomous-manager agent. Rendered at the
	// very top of the Left Bar, cannot be deleted/renamed/moved/bookmarked, and is
	// excluded from the normal session categories. Gated by the `pianola` Encore flag.
	isPianola?: boolean;
	// Quick Chat flag - the pinned lightweight scratchpad session for temporary
	// questions & ad-hoc chats. Uses a shared OS temp directory, never creates
	// folders in ~/Maestro, and stays separated from persistent project agents.
	isQuickChat?: boolean;
	// Pending AI command that will trigger a synopsis on completion (e.g., '/commit')
	pendingAICommandForSynopsis?: string;
	// Custom batch runner prompt (persisted per session)
	batchRunnerPrompt?: string;
	// Timestamp when the batch runner prompt was last modified
	batchRunnerPromptModifiedAt?: number;
	// Goal-Driven Auto Run: which Auto Run tab the user last used and the goal
	// config they entered, persisted so the modal reopens in the same mode with
	// the same inputs (NOT a playbook .md file). See src/shared/goalDriven/types.ts.
	// NOTE: named `autoRunDriveMode` (not `autoRunMode`) because `autoRunMode`
	// already exists above for the document editor's edit/preview state.
	autoRunDriveMode?: 'spec' | 'goal';
	autoRunGoalConfig?: import('../../shared/goalDriven/types').GoalRunConfig;
	// CLI activity - present when CLI is running a playbook on this session.
	// Shape lives in shared/types.ts (SessionCliActivity) so the persistence
	// diff comparator stays in lock-step with this producer's contract.
	cliActivity?: SessionCliActivity;

	// Tab management for AI mode (multi-tab Claude Code sessions)
	// Each tab represents a separate Claude Code conversation
	aiTabs: AITab[];
	// Currently active tab ID
	activeTabId: string;
	// Legacy AI-only stack of recently closed tabs (max 25, runtime-only, never
	// persisted). The unified stack below is the one Cmd+Shift+T pops and stores.
	closedTabHistory: ClosedTab[];
	// Tabs that were closed while still thinking - kept here so the thinking pill
	// can surface them until the underlying agent process finishes, or closed with
	// messages still queued. Entries are removed by the agent exit/error listeners.
	// Only the ones the execution queue still points at are persisted.
	orphanedThinkingTabs?: AITab[];
	// AI tabs the user snoozed. Held out of aiTabs until their wakeAt passes, then
	// restored by useSnoozeScheduler with a sticky notification. Persisted.
	snoozedTabs?: SnoozedTabEntry[];

	// File Preview Tabs - in-tab file viewing (coexists with AI tabs and terminal tabs)
	// Tabs are interspersed visually but stored separately for type safety
	filePreviewTabs: FilePreviewTab[];
	// Currently active file tab ID (null if an AI tab or terminal tab is active)
	activeFileTabId: string | null;

	// Browser Tabs - embedded web browsing (coexists with AI, file, and terminal tabs)
	browserTabs: BrowserTab[];
	// Currently active browser tab ID (null if an AI, file, or terminal tab is active)
	activeBrowserTabId: string | null;

	// Sketch Book tabs (Encore `sketchBook`). Each points at a sketch in the main
	// store; the drawing itself is never held here. Absent on agents that never
	// opened one, so a switched-off feature leaves no trace on the record.
	sketchTabs?: SketchTab[];
	// Currently active sketch tab ID (null or absent when another tab type is active)
	activeSketchTabId?: string | null;

	// Terminal tab management - each tab has its own PTY session with xterm.js rendering
	terminalTabs: TerminalTab[];
	// Currently active terminal tab ID (null if an AI or file tab is active)
	activeTerminalTabId: string | null;
	// Monotonic counter for TerminalTab.coworkingId (used by the coworking MCP server).
	// Increments on add, never decrements - readable ids never repeat within a session.
	nextCoworkingId?: number;

	// Unified tab ordering - determines visual order of all tabs (AI, file, browser, and terminal)
	unifiedTabOrder: UnifiedTabRef[];
	// Stack of recently closed tabs (AI, file, browser, and terminal) for undo, newest first
	// (max MAX_CLOSED_TAB_HISTORY). Used by Cmd+Shift+T to restore any recently closed tab.
	// Persisted as pointers via projectClosedTabHistory() in src/shared/closedTabHistory.ts:
	// a restored AI entry may have no logs and a file entry no content until
	// services/reopenedTabContent.ts reads them back. Absent on disk when empty.
	unifiedClosedTabHistory: ClosedTabEntry[];

	// Tab tiling (split panes) - each TabGroup renders several existing tabs side
	// by side inside one tab-strip chip. Groups reference tabs by leaf, so the
	// underlying tab data still lives in aiTabs/filePreviewTabs/etc.
	tabGroups: TabGroup[];
	// Currently active tab group id, or null when a standalone (non-tiled) tab is
	// active. When set to an existing group, the main panel renders that group's
	// tiled layout instead of the single-view content.
	activeGroupId: string | null;

	// Saved scroll position for terminal/shell output view
	terminalScrollTop?: number;
	// Draft input for terminal mode (persisted across session switches)
	terminalDraftInput?: string;

	// Auto Run panel state (file-based document runner)
	autoRunFolderPath?: string; // Persisted folder path for Runner Docs
	autoRunSelectedFile?: string; // Currently selected markdown filename
	autoRunContent?: string; // Document content (per-session to prevent cross-contamination)
	autoRunContentVersion?: number; // Incremented on external file changes to force-sync
	autoRunMode?: 'edit' | 'preview'; // Current editing mode
	autoRunEditScrollPos?: number; // Scroll position in edit mode
	autoRunPreviewScrollPos?: number; // Scroll position in preview mode
	autoRunCursorPosition?: number; // Cursor position in edit mode

	// File tree auto-refresh interval in seconds (0 = disabled)
	fileTreeAutoRefreshInterval?: number;

	// File preview navigation history (per-session to prevent cross-agent navigation)
	filePreviewHistory?: { name: string; content: string; path: string }[];
	filePreviewHistoryIndex?: number;

	// Nudge message - appended to every interactive user message (max 1000 chars)
	// Not visible in UI, but sent to the agent with each message
	nudgeMessage?: string;

	// Auto Drive - what a model answers on the user's behalf when a turn ends, and
	// which model does it. Absent means off. See shared/autoDrive.ts
	autoDrive?: AutoDriveSettings;

	// New session message - prefixed to the first message when creating a new session/tab
	// Not visible in UI, but sent to the agent with the initial message only
	newSessionMessage?: string;

	// Agent error state - set when an agent error is detected
	// Cleared when user dismisses the error or takes recovery action
	agentError?: AgentError;
	// Tab ID where the agent error originated (used for tab-scoped banners)
	agentErrorTabId?: string;

	// Whether operations are paused due to an agent error
	// When true, new messages are blocked until the error is resolved
	agentErrorPaused?: boolean;

	// SSH Remote execution status
	// Tracks the SSH remote being used for this session's agent execution
	sshRemote?: {
		id: string; // SSH remote config ID
		name: string; // Display name for UI
		host: string; // Remote host for tooltip
	};

	// SSH Remote context (session-wide, for all operations - file explorer, git, auto run, etc.)
	sshRemoteId?: string; // ID of SSH remote config being used (flattened from sshRemote.id)
	remoteCwd?: string; // Current working directory on remote host
	// Federation: local pointer to an agent on a host. Station rows include the stable SSH remote ID.
	liftedTo?: LiftedToPointer;
	// Federation: moved back from its host by the person (Move Back from Host, `maestro-cli
	// unlift`). Automatic Federation leaves it an SSH agent; Move to Host clears it.
	hostedOptOut?: boolean;
	// Federation: the host's copy a Move Back left behind (the host was down). The next Move to
	// Host of this agent replaces it instead of being refused for its name.
	leftOnHost?: LiftedToPointer;
	// Federation, on a host: the id of the agent this record was lifted from. A later Move to Host
	// of that agent may replace this record (`planAgentImport()`).
	liftedFromAgentId?: string;
	// Federation: home again, but the copy on its host was not removed yet (a crash, a lost link,
	// or an offline return). The come-home job removes it at the next launch (readHostCopyLeft()).
	hostCopyLeft?: HostCopyLeft;

	// Inline wizard state for /wizard command
	// Keeps per-session/per-tab wizard state for creating or iterating on Auto Run documents
	wizardState?: SessionWizardState;

	// Per-session agent configuration overrides
	// These override the global agent-level settings for this specific session
	customPath?: string; // Custom path to agent binary (overrides agent-level)
	customArgs?: string; // Custom CLI arguments (overrides agent-level)
	customEnvVars?: Record<string, string>; // Custom environment variables (overrides agent-level)
	// Env vars switched off in the editor: parked, never spawned with. See shared/types.ts.
	customEnvVarsDisabled?: Record<string, string>;
	// Local Models gateway: an HTTP proxy this agent's provider traffic goes
	// through. Applied at launch as the provider's base-URL variable unless the
	// agent's own env vars already set it. See shared/local-models/gateway.ts.
	gatewayUrl?: string;
	// How the Maestro token proxy carries this agent's requests when gatewayUrl
	// points at it. Absent means passthrough. See shared/local-models/token-proxy.ts.
	tokenProxyMode?: 'passthrough' | 'compress' | 'compress-early';
	// Retrieval: gives this agent's model the retrieve_compressed_original tool for
	// the lines a compressed tool result left out. Absent means on, false off. Has
	// effect only in compress or compress-early, and is cleared with the mode. See
	// OFF_TOKEN_PROXY_FIELDS in shared/local-models/token-proxy.ts.
	tokenProxyRetrieval?: boolean;
	// Model source: where this agent's model runs. Absent (or provider) is the
	// provider's own model; a source target points the same harness at a model on
	// a Local Models source at launch. See shared/local-models/run-on.ts.
	runOn?: RunOnTarget;
	// Tier targets: where a turn that asks for a model tier launches for this
	// agent (a provider model or a model source). An absent tier follows the
	// harness default, then the built-in table. See resolveTierTarget in
	// shared/modelTiers.ts.
	tierTargets?: TierTargets;
	// Background requests: where the Maestro token proxy sends this agent's side
	// requests (its CLI's small-model requests) when gatewayUrl points at the
	// proxy. Absent means the provider. See shared/local-models/background-requests.ts.
	backgroundRequests?: BackgroundRequests;
	// System One opt-out: true switches `maestro-cli s1` off for this agent while
	// it stays on for the others. Absent means the agent follows "Let agents use
	// System One". See isSystemOneOptedOut in shared/local-models/system-one-agent.ts.
	systemOneOptOut?: boolean;
	// Secret NAMES from bundle import, resolved by the CLI and Cue at launch. Carried, never read here. See shared/types.ts.
	requiredSecrets?: string[];
	customModel?: string; // Custom model ID (overrides agent-level)
	customEffort?: string; // Custom effort/reasoning level (overrides agent-level)
	customProviderPath?: string; // Custom provider path (overrides agent-level)
	customContextWindow?: number; // Custom context window size (overrides agent-level)
	/**
	 * Provenance of `customContextWindow` (finding AD1).
	 *
	 * `'user-edited'` means a human deliberately set this number and it outranks
	 * a provider-reported window. Anything else - including ABSENT, which is
	 * every value stored before AD1 shipped - means the value cannot be
	 * distinguished from a materialized creation-time default, so P1's
	 * precedence stands and the provider's own report wins.
	 *
	 * Deliberately NOT inferred from the value: an orphaned `400000` looks
	 * nothing like an agent default yet is not a choice either, so any
	 * value-comparison heuristic gets exactly the codex case wrong.
	 */
	contextWindowSource?: 'user-edited';
	documentGraphLayout?: MindMapLayoutType; // Document Graph layout algorithm preference (overrides global default)
	// Per-session SSH remote configuration (overrides agent-level SSH config)
	// When set, this session uses the specified SSH remote; when not set, runs locally
	sessionSshRemoteConfig?: {
		enabled: boolean; // Whether SSH is enabled for this session
		remoteId: string | null; // SSH remote config ID to use
		workingDirOverride?: string; // Override remote working directory
		syncHistory?: boolean; // When SSH is enabled: push entries to the remote's .maestro/history/
		shareHistoryToProjectDir?: boolean; // Mirror entries to the local project's .maestro/history/ (independent of SSH; for remote-controlled agents)
	};

	// SSH connection status - runtime only, not persisted
	// Set when background SSH operations fail (e.g., git info fetch on startup)
	sshConnectionFailed?: boolean;

	// Symphony contribution metadata (only set for Symphony sessions)
	symphonyMetadata?: SymphonySessionMetadata;

	// Per-session token-source opt-in (Claude Code only). When true, the spawner
	// runs through maestro-p (Time Limits / Max plan) instead of `claude --print`
	// (API Limits / per-token). The exact behavior is refined by `maestroPMode`.
	enableMaestroP?: boolean;
	// Refines `enableMaestroP`: 'interactive' always drives the maestro-p TUI,
	// 'dynamic' (default when absent) auto-switches between maestro-p and `claude
	// --print` based on the latest usage snapshot. Together the pair encodes the
	// three user-facing modes: API (enableMaestroP off), TUI (on + interactive),
	// Dynamic (on + dynamic). See `getClaudeTokenMode` in shared/claudeTokenMode.
	maestroPMode?: 'interactive' | 'dynamic';
	// Optional override for the maestro-p binary path. When empty/undefined,
	// the spawner uses the bundled script (`process.resourcesPath/maestro-p.js`
	// in packaged builds, `dist/cli/maestro-p.js` in dev).
	maestroPPath?: string;
	// Per-session Codex transport (Codex only). 'app-server' runs local
	// interactive chat turns on `codex app-server` so the Steer button can reach
	// them mid-turn; SSH, image, Auto Run and Cue turns stay on `codex exec`.
	// Absent means 'exec'. Experimental. Always read it through
	// `resolveCodexTransport` in shared/codexTransport, never directly.
	codexTransport?: CodexTransport;
	/** Optional native protocol control mode. Absent means the current transport. */
	harnessControlMode?: HarnessControlMode;
	/**
	 * Parked agent-level overrides (the per-session fields above that belong to
	 * one provider: path, args, env, model, effort, context window, token
	 * source) for every provider this agent is NOT currently using. The live
	 * provider's values stay in those fields, so this map never holds an entry
	 * for `toolType`. Changing the provider parks and restores through
	 * `switchAgentProvider()` rather than clearing them.
	 */
	providerOverrides?: Partial<Record<ToolType, ProviderAgentOverrides>>;

	// Agent Resilience (auto-retry). Both default ON - `undefined` reads as
	// enabled via `resilienceEnabled` in shared/agentConstants, so existing
	// agents get the behavior without a migration; only an explicit `false`
	// opts out. `retryOnAvailabilityErrors` covers transient upstream failures
	// (Overloaded/529/5xx) with 30s→30m backoff; `retryOnTokenExhaustion`
	// covers plan-quota exhaustion (wait-until-reset, else hourly).
	retryOnAvailabilityErrors?: boolean;
	retryOnTokenExhaustion?: boolean;

	// Codex only. When true, hitting a plan-quota wall spends one of the
	// account's rate-limit reset credits automatically instead of waiting for the
	// window to reopen. Defaults OFF, and unlike the two flags above that default
	// is deliberate rather than historical: credits are finite, expire, and
	// cannot be refunded, so unattended spending is something a user opts into
	// rather than something they discover after the fact. See
	// `shouldAutoSpendCredit` in shared/codexResetCredits for the (deliberately
	// narrow) conditions under which the automation actually fires.
	codexAutoResetOnExhaustion?: boolean;

	// Codex only. Renew this agent's login while it sits idle (on this computer or
	// on its SSH host), so it does not end. Defaults ON: only `false` is stored.
	// See `codexKeepAliveEnabled` in shared/codexKeepAlive.
	codexKeepAlive?: boolean;

	// Codex only. The Cyber access program (Daybreak) every turn of this agent
	// requests, sent as `--cyber-access-program`. Unset is Off: the flag is
	// omitted and the server default applies. Only some models accept a
	// program, per account; see shared/codexCyberAccess.
	cyberAccessProgram?: CodexCyberAccessProgram;

	// Last resolved Claude headless-mode state (only meaningful for Claude Code
	// sessions with `enableMaestroP === true`). The spawner writes this after
	// each `selectMode()` call so the context-window popover, sticky-limit
	// logic, and reactive replay all read from a single source of truth.
	claudeInteractive?: {
		mode: 'interactive' | 'api';
		modeReason: 'auto' | 'limit';
		lastUsageSnapshotKey?: string;
		/**
		 * Why the most recent TUI turn has no steering channel when the settings say
		 * it should (its SSH remote's maestro-p predates the steering relay). Absent
		 * when the turn can be steered. Written by the spawner with `mode`.
		 */
		steeringUnavailable?: import('../../shared/chatSteering').SteeringUnavailableReason;
	};
}

// AgentConfigOption, AgentCapabilities, and AgentConfig are re-exported from shared/types above

// ProcessConfig is re-exported from shared/processConfigTypes above

// DirectoryEntry and ShellInfo re-exported from shared/types above

// Custom AI command definition for user-configurable slash commands
export interface CustomAICommand extends CommandLevels {
	id: string;
	command: string; // The slash command (e.g., '/commit')
	description: string; // Short description shown in autocomplete
	prompt: string; // The actual prompt sent to the AI agent
	isBuiltIn?: boolean; // If true, cannot be deleted (only edited)
}

// Shared shape for bundled slash command packs (Spec Kit, OpenSpec, BMAD)
interface BundledSlashCommand {
	id: string;
	command: string;
	description: string;
	prompt: string;
	isCustom: boolean;
	isModified: boolean;
}

interface BundledCommandMetadata {
	lastRefreshed: string; // ISO date
	commitSha: string; // Git commit SHA or version tag
	sourceVersion: string; // Semantic version (e.g., '0.0.90')
	sourceUrl: string; // GitHub repo URL
}

export type SpecKitCommand = BundledSlashCommand;
export type SpecKitMetadata = BundledCommandMetadata;
export type OpenSpecCommand = BundledSlashCommand;
export type OpenSpecMetadata = BundledCommandMetadata;
export type BmadCommand = BundledSlashCommand;
export type BmadMetadata = BundledCommandMetadata;

// Leaderboard registration data for runmaestro.ai integration
export interface LeaderboardRegistration {
	// Required fields
	email: string; // User's email (will be confirmed)
	displayName: string; // Display name on leaderboard
	// Optional social handles (without @)
	twitterHandle?: string; // X/Twitter handle
	githubUsername?: string; // GitHub username
	linkedinHandle?: string; // LinkedIn handle
	discordUsername?: string; // Discord username (for @mentions in Discord posts)
	blueskyHandle?: string; // Bluesky handle (username.bsky.social or custom domain)
	// Registration state
	registeredAt: number; // Timestamp when registered
	emailConfirmed: boolean; // Whether email has been confirmed
	lastSubmissionAt?: number; // Last successful submission timestamp
	// Authentication
	clientToken?: string; // Client-generated token for polling auth status
	authToken?: string; // 64-character token received after email confirmation
	// Keyboard mastery data
	keyboardMasteryLevel?: number; // 0-4 (Beginner to Maestro)
	keyboardMasteryLevelName?: string; // Level name
	keyboardMasteryPercentage?: number; // 0-100
}

// LeaderboardRankingInfo is re-exported from shared/ipcContractTypes above

// Keyboard Mastery gamification types
export type KeyboardMasteryLevel = 'beginner' | 'student' | 'performer' | 'virtuoso' | 'maestro';

export interface KeyboardMasteryStats {
	usedShortcuts: string[]; // Array of shortcut IDs that have been used
	currentLevel: number; // 0-4 (Beginner to Keyboard Maestro)
	lastLevelUpTimestamp: number; // When user last leveled up
	lastAcknowledgedLevel: number; // Last level user dismissed celebration for
}

// LeaderboardSubmitResponse is re-exported from shared/ipcContractTypes above

// Encore Features - derived from ENCORE_FEATURE_DEFAULTS in shared/encoreFeatureDefaults.
// The original six flags are required; newer flags stay optional so older fixtures and
// persisted settings without those keys continue to type-check.
type RequiredEncoreFeatureKey =
	| 'directorNotes'
	| 'usageStats'
	| 'symphony'
	| 'maestroCue'
	| 'pianola'
	| 'plugins';

export interface EncoreFeatureFlags
	extends
		Pick<EncoreFeatureDefaults, RequiredEncoreFeatureKey>,
		Partial<Omit<EncoreFeatureDefaults, RequiredEncoreFeatureKey>> {}

// Director's Notes settings for synopsis generation
export interface DirectorNotesSettings {
	/**
	 * Who writes the synopsis. `agent` (the default; undefined counts as agent):
	 * a provider agent, picked by `autoSelectProvider` / `provider`, that reads
	 * the history files with its own tools. `local`: the model assigned to the
	 * `directors-notes` Local Models task (a catalog model, Maestro's model
	 * server, Ollama, LM Studio or another OpenAI-compatible server), handed the
	 * history inline.
	 */
	source?: DirectorNotesSynopsisSource;
	/**
	 * Agent type to use for synopsis generation when `autoSelectProvider` is off.
	 * Kept even while auto is on so toggling auto off restores the conductor's
	 * last manual pick rather than resetting to the first provider in the list.
	 */
	provider: ToolType;
	/**
	 * Pick the first installed supported provider at generation time instead of
	 * using `provider`. Defaults to true (undefined counts as on), so a fresh
	 * install generates a synopsis without anyone opening Settings, and a broken
	 * account is not a dead end when a second provider is present.
	 */
	autoSelectProvider?: boolean;
	/** Default lookback period in days (1-90) */
	defaultLookbackDays: number;
	/** Default AI Overview reading mode (Rich widget dashboard vs Plain markdown). Defaults to 'rich'. */
	defaultMode?: 'rich' | 'plain';
	/**
	 * Free-form description of where the fleet is trying to get to: the active
	 * projects, which agents belong to each, and what "done" looks like.
	 *
	 * Optional and empty by default. When blank the synopsis prompt is byte-for-byte
	 * what it has always been. When filled it is injected into the prompt, which
	 * prioritizes the named projects when reading history and asks for an extra
	 * `progress` narrative section measuring distance to the target.
	 */
	idealEndState?: string;
	/**
	 * Let the synopsis provider read the Computer History digests of the window,
	 * so every section draws on them. Undefined counts as off, and it has
	 * no effect while Computer History itself is off. Only the desktop app or the
	 * CLI can change it or get such a synopsis: screen history never reaches a
	 * browser.
	 */
	includeComputerHistory?: boolean;
	/** Custom path to the agent binary */
	customPath?: string;
	/** Custom arguments for the agent */
	customArgs?: string;
	/** Custom environment variables for the agent */
	customEnvVars?: Record<string, string>;
}

// Context management settings for merge and transfer operations
export interface ContextManagementSettings {
	autoGroomContexts: boolean; // Automatically groom contexts during transfer (default: true)
	maxContextTokens: number; // Maximum tokens for context operations (default: 100000)
	showMergePreview: boolean; // Show preview before merge (default: true)
	groomingTimeout: number; // Timeout for grooming operations in ms (default: 60000)
	preferredGroomingAgent: ToolType | 'fastest'; // Which agent to use for grooming (default: 'fastest')
	// Context window warning settings (Phase 6)
	contextWarningsEnabled: boolean; // Enable context consumption warnings (default: false)
	contextWarningYellowThreshold: number; // Yellow warning threshold percentage (default: 60)
	contextWarningRedThreshold: number; // Red warning threshold percentage (default: 80)
}
