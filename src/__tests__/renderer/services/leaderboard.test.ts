/**
 * The leaderboard outbox and the delta ids it keeps. On 2026-12-17 the server
 * committed 89 deltas and then answered 500; the next launch resent them and
 * the conductor's total took the same 29.8 hours twice. Each delta now carries
 * one `deltaId` from its first request on, which the server counts once.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	flushLeaderboardOutbox,
	queueLeaderboardDelta,
	submitLeaderboardTimeDelta,
	type PendingLeaderboardDelta,
} from '../../../renderer/services/leaderboard';
import { LEADERBOARD_OUTBOX_KEY } from '../../../shared/leaderboardLedger';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';

const REGISTRATION = {
	email: 'user@example.com',
	displayName: 'User',
	authToken: 'token123',
	registeredAt: 0,
	optedIn: true,
	emailConfirmed: true,
};

let settings: Record<string, unknown>;
const submit = () => vi.mocked(window.maestro.leaderboard.submit);
const outbox = () => (settings[LEADERBOARD_OUTBOX_KEY] ?? []) as PendingLeaderboardDelta[];

function entry(overrides: Partial<PendingLeaderboardDelta>): PendingLeaderboardDelta {
	return { id: 'x', deltaMs: 60_000, deltaRuns: 0, source: 'cue', queuedAt: 1, ...overrides };
}

beforeEach(() => {
	vi.clearAllMocks();
	settings = {};
	vi.mocked(window.maestro.settings.get).mockImplementation(async (key: string) => settings[key]);
	vi.mocked(window.maestro.settings.set).mockImplementation(async (key: string, value: unknown) => {
		settings[key] = value;
	});
	submit().mockResolvedValue({ success: true, message: 'ok' } as never);
	useSettingsStore.setState({ leaderboardRegistration: REGISTRATION } as never);
});

describe('submitLeaderboardTimeDelta', () => {
	it('queues a failed delta under the id its request carried', async () => {
		submit().mockResolvedValue({
			success: false,
			message: 'x',
			error: 'Server error: 500',
		} as never);

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		const { deltaId } = submit().mock.calls[0][0];
		expect(deltaId).toEqual(expect.any(String));
		expect(outbox()).toEqual([expect.objectContaining({ id: deltaId, posted: true })]);
	});

	it('sends the queue once the server answers again', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [entry({ id: 'queued-1', posted: true })];

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });
		await vi.waitFor(() => expect(outbox()).toEqual([]), { interval: 5 });

		expect(submit().mock.calls.map(([payload]) => payload.deltaId)).toEqual([
			expect.any(String),
			'queued-1',
		]);
	});
});

describe('flushLeaderboardOutbox', () => {
	it('resends each entry under its own id and keeps the rest after a failure', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [
			entry({ id: 'a', posted: true }),
			entry({ id: 'b', posted: false }),
			entry({ id: 'c', posted: true }),
		];
		submit()
			.mockResolvedValueOnce({ success: true, message: 'ok' } as never)
			.mockResolvedValueOnce({ success: false, message: 'x', error: 'down' } as never);

		expect(await flushLeaderboardOutbox()).toEqual({ sent: 1, pending: 2 });

		expect(submit().mock.calls.map(([payload]) => payload.deltaId)).toEqual(['a', 'b']);
		// `b` went out, so the server may hold it: it can no longer be merged.
		expect(outbox().map((e) => [e.id, e.posted])).toEqual([
			['b', true],
			['c', true],
		]);
	});
});

describe('queueLeaderboardDelta past the cap', () => {
	it('merges only entries no request carried', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [
			...Array.from({ length: 150 }, (_, i) => entry({ id: `sent-${i}`, posted: true })),
			...Array.from({ length: 50 }, (_, i) => entry({ id: `unsent-${i}`, posted: false })),
		];

		await queueLeaderboardDelta({ deltaMs: 60_000, source: 'cue', posted: false });

		const sent = outbox().filter((e) => e.posted === true);
		const unsent = outbox().filter((e) => e.posted === false);
		expect(sent.map((e) => e.id)).toEqual(Array.from({ length: 150 }, (_, i) => `sent-${i}`));
		expect(unsent).toHaveLength(1);
		expect(unsent[0].deltaMs).toBe(51 * 60_000);
	});

	it('keeps posted entries one by one even when they alone pass the cap', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = Array.from({ length: 200 }, (_, i) =>
			entry({ id: `sent-${i}`, posted: true })
		);

		await queueLeaderboardDelta({ deltaMs: 60_000, deltaId: 'new', source: 'cue', posted: true });

		expect(outbox()).toHaveLength(201);
		expect(outbox().at(-1)?.id).toBe('new');
	});
});
