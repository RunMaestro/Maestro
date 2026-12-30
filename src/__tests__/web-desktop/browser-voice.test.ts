/**
 * A Cappella in the web interface: the browser-backed session methods.
 *
 * What is under test is the contract the renderer relies on, not WebRTC (the
 * conformance suite drives the real client against the real desktop stack):
 * a press connects before it presses, a page that cannot do voice says why,
 * an audio leg that never opens fails the press with a sentence, a refused
 * microphone fails the press that caused it, and this page's own microphone
 * reads as the local one in the events the HUD draws.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { VoiceEvent, VoiceScope } from '../../shared/acappella/protocol';
import type { ClientEvent, ClientState } from '../../web-desktop/acappella-client/client';

// The shim opens the bridge socket when it is imported. Only its two URL
// helpers are used here, and only by the install path this suite does not run.
vi.mock('../../web-desktop/electron-shim', () => ({
	currentToken: () => 'token',
	getWsUrl: () => 'wss://desktop.example/token/ws',
}));

import {
	INSECURE_PAGE_MESSAGE,
	NO_MEDIA_PATH_MESSAGE,
	createBrowserVoice,
	describeBrowser,
	type BrowserVoiceClient,
	type BrowserVoiceDeps,
} from '../../web-desktop/browser-voice';

const MIC = { id: 'mic' } as unknown as MediaStream;

/** A device client whose network the test moves by hand. */
function createFakeClient() {
	const listeners = new Set<(event: ClientEvent) => void>();
	let state: ClientState = {
		phase: 'idle',
		message: '',
		deviceId: null,
		protocolVersion: 1,
		floor: { holder: null, isSelf: false },
		sending: false,
		ready: false,
		desktopVersion: null,
		quality: null,
		transcriptSuspect: false,
		canRetry: true,
	};
	const emit = (event: ClientEvent): void => {
		for (const listener of [...listeners]) listener(event);
	};
	const fake = {
		connect: vi.fn(() => setState({ phase: 'authenticating' })),
		disconnect: vi.fn(() => setState({ phase: 'terminal', ready: false })),
		pressFloor: vi.fn<(scope?: VoiceScope) => void>(),
		setListening: vi.fn(),
		control: vi.fn(async (): Promise<unknown> => ({ ok: true, result: { applied: true } })),
		requestBargeIn: vi.fn(),
		requestStop: vi.fn(),
		reportAudioLevel: vi.fn(),
		microphone: MIC as MediaStream | null,
		subscribe: (listener: (event: ClientEvent) => void) => {
			listeners.add(listener);
			listener({ type: 'state', state: { ...state } });
			return () => listeners.delete(listener);
		},
		snapshot: () => ({ ...state }),
	};
	function setState(patch: Partial<ClientState>): void {
		state = { ...state, ...patch };
		emit({ type: 'state', state: { ...state } });
	}
	return { client: fake as unknown as BrowserVoiceClient, fake, setState, emit };
}

let fake: ReturnType<typeof createFakeClient>;
let playback: {
	unlock: Mock<() => void>;
	setStream: Mock<(stream: MediaStream) => void>;
	setVolume: Mock<(volume: number) => void>;
	resume: Mock<() => void>;
};
let supportProblem: string | null;

function create(overrides: Partial<BrowserVoiceDeps> = {}) {
	return createBrowserVoice({
		createClient: () => fake.client,
		target: () => ({ host: 'desktop.example', port: 443, token: 'token', ownerPair: true }),
		playback,
		meter: () => () => {},
		supportProblem: () => supportProblem,
		connectTimeoutMs: 1_000,
		floorTimeoutMs: 1_000,
		...overrides,
	});
}

/** Let the awaits between connect and press run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** The network: the audio leg opens, then the desktop hands over the microphone. */
async function connectAndGrantFloor(): Promise<void> {
	await flush();
	fake.setState({ phase: 'connected', deviceId: 'browser-1', ready: true });
	await flush();
	fake.setState({ floor: { holder: 'browser-1', isSelf: true }, sending: true });
}

beforeEach(() => {
	vi.useFakeTimers();
	fake = createFakeClient();
	playback = {
		unlock: vi.fn<() => void>(),
		setStream: vi.fn<(stream: MediaStream) => void>(),
		setVolume: vi.fn<(volume: number) => void>(),
		resume: vi.fn<() => void>(),
	};
	supportProblem = null;
});

