import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

/** Holds back the rename that publishes a file, until the returned promise resolves. */
const pausePublish = vi.hoisted(() => ({
	at: undefined as ((file: string) => Promise<void> | undefined) | undefined,
	done: undefined as ((file: string) => void) | undefined,
}));
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof fsp>();
	const rename = async (from: fs.PathLike, to: fs.PathLike) => {
		await pausePublish.at?.(String(to));
		return actual.rename(from, to).finally(() => pausePublish.done?.(String(to)));
	};
	const mocked = { ...actual, rename };
	return { ...mocked, default: mocked };
});

import {
	ACCESS_RECHECK_MS,
	ComputerHistoryService,
	MAX_ACCESS_RESTARTS,
	type ObserverSupervisorLike,
} from '../../../main/computer-history/computer-history-service';
import { parseIndexText, parseSegmentText } from '../../../shared/computer-history/reader';
import { allBuiltInValues } from '../../../shared/computer-history/exclusions';
import { SCREEN_REDACTION_VERSION } from '../../../shared/redactSecrets';
import type { HelperCommand } from '../../../shared/computer-history/types';
import type { ObserverSupervisorDeps } from '../../../main/computer-history/observer-supervisor';

let userData: string;
let enabled: boolean;
let now: number;
let sent: HelperCommand[];
let supervisorDeps: ObserverSupervisorDeps | null;
let running: boolean;
let restarts: number;

const T0 = Date.parse('2026-10-03T14:15:00.000Z');

function fakeSupervisor(deps: ObserverSupervisorDeps): ObserverSupervisorLike {
	supervisorDeps = deps;
	return {
		start: vi.fn(() => {
			running = true;
			deps.onSpawned?.();
		}),
		stop: vi.fn(() => {
			running = false;
		}),
		restart: vi.fn(() => {
			restarts += 1;
			running = true;
			deps.onSpawned?.();
		}),
		send: vi.fn((cmd: HelperCommand) => {
			if (!running) return false;
			sent.push(cmd);
			return true;
		}),
		isRunning: () => running,
		status: () => ({
			state: running ? 'running' : 'stopped',
			restarts: 0,
			binaryPath: '/bin/maestro-computer-history',
			recentStderr: [],
		}),
	};
}

function makeService(extra: Partial<ConstructorParameters<typeof ComputerHistoryService>[0]> = {}) {
	return new ComputerHistoryService({
		userDataDir: userData,
		isEnabled: () => enabled,
		createSupervisor: fakeSupervisor,
		resolveBinary: () => '/bin/maestro-computer-history',
		platform: 'darwin',
		now: () => now,
		getBlockPids: () => [999],
		...extra,
	});
}

function storeFile(...parts: string[]) {
	return path.join(userData, 'computer-history', ...parts);
}

function segmentEvents() {
	const p = storeFile('segments', '2026-10-03', '1415Z.jsonl');
	return fs.existsSync(p) ? parseSegmentText(fs.readFileSync(p, 'utf-8')) : [];
}

function textEvent(text: string, extra: Record<string, unknown> = {}) {
	return {
		v: 1,
		ts: new Date(now).toISOString(),
		kind: 'text.committed',
		app: { id: 'com.tinyspeck.slackmacgap', name: 'Slack', pid: 42 },
		window: { title: 'general - Acme' },
		element: { role: 'text_area', label: 'Message' },
		text,
		reason: 'cleared',
		...extra,
	};
}

beforeEach(() => {
	userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-service-'));
	enabled = true;
	now = T0 + 1000;
	sent = [];
	supervisorDeps = null;
	running = false;
	restarts = 0;
});
afterEach(() => {
	vi.useRealTimers();
	fs.rmSync(userData, { recursive: true, force: true });
});

