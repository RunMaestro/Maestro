/**
 * The numbers and phrases the voice controls ship with.
 *
 * Pure data, shared because both processes need the same answer: main clamps
 * against these when it reads the settings blob, and the Settings panel draws
 * its sliders from them. A default the panel and the detector disagreed about is
 * a wake word that fires at a sensitivity the slider says it does not have.
 *
 * The main-process modules that own each behaviour re-export these rather than
 * redeclaring them, so there is one place to change a default and no chance of
 * two files drifting to different values.
 */

/**
 * The phrase a fresh install listens for.
 *
 * "Hey Jarvis" because it is the phrase a trained classifier SHIPS for (see
 * `PRETRAINED_WAKE_PHRASES` in model-catalog.ts). "hey maestro" was the default
 * before that, and nothing could ever detect it: openWakeWord fires only on
 * phrases it was trained on, and no "hey maestro" model exists.
 */
export const DEFAULT_WAKE_PHRASE = 'Hey Jarvis';

/** The old default, which no classifier exists for. Migrated away from on upgrade. */
export const LEGACY_DEFAULT_WAKE_PHRASE = 'hey maestro';

/**
 * How the wake phrase is detected.
 *
 * - `classifier`: openWakeWord with a model trained for the phrase. Tiny, near
 *   free on the CPU, and the right default, but it only fires on phrases a model
 *   was trained for (`PRETRAINED_WAKE_PHRASES`).
 * - `transcription`: the local speech recogniser transcribes each short burst of
 *   speech and the phrase is matched in the text. Any phrase works with no
 *   training, at the cost of keeping Parakeet loaded (about 1 GB) and running it
 *   on every burst of speech while hands-free is on. Still entirely local.
 */
export type WakeEngine = 'classifier' | 'transcription';

export const DEFAULT_WAKE_ENGINE: WakeEngine = 'classifier';

/** Anything unrecognised reads as the default. */
export function asWakeEngine(value: unknown): WakeEngine {
	return value === 'transcription' ? 'transcription' : DEFAULT_WAKE_ENGINE;
}

/**
 * How eagerly a phrase fires, 0 to 1. Higher means easier: the score has to
 * clear `1 - sensitivity`. Half way is openWakeWord's own usable middle.
 */
export const DEFAULT_WAKE_SENSITIVITY = 0.5;

/** The floor on a threshold, so a slider pinned to "most sensitive" is not a hair trigger. */
export const MIN_WAKE_THRESHOLD = 0.05;

/**
 * One utterance clears the threshold over several consecutive scoring windows.
 * Anything under about a second and a half fires twice on one "hey maestro".
 */
export const DEFAULT_WAKE_DEBOUNCE_MS = 1500;

/** What a fresh install stops on. */
export const DEFAULT_STOP_PHRASE = 'maestro stop';

/**
 * The second stop phrase, always armed and not user-editable.
 *
 * A stop word you have to remember is not a stop word. This one is the same in
 * every install, so it is the answer to "how do I make it be quiet" for someone
 * who has never opened the settings.
 */
export const FALLBACK_STOP_PHRASE = 'nevermind';

/**
 * Below this a hotkey press is a tap. 300 ms is comfortably longer than a
 * deliberate tap and comfortably shorter than the pause before anyone starts a
 * sentence.
 */
export const DEFAULT_HOLD_THRESHOLD_MS = 300;

/** Under this every hold would read as a tap on a slow keyboard. */
export const MIN_HOLD_THRESHOLD_MS = 100;

/** Over this the user is holding a key wondering whether the app noticed. */
export const MAX_HOLD_THRESHOLD_MS = 2000;

/**
 * Silence after a sentence before it counts as a finished thought.
 *
 * On TOP of the recogniser's own 700 ms endpointing, so the default means a
 * dispatch lands about 1.6 s after you stop making noise. It buys the pause
 * people leave in the middle of a request: without it, "look at the auth
 * module... and say why it fails" reached the agent as two separate jobs.
 */
