import { appendFileSync, mkdtempSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeTurnError, parseTurn, type ToolCall } from './claudeTurn';
import type { RelayedExchange } from './recordingRelay';
import {
	appendTrialRow,
	armFault,
	coldStart,
	countRepeatedReads,
	pendingTrialRuns,
	planTrial,
	readTrialRows,
	takeTrialRequests,
	TRIAL_ARMS,
	trialStopReason,
	type TrialRow,
	type TrialRun,
} from './tokenTrial';

const arms = TRIAL_ARMS.map((arm) => arm.id);
const plan = (over: Partial<Parameters<typeof planTrial>[0]> = {}): TrialRun[] =>
	planTrial({ tasks: ['a', 'b'], arms, models: ['opus'], repetitions: 3, seed: 's', ...over });
const rowFor = (run: TrialRun, outcome: TrialRow['outcome']): TrialRow =>
	({ ...run, outcome }) as TrialRow;

describe('planTrial', () => {
	it('runs the arms of one block together, each once', () => {
		const runs = plan();
		expect(new Set(runs.map((run) => run.key)).size).toBe(2 * 3 * arms.length);
		for (let at = 0; at < runs.length; at += arms.length) {
			const block = runs.slice(at, at + arms.length);
			expect(new Set(block.map((run) => `${run.task}|${run.repetition}`)).size).toBe(1);
			expect(block.map((run) => run.arm).sort()).toEqual([...arms].sort());
			expect(block.map((run) => run.order)).toEqual(arms.map((_, order) => order));
		}
	});

	it('draws a different order per block and the same one on a restart or a longer trial', () => {
		const orderOf = (runs: TrialRun[], task: string, repetition: number) =>
			runs
				.filter((run) => run.task === task && run.repetition === repetition)
				.map((run) => run.arm)
				.join();
		const runs = plan({ repetitions: 10 });
		const orders = runs.map((run) => orderOf(runs, run.task, run.repetition));
		expect(new Set(orders).size).toBeGreaterThan(10);
		expect(plan({ repetitions: 10 })).toEqual(runs);
		expect(orderOf(plan({ tasks: ['b'], repetitions: 2 }), 'b', 2)).toBe(orderOf(runs, 'b', 2));
	});
});

describe('the results file', () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(path.join(os.tmpdir(), 'token-trial-rows-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it('skips runs that ended, failures included, and survives a line cut short', () => {
		const file = path.join(dir, 'results.jsonl');
		const [passed, failed, timedOut, next, ...rest] = plan();
		expect(readTrialRows(file)).toEqual([]);
		appendTrialRow(file, rowFor(passed, 'pass'));
		appendTrialRow(file, rowFor(failed, 'fail'));
		appendFileSync(file, '{"key":"cut sho');
		appendTrialRow(file, rowFor(timedOut, 'not-comparable'));
		const rows = readTrialRows(file);
		expect(rows.map((row) => row.outcome)).toEqual(['pass', 'fail', 'not-comparable']);
		expect(pendingTrialRuns(plan(), rows)).toEqual([timedOut, next, ...rest]);
	});
});

describe('takeTrialRequests', () => {
	const exchange = (session: string, usage: object): RelayedExchange => ({
		method: 'POST',
		path: '/v1/messages?beta=true',
		requestBody: JSON.stringify({
			model: 'claude-haiku-4-5',
			metadata: { user_id: `{"session_id":"${session}"}` },
		}),
		status: 200,
		responseBody: [
			`data: ${JSON.stringify({ type: 'message_start', message: { usage } })}`,
			`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 50 } })}`,
		].join('\n\n'),
		durationMs: 1,
	});

	it('takes one run’s requests and prices the two cache lifetimes apart', () => {
		const usage = (write1h: number) => ({
			input_tokens: 10,
			cache_creation_input_tokens: 1_000_000,
			cache_read_input_tokens: 0,
			output_tokens: 1,
			cache_creation: { ephemeral_1h_input_tokens: write1h },
		});
		const exchanges = [
			exchange('mine', usage(0)),
			exchange('other', usage(0)),
			exchange('mine', usage(1_000_000)),
		];
		const [short, long] = takeTrialRequests(exchanges, new Set(['mine']));
		expect(short).toMatchObject({ cacheWrite5m: 1_000_000, cacheWrite1h: 0, output: 50 });
		expect(long).toMatchObject({ cacheWrite5m: 0, cacheWrite1h: 1_000_000, output: 50 });
		// Anthropic bills a 1-hour write at 2x input and a 5-minute one at 1.25x.
		expect(long.costUsd / short.costUsd).toBeCloseTo(2 / 1.25, 2);
		expect(exchanges).toHaveLength(1);
		expect(exchanges[0].requestBody).toContain('other');
	});
});

