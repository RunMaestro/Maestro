/**
 * A Cappella in the web interface: the browser is the microphone and speaker.
 *
 * On the desktop, `window.maestro.voice` talks to a session in the main
 * process that captures the Mac's microphone through a hidden audio window. A
 * browser is a different machine, so that microphone is the wrong one, and the
 * bridge refuses the whole voice namespace for exactly that reason. What a
 * browser CAN be is a paired device: the same thing a phone is. The session,
 * the speech to text, the routing, and the voice all stay on the desktop; the
 * browser holds the floor over WebRTC, sends its microphone, and plays the
 * reply.
 *
 * So this module does not reimplement voice. It replaces the session-level
 * methods of `window.maestro.voice` with ones that drive the device client the
 * reference page already uses (`acappella-client/client.ts`), and feeds that
 * client's event stream to the renderer. The renderer's store, HUD, and buttons
 * run unchanged: a session event is the same object whether it arrived over IPC
 * or over a data channel. Settings-level methods (models, voices) are left alone
 * and use the bridge, which refuses the desktop-only ones (keys, paired devices).
 *
 * The page registers itself with `owner-pair` the first time it presses talk;
 * there is no code and no approval sheet, because its socket is already the
 * owner's. Nothing runs until that press: no socket, no peer, no microphone.
 */

import type { VoiceEvent, VoiceScope } from '../shared/acappella/protocol';
import type { VoiceControlAction, VoiceControlReply } from '../shared/acappella/voice-control';
import {
	VAD_RMS_THRESHOLD,
	createLocalStoragePairingStore,
	openBrowserMicrophone,
	openBrowserSignalingSocket,
	startLevelMeter,
} from './acappella-client/browser-adapters';
import {
	ACappellaReferenceClient,
	CONTROL_DISCONNECTED_MESSAGE,
	type ClientEvent,
	type ClientState,
	type PairingTarget,
} from './acappella-client/client';
import { currentToken, getWsUrl } from './electron-shim';

type VoiceApi = Window['maestro']['voice'];

/** The device-client surface this module drives. The real class, or a test fake. */
export type BrowserVoiceClient = Pick<
	ACappellaReferenceClient,
	| 'subscribe'
	| 'snapshot'
	| 'connect'
	| 'disconnect'
	| 'pressFloor'
	| 'setListening'
	| 'control'
	| 'requestBargeIn'
	| 'requestStop'
	| 'reportAudioLevel'
	| 'microphone'
>;

/** Where the reply is heard. An `<audio>` element in the page, or a test fake. */
export interface BrowserVoicePlayback {
	/** Called inside the user's press, so a later `play()` is allowed. */
	unlock(): void;
	setStream(stream: MediaStream): void;
	setVolume(volume: number): void;
	/**
	 * Make sure the reply is playing. Called as a reply starts and as the
	 * microphone opens: iPad Safari can pause the element when capture starts or
	 * stops, and it allows playback while the microphone is open.
	 */
	resume(): void;
}

export interface BrowserVoiceDeps {
	/** Built on the first press, never before. */
	createClient: () => BrowserVoiceClient;
	/** The desktop this page was served by. */
	target: () => PairingTarget;
	playback: BrowserVoicePlayback;
	/** Meter the open microphone; returns the stop function. */
	meter: (stream: MediaStream, onLevel: (rms: number) => void) => () => void;
	/** Why this page cannot do voice at all, or null when it can. */
	supportProblem: () => string | null;
	/** How long to wait for the audio connection. */
	connectTimeoutMs?: number;
	/** How long to wait for the desktop to hand this page the microphone. */
	floorTimeoutMs?: number;
}

/** The pairing this page keeps between visits, separate from the reference page's. */
export const WEB_INTERFACE_PAIRING_KEY = 'maestro.acappella.webInterfaceDevice';

/** Long enough for a TURN-relayed ICE negotiation; short enough to be an answer. */
export const BROWSER_VOICE_CONNECT_TIMEOUT_MS = 20_000;

/**
 * Long enough for the desktop to load its speech models on a cold first press.
 * Not an error when it runs out: the session reports its own failures as events.
 */
