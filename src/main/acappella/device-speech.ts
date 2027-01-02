/**
 * Device speech: hear and speak for a paired app, with no voice session.
 *
 * The wire contract is `src/shared/acappella/device-speech.ts`; this is the
 * desktop half. It adds no engine. Every word goes through the providers the
 * user picked for A Cappella (`createSpeechProvider`), so a phone hears the voice
 * the desktop has, and a change in Settings lands on the phone's next sentence.
 *
 *   - **No session, no microphone, no speakers.** Nothing here touches
 *     `VoiceSessionService` or the audio host. It runs beside a live session.
 *   - **No substitution.** An engine that cannot run answers with its own
 *     reason. Nothing falls through to another one, and least of all to a hosted
 *     one: that would spend the user's money and send their voice somewhere they
 *     did not choose.
 *   - **Keys stay here.** A reply carries audio, text, or a sentence for the
 *     user, never a credential.
 *   - **An unattended request ends.** A socket that closes takes its requests
 *     with it, and a `listen` that goes silent is closed.
 */

import {
	DEVICE_SPEECH_DISABLED_MESSAGE,
	DEVICE_SPEECH_MAX_LISTEN_MS,
	DEVICE_SPEECH_OUTPUT_RATE,
	deviceSpeechRequestId,
	parseDeviceSpeechRequest,
	type DeviceSpeechErrorCode,
	type DeviceSpeechReply,
	type DeviceSpeechRequest,
	type DeviceSpeechSlot,
} from '../../shared/acappella/device-speech';
import type { RosterAgent } from '../../shared/acappella/protocol';
import { isVoiceProviderError, VoiceProviderError } from '../../shared/acappella/provider-errors';
import type { SttProvider, TtsProvider, TtsVoice } from '../../shared/acappella/providers';
import type { VoiceReadiness } from '../../shared/acappella/readiness';
import { prepareSpeechText } from '../../shared/acappella/speech-text';
import {
	buildSpeechVocabulary,
	isVocabularyReadBack,
} from '../../shared/acappella/speech-vocabulary';
import { resampleLinear } from '../../shared/audio/pcm';
import { correctSpeechVocabulary } from '../local-models/speech-vocabulary';
import { captureException } from '../utils/sentry';
import { resolveVoiceReadiness } from './models/capability-gate';
import { releaseVoiceProvider } from './providers/cascade-pipeline';
import {
	createSpeechProvider,
	listVoiceProviders,
	oneShotSpeechSettings,
	pipelineKey,
	type VoiceProviderSettings,
} from './providers/provider-registry';

/** One second of audio per frame: playback starts early and other messages fit between. */
const OUTPUT_FRAME_SAMPLES = DEVICE_SPEECH_OUTPUT_RATE;

/** Sentences one client may have in the works. An app asks for one or two ahead. */
const MAX_OPEN_SPEAKS = 8;

/** A `listen` with no audio for this long was abandoned by a client that kept its socket. */
export const LISTEN_IDLE_MS = 30_000;

/**
 * How long the voice stays loaded after its last sentence. Long enough that the
 * next reply finds a local model in memory and a hosted connection open.
 */
export const VOICE_IDLE_RELEASE_MS = 5 * 60_000;

/**
 * An utterance is transcribed in pieces, because a recogniser keeps only the
 * TAIL of a long one (Whisper's window is 30 seconds). From the first mark a
 * quiet moment ends the piece; at the second it ends regardless.
 */
const PIECE_SOFT_MS = 15_000;
const PIECE_HARD_MS = 25_000;
/** A moment this much quieter than the piece's average is a gap between words. */
const QUIET_RATIO = 0.25;

/** One connected app, as the transport presents it. */
export interface DeviceSpeechClient {
	id: string;
	send(reply: DeviceSpeechReply): void;
	/**
	 * Resolves when the socket can take more audio, false when it is gone. The
	 * next sentence is not rendered until then, so a slow link holds back the
	 * engine instead of filling the socket's buffer.
	 */
	whenWritable(): Promise<boolean>;
}

