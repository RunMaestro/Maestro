import type React from 'react';
import type { ForceSendEligibility, SteerEligibility } from '../../utils/executionQueue';
import type {
	Session,
	Theme,
	LogEntry,
	FocusArea,
	AgentError,
	QueuedItem,
	ModalSaveOutcome,
	QueuedItemEditPatch,
} from '../../types';
import type { FileNode } from '../../types/fileTree';
import type { TypedMark } from '../../../shared/typedWords';
import type Convert from 'ansi-to-html';
import type { RefusalSideStepRow } from './utils/refusalSideStepRows';

/** Structured result from summarizeToolInput for richer rendering */
export interface ToolSummary {
	/** Human-readable description (e.g. Bash description field) */
	description?: string;
	/** Primary content - command text or generic summary */
	detail: string;
}

export interface LogItemProps {
	log: LogEntry;
	index: number;
	isTerminal: boolean;
	isAIMode: boolean;
	theme: Theme;
	fontFamily: string;
	maxOutputLines: number;
	lastUserCommand?: string;
	// Expansion state
	isExpanded: boolean;
	onToggleExpanded: (logId: string) => void;
	/**
	 * Tool entries produced by a subagent this tool call spawned (claude-code's
	 * Task tool). Rendered indented under this entry's badge, collapsed behind a
	 * count until `isExpanded`. Undefined for every entry with no subagent.
	 */
	subagentLogs?: LogEntry[];
	// Local filter state
	localFilterQuery: string;
	filterMode: { mode: 'include' | 'exclude'; regex: boolean };
	activeLocalFilter: string | null;
	onToggleLocalFilter: (logId: string) => void;
	onSetLocalFilterQuery: (logId: string, query: string) => void;
	onSetFilterMode: (
		logId: string,
		update: (current: { mode: 'include' | 'exclude'; regex: boolean }) => {
			mode: 'include' | 'exclude';
			regex: boolean;
		}
	) => void;
	onClearLocalFilter: (logId: string) => void;
	// Delete state
	deleteConfirmLogId: string | null;
	onDeleteLog?: (logId: string) => number | null | Promise<number | null>;
	onSetDeleteConfirmLogId: (logId: string | null) => void;
	scrollContainerRef: React.RefObject<HTMLDivElement>;
	// Other callbacks
	setLightboxImage: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	copyToClipboard: (text: string) => void;
	// ANSI converter
	ansiConverter: Convert;
	// Markdown rendering mode for AI responses (when true, shows raw text)
	markdownEditMode: boolean;
	onToggleMarkdownEditMode: () => void;
	// Replay message callback (AI mode only)
	onReplayMessage?: (text: string, images?: string[], typed?: TypedMark) => void;
	// File linking support
	fileTree?: FileNode[];
	cwd?: string;
	projectRoot?: string;
	onFileClick?: (path: string) => void;
	// SSH remote ID for resolving image/file paths emitted by an agent running
	// on a remote host. Without it, LocalImage reads the path from the local
	// filesystem (which doesn't have the remote file) and the image fails.
	sshRemoteId?: string;
	// Error details callback - receives the specific AgentError from the log entry
	onShowErrorDetails?: (error: AgentError) => void;
	// Save to file callback (AI mode only, non-user messages)
	onSaveToFile?: (text: string) => void;
	// Publish to GitHub Gist (AI mode only, non-user messages, requires gh CLI)
	ghCliAvailable?: boolean;
	onPublishGist?: (text: string, messageId?: string) => void;
	publishedGistUrl?: string;
	// Fork conversation from this message (AI mode only, user messages and AI responses - source 'user' | 'ai' | 'stdout')
	onForkConversation?: (logId: string) => void;
	// Message pins (AI mode only, user messages and agent replies). `isPinned`
	// is a primitive so LogItem memo equality stays cheap.
	isPinned?: boolean;
	onTogglePin?: (log: LogEntry) => void;
	/** Open the pin panel (the pinned marker in the timestamp gutter). */
	onShowPins?: () => void;
	bionifyReadingMode: boolean;
	bionifyIntensity: number;
	bionifyAlgorithm: string;
	// Message alignment
	userMessageAlignment: 'left' | 'right';
	/**
	 * How long the agent took on this turn, in ms - user message to the last
	 * thing the agent emitted before the next one. Set only on the final reply
	 * of a turn (see `computeTurnDurations`); undefined everywhere else,
	 * including on every user message.
	 */
	responseDurationMs?: number;
	/** First attributed response, or a change from the preceding response's owner. */
	showTurnProvider?: boolean;
	/**
	 * The entry right below this one is a steered message stitched to the same
	 * turn (`steerJoinsRunningTurn`), so a stitched steer draws its connector on
	 * down to it instead of ending at its own header.
	 */
	steerRunContinues?: boolean;
	/** This tool call is held until the person allows it. */
	awaitsApproval?: boolean;
	/** Name the sending computer on user messages: several computers write to this conversation. */
	showSender?: boolean;
	/**
	 * This row's part in a side-stepped refusal (`refusalSideStepRows`): the
	 * message asked again, an entry of the Refusal model's answer, or the pill
	 * the question's header draws instead.
	 */
	refusalSideStepRow?: RefusalSideStepRow;
	/**
	 * Draw Codex's assistant directives (`:codex-followup[...]{...}`) as chips
	 * on this entry's markdown body. True only for a Codex agent: the syntax is
	 * Codex's own emitting convention, so the same string from any other
	 * provider is a message quoting the format.
	 */
	codexDirectives?: boolean;
	/**
	 * The AI tab this transcript is showing, so a clicked followup chip can name
	 * the conversation it came from. Absent leaves the chips inert - there is
	 * nowhere for a click to land without it.
	 *
	 * Both of these arrive as derived primitives from `TerminalOutput` rather
	 * than being read out of the session store inside `LogItem`, for the reason
	 * the Claude pill props give below: LogItem is memo'd per entry, and a store
	 * subscription per transcript row is a steep price for two strings the
	 * parent already holds.
	 */
	codexFollowupTabId?: string;
	// Claude mode pill - all passed as primitives so LogItem memo equality stays cheap.
	isClaudeCode: boolean;
	isAdaptiveMode: boolean;
	/** Display setting: when false the provider mode pill is suppressed entirely. */
	showProviderModePill: boolean;
	/** Studio: true when this thinking log is actively streaming in a busy tab. */
	isStreamingThinking?: boolean;
	/** Studio: elapsed reasoning duration in ms for settled thinking rows ("Thought for 14s"). */
	thinkingDurationMs?: number;
	/** A parent activity disclosure already controls this thought. */
	inlineThinking?: boolean;
	// Session recovery (session_not_found inline card). Only consumed when
	// log.recoveryAction is set; otherwise these props are ignored.
	sessionId: string;
	onSessionRecover?: (opts: {
		sessionId: string;
		tabId: string;
		lastUserPrompt: string;
		groomContext: boolean;
	}) => void;
	isRecoveringSession?: boolean;
	sessionRecoveryError?: string | null;
}

