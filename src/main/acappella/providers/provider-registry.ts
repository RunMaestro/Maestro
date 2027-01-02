/**
 * A Cappella provider registry - the one place that decides what a session runs
 * on.
 *
 * This is the ONLY module allowed to import a concrete provider. Everything
 * downstream takes a `VoicePipeline` at construction, so if resolution lived
 * anywhere else the rules below would be decided by an import rather than by a
 * policy.
 *
 * The rules, in full:
 *
 *   1. **A slot resolves to what was asked for, or to nothing.** There is no
 *      fallback engine. Not to the cloud, which would spend the user's money and
 *      send their microphone somewhere they did not choose; and not to the mock
 *      either, because a session that transcribes nothing while looking healthy
 *      hides the reason. An unbuildable slot becomes an `Unresolved*` provider
 *      that refuses BY NAME the first time it is used (see `./unresolved.ts`).
 *   2. **The mock tier is selected, never substituted.** It exists for tests and
 *      the dev harness, and it is what an unconfigured install runs on purpose.
 *      Nothing ever lands on it because something else was missing.
 *   3. **Exactly two pipeline shapes.** `CascadePipeline` (three independent
 *      engines) and `RealtimePipeline` (one fused speech-to-speech adapter). The
 *      choice is made here, once, and nothing downstream branches on it.
 *   4. **A swap is refused mid-utterance.** Changing providers while a turn is in
 *      flight would splice two engines into one exchange: a sentence transcribed
 *      by Whisper, routed by a model that never heard it, spoken in a different
 *      voice. The swap waits for the floor.
 *
 * The defaults are the LOCAL trio (`DEFAULT_PROVIDER_IDS` below): Parakeet for
 * speech in, the operating system's own voice for speech out, and the built-in
 * keyword router. Only the first needs a download. Kokoro, the neural local
 * voice that cannot speak in this build yet, stays registered here so the code
 * has a home, but it is absent from the shared catalog and so from every
 * dropdown; see the note beside its id in `provider-catalog.ts`.
 *
 * The Brain slot has one more input than the other two: the Local Models
 * `voice-routing` assignment. When it names a local model or an endpoint, that
 * source IS the Brain (`brainSource` below, read by `readVoiceProviderSettings`)
 * and the stored voice-specific choice waits behind it. See
 * `shared/acappella/voice-routing.ts`.
 */

import type { BackgroundAnnouncementSetting } from '../../../shared/acappella/announcements';
import type { ProviderSlotState } from '../../../shared/acappella/protocol';
import { normalizeSpeechVocabulary } from '../../../shared/acappella/speech-vocabulary';
import { normalizeWakePhrase } from '../../../shared/acappella/voice-models';
import { readDefaultVoiceAgentId } from '../../../shared/acappella/voice-settings-schema';
import {
	VOICE_ROUTING_TASK_ID,
	effectiveBrainProviderId,
	resolveVoiceBrainSource,
	type VoiceBrainSource,
} from '../../../shared/acappella/voice-routing';
import {
	DEFAULT_ADAPTIVE_SEND_WAIT,
	DEFAULT_COMMAND_SOUNDS,
	DEFAULT_COMMANDS_IN_EVERY_MODE,
	DEFAULT_EARLY_COMMANDS,
	LEGACY_DEFAULT_WAKE_PHRASE,
	asWakeEngine,
	clampSendHoldMs,
	type WakeEngine,
	clampTtsVolume,
	clampTurnSettleMs,
	isLegacyDefaultSendPhrases,
	parseSendPhrases,
} from '../../../shared/acappella/voice-controls';
import {
	clampLiveLimitUsd,
	readLiveModel,
	type LiveModel,
} from '../../../shared/acappella/live-mode';
import {
	getVoiceProvider,
	summariseVoiceEgress,
	BUILTIN_BRAIN_PROVIDER_ID,
	ENDPOINT_BRAIN_PROVIDER_ID,
	KOKORO_TTS_PROVIDER_ID,
	LOCAL_PROVIDER_IDS,
	LOCAL_STT_PROVIDER_ID,
	OPENAI_REALTIME_PROVIDER_ID,
	OPENAI_REALTIME_TEXT_PROVIDER_ID,
	OPENAI_STT_PROVIDER_ID,
	OPENAI_TTS_PROVIDER_ID,
	QWEN3_BRAIN_PROVIDER_ID,
	SYSTEM_TTS_PROVIDER_ID,
	VOICE_STUDIO_TTS_PROVIDER_ID,
	WHISPER_STT_PROVIDER_ID,
	DICTATION_STT_PROVIDER_ID,
} from '../../../shared/acappella/provider-catalog';
import type {
	BrainProvider,
	SttProvider,
	TtsProvider,
	VoicePipeline,
	VoicePipelineShape,
	VoiceProviderRole,
	VoiceProviderSubstitution,
	VoiceProviderSubstitutionReason,
	VoiceProviderTier,
	VoiceProviderTrio,
} from '../../../shared/acappella/providers';
import { parseLocalModelEndpoints } from '../../../shared/local-models/endpoints';
import { QWEN3_1_7B_ID } from '../../../shared/local-models/model-catalog';
import {
	parseLocalModelAssignments,
	resolveLocalModelAssignment,
	withLocalModelAssignment,
} from '../../../shared/local-models/tasks';
import { logger } from '../../utils/logger';
import { CascadePipeline } from './cascade-pipeline';
import { ECHO_STT_PROVIDER_ID, EchoSttProvider } from './echo-stt';
import { AnthropicBrainProvider } from './hosted/anthropic-brain';
import { ElevenLabsTtsProvider } from './hosted/elevenlabs-tts';
import { OpenAiBrainProvider } from './hosted/openai-brain';
import { OpenAiSttProvider } from './hosted/openai-stt';
import { OpenAiTtsProvider } from './hosted/openai-tts';
import { KokoroTtsProvider } from './local/kokoro-tts';
import { AssignedBrainProvider } from './local/assigned-brain';
import { SystemVoiceTtsProvider } from './local/system-tts';
import { VoiceStudioClient, VoiceStudioTtsProvider } from './local/voice-studio-tts';
import {
	readVoiceStudioConfig,
	type VoiceStudioConfig,
} from '../../../shared/acappella/voice-studio';
import { ParakeetSttProvider } from './local/parakeet-stt';
import { WhisperSttProvider } from './local/whisper-stt';
import { DictationSttProvider } from './local/dictation-stt';
import { MockBrainProvider, MockSttProvider, MockTtsProvider } from './mock';
import type { MockProviderOptions } from './mock';
import { createRealtimePipeline } from './realtime/realtime-session';
import {
	UnresolvedBrainProvider,
	UnresolvedSttProvider,
	UnresolvedTtsProvider,
	unresolvedMessage,
	type UnresolvedReason,
} from './unresolved';