describe('countRepeatedReads', () => {
	const call = (name: string, input: Record<string, unknown>): ToolCall => ({
		id: '',
		name,
		input,
	});

	it('counts one file read two ways, and starts over after an edit', () => {
		const calls = [
			call('Bash', { command: 'cat app.log' }),
			call('Read', { file_path: '/work/app.log' }),
			call('Bash', { command: 'npm test' }),
			call('Edit', { file_path: '/work/a.ts' }),
			call('Bash', { command: 'npm test' }),
			call('Bash', { command: 'npm test' }),
		];
		expect(countRepeatedReads(calls, '/work')).toBe(2);
	});
});

describe('armFault', () => {
	const none = {
		mcpServers: [],
		offeredRetrieveTool: false,
		blocksShortened: 0,
		requestsShortened: 0,
		rtkRewrites: 0,
	};
	const [control, , early, , contextMode] = TRIAL_ARMS;

	it('names a run that did not have what its arm says', () => {
		expect(armFault(control, none)).toBeNull();
		expect(armFault(control, { ...none, requestsShortened: 1 })).toMatch(/shortened/);
		expect(armFault(control, { ...none, rtkRewrites: 1 })).toMatch(/RTK/);
		expect(armFault(early, none)).toMatch(/retrieve tool/);
		expect(armFault(early, { ...none, offeredRetrieveTool: true })).toBeNull();
		const server = 'plugin:context-mode:context-mode';
		expect(armFault(contextMode, { ...none, mcpServers: [`${server}:failed`] })).toMatch(/not/);
		expect(armFault(contextMode, { ...none, mcpServers: [`${server}:connected`] })).toBeNull();
	});
});

describe('coldStart', () => {
	it('names a run whose first request found nothing in the cache', () => {
		const request = (cacheRead: number) => ({ cacheRead }) as TrialRow['requests'][number];
		expect(coldStart([request(13_178), request(0)])).toBeNull();
		expect(coldStart([request(0), request(24_089)])).toMatch(/cold start/);
		expect(coldStart([])).toMatch(/cold start/);
	});
});

describe('trialStopReason', () => {
	/** A turn the CLI refused, as its `stream-json` output prints it. */
	const refused = (error: string, text: string): ClaudeTurnError => {
		const lines = [
			{ type: 'assistant', session_id: 's', error, message: { id: 'm', content: [] } },
			{ type: 'result', session_id: 's', is_error: true, result: text },
		];
		const turn = parseTurn(`${lines.map((line) => JSON.stringify(line)).join('\n')}\n{"type":"cu`);
		return new ClaudeTurnError(text, 'reported', turn);
	};

	it('stops the trial for a usage limit or a lost login, and for nothing else', () => {
		const limit = "You've hit your weekly limit · resets Monday at 9am (America/Chicago)";
		expect(trialStopReason(refused('unknown', limit))).toBe(`usage limit: ${limit}`);
		expect(trialStopReason(refused('rate_limit', 'Too many requests'))).toMatch(/usage limit/);
		expect(trialStopReason(refused('authentication_failed', 'Log in'))).toMatch(/not logged in/);
		expect(trialStopReason(refused('server_error', 'Overloaded'))).toBeNull();
	});
});
