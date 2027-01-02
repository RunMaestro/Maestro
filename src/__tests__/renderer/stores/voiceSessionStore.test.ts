/**
 * voiceSessionStore - projection of the A Cappella event stream.
 *
 * The store owns no truth, so these tests are all about faithfulness: the state
 * it derives, the transcript it builds, what it drops, and what it refuses to
 * rewind.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { VoiceEvent } from '../../../shared/acappella/protocol';
import { voiceWorkingAgent } from '../../../shared/acappella/hud-state';
import {
	selectVoiceAudioLevel,
	selectVoiceMicIssue,
	selectVoiceScopeLabel,
	stopVoiceSession,
	useVoiceSessionStore,
	VOICE_FEED_LIMIT,
} from '../../../renderer/stores/voiceSessionStore';
import { useVoiceUiStore } from '../../../renderer/stores/voiceUiStore';

const SESSION = 'voice-session-1';

let seq = 0;

/** Build the next event in the stream, stamping a contiguous `seq`. */
function event<T extends VoiceEvent['type']>(
	type: T,
	body: Omit<Extract<VoiceEvent, { type: T }>, 'type' | 'sessionId' | 'seq' | 'ts'>,
	overrides: { sessionId?: string; seq?: number } = {}
): VoiceEvent {
	seq += 1;
	return {
		type,
		sessionId: overrides.sessionId ?? SESSION,
		seq: overrides.seq ?? seq,
		ts: 1_700_000_000_000 + seq,
		...body,
	} as unknown as VoiceEvent;
}

function apply(...events: VoiceEvent[]): void {
	for (const e of events) useVoiceSessionStore.getState().applyEvent(e);
}

function wake(): VoiceEvent {
	return event('wake', { source: 'client-button', scope: { kind: 'conductor' } });
}

function listenStart(): VoiceEvent {
	return event('listen-start', { scope: { kind: 'conductor' }, sttProviderId: 'mock-stt' });
}

beforeEach(() => {
	seq = 0;
	useVoiceSessionStore.getState().reset();
});

