/**
 * A Cappella headless voice session service.
 *
 * Owns the whole session: lifecycle, the state machine from
 * `src/shared/acappella/session-state.ts`, the monotonic `seq` counter, and the
 * subscriber fan-out. Every client (the desktop HUD today, the iPhone later)
 * sees the identical event stream; none of them holds authoritative state.
 *
 * Two rules this file exists to enforce, both inherited by every later phase:
 *   - Nothing here may reference a BrowserWindow, the DOM, or a React store. The
 *     session is transport-agnostic because the phone is a peer client, not a
 *     port of the desktop UI. See docs/architecture/acappella/decisions/adr-002-main-process-session.md.
 *   - No concrete provider is ever imported. The trio arrives at construction so
 *     Phase 05 can swap Whisper/Kokoro/OpenAI in without touching this file.
 */

import {
	buildSpeechVocabulary,
	isVocabularyReadBack,
} from '../../shared/acappella/speech-vocabulary';
import type {
	VoiceSendState,
	DispatchAction,
	AgentVoiceScope,
	DocumentVoiceScope,
	InterruptSource,
	MicState,
	RosterAgent,
	VoiceEvent,
	VoiceEventBase,
	VoiceEventPayload,
	VoiceEventType,
	VoiceOrigin,
	VoiceScope,
	VoiceSessionErrorCode,
	VoiceWindowId,
	WakeSource,
} from '../../shared/acappella/protocol';
import {
	applyDocumentScope,
	documentScopeName,
	isDocumentScope,
	voiceScopeAgentId,
} from '../../shared/acappella/document-scope';
import type { RouteDecision } from '../../shared/acappella/route-decision';
import {
	describeOperatorPlan,
	isWalkAction,
	matchOperatorChoice,
	nearestOperatorCommands,
	planCountTopUp,
	type OperatorChoice,
	type OperatorPlan,
} from '../../shared/acappella/operator-intent';
import { matchFleetRequest } from '../../shared/acappella/fleet-request';
import type {
	NavigateRequest,
	NavigateResult,
	PaletteCommandInfo,
} from '../../shared/interfaceNavigation';
import { VOICE_DICTATING_LABEL } from '../../shared/acappella/hud-state';
import {
	matchTerminalRunAnswer,
	OPERATOR_REACHING_KINDS,
	operatorActionNeedsThisComputer,
	navigationAction,
	TERMINAL_RUN_LEFT_TYPED,
	terminalRunQuestionLine,
	type OperatorAction,
	type OperatorResult,
	type OperatorTerminalTarget,
} from '../../shared/acappella/operator';
import { getTerminalSessionId } from '../../shared/terminalScrollback';
import {
	QUICK_CHAT_SEND_COUNTDOWN_MS,
	isQuickChatScope,
	scopeRebindBlocker,
} from '../../shared/acappella/quick-chat-scope';
import {
	applyAgentScope,
	isAgentModeScope,
	isSameVoiceScope,
	isTabScope,
	liveModelReaches,
	operatorPlanActs,
	operatorReach,
	scopeAllowsTarget,
	scopeRouterId,
	stripVerbatimEscape,
	tabScopeDecision,
	voiceScopeMode,
	type OperatorReach,
} from '../../shared/acappella/voice-mode';
import {
	conversationScopeDecision,
	isClarification,
	isConversationalReply,
	routeTargetSessionId,
} from '../../shared/acappella/route-decision';
import { liveDefaultVoiceAgentId } from '../../shared/acappella/voice-settings-schema';
import {
	DEFAULT_VOICE_LISTEN_MODE,
	listenModeSwitchLine,
	matchListenModeCommand,
	WAKE_LISTEN_WINDOW_MS,
	type VoiceListenMode,
} from '../../shared/acappella/listen-mode';
import {
	DEFAULT_COMMAND_SOUNDS,
	DEFAULT_COMMANDS_IN_EVERY_MODE,
	DEFAULT_WAKE_PHRASE,
	DICTATION_LINE_BREAK,
	DICTATION_NOTHING_TO_SCRATCH,
	DICTATION_OFF_LINE,
	DICTATION_PARAGRAPH_BREAK,
	DICTATION_SEPARATOR,
	DICTATION_UNDO_DEPTH,
	PENDING_DROPPED_LINE,
	THOUGHT_JUDGE_TIMEOUT_MS,
} from '../../shared/acappella/voice-controls';
import { isClearlyEnglish } from '../../shared/acappella/english';
import {
	isBareStop,
	isDoubtfulLine,
	isOwnVoice,
	wordsAroundCut,
} from '../../shared/acappella/own-voice';
import { splitIntoSpokenSentences } from '../../shared/acappella/sentences';
import {
	DEFAULT_LIVE_LIMIT_USD,
	liveLimitNotice,
	type LiveModeConfig,
	type LiveModeUsage,
} from '../../shared/acappella/live-mode';
import {
	settleMsForThought,
	thoughtEnd,
	thoughtEndFromProbability,
	wantsThoughtJudge,
} from '../../shared/acappella/thought-end';
import { splitSendThenMove, type SendThenMove } from '../../shared/acappella/send-then-move';
import { findWakeAddress } from '../../shared/acappella/wake-address';
import { isCorrectionUtterance, planCorrection } from './router/conductor-router';
import type {
	SttCallbacks,
	SttProvider,
	TtsChunk,
	VoicePipelineShape,
	VoiceProviderTrio,
	VoiceRouteContext,
} from '../../shared/acappella/providers';
import {
	isVoiceProviderError,
	type VoiceProviderError,
} from '../../shared/acappella/provider-errors';
import { describeTurn, formatTurnBreakdown, recordTurn, TurnTimer } from './telemetry/turn-metrics';
import {
	audioHostErrorToSessionError,
	type AudioHostErrorCode,
} from '../../shared/acappella/audio-host';
import { readinessErrorMessage, type VoiceReadiness } from '../../shared/acappella/readiness';
import type { VoiceSessionState } from '../../shared/acappella/session-state';
import {
	assertVoiceStateTransition,
	canTransitionVoiceState,
} from '../../shared/acappella/session-state';
import {
	shouldSpeakBackgroundCompletions,
	type BackgroundAnnouncementSetting,
} from '../../shared/acappella/announcements';
import {
	VOICE_ADDRESSED_THRESHOLD,
	type VoiceAddressedInput,
} from '../../shared/acappella/voice-routing-system-one';
import { normalizedEditSimilarity } from '../../shared/stringUtils';
import { generateUUID } from '../../shared/uuid';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import type { AgentOutputChunk } from './speech/agent-output-tap';
import { BackgroundAnnouncer, type BackgroundCompletion } from './speech/background-announcer';
import { BargeInController } from './speech/barge-in';
import { ConversationalTranslator } from './speech/conversational-translator';
import { DetailBuffer, detectDrillDownIntent } from './speech/drill-down';
import {
	resolveUtteranceComposerConfig,
	UtteranceComposer,
	type UtteranceComposerConfig,
} from './speech/utterance-composer';
import {
	matchDictationCommand,
	matchDictationStart,
	matchPendingControl,
	type DictationCommand,
	type DictationCommandMatch,
	type PendingControlMatch,
} from './speech/send-phrase';
import { buildHandoffPrompt } from './providers/brain-prompt';
import { ConversationBuffer } from './router/conversation-buffer';
import type { FrontTabRef } from './router/routing-context';
import type { TabBriefing } from '../../shared/acappella/tab-briefing';
import { describeWorkspaceOverview, type WorkspaceOverview } from '../../shared/workspaceOverview';
import { HeardLines, type HeardLine } from './session/heard-lines';
import { PendingSendQueue } from './session/pending-send-queue';
import { LIVE_CONVERSATION_ID, LiveConversation } from './session/live-conversation';
import { LiveSession, type LiveAction, type LiveLine } from './session/live-session';
import { SpeechOutputCoordinator } from './session/speech-output';
import {
	carryOutOperatorPlan,
	instantOperatorLine,
	OperatorPaletteCache,
	readBriefly,
	type OpenModalNames,
	planOperatorLine,
} from './operator-line';
import type { SpeechEnding } from './audio/audio-pipeline';

const LOG_CONTEXT = 'ACappella';

/** How long after it was talked over its own voice can still come back as a transcript. */
const OWN_VOICE_MS = 15_000;
/** In an answer cut off sooner than this, too little has sounded to know an echo by its words. */
const EARLY_CUT_MS = 1_000;
const OWN_VOICE_LINE = 'Maestro heard its own voice. Headphones or a lower volume help.';

/** Spoken replies stay short by default: nobody wants a diff read aloud. */
const DEFAULT_MAX_SPOKEN_SENTENCES = 2;

/** How many utterances the Brain gets as "back to the auth one" context. */
const DEFAULT_UTTERANCE_HISTORY = 8;

/**
 * How long a landing waits for the tab's briefing to be rewritten for speech.
 * Past it, the landing line is said alone: the screen already moved.
 */
const LANDING_BRIEFING_TIMEOUT_MS = 5_000;

/** How long a command typed without a press waits for "yes" before the question lapses. */
export const TERMINAL_RUN_CONFIRM_WINDOW_MS = 60_000;

/** How long an Operator question ("say yes to confirm", "X, or Y?") waits for its answer. */
export const OPERATOR_QUESTION_WINDOW_MS = 20_000;

/** Said when the user answers an Operator question with "no". */
export const OPERATOR_QUESTION_DROPPED = 'Okay, leaving it.';
/** Said when a paired device asks for an action that only this computer may take. */
export const OPERATOR_REMOTE_REFUSAL = 'Only this computer can do that.';
/** Said when a request needs an agent to carry it out and the user has chosen none. */
export const OPERATOR_NO_HANDOFF_AGENT =
	'I need an agent to do that for you. Choose a Primary Agent in Settings, then ask again.';
/** The name of the tab a request about Maestro is handed off in. */
const HANDOFF_TAB_NAME = 'Voice Request';
/**
 * How long the tab of the last hand-off takes the next one. "Now do the same for
 * the others" means nothing in a new tab; an unrelated request tomorrow does not
 * belong in yesterday's.
 */
const HANDOFF_TAB_REUSE_MS = 30 * 60_000;
/** Utterances before this one shown to the agent a request is handed to. */
const HANDOFF_EARLIER_UTTERANCES = 3;

/** Flashed when words are taken for talk in the room. Says how to overrule it. */
export const OVERHEARD_LINE = 'Not sent: it sounded like room talk. Say it again to send it.';
/** Saying nearly the same thing again within this is the user insisting. */
const OVERHEARD_REPEAT_MS = 30_000;
const OVERHEARD_REPEAT_SIMILARITY = 0.8;

/** How often a finished reply looks for a quiet moment to be read out in. */
const ANNOUNCEMENT_RETRY_MS = 1_000;
/** Said when a model's guess names several reaching steps: each needs its own yes. */
export const OPERATOR_MODEL_MULTI_REFUSAL = 'Say those one at a time, and I will confirm each.';

/**
 * How long after a walk that ended at its pause "twice" or "three times", said
 * on its own, still counts that walk. Past it, the words are ordinary speech.
 */
export const COUNT_TOP_UP_WINDOW_MS = 3_000;

/** A question the Operator asked, as it waits for the answer. */
interface OperatorQuestion {
	options: OperatorChoice[];
	/** A yes-or-no question: only "yes" answers it, never a name that resembles it. */
	confirm: boolean;
	/**
	 * The sentence a guessed question was about. "No" to a guess means the
	 * sentence was a request after all, so it goes on to the Brain as said.
	 */
	fallbackUtterance?: string;
}

interface PendingOperatorQuestion extends OperatorQuestion {
	/** Set once the question has been asked: its window starts when it ends. */
	timer: ReturnType<typeof setTimeout> | null;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** A single event delivered to one subscriber. Subscribers never mutate it. */
export type VoiceEventListener = (event: VoiceEvent) => void;

/**
 * Why a session ended. Maps onto `ListenStopEvent.reason` on the way out.
 *
 * `timeout` is the idle backstop in `audio/floor-control.ts`: a forgotten open
 * microphone going cold on its own. It is deliberately not the same reason as
 * `user`, because "you stopped me" and "you walked away" are different facts and
 * only one of them is worth telling the user about.
 */
export type VoiceStopReason = 'user' | 'stop-word' | 'timeout' | 'replaced' | 'shutdown' | 'error';

/** What the dispatch executor actually did, echoed as a `dispatch` event. */
export interface VoiceDispatchResult {
	groupChatId?: string;
	/** Completed reply for destinations whose round is delivered outside the agent tap. */
	replyText?: string;
	agentSessionId: string;
	agentName: string;
	tabId: string;
	tabName?: string;
	action: DispatchAction;
	promptSent: boolean;
}

/**
 * Thrown by a route executor for a KNOWN dispatch failure (the renderer did not
 * answer within its timeout, the recalled tab is gone). Anything else thrown by
 * an executor is a bug and bubbles to Sentry unchanged.
 */
export class VoiceDispatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'VoiceDispatchError';
	}
}

/** A busy destination is retryable and must retain its exact tab. */
export class VoiceDispatchBusyError extends VoiceDispatchError {
	constructor(
		public readonly agentSessionId: string,
		public readonly tabId: string
	) {
		super('Session is busy, send is pending. Feel free to keep adding to it.');
	}
}

/**
 * Performs a `RouteDecision` against the renderer. Injected rather than imported
 * because main has no tab authority: the executor forwards `remote:*` messages
 * and waits for the renderer to confirm.
 */
export type VoiceRouteExecutor = (
	decision: RouteDecision,
	context: {
		roster: RosterAgent[];
		scope: VoiceScope;
		force?: boolean;
		signal?: AbortSignal;
		onAccepted?: () => void;
	}
) => Promise<VoiceDispatchResult>;

/**
 * The slice of `speech/agent-output-tap.ts` this file drives.
 *
 * A narrow interface rather than the class, for the same reason no concrete
 * provider is imported here: the tap reaches into the process manager and the
 * per-agent output parsers, and a session service that imported it would drag
 * both into every context that only wants to speak a string. The owner
 * constructs the tap with `pushAgentOutput` as its sink and hands the two verbs
 * over. See `src/main/ipc/handlers/acappella.ts`.
 */
/**
 * Performs an Operator action: moves the interface, sends nothing.
 *
 * Injected like {@link VoiceRouteExecutor}, and for the same reason: the turn
 * rules are worth testing without a window. Throws {@link VoiceDispatchError}
 * for a failure the user should hear about; anything else is a bug.
 */
export type VoiceOperatorExecutor = (
	action: OperatorAction,
	context: { roster: RosterAgent[] }
) => Promise<OperatorResult>;

export interface AgentReplyStream {
	watch(params: { agentSessionId: string; tabId: string }): void;
	unwatch(params: { agentSessionId: string; tabId: string }): void;
}

/** Where a "show me" lands. Main has no tab authority, so this is injected. */
export type VoiceFocusTarget = (target: {
	agentSessionId: string;
	tabId: string;
	path?: string;
}) => void;

export interface VoiceSessionServiceOptions {
	/** The active provider trio. Resolved by `providers/provider-registry.ts`. */
	providers: VoiceProviderTrio;
	/**
	 * Which pipeline shape the trio came from. Recorded with every turn's timings
	 * so a latency report can be compared against the right configuration; nothing
	 * in this file branches on it, which is the whole point of the two shapes
	 * sharing one interface.
	 */
	pipelineShape?: VoicePipelineShape;
	/** Current agents and their tabs. Defaults to an empty roster. */
	getRoster?: () => RosterAgent[] | Promise<RosterAgent[]>;
	/** Custom terms; agent and tab names are added automatically. */
	getVocabulary?: () => readonly string[];
	/** Optional bounded vocabulary correction. Runs only on finalized speech. */
	refineTranscript?: (
		text: string,
		vocabulary: readonly string[],
		signal: AbortSignal
	) => Promise<string>;
	/** Executes route decisions. Absent until the executor is wired. */
	executeRoute?: VoiceRouteExecutor;
	/**
	 * The executor's busy rule, asked without sending anything. A pending send
	 * checks it before each retry so a destination that is still working costs
	 * no turn. Absent, every retry asks the executor itself.
	 */
	isDispatchTargetBusy?: (target: {
		agentSessionId: string;
		tabId: string;
		force?: boolean;
	}) => boolean;
	/**
	 * Drives the interface for the Operator: navigation, Next Unread, opening a
	 * surface. Absent, a navigation is refused by name rather than sent as a
	 * prompt.
	 */
	operate?: VoiceOperatorExecutor;
	/**
	 * The on-screen acknowledgement quiet Operator actions use (the executor's
	 * `bridge.flash`), for a session action with nothing else to show: a spoken
	 * "scratch that" flashes "Dropped". Best effort; absent, nothing flashes.
	 */
	flash?: (message: string) => void;
	/**
	 * The Operator bridge's `navigate` (`maestro-cli nav`), for dictation mode:
	 * each utterance is a `type` into the focused box, "scratch that" an
	 * `erase`, "send it" a bare submit. Absent, dictation types nothing and says
	 * so.
	 */
	navigate?: (request: NavigateRequest) => Promise<NavigateResult>;
	/**
	 * The command palette's rows (`maestro-cli nav commands`), which is what lets
	 * the Operator run anything Cmd+K lists. Null when the window cannot answer.
	 * Absent, the Operator still drives agents, tabs, panels and surfaces.
	 */
	getPaletteCommands?: () => Promise<PaletteCommandInfo[] | null>;
	/** The tabs of the modal on top, so "show me the Anthropic usage" can mean one of them. */
	getOpenModal?: () => Promise<OpenModalNames | null>;
	/** Every agent and tab with its state, so a Brain can answer a question about Maestro. */
	readOverview?: () => Promise<WorkspaceOverview | null>;
	/**
	 * Every write to a terminal PTY, by process id (`{agentId}-terminal-{tabId}`).
	 * Watched only while a typed command waits for "yes", so Enter pressed in
	 * that terminal answers the question by hand. Returns the unsubscribe.
	 */
	watchTerminalInput?: (listener: (processId: string, data: string) => void) => () => void;
	/** Read at every send, including retries, so revoking the setting takes effect. */
	getForceSendAllowed?: () => boolean;
	/** Spoken-form budget handed to the translator for one rewritten chunk. */
	maxSpokenSentences?: number;
	/** Hard cap on sentences spoken per turn, across every chunk of one reply. */
	maxSentencesPerTurn?: number;
	/**
	 * The voice and rate the user chose, read fresh for every sentence.
	 *
	 * A getter, not a value, so the Settings sliders take effect on the NEXT
	 * SPOKEN SENTENCE rather than on the next session. A voice assistant that
	 * needs restarting to change its own speed is one nobody will ever tune.
	 */
	getSpeechOptions?: () => { voiceId?: string; rate?: number };
	/** Utterances retained for `VoiceRouteContext.recentUtterances`. */
	utteranceHistoryLimit?: number;
	/**
	 * How long a settled fragment is held before it counts as a finished thought.
	 *
	 * A getter, not a value, so tuning it applies to the NEXT THOUGHT rather than
	 * the next session - a person who finds it too eager notices mid-conversation.
	 * See `speech/utterance-composer.ts` for the trade it makes.
	 */
	getUtteranceComposerConfig?: () => Partial<UtteranceComposerConfig>;
	/**
	 * Whether the settle wait follows the sentence (`controls.adaptiveSendWait`):
	 * longer when the words are plainly unfinished, shorter after "that's it". See
	 * `shared/acappella/thought-end.ts`. Read at every fragment, so switching it
	 * applies to the next thing said.
	 *
	 * Absent reads as OFF, unlike the other toggles: without it the composer runs
	 * exactly the wait {@link getUtteranceComposerConfig} gives, which is the only
	 * safe reading for a caller that has not said whether hold-until-send is on.
	 */
	getAdaptiveSendWait?: () => boolean;
	/**
	 * Whether hold-until-send is on (`controls.holdUntilSend`). The user chose a
	 * send word, so the wait is a long backstop and the words never shorten it.
	 * Absent reads as off.
	 */
	getHoldUntilSend?: () => boolean;
	/**
	 * A model's second opinion on an `unsure` thought: the calibrated probability
	 * that `text` is a complete request, or `null` for no answer. Asked only while
	 * the adaptive wait is on, once per fragment that leaves the pending text
	 * `unsure` and at least four words long, with the earlier call aborted. It can
	 * shorten the wait to the `closed` one or stretch it to the `open` one; no
	 * answer within {@link THOUGHT_JUDGE_TIMEOUT_MS}, a `null` and an error all
	 * change nothing.
	 *
	 * Present only when System One is the engine that routes
	 * (`createSystemOneThoughtJudge()`): absent, nothing is asked of anyone.
	 */
	judgeThoughtEnd?: (text: string, signal: AbortSignal) => Promise<number | null>;
	/**
	 * The calibrated probability that speech an open microphone picked up was said
	 * to Maestro, or `null` for no answer. Asked in Hands free only, beside the
	 * routing question, and only of words that would otherwise reach an agent:
	 * below {@link VOICE_ADDRESSED_THRESHOLD} they are not sent. No answer sends
	 * them, as before.
	 *
	 * Present only when System One is the engine that routes
	 * (`createSystemOneAddressedJudge()`).
	 */
	judgeAddressed?: (input: VoiceAddressedInput, signal: AbortSignal) => Promise<number | null>;
	/**
	 * Words were taken for talk in the room and not sent. `routed` is whether a
	 * routing decision was made for them, which the routing log then holds.
	 */
	onOverheard?: (routed: boolean) => void;
	/**
	 * Whether a command may end the moment it is said: the early look at a pause
	 * inside an utterance ({@link VoiceSessionService.endsAtPause}). Read at every
	 * pause, so switching it applies to the next one. Absent reads as on.
	 */
	getEarlyCommands?: () => boolean;
	/**
	 * Whether a certain interface command runs in Tab and Agent mode too
	 * (`controls.commandsInEveryMode`; see `operatorReach()`). Read at every
	 * sentence, so switching it applies to the next thing said. Absent reads as
	 * the shipped default, on.
	 */
	getCommandsInEveryMode?: () => boolean;
	/**
	 * Live mode (ADR-003), or null when it is off. Read at every typed line, so
	 * switching it applies to the next one; the model is fixed by a session's
	 * first live answer. Absent reads as the shipped default, off.
	 */
	getLiveMode?: () => LiveModeConfig | null;
	/** Builds the conversation. Swapped in tests for one with a fake socket. */
	createLiveConversation?: (
		model: LiveModeConfig['model'],
		facts: () => string[]
	) => LiveConversation;
	/**
	 * Whether a quiet interface command that landed plays the command sound
	 * (`controls.commandSounds`). Read at every command, so switching it applies
	 * to the next one. Absent reads as the shipped default, on.
	 */
	getCommandSounds?: () => boolean;
	/**
	 * Play the short tick that says a quiet interface command landed.
	 *
	 * Fire and forget, on the output the spoken replies use. It is NOT speech: the
	 * session does not enter `speaking`, publishes no `speak-start` or `speak-end`,
	 * and arms no barge-in, so the next command is never held behind it. Absent
	 * means a session with no speakers (the mock tier, the dev harness): silence.
	 */
	playCommandSound?: () => void;
	/**
	 * Whether the Conductor may talk with the user instead of dispatching.
	 *
	 * A getter, read per turn, so switching it applies to the next thing said
	 * rather than to the next session. Absent means command mode: every utterance
	 * is routed, which is what A Cappella did before conversation existed.
	 */
	getConversationalMode?: () => boolean;
	/**
	 * The agent a request lands on when no agent is clearly meant.
	 *
	 * A getter, read per turn, so choosing one in Voice Controls applies to the
	 * next thing said. Handed to the Brain in the route context; the executor
	 * reads the same setting when it resolves a `conductor` target.
	 */
	getDefaultAgentSessionId?: () => string | null;
	/**
	 * The agent that carries out a request about Maestro itself when no command
	 * covers it ("make a group for the client agents and move them there"). Read
	 * per turn. Absent or null, such a request is refused by name.
	 */
	getHandoffAgentSessionId?: () => string | null;
	/**
	 * Whether a model other than the Brain decides routes: System One can route
	 * while the keyword Brain only speaks. Then a partial fit is weighed against
	 * that model, as it is against a Brain with one, instead of being acted on.
	 * Read per turn. Absent: the Brain routes.
	 */
	getRoutedOutsideBrain?: () => boolean;
	/**
	 * Read the tab in front: what it was opened for and its latest messages.
	 *
	 * Read on every turn rather than once at the landing, so a question asked
	 * after the agent answered is answered from the answer. Absent means the
	 * Conductor knows tabs only by name.
	 */
	readTabBriefing?: (ref: FrontTabRef) => TabBriefing | null;
	getHoldWhileBusy?: () => boolean;
	isScopeBusy?: (scope: VoiceScope) => boolean;
	/**
	 * The listen mode in force (Open mic, Wake word, Push-to-talk). Read live, so
	 * a switch from Settings, the HUD, the CLI or the voice applies to the next
	 * thing heard. Absent reads as Open mic.
	 */
	getListenMode?: () => VoiceListenMode;
	/**
	 * Store a listen mode. Called by {@link VoiceSessionService.setListenMode},
	 * which every switch goes through, so {@link getListenMode} returns it next.
	 */
	persistListenMode?: (mode: VoiceListenMode) => void;
	/** The phrase that addresses the session in Wake word mode, read live. */
	getWakePhrase?: () => string;
	/**
	 * The live tap on a dispatched agent's output.
	 *
	 * Present means a reply is spoken AS IT IS WRITTEN: the tap hands over a
	 * completed thought, the translator rewrites that piece alone, and the
	 * scheduler starts speaking it while the agent is still typing the rest.
	 * Absent means the session waits for a whole reply through
	 * {@link VoiceSessionService.submitAgentReply}, which is the mock tier and the
	 * dev harness.
	 */
	agentReplyStream?: AgentReplyStream;
	/** Puts a tab, and optionally a file, on screen for a spoken "show me". */
	focusTarget?: VoiceFocusTarget;
	/**
	 * Whether an agent finishing outside the current turn is announced out loud.
	 * `auto` (the default) is on for the Conductor and off inside an agent scope.
	 */
	getBackgroundAnnouncementSetting?: () => BackgroundAnnouncementSetting | undefined;
	/**
	 * Drop playback gain for a barge-in, ahead of the flush.
	 *
	 * Optional because the audio pipeline already ducks on a CANDIDATE frame,
	 * before the detector has confirmed anything - which is what makes the duck
	 * feel instant. This is the confirmed-barge-in duck for a host that has no
	 * pipeline in front of it (a client button, the phone), and a no-op otherwise.
	 */
	duckPlayback?: (gain: number, rampMs: number) => void;
	/** Discard audio already queued in the host. Same optionality as `duckPlayback`. */
	flushPlayback?: () => void;
	/** The speaker was taken for the user. Whoever listens should expect it again. */
	onOwnVoice?: () => void;
	/** Speech handed to the host is still being heard. Absent means unknown. */
	isPlaybackActive?: () => boolean;
	/** Speech the speaker still holds, in milliseconds. Null when it cannot say. */
	getPlaybackQueuedMs?: () => number | null;
	/**
	 * Say who has a request the moment they have it, in a Conductor session: there
	 * Maestro chose the agent, so the user has not been told. A session bound to
	 * one agent already knows. Off unless the host asks for it.
	 */
	acknowledgesDispatches?: boolean;
	/**
	 * Dead time after speech starts during which a VOICE barge-in is refused.
	 *
	 * Zero disables it. Only voice is guarded: echo cancellation is at its worst in
	 * the first moments of playback, so the assistant's own first syllable can trip
	 * the detector and it interrupts itself. A button press has no such ambiguity.
	 */
	bargeInGuardMs?: number;
	/**
	 * One chunk of synthesised speech, as it comes off the TTS provider.
	 *
	 * The audio bridge turns these into `play` commands for the audio host. It is
	 * a callback rather than an event because audio is the one thing in this
	 * pipeline that must NOT be broadcast: `speak-sentence` goes to every client so
	 * they can render the text, while the samples go to exactly one output device.
	 * Chunks with no audio behind them (the mock tier) are still delivered - what
	 * to do with `format: 'none'` is the sink's call, not this file's.
	 */
	onSpeechChunk?: (chunk: TtsChunk) => void;
	/**
	 * The capability gate, consulted before the microphone is touched.
	 *
	 * A verdict rather than a provider, deliberately: the service refuses to start
	 * when a required slot is unsatisfied and says which one. It does NOT ask
	 * anything to pick a replacement. Routing audio to a cloud API the user did not
	 * choose is both an unasked-for charge and a privacy break, so the "recovery"
	 * for a missing local model is a stated error, not a substitution.
	 *
	 * Absent means "no gate", which is the mock tier: nothing to be missing.
	 */
	checkReadiness?: (origin: VoiceOrigin) => VoiceReadiness | Promise<VoiceReadiness>;
	/**
	 * The body of the `provider-state` event, from whoever resolved the pipeline.
	 *
	 * A supplier rather than a value because a slot can be substituted, and only
	 * the registry knows what was requested; and a supplier rather than an import
	 * because this file must never learn how providers are chosen.
	 */
	getProviderState?: () => Omit<VoiceEventPayload<'provider-state'>, 'type'> | null;
}

