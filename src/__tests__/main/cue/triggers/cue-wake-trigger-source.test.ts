import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	createCueWakeTriggerSource,
	WAKE_SETTLE_MS,
} from '../../../../main/cue/triggers/cue-wake-trigger-source';
import type { CueEvent, CueSubscription } from '../../../../main/cue/cue-types';
import type { CueTriggerSourceContext } from '../../../../main/cue/triggers/cue-trigger-source';
import {
	noteSystemResume,
	noteSystemSuspend,
	resetSleepTracking,
} from '../../../../main/utils/sleep-tracker';

const MINUTE = 60_000;
const START = new Date('2026-12-27T08:00:00.000Z').getTime();

function makeSource(sub: Partial<CueSubscription> = {}) {
	const emit = vi.fn<(event: CueEvent) => void>();
	const source = createCueWakeTriggerSource({
		session: { id: 'agent-1', name: 'Agent' },
		subscription: { name: 'woke', event: 'system.wake', enabled: true, prompt: 'p', ...sub },
		registry: {},
		enabled: () => true,
		onLog: vi.fn(),
		emit,
	} as unknown as CueTriggerSourceContext)!;
	return { source, emit };
}

function sleepFor(minutes: number) {
	noteSystemSuspend();
	vi.setSystemTime(Date.now() + minutes * MINUTE);
	noteSystemResume();
}

describe('cue-wake-trigger-source', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(START);
		resetSleepTracking();
	});

	afterEach(() => {
		resetSleepTracking();
		vi.useRealTimers();
	});

	it('fires once after the settle delay, with how long the computer slept', () => {
		const { source, emit } = makeSource();
		source.start();
		sleepFor(90);
		// One wake raises several resume events.
		noteSystemResume();
		expect(emit).not.toHaveBeenCalled();

		vi.advanceTimersByTime(WAKE_SETTLE_MS);
		expect(emit).toHaveBeenCalledTimes(1);
		expect(emit.mock.calls[0][0]).toMatchObject({
			type: 'system.wake',
			payload: {
				slept_at: '2026-12-27T08:00:00.000Z',
				woke_at: '2026-12-27T09:30:00.000Z',
				sleep_minutes: 90,
			},
		});
	});

	it('ignores a sleep shorter than min_sleep_minutes, and one minute by default', () => {
		const custom = makeSource({ min_sleep_minutes: 30 });
		const byDefault = makeSource();
		custom.source.start();
		byDefault.source.start();

		sleepFor(29);
		vi.advanceTimersByTime(WAKE_SETTLE_MS);
		expect(custom.emit).not.toHaveBeenCalled();
		expect(byDefault.emit).toHaveBeenCalledTimes(1);

		sleepFor(0.5);
		vi.advanceTimersByTime(WAKE_SETTLE_MS);
		expect(byDefault.emit).toHaveBeenCalledTimes(1);
	});

	it('keeps a pending fire when a short nap follows the wake', () => {
		const { source, emit } = makeSource({ min_sleep_minutes: 10 });
		source.start();
		sleepFor(60);
		sleepFor(2);
		vi.advanceTimersByTime(WAKE_SETTLE_MS);
		expect(emit).toHaveBeenCalledTimes(1);
		expect(emit.mock.calls[0][0].payload.sleep_minutes).toBe(60);
	});

	it('does not fire after stop', () => {
		const { source, emit } = makeSource();
		source.start();
		sleepFor(60);
		source.stop();
		sleepFor(60);
		vi.advanceTimersByTime(WAKE_SETTLE_MS);
		expect(emit).not.toHaveBeenCalled();
	});
});
