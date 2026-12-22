/**
 * @file cue-fleet.test.ts
 * @description Tests for `cue fleet`: how `--hour` resolves to a local hour,
 * the `get_cue_fleet` request it sends, its JSON and text output, and the
 * error paths (bad `--hour`, error frame, no summary, a failed bridge call).
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/maestro-client')>()),
	withMaestroClient: vi.fn(),
}));

import { cueFleet, resolveFleetHourStart } from '../../../cli/commands/cue-fleet';
import { UnsupportedCommandError, withMaestroClient } from '../../../cli/services/maestro-client';
import { ExitCode } from '../../../cli/exit-codes';
import type { CueFlowStep } from '../../../shared/cue/fleet-flows';
import type { CueFleetRunGroup, CueFleetSummary } from '../../../shared/cue/fleet-summary';

const HOUR = 3_600_000;
/** 10:30 local time on 2026-12-21. */
const NOW = new Date(2026, 11, 21, 10, 30).getTime();
const localHour = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime();

describe('resolveFleetHourStart', () => {
	it('picks the most recent local hour HH at or before now', () => {
		expect(resolveFleetHourStart('9', NOW)).toBe(localHour(21, 9));
		expect(resolveFleetHourStart('09', NOW)).toBe(localHour(21, 9));
		expect(resolveFleetHourStart('0', NOW)).toBe(localHour(21, 0));
		// The current hour counts: it has started.
		expect(resolveFleetHourStart('10', NOW)).toBe(localHour(21, 10));
		// Later today has not happened yet, so it is yesterday's.
		expect(resolveFleetHourStart('11', NOW)).toBe(localHour(20, 11));
		expect(resolveFleetHourStart('23', NOW)).toBe(localHour(20, 23));
	});

	it('trims surrounding whitespace', () => {
		expect(resolveFleetHourStart(' 7 ', NOW)).toBe(localHour(21, 7));
	});

	it('rejects an hour past 23', () => {
		expect(resolveFleetHourStart('24', NOW)).toBeNull();
		expect(resolveFleetHourStart('99', NOW)).toBeNull();
	});

	it('reads a bare date as local midnight, not UTC midnight', () => {
		expect(resolveFleetHourStart('2026-12-20', NOW)).toBe(new Date(2026, 11, 20).getTime());
		expect(resolveFleetHourStart('2026-02-30', NOW)).toBeNull();
	});

	it('rounds a timestamp down to its local hour', () => {
		expect(resolveFleetHourStart('2026-12-20T15:45:12', NOW)).toBe(localHour(20, 15));
		expect(resolveFleetHourStart('2026-12-20T15:00:00', NOW)).toBe(localHour(20, 15));

		const parsed = Date.parse('2026-12-19T08:59:59Z');
		const start = resolveFleetHourStart('2026-12-19T08:59:59Z', NOW)!;
		expect(new Date(start).getMinutes()).toBe(0);
		expect(new Date(start).getSeconds()).toBe(0);
		expect(start).toBeLessThanOrEqual(parsed);
		expect(parsed - start).toBeLessThan(HOUR);
	});

	it('returns null for junk', () => {
		expect(resolveFleetHourStart('noon', NOW)).toBeNull();
		expect(resolveFleetHourStart('', NOW)).toBeNull();
		expect(resolveFleetHourStart('9am', NOW)).toBeNull();
	});

	it('rejects a date or time that does not exist instead of rolling it over', () => {
		// V8 reads 2026-02-30 as March 2 and 2026-04-31 as May 1.
		expect(resolveFleetHourStart('2026-13-01', NOW)).toBeNull();
		expect(resolveFleetHourStart('2026-02-29', NOW)).toBeNull();
		expect(resolveFleetHourStart('2026-02-30T15:00:00', NOW)).toBeNull();
		expect(resolveFleetHourStart('2026-04-31T10:00:00+02:00', NOW)).toBeNull();
		expect(resolveFleetHourStart('2026-12-20T24:00', NOW)).toBeNull();
		expect(resolveFleetHourStart('2026-12-20T10:60', NOW)).toBeNull();
		// A leap day that exists still parses.
		expect(resolveFleetHourStart('2028-02-29', NOW)).toBe(new Date(2028, 1, 29).getTime());
	});

	it('finds the hour start in a zone with a 30-minute DST shift', () => {
		const original = process.env.TZ;
		process.env.TZ = 'Australia/Lord_Howe';
		try {
			// 2026-10-04: clocks jump from 02:00 (+10:30) to 02:30 (+11:00).
			// Now is 03:10 local, 16:10 UTC the day before.
			const now = Date.UTC(2026, 9, 3, 16, 10);
			// 01:00 local is 14:30 UTC. Stepping back whole hours from 03:00
			// lands on 15:00 UTC, which is 01:30 local: mid-hour.
			const start = resolveFleetHourStart('1', now)!;
			expect(start).toBe(Date.UTC(2026, 9, 3, 14, 30));
			expect(new Date(start).getHours()).toBe(1);
			expect(new Date(start).getMinutes()).toBe(0);

			// Hour 2 that day starts at 02:30 (02:00-02:30 does not exist).
			// Minutes back from 03:15 would give 02:00, which is 01:30 local.
			const late = Date.UTC(2026, 9, 3, 16, 15);
			const two = resolveFleetHourStart('2', late)!;
			expect(two).toBe(Date.UTC(2026, 9, 3, 15, 30));
			expect(new Date(two).getHours()).toBe(2);
			expect(new Date(two).getMinutes()).toBe(30);
		} finally {
			if (original === undefined) delete process.env.TZ;
			else process.env.TZ = original;
		}
	});

	it('returns null for input V8 leniently reads as a year-2001 date', () => {
		// `Date.parse('-1')` and `Date.parse('abc 12')` are finite in V8 (2001-01-01
		// and 2001-12-01), so without a format check `--hour -1` lists an hour from 2001.
		expect(resolveFleetHourStart('-1', NOW)).toBeNull();
		expect(resolveFleetHourStart('abc 12', NOW)).toBeNull();
	});
});