export const BROWSER_VOICE_FLOOR_TIMEOUT_MS = 10_000;

/** How far a reply is turned down while the user talks over it. */
const DUCKED_VOLUME_FACTOR = 0.15;

export const INSECURE_PAGE_MESSAGE =
	'Voice in the browser needs a secure page. Open the web interface over HTTPS (the Remote Control link) or on localhost: a plain http:// network address cannot use the microphone.';

export const NO_MEDIA_PATH_MESSAGE =
	'Could not open an audio connection to the desktop. The web interface reaches it, but voice audio needs a direct network path: the same network, an overlay such as Tailscale, or a TURN server (Settings > Plugins > A Cappella > Paired Devices).';

const CONDUCTOR_SCOPE: VoiceScope = { kind: 'conductor' };

/** The result of a control request, or its refusal as an error to show. */
function answered<A extends VoiceControlAction>(reply: VoiceControlReply<A>) {
	if (!reply.ok) throw new Error(reply.reason);
	return reply.result;
}

/**
 * The browser-backed session methods of `window.maestro.voice`.
 *
 * Every method a renderer surface uses to run a session is here; the ones that
 * only the desktop can answer are not, so they keep the bridge's refusal.
 */
export type BrowserVoiceMethods = Pick<
	VoiceApi,
	| 'start'
	| 'stop'
	| 'stopWord'
	| 'interrupt'
	| 'endUtterance'
	| 'setListening'
	| 'setScope'
	| 'setListenMode'
	| 'setForceSend'
	| 'openMicSettings'
	| 'setVolume'
	| 'getState'
	| 'getRoster'
	| 'onEvent'
>;

export interface BrowserVoice extends BrowserVoiceMethods {
	/** Leave the desktop cleanly, so it is not left waiting for ICE to notice. */
	dispose(reason?: string): void;
}