const LOG_CONTEXT = 'ACappella';

/** Settings key holding everything A Cappella persists. */
export const ACAPPELLA_SETTINGS_KEY = 'acappella';

// Re-exported so existing importers keep their one import site. The shapes
// themselves live in shared/ because they travel to the renderer and, later, to
// the phone.
export type { VoiceProviderRole, VoiceProviderSubstitution, VoiceProviderSubstitutionReason };

/** The provider type each role resolves to. */
interface VoiceProviderByRole {
	stt: SttProvider;
	tts: TtsProvider;
	brain: BrainProvider;
}

/** What the user picked in Voice Setup. Absent means "whatever is default". */
export interface VoiceProviderSettings {
	voiceStudio?: VoiceStudioConfig;
	/** Extra literal recognition hints, added to the live agent and tab names. */
	vocabulary?: string[];
	stt?: string;
	tts?: string;
	/**
	 * The Brain in force. The assigned one (`qwen3-local`, `endpoint-brain`) when
	 * the `voice-routing` assignment names a source, else the stored choice.
	 */
	brain?: string;
	/**
	 * The source the Local Models `voice-routing` assignment names, when it names
	 * one. It decides `brain` above; it is carried so the provider can say which
	 * model it is and the privacy sentence can name the endpoint.
	 */
	brainSource?: VoiceBrainSource;
	/** Cascade unless the user opted into the realtime tier. */
	pipeline?: VoicePipelineShape;
	/** Which realtime provider, when the shape is `realtime`. */
	realtime?: string;
	/** Voice id for the TTS slot, when its provider offers a choice. */
	voiceId?: string;
	/** Speech rate. 1 is the provider's natural pace. */
	rate?: number;
	/** Output volume for the assistant's voice, 0 to 1. */
	volume?: number;
	/**
	 * Whether an agent finishing in the background is spoken about.
	 *
	 * Defaults to `auto`, which is on for the Conductor scope and off inside a
	 * focused agent session. See `src/shared/acappella/announcements.ts`.
	 */
	speakBackgroundCompletions?: BackgroundAnnouncementSetting;
	/**
	 * Silence after a sentence before it counts as a finished thought, in ms.
	 *
	 * On top of the recogniser's own endpointing, not instead of it. Zero
	 * dispatches every fragment the moment it endpoints, which is what the session
	 * did before `speech/utterance-composer.ts` existed.
	 */
	turnSettleMs?: number;
	/**
	 * Whether the Conductor may talk with the user instead of dispatching every
	 * utterance. See `router/conversation-buffer.ts`.
	 */
	conversationalMode?: boolean;
	/** Whether a request waits for a spoken send phrase (or the long pause). */
	holdUntilSend?: boolean;
	/** The pause that sends a held request when no phrase was said. */
	sendHoldMs?: number;
	/** Phrases that mean "send it". Undefined takes the built-in set. */
	sendPhrases?: string[];
	/**
	 * Whether a command may end at a short pause instead of waiting out the full
	 * endpoint silence (the early look). On unless stored as a literal `false`.
	 */
	earlyCommands?: boolean;
	/**
	 * Whether a certain interface command runs in Tab and Agent mode too, not only
	 * in Conductor mode. On unless stored as a literal `false`.
	 */
	commandsInEveryMode?: boolean;
	/** Whether typed lines get a live answer (ADR-003). Only a stored literal `true` turns it on. */
	liveMode?: boolean;
	liveModel?: LiveModel;
	/** What live mode may spend in one session, in USD. */
	liveLimitUsd?: number;
	/**
	 * Whether a quiet interface command that landed plays a short tick. On unless
	 * stored as a literal `false`.
	 */
	commandSounds?: boolean;
	/**
	 * Whether the settle wait follows the sentence: longer when it is plainly
	 * unfinished, shorter after "that's it". On unless stored as a literal `false`.
	 */
	adaptiveSendWait?: boolean;
	/**
	 * The agent a Conductor request lands on when no agent is clearly meant.
	 *
	 * Ahead of the agent on screen: what the user happens to be looking at is a
	 * weaker signal than an agent they named for exactly this. Undefined keeps the
	 * on-screen fallback.
	 */
	defaultAgentSessionId?: string;
	/**
	 * Which microphone to open. Undefined follows the system default.
	 *
	 * Deliberately NOT part of {@link pipelineKey}: changing the input device is
	 * not a provider change, and treating it as one would tear down and rebuild
	 * a loaded Whisper model to swap a headset.
	 */
	inputDeviceId?: string;
	/**
	 * The global wake phrase, as typed in Voice Controls. Read by the capability
	 * gate, which reports whether a trained classifier exists for it.
	 */
	wakePhrase?: string;
	/** The Voice Controls "Wake word" toggle. Off unless explicitly stored as on. */
	wakeWordEnabled?: boolean;
	/** 0 to 1, higher fires more easily. Undefined takes the detector default. */
	wakeSensitivity?: number;
	/** Minimum gap between two hits of the same phrase. */
	wakeDebounceMs?: number;
	/** How the wake phrase is detected. See `WakeEngine`. */
	wakeEngine?: WakeEngine;
}

export interface VoiceProviderRegistration<R extends VoiceProviderRole = VoiceProviderRole> {
	role: R;
	/** Stable id, the same one that travels in `listen-start` / `speak-start`. */
	id: string;
	label: string;
	tier: VoiceProviderTier;
	/**
	 * False when the provider is registered but cannot run in this build at all
	 * (a development-only provider in a packaged app). It is deliberately NOT the
	 * place to check for a downloaded model or a stored key: that is the capability
	 * gate's job, and answering it here would mean two subsystems deciding
	 * readiness with two different answers.
	 */
	isAvailable?: () => boolean;
	create: (options: VoiceProviderCreateOptions) => VoiceProviderByRole[R];
}

