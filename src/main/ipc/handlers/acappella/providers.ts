/**
 * Provider resolution, session service construction, credentials, Voice Studio,
 * and TTS voice listing/preview for A Cappella IPC handlers.
 */

import { readVoiceUiPrefs } from '../../../../shared/acappella/ui-prefs';
import { getGroupChatState } from '../../../group-chat/emitters';
import { isAgentBusy, isAiTabProcessActive } from '../../../utils/agent-busy';
import { voiceScopeAgentId } from '../../../../shared/acappella/document-scope';
import { VoiceStudioClient } from '../../../acappella/providers/local/voice-studio-tts';
import {
	readVoiceStudioConfig,
	voiceStudioConfigProblem,
	type VoiceStudioConfig,
	type VoiceStudioStatus,
} from '../../../../shared/acappella/voice-studio';
import { withIpcErrorLogging } from '../../../utils/ipcHandler';
import { getSessionsStore } from '../../../stores/getters';
import { isAssignedToSystemOne } from '../../../local-models/task-router';
import { PRIMARY_AGENT_SETTING_KEY } from '../../../../shared/primaryAgent';
import { correctSpeechVocabulary } from '../../../local-models/speech-vocabulary';
import {
	createSystemOneAddressedJudge,
	createSystemOneThoughtJudge,
	withSystemOneRouting,
} from '../../../acappella/providers/system-one-brain';
import { createConductorRouter } from '../../../acappella/router/conductor-router';
import {
	createAgentWorkingProbe,
	createDispatchTargetBusyProbe,
	createModalReader,
	createPaletteCommandReader,
	createRendererOperatorBridge,
	createRendererVoiceBridge,
	createVoiceNavigator,
	createVoiceOperatorExecutor,
	createVoiceRouteExecutor,
	ensureAcappellaAudioHostWindow,
	getVoiceSessionService,
	initVoiceSessionService,
	readAgentRoster,
	readTabBriefing,
	OperatorPaletteCache,
	type OpenModalNames,
	sayOperatorLine,
	type VoiceOperatorExecutor,
	type VoiceRouteExecutorOptions,
	type VoiceSayOptions,
	type VoiceSessionService,
} from '../../../acappella';
import type {
	NavigateRequest,
	NavigateResult,
	PaletteCommandInfo,
} from '../../../../shared/interfaceNavigation';
import type { WorkspaceOverview } from '../../../../shared/workspaceOverview';
import type { VoiceSayResult } from '../../../../shared/acappella/voice-control';
import { createAgentOutputTap, type AgentOutputTap } from '../../../acappella/speech';
import {
	buildProviderState,
	pipelineKey,
	readVoiceProviderSettings,
	resolveVoicePipeline,
	swapVoicePipeline,
	type VoiceProviderResolution,
	type VoiceProviderSubstitution,
} from '../../../acappella/providers/provider-registry';
import type { TtsVoice } from '../../../../shared/acappella/providers';
import {
	clearCredential,
	listCredentialStates,
	setCredential,
	validateCredential,
	type CredentialState,
	type CredentialValidation,
} from '../../../acappella/providers/credentials';
import {
	VOICE_CREDENTIAL_SERVICES,
	type VoiceCredentialService,
} from '../../../../shared/acappella/provider-catalog';
import { readVoiceReadiness } from '../acappella-models';
import type { VoiceSendWait } from '../../../../shared/acappella/listen-mode';
import { clampLiveLimitUsd, readLiveModel } from '../../../../shared/acappella/live-mode';
import { cancelSpokenNotices, speakNotice } from '../../../local-models/spoken-notices';
import {
	ACAPPELLA_EVENT_CHANNEL,
	handlerOpts,
	isRecord,
	requireEnabled,
	type ACappellaHandlerDependencies,
} from './shared';
import { sharedState } from './state';
import { noteOverheardTurn } from '../../../acappella/router/routing-log';
import { recordRoutingOutcome } from './routing';
import { readVoiceListenMode, readVoiceWakePhrase, writeVoiceListenMode } from './listen-mode';