export function createBrowserVoice(deps: BrowserVoiceDeps): BrowserVoice {
	const connectTimeoutMs = deps.connectTimeoutMs ?? BROWSER_VOICE_CONNECT_TIMEOUT_MS;
	const floorTimeoutMs = deps.floorTimeoutMs ?? BROWSER_VOICE_FLOOR_TIMEOUT_MS;
	const listeners = new Set<(event: VoiceEvent) => void>();

	let client: BrowserVoiceClient | null = null;
	let state: ClientState | null = null;
	let lastScope: VoiceScope = CONDUCTOR_SCOPE;
	let roster: Extract<VoiceEvent, { type: 'agent-roster' }>['agents'] = [];
	let speaking = false;
	let volume = 1;
	let ducked = false;
	let stopMeter: (() => void) | null = null;
	/** Every error line the client logged, so a waiting press can fail with it. */
	let errorCount = 0;
	let lastError = '';

	const applyVolume = (): void =>
		deps.playback.setVolume(ducked ? volume * DUCKED_VOLUME_FACTOR : volume);

	/**
	 * The desktop names whichever microphone holds the session. From this page,
	 * this page's own microphone is the local one: without the rewrite the HUD
	 * would announce the browser as a remote device listening for it.
	 */
	const fromThisPage = (event: VoiceEvent): VoiceEvent => {
		const origin = 'origin' in event ? event.origin : undefined;
		if (origin?.kind !== 'remote' || origin.deviceId !== state?.deviceId) return event;
		return { ...event, origin: { kind: 'local' } } as VoiceEvent;
	};

	const handleClientEvent = (event: ClientEvent): void => {
		switch (event.type) {
			case 'state': {
				const wasSending = state?.sending === true;
				state = event.state;
				// The meter follows the microphone, which follows the floor.
				if (state.sending && !wasSending) {
					deps.playback.resume();
					const stream = client?.microphone;
					if (stream) {
						stopMeter?.();
						stopMeter = deps.meter(stream, (rms) => {
							const isSpeech = rms > VAD_RMS_THRESHOLD;
							client?.reportAudioLevel(rms, isSpeech);
							// Talking over the reply. The client ducks before the frame goes out.
							if (isSpeech && speaking) client?.requestBargeIn();
						});
					}
				}
				if (!state.sending && wasSending) {
					stopMeter?.();
					stopMeter = null;
				}
				return;
			}
			case 'voice-event': {
				const voiceEvent = event.event;
				if (voiceEvent.type === 'agent-roster') roster = voiceEvent.agents;
				if (voiceEvent.type === 'speak-start') {
					speaking = true;
					deps.playback.resume();
				}
				if (voiceEvent.type === 'speak-end' || voiceEvent.type === 'barge-in') speaking = false;
				const forwarded = fromThisPage(voiceEvent);
				for (const listener of [...listeners]) listener(forwarded);
				return;
			}
			case 'remote-track':
				deps.playback.setStream(event.stream);
				applyVolume();
				return;
			case 'duck':
				ducked = event.ducked;
				applyVolume();
				return;
			case 'log':
				if (event.level === 'error') {
					errorCount += 1;
					lastError = event.text;
				}
				return;
		}
	};

	const ensureClient = (): BrowserVoiceClient => {
		if (client) return client;
		client = deps.createClient();
		client.subscribe(handleClientEvent);
		return client;
	};

	/**
	 * Resolve when `done` holds, reject with `fail`'s sentence when it returns
	 * one, and settle as `onTimeout` says when neither happens in time.
	 */
	const waitFor = (
		target: BrowserVoiceClient,
		done: (snapshot: ClientState) => boolean,
		fail: (snapshot: ClientState) => string | null,
		timeoutMs: number,
		onTimeout: () => Error | null
	): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			let settled = false;
			let unsubscribe: (() => void) | null = null;
			const settle = (error: Error | null): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				// `subscribe` replays the current state synchronously, so this can run
				// before `unsubscribe` exists; the check after `subscribe` covers that.
				unsubscribe?.();
				if (error) reject(error);
				else resolve();
			};
			const timer = setTimeout(() => settle(onTimeout()), timeoutMs);
			unsubscribe = target.subscribe((event) => {
				// An error line is checked too: a refused microphone is only a log line,
				// with no state change behind it, so a state-only check never saw it and
				// the press "succeeded" at the timeout. `handleClientEvent` subscribed
				// first (in `ensureClient`), so `errorCount` already counts this line.
				const isError = event.type === 'log' && event.level === 'error';
				if (event.type !== 'state' && !isError) return;
				const snapshot = event.type === 'state' ? event.state : target.snapshot();
				const problem = fail(snapshot);
				if (problem) settle(new Error(problem));
				else if (done(snapshot)) settle(null);
			});
			if (settled) unsubscribe();
		});

	/** Connect the audio leg, registering this page on the way if it has to. */
	const connect = async (target: BrowserVoiceClient): Promise<void> => {
		const current = target.snapshot();
		if (current.ready) return;
		if (current.phase === 'idle' || current.phase === 'terminal') {
			target.connect(deps.target());
		}
		await waitFor(
			target,
			(snapshot) => snapshot.ready,
			(snapshot) =>
				snapshot.phase === 'terminal' ? snapshot.message || NO_MEDIA_PATH_MESSAGE : null,
			connectTimeoutMs,
			() => {
				// Stop it retrying in the background: the user is told now, and the
				// next press starts clean.
				target.disconnect('the audio connection never opened');
				return new Error(NO_MEDIA_PATH_MESSAGE);
			}
		);
	};

	/**
	 * Press talk, and wait until the desktop hands this page the microphone and it
	 * is actually open, so a refused microphone permission fails the press that
	 * caused it instead of leaving a session that listens to nothing.
	 */
	const press = async (target: BrowserVoiceClient, scope: VoiceScope): Promise<void> => {
		const errorsBefore = errorCount;
		target.pressFloor(scope);
		await waitFor(
			target,
			(snapshot) => snapshot.sending,
			() => (errorCount > errorsBefore ? lastError : null),
			floorTimeoutMs,
			() => null
		);
	};

	const live = (): BrowserVoiceClient | null => (client && state?.ready ? client : null);

	return {
		start: async (scope, options) => {
			const problem = deps.supportProblem();
			if (problem) throw new Error(problem);
			// First, and synchronously: this is the user's press, and a browser only
			// lets a page start audio playback from inside one.
			deps.playback.unlock();
			lastScope = scope ?? CONDUCTOR_SCOPE;
			const target = ensureClient();
			await connect(target);
			// This page already holds a session. The desktop reads a second press as a
			// repeat of the first and drops its scope, so the session is re-bound.
			if (!options?.paused && target.snapshot().floor.isSelf) {
				answered(await target.control({ action: 'scope', scope: lastScope }));
				if (target.snapshot().floor.isSelf) target.setListening('open');
				return { snapshot: null, substitutions: [] };
			}
			// Push-to-talk started by something other than a press: connected and
			// ready, with the microphone shut until the talk button opens it.
			if (!options?.paused) await press(target, lastScope);
			// The session lives on the desktop; its state arrives as events.
			return { snapshot: null, substitutions: [] };
		},
		stop: async () => {
			live()?.requestStop();
		},
		stopWord: async () => {
			live()?.requestStop();
		},
		interrupt: async () => {
			const target = live();
			if (!target || !speaking) return false;
			target.requestBargeIn();
			return true;
		},
		endUtterance: async () => {
			live()?.setListening('send-now');
		},
		setListening: async ({ listening, hold, send }) => {
			const target = live();
			if (!target) return false;
			const holding = target.snapshot().sending;
			if (!listening) {
				if (!holding) return false;
				target.setListening(send ? 'release' : 'mute');
				return true;
			}
			// Without the floor there is no session of this page's to open, so the
			// press starts one; its microphone opens with it.
			if (!holding) await press(target, lastScope);
			if (holding || hold) target.setListening(hold ? 'hold' : 'open');
			return true;
		},
		// Re-binds the session this page holds. With none, the next press carries
		// the scope. A refusal is thrown, so the caller can show its sentence.
		setScope: async (scope) => {
			const target = live();
			// Another microphone's session is asked for too: the desktop says who has it.
			if (!target?.snapshot().floor.holder) {
				lastScope = scope;
				return false;
			}
			const { applied } = answered(await target.control({ action: 'scope', scope }));
			if (applied) lastScope = scope;
			return applied;
		},
		// Throws with no connection: the caller then stores the mode in settings,
		// which the next session reads.
		setListenMode: async (mode) => {
			const target = live();
			if (!target) throw new Error(CONTROL_DISCONNECTED_MESSAGE);
			return answered(await target.control({ action: 'listen-mode', mode })).applied;
		},
		setForceSend: async (enabled) => {
			const target = live();
			if (!target) return false;
			return answered(await target.control({ action: 'force-send', enabled })).applied;
		},
		// This page's microphone permission is the browser's, and no page can open
		// the browser's own settings.
		openMicSettings: async () => false,
		setVolume: async (next) => {
			volume = Math.max(0, Math.min(1, next));
			applyVolume();
			return true;
		},
		// Nothing to catch up from: this page only knows the session through events.
		getState: async () => null,
		getRoster: async () => roster,
		onEvent: (handler) => {
			listeners.add(handler);
			return () => {
				listeners.delete(handler);
			};
		},
		dispose: (reason = 'the web interface closed') => {
			stopMeter?.();
			stopMeter = null;
			client?.disconnect(reason);
		},
	};
}