export const DEFAULT_TURN_SETTLE_MS = 900;

/** Zero is meaningful: dispatch each sentence the moment it endpoints. */
export const MIN_TURN_SETTLE_MS = 0;

/**
 * Past this the wait stops reading as "it is still listening" and starts
 * reading as "it is broken", whatever the person's speaking rhythm.
 */
export const MAX_TURN_SETTLE_MS = 3000;

/**
 * Whether the settle wait follows the sentence (`controls.adaptiveSendWait`).
 *
 * On by default. The words alone decide: a sentence left hanging ("... and
 * then") waits longer, one closed by "that's it" or "thanks" waits less, and
 * anything else keeps the wait in force. It never sends by itself. Hold until
 * send is the user's explicit choice of a send word, and switches it off. See
 * `thought-end.ts`.
 */
export const DEFAULT_ADAPTIVE_SEND_WAIT = true;

/** An unfinished sentence waits this multiple of the base wait... */
export const OPEN_THOUGHT_WAIT_FACTOR = 2.5;

/** ...and never less than the base plus this much... */
export const OPEN_THOUGHT_MIN_EXTRA_MS = 600;

/**
 * ...and never more than this, unless the base wait itself is longer: an
 * unfinished sentence is never sent SOONER than the wait the user chose.
 */
export const OPEN_THOUGHT_MAX_WAIT_MS = 4000;

/** A sentence closed by an explicit phrase waits this multiple of the base wait... */
export const CLOSED_THOUGHT_WAIT_FACTOR = 0.4;

/**
 * ...and never less than this, unless the base wait itself is shorter: a closed
 * sentence is never held LONGER than the wait the user chose.
 */
export const CLOSED_THOUGHT_MIN_WAIT_MS = 250;

/**
 * The model's second opinion on an `unsure` thought (`thought-end.ts`), asked
 * only when System One is already the Brain that routes. Fewer words than this
 * are not worth a question: a short fragment is the start of a sentence far
 * more often than a whole one.
 */
export const THOUGHT_JUDGE_MIN_WORDS = 4;

/** A probability of completeness at or above this shortens the wait to the `closed` one... */
export const THOUGHT_JUDGE_CLOSED_PROBABILITY = 0.85;

/** ...at or below this stretches it to the `open` one, and anything between changes nothing. */
export const THOUGHT_JUDGE_OPEN_PROBABILITY = 0.3;

/**
 * An answer later than this changes nothing. The base wait is under a second,
 * so a slower opinion would land after the thought it judged was already sent.
 */
export const THOUGHT_JUDGE_TIMEOUT_MS = 600;

/**
 * Silence inside an utterance after which the session takes an early look.
 *
 * The detector raises `speech-pause` here, well before its full endpoint
 * silence, and the session peeks at the transcript so far. A short command it is
 * certain of ("next tab") ends the utterance at once instead of waiting out the
 * endpoint. The look never runs anything itself, so a wrong guess costs a
 * sentence split at a pause, which the composer already repairs. Zero turns the
 * look off.
 */
export const DEFAULT_EARLY_LOOK_SILENCE_MS = 250;

/**
 * The longest utterance an early look reads. A command the look may end is a
 * few words; past this the speaker is explaining something, and a peek would
 * decode a long buffer for an answer that is always no, holding the decoder
 * while the real endpoint waits behind it.
 */
export const EARLY_LOOK_MAX_UTTERANCE_MS = 6000;

/**
 * Whether the early look may end an utterance at a pause (`controls.earlyCommands`).
 *
 * On by default: it is the difference between "next tab" running when you stop
 * and running most of a second later. Off, every utterance waits out the full
 * endpoint silence, as it did before the early look existed.
 */
export const DEFAULT_EARLY_COMMANDS = true;

