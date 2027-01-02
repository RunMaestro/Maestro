/**
 * A Cappella provider interfaces - the three seams every speech tier plugs into.
 *
 * The session service never imports a concrete provider; it takes a trio at
 * construction. That is what lets the cascade tier (independent STT / Brain /
 * TTS, individually swappable) and the realtime speech-to-speech tier (one
 * provider wearing all three hats as a fused adapter) look identical from the
 * service's side.
 *
 * See docs/architecture/acappella/system-overview.md, "Provider tiers".
 */

import type { RosterAgent, VoiceScope } from './protocol';
import type { RouteDecision } from './route-decision';
import type { TabBriefing } from './tab-briefing';

/**
 * Where a provider runs. The registry uses this to enforce the rule that a
 * cloud provider is NEVER silently substituted for a missing local one.
 *
 * `unresolved` is the slot that could not be built at all. It is a tier of its
 * own rather than being folded into `mock` because those two are opposites: the
 * mock is a working tier somebody chose, and an unresolved slot is a refusal.
 * Reporting a refusal as a mock is how a broken configuration ends up looking
 * like a healthy session that happens to say nothing.
 */
export type VoiceProviderTier = 'mock' | 'local' | 'cloud' | 'unresolved';

export interface VoiceProviderInfo {
	/** Stable id carried in the protocol (`mock-stt`, `whisper-local`, ...). */
	readonly id: string;
	/** Human label for the HUD and Voice Setup. */
	readonly label: string;
	readonly tier: VoiceProviderTier;
}

/** The three seams a trio is resolved for. */
export type VoiceProviderRole = 'stt' | 'tts' | 'brain';

/**
 * Why a role is not running what the settings asked for. `not-configured` is
 * the ordinary default path and is deliberately absent: shipping on the mock
 * tier until the user picks something is documented behaviour, not a downgrade.
 */
export type VoiceProviderSubstitutionReason = 'unknown-provider' | 'unavailable';

/**
 * A role that fell back to the mock tier. Lives in `shared/` rather than beside
 * the registry because it travels to every client: `acappella:start-session`
 * returns these so the HUD can say "you are on the mock", which is the whole
 * point of the registry's never-silent rule.
 */
export interface VoiceProviderSubstitution {
	role: VoiceProviderRole;
	requestedId: string;
	resolvedId: string;
	reason: VoiceProviderSubstitutionReason;
	message: string;
}

// ---------------------------------------------------------------------------
// Speech to text
// ---------------------------------------------------------------------------

/** What the capture path knows about one buffer that the recogniser cannot. */
export interface SttFeedHint {
	/** True when the voice activity detector heard speech in this buffer. */
	speech?: boolean;
}

export interface SttCallbacks {
	/** `text` is the full hypothesis so far, not a delta. `stability` is 0 to 1. */
	onPartial(text: string, stability: number): void;
	/**
	 * Returns false when the session did not take the words (asleep in Wake word
	 * mode, or not listening). A provider that also gives a model the AUDIO must
	 * then keep that utterance from it.
	 */
	onFinal(text: string, confidence: number, durationMs?: number): boolean | void;
	/** Known, classified failures only. Anything else should throw and reach Sentry. */
	onError(error: Error): void;
}

