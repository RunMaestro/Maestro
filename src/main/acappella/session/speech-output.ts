/**
 * Coordinates spoken output for a voice session: single-reply and streamed
 * agent-output translation, TTS scheduling, active-stream tracking, and
 * teardown of in-flight speech.
 */

import { HeardSpeech } from '../speech/heard-speech';
import type { SpeakEndReason } from '../../../shared/acappella/protocol';
import { endsAtPause } from '../../../shared/acappella/sentences';
import type { TtsChunk, TtsProvider } from '../../../shared/acappella/providers';
import {
	isVoiceProviderError,
	type VoiceProviderError,
} from '../../../shared/acappella/provider-errors';
import type { VoiceSessionState } from '../../../shared/acappella/session-state';
import { generateUUID } from '../../../shared/uuid';
import { logger } from '../../utils/logger';
import type { AgentOutputChunk } from '../speech/agent-output-tap';
import type { BargeInController } from '../speech/barge-in';
import type { ConversationalTranslator } from '../speech/conversational-translator';
import type { DetailBuffer } from '../speech/drill-down';
import {
	DEFAULT_MAX_SENTENCES_PER_TURN,
	SpeechScheduler,
	type SpeechRunResult,
} from '../speech/speech-scheduler';
import type {
	AgentReplyStream,
	VoiceDispatchResult,
	VoiceEventBody,
} from '../voice-session-service';

const LOG_CONTEXT = 'ACappella';

/**
 * How long a reply still being written may go quiet before the floor stops being
 * `speaking`. Longer than the gap between two sentences of one thought, so the
 * microphone is not closed and reopened inside a paragraph.
 */
export const REPLY_GAP_MS = 1_500;

/**
 * How long a Conductor session waits in silence for an answer to begin before it
 * takes the next request. Long enough that a quick answer is spoken as it is
 * written; the user is running a fleet, not waiting on one agent.
 */
export const REPLY_HOLD_MS = 8_000;

/** Parked replies held at once, and the text kept of each (its end, the conclusion). */
const MAX_PARKED_REPLIES = 5;
const MAX_PARKED_REPLY_CHARS = 8_000;

interface StreamTarget {
	agentSessionId: string;
	agentName: string;
	tabId: string;
	turn: number;
}

/** A reply the session stopped waiting on, still being written. */
interface ParkedStream extends StreamTarget {
	/** Already said out loud before the reply was parked. */
	heard: string;
	/** Written since. */
	text: string;
	/** What went wrong, in the tap's own words. Said as it is, never reworded. */
	failure: string;
}

/** A parked reply that is finished and has not been heard. */
export interface ParkedReply {
	agentSessionId: string;
	agentName: string;
	tabId: string;
	/** The reply reshaped for the ear. Empty when nothing was left to say. */
	spoken: string;
	/** The whole reply, for "tell me more". */
	detail: string;
	/** The agent did not finish. `spoken` ends with what went wrong. */
	failed?: boolean;
}