/** Everything a client needs to catch up after `get-state`. */
export interface VoiceSessionSnapshot {
	sessionId: string | null;
	state: VoiceSessionState;
	scope: VoiceScope | null;
	/**
	 * Which microphone is holding the session, for a client that joined after the
	 * `listen-start` went out. `local` while idle.
	 */
	origin: VoiceOrigin;
	/**
	 * The window whose HUD owns this session, for a window that reloaded or opened
	 * mid-session and so never saw the `wake`. Null while idle.
	 */
	windowId: VoiceWindowId;
	/** Last `seq` emitted. A client whose next event skips this has lost events. */
	seq: number;
	/**
	 * Whether the microphone is gated shut (`listen-gate`), for a client that
	 * joined after the event went out. False while idle.
	 */
	listenPaused: boolean;
	/** The user's own switch behind {@link listenPaused}, without the busy hold. */
	micMuted: boolean;
	/** The listen mode in force (`listen-mode`), for a client that joined late. */
	listenMode: VoiceListenMode;
	/** Wake word mode: whether the next request needs no phrase. True while idle. */
	awake: boolean;
	/** The phrase that wakes the session in Wake word mode. */
	wakePhrase: string;
	/** Dictation mode is armed (`dictating` on `listen-mode`). False while idle. */
	dictating: boolean;
	startedAt: number | null;
	providerIds: { stt: string; tts: string; brain: string };
	/**
	 * The last routing decision, so a client that joined mid-session can show
	 * where the last thing went and how sure the router was. Null until the first
	 * utterance of the session has been routed.
	 */
	lastDecision: RouteDecision | null;
	/** Where that decision actually landed, once it was performed. */
	lastDispatch: VoiceDispatchResult | null;
	sendState?: VoiceSendState;
	/** What the live conversation has used. Null until a line was answered live. */
	live: LiveModeUsage | null;
	/** Live mode answers what is said now. */
	liveMode: boolean;
}

/** The body of an event before the service stamps `sessionId`, `seq`, and `ts`. */
export type VoiceEventBody<T extends VoiceEventType> = Omit<
	Extract<VoiceEvent, { type: T }>,
	keyof VoiceEventBase | 'type'
>;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** What {@link VoiceSessionService} needs to take a line through live mode once more. */
interface LiveTurnLine {
	text: string;
	confidence: number;
	durationMs: number | undefined;
	scope: VoiceScope;
	move: string | undefined;
}

export class VoiceSessionService {
	private readonly getForceSendAllowed: () => boolean;
	private readonly pendingSendQueue: PendingSendQueue;
	private partialInFlight = false;
	private speechActive = false;
	/** The last published meter level, so a change in {@link unsettledUtterances} can be sent on its own. */
	private audioLevel = 0;
	/** Ended utterances the recogniser still holds. */
	private unsettledUtterances = 0;
	/** When the newest utterance ended, until its words arrive. */
	private awaitingWordsSince: number | null = null;
	private dispatchReadyForInput = false;
	private readonly providers: VoiceProviderTrio;
	private readonly getRoster: () => RosterAgent[] | Promise<RosterAgent[]>;
	private readonly getVocabulary?: VoiceSessionServiceOptions['getVocabulary'];
	private readonly refineTranscript?: VoiceSessionServiceOptions['refineTranscript'];
	private vocabulary: string[] = [];
	/**
	 * The roster as last published. Only for deciding whether a sentence is a
	 * standalone command BEFORE a turn starts (the settle fast path); the turn
	 * itself always matches against a fresh read.
	 */
	private knownRoster: RosterAgent[] = [];
	private transcriptAbort: AbortController | null = null;
	private readonly executeRoute?: VoiceRouteExecutor;
	private readonly operate?: VoiceOperatorExecutor;
	private readonly watchTerminalInput?: VoiceSessionServiceOptions['watchTerminalInput'];
	private readonly maxSpokenSentences: number;
	private readonly maxSentencesPerTurn?: number;
	private readonly getSpeechOptions?: () => { voiceId?: string; rate?: number };
	private readonly utteranceHistoryLimit: number;
	private readonly onSpeechChunk?: (chunk: TtsChunk) => void;
	private readonly acknowledgesDispatches: boolean;
	private readonly agentReplyStream?: AgentReplyStream;
	private readonly focusTarget?: VoiceFocusTarget;
	private readonly checkReadiness?: (
		origin: VoiceOrigin
	) => VoiceReadiness | Promise<VoiceReadiness>;
	private readonly getProviderState?: () => Omit<
		VoiceEventPayload<'provider-state'>,
		'type'
	> | null;

	private readonly pipelineShape: VoicePipelineShape;

	/**
	 * The speech half, from `speech/`. Composed here because this is the only
	 * object that knows all four facts they need between them: what state the
	 * session is in, whose turn it is, what was actually heard, and when the floor
	 * is quiet.
	 */
	private readonly translator: ConversationalTranslator;
	private readonly detail = new DetailBuffer();
	/** Which conversation each line was said to, until its turn starts. */
	private readonly heard = new HeardLines();
	/** The conversation the thought in the composer belongs to. */
	private composingScope: VoiceScope | null = null;
	/**
	 * Tab mode, on a tab the user moved to and has not said anything on yet. The
	 * busy hold is for waiting on an answer, and nothing was asked here.
	 */
	private landedOnTab = false;
	/** The move said at the end of the line this turn is sending. */
	private moveAfterLine: { turn: number; text: string; scope: VoiceScope } | null = null;
	/** Assembles the fragments of one thought. See `speech/utterance-composer.ts`. */
	private readonly composer: UtteranceComposer;
	/** See {@link VoiceSessionServiceOptions.judgeThoughtEnd}. */
	private readonly judgeThoughtEnd?: (text: string, signal: AbortSignal) => Promise<number | null>;
	/** See {@link VoiceSessionServiceOptions.judgeAddressed}. */
	private readonly judgeAddressed?: VoiceSessionServiceOptions['judgeAddressed'];
	private readonly onOverheard?: VoiceSessionServiceOptions['onOverheard'];
	private readonly isDispatchTargetBusy?: VoiceSessionServiceOptions['isDispatchTargetBusy'];
	/** The overheard question in flight, so a newer utterance can drop it. */
	private addressedCall: AbortController | null = null;
	/** The last words not sent as room talk, so saying them again sends them. */
	private lastOverheard: { text: string; at: number } | null = null;
	/** The tab the last hand-off went to. See {@link HANDOFF_TAB_REUSE_MS}. */
	private handoffTab: { agentSessionId: string; tabId: string; at: number } | null = null;
	private announcementTimer: ReturnType<typeof setTimeout> | null = null;
	/** The judge's call in flight, aborted when another fragment arrives. */
	private thoughtJudgeCall: AbortController | null = null;
	/** See {@link VoiceSessionServiceOptions.flash}. */
	private readonly flash?: (message: string) => void;
	private readonly navigate?: (request: NavigateRequest) => Promise<NavigateResult>;
	/** See {@link VoiceSessionServiceOptions.getUtteranceComposerConfig}. */
	private readonly getComposerConfig?: () => Partial<UtteranceComposerConfig>;
	/** What has been said while a task takes shape. See `router/conversation-buffer.ts`. */
	private readonly conversation = new ConversationBuffer();
	/** Whether the Conductor may talk back rather than dispatch. Read per turn. */
	private readonly conversationalMode: () => boolean;
	private readonly getDefaultAgentSessionId: () => string | null;
	private readonly getHandoffAgentSessionId: () => string | null;
	private readonly routesWithModel: () => boolean;
	private readonly readTabBriefing: (ref: FrontTabRef) => TabBriefing | null;
	private readonly announcer: BackgroundAnnouncer;
	private readonly bargeIn: BargeInController;
	private readonly speechOutput: SpeechOutputCoordinator;
	private readonly flushPlayback?: () => void;
	/** See {@link VoiceSessionServiceOptions.onOwnVoice}. */
	private readonly onOwnVoice?: () => void;
	private readonly isPlaybackActive: () => boolean;

	private readonly listeners = new Set<VoiceEventListener>();

	private state: VoiceSessionState = 'idle';
	/** An in-flight teardown, awaited by later `stopSession` / `startSession` callers. */
	private stopPromise: Promise<void> | null = null;
	/** Every in-flight `startSession`, awaited by `dispose` so no recognizer starts after shutdown. */
	private readonly activeStarts = new Set<Promise<VoiceSessionSnapshot>>();
	/** Monotonic counter incremented before each `stt.start()` so an overtaken start only stops its own attempt. */
	private sttStartGeneration = 0;
	private disposed = false;

	private get stopping(): boolean {
		return this.stopPromise !== null;
	}
	/**
	 * The microphone is gated shut while the session stays alive. See
	 * {@link setListening}. Announced as `listen-gate`, never inferred from state:
	 * a paused session is still `listening` as far as the state machine goes.
	 */
	private listenPaused = false;
	/** The user's own half of the gate: nothing but their gesture moves it. */
	private manualListenPaused = false;
	/** The `micMuted` last announced, so a mute made during a busy hold is told too. */
	private announcedMicMuted = false;
	private busyGateTimer: ReturnType<typeof setInterval> | null = null;
	private routeAbort: AbortController | null = null;
	private readonly getHoldWhileBusy: () => boolean;
	private readonly isScopeBusy: (scope: VoiceScope) => boolean;
	private readonly getEarlyCommands: () => boolean;
	private readonly getCommandsInEveryMode: () => boolean;
	private readonly getLiveMode: () => LiveModeConfig | null;
	private readonly createLiveConversation: NonNullable<
		VoiceSessionServiceOptions['createLiveConversation']
	>;
	/** This session's live conversation. Null until a line first needs it. */
	private live: LiveSession | null = null;
	/** What was being said when the microphone last heard speech over it, and how far it came. */
	private talkedOver: {
		sounding: string;
		whole: string;
		heard: string;
		/** It had sounded for less than {@link EARLY_CUT_MS}. */
		early: boolean;
		soundedMs: number;
		/** The live model's words, and not a line of Maestro's own. */
		isAnswer: boolean;
		/** The line it answers, when the model had not come to the end of the answer. */
		unfinished: LiveTurnLine | null;
		at: number;
	} | null = null;
	/** The line the live model is answering, until the answer is whole. */
	private liveLine: LiveTurnLine | null = null;
	/** The answer went on once after its own voice stopped it. Twice would be a loop. */
	private wentOn = false;
	/** What the clients were last told of live mode. */
	private announcedLive = '';
	/** The turn that went through it last, and so may fail without ending the session. */
	private liveTurn = -1;
	/** The limit its last line ran under, still true to report once live mode is off. */
	private liveLimitUsd = DEFAULT_LIVE_LIMIT_USD;
	private readonly getCommandSounds: () => boolean;
	private readonly playCommandSound?: () => void;
	private readonly getListenMode: () => VoiceListenMode;
	private readonly persistListenMode?: (mode: VoiceListenMode) => void;
	private readonly getWakePhrase: () => string;
	/**
	 * Wake word mode: the next request needs no phrase. Set by the phrase, a
	 * button press, a session start, and a question the session asked; cleared
	 * by each request and by {@link WAKE_LISTEN_WINDOW_MS} of silence. Kept in
	 * every mode, and only read in Wake word mode, so switching into it mid-turn
	 * finds an honest value.
	 */
	private awake = true;
	/**
	 * Dictation mode: every composed utterance is typed into the focused box and
	 * nothing is routed. Owned here, in the session, and cleared when the session
	 * ends or its scope changes.
	 */
	private dictating = false;
	/**
	 * What this dictation typed, newest last, exactly as typed: what "scratch
	 * that" asks the renderer to take back. Capped at {@link DICTATION_UNDO_DEPTH}.
	 */
	private dictatedText: string[] = [];
	/**
	 * A command said while the line before it was still settling ("... new
	 * line"). The line is sent at once and this runs after it is typed, in the
	 * same turn. Taken by that turn before its first await, so it never outlives
	 * it.
	 */
	private queuedDictationCommand: DictationCommandMatch | null = null;
	private awakeTimer: ReturnType<typeof setTimeout> | null = null;
	private sessionId: string | null = null;
	private scope: VoiceScope | null = null;
	/**
	 * Which microphone is holding the session. Set at start and never mid-session:
	 * a floor that changes hands starts a NEW session, so an origin that mutated
	 * under a live session would be describing a handover that cannot happen.
	 */
	private origin: VoiceOrigin = { kind: 'local' };
	/**
	 * The window whose HUD owns this session. Set at start, for the same reason
	 * `origin` is: the surface a session belongs to cannot change under it.
	 */
	private windowId: VoiceWindowId = null;
	private seq = 0;
	private startedAt: number | null = null;

	private recentUtterances: string[] = [];

	/**
	 * The question the router asked out loud, waiting for an answer.
	 *
	 * Consumed by the next utterance and cleared, so an abandoned question does
	 * not silently reinterpret an unrelated sentence three turns later.
	 */
	private pendingClarification: { question: string; utterance: string } | null = null;

	/**
	 * A command typed into a terminal from speech heard without a press, waiting
	 * for "yes" (or for Enter pressed in that terminal, which drops the question).
	 */
	private pendingTerminalRun: {
		target: OperatorTerminalTarget;
		turn: number;
		timer: ReturnType<typeof setTimeout>;
		stopWatching: () => void;
	} | null = null;

	/**
	 * A question the Operator asked about the interface, waiting for its answer:
	 * "say yes to confirm" before a command that removes something, or "X, or Y?"
	 * when two controls fit. Consumed by the next utterance, and lapsed after
	 * {@link OPERATOR_QUESTION_WINDOW_MS}, so a stale "yes" confirms nothing.
	 */
	private pendingOperatorQuestion: PendingOperatorQuestion | null = null;

	/**
	 * The actions of the last Operator plan that ran to the end in this session:
	 * what "again" repeats. Cleared when the session ends or its scope changes.
	 */
	private lastOperatorActions: readonly OperatorAction[] = [];
	/** Answers from earlier steps of the plan being run, said with the last one. */
	private heldAnswers: string[] = [];

	/**
	 * How the last utterance ended, from the audio pipeline ({@link noteSpeechEnd}):
	 * `early` when the early look ended it at a pause. Taken by the turn it starts.
	 */
	private utteranceEnding: SpeechEnding | null = null;

	/**
	 * The decode time of the last early look's peek that returned words in the
	 * utterance still open, for the turn telemetry. Taken (and cleared) by
	 * {@link noteSpeechEnd}.
	 */
	private utterancePeekMs: number | null = null;

	/**
	 * Moves on at every speech end and teardown, so a peek that resolves after its
	 * utterance ended is not credited to the next one.
	 */
	private utteranceSerial = 0;

	/**
	 * A walk that ended at its pause and ran, waiting for a count said after it
	 * ("next tab ... twice"). Any other sentence ends the wait, and it lapses
	 * after {@link COUNT_TOP_UP_WINDOW_MS}.
	 */
	private countTopUp: { walk: OperatorAction; timer: ReturnType<typeof setTimeout> } | null = null;

	/** The command palette's rows as last read, the same cache `voice say` plans with. */
	private readonly palette: OperatorPaletteCache;
	private readonly readOverview: VoiceSessionServiceOptions['readOverview'];

	/**
	 * The tab the Conductor last put in front of the user, by a landing or a
	 * dispatch. Its transcript is read into every routing turn after it, so the
	 * Conductor talks about what is on screen. Null until one happens; a bound
	 * session falls back to the tab its scope names.
	 */
	private frontTabRef: FrontTabRef | null = null;

	/** The last decision, for the HUD's "why did it go there" line. */
	private lastDecision: RouteDecision | null = null;

	/** The last dispatch, so a correction has something to move. */
	private lastDispatch: { decision: RouteDecision; result: VoiceDispatchResult } | null = null;

	/**
	 * Bumped on every utterance and on every teardown. A provider callback whose
	 * turn no longer matches is a straggler from a superseded turn and is
	 * dropped: async providers resolve after the user has already moved on.
	 */
	private turn = 0;

	/**
	 * Timings for the turn being spoken now.
	 *
	 * Started at the DETECTOR's endpoint rather than at the transcript, because the
	 * decode between those two moments is the hop most often to blame and the one a
	 * transcript-anchored timer cannot see. Null between turns.
	 */
	private timer: TurnTimer | null = null;