let activeSubstitutions: VoiceProviderSubstitution[] = [];
let agentOutputTap: AgentOutputTap | null = null;

/**
 * The `voice say` door, built on first use. It needs no session and loads no
 * model, so it is kept apart from the service: a line typed while voice has
 * never started still plans against the palette and moves the screen.
 */
let sayDoor: { operate: VoiceOperatorExecutor; palette: OperatorPaletteCache } | null = null;

/** Why a notice may not be spoken over a live voice session. */
export const VOICE_SESSION_NOTICE_REFUSAL = Object.freeze({
	code: 'voice-session-active' as const,
	message: 'A voice session is live, so the notice was not spoken.',
});

export function resetProvidersState(): void {
	activeSubstitutions = [];
	sayDoor = null;
	agentOutputTap?.dispose();
	agentOutputTap = null;
}

export interface ProviderServiceCallbacks {
	ensureAudioBridge: (service: VoiceSessionService, deps: ACappellaHandlerDependencies) => void;
	readSendWait: (deps: ACappellaHandlerDependencies) => VoiceSendWait;
}

/**
 * Validate a credential message.
 *
 * The service name is checked against the known set rather than passed through:
 * it becomes a keychain account name, and an arbitrary string from the renderer
 * would let a caller write entries into the user's credential store under any
 * name it liked.
 */
function parseCredentialPayload(raw: unknown): { service: VoiceCredentialService; key: string } {
	if (!isRecord(raw)) throw new Error('InvalidCredential');
	const service = raw.service;
	if (typeof service !== 'string' || !VOICE_CREDENTIAL_SERVICES.includes(service as never)) {
		throw new Error('InvalidCredential');
	}
	return {
		service: service as VoiceCredentialService,
		key: typeof raw.key === 'string' ? raw.key : '',
	};
}

/**
 * Whether a turn is mid-flight.
 *
 * `idle` and `listening` are the two safe moments: nothing has been said yet, or
 * everything said has been answered. Every other state has a turn in it.
 */
function isTurnInFlight(service: VoiceSessionService | null): boolean {
	if (!service) return false;
	const state = service.getState();
	return state !== 'idle' && state !== 'listening' && state !== 'error';
}

/**
 * Build the tap for a fresh service, or null when there is no process manager to
 * listen to.
 *
 * The sink reads the service through the module getter rather than closing over
 * the instance: the tap outlives no service, but a chunk can be in flight while
 * one is being replaced, and delivering it into the old instance would speak
 * into a session nobody is subscribed to.
 */
function buildAgentOutputTap(deps: ACappellaHandlerDependencies): AgentOutputTap | null {
	agentOutputTap?.dispose();
	agentOutputTap = null;

	const source = deps.getProcessManager?.();
	if (!source) return null;

	agentOutputTap = createAgentOutputTap({
		source,
		getAgentType: deps.getAgentType,
		onChunk: (chunk) => getVoiceSessionService()?.pushAgentOutput(chunk),
	});
	return agentOutputTap;
}

/**
 * One set of options for dispatch and navigation, so the Operator lands on
 * agents through exactly the window, default and liveness rules a send does.
 */
function buildRouteExecutorOptions(deps: ACappellaHandlerDependencies): VoiceRouteExecutorOptions {
	return {
		bridge: createRendererVoiceBridge(deps.getMainWindow, deps.getWindowForSession),
		// Read per call, so a default chosen in Voice Controls applies to the next turn.
		getDefaultAgentSessionId: () =>
			readVoiceProviderSettings(deps.settingsStore).defaultAgentSessionId ?? null,
		getQuickChat: deps.getQuickChat,
		getProcessManager: () => {
			const manager = deps.getProcessManager?.();
			return manager?.get ? { get: manager.get.bind(manager) } : null;
		},
	};
}