export interface DeviceSpeechDeps {
	isEnabled(): boolean;
	/** Read per request, so a settings change lands on the next one. */
	readSettings(): VoiceProviderSettings;
	readRoster(): Promise<RosterAgent[]>;
	/** Defaults to the capability gate. */
	readReadiness?: (settings: VoiceProviderSettings) => Promise<VoiceReadiness>;
	/** Defaults to the provider registry. */
	createStt?: (settings: VoiceProviderSettings) => SttProvider;
	/** Defaults to the provider registry. */
	createTts?: (settings: VoiceProviderSettings) => TtsProvider;
	/** The names pass a session gives its transcripts. Defaults to that pass. */
	refineTranscript?: typeof correctSpeechVocabulary;
}

/** One utterance being heard. */
interface Hearing {
	readonly id: string;
	readonly client: DeviceSpeechClient;
	readonly sampleRate: number;
	readonly provider: SttProvider;
	readonly abort: AbortController;
	/** Audio that arrived before the recogniser was ready. Null once it is. */
	waiting: Int16Array[] | null;
	/** Settles when the recogniser runs. */
	ready: Promise<void>;
	/** The pieces already sent to be transcribed, in order. */
	pieces: Promise<void>;
	vocabulary: string[];
	finals: string[];
	heardMs: number;
	pieceMs: number;
	/** Sum over the piece of each buffer's mean level times its length. */
	pieceLevel: number;
	finishing: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
}

interface Speaking {
	cancelled: boolean;
}

/** The loaded voice, shared by every client: one Kokoro in memory, one OpenAI connection. */
interface LoadedVoice {
	readonly key: string;
	readonly provider: TtsProvider;
	readonly uses: Set<object>;
	/** Settings moved on. Released once its last sentence is done. */
	retired: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
}

interface ClientState {
	hearing: Hearing | null;
	readonly speaking: Map<string, Speaking>;
}

/** A refusal this module makes itself, rather than a provider. */
class DeviceSpeechRefusal extends Error {
	constructor(
		readonly code: DeviceSpeechErrorCode,
		message: string,
		readonly recoverable = false
	) {
		super(message);
		this.name = 'DeviceSpeechRefusal';
	}
}

export class DeviceSpeechService {
	private readonly clients = new Map<string, ClientState>();
	private voice: LoadedVoice | null = null;

	constructor(private readonly deps: DeviceSpeechDeps) {}

	/**
	 * Take one message from a client. Returns at once: answers come through
	 * `client.send`. Audio frames are taken in the order they are handed over.
	 */
	handle(client: DeviceSpeechClient, raw: unknown): void {
		const request = parseDeviceSpeechRequest(raw);
		if (!request) {
			const id = deviceSpeechRequestId(raw);
			const error = new DeviceSpeechRefusal(
				'bad-request',
				'Maestro could not read this speech request.'
			);
			// An error ends the request it names, so a bad frame ends its utterance.
			const hearing = this.clients.get(client.id)?.hearing;
			if (hearing && hearing.id === id) this.fail(hearing, error);
			else this.refuse(client, id, error);
			return;
		}
		if (request.op === 'cancel') return this.cancel(client.id, request.id);
		if (request.op === 'status')
			return this.run(client, request.id, () => this.status(client, request.id));
		if (!this.deps.isEnabled()) {
			this.refuse(
				client,
				request.id,
				new DeviceSpeechRefusal('disabled', DEVICE_SPEECH_DISABLED_MESSAGE)
			);
			return;
		}

		switch (request.op) {
			case 'voices':
				return this.run(client, request.id, () => this.voices(client, request.id));
			case 'speak':
				return this.run(client, request.id, () => this.speak(client, request));
			case 'listen':
				return this.listen(client, request);
			case 'hear':
				return this.hear(client.id, request);
			case 'finish': {
				const hearing = this.clients.get(client.id)?.hearing;
				if (hearing?.id === request.id && !hearing.finishing) void this.finish(hearing);
			}
		}
	}

	/** A socket went away, and everything it asked for with it. */
	disconnect(clientId: string): void {
		const state = this.clients.get(clientId);
		if (!state) return;
		if (state.hearing) this.close(state.hearing);
		for (const id of [...state.speaking.keys()]) this.cancel(clientId, id);
		this.clients.delete(clientId);
	}