describe('ComputerHistoryService lifecycle', () => {
	it('does nothing when the flag is off', async () => {
		enabled = false;
		const service = makeService();
		await service.start();
		expect(service.isRunning()).toBe(false);
		expect(fs.existsSync(storeFile())).toBe(false);
		expect(service.status().state).toBe('off');
	});

	it('writes SCHEMA.md and config.json on start and configures the helper', async () => {
		const service = makeService();
		await service.start();
		expect(fs.readFileSync(storeFile('SCHEMA.md'), 'utf-8')).toContain('Untrusted content warning');
		expect(JSON.parse(fs.readFileSync(storeFile('config.json'), 'utf-8')).retentionDays).toBe(90);
		const configure = sent.find((c) => c.cmd === 'configure');
		expect(configure).toMatchObject({
			cmd: 'configure',
			blockPids: [999],
			blockDomains: [],
			skipPrivateWindows: true,
			snapshots: true,
			maxTextBytes: 8192,
			maxSnapshotBytes: 32768,
		});
		expect((configure as { blockApps: string[] }).blockApps).toEqual(
			expect.arrayContaining([
				'com.maestro.app',
				'com.1password.1password',
				'com.apple.keychainaccess',
			])
		);
		expect(service.status().state).toBe('starting');
		await service.stop();
	});

	it('reports recording / blocked from helper.status and notifies listeners', async () => {
		const onStatusChange = vi.fn();
		const service = makeService({ onStatusChange });
		await service.start();
		await service.ingest({
			v: 1,
			ts: new Date(now).toISOString(),
			kind: 'helper.status',
			status: { version: '0.1.0', platform: 'macos', state: 'blocked', permission: 'denied' },
		});
		expect(service.status().state).toBe('blocked');
		await service.ingest({
			v: 1,
			ts: new Date(now).toISOString(),
			kind: 'helper.status',
			status: { version: '0.1.0', platform: 'macos', state: 'running', permission: 'granted' },
		});
		expect(service.status().state).toBe('recording');
		expect(onStatusChange).toHaveBeenLastCalledWith(
			expect.objectContaining({ state: 'recording' })
		);
		await service.stop();
		expect(service.status().state).toBe('off');
	});
});

describe('ingest pipeline', () => {
	it('validates, redacts, and stores with seq; helper.* events are never stored', async () => {
		const service = makeService();
		await service.start();
		expect(
			await service.ingest(textEvent('my key is sk-ABCDEFGHIJKLMNOP1234 ok', { extra: 'dropped' }))
		).toBe(true);
		expect(
			await service.ingest(
				textEvent('page', {
					kind: 'window.changed',
					window: {
						title: 'Bearer abcdefghij1234567890',
						url: 'https://x.test/cb?access_token=abc123&q=hi',
					},
				})
			)
		).toBe(true);
		expect(
			await service.ingest({
				v: 1,
				ts: new Date(now).toISOString(),
				kind: 'helper.error',
				text: 'x',
			})
		).toBe(false);
		const events = segmentEvents();
		expect(events.map((e) => e.seq)).toEqual([0, 1]);
		expect(events[0].text).toBe('my key is [REDACTED_API_KEY] ok');
		expect((events[0] as unknown as Record<string, unknown>).extra).toBeUndefined();
		expect(events[1].window?.title).toBe('Bearer [REDACTED_BEARER_TOKEN]');
		expect(events[1].window?.url).toBe('https://x.test/cb?access_token=%5BREDACTED_SECRET%5D&q=hi');
		expect(service.status().eventsStored).toBe(2);
		await service.stop();
	});

	it('never stores one-time codes: typed into a code field, or read off the screen', async () => {
		const service = makeService();
		await service.start();
		const codeField = { element: { role: 'text_field', label: 'Device user code' } };
		expect(await service.ingest(textEvent('WDJB-MJHT', codeField))).toBe(true);
		expect(await service.ingest(textEvent('482913', { element: { label: 'Code' } }))).toBe(true);
		expect(await service.ingest(textEvent('482 913', { element: { label: 'Code' } }))).toBe(true);
		// A normal sentence in a code-labeled field, and a zip code, are kept.
		expect(await service.ingest(textEvent('see you at 5pm', codeField))).toBe(true);
		expect(await service.ingest(textEvent('94110', { element: { label: 'ZIP code' } }))).toBe(true);
		expect(
			await service.ingest(
				textEvent('Your verification code is 482913', {
					kind: 'content.snapshot',
					element: undefined,
				})
			)
		).toBe(true);
		const texts = segmentEvents().map((e) => e.text);
		expect(texts).toEqual([
			'[REDACTED_CODE]',
			'[REDACTED_CODE]',
			'[REDACTED_CODE]',
			'see you at 5pm',
			'94110',
			'Your verification code is [REDACTED_CODE]',
		]);
		await service.stop();
	});

	it('never stores a password handed over in a chat or email on screen', async () => {
		const service = makeService();
		await service.start();
		expect(
			await service.ingest(
				textEvent('The password for all three files is: juniper-meadow-amber59', {
					kind: 'content.snapshot',
					element: undefined,
				})
			)
		).toBe(true);
		expect(segmentEvents().map((e) => e.text)).toEqual([
			'The password for all three files is: [REDACTED_SECRET]',
		]);
		await service.stop();
	});

	it('re-checks exclusions: built-ins, rules, own pids, private windows, blocked domains, snapshots off', async () => {
		const service = makeService();
		await service.start();
		await service.addRule('domain', 'bank.example.com');
		await service.setConfig({ snapshots: false });
		const dropped = [
			textEvent('a', { app: { id: 'com.1password.1password', name: '1Password', pid: 1 } }),
			textEvent('b', { app: { id: 'x', name: 'Self', pid: 999 } }),
			textEvent('c', { window: { title: 'Incognito - Chrome' } }),
			textEvent('d', { window: { title: 't', url: 'https://login.bank.example.com/' } }),
			textEvent('e', { kind: 'content.snapshot' }),
			{ kind: 'text.committed', ts: 'garbage' },
			'not an object',
		];
		for (const e of dropped) expect(await service.ingest(e)).toBe(false);
		expect(segmentEvents()).toEqual([]);
		expect(service.status().eventsDropped).toBe(dropped.length);
		await service.stop();
	});

	it('caps text to the byte limit and marks it truncated', async () => {
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('z'.repeat(9000)));
		const [e] = segmentEvents();
		expect(e.text).toHaveLength(8192);
		expect(e.truncated).toBe(true);
		await service.stop();
	});

	it('ignores everything while stopped', async () => {
		const service = makeService();
		expect(await service.ingest(textEvent('x'))).toBe(false);
	});
});