/**
 * Whether a certain interface command ("next tab") runs in Tab and Agent mode
 * too (`controls.commandsInEveryMode`), instead of being sent to the agent as
 * a message. Conductor mode always runs them; a document, Quick Chat or Group
 * Chat conversation never does. The escape word ("literally next tab") sends a
 * sentence as words in every mode.
 */
export const DEFAULT_COMMANDS_IN_EVERY_MODE = true;

/**
 * Whether a quiet interface command that landed plays a short tick
 * (`controls.commandSounds`), so the user need not look at the screen to know it
 * ran. Never for a failed action, a question, a refusal, a paired device's turn
 * or `maestro-cli voice say`.
 */
export const DEFAULT_COMMAND_SOUNDS = true;

/**
 * How an utterance ended: `silence` on the detector's endpoint silence, `early`
 * at a pause, because the early look read it as a finished command, `noise` when
 * sound went on but the recogniser found no new words in it. Recorded per
 * turn by the latency telemetry, so it is shared with the surfaces that show it.
 */
export type SpeechEnding = 'early' | 'silence' | 'noise';

/**
 * Phrases that mean "I am finished, send it", matched at the END of a turn.
 *
 * Here rather than beside the matcher in `main/acappella/speech/send-phrase.ts`
 * because the settings panel seeds its input from this list, and the renderer
 * cannot import from the main process.
 *
 * ONE phrase, and it names the app on purpose, as the stop phrase does. The
 * list used to hold five ("good to go", "that's it", "send it", "go ahead",
 * "make it so"), and every one of them is something people say at the end of an
 * ordinary sentence without meaning "send": a request that ended "...so go
 * ahead" lost its last two words and went early. A phrase nobody says by
 * accident is the only kind that is safe to ship switched on. Anyone who wants
 * the others back, or their own, types them into the send phrase field.
 *
 * Still a list, because the setting is one: the first entry is the phrase every
 * surface quotes ("say 'go maestro' to send").
 */
export const DEFAULT_SEND_PHRASES = ['go maestro'] as const;

/**
 * Closers and take-backs: words that steer a thought still being collected.
 *
 * Each acts ONLY when a fragment is exactly the phrase and nothing else, and
 * only while words are already waiting to be sent. That is what makes "that's
 * it" safe here when it is not safe as a send phrase (see above): said as a
 * whole fragment after a pause, it cannot be the end of a sentence that keeps
 * going, and "write the email and send it" stays content. With nothing pending
 * they are ordinary speech. Matched by `matchPendingControl()` in
 * `main/acappella/speech/send-phrase.ts`.
 */
/** Send what is pending now, without waiting out the pause. */
export const PENDING_SEND_PHRASES = ['send it', 'send that', "that's it"] as const;

/**
 * Drop what is pending and send nothing. "nevermind" is how recognisers often
 * spell "never mind".
 */
export const PENDING_DROP_PHRASES = [
	'scratch that',
	'never mind',
	'nevermind',
	'cancel that',
] as const;

/**
 * Keep the thought open at the unfinished-sentence wait, counted from now.
 *
 * Only phrases that are never the end of a request. A bare "wait" and "one
 * second" are: "set the retry delay to", a pause, "one second" must send "one
 * second", not swallow it.
 */
export const PENDING_WAIT_PHRASES = [
	'hold on',
	'hang on',
	'wait a second',
	'give me a second',
] as const;

/** What a dropped thought flashes on screen. */
export const PENDING_DROPPED_LINE = 'Dropped';

/**
 * Dictation mode: every composed utterance is typed into the box that has focus
 * and nothing is sent to an agent. Each phrase below acts only when it is the
 * WHOLE utterance, matched by `matchDictationStart()` and
 * `matchDictationCommand()` in `main/acappella/speech/send-phrase.ts`.
 *
 * Arms it. Only when dictation is off: while it is on, these are words.
 */
export const DICTATION_START_PHRASES = ['start dictating', 'dictation mode', 'dictate'] as const;

