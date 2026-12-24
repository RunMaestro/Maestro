/** Whether this computer is on battery, and waking a waiter when that may have changed. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	installPowerSource,
	isOnBattery,
	onPowerSourceChange,
	resetPowerSourceForTests,
	whenPowerMayHaveChanged,
} from '../../main/power-source';

let battery = false;
let fire: Record<string, () => void> = {};

beforeEach(() => {
	vi.useFakeTimers();
	battery = false;
	fire = {};
	resetPowerSourceForTests();
});

afterEach(() => vi.useRealTimers());

function install(): void {
	installPowerSource({
		isOnBatteryPower: () => battery,
		on: (event, listener) => (fire[event] = listener),
	});
}

describe('power source', () => {
	it('reads as plugged in with no monitor, and live once there is one', () => {
		expect(isOnBattery()).toBe(false);
		install();
		battery = true;
		expect(isOnBattery()).toBe(true);
	});

	it('tells listeners of both changes until they let go', () => {
		install();
		const listener = vi.fn();
		const release = onPowerSourceChange(listener);
		fire['on-battery']();
		fire['on-ac']();
		release();
		fire['on-ac']();
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it('wakes a waiter on a change, on abort, and after a minute with no event', async () => {
		install();
		const changed = whenPowerMayHaveChanged();
		fire['on-ac']();
		await changed;

		const controller = new AbortController();
		const aborted = whenPowerMayHaveChanged(controller.signal);
		controller.abort();
		await aborted;
		await whenPowerMayHaveChanged(controller.signal);

		const woke = vi.fn();
		void whenPowerMayHaveChanged().then(woke);
		await vi.advanceTimersByTimeAsync(59_000);
		expect(woke).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(woke).toHaveBeenCalledOnce();
	});
});
