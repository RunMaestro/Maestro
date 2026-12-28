/**
 * @file harness-rules-service.test.ts
 * @description Tests for src/main/harness-rules/harness-rules-service.ts: when
 * the service fetches a harness rules pack, how it verifies and stores one,
 * anti-rollback, the forced-check throttle, the shared in-flight check, and
 * the failure recovery answer.
 *
 * Runs against a real temp folder with an injected fetch, clock and random.
 * The compiled public keys are swapped (via a mock of the contract module) for
 * a keypair generated here, so the test signs its own packs.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { sign, type KeyObject } from 'crypto';

const keys = vi.hoisted(() => ({ privateKey: null as KeyObject | null }));

vi.mock('../../../shared/harness-rules/contract', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../shared/harness-rules/contract')>();
	const { generateKeyPairSync } = await import('crypto');
	const pair = generateKeyPairSync('ed25519');
	keys.privateKey = pair.privateKey;
	const x = (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x;
	return { ...actual, HARNESS_RULES_PUBLIC_KEYS: { k1: x, k2: null } };
});

import {
	HARNESS_RULES_CHECK_INTERVAL_MS,
	HARNESS_RULES_CHECK_JITTER_MS,
	HARNESS_RULES_FIRST_CHECK_DELAY_MS,
	HARNESS_RULES_FORCED_CHECK_MIN_INTERVAL_MS,
	HARNESS_RULES_UNCURED_REPORT_MIN_INTERVAL_MS,
	HarnessRulesService,
	type HarnessRulesServiceDeps,
} from '../../../main/harness-rules/harness-rules-service';
import { HARNESS_RULES_SIG_URL, HARNESS_RULES_URL } from '../../../shared/harness-rules/contract';
import { BUILT_IN_HARNESS_RULE_WIRES } from '../../../shared/harness-rules/builtInRules';
import { harnessRulesPackPath, harnessRulesSigPath } from '../../../shared/harness-rules/handoff';
import type { HarnessRulesAgentFields } from '../../../shared/harness-rules/status';

const NOW = Date.parse('2026-12-01T00:00:00Z');

const TUI_AGENT: HarnessRulesAgentFields = {
	toolType: 'claude-code',
	enableMaestroP: true,
	maestroPMode: 'interactive',
};
const API_AGENT: HarnessRulesAgentFields = { toolType: 'claude-code', enableMaestroP: false };

const PACK_RULE = {
	id: 'test-dialog',
	kind: 'select-dialog',
	heading: String.raw`^\s*A test dialog`,
	option: String.raw`^\s*(?:Yes|No)\s*$`,
	target: String.raw`^\s*Yes\s*$`,
};

interface Pack {
	raw: string;
	sig: string;
}

function signRaw(raw: string): string {
	return sign(null, Buffer.from(raw, 'utf8'), keys.privateKey as KeyObject).toString('base64');
}

function makePack(serial: number): Pack {
	const raw = JSON.stringify({
		schema: 1,
		harness: 'claude-code',
		serial,
		issuedAt: '2026-11-30T00:00:00Z',
		expiresAt: '2027-06-01T00:00:00Z',
		keyId: 'k1',
		rules: [PACK_RULE],
	});
	return { raw, sig: signRaw(raw) };
}

/** What the fake runmaestro.ai serves. */
interface Server {
	pack: Pack | null;
	etag: string;
	/** Answer rules.json with this status instead of the pack. */
	status?: number;
	/** Throw this from the fetch instead of answering. */
	error?: Error;
}

interface FetchCall {
	url: string;
	ifNoneMatch: string | undefined;
}

function makeFetch(server: Server) {
	const calls: FetchCall[] = [];
	const fetcher = vi.fn(
		async (
			url: string,
			consume: (response: Response) => Promise<unknown>,
			options: RequestInit = {}
		) => {
			const headers = (options.headers ?? {}) as Record<string, string>;
			calls.push({ url, ifNoneMatch: headers['If-None-Match'] });
			if (server.error) throw server.error;
			let response: Response;
			if (url === HARNESS_RULES_URL) {
				if (server.status !== undefined) {
					response = new Response('nope', { status: server.status });
				} else if (headers['If-None-Match'] === server.etag) {
					response = new Response(null, { status: 304, headers: { etag: server.etag } });
				} else {
					response = new Response(server.pack?.raw ?? '', {
						status: 200,
						headers: { etag: server.etag },
					});
				}
			} else if (url === HARNESS_RULES_SIG_URL) {
				response = new Response(`${server.pack?.sig ?? ''}\n`, { status: 200 });
			} else {
				response = new Response('', { status: 404 });
			}
			return consume(response);
		}
	);
	const packFetches = () => calls.filter((call) => call.url === HARNESS_RULES_URL);
	return { fetcher, calls, packFetches };
}

