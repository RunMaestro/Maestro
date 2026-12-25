/**
 * @file utterance-composer.test.ts
 *
 * The thing this component exists to stop: a pause mid-sentence becoming two
 * separate requests to an agent. Every test here is about where the boundary of
 * one thought is drawn, so they all run on fake timers - the boundary is a
 * duration, and asserting it against the wall clock would be a flaky way to
 * describe a deterministic rule.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	UtteranceComposer,
	type ComposedUtterance,
} from '../../../../main/acappella/speech/utterance-composer';

const SETTLE = 900;

function makeComposer(
	overrides: { settleMs?: number; maxHoldMs?: number; sendPhrases?: readonly string[] } = {}
) {
	const settled: ComposedUtterance[] = [];
	const composing: string[] = [];
	const composer = new UtteranceComposer({
		settleMs: overrides.settleMs ?? SETTLE,
		maxHoldMs: overrides.maxHoldMs ?? 30_000,
		sendPhrases: overrides.sendPhrases,
		onSettled: (utterance) => settled.push(utterance),
		onComposing: (text) => composing.push(text),
	});
	return { composer, settled, composing };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('UtteranceComposer', () => {
	it('joins fragments separated by a pause into one request', () => {
		// The bug, in one test: a person pausing to think used to produce two
		// dispatches, and the agent answered half a sentence.
		const { composer, settled } = makeComposer();

		composer.add('look at the auth module', 0.9);
		vi.advanceTimersByTime(SETTLE - 100);
		composer.add('and tell me why the refresh is failing', 0.8);
		vi.advanceTimersByTime(SETTLE);

		expect(settled).toHaveLength(1);
		expect(settled[0].text).toBe('look at the auth module and tell me why the refresh is failing');
		expect(settled[0].fragments).toBe(2);
	});

	it('reports how long a held thought waits and what sends it now', () => {
		// The HUD reads this to say "say 'go maestro' to send, or it sends in 30s",
		// so a held request never looks like a session that ignored you.
		const holds: Array<{ settlesInMs: number; sendPhrases: string[] }> = [];
		const composer = new UtteranceComposer({
			settleMs: 30_000,
			sendPhrases: ['go maestro'],
			onSettled: () => undefined,
			onComposing: (_text, hold) => holds.push(hold),
		});

		composer.add('what color is snow', 0.9);

		expect(holds).toEqual([{ settlesInMs: 30_000, sendPhrases: ['go maestro'] }]);
	});

	it('dispatches nothing while the user is still talking', () => {
		const { composer, settled } = makeComposer();

		composer.add('first', 1);
		vi.advanceTimersByTime(SETTLE - 1);

		expect(settled).toEqual([]);
	});

	it('settles a complete thought once the pause is long enough', () => {
		const { composer, settled } = makeComposer();

		composer.add('open the auth tab', 1);
		vi.advanceTimersByTime(SETTLE);

		expect(settled).toHaveLength(1);
		expect(settled[0].fragments).toBe(1);
	});

	it('reports the worst confidence of the parts, not the average', () => {
		// The whole thing is dispatched as one request, so it is only as reliable
		// as its most doubtful fragment; averaging lets a clear part vouch for a
		// mumbled one.
		const { composer, settled } = makeComposer();

		composer.add('clear part', 0.95);
		composer.add('mumbled part', 0.4);
		vi.advanceTimersByTime(SETTLE);

		expect(settled[0].confidence).toBe(0.4);
	});

	it('sums the spoken duration across fragments', () => {
		const { composer, settled } = makeComposer();

		composer.add('one', 1, 1_000);
		composer.add('two', 1, 500);
		vi.advanceTimersByTime(SETTLE);

		expect(settled[0].durationMs).toBe(1_500);
	});

	it('emits the growing text so the transcript does not blank mid-thought', () => {
		const { composer, composing } = makeComposer();

		composer.add('look at', 1);
		composer.add('the auth module', 1);

		expect(composing).toEqual(['look at', 'look at the auth module']);
	});

	it('ignores an empty final rather than restarting the clock for silence', () => {
		const { composer, settled, composing } = makeComposer();

		composer.add('   ', 1);
		vi.advanceTimersByTime(SETTLE);

		expect(settled).toEqual([]);
		expect(composing).toEqual([]);
	});

	it('dispatches on arrival when composing is switched off', () => {
		// settleMs 0 is the pre-composer behaviour, kept reachable for anyone who
		// wants the old snappiness back.
		const { composer, settled } = makeComposer({ settleMs: 0 });

		composer.add('go', 1);

		expect(settled).toHaveLength(1);
	});

	/**
	 * The spoken Enter key. A settle timer is a guess at when someone stopped
	 * talking; a phrase is them saying so, which is why the timer becomes a
	 * backstop rather than the mechanism once these exist.
	 */
	describe('a send phrase ends dictation immediately', () => {
		it('sends without waiting for the settle timer', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.add('fix the auth bug, go maestro', 1);

			// No timer advanced: the whole point is not waiting.
			expect(settled).toHaveLength(1);
			expect(settled[0].sentBy).toBe('go maestro');
		});

		it('strips the phrase, so the agent gets the request and not the signal', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.add('fix the auth bug, go maestro', 1);

			expect(settled[0].text).toBe('fix the auth bug');
		});

		it('sends everything buffered when the phrase is a turn of its own', () => {
			// The way it is actually said: you talk, you pause, then you say it.
			const { composer, settled } = makeComposer({
				settleMs: 30_000,
				sendPhrases: ["that's it"],
			});

			composer.add('look at the auth module', 1);
			composer.add('and say why the refresh fails', 1);
			composer.add("that's it", 1);

			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('look at the auth module and say why the refresh fails');
			expect(settled[0].fragments).toBe(2);
		});

		it('ignores the signal when there is no request to send', () => {
			// A send phrase with an empty buffer would otherwise dispatch an empty
			// prompt, which is worse than doing nothing.
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.add('go maestro', 1);

			expect(settled).toEqual([]);
			expect(composer.composing).toBe(false);
		});

		it('does not fire on a phrase said mid-sentence', () => {
			const { composer, settled } = makeComposer({
				settleMs: 30_000,
				sendPhrases: ["that's it"],
			});

			composer.add("that's it exactly, the auth module is the problem", 1);

			expect(settled).toEqual([]);
			expect(composer.composing).toBe(true);
		});

		it('leaves the timer as the backstop when nothing is said', () => {
			// Forgetting the phrase must not mean the request never goes.
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.add('fix the auth bug', 1);
			vi.advanceTimersByTime(30_000);

			expect(settled).toHaveLength(1);
			expect(settled[0].sentBy).toBeUndefined();
		});

		it('can be switched off entirely', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000, sendPhrases: [] });

			composer.add('fix the auth bug, go maestro', 1);

			expect(settled).toEqual([]);
		});
	});

	/**
	 * Letting go of a push-to-talk key. The recogniser is flushed at the same
	 * moment, and its final can land either side of the release, which is the
	 * entire reason this is not just "settle now".
	 */
	describe('a release gesture', () => {
		it('sends what is buffered without waiting for the timer', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });
			composer.add('fix the auth bug', 1);

			composer.armImmediateSettle();

			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('fix the auth bug');
			expect(settled[0].sentBy).toBe('release');
		});

		it('waits for a flushed tail that has not arrived yet', () => {
			// The failure this exists to prevent: settling only the current buffer
			// sends the sentence minus its last few words.
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.armImmediateSettle();
			expect(settled).toEqual([]);

			composer.add('the last few words', 1);

			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('the last few words');
		});

		it('includes the tail with what came before it', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });
			composer.add('look at the auth module', 1);

			// Buffer settles on the release, then the flushed tail arrives as its own
			// thought - the honest reading of words spoken after "I am done".
			composer.armImmediateSettle();
			composer.add('and the refresh path', 1);

			expect(settled.map((entry) => entry.text)).toEqual([
				'look at the auth module',
				'and the refresh path',
			]);
		});

		it('does nothing when nothing was ever said', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.armImmediateSettle();
			vi.advanceTimersByTime(60_000);

			expect(settled).toEqual([]);
		});

		it('is cleared by a cancel, so a closed floor cannot settle later', () => {
			const { composer, settled } = makeComposer({ settleMs: 30_000 });

			composer.armImmediateSettle();
			composer.cancel();
			composer.add('spoken into a dead session', 1);

			expect(settled).toEqual([]);
		});
	});

	describe('ending a thought by decree', () => {
		it('flush settles immediately', () => {
			const { composer, settled } = makeComposer();

			composer.add('half a sentence', 1);
			composer.flush();

			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('half a sentence');
		});

		it('flush reports what ended the thought', () => {
			const { composer, settled } = makeComposer();

			composer.add('half a sentence', 1);
			composer.flush('send it');

			expect(settled[0].sentBy).toBe('send it');
		});

		it('flush on an empty buffer dispatches nothing', () => {
			const { composer, settled } = makeComposer();

			composer.flush();

			expect(settled).toEqual([]);
		});

		it('cancel drops the thought and the timer with it', () => {
			// The floor closing must not leave a fragment to be dispatched into a
			// session nobody is in.
			const { composer, settled } = makeComposer();

			composer.add('abandoned', 1);
			composer.cancel();
			vi.advanceTimersByTime(SETTLE * 5);

			expect(settled).toEqual([]);
			expect(composer.composing).toBe(false);
		});
	});

	it('stops holding at the cap, so a noisy room cannot wait forever', () => {
		// The backstop, not a normal path: fragments arriving faster than the settle
		// window would otherwise never let the thought finish.
		const { composer, settled } = makeComposer({ maxHoldMs: 3_000 });

		for (let elapsed = 0; elapsed < 5_000; elapsed += 300) {
			composer.add('noise', 1);
			vi.advanceTimersByTime(300);
		}

		expect(settled.length).toBeGreaterThan(0);
	});

	it('never lets the cap undercut the wait it is backstopping', () => {
		// A 30 s hold under a 30 s cap fires the cap first and splits the thought,
		// because the cap starts on the first fragment while the settle restarts on
		// every one.
		const { composer, settled } = makeComposer({ settleMs: 30_000, maxHoldMs: 30_000 });

		composer.add('still talking', 1);
		vi.advanceTimersByTime(29_000);
		composer.add('and still going', 1);
		vi.advanceTimersByTime(29_000);

		expect(settled).toEqual([]);
		expect(composer.composing).toBe(true);
	});

	it('does not restart the cap on every fragment', () => {
		// Restarting it would make the backstop unreachable in exactly the case it
		// exists for - continuous fragments. Gaps are shorter than the settle, so
		// the settle keeps restarting and only the cap can end this.
		const { composer, settled } = makeComposer({ settleMs: 200, maxHoldMs: 800 });

		for (let i = 0; i < 6; i += 1) {
			composer.add('still going', 1);
			vi.advanceTimersByTime(150);
		}

		expect(settled).toHaveLength(1);
		expect(settled[0].fragments).toBeGreaterThan(1);
	});

	it('starts a fresh thought after one settles', () => {
		const { composer, settled } = makeComposer();

		composer.add('first thought', 1);
		vi.advanceTimersByTime(SETTLE);
		composer.add('second thought', 1);
		vi.advanceTimersByTime(SETTLE);

		expect(settled.map((entry) => entry.text)).toEqual(['first thought', 'second thought']);
	});

	it('dispose stops it settling anything afterwards', () => {
		const { composer, settled } = makeComposer();

		composer.add('pending', 1);
		composer.dispose();
		composer.add('more', 1);
		vi.advanceTimersByTime(SETTLE * 5);

		expect(settled).toEqual([]);
	});
	describe('a live configuration', () => {
		it('applies a changed wait to the next fragment, not the next composer', () => {
			// The composer outlives every session of the service that owns it, so a
			// wait copied at construction is the wait the app launched with forever.
			// The HUD's wait picker only works because this is read per fragment.
			let settleMs = 900;
			const settled: ComposedUtterance[] = [];
			const composer = new UtteranceComposer({
				getConfig: () => ({ settleMs }),
				onSettled: (utterance) => settled.push(utterance),
			});

			composer.add('first request', 0.9);
			vi.advanceTimersByTime(900);
			expect(settled).toHaveLength(1);

			settleMs = 5000;
			composer.add('second request', 0.9);
			vi.advanceTimersByTime(4900);
			expect(settled).toHaveLength(1);
			vi.advanceTimersByTime(100);
			expect(settled).toHaveLength(2);
		});

		it('reports the live wait to the HUD', () => {
			const holds: number[] = [];
			const composer = new UtteranceComposer({
				getConfig: () => ({ settleMs: 10_000 }),
				onSettled: () => undefined,
				onComposing: (_text, hold) => {
					if (hold) holds.push(hold.settlesInMs);
				},
			});

			composer.add('hold this', 0.9);

			expect(holds).toEqual([10_000]);
		});

		it('lets the getter win over the static value it was built with', () => {
			const { settled } = (() => {
				const settled: ComposedUtterance[] = [];
				const composer = new UtteranceComposer({
					settleMs: 30_000,
					getConfig: () => ({ settleMs: 0 }),
					onSettled: (utterance) => settled.push(utterance),
				});
				composer.add('send on arrival', 0.9);
				return { settled };
			})();

			expect(settled.map((u) => u.text)).toEqual(['send on arrival']);
		});
	});

	describe('a push-to-talk hold', () => {
		it('sends nothing on a pause while the control is still down', () => {
			// The failure this prevents: a breath mid-sentence endpoints the
			// recogniser, the settle timer fires, and half a request is dispatched
			// while the user is still holding the button to finish it.
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(60_000);

			expect(settled).toEqual([]);
			expect(composer.pending).toBe('look at the auth module');
		});

		it('sends the whole thought on release', () => {
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(5000);
			composer.add('and tell me why the refresh fails', 0.8);
			composer.armImmediateSettle();

			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('look at the auth module and tell me why the refresh fails');
			expect(settled[0].sentBy).toBe('release');
		});

		it('reports the growing text with no countdown, because nothing is counting down', () => {
			const holds: unknown[] = [];
			const composer = new UtteranceComposer({
				settleMs: 900,
				onSettled: () => undefined,
				onComposing: (_text, hold) => holds.push(hold),
			});

			composer.holdOpen();
			composer.add('still talking', 0.9);

			expect(holds).toEqual([null]);
		});

		it('still honours a send phrase said while holding', () => {
			const { composer, settled } = makeComposer({ settleMs: 900, sendPhrases: ['send it'] });

			composer.holdOpen();
			composer.add('fix the auth bug, send it', 0.9);

			expect(settled.map((u) => u.text)).toEqual(['fix the auth bug']);
		});

		it('disarms a release left over from the last hold', () => {
			// A release that found nothing in flight leaves the next fragment armed to
			// settle on arrival. Carried into the next hold, it would end the new
			// sentence at its first pause.
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.armImmediateSettle();

			composer.holdOpen();
			composer.add('first half', 0.9);
			expect(settled).toEqual([]);

			composer.add('second half', 0.9);
			composer.armImmediateSettle();
			expect(settled.map((u) => u.text)).toEqual(['first half second half']);
		});

		it('goes back to the settle timer once the hold is over', () => {
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.add('held', 0.9);
			composer.armImmediateSettle();
			expect(settled).toHaveLength(1);

			// The tail flag from that release settles the next fragment on arrival,
			// as it always has; the one after it is back on the clock.
			composer.add('tail', 0.9);
			expect(settled).toHaveLength(2);
			composer.add('hands-free again', 0.9);
			expect(settled).toHaveLength(2);
			vi.advanceTimersByTime(900);
			expect(settled).toHaveLength(3);
		});

		it('is ended by a cancel', () => {
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.cancel();
			composer.add('after the cancel', 0.9);
			vi.advanceTimersByTime(900);

			expect(settled.map((u) => u.text)).toEqual(['after the cancel']);
		});

		it('outlives a take-back: the control is still down', () => {
			const { composer, settled } = makeComposer({ settleMs: 900 });

			composer.holdOpen();
			composer.add('look at the auth module', 0.9);
			composer.drop();
			expect(composer.pending).toBe('');
			expect(composer.holdingOpen).toBe(true);

			// What is said next still waits for the release, not for a pause.
			composer.add('look at the billing module', 0.9);
			vi.advanceTimersByTime(60_000);
			expect(settled).toEqual([]);
			composer.armImmediateSettle();
			expect(settled.map((u) => u.text)).toEqual(['look at the billing module']);
		});

		it('says it is held from the press until the release or a cancel', () => {
			// The early look reads this: a sentence is not over while the key is down.
			const { composer } = makeComposer();
			expect(composer.holdingOpen).toBe(false);

			composer.holdOpen();
			expect(composer.holdingOpen).toBe(true);
			composer.armImmediateSettle();
			expect(composer.holdingOpen).toBe(false);

			composer.holdOpen();
			composer.cancel();
			expect(composer.holdingOpen).toBe(false);
		});
	});

	describe('reading words before they arrive', () => {
		it('reads a fragment the way add would take it, without taking it', () => {
			const { composer, settled } = makeComposer({ sendPhrases: ['send it'] });

			expect(composer.fragmentText('  next tab  ')).toBe('next tab');
			expect(composer.fragmentText('fix the auth bug, send it')).toBe('fix the auth bug');
			expect(composer.fragmentText('send it')).toBe('');

			expect(composer.composing).toBe(false);
			vi.advanceTimersByTime(SETTLE);
			expect(settled).toEqual([]);
		});

		it('reads with the live send phrases', () => {
			let sendPhrases = ['send it'];
			const composer = new UtteranceComposer({
				getConfig: () => ({ sendPhrases }),
				onSettled: () => undefined,
			});

			sendPhrases = ['go maestro'];

			expect(composer.fragmentText('next tab go maestro')).toBe('next tab');
			expect(composer.fragmentText('next tab send it')).toBe('next tab send it');
		});
	});

	describe('a thought that is a whole command', () => {
		/** Commands the predicate recognises: stands in for the Operator matcher. */
		const COMMANDS = new Set(['next unread', 'open settings']);

		function makeCommandComposer() {
			const settled: ComposedUtterance[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				onSettled: (utterance) => settled.push(utterance),
				completesThought: (pending) => COMMANDS.has(pending),
			});
			return { composer, settled };
		}

		it('sends a standalone command on arrival instead of waiting out the window', () => {
			// Rapid fire: three commands, three sends, and no settle window between.
			const { composer, settled } = makeCommandComposer();

			composer.add('next unread', 0.9);
			composer.add('next unread', 0.9);
			composer.add('open settings', 0.9);

			expect(settled.map((u) => [u.text, u.sentBy])).toEqual([
				['next unread', 'command'],
				['next unread', 'command'],
				['open settings', 'command'],
			]);
			// Nothing left counting down to send a second copy.
			vi.advanceTimersByTime(SETTLE * 2);
			expect(settled).toHaveLength(3);
		});

		it('still waits when the command words are only the end of a longer thought', () => {
			// Asked of the whole buffer: "tell backend" + "next unread" is a request.
			const { composer, settled } = makeCommandComposer();

			composer.add('tell backend', 0.9);
			composer.add('next unread', 0.9);
			expect(settled).toEqual([]);

			vi.advanceTimersByTime(SETTLE);
			expect(settled).toHaveLength(1);
			expect(settled[0].text).toBe('tell backend next unread');
			expect(settled[0].sentBy).toBeUndefined();
		});

		it('waits for the release while a push-to-talk control is down', () => {
			const { composer, settled } = makeCommandComposer();

			composer.holdOpen();
			composer.add('next unread', 0.9);
			vi.advanceTimersByTime(SETTLE * 2);
			expect(settled).toEqual([]);

			composer.armImmediateSettle();
			expect(settled.map((u) => u.sentBy)).toEqual(['release']);
		});
	});

	describe('a wait that follows the sentence', () => {
		// The caller's answer for the pending text decides the wait. A table of
		// waits by the words they end on, so each test reads as "this text, this wait".
		function makeAdaptive(
			waits: Record<string, number>,
			overrides: { maxHoldMs?: number; completesThought?: (pending: string) => boolean } = {}
		) {
			const settled: ComposedUtterance[] = [];
			const holds: number[] = [];
			const asked: string[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				maxHoldMs: overrides.maxHoldMs ?? 30_000,
				sendPhrases: ['go maestro'],
				onSettled: (utterance) => settled.push(utterance),
				onComposing: (_text, hold) => {
					if (hold) holds.push(hold.settlesInMs);
				},
				completesThought: overrides.completesThought,
				settleMsFor: (pending) => {
					asked.push(pending);
					return waits[pending] ?? SETTLE;
				},
			});
			return { composer, settled, holds, asked };
		}

		it('asks for the wait of the whole buffer at every fragment and runs it', () => {
			const { composer, settled, holds, asked } = makeAdaptive({
				'look at the auth module and': 2250,
				'look at the auth module and tell me why': 900,
			});

			composer.add('look at the auth module and', 0.9);
			// Past the base wait: an unfinished sentence is still being held.
			vi.advanceTimersByTime(SETTLE + 500);
			expect(settled).toHaveLength(0);

			composer.add('tell me why', 0.9);
			expect(asked).toEqual([
				'look at the auth module and',
				'look at the auth module and tell me why',
			]);
			vi.advanceTimersByTime(SETTLE - 1);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['look at the auth module and tell me why']);
			// The HUD counts down to the wait the timer runs, not the base one.
			expect(holds).toEqual([2250, 900]);
		});

		it('settles sooner when the answer is shorter than the base wait', () => {
			const { composer, settled } = makeAdaptive({ "fix the build that's it": 360 });

			composer.add("fix the build that's it", 0.9);
			vi.advanceTimersByTime(360);
			expect(settled.map((u) => u.text)).toEqual(["fix the build that's it"]);
		});

		it('uses the configured wait when the answer is not a usable number', () => {
			const { composer, settled } = makeAdaptive({ 'fix the build': Number.NaN });

			composer.add('fix the build', 0.9);
			vi.advanceTimersByTime(SETTLE - 1);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled).toHaveLength(1);
		});

		it('lets a send phrase send at once, without asking for a wait', () => {
			const { composer, settled, asked } = makeAdaptive({});

			composer.add('fix the build and go maestro', 0.9);
			expect(asked).toEqual([]);
			expect(settled.map((u) => [u.text, u.sentBy])).toEqual([['fix the build and', 'go maestro']]);
		});

		it('lets a whole command settle at once, without asking for a wait', () => {
			const { composer, settled, asked } = makeAdaptive(
				{},
				{ completesThought: (pending) => pending === 'next tab' }
			);

			composer.add('next tab', 0.9);
			expect(asked).toEqual([]);
			expect(settled.map((u) => u.sentBy)).toEqual(['command']);
		});

		it('still ends the thought at the hold cap, however long the answer', () => {
			const { composer, settled } = makeAdaptive(
				{ and: 10_000, 'and and': 10_000 },
				{ maxHoldMs: 4000 }
			);

			composer.add('and', 0.9);
			vi.advanceTimersByTime(3000);
			composer.add('and', 0.9);
			vi.advanceTimersByTime(999);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['and and']);
		});

		it('never asks while a push-to-talk control is down', () => {
			const { composer, asked } = makeAdaptive({});

			composer.holdOpen();
			composer.add('look at the auth module and', 0.9);
			expect(asked).toEqual([]);
		});
	});

	describe('a wait moved after the fragment landed', () => {
		function makeRetimable(overrides: { maxHoldMs?: number } = {}) {
			const settled: ComposedUtterance[] = [];
			const holds: number[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				maxHoldMs: overrides.maxHoldMs ?? 30_000,
				onSettled: (utterance) => settled.push(utterance),
				onComposing: (_text, hold) => {
					if (hold) holds.push(hold.settlesInMs);
				},
			});
			return { composer, settled, holds };
		}

		it('moves the settle moment, measured from the fragment, and tells the HUD', () => {
			const { composer, settled, holds } = makeRetimable();

			composer.add('run the whole test suite', 0.9);
			vi.advanceTimersByTime(200);
			expect(composer.retime(360, 'run the whole test suite')).toBe(true);
			expect(holds).toEqual([SETTLE, 160]);
			vi.advanceTimersByTime(159);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['run the whole test suite']);
		});

		it('stretches the wait too', () => {
			const { composer, settled } = makeRetimable();

			composer.add('open the file called notes', 0.9);
			composer.retime(2250, 'open the file called notes');
			vi.advanceTimersByTime(2249);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled).toHaveLength(1);
		});

		it('settles at once when the moved moment has already passed', () => {
			const { composer, settled } = makeRetimable();

			composer.add('run the whole test suite', 0.9);
			vi.advanceTimersByTime(500);
			expect(composer.retime(360, 'run the whole test suite')).toBe(true);
			expect(settled.map((u) => u.text)).toEqual(['run the whole test suite']);
		});

		it('is void once another fragment has arrived', () => {
			const { composer, settled } = makeRetimable();

			composer.add('run the whole test suite', 0.9);
			composer.add('on staging', 0.9);
			expect(composer.retime(0, 'run the whole test suite')).toBe(false);
			vi.advanceTimersByTime(SETTLE - 1);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['run the whole test suite on staging']);
		});

		it('is void once the thought has settled, and while a push-to-talk control is down', () => {
			const { composer, settled } = makeRetimable();

			composer.add('run the whole test suite', 0.9);
			vi.advanceTimersByTime(SETTLE);
			expect(composer.retime(100, 'run the whole test suite')).toBe(false);

			composer.holdOpen();
			composer.add('run the whole test suite', 0.9);
			expect(composer.retime(0, 'run the whole test suite')).toBe(false);
			expect(settled).toHaveLength(1);
		});

		it('still ends the thought at the hold cap', () => {
			// The cap is floored at four settle waits, so 4000 is the lowest it goes here.
			const { composer, settled } = makeRetimable({ maxHoldMs: 4000 });

			composer.add('run the whole test suite', 0.9);
			composer.retime(10_000, 'run the whole test suite');
			vi.advanceTimersByTime(3999);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled).toHaveLength(1);
		});
	});

	describe('a wait re-armed from now', () => {
		function makeRearmable(overrides: { maxHoldMs?: number } = {}) {
			const settled: ComposedUtterance[] = [];
			const holds: number[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				maxHoldMs: overrides.maxHoldMs ?? 30_000,
				onSettled: (utterance) => settled.push(utterance),
				onComposing: (_text, hold) => {
					if (hold) holds.push(hold.settlesInMs);
				},
			});
			return { composer, settled, holds };
		}

		it('restarts the clock at the new wait from the moment it is asked, and tells the HUD', () => {
			const { composer, settled, holds } = makeRearmable();

			composer.add('rename the helper', 0.9);
			vi.advanceTimersByTime(800);
			expect(composer.rearm(2250)).toBe(true);
			expect(holds).toEqual([SETTLE, 2250]);
			vi.advanceTimersByTime(2249);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['rename the helper']);
		});

		it('does nothing with nothing pending, or while a push-to-talk control is down', () => {
			const { composer, settled } = makeRearmable();

			expect(composer.rearm(2250)).toBe(false);
			composer.holdOpen();
			composer.add('rename the helper', 0.9);
			expect(composer.rearm(2250)).toBe(false);
			expect(settled).toHaveLength(0);
		});

		it('still ends the thought at the hold cap', () => {
			const { composer, settled } = makeRearmable({ maxHoldMs: 4000 });

			composer.add('rename the helper', 0.9);
			vi.advanceTimersByTime(800);
			// Re-armed to settle at 4300 ms; the cap ends it at 4000.
			composer.rearm(3500);
			vi.advanceTimersByTime(3199);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled).toHaveLength(1);
		});
	});

	describe('a sound while a thought waits', () => {
		function makeListening(overrides: { maxHoldMs?: number; minSettleMs?: number } = {}) {
			const settled: ComposedUtterance[] = [];
			const holds: Array<number | null> = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				maxHoldMs: overrides.maxHoldMs ?? 30_000,
				minSettleMs:
					overrides.minSettleMs === undefined ? undefined : () => overrides.minSettleMs ?? 0,
				onSettled: (utterance) => settled.push(utterance),
				onComposing: (_text, hold) => holds.push(hold ? hold.settlesInMs : null),
			});
			return { composer, settled, holds };
		}

		it('stops the countdown while the microphone hears sound, and tells the HUD', () => {
			// The bug: the clock ran on through the start of the next sentence and
			// sent the first half while the user was still talking.
			const { composer, settled, holds } = makeListening();

			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(SETTLE - 100);
			composer.noteSpeech(true);
			vi.advanceTimersByTime(SETTLE * 5);

			expect(settled).toHaveLength(0);
			expect(holds).toEqual([SETTLE, null]);
		});

		it('restarts the FULL wait once the sound stops, even with no words in it', () => {
			// A "hmm" is the speaker asking for more time: it produces no final, so
			// the quiet that follows is what has to restart the clock.
			const { composer, settled, holds } = makeListening();

			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(SETTLE - 100);
			composer.noteSpeech(true);
			vi.advanceTimersByTime(2000);
			composer.noteSpeech(false);

			expect(holds).toEqual([SETTLE, null, SETTLE]);
			vi.advanceTimersByTime(SETTLE - 1);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled.map((u) => u.text)).toEqual(['look at the auth module']);
		});

		it('holds a fragment that lands while the sound goes on until the sound stops', () => {
			const { composer, settled } = makeListening();

			composer.noteSpeech(true);
			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(SETTLE * 3);
			expect(settled).toHaveLength(0);

			composer.noteSpeech(false);
			vi.advanceTimersByTime(SETTLE);
			expect(settled).toHaveLength(1);
		});

		it('still ends the thought at the hold cap, so a noisy room cannot wait forever', () => {
			const { composer, settled } = makeListening({ maxHoldMs: 4000 });

			composer.add('look at the auth module', 0.9);
			composer.noteSpeech(true);
			vi.advanceTimersByTime(4000);

			expect(settled).toHaveLength(1);
		});

		it('leaves a push-to-talk thought alone: its release ends it', () => {
			const { composer, settled, holds } = makeListening();

			composer.holdOpen();
			composer.add('look at the auth module', 0.9);
			composer.noteSpeech(true);
			composer.noteSpeech(false);
			vi.advanceTimersByTime(SETTLE * 5);

			expect(settled).toHaveLength(0);
			expect(holds).toEqual([null]);
		});

		it('forgets the sound when the thought is cancelled, so the next one counts down', () => {
			// A session that ends mid-sound sends no "stopped".
			const { composer, settled } = makeListening();

			composer.noteSpeech(true);
			composer.cancel();
			composer.add('look at the auth module', 0.9);
			vi.advanceTimersByTime(SETTLE);

			expect(settled).toHaveLength(1);
		});
	});

	describe('a floor under the wait', () => {
		const FLOOR = 3000;

		function makeFloored() {
			const settled: ComposedUtterance[] = [];
			const holds: number[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				minSettleMs: () => FLOOR,
				onSettled: (utterance) => settled.push(utterance),
				onComposing: (_text, hold) => {
					if (hold) holds.push(hold.settlesInMs);
				},
			});
			return { composer, settled, holds };
		}

		it('lifts a shorter wait to the floor, and the HUD counts down the floor', () => {
			const { composer, settled, holds } = makeFloored();

			composer.add('look at the auth module', 0.9);

			expect(holds).toEqual([FLOOR]);
			vi.advanceTimersByTime(FLOOR - 1);
			expect(settled).toHaveLength(0);
			vi.advanceTimersByTime(1);
			expect(settled).toHaveLength(1);
		});

		it('is not undercut by a wait moved after the fragment landed', () => {
			const { composer, settled } = makeFloored();

			composer.add('look at the auth module', 0.9);
			composer.retime(100, 'look at the auth module');
			vi.advanceTimersByTime(FLOOR - 1);

			expect(settled).toHaveLength(0);
		});

		it('still lets a send phrase send at once', () => {
			const settled: ComposedUtterance[] = [];
			const composer = new UtteranceComposer({
				settleMs: SETTLE,
				sendPhrases: ['send it'],
				minSettleMs: () => FLOOR,
				onSettled: (utterance) => settled.push(utterance),
			});

			composer.add('look at the auth module send it', 0.9);

			expect(settled.map((u) => u.text)).toEqual(['look at the auth module']);
		});
	});
});