describe('voiceSessionStore projection', () => {
	it('derives the state the service is in after each event', () => {
		apply(wake());
		expect(useVoiceSessionStore.getState().state).toBe('arming');

		apply(listenStart());
		expect(useVoiceSessionStore.getState().state).toBe('listening');

		apply(event('final-transcript', { text: 'open a new tab', confidence: 1 }));
		expect(useVoiceSessionStore.getState().state).toBe('transcribing');

		apply(
			event('route-decision', {
				decision: {
					target: 'conductor',
					tabAction: 'new',
					prompt: 'open a new tab',
					confidence: 0.9,
				},
				brainProviderId: 'mock-brain',
				latencyMs: 3,
			})
		);
		expect(useVoiceSessionStore.getState().state).toBe('dispatching');

		apply(event('speak-start', { utteranceId: 'u1', sentenceCount: 2, ttsProviderId: 'mock-tts' }));
		expect(useVoiceSessionStore.getState().state).toBe('speaking');
	});

	it('returns to idle on a listen-stop that ends the session', () => {
		apply(wake(), listenStart(), event('listen-stop', { reason: 'stopped' }));
		expect(useVoiceSessionStore.getState().state).toBe('idle');
	});

	it('parks in error on a session-error and keeps the message', () => {
		apply(
			wake(),
			event('session-error', {
				code: 'no-agent-matched',
				message: 'No agent named Backend is running',
				recoverable: true,
			})
		);
		const state = useVoiceSessionStore.getState();
		expect(state.state).toBe('error');
		expect(state.error?.message).toContain('Backend');
	});

	it('keeps a refusal on screen while the session is still parked in error', () => {
		// No `listen-stop` is emitted for a session that failed, which is how the
		// user gets to read why it would not start.
		apply(
			wake(),
			event('session-error', {
				code: 'provider-unavailable',
				message: 'whisper.cpp is not part of this build yet.',
				recoverable: false,
			})
		);

		expect(useVoiceSessionStore.getState().error).not.toBeNull();
	});

	it('records which window owns the session, from the very first event', () => {
		// On `wake` rather than only in the catch-up snapshot: a window that waited
		// for the snapshot would flash a HUD for a session belonging to another one.
		apply(event('wake', { source: 'client-button', scope: { kind: 'conductor' }, windowId: 'w2' }));

		expect(useVoiceSessionStore.getState().windowId).toBe('w2');
	});

	it('takes the owning window from a catch-up snapshot after a reload', () => {
		// A window that reloaded mid-session never saw the `wake`, and without this
		// it would decide it does not own a session that is in fact its own.
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: 'reloaded-session',
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 9,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
			windowId: 'w2',
		});

		expect(useVoiceSessionStore.getState().windowId).toBe('w2');
	});

	it('clears the error once the user ends the session', () => {
		// The HUD renders whenever `error` is set, so an error outliving its
		// session left a voice panel on screen indefinitely that nobody opened.
		apply(
			wake(),
			event('session-error', {
				code: 'provider-unavailable',
				message: 'whisper.cpp is not part of this build yet.',
				recoverable: false,
			}),
			event('listen-stop', { reason: 'stopped' })
		);

		const state = useVoiceSessionStore.getState();
		expect(state.state).toBe('idle');
		expect(state.error).toBeNull();
	});

	it('streams partials and clears them when the utterance settles', () => {
		apply(
			wake(),
			listenStart(),
			event('partial-transcript', { text: 'open a', stability: 0.3 }),
			event('partial-transcript', { text: 'open a new tab', stability: 0.8 })
		);
		expect(useVoiceSessionStore.getState().partialTranscript).toBe('open a new tab');

		apply(event('final-transcript', { text: 'open a new tab', confidence: 1 }));
		const state = useVoiceSessionStore.getState();
		expect(state.partialTranscript).toBe('');
		expect(state.utterance).toBe('open a new tab');
		expect(state.feed[state.feed.length - 1]).toMatchObject({
			kind: 'you',
			text: 'open a new tab',
		});
	});

	it('keeps where the words on screen go only while they are on screen', () => {
		const auth = { kind: 'agent' as const, sessionId: 'agent-1', tabId: 'tab-auth' };
		apply(
			wake(),
			listenStart(),
			event('partial-transcript', { text: 'run the tests', stability: 0.8, scope: auth })
		);
		expect(useVoiceSessionStore.getState().partialScope).toEqual(auth);

		apply(event('final-transcript', { text: 'run the tests', confidence: 1 }));
		expect(useVoiceSessionStore.getState().partialScope).toBeNull();
	});

	it('narrates a dispatch in words and keeps the reply address', () => {
		apply(
			wake(),
			listenStart(),
			event('dispatch', {
				agentSessionId: 'agent-1',
				agentName: 'Backend',
				tabId: 'tab-9',
				tabName: 'Auth Refactor',
				action: 'created',
				promptSent: true,
			})
		);
		const state = useVoiceSessionStore.getState();
		expect(state.feed[state.feed.length - 1].text).toBe(
			'Opened a new tab named Auth Refactor on Backend'
		);
		expect(state.lastDispatch).toMatchObject({ agentSessionId: 'agent-1', tabId: 'tab-9' });
	});

	it('collects spoken sentences and drops stragglers from a cancelled run', () => {
		apply(
			wake(),
			listenStart(),
			event('speak-start', { utteranceId: 'u1', sentenceCount: 3, ttsProviderId: 'mock-tts' }),
			event('speak-sentence', { utteranceId: 'u1', index: 0, text: 'Done.' }),
			event('barge-in', { source: 'client-button', cancelledUtteranceId: 'u1' }),
			event('speak-end', { utteranceId: 'u1', reason: 'cancelled' }),
			// A late chunk from the cancelled run. It must not extend the transcript.
			event('speak-sentence', { utteranceId: 'u1', index: 1, text: 'Also this.' }),
			event('speak-sentence', { utteranceId: 'u-old', index: 0, text: 'Wrong run.' })
		);
		const state = useVoiceSessionStore.getState();
		expect(state.speech?.sentences).toEqual(['Done.', 'Also this.']);
		expect(state.speech?.endedReason).toBe('cancelled');

		// The straggler from a DIFFERENT run is dropped entirely.
		expect(state.speech?.sentences).not.toContain('Wrong run.');
	});

	it('flags a seq gap instead of smoothing over it', () => {
		apply(wake(), listenStart());
		expect(useVoiceSessionStore.getState().lostEvents).toBe(false);

		apply(event('partial-transcript', { text: 'hello', stability: 0.5 }, { seq: 99 }));
		expect(useVoiceSessionStore.getState().lostEvents).toBe(true);
	});

	it('starts the projection over when a new session id appears', () => {
		apply(
			wake(),
			listenStart(),
			event('final-transcript', { text: 'first session', confidence: 1 })
		);
		expect(useVoiceSessionStore.getState().feed).toHaveLength(1);

		apply(
			event(
				'wake',
				{ source: 'hotkey', scope: { kind: 'agent', sessionId: 'agent-1' } },
				{ sessionId: 'voice-session-2', seq: 1 }
			)
		);
		const state = useVoiceSessionStore.getState();
		expect(state.sessionId).toBe('voice-session-2');
		expect(state.feed).toHaveLength(0);
		expect(state.lostEvents).toBe(false);
	});

	it('caps the transcript so a long conversation cannot grow without bound', () => {
		apply(wake(), listenStart());
		for (let i = 0; i < VOICE_FEED_LIMIT + 10; i++) {
			apply(event('final-transcript', { text: `line ${i}`, confidence: 1 }));
		}
		const feed = useVoiceSessionStore.getState().feed;
		expect(feed).toHaveLength(VOICE_FEED_LIMIT);
		expect(feed[feed.length - 1].text).toBe(`line ${VOICE_FEED_LIMIT + 9}`);
	});

	it('names the bound agent once the roster arrives', () => {
		apply(
			event('wake', {
				source: 'hotkey',
				scope: { kind: 'agent', sessionId: 'agent-1' },
			}),
			event('agent-roster', {
				agents: [
					{ sessionId: 'agent-1', name: 'Backend', agentType: 'claude-code', cwd: '/p', tabs: [] },
				],
			})
		);
		expect(selectVoiceScopeLabel(useVoiceSessionStore.getState())).toBe('Backend');
	});

	it('names a Group Chat session after its room', () => {
		useVoiceSessionStore.setState({
			scope: { kind: 'group-chat', groupChatId: 'room', name: 'Review' },
		});
		expect(selectVoiceScopeLabel(useVoiceSessionStore.getState())).toBe('Review');
	});

	it('names a Quick Chat session after Quick Chat, not after the Conductor', () => {
		// It names no agent, so an agent-id test alone would read it as unbound.
		apply(event('wake', { source: 'client-button', scope: { kind: 'quick-chat' } }));
		expect(selectVoiceScopeLabel(useVoiceSessionStore.getState())).toBe('Quick Chat');
	});
});

