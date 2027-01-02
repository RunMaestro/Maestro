import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TtsChunk, TtsProvider, BrainProvider } from '../../../../shared/acappella/providers';
import { VoiceProviderError } from '../../../../shared/acappella/provider-errors';
import type { VoiceSessionState } from '../../../../shared/acappella/session-state';
import { BargeInController } from '../../../../main/acappella/speech/barge-in';
import { ConversationalTranslator } from '../../../../main/acappella/speech/conversational-translator';
import { DetailBuffer } from '../../../../main/acappella/speech/drill-down';
import {
	REPLY_GAP_MS,
	REPLY_HOLD_MS,
	SpeechOutputCoordinator,
	type SpeechOutputCoordinatorDeps,
} from '../../../../main/acappella/session/speech-output';

function makeTts(speakImpl?: TtsProvider['speak']): TtsProvider {
	return {
		id: 'mock-tts',
		speak:
			speakImpl ??
			async function* (_text, _opts, signal) {
				if (signal?.aborted) return;
				const chunk: TtsChunk = { format: 'none', data: new Uint8Array(), isFinal: true };
				yield chunk;
			},
		cancel: vi.fn(),
	};
}

function makeBrain(): BrainProvider {
	return {
		id: 'mock-brain',
		route: vi.fn(),
		translateForSpeech: vi.fn(async function* (input) {
			yield input.text;
		}),
	};
}