let dir: string;
let clock: number;
let settingEnabled: boolean;
let agents: HarnessRulesAgentFields[];
let server: Server;
let fake: ReturnType<typeof makeFetch>;

function makeService(overrides: Partial<HarnessRulesServiceDeps> = {}): HarnessRulesService {
	return new HarnessRulesService({
		dir,
		isSettingEnabled: () => settingEnabled,
		getAgents: () => agents,
		maestroVersion: '1.2.0',
		readClaudeVersion: async () => '2.1.326',
		fetch: fake.fetcher as unknown as HarnessRulesServiceDeps['fetch'],
		now: () => clock,
		random: () => 0.5,
		...overrides,
	});
}

function writeStoredPack(pack: Pack): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(harnessRulesPackPath(dir), pack.raw);
	fs.writeFileSync(harnessRulesSigPath(dir), `${pack.sig}\n`);
}

function storedRaw(): string | null {
	try {
		return fs.readFileSync(harnessRulesPackPath(dir), 'utf8');
	} catch {
		return null;
	}
}

beforeEach(() => {
	dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-rules-test-')), 'harness-rules');
	clock = NOW;
	settingEnabled = true;
	agents = [TUI_AGENT];
	server = { pack: makePack(5), etag: '"serial-5"' };
	fake = makeFetch(server);
});

afterEach(() => {
	vi.useRealTimers();
	fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 5 });
});

describe('setting off', () => {
	it('start() deletes the stored pack and never fetches', async () => {
		writeStoredPack(makePack(5));
		settingEnabled = false;
		const service = makeService();

		service.start();

		await vi.waitFor(() => expect(fs.existsSync(dir)).toBe(false));
		expect(fake.fetcher).not.toHaveBeenCalled();
		expect(await service.check('cli')).toEqual({
			ran: false,
			reason: 'Harness rule updates are off.',
			effective: { active: false, reason: 'disabled' },
		});
		expect(fake.fetcher).not.toHaveBeenCalled();
	});

	it('applySetting() after turning it off stops the schedule and deletes the stored pack', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		writeStoredPack(makePack(5));
		const service = makeService();
		service.start();
		expect(vi.getTimerCount()).toBe(1);

		settingEnabled = false;
		service.applySetting();

		expect(vi.getTimerCount()).toBe(0);
		await vi.waitFor(() => expect(fs.existsSync(dir)).toBe(false));
		await vi.advanceTimersByTimeAsync(HARNESS_RULES_CHECK_INTERVAL_MS * 2);
		expect(fake.fetcher).not.toHaveBeenCalled();
	});
});

describe('setting on but no TUI agent', () => {
	it('is effectively off: no fetch, and the stored pack is kept', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		agents = [API_AGENT, { toolType: 'codex' }];
		const pack = makePack(5);
		writeStoredPack(pack);
		const service = makeService();

		service.start();
		await vi.advanceTimersByTimeAsync(HARNESS_RULES_FIRST_CHECK_DELAY_MS);

		expect(fake.fetcher).not.toHaveBeenCalled();
		expect(await service.check('cli')).toEqual({
			ran: false,
			reason: 'No Claude Code agent runs in TUI mode.',
			effective: { active: false, reason: 'no-tui-agents' },
		});
		expect(fake.fetcher).not.toHaveBeenCalled();
		expect(storedRaw()).toBe(pack.raw);
		const status = await service.getStatus();
		expect(status.effective).toEqual({ active: false, reason: 'no-tui-agents' });
		expect(status.nextCheckAt).toBeNull();
	});
});

