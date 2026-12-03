import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useClaudeResetGrantsStore } from '../../../renderer/stores/claudeResetGrantsStore';
import { POST_RESET_RESAMPLE_DELAYS_MS } from '../../../renderer/stores/postResetResample';
import {
	useClaudeUsageStore,
	type ClaudeUsageSnapshot,
} from '../../../renderer/stores/claudeUsageStore';
import type { ClaudeResetGrant, ClaudeResetGrantsDetail } from '../../../shared/claudeResetGrants';

/**
 * The store is the only path that claims a Claude reset grant, and a grant is
 * finite and cannot be undone. Pinned here: one claim per click, the claim
 * aimed at the right grant, and a failed read never blanking a stocked account.
 */

const CONFIG_DIR = '/home/tester/.claude';

function grant(overrides: Partial<ClaudeResetGrant> = {}): ClaudeResetGrant {
	return {
		id: 'g-1',
		label: 'Reset',
		resetsTotal: 1,
		resetsLeft: 1,
		clears: ['seven_day'],
		paused: false,
		usableNow: true,
		useRequiresLimit: false,
		percentUsed: { seven_day: 80 },
		givesBackWeekly: false,
		...overrides,
	};
}

function detail(grants: ClaudeResetGrant[], extra: Partial<ClaudeResetGrantsDetail> = {}) {
	return { eligible: true, atLimit: false, grants, ...extra };
}

function usage(percent: number): Record<string, ClaudeUsageSnapshot> {
	return {
		[CONFIG_DIR]: {
			sampledAt: '2026-12-01T00:00:00.000Z',
			configDirKey: CONFIG_DIR,
			weekAllModels: { percent },
			weekSonnetOnly: { percent: 0 },
		},
	};
}

let getGrants: ReturnType<typeof vi.fn>;
let consumeGrant: ReturnType<typeof vi.fn>;