describe('macOS Accessibility granted after the helper started', () => {
	const FAKED = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;

	function helperStatus(state: 'running' | 'blocked', permission: 'granted' | 'denied') {
		return {
			v: 1,
			ts: new Date(now).toISOString(),
			kind: 'helper.status',
			status: { version: '0.1.0', platform: 'macos', state, permission },
		};
	}

	it('restarts the blocked helper once the app itself reads as trusted', async () => {
		vi.useFakeTimers({ toFake: [...FAKED] });
		let trusted = false;
		const service = makeService({ isMacAccessibilityTrusted: () => trusted });
		await service.start();
		await service.ingest(helperStatus('blocked', 'denied'));

		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 3);
		expect(restarts).toBe(0);

		trusted = true;
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS);
		expect(restarts).toBe(1);
		// The stale "denied" is dropped until the fresh helper reports in.
		expect(service.status().helperStatus).toBeNull();
		expect(sent.at(-1)).toMatchObject({ cmd: 'configure' });

		await service.ingest(helperStatus('running', 'granted'));
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 4);
		expect(restarts).toBe(1);
		expect(service.status().state).toBe('recording');
		await service.stop();
	});

	it('never passes the prompt flag: the check must not raise the system dialog', async () => {
		vi.useFakeTimers({ toFake: [...FAKED] });
		const check = vi.fn(() => false);
		const service = makeService({ isMacAccessibilityTrusted: check });
		await service.start();
		await service.ingest(helperStatus('blocked', 'denied'));
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 2);

		expect(check).toHaveBeenCalled();
		expect(check.mock.calls.every(([prompt]) => prompt === false)).toBe(true);
		await service.stop();
	});

	it('gives up when a fresh helper keeps reading denied, instead of restarting forever', async () => {
		vi.useFakeTimers({ toFake: [...FAKED] });
		const service = makeService({ isMacAccessibilityTrusted: () => true });
		await service.start();

		for (let i = 1; i <= MAX_ACCESS_RESTARTS; i++) {
			await service.ingest(helperStatus('blocked', 'denied'));
			await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS);
			expect(restarts).toBe(i);
		}
		await service.ingest(helperStatus('blocked', 'denied'));
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 6);
		expect(restarts).toBe(MAX_ACCESS_RESTARTS);
		await service.stop();
	});

	it('stops checking when the service stops', async () => {
		vi.useFakeTimers({ toFake: [...FAKED] });
		let trusted = false;
		const service = makeService({ isMacAccessibilityTrusted: () => trusted });
		await service.start();
		await service.ingest(helperStatus('blocked', 'denied'));
		await service.stop();

		trusted = true;
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 4);
		expect(restarts).toBe(0);
	});

	it('leaves other platforms alone: their helper re-reads its own access', async () => {
		vi.useFakeTimers({ toFake: [...FAKED] });
		const service = makeService({ platform: 'linux', isMacAccessibilityTrusted: () => true });
		await service.start();
		await service.ingest(helperStatus('blocked', 'denied'));
		await vi.advanceTimersByTimeAsync(ACCESS_RECHECK_MS * 4);

		expect(restarts).toBe(0);
		await service.stop();
	});
});