// ---------------------------------------------------------------------------
// The browser wiring
// ---------------------------------------------------------------------------

/** "Web interface (Safari on iPad)": what the desktop's device list shows. */
export function describeBrowser(userAgent: string, maxTouchPoints = 0): string {
	const browser = /Edg\//.test(userAgent)
		? 'Edge'
		: /Firefox\/|FxiOS\//.test(userAgent)
			? 'Firefox'
			: /Chrome\/|CriOS\//.test(userAgent)
				? 'Chrome'
				: /Safari\//.test(userAgent)
					? 'Safari'
					: 'Browser';
	const os = /iPhone/.test(userAgent)
		? 'iPhone'
		: /iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
			? 'iPad'
			: /Android/.test(userAgent)
				? 'Android'
				: /Mac OS X|Macintosh/.test(userAgent)
					? 'Mac'
					: /Windows/.test(userAgent)
						? 'Windows'
						: /Linux/.test(userAgent)
							? 'Linux'
							: null;
	return os ? `Web interface (${browser} on ${os})` : `Web interface (${browser})`;
}

/** Why this page cannot run voice, in a sentence the user can act on. */
export function browserVoiceSupportProblem(target: Window): string | null {
	const supported =
		target.isSecureContext === true &&
		typeof target.navigator?.mediaDevices?.getUserMedia === 'function' &&
		typeof (target as Window & { RTCPeerConnection?: unknown }).RTCPeerConnection === 'function';
	return supported ? null : INSECURE_PAGE_MESSAGE;
}

