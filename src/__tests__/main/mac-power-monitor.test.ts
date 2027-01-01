/**
 * The battery reading on macOS 27, where Electron's own is always "plugged in"
 * and its change events never fire.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const exec = vi.hoisted(() => ({
	output: '',
	sync: vi.fn(() => exec.output),
	async: vi.fn(async () => ({ stdout: exec.output, stderr: '', exitCode: 0 })),
}));
vi.mock('../../main/utils/execFile', () => ({
	execFileSyncNoThrow: exec.sync,
	execFileNoThrow: exec.async,
}));
vi.mock('../../main/utils/logger', () => ({ logger: { warn: vi.fn() } }));

import {
	CUE_BATTERY_SETTLE_MS,
	countsAsOnBattery,
	watchCuePower,
} from '../../main/cue/cue-power-monitor';
import { createMacPowerMonitor, parsePmsetOnBattery } from '../../main/mac-power-monitor';
import { installPowerSource, resetPowerSourceForTests } from '../../main/power-source';

const ON_BATTERY = `Now drawing from 'Battery Power'
 -InternalBattery-0 (id=36700259)	55%; discharging; 0:33 remaining present: true
`;
const ON_AC = `Now drawing from 'AC Power'
 -InternalBattery-0 (id=36700259)	80%; charging; 0:41 remaining present: true
`;

let electronSaysBattery = false;
const electron = { isOnBatteryPower: () => electronSaysBattery, on: vi.fn() };

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	electronSaysBattery = false;
	exec.output = ON_AC;
});

afterEach(() => {
	resetPowerSourceForTests();
	vi.useRealTimers();
});

describe('parsePmsetOnBattery', () => {
	it('tells battery from mains, and says so when it cannot', () => {
		expect(parsePmsetOnBattery(ON_BATTERY)).toBe(true);
		expect(parsePmsetOnBattery(ON_AC)).toBe(false);
		expect(parsePmsetOnBattery('')).toBeNull();
	});
});

describe('createMacPowerMonitor', () => {
	it('is on battery from the first answer when Electron says it is not', () => {
		exec.output = ON_BATTERY;
		expect(createMacPowerMonitor(electron).isOnBatteryPower()).toBe(true);
	});

	it('believes Electron when it says battery, and runs nothing', () => {
		electronSaysBattery = true;
		expect(createMacPowerMonitor(electron).isOnBatteryPower()).toBe(true);
		expect(exec.sync).not.toHaveBeenCalled();
	});

	it('reads as plugged in when pmset fails', () => {
		exec.output = '';
		expect(createMacPowerMonitor(electron).isOnBatteryPower()).toBe(false);
	});

	it('reuses a recent reading, then renews it in the background and reports the change', async () => {
		const monitor = createMacPowerMonitor(electron);
		const toBattery = vi.fn();
		const toAc = vi.fn();
		monitor.on('on-battery', toBattery);
		monitor.on('on-ac', toAc);
		expect(monitor.isOnBatteryPower()).toBe(false);

		exec.output = ON_BATTERY;
		vi.advanceTimersByTime(10_000);
		expect(monitor.isOnBatteryPower()).toBe(false);
		expect(exec.async).not.toHaveBeenCalled();

		vi.advanceTimersByTime(30_000);
		monitor.isOnBatteryPower();
		monitor.isOnBatteryPower();
		await vi.advanceTimersByTimeAsync(0);
		expect(exec.async).toHaveBeenCalledOnce();
		expect(toBattery).toHaveBeenCalledOnce();
		expect(toAc).not.toHaveBeenCalled();
		expect(monitor.isOnBatteryPower()).toBe(true);
		expect(exec.sync).toHaveBeenCalledOnce();
	});

	it('does not answer from a reading made before a sleep', () => {
		const monitor = createMacPowerMonitor(electron);
		expect(monitor.isOnBatteryPower()).toBe(false);
		exec.output = ON_BATTERY;
		vi.setSystemTime(Date.now() + 60 * 60_000);
		expect(monitor.isOnBatteryPower()).toBe(true);
	});

	it('keeps the reading made after a wake when one from before the sleep comes in late', async () => {
		const monitor = createMacPowerMonitor(electron);
		monitor.isOnBatteryPower();
		vi.advanceTimersByTime(40_000);
		let finish = (_: { stdout: string; stderr: string; exitCode: number }) => {};
		exec.async.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
		monitor.isOnBatteryPower();

		exec.output = ON_BATTERY;
		vi.setSystemTime(Date.now() + 60 * 60_000);
		expect(monitor.isOnBatteryPower()).toBe(true);
		finish({ stdout: ON_AC, stderr: '', exitCode: 0 });
		await vi.advanceTimersByTimeAsync(0);
		expect(monitor.isOnBatteryPower()).toBe(true);
	});

	it('lets Cue count an unplug that lasts, and the plug-in after it', async () => {
		installPowerSource(createMacPowerMonitor(electron));
		const changes: string[] = [];
		const stop = watchCuePower((change) => change && changes.push(change.source));
		expect(countsAsOnBattery()).toBe(false);

		// A minute to the next look, then the settle time.
		exec.output = ON_BATTERY;
		await vi.advanceTimersByTimeAsync(60_000 + CUE_BATTERY_SETTLE_MS + 1_000);
		expect(countsAsOnBattery()).toBe(true);

		exec.output = ON_AC;
		await vi.advanceTimersByTimeAsync(60_000 + CUE_BATTERY_SETTLE_MS + 1_000);
		expect(countsAsOnBattery()).toBe(false);
		expect(changes).toEqual(['battery', 'ac']);
		stop?.();
	});
});