/** What a factory is told about the configuration it is being built for. */
export interface VoiceProviderCreateOptions {
	settings: VoiceProviderSettings;
	/** Timing overrides for the mock tier, so tests can run without timers. */
	mock?: MockProviderOptions;
}

export interface VoiceProviderResolution {
	pipeline: VoicePipeline;
	shape: VoicePipelineShape;
	/** The trio the session service is handed. Same object for a realtime shape. */
	providers: VoiceProviderTrio;
	/** Empty on the happy path. Anything here belongs in front of the user. */
	substitutions: VoiceProviderSubstitution[];
	/** What each role actually resolved to, for the HUD and for `get-state`. */
	resolvedIds: Record<VoiceProviderRole, string>;
	/** The endpoint the Brain routes on, by its name, when it routes on one. */
	brainEndpointName?: string;
}

/**
 * The mock tier's ids. Selected explicitly; never a fallback.
 *
 * The Brain entry doubles as the built-in keyword router
 * (`BUILTIN_BRAIN_PROVIDER_ID` in the shared catalog): the same deterministic
 * engine the tests drive is the one a fresh install routes with, because it
 * needs no model and no key and picks an agent by name.
 */
export const MOCK_PROVIDER_IDS: Record<VoiceProviderRole, string> = {
	stt: 'mock-stt',
	tts: 'mock-tts',
	brain: BUILTIN_BRAIN_PROVIDER_ID,
};

/**
 * What a role resolves to when the user has picked nothing.
 *
 * **The local tier, so the feature WORKS out of the box.** This used to be the
 * mock tier, and the result was a voice mode that opened the microphone, drew a
 * HUD, showed a level meter, and transcribed nothing: `echo-stt` reports how long
 * you spoke ("Echo utterance 3: 2.2s of speech") rather than what you said, so no
 * utterance ever routed and no agent ever answered. Every part looked healthy and
 * the feature did nothing, which is the worst failure a default can produce.
 *
 * Only speech-to-text needs a download. Parakeet and its runtime are fetched on
 * consent through Voice Setup, and until they are on disk the capability gate
 * refuses BY NAME and points at the download. The voice is the operating
 * system's own and the router is built in, so the moment the recogniser lands
 * the whole loop runs with nothing leaving the machine.
 *
 * `echo-stt` remains selectable, and remains the right answer to "is my
 * microphone reaching Maestro?". It is a diagnostic, not a default.
 */
export const DEFAULT_PROVIDER_IDS: Record<VoiceProviderRole, string> = {
	stt: LOCAL_PROVIDER_IDS.stt,
	tts: LOCAL_PROVIDER_IDS.tts,
	brain: LOCAL_PROVIDER_IDS.brain,
};

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

const catalog: { [R in VoiceProviderRole]: Map<string, VoiceProviderRegistration<R>> } = {
	stt: new Map(),
	tts: new Map(),
	brain: new Map(),
};

/**
 * Add a provider to the catalog. Exported so a later phase can register one
 * without this file learning about it.
 */
export function registerVoiceProvider<R extends VoiceProviderRole>(
	registration: VoiceProviderRegistration<R>
): void {
	catalog[registration.role].set(registration.id, registration);
}

/** Everything selectable for a role, for the settings panel to list. */
export function listVoiceProviders(
	role: VoiceProviderRole
): Array<Pick<VoiceProviderRegistration, 'id' | 'label' | 'tier'> & { available: boolean }> {
	return [...catalog[role].values()].map((entry) => ({
		id: entry.id,
		label: entry.label,
		tier: entry.tier,
		available: entry.isAvailable?.() ?? true,
	}));
}

// -- The mock tier ----------------------------------------------------------

registerVoiceProvider({
	role: 'stt',
	id: MOCK_PROVIDER_IDS.stt,
	label: 'Mock (typed input)',
	tier: 'mock',
	create: ({ mock }) => new MockSttProvider(mock?.stt),
});

registerVoiceProvider({
	role: 'stt',
	id: ECHO_STT_PROVIDER_ID,
	// Named for what it is FOR, not for the build it came from. It answers one
	// question - "is my microphone reaching Maestro at all?" - and the label has
	// to say it transcribes nothing, because a row called "Echo" that produces no
	// words reads as a broken recogniser rather than a working meter.
	label: 'Microphone check (no transcription)',
	tier: 'mock',
	// Available in EVERY build, deliberately. It used to be development-only, and
	// the result was a packaged app with no provider that consumes audio at all:
	// the microphone was never opened, the HUD said "Listening", and there was no
	// way to tell a dead device from a missing model from a wrong input. This is
	// the one provider that can answer that, so it ships.
	create: () => new EchoSttProvider(),
});

registerVoiceProvider({
	role: 'tts',
	id: MOCK_PROVIDER_IDS.tts,
	label: 'Mock (silent)',
	tier: 'mock',
	create: ({ mock }) => new MockTtsProvider(mock?.tts),
});

registerVoiceProvider({
	role: 'brain',
	id: MOCK_PROVIDER_IDS.brain,
	label: 'Built-in (keyword routing)',
	tier: 'mock',
	create: () => new MockBrainProvider(),
});

// -- The local tier ---------------------------------------------------------

registerVoiceProvider({
	role: 'stt',
	id: LOCAL_STT_PROVIDER_ID,
	label: 'Parakeet (local)',
	tier: 'local',
	create: () => new ParakeetSttProvider(),
});

registerVoiceProvider({
	role: 'stt',
	id: DICTATION_STT_PROVIDER_ID,
	label: 'Local Models Dictation',
	tier: 'local',
	create: () => new DictationSttProvider(),
});

registerVoiceProvider({
	role: 'stt',
	id: WHISPER_STT_PROVIDER_ID,
	label: 'Whisper (local)',
	tier: 'local',
	create: () => new WhisperSttProvider(),
});