describe('check() with a valid pack', () => {
	it('writes the pack and its signature, and the status reports serial and rule ids', async () => {
		const service = makeService();

		const outcome = await service.check('cli');

		expect(outcome).toEqual({
			ran: true,
			result: { at: NOW, forced: true, outcome: 'updated', serial: 5 },
		});
		expect(storedRaw()).toBe(server.pack?.raw);
		expect(fs.readFileSync(harnessRulesSigPath(dir), 'utf8')).toBe(`${server.pack?.sig}\n`);

		const status = await service.getStatus();
		expect(status.setting).toBe(true);
		expect(status.effective).toEqual({ active: true });
		expect(status.pack).toEqual({
			serial: 5,
			issuedAt: '2026-11-30T00:00:00Z',
			expiresAt: '2027-06-01T00:00:00Z',
			keyId: 'k1',
		});
		expect(status.packProblem).toBeUndefined();
		expect(status.claudeVersion).toBe('2.1.326');
		expect(status.ruleIds).toEqual([
			...BUILT_IN_HARNESS_RULE_WIRES.map((r) => r.id),
			'test-dialog',
		]);
		expect(status.downloadedRuleIds).toEqual(['test-dialog']);
		expect(status.lastFetch).toMatchObject({ outcome: 'updated', serial: 5 });
	});

	it('a scheduled check is not forced and re-arms itself at the interval plus jitter', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const service = makeService();
		service.start();
		expect((await service.getStatus()).nextCheckAt).toBe(NOW + HARNESS_RULES_FIRST_CHECK_DELAY_MS);

		await vi.advanceTimersByTimeAsync(HARNESS_RULES_FIRST_CHECK_DELAY_MS);
		await vi.waitFor(async () =>
			expect((await service.getStatus()).lastFetch).toMatchObject({
				outcome: 'updated',
				forced: false,
			})
		);
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		expect((await service.getStatus()).nextCheckAt).toBe(
			NOW + HARNESS_RULES_CHECK_INTERVAL_MS + Math.floor(0.5 * HARNESS_RULES_CHECK_JITTER_MS)
		);
		service.stop();
	});
});

describe('If-None-Match', () => {
	it('is sent only when a pack is stored, and a 304 answers unchanged', async () => {
		const service = makeService();

		await service.check('cli');
		expect(fake.packFetches()[0].ifNoneMatch).toBeUndefined();

		const second = await service.check('cli');
		expect(fake.packFetches()[1].ifNoneMatch).toBe('"serial-5"');
		expect(second).toMatchObject({ ran: true, result: { outcome: 'unchanged', serial: 5 } });
		// A 304 never asks for the signature.
		expect(fake.calls.filter((call) => call.url === HARNESS_RULES_SIG_URL)).toHaveLength(1);

		// The ETag is still in state, but with no pack on disk it is not sent.
		fs.rmSync(harnessRulesPackPath(dir));
		await service.check('cli');
		expect(fake.packFetches()[2].ifNoneMatch).toBeUndefined();
		expect(storedRaw()).toBe(server.pack?.raw);
	});
});

describe('verification', () => {
	it('refuses a rollback and keeps the stored pack', async () => {
		const service = makeService();
		await service.check('cli');
		const kept = storedRaw();

		server.pack = makePack(3);
		server.etag = '"serial-3"';
		const outcome = await service.check('cli');

		expect(outcome).toMatchObject({ ran: true, result: { outcome: 'rejected', serial: 5 } });
		expect(outcome.ran && outcome.result.detail).toMatch(/rollback/);
		expect(storedRaw()).toBe(kept);
	});

	it('rejects a bad signature and stores nothing', async () => {
		const pack = makePack(5);
		server.pack = { raw: pack.raw, sig: signRaw(`${pack.raw} `) };
		const service = makeService();

		const outcome = await service.check('cli');

		expect(outcome).toEqual({
			ran: true,
			result: { at: NOW, forced: true, outcome: 'rejected', serial: null, detail: 'bad signature' },
		});
		expect(storedRaw()).toBeNull();
	});
});

describe('forced-check throttle', () => {
	it('lets one failure or canary check through per 2 minutes; cli is never throttled', async () => {
		const service = makeService();

		expect(await service.check('failure')).toMatchObject({ result: { outcome: 'updated' } });
		expect(fake.packFetches()).toHaveLength(1);

		clock += 1000;
		expect(await service.check('failure')).toEqual({
			ran: true,
			result: { at: clock, forced: true, outcome: 'throttled', serial: 5 },
		});
		expect(await service.check('canary')).toMatchObject({ result: { outcome: 'throttled' } });
		expect(fake.packFetches()).toHaveLength(1);

		expect(await service.check('cli')).toMatchObject({ result: { outcome: 'unchanged' } });
		expect(fake.packFetches()).toHaveLength(2);

		clock = NOW + HARNESS_RULES_FORCED_CHECK_MIN_INTERVAL_MS;
		expect(await service.check('canary')).toMatchObject({ result: { outcome: 'unchanged' } });
		expect(fake.packFetches()).toHaveLength(3);
	});
});

describe('in-flight sharing', () => {
	it('concurrent checks share one fetch', async () => {
		const service = makeService();

		const [a, b, c] = await Promise.all([
			service.check('cli'),
			service.check('schedule'),
			service.check('failure'),
		]);

		expect(a).toBe(b);
		expect(b).toBe(c);
		expect(fake.packFetches()).toHaveLength(1);
	});
});