describe('voiceSessionStore audio projection', () => {
	function micState(
		overrides: Partial<Omit<Extract<VoiceEvent, { type: 'mic-state' }>, 'type'>> = {}
	): VoiceEvent {
		return event('mic-state', {
			permission: 'granted',
			capturing: true,
			deviceId: 'default',
			deviceLabel: 'MacBook Pro Microphone',
			issue: null,
			deviceChanged: false,
			...overrides,
		} as never);
	}

	it('tracks the meter level and whether the window was speech', () => {
		apply(wake(), listenStart(), event('audio-level', { level: 0.42, speech: true }));

		const state = useVoiceSessionStore.getState();
		expect(state.audioLevel).toBeCloseTo(0.42);
		expect(state.speechDetected).toBe(true);
		expect(selectVoiceAudioLevel(state)).toBeCloseTo(0.42);
	});

	it('does not let a level move the session state or reach the transcript', () => {
		apply(wake(), listenStart(), event('audio-level', { level: 0.4, speech: true }));

		const state = useVoiceSessionStore.getState();
		expect(state.state).toBe('listening');
		// 20 lines a second of "the meter moved" would bury the conversation.
		expect(state.feed).toHaveLength(0);
	});

	it('drops the meter to rest when the floor closes', () => {
		apply(
			wake(),
			listenStart(),
			event('audio-level', { level: 0.4, speech: true }),
			event('listen-stop', { reason: 'endpoint' })
		);

		expect(useVoiceSessionStore.getState().audioLevel).toBe(0);
		expect(useVoiceSessionStore.getState().speechDetected).toBe(false);
	});

	it('drops the meter to rest when the microphone stops capturing', () => {
		apply(wake(), listenStart(), event('audio-level', { level: 0.4, speech: true }));
		apply(micState({ capturing: false }));

		// A bar left standing over a closed device is the same lie as a listening
		// indicator over a denied one.
		expect(useVoiceSessionStore.getState().audioLevel).toBe(0);
	});

	it('projects the microphone state, issue and all', () => {
		apply(wake(), micState({ permission: 'denied', capturing: false, issue: 'permission-denied' }));

		const state = useVoiceSessionStore.getState();
		expect(state.mic?.permission).toBe('denied');
		expect(selectVoiceMicIssue(state)).toBe('permission-denied');
	});

	it('reports no issue before anything has been attempted', () => {
		expect(selectVoiceMicIssue(useVoiceSessionStore.getState())).toBeNull();
	});

	it('keeps the microphone state across a session restart', () => {
		apply(wake(), micState({ permission: 'denied', capturing: false, issue: 'permission-denied' }));

		// A permission the user denied is still denied on the next attempt, and
		// forgetting it would leave the new session unable to explain its silence.
		apply(
			event('wake', { source: 'hotkey', scope: { kind: 'conductor' } }, { sessionId: 'voice-2' })
		);

		const state = useVoiceSessionStore.getState();
		expect(state.sessionId).toBe('voice-2');
		expect(state.mic?.issue).toBe('permission-denied');
		expect(state.audioLevel).toBe(0);
	});
});