/** While armed: disarm. Nothing else said while armed is a command but the lists below. */
export const DICTATION_STOP_PHRASES = ['stop dictating', 'dictation off', 'end dictation'] as const;

/** While armed: a line break in the focused box. */
export const DICTATION_NEW_LINE_PHRASES = ['new line'] as const;

/** While armed: a blank line in the focused box. */
export const DICTATION_NEW_PARAGRAPH_PHRASES = ['new paragraph'] as const;

/** While armed: take the last typed utterance back out, if the box still ends with it. */
export const DICTATION_SCRATCH_PHRASES = ['scratch that'] as const;

/** While armed: press the focused box's submit, and stay armed. */
export const DICTATION_SEND_PHRASES = ['send it'] as const;

/** What follows each dictated utterance, so the next one does not run into it. */
export const DICTATION_SEPARATOR = ' ';

/** What "new line" and "new paragraph" type. */
export const DICTATION_LINE_BREAK = '\n';
export const DICTATION_PARAGRAPH_BREAK = '\n\n';

/** How many typed utterances "scratch that" can walk back, newest first. */
export const DICTATION_UNDO_DEPTH = 50;

/** What disarming flashes on screen. Arming flashes `VOICE_DICTATING_LABEL`, the HUD's own word. */
export const DICTATION_OFF_LINE = 'Dictation off';

/** Spoken when "scratch that" has nothing typed in this dictation to take back. */
export const DICTATION_NOTHING_TO_SCRATCH = 'Nothing to scratch.';

/**
 * The five-phrase list that shipped before "go maestro". Migrated away from on
 * upgrade, because the Voice Controls panel used to save every field whenever
 * any one of them changed, so this sits in settings verbatim for people who
 * never chose it.
 */
export const LEGACY_DEFAULT_SEND_PHRASES = [
	'good to go',
	"that's it",
	'send it',
	'go ahead',
	'make it so',
] as const;

/**
 * Whether a spoken request waits for you to say you are done.
 *
 * Off by default: it changes when a request goes from "about a second after you
 * stop" to "when you say so, or after {@link DEFAULT_SEND_HOLD_MS}", and someone
 * who has been using voice as a command interface would experience that as their
 * requests no longer sending.
 */
export const DEFAULT_HOLD_UNTIL_SEND = false;

/**
 * The pause that sends a held request when no send phrase was said.
 *
 * A backstop, not the mechanism. It is long because in hold mode the phrase is
 * how you finish, and a short timer here would take the pauses back out of the
 * thinking-out-loud this mode exists to allow.
 */
export const DEFAULT_SEND_HOLD_MS = 30_000;

/** Short enough to still be a backstop rather than a second settle window. */
export const MIN_SEND_HOLD_MS = 5_000;

/** Two minutes of held speech is a monologue, and the cap that ends it. */
export const MAX_SEND_HOLD_MS = 120_000;

/** Clamp a stored hold. Anything malformed reads as the default. */
export function clampSendHoldMs(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SEND_HOLD_MS;
	return Math.min(MAX_SEND_HOLD_MS, Math.max(MIN_SEND_HOLD_MS, Math.round(value)));
}

/**
 * Read a stored send-phrase list.
 *
 * Comma-separated in the settings blob, because that is how someone types three
 * short phrases. An empty list is meaningful - it turns the spoken send off and
 * leaves the pause as the only way a held request goes - so an absent value and
 * an empty one are deliberately different: absent takes the defaults.
 */
export function parseSendPhrases(value: unknown): string[] | undefined {
	if (typeof value !== 'string') return undefined;
	return value
		.split(',')
		.map((phrase) => phrase.trim())
		.filter((phrase) => phrase.length > 0);
}

/** A send-phrase list as it is stored and typed: comma separated. */
export function formatSendPhrases(phrases: readonly string[]): string {
	return phrases.join(', ');
}

