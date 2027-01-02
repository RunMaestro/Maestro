/**
 * Utterance composer - assembles the fragments of one thought into one request.
 *
 * A recogniser endpoints on silence (700 ms, see `audio/vad.ts`), but people do
 * not. "Look at the auth module..." *thinks* "...and tell me why the refresh is
 * failing" endpoints twice, and without this the session routed and dispatched
 * BOTH halves: the agent got a fragment, started answering it, and then received
 * a second request that only made sense joined to the first.
 *
 * So a settled fragment is held rather than dispatched. Another fragment inside
 * the settle window joins it and restarts the clock; silence past the window
 * means the thought is finished and the whole thing goes as one request.
 *
 * **The cost is honest and deliberate.** A request that really was complete now
 * waits `settleMs` before anything happens. That is the trade this component
 * exists to make: dead air before a correct dispatch beats an agent working on
 * half a sentence. It is tunable for exactly that reason, and a settle of 0
 * restores the old behaviour for anyone who wants it.
 *
 * Pure and timer-driven, with no session, provider, or transport knowledge, so
 * it can be tested against fake timers rather than against a microphone.
 */

import { DEFAULT_SEND_PHRASES, matchSendPhrase } from './send-phrase';

/** How long to wait, and the backstop that stops it waiting forever. */
export interface UtteranceComposerConfig {
	/**
	 * Silence after a fragment before the thought counts as finished.
	 *
	 * On top of the recogniser's own endpoint silence, not instead of it: at the
	 * defaults a dispatch happens ~1.6 s after you stop making noise. Zero
	 * disables composition entirely and dispatches every fragment on arrival.
	 */
	settleMs: number;
	/**
	 * Hard cap on how long one thought may be assembled for.
	 *
	 * A backstop against a room noisy enough to keep producing fragments, never a
	 * normal path - firing it mid-sentence splits the thought, which is the very
	 * thing this module exists to prevent, so it is set far beyond any real
	 * sentence rather than close to one.
	 */
	maxHoldMs: number;
	/**
	 * Phrases that end dictation immediately, said at the END of a turn.
	 *
	 * A voice request has no Enter key, and {@link settleMs} is a guess at when
	 * someone stopped talking. A phrase removes the guess: the pause becomes a
	 * backstop for the times you forget to say it, rather than the mechanism.
	 * Empty disables them. See `speech/send-phrase.ts`.
	 */
	sendPhrases: readonly string[];
}

export const DEFAULT_UTTERANCE_COMPOSER_CONFIG: UtteranceComposerConfig = {
	settleMs: 900,
	maxHoldMs: 30_000,
	sendPhrases: DEFAULT_SEND_PHRASES,
};

/** How a buffered thought is being held: until when, and what ends it early. */
export interface ComposerHold {
	settlesInMs: number;
	sendPhrases: string[];
}

/** One assembled thought, with the parts it was built from. */
export interface ComposedUtterance {
	text: string;
	/**
	 * The LOWEST confidence of any fragment.
	 *
	 * The assembled utterance is only as trustworthy as its worst part: averaging
	 * would let one clear fragment vouch for a mumbled one, and the whole thing is
	 * dispatched as a single request.
	 */
	confidence: number;
	/** Summed speech duration of the fragments, when they reported one. */
	durationMs?: number;
	/** How many recogniser finals were joined. 1 means nothing was coalesced. */
	fragments: number;
	/** The finals themselves, in order. The speaker paused between two of them. */
	parts: string[];
	/**
	 * What ended this thought: a send phrase as configured, `'release'` for a
	 * push-to-talk key coming up, `'command'` for a thought that was a whole
	 * command on its own ({@link UtteranceComposerOptions.completesThought}), or
	 * absent when the settle timer fired.
	 *
	 * Worth distinguishing: a client can say "sending" the instant you ask for it,
	 * rather than after a pause that looks like nothing happening.
	 */
	sentBy?: string;
}

