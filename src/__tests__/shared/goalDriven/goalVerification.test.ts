/**
 * Tests for the goal-run verification gate: when a claim counts, what "the same
 * failure twice" means, and what the next iteration is told.
 *
 * @file src/shared/goalDriven/goalVerification.ts
 */

import { describe, it, expect } from 'vitest';
import { evaluateGoalExit } from '../../../shared/goalDriven/goalExitEvaluator';
import {
	GOAL_VERIFY_OUTPUT_TAIL_CHARS,
	capUnverifiedProgress,
	describeGoalVerifyTest,
	formatGoalVerification,
	goalClaimNeedsCheck,
	goalVerifyCommandField,
	goalVerifyCommandProblem,
	goalVerifyFailureKey,
	goalVerifyHistoryEntry,
	goalVerifyOutputTail,
	isRepeatedGoalVerifyFailure,
	normalizeGoalVerifyOutput,
	withGoalVerificationPlaceholder,
} from '../../../shared/goalDriven/goalVerification';
import type {
	GoalIterationRecord,
	GoalRunConfig,
	GoalVerifyResult,
} from '../../../shared/goalDriven/types';

const COMMAND = 'npm run lint && npm test';

const config = (overrides: Partial<GoalRunConfig> = {}): GoalRunConfig => ({
	goal: 'Ship it',
	exitCriteria: '',
	maxIterations: null,
	verifyCommand: COMMAND,
	...overrides,
});

const check = (overrides: Partial<GoalVerifyResult> = {}): GoalVerifyResult => ({
	command: COMMAND,
	status: 'failed',
	exitCode: 1,
	durationMs: 1500,
	output: '1 failed',
	fingerprint: 'a',
	...overrides,
});
const pass = check({ status: 'passed', exitCode: 0, fingerprint: '' });

/** An iteration that claimed completion, with the check's result. */
const claim = (iteration: number, verification?: GoalVerifyResult): GoalIterationRecord => ({
	iteration,
	progress: 99,
	rationale: null,
	complete: true,
	deadlock: false,
	deadlockReason: null,
	verification,
});
const work = (iteration: number, progress: number): GoalIterationRecord => ({
	...claim(iteration),
	complete: false,
	progress,
});

describe('evaluateGoalExit with a verify command', () => {
	it('completes only on a passed check, and says it was verified', () => {
		const decision = evaluateGoalExit([claim(1, pass)], config());
		expect(decision).toMatchObject({ action: 'stop', reason: 'completed' });
		expect(decision).toHaveProperty('detail', expect.stringContaining('not self-reported'));
	});

	it.each<[string, GoalVerifyResult]>([
		['nonzero exit', check()],
		['timeout', check({ status: 'timeout', exitCode: null })],
		['spawn failure', check({ status: 'spawn-error', exitCode: null, error: 'no such dir' })],
	])('sends the run back to work after a %s', (_name, verification) => {
		expect(evaluateGoalExit([claim(1, verification)], config())).toEqual({ action: 'continue' });
	});

	it('never completes on a claim whose check did not run', () => {
		expect(evaluateGoalExit([claim(1)], config())).toEqual({ action: 'continue' });
		expect(evaluateGoalExit([{ ...claim(1), progress: 100 }], config())).toEqual({
			action: 'continue',
		});
	});

	it('leaves a run without a command exactly as it was', () => {
		expect(
			evaluateGoalExit([{ ...claim(1), progress: 100 }], config({ verifyCommand: undefined }))
		).toEqual({
			action: 'stop',
			reason: 'completed',
			detail: 'Agent self-reported the goal is complete (100%).',
		});
	});

	it('stops when the same check fails the same way twice in a row', () => {
		expect(evaluateGoalExit([claim(1, check()), claim(2, check())], config())).toMatchObject({
			action: 'stop',
			reason: 'verification-failed',
		});
	});

	it('names verification, not the limit, when both apply on the last iteration', () => {
		const history = [claim(1, check()), claim(2, check())];
		expect(evaluateGoalExit(history, config({ maxIterations: 2 }))).toMatchObject({
			reason: 'verification-failed',
		});
	});

	it('ends as not completed when the last allowed iteration fails its check', () => {
		const decision = evaluateGoalExit([claim(1, check())], config({ maxIterations: 1 }));
		expect(decision).toMatchObject({ action: 'stop', reason: 'max-iterations' });
		expect(decision).toHaveProperty('detail', expect.stringContaining('verify command failed'));
	});

	it('still stops a flat run of rejected claims as stalled, even when each fails differently', () => {
		const history = ['a', 'b', 'c', 'd'].map((fingerprint, i) =>
			claim(i + 1, check({ fingerprint }))
		);
		expect(evaluateGoalExit(history.slice(0, 2), config())).toEqual({ action: 'continue' });
		expect(evaluateGoalExit(history, config())).toMatchObject({ reason: 'stalled' });
	});
});