export interface SttProvider extends VoiceProviderInfo {
	/** Sample rate `feed()` expects, in Hz. */
	readonly sampleRate: number;
	/**
	 * Whether this provider transcribes audio at all.
	 *
	 * False is the text-only tier: the mock, and a client that did its own
	 * transcription. It is the flag the audio path reads before opening a
	 * microphone, and it exists so the answer is a property of the provider rather
	 * than a list of ids somewhere else. Opening a capture device for a provider
	 * that cannot hear would cost the user an OS permission prompt in exchange for
	 * a level meter over a transcript that is never coming.
	 */
	readonly acceptsAudio: boolean;
	/**
	 * Whether this provider's transcripts are WORDS SOMEONE SAID.
	 *
	 * Absent means true, which is what every real recogniser is. False is the
	 * diagnostic case: a provider that genuinely hears audio but reports a
	 * MEASUREMENT rather than speech (the microphone check reports how long you
	 * talked for). That output is real, useful information - it proves the device,
	 * the capture graph, and the endpointer all work - but nobody said it, so
	 * routing it to an agent would send a live model a sentence no human uttered
	 * and bill the user for the reply.
	 */
	readonly transcribesSpeech?: boolean;
	/** Live names and custom terms. Unsupported decoders may omit this seam. */
	setVocabulary?(terms: readonly string[]): void;
	/** Acquire the device or session. Throws when the provider cannot start. */
	start(callbacks: SttCallbacks): Promise<void>;
	/**
	 * Push one buffer of 16-bit mono PCM at `sampleRate`.
	 *
	 * The hint is the capture path's voice-activity verdict for this buffer. A
	 * provider that decodes locally uses it to leave silence alone: a recogniser
	 * fed a quiet room every 900 ms burns a core and invents "(keyboard clacking)".
	 * A caller that says nothing is trusted, and every buffer counts as speech.
	 */
	feed(pcm: Int16Array, hint?: SttFeedHint): void;
	/** Force endpointing of the current utterance. */
	flush(): Promise<void>;
	/**
	 * The best transcript of the current utterance's audio so far, for a caller
	 * deciding whether the utterance is already finished.
	 *
	 * It never ends the utterance and never calls `onFinal`: the transcript that
	 * counts still comes from `flush()`. It resolves `null` when there is nothing
	 * useful to give: too little speech, a decode already running that cannot be
	 * shared, or the provider closing. A provider that cannot look before the
	 * endpoint omits it, and its utterances end on the detector's silence alone.
	 */
	peek?(): Promise<string | null>;
	/**
	 * The session dropped what it was told: `heard` is the finished utterances it
	 * had taken ("scratch that"), `all` is those and the one being said now (the
	 * microphone was shut mid-sentence). Only a provider that keeps audio past its
	 * transcript, or on a server, needs it.
	 */
	discard?(what: 'heard' | 'all'): void;
	stop(): Promise<void>;
	/**
	 * Text-in seam for providers with no audio path: the dev harness, and a
	 * client that did its own transcription (on-device iPhone dictation). It
	 * lands on exactly the same callbacks as audio, so nothing downstream can
	 * tell the difference. Audio-only providers omit it.
	 */
	injectUtterance?(text: string): void;
}

// ---------------------------------------------------------------------------
// Brain
// ---------------------------------------------------------------------------

