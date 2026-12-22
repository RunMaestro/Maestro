import { describe, it, expect } from 'vitest';
import { isLaunchTipEligible, LAUNCH_TIP_MIN_HANDS_ON_MS } from '../../shared/didYouKnow';

describe('isLaunchTipEligible', () => {
	it.each([
		['a fresh install', 0, 0, false],
		['usage but no agents', 0, LAUNCH_TIP_MIN_HANDS_ON_MS * 10, false],
		['agents but no usage', 5, 0, false],
		['just under the threshold', 1, LAUNCH_TIP_MIN_HANDS_ON_MS - 1, false],
		['exactly at the threshold', 1, LAUNCH_TIP_MIN_HANDS_ON_MS, true],
		['an established user', 5, LAUNCH_TIP_MIN_HANDS_ON_MS * 10, true],
	])('%s', (_label, agentCount, handsOnTimeMs, eligible) => {
		expect(isLaunchTipEligible({ agentCount, handsOnTimeMs })).toBe(eligible);
	});
});