registerVoiceProvider({
	role: 'tts',
	id: SYSTEM_TTS_PROVIDER_ID,
	label: 'System voice (built in)',
	tier: 'local',
	// The voice id is read per sentence through `getSpeechOptions`, not fixed at
	// construction, so the picker's choice lands on the next sentence. The
	// provider validates it against the installed voices itself.
	create: () => new SystemVoiceTtsProvider(),
});

// The downloadable neural voice. Not the default: see KOKORO_TTS_PROVIDER_ID.
registerVoiceProvider({
	role: 'tts',
	id: KOKORO_TTS_PROVIDER_ID,
	label: 'Kokoro (local neural voice)',
	tier: 'local',
	// No voice id is threaded through: Kokoro ships exactly one voice pack in the
	// model catalog, and handing it an id chosen for ElevenLabs would point it at
	// a pack that was never downloaded.
	create: () => new KokoroTtsProvider(),
});

registerVoiceProvider({
	role: 'tts',
	id: VOICE_STUDIO_TTS_PROVIDER_ID,
	label: 'VoiceStudio (local voices)',
	tier: 'local',
	create: ({ settings }) =>
		new VoiceStudioTtsProvider(new VoiceStudioClient(readVoiceStudioConfig(settings.voiceStudio))),
});

// -- The Local Models Brains ------------------------------------------------
//
// Not provider choices: the `voice-routing` assignment selects them, and
// `readVoiceProviderSettings` reports whichever one it names as `brain`. Both
// run every turn through the task router. See QWEN3_BRAIN_PROVIDER_ID for
// which local models the picker offers, and why.

registerVoiceProvider({
	role: 'brain',
	id: QWEN3_BRAIN_PROVIDER_ID,
	label: 'Local model',
	tier: 'local',
	create: ({ settings }) =>
		new AssignedBrainProvider({ id: QWEN3_BRAIN_PROVIDER_ID, source: settings.brainSource }),
});

registerVoiceProvider({
	role: 'brain',
	id: ENDPOINT_BRAIN_PROVIDER_ID,
	label: 'Model endpoint',
	tier: 'local',
	create: ({ settings }) =>
		new AssignedBrainProvider({ id: ENDPOINT_BRAIN_PROVIDER_ID, source: settings.brainSource }),
});

// -- The hosted tier --------------------------------------------------------

registerVoiceProvider({
	role: 'stt',
	id: 'openai-stt',
	label: 'OpenAI (hosted)',
	tier: 'cloud',
	create: () => new OpenAiSttProvider(),
});

registerVoiceProvider({
	role: 'tts',
	id: OPENAI_TTS_PROVIDER_ID,
	label: 'OpenAI (hosted)',
	tier: 'cloud',
	create: () => new OpenAiTtsProvider(),
});

registerVoiceProvider({
	role: 'tts',
	id: 'elevenlabs-tts',
	label: 'ElevenLabs (hosted)',
	tier: 'cloud',
	create: ({ settings }) => new ElevenLabsTtsProvider({ voiceId: settings.voiceId }),
});

const OPENAI_BRAIN_PROVIDER_ID = 'openai-brain';

registerVoiceProvider({
	role: 'brain',
	id: OPENAI_BRAIN_PROVIDER_ID,
	label: 'OpenAI (hosted)',
	tier: 'cloud',
	create: () => new OpenAiBrainProvider(),
});

registerVoiceProvider({
	role: 'brain',
	id: 'anthropic-brain',
	label: 'Anthropic (hosted)',
	tier: 'cloud',
	create: () => new AnthropicBrainProvider(),
});

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface ResolveVoiceProvidersOptions {
	/** Provider ids from settings. Omitted roles take {@link DEFAULT_PROVIDER_IDS}. */
	settings?: VoiceProviderSettings;
	/** Timing overrides for the mock tier, so tests can run without timers. */
	mock?: MockProviderOptions;
}

/**
 * Build the pipeline a session will run on, plus anything the user has to be
 * told about it.
 */
export function resolveVoicePipeline(
	options: ResolveVoiceProvidersOptions = {}
): VoiceProviderResolution {
	const settings = options.settings ?? {};

	if (settings.pipeline === 'realtime') return resolveRealtime(settings, options.mock);
	return resolveCascade(settings, options.mock);
}

/**
 * Backwards-compatible entry point: the trio only.
 *
 * Kept because the audio bridge and the tests care about the providers and not
 * about the pipeline that owns them, and a second call site rebuilding the whole
 * pipeline to read `.providers` would construct two of everything.
 */
export function resolveVoiceProviders(options: ResolveVoiceProvidersOptions = {}): {
	providers: VoiceProviderTrio;
	substitutions: VoiceProviderSubstitution[];
	resolvedIds: Record<VoiceProviderRole, string>;
} {
	const { providers, substitutions, resolvedIds } = resolveVoicePipeline(options);
	return { providers, substitutions, resolvedIds };
}

/**
 * The id of the voice a spoken notice uses: the Text-to-Speech choice when it
 * is a LOCAL voice, otherwise the system voice.
 *
 * A notice is not a reply. It fires when an agent finishes, with nobody asking
 * for it, so it must not send its text to a hosted voice or spend that
 * service's credit each time. Speaking it with the OS voice instead is this
 * feature's own rule, not a substitution for a provider that failed: a local
 * voice that cannot speak (no engine installed) is still reported as itself.
 */
export function noticeTtsProviderId(settings: VoiceProviderSettings): string {
	const chosen = settings.tts ? catalog.tts.get(settings.tts) : undefined;
	return chosen?.tier === 'local' ? chosen.id : SYSTEM_TTS_PROVIDER_ID;
}

/** Build the voice provider a spoken notice speaks with. See {@link noticeTtsProviderId}. */
export function createNoticeTtsProvider(settings: VoiceProviderSettings): TtsProvider {
	const registration = catalog.tts.get(noticeTtsProviderId(settings));
	if (!registration) throw new Error('The system voice is not registered.');
	return registration.create({ settings });
}