describe('recoverFromTuiFailure()', () => {
	it('is newer only when the serial in force exceeds the one the turn ran with', async () => {
		const service = makeService();

		// null ran on built-ins alone: any serial is newer.
		expect(await service.recoverFromTuiFailure(null)).toEqual({ newer: true, serial: 5 });
		expect(await service.recoverFromTuiFailure(4)).toEqual({ newer: true, serial: 5 });
		expect(await service.recoverFromTuiFailure(5)).toEqual({ newer: false, serial: 5 });
		expect(await service.recoverFromTuiFailure(6)).toEqual({ newer: false, serial: 5 });
	});

	it('is never newer with no pack in force', async () => {
		server.error = new Error('offline');
		const service = makeService();

		expect(await service.recoverFromTuiFailure(null)).toEqual({ newer: false, serial: null });
	});

	it('reports a failure no newer pack cures, at most once per 15 minutes', async () => {
		const onUncuredFailure = vi.fn();
		const service = makeService({ onUncuredFailure });

		await service.recoverFromTuiFailure(null);
		expect(onUncuredFailure).not.toHaveBeenCalled();

		await service.recoverFromTuiFailure(5);
		expect(onUncuredFailure).toHaveBeenCalledTimes(1);

		clock += HARNESS_RULES_UNCURED_REPORT_MIN_INTERVAL_MS - 1;
		await service.recoverFromTuiFailure(5);
		expect(onUncuredFailure).toHaveBeenCalledTimes(1);

		clock += 1;
		await service.recoverFromTuiFailure(5);
		expect(onUncuredFailure).toHaveBeenCalledTimes(2);
	});
});

describe('recoverFromCanaryFailure()', () => {
	it('reports the failure only when its check brings no newer pack', async () => {
		const onUncuredFailure = vi.fn();
		const service = makeService({ onUncuredFailure });

		await service.recoverFromCanaryFailure();
		expect(onUncuredFailure).not.toHaveBeenCalled();

		clock += HARNESS_RULES_FORCED_CHECK_MIN_INTERVAL_MS;
		await service.recoverFromCanaryFailure();
		expect(onUncuredFailure).toHaveBeenCalledTimes(1);
	});
});

describe('fetch errors', () => {
	it('a thrown fetch answers error with its message', async () => {
		server.error = new Error('network down');
		const service = makeService();

		expect(await service.check('cli')).toEqual({
			ran: true,
			result: { at: NOW, forced: true, outcome: 'error', serial: null, detail: 'network down' },
		});
		expect((await service.getStatus()).lastFetch).toMatchObject({
			outcome: 'error',
			detail: 'network down',
		});
	});

	it('an HTTP error status answers error and keeps the stored pack', async () => {
		const service = makeService();
		await service.check('cli');
		server.status = 500;
		server.etag = '"other"';

		expect(await service.check('cli')).toMatchObject({
			ran: true,
			result: { outcome: 'error', serial: 5, detail: 'rules.json answered HTTP 500' },
		});
		expect(storedRaw()).toBe(server.pack?.raw);
	});
});

describe('noteAgentsChanged()', () => {
	it('schedules a check when the first TUI agent appears', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		agents = [API_AGENT];
		const service = makeService();

		service.noteAgentsChanged();
		expect(vi.getTimerCount()).toBe(0);

		agents = [API_AGENT, TUI_AGENT];
		service.noteAgentsChanged();
		expect(vi.getTimerCount()).toBe(1);
		expect((await service.getStatus()).nextCheckAt).toBe(NOW + HARNESS_RULES_FIRST_CHECK_DELAY_MS);

		// Still active: no second schedule.
		service.noteAgentsChanged();
		expect(vi.getTimerCount()).toBe(1);

		await vi.advanceTimersByTimeAsync(HARNESS_RULES_FIRST_CHECK_DELAY_MS);
		// Wait for the check to finish writing, not just to fetch.
		await vi.waitFor(async () =>
			expect((await service.getStatus()).lastFetch).toMatchObject({ outcome: 'updated' })
		);
		expect(fake.packFetches()).toHaveLength(1);
		service.stop();
	});
});

describe('stop()', () => {
	it('clears the timer so no check runs', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const service = makeService();
		service.start();
		expect(vi.getTimerCount()).toBe(1);

		service.stop();

		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(HARNESS_RULES_CHECK_INTERVAL_MS * 2);
		expect(fake.fetcher).not.toHaveBeenCalled();
		expect((await service.getStatus()).nextCheckAt).toBeNull();
	});
});
