/**
 * The Cue Settings inputs clamp to the policy registry's bounds, so a value the
 * Settings panel saves is never one the cue.yaml validator or the policy
 * refuses outright (the old copies capped timeout at 1440 and queue at 10000,
 * where the policy blocks above 480 and 5000).
 */
import { describe, expect, it } from 'vitest';
import {
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
} from '../../../../../../shared/cue';
import {
	parseBoundaryNumberInput,
	parseMaxConcurrentInput,
	parseQueueSizeInput,
	parseTimeoutMinutesInput,
} from '../../../../../../renderer/components/Settings/tabs/EncoreTab/utils/cueSettings';

describe('Cue Settings inputs follow the policy bounds', () => {
	it('clamps timeout, per-agent concurrency, and queue size to the policy ceilings', () => {
		expect(parseTimeoutMinutesInput('1440')).toBe(CUE_TIMEOUT_MINUTES_BOUNDS.maxAllowed);
		expect(parseTimeoutMinutesInput('')).toBe(CUE_TIMEOUT_MINUTES_BOUNDS.defaultValue);
		expect(parseMaxConcurrentInput('99')).toBe(CUE_MAX_CONCURRENT_BOUNDS.maxAllowed);
		expect(parseQueueSizeInput('10000')).toBe(CUE_QUEUE_SIZE_BOUNDS.maxAllowed);
	});

	it('clamps the circuit breaker cooldown to its ceiling', () => {
		const { maxAllowed } = CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS;
		expect(
			parseBoundaryNumberInput('circuit_breaker_cooldown_minutes', String(maxAllowed + 1))
		).toBe(maxAllowed);
	});
});