describe('voiceSessionStore snapshot catch-up', () => {
	it('adopts a snapshot when the client has no session', () => {
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'speaking',
			scope: { kind: 'conductor' },
			seq: 7,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
		});
		expect(useVoiceSessionStore.getState().state).toBe('speaking');
		expect(useVoiceSessionStore.getState().lostEvents).toBe(false);
	});

	it('does not rewind a projection the stream has already carried past', () => {
		apply(
			wake(),
			listenStart(),
			event('speak-start', {
				utteranceId: 'u1',
				sentenceCount: 1,
				ttsProviderId: 'mock-tts',
			})
		);
		expect(useVoiceSessionStore.getState().state).toBe('speaking');

		// A catch-up read that resolved late, describing an earlier moment.
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'arming',
			scope: { kind: 'conductor' },
			seq: 1,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
		});
		expect(useVoiceSessionStore.getState().state).toBe('speaking');
		expect(useVoiceSessionStore.getState().providerIds?.tts).toBe('mock-tts');
	});

	it('ignores a null snapshot while a session is live', () => {
		apply(wake(), listenStart());
		useVoiceSessionStore.getState().applySnapshot(null);
		expect(useVoiceSessionStore.getState().state).toBe('listening');
	});
});

describe('stopVoiceSession (a stop reconciles this window with main)', () => {
	it('ends a projected session main no longer has, keeping what was said', async () => {
		// The mirror missed the end: main is idle, so the stop emits nothing.
		apply(
			wake(),
			listenStart(),
			event('partial-transcript', { text: 'half a thought', stability: 0.5 })
		);
		vi.mocked(window.maestro.voice.stop).mockResolvedValue(undefined);
		vi.mocked(window.maestro.voice.getState).mockResolvedValue(null);

		await stopVoiceSession();

		const s = useVoiceSessionStore.getState();
		expect(s.state).toBe('idle');
		expect(s.partialTranscript).toBe('');
		expect(s.sessionId).toBe(SESSION);
	});

	it('projects a session that started after the stop instead of ending it', async () => {
		apply(wake(), listenStart());
		vi.mocked(window.maestro.voice.stop).mockResolvedValue(undefined);
		vi.mocked(window.maestro.voice.getState).mockResolvedValue({
			sessionId: 'voice-session-2',
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 2,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
		} as never);

		await stopVoiceSession();

		const s = useVoiceSessionStore.getState();
		expect(s.sessionId).toBe('voice-session-2');
		expect(s.state).toBe('listening');
	});

	it('rejects a refused stop and leaves the projection alone', async () => {
		apply(wake(), listenStart());
		vi.mocked(window.maestro.voice.stop).mockRejectedValueOnce(new Error('boom'));

		await expect(stopVoiceSession()).rejects.toThrow('boom');

		expect(useVoiceSessionStore.getState().state).toBe('listening');
	});
});