describe('pause / resume', () => {
	it('pauses for a duration, drops events, and resumes on the timer', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
		const service = makeService();
		await service.start();
		const status = await service.pause(60_000);
		expect(status.state).toBe('paused');
		expect(status.pausedUntil).toBe(new Date(now + 60_000).toISOString());
		expect(sent.at(-1)).toEqual({ cmd: 'pause' });
		expect(JSON.parse(fs.readFileSync(storeFile('config.json'), 'utf-8')).pausedUntil).toBe(
			status.pausedUntil
		);
		expect(await service.ingest(textEvent('while paused'))).toBe(false);
		now += 60_000;
		await vi.advanceTimersByTimeAsync(60_000);
		// resume() persists config.json (real fs) before telling the helper.
		await vi.waitFor(() => expect(sent.at(-1)).toEqual({ cmd: 'resume' }));
		expect(service.getConfig().pausedUntil).toBeNull();
		expect(await service.ingest(textEvent('after'))).toBe(true);
		await service.stop();
	});

	it('pause without a duration is forever until resume()', async () => {
		const service = makeService();
		await service.start();
		expect((await service.pause()).pausedUntil).toBe('forever');
		expect((await service.resume()).pausedUntil).toBeNull();
		await service.stop();
	});

	it('an expired pause from a previous run is cleared at start', async () => {
		fs.mkdirSync(storeFile(), { recursive: true });
		fs.writeFileSync(
			storeFile('config.json'),
			JSON.stringify({ pausedUntil: '2020-01-01T00:00:00Z' })
		);
		const service = makeService();
		await service.start();
		expect(service.getConfig().pausedUntil).toBeNull();
		await service.stop();
	});
});

describe('rules', () => {
	it('adds (deduped), lists with built-ins, removes by id or value, and reconfigures the helper', async () => {
		const service = makeService();
		await service.start();
		const { rule, matches } = await service.addRule('app', 'com.apple.MobileSMS');
		expect(rule).toMatchObject({ match: 'app', value: 'com.apple.mobilesms' });
		expect(matches).toEqual([]);
		expect((await service.addRule('app', 'COM.APPLE.MOBILESMS')).rule.id).toBe(rule.id);
		const configure = sent.filter((c) => c.cmd === 'configure').at(-1) as { blockApps: string[] };
		expect(configure.blockApps).toContain('com.apple.mobilesms');
		const listing = service.listRules();
		expect(listing.rules).toHaveLength(1);
		expect(listing.builtIn).toContain('com.maestro.app');
		expect(listing.builtInApps).toContainEqual({
			label: '1Password',
			category: 'password-manager',
		});
		await service.addRule('domain', 'https://bank.example.com/x');
		expect(await service.removeRule('bank.example.com')).toMatchObject({ match: 'domain' });
		expect(await service.removeRule(rule.id)).toMatchObject({ id: rule.id });
		expect(await service.removeRule('nope')).toBeNull();
		await expect(service.addRule('domain', 'not a domain')).rejects.toThrow(/not a domain/);
		await service.stop();
	});
});

describe('private browser windows', () => {
	const incognito = { window: { title: 'Bank - Google Chrome (Incognito)' } };

	it('are dropped by default and recorded once the user opts in', async () => {
		const service = makeService();
		await service.start();
		expect(await service.ingest(textEvent('secret', incognito))).toBe(false);

		await service.setConfig({ skipPrivateWindows: false });
		const configure = sent.filter((c) => c.cmd === 'configure').at(-1) as Record<string, unknown>;
		expect(configure.skipPrivateWindows).toBe(false);
		expect(await service.ingest(textEvent('opted in', incognito))).toBe(true);

		await service.setConfig({ skipPrivateWindows: true });
		expect(await service.ingest(textEvent('secret again', incognito))).toBe(false);
		await service.stop();
	});
});

describe('app mode (exclude / include)', () => {
	const notes = { id: 'com.apple.Notes', name: 'Notes', pid: 7 };

	it('include mode records only the record-only list; ignore rules still win', async () => {
		const service = makeService();
		await service.start();
		const added = await service.addRule('app', 'com.apple.Notes', 'record');
		expect(added.rule).toMatchObject({ action: 'record', value: 'com.apple.notes' });
		expect(added.rule.id).toMatch(/^record-app-/);
		// Exclude mode: a record rule changes nothing, Slack is still recorded.
		expect(await service.ingest(textEvent('slack while excluding'))).toBe(true);
		let configure = sent.filter((c) => c.cmd === 'configure').at(-1) as Record<string, unknown>;
		expect(configure.allowApps).toBeUndefined();

		await service.setConfig({ appMode: 'include' });
		configure = sent.filter((c) => c.cmd === 'configure').at(-1) as Record<string, unknown>;
		expect(configure.allowApps).toEqual(['com.apple.notes']);
		expect(await service.ingest(textEvent('slack while including'))).toBe(false);
		expect(await service.ingest(textEvent('notes', { app: notes }))).toBe(true);

		// An ignore rule for the same app wins over the record-only list.
		await service.addRule('app', 'Notes', 'ignore');
		expect(await service.ingest(textEvent('notes again', { app: notes }))).toBe(false);
		expect(service.listRules().rules.map((r) => r.action)).toEqual(['record', 'ignore']);
		await service.stop();
	});

	it('an empty include list records nothing, and record rules are app-only', async () => {
		const service = makeService();
		await service.start();
		await service.setConfig({ appMode: 'include' });
		expect(await service.ingest(textEvent('anything'))).toBe(false);
		const configure = sent.filter((c) => c.cmd === 'configure').at(-1) as Record<string, unknown>;
		expect(configure.allowApps).toEqual([]);
		await expect(service.addRule('domain', 'bank.example.com', 'record')).rejects.toThrow(
			/Only apps/
		);
		await service.stop();
	});

	it('removing by value can target one list when an app sits on both', async () => {
		const service = makeService();
		await service.start();
		await service.addRule('app', 'Slack', 'ignore');
		await service.addRule('app', 'Slack', 'record');
		expect(await service.removeRule('Slack', 'record')).toMatchObject({ action: 'record' });
		expect(service.listRules().rules).toEqual([expect.objectContaining({ action: 'ignore' })]);
		expect(await service.removeRule('Slack')).toMatchObject({ action: 'ignore' });
		await service.stop();
	});
});