	constructor(options: VoiceSessionServiceOptions) {
		this.getHoldWhileBusy = options.getHoldWhileBusy ?? (() => false);
		this.getEarlyCommands = options.getEarlyCommands ?? (() => true);
		this.getCommandsInEveryMode =
			options.getCommandsInEveryMode ?? (() => DEFAULT_COMMANDS_IN_EVERY_MODE);
		this.getLiveMode = options.getLiveMode ?? (() => null);
		this.createLiveConversation =
			options.createLiveConversation ?? ((model, facts) => new LiveConversation({ model }, facts));
		this.getCommandSounds = options.getCommandSounds ?? (() => DEFAULT_COMMAND_SOUNDS);
		this.playCommandSound = options.playCommandSound;
		this.getListenMode = options.getListenMode ?? (() => DEFAULT_VOICE_LISTEN_MODE);
		this.persistListenMode = options.persistListenMode;
		this.getWakePhrase = () => options.getWakePhrase?.()?.trim() || DEFAULT_WAKE_PHRASE;
		this.isScopeBusy = options.isScopeBusy ?? (() => false);
		this.getForceSendAllowed = options.getForceSendAllowed ?? (() => false);
		this.providers = options.providers;
		this.getRoster = options.getRoster ?? (() => []);
		this.getVocabulary = options.getVocabulary;
		this.refineTranscript = options.refineTranscript;
		this.executeRoute = options.executeRoute;
		this.operate = options.operate;
		this.flash = options.flash;
		this.navigate = options.navigate;
		this.getComposerConfig = options.getUtteranceComposerConfig;
		this.palette = new OperatorPaletteCache(options.getPaletteCommands, options.getOpenModal);
		this.readOverview = options.readOverview;
		this.watchTerminalInput = options.watchTerminalInput;
		this.maxSpokenSentences = options.maxSpokenSentences ?? DEFAULT_MAX_SPOKEN_SENTENCES;
		this.maxSentencesPerTurn = options.maxSentencesPerTurn;
		this.getSpeechOptions = options.getSpeechOptions;
		this.utteranceHistoryLimit = options.utteranceHistoryLimit ?? DEFAULT_UTTERANCE_HISTORY;
		this.onSpeechChunk = options.onSpeechChunk;
		this.acknowledgesDispatches = options.acknowledgesDispatches === true;
		this.flushPlayback = options.flushPlayback;
		this.onOwnVoice = options.onOwnVoice;
		this.isPlaybackActive = options.isPlaybackActive ?? (() => false);
		this.checkReadiness = options.checkReadiness;
		this.getProviderState = options.getProviderState;
		this.pipelineShape = options.pipelineShape ?? 'cascade';
		this.agentReplyStream = options.agentReplyStream;
		this.focusTarget = options.focusTarget;

		this.translator = new ConversationalTranslator({
			brain: this.providers.brain,
			maxSentences: this.maxSpokenSentences,
		});
		this.announcer = new BackgroundAnnouncer({
			getScope: () => this.scope ?? { kind: 'conductor' },
			getSetting: () => options.getBackgroundAnnouncementSetting?.(),
			getForegroundAgentSessionId: () => this.speechOutput.getForegroundAgentSessionId(),
		});
		this.conversationalMode = () => options.getConversationalMode?.() ?? false;
		this.getDefaultAgentSessionId = () => options.getDefaultAgentSessionId?.() ?? null;
		this.getHandoffAgentSessionId = () => options.getHandoffAgentSessionId?.() ?? null;
		this.routesWithModel = () =>
			this.providers.brain.tier !== 'mock' || (options.getRoutedOutsideBrain?.() ?? false);
		this.readTabBriefing = options.readTabBriefing ?? (() => null);
		this.judgeThoughtEnd = options.judgeThoughtEnd;
		this.judgeAddressed = options.judgeAddressed;
		this.onOverheard = options.onOverheard;
		this.isDispatchTargetBusy = options.isDispatchTargetBusy;
		this.composer = new UtteranceComposer({
			// Read through the getter so a settings change takes effect on the next
			// thought rather than on the next session: a person who finds it too
			// eager will tune it mid-conversation, which is when they notice.
			getConfig: options.getUtteranceComposerConfig,
			onSettled: ({ text, confidence, durationMs, sentBy, fragments, parts }) => {
				// The floor can close between the last fragment and the settle. Every
				// path that closes it cancels the composer, so this is belt and braces
				// rather than a known race - but a fragment dispatched into a dead
				// session is exactly the bug this component exists to prevent.
				if (this.state !== 'listening') {
					logger.info(`Composed utterance dropped in state '${this.state}'`, LOG_CONTEXT);
					return;
				}
				const scope = this.composingScope ?? this.currentScope();
				this.composingScope = null;
				logger.info(
					`Utterance composed from ${fragments} fragment(s), sent by ${sentBy ?? 'the settle timer'}`,
					LOG_CONTEXT
				);
				this.startLine(parts, text, confidence, durationMs, scope);
			},
			// A command that is nothing but itself is sent the moment it is heard:
			// "next unread" said five times in a row must not wait out the settle
			// window five times.
			completesThought: (pending) => this.isFinishedCommand(pending),
			// Quick Chat shows the countdown under the words it heard, and the
			// speaker reads it and makes a sound to buy more time. Under a second it
			// is gone before it can be read. Dictation types each line as it ends.
			minSettleMs: () =>
				isQuickChatScope(this.scope) && !this.dictating ? QUICK_CHAT_SEND_COUNTDOWN_MS : 0,
			// The wait follows the sentence: "... and then" waits longer, "that's it"
			// less. The base is the wait in force right now, HUD override included,
			// so the adaptive wait moves the user's choice rather than replacing it.
			// Hold until send keeps its long backstop untouched: the user chose a
			// send word, and a "thanks" must not cut the backstop short.
			settleMsFor: (pending) => {
				const baseMs = this.baseSettleMs();
				// Dictating, nothing is being sent: each line is typed as soon as it
				// plainly ends, and the next one simply follows it.
				if (this.dictating) {
					this.abortThoughtJudge();
					return settleMsForThought('closed', baseMs);
				}
				const adaptive =
					options.getAdaptiveSendWait?.() === true && options.getHoldUntilSend?.() !== true;
				// A new fragment voids any opinion still coming on the text before it.
				this.abortThoughtJudge();
				if (!adaptive) return baseMs;
				// "..., next unread" says where he goes after this line, so the line is over.
				if (this.sendThenMove(this.composer.pendingParts, this.composingScope)) {
					return settleMsForThought('closed', baseMs);
				}
				if (wantsThoughtJudge(pending)) this.askThoughtJudge(pending, baseMs);
				return settleMsForThought(thoughtEnd(pending), baseMs);
			},
			// A growing partial, so the transcript does not blank between the halves
			// of one sentence and make a composing session look like a stalled one.
			// `held` tells the HUD this is a finished sentence waiting to be sent,
			// so it can say how to send it instead of looking stalled.
			// Absent while a push-to-talk control is down: nothing is counting down.
			onComposing: (text, hold) =>
				this.emit('partial-transcript', {
					text,
					stability: 0.95,
					...this.wordsElsewhere(this.composingScope),
					...(hold ? { held: hold } : {}),
				}),
		});
		this.bargeIn = new BargeInController({
			// Both default to no-ops: the audio pipeline ducks on a candidate frame
			// and the audio bridge flushes on a non-complete `speak-end`, so a host
			// with those in front of it has already done these two steps.
			duck: (gain, rampMs) => options.duckPlayback?.(gain, rampMs),
			flushPlayback: () => options.flushPlayback?.(),
			cancelSpeech: () => this.speechOutput.cancelScheduler('interrupted'),
			cancelTranslation: () => this.speechOutput.abortTranslation(),
			// Deliberately no `rememberSpoken`: the scheduler's end handler is the one
			// owner of the conversation memory, and a second writer here would record
			// every interrupted turn twice.
			toListening: () => this.finishBargeIn(),
			guardMs: options.bargeInGuardMs,
		});
		this.speechOutput = new SpeechOutputCoordinator({
			tts: this.providers.tts,
			translator: this.translator,
			detail: this.detail,
			bargeIn: this.bargeIn,
			agentReplyStream: this.agentReplyStream,
			maxSentencesPerTurn: this.maxSentencesPerTurn,
			getSpeechOptions: this.getSpeechOptions,
			onSpeechChunk: this.onSpeechChunk,
			getState: () => this.state,
			getTurn: () => this.turn,
			isCurrentTurn: (turn) => this.isCurrentTurn(turn),
			transition: (to) => this.transition(to),
			emitListenStart: () => this.emitListenStart(),
			emitSpeakStart: (body) => this.emit('speak-start', body),
			emitSpeakSentence: (body) => this.emit('speak-sentence', body),
			emitSpeakEnd: (body) => this.emit('speak-end', body),
			emitAgentReply: (body) => this.emit('agent-reply', body),
			markTimer: (stage) => this.timer?.mark(stage),
			closeTurnMetrics: () => this.closeTurnMetrics(),
			onProviderError: (error, providerId) => this.failFromProvider(error, providerId),
			onUnexpectedError: (error, context) => this.closeFloorOnUnexpectedError(error, context),
			onFloorQuiet: () => this.deliverBackgroundAnnouncement(),
			isPlaybackActive: options.isPlaybackActive,
			getPlaybackQueuedMs: options.getPlaybackQueuedMs,
			// A Conductor session runs a fleet: it hears a slow answer later instead of
			// waiting on it. The background-completions setting decides whether it is
			// heard at all; where it would not be, the session waits for the answer.
			parksReplies: () => {
				const scope = this.scope ?? { kind: 'conductor' };
				return (
					scope.kind === 'conductor' &&
					shouldSpeakBackgroundCompletions(options.getBackgroundAnnouncementSetting?.(), scope)
				);
			},
			onReplyParked: ({ agentName }) => {
				logger.info(
					`'${agentName}' is still working; the voice session takes the next request and reads its answer out when it is done`,
					LOG_CONTEXT
				);
				if (this.origin.kind === 'local') {
					this.flash?.(`${agentName} is on it. You will hear its answer when it is done.`);
				}
			},
			onParkedReply: ({ spoken, ...reply }) => {
				this.noteAgentCompletion({ ...reply, reply: spoken });
			},
		});
		this.pendingSendQueue = new PendingSendQueue({
			getForceSendAllowed: () => this.getForceSendAllowed(),
			getSessionId: () => this.sessionId,
			canSchedule: () => this.state !== 'idle' && this.state !== 'error' && !this.stopping,
			canSetForceSend: (enabled) =>
				Boolean(
					this.sessionId &&
					this.state !== 'idle' &&
					this.state !== 'error' &&
					(!enabled || this.getForceSendAllowed())
				),
			isSessionOpen: () => this.state !== 'idle' && this.state !== 'error',
			isReadyToRetry: () => this.isFloorQuiet(),
			isTargetBusy: (item, force) =>
				options.isDispatchTargetBusy?.({
					agentSessionId: item.agentSessionId,
					tabId: item.tabId,
					force,
				}) ?? false,
			hasExecutor: () => Boolean(this.executeRoute),
			getRoster: () => this.getRoster(),
			executeRoute: (decision, context) => this.executeRoute!(decision, context),
			beginRetryTurn: () => {
				const turn = ++this.turn;
				this.dispatchReadyForInput = false;
				this.walkTo(['transcribing', 'routing', 'dispatching']);
				return turn;
			},
			isCurrentTurn: (turn) => this.isCurrentTurn(turn),
			finishDispatch: (item, result, turn) =>
				this.finishDispatch(item.decision, result, turn, item.scope),
			isBusyError: (error) => error instanceof VoiceDispatchBusyError,
			onRetryBusy: () => {
				this.transition('listening');
				this.emitListenStart();
			},
			onRetryError: (error, item) => {
				if (error instanceof VoiceDispatchError) {
					this.live?.report(`The request that waited was not delivered. ${error.message}`);
					this.failSend(error.message, item.scope);
				} else this.closeFloorOnUnexpectedError(error, 'acappella.pendingSend');
			},
			onSendStateChange: (sendState) => this.emit('send-state', sendState),
		});
	}

	// -- Subscription --------------------------------------------------------

