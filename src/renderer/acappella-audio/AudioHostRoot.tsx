/**
 * AudioHostRoot - render entry for A Cappella's hidden audio window.
 *
 * The main process loads the ordinary renderer bundle with `?acappellaAudio`
 * (see `src/main/acappella/audio-host-window.ts`) and `main.tsx` mounts this
 * instead of the app. It renders nothing: the window exists only because
 * `AudioContext`, `getUserMedia`, and `AudioWorklet` live in a renderer and the
 * main process has none of them.
 *
 * The controller is a plain object rather than a hook so the audio lifecycle is
 * not tangled with React's. A microphone and an `AudioContext` are OS resources;
 * they need one owner with an explicit start and stop, not something that
 * re-runs when a dependency array changes.
 */

import { useEffect } from 'react';

import type { AudioHostCommand, AudioHostStatus } from '../../shared/acappella/audio-host';
import type { WebRtcHostCommand, WebRtcHostEvent } from '../../shared/acappella/webrtc-host';
import { logger } from '../utils/logger';
import { createAudioHostBridge, type AudioHostBridge } from './bridge';
import { MicCapture, listInputDevices } from './capture';
import { PeerRegistry, applyWebRtcCommand, type PeerAudioBinding } from './peer-connection';
import { TtsPlayback } from './playback';
import { SpeakerRoute, createAudioHostContext } from './speaker-route';
import { pcmWorkletUrl } from './worklet-url';

const LOG_CONTEXT = 'ACappellaAudioHost';

export interface AudioHostController {
	handleCommand(command: AudioHostCommand): void;
	/** Peer lifecycle and signaling, for the paired-device leg. */
	handleWebRtcCommand(command: WebRtcHostCommand): void;
	dispose(): void;
}