/** The input events that count as a user gesture for media playback. */
const GESTURE_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

function createAudioElementPlayback(doc: Document): BrowserVoicePlayback {
	let element: HTMLAudioElement | null = null;
	let awaitingGesture = false;
	const audio = (): HTMLAudioElement => {
		if (element) return element;
		element = doc.createElement('audio');
		element.autoplay = true;
		element.setAttribute('playsinline', '');
		element.hidden = true;
		doc.body.appendChild(element);
		return element;
	};
	/**
	 * Play, and when the browser refuses (no gesture behind it), play again on
	 * the next tap or key anywhere in the page. Safari only lets a page start
	 * sound from inside a gesture, and the press that started the session may
	 * have expired across the round trips before the reply track arrived.
	 */
	const play = (): void => {
		const node = audio();
		if (!node.srcObject || !node.paused) return;
		void node.play().catch(() => {
			if (awaitingGesture) return;
			awaitingGesture = true;
			const retry = (): void => {
				awaitingGesture = false;
				for (const type of GESTURE_EVENTS) doc.removeEventListener(type, retry, true);
				void node.play().catch(() => {});
			};
			for (const type of GESTURE_EVENTS) doc.addEventListener(type, retry, true);
		});
	};
	return {
		unlock: () => {
			// Playing the element inside the gesture is what lets the reply play
			// later on Safari, which grants playback per element.
			void audio()
				.play()
				.catch(() => {});
		},
		setStream: (stream) => {
			audio().srcObject = stream;
			play();
		},
		setVolume: (volume) => {
			audio().volume = volume;
		},
		resume: play,
	};
}

/** The desktop this page was served by, as a pairing target. */
function servedTarget(target: Window): PairingTarget {
	const secure = target.location.protocol === 'https:';
	return {
		host: target.location.hostname,
		port: Number(target.location.port) || (secure ? 443 : 80),
		token: currentToken(),
		secure,
		socketUrl: getWsUrl(),
		ownerPair: true,
	};
}

/**
 * Replace the session methods of `window.maestro.voice` with browser-backed ones.
 *
 * Runs after the preload has built `window.maestro` and before the renderer
 * mounts, so every surface sees the browser version from its first render. A
 * page without a voice namespace (a test, a stripped build) is left alone.
 */
export function installBrowserVoice(target: Window): void {
	const voice = target.maestro?.voice;
	if (!voice) return;
	const browserVoice = createBrowserVoice({
		createClient: () =>
			new ACappellaReferenceClient({
				identity: {
					name: describeBrowser(target.navigator.userAgent, target.navigator.maxTouchPoints),
					platform: 'browser',
					appVersion: __APP_VERSION__,
				},
				store: createLocalStoragePairingStore(WEB_INTERFACE_PAIRING_KEY),
				openSocket: (url, handlers) => openBrowserSignalingSocket(url, handlers),
				createPeerConnection: (config) => new RTCPeerConnection(config),
				openMicrophone: openBrowserMicrophone,
			}),
		target: () => servedTarget(target),
		playback: createAudioElementPlayback(target.document),
		meter: startLevelMeter,
		supportProblem: () => browserVoiceSupportProblem(target),
	});
	const { dispose, ...methods } = browserVoice;
	Object.assign(voice, methods);
	target.addEventListener('pagehide', () => dispose());
}