export interface UtteranceComposerOptions extends Partial<UtteranceComposerConfig> {
	/**
	 * The live configuration, read at the start of every fragment.
	 *
	 * Layered over the static fields above, so a wait the user changes
	 * mid-conversation applies to the next thing they say. A getter is the only
	 * way that can be true: the composer outlives every session of the service
	 * that owns it, so a value copied at construction is the wait the app
	 * launched with for as long as the app runs.
	 */
	getConfig?: () => Partial<UtteranceComposerConfig>;
	/** The assembled thought, once the user has stopped adding to it. */
	onSettled: (utterance: ComposedUtterance) => void;
	/**
	 * A fragment joined the buffer and the clock restarted.
	 *
	 * The HUD renders this as a growing partial: without it the transcript blanks
	 * between fragments and a composing session looks like one that stopped
	 * listening.
	 *
	 * `hold` is null while a push-to-talk control is down: nothing is counting
	 * down, because the release is what sends it.
	 */
	onComposing?: (text: string, hold: ComposerHold | null) => void;
	/**
	 * Whether what is collected so far is a complete thought by itself.
	 *
	 * The settle window guesses at the end of a sentence. A short command that is
	 * nothing but itself ("next unread", "open settings") needs no guess: nothing
	 * the user adds can turn it into a different command, and waiting out the
	 * window is dead air on exactly the requests a person fires off fastest. Asked
	 * of the WHOLE buffer, so a command phrase that arrives as the second half of a
	 * longer thought still waits for the rest of it.
	 *
	 * Not asked while a push-to-talk control is down: there the release is the end
	 * of the thought, by the user's own gesture.
	 */
	completesThought?: (pending: string) => boolean;
	/**
	 * The settle wait for what is collected so far, asked each time a fragment
	 * joins the buffer. Absent, every fragment waits {@link UtteranceComposerConfig.settleMs}.
	 *
	 * For a wait that follows the sentence: longer when the words plainly are not
	 * finished, shorter when they plainly are (see `shared/acappella/thought-end.ts`).
	 * Asked of the WHOLE buffer, after the send phrase and {@link completesThought},
	 * which keep priority. A settle of zero still dispatches on arrival without
	 * asking, and `maxHoldMs` still caps the thought whatever this returns.
	 */
	settleMsFor?: (pending: string) => number;
	/**
	 * The shortest settle wait in force right now, read each time a clock is
	 * armed. Absent or zero, no floor.
	 *
	 * For a surface that shows the countdown and wants it long enough to read and
	 * answer (Quick Chat). It lifts every wait this class runs, including a
	 * {@link UtteranceComposer.retime} and a {@link UtteranceComposer.rearm}, so
	 * no path shortens the countdown below what the surface promised. A send
	 * phrase, a release and a standalone command still end the thought at once.
	 */
	minSettleMs?: () => number;
}

/**
 * Fill in and sanitise a partial config.
 *
 * The cap can never be tighter than the wait it is backstopping. A 30 s hold
 * under a 30 s cap fires the cap first and splits the thought - the exact
 * failure the hold exists to prevent - because the cap starts on the first
 * fragment while the settle restarts on every one. The multiple is slack for
 * the fragments themselves, not a tuned number.
 */
export function resolveUtteranceComposerConfig(
	overrides: Partial<UtteranceComposerConfig> = {}
): UtteranceComposerConfig {
	const settleMs = Math.max(0, overrides.settleMs ?? DEFAULT_UTTERANCE_COMPOSER_CONFIG.settleMs);
	const maxHoldMs = Math.max(0, overrides.maxHoldMs ?? DEFAULT_UTTERANCE_COMPOSER_CONFIG.maxHoldMs);
	return {
		settleMs,
		maxHoldMs: maxHoldMs === 0 ? 0 : Math.max(maxHoldMs, settleMs * 4),
		sendPhrases: overrides.sendPhrases ?? DEFAULT_UTTERANCE_COMPOSER_CONFIG.sendPhrases,
	};
}