function tally(runs = 0, runtimeMs = 0, failed = 0) {
	return { runs, runtimeMs, failed };
}

function step(label: string, pipelineName: string, agentName: string): CueFlowStep {
	return {
		key: `${pipelineName}\u0000${label}`,
		number: 1,
		subscriptionName: label,
		pipelineName,
		label,
		agentIds: [agentName.toLowerCase()],
		agentNames: [agentName],
		enabled: true,
		status: 'ok',
		consecutiveFailures: 0,
		handsOff: false,
		loopsBackTo: [],
		alsoAfter: [],
		fanIn: false,
		children: [],
	};
}

function makeSummary(overrides: Partial<CueFleetSummary> = {}): CueFleetSummary {
	const hours = Array.from({ length: 24 }, (_, i) => {
		const startMs = localHour(21, 10) - (23 - i) * HOUR;
		return {
			startMs,
			endMs: startMs + HOUR,
			hour: new Date(startMs).getHours(),
			work: tally(),
			heartbeat: tally(),
		};
	});
	// 9 AM: 3 runs, 1 failed, plus 5 heartbeats.
	hours[22].work = tally(3, 9_000, 1);
	hours[22].heartbeat = tally(5, 500, 0);
	return {
		generatedAtMs: NOW,
		engineEnabled: true,
		historyAvailable: true,
		retentionDays: 7,
		pipelineCount: 2,
		agentCount: 2,
		queued: 2,
		running: 1,
		hours,
		totals: { work: tally(3, 9_000, 1), heartbeat: tally(5, 500, 0) },
		upcoming: [],
		upcomingFires: [
			{
				hourStartMs: localHour(21, 11),
				firstAtMs: localHour(21, 11),
				fires: 1,
				estRuntimeMs: 0,
				heartbeat: true,
				subscriptionName: 'Inbox Sweep',
				pipelineName: 'Inbox Sweep',
				sessionId: 'alpha',
				sessionName: 'Alpha',
			},
			{
				hourStartMs: localHour(21, 14),
				firstAtMs: localHour(21, 14),
				fires: 2,
				estRuntimeMs: 0,
				heartbeat: false,
				subscriptionName: 'Nightly Digest',
				pipelineName: 'Nightly Digest',
				sessionId: 'alpha',
				sessionName: 'Alpha',
			},
		],
		chains: {
			chains: [
				{
					id: 'chain-1',
					pipelineNames: ['Nightly Digest', 'Inbox Sweep'],
					nodes: [
						{ id: 'n1', kind: 'subscription', label: 'Nightly Digest', agentNames: ['Alpha'] },
						{ id: 'n2', kind: 'subscription', label: 'Inbox Sweep', agentNames: ['Bravo'] },
					],
					edges: [{ from: 'n1', to: 'n2', declared: false, observedRuns: 4, inCycle: false }],
					hasCycle: false,
				},
			],
			chainingPipelines: 2,
			totalPipelines: 2,
		},
		flows: {
			totalPipelines: 3,
			chainPipelines: 2,
			flows: [
				{
					id: 'root-1',
					kind: 'schedule',
					event: 'time.scheduled',
					trigger: 'Daily 14:00',
					nextFireMs: NOW + 3 * 3_600_000 + 30 * 60_000,
					steps: [
						{
							...step('Nightly Digest', 'Nightly Digest', 'Alpha'),
							detail: 'pull overnight mail',
							children: [
								{
									...step('step 2', 'Inbox Sweep', 'Bravo'),
									number: 2,
									status: 'failed',
									consecutiveFailures: 3,
									handsOff: true,
								},
							],
						},
					],
					stepCount: 2,
					failedAtStep: 2,
					enabled: true,
					pipelineNames: ['Inbox Sweep', 'Nightly Digest'],
					agentIds: ['alpha', 'bravo'],
					needsAttention: true,
					hasLoop: false,
				},
				{
					id: 'orphan-1',
					kind: 'orphan',
					trigger: 'Source switched off',
					triggerDetail: 'waits on "draft", which is off',
					steps: [{ ...step('Weekly Notes', 'Weekly Notes', 'Alpha'), status: 'never' }],
					stepCount: 1,
					enabled: true,
					pipelineNames: ['Weekly Notes'],
					agentIds: ['alpha'],
					needsAttention: false,
					hasLoop: false,
				},
			],
		},
		attention: [
			{
				kind: 'failing',
				label: 'failing',
				severity: 'error',
				items: [
					{
						key: 'alpha Inbox Sweep',
						sessionId: 'alpha',
						sessionName: 'Alpha',
						subscriptionName: 'Inbox Sweep',
						pipelineName: 'Inbox Sweep',
						detail: '3 failed runs in a row',
					},
				],
			},
		],
		...overrides,
	} as CueFleetSummary;
}

