/**
 * The battery hold: when it starts and ends, one run per held subscription, the
 * spread on release, and what survives a restart. The power source is the real
 * module over a fake monitor.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CueBatteryHoldRecord } from '../../../main/cue/cue-db';

const rows = new Map<string, CueBatteryHoldRecord>();
const rowKey = (r: Pick<CueBatteryHoldRecord, 'sessionId' | 'subscriptionName' | 'itemKey'>) =>
	[r.sessionId, r.subscriptionName, r.itemKey].join('|');
vi.mock('../../../main/cue/cue-db', () => ({
	getBatteryHolds: () => [...rows.values()],
	safePersistBatteryHold: (row: CueBatteryHoldRecord) => rows.set(rowKey(row), row),
	safeRemoveBatteryHold: (row: CueBatteryHoldRecord) => rows.delete(rowKey(row)),
}));

import {
	CUE_BATTERY_RELEASE_STAGGER_MS,
	createCueBatteryHold,
	type CueBatteryHold,
	type CueHoldableDispatch,
	type CueWiredSubscription,
} from '../../../main/cue/cue-battery-hold';
import { CUE_BATTERY_SETTLE_MS } from '../../../main/cue/cue-power-monitor';
import { installPowerSource, resetPowerSourceForTests } from '../../../main/power-source';
import type { CueSubscription } from '../../../shared/cue';
import { createEvent, makeSub } from './cue-test-helpers';

let battery = false;
let fire: Record<string, () => void> = {};
let saveBattery = true;
let wired: CueWiredSubscription[] = [];
let loaded = true;
let queueRoom = true;
let queueSize = 512;
let overflowed: string[] = [];
let deletedAgents: string[] = [];
/** Agents whose work runs on another computer. */
let elsewhere: string[] = [];
/** Set to make a released run wait for its gate. */
let checks: Promise<void> | null = null;
let dispatched: CueHoldableDispatch[] = [];
let logs: Array<{ type?: string }> = [];
let service: CueBatteryHold;

function make(): CueBatteryHold {
	return createCueBatteryHold({
		isSaveBatteryOn: () => saveBattery,
		getWiredSubscriptions: () => wired,
		isSessionLoaded: () => loaded,
		runsElsewhere: (id) => elsewhere.includes(id),
		getSessionName: () => 'Demo agent',
		hasQueueRoom: () => queueRoom,
		getQueueSize: () => queueSize,
		onOverflow: (row) => overflowed.push(row.itemKey),
		agentExists: (id) => !deletedAgents.includes(id),
		dispatch: (held, release) => {
			dispatched.push(held);
			if (checks) release.waitFor(checks);
		},
		onLog: (_level, _message, data) => logs.push((data ?? {}) as { type?: string }),
	});
}

function heartbeat(name: string, overrides: Partial<CueSubscription> = {}): CueSubscription {
	const subscription = makeSub({ name, event: 'time.heartbeat', ...overrides });
	wired.push({ sessionId: 'session-1', subscription });
	return subscription;
}

function send(subscription: CueSubscription, payload: Record<string, unknown> = {}): boolean {
	return service.hold({
		sessionId: 'session-1',
		subscription,
		event: createEvent({ id: `evt-${Math.random()}`, type: subscription.event, payload }),
		sourceSessionName: 'Demo agent',
	});
}

async function setPower(onBattery: boolean): Promise<void> {
	battery = onBattery;
	fire[onBattery ? 'on-battery' : 'on-ac']();
	await vi.advanceTimersByTimeAsync(0);
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const notices = () =>
	logs.map((l) => l.type).filter((t) => t === 'batteryHoldStarted' || t === 'batteryHoldEnded');

beforeEach(() => {
	vi.useFakeTimers();
	rows.clear();
	battery = false;
	fire = {};
	saveBattery = true;
	wired = [];
	loaded = true;
	queueRoom = true;
	queueSize = 512;
	overflowed = [];
	deletedAgents = [];
	elsewhere = [];
	checks = null;
	dispatched = [];
	logs = [];
	resetPowerSourceForTests();
	installPowerSource({
		isOnBatteryPower: () => battery,
		on: (event, listener) => (fire[event] = listener),
	});
	service = make();
	service.start();
});

afterEach(() => {
	service.stop();
	resetPowerSourceForTests();
	vi.useRealTimers();
});

describe('settling on battery', () => {
	it('holds nothing for a cable that is back within the settle time', async () => {
		const sub = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS - 1_000);
		expect(send(sub)).toBe(false);
		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS * 2);
		expect(send(sub)).toBe(false);
		expect(notices()).toEqual([]);
	});

	it('holds once battery has lasted, and says so once', async () => {
		const sub = heartbeat('beat');
		heartbeat('other');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(send(sub)).toBe(true);
		await pass(10 * 60_000);
		expect(notices()).toEqual(['batteryHoldStarted']);
	});

	it('counts a change that happened during sleep as already settled', async () => {
		const sub = heartbeat('beat');
		battery = true;
		vi.setSystemTime(Date.now() + 60 * 60_000);
		expect(send(sub)).toBe(true);
	});

	it('does nothing on a computer with no battery', async () => {
		const sub = heartbeat('beat', { on_battery: 'hold' });
		await pass(CUE_BATTERY_SETTLE_MS * 3);
		expect(send(sub)).toBe(false);
		expect(service.getStatus()).toMatchObject({ onBattery: false, waiting: [] });
		expect(notices()).toEqual([]);
	});
});