describe('evaluateGoalExit with a verify command and a persistence window', () => {
	const START = 1_800_000_000_000;
	const END = START + 6 * 3_600_000;
	const persisting = config({ persistHours: 6, persistUntil: END });
	const inside = { now: END - 1 };
	const closed = { now: END };

	it('continues inside the window after a pass and after a repeated failure', () => {
		expect(evaluateGoalExit([claim(1, pass)], persisting, inside)).toEqual({ action: 'continue' });
		expect(evaluateGoalExit([claim(1, check()), claim(2, check())], persisting, inside)).toEqual({
			action: 'continue',
		});
	});

	it('ends as completed when the last claim passed, even if later iterations claimed nothing', () => {
		expect(evaluateGoalExit([claim(1, pass)], persisting, closed)).toMatchObject({
			reason: 'completed',
			detail: expect.stringContaining('not self-reported'),
		});
		expect(evaluateGoalExit([claim(1, pass), work(2, 80)], persisting, closed)).toMatchObject({
			reason: 'completed',
		});
	});

	it('ends as persisted when the last claim failed, and says so', () => {
		const history = [claim(1, pass), claim(2, check({ exitCode: 3 }))];
		expect(evaluateGoalExit(history, persisting, closed)).toMatchObject({
			reason: 'persisted',
			detail: expect.stringContaining('exit 3'),
		});
	});

	it('ends as persisted, not as a failed verification, after a repeated failure', () => {
		const history = [claim(1, check()), claim(2, check())];
		expect(evaluateGoalExit(history, persisting, closed)).toMatchObject({ reason: 'persisted' });
	});

	it('never completes on a claim that was not checked', () => {
		expect(evaluateGoalExit([claim(1)], persisting, closed)).toMatchObject({ reason: 'persisted' });
	});

	it('tells the next iteration about a pass, and that a pass does not end the run', () => {
		const block = formatGoalVerification(persisting, [claim(1, pass)], inside.now);
		expect(block).toContain('A pass does not end this run');
		expect(block).toContain('Your last completion claim passed');
		expect(formatGoalVerification(persisting, [claim(1, check())], inside.now)).toContain(
			'was rejected'
		);
		expect(formatGoalVerification(config(), [], START)).not.toContain('persistence window');
	});
});

describe('isRepeatedGoalVerifyFailure', () => {
	it('is false for one failure, a different failure, or a pass', () => {
		expect(isRepeatedGoalVerifyFailure([claim(1, check())])).toBe(false);
		expect(
			isRepeatedGoalVerifyFailure([claim(1, check()), claim(2, check({ fingerprint: 'b' }))])
		).toBe(false);
		expect(isRepeatedGoalVerifyFailure([claim(1, check()), claim(2, pass)])).toBe(false);
	});

	it('looks past iterations that made no claim', () => {
		const history = [claim(1, check()), work(2, 80), claim(3, check())];
		expect(isRepeatedGoalVerifyFailure(history)).toBe(true);
		expect(isRepeatedGoalVerifyFailure(history.slice(0, 2))).toBe(false);
	});

	it('compares with the previous check only, so A, B, A is not a repeat', () => {
		expect(
			isRepeatedGoalVerifyFailure([
				claim(1, check()),
				claim(2, check({ fingerprint: 'b' })),
				claim(3, check()),
			])
		).toBe(false);
	});
});

