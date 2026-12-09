/**
 * @file harnessRulesRecovery.test.ts
 * @description Tests for src/renderer/services/harnessRulesRecovery.ts: which
 * agent errors start a harness rules recovery, what it asks main, and when it
 * retries the failed turn (once per pack serial per tab).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { scheduleHarnessRulesRetry, captureException } = vi.hoisted(() => ({
	scheduleHarnessRulesRetry: vi.fn(),
	captureException: vi.fn(),
}));

vi.mock('../../../renderer/stores/retryStore', () => ({ scheduleHarnessRulesRetry }));
vi.mock('../../../renderer/utils/sentry', () => ({ captureException }));
vi.mock('../../../renderer/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
	recoverFromHarnessRulesFailure,
	resetHarnessRulesRecoveryForTests,
} from '../../../renderer/services/harnessRulesRecovery';
import type { AgentError } from '../../../renderer/types';

const recoverFromTuiFailure = vi.fn();

function tuiError(parsedJson: unknown): AgentError {
	return {
		type: 'agent_crashed',
		message: 'claude exited',
		recoverable: true,
		agentId: 'claude-code',
		timestamp: 1,
		parsedJson,
	} as AgentError;
}

const envelope = (extra: Record<string, unknown> = {}) => ({
	type: 'result',
	is_error: true,
	error: 'tui_exited',
	...extra,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	resetHarnessRulesRecoveryForTests();
	recoverFromTuiFailure.mockReset();
	scheduleHarnessRulesRetry.mockReset().mockReturnValue(true);
	captureException.mockReset();
	(window as unknown as { maestro: Record<string, unknown> }).maestro.harnessRules = {
		recoverFromTuiFailure,
	};
});

describe('recoverFromHarnessRulesFailure()', () => {
	it('returns false and never asks main for an error a pack cannot cure', async () => {
		expect(recoverFromHarnessRulesFailure('s1', 't1', tuiError(undefined))).toBe(false);
		expect(
			recoverFromHarnessRulesFailure(
				's1',
				't1',
				tuiError({ type: 'result', is_error: true, error: 'rate_limited' })
			)
		).toBe(false);
		// A passing envelope is no failure at all.
		expect(
			recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope({ is_error: false })))
		).toBe(false);
		await flush();
		expect(recoverFromTuiFailure).not.toHaveBeenCalled();
		expect(scheduleHarnessRulesRetry).not.toHaveBeenCalled();
	});

	it('asks main with the serial the failed turn ran with', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: false, serial: 7 });

		expect(
			recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope({ harness_rules_serial: 7 })))
		).toBe(true);
		await flush();
		expect(recoverFromTuiFailure).toHaveBeenLastCalledWith(7);
	});

	it('asks with null when the envelope carries no serial (built-ins alone)', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: false, serial: null });

		expect(recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope()))).toBe(true);
		await flush();
		expect(recoverFromTuiFailure).toHaveBeenLastCalledWith(null);
	});

	it('does not retry when no newer pack landed', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: false, serial: 3 });

		recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope({ harness_rules_serial: 3 })));
		await flush();

		expect(scheduleHarnessRulesRetry).not.toHaveBeenCalled();
	});

	it('retries once when a newer pack landed, passing the error through', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: true, serial: 4 });
		const error = tuiError(envelope({ harness_rules_serial: 3 }));

		recoverFromHarnessRulesFailure('s1', 't1', error);
		await flush();

		expect(scheduleHarnessRulesRetry).toHaveBeenCalledTimes(1);
		expect(scheduleHarnessRulesRetry).toHaveBeenCalledWith('s1', 't1', error, undefined);
	});

	it('does not retry the same tab twice under the same serial, but does under a higher one', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: true, serial: 4 });

		recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope()));
		await flush();
		recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope()));
		await flush();
		expect(scheduleHarnessRulesRetry).toHaveBeenCalledTimes(1);

		// Another tab keeps its own memory.
		recoverFromHarnessRulesFailure('s1', 't2', tuiError(envelope()));
		await flush();
		expect(scheduleHarnessRulesRetry).toHaveBeenCalledTimes(2);
		expect(scheduleHarnessRulesRetry).toHaveBeenLastCalledWith(
			's1',
			't2',
			expect.anything(),
			undefined
		);

		recoverFromTuiFailure.mockResolvedValue({ newer: true, serial: 5 });
		recoverFromHarnessRulesFailure('s1', 't1', tuiError(envelope()));
		await flush();
		expect(scheduleHarnessRulesRetry).toHaveBeenCalledTimes(3);
		expect(scheduleHarnessRulesRetry).toHaveBeenLastCalledWith(
			's1',
			't1',
			expect.anything(),
			undefined
		);
	});

	it('passes the batch flag through to the retry', async () => {
		recoverFromTuiFailure.mockResolvedValue({ newer: true, serial: 2 });
		const error = tuiError(envelope({ error: 'ready_timeout' }));

		recoverFromHarnessRulesFailure('s1', 't1', error, { batch: true });
		await flush();

		expect(scheduleHarnessRulesRetry).toHaveBeenCalledWith('s1', 't1', error, { batch: true });
	});

	it('reports an IPC rejection to Sentry instead of throwing', async () => {
		const failure = new Error('ipc down');
		recoverFromTuiFailure.mockRejectedValue(failure);

		expect(
			recoverFromHarnessRulesFailure(
				's1',
				't1',
				tuiError(envelope({ error: 'startup_dialog_blocked' }))
			)
		).toBe(true);
		await flush();

		expect(captureException).toHaveBeenCalledWith(failure, {
			extra: { context: 'harnessRulesRecovery', code: 'startup_dialog_blocked' },
		});
		expect(scheduleHarnessRulesRetry).not.toHaveBeenCalled();
	});
});