/**
 * The Operator's hands: Conductor mode driving the interface. Navigation is the
 * dispatch executor with nothing to send; unread and surfaces go over the
 * channels the shortcut and `maestro-cli open` already use. Built one way for a
 * live session and for `voice say`, so a line said and a line typed reach the
 * screen through the same code.
 */
function buildOperatorWiring(
	deps: ACappellaHandlerDependencies,
	routeExecutorOptions: VoiceRouteExecutorOptions
): {
	operate: VoiceOperatorExecutor;
	getPaletteCommands: () => Promise<PaletteCommandInfo[] | null>;
	getOpenModal: () => Promise<OpenModalNames | null>;
	/** Every agent and tab with its state, for a Brain asked about Maestro. */
	readOverview: () => Promise<WorkspaceOverview | null>;
	/** The bridge's on-screen acknowledgement, for a session action with nothing else to show. */
	flash: (message: string) => void;
	/** The bridge's `maestro-cli nav` request, for dictation mode's typing and erasing. */
	navigate: (request: NavigateRequest) => Promise<NavigateResult>;
} {
	const bridge = createRendererOperatorBridge(deps.getMainWindow);
	return {
		flash: (message) => bridge.flash(message),
		navigate: (request) => bridge.navigate(request),
		operate: createVoiceOperatorExecutor({
			navigate: createVoiceNavigator(routeExecutorOptions),
			bridge,
			getEncoreFeatures: () => deps.settingsStore.get('encoreFeatures'),
			isAgentWorking: createAgentWorkingProbe(routeExecutorOptions),
			getBrowserHomeUrl: () => {
				const url = deps.settingsStore.get('browserHomeUrl');
				return typeof url === 'string' && url.trim() ? url : 'about:blank';
			},
		}),
		// Everything Cmd+K lists, so the Operator can run any of it by name.
		getPaletteCommands: createPaletteCommandReader(deps.getMainWindow),
		getOpenModal: createModalReader(deps.getMainWindow),
		readOverview: bridge.readOverview,
	};
}

/** Run one typed line through the Operator, as a spoken one in Conductor mode is run. */
export function sayVoiceLine(
	deps: ACappellaHandlerDependencies,
	text: string,
	options: VoiceSayOptions
): Promise<VoiceSayResult> {
	if (!sayDoor) {
		const wiring = buildOperatorWiring(deps, buildRouteExecutorOptions(deps));
		sayDoor = {
			operate: wiring.operate,
			palette: new OperatorPaletteCache(wiring.getPaletteCommands, wiring.getOpenModal),
		};
	}
	return sayOperatorLine(
		text,
		{ getRoster: readAgentRoster, palette: sayDoor.palette, operate: sayDoor.operate },
		options
	);
}

