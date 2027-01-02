/**
 * @file tab-mode-lines.test.ts
 *
 * Tab mode at speed: land on a tab, say the next step, move on at once, repeat.
 * Every line belongs to the tab it was started on, is delivered there once, and
 * nothing said on the way is lost or waited for.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	VoiceDispatchBusyError,
	VoiceDispatchError,
	VoiceSessionService,
	type AgentReplyStream,
	type VoiceSessionServiceOptions,
} from '../../../../main/acappella/voice-session-service';
import type { RosterAgent, VoiceEvent, VoiceScope } from '../../../../shared/acappella/protocol';
import type { SttCallbacks, VoiceProviderTrio } from '../../../../shared/acappella/providers';
import { routeTargetSessionId } from '../../../../shared/acappella/route-decision';

const TABS = { auth: 'Auth', docs: 'Docs', search: 'Search' };
type TabId = keyof typeof TABS;

function tabScope(tabId: TabId): VoiceScope {
	return { kind: 'agent', sessionId: `agent-${tabId}`, tabId };
}

/** One agent per tab, so a busy tab holds back nobody else's. */
function roster(): RosterAgent[] {
	return Object.entries(TABS).map(([id, name]) => ({
		sessionId: `agent-${id}`,
		name: `${name} agent`,
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [{ id, name, lastActiveAt: 1 }],
	}));
}