describe('claudeResetGrantsStore', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
		useClaudeResetGrantsStore.getState().__resetForTests();
		getGrants = vi.fn().mockResolvedValue({ ok: true, detail: detail([grant()]) });
		consumeGrant = vi.fn().mockResolvedValue({ ok: true, result: 'reset', cleared: ['seven_day'] });
		(globalThis as { window?: unknown }).window = {
			maestro: {
				agents: {
					getClaudeResetGrants: getGrants,
					consumeClaudeResetGrant: consumeGrant,
				},
			},
		};
		useClaudeUsageStore.setState({
			snapshots: {},
			refresh: vi.fn().mockResolvedValue(undefined),
			sample: vi.fn().mockResolvedValue(undefined),
		});
	});

	afterEach(() => {
		useClaudeResetGrantsStore.getState().__resetForTests();
		vi.useRealTimers();
	});

	describe('load', () => {
		it('stores the grant block from a successful read', async () => {
			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR);

			const entry = useClaudeResetGrantsStore.getState().entries[CONFIG_DIR];
			expect(getGrants).toHaveBeenCalledWith(CONFIG_DIR);
			expect(entry?.detail.grants).toHaveLength(1);
			expect(entry?.error).toBeUndefined();
			expect(entry?.fetchedAt).toEqual(expect.any(Number));
		});

		it('keeps the last known grants when a read fails', async () => {
			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR);
			getGrants.mockResolvedValue({ ok: false, error: 'The stored sign-in has expired.' });

			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR);

			const entry = useClaudeResetGrantsStore.getState().entries[CONFIG_DIR];
			expect(entry?.detail.grants).toHaveLength(1);
			expect(entry?.error).toBe('The stored sign-in has expired.');
		});

		it('never leaves the account stuck loading when the bridge throws', async () => {
			getGrants.mockRejectedValue(new Error('bridge is gone'));

			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR);

			expect(useClaudeResetGrantsStore.getState().loading[CONFIG_DIR]).toBe(false);
		});
	});

	describe('redeem', () => {
		it('spends the server-named grant when none is passed', async () => {
			useClaudeResetGrantsStore.setState({
				entries: {
					[CONFIG_DIR]: {
						detail: detail(
							[
								grant({ id: 'soon', endsAt: '2026-12-05T00:00:00Z' }),
								grant({ id: 'named', endsAt: '2027-01-05T00:00:00Z' }),
							],
							{ nextGrantId: 'named' }
						),
					},
				},
			});

			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR);

			expect(consumeGrant).toHaveBeenCalledWith(CONFIG_DIR, 'named', expect.any(String));
		});

		it('claims the grant the caller names', async () => {
			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'picked');

			expect(consumeGrant).toHaveBeenCalledWith(CONFIG_DIR, 'picked', expect.any(String));
		});

		it('refuses without a call when nothing is claimable', async () => {
			const result = await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR);

			expect(result).toMatchObject({ ok: false, result: 'unavailable', attempted: false });
			expect(consumeGrant).not.toHaveBeenCalled();
		});

		it('lets only one claim run per account', async () => {
			let release: (value: unknown) => void = () => undefined;
			consumeGrant.mockReturnValue(new Promise((resolve) => (release = resolve)));

			const first = useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');
			const second = await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');
			release({ ok: true, result: 'reset', cleared: [] });
			await first;

			expect(second).toMatchObject({ ok: false, attempted: false });
			expect(consumeGrant).toHaveBeenCalledTimes(1);
			expect(useClaudeResetGrantsStore.getState().redeeming[CONFIG_DIR]).toBe(false);
		});

		it('mints a fresh idempotency key per claim', async () => {
			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');
			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');

			expect(consumeGrant.mock.calls[0][2]).not.toBe(consumeGrant.mock.calls[1][2]);
		});

		it('re-reads the grants and the bars after a refused claim too', async () => {
			consumeGrant.mockResolvedValue({ ok: false, result: 'already_used', cleared: [] });

			const result = await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');

			expect(result).toMatchObject({ ok: false, result: 'already_used', attempted: true });
			expect(getGrants).toHaveBeenCalledWith(CONFIG_DIR);
			expect(useClaudeUsageStore.getState().refresh).toHaveBeenCalled();
		});

		it('reports a thrown claim as undecided', async () => {
			consumeGrant.mockRejectedValue(new Error('bridge is gone'));

			const result = await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');

			expect(result).toMatchObject({ ok: false, result: 'error', attempted: true });
			expect(result.message).toContain('may or may not');
			expect(useClaudeResetGrantsStore.getState().redeeming[CONFIG_DIR]).toBe(false);
		});

		it('re-samples on the backoff until the bars drop', async () => {
			vi.useFakeTimers();
			useClaudeUsageStore.setState({ snapshots: usage(100) });
			const sample = useClaudeUsageStore.getState().sample as ReturnType<typeof vi.fn>;
			sample
				.mockImplementationOnce(async () => undefined)
				.mockImplementationOnce(async () => {
					useClaudeUsageStore.setState({ snapshots: usage(2) });
				});

			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');
			await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[0]);
			expect(sample).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(POST_RESET_RESAMPLE_DELAYS_MS[1]);
			expect(sample).toHaveBeenCalledTimes(2);

			await vi.runAllTimersAsync();
			expect(sample).toHaveBeenCalledTimes(2);
		});

		it('does not re-sample after a refused claim', async () => {
			vi.useFakeTimers();
			useClaudeUsageStore.setState({ snapshots: usage(100) });
			consumeGrant.mockResolvedValue({ ok: false, result: 'cooldown', cleared: [] });

			await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');
			await vi.runAllTimersAsync();

			expect(useClaudeUsageStore.getState().sample).not.toHaveBeenCalled();
		});

		it('reloads grants and keeps the undecided-spend message when the claim times out', async () => {
			consumeGrant.mockResolvedValue({
				ok: false,
				result: 'error',
				cleared: [],
				message: 'The reset request failed. It may or may not have been spent.',
			});

			const result = await useClaudeResetGrantsStore.getState().redeem(CONFIG_DIR, 'g-1');

			expect(result).toMatchObject({ ok: false, result: 'error', attempted: true });
			expect(result.message).toContain('may or may not');
			expect(getGrants).toHaveBeenCalledWith(CONFIG_DIR);
		});
	});

	describe('load tracking', () => {
		it('records loadedForSampleAt and resets consecutiveFailures on success', async () => {
			getGrants.mockResolvedValueOnce({ ok: false, error: 'network' });
			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR, '2026-12-01T12:00:00Z');
			expect(useClaudeResetGrantsStore.getState().entries[CONFIG_DIR]).toMatchObject({
				error: 'network',
				loadedForSampleAt: '2026-12-01T12:00:00Z',
				consecutiveFailures: 1,
			});

			getGrants.mockResolvedValueOnce({ ok: true, detail: detail([grant()]) });
			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR, '2026-12-01T12:05:00Z');
			expect(useClaudeResetGrantsStore.getState().entries[CONFIG_DIR]).toMatchObject({
				loadedForSampleAt: '2026-12-01T12:05:00Z',
				consecutiveFailures: 0,
			});
		});

		it('records a failure entry when getClaudeResetGrants rejects', async () => {
			getGrants.mockRejectedValueOnce(new Error('ipc down'));
			await useClaudeResetGrantsStore.getState().load(CONFIG_DIR, '2026-12-01T12:00:00Z');
			expect(useClaudeResetGrantsStore.getState().entries[CONFIG_DIR]).toMatchObject({
				error: 'Could not reach Claude to read reset grants.',
				loadedForSampleAt: '2026-12-01T12:00:00Z',
				consecutiveFailures: 1,
			});
		});
	});
});