describe('normalizeGoalVerifyOutput', () => {
	const same = (a: string, b: string) =>
		expect(normalizeGoalVerifyOutput(a)).toBe(normalizeGoalVerifyOutput(b));
	const different = (a: string, b: string) =>
		expect(normalizeGoalVerifyOutput(a)).not.toBe(normalizeGoalVerifyOutput(b));

	it('ignores timings, timestamps, temp paths, pids, ports, seeds and ids', () => {
		same(
			' Tests  1 failed | 4 passed (5)\n Start at  10:20:30\n Duration  1.02s (tests 12ms)',
			' Tests  1 failed | 4 passed (5)\n Start at  11:21:31\n Duration  987ms (tests 9ms)'
		);
		same('Time: 1.5 s, estimated 2 s', 'Time: 3 s');
		same('=== 1 failed, 2 passed in 0.12s ===', '=== 1 failed, 2 passed in 4.50s ===');
		same('FAIL pkg/foo 0.012s', 'FAIL pkg/foo 1.500s');
		same('duration_ms 12.34', 'duration_ms 7');
		same(
			'log: /Users/x/.npm/_logs/2026-12-31T10_20_30_123Z-debug-0.log',
			'log: /Users/x/.npm/_logs/2026-12-31T11_00_00_456Z-debug-0.log'
		);
		same('at /private/var/folders/ab/T/run-1/x.js:4', 'at /private/var/folders/ab/T/run-2/x.js:4');
		same('log in /tmp/tmp.aB3dE9', 'log in /tmp/tmp.Zq81kk');
		same('(node:123) Warning: boom', '(node:456) Warning: boom');
		same('refused 127.0.0.1:51234', 'refused 127.0.0.1:60001');
		same('Randomized with seed 123', 'Randomized with seed 98765');
		same(
			'job 3f2504e0-4f89-11d3-9a0c-0305e82c3301 at 0xdeadbeef',
			'job 6ba7b810-9dad-11d1-80b4-00c04fd430c8 at 0xcafebabe'
		);
	});

	it('ignores color, line order, repeats and passing-test lines', () => {
		same('\u001b[31mFAIL a.test\u001b[0m\nFAIL b.test', 'FAIL b.test\nFAIL a.test');
		same('✓ fast.test (2)\nFAIL a.test', 'FAIL a.test\n✓ slow.test (1) 450ms');
		same('10%\r55%\rFAIL a.test', '20%\rFAIL a.test');
	});

	it('keeps what tells one failure from another', () => {
		different('5 failed', '3 failed');
		different('FAIL a.test', 'FAIL b.test');
		different('expected 5 to be 4', 'expected 6 to be 4');
		different('src/a.ts:10:3 error', 'src/a.ts:12:3 error');
		different('/tmp/ci-1/src/a.ts: error', '/tmp/ci-1/src/b.ts: error');
		different('expected 200, got 500', 'expected 200, got 404');
	});

	it('keeps an address, time, id or port that is the asserted value', () => {
		different("AssertionError: '0x2' == '0x1'", "AssertionError: '0x3' == '0x1'");
		different("+ '0x2'\n- '0x1'", "+ '0x3'\n- '0x1'");
		different(
			'Expected: 2026-01-01T00:00:00Z Received: 2026-01-02T00:00:00Z',
			'Expected: 2026-01-01T00:00:00Z Received: 2026-01-03T00:00:00Z'
		);
		different(
			'expected port localhost:3000, got localhost:3001',
			'expected port localhost:3000, got localhost:3002'
		);
	});

	it('still ignores what a log line or a Python repr adds to an assertion', () => {
		same('[10:20:31] error: expected ;', '[10:21:07] error: expected ;');
		same(
			'2026-01-02T10:20:31.123Z expected 1, got 2',
			'2026-01-02T10:22:09.456Z expected 1, got 2'
		);
		same('assert <Foo object at 0x7f3a> is None', 'assert <Foo object at 0x7f99> is None');
		same('segfault address 0x7f3a', 'segfault address 0x7f99');
	});

	it('keeps a duration that is the asserted value, not one that is run time', () => {
		different('expected 100ms, got 500ms', 'expected 100ms, got 200ms');
		different('AssertionError: 500ms > 100ms', 'AssertionError: 200ms > 100ms');
		different('render took 40 ms, budget is 16 ms', 'render took 20 ms, budget is 16 ms');
		same('✖ returns the expected value (0.58ms)', '✖ returns the expected value (1.91ms)');
		same(' × rejects more than 5 items 12ms', ' × rejects more than 5 items 9ms');
	});
});

describe('goalVerifyFailureKey', () => {
	it('separates exit codes and treats every timeout as the same failure', () => {
		const failed = { status: 'failed' as const, exitCode: 1 };
		expect(goalVerifyFailureKey(failed, 'x')).not.toBe(
			goalVerifyFailureKey({ ...failed, exitCode: 2 }, 'x')
		);
		const timeout = { status: 'timeout' as const, exitCode: null };
		expect(goalVerifyFailureKey(timeout, 'got to test 4')).toBe(
			goalVerifyFailureKey(timeout, 'got to test 9')
		);
	});
});

describe('goalVerifyOutputTail', () => {
	it('keeps short output whole and cuts long output at a line break', () => {
		expect(goalVerifyOutputTail('\n\u001b[31mboom\u001b[0m\n\n')).toBe('boom');
		const tail = goalVerifyOutputTail(`${'line of output\n'.repeat(1000)}the end`);
		expect(tail.startsWith('[earlier output cut]\nline of output\n')).toBe(true);
		expect(tail.endsWith('the end')).toBe(true);
		expect(tail.length).toBeLessThanOrEqual(GOAL_VERIFY_OUTPUT_TAIL_CHARS + 25);
	});
});