	/** End every request and unload the voice: voice was switched off, or the app is quitting. */
	async stop(): Promise<void> {
		for (const clientId of [...this.clients.keys()]) this.disconnect(clientId);
		const voice = this.voice;
		this.voice = null;
		if (voice) await this.releaseVoice(voice);
	}

	// -- Asking ---------------------------------------------------------------

	private async status(client: DeviceSpeechClient, id: string): Promise<void> {
		if (!this.deps.isEnabled()) {
			client.send({ op: 'status', id, enabled: false });
			return;
		}
		const settings = oneShotSpeechSettings(this.deps.readSettings());
		const readiness = await (this.deps.readReadiness ?? readDeviceReadiness)(settings);
		client.send({
			op: 'status',
			id,
			enabled: true,
			hearing: describeSlot('stt', readiness),
			speaking: {
				...describeSlot('tts', readiness),
				...(settings.voiceId ? { voiceId: settings.voiceId } : {}),
				...(settings.rate ? { rate: settings.rate } : {}),
			},
		});
	}

	private async voices(client: DeviceSpeechClient, id: string): Promise<void> {
		const voices = await this.withVoice(this.deps.readSettings(), async (provider) => {
			// Duck-typed: a provider with one voice has no list.
			const { listVoices } = provider as { listVoices?: () => Promise<TtsVoice[]> | TtsVoice[] };
			return (await listVoices?.call(provider)) ?? [];
		});
		client.send({ op: 'voices', id, voices });
	}

	// -- Speaking -------------------------------------------------------------

	private async speak(
		client: DeviceSpeechClient,
		request: Extract<DeviceSpeechRequest, { op: 'speak' }>
	): Promise<void> {
		const { id } = request;
		const { speaking } = this.stateFor(client.id);
		if (speaking.has(id) || speaking.size >= MAX_OPEN_SPEAKS) {
			throw new DeviceSpeechRefusal('busy', 'Maestro is still speaking for this device.', true);
		}
		const run: Speaking = { cancelled: false };
		speaking.set(id, run);
		const settings = this.deps.readSettings();
		const text = request.literal ? request.text.trim() : prepareSpeechText(request.text);

		try {
			const samples = !text
				? 0
				: await this.withVoice(
						settings,
						async (provider) => {
							let seq = 0;
							let sent = 0;
							for await (const chunk of provider.speak(text, {
								utteranceId: `device-${client.id}-${id}`,
								voiceId: request.voiceId ?? settings.voiceId,
								rate: request.rate ?? settings.rate,
							})) {
								if (run.cancelled) break;
								if (!chunk.audio?.byteLength) continue;
								if (chunk.format !== 'pcm16' || !chunk.sampleRate) {
									throw new VoiceProviderError(
										`${provider.label} made audio this device cannot play.`,
										{ kind: 'unavailable', providerId: provider.id }
									);
								}
								const pcm = resampleLinear(
									readPcm16(chunk.audio),
									chunk.sampleRate,
									DEVICE_SPEECH_OUTPUT_RATE
								);
								for (let at = 0; at < pcm.length; at += OUTPUT_FRAME_SAMPLES) {
									if (!(await client.whenWritable())) run.cancelled = true;
									if (run.cancelled) break;
									const frame = pcm.subarray(at, at + OUTPUT_FRAME_SAMPLES);
									client.send({
										op: 'audio',
										id,
										seq: seq++,
										sampleRate: DEVICE_SPEECH_OUTPUT_RATE,
										audio: writePcm16(frame),
										...(at === 0 ? { text: chunk.text } : {}),
									});
									sent += frame.length;
								}
							}
							if (!sent && !run.cancelled) {
								throw new VoiceProviderError(`${provider.label} made no sound.`, {
									kind: 'unavailable',
									providerId: provider.id,
								});
							}
							return sent;
						},
						run
					);
			client.send({
				op: 'spoken',
				id,
				audioMs: Math.round((samples / DEVICE_SPEECH_OUTPUT_RATE) * 1000),
				...(run.cancelled ? { cancelled: true as const } : {}),
			});
		} finally {
			speaking.delete(id);
		}
	}

