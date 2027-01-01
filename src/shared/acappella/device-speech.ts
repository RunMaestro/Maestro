/**
 * Device speech: the desktop's ears and voice, lent to a paired app.
 *
 * A phone that already holds a socket to this desktop (the web interface's QR
 * code, over a tunnel or not) sends it audio and gets words back, or sends it
 * words and gets audio back. The engines are the ones the user picked for A
 * Cappella: a local model, OpenAI, ElevenLabs, the system voice. So the app
 * ships no recogniser and no voice of its own, and never holds a provider key.
 *
 * This is NOT a voice session. Nothing is routed, no agent is prompted, and no
 * microphone on the desktop opens. An app that wants the whole Conductor
 * connects as a paired device (`device-protocol.ts`). Audio there is WebRTC,
 * which a quick tunnel cannot carry; audio here is JSON on the socket, which it
 * can.
 *
 * One WebSocket message type, {@link DEVICE_SPEECH_MESSAGE}, whose `payload` is
 * one of the shapes below, in both directions. A host that supports it lists the
 * type in the `messages` of its `host_capabilities` reply.
 *
 * Dependency-free: no Electron, no DOM, no Node. The wire contract is described
 * for client authors in `docs/ios-client/device-speech.md`.
 */

import type { VoiceProviderFailureKind } from './provider-errors';
import type { TtsVoice, VoiceProviderTier } from './providers';

/** The WebSocket message type this protocol rides in. One envelope, many payloads. */
export const DEVICE_SPEECH_MESSAGE = 'device_speech';

/**
 * Every voice arrives as 16-bit little-endian mono PCM at this rate, whatever
 * the engine makes, so a client needs one player and no decoder.
 */
export const DEVICE_SPEECH_OUTPUT_RATE = 24_000;

/** What a device is told when A Cappella is switched off. */
export const DEVICE_SPEECH_DISABLED_MESSAGE =
	'Voice is switched off on this desktop. Turn on A Cappella in Settings > Plugins.';

/** The longest text one `speak` takes. A longer reply is several of them. */
export const DEVICE_SPEECH_MAX_TEXT_CHARS = 8_000;

/** The most PCM one `hear` frame may carry. About five seconds at 48 kHz. */
export const DEVICE_SPEECH_MAX_FRAME_BYTES = 512 * 1024;

/** The longest one `listen` runs. */
export const DEVICE_SPEECH_MAX_LISTEN_MS = 5 * 60_000;

/** The rates a client may record at. Outside this it is not a microphone. */
export const DEVICE_SPEECH_MIN_INPUT_RATE = 8_000;
export const DEVICE_SPEECH_MAX_INPUT_RATE = 48_000;

const MAX_ID_CHARS = 100;
const MAX_VOICE_ID_CHARS = 200;
const MIN_SPEECH_RATE = 0.25;
const MAX_SPEECH_RATE = 4;

/** `id` is the client's own, and comes back on every answer to that request. */
export type DeviceSpeechRequest =
	/** What this desktop would hear and speak with, and whether each can run. */
	| { op: 'status'; id: string }
	/** The voices the configured engine offers. May ask a hosted provider. */
	| { op: 'voices'; id: string }
	/**
	 * Read text aloud. `voiceId` and `rate` default to the desktop's settings. A
	 * client that changes the speed in its own player sends `rate: 1`. Markdown is
	 * turned into speakable prose first, unless the client says `literal`: it has
	 * done that itself, or the user asked to hear the exact text.
	 */
	| {
			op: 'speak';
			id: string;
			text: string;
			voiceId?: string;
			rate?: number;
			literal?: boolean;
	  }
	/**
	 * Start an utterance. Audio may follow at once, without waiting for
	 * `listening`. `agentId` is the agent on the client's screen: its name is
	 * then the first thing the recogniser is told to expect.
	 */
	| { op: 'listen'; id: string; sampleRate: number; agentId?: string }
	/** The next audio of that utterance: base64 of 16-bit little-endian mono PCM. */
	| { op: 'hear'; id: string; audio: string }
	/** The user stopped talking. Answered with `heard`. */
	| { op: 'finish'; id: string }
	/** Drop a `listen` or cut off a `speak`. */
	| { op: 'cancel'; id: string };