describe('the claim and its progress', () => {
	it('checks a claim only when a command is set', () => {
		expect(goalClaimNeedsCheck({ complete: true }, config())).toBe(true);
		expect(goalClaimNeedsCheck({ complete: false }, config())).toBe(false);
		expect(goalClaimNeedsCheck({ complete: true }, config({ verifyCommand: '  ' }))).toBe(false);
	});

	it('holds progress under 100 only when a command is set', () => {
		expect(capUnverifiedProgress(100, config())).toBe(99);
		expect(capUnverifiedProgress(48.27, config())).toBe(48.27);
		expect(capUnverifiedProgress(99.4, config())).toBe(99.4);
		expect(capUnverifiedProgress(100, config({ verifyCommand: undefined }))).toBe(100);
	});
});

describe('the command itself', () => {
	it('accepts absent, blank and one-line commands and refuses the rest', () => {
		for (const ok of [undefined, null, '', 'npm test', ' npm test \n']) {
			expect(goalVerifyCommandProblem(ok)).toBeUndefined();
		}
		expect(goalVerifyCommandProblem('npm test\nrm x')).toContain('single line');
		expect(goalVerifyCommandProblem(42)).toBe('verifyCommand must be a string');
	});

	it('leaves the field out when there is no command', () => {
		expect(goalVerifyCommandField('  ')).toEqual({});
		expect(goalVerifyCommandField(undefined)).toEqual({});
		expect(goalVerifyCommandField(' npm test ')).toEqual({ verifyCommand: 'npm test' });
	});
});

describe('formatGoalVerification', () => {
	it('is empty without a command', () => {
		expect(formatGoalVerification(config({ verifyCommand: undefined }), [])).toBe('');
	});

	it('names the command and forbids weakening it', () => {
		const block = formatGoalVerification(config(), []);
		expect(block).toContain(COMMAND);
		expect(block).toContain('Do not weaken, skip, delete or edit the tests or scripts');
		expect(block).not.toContain('rejected\n');
	});

	it('carries the rejected check into the next prompt only', () => {
		const rejected = [claim(1, check({ exitCode: 3, output: 'FAIL a.test' }))];
		const block = formatGoalVerification(config(), rejected);
		expect(block).toContain('last completion claim was rejected');
		expect(block).toContain('exit 3');
		expect(block).toContain('FAIL a.test');
		expect(formatGoalVerification(config(), [...rejected, work(2, 80)])).not.toContain(
			'FAIL a.test'
		);
	});

	it('fences output that holds a fence of its own', () => {
		const block = formatGoalVerification(config(), [claim(1, check({ output: 'a\n```\nb' }))]);
		expect(block).toContain('````\na\n```\nb\n````');
	});

	it('adds the block to a customized template that has no place for it', () => {
		expect(withGoalVerificationPlaceholder('Mine', config())).toBe('Mine{{GOAL_VERIFICATION}}');
		expect(withGoalVerificationPlaceholder('A {{goal_verification}}', config())).toBe(
			'A {{goal_verification}}'
		);
		expect(withGoalVerificationPlaceholder('Mine', config({ verifyCommand: '' }))).toBe('Mine');
	});
});

describe('what the user reads', () => {
	it('calls a failing test expected, and warns about one that cannot prove anything', () => {
		expect(describeGoalVerifyTest(check())).toEqual({
			tone: 'expected',
			message: 'Fails now (exit 1), as expected.',
		});
		expect(describeGoalVerifyTest(pass).tone).toBe('warning');
		expect(describeGoalVerifyTest(pass).message).toContain('proves nothing about the work');
		expect(describeGoalVerifyTest(check({ exitCode: 127 }))).toMatchObject({
			tone: 'warning',
			message: expect.stringContaining('Command not found'),
		});
		expect(
			describeGoalVerifyTest(check({ status: 'timeout', exitCode: null, durationMs: 1_800_000 }))
		).toMatchObject({ tone: 'warning', message: expect.stringContaining('Timed out after 30m') });
	});

	it('records the command, result and output in History', () => {
		const entry = goalVerifyHistoryEntry(check());
		expect(entry.success).toBe(false);
		expect(entry.summary).toBe(`Verify command failed (exit 1): ${COMMAND}`);
		expect(entry.fullResponse).toContain(COMMAND);
		expect(entry.fullResponse).toContain('1 failed');
		expect(goalVerifyHistoryEntry(pass)).toMatchObject({
			success: true,
			summary: `Verify command passed (exit 0): ${COMMAND}`,
		});
	});
});