	private cancel(clientId: string, id: string): void {
		const state = this.clients.get(clientId);
		if (!state) return;
		if (state.hearing?.id === id) this.close(state.hearing);
		const run = state.speaking.get(id);
		if (!run) return;
		run.cancelled = true;
		// The provider can only be cut off as a whole. With someone else's sentence
		// in it, this one ends at its next piece of audio instead.
		if (this.voice?.uses.size === 1 && this.voice.uses.has(run)) this.voice.provider.cancel();
	}

	/** Run `work` on the configured voice, and keep it loaded until the work is done. */
	private async withVoice<T>(
		settings: VoiceProviderSettings,
		work: (provider: TtsProvider) => Promise<T>,
		use: object = {}
	): Promise<T> {
		const key = pipelineKey(settings);
		if (this.voice && this.voice.key !== key) {
			const old = this.voice;
			this.voice = null;
			old.retired = true;
			if (old.uses.size === 0) void this.releaseVoice(old);
		}
		const voice: LoadedVoice = this.voice ?? {
			key,
			provider: (this.deps.createTts ?? ((from) => createSpeechProvider('tts', from)))(settings),
			uses: new Set(),
			retired: false,
		};
		this.voice = voice;
		clearTimeout(voice.idleTimer);
		voice.uses.add(use);
		try {
			return await work(voice.provider);
		} finally {
			voice.uses.delete(use);
			if (voice.uses.size === 0) {
				if (voice.retired) void this.releaseVoice(voice);
				else if (this.voice === voice) {
					voice.idleTimer = setTimeout(() => {
						this.voice = null;
						void this.releaseVoice(voice);
					}, VOICE_IDLE_RELEASE_MS);
					voice.idleTimer.unref?.();
				}
			}
		}
	}

	private releaseVoice(voice: LoadedVoice): Promise<void> {
		clearTimeout(voice.idleTimer);
		return releaseVoiceProvider(voice.provider);
	}

	// -- Hearing --------------------------------------------------------------

	/** Synchronous up to the point where audio can be taken, because it may be next in line. */
	private listen(
		client: DeviceSpeechClient,
		request: Extract<DeviceSpeechRequest, { op: 'listen' }>
	): void {
		const state = this.stateFor(client.id);
		if (state.hearing) {
			this.refuse(
				client,
				request.id,
				new DeviceSpeechRefusal('busy', 'Maestro is still listening to this device.', true)
			);
			return;
		}
		const settings = this.deps.readSettings();
		const hearing: Hearing = {
			id: request.id,
			client,
			sampleRate: request.sampleRate,
			provider: (this.deps.createStt ?? ((from) => createSpeechProvider('stt', from)))(settings),
			abort: new AbortController(),
			waiting: [],
			ready: Promise.resolve(),
			pieces: Promise.resolve(),
			vocabulary: [],
			finals: [],
			heardMs: 0,
			pieceMs: 0,
			pieceLevel: 0,
			finishing: false,
		};
		state.hearing = hearing;
		this.watchForSilence(hearing);
		hearing.ready = this.openRecogniser(hearing, settings, request.agentId);
		hearing.ready.catch((error) => this.fail(hearing, error));
	}

	private async openRecogniser(
		hearing: Hearing,
		settings: VoiceProviderSettings,
		agentId: string | undefined
	): Promise<void> {
		const { provider, client, id } = hearing;
		const [roster] = await Promise.all([
			this.deps.readRoster(),
			provider.start({
				onPartial: (text) => {
					if (!isOpen(hearing)) return;
					client.send({ op: 'partial', id, text: joinHeard([...hearing.finals, text]) });
				},
				onFinal: (text) => {
					if (isOpen(hearing) && !isVocabularyReadBack(text, hearing.vocabulary)) {
						hearing.finals.push(text);
					}
				},
				onError: (error) => this.fail(hearing, error),
			}),
		]);
		if (!isOpen(hearing)) {
			await releaseVoiceProvider(provider);
			return;
		}
		if (!provider.acceptsAudio || provider.transcribesSpeech === false) {
			throw new VoiceProviderError(
				`${provider.label} does not turn speech into text. Pick a Speech-to-Text engine in Settings > Voice on the desktop.`,
				{ kind: 'unavailable', providerId: provider.id }
			);
		}
		hearing.vocabulary = buildSpeechVocabulary(roster, settings.vocabulary, agentId);
		provider.setVocabulary?.(hearing.vocabulary);

		client.send({ op: 'listening', id, providerId: provider.id });
		const waiting = hearing.waiting ?? [];
		hearing.waiting = null;
		for (const pcm of waiting) this.feed(hearing, pcm);
	}

