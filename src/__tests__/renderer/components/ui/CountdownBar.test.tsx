/**
 * The countdown bar and the clock its words run on. jsdom has no Web
 * Animations, so the bar is read where it STARTS, which is the part with logic:
 * a bar mounted partway through a wait must show the share left, not a full one.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';

import { CountdownBar, CountdownRing } from '../../../../renderer/components/ui/CountdownBar';
import { useCountdown } from '../../../../renderer/hooks/ui/useCountdown';
import { mockTheme } from '../../../helpers/mockTheme';

const NOW = 1_800_000_000_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('CountdownBar', () => {
	it('starts at the share of the wait still left when it mounts partway through', () => {
		render(<CountdownBar endsAt={NOW + 5_000} startsAt={NOW - 15_000} theme={mockTheme} />);

		expect(screen.getByTestId('countdown-bar').style.transform).toBe('scaleX(0.25)');
	});

	it('starts full when it is not told when the wait began', () => {
		render(<CountdownBar endsAt={NOW + 5_000} theme={mockTheme} />);

		expect(screen.getByTestId('countdown-bar').style.transform).toBe('scaleX(1)');
	});

	it('is empty once the moment has passed', () => {
		render(<CountdownBar endsAt={NOW - 1} startsAt={NOW - 10_000} theme={mockTheme} />);

		expect(screen.getByTestId('countdown-bar').style.transform).toBe('scaleX(0)');
	});
});

describe('CountdownRing', () => {
	it('starts with the share of the wait still left drawn, the share gone as dash offset', () => {
		render(
			<div className="relative">
				<CountdownRing endsAt={NOW + 5_000} startsAt={NOW - 15_000} theme={mockTheme} />
			</div>
		);

		expect(screen.getByTestId('countdown-ring').style.strokeDashoffset).toBe('75');
	});

	it('is gone once the moment has passed', () => {
		render(<CountdownRing endsAt={NOW - 1} theme={mockTheme} />);

		expect(screen.getByTestId('countdown-ring').style.strokeDashoffset).toBe('100');
	});
});

describe('useCountdown', () => {
	it('counts down on its tick and stops at zero', () => {
		const { result } = renderHook(() => useCountdown(NOW + 2_000));
		expect(result.current).toBe(2_000);

		act(() => vi.advanceTimersByTime(1_000));
		expect(result.current).toBe(1_000);

		act(() => vi.advanceTimersByTime(5_000));
		expect(result.current).toBe(0);
	});

	it('runs no clock with nothing pending', () => {
		const { result } = renderHook(() => useCountdown(null));

		expect(result.current).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
	});
});
