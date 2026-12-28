/**
 * Where a local model runs. The promises under test: a plugged-in computer runs
 * its own work, a member that refuses sends the job to the next one, a different
 * model or the cloud is never tried, work that can wait is held rather than run on
 * battery, and a cancelled job is called off on the member too.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	battery: false,
	hold: true,
	members: [] as string[],
	installed: new Set<string>(),
	clients: new Map<string, unknown>(),
	/** Fires when the SSH remote of the member in use moves. */
	moved: new AbortController(),
}));

vi.mock('../../../../main/power-source', () => ({ isOnBattery: () => state.battery }));
vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: () => state.hold }),
	getSshRemoteById: (id: string) => ({ id, name: id.toUpperCase() }),
}));
vi.mock('../../../../main/utils/logger', () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../main/local-models/pool/pool-settings', () => ({
	readPoolSettings: async () => ({ share: false, members: state.members }),
}));
vi.mock('../../../../main/local-models/model-store', () => ({
	isInstalled: async (id: string) => state.installed.has(id),
}));
vi.mock('../../../../main/local-models/pool/pool-connections', () => ({
	closePoolConnections: vi.fn(),
	withPoolClient: async (
		remoteId: string,
		work: (client: unknown, moved: AbortSignal) => Promise<unknown>
	) => {
		const client = state.clients.get(remoteId);
		if (!client) throw new Error('ssh: no route to host');
		return work(client, state.moved.signal);
	},
}));

import {
	canRunLocalModel,
	getPoolReport,
	isHeldOnBattery,
	poolModelHolders,
	resetPoolOffersForTests,
	runLocalInference,
	type LocalInference,
} from '../../../../main/local-models/pool/pool-router';
import { poolModel } from '../../../../main/local-models/pool/pool-models';
import { QWEN3_1_7B_ID } from '../../../../shared/local-models/model-catalog';

const MODEL = poolModel(QWEN3_1_7B_ID)!;
const LOCAL = { type: 'local', modelId: MODEL.id } as const;
const WORK = { kind: 'text-gen', prompt: 'name this tab', maxTokens: 16, temperature: 0 } as const;

/** Put a machine in the pool that offers the model, with any part of its answer changed. */
function member(
	id: string,
	{
		offer = {},
		reply = { ok: true, output: { kind: 'text-gen', text: `from ${id}` } } as unknown,
	} = {}
) {
	const inference = {
		offer: vi.fn(async () => ({
			ok: true,
			value: {
				sharing: true,
				onBattery: false,
				busy: false,
				models: [{ id: MODEL.id, digest: MODEL.digest, loaded: false }],
				...offer,
			},
		})),
		run: vi.fn(async (_job: { jobId: string }): Promise<unknown> => ({ ok: true, value: reply })),
		cancel: vi.fn(async () => ({ ok: true, value: {} })),
	};
	state.clients.set(id, { inference });
	return inference;
}

function pool(...members: string[]): void {
	state.members = members;
}

const runHere = vi.fn(async () => 'from here');
const onMember = vi.fn();
const run = (change: Partial<LocalInference<string>> = {}) =>
	runLocalInference<string>({
		modelId: MODEL.id,
		consumerId: 'test',
		runHere,
		work: () => WORK,
		read: (output) => (output.kind === 'text-gen' ? output.text : null),
		onMember,
		...change,
	});

beforeEach(() => {
	state.battery = false;
	state.hold = true;
	state.members = [];
	state.installed.clear();
	state.clients.clear();
	state.moved = new AbortController();
	runHere.mockClear();
	onMember.mockClear();
	resetPoolOffersForTests();
});