/**
 * The settings to hear or speak ONE thing with, outside a session.
 *
 * A realtime provider is a conversation: it has no "transcribe this" and no
 * "read this out". Whoever picked one picked OpenAI to hear them and, unless the
 * session answers in text, to speak, so one utterance goes to OpenAI's own
 * Speech-to-Text and Text-to-Speech, on the same key. That is the same choice in
 * its one-shot form, not a substitute for it. An unknown realtime id stays
 * unknown and is refused by name.
 */
export function oneShotSpeechSettings(settings: VoiceProviderSettings): VoiceProviderSettings {
	if (settings.pipeline !== 'realtime') return settings;
	const realtime = settings.realtime ?? OPENAI_REALTIME_PROVIDER_ID;
	const cascade: VoiceProviderSettings = { ...settings, pipeline: 'cascade' };
	if (getVoiceProvider(realtime)?.role !== 'realtime') {
		return { ...cascade, stt: realtime, tts: realtime };
	}
	return {
		...cascade,
		stt: OPENAI_STT_PROVIDER_ID,
		tts: realtime === OPENAI_REALTIME_TEXT_PROVIDER_ID ? settings.tts : OPENAI_TTS_PROVIDER_ID,
	};
}

/**
 * Build one speech provider with no pipeline around it, for a caller that runs
 * no session. A selection that cannot be built is the refusing provider, as it
 * is for a session. The caller tears it down with `releaseVoiceProvider`.
 */
export function createSpeechProvider<R extends 'stt' | 'tts'>(
	role: R,
	settings: VoiceProviderSettings
): VoiceProviderByRole[R] {
	const oneShot = oneShotSpeechSettings(settings);
	return resolveRole(role, oneShot[role], [], { settings: oneShot }).provider;
}

function resolveCascade(
	settings: VoiceProviderSettings,
	mock: MockProviderOptions | undefined
): VoiceProviderResolution {
	const substitutions: VoiceProviderSubstitution[] = [];
	const createOptions: VoiceProviderCreateOptions = { settings, mock };

	const stt = resolveRole('stt', settings.stt, substitutions, createOptions);
	const tts = resolveRole('tts', settings.tts, substitutions, createOptions);
	const brain = resolveRole('brain', settings.brain, substitutions, createOptions);

	const providers: VoiceProviderTrio = {
		stt: stt.provider,
		tts: tts.provider,
		brain: brain.provider,
	};

	return {
		pipeline: new CascadePipeline(providers),
		shape: 'cascade',
		providers,
		substitutions,
		resolvedIds: { stt: stt.id, tts: tts.id, brain: brain.id },
		// Only when the endpoint Brain is the one that resolved: a slot that fell
		// through to a refusing provider sends nothing to anyone.
		...(brain.id === ENDPOINT_BRAIN_PROVIDER_ID && settings.brainSource?.endpointName
			? { brainEndpointName: settings.brainSource.endpointName }
			: {}),
	};
}

/**
 * The realtime shape. One adapter fills every slot, except the voice when the
 * session answers in text: that one resolves like any Text-to-Speech choice.
 */
function resolveRealtime(
	settings: VoiceProviderSettings,
	mock: MockProviderOptions | undefined
): VoiceProviderResolution {
	const requestedId = settings.realtime ?? OPENAI_REALTIME_PROVIDER_ID;
	const substitutions: VoiceProviderSubstitution[] = [];

	if (getVoiceProvider(requestedId)?.role !== 'realtime') {
		// An unknown realtime provider becomes three refusing slots rather than
		// quietly becoming one that does exist.
		const providers: VoiceProviderTrio = {
			stt: unresolved('stt', requestedId, 'unknown-provider', substitutions).provider,
			tts: unresolved('tts', requestedId, 'unknown-provider', substitutions).provider,
			brain: unresolved('brain', requestedId, 'unknown-provider', substitutions).provider,
		};
		return {
			pipeline: new CascadePipeline(providers),
			shape: 'cascade',
			providers,
			substitutions,
			resolvedIds: { stt: providers.stt.id, tts: providers.tts.id, brain: providers.brain.id },
		};
	}

	const tts =
		requestedId === OPENAI_REALTIME_TEXT_PROVIDER_ID
			? resolveRole('tts', settings.tts, substitutions, { settings, mock })
			: undefined;
	const pipeline = createRealtimePipeline({ voice: settings.voiceId, tts: tts?.provider });
	return {
		pipeline,
		shape: 'realtime',
		providers: pipeline.providers,
		substitutions,
		resolvedIds: { stt: requestedId, tts: tts?.id ?? requestedId, brain: requestedId },
	};
}

function resolveRole<R extends VoiceProviderRole>(
	role: R,
	requestedId: string | undefined,
	substitutions: VoiceProviderSubstitution[],
	createOptions: VoiceProviderCreateOptions
): { id: string; provider: VoiceProviderByRole[R] } {
	// No selection is the documented default, not a substitution: A Cappella ships
	// on the mock tier until the user picks something, with the one per-build
	// exception in DEFAULT_PROVIDER_IDS.
	const selectedId = requestedId ?? DEFAULT_PROVIDER_IDS[role];
	const registration = catalog[role].get(selectedId) as VoiceProviderRegistration<R> | undefined;

	if (!registration) {
		return unresolved(role, selectedId, 'unknown-provider', substitutions);
	}

	if (registration.isAvailable && !registration.isAvailable()) {
		// A DEFAULT this build cannot run falls back to the mock rather than
		// refusing something nobody chose - but it is REPORTED, which it did not
		// used to be. "Nobody asked for it, so say nothing" is how a packaged build
		// ended up on a text-only recogniser that opens no device: the session read
		// "Listening", the microphone was never touched, and the one fact that
		// explained it existed only in this function. Rule 2 above says the mock is
		// selected and never substituted; landing here IS a substitution, so it
		// travels like one.
		if (!requestedId) {
			const fallback = catalog[role].get(MOCK_PROVIDER_IDS[role]) as VoiceProviderRegistration<R>;
			const message = `${role.toUpperCase()}: '${selectedId}' cannot run in this build, so this slot fell back to '${fallback.id}'.`;
			logger.warn(message, LOG_CONTEXT);
			substitutions.push({
				role,
				requestedId: selectedId,
				resolvedId: fallback.id,
				reason: 'unavailable',
				message,
			});
			return { id: fallback.id, provider: fallback.create(createOptions) };
		}
		return unresolved(role, selectedId, 'unavailable', substitutions);
	}

	return { id: registration.id, provider: registration.create(createOptions) };
}