export interface SpeechOutputCoordinatorDeps {
	tts: TtsProvider;
	translator: ConversationalTranslator;
	detail: DetailBuffer;
	bargeIn: BargeInController;
	agentReplyStream?: AgentReplyStream;
	maxSentencesPerTurn?: number;
	getSpeechOptions?: () => { voiceId?: string; rate?: number };
	onSpeechChunk?: (chunk: TtsChunk) => void;
	getState: () => VoiceSessionState;
	getTurn: () => number;
	isCurrentTurn: (turn: number) => boolean;
	transition: (to: VoiceSessionState) => void;
	emitListenStart: () => void;
	emitSpeakStart: (body: VoiceEventBody<'speak-start'>) => void;
	emitSpeakSentence: (body: VoiceEventBody<'speak-sentence'>) => void;
	emitSpeakEnd: (body: VoiceEventBody<'speak-end'>) => void;
	emitAgentReply: (body: VoiceEventBody<'agent-reply'>) => void;
	markTimer: (stage: 'acknowledged' | 'agentFirstToken' | 'firstSpokenSentence') => void;
	closeTurnMetrics: () => void;
	onProviderError: (error: VoiceProviderError, providerId?: string) => void;
	onUnexpectedError: (error: Error, context: string) => void;
	onFloorQuiet: () => void;
	/** Audio handed to the host is still being heard. Delivery runs ahead of it. */
	isPlaybackActive?: () => boolean;
	/** Speech the host still holds, in milliseconds. Null when it cannot say. */
	getPlaybackQueuedMs?: () => number | null;
	/**
	 * Whether the session may take the next request while a reply is still being
	 * written, and hear that reply when it is done. True in a Conductor session.
	 */
	parksReplies?: () => boolean;
	/** The floor was given back with this agent still working. */
	onReplyParked?: (target: { agentSessionId: string; agentName: string; tabId: string }) => void;
	/** A parked reply is finished. The session decides when it is said. */
	onParkedReply?: (reply: ParkedReply) => void;
}

/** How many sentences back an echo is looked for. */
const RECENT_SENTENCES = 12;

export class SpeechOutputCoordinator {
	private activeUtteranceId: string | null = null;
	private scheduler: SpeechScheduler | null = null;
	private speechTeardown = false;
	private speechError: Error | null = null;
	private translationAbort: AbortController | null = null;
	/** How much of the last {@link speakStream} answer has sounded. */
	private readonly heard = new HeardSpeech();
	/** The pieces of that answer, as they were handed to the voice. */
	private handed: string[] = [];
	/** What was said last, whoever's words: an echo of any of it can come back. */
	private recentSpeech: string[] = [];
	/** The last thing said: its text when it was known whole, and when its sound began. */
	private lastRun: { utteranceId: string; line: string; soundsFrom: number | null } | null = null;
	/** The run that answer is spoken in. */
	private heardUtteranceId: string | null = null;
	/** Set while an answer that may end in something to do is on its last words. */
	private keepsFloor: (() => boolean) | null = null;