/** Construct the session service around a resolved pipeline and wire its fan-out. */
async function buildService(
	resolution: VoiceProviderResolution,
	deps: ACappellaHandlerDependencies,
	callbacks: ProviderServiceCallbacks
): Promise<VoiceSessionService> {
	const tap = buildAgentOutputTap(deps);
	const routeExecutorOptions = buildRouteExecutorOptions(deps);
	const readDefaultAgentSessionId = routeExecutorOptions.getDefaultAgentSessionId;
	const operator = buildOperatorWiring(deps, routeExecutorOptions);
	const service = await initVoiceSessionService({
		providers: {
			...resolution.providers,
			// The Conductor router wraps whichever Brain the registry resolved. It
			// keeps that provider's id and tier, so `provider-state` still names the
			// engine that is really running; what it adds is the bounded context, the
			// recall shortlist, roster validation, one constrained retry, and the
			// refusal to guess below the confidence threshold. Inside it, the
			// `voice-routing` task assigned to System One hands the routing decision
			// to that engine; on any other assignment the Brain routes untouched.
			brain: createConductorRouter({ brain: withSystemOneRouting(resolution.providers.brain) }),
		},
		pipelineShape: resolution.shape,
		getRoster: readAgentRoster,
		// The tab in front, read from its transcript so the Conductor can talk about it.
		readTabBriefing: (ref) => readTabBriefing(ref),
		getHoldWhileBusy: () =>
			readVoiceUiPrefs(
				(deps.settingsStore.get('acappella', {}) as { ui?: Record<string, unknown> }).ui
			).holdWhileBusy,
		// Open mic, Wake word, or Push-to-talk, read live so a switch applies to
		// the next thing heard. Every switch is stored through the session
		// (`setListenMode`), so the next session opens in it too.
		getListenMode: () => readVoiceListenMode(deps.settingsStore),
		persistListenMode: (mode) => writeVoiceListenMode(deps.settingsStore, mode),
		// The same phrase the wake word listens for: one phrase to learn.
		getWakePhrase: () => readVoiceWakePhrase(deps.settingsStore),
		isScopeBusy: (scope) => {
			if (scope.kind === 'group-chat') return getGroupChatState(scope.groupChatId) !== 'idle';
			const id = voiceScopeAgentId(scope);
			const manager = deps.getProcessManager?.();
			if (!id || !manager?.get) return false;
			const probe = { get: manager.get.bind(manager) };
			const session = getSessionsStore()
				.get('sessions', [])
				.find((entry) => entry.id === id);
			if (!session) return false;
			return scope.kind === 'agent' && scope.tabId
				? isAiTabProcessActive(probe, id, scope.tabId, session.activeTabId === scope.tabId)
				: isAgentBusy(session, probe);
		},
		getVocabulary: () => readVoiceProviderSettings(deps.settingsStore).vocabulary ?? [],
		refineTranscript: correctSpeechVocabulary,
		getForceSendAllowed: () => deps.settingsStore.get('forcedParallelExecution', false) === true,
		// The capability gate. The service refuses to start when a required slot is
		// unsatisfied and names the missing piece; it never asks for, and cannot be
		// handed, a replacement provider.
		checkReadiness: (origin) =>
			readVoiceReadiness(deps.settingsStore, { remoteMicrophone: origin.kind === 'remote' }),
		// What is actually running, including any slot that could not be built. The
		// service cannot derive this: it is handed a trio and never learns what was
		// requested.
		getProviderState: () =>
			buildProviderState(resolution, {
				liveMode: readVoiceProviderSettings(deps.settingsStore).liveMode,
			}),
		// How long a sentence is held before it counts as a finished thought. Read
		// through the getter so tuning it lands on the next thought rather than the
		// next session. `resolveSendWait` is the one place the stored default
		// (settle, or the long hold-until-send backstop) meets the HUD's override,
		// so the wait the HUD shows is the wait the composer runs.
		getUtteranceComposerConfig: () => {
			const settings = readVoiceProviderSettings(deps.settingsStore);
			return {
				settleMs: callbacks.readSendWait(deps).waitMs,
				sendPhrases: settings.sendPhrases,
			};
		},
		// Read at every fragment, so the toggle (or a CLI write of
		// `controls.adaptiveSendWait`) applies to the next thing said. Hold until
		// send is read beside it: there the user chose a send word, and the service
		// leaves that long backstop alone.
		getAdaptiveSendWait: () =>
			readVoiceProviderSettings(deps.settingsStore).adaptiveSendWait !== false,
		getHoldUntilSend: () => readVoiceProviderSettings(deps.settingsStore).holdUntilSend === true,
		// The model's second opinion on an unfinished-or-not sentence, ONLY when
		// System One is the engine that routes (the `voice-routing` assignment): it
		// asks that same engine, under that task's budget and ledger. Any other Brain
		// leaves it undefined, so no provider the user did not choose hears the words.
		// The judge also re-reads the assignment on every call, so switching away
		// mid-session asks nothing.
		judgeThoughtEnd: createSystemOneThoughtJudge(),
		// Under the same rule: whether an open microphone heard the user or the room.
		judgeAddressed: createSystemOneAddressedJudge(),
		onOverheard: (routed) => {
			if (routed) noteOverheardTurn();
		},
		// Read per turn, so switching modes applies to the next thing said rather
		// than to the next session.
		getConversationalMode: () =>
			readVoiceProviderSettings(deps.settingsStore).conversationalMode === true,
		// Read at every pause, so the Voice Controls toggle (or a CLI write of
		// `controls.earlyCommands`) applies to the next thing said.
		getEarlyCommands: () => readVoiceProviderSettings(deps.settingsStore).earlyCommands !== false,
		// Read at every sentence, so a mode's reach follows the toggle (or a CLI
		// write of `controls.commandsInEveryMode`) from the next thing said.
		getCommandsInEveryMode: () =>
			readVoiceProviderSettings(deps.settingsStore).commandsInEveryMode !== false,
		// Read at every typed line, so the toggle and the limit apply to the next one.
		getLiveMode: () => {
			const settings = readVoiceProviderSettings(deps.settingsStore);
			if (!settings.liveMode) return null;
			return {
				model: readLiveModel(settings.liveModel),
				limitUsd: clampLiveLimitUsd(settings.liveLimitUsd),
			};
		},
		// Read at every command, so the toggle (or a CLI write of
		// `controls.commandSounds`) applies to the next one.
		getCommandSounds: () => readVoiceProviderSettings(deps.settingsStore).commandSounds !== false,
		// The bridge, read at the moment of the tick: it is rebuilt when the
		// providers change, and its volume is the session's (zero when muted).
		playCommandSound: () => void sharedState.audioBridge?.playCommandSound(),
		// The same reader for both halves: the router decides not to ask because a
		// default exists, and the executor must then land on that same agent.
		getDefaultAgentSessionId: readDefaultAgentSessionId,
		// Who carries out a request about Maestro that no command covers: the agent
		// the user chose for voice, else the one they chose for the whole app.
		getHandoffAgentSessionId: () => {
			const primary = deps.settingsStore.get(PRIMARY_AGENT_SETTING_KEY);
			return readDefaultAgentSessionId?.() ?? (typeof primary === 'string' ? primary : null);
		},
		// System One routes under whatever Brain is speaking, except in a turn where
		// the Conductor may talk back, which stays with the Brain (`system-one-brain.ts`).
		getRoutedOutsideBrain: () =>
			isAssignedToSystemOne('voice-routing') &&
			readVoiceProviderSettings(deps.settingsStore).conversationalMode !== true,
		executeRoute: createVoiceRouteExecutor(routeExecutorOptions),
		// The executor's busy rule, asked before a pending send is retried, so a
		// destination that is still working costs no turn and no microphone.
		isDispatchTargetBusy: createDispatchTargetBusyProbe(routeExecutorOptions),
		// Enter pressed in a terminal answers a spoken "run it?" by hand.
		watchTerminalInput: (listener) => {
			const manager = deps.getProcessManager?.();
			if (!manager) return () => {};
			const handler = (processId: unknown, data: unknown) => {
				if (typeof processId === 'string' && typeof data === 'string') listener(processId, data);
			};
			manager.on('terminal-input', handler);
			return () => {
				manager.off('terminal-input', handler);
			};
		},
		// The Operator, built by the same function `voice say` uses.
		operate: operator.operate,
		getPaletteCommands: operator.getPaletteCommands,
		getOpenModal: operator.getOpenModal,
		readOverview: operator.readOverview,
		// "scratch that" flashes "Dropped" where quiet Operator actions flash.
		flash: operator.flash,
		// Dictation mode types and erases through the same request as `nav type`.
		navigate: operator.navigate,
		// Read through the module variable rather than captured: the bridge cannot
		// exist yet (it takes the service), and the two are replaced together.
		onSpeechChunk: (chunk) => sharedState.audioBridge?.handleSpeechChunk(chunk),
		// The live tap. With it, a reply is spoken as the agent writes it; without
		// it (no process manager yet, and in tests) the session waits for a whole
		// reply through `submitAgentReply`.
		agentReplyStream: tap ?? undefined,
		// The pipeline ducks on a candidate frame long before this fires. These are
		// the other door: a client button, and the Phase 10 phone.
		duckPlayback: (gain, ms) => sharedState.audioBridge?.duckPlayback(gain, ms),
		flushPlayback: () => sharedState.audioBridge?.flushPlayback(),
		onOwnVoice: () => sharedState.audioBridge?.expectEcho(),
		isPlaybackActive: () => sharedState.audioBridge?.isPlaybackActive() ?? false,
		getPlaybackQueuedMs: () => sharedState.audioBridge?.getPlaybackQueuedMs() ?? null,
		acknowledgesDispatches: true,
		// Read per call rather than captured, so switching it in Settings takes
		// effect on the next completion instead of on the next app start. Through
		// the one settings reader, which already knows where the key lives.
		getBackgroundAnnouncementSetting: () =>
			readVoiceProviderSettings(deps.settingsStore).speakBackgroundCompletions,
		// Same reasoning, one turn finer: read per SENTENCE, so a speed slider
		// dragged mid-reply is heard on the next sentence rather than the next
		// session. This is the seam that makes "applies live" true.
		getSpeechOptions: () => {
			const current = readVoiceProviderSettings(deps.settingsStore);
			return { voiceId: current.voiceId, rate: current.rate };
		},
	});
	service.subscribe((event) => deps.safeSend(ACAPPELLA_EVENT_CHANNEL, event));
	service.subscribe(recordRoutingOutcome);
	// The wake word re-arms when a session ends and stands down when one starts.
	// Deferred a tick: `listen-stop` is emitted just BEFORE the state reaches
	// `idle`, so a synchronous re-check would still see a live session and the
	// listener would stay deaf after every conversation.
	service.subscribe((event) => {
		if (event.type === 'wake' || event.type === 'listen-stop' || event.type === 'session-error') {
			setTimeout(() => void sharedState.handsFree?.sync(), 0);
		}
	});
	// From the moment the floor opens the session owns the speakers: a notice
	// being spoken is cut off and the ones waiting behind it are dropped.
	service.subscribe((event) => {
		if (event.type === 'listen-start') {
			cancelSpokenNotices(
				VOICE_SESSION_NOTICE_REFUSAL.code,
				'A voice session started, so the notice was cut off.'
			);
		}
	});
	// A failure ends the session, so nothing in the session can say it. The notice
	// voice is local and needs no session, which is what makes it work when the
	// failure IS the voice. Deferred a tick for the same reason as the wake word: a
	// notice is refused while the session still looks live. A paired device shows
	// the failure itself; these are the speakers of this computer.
	service.subscribe((event) => {
		if (event.type !== 'session-error' || service.getSnapshot().origin.kind !== 'local') return;
		setTimeout(() => void speakNotice(event.message), 0);
	});
	callbacks.ensureAudioBridge(service, deps);
	return service;
}