describe('SpeechOutputCoordinator', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function createHarness(overrides: Partial<SpeechOutputCoordinatorDeps> = {}) {
		let state: VoiceSessionState = 'dispatching';
		let turn = 1;
		const transitions: VoiceSessionState[] = [];
		const events: { type: string; body: unknown }[] = [];
		const closeTurnMetrics = vi.fn();
		const onFloorQuiet = vi.fn();
		const onProviderError = vi.fn();
		const onUnexpectedError = vi.fn();
		const watch = vi.fn();
		const unwatch = vi.fn();

		const translator = new ConversationalTranslator({
			brain: makeBrain(),
			maxSentences: 2,
		});
		const detail = new DetailBuffer();
		const bargeIn = new BargeInController({
			duck: vi.fn(),
			flushPlayback: vi.fn(),
			cancelSpeech: () => coordinator.cancelScheduler('interrupted'),
			cancelTranslation: () => coordinator.abortTranslation(),
			toListening: () => {},
		});

		const coordinator = new SpeechOutputCoordinator({
			tts: makeTts(),
			translator,
			detail,
			bargeIn,
			agentReplyStream: { watch, unwatch },
			getState: () => state,
			getTurn: () => turn,
			isCurrentTurn: (t) => t === turn,
			transition: (to) => {
				state = to;
				transitions.push(to);
			},
			emitListenStart: () => events.push({ type: 'listen-start', body: {} }),
			emitSpeakStart: (body) => events.push({ type: 'speak-start', body }),
			emitSpeakSentence: (body) => events.push({ type: 'speak-sentence', body }),
			emitSpeakEnd: (body) => events.push({ type: 'speak-end', body }),
			emitAgentReply: (body) => events.push({ type: 'agent-reply', body }),
			markTimer: vi.fn(),
			closeTurnMetrics,
			onProviderError,
			onUnexpectedError,
			onFloorQuiet,
			...overrides,
		});

		return {
			coordinator,
			getState: () => state,
			setState: (next: VoiceSessionState) => {
				state = next;
			},
			bumpTurn: () => ++turn,
			transitions,
			events,
			closeTurnMetrics,
			onFloorQuiet,
			onProviderError,
			onUnexpectedError,
			watch,
			unwatch,
			detail,
		};
	}

	it('speaks a submitted agent reply, transitions through speaking to listening, and closes metrics', async () => {
		const { coordinator, transitions, events, closeTurnMetrics, onFloorQuiet } = createHarness();

		const handled = await coordinator.submitAgentReply({
			agentSessionId: 'agent-1',
			tabId: 'tab-1',
			text: 'Tests passed.',
		});

		expect(handled).toBe(true);
		expect(transitions).toEqual(['speaking', 'listening']);
		expect(events.map((e) => e.type)).toEqual([
			'agent-reply',
			'speak-start',
			'speak-sentence',
			'speak-end',
			'listen-start',
		]);
		expect(closeTurnMetrics).toHaveBeenCalledTimes(1);
		expect(onFloorQuiet).toHaveBeenCalledTimes(1);
		expect(coordinator.getActiveUtteranceId()).toBeNull();
	});

	it('streams agent output chunks, records detail, and closes the stream on final', async () => {
		const { coordinator, watch, unwatch, events, detail } = createHarness();
		const recordSpy = vi.spyOn(detail, 'record');

		coordinator.beginStreaming(
			{
				agentSessionId: 'agent-1',
				agentName: 'Agent 1',
				tabId: 'tab-1',
				action: 'recall',
				promptSent: true,
			},
			1
		);
		expect(watch).toHaveBeenCalledWith({ agentSessionId: 'agent-1', tabId: 'tab-1' });
		expect(coordinator.getForegroundAgentSessionId()).toBe('agent-1');

		coordinator.pushAgentOutput({
			agentSessionId: 'agent-1',
			tabId: 'tab-1',
			text: 'First sentence.',
			kind: 'final',
		});

		await vi.waitFor(() => {
			expect(events.some((e) => e.type === 'speak-end')).toBe(true);
		});

		expect(unwatch).toHaveBeenCalledWith({ agentSessionId: 'agent-1', tabId: 'tab-1' });
		expect(coordinator.getForegroundAgentSessionId()).toBeNull();
		expect(events.some((e) => e.type === 'agent-reply')).toBe(true);
		expect(recordSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				agentSessionId: 'agent-1',
				tabId: 'tab-1',
				detail: 'First sentence.',
			})
		);
	});

	it('suppresses speak-end on cancel() teardown', async () => {
		let resolveSpeak: (() => void) | null = null;
		const slowTts = makeTts(async function* () {
			await new Promise<void>((resolve) => {
				resolveSpeak = resolve;
			});
		});
		const { coordinator, setState, events, unwatch } = createHarness({ tts: slowTts });

		coordinator.beginStreaming(
			{
				agentSessionId: 'agent-1',
				agentName: 'Agent 1',
				tabId: 'tab-1',
				action: 'recall',
				promptSent: true,
			},
			1
		);
		setState('speaking');
		const speakPromise = coordinator.speak('Working on it.', 1);

		coordinator.cancel();
		resolveSpeak?.();
		await speakPromise;

		expect(unwatch).toHaveBeenCalledTimes(1);
		expect(events.some((e) => e.type === 'speak-end')).toBe(false);
		expect(coordinator.getActiveUtteranceId()).toBeNull();
	});

	it('routes VoiceProviderError from TTS to onProviderError', async () => {
		const failingTts = makeTts(async function* () {
			throw new VoiceProviderError('Quota exceeded', { kind: 'quota', providerId: 'bad-tts' });
		});
		const { coordinator, onProviderError } = createHarness({ tts: failingTts });

		const handled = await coordinator.submitAgentReply({
			agentSessionId: 'agent-1',
			tabId: 'tab-1',
			text: 'Hello',
		});

		expect(handled).toBe(true);
		expect(onProviderError).toHaveBeenCalledWith(expect.any(VoiceProviderError), 'bad-tts');
	});

	describe('a reply that takes a while', () => {
		const RESULT = {
			agentSessionId: 'agent-1',
			agentName: 'Agent 1',
			tabId: 'tab-1',
			action: 'recall' as const,
			promptSent: true,
		};
		const output = (kind: 'text' | 'final' | 'waiting' | 'status', text: string) => ({
			agentSessionId: 'agent-1',
			tabId: 'tab-1',
			kind,
			text,
			ts: 1,
		});

		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		it('says it is still working and goes back to waiting for the same answer', async () => {
			const h = createHarness();
			const recordSpy = vi.spyOn(h.detail, 'record');
			h.coordinator.beginStreaming(RESULT, 1);

			h.coordinator.pushAgentOutput(output('waiting', 'It is still working on that one.'));
			expect(h.coordinator.isSpeakingAside()).toBe(false);
			await vi.advanceTimersByTimeAsync(0);

			expect(h.transitions).toEqual(['speaking', 'dispatching']);
			expect(h.events.find((e) => e.type === 'speak-start')?.body).toMatchObject({ aside: true });
			expect(h.events.find((e) => e.type === 'speak-end')?.body).toMatchObject({ replyOpen: true });
			expect(h.unwatch).not.toHaveBeenCalled();
			expect(h.closeTurnMetrics).not.toHaveBeenCalled();

			h.coordinator.pushAgentOutput(output('final', 'Done.'));
			await vi.advanceTimersByTimeAsync(0);
			expect(h.getState()).toBe('listening');
			// The notice is no part of the answer "tell me more" reads from.
			expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ detail: 'Done.' }));
		});

		it('stops holding the floor when the agent goes quiet mid-reply, once it has been heard', async () => {
			let playing = true;
			const h = createHarness({ isPlaybackActive: () => playing });
			h.coordinator.beginStreaming(RESULT, 1);
			h.coordinator.pushAgentOutput(output('text', 'Tests pass.'));

			await vi.advanceTimersByTimeAsync(REPLY_GAP_MS * 2);
			expect(h.getState()).toBe('speaking');

			playing = false;
			await vi.advanceTimersByTimeAsync(REPLY_GAP_MS);
			expect(h.getState()).toBe('dispatching');
		});

		it('takes the next request in a Conductor session and hands the answer over when it is done', async () => {
			const onReplyParked = vi.fn();
			const onParkedReply = vi.fn();
			const h = createHarness({ parksReplies: () => true, onReplyParked, onParkedReply });
			h.coordinator.beginStreaming(RESULT, 1);

			await vi.advanceTimersByTimeAsync(REPLY_HOLD_MS);
			expect(h.getState()).toBe('listening');
			expect(onReplyParked).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'tab-1' }));
			expect(h.unwatch).not.toHaveBeenCalled();

			h.bumpTurn();
			h.coordinator.pushAgentOutput(output('text', 'Tests pass.'));
			h.coordinator.pushAgentOutput(output('final', ''));
			await vi.advanceTimersByTimeAsync(0);

			expect(onParkedReply).toHaveBeenCalledWith({
				agentSessionId: 'agent-1',
				agentName: 'Agent 1',
				tabId: 'tab-1',
				spoken: 'Tests pass.',
				detail: 'Tests pass.',
			});
			expect(h.getState()).toBe('listening');
			expect(h.unwatch).toHaveBeenCalledTimes(1);
		});

		it('says who has the request, then goes on waiting, and parks as before', async () => {
			const markTimer = vi.fn();
			const h = createHarness({
				parksReplies: () => true,
				markTimer,
			});
			h.coordinator.beginStreaming(RESULT, 1, 'Agent 1 is on it.');
			await vi.advanceTimersByTimeAsync(0);

			expect(h.events.find((e) => e.type === 'speak-sentence')?.body).toMatchObject({
				text: 'Agent 1 is on it.',
			});
			// Nothing the agent said, so nothing in the transcript says it did.
			expect(h.events.some((e) => e.type === 'agent-reply')).toBe(false);
			expect(markTimer).toHaveBeenCalledWith('acknowledged');
			expect(markTimer).not.toHaveBeenCalledWith('firstSpokenSentence');
			expect(h.getState()).toBe('dispatching');
			expect(h.unwatch).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(REPLY_HOLD_MS);
			expect(h.getState()).toBe('listening');
			expect(h.closeTurnMetrics).toHaveBeenCalledTimes(1);
		});

		it('does not acknowledge a dispatch that already carries its answer', async () => {
			const h = createHarness();
			h.coordinator.beginStreaming({ ...RESULT, replyText: 'Done.' }, 1, 'Agent 1 is on it.');
			await vi.advanceTimersByTimeAsync(0);
			expect(h.events.some((e) => e.type === 'speak-start')).toBe(false);
		});

		it('reports a parked failure in its own words, never rewritten', async () => {
			const onParkedReply = vi.fn();
			const h = createHarness({ parksReplies: () => true, onParkedReply });
			h.coordinator.beginStreaming(RESULT, 1);
			await vi.advanceTimersByTimeAsync(REPLY_HOLD_MS);

			h.coordinator.pushAgentOutput(output('status', 'It hit an error: rate limited.'));
			h.coordinator.pushAgentOutput(output('final', ''));
			await vi.advanceTimersByTimeAsync(0);

			expect(onParkedReply).toHaveBeenCalledWith(
				expect.objectContaining({ spoken: 'It hit an error: rate limited.', failed: true })
			);
		});

		it('forgets a parked answer when the session ends', async () => {
			const onParkedReply = vi.fn();
			const h = createHarness({ parksReplies: () => true, onParkedReply });
			h.coordinator.beginStreaming(RESULT, 1);
			await vi.advanceTimersByTimeAsync(REPLY_HOLD_MS);

			h.coordinator.dropParked();
			h.coordinator.pushAgentOutput(output('final', 'Done.'));
			await vi.advanceTimersByTimeAsync(0);

			expect(h.unwatch).toHaveBeenCalledTimes(1);
			expect(onParkedReply).not.toHaveBeenCalled();
		});
	});
});