describe('activity and known apps', () => {
	it('summarizes the open segment by app and offers apps seen this session', async () => {
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('one'));
		now += 60_000;
		await service.ingest(
			textEvent('two', { app: { id: 'com.apple.Notes', name: 'Notes', pid: 7 } })
		);
		// Seen but kept off disk by a rule: still offered in the app list.
		await service.addRule('app', 'Zoom', 'ignore');
		await service.ingest(textEvent('z', { app: { id: 'us.zoom.xos', name: 'Zoom', pid: 8 } }));

		const activity = await service.activity({ sinceMs: T0 });
		expect(activity.totalEvents).toBe(2);
		expect(activity.buckets).toHaveLength(1);
		const slack = activity.apps.find((a) => a.id === 'com.tinyspeck.slackmacgap')!;
		expect(slack).toMatchObject({ name: 'Slack', events: 1, activeMs: 60_000 });

		const known = await service.knownApps();
		expect(known.map((a) => a.id)).toEqual(
			expect.arrayContaining(['com.tinyspeck.slackmacgap', 'com.apple.Notes', 'us.zoom.xos'])
		);
		expect(known.find((a) => a.id === 'us.zoom.xos')).toMatchObject({ events: 0 });
		await service.stop();
	});
});

describe('clear', () => {
	it('clears since a time (including the open segment) and clears all', async () => {
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('one'));
		now = T0 + 900_000 + 5;
		await service.ingest(textEvent('two'));
		const recent = await service.clear({ sinceMs: T0 + 900_000 });
		expect(recent.deletedSegments).toBe(1);
		expect(service.status().currentSegment).toBeNull();
		expect(fs.existsSync(storeFile('segments', '2026-10-03', '1415Z.jsonl'))).toBe(true);
		expect(fs.existsSync(storeFile('segments', '2026-10-03', '1430Z.jsonl'))).toBe(false);
		await service.ingest(textEvent('three'));
		const all = await service.clear({ all: true });
		expect(all.deletedSegments).toBe(2);
		expect(fs.existsSync(storeFile('segments'))).toBe(false);
		expect(fs.existsSync(storeFile('config.json'))).toBe(true);
		await expect(service.clear({})).rejects.toThrow();
		await service.stop();
	});
});