export interface CreateAudioHostControllerOptions {
	bridge?: AudioHostBridge;
	workletUrl?: string;
	/** Seam for tests; production always wants a real `AudioContext`. */
	createContext?: () => AudioContext;
	/** Seam for tests; production constructs a real `RTCPeerConnection`. */
	createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

/**
 * Wire the bridge to a capture and a playback over one shared `AudioContext`.
 *
 * The context is created on the first command that needs it, not here: the
 * window is built when a session starts, but a session that only speaks (or one
 * the user abandons) should never open an audio device.
 */
export function createAudioHostController(
	options: CreateAudioHostControllerOptions = {}
): AudioHostController {
	const bridge = options.bridge ?? createAudioHostBridge();
	const workletUrl = options.workletUrl ?? pcmWorkletUrl;
	const createContext = options.createContext ?? createAudioHostContext;

	let context: AudioContext | null = null;
	let capture: MicCapture | null = null;
	let playback: TtsPlayback | null = null;
	let speaker: SpeakerRoute | null = null;
	let disposed = false;

	/** The paired device holding the floor, and the microphone it is sending. */
	let remoteCapture: { deviceId: string; stream: MediaStream } | null = null;
	/** The tap that turns the shared playback output into a sendable track. */
	let outboundDestination: MediaStreamAudioDestinationNode | null = null;

	const onStatus = (status: AudioHostStatus) => bridge.sendStatus(status);

	/**
	 * Publish the input list.
	 *
	 * Called on boot, on every device change, and after capture starts. The last
	 * one matters: Chromium redacts device LABELS until a capture has been granted
	 * once, so the boot-time list is often a set of unnamed entries, and a picker
	 * built from it alone would offer "Microphone 1 / Microphone 2" forever.
	 */
	const publishInputDevices = async (): Promise<void> => {
		if (disposed) return;
		try {
			onStatus({ kind: 'input-devices', devices: await listInputDevices() });
		} catch {
			// Enumeration failing is not a session failure - the picker just has
			// nothing to add beyond the system default.
		}
	};

	const ensureContext = (): AudioContext => {
		if (!context) context = createContext();
		return context;
	};

	const ensureCapture = (): MicCapture => {
		if (!capture) {
			capture = new MicCapture({
				context: ensureContext(),
				workletUrl,
				onFrame: (frame) => bridge.sendFrame(frame),
				onStatus,
			});
		}
		return capture;
	};

	const ensurePlayback = (): TtsPlayback => {
		if (!playback) {
			const route = new SpeakerRoute(ensureContext());
			speaker = route;
			playback = new TtsPlayback({
				context: ensureContext(),
				openSpeaker: () => route.open(),
				onStatus: (status) => {
					if (status.kind === 'playback-state' && !status.playing) route.releaseWhenQuiet();
					onStatus(status);
				},
			});
		}
		return playback;
	};

	const handleCommand = (command: AudioHostCommand): void => {
		if (disposed) return;
		switch (command.kind) {
			case 'start-capture':
				// While a device holds the floor, ITS microphone is the one a session
				// reopens after a pause. Opening this machine's instead would listen to
				// the wrong room.
				if (remoteCapture) {
					void ensureCapture().startWithStream(remoteCapture.stream, {
						deviceId: remoteCapture.deviceId,
					});
					break;
				}
				void ensureCapture()
					.start(command.deviceId)
					// Labels are readable once a capture has been granted, so this is the
					// moment the picker can finally show real device names.
					.then(() => publishInputDevices());
				break;
			case 'stop-capture':
				capture?.stop('requested');
				break;
			case 'list-input-devices':
				void publishInputDevices();
				break;
			case 'play':
				void ensurePlayback().enqueue({
					utteranceId: command.utteranceId,
					format: command.format,
					sampleRate: command.sampleRate,
					data: command.data,
				});
				break;
			case 'end-utterance':
				playback?.endUtterance(command.utteranceId);
				break;
			case 'flush':
				// Barge-in. Nothing to flush when playback was never built, and
				// building one here just to empty it would open an audio device.
				playback?.flush();
				break;
			case 'duck':
				playback?.duck(command.gain, command.ms);
				break;
			case 'set-volume':
				// Built on demand, unlike `flush` and `duck`: the volume has to be in
				// place BEFORE the first chunk arrives, or the opening sentence of a
				// session comes out at the previous level.
				ensurePlayback().setVolume(command.volume);
				break;
		}
	};

	/**
	 * How a peer reaches the audio graph.
	 *
	 * Both directions are TAPS on the existing pipeline rather than new ones: the
	 * remote microphone goes into the same worklet a local microphone does, and
	 * the outbound voice comes off the same node the speakers hear. That is what
	 * makes a remote turn byte-for-byte identical to a local one downstream.
	 */
	const peerAudio: PeerAudioBinding = {
		attachRemoteStream: (stream, deviceId) => {
			remoteCapture = { deviceId, stream };
			void ensureCapture().startWithStream(stream, { deviceId });
		},
		detachRemoteStream: (deviceId) => {
			// Only the device that actually holds the capture may close it: a
			// detach from a device that already lost the floor would shut the
			// microphone of the one that just took it.
			if (remoteCapture?.deviceId !== deviceId) return;
			remoteCapture = null;
			capture?.stop('requested');
		},
		getOutboundTrack: () => {
			const ctx = ensureContext();
			if (!outboundDestination) {
				outboundDestination = ctx.createMediaStreamDestination();
				ensurePlayback().outputNode.connect(outboundDestination);
			}
			return outboundDestination.stream.getAudioTracks()[0] ?? null;
		},
	};

	const peers = new PeerRegistry({
		audio: peerAudio,
		createPeerConnection: options.createPeerConnection,
		callbacks: {
			onAnswer: (deviceId, answer) => sendPeerEvent({ kind: 'answer', deviceId, answer }),
			onIceCandidate: (deviceId, candidate) =>
				sendPeerEvent({ kind: 'ice-candidate', deviceId, candidate }),
			onConnectionState: (deviceId, state) =>
				sendPeerEvent({ kind: 'connection-state', deviceId, state }),
			onStats: (stats) => sendPeerEvent({ kind: 'stats', stats }),
			onMessage: (deviceId, message) => sendPeerEvent({ kind: 'message', deviceId, message }),
			onError: (deviceId, message) => sendPeerEvent({ kind: 'peer-error', deviceId, message }),
		},
	});

	function sendPeerEvent(event: WebRtcHostEvent): void {
		if (disposed) return;
		bridge.sendWebRtcEvent(event);
	}

	// The switch itself lives next to the registry it drives, so the conformance
	// harness can apply the identical commands with no DOM around it.
	const handleWebRtcCommand = (command: WebRtcHostCommand): void => {
		if (disposed) return;
		applyWebRtcCommand(peers, command, sendPeerEvent);
	};

	const unsubscribe = bridge.onCommand(handleCommand);
	const unsubscribeWebRtc = bridge.onWebRtcCommand(handleWebRtcCommand);
	bridge.sendStatus({ kind: 'ready' });
	// So a picker has something to show before the first session. Labels may be
	// redacted at this point; `start-capture` republishes once they are not.
	void publishInputDevices();
	// A microphone plugged in or pulled out changes what is selectable, and the
	// picker has to follow rather than showing a device that is no longer there.
	navigator.mediaDevices?.addEventListener?.('devicechange', () => {
		void publishInputDevices();
	});
	logger.info('A Cappella audio host ready', LOG_CONTEXT);

	return {
		handleCommand,
		handleWebRtcCommand,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			unsubscribe();
			unsubscribeWebRtc();
			peers.closeAll('the desktop closed the audio host');
			capture?.dispose();
			playback?.dispose();
			speaker?.dispose();
			// Closing the context releases the output device too; a hidden window
			// holding one open is invisible and therefore never noticed.
			void context?.close();
			capture = null;
			playback = null;
			speaker = null;
			outboundDestination = null;
			context = null;
		},
	};
}

export function AudioHostRoot(): null {
	useEffect(() => {
		const controller = createAudioHostController();
		return () => controller.dispose();
	}, []);

	return null;
}
