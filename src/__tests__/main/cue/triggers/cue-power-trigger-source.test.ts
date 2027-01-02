/**
 * The power.battery / power.ac trigger source over the real power monitor and a
 * fake `powerMonitor`: one fire per change that lasted, and none for a bumped
 * cable, the state at start, a reload, or a repeat reading.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CUE_BATTERY_SETTLE_MS,
	countsAsOnBattery,
	watchCuePower,
} from '../../../../main/cue/cue-power-monitor';
import { createCueSessionRegistry } from '../../../../main/cue/cue-session-registry';
import type { CueEvent, CueSubscription } from '../../../../main/cue/cue-types';
import type { CueTriggerSource } from '../../../../main/cue/triggers/cue-trigger-source';
import { createTriggerSource } from '../../../../main/cue/triggers/cue-trigger-source-registry';
import { installPowerSource, resetPowerSourceForTests } from '../../../../main/power-source';
import { createMockSession, makeSub } from '../cue-test-helpers';

let battery = false;
let report: Record<string, () => void> = {};
let fired: CueEvent[] = [];
let onLog = vi.fn();
let started: CueTriggerSource[] = [];
/** Stands in for the battery hold, which watches for as long as the engine runs. */
let stopEngineWatch: (() => void) | null = null;

function create(event: 'power.battery' | 'power.ac', overrides: Partial<CueSubscription> = {}) {
	return createTriggerSource(event, {
		session: createMockSession(),
		subscription: makeSub({ name: event, event, ...overrides }),
		registry: createCueSessionRegistry(),
		enabled: () => true,
		onLog,
		emit: (e: CueEvent) => fired.push(e),
	});
}

function start(...args: Parameters<typeof create>): CueTriggerSource {
	const source = create(...args);
	if (!source) throw new Error('expected a source');
	source.start();
	started.push(source);
	return source;
}

function install(): void {
	installPowerSource({
		isOnBatteryPower: () => battery,
		on: (event, listener) => (report[event] = listener),
	});
	stopEngineWatch = watchCuePower(() => {});
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function setPower(onBattery: boolean): Promise<void> {
	battery = onBattery;
	report[onBattery ? 'on-battery' : 'on-ac']();
	await pass(0);
}

const types = () => fired.map((e) => e.type);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-10-07T09:00:00Z'));
	battery = false;
	report = {};
	fired = [];
	started = [];
	onLog = vi.fn();
});

afterEach(() => {
	for (const source of started) source.stop();
	stopEngineWatch?.();
	stopEngineWatch = null;
	resetPowerSourceForTests();
	vi.useRealTimers();
});

describe('cue-power-trigger-source', () => {
	it('fires each event once per change, with the source and when it came', async () => {
		install();
		start('power.battery');
		start('power.ac');

		await pass(5_000);
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS - 1);
		expect(fired).toEqual([]);
		await pass(1);
		expect(fired).toMatchObject([
			{
				type: 'power.battery',
				payload: { power_source: 'battery', changed_at: '2026-10-07T09:00:05.000Z' },
			},
		]);

		// The same state read again, and reported again, is not another change.
		await setPower(true);
		await pass(60 * 60_000);
		expect(types()).toEqual(['power.battery']);

		await setPower(false);
		await pass(60 * 60_000);
		expect(types()).toEqual(['power.battery', 'power.ac']);
		expect(fired[1].payload.power_source).toBe('ac');
	});

	it('ignores a bumped cable in both directions', async () => {
		install();
		start('power.battery');
		start('power.ac');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS - 1_000);
		await setPower(false);
		await pass(60 * 60_000);
		expect(fired).toEqual([]);
	});

	it('does not fire for the state it starts in', async () => {
		battery = true;
		install();
		start('power.battery');
		await pass(60 * 60_000);
		expect(fired).toEqual([]);
	});

	it('neither repeats nor loses a change across a cue.yaml reload', async () => {
		install();
		const first = start('power.battery');
		await setPower(true);
		await pass(60_000);
		first.stop();
		const second = start('power.battery');
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(types()).toEqual(['power.battery']);

		second.stop();
		start('power.battery');
		await pass(60 * 60_000);
		expect(types()).toEqual(['power.battery']);
	});

	it('sees a change that nothing reported, as on Linux', async () => {
		install();
		start('power.battery');
		battery = true;
		await pass(60_000 + CUE_BATTERY_SETTLE_MS);
		expect(types()).toEqual(['power.battery']);
	});

	it('reports a change found by a read after the read, not inside it', async () => {
		install();
		start('power.battery');
		battery = true;
		// Slept through the change: it is settled at the first look.
		vi.setSystemTime(Date.now() + 60 * 60_000);
		expect(countsAsOnBattery()).toBe(true);
		expect(fired).toEqual([]);
		await pass(0);
		expect(types()).toEqual(['power.battery']);
	});

	it('honors the filter', async () => {
		install();
		start('power.battery', { filter: { power_source: 'ac' } });
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(fired).toEqual([]);
	});

	it('warns and never fires where the power source cannot be read', () => {
		expect(create('power.battery')).toBeNull();
		expect(onLog).toHaveBeenCalledTimes(1);
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('will not fire'));
	});
});
