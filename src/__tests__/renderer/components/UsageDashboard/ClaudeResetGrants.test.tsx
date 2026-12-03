/**
 * Tests for ClaudeResetGrants reload and retry behavior.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type {
	ClaudeResetGrant,
	ClaudeResetGrantsDetail,
} from '../../../../shared/claudeResetGrants';
import { ClaudeResetGrants } from '../../../../renderer/components/UsageDashboard/quota/ClaudeResetGrants';
import { useClaudeResetGrantsStore } from '../../../../renderer/stores/claudeResetGrantsStore';
import { THEMES } from '../../../../shared/themes';

const theme = THEMES['dracula'];
const CONFIG_DIR = '/Users/test/.claude';

function makeGrant(overrides: Partial<ClaudeResetGrant> = {}): ClaudeResetGrant {
	return {
		id: 'g-1',
		label: 'Full reset',
		resetsTotal: 1,
		resetsLeft: 1,
		endsAt: '2026-12-10T00:00:00Z',
		clears: ['seven_day'],
		paused: false,
		usableNow: true,
		useRequiresLimit: true,
		percentUsed: { seven_day: 100 },
		type: 'weekly',
		givesBackWeekly: false,
		...overrides,
	};
}

function makeDetail(grants: ClaudeResetGrant[]): ClaudeResetGrantsDetail {
	return { eligible: true, atLimit: true, grants };
}

describe('ClaudeResetGrants', () => {
	let getClaudeResetGrantsMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
		getClaudeResetGrantsMock = vi.fn();
		(global as any).window = (global as any).window ?? {};
		(window as any).maestro = {
			agents: {
				getClaudeResetGrants: getClaudeResetGrantsMock,
				consumeClaudeResetGrant: vi.fn(),
			},
		};
		useClaudeResetGrantsStore.getState().__resetForTests();
	});

	afterEach(() => {
		cleanup();
		vi.useRealTimers();
	});

	it('reloads grant details when a newer usage sample lands after an initial usableNow: false read', async () => {
		getClaudeResetGrantsMock
			.mockResolvedValueOnce({
				ok: true,
				detail: makeDetail([makeGrant({ usableNow: false })]),
			})
			.mockResolvedValueOnce({
				ok: true,
				detail: makeDetail([makeGrant({ usableNow: true })]),
			});

		const { rerender } = render(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 0 }}
				snapshotSampledAt="2026-12-01T12:00:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('button', { name: /reset/i })).toBeDisabled();

		rerender(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T12:05:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(2);
		expect(screen.getByRole('button', { name: /reset/i })).not.toBeDisabled();
	});

	it('does not reload in a loop when main clock is ahead of the renderer clock', async () => {
		// Renderer clock is 12:00, main sample stamp is 10 hours ahead (22:00).
		getClaudeResetGrantsMock.mockResolvedValue({
			ok: true,
			detail: makeDetail([makeGrant({ usableNow: true })]),
		});

		render(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T22:00:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(1);
	});

	it('paces failed read retries and stops after 3 attempts until a new sample lands', async () => {
		getClaudeResetGrantsMock.mockResolvedValue({
			ok: false,
			error: 'Could not reach Claude to read reset grants.',
		});

		const { rerender } = render(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T12:00:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		// Initial attempt fires immediately.
		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(1);

		// Not simultaneous: before the 2s backoff elapses, still 1 call.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_999);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(1);

		// Retry 1 fires at 2s.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(2);

		// Retry 2 fires after 5s backoff.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(3);

		// Further time does not trigger a 4th call for the same sample.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(60_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(3);

		// A newer usage sample resets the budget and loads again.
		getClaudeResetGrantsMock.mockResolvedValueOnce({
			ok: true,
			detail: makeDetail([makeGrant({ usableNow: true })]),
		});
		rerender(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T12:10:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(4);
	});

	it('reloads and clears cached grants when a newer sample reports zero available', async () => {
		getClaudeResetGrantsMock
			.mockResolvedValueOnce({
				ok: true,
				detail: makeDetail([makeGrant({ usableNow: true })]),
			})
			.mockResolvedValueOnce({
				ok: true,
				detail: makeDetail([]),
			});

		const { rerender } = render(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T12:00:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.getByRole('button', { name: /reset/i })).not.toBeDisabled();

		rerender(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 0, usableNow: 0 }}
				snapshotSampledAt="2026-12-01T12:05:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(2);
		expect(screen.queryByRole('button', { name: /reset/i })).toBeNull();
	});

	it('retries a failed reload after a zero-availability sample with backoff and stops at 3 attempts', async () => {
		getClaudeResetGrantsMock
			.mockResolvedValueOnce({
				ok: true,
				detail: makeDetail([makeGrant({ usableNow: true })]),
			})
			.mockResolvedValue({
				ok: false,
				error: 'Could not reach Claude to read reset grants.',
			});

		const { rerender } = render(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 1, usableNow: 1 }}
				snapshotSampledAt="2026-12-01T12:00:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(1);

		rerender(
			<ClaudeResetGrants
				configDirKey={CONFIG_DIR}
				accountLabel="default"
				snapshotCounts={{ available: 0, usableNow: 0 }}
				snapshotSampledAt="2026-12-01T12:05:00Z"
				theme={theme}
				testIdPrefix="claude-plan-default"
			/>
		);

		// Initial failed reload for the zero-available sample.
		await act(async () => {
			await Promise.resolve();
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(2);

		// Retry 1 at 2s, retry 2 at 5s, then stops at 3 attempts for that sample.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(2_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(3);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(5_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(4);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(60_000);
		});
		expect(getClaudeResetGrantsMock).toHaveBeenCalledTimes(4);
	});
});