describe('runLocalInference', () => {
	it('runs here, asking nobody, while this computer is plugged in and has the model', async () => {
		state.installed.add(MODEL.id);
		const a = member('a');
		pool('a');
		await expect(run()).resolves.toBe('from here');
		expect(a.offer).not.toHaveBeenCalled();
		expect(onMember).not.toHaveBeenCalled();
	});

	it('leaves everything to this computer while the pool has no member', async () => {
		state.battery = true;
		await expect(run()).resolves.toBe('from here');
	});

	it('leans on a plugged-in member while on battery', async () => {
		state.battery = true;
		state.installed.add(MODEL.id);
		const a = member('a');
		pool('a');
		await expect(run()).resolves.toBe('from a');
		expect(runHere).not.toHaveBeenCalled();
		expect(onMember).toHaveBeenCalledWith('A');
		expect(a.run).toHaveBeenCalledWith(
			{ model: MODEL.id, digest: MODEL.digest, work: WORK, jobId: expect.any(String) },
			expect.anything()
		);
	});

	it('goes to the next member when one refuses, and home when none is left', async () => {
		state.battery = true;
		state.installed.add(MODEL.id);
		const a = member('a', {
			reply: { ok: false, refusal: 'on-battery', message: 'It is on battery.' },
		});
		const b = member('b');
		pool('a', 'b');
		await expect(run()).resolves.toBe('from b');
		expect(a.run).toHaveBeenCalledOnce();
		expect(b.run).toHaveBeenCalledOnce();
		// Its offer did not hold, so only that member is asked again.
		b.run.mockResolvedValue({ ok: false, error: { code: 'timeout', message: 'No answer.' } });
		await expect(run()).resolves.toBe('from here');
		expect(a.offer).toHaveBeenCalledTimes(2);
		expect(b.offer).toHaveBeenCalledOnce();
		// It may still be working, so it is told to stop before the job runs again.
		expect(b.cancel).toHaveBeenCalledWith(b.run.mock.calls[1][0].jobId);
	});

	it('takes no answer to another kind of call', async () => {
		member('a', { reply: { ok: true, output: { kind: 'stt', text: 'not this' } } });
		pool('a');
		await expect(run()).rejects.toMatchObject({ code: 'generation-failed' });
	});

	it('does not wait long for a computer that is asleep when it can run here', async () => {
		vi.useFakeTimers();
		try {
			state.battery = true;
			state.installed.add(MODEL.id);
			member('a').offer.mockReturnValue(new Promise(() => {}));
			pool('a');
			const running = run();
			await vi.advanceTimersByTimeAsync(1_000);
			await expect(running).resolves.toBe('from here');
		} finally {
			vi.useRealTimers();
		}
	});

	it('fails with every reason when nobody can run it, and tries nothing else', async () => {
		member('a', { offer: { onBattery: true } });
		member('b', { offer: { models: [{ id: MODEL.id, digest: 'another build', loaded: true }] } });
		pool('a', 'b', 'c');
		await expect(run()).rejects.toMatchObject({
			code: 'model-not-installed',
			message: expect.stringMatching(
				/A is on battery, B does not have .+ and C is not connected\.$/
			),
		});
		expect(runHere).not.toHaveBeenCalled();
	});

	it('leaves a model outside the catalog to this computer', async () => {
		const a = member('a');
		pool('a');
		await expect(run({ modelId: 'gpt-x' })).resolves.toBe('from here');
		expect(a.offer).not.toHaveBeenCalled();
	});

	it('calls the job off on the member when the caller cancels, and does not retry it', async () => {
		const a = member('a');
		const b = member('b');
		const controller = new AbortController();
		a.run.mockImplementation(async () => {
			controller.abort();
			return new Promise(() => {});
		});
		pool('a', 'b');
		await expect(run({ signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
		expect(a.cancel).toHaveBeenCalledOnce();
		expect(b.run).not.toHaveBeenCalled();
	});
});

describe('work no member took, on battery', () => {
	beforeEach(() => {
		state.battery = true;
		state.installed.add(MODEL.id);
		member('a', { reply: { ok: false, refusal: 'busy', message: 'It is busy.' } });
		pool('a');
	});

	it('waits when it can run later', async () => {
		await expect(run({ waitsForPower: true })).rejects.toMatchObject({ code: 'held-on-battery' });
		expect(runHere).not.toHaveBeenCalled();
	});

	it('runs here when it cannot wait, or when the hold is off', async () => {
		await expect(run()).resolves.toBe('from here');
		state.hold = false;
		await expect(run({ waitsForPower: true })).resolves.toBe('from here');
	});
});

describe('a member whose SSH remote moves', () => {
	it('is told to stop the job it already has', async () => {
		const a = member('a');
		a.run.mockImplementation(async () => {
			state.moved.abort();
			return new Promise(() => {});
		});
		pool('a');
		await expect(run()).rejects.toThrow();
		expect(a.cancel).toHaveBeenCalledWith(a.run.mock.calls[0][0].jobId);
	});
});

describe('what the pool can do', () => {
	it('holds background work only while it would drain this battery', async () => {
		await expect(isHeldOnBattery(LOCAL)).resolves.toBe(false);
		state.battery = true;
		member('a', { offer: { busy: true } });
		pool('a');
		await expect(isHeldOnBattery(LOCAL)).resolves.toBe(true);
		resetPoolOffersForTests();
		member('a');
		await expect(isHeldOnBattery(LOCAL)).resolves.toBe(false);
	});

	it('names the members that hold a model, busy or not, and leaves out one on battery', async () => {
		member('a', { offer: { busy: true } });
		member('b', { offer: { onBattery: true } });
		pool('a', 'b', 'gone');
		await expect(poolModelHolders(MODEL.id)).resolves.toEqual(['A']);
		await expect(poolModelHolders('gpt-x')).resolves.toEqual([]);
	});

	it('counts a model as runnable when it is here or on a member', async () => {
		await expect(canRunLocalModel(MODEL.id)).resolves.toBe(false);
		member('a');
		pool('a');
		await expect(canRunLocalModel(MODEL.id)).resolves.toBe(true);
		state.members = [];
		state.installed.add(MODEL.id);
		await expect(canRunLocalModel(MODEL.id)).resolves.toBe(true);
	});

	it('reports each member, and every model someone can run', async () => {
		member('a');
		state.clients.set('old', {
			inference: {
				offer: async () => ({ ok: false, error: { code: 'unsupported', message: 'x' } }),
			},
		});
		pool('a', 'old', 'gone');

		const report = await getPoolReport(1);
		expect(report).toMatchObject({ share: false, holdOnBattery: true, jobs: 1 });
		expect(report.members.map(({ name, state: s, detail }) => [name, s, detail])).toEqual([
			['A', 'ready', undefined],
			['OLD', 'unsupported', undefined],
			['GONE', 'offline', 'ssh: no route to host'],
		]);
		expect(report.models).toEqual([
			{ id: MODEL.id, name: MODEL.name, kind: 'text-gen', here: false, members: ['A'] },
		]);
	});
});
