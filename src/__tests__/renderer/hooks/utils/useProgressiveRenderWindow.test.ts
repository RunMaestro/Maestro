// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProgressiveRenderWindow } from '../../../../renderer/hooks/utils/useProgressiveRenderWindow';

describe('useProgressiveRenderWindow', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('preserves monotonic expansion by default when recollapse options are omitted', () => {
		const { result } = renderHook(() =>
			useProgressiveRenderWindow(120, 'conv-1', {
				initial: 10,
				chunk: 20,
				autoExpand: false,
			})
		);

		expect(result.current.startIndex).toBe(110);

		act(() => {
			result.current.revealTo(0);
		});
		expect(result.current.startIndex).toBe(0);

		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		expect(result.current.startIndex).toBe(0);
	});

	it('re-collapses expanded window back to tail after recollapseDelayMs when canRecollapse is true', () => {
		const { result, rerender } = renderHook(
			({ canRecollapse, autoExpand }: { canRecollapse: boolean; autoExpand: boolean }) =>
				useProgressiveRenderWindow(200, 'conv-2', {
					initial: 10,
					chunk: 20,
					autoExpand,
					canRecollapse,
					recollapseTailCount: 50,
					recollapseDelayMs: 2000,
				}),
			{ initialProps: { canRecollapse: false, autoExpand: false } }
		);

		// Simulate scrolling up and expanding all 200 rows.
		act(() => {
			result.current.revealTo(0);
		});
		expect(result.current.startIndex).toBe(0);

		// User returns to bottom with search closed -> arms 2s re-collapse timer.
		rerender({ canRecollapse: true, autoExpand: false });
		act(() => {
			vi.advanceTimersByTime(1999);
		});
		expect(result.current.startIndex).toBe(0);

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(result.current.startIndex).toBe(150);
	});

	it('cancels pending re-collapse if canRecollapse flips back to false before delay', () => {
		const { result, rerender } = renderHook(
			({ canRecollapse }: { canRecollapse: boolean }) =>
				useProgressiveRenderWindow(200, 'conv-3', {
					initial: 10,
					chunk: 20,
					autoExpand: false,
					canRecollapse,
					recollapseTailCount: 50,
					recollapseDelayMs: 2000,
				}),
			{ initialProps: { canRecollapse: false } }
		);

		act(() => {
			result.current.revealTo(0);
		});
		expect(result.current.startIndex).toBe(0);

		rerender({ canRecollapse: true });
		act(() => {
			vi.advanceTimersByTime(1500);
		});
		// Search opened or user scrolled up again before 2s elapsed.
		rerender({ canRecollapse: false });
		act(() => {
			vi.advanceTimersByTime(3000);
		});
		expect(result.current.startIndex).toBe(0);
	});

	it('re-collapses a restored long transcript back to recollapseTailCount after returning to bottom', () => {
		const { result, rerender } = renderHook(
			({ canRecollapse }: { canRecollapse: boolean }) =>
				useProgressiveRenderWindow(500, 'conv-restored', {
					initial: 10,
					restoreInitial: 500,
					chunk: 12,
					autoExpand: false,
					canRecollapse,
					recollapseTailCount: 50,
					recollapseDelayMs: 2000,
				}),
			{ initialProps: { canRecollapse: false } }
		);

		// Opens with all 500 restored rows mounted so saved scrollTop lands accurately.
		expect(result.current.startIndex).toBe(0);

		// User scrolls back to the bottom and stays idle for 2s -> releases restored rows down to 50.
		rerender({ canRecollapse: true });
		act(() => {
			vi.advanceTimersByTime(2000);
		});
		expect(result.current.startIndex).toBe(450);

		// Subsequent scroll-up expansion steps cleanly by chunk from 450 (not jumping back to 0).
		act(() => {
			result.current.expand();
		});
		expect(result.current.startIndex).toBe(438);
	});
});