describe('voiceSessionStore listen mode', () => {
	it('shows the phrase a sleeping Wake word session waits for, and clears it when it wakes', () => {
		apply(
			wake(),
			listenStart(),
			event('listen-mode', { mode: 'wake-word', awake: false, wakePhrase: 'Hey Jarvis' })
		);
		expect(useVoiceSessionStore.getState().wakeWait).toBe('Hey Jarvis');

		apply(event('listen-mode', { mode: 'wake-word', awake: true, wakePhrase: 'Hey Jarvis' }));
		expect(useVoiceSessionStore.getState().wakeWait).toBeNull();
	});

	it('mirrors a mode switched by voice into every picker, without writing it again', () => {
		useVoiceUiStore.setState({ listenMode: 'hands-free' });

		apply(
			wake(),
			listenStart(),
			event('listen-mode', { mode: 'push-to-talk', awake: true, wakePhrase: 'Hey Jarvis' })
		);

		expect(useVoiceUiStore.getState().listenMode).toBe('push-to-talk');
		expect(useVoiceSessionStore.getState().wakeWait).toBeNull();
	});

	it('does not carry a wait for the phrase past the session', () => {
		apply(
			wake(),
			listenStart(),
			event('listen-mode', { mode: 'wake-word', awake: false, wakePhrase: 'Hey Jarvis' }),
			event('listen-stop', { reason: 'stopped' })
		);
		expect(useVoiceSessionStore.getState().wakeWait).toBeNull();
	});

	it('takes the wait from a snapshot, for a window that joined late', () => {
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 4,
			providerIds: { stt: 'a', tts: 'b', brain: 'c' },
			listenMode: 'wake-word',
			awake: false,
			wakePhrase: 'Hey Jarvis',
		});
		expect(useVoiceSessionStore.getState().wakeWait).toBe('Hey Jarvis');
	});
});

describe('voiceSessionStore dictation', () => {
	const mode = (dictating?: boolean) =>
		event('listen-mode', {
			mode: 'hands-free',
			awake: true,
			wakePhrase: 'Hey Jarvis',
			...(dictating === undefined ? {} : { dictating }),
		});

	it('follows the dictating flag on the listen-mode event', () => {
		apply(wake(), listenStart(), mode(true));
		expect(useVoiceSessionStore.getState().dictating).toBe(true);
		apply(mode(false));
		expect(useVoiceSessionStore.getState().dictating).toBe(false);
		// An app too old to send the flag is not dictating.
		apply(mode(true), mode());
		expect(useVoiceSessionStore.getState().dictating).toBe(false);
	});

	it('does not carry dictation past the session', () => {
		apply(wake(), listenStart(), mode(true), event('listen-stop', { reason: 'stopped' }));
		expect(useVoiceSessionStore.getState().dictating).toBe(false);
	});

	it('takes the flag from a snapshot, for a window that joined late', () => {
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 4,
			providerIds: { stt: 'a', tts: 'b', brain: 'c' },
			dictating: true,
		});
		expect(useVoiceSessionStore.getState().dictating).toBe(true);
	});
});