/**
 * Whether a stored value is the old shipped list, saved by the panel rather
 * than typed by the user. Compared phrase by phrase after parsing, so spacing
 * around the commas does not make a saved default look like a choice.
 */
export function isLegacyDefaultSendPhrases(value: unknown): boolean {
	const phrases = parseSendPhrases(value);
	if (!phrases || phrases.length !== LEGACY_DEFAULT_SEND_PHRASES.length) return false;
	return phrases.every(
		(phrase, index) => phrase.toLowerCase() === LEGACY_DEFAULT_SEND_PHRASES[index]
	);
}

/**
 * Whether the Conductor talks with you before dispatching, by default.
 *
 * Off, because it changes what a spoken sentence MEANS: in command mode "run the
 * tests" runs the tests, and in conversational mode it might be answered instead.
 * Turning that on for everyone who already had a working command interface would
 * break it in the name of improving it.
 */
export const DEFAULT_CONVERSATIONAL_MODE = false;

/** Clamp a stored settle window. Anything malformed reads as the default. */
export function clampTurnSettleMs(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TURN_SETTLE_MS;
	return Math.min(MAX_TURN_SETTLE_MS, Math.max(MIN_TURN_SETTLE_MS, Math.round(value)));
}

/**
 * Pull a stored threshold into the usable band. Clamped, never rejected.
 *
 * Shared because two surfaces classify a press against it: the global hotkey in
 * main, and the HUD's talk button in the renderer. A button that decided "hold"
 * at a different number than the key would be two push-to-talk gestures wearing
 * one name.
 */
export function resolveHoldThresholdMs(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_HOLD_THRESHOLD_MS;
	return Math.min(MAX_HOLD_THRESHOLD_MS, Math.max(MIN_HOLD_THRESHOLD_MS, Math.round(value)));
}

/**
 * Silence that closes a listening session on its own. Long enough to survive
 * someone thinking about how to phrase a request, short enough that a mic left
 * open in an empty room goes cold before anyone forgets it is there.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** Below this an ordinary pause would hang up on the user. */
export const MIN_IDLE_TIMEOUT_MS = 5_000;

/** A half hour open microphone is already a bug; this is the ceiling on it. */
export const MAX_IDLE_TIMEOUT_MS = 30 * 60_000;

/**
 * Speaking rate, as a multiple of the provider's natural pace.
 *
 * The window is deliberately narrow. Every TTS engine degrades outside roughly
 * this range - a local vocoder at 2x is a chipmunk and at 0.5x it slurs - and a
 * slider that can produce unintelligible speech is a slider that will produce
 * unintelligible speech.
 */
export const DEFAULT_TTS_RATE = 1;
export const MIN_TTS_RATE = 0.7;
export const MAX_TTS_RATE = 1.4;
export const TTS_RATE_STEP = 0.05;

/**
 * Output volume, 0 to 1, applied to the assistant's voice only.
 *
 * Its own control rather than "use the system volume" because this is the one
 * sound the app makes that a user may want quieter than everything else: the
 * assistant talks over a room the user is also working in.
 */
export const DEFAULT_TTS_VOLUME = 1;
/**
 * The floor is above zero on purpose. Zero is mute, mute is a button with its
 * own state and its own indicator, and a volume slider dragged to the end that
 * silently becomes a mute is how someone ends up with a session that appears to
 * be speaking and makes no sound.
 */
export const MIN_TTS_VOLUME = 0.1;
export const MAX_TTS_VOLUME = 1;
export const TTS_VOLUME_STEP = 0.05;

/** Clamp a stored rate into the shipped window. Anything unusable reads as default. */
export function clampTtsRate(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TTS_RATE;
	return Math.min(MAX_TTS_RATE, Math.max(MIN_TTS_RATE, value));
}

/** Clamp a stored volume the same way. */
export function clampTtsVolume(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TTS_VOLUME;
	return Math.min(MAX_TTS_VOLUME, Math.max(MIN_TTS_VOLUME, value));
}
