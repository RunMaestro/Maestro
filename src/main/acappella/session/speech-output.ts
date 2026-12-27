/**
 * Coordinates spoken output for a voice session: single-reply and streamed
 * agent-output translation, TTS scheduling, active-stream tracking, and
 * teardown of in-flight speech.
 */

import type { SpeakEndReason } from '../../../shared/acappella/protocol';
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
	markTimer: (stage: 'agentFirstToken' | 'firstSpokenSentence') => void;
	closeTurnMetrics: () => void;
	onProviderError: (error: VoiceProviderError, providerId?: string) => void;
	onUnexpectedError: (error: Error, context: string) => void;
	onFloorQuiet: () => void;
	/** Audio handed to the host is still being heard. Delivery runs ahead of it. */
	isPlaybackActive?: () => boolean;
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

export class SpeechOutputCoordinator {
	private activeUtteranceId: string | null = null;
	private scheduler: SpeechScheduler | null = null;
	private speechTeardown = false;
	private speechError: Error | null = null;
	private translationAbort: AbortController | null = null;

	private streamTarget: StreamTarget | null = null;
	private streamChain: Promise<void> = Promise.resolve();
	private streamDetail = '';
	private streamMarked = false;
	/** Sentences of this reply already spoken: the cap is per reply, not per run. */
	private streamSpoken = 0;
	/** Chunks accepted and not yet turned into speech. */
	private chunksInHand = 0;
	private readonly parked = new Map<string, ParkedStream>();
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

		this.chunksInHand += 1;
		this.streamChain = this.streamChain
			.then(() =>
				chunk.kind === 'waiting'
					? this.speakAside(chunk, target.turn)
					: this.speakChunk(chunk, target.turn)
			)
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
	 * Follow a dispatched tab's output. The turn stays open until the agent
	 * finishes writing, which is what lets the reply be spoken as it arrives.
	 */
	beginStreaming(result: VoiceDispatchResult, turn: number): void {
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
		this.parked.set(tabKey(target), { ...target, heard: this.streamDetail, text: '' });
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
	}): SpeechScheduler {
		const utteranceId = generateUUID();
		this.activeUtteranceId = utteranceId;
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
				if (!params.aside) this.deps.markTimer('firstSpokenSentence');
				this.deps.emitSpeakSentence(event);
			},
			onChunk: (chunk) => this.deps.onSpeechChunk?.(chunk),
			onDry: () => this.armGapTimer(),
			onError: (error) => {
				this.speechError = error;
			},
			onEnd: (result) => {
				if (params.streaming) this.streamSpoken += result.spoken.length;
				this.completeSpeechRun(result, params.turn);
			},
		});

		this.scheduler = scheduler;
		this.deps.bargeIn.noteSpeechStarted();
		scheduler.begin(utteranceId, params.seed);
		return scheduler;
	}

	private completeSpeechRun(result: SpeechRunResult, turn: number): void {
		this.scheduler = null;
		this.activeUtteranceId = null;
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
		const waitsOn = replyOpen && !this.deps.parksReplies?.();
		this.deps.emitSpeakEnd({
			utteranceId: result.utteranceId,
			reason: speakEndReason(result),
			...(waitsOn ? { replyOpen: true } : {}),
		});
		if (waitsOn) {
			this.deps.transition('dispatching');
			return;
		}
		if (replyOpen) {
			this.deps.closeTurnMetrics();
			this.releaseFloor();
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

		for await (const sentence of this.deps.translator.translate({
			agentSessionId: chunk.agentSessionId,
			tabId: chunk.tabId,
			text: chunk.text,
			kind: chunk.kind,
			signal: abort.signal,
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
	private async speakAside(chunk: AgentOutputChunk, turn: number): Promise<void> {
		if (this.scheduler || this.deps.getState() !== 'dispatching') return;
		if (!this.deps.isCurrentTurn(turn)) return;
		this.deps.emitAgentReply({
			agentSessionId: chunk.agentSessionId,
			tabId: chunk.tabId,
			text: chunk.text,
			spokenText: chunk.text,
		});
		// Before the transition, which is what re-reads the microphone gate.
		this.aside = true;
		this.deps.transition('speaking');
		const scheduler = this.beginSpeechRun({
			seed: chunk.text,
			streaming: false,
			turn,
			aside: true,
		});
		scheduler.close();
		await scheduler.drained();
	}

	/** Collect a parked reply, and hand it over once it is finished. */
	private pushParkedOutput(chunk: AgentOutputChunk): void {
		const parked = this.parked.get(tabKey(chunk));
		if (!parked || chunk.kind === 'waiting') return;
		parked.text = joinText(parked.text, chunk.text).slice(-MAX_PARKED_REPLY_CHARS);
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
			spoken: sentences.join(' '),
			detail: joinText(parked.heard, parked.text),
		});
	}

	/** Take the next request now, and hear this reply when it is finished. */
	private releaseFloor(): void {
		const target = this.streamTarget;
		if (!target || !this.parkStream()) return;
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
