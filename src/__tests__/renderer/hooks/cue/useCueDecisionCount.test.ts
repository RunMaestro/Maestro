/**
 * Tests for useCueDecisionCount - the number behind the Left Bar shield, the
 * one sign of a stopped Cue event that no notification setting silences.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCueDecisionCount } from '../../../../renderer/hooks/cue/useCueDecisionCount';
import type { CueLogPayload } from '../../../../shared/cue-log-types';

const listEscalations = vi.fn();
const listBlocks = vi.fn();
const unsubscribe = vi.fn();
let emitActivity: (payload: Partial<CueLogPayload>) => void;
let resolveEscalation: () => void;

const settle = (ms = 0) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});

describe('useCueDecisionCount', () => {
	const original = window.maestro;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		listEscalations.mockResolvedValue([]);
		listBlocks.mockResolvedValue([]);
		window.maestro = {
			...original,
			cue: {
				...original.cue,
				onActivityUpdate: (cb: typeof emitActivity) => {
					emitActivity = cb;
					return unsubscribe;
				},
			},
			cuePolicy: {
				listEscalations,
				onEscalationOpened: () => unsubscribe,
				onEscalationResolved: (cb: () => void) => {
					resolveEscalation = cb;
					return unsubscribe;
				},
			},
			cueSusFactor: { listBlocks },
		} as unknown as typeof window.maestro;
	});

	afterEach(() => {
		window.maestro = original;
		vi.useRealTimers();
	});

	it('counts what already waits at start: each stopped text once, and pending paused runs only', async () => {
		listBlocks.mockResolvedValue([
			{ subscriptionId: 'a', itemRef: 'acme/repo#1', contentHash: 'h1' },
			{ subscriptionId: 'b', itemRef: 'acme/repo#1', contentHash: 'h1' },
			{ subscriptionId: 'a', itemRef: 'acme/repo#2', contentHash: 'h2' },
		]);
		listEscalations.mockResolvedValue([
			{ status: 'pending', tier: 2, createdAt: 1 },
			{ status: 'aborted', tier: 2, createdAt: 2 },
		]);
		const { result } = renderHook(() => useCueDecisionCount(true));
		await settle();
		expect(result.current).toBe(3);
		expect(listBlocks).toHaveBeenCalledWith(
			expect.objectContaining({ allowed: false, dismissed: false })
		);
	});

	it('counts the runs of one job that need the same access once, as the Dashboard shows them', async () => {
		const waiting = {
			status: 'pending',
			tier: 3,
			policyId: 'cue.critical.unattended-full-access',
			sessionId: 'agent-1',
			subscriptionName: 'pr-fixer',
		};
		listEscalations.mockResolvedValue([
			{ ...waiting, escalationId: 'e1', createdAt: 1 },
			{ ...waiting, escalationId: 'e2', createdAt: 2 },
			{ ...waiting, escalationId: 'e3', createdAt: 3, subscriptionName: 'pr-triage' },
		]);
		const { result } = renderHook(() => useCueDecisionCount(true));
		await settle();
		expect(result.current).toBe(2);
	});

	it('follows a stop and the decision on it at once, without waiting for the throttle', async () => {
		const { result } = renderHook(() => useCueDecisionCount(true));
		await settle();
		expect(result.current).toBe(0);

		listBlocks.mockResolvedValue([{}]);
		emitActivity({ type: 'injectionBlocked' });
		await settle();
		expect(result.current).toBe(1);

		listBlocks.mockResolvedValue([]);
		emitActivity({ type: 'quarantineChanged' });
		await settle();
		expect(result.current).toBe(0);
	});

	it('drops a paused run once it is resolved', async () => {
		listEscalations.mockResolvedValue([{ status: 'pending', tier: 3, createdAt: 1 }]);
		const { result } = renderHook(() => useCueDecisionCount(true));
		await settle();
		expect(result.current).toBe(1);

		listEscalations.mockResolvedValue([]);
		resolveEscalation();
		await settle();
		expect(result.current).toBe(0);
	});

	it('keeps the last count when a read fails', async () => {
		listBlocks.mockResolvedValue([{}]);
		const { result } = renderHook(() => useCueDecisionCount(true));
		await settle();
		listBlocks.mockRejectedValue(new Error('database is locked'));
		emitActivity({ type: 'quarantineChanged' });
		await settle();
		expect(result.current).toBe(1);
	});

	it('leaves no trace while Cue is off, and clears when it is turned off', async () => {
		listBlocks.mockResolvedValue([{}]);
		const { result, rerender } = renderHook(({ on }) => useCueDecisionCount(on), {
			initialProps: { on: false },
		});
		await settle(60_000);
		expect(listBlocks).not.toHaveBeenCalled();

		rerender({ on: true });
		await settle();
		expect(result.current).toBe(1);

		rerender({ on: false });
		await settle();
		expect(result.current).toBe(0);
		expect(unsubscribe).toHaveBeenCalledTimes(3);
	});
});
