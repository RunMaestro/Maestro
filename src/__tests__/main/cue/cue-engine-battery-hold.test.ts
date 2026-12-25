/**
 * What the engine does at start with work an earlier run left waiting for power.
 * The battery hold, the config loader and the project folders are real; the
 * database is a map and the power source is faked.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CueBatteryHoldRecord } from '../../../main/cue/cue-db';

const rows = new Map<string, CueBatteryHoldRecord>();
const rowKey = (row: CueBatteryHoldRecord) =>
	[row.sessionId, row.subscriptionName, row.itemKey].join('|');

const cueMocks = await vi.hoisted(async () => {
	const { createCueEngineMockBundle } = await import('./cue-test-helpers');
	return createCueEngineMockBundle();
});
vi.mock('../../../main/cue/cue-yaml-loader', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/cue/cue-yaml-loader')>()),
	watchCueYaml: () => () => {},
}));
vi.mock('../../../main/cue/cue-engine-lock', () => cueMocks.engineLock);
vi.mock('../../../main/cue/cue-db', () => ({
	...cueMocks.cueDb,
	getBatteryHolds: () => [...rows.values()],
	safePersistBatteryHold: (row: CueBatteryHoldRecord) => rows.set(rowKey(row), row),
	safeRemoveBatteryHold: (row: CueBatteryHoldRecord) => rows.delete(rowKey(row)),
}));

import { CueEngine } from '../../../main/cue/cue-engine';
import { installPowerSource, resetPowerSourceForTests } from '../../../main/power-source';
import type { CueGateCheck } from '../../../shared/cue/gate';
import { createEvent, createMockDeps, createMockSession } from './cue-test-helpers';

let root: string;
let engine: CueEngine;
let agents: ReturnType<typeof createMockSession>[];

function writeConfig(text: string): void {
	fs.mkdirSync(path.join(root, '.maestro'), { recursive: true });
	fs.writeFileSync(path.join(root, '.maestro', 'cue.yaml'), text);
}

const REVIEW = [
	'subscriptions:',
	'  - name: review',
	'    event: time.scheduled',
	"    schedule_times: ['03:00']",
	'    prompt: Review the day',
].join('\n');

function makeEngine(overrides: Parameters<typeof createMockDeps>[0] = {}) {
	const deps = createMockDeps({
		getSessions: () => agents,
		hasStoredSession: () => true,
		...overrides,
	});
	engine = new CueEngine(deps);
	return deps;
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
	vi.useFakeTimers({ now: new Date('2026-01-05T12:00:00') });
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-battery-'));
	agents = [createMockSession({ cwd: root, projectRoot: root })];
	rows.clear();
	const row: CueBatteryHoldRecord = {
		sessionId: 'session-1',
		subscriptionName: 'review',
		itemKey: '',
		eventJson: JSON.stringify(createEvent({ type: 'time.scheduled', triggerName: 'review' })),
		sourceSessionName: 'Test Session',
		heldSince: Date.now() - 60_000,
		fires: 1,
	};
	rows.set(rowKey(row), row);
	resetPowerSourceForTests();
	installPowerSource({ isOnBatteryPower: () => false, on: () => {} });
});

afterEach(() => {
	engine.stop();
	resetPowerSourceForTests();
	vi.useRealTimers();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('CueEngine - work left waiting for power', () => {
	it('is dropped when the cue.yaml was deleted while Cue was off', async () => {
		const deps = makeEngine();
		await engine.start();
		await pass(5 * 60_000);
		expect(rows.size).toBe(0);
		expect(engine.getBatteryStatus().waiting).toEqual([]);
		expect(deps.onCueRun).not.toHaveBeenCalled();
	});

	it('is dropped the same way when the agent arrives after the engine started', async () => {
		const later = agents;
		agents = [];
		makeEngine();
		await engine.start();
		await pass(5 * 60_000);
		expect(rows.size).toBe(1);

		agents = later;
		await engine.refreshSession('session-1', root);
		expect(rows.size).toBe(0);
	});

	it('is kept while the project folder is away, and runs once it is back', async () => {
		fs.rmSync(root, { recursive: true });
		const deps = makeEngine();
		await engine.start();
		await pass(5 * 60_000);
		expect(rows.size).toBe(1);

		writeConfig(REVIEW);
		await engine.refreshSession('session-1', root);
		await pass(5 * 60_000);
		expect(deps.onCueRun).toHaveBeenCalledTimes(1);
		expect(rows.size).toBe(0);
	});

	it('is kept while the cue.yaml does not parse', async () => {
		writeConfig('subscriptions: [');
		const deps = makeEngine();
		await engine.start();
		await pass(5 * 60_000);
		expect(rows.size).toBe(1);
		expect(deps.onCueRun).not.toHaveBeenCalled();
	});

	it('survives a stop while its gate is still being asked, and runs on the next start', async () => {
		writeConfig(`${REVIEW}\n    gate: there is something to review`);
		let answer: (check: CueGateCheck) => void = () => {};
		const evaluateGate = vi.fn(() => new Promise<CueGateCheck>((resolve) => (answer = resolve)));
		const first = makeEngine({ evaluateGate });
		await engine.start();
		await pass(5 * 60_000);
		expect(evaluateGate).toHaveBeenCalledTimes(1);

		engine.stop();
		answer({ status: 'pass', reason: 'yes' });
		await pass(1_000);
		expect(first.onCueRun).not.toHaveBeenCalled();
		expect(rows.size).toBe(1);

		const second = makeEngine({ evaluateGate: async () => ({ status: 'pass', reason: 'yes' }) });
		await engine.start();
		await pass(5 * 60_000);
		expect(second.onCueRun).toHaveBeenCalledTimes(1);
		expect(rows.size).toBe(0);
	});
});
