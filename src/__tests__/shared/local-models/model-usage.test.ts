/**
 * Tests for the model usage rules that need no database: which source a stored
 * row belongs to, what a source is called, and whether it is on this machine.
 */

import { describe, it, expect } from 'vitest';
import type { LocalModelEndpoint } from '../../../shared/local-models/endpoints';
import {
	MODEL_USAGE_SOURCE_KIND_LABELS,
	MODEL_USAGE_SOURCE_KINDS,
	describeModelUsageLocationSplit,
	describeModelUsageRequestSplit,
	describeModelUsageSource,
	isModelUsageEmpty,
	modelUsageEndpointSource,
	modelUsageLocation,
	modelUsageOnDeviceShare,
	modelUsageProviderSource,
	modelUsageRunSource,
	modelUsageRunsHere,
	modelUsageSourceLatency,
	type ModelUsage,
	type ModelUsageTotals,
} from '../../../shared/local-models/model-usage';
import { emptyPercentiles } from '../../../shared/percentiles';
import { LOCAL_MODEL_RUN_SOURCE_TYPES } from '../../../shared/stats-types';
import { modelUsageLatency } from '../../helpers/modelUsageFixtures';

const LAN: LocalModelEndpoint = {
	id: 'ep-lan',
	name: 'LM Studio on the workstation',
	kind: 'lmstudio',
	baseUrl: 'http://192.168.1.20:1234',
	enabled: true,
};

const LOOPBACK: LocalModelEndpoint = {
	id: 'ep-local',
	name: 'Ollama',
	kind: 'ollama',
	baseUrl: 'http://127.0.0.1:11434',
	enabled: false,
};

function totals(overrides: Partial<ModelUsageTotals> = {}): ModelUsageTotals {
	return {
		requests: 0,
		otherModelRequests: 0,
		onDeviceRequests: 0,
		errors: 0,
		tokensIn: 0,
		tokensOut: 0,
		onDeviceTokens: 0,
		...overrides,
	};
}

describe('model usage sources', () => {
	it('has a label for every kind, and a kind for every stored source type', () => {
		for (const kind of MODEL_USAGE_SOURCE_KINDS) {
			expect(MODEL_USAGE_SOURCE_KIND_LABELS[kind]).toBeTruthy();
		}
		for (const sourceType of LOCAL_MODEL_RUN_SOURCE_TYPES) {
			expect(modelUsageRunSource(sourceType, 'some-id').kind).toBe(sourceType);
		}
	});

	it('keys the one-of-a-kind sources without an id, and the others by it', () => {
		expect(modelUsageRunSource('local', null)).toEqual({ key: 'local', kind: 'local', id: null });
		// An id on a local or server row is not part of what the source is.
		expect(modelUsageRunSource('server', 'ignored')).toEqual({
			key: 'server',
			kind: 'server',
			id: null,
		});
		expect(modelUsageRunSource('endpoint', 'ep-lan')).toEqual({
			key: 'endpoint:ep-lan',
			kind: 'endpoint',
			id: 'ep-lan',
		});
		expect(modelUsageRunSource('system-one', 'jev-cloud')).toEqual({
			key: 'system-one:jev-cloud',
			kind: 'system-one',
			id: 'jev-cloud',
		});
		expect(modelUsageProviderSource('codex')).toEqual({
			key: 'provider:codex',
			kind: 'provider',
			id: 'codex',
		});
	});

	it('reads the model server id as the server, wherever an endpoint id is stored', () => {
		expect(modelUsageRunSource('endpoint', 'maestro-server').key).toBe('server');
		expect(modelUsageEndpointSource('maestro-server')).toEqual({
			key: 'server',
			kind: 'server',
			id: null,
		});
		expect(modelUsageEndpointSource(null)).toEqual({
			key: 'endpoint:',
			kind: 'endpoint',
			id: null,
		});
	});
});

describe('describeModelUsageSource', () => {
	const names = { endpoints: [LAN, LOOPBACK] };

	it('names the built-in sources and the saved endpoints', () => {
		expect(describeModelUsageSource(modelUsageRunSource('local', null))).toEqual({
			label: 'In-process (this machine)',
			endpointKind: null,
		});
		expect(describeModelUsageSource(modelUsageRunSource('server', null))).toEqual({
			label: 'Maestro model server',
			endpointKind: null,
		});
		expect(describeModelUsageSource(modelUsageEndpointSource('ep-lan'), names)).toEqual({
			label: 'LM Studio on the workstation',
			endpointKind: 'lmstudio',
		});
	});

	it('names an endpoint that is no longer saved by its id', () => {
		expect(describeModelUsageSource(modelUsageEndpointSource('ep-gone'), names)).toEqual({
			label: 'Removed endpoint (ep-gone)',
			endpointKind: null,
		});
		expect(describeModelUsageSource(modelUsageEndpointSource(null), names).label).toBe(
			'Unknown endpoint'
		);
	});

	it('names the System One engines, OpenJev with its host', () => {
		const label = (id: string | null, openJevUrl?: string) =>
			describeModelUsageSource(modelUsageRunSource('system-one', id), { openJevUrl }).label;
		expect(label('jev-cloud', 'http://localhost:8080')).toBe('Jev (TypeSafe cloud)');
		expect(label('openjev')).toBe('OpenJev');
		expect(label('openjev', 'http://localhost:8080')).toBe('OpenJev at localhost:8080');
		// An engine a later build added reads as its id, never as another engine.
		expect(label('jev-next')).toBe('jev-next');
		expect(label(null)).toBe('System One');
	});

	it('names a provider by its display name, and an unknown one by its id', () => {
		expect(describeModelUsageSource(modelUsageProviderSource('claude-code'))).toEqual({
			label: 'Claude Code',
			endpointKind: null,
		});
		expect(describeModelUsageSource(modelUsageProviderSource('some-new-cli')).label).toBe(
			'some-new-cli'
		);
	});
});