/**
 * The live service, built on first use and rebuilt whenever the provider
 * selection changes.
 *
 * `initVoiceSessionService` disposes the old instance, which drops its
 * subscribers, so the fan-out is re-registered here rather than accumulating a
 * second copy.
 */
export async function ensureService(
	deps: ACappellaHandlerDependencies,
	callbacks: ProviderServiceCallbacks
): Promise<{
	service: VoiceSessionService;
	substitutions: VoiceProviderSubstitution[];
}> {
	const settings = readVoiceProviderSettings(deps.settingsStore);
	const key = pipelineKey(settings);

	const existing = getVoiceSessionService();
	if (existing && sharedState.activeProviderKey === key) {
		// Reattach the audio bridge if disable tore it down while the service
		// stayed alive, otherwise the next session runs deaf and mute.
		callbacks.ensureAudioBridge(existing, deps);
		return { service: existing, substitutions: activeSubstitutions };
	}

	// The old pipeline is torn down BEFORE the new one is built, so two loaded
	// models are never resident at once.
	await sharedState.activePipeline?.pipeline.dispose();
	const resolution = resolveVoicePipeline({ settings });
	sharedState.audioBridge?.dispose();
	sharedState.audioBridge = null;

	const service = await buildService(resolution, deps, callbacks);

	sharedState.activePipeline = resolution;
	sharedState.activeProviderKey = key;
	activeSubstitutions = resolution.substitutions;
	return { service, substitutions: resolution.substitutions };
}