interface Buffered {
	parts: string[];
	confidence: number;
	durationMs: number;
	sawDuration: boolean;
}

export class UtteranceComposer {
	/** The config in force for the current fragment. Refreshed by {@link add}. */
	private config: UtteranceComposerConfig;
	private readonly staticConfig: Partial<UtteranceComposerConfig>;
	private readonly getConfig?: () => Partial<UtteranceComposerConfig>;
	private readonly onSettled: (utterance: ComposedUtterance) => void;
	private readonly onComposing?: (text: string, hold: ComposerHold | null) => void;
	private readonly completesThought?: (pending: string) => boolean;
	private readonly settleMsFor?: (pending: string) => number;
	private readonly minSettleMs?: () => number;

	private buffer: Buffered | null = null;
	/**
	 * Set by {@link noteSpeech}: the microphone hears sound, so no settle clock
	 * runs. A countdown that fires while the user is still talking sends half a
	 * sentence; one that fires over a "hmm" ignores the user asking for time.
	 */
	private speaking = false;
	/**
	 * The settle wait worked out for the pending text, kept so a resume after
	 * {@link noteSpeech} runs the same wait without asking `settleMsFor` again
	 * (it starts a model call for some sentences).
	 */
	private pendingSettleMs = 0;
	/** Set by {@link armImmediateSettle}: the next fragment ends the thought. */
	private immediateSettle = false;
	/** Set by {@link holdOpen}: only a release (or a send phrase) ends the thought. */
	private heldOpen = false;
	/** When the last fragment arrived: a {@link retime} is measured from it. */
	private lastFragmentAt = 0;
	private settleTimer: ReturnType<typeof setTimeout> | null = null;
	private holdTimer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	constructor(options: UtteranceComposerOptions) {
		this.staticConfig = {
			settleMs: options.settleMs,
			maxHoldMs: options.maxHoldMs,
			sendPhrases: options.sendPhrases,
		};
		this.getConfig = options.getConfig;
		this.config = this.readConfig();
		this.onSettled = options.onSettled;
		this.onComposing = options.onComposing;
		this.completesThought = options.completesThought;
		this.settleMsFor = options.settleMsFor;
		this.minSettleMs = options.minSettleMs;
	}

	/** True while a thought is being assembled. */
	get composing(): boolean {
		return this.buffer !== null;
	}

	/** What has been collected so far. Empty when nothing is buffered. */
	get pending(): string {
		return this.buffer ? this.buffer.parts.join(' ') : '';
	}

	/** The finals collected so far, in order. Empty when nothing is buffered. */
	get pendingParts(): readonly string[] {
		return this.buffer?.parts ?? [];
	}

	/** True while a push-to-talk control is down: only its release (or a send phrase) ends the thought. */
	get holdingOpen(): boolean {
		return this.heldOpen;
	}

	/**
	 * The words a recogniser final would add, read exactly as {@link add} reads
	 * them: trimmed, with a send phrase at its end taken off. For a caller that
	 * must judge speech before it arrives here as a final.
	 */
	fragmentText(text: string): string {
		return this.readFragment(text, this.readConfig()).text;
	}