	private streamTarget: StreamTarget | null = null;
	private streamChain: Promise<void> = Promise.resolve();
	private streamDetail = '';
	private streamMarked = false;
	/** Sentences of this reply already spoken: the cap is per reply, not per run. */
	private streamSpoken = 0;
	/** Chunks accepted and not yet turned into speech. */
	private chunksInHand = 0;
	private readonly parked = new Map<string, ParkedStream>();
	/** The tab whose answer is being read out, while one is. */
	private speakingReplyOf: { agentSessionId: string; tabId: string } | null = null;
	/** The line being spoken is Maestro's own and answers nothing. */
	private aside = false;
	private gapTimer: ReturnType<typeof setTimeout> | null = null;
	private holdTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly deps: SpeechOutputCoordinatorDeps) {}

	getActiveUtteranceId(): string | null {
		return this.activeUtteranceId;
	}

	getForegroundAgentSessionId(): string | null {
		return this.streamTarget?.agentSessionId ?? null;
	}

	/**
	 * True while a line that ends nothing is spoken over an open request ("it is
	 * still working"). The session is as busy as it was before the line, so the
	 * microphone stays as it was and nothing the room says cuts it off.
	 */
	isSpeakingAside(): boolean {
		return this.aside;
	}

	isSpeakingReplyOf(tab: { agentSessionId: string; tabId: string }): boolean {
		return this.speakingReplyOf !== null && isSameTab(this.speakingReplyOf, tab);
	}

	resetStreamMetadata(): void {
		this.streamDetail = '';
		this.streamMarked = false;
	}

	/**
	 * A WHOLE agent reply, already finished. Reshapes it for the ear and speaks it.
	 */
	async submitAgentReply(params: {
		agentSessionId: string;
		tabId: string;
		text: string;
	}): Promise<boolean> {
		const state = this.deps.getState();
		if (state !== 'dispatching') {
			logger.warn(`Agent reply ignored in state '${state}'`, LOG_CONTEXT);
			return false;
		}

		const turn = this.deps.getTurn();
		this.deps.markTimer('agentFirstToken');
		this.stopStreaming();

		const sentences: string[] = [];
		try {
			for await (const sentence of this.deps.translator.translate({
				agentSessionId: params.agentSessionId,
				tabId: params.tabId,
				text: params.text,
				kind: 'final',
			})) {
				sentences.push(sentence);
			}
		} catch (error) {
			if (!isVoiceProviderError(error)) throw error;
			this.deps.onProviderError(error, error.providerId);
			return true;
		}
		if (!this.deps.isCurrentTurn(turn)) return false;

		const spokenText = sentences.join(' ');
		this.deps.emitAgentReply({
			agentSessionId: params.agentSessionId,
			tabId: params.tabId,
			text: params.text,
			spokenText,
		});
		this.deps.detail.record({
			agentSessionId: params.agentSessionId,
			tabId: params.tabId,
			detail: params.text,
			spoken: [],
		});

		if (sentences.length === 0) {
			this.deps.transition('listening');
			this.deps.emitListenStart();
			return true;
		}

		this.deps.transition('speaking');
		this.speakingReplyOf = { agentSessionId: params.agentSessionId, tabId: params.tabId };
		try {
			await this.speak(spokenText, turn);
		} catch (error) {
			if (isVoiceProviderError(error)) this.deps.onProviderError(error, error.providerId);
			else this.deps.onUnexpectedError(error as Error, 'acappella.speak');
		}
		return true;
	}

	/**
	 * One coherent piece of a dispatched agent's output, as it is written.
	 */
	pushAgentOutput(chunk: AgentOutputChunk): void {
		// The user moved on without the session being told to stop following.
		if (this.streamTarget && !this.deps.isCurrentTurn(this.streamTarget.turn)) {
			if (!this.parkStream()) this.stopStreaming();
		}
		const target = this.streamTarget;
		if (!target || !isSameTab(chunk, target)) {
			this.pushParkedOutput(chunk);
			return;
		}
		const state = this.deps.getState();
		if (state !== 'dispatching' && state !== 'speaking') return;

		// Where replies are parked, the hold decides how long quiet is waited out.
		if (chunk.kind === 'waiting' && this.deps.parksReplies?.()) return;
		if (chunk.kind !== 'waiting') {
			this.clearHoldTimer();
			this.streamDetail = joinText(this.streamDetail, chunk.text);
		}

		this.sayInOrder(() =>
			chunk.kind === 'waiting'
				? this.speakWaiting(chunk, target.turn)
				: this.speakChunk(chunk, target.turn)
		);
	}

	/** One thing about the followed reply at a time, in the order it arrived. */
	private sayInOrder(say: () => Promise<void>): void {
		this.chunksInHand += 1;
		this.streamChain = this.streamChain
			.then(say)
			.catch((error: Error) => {
				if (isVoiceProviderError(error)) this.deps.onProviderError(error, error.providerId);
				else this.deps.onUnexpectedError(error, 'acappella.pushAgentOutput');
			})
			.finally(() => {
				this.chunksInHand -= 1;
				// A chunk with nothing speakable in it left the session waiting as it was.
				if (this.chunksInHand === 0 && !this.scheduler) this.armHoldTimer();
			});
	}

	/**
	 * Speak text that is already in its final spoken form, and wait for it.
	 */
	async speak(spokenText: string, turn: number): Promise<void> {
		const scheduler = this.beginSpeechRun({ seed: spokenText, streaming: false, turn });
		scheduler.close();
		await scheduler.drained();
	}

	/**
	 * Speak an answer while it is still being written, from its first pause on.
	 * The floor comes back when the last word is said, unless the caller keeps it.
	 *
	 * @param write The answer, cut into pieces a voice can say (`streamSpokenPieces`).
	 *   Its signal aborts when the user talks over it or the turn is cancelled, and
	 *   the writer stops writing.
	 * @param keepsFloor Asked when the last word is said. True leaves the session
	 *   `dispatching`, for an answer that ends in something to do.
	 * @returns What was handed to the voice, and whether it was cut off. An answer
	 *   with no words that was not cut off leaves the floor with the caller.
	 */
	async speakStream(
		write: (signal: AbortSignal) => AsyncIterable<string>,
		turn: number,
		keepsFloor: () => boolean = () => false
	): Promise<{ said: string; cutOff: boolean }> {
		if (!this.parkStream()) this.stopStreaming();
		this.streamSpoken = 0;
		this.heard.begin();
		const abort = new AbortController();
		this.translationAbort = abort;
		const over = (): boolean => abort.signal.aborted || !this.deps.isCurrentTurn(turn);

		let scheduler: SpeechScheduler | null = null;
		const said: string[] = [];
		this.handed = said;
		let failure: unknown = null;
		try {
			for await (const piece of write(abort.signal)) {
				if (over()) break;
				if (!scheduler) {
					this.deps.transition('speaking');
					scheduler = this.beginSpeechRun({ streaming: true, turn });
					this.heard.begin();
					this.heardUtteranceId = this.activeUtteranceId;
				}
				scheduler.pushSentence(piece);
				said.push(piece);
			}
		} catch (error) {
			// The failure of an answer nobody waits for is not the next turn's failure.
			if (!over()) failure = error;
		}
		if (scheduler && !over()) {
			// What it did say is finished first, and the caller says why there is no more.
			this.keepsFloor = () => failure !== null || keepsFloor();
			scheduler.close();
			await scheduler.drained();
			this.keepsFloor = null;
		}
		if (failure !== null && !over()) throw failure;
		return { said: said.join(' '), cutOff: over() };
	}

	/** The sound of the last live answer stops here: the user talked over it. */
	stopHearing(): void {
		this.heard.stop(Date.now(), this.deps.getPlaybackQueuedMs?.() ?? null);
	}

	/**
	 * What is being said, for a cut to be judged by. A line of Maestro's own ("Backend
	 * is on it") does not say how far it came, so nothing of it counts as heard.
	 */
	sounding(): { isAnswer: boolean; whole: string; heard: string; soundedMs: number } {
		const run = this.lastRun;
		const now = Date.now();
		if (run && run.utteranceId !== this.heardUtteranceId) {
			const soundedMs = run.soundsFrom === null ? 0 : now - run.soundsFrom;
			return { isAnswer: false, whole: run.line, heard: '', soundedMs };
		}
		return {
			isAnswer: true,
			whole: this.handed.join(' '),
			heard: this.heardWords(),
			soundedMs: this.heard.soundedMs(now, this.deps.getPlaybackQueuedMs?.() ?? null),
		};
	}

	/** The last sentences that went to the speaker, whoever's words they were. */
	spokenLately(): string {
		return this.recentSpeech.join(' ');
	}

	/** The words of the last live answer that have sounded so far. */
	heardWords(): string {
		return this.heard.text(Date.now(), this.deps.getPlaybackQueuedMs?.() ?? null);
	}

	/**
	 * Follow a dispatched tab's output. The turn stays open until the agent
	 * finishes writing, which is what lets the reply be spoken as it arrives.
	 *
	 * @param acknowledgement Said while the user waits: who has the request. Null
	 *   waits in silence.
	 */
	beginStreaming(
		result: VoiceDispatchResult,
		turn: number,
		acknowledgement: string | null = null
	): void {
		if (!this.deps.agentReplyStream) return;
		if (!result.promptSent) return;

		// The request before this one keeps its answer where answers are parked.
		if (!this.parkStream()) this.stopStreaming();
		// A second request to a parked tab replaces what was being followed there.
		this.parked.delete(tabKey(result));
		this.streamDetail = '';
		this.streamMarked = false;
		this.streamSpoken = 0;
		this.translationAbort = new AbortController();
		this.streamTarget = {
			agentSessionId: result.agentSessionId,
			agentName: result.agentName,
			tabId: result.tabId,
			turn,
		};
		this.deps.agentReplyStream.watch({
			agentSessionId: result.agentSessionId,
			tabId: result.tabId,
		});
		this.armHoldTimer();

		// A reply that came back with the dispatch is the answer itself.
		if (acknowledgement && result.replyText === undefined) {
			this.sayInOrder(() => this.speakAside(acknowledgement, turn, 'acknowledged'));
		}
	}

	/**
	 * Keep following the reply without waiting on it. The caller owns the floor.
	 *
	 * @returns `false` when there is no reply being waited on, or this session
	 *          waits its replies out.
	 */
	parkStream(): boolean {
		const target = this.streamTarget;
		if (!target || !this.deps.parksReplies?.()) return false;
		this.clearHoldTimer();
		this.clearGapTimer();
		this.streamTarget = null;
		this.parked.set(tabKey(target), {
			...target,
			heard: this.streamDetail,
			text: '',
			failure: '',
		});
		this.streamDetail = '';
		for (const [key, oldest] of this.parked) {
			if (this.parked.size <= MAX_PARKED_REPLIES) break;
			this.parked.delete(key);
			this.unwatch(oldest);
		}
		return true;
	}

	/** Forget one tab's reply, followed or parked: the request was moved elsewhere. */
	dropReply(target: { agentSessionId: string; tabId: string }): void {
		if (this.streamTarget && isSameTab(this.streamTarget, target)) this.stopStreaming();
		const parked = this.parked.get(tabKey(target));
		if (!parked) return;
		this.parked.delete(tabKey(target));
		this.unwatch(parked);
	}

	/** Forget every parked reply. The session they belonged to is over. */
	dropParked(): void {
		for (const target of this.parked.values()) this.unwatch(target);
		this.parked.clear();
	}

	/** Stop following the dispatched tab. Any run already on the floor is untouched. */
	stopStreaming(): void {
		const target = this.streamTarget;
		if (!target) return;
		this.clearHoldTimer();
		this.clearGapTimer();
		this.streamTarget = null;
		this.unwatch(target);
	}

	private unwatch(target: { agentSessionId: string; tabId: string }): void {
		this.deps.agentReplyStream?.unwatch({
			agentSessionId: target.agentSessionId,
			tabId: target.tabId,
		});
	}

	/** Barge-in's fourth step: the rewrite behind the synthesis. */
	abortTranslation(): void {
		this.translationAbort?.abort();
		this.translationAbort = null;
	}

	/** Cancel the active scheduler for barge-in, allowing `completeSpeechRun` to emit. */
	cancelScheduler(reason: 'interrupted'): SpeechRunResult | null {
		return this.scheduler?.cancel(reason) ?? null;
	}

	/**
	 * Cancel any speech run WITHOUT emitting. Callers own the events.
	 */
	cancel(): void {
		this.abortTranslation();
		this.stopStreaming();

		const scheduler = this.scheduler;
		if (!scheduler) {
			this.activeUtteranceId = null;
			return;
		}
		this.speechTeardown = true;
		scheduler.cancel('interrupted');
		this.speechTeardown = false;
	}

	private beginSpeechRun(params: {
		seed?: string;
		streaming: boolean;
		turn: number;
		aside?: boolean;
		/** The span an aside marks as its first words are delivered. */
		stage?: 'acknowledged';
	}): SpeechScheduler {
		const utteranceId = generateUUID();
		this.activeUtteranceId = utteranceId;
		this.lastRun = { utteranceId, line: params.seed ?? '', soundsFrom: null };
		this.speechTeardown = false;

		const scheduler = new SpeechScheduler({
			tts: this.deps.tts,
			maxSentencesPerTurn: params.streaming
				? Math.max(
						1,
						(this.deps.maxSentencesPerTurn ?? DEFAULT_MAX_SENTENCES_PER_TURN) - this.streamSpoken
					)
				: this.deps.maxSentencesPerTurn,
			speechOptions: this.deps.getSpeechOptions,
			onStart: (event) =>
				this.deps.emitSpeakStart({
					utteranceId: event.utteranceId,
					sentenceCount: event.sentenceCount,
					ttsProviderId: event.ttsProviderId,
					streaming: params.streaming,
					...(params.aside ? { aside: true } : {}),
				}),
			onSentence: (event) => {
				const stage = params.aside ? params.stage : 'firstSpokenSentence';
				if (stage) this.deps.markTimer(stage);
				this.recentSpeech = [...this.recentSpeech, event.text].slice(-RECENT_SENTENCES);
				this.deps.emitSpeakSentence(event);
			},
			onChunk: (chunk) => {
				if (this.lastRun?.utteranceId === chunk.utteranceId) this.lastRun.soundsFrom ??= Date.now();
				if (chunk.utteranceId === this.heardUtteranceId) {
					this.heard.add(chunk, Date.now(), this.deps.getSpeechOptions?.().rate);
				}
				this.deps.onSpeechChunk?.(chunk);
			},
			onDry: () => this.armGapTimer(),
			onError: (error) => {
				this.speechError = error;
			},
			onEnd: (result) => {
				if (params.streaming) {
					this.streamSpoken += result.spoken.filter((piece) => !endsAtPause(piece)).length;
				}
				this.completeSpeechRun(result, params.turn);
			},
		});

		this.heard.follow();
		this.scheduler = scheduler;
		this.deps.bargeIn.noteSpeechStarted();
		scheduler.begin(utteranceId, params.seed);
		return scheduler;
	}

	private completeSpeechRun(result: SpeechRunResult, turn: number): void {
		if (result.reason === 'interrupted' && result.utteranceId === this.heardUtteranceId) {
			this.stopHearing();
		}
		this.scheduler = null;
		this.activeUtteranceId = null;
		this.speakingReplyOf = null;
		this.deps.bargeIn.noteSpeechEnded();
		this.clearGapTimer();

		const aside = this.aside;
		this.aside = false;
		if (!aside) {
			this.deps.translator.rememberSpoken(result.spoken);
			this.deps.detail.noteSpoken(result.spoken);
		}

		if (this.speechTeardown) return;

		// Spoken, and the reply it belongs to is still being written.
		const replyOpen =
			(result.reason === 'paused' || (aside && result.reason === 'completed')) &&
			this.streamTarget !== null &&
			this.deps.isCurrentTurn(turn) &&
			this.deps.getState() === 'speaking';
		// An aside answers nothing, so the session goes on waiting as it was before it.
		const waitsOn = replyOpen && (aside || !this.deps.parksReplies?.());
		const kept =
			result.reason === 'completed' &&
			this.deps.isCurrentTurn(turn) &&
			(this.keepsFloor?.() ?? false);
		this.deps.emitSpeakEnd({
			utteranceId: result.utteranceId,
			reason: speakEndReason(result),
			...(waitsOn || kept ? { replyOpen: true } : {}),
		});
		if (waitsOn) {
			this.deps.transition('dispatching');
			return;
		}
		if (replyOpen) {
			this.releaseFloor();
			return;
		}
		if (kept) {
			this.deps.transition('dispatching');
			return;
		}

		if (result.reason === 'interrupted') return;

		if (result.reason === 'error') {
			const error = this.speechError;
			this.speechError = null;
			if (error && isVoiceProviderError(error)) this.deps.onProviderError(error, error.providerId);
			else if (error) this.deps.onUnexpectedError(error, 'acappella.speak');
			return;
		}

		this.stopStreaming();
		if (this.deps.getState() !== 'speaking') return;
		if (this.deps.isCurrentTurn(turn)) this.deps.closeTurnMetrics();
		this.deps.transition('listening');
		this.deps.emitListenStart();
		this.deps.onFloorQuiet();
	}

	private async speakChunk(chunk: AgentOutputChunk, turn: number): Promise<void> {
		if (!this.deps.isCurrentTurn(turn)) return;
		if (!this.streamMarked) {
			this.streamMarked = true;
			this.deps.markTimer('agentFirstToken');
		}

		const abort = (this.translationAbort ??= new AbortController());
		const spoken: string[] = [];
		const quiet =
			(!this.scheduler || this.scheduler.isDry) && !(this.deps.isPlaybackActive?.() ?? false);

		for await (const sentence of this.deps.translator.translate({
			agentSessionId: chunk.agentSessionId,
			tabId: chunk.tabId,
			text: chunk.text,
			kind: chunk.kind,
			signal: abort.signal,
			openAtPause: quiet,
		})) {
			if (abort.signal.aborted || !this.deps.isCurrentTurn(turn)) return;
			const scheduler = this.ensureSpeechRun(turn);
			if (!scheduler) return;
			spoken.push(sentence);
			scheduler.pushSentence(sentence);
		}

		if (spoken.length > 0) {
			this.deps.emitAgentReply({
				agentSessionId: chunk.agentSessionId,
				tabId: chunk.tabId,
				text: chunk.text,
				spokenText: spoken.join(' '),
			});
		}

		if (chunk.kind === 'final') this.closeStream();
	}

	/**
	 * A line that is not part of the reply, spoken while the agent still has the
	 * request. The session returns to waiting afterwards (see `completeSpeechRun`).
	 */
	private async speakAside(line: string, turn: number, stage?: 'acknowledged'): Promise<void> {
		if (!this.canSpeakAside(turn)) return;
		// Before the transition, which is what re-reads the microphone gate.
		this.aside = true;
		this.deps.transition('speaking');
		const scheduler = this.beginSpeechRun({
			seed: line,
			streaming: false,
			turn,
			aside: true,
			stage,
		});
		scheduler.close();
		await scheduler.drained();
	}

	/** "It is still working on that one.", said by the tap for the agent. */
	private async speakWaiting(chunk: AgentOutputChunk, turn: number): Promise<void> {
		if (!this.canSpeakAside(turn)) return;
		this.deps.emitAgentReply({
			agentSessionId: chunk.agentSessionId,
			tabId: chunk.tabId,
			text: chunk.text,
			spokenText: chunk.text,
		});
		await this.speakAside(chunk.text, turn);
	}

	/** Waiting on this turn's reply, with nothing being said. */
	private canSpeakAside(turn: number): boolean {
		return (
			!this.scheduler &&
			this.streamTarget !== null &&
			this.deps.getState() === 'dispatching' &&
			this.deps.isCurrentTurn(turn)
		);
	}

	/** Collect a parked reply, and hand it over once it is finished. */
	private pushParkedOutput(chunk: AgentOutputChunk): void {
		const parked = this.parked.get(tabKey(chunk));
		if (!parked || chunk.kind === 'waiting') return;
		if (chunk.kind === 'status') parked.failure = joinText(parked.failure, chunk.text);
		else parked.text = joinText(parked.text, chunk.text).slice(-MAX_PARKED_REPLY_CHARS);
		if (chunk.kind !== 'final') return;

		this.parked.delete(tabKey(chunk));
		this.unwatch(parked);
		void this.finishParked(parked).catch((error: Error) =>
			this.deps.onUnexpectedError(error, 'acappella.parkedReply')
		);
	}

	private async finishParked(parked: ParkedStream): Promise<void> {
		const sentences: string[] = [];
		try {
			for await (const sentence of this.deps.translator.translate({
				agentSessionId: parked.agentSessionId,
				tabId: parked.tabId,
				text: parked.text,
				kind: 'final',
			})) {
				sentences.push(sentence);
			}
		} catch (error) {
			if (!isVoiceProviderError(error)) throw error;
			// The answer is on screen and the news is that it is there. Ending the
			// conversation the user is having now over it would be the worse failure.
			logger.warn(`Could not reshape a finished reply: ${error.message}`, LOG_CONTEXT);
		}
		this.deps.onParkedReply?.({
			agentSessionId: parked.agentSessionId,
			agentName: parked.agentName,
			tabId: parked.tabId,
			spoken: joinText(sentences.join(' '), parked.failure),
			detail: joinText(joinText(parked.heard, parked.text), parked.failure),
			...(parked.failure ? { failed: true } : {}),
		});
	}

	/** Take the next request now, and hear this reply when it is finished. */
	private releaseFloor(): void {
		const target = this.streamTarget;
		if (!target || !this.parkStream()) return;
		this.deps.closeTurnMetrics();
		this.deps.transition('listening');
		this.deps.emitListenStart();
		this.deps.onReplyParked?.(target);
		this.deps.onFloorQuiet();
	}

	/** Nothing has been said yet: give the answer a moment to begin. */
	private armHoldTimer(): void {
		this.clearHoldTimer();
		const target = this.streamTarget;
		if (!target || !this.deps.parksReplies?.()) return;
		this.holdTimer = setTimeout(() => {
			this.holdTimer = null;
			if (this.streamTarget !== target || !this.deps.isCurrentTurn(target.turn)) return;
			if (this.deps.getState() === 'dispatching' && this.chunksInHand === 0) this.releaseFloor();
		}, REPLY_HOLD_MS);
	}

	private clearHoldTimer(): void {
		if (this.holdTimer) clearTimeout(this.holdTimer);
		this.holdTimer = null;
	}

	/** A streamed run has said all it has. End it unless more arrives soon. */
	private armGapTimer(): void {
		this.clearGapTimer();
		this.gapTimer = setTimeout(() => {
			this.gapTimer = null;
			if (!this.scheduler || !this.streamTarget) return;
			// Still being written, or still being heard: talking over it must work.
			if (this.chunksInHand > 0 || this.deps.isPlaybackActive?.()) this.armGapTimer();
			else this.scheduler.pause();
		}, REPLY_GAP_MS);
	}

	private clearGapTimer(): void {
		if (this.gapTimer) clearTimeout(this.gapTimer);
		this.gapTimer = null;
	}

	private ensureSpeechRun(turn: number): SpeechScheduler | null {
		if (this.scheduler) return this.scheduler;
		if (this.deps.getState() === 'dispatching') this.deps.transition('speaking');
		if (this.deps.getState() !== 'speaking') return null;
		this.speakingReplyOf = this.streamTarget;
		return this.beginSpeechRun({ streaming: true, turn });
	}

	private closeStream(): void {
		const target = this.streamTarget;
		this.stopStreaming();

		if (target && this.streamDetail.trim()) {
			this.deps.detail.record({
				agentSessionId: target.agentSessionId,
				tabId: target.tabId,
				detail: this.streamDetail,
				spoken: [],
			});
		}

		if (this.scheduler) {
			this.scheduler.close();
			return;
		}
		if (this.deps.getState() === 'dispatching') {
			this.deps.transition('listening');
			this.deps.emitListenStart();
		}
	}
}

function tabKey(target: { agentSessionId: string; tabId: string }): string {
	return `${target.agentSessionId}\n${target.tabId}`;
}

function isSameTab(
	a: { agentSessionId: string; tabId: string },
	b: { agentSessionId: string; tabId: string }
): boolean {
	return a.agentSessionId === b.agentSessionId && a.tabId === b.tabId;
}

function joinText(before: string, after: string): string {
	return before && after ? `${before} ${after}` : before || after;
}

function speakEndReason(result: SpeechRunResult): SpeakEndReason {
	if (result.reason === 'interrupted') return 'cancelled';
	return result.reason === 'error' ? 'error' : 'complete';
}
