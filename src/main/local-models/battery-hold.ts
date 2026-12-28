/**
 * Holding background model work while this computer runs on battery.
 *
 * Only work nobody is waiting for asks here: Computer History digests and the
 * semantic index. Both can be hours late with no harm, and both can keep a GPU
 * busy for minutes. A task a person started always runs.
 *
 * Work is held only when it would drain THIS battery: a local model, the Maestro
 * model server, or an endpoint on this machine. An endpoint on another computer
 * is not held. Neither is work a plugged-in member of the Maestro Pool can take:
 * a caller asks `isHeldOnBattery()` in `pool/pool-router.ts`, which knows both.
 */

import { endpointModelRunsHere } from '../../shared/local-models/endpoints';
import { MODEL_SERVER_ENDPOINT_ID } from '../../shared/local-models/model-server';
import { isOnBattery } from '../power-source';
import { getSettingsStore } from '../stores/getters';
import { getConfiguredLocalModelEndpoints } from './endpoint-service';
import { LocalModelError } from './errors';
import type { LocalModelSource } from './sources';

/** Shown wherever held work reports its state. */
export const BATTERY_HOLD_REASON = 'Waiting for power: this computer is on battery.';

/** The `localModelsHoldOnBattery` setting. On unless the user turned it off. */
export function holdsBackgroundWorkOnBattery(): boolean {
	return getSettingsStore().get('localModelsHoldOnBattery', true) !== false;
}

function drainsThisMachine(source: LocalModelSource): boolean {
	if (source.type === 'local') return true;
	if (source.endpointId === MODEL_SERVER_ENDPOINT_ID) return true;
	const endpoint = getConfiguredLocalModelEndpoints().find(({ id }) => id === source.endpointId);
	return endpoint !== undefined && endpointModelRunsHere(endpoint, source.model);
}

/** Whether background work on `source` would drain this battery now, the pool aside. */
export function isLocalWorkHeldOnBattery(source: LocalModelSource): boolean {
	return isOnBattery() && holdsBackgroundWorkOnBattery() && drainsThisMachine(source);
}

/** The refusal for background work that came home to a computer on battery. */
export function heldOnBatteryError(consumerId: string): LocalModelError {
	return new LocalModelError(BATTERY_HOLD_REASON, {
		code: 'held-on-battery',
		recovery: 'It runs once this computer has power.',
		consumerId,
	});
}
