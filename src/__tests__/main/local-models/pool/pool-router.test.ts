/**
 * Where a pool job runs. The promises under test: a plugged-in computer runs its
 * own work, a member that refuses sends the job to the next one, a different
 * model or the cloud is never tried, and a cancelled job is called off there too.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	battery: false,
	members: [] as string[],
	installed: new Set<string>(),
	clients: new Map<string, unknown>(),
	/** Fires when the SSH remote of the member in use moves. */
	moved: new AbortController(),
}));

vi.mock('../../../../main/power-source', () => ({ isOnBattery: () => state.battery }));
vi.mock('../../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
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
	getPoolReport,
	listPoolModels,
	poolMemberCanRun,
	poolModelReadiness,
	resetPoolOffersForTests,
	runOnPool,
} from '../../../../main/local-models/pool/pool-router';
import { poolModel } from '../../../../main/local-models/pool/pool-models';
import { QWEN3_1_7B_ID } from '../../../../shared/local-models/model-catalog';

const MODEL = poolModel(QWEN3_1_7B_ID)!;
const WORK = { model: MODEL.id, prompt: 'name this tab', maxTokens: 16, temperature: 0 };

/** Put a machine in the pool that offers the model, with any part of its answer changed. */
function member(
	id: string,
	{ offer = {}, reply = { ok: true, text: `from ${id}` } as unknown } = {}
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
		generate: vi.fn(
			async (_job: { jobId: string }): Promise<unknown> => ({ ok: true, value: reply })
		),
		cancel: vi.fn(async () => ({ ok: true, value: {} })),
	};
	state.clients.set(id, { inference });
	return inference;
}

function pool(...members: string[]): void {
	state.members = members;
}

const runLocal = vi.fn(async () => ({ text: 'from here' }));

beforeEach(() => {
	state.battery = false;
	state.members = [];
	state.installed.clear();
	state.clients.clear();
	state.moved = new AbortController();
	runLocal.mockClear();
	resetPoolOffersForTests();
});

describe('runOnPool', () => {
	it('runs here, asking nobody, while this computer is plugged in and has the model', async () => {
		state.installed.add(MODEL.id);
		const a = member('a');
		pool('a');
		await expect(runOnPool(WORK, runLocal)).resolves.toEqual({ text: 'from here' });
		expect(a.offer).not.toHaveBeenCalled();
	});

	it('leans on a plugged-in member while on battery', async () => {
		state.battery = true;
		state.installed.add(MODEL.id);
		const a = member('a');
		pool('a');
		await expect(runOnPool(WORK, runLocal)).resolves.toEqual({ text: 'from a' });
		expect(runLocal).not.toHaveBeenCalled();
		expect(a.generate).toHaveBeenCalledWith(
			expect.objectContaining({ ...WORK, digest: MODEL.digest, jobId: expect.any(String) }),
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
		await expect(runOnPool(WORK, runLocal)).resolves.toEqual({ text: 'from b' });
		expect(a.generate).toHaveBeenCalledOnce();
		expect(b.generate).toHaveBeenCalledOnce();

		b.generate.mockResolvedValue({ ok: false, error: { code: 'timeout', message: 'No answer.' } });
		await expect(runOnPool(WORK, runLocal)).resolves.toEqual({ text: 'from here' });
		// It may still be working, so it is told to stop before the job runs again.
		expect(b.cancel).toHaveBeenCalledWith(b.generate.mock.calls[1][0].jobId);
	});

	it('fails with every reason when nobody can run it, and tries nothing else', async () => {
		member('a', { offer: { onBattery: true } });
		member('b', { offer: { models: [{ id: MODEL.id, digest: 'another build', loaded: true }] } });
		pool('a', 'b', 'c');
		await expect(runOnPool(WORK, runLocal)).rejects.toMatchObject({
			kind: 'network',
			message: expect.stringMatching(
				/A is on battery, B does not have .+ and C is not connected\.$/
			),
		});
		expect(runLocal).not.toHaveBeenCalled();
	});

	it('refuses a model outside the catalog before asking anyone', async () => {
		const a = member('a');
		pool('a');
		await expect(runOnPool({ ...WORK, model: 'gpt-x' }, runLocal)).rejects.toMatchObject({
			kind: 'invalid',
		});
		expect(a.offer).not.toHaveBeenCalled();
	});

	it('calls the job off on the member when the caller cancels, and does not retry it', async () => {
		const a = member('a');
		const b = member('b');
		const controller = new AbortController();
		a.generate.mockImplementation(async () => {
			controller.abort();
			return new Promise(() => {});
		});
		pool('a', 'b');
		await expect(runOnPool({ ...WORK, signal: controller.signal }, runLocal)).rejects.toMatchObject(
			{ code: 'cancelled' }
		);
		expect(a.cancel).toHaveBeenCalledOnce();
		expect(b.generate).not.toHaveBeenCalled();
	});
});

describe('a member whose SSH remote moves', () => {
	it('is told to stop the job it already has', async () => {
		const a = member('a');
		a.generate.mockImplementation(async () => {
			state.moved.abort();
			return new Promise(() => {});
		});
		pool('a');
		await expect(runOnPool(WORK, runLocal)).rejects.toThrow();
		expect(a.cancel).toHaveBeenCalledWith(a.generate.mock.calls[0][0].jobId);
	});
});

describe('what the pool can do', () => {
	it('knows whether a member can take background work now', async () => {
		member('a', { offer: { busy: true } });
		pool('a');
		await expect(poolMemberCanRun(MODEL.id)).resolves.toBe(false);
		resetPoolOffersForTests();
		member('a');
		await expect(poolMemberCanRun(MODEL.id)).resolves.toBe(true);
	});

	it('is ready while a sharing member holds the model, busy or not', async () => {
		member('a', { offer: { busy: true } });
		pool('a');
		await expect(poolModelReadiness(MODEL.id)).resolves.toMatchObject({ ok: true });
		resetPoolOffersForTests();
		state.clients.clear();
		await expect(poolModelReadiness(MODEL.id)).resolves.toMatchObject({ ok: false, known: true });
		await expect(poolModelReadiness('gpt-x')).resolves.toMatchObject({ ok: false, known: false });
	});

	it('lists models from here and from members, and reports each member', async () => {
		member('a');
		state.clients.set('old', {
			inference: {
				offer: async () => ({ ok: false, error: { code: 'unsupported', message: 'x' } }),
			},
		});
		pool('a', 'old', 'gone');
		await expect(listPoolModels()).resolves.toEqual({ ok: true, models: [{ id: MODEL.id }] });

		const report = await getPoolReport(1);
		expect(report).toMatchObject({ share: false, holdOnBattery: true, jobs: 1 });
		expect(report.members.map(({ name, state: s, detail }) => [name, s, detail])).toEqual([
			['A', 'ready', undefined],
			['OLD', 'unsupported', undefined],
			['GONE', 'offline', 'ssh: no route to host'],
		]);
		expect(report.models).toEqual([
			{ id: MODEL.id, name: MODEL.name, here: false, members: ['A'] },
		]);
	});
});
