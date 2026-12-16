/**
 * The browser halves of the device client's seams.
 *
 * `client.ts` takes its socket, peer, microphone, and token store as injected
 * seams so the conformance suite can drive it with fakes. These are the real
 * implementations for a browser, shared by the two pages that run the client:
 * the reference client (`main.ts`) and the web interface's own voice
 * (`../browser-voice.ts`). One copy, so the two cannot disagree about how a
 * frame is framed or how the microphone is opened.
 */

import { ACAPPELLA_SIGNAL_MESSAGE } from '../../shared/acappella/signaling-protocol';
import type {
	PairingStore,
	SignalingSocket,
	SignalingSocketHandlers,
	StoredPairing,
} from './client';

/**
 * How loud counts as speech, as a linear RMS.
 *
 * Crude on purpose. A real client runs a VAD; this one only has to tell talking
 * over the reply (barge-in) from silence, and the desktop's own endpointing does
 * the real work.
 */
export const VAD_RMS_THRESHOLD = 0.06;

/** A pairing kept in `localStorage`, which is a browser's Keychain. */
export function createLocalStoragePairingStore(storageKey: string): PairingStore {
	return {
		read(): StoredPairing | null {
			try {
				const raw = localStorage.getItem(storageKey);
				return raw ? (JSON.parse(raw) as StoredPairing) : null;
			} catch {
				return null;
			}
		},
		write(pairing: StoredPairing): void {
			try {
				localStorage.setItem(storageKey, JSON.stringify(pairing));
			} catch {
				// Private browsing can refuse storage. The pairing still works for this
				// page; it is simply registered again next time.
			}
		},
		clear(): void {
			try {
				localStorage.removeItem(storageKey);
			} catch {
				// Nothing stored, or storage refused: either way nothing to clear.
			}
		},
	};
}

/**
 * A signaling socket over a plain browser WebSocket, in the app's envelope.
 *
 * Anything on the socket that is not an A Cappella frame belongs to some other
 * feature and is not this client's to read.
 */
export function openBrowserSignalingSocket(
	url: string,
	handlers: SignalingSocketHandlers,
	onError?: () => void
): SignalingSocket {
	const socket = new WebSocket(url);
	socket.onopen = () => handlers.onOpen();
	socket.onclose = () => handlers.onClose();
	socket.onerror = () => onError?.();
	socket.onmessage = (event) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
		} catch {
			return;
		}
		const frame = parsed as { type?: string; payload?: unknown };
		if (frame.type !== ACAPPELLA_SIGNAL_MESSAGE || !frame.payload) return;
		handlers.onMessage(frame.payload as Parameters<SignalingSocketHandlers['onMessage']>[0]);
	};
	return {
		send: (message) => {
			if (socket.readyState !== WebSocket.OPEN) return;
			socket.send(JSON.stringify({ type: ACAPPELLA_SIGNAL_MESSAGE, payload: message }));
		},
		close: () => socket.close(),
	};
}

/**
 * The microphone, with the browser's own echo canceller, noise suppression,
 * and gain control on. The echo canceller is what keeps the assistant's voice
 * coming out of this page's speaker from being transcribed as the user.
 */
export function openBrowserMicrophone(): Promise<MediaStream> {
	return navigator.mediaDevices.getUserMedia({
		audio: {
			echoCancellation: true,
			noiseSuppression: true,
			autoGainControl: true,
		},
	});
}

/**
 * Meter a stream once per animation frame, reporting its RMS (0 to 1).
 *
 * @returns a function that stops the meter and closes its audio context.
 */
export function startLevelMeter(stream: MediaStream, onLevel: (rms: number) => void): () => void {
	const audioContext = new AudioContext();
	// Safari creates a context outside a tap suspended, and a suspended analyser
	// reads silence forever. An active microphone capture lets it start.
	if (audioContext.state === 'suspended') void audioContext.resume().catch(() => {});
	const analyser = audioContext.createAnalyser();
	analyser.fftSize = 512;
	audioContext.createMediaStreamSource(stream).connect(analyser);
	const buffer = new Float32Array(analyser.fftSize);
	let frame = 0;
	let stopped = false;

	const tick = (): void => {
		if (stopped) return;
		analyser.getFloatTimeDomainData(buffer);
		let sum = 0;
		for (const sample of buffer) sum += sample * sample;
		onLevel(Math.sqrt(sum / buffer.length));
		frame = requestAnimationFrame(tick);
	};
	frame = requestAnimationFrame(tick);

	return () => {
		stopped = true;
		if (frame) cancelAnimationFrame(frame);
		void audioContext.close();
	};
}
