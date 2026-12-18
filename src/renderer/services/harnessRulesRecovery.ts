/**
 * Harness rules recovery (renderer side). A Claude TUI turn that failed on a
 * startup dialog asks main for a forced pack check; when that check applied a
 * pack newer than the one the turn ran with, the turn is retried ONCE through
 * the Agent Resilience path (`scheduleHarnessRulesRetry`). Main throttles the
 * forced check to one per two minutes, the retry runs with the new serial so a
 * second failure no longer counts as "newer", and this module remembers the
 * serial each tab already retried with. Contract: docs/agent-guides/HARNESS-RULES.md.
 */

import { harnessRulesFailureOf } from '../../shared/harness-rules/status';
import { scheduleHarnessRulesRetry } from '../stores/retryStore';
import { captureException } from '../utils/sentry';
import { logger } from '../utils/logger';
import type { AgentError } from '../types';

/** `${sessionId}:${tabId}` -> the pack serial that tab was already retried under. */
const retriedWithSerial = new Map<string, number>();

/**
 * Start recovery for `error` when it is a harness-rules failure. Returns true
 * when recovery started (the outcome lands asynchronously), false when the
 * error is not one a pack can cure.
 */
export function recoverFromHarnessRulesFailure(
	sessionId: string,
	tabId: string,
	error: AgentError,
	opts?: { batch?: boolean }
): boolean {
	const failure = harnessRulesFailureOf(error.parsedJson);
	if (!failure) return false;
	void runRecovery(sessionId, tabId, error, failure.ranWithSerial, opts).catch((err) => {
		captureException(err, { extra: { context: 'harnessRulesRecovery', code: failure.code } });
	});
	return true;
}

async function runRecovery(
	sessionId: string,
	tabId: string,
	error: AgentError,
	ranWithSerial: number | null,
	opts?: { batch?: boolean }
): Promise<void> {
	const { newer, serial } = await window.maestro.harnessRules.recoverFromTuiFailure(ranWithSerial);
	if (!newer || serial === null) return;
	const key = `${sessionId}:${tabId}`;
	const already = retriedWithSerial.get(key);
	if (already !== undefined && already >= serial) return;
	retriedWithSerial.set(key, serial);
	const armed = scheduleHarnessRulesRetry(sessionId, tabId, error, opts);
	logger.info(
		`pack ${serial} applied after a TUI failure; ${armed ? 'retrying the turn once' : 'no turn to retry'}`,
		'[HarnessRules]',
		{ sessionId, tabId }
	);
}

/** Test seam: forget the per-tab retry memory. */
export function resetHarnessRulesRecoveryForTests(): void {
	retriedWithSerial.clear();
}