/**
 * Apply a provider change to the running app.
 *
 * Called by the settings panel after it writes a selection. A swap while a turn
 * is in flight is REFUSED rather than queued: splicing two engines into one
 * live turn would mix audio from two models or drop the reply mid-sentence.
 */
export async function applyACappellaProvidersWithCallbacks(
	deps: ACappellaHandlerDependencies,
	callbacks: ProviderServiceCallbacks
): Promise<{ status: 'swapped' | 'unchanged' | 'refused'; reason?: string }> {
	const settings = readVoiceProviderSettings(deps.settingsStore);
	const service = getVoiceSessionService();

	const result = await swapVoicePipeline({
		settings,
		current: sharedState.activePipeline
			? {
					pipeline: sharedState.activePipeline.pipeline,
					key: sharedState.activeProviderKey ?? '',
				}
			: null,
		isBusy: isTurnInFlight(service),
	});

	if (result.status !== 'swapped' || !result.resolution) {
		return { status: result.status, reason: result.reason };
	}

	sharedState.audioBridge?.dispose();
	sharedState.audioBridge = null;

	const rebuilt = await buildService(result.resolution, deps, callbacks);
	sharedState.activePipeline = result.resolution;
	sharedState.activeProviderKey = pipelineKey(settings);
	activeSubstitutions = result.resolution.substitutions;
	// Announce the new engines even though no session is open: a client showing
	// "you are on Whisper" has to stop saying so the moment that stops being true.
	rebuilt.publishProviderState();

	return { status: 'swapped' };
}