describe('release', () => {
	async function onSettledBattery(): Promise<void> {
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
	}

	it('runs a subscription once however many fires it missed', async () => {
		const sub = heartbeat('beat');
		await onSettledBattery();
		for (let i = 0; i < 8; i++) expect(send(sub)).toBe(true);
		expect(service.getStatus().waiting).toMatchObject([{ fires: 8, runs: 1 }]);

		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS - 1_000);
		expect(dispatched).toHaveLength(0);
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(1);
		expect(dispatched[0].event.payload.heldOnBattery).toMatchObject({ fires: 8 });
		expect(service.getStatus().waiting).toEqual([]);
		expect(rows.size).toBe(0);
		expect(notices()).toEqual(['batteryHoldStarted', 'batteryHoldEnded']);
	});

	it('releases what a Cue run triggered with the prompt it was given, past its filter', async () => {
		const sub = heartbeat('report', { event: 'cli.trigger', filter: { repo: 'octo/demo' } });
		await onSettledBattery();
		const triggered = {
			sessionId: 'session-1',
			subscription: sub,
			event: createEvent({
				id: 'evt-triggered',
				type: 'cli.trigger',
				payload: { manual: true, cliPrompt: 'Week 12', startedByCue: { runId: 'run-1' } },
			}),
			sourceSessionName: 'Demo agent',
			promptOverride: 'Week 12',
		};
		expect(service.hold(triggered)).toBe(true);
		expect(service.isWaiting('evt-triggered')).toBe(true);
		expect(service.isWaiting('evt-other')).toBe(false);
		expect(service.getStatus()).toMatchObject({ subscriptions: 1, waiting: [{ runs: 1 }] });

		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched).toMatchObject([{ promptOverride: 'Week 12' }]);
		expect(service.isWaiting('evt-triggered')).toBe(false);
	});

	it('keeps every pull request, because the poller reports each only once', async () => {
		const sub = heartbeat('prs', { event: 'github.pull_request' });
		await onSettledBattery();
		send(sub, { repo: 'octo/demo', number: 1 });
		send(sub, { repo: 'octo/demo', number: 2 });
		expect(service.getStatus().waiting).toMatchObject([{ fires: 2, runs: 2 }]);
		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched.map((d) => d.event.payload.number)).toEqual([1, 2]);
	});

	it('applies the filter and the repo as they are now, not as they were when held', async () => {
		const sub = heartbeat('prs', { event: 'github.pull_request', repo: 'octo/demo' });
		await onSettledBattery();
		send(sub, { repo: 'octo/demo', number: 1, author: 'stranger' });
		send(sub, { repo: 'octo/demo', number: 2, author: 'maintainer' });
		send(sub, { repo: 'octo/old', number: 3, author: 'maintainer' });
		wired = [
			{ sessionId: 'session-1', subscription: { ...sub, filter: { author: 'maintainer' } } },
		];
		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched.map((d) => d.event.payload.number)).toEqual([2]);
		expect(rows.size).toBe(0);
	});

	it('keeps no more GitHub items than the queue size, and never drops a clock run for one', async () => {
		queueSize = 2;
		const beat = heartbeat('beat');
		const prs = heartbeat('prs', { event: 'github.pull_request' });
		await onSettledBattery();
		send(beat);
		for (const number of [1, 2, 3]) {
			await pass(1_000);
			send(prs, { repo: 'octo/demo', number });
		}
		expect(overflowed).toHaveLength(1);
		expect(rows.size).toBe(3);
		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched.map((d) => d.event.payload.number)).toEqual([undefined, 2, 3]);
	});

	it('spreads the runs, oldest first, and waits for a full queue', async () => {
		const names = ['a', 'b', 'c'];
		const subs = names.map((name) => heartbeat(name));
		await onSettledBattery();
		for (const sub of subs) {
			send(sub);
			await pass(1_000);
		}
		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(dispatched.map((d) => d.subscription.name)).toEqual(['a']);
		await pass(CUE_BATTERY_RELEASE_STAGGER_MS);
		expect(dispatched.map((d) => d.subscription.name)).toEqual(['a', 'b']);
		queueRoom = false;
		await pass(CUE_BATTERY_RELEASE_STAGGER_MS * 4);
		expect(dispatched).toHaveLength(2);
		queueRoom = true;
		await pass(60_000);
		expect(dispatched.map((d) => d.subscription.name)).toEqual(names);
	});

	it('starts nothing more when the cable comes out again', async () => {
		const subs = ['a', 'b'].map((name) => heartbeat(name));
		await onSettledBattery();
		subs.forEach((sub) => send(sub));
		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(dispatched).toHaveLength(1);
		await setPower(true);
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(1);
		expect(service.getStatus().waiting).toHaveLength(1);
	});

	it('releases on battery when the setting is switched off', async () => {
		const sub = heartbeat('beat');
		await onSettledBattery();
		send(sub);
		saveBattery = false;
		await pass(2 * 60_000);
		expect(dispatched).toHaveLength(1);
	});

	it('drops held work whose subscription is gone', async () => {
		const sub = heartbeat('beat');
		await onSettledBattery();
		send(sub);
		wired = [];
		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(0);
		expect(rows.size).toBe(0);
	});

	it('lets a live fire on power do the work of the held run', async () => {
		const sub = heartbeat('beat');
		await onSettledBattery();
		send(sub);
		loaded = false;
		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(send(sub)).toBe(false);
		loaded = true;
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(0);
	});
});

