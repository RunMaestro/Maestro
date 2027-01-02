/**
 * How much context each Refusal model holds, as its endpoint reports it.
 *
 * A refusal is handled the moment the turn ends, with no time to ask a server,
 * so the answer is fetched ahead and kept. It is asked again when the list or
 * the endpoints change, and after a miss, so an endpoint that was down when
 * Maestro started is read on a later turn.
 */

import type { ModelMapSlot } from '../../shared/local-models/model-map';
import { REFUSAL_LOG_CONTEXT } from '../../shared/modelRefusal';
import { ipcErrorMessage } from '../../shared/serializeError';
import { useSettingsStore } from '../stores/settingsStore';
import { logger } from '../utils/logger';

/** Reported windows by `endpointId` and model. */
const windows = new Map<string, number>();
const inFlight = new Set<string>();

const keyOf = (endpointId: string, model: string) => `${endpointId}\n${model}`;

async function fetchWindow(endpointId: string, model: string): Promise<void> {
	const key = keyOf(endpointId, model);
	if (inFlight.has(key)) return;
	inFlight.add(key);
	try {
		const result = await window.maestro.localModels.endpoints.listModels(endpointId);
		if (!result.ok) throw new Error(result.error.message);
		const tokens = result.models.find((entry) => entry.id === model)?.contextTokens;
		if (tokens !== undefined) windows.set(key, tokens);
		logger.info('Refusal model window read', REFUSAL_LOG_CONTEXT, {
			model,
			contextTokens: tokens ?? 'not reported',
		});
	} catch (error) {
		// The endpoint being down is ordinary. The smallest agent window stands in.
		logger.warn('Refusal model window not read', REFUSAL_LOG_CONTEXT, {
			model,
			reason: ipcErrorMessage(error),
		});
	} finally {
		inFlight.delete(key);
	}
}

/**
 * The window the slot's endpoint reported, or undefined when the slot is not an
 * endpoint or nothing is known yet. A miss starts a fetch for the next time.
 */
export function refusalModelWindow(slot: ModelMapSlot): number | undefined {
	if (slot.type !== 'endpoint') return undefined;
	const known = windows.get(keyOf(slot.endpointId, slot.model));
	if (known === undefined) void fetchWindow(slot.endpointId, slot.model);
	return known;
}

/** Keep the reading current while refusals are side-stepped. Returns the unsubscribe. */
export function followRefusalModelWindow(): () => void {
	const read = (state: ReturnType<typeof useSettingsStore.getState>) => {
		if (state.refusalSideStepEnabled) state.modelMap.refusal.forEach(refusalModelWindow);
	};
	read(useSettingsStore.getState());
	return useSettingsStore.subscribe((state, previous) => {
		const endpointsChanged = state.localModelEndpoints !== previous.localModelEndpoints;
		if (endpointsChanged) windows.clear();
		if (
			endpointsChanged ||
			state.modelMap !== previous.modelMap ||
			state.refusalSideStepEnabled !== previous.refusalSideStepEnabled
		) {
			read(state);
		}
	});
}

/** Tests only. */
export function __resetRefusalModelWindows(): void {
	windows.clear();
	inFlight.clear();
}