describe('voiceSessionStore microphone gate', () => {
	it('follows the gate without moving the session state', () => {
		apply(wake(), listenStart(), event('listen-gate', { paused: true }));

		// Still `listening` as far as the session goes: it can answer, speak and be
		// re-bound. Only the device changed.
		expect(useVoiceSessionStore.getState().state).toBe('listening');
		expect(useVoiceSessionStore.getState().listenPaused).toBe(true);

		apply(event('listen-gate', { paused: false }));
		expect(useVoiceSessionStore.getState().listenPaused).toBe(false);
	});

	it('keeps the user switch apart from the busy hold', () => {
		apply(wake(), listenStart(), event('listen-gate', { paused: true, micMuted: false }));
		expect(useVoiceSessionStore.getState()).toMatchObject({ listenPaused: true, micMuted: false });

		// Muted during the hold: the gate does not move, and the mute must be told.
		apply(event('listen-gate', { paused: true, micMuted: true }));
		apply(event('scope-change', { scope: { kind: 'agent', sessionId: 'agent-2' } }));
		expect(useVoiceSessionStore.getState().micMuted).toBe(true);
	});

	it('reads a gate with no switch, from an older app, as the user shutting it', () => {
		apply(wake(), listenStart(), event('listen-gate', { paused: true }));
		expect(useVoiceSessionStore.getState().micMuted).toBe(true);
	});

	it('drops the meter and the live hypothesis when the microphone shuts', () => {
		apply(
			wake(),
			listenStart(),
			event('audio-level', { level: 0.4, speech: true }),
			event('partial-transcript', { text: 'half a sen', stability: 0.4 }),
			event('listen-gate', { paused: true })
		);

		const state = useVoiceSessionStore.getState();
		expect(state.audioLevel).toBe(0);
		expect(state.speechDetected).toBe(false);
		expect(state.partialTranscript).toBe('');
	});

	it('does not carry the gate past the session it was shut in', () => {
		apply(
			wake(),
			listenStart(),
			event('listen-gate', { paused: true }),
			event('listen-stop', { reason: 'stopped' })
		);
		expect(useVoiceSessionStore.getState().listenPaused).toBe(false);
	});

	it('opens a new session hot unless that session says otherwise', () => {
		apply(wake(), listenStart(), event('listen-gate', { paused: true }));
		apply(
			event(
				'wake',
				{ source: 'client-button', scope: { kind: 'conductor' } },
				{ sessionId: 'voice-session-2', seq: 1 }
			)
		);
		expect(useVoiceSessionStore.getState().listenPaused).toBe(false);
	});

	it('takes the gate from a catch-up snapshot', () => {
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 3,
			listenPaused: true,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
		});
		expect(useVoiceSessionStore.getState().listenPaused).toBe(true);
	});
});

describe('voiceSessionStore working agent', () => {
	const dispatch = (promptSent = true) =>
		event('dispatch', {
			agentSessionId: 'agent-1',
			agentName: 'Backend',
			tabId: 'tab-1',
			action: 'focused',
			promptSent,
		});
	const working = () => voiceWorkingAgent(useVoiceSessionStore.getState());

	it('is the agent that got the request, across a switch and "still working"', () => {
		apply(wake(), listenStart(), dispatch());
		apply(event('scope-change', { scope: { kind: 'agent', sessionId: 'agent-2' } }));
		expect(working()?.agentName).toBe('Backend');

		apply(
			event('speak-start', {
				utteranceId: 'u1',
				sentenceCount: 1,
				ttsProviderId: 'mock-tts',
				aside: true,
			})
		);
		expect(working()?.agentName).toBe('Backend');
		apply(event('speak-end', { utteranceId: 'u1', reason: 'complete', replyOpen: true }));
		expect(working()?.agentName).toBe('Backend');

		// The floor is back: the answer has been given, or was given up on.
		apply(listenStart());
		expect(working()).toBeNull();
	});

	it('is nobody for a landing with no prompt, and until the next request is sent', () => {
		apply(wake(), listenStart(), dispatch(false));
		expect(working()).toBeNull();

		apply(dispatch(), event('final-transcript', { text: 'and this', confidence: 1 }));
		apply(
			event('route-decision', {
				decision: { target: 'conductor', tabAction: 'new', prompt: 'and this', confidence: 0.9 },
				brainProviderId: 'mock-brain',
				latencyMs: 3,
			})
		);
		// The last agent does not get the blame for a request still being routed.
		expect(working()).toBeNull();
	});
});