export interface VoiceRouteContext {
	/** The routing context: every agent and its tabs. */
	roster: RosterAgent[];
	/** What the session is bound to. An agent scope biases routing toward it. */
	scope: VoiceScope;
	/** Agent the user is looking at, when a client reported one. */
	activeAgentSessionId?: string | null;
	/**
	 * The agent a `conductor`-targeted request lands on, when the user named one
	 * in Voice Controls and it is still running. With it, "no agent is clearly
	 * meant" is an answer rather than a question: the router dispatches there
	 * instead of asking which agent, and the executor picks it ahead of the agent
	 * on screen.
	 */
	defaultAgentSessionId?: string | null;
	/**
	 * The file a document-scoped session is talking about.
	 *
	 * Carried separately from the scope so the prompt builder does not have to
	 * narrow a union, and so a Brain that ignores it still routes sanely: the
	 * session service pins the target and the tab after the fact either way (see
	 * `shared/acappella/document-scope.ts`). What this buys is a BETTER prompt -
	 * a model that knows the subject writes "add a diagram for the dispatch flow"
	 * instead of "add a diagram".
	 */
	document?: { path: string; name: string };
	/** Most recent utterances this session, oldest first, for "back to" style references. */
	recentUtterances?: string[];
	/**
	 * Interface controls near what was said, by the name the app gives them (a
	 * surface, a command palette row). Present only in Conductor mode. A Brain
	 * that answers `intent: 'operate'` puts one of these names in `prompt`, and
	 * the Operator's planner resolves it (`shared/acappella/operator-intent.ts`).
	 */
	operatorCommands?: string[];
	/**
	 * Maestro as it stands: how many agents and tabs, and which are working, in
	 * error or unread (`describeWorkspaceOverview()`). Present only in Conductor
	 * mode, so a question about Maestro is answered rather than sent to an agent.
	 */
	overview?: string[];
	/**
	 * The turn the user is answering.
	 *
	 * Set on the turn AFTER the router asked a disambiguation out loud, so the
	 * model sees the original request and the question alongside the answer. Its
	 * absence is what makes "the API one" an ordinary utterance rather than a
	 * fragment routed on its own, which is how a two-word reply ends up creating a
	 * tab called "the API one".
	 */
	clarification?: {
		/** What the router asked. */
		question: string;
		/** The utterance the question was about. */
		utterance: string;
	};
	/**
	 * Why the previous attempt at this same utterance was rejected.
	 *
	 * Set only on a constrained retry. Telling the model what was wrong is the
	 * difference between a retry and the same wrong answer at the same
	 * temperature: routing runs deterministic, so an unchanged prompt returns an
	 * unchanged decision.
	 */
	retryNotes?: string[];
	/**
	 * The exchange so far, when the Conductor is talking rather than dispatching.
	 *
	 * Oldest first, both halves. Present only in conversational mode; its absence
	 * is what keeps command mode a single-utterance decision. See
	 * `router/conversation-buffer.ts`.
	 */
	conversation?: ReadonlyArray<{ role: 'user' | 'conductor'; text: string }>;
	/**
	 * Whether the Conductor is allowed to reply instead of dispatching this turn.
	 *
	 * Carried explicitly rather than inferred from `conversation` being non-empty,
	 * because the first turn of a conversation has no history yet and is exactly
	 * the turn where the choice matters most.
	 */
	conversational?: boolean;
	/**
	 * The tab the user is on, already read: what it was opened for and its latest
	 * messages. Set after the Conductor lands on a tab (or for the tab a bound
	 * session targets), so a question about "this" is answered from what is
	 * actually there. See `tab-briefing.ts`.
	 */
	frontTab?: TabBriefing;
}

export interface VoiceConverseContext {
	/** The agent whose text is being reshaped. */
	agentSessionId: string;
	tabId: string;
	/** Rough budget for the spoken form. Reading a diff aloud is useless. */
	maxSentences?: number;
	/**
	 * What was actually said out loud earlier in this conversation, oldest first.
	 *
	 * Carried so a spoken reply can refer back ("like I said about the token
	 * check") rather than re-explaining, and so the second chunk of one long agent
	 * answer does not repeat the headline the first chunk already delivered. It is
	 * deliberately what the user HEARD, not what the agent wrote: a sentence that
	 * was queued and then cut off by a barge-in never happened as far as the
	 * listener is concerned, and a model told otherwise would refer back to
	 * something nobody said.
	 */
	recentSpoken?: string[];
	/**
	 * Abort the rewrite. Set when a barge-in cancels the turn mid-stream, so a
	 * hosted call for speech nobody will hear is dropped rather than paid for.
	 */
	signal?: AbortSignal;
}

export interface BrainProvider extends VoiceProviderInfo {
	/** Resolve an utterance into a target, a tab action, and a prompt. */
	route(input: string, context: VoiceRouteContext): Promise<RouteDecision>;
	/** Reshape an agent's terminal-shaped answer into spoken-form text. */
	converse(agentText: string, context: VoiceConverseContext): Promise<string>;
	/**
	 * The same rewrite, delivered as it is written.
	 *
	 * Optional because it is a latency optimisation, not a capability: a provider
	 * without it is driven through `converse()` and the whole rewrite arrives at
	 * once. The chunks are raw text deltas, NOT sentences - the caller owns
	 * segmentation, because `src/shared/acappella/sentences.ts` is the one splitter
	 * every side of the protocol has to agree with.
	 */
	converseStream?(agentText: string, context: VoiceConverseContext): AsyncIterable<string>;
}

// ---------------------------------------------------------------------------
// Text to speech
// ---------------------------------------------------------------------------