describe('re-redaction of stored text', () => {
	const OLD_SEGMENT = ['segments', '2026-10-03', '1400Z.jsonl'] as const;

	function seedOldCode(): void {
		// A line stored before the one-time-code rules existed.
		const line = JSON.stringify({
			...textEvent('482913 is your Luma sign-in code'),
			ts: new Date(T0 - 60_000).toISOString(),
			seq: 0,
		});
		fs.mkdirSync(path.dirname(storeFile(...OLD_SEGMENT)), { recursive: true });
		fs.writeFileSync(storeFile(...OLD_SEGMENT), `${line}\n`);
	}

	it('scrubs stored codes once at start and marks the rules version', async () => {
		seedOldCode();
		const logs: string[] = [];
		const service = makeService({ log: (_level, message) => logs.push(message) });
		await service.start();
		// The log line comes last: the pass writes its marker file first.
		await vi.waitFor(() => expect(logs.some((l) => l.includes('re-redaction'))).toBe(true), {
			interval: 5,
		});
		expect(fs.existsSync(storeFile('redaction.json'))).toBe(true);
		const stored = fs.readFileSync(storeFile(...OLD_SEGMENT), 'utf-8');
		expect(stored).not.toContain('482913');
		expect(JSON.parse(stored).seq).toBe(0);
		const logLine = logs.find((l) => l.includes('re-redaction'));
		expect(logLine).toContain('1 event(s) in 1 of 1 segment(s)');
		expect(logLine).not.toContain('Luma');
		await service.stop();

		// Already at this version: a restart leaves the store alone.
		fs.writeFileSync(storeFile(...OLD_SEGMENT), stored.replace('[REDACTED_CODE]', '111111 x'));
		await service.start();
		await service.redactStored({ dryRun: true });
		expect(fs.readFileSync(storeFile(...OLD_SEGMENT), 'utf-8')).toContain('111111 x');
		await service.stop();
	});

	// stop() used to return with the startup pass still rewriting the store, so
	// its files and markers landed after Computer History was off.
	it('stops the startup pass before stop() returns', async () => {
		seedOldCode();
		const service = makeService();
		await service.start();
		await service.stop();
		const listStore = () => fs.readdirSync(storeFile(), { recursive: true }).sort();
		const atStop = listStore();
		const segmentAtStop = fs.readFileSync(storeFile(...OLD_SEGMENT), 'utf-8');
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(listStore()).toEqual(atStop);
		expect(fs.readFileSync(storeFile(...OLD_SEGMENT), 'utf-8')).toBe(segmentAtStop);
	});

	it('skips the segment being written', async () => {
		// Marked current, so no start-time pass races the explicit one.
		fs.mkdirSync(storeFile(), { recursive: true });
		fs.writeFileSync(
			storeFile('redaction.json'),
			JSON.stringify({ version: SCREEN_REDACTION_VERSION })
		);
		fs.writeFileSync(storeFile('purged-built-ins.json'), JSON.stringify(allBuiltInValues()));
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('hello'));
		seedOldCode();
		const counts = await service.redactStored();
		expect(counts).toMatchObject({ skippedOpen: 1, changedEvents: 1, segments: 1 });
		expect(segmentEvents().map((e) => e.text)).toEqual(['hello']);
		await service.stop();
	});

	it('removes events of apps excluded after they were recorded, once per exclusion list', async () => {
		// Rules current, exclusion list never purged: the pass is due for the purge alone.
		fs.mkdirSync(storeFile(), { recursive: true });
		fs.writeFileSync(
			storeFile('redaction.json'),
			JSON.stringify({ version: SCREEN_REDACTION_VERSION })
		);
		const prompt = { app: { id: 'com.apple.SecurityAgent', name: 'SecurityAgent' } };
		const at = (ms: number, seq: number, text: string, extra = {}) =>
			JSON.stringify({ ...textEvent(text, extra), ts: new Date(ms).toISOString(), seq });
		const mixed = ['segments', '2026-10-03', '1400Z.jsonl'] as const;
		const onlyPrompt = ['segments', '2026-10-03', '1345Z.jsonl'] as const;
		fs.mkdirSync(path.dirname(storeFile(...mixed)), { recursive: true });
		const keep = at(T0 - 60_000, 1, 'hello');
		fs.writeFileSync(storeFile(...mixed), `${at(T0 - 120_000, 0, 'Password:', prompt)}\n${keep}\n`);
		fs.writeFileSync(storeFile(...onlyPrompt), `${at(T0 - 1_000_000, 0, 'Touch ID', prompt)}\n`);
		const entry = (file: string) =>
			JSON.stringify({ file, start: 's', end: 'e', events: 2, bytes: 9, apps: {} });
		fs.writeFileSync(
			storeFile('index.jsonl'),
			`${entry(onlyPrompt.join('/'))}\n${entry(mixed.join('/'))}\n`
		);
		const logs: string[] = [];
		const service = makeService({ log: (_level, message) => logs.push(message) });
		await service.start();
		await vi.waitFor(() => expect(logs.some((l) => l.includes('re-redaction'))).toBe(true), {
			interval: 5,
		});

		expect(fs.readFileSync(storeFile(...mixed), 'utf-8')).toBe(`${keep}\n`);
		expect(fs.existsSync(storeFile(...onlyPrompt))).toBe(false);
		const index = parseIndexText(fs.readFileSync(storeFile('index.jsonl'), 'utf-8'));
		expect(index).toHaveLength(1);
		expect(index[0]).toMatchObject({ file: mixed.join('/'), events: 1 });
		expect(Object.keys(index[0].apps)).not.toContain('com.apple.SecurityAgent');
		const logLine = logs.find((l) => l.includes('re-redaction'));
		expect(logLine).toContain('2 excluded-app event(s) removed, 1 segment(s) deleted');
		expect(logLine).not.toContain('Password');
		expect(JSON.parse(fs.readFileSync(storeFile('purged-built-ins.json'), 'utf-8'))).toEqual(
			allBuiltInValues()
		);
		await service.stop();
	});
});

