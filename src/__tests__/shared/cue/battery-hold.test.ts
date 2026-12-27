/** Which Cue work waits for power, and which held fires count as one run. */

import { describe, expect, it } from 'vitest';
import {
	cueBatteryHoldItemKey,
	cueWaitsForPower,
	describeCueBatteryWaiting,
	parseCueOnBattery,
	writeCueOnBatteryField,
} from '../../../shared/cue/battery-hold';
import type { CueEventType, CueSubscription } from '../../../shared/cue/contracts';

type Policy = Pick<CueSubscription, 'event' | 'action' | 'on_battery'>;
const waits = (sub: Policy, saveBattery = true) => cueWaitsForPower(sub, { saveBattery });

describe('cueWaitsForPower', () => {
	it.each<CueEventType>([
		'time.heartbeat',
		'time.scheduled',
		'github.pull_request',
		'github.issue',
		'github.label',
	])('holds an agent prompt from %s only while the setting is on', (event) => {
		expect(waits({ event })).toBe(true);
		expect(waits({ event }, false)).toBe(false);
	});

	it('holds a scheduled Auto Run, which is agent work too', () => {
		expect(waits({ event: 'time.scheduled', action: 'autorun' })).toBe(true);
	});

	it.each(['command', 'notify'] as const)('keeps a %s running', (action) => {
		expect(waits({ event: 'time.heartbeat', action })).toBe(false);
	});

	it.each<CueEventType>([
		'time.once',
		'webhook.received',
		'agent.completed',
		'file.changed',
		'task.pending',
		'presence.return',
		'presence.leave',
		'power.ac',
	])('keeps %s running', (event) => {
		expect(waits({ event })).toBe(false);
	});

	it('lets a subscription override the setting in either direction', () => {
		expect(waits({ event: 'time.scheduled', on_battery: 'run' })).toBe(false);
		expect(waits({ event: 'time.heartbeat', action: 'command', on_battery: 'hold' })).toBe(true);
		expect(waits({ event: 'time.heartbeat', on_battery: 'hold' }, false)).toBe(true);
	});

	it('lets work on another computer run, unless it is set to wait', () => {
		const remote = (sub: Policy, startedByCue = false) =>
			cueWaitsForPower(sub, { saveBattery: true, elsewhere: true, startedByCue });
		expect(remote({ event: 'time.scheduled' })).toBe(false);
		expect(remote({ event: 'cli.trigger' }, true)).toBe(false);
		expect(remote({ event: 'time.scheduled', on_battery: 'hold' })).toBe(true);
	});

	it('never holds an event that must run when it fires, whatever is written', () => {
		expect(waits({ event: 'time.once', on_battery: 'hold' })).toBe(false);
		expect(waits({ event: 'plugin.event', on_battery: 'hold' })).toBe(false);
		// Held until power is back, it could never run on battery.
		expect(waits({ event: 'power.battery', on_battery: 'hold' })).toBe(false);
		expect(
			cueWaitsForPower({ event: 'power.battery' }, { saveBattery: true, startedByCue: true })
		).toBe(false);
	});

	it('covers agent work that a Cue run started by name, whatever its event', () => {
		const started = (sub: Policy, saveBattery = true) =>
			cueWaitsForPower(sub, { saveBattery, startedByCue: true });
		expect(started({ event: 'cli.trigger' })).toBe(true);
		expect(started({ event: 'file.changed' })).toBe(true);
		expect(started({ event: 'cli.trigger' }, false)).toBe(false);
		expect(started({ event: 'cli.trigger', on_battery: 'run' })).toBe(false);
		expect(started({ event: 'cli.trigger', action: 'command' })).toBe(false);
	});
});

describe('cueBatteryHoldItemKey', () => {
	const key = (type: CueEventType, payload: Record<string, unknown>, id = 'evt') =>
		cueBatteryHoldItemKey({ id, type, payload });

	it('makes every fire of a clock the same work', () => {
		expect(key('time.heartbeat', {}, 'a')).toBe(key('time.heartbeat', {}, 'b'));
	});

	it('keeps two pull requests apart, and two reports of one together', () => {
		const pr = (number: number, id: string) =>
			key('github.pull_request', { repo: 'octo/demo', number }, id);
		expect(pr(1, 'a')).not.toBe(pr(2, 'b'));
		expect(pr(1, 'a')).toBe(pr(1, 'c'));
	});

	it('makes two triggers one run only when they carry the same prompt', () => {
		const trigger = (cliPrompt?: string) =>
			key('cli.trigger', { manual: true, ...(cliPrompt ? { cliPrompt } : {}) }, `${Math.random()}`);
		expect(trigger()).toBe(trigger());
		expect(trigger('a')).toBe(trigger('a'));
		expect(trigger('a')).not.toBe(trigger('b'));
	});

	it('keeps events it knows nothing about apart', () => {
		expect(key('webhook.received', {}, 'a')).not.toBe(key('webhook.received', {}, 'b'));
	});
});

describe('on_battery', () => {
	it('reads only the two values, and writes "follow the setting" as no key', () => {
		expect(parseCueOnBattery('hold')).toBe('hold');
		expect(parseCueOnBattery('auto')).toBeNull();
		expect(parseCueOnBattery(true)).toBeNull();

		const record: Record<string, unknown> = { name: 'demo' };
		writeCueOnBatteryField(record, 'run');
		expect(record).toEqual({ name: 'demo', on_battery: 'run' });
		writeCueOnBatteryField(record, null);
		expect(record).toEqual({ name: 'demo' });
	});

	it('says how many fires became how many runs', () => {
		expect(describeCueBatteryWaiting({ fires: 3, runs: 1 })).toBe('1 run waiting (3 fires)');
		expect(describeCueBatteryWaiting({ fires: 2, runs: 2 })).toBe('2 runs waiting');
	});
});