	/** Take one recogniser final. It may or may not be the whole thought. */
	add(text: string, confidence: number, durationMs?: number): void {
		if (this.disposed) return;
		// An empty final is the recogniser reporting silence. Joining it would put a
		// stray space in the prompt and restart the clock for nothing.
		if (!text.trim()) return;

		// Per fragment, so a wait changed mid-thought governs the clock this
		// fragment restarts.
		this.config = this.readConfig();

		// "fix the auth bug, good to go" is a request and a send signal in one
		// breath. The signal is removed before the rest is buffered, because what
		// survives here becomes the prompt an agent receives.
		const { text: fragment, sendPhrase } = this.readFragment(text, this.config);
		if (sendPhrase !== null) {
			if (fragment) this.append(fragment, confidence, durationMs);
			// Said with nothing buffered and nothing else in the sentence, this is a
			// send signal for a request that does not exist. Dispatching an empty
			// prompt would be worse than ignoring it.
			if (!this.buffer) return;
			this.settle(sendPhrase);
			return;
		}

		this.append(fragment, confidence, durationMs);

		// The user let go of the key before this fragment arrived: it is the tail of
		// the sentence they had already finished saying.
		if (this.immediateSettle) {
			this.settle('release');
			return;
		}

		// The control is still down, so this is a pause inside the sentence and not
		// its end. No clock runs: a settle timer here would send half a request
		// while the user is still holding the button to finish it.
		if (this.heldOpen) {
			this.onComposing?.(this.pending, null);
			return;
		}

		// A whole command on its own: there is no rest of the sentence to wait for.
		if (this.completesThought?.(this.pending)) {
			this.settle('command');
			return;
		}

		// Zero settle is "compose nothing": dispatch on arrival, which is what the
		// session did before this module existed.
		if (this.config.settleMs === 0) {
			this.settle();
			return;
		}

		// The wait for THIS text. The HUD counts down to the same number the timer
		// runs, so a stretched wait is never shown as the base one.
		this.pendingSettleMs = this.readSettleMs();
		this.startHoldTimer();
		// Still making sound (the recogniser endpointed ahead of the detector): the
		// clock starts when the sound stops, from {@link noteSpeech}.
		if (this.speaking) {
			this.onComposing?.(this.pending, null);
			return;
		}
		this.armSettle(this.pendingSettleMs);
	}

	/**
	 * The microphone started or stopped hearing sound (the detector's verdict,
	 * not the recogniser's: a cough or a "hmm" counts, which is the point).
	 *
	 * Sound pauses the countdown of a pending thought and tells the HUD nothing is
	 * counting down; silence restarts the FULL wait from now. So a held sentence
	 * is sent only after the user has been quiet for the whole countdown, and any
	 * noise buys another one. A final that arrives with the sound restarts the
	 * clock anyway, through {@link add}. The hold cap still ends every thought.
	 */
	noteSpeech(active: boolean): void {
		if (this.disposed || active === this.speaking) return;
		this.speaking = active;
		// A push-to-talk thought runs no clock, and an empty buffer has none to move.
		if (!this.buffer || this.heldOpen) return;
		if (active) {
			if (this.settleTimer === null) return;
			clearTimeout(this.settleTimer);
			this.settleTimer = null;
			this.onComposing?.(this.pending, null);
			return;
		}
		if (this.settleTimer !== null) return;
		this.lastFragmentAt = Date.now();
		this.armSettle(this.pendingSettleMs);
	}

	/**
	 * A push-to-talk control went down: the release ends this thought, not a pause.
	 *
	 * Until {@link armImmediateSettle} (the release), fragments are collected with
	 * no settle clock and no hold cap. A send phrase still sends, because saying
	 * "send it" means the same thing whether or not a button is held.
	 *
	 * It also disarms a release left armed by the LAST hold. That flag outlives a
	 * release that found nothing in flight, and carried into this hold it would
	 * end the new sentence on its first pause.
	 */
	holdOpen(): void {
		if (this.disposed) return;
		this.heldOpen = true;
		this.immediateSettle = false;
		this.clearTimers();
	}