/**
 * Build the refusing provider for a slot and record why.
 *
 * The only path that does not construct what was asked for, and it deliberately
 * constructs nothing that WORKS: there is no lookup here that could land on
 * another engine.
 */
function unresolved<R extends VoiceProviderRole>(
	role: R,
	requestedId: string,
	reason: UnresolvedReason,
	substitutions: VoiceProviderSubstitution[]
): { id: string; provider: VoiceProviderByRole[R] } {
	const message = unresolvedMessage(role, requestedId, reason);
	logger.warn(message, LOG_CONTEXT);

	const provider = (role === 'stt'
		? new UnresolvedSttProvider(requestedId, reason)
		: role === 'tts'
			? new UnresolvedTtsProvider(requestedId, reason)
			: new UnresolvedBrainProvider(requestedId, reason)) as unknown as VoiceProviderByRole[R]; // cannot narrow a generic role parameter through it. // The ternary provably picks the right class for each `role`, but TypeScript

	substitutions.push({
		role,
		requestedId,
		resolvedId: provider.id,
		reason,
		message,
	});

	return { id: provider.id, provider };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * Version of the stored voice settings. Each step below runs once, in order, and
 * the version is stamped so a later deliberate choice is never undone by it.
 *
 *   2. Clear the mock provider trio an early build persisted.
 *   3. Move the old default wake phrase ("hey maestro") to the new one.
 *   4. Move a stored local Brain (`qwen3-local`) to the `voice-routing` assignment.
 *   5. Move the old default send phrases to the new ones.
 *   6. Move routing off an OpenAI model that OpenAI has shut down.
 */
export const VOICE_PROVIDERS_SETTINGS_VERSION = 6;

/** OpenAI's own server. */
const OPENAI_API_HOST = 'api.openai.com';

/** Routing models OpenAI closes on 2027-01-14, dated name or not. */
const RETIRED_OPENAI_ROUTING_MODEL = /^gpt-4o-mini(-\d{4}-\d{2}-\d{2})?$/;

/** Settings key of the Local Models task assignments, read here for the Brain. */
const LOCAL_MODEL_ASSIGNMENTS_KEY = 'localModelAssignments';

/** Settings key of the user's saved model endpoints, read here to name one. */
const LOCAL_MODEL_ENDPOINTS_KEY = 'localModelEndpoints';

/**
 * Speech-to-text ids an early build wrote as its DEFAULT, alongside the silent
 * mock voice. Neither transcribes a word.
 */
const LEGACY_DEFAULT_STT_IDS = new Set<string>([MOCK_PROVIDER_IDS.stt, ECHO_STT_PROVIDER_ID]);

/**
 * Clear voice settings nobody actually chose.
 *
 * Step 2: early builds defaulted to the mock tier and persisted the whole trio
 * on first save: `echo-stt` (reports how long you spoke, transcribes nothing)
 * plus `mock-tts` (silent) plus the built-in router. When the default moved to
 * the local tier, those stored ids kept winning over it, so an upgraded install
 * opened the microphone, said "Listening", printed "Echo utterance 3: 1.7s of
 * speech", and never answered. Only that exact trio is cleared - a user who
 * picked any one of them deliberately alongside a real engine keeps it.
 *
 * Step 3: the Voice Controls panel saved its defaults, so the old default wake
 * phrase sits in settings verbatim. No detector exists for it, so it is cleared
 * and the new default applies. Any other phrase is the user's own and stays.
 *
 * Step 4: a local model now routes because it is ASSIGNED to the `voice-routing`
 * task, not because a provider id says so. The local Brain was never offered in
 * a dropdown, but a settings file could name it, and that file ran Qwen3. It
 * keeps doing so: the choice moves to the assignment (unless the task already
 * has one, which is the newer decision) and the stored provider id is cleared.
 *
 * Step 5: the same panel saved the old send-phrase list, which led with "good to
 * go". The default now leads with "go maestro", and a stored copy of the old
 * list would keep winning over it. Only that exact list is cleared; an edited
 * list, and an emptied one, are the user's own and stay.
 *
 * Step 6: a user can route with a model they typed for an endpoint. If that is
 * OpenAI's own server and a model it has closed, routing moves to the OpenAI
 * Brain. A new name alone would not work: the replacement refuses a field that an
 * endpoint request carries, and the Brain knows how to ask it. The same name on
 * any other server is that server's own model and stays.
 *
 * @returns true when any step changed something.
 */
export function migrateLegacyVoiceProviders(store: {
	get: (key: string, defaultValue?: unknown) => unknown;
	set?: (key: string, value: unknown) => void;
}): boolean {
	if (!store.set) return false;
	const stored = store.get(ACAPPELLA_SETTINGS_KEY, {}) as Record<string, unknown> | undefined;
	if (!stored || typeof stored !== 'object' || Object.keys(stored).length === 0) return false;
	const version = typeof stored.providersVersion === 'number' ? stored.providersVersion : 0;
	if (version >= VOICE_PROVIDERS_SETTINGS_VERSION) return false;

	let changed = false;
	const next: Record<string, unknown> = { ...stored };

	if (version < 2) {
		const providers = (stored.providers ?? {}) as Record<string, unknown>;
		const isLegacyMockTrio =
			typeof providers.stt === 'string' &&
			LEGACY_DEFAULT_STT_IDS.has(providers.stt) &&
			providers.tts === MOCK_PROVIDER_IDS.tts &&
			(providers.brain === undefined || providers.brain === MOCK_PROVIDER_IDS.brain);
		const nextProviders = { ...providers };
		if (isLegacyMockTrio) {
			delete nextProviders.stt;
			delete nextProviders.tts;
			delete nextProviders.brain;
			changed = true;
			logger.info(
				'Cleared the legacy mock voice providers so the local defaults apply',
				LOG_CONTEXT
			);
		}
		next.providers = nextProviders;
	}

	if (version < 3) {
		const controls = stored.controls as Record<string, unknown> | undefined;
		if (
			controls &&
			typeof controls.wakePhrase === 'string' &&
			normalizeWakePhrase(controls.wakePhrase) === LEGACY_DEFAULT_WAKE_PHRASE
		) {
			const nextControls = { ...controls };
			delete nextControls.wakePhrase;
			next.controls = nextControls;
			changed = true;
			logger.info('Moved the wake phrase off the old default, which has no detector', LOG_CONTEXT);
		}
	}

	if (version < 4) {
		const providers = (next.providers ?? {}) as Record<string, unknown>;
		if (providers.brain === QWEN3_BRAIN_PROVIDER_ID) {
			const assignments = parseLocalModelAssignments(store.get(LOCAL_MODEL_ASSIGNMENTS_KEY, {}));
			if (resolveLocalModelAssignment(assignments, VOICE_ROUTING_TASK_ID).type === 'off') {
				store.set(
					LOCAL_MODEL_ASSIGNMENTS_KEY,
					withLocalModelAssignment(assignments, VOICE_ROUTING_TASK_ID, {
						type: 'local',
						modelId: QWEN3_1_7B_ID,
					})
				);
			}
			const nextProviders = { ...providers };
			delete nextProviders.brain;
			next.providers = nextProviders;
			changed = true;
			logger.info('Moved the stored local Brain to the voice-routing assignment', LOG_CONTEXT);
		}
	}

	if (version < 5) {
		// `next.controls`, not `stored.controls`: step 3 may already have replaced it.
		const controls = next.controls as Record<string, unknown> | undefined;
		if (controls && isLegacyDefaultSendPhrases(controls.sendPhrases)) {
			const nextControls = { ...controls };
			delete nextControls.sendPhrases;
			next.controls = nextControls;
			changed = true;
			logger.info('Moved the send phrases off the old default list', LOG_CONTEXT);
		}
	}

	if (version < 6) {
		const assignments = parseLocalModelAssignments(store.get(LOCAL_MODEL_ASSIGNMENTS_KEY, {}));
		const routing = resolveLocalModelAssignment(assignments, VOICE_ROUTING_TASK_ID);
		const endpoint =
			routing.type === 'endpoint' && RETIRED_OPENAI_ROUTING_MODEL.test(routing.model.trim())
				? parseLocalModelEndpoints(store.get(LOCAL_MODEL_ENDPOINTS_KEY, [])).find(
						({ id }) => id === routing.endpointId
					)
				: undefined;
		if (endpoint && new URL(endpoint.baseUrl).hostname === OPENAI_API_HOST) {
			store.set(
				LOCAL_MODEL_ASSIGNMENTS_KEY,
				withLocalModelAssignment(assignments, VOICE_ROUTING_TASK_ID, { type: 'off' })
			);
			next.providers = {
				...((next.providers ?? {}) as Record<string, unknown>),
				brain: OPENAI_BRAIN_PROVIDER_ID,
			};
			changed = true;
			logger.info('Moved voice routing off an OpenAI model that has shut down', LOG_CONTEXT);
		}
	}

	store.set(ACAPPELLA_SETTINGS_KEY, {
		...next,
		providersVersion: VOICE_PROVIDERS_SETTINGS_VERSION,
	});
	return changed;
}

/** Read the persisted provider selection. Anything malformed reads as unset. */
export function readVoiceProviderSettings(store: {
	get: (key: string, defaultValue: unknown) => unknown;
}): VoiceProviderSettings {
	const stored = store.get(ACAPPELLA_SETTINGS_KEY, {}) as
		| {
				providers?: unknown;
				pipeline?: unknown;
				voice?: unknown;
				speech?: unknown;
				audio?: unknown;
				voiceStudio?: unknown;
				controls?: unknown;
		  }
		| undefined;
	const providers = (stored?.providers ?? {}) as Record<string, unknown>;
	const voice = (stored?.voice ?? {}) as Record<string, unknown>;
	const speech = (stored?.speech ?? {}) as Record<string, unknown>;
	const audio = (stored?.audio ?? {}) as Record<string, unknown>;
	// The conversation's timing lives with the other floor controls (hold
	// threshold, idle timeout), which is the blob the Voice Controls panel writes.
	const controls = (stored?.controls ?? {}) as Record<string, unknown>;
	// The Brain's other input. Read from the same store, so every caller of this
	// function (the session, the gate, a provider swap) sees one answer.
	const brainSource = resolveVoiceBrainSource(
		store.get(LOCAL_MODEL_ASSIGNMENTS_KEY, {}),
		parseLocalModelEndpoints(store.get(LOCAL_MODEL_ENDPOINTS_KEY, []))
	);

	return {
		voiceStudio: readVoiceStudioConfig(stored?.voiceStudio),
		speakBackgroundCompletions: asAnnouncementSetting(speech.speakBackgroundCompletions),
		vocabulary: normalizeSpeechVocabulary(providers.vocabulary),
		// Clamped rather than passed through: this becomes a timer in front of every
		// dispatch, and a hand-edited settings file holding a NaN or a 600000 would
		// be a voice assistant that never answers.
		turnSettleMs: clampTurnSettleMs(controls.turnSettleMs),
		conversationalMode: controls.conversationalMode === true,
		holdUntilSend: controls.holdUntilSend === true,
		sendHoldMs: clampSendHoldMs(controls.sendHoldMs),
		sendPhrases: parseSendPhrases(controls.sendPhrases),
		earlyCommands:
			typeof controls.earlyCommands === 'boolean' ? controls.earlyCommands : DEFAULT_EARLY_COMMANDS,
		commandsInEveryMode:
			typeof controls.commandsInEveryMode === 'boolean'
				? controls.commandsInEveryMode
				: DEFAULT_COMMANDS_IN_EVERY_MODE,
		liveMode: controls.liveMode === true,
		liveModel: readLiveModel(controls.liveModel),
		liveLimitUsd: clampLiveLimitUsd(controls.liveLimitUsd),
		commandSounds:
			typeof controls.commandSounds === 'boolean' ? controls.commandSounds : DEFAULT_COMMAND_SOUNDS,
		adaptiveSendWait:
			typeof controls.adaptiveSendWait === 'boolean'
				? controls.adaptiveSendWait
				: DEFAULT_ADAPTIVE_SEND_WAIT,
		defaultAgentSessionId: readDefaultVoiceAgentId(controls.defaultAgentSessionId) ?? undefined,
		inputDeviceId: asProviderId(audio.inputDeviceId),
		wakePhrase: asProviderId(controls.wakePhrase),
		// Always-on listening is consent, so only a literal `true` turns it on.
		wakeWordEnabled: controls.wakeWordEnabled === true,
		wakeSensitivity:
			typeof controls.wakeSensitivity === 'number' &&
			controls.wakeSensitivity >= 0 &&
			controls.wakeSensitivity <= 1
				? controls.wakeSensitivity
				: undefined,
		wakeDebounceMs:
			typeof controls.wakeDebounceMs === 'number' && controls.wakeDebounceMs >= 0
				? controls.wakeDebounceMs
				: undefined,
		wakeEngine: asWakeEngine(controls.wakeEngine),
		stt: asProviderId(providers.stt),
		tts: asProviderId(providers.tts),
		brain: effectiveBrainProviderId(brainSource, asProviderId(providers.brain)),
		...(brainSource ? { brainSource } : {}),
		pipeline: stored?.pipeline === 'realtime' ? 'realtime' : 'cascade',
		realtime: asProviderId(providers.realtime),
		voiceId: asProviderId(voice.voiceId),
		rate: typeof voice.rate === 'number' && voice.rate > 0 ? voice.rate : undefined,
		// Clamped rather than passed through: this number becomes a gain on a live
		// output node, and a stored NaN or a 40 from a hand-edited settings file
		// would be a burst of distortion in the user's headphones.
		volume: clampTtsVolume(voice.volume),
	};
}

/**
 * A stable identity for a selection, so a caller can tell whether the live
 * pipeline still matches settings without rebuilding it to find out.
 */
export function pipelineKey(settings: VoiceProviderSettings): string {
	return [
		settings.pipeline ?? 'cascade',
		settings.realtime ?? '',
		settings.stt ?? '',
		settings.tts ?? '',
		settings.brain ?? '',
		// A different model on the same kind of source is a different Brain: the
		// provider id alone would not notice llama3 becoming qwen3 on one endpoint.
		settings.brainSource?.spec ?? '',
		...(settings.tts === VOICE_STUDIO_TTS_PROVIDER_ID
			? Object.values(readVoiceStudioConfig(settings.voiceStudio))
			: []),
		settings.voiceId ?? '',
		settings.rate ?? '',
	].join('|');
}

function asProviderId(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Anything unrecognised reads as unset, which resolves to the scope default. */
function asAnnouncementSetting(value: unknown): BackgroundAnnouncementSetting | undefined {
	return value === 'on' || value === 'off' || value === 'auto' ? value : undefined;
}

// ---------------------------------------------------------------------------
// Provider state
// ---------------------------------------------------------------------------

/** The `provider-state` event body for a resolution. */
export function buildProviderState(
	resolution: VoiceProviderResolution,
	options: { liveMode?: boolean } = {}
): {
	pipeline: VoicePipelineShape;
	slots: ProviderSlotState[];
	egressStatement: string;
	audioLeavesMachine: boolean;
} {
	const roles: VoiceProviderRole[] = ['stt', 'tts', 'brain'];
	const substitutionByRole = new Map(resolution.substitutions.map((entry) => [entry.role, entry]));

	const slots: ProviderSlotState[] = roles.map((role) => {
		const provider = resolution.providers[role];
		return {
			role,
			providerId: provider.id,
			label: provider.label,
			tier: provider.tier,
			substitutedFor: substitutionByRole.get(role)?.requestedId,
			// Read off the resolved provider rather than inferred from its id or
			// tier: whether a recogniser consumes PCM is its own declaration, and a
			// list of "ids that hear" here would drift the first time one is added.
			hearsAudio: role === 'stt' ? resolution.providers.stt.acceptsAudio : undefined,
		};
	});

	// Computed from what RESOLVED, not from what was configured: a slot that fell
	// through to a refusing provider sends nothing anywhere, and saying otherwise
	// would be the one sentence in this feature that must never be wrong.
	const egress = summariseVoiceEgress(
		slots.map((slot) => slot.providerId),
		{ endpointName: resolution.brainEndpointName, liveMode: options.liveMode }
	);

	return {
		pipeline: resolution.shape,
		slots,
		egressStatement: egress.statement,
		audioLeavesMachine: egress.audioLeaves,
	};
}

// ---------------------------------------------------------------------------
// Hot swap
// ---------------------------------------------------------------------------

export type PipelineSwapStatus = 'swapped' | 'unchanged' | 'refused';

export interface PipelineSwapResult {
	status: PipelineSwapStatus;
	/** Present when the swap happened. */
	resolution?: VoiceProviderResolution;
	/** Present when refused, written for the user. */
	reason?: string;
}

export interface PipelineSwapRequest {
	settings: VoiceProviderSettings;
	/** The live pipeline and the key it was built from, or null on first build. */
	current: { pipeline: VoicePipeline; key: string } | null;
	/**
	 * True while a turn is in flight. A swap is refused rather than queued: the
	 * user is mid-sentence, and the honest answer is "not now", not a silent change
	 * of voice halfway through a reply.
	 */
	isBusy: boolean;
	mock?: MockProviderOptions;
}

/**
 * Apply a settings change to the live pipeline.
 *
 * Tears the old one down BEFORE returning the new one, so two llama contexts are
 * never resident at the same time; a swap on a machine that could only just fit
 * one model would otherwise fail by running out of memory rather than by saying
 * no.
 */
export async function swapVoicePipeline(request: PipelineSwapRequest): Promise<PipelineSwapResult> {
	const key = pipelineKey(request.settings);
	if (request.current && request.current.key === key) return { status: 'unchanged' };

	if (request.isBusy) {
		return {
			status: 'refused',
			reason:
				'Voice providers cannot change in the middle of a turn. Finish speaking, then try again.',
		};
	}

	await request.current?.pipeline.dispose();
	return {
		status: 'swapped',
		resolution: resolveVoicePipeline({ settings: request.settings, mock: request.mock }),
	};
}
