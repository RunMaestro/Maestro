/**
 * The listen mode (Open mic, Wake word, Push-to-talk) as main stores and applies it.
 *
 * Stored in the `ui` section of the `acappella` blob, beside the other HUD
 * preferences, so `maestro-cli settings set acappella.ui.listenMode` and the
 * Settings picker keep agreeing. Every live switch goes through
 * {@link applyVoiceListenMode}, which hands it to the session when one is
 * running (it stores it and makes the microphone agree) and stores it directly
 * when none is: picking a mode is never asking to talk.
 */

import { asVoiceListenMode, type VoiceListenMode } from '../../../../shared/acappella/listen-mode';
import { DEFAULT_WAKE_PHRASE } from '../../../../shared/acappella/voice-controls';
import { getVoiceSessionService } from '../../../acappella';
import {
	ACAPPELLA_SETTINGS_KEY,
	readVoiceProviderSettings,
} from '../../../acappella/providers/provider-registry';
import type { ACappellaHandlerDependencies } from './shared';

type SettingsStore = ACappellaHandlerDependencies['settingsStore'];

function readBlob(settingsStore: SettingsStore): Record<string, unknown> {
	const stored = settingsStore.get(ACAPPELLA_SETTINGS_KEY, {});
	return stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
}

/** The stored listen mode; anything unrecognised reads as Open mic. */
export function readVoiceListenMode(settingsStore: SettingsStore): VoiceListenMode {
	const ui = readBlob(settingsStore).ui;
	return asVoiceListenMode(
		ui && typeof ui === 'object' ? (ui as { listenMode?: unknown }).listenMode : undefined
	);
}

/** Store a listen mode, leaving the rest of the `ui` section as it was. */
export function writeVoiceListenMode(settingsStore: SettingsStore, mode: VoiceListenMode): void {
	if (!settingsStore.set) throw new Error('SettingsNotWritable');
	const stored = readBlob(settingsStore);
	const ui =
		stored.ui && typeof stored.ui === 'object' ? (stored.ui as Record<string, unknown>) : {};
	settingsStore.set(ACAPPELLA_SETTINGS_KEY, { ...stored, ui: { ...ui, listenMode: mode } });
}

/** The phrase that addresses a session in Wake word mode: the same one the wake word listens for. */
export function readVoiceWakePhrase(settingsStore: SettingsStore): string {
	return readVoiceProviderSettings(settingsStore).wakePhrase?.trim() || DEFAULT_WAKE_PHRASE;
}

/**
 * Switch the listen mode, live session or not.
 *
 * @returns whether a live session took it (it is stored either way).
 */
export function applyVoiceListenMode(settingsStore: SettingsStore, mode: VoiceListenMode): boolean {
	const service = getVoiceSessionService();
	if (service) return service.setListenMode(mode);
	writeVoiceListenMode(settingsStore, mode);
	return false;
}