	/**
	 * End the thought as soon as the recogniser has finished delivering it.
	 *
	 * For a release gesture - letting go of a push-to-talk key - where the user
	 * has already said they are done but the words may still be in flight. The
	 * recogniser is flushed at the same moment, and its final can land either side
	 * of this call, so:
	 *
	 *   - a fragment arriving after this settles immediately, tail included;
	 *   - if nothing arrives, what is already buffered settles now.
	 *
	 * Settling only the current buffer would send the sentence minus its last few
	 * words, which is the failure a release gesture must never produce.
	 */
	armImmediateSettle(): void {
		if (this.disposed) return;
		this.heldOpen = false;
		if (this.buffer) {
			// Nothing may be in flight at all, so the buffer must not be left waiting
			// on a fragment that never comes. A late final still settles on arrival,
			// as its own thought, which is the honest reading of words spoken after
			// the user said they were finished.
			this.settle('release');
		}
		// Set AFTER the settle, which clears it: the flag has to survive the flush
		// of what was already buffered so a tail arriving afterwards is still sent
		// on arrival rather than sitting out a settle window the user has answered.
		this.immediateSettle = true;
	}

	/**
	 * Settle now, whatever the clock says.
	 *
	 * For the moments that end a thought by decree rather than by silence: a stop
	 * word, a hotkey release, the floor closing under it, a spoken "send it".
	 * `sentBy` names what ended it, as {@link ComposedUtterance.sentBy} reports.
	 */
	flush(sentBy?: string): void {
		if (this.disposed || !this.buffer) return;
		this.settle(sentBy);
	}

	/**
	 * Restart the settle clock of the pending thought at `ms` from NOW, as though
	 * a fragment had just arrived, and tell the HUD.
	 *
	 * For a spoken "hold on": the user asked for more time, so the wait counts
	 * from when they asked. Like {@link retime} it only moves a running clock (a
	 * held push-to-talk thought has none, and its release already ends it), and
	 * the hold cap still ends every thought. Returns whether the clock moved.
	 */
	rearm(ms: number): boolean {
		if (this.disposed || !this.buffer || this.settleTimer === null) return false;
		if (!Number.isFinite(ms) || ms < 0) return false;
		this.lastFragmentAt = Date.now();
		this.pendingSettleMs = Math.round(ms);
		this.armSettle(this.pendingSettleMs);
		return true;
	}

	/**
	 * Move the settle moment of the pending thought to `ms` after its last
	 * fragment arrived, and settle now when that moment has already passed.
	 *
	 * For a wait worked out after the fragment landed (a model's opinion of
	 * whether the words are finished). It applies only to the text it was worked
	 * out for: `forPending` must still be the whole pending text, so once another
	 * fragment arrives (or the thought settles) the call does nothing. It only
	 * moves a running settle clock, so a held push-to-talk thought is untouched,
	 * and the hold cap still ends every thought. The HUD is told the new time.
	 *
	 * Returns whether the wait was moved.
	 */
	retime(ms: number, forPending: string): boolean {
		if (this.disposed || !this.buffer || this.settleTimer === null) return false;
		if (forPending !== this.pending || !Number.isFinite(ms) || ms < 0) return false;
		this.pendingSettleMs = Math.round(ms);
		const remaining = Math.round(this.lastFragmentAt + this.floored(ms) - Date.now());
		if (remaining <= 0) {
			this.settle();
			return true;
		}
		this.armSettle(remaining);
		return true;
	}

	/** Drop everything buffered. A barge-in or a new session, not an endpoint. */
	cancel(): void {
		this.clearTimers();
		this.buffer = null;
		this.immediateSettle = false;
		this.heldOpen = false;
		// A session that ends mid-sound sends no "stopped": left set, the next
		// session's first thought would wait out the hold cap instead of the
		// countdown.
		this.speaking = false;
	}

	/**
	 * Drop what is buffered because the speaker took it back ("scratch that").
	 * Unlike {@link cancel} it keeps a push-to-talk hold: the control is still
	 * down, so what is said next is still ended by its release, not by a pause.
	 */
	drop(): void {
		const held = this.heldOpen;
		this.cancel();
		this.heldOpen = held;
	}

	dispose(): void {
		this.disposed = true;
		this.cancel();
	}

