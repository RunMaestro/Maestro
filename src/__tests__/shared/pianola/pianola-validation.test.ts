import { describe, expect, it } from 'vitest';
import {
	checkFromVerdict,
	diffNewFailures,
	evaluateValidationWithBaseline,
	extractFailureLines,
	formatValidationFailureTail,
	parsePersistedValidationBaseline,
	summarizeValidationBaseline,
	translatePianolaSandboxPath,
	validatePianolaVerdict,
	type PianolaSandboxObservation,
} from '../../../shared/pianola/pianola-validation';
import type { PianolaTaskValidation } from '../../../shared/pianola/pianola-tasks';

const spec: PianolaTaskValidation = {
	command: ['python3', '-m', 'pytest'],
	target: '/work',
	artifacts: ['/work/result.py'],
};
const success: PianolaSandboxObservation = {
	observed: true,
	returncode: 0,
	stdout: 'ok',
	stderr: '',
	timedOut: false,
	error: null,
};

describe('independent validation verdict', () => {
	it('keeps a nonzero exit unknown when stderr truncation can hide a read-only diagnostic', () => {
		const observation = {
			...success,
			returncode: 1,
			stderr: 'x'.repeat(100000),
			outputTruncated: { stdout: false, stderr: true },
			readOnlyWriteDetected: true,
		};
		expect(validatePianolaVerdict(spec, observation).verdict).toBe('unknown');
	});
	it('still verifies successful commands with truncated output', () => {
		const observation = { ...success, outputTruncated: { stdout: true, stderr: true } };
		expect(validatePianolaVerdict(spec, observation).verdict).toBe('verified');
	});
	it('reports trusted-root policy violations as candidate failures, not infrastructure unknowns', () => {
		const result = validatePianolaVerdict(spec, {
			...success,
			returncode: 1,
			policyViolation: 'Validation target is outside the trusted root',
		});
		expect(result).toEqual({
			verdict: 'failed',
			reason: 'Validation target is outside the trusted root',
		});
	});
	it('does not mistake ordinary truncated failure diagnostics for infrastructure errors', () => {
		const observation = {
			...success,
			returncode: 1,
			stderr: 'assertion failed',
			outputTruncated: { stdout: false, stderr: true },
		};
		expect(validatePianolaVerdict(spec, observation).verdict).toBe('failed');
	});
	it('verifies a successful oracle and records a passed check', () => {
		const result = validatePianolaVerdict(spec, success);
		expect(result.verdict).toBe('verified');
		expect(checkFromVerdict(result.verdict, result.reason, spec.command, 1, 2)).toEqual({
			name: 'independent-validation',
			status: 'passed',
			summary: result.reason,
			command: 'python3 -m pytest',
			startedAt: 1,
			completedAt: 2,
		});
	});
	it('rejects artifact escapes before any sandbox observation', () => {
		expect(
			validatePianolaVerdict(
				{ ...spec, artifacts: ['/work/../outside'] },
				{ ...success, observed: false }
			).verdict
		).toBe('failed');
		expect(validatePianolaVerdict({ ...spec, artifacts: ['../outside'] }, success).verdict).toBe(
			'failed'
		);
	});
	it('does not treat infrastructure faults as candidate failures', () => {
		expect(
			validatePianolaVerdict(spec, { ...success, observed: false, error: 'bwrap unavailable' })
				.verdict
		).toBe('unknown');
		expect(validatePianolaVerdict(spec, { ...success, timedOut: true }).verdict).toBe('unknown');
		for (const stderr of ['No such file or directory', 'not found', 'Permission denied'])
			expect(validatePianolaVerdict(spec, { ...success, returncode: 127, stderr }).verdict).toBe(
				'unknown'
			);
		expect(
			validatePianolaVerdict(spec, { ...success, returncode: 1, stderr: 'Read-only file system' })
				.verdict
		).toBe('unknown');
		expect(checkFromVerdict('unknown', 'sandbox unavailable', spec.command, 1, 2).status).toBe(
			'error'
		);
	});
	it('treats ordinary nonzero exit as a failed oracle and preserves ANSI-free failure tail', () => {
		const failed = validatePianolaVerdict(spec, {
			...success,
			returncode: 1,
			stderr: '\x1b[31mFAIL src/a.test.ts\x1b[0m\nAssertionError: expected 1 to be 2',
		});
		expect(failed.verdict).toBe('failed');
		expect(failed.reason).toContain('Validation command exited 1');
		expect(failed.reason).toContain('AssertionError: expected 1 to be 2');
		expect(failed.reason).not.toContain('\x1b[');
		expect(formatValidationFailureTail({ stdout: 'a'.repeat(3000), stderr: '' }, 200).length).toBe(
			203
		);
		expect(checkFromVerdict('failed', 'test failed', spec.command, 1, 2).status).toBe('failed');
	});

	it('compares before-and-after failure lines and filters transient flakes on rerun', () => {
		const baseline: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (142ms)\n✓ src/core.test.ts',
		};
		const sameFailure: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (289ms)\n✓ src/core.test.ts',
		};
		expect(extractFailureLines(baseline.stdout)).toEqual(['FAIL src/legacy.test.ts ()']);
		expect(diffNewFailures(baseline.stdout, sameFailure.stdout)).toEqual([]);
		expect(evaluateValidationWithBaseline({ spec, after: sameFailure, baseline }).verdict).toBe(
			'verified'
		);

		const newRegression: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (120ms)\nFAIL src/new-bug.test.ts (45ms)',
		};
		const failedPersistent = evaluateValidationWithBaseline({
			spec,
			after: newRegression,
			baseline,
			rerun: newRegression,
		});
		expect(failedPersistent.verdict).toBe('failed');
		expect(failedPersistent.reason).toContain('FAIL src/new-bug.test.ts');

		// Transient flake disappears on rerun -> verified
		const flakeRecovered = evaluateValidationWithBaseline({
			spec,
			after: newRegression,
			baseline,
			rerun: sameFailure,
		});
		expect(flakeRecovered.verdict).toBe('verified');

		// Opaque crash with no structured failure lines fails conservatively
		const opaqueCrash: PianolaSandboxObservation = {
			...success,
			returncode: 137,
			stdout: '',
			stderr: 'Killed',
		};
		expect(evaluateValidationWithBaseline({ spec, after: opaqueCrash, baseline }).verdict).toBe(
			'failed'
		);

		// Opaque crash on rerun cannot clear real new failures
		expect(
			evaluateValidationWithBaseline({
				spec,
				after: newRegression,
				baseline,
				rerun: opaqueCrash,
			}).verdict
		).toBe('failed');

		// Infrastructure-unknown baseline (exit 127 command not found) is not treated as a failed baseline
		const unknownBaseline: PianolaSandboxObservation = {
			...success,
			returncode: 127,
			stdout: '',
			stderr: 'vitest: not found',
		};
		expect(
			evaluateValidationWithBaseline({ spec, after: sameFailure, baseline: unknownBaseline })
				.verdict
		).toBe('failed');
	});

	it('does not ignore distinct rerun failures, rejects truncated failed outputs, persists baselines, and strips OSC/private ANSI escapes', () => {
		const baseline: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (142ms)\n',
		};
		const firstRun: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (120ms)\nFAIL src/bug-b.test.ts (45ms)\n',
		};
		const rerunWithDifferentFailure: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (110ms)\nFAIL src/bug-c.test.ts (50ms)\n',
		};
		const distinctRerun = evaluateValidationWithBaseline({
			spec,
			after: firstRun,
			baseline,
			rerun: rerunWithDifferentFailure,
		});
		expect(distinctRerun.verdict).toBe('failed');
		expect(distinctRerun.newFailures).toEqual(['FAIL src/bug-c.test.ts ()']);
		expect(distinctRerun.reason).toContain('FAIL src/bug-c.test.ts');

		// Truncated failed output matching baseline prefix must stay failed (hidden failures after cap)
		const truncatedAfter: PianolaSandboxObservation = {
			...success,
			returncode: 1,
			stdout: 'FAIL src/legacy.test.ts (120ms)\n',
			outputTruncated: { stdout: true, stderr: false },
		};
		const truncatedResult = evaluateValidationWithBaseline({
			spec,
			after: truncatedAfter,
			baseline,
		});
		expect(truncatedResult.verdict).toBe('failed');
		expect(truncatedResult.reason).toMatch(/truncated/i);

		const truncatedRerun = evaluateValidationWithBaseline({
			spec,
			after: firstRun,
			baseline,
			rerun: truncatedAfter,
		});
		expect(truncatedRerun.verdict).toBe('failed');
		expect(truncatedRerun.reason).toMatch(/truncated/i);

		// Compact persisted baseline survives restarts and drives identical comparisons
		const summary = summarizeValidationBaseline(spec, baseline, '/work::pytest', 12345);
		const reloaded = parsePersistedValidationBaseline(JSON.parse(JSON.stringify(summary)));
		expect(reloaded).toEqual(summary);
		expect(
			evaluateValidationWithBaseline({
				spec,
				after: { ...success, returncode: 1, stdout: 'FAIL src/legacy.test.ts (99ms)\n' },
				baseline: reloaded,
			}).verdict
		).toBe('verified');
		expect(
			evaluateValidationWithBaseline({
				spec,
				after: firstRun,
				baseline: reloaded,
			}).verdict
		).toBe('failed');

		// Uses shared stripAnsiCodes so OSC titles and DEC private-mode escapes are removed
		const noisyTail = formatValidationFailureTail({
			stdout: '\x1b]0;vitest\x07\x1b[?25l\x1b[31mFAIL src/esc.test.ts\x1b[0m',
			stderr: '',
		});
		expect(noisyTail).toBe('FAIL src/esc.test.ts');

		// Signal-killed run (exit 137) printing a known baseline line before dying must stay failed
		const killedAfterBaselineLine: PianolaSandboxObservation = {
			...success,
			returncode: 137,
			stdout: 'FAIL src/legacy.test.ts (120ms)\n',
			stderr: 'Killed',
		};
		const killedResult = evaluateValidationWithBaseline({
			spec,
			after: killedAfterBaselineLine,
			baseline,
		});
		expect(killedResult.verdict).toBe('failed');
		expect(killedResult.reason).toMatch(/abnormally/i);

		const killedRerun = evaluateValidationWithBaseline({
			spec,
			after: firstRun,
			baseline,
			rerun: killedAfterBaselineLine,
		});
		expect(killedRerun.verdict).toBe('failed');
		expect(killedRerun.reason).toMatch(/abnormally/i);

		// Exit code 128 is also abnormal termination and must not pass via baseline equivalence
		const exit128Result = evaluateValidationWithBaseline({
			spec,
			after: { ...killedAfterBaselineLine, returncode: 128 },
			baseline,
		});
		expect(exit128Result.verdict).toBe('failed');
		expect(exit128Result.reason).toMatch(/abnormally/i);
	});
	it('translates Windows paths but leaves POSIX paths alone', () => {
		expect(translatePianolaSandboxPath('C:\\Users\\dev\\repo')).toBe('/mnt/c/Users/dev/repo');
		expect(translatePianolaSandboxPath('/tmp/work')).toBe('/tmp/work');
		expect(
			validatePianolaVerdict(
				{ ...spec, target: 'C:\\repo', artifacts: ['C:\\repo\\sub\\f'] },
				success
			).verdict
		).toBe('verified');
	});
});