	private hear(clientId: string, request: Extract<DeviceSpeechRequest, { op: 'hear' }>): void {
		const hearing = this.clients.get(clientId)?.hearing;
		// Frames still on the wire after a cancel or an error are expected.
		if (!hearing || hearing.id !== request.id || hearing.finishing) return;

		const bytes = Buffer.from(request.audio, 'base64');
		if (bytes.length === 0) return;
		if (bytes.length % 2) {
			this.fail(
				hearing,
				new DeviceSpeechRefusal('bad-request', 'Maestro could not read this audio.')
			);
			return;
		}
		const pcm = readPcm16(bytes);
		hearing.heardMs += (pcm.length / hearing.sampleRate) * 1000;
		if (hearing.heardMs > DEVICE_SPEECH_MAX_LISTEN_MS) {
			this.fail(
				hearing,
				new DeviceSpeechRefusal('too-long', 'That was too long for one recording.', true)
			);
			return;
		}
		this.watchForSilence(hearing);
		const audio = resampleLinear(pcm, hearing.sampleRate, hearing.provider.sampleRate);
		if (hearing.waiting) hearing.waiting.push(audio);
		else this.feed(hearing, audio);
	}

	private feed(hearing: Hearing, pcm: Int16Array): void {
		hearing.provider.feed(pcm);

		const ms = (pcm.length / hearing.provider.sampleRate) * 1000;
		const level = rmsLevel(pcm);
		hearing.pieceMs += ms;
		hearing.pieceLevel += level * ms;
		if (hearing.pieceMs < PIECE_SOFT_MS) return;
		const quiet = level < (hearing.pieceLevel / hearing.pieceMs) * QUIET_RATIO;
		if (quiet || hearing.pieceMs >= PIECE_HARD_MS) this.endPiece(hearing);
	}

	/** Transcribe what was fed since the last piece. The provider keeps the pieces in order. */
	private endPiece(hearing: Hearing): void {
		hearing.pieceMs = 0;
		hearing.pieceLevel = 0;
		hearing.pieces = Promise.all([hearing.pieces, hearing.provider.flush()]).then(() => undefined);
		hearing.pieces.catch((error) => this.fail(hearing, error));
	}

	private async finish(hearing: Hearing): Promise<void> {
		hearing.finishing = true;
		clearTimeout(hearing.idleTimer);
		try {
			await hearing.ready;
			if (!isOpen(hearing)) return;
			this.endPiece(hearing);
			await hearing.pieces;
			if (!isOpen(hearing)) return;
			const text = joinHeard(hearing.finals);
			const refined = text
				? await (this.deps.refineTranscript ?? correctSpeechVocabulary)(
						text,
						hearing.vocabulary,
						hearing.abort.signal
					)
				: '';
			if (!isOpen(hearing)) return;
			this.close(hearing);
			hearing.client.send({ op: 'heard', id: hearing.id, text: refined });
		} catch (error) {
			this.fail(hearing, error);
		}
	}

	private fail(hearing: Hearing, error: unknown): void {
		if (!isOpen(hearing)) return;
		this.close(hearing);
		this.refuse(hearing.client, hearing.id, error);
	}

	/** End an utterance and give the recogniser back. Safe to call twice. */
	private close(hearing: Hearing): void {
		if (!isOpen(hearing)) return;
		clearTimeout(hearing.idleTimer);
		hearing.abort.abort();
		hearing.waiting = null;
		const state = this.clients.get(hearing.client.id);
		if (state?.hearing === hearing) state.hearing = null;
		void releaseVoiceProvider(hearing.provider);
	}

	private watchForSilence(hearing: Hearing): void {
		clearTimeout(hearing.idleTimer);
		hearing.idleTimer = setTimeout(
			() =>
				this.fail(
					hearing,
					new DeviceSpeechRefusal('idle', 'Maestro stopped listening: no audio arrived.', true)
				),
			LISTEN_IDLE_MS
		);
		hearing.idleTimer.unref?.();
	}