afterEach(() => {
	vi.useRealTimers();
});

describe('starting a session from the browser', () => {
	it('connects, then presses with the scope it was given', async () => {
		const voice = create();
		const scope: VoiceScope = { kind: 'agent', sessionId: 'agent-1' };
		const started = voice.start(scope);
		// Inside the user's press, before anything is awaited.
		expect(playback.unlock).toHaveBeenCalledTimes(1);
		expect(fake.fake.connect).toHaveBeenCalledWith(expect.objectContaining({ ownerPair: true }));
		expect(fake.fake.pressFloor).not.toHaveBeenCalled();

		await connectAndGrantFloor();
		await expect(started).resolves.toEqual({ snapshot: null, substitutions: [] });
		expect(fake.fake.pressFloor).toHaveBeenCalledWith(scope);
	});

	it('connects but does not press when started paused (push-to-talk)', async () => {
		const voice = create();
		const started = voice.start(undefined, { paused: true });
		await flush();
		fake.setState({ phase: 'connected', deviceId: 'browser-1', ready: true });
		await started;
		expect(fake.fake.pressFloor).not.toHaveBeenCalled();
	});

	it('refuses on a page that cannot use the microphone, and opens nothing', async () => {
		supportProblem = INSECURE_PAGE_MESSAGE;
		const voice = create();
		await expect(voice.start()).rejects.toThrow(INSECURE_PAGE_MESSAGE);
		expect(fake.fake.connect).not.toHaveBeenCalled();
	});

	it('fails with a sentence, and stops retrying, when the audio leg never opens', async () => {
		const voice = create();
		const started = voice.start();
		const outcome = expect(started).rejects.toThrow(NO_MEDIA_PATH_MESSAGE);
		await vi.advanceTimersByTimeAsync(1_000);
		await outcome;
		expect(fake.fake.disconnect).toHaveBeenCalled();
	});

	it("reports the desktop's own refusal verbatim", async () => {
		const voice = create();
		const started = voice.start();
		await flush();
		fake.setState({ phase: 'terminal', message: 'A Cappella is disabled.' });
		await expect(started).rejects.toThrow('A Cappella is disabled.');
	});

	it('fails the press when the microphone is refused', async () => {
		const voice = create();
		const started = voice.start();
		await flush();
		fake.setState({ phase: 'connected', deviceId: 'browser-1', ready: true });
		await flush();
		fake.emit({
			type: 'log',
			level: 'error',
			text: 'Could not open the microphone: NotAllowedError',
		});
		await expect(started).rejects.toThrow('Could not open the microphone: NotAllowedError');
	});
});

describe('switching the session from the browser', () => {
	const agent: VoiceScope = { kind: 'agent', sessionId: 'agent-1' };
	const tab: VoiceScope = { ...agent, tabId: 'tab-1' };

	async function talking() {
		const voice = create();
		const started = voice.start();
		await connectAndGrantFloor();
		await started;
		return voice;
	}

	it('re-binds the live session on the desktop', async () => {
		const voice = await talking();
		await expect(voice.setScope(tab)).resolves.toBe(true);
		expect(fake.fake.control).toHaveBeenCalledWith({ action: 'scope', scope: tab });
	});

	it('throws the sentence the desktop refused with', async () => {
		const voice = await talking();
		fake.fake.control.mockResolvedValueOnce({ ok: false, reason: 'The desktop has it.' });
		await expect(voice.setScope(agent)).rejects.toThrow('The desktop has it.');
	});

	it('asks, and shows the answer, when another microphone has the session', async () => {
		const voice = await talking();
		fake.setState({ floor: { holder: 'local', isSelf: false }, sending: false });
		fake.fake.control.mockResolvedValueOnce({ ok: false, reason: 'The desktop has it.' });
		await expect(voice.setScope(agent)).rejects.toThrow('The desktop has it.');
	});

	it('keeps the scope for the next press when no session is live', async () => {
		const voice = create();
		await expect(voice.setScope(agent)).resolves.toBe(false);
		expect(fake.fake.control).not.toHaveBeenCalled();
	});

	it('re-binds instead of pressing again when it starts on another agent mid-session', async () => {
		const voice = await talking();
		await voice.start(agent);
		expect(fake.fake.pressFloor).toHaveBeenCalledTimes(1);
		expect(fake.fake.control).toHaveBeenCalledWith({ action: 'scope', scope: agent });
		expect(fake.fake.setListening).toHaveBeenLastCalledWith('open');
	});

	it('sends the listen mode and Force Send to the desktop', async () => {
		const voice = await talking();
		await voice.setListenMode('push-to-talk');
		await voice.setForceSend(true);
		expect(fake.fake.control.mock.calls).toEqual([
			[{ action: 'listen-mode', mode: 'push-to-talk' }],
			[{ action: 'force-send', enabled: true }],
		]);
	});

	it('throws a listen mode it could not send, so the caller stores it', async () => {
		await expect(create().setListenMode('wake-word')).rejects.toThrow('not connected');
	});
});