/** A provider that can enumerate its voices. Duck-typed: not every one can. */
interface VoiceListingProvider {
	listVoices?: () => Promise<TtsVoice[]> | TtsVoice[];
}

/** Whether the local VoiceStudio answers at `config`, and the voices it offers. */
export async function readVoiceStudioStatus(config: VoiceStudioConfig): Promise<VoiceStudioStatus> {
	const problem = voiceStudioConfigProblem(config);
	if (problem) return { connected: false, message: problem };
	return new VoiceStudioClient(config).status();
}

/**
 * The voices the current TTS provider offers.
 *
 * Empty for a provider with one voice or none, which the picker renders as
 * "Provider default" rather than as an error: a mock has no voices and that is
 * not a failure.
 */
export async function listVoiceOptions(deps: ACappellaHandlerDependencies): Promise<TtsVoice[]> {
	const resolution =
		sharedState.activePipeline ??
		resolveVoicePipeline({
			settings: readVoiceProviderSettings(deps.settingsStore),
		});
	// Not cached into `activePipeline`: this can run before any session has ever
	// been started, and building the live pipeline as a side effect of drawing a
	// settings panel would load models nobody asked for.
	const provider = resolution.providers.tts as VoiceListingProvider;
	if (typeof provider.listVoices !== 'function') return [];
	return provider.listVoices();
}

/**
 * Speak one fixed line through the configured voice.
 *
 * Refused while a session is live: the preview and the assistant would be
 * talking over each other through the same output device, and the user would
 * have no way to tell which voice they were hearing.
 *
 * @returns false when nothing could be spoken (no audio host, or a provider with
 *          no audio behind it).
 */
