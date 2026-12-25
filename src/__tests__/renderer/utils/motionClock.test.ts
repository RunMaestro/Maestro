/**
 * @file motionClock.test.ts
 *
 * The shared clock that moves paused decorative animations. What matters is that
 * it costs nothing when nothing follows it, and that it holds still whenever
 * motion is paused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	MOTION_CLOCK_TICK_MS,
	MOTION_CLOCK_VARIABLE,
	followMotionClock,
} from '../../../renderer/utils/motionClock';
import { MOTION_PAUSED_CLASS } from '../../../renderer/utils/motionPause';

const position = (element: HTMLElement) => element.style.getPropertyValue(MOTION_CLOCK_VARIABLE);

describe('followMotionClock', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		document.documentElement.classList.remove(MOTION_PAUSED_CLASS);
		vi.useRealTimers();
	});

	it('moves every follower to the same position, however late it joined', () => {
		const first = document.createElement('span');
		const second = document.createElement('span');
		const stopFirst = followMotionClock(first);
		const start = position(first);

		vi.advanceTimersByTime(MOTION_CLOCK_TICK_MS * 1.5);
		const stopSecond = followMotionClock(second);
		vi.advanceTimersByTime(MOTION_CLOCK_TICK_MS);

		expect(position(first)).not.toBe(start);
		expect(position(second)).toBe(position(first));
		stopFirst();
		stopSecond();
	});

	it('runs one timer for all followers and none once the last one leaves', () => {
		const stops = [1, 2, 3].map(() => followMotionClock(document.createElement('span')));
		expect(vi.getTimerCount()).toBe(1);

		stops[0]();
		stops[1]();
		expect(vi.getTimerCount()).toBe(1);

		stops[2]();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('holds still while motion is paused and catches up afterwards', () => {
		const element = document.createElement('span');
		const stop = followMotionClock(element);
		const start = position(element);

		document.documentElement.classList.add(MOTION_PAUSED_CLASS);
		vi.advanceTimersByTime(MOTION_CLOCK_TICK_MS * 5);
		expect(position(element)).toBe(start);

		document.documentElement.classList.remove(MOTION_PAUSED_CLASS);
		vi.advanceTimersByTime(MOTION_CLOCK_TICK_MS);
		expect(position(element)).not.toBe(start);
		stop();
	});

	it('leaves no variable behind on an element that stopped following', () => {
		const element = document.createElement('span');
		followMotionClock(element)();
		expect(position(element)).toBe('');
	});
});