	/** Subscribe to the event stream. Returns the unsubscribe function. */
	subscribe(listener: VoiceEventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	getState(): VoiceSessionState {
		return this.state;
	}

	/**
	 * The recogniser this session is feeding, or null when there is no session.
	 *
	 * The audio pipeline reads this per frame rather than capturing the provider,
	 * so a trio rebuilt between sessions cannot leave frames going into a stopped
	 * recogniser. Null while idle is the whole point: audio that arrives with no
	 * session behind it is dropped and counted, never buffered.
	 */
	getActiveStt(): SttProvider | null {
		return this.state === 'idle' ? null : this.providers.stt;
	}

	getSnapshot(): VoiceSessionSnapshot {
		return {
			sessionId: this.sessionId,
			state: this.state,
			scope: this.scope,
			origin: this.origin,
			windowId: this.windowId,
			seq: this.seq,
			listenPaused: this.listenPaused,
			micMuted: this.manualListenPaused,
			listenMode: this.getListenMode(),
			awake: this.getListenMode() !== 'wake-word' || this.awake,
			wakePhrase: this.getWakePhrase(),
			dictating: this.dictating,
			startedAt: this.startedAt,
			providerIds: {
				stt: this.providers.stt.id,
				tts: this.providers.tts.id,
				brain: this.providers.brain.id,
			},
			lastDecision: this.lastDecision,
			lastDispatch: this.lastDispatch?.result ?? null,
			sendState: this.getSendState(),
			live: this.liveUsage(),
			liveMode: this.isLiveNow(),
		};
	}

	// -- Lifecycle -----------------------------------------------------------

	/**
	 * Open a session in `scope`. An already-running session is stopped first, so
	 * waking with a different scope switches rather than stacking.
	 *
	 * A provider that cannot start is a classified `provider-unavailable` error,
	 * not a throw: the snapshot comes back in the `error` state.
	 */
	async startSession(params: {
		scope: VoiceScope;
		source?: WakeSource;
		/**
		 * Which microphone is holding this session. Defaults to this machine's.
		 *
		 * It travels with the session rather than being looked up, because by the
		 * time a `listen-start` is read the floor may already have moved: a client
		 * showing "your iPhone is holding the microphone" has to be describing the
		 * session it was told about, not whatever is true a second later.
		 */
		origin?: VoiceOrigin;
		/**
		 * The window whose HUD owns this session. Null (the default) means no
		 * window claimed it, and the primary window shows it.
		 *
		 * Resolved by the CALLER, never here: the service has no access to the IPC
		 * sender or the window registry, and guessing "the focused window" from in
		 * here would silently reassign a session started from a background window.
		 */
		windowId?: VoiceWindowId;
		/**
		 * Open with the microphone gated shut: a session started in push-to-talk
		 * mode by something other than a press. The device is never opened, so
		 * there is no moment of hot microphone before the first hold.
		 */
		paused?: boolean;
		stillRequested?: () => boolean;
	}): Promise<VoiceSessionSnapshot> {
		if (this.disposed) return this.getSnapshot();
		const promise = this.runStartSession(params).finally(() => {
			this.activeStarts.delete(promise);
		});
		this.activeStarts.add(promise);
		return promise;
	}

	private async runStartSession(params: {
		scope: VoiceScope;
		source?: WakeSource;
		origin?: VoiceOrigin;
		windowId?: VoiceWindowId;
		paused?: boolean;
		stillRequested?: () => boolean;
	}): Promise<VoiceSessionSnapshot> {
		if (params.stillRequested?.() === false) return this.getSnapshot();
		while (!this.disposed && (this.stopPromise || this.state !== 'idle')) {
			await this.stopSession('replaced');
		}
		if (this.disposed || params.stillRequested?.() === false) return this.getSnapshot();

		const mySessionId = generateUUID();
		this.sessionId = mySessionId;
		const snapshotAfterCancellation = async () => {
			// The wake detector may be handing off capture. Don't tell it the
			// arming attempt is over while teardown still reports an active owner.
			await this.stopPromise;
			return this.getSnapshot();
		};
		this.scope = params.scope;
		this.lastOperatorActions = [];
		this.origin = params.origin ?? { kind: 'local' };
		this.windowId = params.windowId ?? null;
		this.seq = 0;
		this.startedAt = Date.now();
		this.recentUtterances = [];
		// Anything half-said before this session began belongs to the last one.
		this.composer.cancel();
		this.conversation.clear();
		this.endLiveConversation();
		this.speechOutput.cancel();
		this.pendingClarification = null;
		this.clearPendingTerminalRun();
		this.clearPendingOperatorQuestion();
		this.clearCountTopUp();
		this.resetDictation();
		this.frontTabRef = null;
		this.lastDecision = null;
		this.lastDispatch = null;
		this.turn += 1;
		// Starting a session IS asking to talk, whatever started it: a press, a
		// hotkey, or the wake word itself. The first request needs no phrase.
		this.clearAwakeTimer();
		this.awake = true;

		this.transition('arming');
		this.emit('wake', {
			source: params.source ?? 'client-button',
			scope: params.scope,
			origin: this.origin,
			// On the FIRST event of the session, so a window never has to render a
			// HUD before it knows whether the session is its own.
			windowId: this.windowId,
		});

		// Before the device, not after: a session that opened the microphone and
		// then discovered it has nowhere to send the audio has already cost the user
		// a recording light and an OS permission prompt for nothing.
		const readiness = await this.checkReadiness?.(this.origin);
		if (
			this.disposed ||
			this.stopping ||
			this.sessionId !== mySessionId ||
			this.state !== 'arming'
		) {
			return snapshotAfterCancellation();
		}
		if (readiness && !readiness.canStartSession) {
			const blocked = readiness.blocking[0];
			this.fail(
				'provider-unavailable',
				readinessErrorMessage(readiness) || 'Voice mode is not ready.',
				blocked?.providerId
			);
			return this.getSnapshot();
		}

		const mySttGen = ++this.sttStartGeneration;
		try {
			await this.providers.stt.start(this.sttCallbacks());
		} catch (error) {
			if (
				this.disposed ||
				this.stopping ||
				this.sessionId !== mySessionId ||
				this.state !== 'arming'
			) {
				return snapshotAfterCancellation();
			}
			if (isVoiceProviderError(error)) {
				this.failFromProvider(error, this.providers.stt.id);
			} else {
				this.fail(
					'provider-unavailable',
					`Speech provider '${this.providers.stt.id}' could not start: ${(error as Error).message}`,
					this.providers.stt.id
				);
			}
			return this.getSnapshot();
		}

		if (
			this.disposed ||
			this.stopping ||
			this.sessionId !== mySessionId ||
			this.state !== 'arming'
		) {
			// Teardown ran while stt.start() was in flight; stop the recognizer
			// unless stopSession() is already tearing it down or a newer startSession
			// is still holding or starting it.
			if (!this.stopping && (this.sttStartGeneration === mySttGen || this.getState() === 'error')) {
				try {
					await this.providers.stt.stop();
				} catch (error) {
					void captureException(error as Error, {
						context: 'acappella.abortedStart',
						providerId: this.providers.stt.id,
					});
				}
			}
			return snapshotAfterCancellation();
		}

		// Ahead of the first `listen-start`, so nothing that follows the stream
		// opens a device it would then have to close.
		this.manualListenPaused = params.paused === true;
		if (this.manualListenPaused) this.announceListenGate(true);

		this.busyGateTimer = setInterval(() => this.refreshListeningGate(), 250);
		this.busyGateTimer.unref?.();
		this.transition('listening');
		this.emit('listen-start', {
			scope: params.scope,
			sttProviderId: this.providers.stt.id,
			origin: this.origin,
		});
		// Immediately after the floor opens, so a client that joined mid-session
		// never has to guess which engines it is actually talking to.
		this.publishProviderState();
		this.warmLive();
		// Which speech counts. In Wake word mode the first request is free, and
		// silence after it puts the session to sleep like any other request.
		this.emitListenMode();
		if (this.getListenMode() === 'wake-word') this.armAwakeWindow();
		await this.publishRoster();
		// Read the command palette now, behind the open floor, so the first thing
		// said can already be any command it lists.
		if (this.operatorReachIn(this.scope ?? { kind: 'conductor' }) !== 'none') {
			void this.palette.refresh();
		}

		return this.getSnapshot();
	}

	/** End the session and release the floor. Safe to call when already idle. */
	async stopSession(reason: VoiceStopReason): Promise<void> {
		// Re-entrant by construction: this awaits the recogniser's own teardown, and
		// a second caller arriving inside that window (two hotkeys, a stop word, a
		// window close, or a restart) waits for the in-flight teardown rather than
		// starting a second teardown or overlapping a new session.
		if (this.stopPromise) {
			await this.stopPromise;
			return;
		}
		if (this.state === 'idle') return;
		const promise = this.runStopSession(reason).finally(() => {
			if (this.stopPromise === promise) {
				this.stopPromise = null;
			}
		});
		this.stopPromise = promise;
		await promise;
	}

	private async runStopSession(reason: VoiceStopReason): Promise<void> {
		this.haltSessionActivity();
		this.manualListenPaused = false;
		// So does an unfinished discussion: the next session starts a new one.
		this.conversation.clear();
		this.endLiveConversation();

		try {
			await this.providers.stt.stop();
		} catch (error) {
			// Teardown failure must not wedge the session in a non-idle state, so
			// it is reported rather than thrown.
			void captureException(error as Error, {
				context: 'acappella.stopSession',
				providerId: this.providers.stt.id,
			});
		}

		this.emit('listen-stop', { reason: reason === 'error' ? 'error' : 'stopped' });
		this.transition('idle');

		this.sessionId = null;
		this.scope = null;
		this.lastOperatorActions = [];
		this.origin = { kind: 'local' };
		this.windowId = null;
		// The gate belongs to the session it was closed in. Carried over, the next
		// session would open deaf with nothing on screen having asked for that.
		this.listenPaused = false;
		this.announcedMicMuted = false;
		this.clearAwakeTimer();
		this.awake = true;
		this.resetDictation();
		this.startedAt = null;
		this.recentUtterances = [];
		// A question nobody answered, and a dispatch nobody can correct any more:
		// both belong to the session that just ended.
		this.pendingClarification = null;
		this.clearPendingTerminalRun();
		this.clearPendingOperatorQuestion();
		this.clearCountTopUp();
		this.lastDispatch = null;
		// So does the conversation: what was said out loud, the detail behind it,
		// and a backlog of completions nobody is listening for any more.
		this.translator.reset();
		this.detail.clear();
		this.announcer.clear();
		this.speechOutput.resetStreamMetadata();
	}

	/**
	 * The stop word. Ends the session from wherever it is. Distinct from
	 * `interrupt()` on purpose: conflating the two makes talking over the
	 * assistant hang up on it.
	 */
	async hardStop(source: InterruptSource = 'voice', phrase?: string): Promise<void> {
		if (this.state === 'idle' || this.stopping) return;
		this.emit('stop-word', { source, phrase });
		await this.stopSession('stop-word');
	}

	/**
	 * Barge-in. Cancels speech and KEEPS the floor
	 * (`speaking -> interrupted -> listening`).
	 *
	 * @returns `false` when nothing was speaking, so a stray button press is a
	 *          no-op rather than an error.
	 */
	interrupt(source: InterruptSource = 'voice'): boolean {
		// A Wake word session asleep is not being talked to: a conversation in the
		// room must not cut its reply off. Saying the phrase wakes it first.
		if (source === 'voice' && !this.acceptsVoiceBargeIn()) return false;
		// Force Send keeps the microphone usable while an accepted request is
		// still running. Never interrupt a renderer delivery that has no receipt.
		if (
			this.state === 'dispatching' &&
			this.dispatchReadyForInput &&
			(this.getSendState().forceSend ||
				isTabScope(this.scope) ||
				(this.scope?.kind === 'group-chat' && !this.getHoldWhileBusy()))
		) {
			// "Backend is on it" is said while the agent works, and can stop itself too.
			if (source === 'voice' && this.isPlaybackActive?.()) this.noteSpeechOver();
			this.stopWaiting();
			return true;
		}
		if (this.state !== 'speaking') return false;
		// The guard window, which applies to voice and not to a button press: echo
		// cancellation is at its worst in the first moments of playback, so the
		// assistant's own first syllable can otherwise interrupt it.
		if (!this.bargeIn.canInterrupt(source)) return false;

		// Announced BEFORE the teardown, because the teardown's own `speak-end` is
		// the consequence: a client reading the stream should see what happened and
		// then what it cost, in that order.
		this.emit('barge-in', {
			source,
			cancelledUtteranceId: this.speechOutput.getActiveUtteranceId() ?? undefined,
		});

		// Duck, flush, cancel the synthesis, cancel the rewrite behind it, then
		// reopen the floor. The order is the controller's, not this file's.
		this.bargeIn.trigger(source);
		if (source === 'voice') this.noteSpeechOver();
		return true;
	}

	/** The user talks over the end of a reply. What it had left to say was not heard. */
	noteTalkOver(): void {
		if (!this.live) return;
		this.speechOutput.stopHearing();
		this.live.heard(this.speechOutput.heardWords(), true);
		this.noteSpeechOver();
	}

	/** Remember what was being said, to tell its echo from the user. Live mode only. */
	private noteSpeechOver(): void {
		if (!this.live) return;
		const { isAnswer, whole, heard, soundedMs } = this.speechOutput.sounding();
		this.talkedOver = {
			sounding: wordsAroundCut(whole, heard) || this.speechOutput.spokenLately(),
			whole,
			heard,
			early: soundedMs < EARLY_CUT_MS,
			soundedMs,
			isAnswer,
			unfinished: isAnswer ? this.liveLine : null,
			at: Date.now(),
		};
	}

	/**
	 * Settle a line that needs no answer. Maestro's own voice, or the recogniser's own
	 * hints, are dropped and the rest of the answer they stopped is said. A bare "stop"
	 * over an answer has done its work already.
	 *
	 * @returns true when the line goes no further.
	 */
	private settleWithoutAnswer(text: string): boolean {
		const over = this.talkedOver;
		this.talkedOver = null;
		const recent = over !== null && Date.now() - over.at <= OWN_VOICE_MS;
		const readBack = isVocabularyReadBack(text, this.vocabulary);
		if (readBack) {
			logger.info('The recogniser handed its own hints back; not taken for speech', LOG_CONTEXT);
		}
		if (!recent) return readBack;
		const own = isOwnVoice(text, over.sounding);
		const doubtful = over.early && isDoubtfulLine(text, over.sounding);
		const stop = !own && !doubtful && over.isAnswer && isBareStop(text) && !this.awaitsYesOrNo();
		const kind = readBack
			? 'the hints of the recogniser'
			: own
				? 'its own voice'
				: doubtful
					? 'too short to believe'
					: stop
						? 'the user, who wants silence'
						: 'the user';
		this.logCutLine(over, `${text.split(/\s+/).filter(Boolean).length} words, taken for ${kind}`);
		if (stop) return true;
		if (!own && !doubtful && !readBack) return false;
		this.goOnAfterOwnVoice(over);
		return true;
	}

	/** Counts and times only. This log is read to tune a room, and holds no words. */
	private logCutLine(over: { soundedMs: number }, outcome: string): void {
		logger.info(
			`Line after a cut ${Math.round(over.soundedMs)} ms into what was said: ${outcome}`,
			LOG_CONTEXT
		);
	}

	/** Something waits for a yes or a no, so a "stop" is an answer to it. */
	private awaitsYesOrNo(): boolean {
		return this.pendingTerminalRun !== null || this.getSendState().pending.length > 0;
	}

	/** Nobody cut the answer off. Say so, and say the rest of it. */
	private goOnAfterOwnVoice(over: NonNullable<VoiceSessionService['talkedOver']>): void {
		logger.info('An answer was cut off by its own sound, not by the user', LOG_CONTEXT);
		this.onOwnVoice?.();
		if (this.origin.kind === 'local') this.flash?.(OWN_VOICE_LINE);
		if (this.wentOn || this.state !== 'listening') return;
		const { unfinished, isAnswer, whole, heard } = over;
		// Cut while it was written, the end of it was never there, and neither was a tool
		// it was about to use. Nothing was done yet, so the line is answered again.
		if (unfinished) {
			const { text, confidence, durationMs, scope, move } = unfinished;
			void this.runTurn(text, confidence, durationMs, scope, move, true);
			return;
		}
		const rest = whole.startsWith(heard) ? whole.slice(heard.length).trim() : '';
		if (!rest) return;
		this.wentOn = true;
		if (isAnswer) void this.sayRest(over, rest);
		else {
			this.walkTo(['transcribing', 'routing', 'dispatching']);
			void this.speakLine(rest, ++this.turn, 'acappella.goOnAfterOwnVoice');
		}
	}

	/** Go on with an answer that nobody meant to stop. */
	private async sayRest(over: { whole: string; heard: string }, rest: string): Promise<void> {
		const live = this.live;
		if (!live) return;
		const turn = ++this.turn;
		this.liveTurn = turn;
		this.walkTo(['transcribing', 'routing']);
		live.goOn(over.whole, over.heard);
		await this.speechOutput.speakStream(async function* () {
			yield* splitIntoSpokenSentences(rest);
		}, turn);
	}

	/** Take the floor back from a delivered request. Its answer stays in its tab. */
	private stopWaiting(): void {
		this.turn += 1;
		if (!this.speechOutput.parkStream()) this.speechOutput.stopStreaming();
		this.transition('listening');
		this.emitListenStart();
	}

	/**
	 * The tail of a barge-in: back to `listening` with the floor retained.
	 *
	 * Separate from `trigger()` because the state machine and the event stream are
	 * this file's alone, and because a barge-in that found nothing to cancel still
	 * has to hand the floor back.
	 */
	private finishBargeIn(): void {
		// Now, and not when the old turn unwinds: the next line may be here before that.
		this.live?.heard(this.speechOutput.heardWords(), true);
		this.speechOutput.stopStreaming();
		if (this.state !== 'speaking') return;
		this.transition('interrupted');
		this.transition('listening');
		this.emitListenStart();
	}

	// -- Input ---------------------------------------------------------------

	/**
	 * The seam a real STT final transcript lands on, and the one the dev harness
	 * types into. Routed through the provider's `injectUtterance` so the two are
	 * indistinguishable downstream.
	 *
	 * @returns `false` when the session cannot take an utterance right now.
	 */
	submitUtterance(text: string): boolean {
		if (this.state === 'listening' && this.isPlaybackActive()) {
			// The turn is over and its last words still sound. A line over them ends them.
			this.noteTalkOver();
			this.flushPlayback?.();
		}
		if (this.state === 'speaking') {
			// An utterance arriving over active speech IS the user talking over it.
			this.interrupt('voice');
		}
		if (this.state === 'dispatching') {
			// The user moved on before the agent replied. Take back the floor; a
			// Conductor session still reads the reply out later.
			this.speechOutput.parkStream();
			this.transition('listening');
			this.emitListenStart();
		}

		if (this.state !== 'listening') {
			logger.warn(`Utterance ignored in state '${this.state}'`, LOG_CONTEXT);
			return false;
		}

		const inject = this.providers.stt.injectUtterance;
		if (!inject) {
			this.fail(
				'provider-unavailable',
				`Speech provider '${this.providers.stt.id}' has no text-in seam`,
				this.providers.stt.id
			);
			return false;
		}

		// Typed words are never an echo.
		this.talkedOver = null;
		inject.call(this.providers.stt, text);
		return true;
	}

	/**
	 * A WHOLE agent reply, already finished. Reshapes it for the ear and speaks it.
	 *
	 * The text-in seam, for a caller that has the complete reply in hand: the dev
	 * harness, the CLI, and the Phase 10 phone. A live desktop agent does not come
	 * through here - it comes through {@link pushAgentOutput}, sentence by
	 * sentence, while it is still writing. The two share the translator and the
	 * scheduler, so what is spoken is identical; only the arrival is different.
	 *
	 * @returns `false` when the session was not waiting on a reply.
	 */
	async submitAgentReply(params: {
		agentSessionId: string;
		tabId: string;
		text: string;
	}): Promise<boolean> {
		return this.speechOutput.submitAgentReply(params);
	}

	/**
	 * One coherent piece of a dispatched agent's output, as it is written.
	 *
	 * The sink for `speech/agent-output-tap.ts`, and the thing that makes the first
	 * spoken word land while the agent is still typing: the chunk is rewritten on
	 * its own and its sentences go straight to the scheduler, rather than the whole
	 * reply being waited for and then rewritten in one hop.
	 *
	 * Chunks are translated one at a time, in arrival order. A spoken reply whose
	 * second thought overtakes its first is worse than a slow one.
	 */
	pushAgentOutput(chunk: AgentOutputChunk): void {
		if (chunk.kind === 'final') {
			const agent = this.knownRoster.find((entry) => entry.sessionId === chunk.agentSessionId);
			this.live?.finished(chunk.agentSessionId, agent?.name ?? 'The agent', false);
		}
		this.speechOutput.pushAgentOutput(chunk);
	}

	/**
	 * An agent finished outside the current voice turn.
	 *
	 * Queued rather than spoken: interrupting the conversation you are having with
	 * one agent because a different one finished is the failure this exists to
	 * prevent. It is released at the next natural pause, source named.
	 *
	 * @returns `false` when it was declined - the setting is off for this scope, or
	 *          it is the agent the current turn is already about.
	 */
	noteAgentCompletion(completion: BackgroundCompletion): boolean {
		if (!this.sessionId) return false;
		this.live?.finished(
			completion.agentSessionId,
			completion.agentName,
			completion.failed === true
		);
		const queued = this.announcer.queue(completion) !== null;
		// The floor may already be quiet, in which case there is no later pause to
		// wait for and holding it back would be silence for no reason.
		if (queued) this.deliverBackgroundAnnouncement();
		return queued;
	}

	// -- Audio telemetry -----------------------------------------------------

	/**
	 * Publish one meter update, already downsampled by
	 * `audio/level-meter.ts`. The service does no rate limiting of its own: the
	 * meter owns the window, and a second opinion here would only mean two places
	 * deciding how often a client hears about the same number.
	 *
	 * Dropped when no session is open - `emit` needs an envelope to stamp, and a
	 * level that belongs to no session belongs nowhere.
	 */
	publishAudioLevel(level: number, speech: boolean): void {
		this.speechActive = speech;
		this.audioLevel = clampLevel(level);
		this.emitAudioLevel();
	}

	private emitAudioLevel(): void {
		this.emit('audio-level', {
			level: this.audioLevel,
			speech: this.speechActive,
			...(this.unsettledUtterances > 0 && { transcribing: true }),
		});
	}

	/**
	 * Publish the microphone's state, as projected by `audio/mic-state.ts`.
	 *
	 * Every transition goes out, including the benign ones. The failure this
	 * exists to prevent is a client showing a listening indicator over a
	 * microphone that will never produce a transcript, and that failure is silent
	 * by construction: a denied permission and a quiet room look identical from
	 * the event stream unless something says otherwise.
	 */
	publishMicState(state: MicState): void {
		this.emit('mic-state', { ...state });
	}

	/**
	 * The microphone could not be opened, or was taken away mid-session.
	 *
	 * Parks the session in `error` rather than leaving it listening, because a
	 * listening indicator over a device that will never produce a transcript is
	 * the worst outcome this feature has: the user has no screen to read and hears
	 * nothing back. `recoverable` comes from the classified host code, so the HUD
	 * can offer a privacy-settings button for the failures a user can actually fix
	 * and stay quiet about the ones they cannot.
	 */
	reportAudioCaptureFailure(code: AudioHostErrorCode, message: string): void {
		const translated = audioHostErrorToSessionError({ kind: 'mic-error', code, message });
		this.fail(translated.code, translated.message, undefined, translated.recoverable);
	}

	/**
	 * Announce which engines are live.
	 *
	 * The body is supplied by whoever resolved the pipeline, because the honest
	 * answer includes what the user ASKED for and this file deliberately never
	 * learns that: it is handed a trio and has no idea whether it is the configured
	 * one. Without a supplier this is a no-op, which is the mock tier's case.
	 */
	publishProviderState(): void {
		const state = this.getProviderState?.();
		if (!state) return;
		this.announcedLive = `${this.getLiveMode() !== null}:${this.isLiveNow()}`;
		this.emit('provider-state', { ...state, liveMode: this.isLiveNow() });
	}

	/** Re-read the roster and push it to every client. */
	async publishRoster(): Promise<RosterAgent[]> {
		const roster = await this.getRoster();
		this.vocabulary = buildSpeechVocabulary(
			roster,
			this.getVocabulary?.(),
			voiceScopeAgentId(this.scope ?? { kind: 'conductor' })
		);
		this.providers.stt.setVocabulary?.(this.vocabulary);
		this.knownRoster = roster;
		this.emit('agent-roster', { agents: roster });
		return roster;
	}

	/** Stop the session and drop every subscriber. Called on app shutdown. */
	async dispose(): Promise<void> {
		this.disposed = true;
		this.clearAwakeTimer();
		this.abortThoughtJudge();
		await this.stopSession('shutdown');
		while (this.activeStarts.size > 0) {
			await Promise.all([...this.activeStarts]);
		}
		this.listeners.clear();
	}

	// -- Turn pipeline -------------------------------------------------------

	/**
	 * The detector heard sound start. Words or not, it holds the countdown of a
	 * thought waiting to be sent: a "hmm" is how a speaker asks for more time.
	 */
	noteSpeechStart(): void {
		this.heard.speechStarted(this.currentScope());
		this.composer.noteSpeech(true);
	}

	/**
	 * The detector heard the user stop talking.
	 *
	 * The zero point for the turn's timings. Wired from the audio pipeline, which
	 * is the only place that instant is known: everything downstream sees the
	 * consequences (a flush, then a transcript) rather than the moment itself.
	 *
	 * @param ending `early` when {@link endsAtPause} ended the utterance at a
	 *   pause, `silence` when the detector heard the full endpoint silence, `noise`
	 *   when sound went on with no new words in it.
	 */
	noteSpeechEnd(ending: SpeechEnding): void {
		// Quiet again: a thought held for sending counts down from here.
		this.composer.noteSpeech(false);
		this.heard.speechEnded(ending, this.currentScope());
		const peekMs = this.takeUtterancePeek();
		this.unsettledUtterances += 1;
		this.awaitingWordsSince = Date.now();
		if (this.unsettledUtterances === 1) {
			// Sent now: the meter stops publishing in a quiet room, which is exactly
			// where the speaker is waiting to see that they were heard.
			this.speechActive = false;
			this.emitAudioLevel();
		}
		if (this.state !== 'listening') return;
		this.utteranceEnding = ending;
		this.timer = new TurnTimer(generateUUID(), {
			pipeline: this.pipelineShape,
			providerIds: {
				stt: this.providers.stt.id,
				tts: this.providers.tts.id,
				brain: this.providers.brain.id,
			},
		});
		this.timer.noteEnding(ending, peekMs);
	}

	/** The recogniser is done with an ended utterance, words or none. */
	noteUtteranceSettled(): void {
		// Zero already: the session that heard it has ended.
		if (this.unsettledUtterances === 0) return;
		this.unsettledUtterances -= 1;
		this.heard.utteranceSettled();
		// The sound he was making as he moved on had no words in it.
		this.sendLeftThought();
		if (this.unsettledUtterances > 0) return;
		this.awaitingWordsSince = null;
		this.emitAudioLevel();
		// What cut the answer off had no words in it.
		const over = this.talkedOver;
		if (over && this.state === 'listening') {
			this.talkedOver = null;
			this.logCutLine(over, 'no words in it');
			this.goOnAfterOwnVoice(over);
		}
		// The busy hold waited for this line to end.
		if (isTabScope(this.scope)) this.refreshListeningGate();
	}

	/** The open utterance's peek time, and close the utterance for any late peek. */
	private takeUtterancePeek(): number | null {
		const peekMs = this.utterancePeekMs;
		this.utterancePeekMs = null;
		this.utteranceSerial += 1;
		return peekMs;
	}

	/**
	 * The early look: whether the utterance the detector still holds open may end
	 * at this short pause, because the words so far are a whole command that is
	 * safe to run at once and cannot grow into a longer one ("next tab", never
	 * "next").
	 *
	 * Asked by the audio pipeline. A yes only ends the utterance: the final
	 * decode, the composer and the turn then run exactly as they do after the
	 * full silence, and the turn plans from the final transcript, never from this
	 * peek. Every condition that does not need the words is checked before the
	 * peek decodes and again after it, because the session can move on while the
	 * recogniser works.
	 *
	 * @param peek The recogniser's provisional read of the open utterance; null
	 *   when it has nothing to offer.
	 */
	async endsAtPause(peek: () => Promise<string | null>): Promise<boolean> {
		if (!this.mayEndAtPause()) return false;
		const utterance = this.utteranceSerial;
		const startedAt = Date.now();
		const heard = await peek();
		const peekMs = Date.now() - startedAt;
		if (heard !== null && utterance === this.utteranceSerial) this.utterancePeekMs = peekMs;
		if (heard === null || !this.mayEndAtPause()) return false;
		// Read as a final transcript is read: the wake phrase off the front, then
		// a send phrase off the end, the way the composer would take the fragment.
		const admitted = this.admitSpeech(heard, false);
		const said = admitted ? this.composer.fragmentText(admitted.text) : '';
		// An escaped sentence ("literally next tab") is words, never a command.
		if (!said || stripVerbatimEscape(said) !== null) return false;
		const plan = instantOperatorLine(
			said,
			this.knownRoster,
			this.palette,
			this.lastOperatorActions
		);
		if (
			!plan ||
			!operatorPlanActs(plan, this.operatorReachIn(this.scope ?? { kind: 'conductor' }))
		) {
			return false;
		}
		logger.info(
			`Early look: '${describeOperatorPlan(plan)}' ends the utterance at the pause (peek ${peekMs} ms)`,
			LOG_CONTEXT
		);
		return true;
	}

	/**
	 * Whether an utterance may end at a pause at all, before any words are read:
	 * the setting is on, the session is listening in a scope the Operator
	 * serves, nothing is half said (a fragment held by the composer, or a
	 * push-to-talk key still down), the floor is this computer's microphone, and
	 * a Wake word session is awake.
	 */
	private mayEndAtPause(): boolean {
		return (
			this.getEarlyCommands() &&
			this.state === 'listening' &&
			this.operatorReachIn(this.scope ?? { kind: 'conductor' }) !== 'none' &&
			!this.composer.composing &&
			!this.composer.holdingOpen &&
			this.origin.kind === 'local' &&
			!this.waitingForWake()
		);
	}

	/**
	 * How far the Operator reaches in this scope (`operatorReach()`): all the way
	 * in Conductor mode, to certain commands in Tab and Agent mode while
	 * `controls.commandsInEveryMode` is on, and nowhere on a session wired without
	 * an Operator. The one gate every Operator decision in this service reads.
	 */
	private operatorReachIn(scope: VoiceScope): OperatorReach {
		if (this.operate === undefined) return 'none';
		return operatorReach(scope, this.getCommandsInEveryMode());
	}

	private currentScope(): VoiceScope {
		return this.scope ?? { kind: 'conductor' };
	}

	/** Says where the words on screen go, when the user has left that tab. */
	private wordsElsewhere(scope: VoiceScope | null): { scope?: VoiceScope } {
		return scope && !isSameVoiceScope(scope, this.currentScope()) ? { scope } : {};
	}

	/**
	 * Whether the recogniser is fed through a turn as well as between turns. In Tab
	 * mode the next line starts while the last one is still being delivered, and the
	 * pre-roll holds only the first half second of it.
	 */
	keepsListening(): boolean {
		return (
			isTabScope(this.scope) &&
			!this.listenPaused &&
			(this.state === 'transcribing' || this.state === 'routing' || this.state === 'dispatching')
		);
	}

	/**
	 * Whether a transcript that arrives now waits for its turn. Its utterance ended
	 * while the session listened, so the words were said to it.
	 */
	private holdsLines(): boolean {
		return (
			this.state === 'transcribing' ||
			this.state === 'routing' ||
			(this.state === 'dispatching' && !this.dispatchReadyForInput) ||
			(this.state === 'speaking' && isTabScope(this.scope))
		);
	}

	/** Take the lines that waited, oldest first, until one of them starts a turn. */
	private takeHeardLines(): void {
		while (this.state === 'listening') {
			const line = this.heard.next;
			if (!line) return;
			// Words said to two conversations are two requests, never one. This starts
			// the first one's turn, and the line stays held behind it.
			if (this.composer.composing && !isSameVoiceScope(this.composingScope, line.scope)) {
				this.composer.flush('move');
				if (this.state === 'listening') return;
				continue;
			}
			this.heard.takeNext();
			this.takeLine(line);
		}
	}

	private takeLine(line: HeardLine): void {
		const { text, confidence, durationMs, scope, ending, woke } = line;
		if (line.move) {
			// He went somewhere by hand while his line was being sent. He stays there.
			if (!this.hasMovedOnFrom(scope)) void this.runTurn(text, confidence, durationMs, scope);
			return;
		}
		// An utterance that ended during a turn could not say so on the session then.
		this.utteranceEnding ??= ending;
		// Composed only for a recogniser that listens to a room. A text-in
		// provider's utterance was already delimited by whoever typed it and
		// pressed send, so holding it would be latency in exchange for nothing.
		if (!this.providers.stt.acceptsAudio) {
			this.startLine([text], text, confidence, durationMs, scope);
			return;
		}
		// The phrase on its own: awake, and waiting for the request.
		if (woke && !text.trim()) return;
		if (this.dictating) {
			// A command said while the line before it is still settling sends
			// that line now and runs after it is typed: "new line" lands after
			// the words it follows, not instead of them. Every other phrase
			// ("hold on", "never mind") is words, and is typed.
			const command = this.composer.composing ? matchDictationCommand(text) : null;
			if (command) {
				this.queuedDictationCommand = command;
				this.composer.flush(command.phrase);
				// The flush starts the turn that takes it, synchronously. Still
				// here means the line was dropped, and the command goes with it.
				this.queuedDictationCommand = null;
				return;
			}
		} else if (this.composer.composing) {
			// "send it", "scratch that", "hold on" said on their own steer the
			// thought being collected. With nothing collected they are speech.
			// A closer said after a thought left hanging ("after you write the
			// email", then "send it") is the end of that sentence, not an order.
			const control = matchPendingControl(text);
			const endsOpenThought =
				control?.control === 'send' && thoughtEnd(this.composer.pending) === 'open';
			if (control && !endsOpenThought) {
				this.runPendingControl(control);
				return;
			}
		}
		if (!this.composer.composing) this.composingScope = scope;
		this.composer.add(text, confidence, durationMs);
		this.sendLeftThought();
	}

	/** Start the turn for a whole line, with the move at its end kept for after it. */
	private startLine(
		parts: readonly string[],
		text: string,
		confidence: number,
		durationMs: number | undefined,
		scope: VoiceScope
	): void {
		const split = this.sendThenMove(parts, scope);
		void this.runTurn(split?.message ?? text, confidence, durationMs, scope, split?.move);
	}

	/**
	 * "Run the tests, next unread" in Tab mode: the message and the move, or null for
	 * a line that is one thing. Only where the move is a command said on its own.
	 */
	private sendThenMove(parts: readonly string[], scope: VoiceScope | null): SendThenMove | null {
		if (!isTabScope(scope) || this.dictating) return null;
		if (this.providers.stt.transcribesSpeech === false) return null;
		const split = splitSendThenMove(parts);
		if (!split) return null;
		const line = parts.join(' ');
		// "Literally ..." is words to its end, and "next tab, next unread" is two commands.
		if (stripVerbatimEscape(line) !== null || this.isStandaloneCommand(line)) return null;
		const plan = this.planOperator(split.move, this.knownRoster);
		return operatorPlanActs(plan, this.operatorReachIn(scope)) ? split : null;
	}

	/**
	 * The tab has this turn's line, delivered or waiting for the tab to be free: the
	 * move said at its end is next. A line that did not go keeps the user on its tab.
	 */
	private queueMoveAfter(turn: number): void {
		const move = this.moveAfterLine;
		if (move?.turn !== turn) return;
		this.moveAfterLine = null;
		this.heard.holdFirst({
			text: move.text,
			confidence: 1,
			scope: move.scope,
			ending: null,
			woke: false,
			move: true,
		});
	}

	/**
	 * Moving on is the send: a thought said to a tab the user has left goes now
	 * instead of waiting out the settle time. Not while he is still saying the rest
	 * of it, and not on a switch of mode, where the wait still lets him take it back.
	 */
	private sendLeftThought(): void {
		if (this.state !== 'listening' || !this.composer.composing) return;
		if (!this.composingScope || !this.hasMovedOnFrom(this.composingScope)) return;
		const source = this.heard.source;
		if (source && isSameVoiceScope(source.scope, this.composingScope)) return;
		this.composer.flush('move');
	}

	/** The user is on another tab or agent now, in the mode he said this in. */
	private hasMovedOnFrom(scope: VoiceScope): boolean {
		return (
			voiceScopeMode(this.scope) === voiceScopeMode(scope) && !isSameVoiceScope(this.scope, scope)
		);
	}

	private sttCallbacks(): SttCallbacks {
		return {
			onPartial: (rawText, stability) => {
				// Asleep in Wake word mode, only speech that opens with the phrase is
				// shown, and without the phrase. A partial never wakes the session: it
				// is a guess the recogniser may still take back.
				const admitted = this.admitSpeech(rawText, false);
				if (!admitted) return;
				const text = admitted.text;
				if (this.state === 'dispatching') this.interrupt('voice');
				if (this.state !== 'listening') return;
				this.partialInFlight = text.trim().length > 0;
				this.timer?.mark('firstPartial');
				// The whole thought so far: the held words and the ones arriving.
				// Alone, the new fragment replaced the held sentence on screen, and a
				// thought that was growing looked like one that had been dropped.
				const pending = this.composer.pending;
				this.emit('partial-transcript', {
					text: pending && text.trim() ? `${pending} ${text.trim()}` : pending || text,
					stability,
					...this.wordsElsewhere(this.heard.source?.scope ?? this.composingScope),
				});
			},
			onFinal: (rawText, confidence, durationMs) => {
				this.awaitingWordsSince = null;
				const admitted = this.admitSpeech(rawText, true);
				if (!admitted) {
					this.partialInFlight = false;
					return false;
				}
				const text = admitted.text;
				if (!admitted.woke && this.settleWithoutAnswer(text)) {
					this.partialInFlight = false;
					return false;
				}
				// The phrase said over a reply is talking over it, the same as speech
				// is in Open mic.
				if (admitted.woke && this.state === 'speaking') this.interrupt('voice');
				if (this.state === 'dispatching') this.interrupt('voice');
				this.partialInFlight = false;
				if (this.state !== 'listening' && !this.holdsLines()) {
					// Logged because a sentence that vanished here looks, from outside,
					// exactly like a recogniser that heard nothing.
					logger.info(
						`Final transcript ignored in state '${this.state}' (${text.length} chars)`,
						LOG_CONTEXT
					);
					return false;
				}
				const source = this.heard.source;
				this.heard.hold({
					text,
					confidence,
					durationMs,
					scope: source?.scope ?? this.currentScope(),
					ending: source?.ending ?? null,
					woke: admitted.woke,
				});
				if (this.state === 'listening') this.takeHeardLines();
				else logger.info(`Line held until this turn is over (${text.length} chars)`, LOG_CONTEXT);
			},
			onError: (error) => {
				this.failFromProvider(error, this.providers.stt.id);
			},
		};
	}

	/**
	 * One utterance, end to end: transcript, routing, dispatch. Only the three
	 * classified failure modes become `session-error` events.
	 *
	 * Anything else is a bug and goes to Sentry explicitly rather than by
	 * bubbling: this runs from a provider callback with no caller to bubble to,
	 * so an escaping rejection would arrive at the process handler stripped of
	 * the session context, and would leave the HUD frozen mid-turn.
	 */
	private async runTurn(
		text: string,
		confidence: number,
		durationMs: number | undefined,
		// The binding this turn runs under: the conversation the words were said to.
		// The HUD can switch modes, and the user can move to another tab, while they
		// are cleaned up or routed. That applies to the NEXT utterance.
		scope: VoiceScope,
		/** The command said at the end of the line, run once the tab has it. */
		move?: string,
		/** The same line once more: its first answer was stopped by its own sound. */
		again = false
	): Promise<void> {
		const turn = ++this.turn;
		this.announceLive();
		this.moveAfterLine = move ? { turn, text: move, scope } : null;
		const turnStartedAt = Date.now();
		const lineName = this.scopeName(scope);
		this.transcriptAbort?.abort();
		this.dispatchReadyForInput = false;
		// Both read once, by the turn the utterance starts: whether it ended at a
		// pause, and the walk a count said on its own still owes ("twice" after
		// "next tab"). Any sentence ends the wait for a count.
		const endedEarly = this.utteranceEnding === 'early';
		// Typed and injected text has no ending, and is never talk in the room.
		const heard = this.utteranceEnding !== null;
		this.utteranceEnding = null;
		const topUp = this.takeCountTopUp(text);
		// Before the first await: a command queued behind this line belongs to it.
		const queuedDictation = this.queuedDictationCommand;
		this.queuedDictationCommand = null;

		try {
			this.timer?.mark('finalTranscript');
			this.transition('transcribing');
			// A sentence that is already a whole command needs no vocabulary pass:
			// the pass exists to fix names a recogniser misheard, and these matched
			// exactly. Skipping it keeps a model round trip (up to its timeout) out
			// of the commands people fire fastest.
			// Nor does dictation: it types words, and names are only a few of them.
			if (
				this.refineTranscript &&
				!this.dictating &&
				this.providers.stt.acceptsAudio &&
				this.providers.stt.transcribesSpeech !== false &&
				!topUp &&
				!again &&
				!this.isFinishedCommand(text)
			) {
				const abort = new AbortController();
				this.transcriptAbort = abort;
				// Fresh names after composition, not the roster from session startup.
				await this.publishRoster();
				if (!this.isCurrentTurn(turn) || abort.signal.aborted) return;
				text = await this.refineTranscript(text, this.vocabulary, abort.signal);
				if (!this.isCurrentTurn(turn) || abort.signal.aborted) return;
				this.transcriptAbort = null;
			}
			if (!again) this.emit('final-transcript', { text, confidence, durationMs });

			let utterance = text.trim();
			if (!utterance) {
				this.transition('listening');
				this.emitListenStart();
				return;
			}

			// Dictating, every utterance is typed and nothing else runs: "next tab"
			// is two words for the focused box, not a walk. Only the dictation
			// commands act, and the session stays awake for the next line.
			if (this.dictating && this.providers.stt.transcribesSpeech !== false) {
				await this.runDictationTurn(utterance, queuedDictation, turn);
				return;
			}

			// One phrase, one request: the next one needs the phrase again.
			if (this.getListenMode() === 'wake-word') this.setAwake(false);

			// The escape word, in every scope: "literally next tab" is the words
			// "next tab", sent on as content. Never a command, an answer to a pending
			// question, a follow-up or a correction; the model is not offered the
			// Operator for it either.
			const verbatim = stripVerbatimEscape(utterance);
			if (verbatim !== null) {
				utterance = verbatim;
				logger.info(
					`Voice utterance opened with the escape word; sent on as words (${utterance.length} chars)`,
					LOG_CONTEXT
				);
			}

			// "Wake word mode" is said to Maestro in every scope. In an agent's tab it
			// would otherwise become a prompt that agent cannot do anything with.
			if (
				verbatim === null &&
				this.providers.stt.acceptsAudio &&
				(await this.switchListenModeBySpeech(utterance, turn))
			) {
				return;
			}
			if (!this.isCurrentTurn(turn)) return;

			// "Start dictating", "dictation mode", "dictate": said to Maestro wherever
			// its commands reach, like "dictate <text>" is.
			if (
				verbatim === null &&
				this.providers.stt.transcribesSpeech !== false &&
				matchDictationStart(utterance) &&
				this.operatorReachIn(scope) !== 'none'
			) {
				await this.armDictationBySpeech(turn);
				return;
			}

			// Keep adding to the collected request in this scope. Its target was
			// resolved by the first delivery attempt and cannot drift with focus.
			// Never an Operator command: "next unread" is said to Maestro, and
			// folding it into a prompt waiting on a busy agent swallowed every
			// command said after the first send went pending.
			const joinsPendingSend =
				this.providers.stt.transcribesSpeech !== false &&
				!topUp &&
				// Escaped words fold like any words; the escape is already off them.
				(verbatim !== null || !this.isStandaloneCommand(utterance)) &&
				this.pendingSendQueue.isPendingIn(scope);
			if (joinsPendingSend && heard && verbatim === null) {
				const overheard = await this.isOverheard(utterance, turn);
				if (!this.isCurrentTurn(turn)) return;
				if (overheard) {
					this.dropOverheard(utterance, false);
					return;
				}
			}
			// Asked again: the send may have gone out while the room was judged.
			if (joinsPendingSend && this.pendingSendQueue.appendIfPending(scope, utterance)) {
				logger.info(
					`Voice utterance added to the pending send (${utterance.length} chars); its destination is still busy`,
					LOG_CONTEXT
				);
				this.queueMoveAfter(turn);
				this.transition('listening');
				this.emitListenStart();
				return;
			}

			// A diagnostic recogniser's turn ENDS here, at the transcript.
			//
			// The microphone check hears real audio and reports how long you spoke
			// for, which is exactly what proves the device and the capture graph
			// work - and it is not something anyone said. Routing it onward sent a
			// live agent prompts like "Echo utterance 4: 1.5s of speech.", which the
			// agent then answered, at the user's expense, having been told nothing.
			// The floor reopens so the meter keeps working turn after turn.
			if (this.providers.stt.transcribesSpeech === false) {
				this.transition('listening');
				this.emitListenStart();
				return;
			}

			// The answer to "run it?". Anything else lets the question lapse: the
			// command stays typed, and the words go on as usual.
			const pendingRun = this.clearPendingTerminalRun();
			const runAnswer = pendingRun && verbatim === null ? matchTerminalRunAnswer(utterance) : null;
			if (pendingRun && runAnswer) {
				this.transition('routing');
				if (runAnswer === 'run') {
					await this.runOperatorPlan(
						{
							kind: 'run',
							actions: [{ kind: 'terminal-input', text: '', submit: true, target: pendingRun }],
						},
						this.knownRoster,
						turn,
						utterance
					);
					return;
				}
				await this.speakLine(TERMINAL_RUN_LEFT_TYPED, turn, 'acappella.terminalRunAnswer');
				return;
			}

			// The answer to a question the Operator asked ("say yes to confirm",
			// "Settings, or Agent Settings?"). Anything that is not an answer lets
			// the question lapse and is heard as the new sentence it is.
			let skipOperator = verbatim !== null;
			const operatorQuestion = this.clearPendingOperatorQuestion();
			if (operatorQuestion && verbatim === null) {
				const answer = matchTerminalRunAnswer(utterance);
				const saidYes = answer === 'run';
				const chosen = operatorQuestion.confirm
					? saidYes
						? 0
						: null
					: matchOperatorChoice(utterance, operatorQuestion.options, saidYes);
				if (chosen !== null) {
					this.transition('routing');
					await this.runOperatorPlan(
						{ kind: 'run', actions: [operatorQuestion.options[chosen].action] },
						this.knownRoster,
						turn,
						utterance
					);
					return;
				}
				if (answer === 'cancel') {
					if (!operatorQuestion.fallbackUtterance) {
						this.transition('routing');
						await this.speakLine(OPERATOR_QUESTION_DROPPED, turn, 'acappella.operatorAnswer');
						return;
					}
					// "No" to a guess: the sentence was a request, so route it as one.
					utterance = operatorQuestion.fallbackUtterance;
					skipOperator = true;
				}
			}

			this.rememberUtterance(utterance);
			// Before routing, so the Brain sees this turn as part of the exchange
			// rather than as a sentence with the exchange sitting behind it.
			if (this.conversationalMode() && !again) this.conversation.add('user', utterance);

			// "Tell me more" is not a request, so it never reaches the router or the
			// agent: it is served from the real output of the last turn, which makes
			// it instant and makes it about the answer the user actually heard.
			if (verbatim === null && (await this.serveFollowUp(utterance, turn))) return;
			if (!this.isCurrentTurn(turn)) return;

			this.transition('routing');

			let roster = await this.publishRoster();
			if (!this.isCurrentTurn(turn)) return;

			// Tab mode and a Quick Chat session send the utterance as the message:
			// the scope decides where it goes and no Brain is asked.
			const scopeRouter = scopeRouterId(scope);

			// A correction is not a request, so it never reaches the Brain: "no, the
			// other one" routed as an utterance becomes a prompt, and the agent it
			// lands in has no idea what it refers to. Not when the scope decides:
			// nothing was routed there, so there is no "other one", and the words
			// are for the conversation.
			if (
				!scopeRouter &&
				verbatim === null &&
				this.lastDispatch &&
				isCorrectionUtterance(utterance)
			) {
				await this.runCorrection(utterance, scope, roster, turn);
				return;
			}

			// What the sentence asks of the interface itself ("next unread", "collapse
			// the left panel", "show running agents", anything the command palette
			// lists) is read before any Brain runs: moving the screen must not wait
			// on a model. How far that reaches is the scope's (`operatorReach()`):
			// everything in Conductor mode, which addresses Maestro itself; only a
			// certain command in Tab and Agent mode, where anything less is the
			// message it always was; nothing in a document, Quick Chat or Group Chat
			// conversation. A session wired without an Operator leaves them to the
			// Brain.
			//
			// A TENTATIVE plan is a partial fit. A model reads the sentence better
			// than a partial fit does, so in Conductor mode it gets the first say;
			// the plan is what happens when there is no model, or the model has no
			// better answer. Without that, the keyword router sends "open the right
			// thing" to an agent as a prompt.
			let tentativePlan: OperatorPlan | null = null;
			const scopeReach = this.operatorReachIn(scope);
			const reach: OperatorReach = skipOperator ? 'none' : scopeReach;
			if (reach !== 'none') {
				await this.palette.ready();
				if (!this.isCurrentTurn(turn)) return;
				const plan = topUp?.owed ?? this.planOperator(utterance, roster);
				if (
					plan &&
					(operatorPlanActs(plan, reach) || (reach === 'full' && !this.routesWithModel()))
				) {
					logger.info(
						`Voice Operator plan '${describeOperatorPlan(plan)}' matched ${Date.now() - turnStartedAt} ms after the utterance was composed`,
						LOG_CONTEXT
					);
					const ran = await this.runOperatorPlan(plan, roster, turn, utterance);
					// "Again" after "next tab ... twice" walks twice, as it does after
					// "next tab twice" said in one breath.
					if (ran && topUp) this.lastOperatorActions = topUp.whole;
					// A walk cut short at its pause may have a count still to come,
					// said after the pause rather than in the same breath.
					else if (ran && endedEarly && this.isCurrentTurn(turn)) this.armCountTopUp(plan);
					return;
				}
				if (reach === 'full') tentativePlan = plan;
			}

			const startedAt = Date.now();
			const context = this.routeContext(roster, scope);
			// Live mode, for what is typed and for what this computer's microphone heard.
			// A paired device keeps the router, which is proven with one. So do an answer
			// to a question the router asked, and escaped words. So
			// does a line that is not English beyond doubt: what guards the live model
			// reads English, and what the router answers is checked in any language.
			const liveMode =
				(!heard || this.origin.kind === 'local') &&
				verbatim === null &&
				!context.clarification &&
				liveModelReaches(scope)
					? this.openLiveMode()
					: null;
			const english =
				liveMode !== null &&
				isClearlyEnglish(
					utterance,
					roster.flatMap((agent) => [agent.name, ...agent.tabs.map((tab) => tab.name ?? '')])
				);
			if (liveMode && !english) {
				logger.info('Not clearly English: this line goes to the router', LOG_CONTEXT);
			}
			const live = english ? liveMode : null;
			if (reach === 'full' && !live) {
				// The few controls nearest what was said, so "operate" can name one.
				const nearest = nearestOperatorCommands(utterance, {
					roster,
					commands: this.palette.commands,
				});
				if (nearest.length > 0) context.operatorCommands = nearest;
				// The keyword router reads no facts, so it is not made to wait for them.
				if (this.readOverview && this.providers.brain.tier !== 'mock') {
					const overview = await readBriefly(this.readOverview, 'the agents and tabs');
					if (!this.isCurrentTurn(turn)) return;
					if (overview) context.overview = describeWorkspaceOverview(overview);
				}
			}
			// Asked beside the routing question, so it adds no wait of its own. An
			// answer to a question Maestro just asked is an answer, whatever it says.
			const overheard =
				heard && verbatim === null && !context.clarification
					? this.isOverheard(utterance, turn, context.frontTab)
					: Promise.resolve(false);
			// Talk in the room must not enter the conversation at all, so this one waits.
			if (live && (await overheard)) {
				if (this.isCurrentTurn(turn)) this.dropOverheard(utterance, true);
				return;
			}
			if (!this.isCurrentTurn(turn)) return;
			let decision: RouteDecision;
			if (isTabScope(scope)) {
				// Tab mode: the utterance IS the message, and the Conductor has nothing
				// to decide. A pinned tab that is gone is reported, not silently
				// replaced with another one.
				const agent = roster.find((candidate) => candidate.sessionId === scope.sessionId);
				if (!agent?.tabs.some((tab) => tab.id === scope.tabId)) {
					this.failSend('That tab no longer exists.', scope, lineName);
					return;
				}
				decision = tabScopeDecision(utterance, scope);
			} else if (scope.kind === 'group-chat' || isQuickChatScope(scope)) {
				// The conversation owns delivery; its scope already says where the words go.
				decision = conversationScopeDecision(utterance);
			} else {
				if (live) {
					// The tab in front by its id. What it says is read only when he asks.
					const front = context.frontTab ?? this.frontTabRef;
					this.liveLine = { text, confidence, durationMs, scope, move };
					const next = await this.tryLive(
						live,
						{
							utterance,
							scope,
							roster,
							front: front && { agentSessionId: front.agentSessionId, tabId: front.tabId },
							again,
						},
						turn
					);
					if (!next) return;
					decision = next.decision;
					roster = next.roster ?? roster;
				} else {
					decision = await this.providers.brain.route(utterance, context);
				}
				if (!this.isCurrentTurn(turn)) return;
				// Agent mode: the Brain picks the tab, never the agent.
				if (isAgentModeScope(scope)) {
					// The answer to a question is about the request it was asked for, so that
					// request is what goes when the Brain's own prompt cannot.
					const request = context.clarification?.utterance ?? utterance;
					decision = applyAgentScope(decision, scope, roster, request);
				}
			}

			const fromTheRoom = await overheard;
			if (!this.isCurrentTurn(turn)) return;
			if (fromTheRoom) {
				this.dropOverheard(utterance, !scopeRouter);
				return;
			}

			// An escaped sentence is words even when the model reads a control in
			// them: it is sent, never operated.
			if (verbatim !== null && decision.intent === 'operate') {
				decision = { ...decision, intent: 'send' };
			}

			const targetId = routeTargetSessionId(decision.target);
			if (targetId && !roster.some((agent) => agent.sessionId === targetId)) {
				this.fail('no-agent-matched', `No agent with id '${targetId}' is running`);
				return;
			}

			this.timer?.mark('routeDecision');
			this.lastDecision = decision;
			const brainProviderId =
				scopeRouter ?? (live ? LIVE_CONVERSATION_ID : this.providers.brain.id);
			const latencyMs = Date.now() - startedAt;
			logger.info(
				`Voice turn routed by ${brainProviderId}: ${describeRouteOutcome(decision, roster)} ` +
					`(routing ${latencyMs} ms, ${Date.now() - turnStartedAt} ms after the utterance was composed)`,
				LOG_CONTEXT
			);
			this.emit('route-decision', { decision, brainProviderId, latencyMs });

			if (isClarification(decision)) {
				// The router is not sure enough to act. Ask, remember what the question
				// was about, and hand the floor straight back: the answer arrives as the
				// next utterance and routes the ORIGINAL request.
				await this.askForClarification(decision, context, utterance, turn);
				return;
			}

			if (decision.intent === 'operate') {
				// The model names a control; the planner resolves the name. Its own
				// certain reading wins, then the partial fit the sentence had before
				// the model was asked, and only then the question.
				const named = scopeReach === 'full' ? this.planOperator(decision.prompt, roster) : null;
				const plan = named && !named.tentative ? named : (tentativePlan ?? named);
				if (plan && plan.kind !== 'refuse') {
					await this.runOperatorPlan(
						plan === named ? this.confirmModelPlan(plan) : plan,
						roster,
						turn,
						utterance
					);
				} else await this.handOff(context.clarification?.utterance ?? utterance, roster, turn);
				return;
			}

			// Talking, not sending. The floor comes straight back, so the next thing
			// said continues the same exchange rather than starting a new one.
			if (isConversationalReply(decision)) {
				await this.speakConversationalReply(decision.reply ?? '', turn);
				return;
			}

			// Going, not sending: the Brain picked an agent and a tab for the user to
			// land on. Checked after the two floor-holding outcomes and before
			// dispatch, so a navigation can never deliver its (empty) prompt.
			const navigation = navigationAction(decision);
			if (navigation) {
				await this.runOperatorAction(navigation, roster, turn);
				return;
			}

			// A live answer that spoke before it asked for this is there already.
			this.walkTo(['dispatching']);
			await this.dispatch(decision, roster, turn, scope);
		} catch (error) {
			// A provider that predicted its own failure is announced, not reported: it
			// has a message written for the user and a recovery to go with it.
			// Anything else is a bug and keeps the Sentry path.
			if (isVoiceProviderError(error)) {
				this.failFromProvider(error, error.providerId);
				return;
			}
			this.closeFloorOnUnexpectedError(error as Error, 'acappella.runTurn');
		}
	}

	/**
	 * The user says the utterance is over: send whatever has been collected.
	 *
	 * The hold-to-talk release, and anything else that ends dictation by decree.
	 * The recogniser is flushed separately (`audio-bridge.endUtterance`), and that
	 * alone is not enough: the flush produces a final, the composer BUFFERS it,
	 * and the request would then sit waiting out a settle window the user has
	 * already answered by letting go of the key.
	 *
	 * Ordering is the whole subtlety. A flushed final can arrive after this call
	 * returns, so settling only what is buffered right now would send the sentence
	 * minus its last few words. `armImmediateSettle()` makes the composer settle
	 * on the NEXT fragment instead, and settles what it already holds if none
	 * arrives.
	 */
	endUtteranceNow(): void {
		this.composer.armImmediateSettle();
	}

	/**
	 * Open or shut the microphone without ending the session.
	 *
	 * The session stays in whatever state it is in - it can still dispatch, answer
	 * and be re-bound - and only the device follows. Two gestures drive it:
	 *
	 *   - **Hands-free.** `open` resumes, shut pauses. Pausing DROPS a
	 *     half-collected thought: the user reached for the off switch mid-sentence,
	 *     and sending what they were in the middle of saying is the opposite of
	 *     what that click means.
	 *   - **Push-to-talk.** `hold` on the way in means the release, not a pause,
	 *     ends the thought. `send` on the way out is that release: what was said
	 *     goes now. The recogniser is flushed separately, exactly as for
	 *     {@link endUtteranceNow}.
	 *
	 * Opening over a reply is "stop talking and listen", the same reading floor
	 * control gives a press, and never the destructive one.
	 *
	 * @returns false when there is no live session to gate.
	 */
	setListening(open: boolean, options: { hold?: boolean; send?: boolean } = {}): boolean {
		if (!this.sessionId || this.state === 'idle' || this.state === 'error' || this.stopping) {
			return false;
		}

		if (open) {
			// A press is the user asking to talk: it wakes a Wake word session.
			this.setAwake(true, { window: true });
			if (this.state === 'speaking') this.interrupt('client-button');
			if (options.hold) this.composer.holdOpen();
			// A resume has nothing buffered to keep (the pause dropped it), and what it
			// must not inherit is a release armed before the pause.
			else if (this.listenPaused) this.composer.cancel();
			this.manualListenPaused = false;
			this.refreshListeningGate();
			return true;
		}

		this.speechActive = false;
		if (!options.send) this.partialInFlight = false;
		if (options.send) this.composer.armImmediateSettle();
		else this.dropOpenThought();
		this.manualListenPaused = true;
		this.refreshListeningGate();
		return true;
	}

	/** Whether the microphone is gated shut. False while idle. */
	isListenPaused(): boolean {
		return this.listenPaused;
	}

	// -- Listen mode ---------------------------------------------------------

	/**
	 * Switch between Open mic, Wake word and Push-to-talk, keeping the session.
	 *
	 * The one path every switch takes: the HUD's mode button, the Settings
	 * picker, `maestro-cli voice listen-mode`, and saying "wake word mode". It
	 * stores the mode (so the next session opens in it too) and makes a live
	 * session agree: Push-to-talk shuts the microphone until a button is held,
	 * leaving it opens it again, and entering Wake word mode starts asleep,
	 * because whoever asked for it is about to talk to someone else.
	 *
	 * @returns false when there is no live session; the mode is stored anyway.
	 */
	setListenMode(mode: VoiceListenMode): boolean {
		const previous = this.getListenMode();
		this.persistListenMode?.(mode);
		if (!this.sessionId || this.state === 'idle' || this.state === 'error' || this.stopping) {
			return false;
		}
		if (mode === 'push-to-talk' && previous !== 'push-to-talk') this.setListening(false);
		else if (mode !== 'push-to-talk' && previous === 'push-to-talk') this.setListening(true);
		// Wake word mode means "act only on the phrase". Dictation types every
		// line with no phrase, so the two cannot both hold: the mode asked for wins.
		if (mode === 'wake-word' && previous !== 'wake-word') this.disarmDictation({ quiet: true });
		// After the gate: opening it counts as a press, which would wake.
		this.clearAwakeTimer();
		this.awake = mode !== 'wake-word';
		this.emitListenMode();
		return true;
	}

	/**
	 * Whether speech over a reply may cut it off. False while a Wake word session
	 * is asleep, and while the line being said is not a reply. The audio pipeline asks before it flushes playback, so
	 * a voice across the room never even ducks the reply.
	 */
	acceptsVoiceBargeIn(): boolean {
		// "It is still working" ends nothing, so talking over it must not end the
		// wait for the answer behind it either.
		return !this.waitingForWake() && !this.speechOutput.isSpeakingAside();
	}

	/** Asleep in Wake word mode: speech is heard, and only the phrase is acted on. */
	private waitingForWake(): boolean {
		// Dictating is one long request: each line needs no phrase until it is disarmed.
		return (
			!this.dictating &&
			!this.awake &&
			this.providers.stt.acceptsAudio &&
			this.getListenMode() === 'wake-word'
		);
	}

	/**
	 * What a recogniser heard, as the session should take it.
	 *
	 * Null means ignore it: a Wake word session asleep, and speech that does not
	 * open with the phrase. Otherwise the phrase is taken off the front in every
	 * mode, so "hey jarvis, next unread" is "next unread" whether or not the
	 * session needed waking (a session the wake word opened hears its own
	 * phrase at the start of the first request).
	 *
	 * @param final Only a final transcript wakes the session; `woke` says it did.
	 */
	private admitSpeech(text: string, final: boolean): { text: string; woke: boolean } | null {
		if (!this.providers.stt.acceptsAudio) return { text, woke: false };
		const address = findWakeAddress(text, this.getWakePhrase());
		if (!this.waitingForWake()) return { text: address ? address.rest : text, woke: false };
		if (!address) {
			if (final) {
				logger.info(
					`Wake word mode: speech without the phrase ignored (${text.length} chars)`,
					LOG_CONTEXT
				);
			}
			return null;
		}
		if (!final) return { text: address.rest, woke: false };
		this.setAwake(true, { window: true });
		return { text: address.rest, woke: true };
	}

	/**
	 * "Wake word mode", "open mic", "push to talk": a switch, said out loud.
	 *
	 * @returns true when the utterance was a switch and the turn is over.
	 */
	private async switchListenModeBySpeech(utterance: string, turn: number): Promise<boolean> {
		const mode = matchListenModeCommand(utterance, this.getListenMode());
		if (!mode) return false;
		logger.info(`Listen mode switched by voice to '${mode}'`, LOG_CONTEXT);
		this.setListenMode(mode);
		// Heard in `transcribing`, before any routing. The machine has no
		// `transcribing -> speaking` edge (the follow-up path walks the same way).
		this.walkTo(['routing']);
		await this.speakLine(
			listenModeSwitchLine(mode, this.getWakePhrase()),
			turn,
			'acappella.listenMode'
		);
		return true;
	}

	// -- Dictation mode ------------------------------------------------------

	/**
	 * Arm or disarm dictation mode: the one path for `maestro-cli voice dictate`
	 * and for saying "start dictating" or "stop dictating". A paired device may
	 * not arm it: dictation types into the boxes of this computer.
	 *
	 * @returns `applied: false` when no session is live; `refusal` when it may not be armed.
	 */
	setDictating(on: boolean): { applied: boolean; refusal?: string } {
		if (!this.sessionId || this.state === 'idle' || this.state === 'error' || this.stopping) {
			return { applied: false };
		}
		if (!on) {
			this.disarmDictation();
			return { applied: true };
		}
		if (this.origin.kind !== 'local') return { applied: false, refusal: OPERATOR_REMOTE_REFUSAL };
		this.armDictation();
		return { applied: true };
	}

	/** Whether dictation mode is armed. */
	isDictating(): boolean {
		return this.dictating;
	}

	/**
	 * Start typing what is said. Whatever was waiting on an answer (a question,
	 * a command waiting for "yes", a count) is dropped: its answer would now be
	 * typed, so it can never come.
	 */
	private armDictation(): void {
		if (this.dictating) return;
		this.dictating = true;
		this.dictatedText = [];
		this.pendingClarification = null;
		this.clearPendingTerminalRun();
		this.clearPendingOperatorQuestion();
		this.clearCountTopUp();
		logger.info('Dictation mode armed', LOG_CONTEXT);
		this.emitListenMode();
		if (this.origin.kind === 'local') this.flash?.(VOICE_DICTATING_LABEL);
		this.playQuietTick();
	}

	/**
	 * Stop typing what is said. In Wake word mode the next request needs the
	 * phrase again, as after any request. `quiet` is for a disarm nobody asked
	 * for (a scope change): no flash and no tick, and the wake state is left as
	 * it is.
	 */
	private disarmDictation(options: { quiet?: boolean } = {}): void {
		this.queuedDictationCommand = null;
		if (!this.dictating) return;
		this.dictating = false;
		this.dictatedText = [];
		logger.info('Dictation mode disarmed', LOG_CONTEXT);
		if (!options.quiet && this.getListenMode() === 'wake-word') {
			this.clearAwakeTimer();
			this.awake = false;
		}
		this.emitListenMode();
		if (options.quiet) return;
		if (this.origin.kind === 'local') this.flash?.(DICTATION_OFF_LINE);
		this.playQuietTick();
	}

	/** Forget dictation with the session it belonged to: nothing is announced. */
	private resetDictation(): void {
		this.dictating = false;
		this.dictatedText = [];
		this.queuedDictationCommand = null;
	}

	/** "Start dictating", heard in a turn: armed, or refused for a paired device. */
	private async armDictationBySpeech(turn: number): Promise<void> {
		// Heard in `transcribing`; the machine has no edge from there to `speaking`.
		this.walkTo(['routing', 'dispatching']);
		if (this.origin.kind !== 'local') {
			await this.speakLine(OPERATOR_REMOTE_REFUSAL, turn, 'acappella.dictationRefusal');
			return;
		}
		this.armDictation();
		await this.speakLine('', turn, 'acappella.dictation');
	}

	/**
	 * One utterance while dictating. A dictation command acts; anything else
	 * (escaped words included) is typed into the focused box with one space
	 * after it, so the next line follows it. A command queued behind the line
	 * runs once the line is in. Quiet when it worked: the words on screen are
	 * the answer. A failure is said.
	 */
	private async runDictationTurn(
		utterance: string,
		queued: DictationCommandMatch | null,
		turn: number
	): Promise<void> {
		this.walkTo(['routing', 'dispatching']);
		const verbatim = stripVerbatimEscape(utterance);
		const command = verbatim === null ? matchDictationCommand(utterance) : null;
		let line: string;
		if (command) {
			logger.info(`Dictation command '${command.phrase}' (${command.command})`, LOG_CONTEXT);
			line = await this.runDictationCommand(command.command);
		} else {
			line = await this.typeDictated(`${verbatim ?? utterance}${DICTATION_SEPARATOR}`);
			if (!line && queued && this.isCurrentTurn(turn)) {
				logger.info(`Dictation command '${queued.phrase}' (${queued.command})`, LOG_CONTEXT);
				line = await this.runDictationCommand(queued.command);
			}
		}
		if (!this.isCurrentTurn(turn)) return;
		await this.speakLine(line, turn, 'acappella.dictation');
	}

	/**
	 * Carry out one dictation command. Returns the line to say: empty when it
	 * worked (a tick says so), or the reason it did not.
	 */
	private async runDictationCommand(command: DictationCommand): Promise<string> {
		switch (command) {
			case 'stop':
				this.disarmDictation();
				return '';
			case 'new-line':
				return this.quietOnSuccess(await this.typeDictated(DICTATION_LINE_BREAK));
			case 'new-paragraph':
				return this.quietOnSuccess(await this.typeDictated(DICTATION_PARAGRAPH_BREAK));
			case 'send': {
				const failure = await this.navigateForDictation({ action: 'type', text: '', submit: true });
				// The text left the box with the submit: there is nothing to take back.
				if (!failure) this.dictatedText = [];
				return this.quietOnSuccess(failure);
			}
			case 'scratch': {
				const last = this.dictatedText.pop();
				if (last === undefined) return DICTATION_NOTHING_TO_SCRATCH;
				// Refused when the box no longer ends with it. The entry is not put
				// back: the box has moved on from it, so asking again would be a guess.
				return this.quietOnSuccess(
					await this.navigateForDictation({ action: 'erase', text: last })
				);
			}
		}
	}

	/** Type `text` exactly as given and remember it for "scratch that". Returns the failure, or ''. */
	private async typeDictated(text: string): Promise<string> {
		const failure = await this.navigateForDictation({ action: 'type', text, exact: true });
		if (!failure) {
			this.dictatedText.push(text);
			if (this.dictatedText.length > DICTATION_UNDO_DEPTH) this.dictatedText.shift();
		}
		return failure;
	}

	/**
	 * One request to the focused box. Returns the reason it failed, or '' when it
	 * worked. Refused for a paired device here as well as at arming: dictation
	 * types into this computer's boxes.
	 */
	private async navigateForDictation(request: NavigateRequest): Promise<string> {
		if (this.origin.kind !== 'local') return OPERATOR_REMOTE_REFUSAL;
		if (!this.navigate) return 'Typing by voice is not available in this session.';
		const result = await this.navigate(request);
		return result.success ? '' : (result.error ?? 'The focused box did not take it.');
	}

	/** A command that worked ticks instead of speaking. */
	private quietOnSuccess(failure: string): string {
		if (!failure) this.playQuietTick();
		return failure;
	}

	/** Stop the thought judge's call in flight, if any: its text is no longer the pending one. */
	private abortThoughtJudge(): void {
		this.thoughtJudgeCall?.abort();
		this.thoughtJudgeCall = null;
	}

	/**
	 * Ask the model whether `pending` is a finished request, and move the wait
	 * when it is sure either way. See
	 * {@link VoiceSessionServiceOptions.judgeThoughtEnd}.
	 *
	 * Its answer is measured against `baseMs`, the wait in force when the fragment
	 * landed, and timed from that fragment's arrival (`composer.retime`). A later
	 * fragment aborts the call and voids the retime. Every way of not answering is
	 * logged at debug and changes nothing: the words already set a wait.
	 */
	private askThoughtJudge(pending: string, baseMs: number): void {
		const judge = this.judgeThoughtEnd;
		if (!judge) return;
		const call = new AbortController();
		this.thoughtJudgeCall = call;
		const deadline = setTimeout(() => call.abort(), THOUGHT_JUDGE_TIMEOUT_MS);
		const done = (note: string | null, probability: number | null = null): void => {
			clearTimeout(deadline);
			if (this.thoughtJudgeCall === call) this.thoughtJudgeCall = null;
			if (note) {
				logger.debug(`Thought judge changed nothing: ${note}`, LOG_CONTEXT);
				return;
			}
			const verdict = thoughtEndFromProbability(probability);
			if (!verdict) {
				logger.debug(`Thought judge changed nothing: undecided (${probability})`, LOG_CONTEXT);
				return;
			}
			this.composer.retime(settleMsForThought(verdict, baseMs), pending);
		};
		let asked: Promise<number | null>;
		try {
			asked = judge(pending, call.signal);
		} catch (error) {
			done(`error (${(error as Error).message})`);
			return;
		}
		asked.then(
			(probability) => {
				if (call.signal.aborted) done('no answer in time, or a newer fragment');
				else if (probability === null) done('no answer');
				else done(null, probability);
			},
			(error: unknown) =>
				done(
					call.signal.aborted
						? 'no answer in time, or a newer fragment'
						: `error (${error instanceof Error ? error.message : String(error)})`
				)
		);
	}

	/**
	 * Carry out a closer or take-back said on its own while a thought is pending
	 * (`matchPendingControl()`): "send it" sends the thought now, "scratch that"
	 * drops it and flashes "Dropped" the way a quiet Operator action is
	 * acknowledged, and "hold on" keeps it open at the unfinished-sentence wait,
	 * counted from now. Not a correction: `runCorrection()` handles a request
	 * already sent. Every branch voids a thought-judge answer still on its way,
	 * which was worked out for words the user has now answered themselves.
	 */
	private runPendingControl({ control, phrase }: PendingControlMatch): void {
		this.abortThoughtJudge();
		logger.info(`Pending thought steered by '${phrase}' (${control})`, LOG_CONTEXT);
		switch (control) {
			case 'send':
				this.composer.flush(phrase);
				return;
			case 'drop':
				// `drop`, not `cancel`: a push-to-talk key still down keeps its hold.
				this.composer.drop();
				this.providers.stt.discard?.('heard');
				// Clears the held partial and its countdown on every HUD.
				this.emit('partial-transcript', { text: '', stability: 1 });
				// On this computer's screen only for its own turn, as the tick is: a
				// paired device sees its own HUD clear.
				if (this.origin.kind === 'local') this.flash?.(PENDING_DROPPED_LINE);
				this.playQuietTick();
				return;
			case 'wait':
				this.composer.rearm(settleMsForThought('open', this.baseSettleMs()));
				return;
		}
	}

	/** The settle wait in force right now, HUD override included. */
	private baseSettleMs(): number {
		return resolveUtteranceComposerConfig(this.getComposerConfig?.()).settleMs;
	}

	/**
	 * The tick that says a quiet action landed, for a user who is not looking.
	 * Only on this computer's own turn: a paired device has its own speaker.
	 */
	private playQuietTick(): void {
		if (this.origin.kind === 'local' && this.getCommandSounds()) this.playCommandSound?.();
	}

	/**
	 * Whether a sentence is a command Maestro carries out by itself, with no
	 * Brain and no agent: a spoken listen-mode switch (any mode, on a recogniser
	 * that hears a room, exactly as {@link switchListenModeBySpeech} applies it),
	 * or an Operator command the scope's reach acts on (`operatorReach()`). Never
	 * a sentence opened with the escape word.
	 *
	 * Matched against the roster as last published, because the composer asks
	 * before any turn has read a fresh one. That only decides how soon the turn
	 * starts and what it may skip: the turn re-matches against a fresh roster, so
	 * a stale name costs the settle window, never a wrong action.
	 */
	private isStandaloneCommand(text: string): boolean {
		// "Literally next tab" is words in every scope, never an answer or a
		// command: the turn sends them on, so nothing may skip the vocabulary pass
		// or the pending-send fold for them.
		if (stripVerbatimEscape(text) !== null) return false;
		// Dictating, the only commands are dictation's own: everything else is typed.
		if (this.dictating) return matchDictationCommand(text) !== null;
		if (this.pendingTerminalRun && matchTerminalRunAnswer(text) !== null) return true;
		if (
			this.providers.stt.acceptsAudio &&
			matchListenModeCommand(text, this.getListenMode()) !== null
		) {
			return true;
		}
		const question = this.pendingOperatorQuestion;
		if (question) {
			if (matchTerminalRunAnswer(text) !== null) return true;
			if (!question.confirm && matchOperatorChoice(text, question.options, false) !== null) {
				return true;
			}
		}
		const reach = this.operatorReachIn(this.scope ?? { kind: 'conductor' });
		if (reach === 'none') return false;
		if (matchDictationStart(text)) return true;
		// The count a walk cut short at its pause is waiting for. Read the way the
		// turn will read it, so "twice" settles at once exactly when it will run.
		if (this.countTopUp && planCountTopUp(text, this.countTopUp.walk)) return true;
		// Only a plan the turn will act on ends the wait: a partial fit may be the
		// first half of a request the user is still saying, and outside Conductor
		// mode a question is a message. The same planner and the same last plan
		// the turn will read, so "again" settles at once exactly when the turn
		// will run it.
		return operatorPlanActs(this.planOperator(text, this.knownRoster), reach);
	}

	/**
	 * A standalone command with nothing left to say. A request for many agents is
	 * a command the moment it names them and one word of what they are asked, so
	 * it waits like any request, and gets the vocabulary pass one gets.
	 */
	private isFinishedCommand(text: string): boolean {
		return this.isStandaloneCommand(text) && matchFleetRequest(text) === null;
	}

	/** What a sentence asks of the interface, against the roster and the palette as last read. */
	private planOperator(text: string, roster: readonly RosterAgent[]): OperatorPlan | null {
		return planOperatorLine(text, roster, this.palette, this.lastOperatorActions);
	}

	/**
	 * Wake (with the silence window, when asked) or put to sleep. Announced only
	 * on a change, and only in Wake word mode, where it is something to show.
	 */
	private setAwake(awake: boolean, options: { window?: boolean } = {}): void {
		this.clearAwakeTimer();
		if (awake && options.window && this.getListenMode() === 'wake-word') this.armAwakeWindow();
		if (this.awake === awake) return;
		this.awake = awake;
		if (this.getListenMode() === 'wake-word') this.emitListenMode();
	}

	private armAwakeWindow(): void {
		this.clearAwakeTimer();
		this.awakeTimer = setTimeout(() => this.onAwakeWindowEnd(), WAKE_LISTEN_WINDOW_MS);
		this.awakeTimer.unref?.();
	}

	/**
	 * The phrase was said and nothing followed it. Not while the user is still
	 * talking, a thought is being composed, or a turn is running: the window is
	 * for silence, and a request in progress puts the session to sleep itself.
	 */
	private onAwakeWindowEnd(): void {
		this.awakeTimer = null;
		if (!this.sessionId || this.getListenMode() !== 'wake-word' || !this.awake) return;
		if (this.state !== 'listening' || this.partialInFlight || this.composer.composing) {
			this.armAwakeWindow();
			return;
		}
		this.setAwake(false);
	}

	private clearAwakeTimer(): void {
		if (!this.awakeTimer) return;
		clearTimeout(this.awakeTimer);
		this.awakeTimer = null;
	}

	private emitListenMode(): void {
		if (!this.sessionId) return;
		const mode = this.getListenMode();
		this.emit('listen-mode', {
			mode,
			awake: mode !== 'wake-word' || this.awake,
			wakePhrase: this.getWakePhrase(),
			dictating: this.dictating,
		});
	}

	/**
	 * Shut the microphone while the addressed conversation is working, and open
	 * it again when it stops (the busy hold, `holdWhileBusy`).
	 *
	 * "Working" is an agent with a delivered request in hand (`dispatching` after
	 * the executor accepted it), or a scope its owner reports busy. NOT the
	 * session's own sub-second steps: transcribing, routing, an Operator action,
	 * a delivery still waiting on its receipt, or a pending send's retry. Each of
	 * those used to close the device and reopen it moments later, and a reopen
	 * costs the first ~120 ms of whatever is said next. The pipeline already
	 * shelves audio heard outside `listening` in its pre-roll, so keeping the
	 * device open through them loses nothing and keeps rapid speech whole.
	 */
	private refreshListeningGate(): void {
		if (!this.scope || this.state === 'idle' || this.state === 'error' || this.stopping) return;
		const busy =
			this.getHoldWhileBusy() &&
			((this.state === 'dispatching' && this.dispatchReadyForInput) ||
				this.speechOutput.isSpeakingAside() ||
				(!this.landedOnTab && this.isScopeBusy(this.scope))) &&
			// In Tab mode the hold waits for the end of a line: it would drop the words.
			!(isTabScope(this.scope) && (this.heard.pending || this.composer.composing));
		const paused = this.manualListenPaused || busy;
		if (busy && !this.listenPaused) {
			this.speechActive = false;
			this.partialInFlight = false;
			this.dropOpenThought();
		}
		this.announceListenGate(paused);
	}

	/** The microphone shuts mid-sentence: the words go, and the audio behind them. */
	private dropOpenThought(): void {
		this.composer.cancel();
		this.heard.dropOpen();
		this.providers.stt.discard?.('all');
	}

	/** Apply the gate and tell every client, when either half of it moved. */
	private announceListenGate(paused: boolean): void {
		const micMuted = this.manualListenPaused;
		if (this.listenPaused === paused && this.announcedMicMuted === micMuted) return;
		this.listenPaused = paused;
		this.announcedMicMuted = micMuted;
		this.emit('listen-gate', { paused, micMuted });
	}

	/**
	 * Re-bind the live session: Tab, Agent, or Conductor mode, switched from the
	 * HUD without ending the conversation.
	 *
	 * Applies from the next utterance; a turn already being routed keeps the scope
	 * it started with (`runTurn` takes its own copy). A pending clarification and
	 * the conversational exchange belong to the Conductor, so a switch drops them:
	 * an answer to "which agent?" must not be routed after you have already said
	 * which one by switching to it.
	 *
	 * A Quick Chat session is the one binding that is not re-bound, in either
	 * direction: see `scopeRebindBlocker`.
	 *
	 * @returns false when there is no live session to re-bind, or the binding is
	 *          locked.
	 */
	setScope(scope: VoiceScope): boolean {
		if (!this.sessionId || this.state === 'idle') return false;
		const blocker = scopeRebindBlocker(this.scope, scope);
		if (blocker) {
			logger.info(`Voice session not re-bound: ${blocker}`, LOG_CONTEXT);
			return false;
		}
		// A walk the session itself ran moves the focus, and a surface that follows
		// focus re-binds in the same mode. That is the walk landing, not a new
		// conversation: "again" and a count said next still mean that walk.
		const left = this.scope;
		const sameMode = voiceScopeMode(left) === voiceScopeMode(scope);
		this.scope = scope;
		if (!isSameVoiceScope(left, scope)) this.landedOnTab = sameMode && isTabScope(scope);
		if (!sameMode) {
			this.lastOperatorActions = [];
			this.clearCountTopUp();
		}
		if (sameMode && isTabScope(left) && !isSameVoiceScope(left, scope)) this.leaveAnswer(left);
		this.refreshListeningGate();
		this.pendingClarification = null;
		this.clearPendingTerminalRun();
		this.clearPendingOperatorQuestion();
		this.conversation.clear();
		// Dictation was armed for the box the old binding had in front of it.
		this.disarmDictation({ quiet: true });
		logger.info(`Voice session switched to ${voiceScopeMode(scope)} mode`, LOG_CONTEXT);
		this.emit('scope-change', { scope });
		this.warmLive();
		this.announceLive();
		this.sendLeftThought();
		return true;
	}

	/** The user left this tab: its answer is neither waited for nor read out. */
	private leaveAnswer(tab: AgentVoiceScope & { tabId: string }): void {
		const ref = { agentSessionId: tab.sessionId, tabId: tab.tabId };
		if (this.state === 'speaking') {
			if (this.speechOutput.isSpeakingReplyOf(ref)) this.interrupt('client-button');
			return;
		}
		const sent = this.lastDispatch?.result;
		const waiting = this.state === 'dispatching' && this.dispatchReadyForInput;
		if (waiting && sent?.agentSessionId === tab.sessionId && sent.tabId === tab.tabId) {
			this.stopWaiting();
		}
	}

	/**
	 * Say one conversational line and hand the floor straight back.
	 *
	 * Deliberately the SAME speak path a clarification uses, rather than a second
	 * one: what differs between the two is why the Conductor is talking, not how
	 * the words reach the room. A parallel path would be a second place for the
	 * barge-in guard, the volume, and the voice to drift.
	 */
	private async speakConversationalReply(reply: string, turn: number): Promise<void> {
		const line = reply.trim();
		// Recorded before it is spoken: speech can be interrupted, and what the
		// Conductor MEANT to say is still what the user heard it start saying.
		if (line) this.conversation.add('conductor', line);
		await this.speakLine(line, turn, 'acappella.speakConversationalReply');
	}

	/** Live mode as it stands for this line: null when it is off or has spent its limit. */
	private openLiveMode(): LiveModeConfig | null {
		const config = this.getLiveMode();
		if (!config) return null;
		if (!this.live || this.live.spentUsd < config.limitUsd) return config;
		// The limit was reached by an answer the user cut off, or one that spoke no words.
		if (!this.live.limitTold) this.flash?.(liveLimitNotice(config.limitUsd));
		this.live.limitTold = true;
		return null;
	}

	/** This session's live conversation, opened by the first line that needs it. */
	private liveSession({ model, limitUsd }: LiveModeConfig): LiveSession {
		this.liveLimitUsd = limitUsd;
		if (this.live) return this.live;
		this.live = new LiveSession((facts) => this.createLiveConversation(model, facts), {
			getRoster: () => this.publishRoster(),
			readTab: (tab) => this.readTabBriefing(tab),
			planCommand: (command, roster) => {
				const plan = this.planOperator(command, roster);
				return plan && this.confirmModelPlan(plan);
			},
		});
		return this.live;
	}

	/**
	 * {@link routeLive}, where a failure is said aloud and ends the turn, not the
	 * session: ending it would empty the speaker of the sentence that says why. The
	 * next line tries again, and no other provider steps in.
	 */
	private async tryLive(
		...[config, line, turn]: Parameters<VoiceSessionService['routeLive']>
	): Promise<{ decision: RouteDecision; roster?: RosterAgent[] } | null> {
		try {
			return await this.routeLive(config, line, turn);
		} catch (error) {
			if (!isVoiceProviderError(error) || error.providerId !== LIVE_CONVERSATION_ID) throw error;
			if (!this.isCurrentTurn(turn)) return null;
			logger.warn(`Live mode failed: ${error.message}`, LOG_CONTEXT);
			await this.speakLine(error.message, turn, 'acappella.tryLive');
			return null;
		}
	}

	/**
	 * Take a line through the live conversation.
	 *
	 * @returns The request to deliver, or null when the turn is over: it was
	 *   answered, it was a command and that ran, or the user cut it off.
	 */
	private async routeLive(
		config: LiveModeConfig,
		line: Omit<LiveLine, 'signal'>,
		turn: number
	): Promise<{ decision: RouteDecision; roster?: RosterAgent[] } | null> {
		const live = this.liveSession(config);
		this.wentOn = line.again === true;
		const { limitUsd } = config;
		this.liveTurn = turn;
		// Whatever is left of the last answer was not talked over, and has sounded.
		live.heard(this.speechOutput.heardWords(), false);

		if (isAgentModeScope(line.scope)) {
			this.routeAbort?.abort();
			const abort = (this.routeAbort = new AbortController());
			const decision = await live.place({ ...line, signal: abort.signal });
			return decision && this.isCurrentTurn(turn) ? { decision } : null;
		}

		let action: LiveAction | null = null;
		const answered = (): void => {
			if (this.liveTurn === turn) this.liveLine = null;
		};
		const { said, cutOff } = await this.speechOutput.speakStream(
			async function* (signal) {
				action = yield* live.answer({ ...line, signal });
				const notice = action || signal.aborted ? null : live.limitNotice(limitUsd);
				if (notice) yield notice;
				// With something left to do, a cut still loses the end of it.
				if (!action && !signal.aborted) answered();
			},
			turn,
			() => action !== null
		);
		// Whatever is said from here on, the request is under way and is not asked twice.
		answered();
		logger.info(
			`Live answer by ${live.model}: ${said.length} chars, $${live.spentUsd.toFixed(4)} this session`,
			LOG_CONTEXT
		);
		if (said && this.conversationalMode()) this.conversation.add('conductor', said);
		// What was heard of it was settled when it was cut: see `finishBargeIn()`.
		if (cutOff) return null;
		live.saidWhole(said);
		// An answer that asks something is waiting for the user, who need not say the phrase.
		if (said.trimEnd().endsWith('?')) this.setAwake(true, { window: true });

		// Assigned inside the generator, where the compiler does not follow it.
		const next = action as LiveAction | null;
		if (!next) {
			if (live.limitNotice(limitUsd)) live.limitTold = true;
			// An answer with no words still gives the floor back.
			if (!said) {
				this.walkTo(['dispatching']);
				await this.speakLine('', turn, 'acappella.routeLive');
			}
			return null;
		}
		this.walkTo(['transcribing', 'routing', 'dispatching']);
		if (next.kind === 'send') return next;
		const ran = await this.runOperatorPlan(next.plan, next.roster, turn, line.utterance);
		// A step that failed has reported already.
		if (live.awaitsResult) {
			live.report(
				ran
					? 'Done. Maestro told the user the result.'
					: 'Not done yet, or not possible. Maestro told the user.'
			);
		}
		return null;
	}

	/**
	 * Something the live model asked for did not work. The model is told, the user
	 * hears why, and the session goes on: a tool that fails ends no conversation.
	 *
	 * @returns `false` when this is not a live turn, which fails as it always did.
	 */
	private async liveStepFailed(what: string, message: string, turn: number): Promise<boolean> {
		if (!this.live || this.liveTurn !== turn) return false;
		logger.warn(`Live step failed: ${what}. ${message}`, LOG_CONTEXT);
		this.live.report(`${what}. ${message}`);
		await this.speakLine(message, turn, 'acappella.liveStepFailed');
		return true;
	}

	/** Connect ahead of the first line, where a line would go there. @returns true when new. */
	private warmLive(): void {
		const config = this.getLiveMode();
		if (!config || !liveModelReaches(this.scope)) return;
		const live = this.liveSession(config);
		if (live.spentUsd < config.limitUsd) live.warm();
	}

	/** Live mode answers what is said now: it is on, reaches this mode, and has money left. */
	isLiveNow(): boolean {
		const config = this.getLiveMode();
		if (!config || !liveModelReaches(this.scope) || this.origin.kind !== 'local') return false;
		return !this.live || this.live.spentUsd < config.limitUsd;
	}

	/** Tell the clients when live mode, or where the words go because of it, has changed. */
	private announceLive(): void {
		const now = `${this.getLiveMode() !== null}:${this.isLiveNow()}`;
		if (now !== this.announcedLive) this.publishProviderState();
	}

	private liveUsage(): LiveModeUsage | null {
		const usage = this.live?.usage(this.liveLimitUsd);
		return usage && usage.answers > 0 ? usage : null;
	}

	private endLiveConversation(): void {
		this.talkedOver = null;
		this.live?.close();
		this.live = null;
	}

	/**
	 * Say one line in the Conductor's own voice and give the floor back.
	 *
	 * The one speak path for everything the Conductor says for itself (a reply, an
	 * Operator acknowledgement), so the barge-in guard, the volume and the voice
	 * cannot drift between them.
	 */
	private async speakLine(line: string, turn: number, context: string): Promise<void> {
		const text = line.trim();
		if (!text) {
			// A line with nothing in it would strand the session in `routing` with
			// the microphone shut. Treat it as a turn that produced nothing and give
			// the floor back. It still ran to its end, so its timings are filed: a
			// quiet Operator command ("next tab") is exactly the turn the early look
			// speeds up, and `voice latency` must be able to show it.
			if (this.isCurrentTurn(turn)) this.closeTurnMetrics();
			this.transition('listening');
			this.emitListenStart();
			return;
		}

		this.transition('speaking');
		try {
			await this.speechOutput.speak(text, turn);
		} catch (error) {
			if (isVoiceProviderError(error)) this.failFromProvider(error, error.providerId);
			else this.closeFloorOnUnexpectedError(error as Error, context);
		}
	}

	/**
	 * Hold a typed command for "yes". Enter or Ctrl+C pressed in that terminal
	 * answers by hand: the question is dropped, and cut short if it is still
	 * being spoken. Unanswered, it lapses after {@link TERMINAL_RUN_CONFIRM_WINDOW_MS}.
	 */
	private awaitTerminalRun(target: OperatorTerminalTarget, turn: number): void {
		this.clearPendingTerminalRun();
		const processId = getTerminalSessionId(target.agentSessionId, target.tabId);
		const stopWatching =
			this.watchTerminalInput?.((id, data) => {
				if (id !== processId || !/[\r\n\x03]/.test(data)) return;
				const pending = this.pendingTerminalRun;
				if (!pending) return;
				this.clearPendingTerminalRun();
				if (this.state === 'speaking' && this.isCurrentTurn(pending.turn)) {
					this.interrupt('client-button');
				}
				// The answer window was opened for this question alone.
				if (this.getListenMode() === 'wake-word') this.setAwake(false);
			}) ?? (() => {});
		const timer = setTimeout(() => this.clearPendingTerminalRun(), TERMINAL_RUN_CONFIRM_WINDOW_MS);
		this.pendingTerminalRun = { target, turn, timer, stopWatching };
		// A question asked is a question the answer to needs no phrase.
		this.setAwake(true, { window: true });
	}

	/** Drop the waiting run, returning the terminal it was typed into. */
	private clearPendingTerminalRun(): OperatorTerminalTarget | null {
		const pending = this.pendingTerminalRun;
		if (!pending) return null;
		this.pendingTerminalRun = null;
		clearTimeout(pending.timer);
		pending.stopWatching();
		return pending.target;
	}

	/**
	 * Ask the Operator's question out loud and hold its options for the answer.
	 * A question asked needs no wake phrase to answer.
	 */
	private async askOperatorQuestion(
		question: string,
		asked: OperatorQuestion,
		turn: number
	): Promise<void> {
		this.clearPendingOperatorQuestion();
		const pending: PendingOperatorQuestion = { ...asked, timer: null };
		this.pendingOperatorQuestion = pending;
		this.setAwake(true, { window: true });
		await this.speakLine(question, turn, 'acappella.askOperatorQuestion');
		// Counted from the end of the question, and only if it is still waiting: it
		// may have been answered over the top of it.
		if (this.pendingOperatorQuestion !== pending) return;
		pending.timer = setTimeout(
			() => this.clearPendingOperatorQuestion(),
			OPERATOR_QUESTION_WINDOW_MS
		);
	}

	/** Drop the waiting question, returning it for the turn that answers it. */
	private clearPendingOperatorQuestion(): OperatorQuestion | null {
		const pending = this.pendingOperatorQuestion;
		if (!pending) return null;
		this.pendingOperatorQuestion = null;
		if (pending.timer) clearTimeout(pending.timer);
		return pending;
	}

	/**
	 * A plan a model named is a guess about the user's meaning, so it may not
	 * reach past the interface unasked. One reaching step becomes a yes/no
	 * question; several are refused, so each is said and confirmed on its own.
	 */
	private confirmModelPlan(plan: OperatorPlan): OperatorPlan {
		if (
			plan.kind !== 'run' ||
			!plan.actions.some((action) => OPERATOR_REACHING_KINDS.has(action.kind))
		) {
			return plan;
		}
		if (plan.actions.length > 1)
			return { kind: 'refuse', spoken: OPERATOR_MODEL_MULTI_REFUSAL, tentative: true };
		return { kind: 'confirm', action: plan.actions[0], question: 'Run that? Say yes to confirm.' };
	}

	/**
	 * Carry out what the planner read: run it, ask before it, or say there is no
	 * such control. Several actions said in one breath run in order; the last one
	 * speaks for all of them, and the first that fails ends the sequence.
	 *
	 * @returns true when a `run` plan ran every one of its steps.
	 */
	private async runOperatorPlan(
		plan: OperatorPlan,
		roster: RosterAgent[],
		turn: number,
		utterance: string
	): Promise<boolean> {
		this.heldAnswers = [];
		const ran = await carryOutOperatorPlan(plan, {
			step: (action, more) => this.runOperatorAction(action, roster, turn, more),
			confirm: (confirm) =>
				this.askOperatorQuestion(
					confirm.question,
					{ options: [{ label: confirm.question, action: confirm.action }], confirm: true },
					turn
				),
			ask: (ask) =>
				this.askOperatorQuestion(
					ask.question,
					{
						options: ask.options,
						confirm: ask.options.length === 1,
						...(ask.tentative ? { fallbackUtterance: utterance } : {}),
					},
					turn
				),
			refuse: (refuse) => this.speakLine(refuse.spoken, turn, 'acappella.operatorRefusal'),
		});
		if (ran && plan.kind === 'run') this.lastOperatorActions = plan.actions;
		return ran;
	}

	/**
	 * Open the wait for a count said after a walk that ended at its pause: "next
	 * tab", a breath, "twice". Only a plan that is one walk opens it. The window
	 * runs from the end of the walk, so the time spent landing is not taken from
	 * the user's.
	 */
	private armCountTopUp(plan: OperatorPlan): void {
		this.clearCountTopUp();
		if (plan.kind !== 'run' || plan.actions.length !== 1) return;
		const [walk] = plan.actions;
		if (!isWalkAction(walk)) return;
		const timer = setTimeout(() => this.clearCountTopUp(), COUNT_TOP_UP_WINDOW_MS);
		this.countTopUp = { walk, timer };
	}

	private clearCountTopUp(): void {
		if (!this.countTopUp) return;
		clearTimeout(this.countTopUp.timer);
		this.countTopUp = null;
	}

	/**
	 * The count a walk cut short at its pause was waiting for, when one is awaited
	 * and these words are that count: the walks still owed, and the whole walk as
	 * one breath would have said it, which is what "again" repeats. Null
	 * otherwise. Closes the wait either way: one sentence, one chance.
	 */
	private takeCountTopUp(text: string): { owed: OperatorPlan; whole: OperatorAction[] } | null {
		const pending = this.countTopUp;
		if (!pending) return null;
		this.clearCountTopUp();
		const owed = planCountTopUp(text, pending.walk);
		if (owed?.kind !== 'run') return null;
		return { owed, whole: [pending.walk, ...owed.actions] };
	}

	/**
	 * Perform an Operator action and say where it left the user.
	 *
	 * The turn does NOT stay open for a reply the way a dispatch does: nothing
	 * was sent, so nothing will answer. A landing is announced as a `dispatch`
	 * with `promptSent: false` - the event already means "the session is now
	 * looking at this agent and tab", which is exactly what happened - so every
	 * client shows the move without learning a second event. It is deliberately
	 * NOT remembered as the last dispatch: "no, the other one" moves a prompt,
	 * and a navigation has none.
	 */
	private async runOperatorAction(
		action: OperatorAction,
		roster: RosterAgent[],
		turn: number,
		/** More actions follow in the same breath: do not speak or give the floor back. */
		more = false
	): Promise<boolean> {
		if (!this.operate) {
			const message = 'Voice navigation is not available in this session';
			if (!(await this.liveStepFailed('Not done', message, turn))) {
				this.fail('dispatch-failed', message);
			}
			return false;
		}

		// A paired device hears the same words the microphone does, so it may not
		// reach past the interface on this computer, nor type into its boxes.
		if (this.origin.kind !== 'local' && operatorActionNeedsThisComputer(action)) {
			await this.speakLine(OPERATOR_REMOTE_REFUSAL, turn, 'acappella.operatorRefusal');
			return false;
		}

		// "Run X in the terminal" runs on a press. Heard on an open microphone or
		// after the wake word, X is typed and the run waits for "yes" or for Enter
		// pressed in that terminal: a room is not a press, and a command runs once.
		const performed: OperatorAction =
			action.kind === 'terminal-input' &&
			action.submit &&
			!action.target &&
			this.getListenMode() !== 'push-to-talk'
				? { ...action, submit: false }
				: action;

		// A sequence's later steps arrive already `dispatching` from the step before.
		if (this.state !== 'dispatching') this.transition('dispatching');
		let result: OperatorResult;
		try {
			result = await this.operate(performed, { roster });
		} catch (error) {
			if (!this.isCurrentTurn(turn)) return false;
			if (!(error instanceof VoiceDispatchError)) throw error;
			if (!(await this.liveStepFailed('Not done', error.message, turn))) {
				this.fail('dispatch-failed', error.message);
			}
			return false;
		}
		if (!this.isCurrentTurn(turn)) return false;

		// Held back until a yes: only the window knew what the button says. It ends
		// a sequence, since the steps after it were said before the answer was.
		if (result.confirm) {
			await this.askOperatorQuestion(
				result.spoken,
				{ options: [{ label: result.spoken, action: result.confirm }], confirm: true },
				turn
			);
			return false;
		}

		let spoken = result.spoken;
		// A run that now waits for "yes" is a question, and a question ends a
		// sequence: the steps after it were said before the answer was.
		let asked = false;
		if (performed !== action && result.ok && result.terminal) {
			this.awaitTerminalRun(result.terminal, turn);
			spoken = terminalRunQuestionLine(result.terminal.tabName);
			asked = true;
		}
		if (result.landing) {
			this.emit('dispatch', {
				agentSessionId: result.landing.agentSessionId,
				agentName: result.landing.agentName,
				tabId: result.landing.tabId,
				...(result.landing.tabName ? { tabName: result.landing.tabName } : {}),
				action: result.landing.action,
				promptSent: false,
			});
			// Read the tab before saying anything about it, the way a person at the
			// keyboard glances at the screen first. A new tab has nothing to read.
			this.frontTabRef = {
				agentSessionId: result.landing.agentSessionId,
				tabId: result.landing.tabId,
			};
			// A step on the way somewhere else is not read out: the user asked for
			// what comes after it.
			if (result.landing.action !== 'created' && !(more && result.ok && !asked)) {
				const briefing = this.readFrontTab(this.scope ?? { kind: 'conductor' });
				spoken = await this.landingLine(spoken, briefing, turn);
				if (!this.isCurrentTurn(turn)) return false;
			}
		}
		// Mid-sequence and it worked: the next step speaks, or the last one does.
		// An answer is held for it: it is what the user asked for, not an acknowledgement.
		if (more && result.ok && !asked) {
			if (result.answer) this.heldAnswers.push(spoken);
			return true;
		}
		// The screen already shows a quiet action, and its line was flashed there.
		// Saying it too holds the floor for a second the next command wanted.
		const quiet = result.quiet === true && result.ok && !asked;
		// Heard instead: a tick, so a user who is not looking knows it ran.
		if (quiet) this.playQuietTick();
		const lines = [...this.heldAnswers, ...(quiet ? [] : [spoken])];
		this.heldAnswers = [];
		await this.speakLine(lines.join(' '), turn, 'acappella.runOperatorAction');
		return result.ok && !asked;
	}

	/**
	 * A request about Maestro itself that no command covers goes to an agent, which
	 * carries it out with `maestro-cli`. That is what makes "anything Maestro can
	 * do" reachable by voice, rather than only what the planner has words for.
	 *
	 * The agent is the one the user chose for this (the default voice agent, else
	 * the Primary Agent), never whichever happens to be in front. It gets a tab of
	 * its own, so the request does not land in the middle of other work, and its
	 * reply is spoken like any other. Requests that follow each other share that
	 * tab, which is what lets "now do the same for the others" mean something.
	 */
	private async handOff(request: string, roster: RosterAgent[], turn: number): Promise<void> {
		const sessionId = liveDefaultVoiceAgentId(this.getHandoffAgentSessionId(), roster);
		if (!sessionId) {
			await this.speakLine(OPERATOR_NO_HANDOFF_AGENT, turn, 'acappella.handOff');
			return;
		}
		const tabId = this.reusableHandoffTab(sessionId, roster);
		const front = this.readFrontTab(this.scope ?? { kind: 'conductor' });
		const before = this.lastDispatch;
		this.transition('dispatching');
		await this.dispatch(
			{
				target: { sessionId },
				...(tabId
					? { tabAction: 'recall' as const, tabId }
					: { tabAction: 'new' as const, tabName: HANDOFF_TAB_NAME }),
				prompt: buildHandoffPrompt(request, {
					// The agent's own tab is what it can already see.
					front: front && front.tabId === tabId ? null : front,
					// The last one is this request.
					earlier: this.recentUtterances.slice(0, -1).slice(-HANDOFF_EARLIER_UTTERANCES),
				}),
				confidence: 1,
			},
			roster,
			turn
		);
		// Only when this request landed: a refused one leaves the dispatch before it.
		const landed = this.lastDispatch;
		if (landed && landed !== before && landed.result.tabId) {
			this.handoffTab = {
				agentSessionId: landed.result.agentSessionId,
				tabId: landed.result.tabId,
				at: Date.now(),
			};
		}
	}

	/** The last hand-off's tab, when it is recent, still open and not working. */
	private reusableHandoffTab(
		agentSessionId: string,
		roster: readonly RosterAgent[]
	): string | null {
		const last = this.handoffTab;
		if (!last || last.agentSessionId !== agentSessionId) return null;
		if (Date.now() - last.at > HANDOFF_TAB_REUSE_MS) return null;
		const open = roster
			.find((agent) => agent.sessionId === agentSessionId)
			?.tabs.some((tab) => tab.id === last.tabId);
		if (!open || this.isDispatchTargetBusy?.({ agentSessionId, tabId: last.tabId })) return null;
		return last.tabId;
	}

	/**
	 * Whether speech picked up by an open microphone was the room and not the user
	 * talking to Maestro. Never true when nothing can judge it, or for words the
	 * user has just said again.
	 */
	private async isOverheard(
		utterance: string,
		turn: number,
		front: TabBriefing | null | undefined = this.readFrontTab(this.scope ?? { kind: 'conductor' })
	): Promise<boolean> {
		const judge = this.judgeAddressed;
		if (!judge || this.getListenMode() !== 'hands-free') return false;
		const last = this.lastOverheard;
		if (
			last &&
			Date.now() - last.at <= OVERHEARD_REPEAT_MS &&
			normalizedEditSimilarity(last.text.toLowerCase(), utterance.toLowerCase()) >=
				OVERHEARD_REPEAT_SIMILARITY
		) {
			this.lastOverheard = null;
			return false;
		}
		this.addressedCall?.abort();
		const call = new AbortController();
		this.addressedCall = call;
		try {
			const probability = await judge({ utterance, lastReply: front?.latestReply }, call.signal);
			if (!this.isCurrentTurn(turn) || probability === null) return false;
			if (probability >= VOICE_ADDRESSED_THRESHOLD) return false;
			logger.info(
				`Voice utterance not sent: it sounds like talk in the room (${utterance.length} chars, ${probability} that it was for Maestro)`,
				LOG_CONTEXT
			);
			return true;
		} catch (error) {
			// The check protects a send; it must never be the reason one fails.
			logger.warn(
				`Could not check whether speech was for Maestro: ${(error as Error).message}`,
				LOG_CONTEXT
			);
			return false;
		} finally {
			if (this.addressedCall === call) this.addressedCall = null;
		}
	}

	/** Give the floor back without sending, and say on screen that nothing was sent. */
	private dropOverheard(utterance: string, routed: boolean): void {
		this.lastOverheard = { text: utterance, at: Date.now() };
		// Not part of the conversation: "the others" must not reach back into it.
		if (this.recentUtterances[this.recentUtterances.length - 1] === utterance) {
			this.recentUtterances.pop();
		}
		this.conversation.forgetLast('user', utterance);
		if (this.origin.kind === 'local') this.flash?.(OVERHEARD_LINE);
		this.onOverheard?.(routed);
		this.walkTo(['dispatching', 'listening']);
		this.emitListenStart();
	}

	/**
	 * Perform the decision and announce what happened. The session stays in
	 * `dispatching` afterwards, holding the turn open for the agent's reply.
	 */
	private async dispatch(
		decision: RouteDecision,
		roster: RosterAgent[],
		turn: number,
		scope: VoiceScope = this.scope ?? { kind: 'conductor' }
	): Promise<void> {
		if (!this.executeRoute) {
			this.fail('dispatch-failed', 'No route executor is configured for this session');
			return;
		}

		const bound = this.bindToDocument(decision, roster, scope);

		let result: VoiceDispatchResult;
		this.routeAbort?.abort();
		const routeAbort = new AbortController();
		this.routeAbort = routeAbort;
		try {
			result = await this.executeRoute(bound, {
				signal: routeAbort.signal,
				onAccepted: () => {
					if (!this.isCurrentTurn(turn)) return;
					this.dispatchReadyForInput = true;
					this.refreshListeningGate();
				},
				roster,
				scope,
				...(this.pendingSendQueue.isForceSendRequested() && this.getForceSendAllowed()
					? { force: true }
					: {}),
			});
		} catch (error) {
			if (!this.isCurrentTurn(turn) || routeAbort.signal.aborted) return;
			// Only the executor's own classified failure is an event. Anything else
			// is a bug and belongs in Sentry.
			if (error instanceof VoiceDispatchBusyError) {
				// Not a failure, but from outside it looks exactly like one: nothing
				// happens until the agent is free, and what is said meanwhile joins
				// this send. Said in the log so "it did nothing" has an answer.
				const agentName =
					roster.find((agent) => agent.sessionId === error.agentSessionId)?.name ??
					error.agentSessionId;
				logger.info(
					`Voice send pending: '${agentName}' is busy, so the request waits until it is free ` +
						`and what is said meanwhile in this mode joins it`,
					LOG_CONTEXT
				);
				this.pendingSendQueue.enqueue({
					decision: {
						...bound,
						target: { sessionId: error.agentSessionId },
						tabAction: 'recall',
						tabId: error.tabId,
					},
					scope,
					agentSessionId: error.agentSessionId,
					tabId: error.tabId,
				});
				this.live?.report(`Not delivered yet. ${agentName} is busy, so it waits.`);
				this.queueMoveAfter(turn);
				if (this.acknowledgesDispatches && scope.kind === 'conductor') {
					// Before the line: it is what sends the request, and the line can be cut off.
					this.pendingSendQueue.schedule();
					await this.speakLine(pendingSendLine(agentName), turn, 'acappella.pendingSend');
					return;
				}
				this.transition('listening');
				this.emitListenStart();
				this.pendingSendQueue.schedule();
				return;
			}
			if (!(error instanceof VoiceDispatchError)) throw error;
			if (!(await this.liveStepFailed('Not delivered', error.message, turn))) {
				this.failSend(error.message, scope);
			}
			return;
		}

		this.finishDispatch(bound, result, turn, scope);
		if (result.replyText !== undefined && this.isCurrentTurn(turn)) {
			await this.submitAgentReply({
				agentSessionId: result.agentSessionId,
				tabId: result.tabId,
				text: result.replyText,
			});
		}
	}

	private finishDispatch(
		bound: RouteDecision,
		result: VoiceDispatchResult,
		turn: number,
		scope: VoiceScope
	): void {
		// Before the turn is asked about: the request is there even when the user moved on.
		if (!result.groupChatId) {
			if (result.promptSent) {
				this.live?.delivered(result.agentSessionId, result.agentName, this.landedTabName(result));
			} else this.live?.report('Nothing was sent.');
		}
		if (!this.isCurrentTurn(turn)) return;
		this.dispatchReadyForInput = true;
		logger.info(
			`Voice dispatch landed on '${result.agentName}' (${result.action}, ` +
				`${result.promptSent ? 'prompt sent' : 'nothing sent'})`,
			LOG_CONTEXT
		);
		// Remembered so "no, the other one" has something to move, and so the HUD
		// can show where the last thing went. The BOUND decision, because that is
		// the one that ran: a correction replays its prompt, and in a document
		// conversation that prompt is the one carrying the document over.
		this.lastDispatch = { decision: bound, result };
		// A request went to an agent since the last interface command, so "again"
		// said next is about that request, not about a walk from before it.
		if (result.promptSent) this.lastOperatorActions = [];
		// The discussion that produced this request is finished. Carrying it into
		// the next one is how "now do the same for the other repo" arrives wearing
		// the last job's context and becomes a second copy of it.
		this.conversation.clear();
		this.queueMoveAfter(turn);
		const movesOn = isTabScope(scope) && (this.hasMovedOnFrom(scope) || this.heard.pending);
		// The tab the request went to is the one in front now; the next turn reads it.
		if (!result.groupChatId && result.tabId && !this.hasMovedOnFrom(scope)) {
			this.frontTabRef = { agentSessionId: result.agentSessionId, tabId: result.tabId };
		}
		const { replyText: _replyText, ...dispatch } = result;
		this.emit('dispatch', dispatch);
		if (isTabScope(scope)) {
			if (result.promptSent) this.playQuietTick();
			// He is on the next line already. The answer to this one is read in its tab.
			if (movesOn) {
				this.stopWaiting();
				return;
			}
			this.landedOnTab = false;
		}
		// Follow the tab from here, so the reply is spoken as it is written rather
		// than after it is finished.
		if (!result.groupChatId) {
			this.speechOutput.beginStreaming(result, turn, this.acknowledgement(result, scope));
		}
		// The agent has the request now, so the busy hold applies from here. After
		// the streaming starts, which may already have handed the floor back (a
		// landing with no prompt): asked before, the microphone would shut and
		// reopen at once.
		this.refreshListeningGate();
	}

	getSendState(): VoiceSendState {
		return this.pendingSendQueue.getSendState();
	}

	setForceSend(enabled: boolean): boolean {
		return this.pendingSendQueue.setForceSend(enabled);
	}

	/**
	 * Ask the disambiguation out loud and take the floor back.
	 *
	 * The pending clarification is remembered rather than the question being
	 * re-derived next turn, because the ANSWER is a fragment: "the API one" routed
	 * on its own creates a tab called "the API one". The original utterance rides
	 * along so the next turn routes the request the user actually made.
	 */
	private async askForClarification(
		decision: RouteDecision,
		context: VoiceRouteContext,
		utterance: string,
		turn: number
	): Promise<void> {
		const question = decision.clarify?.trim();
		if (!question) return;

		this.pendingClarification = {
			question,
			// A clarification of a clarification is still about the ORIGINAL request.
			utterance: context.clarification?.utterance ?? utterance,
		};
		// A question asked is a question the answer to needs no phrase.
		this.setAwake(true, { window: true });

		this.transition('speaking');
		try {
			await this.speechOutput.speak(question, turn);
		} catch (error) {
			if (isVoiceProviderError(error)) this.failFromProvider(error, error.providerId);
			else this.closeFloorOnUnexpectedError(error as Error, 'acappella.askForClarification');
		}
	}

	/**
	 * Move the last dispatch somewhere else, on the user's say-so.
	 *
	 * Its own event rather than a second `dispatch`: the two mean opposite things
	 * to the routing log, and a correction counted as a hit would make a router
	 * that is wrong half the time look perfect.
	 */
	private async runCorrection(
		utterance: string,
		scope: VoiceScope,
		roster: RosterAgent[],
		turn: number
	): Promise<void> {
		const previous = this.lastDispatch;
		if (!previous) return;

		const plan = planCorrection({ roster, from: previous.result, scope, utterance });
		if (plan.kind === 'refuse') {
			await this.speakLine(plan.line, turn, 'acappella.correctionRefused');
			return;
		}
		if (plan.kind === 'ask') {
			await this.askForClarification(
				{ ...previous.decision, clarify: plan.question },
				this.routeContext(roster, scope),
				previous.decision.prompt,
				turn
			);
			return;
		}

		this.transition('dispatching');
		await this.correctTo(plan, scope, roster, turn, 'voice');
	}

	/**
	 * Re-dispatch the last prompt to a different agent.
	 *
	 * The prompt is the one that was actually sent, not the raw utterance: the
	 * user is moving a request they already made, and re-deriving it would send
	 * the wrong agent a differently worded question.
	 *
	 * @returns false when there is nothing to correct, or this mode may not send there.
	 */
	async correctLastDispatch(
		agentSessionId: string,
		source: InterruptSource = 'client-button'
	): Promise<boolean> {
		if (!this.lastDispatch) return false;
		if (this.state !== 'listening' && this.state !== 'dispatching' && this.state !== 'speaking') {
			return false;
		}
		const scope: VoiceScope = this.scope ?? { kind: 'conductor' };
		if (!scopeAllowsTarget(scope, { agentSessionId })) {
			logger.info(
				`Voice correction refused: ${voiceScopeMode(scope)} mode may not send to that agent`,
				LOG_CONTEXT
			);
			return false;
		}
		if (this.state === 'speaking') this.interrupt(source);

		const roster = await this.publishRoster();
		const turn = ++this.turn;
		this.walkTo(['transcribing', 'routing', 'dispatching']);

		return this.correctTo({ agentSessionId }, scope, roster, turn, source);
	}

	/**
	 * Walk the session to the last state in `path`, one legal edge at a time.
	 *
	 * A correction arrives from a button rather than from a turn, and a background
	 * announcement arrives from another agent entirely, so both can start in
	 * `listening` with the whole transcribe-and-route path still in front of them.
	 * The machine has no shortcut edge and should not grow one for a case that is
	 * three legal transitions away.
	 */
	private walkTo(path: readonly VoiceSessionState[]): void {
		const destination = path[path.length - 1];
		for (const next of path) {
			if (this.state === destination) return;
			if (canTransitionVoiceState(this.state, next)) this.transition(next);
		}
	}

	private async correctTo(
		target: { agentSessionId: string; tabId?: string },
		scope: VoiceScope,
		roster: RosterAgent[],
		turn: number,
		source: InterruptSource
	): Promise<boolean> {
		const previous = this.lastDispatch;
		if (!previous) return false;

		const decision: RouteDecision = {
			target: { sessionId: target.agentSessionId },
			// With no tab named, the corrected target's own current one: the tab id from
			// the wrong agent means nothing on the right one.
			...(target.tabId
				? { tabAction: 'recall' as const, tabId: target.tabId }
				: { tabAction: 'current' as const }),
			prompt: previous.decision.prompt,
			confidence: 1,
		};

		if (!this.executeRoute) {
			this.fail('dispatch-failed', 'No route executor is configured for this session');
			return false;
		}

		let result: VoiceDispatchResult;
		try {
			result = await this.executeRoute(decision, { roster, scope });
		} catch (error) {
			if (!(error instanceof VoiceDispatchError)) throw error;
			this.fail('dispatch-failed', error.message);
			return false;
		}

		if (!this.isCurrentTurn(turn)) return false;

		this.emit('route-correction', {
			fromAgentSessionId: previous.result.agentSessionId,
			fromTabId: previous.result.tabId,
			agentSessionId: result.agentSessionId,
			agentName: result.agentName,
			tabId: result.tabId,
			tabName: result.tabName,
			action: result.action,
			promptSent: result.promptSent,
			source,
		});
		this.lastDispatch = { decision, result };
		// The answer wanted now is the new agent's. Without this the session waited
		// on a tab nobody followed, and the corrected request was never answered.
		this.speechOutput.dropReply(previous.result);
		if (result.tabId && !result.groupChatId) {
			this.frontTabRef = { agentSessionId: result.agentSessionId, tabId: result.tabId };
			this.speechOutput.beginStreaming(result, turn, this.acknowledgement(result, scope));
		}
		this.dispatchReadyForInput = true;
		this.refreshListeningGate();
		return true;
	}

	// -- Speech --------------------------------------------------------------

	/**
	 * Nothing is being said and nothing the user said is still on its way. An
	 * utterance that ended and is not transcribed yet counts: a recogniser with no
	 * partials shows no other sign of it, and speaking then lost its words.
	 */
	private isFloorQuiet(): boolean {
		return (
			this.state === 'listening' &&
			!this.composer.composing &&
			!this.partialInFlight &&
			!this.speechActive &&
			this.unsettledUtterances === 0
		);
	}

	/**
	 * Who has the request and in which tab, from where it LANDED rather than where it
	 * was routed. Null for a turn made in a mode that already told the user.
	 */
	private acknowledgement(result: VoiceDispatchResult, scope: VoiceScope): string | null {
		if (!this.acknowledgesDispatches || scope.kind !== 'conductor') return null;
		if (result.action === 'created') return `${result.agentName} is on it, in a new tab.`;
		const tabName = this.landedTabName(result);
		return tabName
			? `${result.agentName} is on it, in ${tabName}.`
			: `${result.agentName} is on it.`;
	}

	/** The name of the tab a request landed in, when it has one. */
	private landedTabName(result: VoiceDispatchResult): string | null {
		const tab = this.knownRoster
			.find((agent) => agent.sessionId === result.agentSessionId)
			?.tabs.find((candidate) => candidate.id === result.tabId);
		return result.tabName || tab?.name || null;
	}

	/**
	 * Release one queued background announcement, if the floor is quiet.
	 *
	 * `listening` is the only quiet state: every other one has a turn in it, and
	 * "the backend agent finished the migration" arriving over the answer you are
	 * waiting for is exactly the interruption the queue exists to prevent. Nor is
	 * it quiet while the user is partway through a sentence. One that has to wait
	 * looks again shortly, since not every turn ends in speech.
	 */
	private deliverBackgroundAnnouncement(): void {
		if (this.announcementTimer) clearTimeout(this.announcementTimer);
		this.announcementTimer = null;
		const announcement = this.announcer.take(this.isFloorQuiet());
		if (!announcement) {
			if (this.sessionId && this.announcer.queued.length > 0) {
				this.announcementTimer = setTimeout(
					() => this.deliverBackgroundAnnouncement(),
					ANNOUNCEMENT_RETRY_MS
				);
			}
			return;
		}
		if (announcement.reply !== undefined && announcement.tabId) {
			// An answer to something asked: "tell me more" and "great, push it" are
			// about this one from here.
			this.frontTabRef = {
				agentSessionId: announcement.agentSessionId,
				tabId: announcement.tabId,
			};
			if (announcement.detail) {
				this.detail.record({
					agentSessionId: announcement.agentSessionId,
					tabId: announcement.tabId,
					detail: announcement.detail,
					spoken: [],
				});
			}
		}

		const turn = ++this.turn;
		this.walkTo(['transcribing', 'routing', 'speaking']);
		if (this.state !== 'speaking') return;

		void this.speechOutput.speak(announcement.text, turn).catch((error: Error) => {
			if (isVoiceProviderError(error)) this.failFromProvider(error, error.providerId);
			else this.closeFloorOnUnexpectedError(error, 'acappella.backgroundAnnouncement');
		});
	}

	/**
	 * Serve a follow-up from the last turn's real output.
	 *
	 * It never becomes a routing decision and never costs an agent turn, which is
	 * the whole point: re-asking would be slow AND would produce a different
	 * answer, because the work has moved on since the sentence being asked about.
	 *
	 * @returns `false` when this was a fresh request rather than a follow-up.
	 */
	private async serveFollowUp(utterance: string, turn: number): Promise<boolean> {
		const intent = detectDrillDownIntent(utterance);
		if (!intent) return false;

		const response = this.detail.serve(intent);
		if (response.kind === 'none') return false;

		if (response.kind === 'focus') {
			// Deliberately silent. Anything the user wants to SEE is answered on
			// screen, and reading a path character by character is the worst thing
			// this feature could do with a request to look at something.
			this.focusTarget?.({
				agentSessionId: response.agentSessionId,
				tabId: response.tabId,
				path: response.path,
			});
			this.transition('listening');
			this.emitListenStart();
			return true;
		}

		this.walkTo(['routing', 'speaking']);
		if (this.state !== 'speaking') return true;
		try {
			await this.speechOutput.speak(response.text, turn);
		} catch (error) {
			if (isVoiceProviderError(error)) this.failFromProvider(error, error.providerId);
			else this.closeFloorOnUnexpectedError(error as Error, 'acappella.serveFollowUp');
		}
		return true;
	}

	/**
	 * Close the current turn's timings and file them.
	 *
	 * Only a turn that reached spoken audio, or ran to an end with nothing to say
	 * (a quiet Operator command), is recorded: a turn abandoned by a
	 * barge-in has a "total" that measures how long the user waited before giving
	 * up, and averaging that into the latency history would make an impatient user
	 * look like a slow provider.
	 */
	private closeTurnMetrics(): void {
		const timer = this.timer;
		this.timer = null;
		if (!timer) return;
		const metrics = timer.finish();
		recordTurn(metrics);
		// The history above dies with the app. The log is what a latency report can
		// be measured from afterwards. Timings and provider ids only, never words.
		logger.info(
			`Voice turn: ${formatTurnBreakdown(describeTurn(metrics)).replace(/\n\s*/g, ', ')}`,
			LOG_CONTEXT
		);
	}

	// -- Internals -----------------------------------------------------------

	private routeContext(
		roster: RosterAgent[],
		scope: VoiceScope = this.scope ?? { kind: 'conductor' }
	): VoiceRouteContext {
		// Consumed here, not on the next turn: a question that was asked and then
		// abandoned must not reinterpret an unrelated sentence later on.
		const clarification = this.pendingClarification ?? undefined;
		this.pendingClarification = null;

		const conversational = this.conversationalMode();
		return {
			roster,
			scope,
			activeAgentSessionId: voiceScopeAgentId(scope),
			defaultAgentSessionId: liveDefaultVoiceAgentId(this.getDefaultAgentSessionId(), roster),
			document: isDocumentScope(scope)
				? { path: scope.path, name: documentScopeName(scope) }
				: undefined,
			recentUtterances: [...this.recentUtterances],
			clarification,
			conversational,
			// Only in conversational mode: in command mode an empty array and an
			// absent one mean the same thing to the Brain, and sending the field
			// anyway would put a section in the prompt describing a conversation
			// that is not happening.
			conversation: conversational ? this.conversation.history : undefined,
			frontTab: this.readFrontTab(scope) ?? undefined,
		};
	}

	/**
	 * The tab in front, read fresh. The one the Conductor last landed on or sent
	 * to; before any, the tab a bound session names (its active tab when it names
	 * none). A document session is pinned to its own conversation and gets none.
	 */
	private readFrontTab(scope: VoiceScope): TabBriefing | null {
		if (isDocumentScope(scope)) return null;
		const boundAgentId = voiceScopeAgentId(scope);
		const ref =
			this.frontTabRef ??
			(boundAgentId
				? {
						agentSessionId: boundAgentId,
						...(scope.kind === 'agent' && scope.tabId ? { tabId: scope.tabId } : {}),
					}
				: null);
		if (!ref) return null;
		try {
			return this.readTabBriefing(ref);
		} catch (error) {
			// A briefing is context, never a precondition: a store that cannot be read
			// leaves the Conductor knowing the tab by name, as it did before.
			logger.warn(`Could not read the tab in front: ${(error as Error).message}`, LOG_CONTEXT);
			return null;
		}
	}

	/**
	 * What to say after a landing: where, then what the tab says.
	 *
	 * The landing line goes first and alone when there is nothing to read or the
	 * rewrite does not come back in time: the screen has already moved, and the
	 * voice must not hold it hostage to a model call.
	 */
	private async landingLine(
		spoken: string,
		briefing: TabBriefing | null,
		turn: number
	): Promise<string> {
		const source = briefing?.latestReply;
		if (!briefing || !source) return spoken;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), LANDING_BRIEFING_TIMEOUT_MS);
		const sentences: string[] = [];
		try {
			for await (const sentence of this.translator.translate({
				agentSessionId: briefing.agentSessionId,
				tabId: briefing.tabId,
				text: source,
				kind: 'final',
				signal: controller.signal,
				offerDetail: false,
			})) {
				sentences.push(sentence);
			}
		} catch (error) {
			if (!controller.signal.aborted) {
				logger.warn(`Landing briefing failed: ${(error as Error).message}`, LOG_CONTEXT);
			}
		} finally {
			clearTimeout(timer);
		}
		if (!this.isCurrentTurn(turn) || controller.signal.aborted || sentences.length === 0) {
			return spoken;
		}
		const status = briefing.busy ? ' Still working.' : '';
		return `${spoken} ${sentences.join(' ')}${status}`;
	}

	/**
	 * Pin a decision to the document conversation, when there is one.
	 *
	 * Applied after routing rather than before, so the Brain still reads what was
	 * said - which is what keeps "and check the tests while you're in there" from
	 * being flattened - and this only fixes where the result lands. Outside a
	 * document scope it is the identity function.
	 */
	private bindToDocument(
		decision: RouteDecision,
		roster: RosterAgent[],
		scope: VoiceScope | null = this.scope
	): RouteDecision {
		if (!isDocumentScope(scope)) return decision;
		return applyDocumentScope(decision, scope, this.documentTabId(scope, roster));
	}

	/**
	 * The tab this document conversation is living in, while it still exists.
	 *
	 * Two sources, in this order, and the order is the whole point:
	 *
	 *   1. **The tab BOUND to the document** (`RosterTab.documentPath`). That
	 *      binding is persisted with the tab, so it survives an app restart and it
	 *      is the same tab the chat bubble types into. Preferring it is what makes
	 *      "say something, then type something" one conversation instead of two.
	 *   2. **The tab this session last dispatched to.** The fallback for a voice
	 *      conversation that was never opened from the bubble, which is every
	 *      session started from the composer microphone or the command palette.
	 *
	 * Either way it is re-checked against the roster on every turn rather than
	 * trusted from the last dispatch: the user can close the tab, and a `recall`
	 * of a tab that is gone fails the turn. Reporting it as absent instead reopens
	 * the conversation with the document handed over again, which is the only
	 * state a fresh tab can honestly be in.
	 */
	private documentTabId(scope: DocumentVoiceScope, roster: RosterAgent[]): string | null {
		const agent = roster.find((candidate) => candidate.sessionId === scope.sessionId);
		if (!agent) return null;

		const bound = agent.tabs.find((tab) => tab.documentPath === scope.path);
		if (bound) return bound.id;

		const tabId = this.lastDispatch?.result.tabId ?? null;
		if (!tabId) return null;
		return agent.tabs.some((tab) => tab.id === tabId) ? tabId : null;
	}

	private rememberUtterance(utterance: string): void {
		this.recentUtterances.push(utterance);
		if (this.recentUtterances.length > this.utteranceHistoryLimit) {
			this.recentUtterances.shift();
		}
	}

	private isCurrentTurn(turn: number): boolean {
		return this.turn === turn && this.sessionId !== null;
	}

	/**
	 * Cancel any speech run WITHOUT emitting. Callers own the events.
	 *
	 * Used by the paths that are ending the session (the stop word, teardown, an
	 * unexpected failure): they have already decided where the session is going,
	 * and a `speak-end` from underneath them would hand a floor back that is about
	 * to be released. Barge-in does not come through here - it wants the events.
	 */
	private cancelSpeech(): void {
		this.transcriptAbort?.abort();
		this.transcriptAbort = null;
		this.speechOutput.cancel();
	}

	/**
	 * Cancel active turn work, timers, speech playback, composer fragments, and
	 * queued sends. Shared by `transition('error')` and `runStopSession()` so
	 * neither path can leave background work running.
	 */
	private haltSessionActivity(): void {
		if (this.busyGateTimer) clearInterval(this.busyGateTimer);
		this.busyGateTimer = null;
		this.routeAbort?.abort();
		this.routeAbort = null;
		this.abortThoughtJudge();
		this.addressedCall?.abort();
		this.addressedCall = null;
		this.lastOverheard = null;
		if (this.announcementTimer) clearTimeout(this.announcementTimer);
		this.announcementTimer = null;
		this.speechOutput.dropParked();
		this.turn += 1;
		this.timer = null;
		this.utteranceEnding = null;
		this.takeUtterancePeek();
		this.pendingSendQueue.clear({ resetForceSend: true });
		this.partialInFlight = false;
		this.speechActive = false;
		this.audioLevel = 0;
		if (this.awaitingWordsSince !== null) {
			// The one way words are lost with nothing else to show for it, and from
			// outside it looks exactly like a microphone that heard nothing.
			logger.warn(
				`Session ended ${Date.now() - this.awaitingWordsSince} ms into transcribing an utterance; its words were dropped`,
				LOG_CONTEXT
			);
			this.awaitingWordsSince = null;
		}
		this.unsettledUtterances = 0;
		this.dispatchReadyForInput = false;
		this.cancelSpeech();
		if (this.state !== 'idle') this.flushPlayback?.();
		// A half-collected thought belongs to the turn that is ending. Letting it
		// settle afterwards would dispatch a fragment into a session that is no
		// longer listening.
		this.composer.cancel();
		this.composingScope = null;
		this.heard.clear();
		this.moveAfterLine = null;
		this.landedOnTab = false;
	}

	private transition(to: VoiceSessionState): void {
		assertVoiceStateTransition(this.state, to);
		this.state = to;
		if (to === 'error' || to === 'idle') {
			this.haltSessionActivity();
			return;
		}
		this.refreshListeningGate();
		// After the step that reopened the floor has finished, not inside it.
		if (to === 'listening' && this.heard.next) queueMicrotask(() => this.takeHeardLines());
	}

	private emitListenStart(): void {
		this.emit('listen-start', {
			scope: this.scope ?? { kind: 'conductor' },
			sttProviderId: this.providers.stt.id,
			origin: this.origin,
		});
	}

	/** Classified failure: announce it and park the session in `error`. */
	private fail(
		code: VoiceSessionErrorCode,
		message: string,
		providerId?: string,
		// Most codes answer this from the code alone. A capture failure does not:
		// a denied permission is fixable and a machine with no audio stack is not,
		// and both arrive as `audio-capture-failed`.
		recoverable = code !== 'provider-unavailable'
	): void {
		logger.warn(`Voice session error (${code}): ${message}`, LOG_CONTEXT);
		// A provider callback can fire after teardown; there is no session left to
		// move into `error` and no envelope to stamp the event with.
		if (!this.sessionId || this.state === 'idle' || this.state === 'error') return;

		this.emit('session-error', {
			code,
			message,
			recoverable,
			providerId,
		});
		this.transition('error');
	}

	/**
	 * A request was not delivered. In Tab mode the session goes on: ending it would
	 * drop the lines waiting for other tabs. The user is told which tab went without.
	 */
	private failSend(message: string, scope: VoiceScope, name = this.scopeName(scope)): void {
		if (!isTabScope(scope)) {
			this.fail('dispatch-failed', message);
			return;
		}
		logger.warn(`Line not delivered to '${name}': ${message}`, LOG_CONTEXT);
		this.walkTo(['dispatching', 'listening']);
		this.emitListenStart();
		const line = `${name} did not get your message. ${message}`;
		if (this.origin.kind === 'local') this.flash?.(line);
		this.announcer.queue({ agentSessionId: scope.sessionId, agentName: name, failed: true, line });
		this.deliverBackgroundAnnouncement();
	}

	/** What to call a conversation out loud: its tab, or its agent. */
	private scopeName(scope: VoiceScope): string {
		const agent = this.knownRoster.find((entry) => entry.sessionId === voiceScopeAgentId(scope));
		const tab = isTabScope(scope) ? agent?.tabs.find((entry) => entry.id === scope.tabId) : null;
		return tab?.name || agent?.name || 'That tab';
	}

	/**
	 * A provider reported a failure it predicted.
	 *
	 * The error carries its own protocol code (auth, quota, network, or plain
	 * unavailable), its own recoverable flag, and a message written for someone
	 * with no screen in front of them. Collapsing all four into
	 * `provider-unavailable` would tell a user with an expired API key to go and
	 * download a model.
	 */
	private failFromProvider(error: Error, providerId?: string): void {
		if (!isVoiceProviderError(error)) {
			this.fail('provider-unavailable', error.message, providerId);
			return;
		}
		const failure: VoiceProviderError = error;
		this.fail(
			failure.sessionErrorCode,
			failure.message,
			providerId ?? failure.providerId,
			failure.recoverable
		);
	}

	/**
	 * An unexpected exception escaped the turn. Report it with the session
	 * context Sentry would otherwise lose, then close the floor honestly so the
	 * HUD is not stuck mid-turn.
	 */
	private closeFloorOnUnexpectedError(error: Error, context: string): void {
		logger.error(`Unexpected voice session failure: ${error.message}`, LOG_CONTEXT);
		void captureException(error, {
			context,
			voiceSessionId: this.sessionId,
			state: this.state,
		});
		if (this.state === 'idle' || this.state === 'error') return;
		this.cancelSpeech();
		this.emit('listen-stop', { reason: 'error' });
		this.transition('error');
	}

	/** Stamp `sessionId`, `seq`, and `ts`, then fan out to every subscriber. */
	private emit<T extends VoiceEventType>(type: T, body: VoiceEventBody<T>): void {
		if (!this.sessionId) return;

		// The spread is provably a `VoiceEvent` for each concrete `T`, but TypeScript
		// cannot narrow a generic discriminant, hence the assertion.
		const event = {
			...body,
			type,
			sessionId: this.sessionId,
			seq: ++this.seq,
			ts: Date.now(),
		} as unknown as VoiceEvent;

		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch (error) {
				// One broken client must not stop the stream reaching the others.
				void captureException(error as Error, {
					context: 'acappella.emit',
					eventType: type,
				});
			}
		}
	}
}

/** Said when the request waits for its agent, so nothing claims it was sent. */
function pendingSendLine(agentName: string): string {
	return `${agentName} is busy. I'll send it when it's free.`;
}

/** A meter value out of range is clamped rather than published: it is only a bar. */
function clampLevel(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * One routed turn, as a log line reads it: what kind of outcome, where, and how
 * sure. Never the prompt itself, which is what the user said and stays out of
 * the log; its length is enough to tell an empty landing from a request.
 */
function describeRouteOutcome(decision: RouteDecision, roster: readonly RosterAgent[]): string {
	const confidence = `confidence ${decision.confidence.toFixed(2)}`;
	if (isClarification(decision)) return `clarification asked (${confidence})`;
	if (isConversationalReply(decision)) return `conversational reply (${confidence})`;
	const targetId = routeTargetSessionId(decision.target);
	const target = targetId
		? `'${roster.find((agent) => agent.sessionId === targetId)?.name ?? targetId}'`
		: 'the conductor (default or on-screen agent)';
	const kind = navigationAction(decision) ? 'navigate to' : 'send to';
	return (
		`${kind} ${target}, ${decision.tabAction} tab, ` +
		`${decision.prompt.trim().length} chars (${confidence})`
	);
}
