/**
 * A pool job that comes home on battery. The promise under test: work that can
 * run hours late waits for power even when a member offered to take it and then
 * did not, and every other task still runs here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ battery: true, hold: true, local: vi.fn() }));

vi.mock('../../../main/power-source', () => ({ isOnBattery: () => state.battery }));
vi.mock('../../../main/stores/getters', () => ({
	getSettingsStore: () => ({ get: () => state.hold }),
}));
vi.mock('../../../main/local-models/endpoint-service', () => ({
	chatWithLocalModelEndpoint: vi.fn(),
	getConfiguredLocalModelEndpoints: () => [],
}));
// Every member refused, so the pool hands the job back to this computer.
vi.mock('../../../main/local-models/pool/pool-router', () => ({
	poolMemberCanRun: async () => true,
	runOnPool: async (_request: unknown, runLocal: () => Promise<unknown>) => runLocal(),
}));
vi.mock('../../../main/local-models/server/server-endpoint', () => ({
	loadedModelServerTarget: async () => ({ endpoint: {}, apiKey: undefined }),
}));
vi.mock('../../../main/local-models/endpoint-client', () => ({ endpointChat: state.local }));

import { generateText } from '../../../main/local-models/text-gen';
import { QWEN3_1_7B_ID } from '../../../shared/local-models/model-catalog';

const run = (waitsForPower?: boolean) =>
	generateText({
		source: { type: 'endpoint', endpointId: 'maestro-pool', model: QWEN3_1_7B_ID },
		prompt: 'digest this',
		maxTokens: 8,
		waitsForPower,
	});

beforeEach(() => {
	Object.assign(state, { battery: true, hold: true });
	state.local.mockReset().mockResolvedValue({ content: 'from here', model: QWEN3_1_7B_ID });
});

describe('a pool job that comes home', () => {
	it('waits when it can run later and this computer is on battery', async () => {
		await expect(run(true)).rejects.toMatchObject({ code: 'held-on-battery' });
		expect(state.local).not.toHaveBeenCalled();
	});

	it.each([
		['it cannot run later', {}, undefined],
		['there is power again', { battery: false }, true],
		['the hold is off', { hold: false }, true],
	])('runs here when %s', async (_name, change, waitsForPower) => {
		Object.assign(state, change);
		await expect(run(waitsForPower)).resolves.toMatchObject({ text: 'from here' });
	});
});