/**
 * The fields of an agent the transcript view reads, and no others. An agent passes
 * its `Session` (a hosted agent too: its Left Bar record). The optional fields only
 * feed history backfill, the Claude mode pill, and the come-home note on queued cards.
 */
export type TranscriptViewSession = Pick<
	Session,
	| 'id'
	| 'activeTabId'
	| 'aiTabs'
	| 'inputMode'
	| 'toolType'
	| 'cwd'
	| 'executionQueue'
	| 'deferredContent'
	| 'sessionSshRemoteConfig'
> &
	Partial<
		Pick<
			Session,
			| 'name'
			| 'sessionKind'
			| 'state'
			| 'busySource'
			| 'thinkingStartTime'
			| 'projectRoot'
			| 'remoteCwd'
			| 'sshRemoteId'
			| 'enableMaestroP'
			| 'maestroPMode'
			// Set while the agent is still moved onto a host: its queued cards say why they wait.
			| 'liftedTo'
		>
	>;

export interface TerminalOutputProps {
	session: TranscriptViewSession;
	/** Opens Git Diff. Given only where this device can review the agent's folder. */
	onReviewChanges?: () => void;
	/**
	 * Show the transcript without any action that writes: no message pins, no
	 * save to file, and no paging of older history from local provider files.
	 * Set for a Federation peer's mirrored agent.
	 */
	readOnly?: boolean;
	theme: Theme;
	fontFamily: string;
	activeFocus: FocusArea;
	outputSearchOpen: boolean;
	outputSearchQuery: string;
	outputSearchRegex: boolean;
	setOutputSearchOpen: (open: boolean) => void;
	setOutputSearchQuery: (query: string) => void;
	setOutputSearchRegex: (regex: boolean) => void;
	setActiveFocus: (focus: FocusArea) => void;
	setLightboxImage: (
		image: string | null,
		contextImages?: string[],
		source?: 'staged' | 'history'
	) => void;
	inputRef: React.RefObject<HTMLTextAreaElement>;
	logsEndRef: React.RefObject<HTMLDivElement>;
	maxOutputLines: number;
	onDeleteLog?: (logId: string) => number | null | Promise<number | null>; // Returns the index to scroll to after deletion
	onRemoveQueuedItem?: (itemId: string) => void; // Callback to remove a queued item from execution queue
	onTogglePauseQueuedItem?: (itemId: string) => void; // Callback to toggle held/paused state of a queued item
	onMergeQueuedItem?: (itemId: string) => void; // Fold a queued message into the one above it
	onEditQueuedItem?: (itemId: string, patch: QueuedItemEditPatch) => Promise<ModalSaveOutcome>; // Edit a queued message's text, images and turn settings
	onReorderQueuedItem?: (fromIndex: number, toIndex: number, tabId?: string) => void; // Reorder a queued item within the active tab's queue
	onForceSendQueuedItem?: (itemId: string) => void; // Callback to Force Send a queued item (parallel execution)
	forcedParallelEnabled?: boolean; // Whether forcedParallelExecution setting is on (gates Force Send button)
	/** Full Force Send eligibility for a queued item - see QueuedItemsList. */
	getForceSendContext?: (item: QueuedItem) => ForceSendEligibility | null;
	/** Chat steering: eligibility for injecting a queued item into the running turn. */
	getSteerContext?: (item: QueuedItem) => SteerEligibility | null;
	onSteerQueuedItem?: (itemId: string) => void;
	/**
	 * Whether this chat view answers the global Force Send keyboard shortcut
	 * (`maestro:triggerForceSendQueued`). The single view is the only chat on
	 * screen, so it defaults to true. A tiled group mounts one chat per AI pane,
	 * and the event is global - without this gate every pane with a queue would
	 * pop its own confirmation. Only the focused pane (the one the shared AI input
	 * targets) sets it.
	 */
	forceSendShortcutEnabled?: boolean;
	onInterrupt?: () => void; // Callback to interrupt the current process
	onScrollPositionChange?: (scrollTop: number) => void; // Callback to save scroll position
	onAtBottomChange?: (isAtBottom: boolean) => void; // Callback when user scrolls to/away from bottom
	initialScrollTop?: number; // Initial scroll position to restore
	initialIsAtBottom?: boolean; // Whether the tab was following the bottom when it lost focus; undefined means legacy tab / treated as "was at bottom"
	markdownEditMode: boolean; // Whether to show raw markdown or rendered markdown for AI responses
	setMarkdownEditMode: (value: boolean) => void; // Toggle markdown mode
	onReplayMessage?: (text: string, images?: string[], typed?: TypedMark) => void; // Replay a user message
	onForkConversation?: (logId: string) => void; // Fork conversation from a specific message
	fileTree?: FileNode[]; // File tree for linking file references
	cwd?: string; // Current working directory for proximity-based matching
	projectRoot?: string; // Project root absolute path for converting absolute paths to relative
	onFileClick?: (path: string) => void; // Callback when a file link is clicked
	onShowErrorDetails?: (error: AgentError) => void; // Callback to show the error modal (for error log entries)
	onFileSaved?: () => void; // Callback when markdown content is saved to file (e.g., to refresh file list)
	userMessageAlignment?: 'left' | 'right'; // User message bubble alignment (default: right)
	ghCliAvailable?: boolean; // Whether gh CLI is available for gist publishing
	onPublishMessageGist?: (text: string, messageId?: string) => void; // Callback to publish a single message as a gist
	onOpenInTab?: (file: {
		path: string;
		name: string;
		content: string;
		sshRemoteId?: string;
	}) => void; // Callback to open saved file in a tab
	// In-place recovery from session_not_found errors. Invoked by the
	// SessionRecoveryCard that renders inside system log entries carrying a
	// `recoveryAction` payload.
	onSessionRecover?: (opts: {
		sessionId: string;
		tabId: string;
		lastUserPrompt: string;
		groomContext: boolean;
	}) => void;
	isRecoveringSession?: boolean;
	sessionRecoveryError?: string | null;
}