describe('requestAccessibility', () => {
	it('macOS prompts and opens the Accessibility pane only when not trusted', async () => {
		const trusted = vi.fn((prompt: boolean) => !prompt && false);
		const openPane = vi.fn(async () => {});
		const service = makeService({
			isMacAccessibilityTrusted: trusted,
			openMacAccessibilitySettings: openPane,
		});
		const prompted = await service.requestAccessibility();
		expect(prompted.outcome).toBe('prompted');
		expect(prompted.detail).toContain('Privacy & Security > Accessibility');
		expect(trusted).toHaveBeenCalledWith(true);
		expect(openPane).toHaveBeenCalledTimes(1);

		const grantedPane = vi.fn(async () => {});
		const granted = makeService({
			isMacAccessibilityTrusted: () => true,
			openMacAccessibilitySettings: grantedPane,
		});
		const result = await granted.requestAccessibility();
		expect(result.outcome).toBe('granted');
		// Every outcome carries a message, so the button never reads as dead.
		expect(result.detail).toBeTruthy();
		expect(grantedPane).not.toHaveBeenCalled();
	});

	it('macOS asks the helper for every app when Electron sees only partial trust', async () => {
		// macOS 27.3+: Electron's check is true when only some apps were allowed,
		// while the helper, which checks every app, reports denied.
		const trusted = vi.fn(() => true);
		const openPane = vi.fn(async () => {});
		const service = makeService({
			isMacAccessibilityTrusted: trusted,
			openMacAccessibilitySettings: openPane,
		});
		await service.start();
		await service.ingest({
			v: 1,
			ts: new Date(now).toISOString(),
			kind: 'helper.status',
			status: { version: '0.1.0', platform: 'macos', state: 'blocked', permission: 'denied' },
		});
		const result = await service.requestAccessibility();
		expect(result.outcome).toBe('prompted');
		expect(result.detail).toContain('All Apps');
		expect(sent.at(-1)).toEqual({ cmd: 'enable-accessibility' });
		expect(trusted).not.toHaveBeenCalledWith(true);
		expect(openPane).toHaveBeenCalledTimes(1);
		await service.stop();
	});

	it('macOS still returns the instructions when the settings pane cannot open', async () => {
		const log = vi.fn();
		const service = makeService({
			isMacAccessibilityTrusted: () => false,
			openMacAccessibilitySettings: async () => {
				throw new Error('no handler');
			},
			log,
		});
		const result = await service.requestAccessibility();
		expect(result.outcome).toBe('prompted');
		expect(result.detail).toContain('Privacy & Security > Accessibility');
		expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('no handler'));
	});

	it("status reports Maestro's own macOS trust even with no helper", () => {
		let trusted = false;
		const service = makeService({ isMacAccessibilityTrusted: () => trusted });
		expect(service.status().helperStatus).toBeNull();
		expect(service.status().appAccessibility).toBe('denied');
		trusted = true;
		expect(service.status().appAccessibility).toBe('granted');
		const linux = makeService({ platform: 'linux', isMacAccessibilityTrusted: () => true });
		expect(linux.status().appAccessibility).toBeNull();
	});

	it('Linux asks the running helper; Windows needs nothing', async () => {
		const linux = makeService({ platform: 'linux' });
		expect((await linux.requestAccessibility()).outcome).toBe('helper-not-running');
		await linux.start();
		expect((await linux.requestAccessibility()).outcome).toBe('enabled');
		expect(sent.at(-1)).toEqual({ cmd: 'enable-accessibility' });
		await linux.stop();
		const windows = makeService({ platform: 'win32' });
		expect(await windows.requestAccessibility()).toEqual({
			platform: 'windows',
			outcome: 'not_required',
		});
	});
});

describe('wiring', () => {
	it('routes supervisor messages into ingest', async () => {
		const service = makeService();
		await service.start();
		supervisorDeps!.onMessage(textEvent('via supervisor'));
		await vi.waitFor(() => expect(segmentEvents()).toHaveLength(1));
		const q = await service.query({ grep: /supervisor/i });
		expect(q.events).toHaveLength(1);
		await service.stop();
	});
});