	/** The static options with the live getter layered over them, sanitised. */
	private readConfig(): UtteranceComposerConfig {
		const live = this.getConfig?.() ?? {};
		return resolveUtteranceComposerConfig({
			settleMs: live.settleMs ?? this.staticConfig.settleMs,
			maxHoldMs: live.maxHoldMs ?? this.staticConfig.maxHoldMs,
			sendPhrases: live.sendPhrases ?? this.staticConfig.sendPhrases,
		});
	}

	/** One final as the buffer takes it: trimmed, and parted from a send phrase said at its end. */
	private readFragment(
		text: string,
		config: UtteranceComposerConfig
	): { text: string; sendPhrase: string | null } {
		const fragment = text.trim();
		const send = fragment ? matchSendPhrase(fragment, config.sendPhrases) : null;
		return send
			? { text: send.text.trim(), sendPhrase: send.phrase }
			: { text: fragment, sendPhrase: null };
	}

	/** Add one fragment to the buffer, creating it when this is the first. */
	private append(fragment: string, confidence: number, durationMs?: number): void {
		if (!this.buffer) {
			this.buffer = { parts: [], confidence, durationMs: 0, sawDuration: false };
		}
		this.buffer.parts.push(fragment);
		this.lastFragmentAt = Date.now();
		this.buffer.confidence = Math.min(this.buffer.confidence, confidence);
		if (typeof durationMs === 'number') {
			this.buffer.durationMs += durationMs;
			this.buffer.sawDuration = true;
		}
	}

	private settle(sentBy?: string): void {
		const buffer = this.buffer;
		this.clearTimers();
		this.buffer = null;
		this.immediateSettle = false;
		if (!buffer) return;

		this.onSettled({
			text: buffer.parts.join(' '),
			confidence: buffer.confidence,
			durationMs: buffer.sawDuration ? buffer.durationMs : undefined,
			fragments: buffer.parts.length,
			parts: buffer.parts,
			sentBy,
		});
	}

	/**
	 * The settle wait for what is buffered: the caller's answer when it gives one,
	 * the configured wait otherwise. A malformed answer reads as the configured
	 * wait, because this number is a timer in front of a dispatch.
	 */
	private readSettleMs(): number {
		if (!this.settleMsFor) return this.config.settleMs;
		const ms = this.settleMsFor(this.pending);
		return Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : this.config.settleMs;
	}

	/** `ms` lifted to the floor in force ({@link UtteranceComposerOptions.minSettleMs}). */
	private floored(ms: number): number {
		const floor = this.minSettleMs?.() ?? 0;
		return Number.isFinite(floor) && floor > ms ? Math.round(floor) : ms;
	}

	/**
	 * Start the settle clock at `ms` (floored) and tell the HUD the same number,
	 * so the countdown it draws is the timer that runs.
	 */
	private armSettle(ms: number): void {
		const settleMs = this.floored(ms);
		this.onComposing?.(this.pending, {
			settlesInMs: settleMs,
			sendPhrases: [...this.config.sendPhrases],
		});
		this.restartSettleTimer(settleMs);
	}

	private restartSettleTimer(settleMs: number): void {
		if (this.settleTimer !== null) clearTimeout(this.settleTimer);
		this.settleTimer = setTimeout(() => {
			this.settleTimer = null;
			this.settle();
		}, settleMs);
	}

	/** Started once per thought, and deliberately NOT restarted by a fragment. */
	private startHoldTimer(): void {
		if (this.holdTimer !== null || this.config.maxHoldMs === 0) return;
		this.holdTimer = setTimeout(() => {
			this.holdTimer = null;
			this.settle();
		}, this.config.maxHoldMs);
	}

	private clearTimers(): void {
		if (this.settleTimer !== null) clearTimeout(this.settleTimer);
		if (this.holdTimer !== null) clearTimeout(this.holdTimer);
		this.settleTimer = null;
		this.holdTimer = null;
	}
}
