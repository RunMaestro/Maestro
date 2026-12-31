/**
 * Builds the device speech service from the live settings and roster, and makes
 * it the one the web server reaches (`src/main/acappella/device-speech.ts`).
 *
 * Built at startup and kept, so voice can be switched back on without a
 * restart. It loads nothing and asks no provider anything until a device does.
 */

import { isACappellaEnabled } from '../../../../shared/acappella/feature-flag';
import { readAgentRoster } from '../../../acappella';
import { DeviceSpeechService, registerDeviceSpeech } from '../../../acappella/device-speech';
import { readVoiceProviderSettings } from '../../../acappella/providers/provider-registry';
import type { ACappellaHandlerDependencies } from './shared';

let live: { service: DeviceSpeechService; unregister: () => void } | null = null;

export function initDeviceSpeech({ settingsStore }: ACappellaHandlerDependencies): void {
	if (live) return;
	const service = new DeviceSpeechService({
		isEnabled: () => isACappellaEnabled(settingsStore),
		readSettings: () => readVoiceProviderSettings(settingsStore),
		readRoster: async () => readAgentRoster(),
	});
	live = { service, unregister: registerDeviceSpeech(service) };
}

export function releaseDeviceSpeech(): void {
	live?.unregister();
	void live?.service.stop();
	live = null;
}
