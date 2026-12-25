/**
 * A Cappella main-process entry point.
 *
 * Holds the one voice session service instance and nothing else. The service is
 * created lazily by whoever resolves the provider trio (the IPC layer, via the
 * provider registry), never here: this module must not import a concrete
 * provider, or the "no silent cloud substitution" rule would be decided by an
 * import instead of by the registry.
 */

import { ACappellaTransport } from './transport';
import type { VoiceEvent } from '../../shared/acappella/protocol';
import type { ACappellaTransportDeps as ACappellaTransportOptions } from './transport';
import { VoiceSessionService } from './voice-session-service';
import type { VoiceSessionServiceOptions } from './voice-session-service';

export { VoiceSessionService, VoiceDispatchError } from './voice-session-service';
export {
	closeAcappellaAudioHostWindow,
	ensureAcappellaAudioHostWindow,
	getAcappellaAudioHostWindow,
	isAcappellaAudioHostContents,
	whenAcappellaAudioHostReady,
	isAcappellaAudioHostReady,
	markAcappellaAudioHostReady,
	type AudioHostWindowDeps,
} from './audio-host-window';
export {
	VoiceAudioBridge,
	createVoiceAudioBridge,
	type AudioBridgeSession,
	type VoiceAudioBridgeOptions,
} from './audio/audio-bridge';
export {
	buildAgentRoster,
	createDispatchTargetBusyProbe,
	createAgentWorkingProbe,
	createRendererVoiceBridge,
	createVoiceNavigator,
	createVoiceRouteExecutor,
	executeRouteDecision,
	readAgentRoster,
} from './dispatch/route-executor';
export {
	createModalReader,
	createPaletteCommandReader,
	createRendererOperatorBridge,
	createVoiceOperatorExecutor,
	type VoiceOperatorBridge,
	type VoiceOperatorExecutorOptions,
} from './dispatch/operator-executor';
export type {
	CommandReceipt,
	DispatchReplayCache,
	FocusTabResult,
	NewTabWithPromptResult,
	VoiceRendererBridge,
	VoiceRouteExecutorOptions,
} from './dispatch/route-executor';
export {
	carryOutOperatorPlan,
	OperatorPaletteCache,
	type OpenModalNames,
	planOperatorLine,
	type OperatorPlanSteps,
} from './operator-line';
export { sayOperatorLine, type VoiceSayDeps, type VoiceSayOptions } from './voice-say';
export * from './router';
export * from './speech';
export type {
	VoiceDispatchResult,
	VoiceEventListener,
	VoiceOperatorExecutor,
	VoiceRouteExecutor,
	VoiceSessionServiceOptions,
	VoiceSessionSnapshot,
	VoiceStopReason,
} from './voice-session-service';

export { ACappellaTransport } from './transport';
export type { ACappellaTransportDeps, DeviceStatus, PairingPayload } from './transport';
export { PairingService } from './pairing/pairing-service';
export type { PairedDeviceView, PairingOffer, PairingRequest } from './pairing/pairing-service';

let instance: VoiceSessionService | null = null;

/** Followers of whichever session service is live. See `subscribeToVoiceSession`. */
const sessionListeners = new Set<(event: VoiceEvent) => void>();

/**
 * Follow the voice session's events for as long as the app runs.
 *
 * The service is built on the first start and rebuilt on every provider change,
 * and each rebuild drops its subscribers. Anything built once at boot (the floor,
 * the paired-device transport) subscribes here instead of to an instance: at boot
 * there is no instance yet, and the one it found later would not be the last.
 */
export function subscribeToVoiceSession(listener: (event: VoiceEvent) => void): () => void {
	sessionListeners.add(listener);
	return () => {
		sessionListeners.delete(listener);
	};
}

/**
 * The paired-device transport, or null when nothing has ever paired a device.
 *
 * Held here alongside the session service, and for the same reason: it owns real
 * resources (a Bonjour advert, live signaling sessions, peer connections in the
 * audio host) that outlive any one voice session.
 */
let transport: ACappellaTransport | null = null;

/** Create the transport, replacing any existing one. */
export function initACappellaTransport(options: ACappellaTransportOptions): ACappellaTransport {
	disposeACappellaTransport();
	transport = new ACappellaTransport(options);
	return transport;
}

/**
 * The live transport, or null.
 *
 * Callers must handle null: A Cappella is an Encore Feature that is off by
 * default, and the WebSocket route asks for this on every inbound signaling
 * message including ones that arrive before anything has been set up.
 */
export function getACappellaTransport(): ACappellaTransport | null {
	return transport;
}

export function disposeACappellaTransport(): void {
	if (!transport) return;
	const previous = transport;
	transport = null;
	previous.dispose();
}

/**
 * Create the singleton, replacing any existing one. Calling this again is how a
 * provider change takes effect, so the previous instance is disposed first.
 */
export async function initVoiceSessionService(
	options: VoiceSessionServiceOptions
): Promise<VoiceSessionService> {
	await disposeVoiceSessionService();
	instance = new VoiceSessionService(options);
	instance.subscribe((event) => {
		for (const listener of [...sessionListeners]) listener(event);
	});
	return instance;
}

/**
 * The live service, or `null` when A Cappella has never been started. Callers
 * must handle null: the Encore Feature is off by default, and nothing here runs
 * until a session is explicitly started.
 */
export function getVoiceSessionService(): VoiceSessionService | null {
	return instance;
}

/** Tear down the singleton. Safe to call when nothing was ever created. */
export async function disposeVoiceSessionService(): Promise<void> {
	if (!instance) return;
	const previous = instance;
	instance = null;
	await previous.dispose();
}
