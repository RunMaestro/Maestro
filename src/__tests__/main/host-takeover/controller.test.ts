import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	createTakeoverController,
	HOST_EXIT_TIMEOUT_MS,
	type TakeoverDeps,
} from '../../../main/host-takeover/controller';
import type { TakeoverView } from '../../../shared/hostTakeover';
import type { HostStopReply, HostWork } from '../../../shared/maestro-lib/client/host-control';

const work = (overrides: Partial<HostWork> = {}): HostWork => ({
	turns: 1,
	turnAgents: [{ agentId: 'a1', name: 'Alpha' }],
	runs: [],
	...overrides,
});
const refused = (current: HostWork): HostStopReply => ({
	stopping: false,
	reason: 'work-in-flight',
	work: current,
});

describe('taking over from a headless host', () => {
	let views: TakeoverView[];
	let current: HostWork;
	let gone: boolean;
	let reserved: boolean;
	let clock: number;
	/** Each sleep waits here until the test lets time pass. */
	let sleepers: Array<() => void>;
	let deps: TakeoverDeps;

	const idle = (): HostWork => ({ turns: 0, runs: [] });
	const busy = (): boolean => current.turns > 0 || current.runs.length > 0;
	const last = () => views[views.length - 1];
	const flush = async () => {
		for (let i = 0; i < 20; i += 1) await Promise.resolve();
	};
	const tick = async () => {
		for (const wake of sleepers.splice(0)) wake();
		await flush();
	};

	beforeEach(() => {
		views = [];
		current = work();
		gone = false;
		reserved = false;
		clock = 0;
		sleepers = [];
		deps = {
			requestStop: vi.fn(async ({ force }: { force?: boolean; hold?: boolean }) => {
				if (!force && busy()) return refused(current);
				gone = true;
				return { stopping: true } as const;
			}),
			requestStatus: vi.fn(async () => ({ uptimeMs: 60_000, clients: 2, work: current }) as never),
			tryClaim: () => gone,
			reserve: vi.fn(() => {
				reserved = true;
			}),
			unreserve: vi.fn(() => {
				reserved = false;
			}),
			show: (view) => views.push(view),
			open: vi.fn(),
			attach: vi.fn(),
			quit: vi.fn(),
			sleep: (ms) =>
				new Promise((resolve) => {
					sleepers.push(() => {
						clock += ms;
						resolve();
					});
				}),
			now: () => clock,
		};
	});

	it('takes an idle host over without a question, with the directory reserved', async () => {
		current = idle();
		createTakeoverController({ kind: 'host', pid: 7 }, deps).start();
		await flush();
		expect(new Set(views.map((view) => view.phase))).toEqual(new Set(['taking-over']));
		expect(deps.open).toHaveBeenCalledTimes(1);
		expect(reserved).toBe(true);
	});

	it('asks about a busy host, holding nothing back until the person decides', async () => {
		createTakeoverController({ kind: 'host', pid: 7 }, deps).start();
		await flush();
		expect(last()).toMatchObject({
			phase: 'choose',
			about: 'Headless host, up 1m 0s, 1 client connected',
			rows: [{ label: 'Alpha', detail: 'Chat turn' }],
		});
		expect(deps.requestStop).toHaveBeenCalledTimes(1);
		expect(deps.requestStop).toHaveBeenCalledWith({});
		expect(reserved).toBe(false);
	});

	it('opens beside a busy host without stopping it or keeping its directory', async () => {
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		controller.act('attach');
		await flush();
		expect(deps.attach).toHaveBeenCalledTimes(1);
		expect(deps.open).not.toHaveBeenCalled();
		// The one question asked at the start, never a stop or a hold.
		expect(deps.requestStop).toHaveBeenCalledTimes(1);
		expect(gone).toBe(false);
		expect(reserved).toBe(false);
	});

	it('waits with new work held back, then opens by itself', async () => {
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		controller.act('when-finished');
		await flush();
		expect(deps.requestStop).toHaveBeenLastCalledWith({ hold: true });
		expect(last()).toMatchObject({ phase: 'waiting', rows: [{ key: 'turn:a1' }] });

		current = work({ turns: 0, turnAgents: [], runs: [], cueRuns: 1 });
		(deps.requestStop as ReturnType<typeof vi.fn>).mockResolvedValueOnce(refused(current));
		await tick();
		expect(last()).toMatchObject({
			phase: 'waiting',
			rows: [
				{ key: 'turn:a1', done: true },
				{ key: 'cue', detail: '1 run' },
			],
		});
		expect(deps.open).not.toHaveBeenCalled();

		current = idle();
		await tick();
		expect(deps.open).toHaveBeenCalledTimes(1);
	});

	it('stops asking when the person goes back, and gives the reservation up', async () => {
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		controller.act('when-finished');
		await flush();
		controller.act('back');
		await flush();
		const asked = (deps.requestStop as ReturnType<typeof vi.fn>).mock.calls.length;
		await tick();
		await tick();
		expect(deps.requestStop).toHaveBeenCalledTimes(asked);
		expect(last().phase).toBe('choose');
		expect(reserved).toBe(false);
	});

	it('forces the stop only when told to', async () => {
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		controller.act('now');
		await flush();
		expect(deps.requestStop).toHaveBeenLastCalledWith({ force: true });
		expect(deps.open).toHaveBeenCalledTimes(1);
	});

	it('says so when the host agreed but does not go, and can be tried again', async () => {
		current = idle();
		deps.tryClaim = () => gone && clock > HOST_EXIT_TIMEOUT_MS + 1_000;
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		while (last().phase === 'taking-over') await tick();
		expect(last()).toMatchObject({ phase: 'failed' });
		clock += 2_000;
		controller.act('retry');
		await flush();
		expect(deps.open).toHaveBeenCalledTimes(1);
	});

	it('leaves the host alone when the person leaves', async () => {
		const controller = createTakeoverController({ kind: 'host', pid: 7 }, deps);
		controller.start();
		await flush();
		controller.act('quit');
		await tick();
		expect(deps.quit).toHaveBeenCalledTimes(1);
		expect(deps.open).not.toHaveBeenCalled();
		expect(reserved).toBe(false);
	});

	it('never asks a TUI, and opens once it is gone', async () => {
		const controller = createTakeoverController({ kind: 'tui', pid: 9, computer: 'mac' }, deps);
		controller.start();
		controller.act('now');
		await flush();
		expect(last()).toEqual({ phase: 'tui', pid: 9, computer: 'mac' });
		expect(deps.requestStop).not.toHaveBeenCalled();
		gone = true;
		await tick();
		expect(deps.open).toHaveBeenCalledTimes(1);
	});
});