describe('voiceSessionStore surfaced (the HUD stays until it is closed)', () => {
	it('is false until a session has actually been live', () => {
		expect(useVoiceSessionStore.getState().surfaced).toBe(false);
		// The mount-time catch-up read on a service that never ran.
		useVoiceSessionStore.getState().applySnapshot(null);
		expect(useVoiceSessionStore.getState().surfaced).toBe(false);
	});

	it('outlives the session, so its HUD does not vanish when the session ends', () => {
		apply(wake(), listenStart(), event('listen-stop', { reason: 'stopped' }));

		expect(useVoiceSessionStore.getState().state).toBe('idle');
		expect(useVoiceSessionStore.getState().surfaced).toBe(true);
	});

	it('is ended by closing the HUD, and only by that', () => {
		apply(wake(), listenStart(), event('listen-stop', { reason: 'stopped' }));

		useVoiceSessionStore.getState().setDismissed(true);
		expect(useVoiceSessionStore.getState().surfaced).toBe(false);

		// Un-dismissing must not invent a HUD for a session that is long gone.
		useVoiceSessionStore.getState().setDismissed(false);
		expect(useVoiceSessionStore.getState().surfaced).toBe(false);
	});

	it('is set by a snapshot of a live session, for a window that reloaded mid-session', () => {
		useVoiceSessionStore.getState().applySnapshot({
			sessionId: SESSION,
			state: 'listening',
			scope: { kind: 'conductor' },
			seq: 3,
			providerIds: { stt: 'mock-stt', tts: 'mock-tts', brain: 'mock-brain' },
		});
		expect(useVoiceSessionStore.getState().surfaced).toBe(true);
	});
});

describe('voiceSessionStore rememberScope (re-binding with no session to re-bind)', () => {
	it('moves the scope the next session restarts on once the session has ended', () => {
		apply(wake(), listenStart(), event('listen-stop', { reason: 'stopped' }));

		useVoiceSessionStore.getState().rememberScope({ kind: 'agent', sessionId: 'agent-2' });

		expect(useVoiceSessionStore.getState().scope).toEqual({
			kind: 'agent',
			sessionId: 'agent-2',
		});
	});

	// A live session's scope is main's to change: writing it here would show a
	// binding the session does not have.
	it('leaves a live session alone', () => {
		apply(wake(), listenStart());

		useVoiceSessionStore.getState().rememberScope({ kind: 'agent', sessionId: 'agent-2' });

		expect(useVoiceSessionStore.getState().scope).toEqual({ kind: 'conductor' });
	});
});

describe('voice send state', () => {
	it('projects pending requests without changing the listening state and clears them at stop', () => {
		apply(wake(), listenStart());
		apply(
			event('send-state', {
				forceSend: true,
				pending: [{ agentSessionId: 'agent-1', tabId: 'tab-1', text: 'Keep this context' }],
			})
		);
		expect(useVoiceSessionStore.getState().state).toBe('listening');
		expect(useVoiceSessionStore.getState().sendState.pending[0].text).toBe('Keep this context');
		apply(event('listen-stop', { reason: 'stopped' }));
		expect(useVoiceSessionStore.getState().sendState).toEqual({ forceSend: false, pending: [] });
	});
});