describe('an agent on another computer', () => {
	it('keeps running, unless its subscription is set to wait', async () => {
		elsewhere = ['session-1'];
		const beat = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		expect(send(beat)).toBe(false);
		expect(service.getStatus().subscriptions).toBe(0);
		expect(notices()).toEqual([]);

		expect(send(heartbeat('heavy', { on_battery: 'hold' }))).toBe(true);
		expect(service.getStatus().subscriptions).toBe(1);
	});
});

describe('an engine that cannot read the power source', () => {
	it('leaves what the desktop saved alone, and the desktop still starts it', async () => {
		const beat = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		send(beat);
		service.stop();
		const saved = [...rows.values()];

		resetPowerSourceForTests();
		service = make();
		service.start();
		await pass(10 * 60_000);
		expect(send(beat)).toBe(false);
		service.clearSession('session-1');
		expect([...rows.values()]).toEqual(saved);
		expect(dispatched).toEqual([]);
		service.stop();

		battery = false;
		installPowerSource({
			isOnBatteryPower: () => battery,
			on: (event, listener) => (fire[event] = listener),
		});
		service = make();
		service.start();
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(1);
		expect(rows.size).toBe(0);
	});
});

describe('restart', () => {
	it('keeps held work, does not announce it twice, and runs it on power', async () => {
		const sub = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		send(sub);
		service.stop();

		loaded = false;
		service = make();
		service.start();
		await pass(5 * 60_000);
		loaded = true;
		expect(service.getStatus().waiting).toMatchObject([{ subscriptionName: 'beat', fires: 1 }]);
		await pass(5 * 60_000);
		expect(notices()).toEqual(['batteryHoldStarted']);
		expect(dispatched).toHaveLength(0);

		await setPower(false);
		await pass(10 * 60_000);
		expect(dispatched).toHaveLength(1);
	});

	it('keeps a released run saved until its gate answers', async () => {
		const sub = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		send(sub);
		let answer = () => {};
		checks = new Promise<void>((resolve) => (answer = resolve));
		await setPower(false);
		await pass(CUE_BATTERY_SETTLE_MS + 60_000);
		expect(dispatched).toHaveLength(1);
		expect(service.getStatus().waiting).toEqual([]);
		expect(rows.size).toBe(1);

		// Cue stops before the gate answers, so the next start runs it.
		service.stop();
		answer();
		await pass(0);
		expect(rows.size).toBe(1);
		checks = null;
		service = make();
		service.start();
		await pass(5 * 60_000);
		expect(dispatched).toHaveLength(2);
		expect(rows.size).toBe(0);
	});

	it('drops the work of an agent deleted while Cue was off', async () => {
		const sub = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		send(sub);
		service.stop();
		deletedAgents = ['session-1'];
		loaded = false;
		service = make();
		service.start();
		await setPower(false);
		await pass(5 * 60_000);
		expect(dispatched).toHaveLength(0);
		expect(rows.size).toBe(0);
	});

	it('forgets an agent that is removed', async () => {
		const sub = heartbeat('beat');
		await setPower(true);
		await pass(CUE_BATTERY_SETTLE_MS);
		send(sub);
		service.clearSession('session-1');
		expect(rows.size).toBe(0);
		expect(service.getStatus().waiting).toEqual([]);
	});
});