function gate(): { promise: Promise<void>; open: () => void } {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

function makeRoom(options: Partial<VoiceSessionServiceOptions> = {}) {
	let callbacks: SttCallbacks | null = null;
	const providers = {
		stt: {
			id: 'room-stt',
			label: 'Room',
			tier: 'mock',
			sampleRate: 16_000,
			acceptsAudio: true,
			start: async (next: SttCallbacks) => {
				callbacks = next;
			},
			feed: () => {},
			flush: async () => {},
			stop: async () => {},
			discard: vi.fn(),
		},
		tts: {
			id: 'room-tts',
			label: 'Room',
			tier: 'mock',
			async *speak(text: string, { utteranceId }: { utteranceId: string }) {
				yield { utteranceId, index: 0, text, format: 'none' as const, audio: null };
			},
			cancel: () => {},
		},
		brain: {
			id: 'room-brain',
			label: 'Room',
			tier: 'mock',
			route: async () => {
				throw new Error('Tab mode asks no Brain');
			},
			converse: async (text: string) => text,
		},
	} as unknown as VoiceProviderTrio;

	const delivered: string[] = [];
	const busy = new Set<string>();
	const broken = new Set<string>();
	const watch = vi.fn();
	const agentReplyStream = { watch, unwatch: vi.fn() } as unknown as AgentReplyStream;

	const service = new VoiceSessionService({
		providers,
		getRoster: () => roster(),
		bargeInGuardMs: 0,
		agentReplyStream,
		isDispatchTargetBusy: ({ tabId }) => busy.has(tabId),
		executeRoute: async (decision) => {
			const tabId = decision.tabId as TabId;
			const agentSessionId = routeTargetSessionId(decision.target)!;
			if (busy.has(tabId)) throw new VoiceDispatchBusyError(agentSessionId, tabId);
			if (broken.has(tabId)) throw new VoiceDispatchError('The agent is not running.');
			delivered.push(`${tabId}: ${decision.prompt}`);
			return {
				agentSessionId,
				agentName: `${TABS[tabId]} agent`,
				tabId,
				tabName: TABS[tabId],
				action: 'recalled',
				promptSent: true,
			};
		},
		...options,
	});
	const events: VoiceEvent[] = [];
	service.subscribe((event) => events.push(event));

	const startTalking = () => service.noteSpeechStart();
	const stopTalking = () => service.noteSpeechEnd('silence');
	/** The recogniser is done with the oldest utterance that ended. */
	const transcribed = (text: string) => {
		if (text) callbacks?.onFinal(text, 0.9, 500);
		service.noteUtteranceSettled();
	};

	return {
		service,
		events,
		delivered,
		busy,
		broken,
		watch,
		discard: providers.stt.discard,
		startTalking,
		stopTalking,
		transcribed,
		partial: (text: string) => callbacks?.onPartial(text, 0.5),
		say: (text: string) => {
			startTalking();
			stopTalking();
			transcribed(text);
		},
		/** The tab in front changes, and the session follows it. */
		moveTo: (tabId: TabId) => service.setScope(tabScope(tabId)),
		start: (tabId: TabId) => service.startSession({ scope: tabScope(tabId) }),
		spoken: () =>
			events.flatMap((event) => (event.type === 'speak-sentence' ? [event.text] : [])).join(' '),
	};
}

/** Let promises run without moving the clock, so nothing waits out a timer. */
const soon = () => vi.advanceTimersByTimeAsync(0);

describe('Tab mode at speed', () => {
	let room: ReturnType<typeof makeRoom>;

	beforeEach(() => vi.useFakeTimers());
	afterEach(async () => {
		await room.service.dispose();
		vi.useRealTimers();
	});

	describe('a line belongs to the tab it was started on', () => {
		it('goes there after a move inside the wait', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			room.moveTo('docs');
			await vi.advanceTimersByTimeAsync(3000);

			expect(room.delivered).toEqual(['auth: run the tests']);
		});

		it('goes there after a move before the words are transcribed', async () => {
			room = makeRoom();
			await room.start('auth');
			room.startTalking();
			room.stopTalking();
			room.moveTo('docs');
			room.transcribed('run the tests');
			await vi.advanceTimersByTimeAsync(3000);

			expect(room.delivered).toEqual(['auth: run the tests']);
		});
	});

	describe('moving on is the send', () => {
		it('sends the held thought at once', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			await soon();
			expect(room.delivered).toEqual([]);

			room.moveTo('docs');
			await soon();
			expect(room.delivered).toEqual(['auth: run the tests']);
		});

		it('never joins words said on two tabs', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			room.moveTo('docs');
			room.say('fix the links');
			await vi.advanceTimersByTimeAsync(3000);

			expect(room.delivered).toEqual(['auth: run the tests', 'docs: fix the links']);
		});

		it('finishes the sentence he is still saying for the first tab', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			room.startTalking();
			room.moveTo('docs');
			await soon();
			expect(room.delivered).toEqual([]);

			room.stopTalking();
			room.transcribed('and push it');
			await soon();
			expect(room.delivered).toEqual(['auth: run the tests and push it']);
		});

		it('sends what it holds when the sound he was making had no words', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			room.startTalking();
			room.moveTo('docs');
			room.stopTalking();
			room.transcribed('');
			await soon();

			expect(room.delivered).toEqual(['auth: run the tests']);
		});
	});

	it('says on screen which tab the words go to, once he has left it', async () => {
		room = makeRoom();
		await room.start('auth');
		const shown = () => room.events.filter((e) => e.type === 'partial-transcript').at(-1);

		room.startTalking();
		room.partial('run the');
		expect(shown()).not.toHaveProperty('scope');
		room.moveTo('docs');
		room.partial('run the tests');
		expect(shown()).toMatchObject({ scope: tabScope('auth') });
	});

	describe('a line is never lost', () => {
		it('holds one that arrives while the last is being cleaned up, then sends it to its tab', async () => {
			const cleaned = gate();
			let first = true;
			room = makeRoom({
				getVocabulary: () => ['Auth'],
				refineTranscript: async (text) => {
					if (first) await cleaned.promise;
					first = false;
					return text;
				},
			});
			await room.start('auth');
			room.say('run the tests');
			room.moveTo('docs');
			await soon();
			expect(room.service.getState()).toBe('transcribing');
			room.say('fix the links');
			room.moveTo('search');

			cleaned.open();
			await vi.advanceTimersByTimeAsync(3000);
			expect(room.delivered).toEqual(['auth: run the tests', 'docs: fix the links']);
		});

		it('keeps the microphone through a turn, so the next line is heard whole', async () => {
			const delivering = gate();
			room = makeRoom({
				executeRoute: async () => {
					await delivering.promise;
					throw new VoiceDispatchError('late');
				},
			});
			await room.start('auth');
			room.say('run the tests');
			room.moveTo('docs');
			await soon();
			expect(room.service.getState()).toBe('dispatching');

			expect(room.service.keepsListening()).toBe(true);
			delivering.open();
			await soon();
		});

		it('keeps the line he is saying when the busy hold would shut the microphone', async () => {
			let working = false;
			room = makeRoom({ getHoldWhileBusy: () => true, isScopeBusy: () => working });
			await room.start('auth');
			room.say('run the tests');
			working = true;
			room.moveTo('docs');
			await vi.advanceTimersByTimeAsync(3000);

			expect(room.delivered).toEqual(['auth: run the tests']);
			expect(room.discard).not.toHaveBeenCalled();
		});
	});

	describe('nothing waits for an answer', () => {
		it('takes the next line as soon as the last is sent, and reads nothing from the tab he left', async () => {
			room = makeRoom({ getHoldWhileBusy: () => true });
			await room.start('auth');
			room.say('run the tests');
			room.moveTo('docs');
			await soon();

			expect(room.service.getState()).toBe('listening');
			expect(room.watch).not.toHaveBeenCalled();
			expect(room.events.some((e) => e.type === 'listen-gate' && e.paused)).toBe(false);
		});

		it('stops waiting when he leaves after the line went', async () => {
			room = makeRoom({ getHoldWhileBusy: () => true });
			await room.start('auth');
			room.say('run the tests');
			await vi.advanceTimersByTimeAsync(3000);
			expect(room.service.getState()).toBe('dispatching');

			room.moveTo('docs');
			expect(room.service.getState()).toBe('listening');
			room.service.pushAgentOutput({
				agentSessionId: 'agent-auth',
				tabId: 'auth',
				kind: 'final',
				text: 'All green.',
			});
			await vi.advanceTimersByTimeAsync(3000);
			expect(room.spoken()).toBe('');
		});

		it('stops reading an answer when he leaves its tab', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			await vi.advanceTimersByTimeAsync(3000);
			room.service.pushAgentOutput({
				agentSessionId: 'agent-auth',
				tabId: 'auth',
				kind: 'text',
				text: 'The first suite is green.',
			});
			await vi.advanceTimersByTimeAsync(10);
			expect(room.service.getState()).toBe('speaking');

			room.moveTo('docs');
			expect(room.service.getState()).toBe('listening');
		});

		it('takes another line for the same tab without waiting for its answer', async () => {
			room = makeRoom();
			await room.start('auth');
			room.say('run the tests');
			await vi.advanceTimersByTimeAsync(3000);
			room.say('and then push it');
			await vi.advanceTimersByTimeAsync(3000);

			expect(room.delivered).toEqual(['auth: run the tests', 'auth: and then push it']);
		});

		it('says which tab did not get its line, and goes on', async () => {
			room = makeRoom();
			await room.start('auth');
			room.broken.add('auth');
			room.say('run the tests');
			room.moveTo('docs');
			room.say('fix the links');
			await vi.advanceTimersByTimeAsync(10_000);

			expect(room.delivered).toEqual(['docs: fix the links']);
			expect(room.spoken()).toContain('Auth did not get your message');
			expect(room.events.some((event) => event.type === 'session-error')).toBe(false);
			expect(room.service.getState()).not.toBe('error');
		});
	});

	it('lands one line in each of three tabs, once and in order, with one of them busy', async () => {
		room = makeRoom({ getHoldWhileBusy: () => true, isScopeBusy: () => false });
		await room.start('auth');
		room.busy.add('auth');

		room.say('run the tests');
		room.moveTo('docs');
		room.say('fix the links');
		room.moveTo('search');
		room.say('index the wiki');
		await vi.advanceTimersByTimeAsync(5000);
		expect(room.delivered).toEqual(['docs: fix the links', 'search: index the wiki']);

		room.busy.delete('auth');
		room.moveTo('docs');
		await vi.advanceTimersByTimeAsync(5000);
		expect(room.delivered).toEqual([
			'docs: fix the links',
			'search: index the wiki',
			'auth: run the tests',
		]);
		expect(room.events.flatMap((e) => (e.type === 'dispatch' ? [e.tabName] : []))).toEqual([
			'Docs',
			'Search',
			'Auth',
		]);
	});

	it('keeps the order of two lines when the tab frees up between them', async () => {
		room = makeRoom();
		room.busy.add('auth');
		await room.start('docs');
		room.moveTo('auth');
		room.say('run the tests');
		room.moveTo('docs');
		await soon();
		room.busy.delete('auth');
		room.moveTo('auth');
		room.say('push it');
		room.moveTo('docs');
		await vi.advanceTimersByTimeAsync(5_000);

		expect(room.delivered.join(' ').replaceAll('auth: ', '').split(/\s+/).join(' ')).toBe(
			'run the tests push it'
		);
	});

	it('does not let one busy tab hold back another', async () => {
		room = makeRoom();
		await room.start('auth');
		room.busy.add('auth').add('docs');
		room.say('run the tests');
		room.moveTo('docs');
		room.say('fix the links');
		room.moveTo('search');
		await vi.advanceTimersByTimeAsync(3000);
		expect(room.delivered).toEqual([]);

		room.busy.delete('docs');
		await vi.advanceTimersByTimeAsync(3000);
		expect(room.delivered).toEqual(['docs: fix the links']);
	});

	describe('"send this, then move" in one breath', () => {
		const ORDER: TabId[] = ['auth', 'docs', 'search'];

		/** A room where Next Unread walks the tabs in order, and the session follows. */
		async function makeWalkingRoom(options: Partial<VoiceSessionServiceOptions> = {}) {
			const steps: string[] = [];
			let front: TabId = 'auth';
			const walking = makeRoom({
				operate: async (action) => {
					const next = ORDER[ORDER.indexOf(front) + 1];
					steps.push(JSON.stringify(action));
					if (!next) return { ok: false, spoken: 'Nothing unread.' };
					front = next;
					walking.moveTo(next);
					return {
						ok: true,
						quiet: true,
						spoken: TABS[next],
						landing: {
							agentSessionId: `agent-${next}`,
							agentName: `${TABS[next]} agent`,
							tabId: next,
							tabName: TABS[next],
							action: 'recalled',
						},
					};
				},
				...options,
			});
			await walking.start('auth');
			return Object.assign(walking, { steps, front: () => front });
		}
		let walk: Awaited<ReturnType<typeof makeWalkingRoom>>;
		const begin = async (options?: Partial<VoiceSessionServiceOptions>) => {
			walk = await makeWalkingRoom(options);
			room = walk;
		};
		const dispatches = () =>
			walk.events.flatMap((e) => (e.type === 'dispatch' ? [[e.tabName, e.promptSent]] : []));

		it.each([
			['a comma', ['Tell it to run the tests, next unread.']],
			['a pause', ['Tell it to run the tests', 'next unread']],
		])('sends the message without the command, then moves, after %s', async (_case, said) => {
			await begin();
			for (const words of said) walk.say(words);
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual(['auth: Tell it to run the tests']);
			expect(walk.front()).toBe('docs');
			// Both reach the HUD, the send first.
			expect(dispatches()).toEqual([
				['Auth', true],
				['Docs', false],
			]);
		});

		it.each([
			'run the tests next unread',
			'explain what the button does for next unread',
			'literally run the tests, next unread',
		])('sends "%s" whole and stays', async (words) => {
			await begin();
			walk.say(words);
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual([`auth: ${words.replace('literally ', '')}`]);
			expect(walk.steps).toEqual([]);
		});

		it('sends the line whole when Tab mode takes no commands', async () => {
			await begin({ getCommandsInEveryMode: () => false });
			walk.say('run the tests, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual(['auth: run the tests, next unread']);
			expect(walk.steps).toEqual([]);
		});

		it('still takes the command alone', async () => {
			await begin();
			walk.say('next unread');
			await soon();

			expect(walk.delivered).toEqual([]);
			expect(walk.front()).toBe('docs');
		});

		it('runs two commands in one breath as commands', async () => {
			await begin();
			walk.say('next unread, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual([]);
			expect(walk.front()).toBe('search');
		});

		it('goes through three tabs, one of them busy, and stays on the last', async () => {
			await begin();
			walk.busy.add('docs');
			walk.say('run the tests, next unread');
			await vi.advanceTimersByTimeAsync(3000);
			walk.say('fix the links, next unread');
			await vi.advanceTimersByTimeAsync(3000);
			walk.say('index the wiki, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			// The busy tab did not hold the walk, and its line waits for it.
			expect(walk.delivered).toEqual(['auth: run the tests', 'search: index the wiki']);
			// Nothing is unread after the last one: he is told, and the session goes on.
			expect(walk.steps).toHaveLength(3);
			expect(walk.front()).toBe('search');
			expect(walk.spoken()).toBe('Nothing unread.');
			expect(walk.service.getState()).toBe('listening');

			walk.busy.delete('docs');
			await vi.advanceTimersByTimeAsync(5000);
			expect(walk.delivered).toEqual([
				'auth: run the tests',
				'search: index the wiki',
				'docs: fix the links',
			]);
			expect(walk.steps).toHaveLength(3);
		});

		it('adds to a line already waiting for the busy tab, then moves', async () => {
			await begin();
			walk.busy.add('auth');
			walk.say('run the tests');
			await vi.advanceTimersByTimeAsync(3000);
			walk.say('and push it, next unread');
			await vi.advanceTimersByTimeAsync(3000);
			expect(walk.front()).toBe('docs');

			walk.busy.delete('auth');
			await vi.advanceTimersByTimeAsync(5000);
			expect(walk.delivered.join().split(/\s+/).join(' ')).toBe('auth: run the tests and push it');
		});

		it('sends to the tab where he started, and leaves him where he went by hand', async () => {
			await begin();
			walk.startTalking();
			walk.moveTo('search');
			walk.stopTalking();
			walk.transcribed('run the tests, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual(['auth: run the tests']);
			expect(walk.steps).toEqual([]);
		});

		it('stays when the message did not go', async () => {
			await begin();
			walk.broken.add('auth');
			walk.say('run the tests, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.steps).toEqual([]);
			expect(walk.spoken()).toContain('Auth did not get your message');

			// The dropped move does not come back with a later line.
			walk.broken.clear();
			walk.say('try again');
			await vi.advanceTimersByTimeAsync(3000);
			expect(walk.delivered).toEqual(['auth: try again']);
			expect(walk.steps).toEqual([]);
		});

		it('stays when the message was talk in the room', async () => {
			await begin({ judgeAddressed: async () => 0 });
			walk.say('dinner is ready, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			expect(walk.delivered).toEqual([]);
			expect(walk.steps).toEqual([]);
		});

		it('leaves the line alone in Agent mode', async () => {
			await begin();
			walk.service.setScope({ kind: 'agent', sessionId: 'agent-auth' });
			walk.say('run the tests, next unread');
			await vi.advanceTimersByTimeAsync(3000);

			// The Brain that picks the tab gets the whole line.
			expect(walk.events.flatMap((e) => (e.type === 'final-transcript' ? [e.text] : []))).toEqual([
				'run the tests, next unread',
			]);
			expect(walk.steps).toEqual([]);
		});
	});
});