/** `none` is the mock tier: sentence text with no audio behind it. */
export type TtsAudioFormat = 'none' | 'pcm16' | 'mp3' | 'opus';

/**
 * One sentence of a speech run. Sentence granularity is what makes barge-in
 * feel instant: the client already knows the boundary it was cut at.
 */
export interface TtsChunk {
	utteranceId: string;
	index: number;
	/** The sentence being spoken, for the transcript UI. */
	text: string;
	format: TtsAudioFormat;
	/** Null in the mock tier, which speaks nothing. */
	audio: Uint8Array | null;
	/**
	 * Sample rate of `audio`, in Hz. Required for `pcm16` and meaningless for the
	 * container formats, which carry their own. Raw samples with no rate attached
	 * are unplayable, and guessing one is how a voice ends up an octave low.
	 */
	sampleRate?: number;
}

export interface TtsSpeakOptions {
	/** Correlates every chunk of one run so a cancelled run's stragglers can be dropped. */
	utteranceId: string;
	voiceId?: string;
	/** 1 is the provider's natural rate. */
	rate?: number;
	/**
	 * What was said just before this in the same reply. A voice that renders each
	 * sentence on its own reads it to follow on, rather than starting afresh.
	 */
	previousText?: string;
}

/** A selectable voice. Missing metadata stays unknown, never inferred from a name. */
export interface TtsVoice {
	id: string;
	name: string;
	/** BCP 47 locale, for example en-US. */
	language?: string;
	gender?: 'female' | 'male' | 'neutral';
	description?: string;
	previewUrl?: string;
}

export interface TtsProvider extends VoiceProviderInfo {
	/**
	 * Stream a reply. Iteration ends early when `cancel()` is called, and only
	 * then: the scheduler opens the next sentence while this one is still being
	 * rendered, so a new call must never end the one before it. `SpeechRuns` in
	 * `providers/speech-runs.ts` is that rule, ready to use.
	 */
	speak(text: string, options: TtsSpeakOptions): AsyncIterable<TtsChunk>;
	/** Barge-in. Must cut every open run off mid-sentence, not at the next boundary. */
	cancel(): void;
}

// ---------------------------------------------------------------------------
// Trio
// ---------------------------------------------------------------------------

/** The bag injected into `VoiceSessionService`. Resolved by `provider-registry.ts`. */
export interface VoiceProviderTrio {
	stt: SttProvider;
	tts: TtsProvider;
	brain: BrainProvider;
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/**
 * Which shape the turn takes.
 *
 *   - `cascade`  - three independent engines, speech to text to speech. The
 *                  default, and the only shape a local install or an ElevenLabs
 *                  voice can take.
 *   - `realtime` - one provider's speech-to-speech API, roughly 300 ms instead of
 *                  three serial hops, at the cost of using that provider's voice
 *                  and sending audio to their servers.
 */
export type VoicePipelineShape = 'cascade' | 'realtime';

/**
 * The unit the session service is handed at start.
 *
 * There are exactly two implementations, `CascadePipeline` and `RealtimePipeline`,
 * and the reason they share this interface rather than being two code paths is
 * that everything downstream of the session service - the protocol, the router,
 * the transport, every client - must not be able to tell which one is running. A
 * realtime pipeline satisfies it by being ONE adapter wearing all three hats:
 * `stt`, `tts`, and `brain` are the same object, so the service's turn loop is
 * unchanged and the provider's own endpointing and interruption drive it.
 *
 * Selection happens once, at `resolveVoicePipeline()`. Nothing after that point
 * branches on `shape`, and anything that finds itself wanting to should be asking
 * a provider a question instead.
 */
export interface VoicePipeline {
	readonly shape: VoicePipelineShape;
	/** The three seams. A realtime pipeline fills them with one instance, except a voice it leaves to `tts`. */
	readonly providers: VoiceProviderTrio;
	/**
	 * Release everything the pipeline holds: sockets, loaded models, decoders.
	 * Idempotent, because a hot-swap and an app quit can both reach it.
	 */
	dispose(): Promise<void>;
}