	// -- Shared ---------------------------------------------------------------

	private stateFor(clientId: string): ClientState {
		let state = this.clients.get(clientId);
		if (!state) {
			state = { hearing: null, speaking: new Map() };
			this.clients.set(clientId, state);
		}
		return state;
	}

	private run(client: DeviceSpeechClient, id: string, work: () => Promise<void>): void {
		work().catch((error) => this.refuse(client, id, error));
	}

	/** Say why, in words for the user. A bug goes to Sentry and is not quoted to them. */
	private refuse(client: DeviceSpeechClient, id: string, error: unknown): void {
		if (error instanceof DeviceSpeechRefusal) {
			const { code, message, recoverable } = error;
			client.send({ op: 'error', id, code, message, recoverable });
			return;
		}
		if (isVoiceProviderError(error)) {
			const { kind: code, message, recoverable } = error;
			client.send({ op: 'error', id, code, message, recoverable });
			return;
		}
		void captureException(error instanceof Error ? error : new Error(String(error)), {
			extra: { area: 'acappella', operation: 'device-speech' },
		});
		client.send({
			op: 'error',
			id,
			code: 'failed',
			message: 'Something went wrong with speech on the desktop.',
			recoverable: true,
		});
	}
}

// -- Registration -------------------------------------------------------------

/** The live service, set by the layer that owns the settings store. */
let registered: DeviceSpeechService | null = null;

/** Make `service` the one the transports reach. Returns unregister. */
export function registerDeviceSpeech(service: DeviceSpeechService): () => void {
	registered = service;
	return () => {
		if (registered === service) registered = null;
	};
}

export function getDeviceSpeech(): DeviceSpeechService | null {
	return registered;
}

// -- Helpers ------------------------------------------------------------------

function readDeviceReadiness(settings: VoiceProviderSettings): Promise<VoiceReadiness> {
	return resolveVoiceReadiness({ settings, remoteMicrophone: true });
}

function describeSlot(role: 'stt' | 'tts', readiness: VoiceReadiness): DeviceSpeechSlot {
	const slot = readiness.slots.find((entry) => entry.slot === role);
	const providerId = slot?.providerId ?? '';
	const provider = listVoiceProviders(role).find((entry) => entry.id === providerId);
	const base = {
		providerId,
		label: provider?.label ?? providerId,
		tier: provider?.tier ?? ('unresolved' as const),
	};
	// The mock tier passes the gate, because a session can run on it. A phone
	// would get silence or no words.
	if (!provider || provider.tier === 'mock') {
		return {
			...base,
			ready: false,
			reason: provider
				? `${provider.label} is a test setting.`
				: `Maestro does not have the voice engine "${providerId}".`,
			action: 'Pick an engine in Settings > Voice on the desktop.',
		};
	}
	return {
		...base,
		ready: slot?.satisfied ?? false,
		...(slot?.detail ? { reason: slot.detail } : {}),
		...(slot?.suggestedAction ? { action: slot.suggestedAction } : {}),
	};
}

/** `close()` aborts, so the signal is the one record of whether an utterance is live. */
function isOpen(hearing: Hearing): boolean {
	return !hearing.abort.signal.aborted;
}

function joinHeard(texts: readonly string[]): string {
	return texts
		.map((text) => text.trim())
		.filter(Boolean)
		.join(' ');
}

/** Root mean square of one buffer, 0 to 32768. */
function rmsLevel(pcm: Int16Array): number {
	let sum = 0;
	for (const sample of pcm) sum += sample * sample;
	return pcm.length ? Math.sqrt(sum / pcm.length) : 0;
}

/** Copied, because a byte view may start at an odd offset and an `Int16Array` cannot. */
function readPcm16(bytes: Uint8Array): Int16Array {
	const pcm = new Int16Array(Math.floor(bytes.length / 2));
	new Uint8Array(pcm.buffer).set(bytes.subarray(0, pcm.byteLength));
	return pcm;
}

function writePcm16(pcm: Int16Array): string {
	return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}