const hourRuns: CueFleetRunGroup[] = [
	{
		sessionId: 'alpha',
		sessionName: 'Alpha',
		subscriptionName: 'Nightly Digest',
		pipelineName: 'Nightly Digest',
		eventType: 'time.scheduled',
		heartbeat: false,
		outputPhase: false,
		runs: 3,
		runtimeMs: 90_000,
		failed: 1,
		lastAtMs: localHour(21, 9) + 5 * 60_000,
	},
	{
		sessionId: 'bravo',
		sessionName: 'Bravo',
		subscriptionName: 'Retired Job',
		pipelineName: '',
		eventType: 'time.scheduled',
		heartbeat: false,
		outputPhase: false,
		runs: 1,
		runtimeMs: 2_000,
		failed: 0,
		lastAtMs: localHour(21, 9) + 10 * 60_000,
	},
];

function mockBridge(reply: unknown) {
	const sent: Record<string, unknown>[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
				sent.push(payload);
				return Promise.resolve(reply);
			}),
		} as never)
	);
	return sent;
}

describe('cue fleet', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	const logged = () => logSpy.mock.calls.map((c) => String(c[0])).join('\n');

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe('request', () => {
		it('asks for the summary only, heartbeats off, by default', async () => {
			const sent = mockBridge({ type: 'cue_fleet', summary: makeSummary() });
			await cueFleet({ json: true });
			expect(sent).toEqual([
				{ type: 'get_cue_fleet', hourStartMs: undefined, includeHeartbeats: false },
			]);
		});

		it('sends the resolved hour and the heartbeat flag', async () => {
			const sent = mockBridge({ type: 'cue_fleet', summary: makeSummary(), hourRuns });
			await cueFleet({ hour: '9', heartbeats: true, json: true });
			expect(sent).toEqual([
				{ type: 'get_cue_fleet', hourStartMs: localHour(21, 9), includeHeartbeats: true },
			]);
		});
	});

	describe('JSON output', () => {
		it('prints the summary and no hourRuns key when none came back', async () => {
			const summary = makeSummary();
			mockBridge({ type: 'cue_fleet', summary, requestId: 'r1', timestamp: 1 });
			await cueFleet({ json: true });

			expect(logSpy).toHaveBeenCalledTimes(1);
			const out = JSON.parse(String(logSpy.mock.calls[0][0]));
			expect(out).toEqual({ summary });
			expect(exitSpy).not.toHaveBeenCalled();
		});

		it('prints the hour runs alongside the summary', async () => {
			const summary = makeSummary();
			mockBridge({ type: 'cue_fleet', summary, hourRuns });
			await cueFleet({ hour: '9', json: true });

			const out = JSON.parse(String(logSpy.mock.calls[0][0]));
			expect(out).toEqual({ summary, hourRuns });
		});
	});

	describe('text output', () => {
		it('prints the header, hours, upcoming fires, flows and attention', async () => {
			mockBridge({ type: 'cue_fleet', summary: makeSummary() });
			await cueFleet({});

			const out = logged();
			expect(out).toContain(
				'2 pipelines · 2 agents · 3 runs, last 24h (+5 heartbeats) · 1 running · 2 queued · 1 failing'
			);
			expect(out).not.toContain('Cue engine is off');
			// Only the hour with work is listed; heartbeats are not counted.
			expect(out).toMatch(/9 AM\s+3 runs {2}1 failed/);
			expect(out).toContain('Next 8h, from schedules');
			// The heartbeat fire is hidden, the scheduled one shows with its count.
			expect(out).toContain('Nightly Digest / Nightly Digest x2');
			expect(out).not.toMatch(/Inbox Sweep \/ Inbox Sweep$/m);
			expect(out).toContain('Flows: 3 pipelines · 2 chain');
			expect(out).toContain('  On a schedule');
			// The pipelines it is made of, as the old chain list printed them.
			expect(out).toContain(
				'    Daily 14:00 · next in 3h 30m  (2 steps, failed at step 2) · pipelines Inbox Sweep, Nightly Digest'
			);
			expect(out).toContain('      ok   [Alpha] Nightly Digest · "pull overnight mail"');
			expect(out).toContain(
				'      FAIL -> [Bravo] step 2 · failed 3 runs · hands off to another agent'
			);
			// The orphan group is listed last, with why nothing reaches it.
			expect(out).toMatch(
				/No trigger reaches it\n {4}Source switched off · waits on "draft", which is off {2}\(1 step\) · pipeline Weekly Notes/
			);
			expect(out).not.toContain('What triggers what');
			expect(out).toContain('Needs attention');
			expect(out).toContain('Inbox Sweep / Inbox Sweep (Alpha): 3 failed runs in a row');
		});

		it('counts heartbeats in when asked', async () => {
			mockBridge({ type: 'cue_fleet', summary: makeSummary() });
			await cueFleet({ heartbeats: true });

			const out = logged();
			expect(out).toContain('2 pipelines · 2 agents · 8 runs, last 24h · 1 running');
			expect(out).not.toContain('heartbeats)');
			expect(out).toMatch(/9 AM\s+8 runs {2}1 failed/);
			expect(out).toMatch(/Inbox Sweep \/ Inbox Sweep$/m);
		});

		it('says when the engine is off, nothing is scheduled, and all is well', async () => {
			mockBridge({
				type: 'cue_fleet',
				summary: makeSummary({ engineEnabled: false, upcomingFires: [], attention: [] }),
			});
			await cueFleet({});

			const out = logged();
			expect(out).toContain('Cue engine is off: nothing below will fire.');
			expect(out).toContain('Next 8h, from schedules: nothing scheduled');
			expect(out).toContain('All good.');
			expect(out).toContain('· 0 failing');
		});

		it('names failures under the alert threshold beside failing, as the Dashboard strip does', async () => {
			mockBridge({
				type: 'cue_fleet',
				summary: makeSummary({
					attention: [
						{
							kind: 'failed-last-run',
							label: 'last run failed, under its alert threshold',
							severity: 'warning',
							items: [
								{
									key: 'bravo\u0000next',
									sessionId: 'bravo',
									sessionName: 'Bravo',
									subscriptionName: 'next',
									detail: '1 failed run in a row',
								},
							],
						},
					],
				}),
			});
			await cueFleet({});

			const out = logged();
			expect(out).toContain('· 1 failed last run · 0 failing');
			expect(out).toContain('last run failed, under its alert threshold');
		});

		it('says run history is unavailable instead of printing 0 runs', async () => {
			mockBridge({
				type: 'cue_fleet',
				summary: makeSummary({ engineEnabled: false, historyAvailable: false }),
			});
			await cueFleet({});

			const out = logged();
			expect(out).toContain('run history unavailable');
			expect(out).toContain('Run history is unavailable: the Cue database could not be read.');
			expect(out).not.toMatch(/\d+ runs, last 24h/);
		});

		it('does not say never fired when run history could not be read', async () => {
			const quiet = (historyAvailable: boolean) => {
				const summary = makeSummary({ historyAvailable });
				summary.flows.flows.push({
					...summary.flows.flows[0],
					id: 'quiet',
					kind: 'cli',
					trigger: 'From CLI',
					triggerDetail: undefined,
					nextFireMs: undefined,
					lastRunMs: undefined,
					failedAtStep: undefined,
				});
				return summary;
			};
			mockBridge({ type: 'cue_fleet', summary: quiet(true) });
			await cueFleet({});
			expect(logged()).toMatch(/ {4}From CLI · never fired {2}\(/);

			logSpy.mockClear();
			mockBridge({ type: 'cue_fleet', summary: quiet(false) });
			await cueFleet({});
			expect(logged()).toMatch(/ {4}From CLI {2}\(/);
			expect(logged()).not.toContain('never fired');
		});

		it('lists what ran in one hour, naming runs no cue.yaml declares any more', async () => {
			mockBridge({ type: 'cue_fleet', summary: makeSummary(), hourRuns });
			await cueFleet({ hour: '9' });

			const out = logged();
			expect(out).toContain('(heartbeats hidden; --heartbeats shows them)');
			expect(out).toContain('9 AM');
			expect(out).toMatch(/3x {2}Nightly Digest \/ Nightly Digest on Alpha {2}\S.* {2}1 failed/);
			expect(out).toMatch(/1x {2}\(not in any cue\.yaml\) \/ Retired Job on Bravo/);
			// The hour view replaces the summary.
			expect(out).not.toContain('Needs attention');
		});

		it('says nothing ran in an empty hour', async () => {
			mockBridge({ type: 'cue_fleet', summary: makeSummary(), hourRuns: [] });
			await cueFleet({ hour: '9', heartbeats: true });

			const out = logged();
			expect(out).toContain('Nothing ran.');
			expect(out).not.toContain('heartbeats hidden');
		});

		it('says an hour is unknown, not empty, when run history is unavailable', async () => {
			mockBridge({
				type: 'cue_fleet',
				summary: makeSummary({ engineEnabled: false, historyAvailable: false }),
				hourRuns: [],
			});
			await cueFleet({ hour: '9' });

			const out = logged();
			expect(out).toContain('what ran in this hour is unknown');
			expect(out).not.toContain('Nothing ran.');
		});
	});

	describe('errors', () => {
		it('rejects a bad --hour before connecting', async () => {
			const sent = mockBridge({ type: 'cue_fleet', summary: makeSummary() });
			await expect(cueFleet({ hour: '24' })).rejects.toThrow('__exit__');

			expect(sent).toHaveLength(0);
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(exitSpy).toHaveBeenCalledWith(1);
			expect(String(errorSpy.mock.calls[0][0])).toContain(
				'--hour expects an hour 0-23 or a timestamp, got "24"'
			);
		});

		it('reports a bad --hour as JSON with --json', async () => {
			mockBridge({});
			await expect(cueFleet({ hour: 'noon', json: true })).rejects.toThrow('__exit__');

			expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
				success: false,
				error: '--hour expects an hour 0-23 or a timestamp, got "noon"',
			});
		});

		it('fails on an error frame from the app', async () => {
			mockBridge({ type: 'error', message: 'Cue engine is not running in the app' });
			await expect(cueFleet({ json: true })).rejects.toThrow('__exit__');

			expect(exitSpy).toHaveBeenCalledWith(1);
			expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
				success: false,
				error: 'Cue engine is not running in the app',
			});
		});

		it('fails when the reply has no summary', async () => {
			mockBridge({ type: 'cue_fleet' });
			await expect(cueFleet({})).rejects.toThrow('__exit__');

			expect(exitSpy).toHaveBeenCalledWith(1);
			expect(String(errorSpy.mock.calls[0][0])).toContain('The app sent no fleet summary');
		});

		it('maps a bridge failure to its exit code', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new UnsupportedCommandError('get_cue_fleet'));
			await expect(cueFleet({ json: true })).rejects.toThrow('__exit__');

			expect(exitSpy).toHaveBeenCalledWith(ExitCode.Unsupported);
			const out = JSON.parse(String(logSpy.mock.calls[0][0]));
			expect(out.success).toBe(false);
			expect(out.error).toContain("does not support the 'get_cue_fleet' command");
		});

		it('prints a plain bridge failure to stderr and exits 1', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('connect ECONNREFUSED'));
			await expect(cueFleet({})).rejects.toThrow('__exit__');

			expect(exitSpy).toHaveBeenCalledWith(ExitCode.GeneralError);
			expect(errorSpy).toHaveBeenCalledWith('Error: connect ECONNREFUSED');
		});
	});
});
