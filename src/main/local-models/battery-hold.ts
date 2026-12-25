/**
 * Holding background model work while this computer runs on battery.
 *
 * Only work nobody is waiting for asks here: Computer History digests and the
 * semantic index. Both can be hours late with no harm, and both can keep a GPU
 * busy for minutes. A task a person started always runs.
 *
 * Work is held only when it would drain THIS battery: a local model, the Maestro
 * model server, or an endpoint on this machine. An endpoint on another computer
 * is not held. Neither is work on the Maestro Pool while a plugged-in member can
 * take it.
 */

import { endpointModelRunsHere } from '../../shared/local-models/endpoints';
import { MODEL_SERVER_ENDPOINT_ID } from '../../shared/local-models/model-server';
import { POOL_ENDPOINT_ID } from '../../shared/local-models/pool';
import { isOnBattery } from '../power-source';
import { getSettingsStore } from '../stores/getters';
import { getConfiguredLocalModelEndpoints } from './endpoint-service';
import { LocalModelError } from './errors';
import { poolMemberCanRun } from './pool/pool-router';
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

/** Whether background work on `source` waits now. The pool needs {@link isHeldOnBattery}. */
export function isLocalWorkHeldOnBattery(source: LocalModelSource): boolean {
	return isOnBattery() && holdsBackgroundWorkOnBattery() && drainsThisMachine(source);
}

/** Throws when background work on `source` waits now, for a caller that already started it. */
export function throwIfHeldOnBattery(source: LocalModelSource, consumerId: string): void {
	if (!isLocalWorkHeldOnBattery(source)) return;
	throw new LocalModelError(BATTERY_HOLD_REASON, {
		code: 'held-on-battery',
		recovery: 'It runs once this computer has power.',
		consumerId,
	});
}

/** Whether background work on `source` waits now, asking the pool members when it is on the pool. */
export async function isHeldOnBattery(source: LocalModelSource): Promise<boolean> {
	if (source.type === 'endpoint' && source.endpointId === POOL_ENDPOINT_ID) {
		if (!isOnBattery() || !holdsBackgroundWorkOnBattery()) return false;
		return !(await poolMemberCanRun(source.model));
	}
	return isLocalWorkHeldOnBattery(source);
}