export async function previewVoiceLine(
	deps: ACappellaHandlerDependencies,
	callbacks: ProviderServiceCallbacks,
	text: string,
	voiceId?: string
): Promise<boolean> {
	const live = getVoiceSessionService();
	if (live && live.getState() !== 'idle') return false;

	if (deps.audioHostDeps) ensureAcappellaAudioHostWindow(deps.audioHostDeps);
	await ensureService(deps, callbacks);
	if (!sharedState.activePipeline || !sharedState.audioBridge) return false;

	const settings = readVoiceProviderSettings(deps.settingsStore);
	let spoke = false;
	// A second preview replaces the first: the user moved on to another voice.
	sharedState.activePipeline.providers.tts.cancel();
	for await (const chunk of sharedState.activePipeline.providers.tts.speak(text, {
		utteranceId: `preview-${Date.now()}`,
		// The caller may name a voice it has NOT selected. That is the point of a
		// per-voice preview: hearing a voice before committing to it beats
		// selecting each one in turn and undoing the ones you did not want.
		voiceId: voiceId ?? settings.voiceId,
		rate: settings.rate,
	})) {
		sharedState.audioBridge.handleSpeechChunk(chunk);
		spoke = spoke || Boolean(chunk.audio?.byteLength);
	}
	return spoke;
}

export function createProviderHandlers(
	deps: ACappellaHandlerDependencies,
	callbacks: ProviderServiceCallbacks
) {
	const wrappedListCredentials = withIpcErrorLogging(
		handlerOpts('listCredentials'),
		// Configured-or-not, never the key. Nothing in the renderer needs to read a
		// credential back, and a channel that returned one would put it in a
		// renderer heap and in every crash dump taken afterwards.
		async (): Promise<CredentialState[]> => listCredentialStates()
	);

	const wrappedSetCredential = withIpcErrorLogging(
		handlerOpts('setCredential'),
		async (payload: unknown) => {
			const { service, key } = parseCredentialPayload(payload);
			// No key removes the stored one, which stays possible while voice is off.
			if (!key) return clearCredential(service);
			requireEnabled(deps.settingsStore);
			return setCredential(service, key);
		}
	);

	const wrappedValidateCredential = withIpcErrorLogging(
		handlerOpts('validateCredential'),
		// An optional key so Test works before Save: a user should be able to find
		// out a key is wrong without storing it first.
		async (payload: unknown): Promise<CredentialValidation> => {
			const { service, key } = parseCredentialPayload(payload);
			return validateCredential(service, key || undefined);
		}
	);

	const wrappedApplyProviders = withIpcErrorLogging(handlerOpts('applyProviders'), async () =>
		applyACappellaProvidersWithCallbacks(deps, callbacks)
	);

	const wrappedListVoices = withIpcErrorLogging(handlerOpts('listVoices'), async () =>
		listVoiceOptions(deps)
	);
	const wrappedVoiceStudioStatus = withIpcErrorLogging(
		handlerOpts('voiceStudioStatus'),
		async (value: unknown) => readVoiceStudioStatus(readVoiceStudioConfig(value))
	);

	const wrappedPreviewVoice = withIpcErrorLogging(
		handlerOpts('previewVoice'),
		async (text: unknown, voiceId: unknown): Promise<boolean> => {
			if (typeof text !== 'string' || !text.trim()) throw new Error('InvalidPreviewText');
			if (voiceId !== undefined && typeof voiceId !== 'string') throw new Error('InvalidVoiceId');
			return previewVoiceLine(deps, callbacks, text, voiceId || undefined);
		}
	);

	return {
		wrappedListCredentials,
		wrappedSetCredential,
		wrappedValidateCredential,
		wrappedApplyProviders,
		wrappedListVoices,
		wrappedVoiceStudioStatus,
		wrappedPreviewVoice,
	};
}