describe('modelUsageRunsHere', () => {
	const PROXY: LocalModelEndpoint = {
		id: 'ep-proxy',
		name: 'Proxy',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9000',
		forwardsToCloud: true,
		enabled: true,
	};
	const names = { endpoints: [LAN, LOOPBACK, PROXY] };

	it.each([
		['a model a loopback server runs', 'ep-local', 'gemma4:31b', true],
		['a cloud model behind the same server', 'ep-local', 'glm-5.3:cloud', false],
		['a loopback proxy marked as forwarding to a cloud', 'ep-proxy', 'vendor/model', false],
		// The user's own server, and the work still left this computer.
		['a server on the LAN', 'ep-lan', 'qwen3', false],
		['an endpoint that is no longer saved', 'ep-gone', 'qwen3', null],
	])('%s', (_name, id, model, here) => {
		expect(modelUsageRunsHere(modelUsageEndpointSource(id), model, names)).toBe(here);
	});

	it('answers for the sources whose model does not decide it', () => {
		const engine = (id: string, openJevUrl?: string) =>
			modelUsageRunsHere(modelUsageRunSource('system-one', id), null, { openJevUrl });
		expect(modelUsageRunsHere(modelUsageRunSource('local', null), 'm')).toBe(true);
		expect(modelUsageRunsHere(modelUsageRunSource('server', null), 'm')).toBe(true);
		expect(modelUsageRunsHere(modelUsageProviderSource('claude-code'), null)).toBe(false);
		expect(engine('jev-cloud', 'http://localhost:8080')).toBe(false);
		expect(engine('openjev', 'http://localhost:8080')).toBe(true);
		expect(engine('openjev', 'https://jev.example.com')).toBe(false);
		expect(engine('openjev')).toBeNull();
		expect(engine('jev-next', 'http://localhost:8080')).toBeNull();
	});
});

describe('modelUsageLocation', () => {
	it('claims one place only when every model agrees', () => {
		expect(modelUsageLocation([true, true])).toBe('local');
		expect(modelUsageLocation([false, false])).toBe('remote');
		expect(modelUsageLocation([true, false])).toBe('mixed');
		expect(modelUsageLocation([null])).toBe('unknown');
		expect(modelUsageLocation([])).toBe('unknown');
	});

	it('states the split of a mixed source only', () => {
		const counts = { requests: 312, onDeviceRequests: 11 };
		expect(describeModelUsageLocationSplit({ location: 'mixed', ...counts })).toBe(
			'11 here, 301 remote'
		);
		expect(describeModelUsageLocationSplit({ location: 'local', ...counts })).toBe('');
	});
});

describe('model usage summaries', () => {
	it("says how a source's requests split, each in its own unit", () => {
		expect(describeModelUsageRequestSplit({ runs: 36, turns: 4, routed: 1 })).toBe(
			'36 runs, 4 turns, 1 routed'
		);
		expect(describeModelUsageRequestSplit({ runs: 1, turns: 1, routed: 0 })).toBe('1 run, 1 turn');
		expect(describeModelUsageRequestSplit({ runs: 0, turns: 40, routed: 0 })).toBe('40 turns');
		expect(describeModelUsageRequestSplit({ runs: 0, turns: 0, routed: 0 })).toBe('');
	});

	it("reads a source's latency from its requests, and from its turns only when it has no request", () => {
		const requests = modelUsageLatency(240, 1200);
		const turns = modelUsageLatency(60_000, 240_000, 4);

		// A source that answered requests and also ran turns reads the requests.
		expect(modelUsageSourceLatency({ latency: requests, turnDuration: turns })).toEqual({
			unit: 'request',
			distribution: requests,
		});
		// A provider's own cloud, or a model source with no housekeeping work.
		expect(modelUsageSourceLatency({ latency: emptyPercentiles(), turnDuration: turns })).toEqual({
			unit: 'turn',
			distribution: turns,
		});
		expect(
			modelUsageSourceLatency({ latency: emptyPercentiles(), turnDuration: emptyPercentiles() })
		).toBeNull();
	});

	it('reads the on-device share as a fraction, and 0 with no request', () => {
		expect(modelUsageOnDeviceShare(totals())).toBe(0);
		expect(modelUsageOnDeviceShare(totals({ requests: 8, onDeviceRequests: 2 }))).toBe(0.25);
	});

	it('calls a range empty unless another model, System One or the proxy did something', () => {
		const usage = (overrides: {
			otherModelRequests?: number;
			decisions?: number;
			proxyRequests?: number;
		}): ModelUsage =>
			({
				totals: totals({ requests: 40, otherModelRequests: overrides.otherModelRequests ?? 0 }),
				systemOne: { decisions: overrides.decisions ?? 0 },
				proxy: { totals: { requests: overrides.proxyRequests ?? 0 } },
			}) as ModelUsage;

		// Forty turns on the providers' own cloud are not what the tab is for.
		expect(isModelUsageEmpty(usage({}))).toBe(true);
		expect(isModelUsageEmpty(usage({ otherModelRequests: 1 }))).toBe(false);
		expect(isModelUsageEmpty(usage({ decisions: 1 }))).toBe(false);
		expect(isModelUsageEmpty(usage({ proxyRequests: 1 }))).toBe(false);
	});
});