describe('the session as the renderer sees it', () => {
	it("forwards session events, with this page's microphone as the local one", async () => {
		const voice = create();
		const seen: VoiceEvent[] = [];
		voice.onEvent((event: VoiceEvent) => seen.push(event));
		const started = voice.start();
		await connectAndGrantFloor();
		await started;

		const remote = { kind: 'remote', deviceId: 'browser-1', deviceName: 'Web interface' } as const;
		const phone = { kind: 'remote', deviceId: 'phone-1', deviceName: 'iPhone' } as const;
		const listenStart = {
			type: 'listen-start',
			sessionId: 's1',
			seq: 1,
			ts: 0,
			scope: { kind: 'conductor' },
			sttProviderId: 'parakeet',
		} as const;
		fake.emit({
			type: 'voice-event',
			channel: 'reliable',
			event: { ...listenStart, origin: remote },
		});
		fake.emit({
			type: 'voice-event',
			channel: 'reliable',
			event: { ...listenStart, origin: phone },
		});

		expect(seen.map((event) => (event as { origin?: unknown }).origin)).toEqual([
			{ kind: 'local' },
			phone,
		]);
	});

	it('ends the session with the stop word, and only once connected', async () => {
		const voice = create();
		await voice.stop();
		expect(fake.fake.requestStop).not.toHaveBeenCalled();

		const started = voice.start();
		await connectAndGrantFloor();
		await started;
		await voice.stop();
		expect(fake.fake.requestStop).toHaveBeenCalledTimes(1);
	});

	it('mutes, reopens and sends without ending the session', async () => {
		const voice = create();
		const started = voice.start();
		await connectAndGrantFloor();
		await started;

		expect(await voice.setListening({ listening: false })).toBe(true);
		expect(await voice.setListening({ listening: true })).toBe(true);
		await voice.setListening({ listening: true, hold: true });
		await voice.setListening({ listening: false, send: true });
		await voice.endUtterance();

		expect(fake.fake.setListening.mock.calls.flat()).toEqual([
			'mute',
			'open',
			'hold',
			'release',
			'send-now',
		]);
		// Reopening is not a second press: that would be a second session.
		expect(fake.fake.pressFloor).toHaveBeenCalledTimes(1);
	});

	it('makes sure the reply plays as the microphone opens and as a reply starts (iPad Safari)', async () => {
		const voice = create();
		const started = voice.start();
		await connectAndGrantFloor();
		await started;
		expect(playback.resume).toHaveBeenCalledTimes(1);

		fake.emit({
			type: 'voice-event',
			channel: 'reliable',
			event: { type: 'speak-start', sessionId: 's1', seq: 2, ts: 0 } as VoiceEvent,
		});
		expect(playback.resume).toHaveBeenCalledTimes(2);
	});

	it('ducks the reply under the chosen volume and restores it', async () => {
		const voice = create();
		const started = voice.start();
		await connectAndGrantFloor();
		await started;

		await voice.setVolume(0.5);
		expect(playback.setVolume).toHaveBeenLastCalledWith(0.5);
		fake.emit({ type: 'duck', ducked: true });
		expect(playback.setVolume).toHaveBeenLastCalledWith(0.5 * 0.15);
		fake.emit({ type: 'duck', ducked: false });
		expect(playback.setVolume).toHaveBeenLastCalledWith(0.5);
	});
});

describe('describeBrowser', () => {
	it.each([
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
			0,
			'Web interface (Safari on iPhone)',
		],
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
			5,
			'Web interface (Safari on iPad)',
		],
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			0,
			'Web interface (Chrome on Mac)',
		],
		[
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
			0,
			'Web interface (Edge on Windows)',
		],
	])('names %s', (userAgent, touchPoints, expected) => {
		expect(describeBrowser(userAgent, touchPoints)).toBe(expected);
	});
});