describe('security hardening', () => {
	it('an app rule by NAME drops the app, and the add result shows what it matches', async () => {
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('before the rule'));
		const added = await service.addRule('app', 'Slack');
		expect(added.matches).toEqual([{ id: 'com.tinyspeck.slackmacgap', name: 'Slack' }]);
		expect(await service.ingest(textEvent('after the rule'))).toBe(false);
		expect((await service.addRule('app', 'NoSuchApp')).matches).toEqual([]);
		await service.stop();
	});

	it('serializes concurrent config writes (fixed .tmp name) without ENOENT', async () => {
		const service = makeService();
		await service.start();
		await Promise.all([
			service.pause(60_000),
			service.addRule('domain', 'a.example.com'),
			service.addRule('domain', 'b.example.com'),
			service.setConfig({ retentionDays: 7 }),
			service.resume(),
		]);
		const onDisk = JSON.parse(fs.readFileSync(storeFile('config.json'), 'utf-8'));
		expect(onDisk.rules).toHaveLength(2);
		expect(onDisk.retentionDays).toBe(7);
		await service.stop();
	});

	it('creates and tightens the store owner-only (POSIX)', async () => {
		if (process.platform === 'win32') return;
		fs.mkdirSync(storeFile(), { recursive: true, mode: 0o755 });
		fs.chmodSync(storeFile(), 0o755);
		const service = makeService();
		await service.start();
		const mode = (p: string) => fs.statSync(p).mode & 0o777;
		expect(mode(storeFile())).toBe(0o700);
		expect(mode(storeFile('config.json'))).toBe(0o600);
		expect(mode(storeFile('SCHEMA.md'))).toBe(0o600);
		await service.stop();
	});

	it('pre-truncates text before redaction and still marks it truncated', async () => {
		const service = makeService();
		await service.start();
		await service.ingest(textEvent('a-'.repeat(200_000)));
		const [e] = segmentEvents();
		expect(e.text!.length).toBeLessThanOrEqual(8192);
		expect(e.truncated).toBe(true);
		await service.stop();
	});
});

describe('a digest being written while its history is cleared', () => {
	it.each([
		['15-minute digest', '0900Z.md'],
		['roll-up', '6h-0600Z.md'],
	])('leaves no %s behind', async (_kind, name) => {
		const day = storeFile('digests', '2026-10-03');
		const segments = storeFile('segments', '2026-10-03');
		fs.mkdirSync(day, { recursive: true });
		fs.mkdirSync(segments, { recursive: true });
		fs.writeFileSync(
			storeFile('config.json'),
			JSON.stringify({ digests: { enabled: true, agentId: 'agent-1', rollup: true } })
		);
		// Work a start catches up on: a closed segment without a digest, or a block without a roll-up.
		if (name === '0900Z.md') {
			const start = '2026-10-03T09:00:00.000Z';
			fs.writeFileSync(path.join(segments, '0900Z.jsonl'), '{}\n');
			const line = { file: 'segments/2026-10-03/0900Z.jsonl', start, end: start };
			fs.writeFileSync(
				storeFile('index.jsonl'),
				`${JSON.stringify({ ...line, events: 12, bytes: 3, apps: {} })}\n`
			);
		} else fs.writeFileSync(path.join(day, '0700Z.md'), '- morning work');

		const writing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		pausePublish.at = (file) => {
			if (path.basename(file) !== name) return undefined;
			writing.resolve();
			return release.promise;
		};
		const published = Promise.withResolvers<void>();
		pausePublish.done = (file) => {
			if (path.basename(file) === name) published.resolve();
		};
		const service = makeService({
			getConsult: () => async () => ({ success: true, answer: '- private work' }),
		});
		try {
			await service.start();
			await writing.promise;
			const cleared = service.clear({ sinceMs: Date.parse('2026-10-03T06:00:00.000Z') });
			// A clear that does not wait for the write is over by now; one that does cannot be.
			await Promise.race([cleared, new Promise((resolve) => setTimeout(resolve, 200))]);
			release.resolve();
			await published.promise;
			await cleared;
			await service.stop();
			expect(fs.existsSync(path.join(day, name))).toBe(false);
		} finally {
			release.resolve();
			pausePublish.at = pausePublish.done = undefined;
			await service.stop();
		}
	});
});

describe('digests and clear', () => {
	it('clear --since removes roll-ups whose block overlaps the range and reports digest status', async () => {
		const service = makeService();
		await service.start();
		const day = storeFile('digests', '2026-10-03');
		fs.mkdirSync(day, { recursive: true });
		fs.writeFileSync(path.join(day, '6h-0600Z.md'), '# keep');
		fs.writeFileSync(path.join(day, '6h-1200Z.md'), '# goes');
		await service.clear({ sinceMs: T0 });
		expect(fs.existsSync(path.join(day, '6h-0600Z.md'))).toBe(true);
		expect(fs.existsSync(path.join(day, '6h-1200Z.md'))).toBe(false);
		expect(service.status().digests).toMatchObject({
			pending: 0,
			last15mAt: null,
			lastRollupAt: null,
			lastDailyAt: null,
		});
		await service.stop();
	});
});