/** One direction of speech, as configured on this desktop. */
export interface DeviceSpeechSlot {
	providerId: string;
	label: string;
	/** `cloud` means the audio or the text goes to that provider. Tell the user. */
	tier: VoiceProviderTier;
	ready: boolean;
	/** Why it cannot run. Absent when `ready`. */
	reason?: string;
	/** What the user can do about it, on the desktop. */
	action?: string;
}

export type DeviceSpeechErrorCode =
	| VoiceProviderFailureKind
	/** A Cappella is switched off on this desktop. */
	| 'disabled'
	/** The request is malformed. */
	| 'bad-request'
	/** The `listen` ran past {@link DEVICE_SPEECH_MAX_LISTEN_MS}. */
	| 'too-long'
	/** A `listen` that sent no audio for a while was closed. */
	| 'idle'
	/** Something broke on the desktop. */
	| 'failed';

export type DeviceSpeechReply =
	| {
			op: 'status';
			id: string;
			enabled: boolean;
			/** Speech in. Absent when voice is switched off. */
			hearing?: DeviceSpeechSlot;
			/** Speech out, with the voice and speed chosen on the desktop. */
			speaking?: DeviceSpeechSlot & { voiceId?: string; rate?: number };
	  }
	| { op: 'voices'; id: string; voices: TtsVoice[] }
	/** `seq` counts from 0 for each `speak`. `text` is on a sentence's first frame. */
	| {
			op: 'audio';
			id: string;
			seq: number;
			sampleRate: typeof DEVICE_SPEECH_OUTPUT_RATE;
			audio: string;
			text?: string;
	  }
	/** The last frame of a `speak`. */
	| { op: 'spoken'; id: string; audioMs: number; cancelled?: true }
	/** The recogniser is running. */
	| { op: 'listening'; id: string; providerId: string }
	/** Everything heard so far, not a delta. */
	| { op: 'partial'; id: string; text: string }
	/** The transcript. Empty when nobody said anything. */
	| { op: 'heard'; id: string; text: string }
	/** Ends the request. `message` is written for the user. */
	| { op: 'error'; id: string; code: DeviceSpeechErrorCode; message: string; recoverable: boolean };

/** The request's id when it carries a usable one, so a refusal can still name it. */
export function deviceSpeechRequestId(raw: unknown): string {
	const id = isRecord(raw) ? raw.id : undefined;
	return typeof id === 'string' && id.length <= MAX_ID_CHARS ? id : '';
}

/** Read one request off the wire. Null for anything malformed or out of range. */
export function parseDeviceSpeechRequest(raw: unknown): DeviceSpeechRequest | null {
	const id = deviceSpeechRequestId(raw);
	if (!id || !isRecord(raw)) return null;

	switch (raw.op) {
		case 'status':
		case 'voices':
		case 'finish':
		case 'cancel':
			return { op: raw.op, id };
		case 'speak': {
			const { text, voiceId, rate, literal } = raw;
			if (typeof text !== 'string' || text.length > DEVICE_SPEECH_MAX_TEXT_CHARS) return null;
			if (voiceId !== undefined && !isShortString(voiceId, MAX_VOICE_ID_CHARS)) return null;
			if (rate !== undefined && !isWithin(rate, MIN_SPEECH_RATE, MAX_SPEECH_RATE)) return null;
			if (literal !== undefined && typeof literal !== 'boolean') return null;
			return {
				op: 'speak',
				id,
				text,
				...(voiceId !== undefined ? { voiceId } : {}),
				...(rate !== undefined ? { rate } : {}),
				...(literal ? { literal } : {}),
			};
		}
		case 'listen': {
			const { sampleRate, agentId } = raw;
			if (
				!isWithin(sampleRate, DEVICE_SPEECH_MIN_INPUT_RATE, DEVICE_SPEECH_MAX_INPUT_RATE) ||
				!Number.isInteger(sampleRate)
			)
				return null;
			if (agentId !== undefined && !isShortString(agentId, MAX_ID_CHARS)) return null;
			return { op: 'listen', id, sampleRate, ...(agentId !== undefined ? { agentId } : {}) };
		}
		case 'hear': {
			const { audio } = raw;
			if (typeof audio !== 'string') return null;
			// Base64 is four characters for three bytes. Checked before anything decodes it.
			if (audio.length > Math.ceil(DEVICE_SPEECH_MAX_FRAME_BYTES / 3) * 4) return null;
			return { op: 'hear', id, audio };
		}
		default:
			return null;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isShortString(value: unknown, maxChars: number): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= maxChars;
}

function isWithin(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && value >= min && value <= max;
}
