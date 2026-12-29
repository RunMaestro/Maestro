/** Background model work waits only when it would drain this computer's own battery. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
	battery: true,
	settings: new Map<string, unknown>(),
	endpoints: [] as unknown[],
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
import { isLocalWorkHeldOnBattery } from '../../../main/local-models/battery-hold';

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
		{ ...endpoint('proxy', 'http://127.0.0.1:9000'), forwardsToCloud: true },
	];
});

describe('battery hold', () => {
	it('holds work that runs here, and nothing that runs on another computer', () => {
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('maestro-server'))).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('here'))).toBe(true);
		expect(isLocalWorkHeldOnBattery(on('desk'))).toBe(false);
		// Its models run in a cloud, so the work costs this battery nothing.
		expect(isLocalWorkHeldOnBattery(on('proxy'))).toBe(false);
	});

	it('holds nothing on mains power or with the setting off', () => {
		state.battery = false;
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(false);
		state.battery = true;
		state.settings.set('localModelsHoldOnBattery', false);
		expect(isLocalWorkHeldOnBattery(LOCAL)).toBe(false);
	});
});
