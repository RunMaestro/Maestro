/** Background model work waits only when it would drain this computer's own battery. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	battery: true,
	settings: new Map<string, unknown>(),
	endpoints: [] as unknown[],
	memberCanRun: vi.fn(async (_model: string) => false),
}));

vi.mock('../../../main/power-source', () => ({ isOnBattery: () => state.battery }));
vi.mock('../../../main/stores/getters', () => ({
	getSettingsStore: () => ({
		get: (key: string, fallback?: unknown) =>
			state.settings.has(key) ? state.settings.get(key) : fallback,
	}),
}));
vi.mock('../../../main/local-models/endpoint-service', () => ({
	getConfiguredLocalModelEndpoints: () => state.endpoints,
}));
vi.mock('../../../main/local-models/pool/pool-router', () => ({
	poolMemberCanRun: state.memberCanRun,
}));

import { isHeldOnBattery, isLocalWorkHeldOnBattery } from '../../../main/local-models/battery-hold';

const LOCAL = { type: 'local', modelId: 'm' } as const;
const on = (endpointId: string) => ({ type: 'endpoint', endpointId, model: 'm' }) as const;
const endpoint = (id: string, baseUrl: string) => ({
	id,
	name: id,
	kind: 'ollama',
	baseUrl,
	enabled: true,
});

beforeEach(() => {
	state.battery = true;
	state.settings.clear();
	state.endpoints = [
		endpoint('here', 'http://127.0.0.1:11434'),
		endpoint('desk', 'http://192.168.1.9:11434'),
	];
	state.memberCanRun.mockReset().mockResolvedValue(false);
});

describe('battery hold', () => {
	it('holds work that runs here, and nothing that runs on another computer', () => {
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('maestro-server'))).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('here'))).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('desk'))).toBe(false);
	});

	it('holds nothing on mains power or with the setting off', async () => {
		state.battery = false;
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(false);
		state.battery = true;
		state.settings.set('localModelsHoldOnBattery', false);
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(false);
		await expect(isHeldOnBattery(on('maestro-pool'))).resolves.toBe(false);
		expect(state.memberCanRun).not.toHaveBeenCalled();
	});

	it('lets pool work go while a member can take it', async () => {
		await expect(isHeldOnBattery(on('maestro-pool'))).resolves.toBe(true);
		state.memberCanRun.mockResolvedValue(true);
		await expect(isHeldOnBattery(on('maestro-pool'))).resolves.toBe(false);
	});
});
