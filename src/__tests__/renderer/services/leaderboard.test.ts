/**
 * The leaderboard's delta accounting.
 *
 * The server adds up `deltaMs` and ignores a `cumulativeTimeMs` sent without one,
 * so a dropped delta is never made good by a later submission, and time sent twice
 * cannot be taken back. These tests hold the service to both: everything earned is
 * delivered or kept, and nothing is delivered twice.
 *
 * On 2026-12-17 the server committed 89 deltas and then answered 500; the next
 * launch resent them and the conductor's total took the same 29.8 hours twice. Each
 * delta now carries one `deltaId` from its first request on, which the server counts
 * once.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
	flushLeaderboardOutbox,
	noteAutoRunCreditAccrued,
	pushLocalTimeToLeaderboard,
	recoverUncommittedAutoRunCredit,
	resetLeaderboardTicksForTests,
	retireAutoRunTicks,
	shipAutoRunCredit,
	submitLeaderboardTimeDelta,
	type DeltaPostOutcome,
	type PendingLeaderboardDelta,
} from '../../../renderer/services/leaderboard';
import {
	LEADERBOARD_OUTBOX_KEY,
	LEADERBOARD_UNCOMMITTED_KEY,
} from '../../../shared/leaderboardLedger';
import { createKeyedWriteQueue } from '../../../shared/keyedWriteQueue';

const mockState: Record<string, unknown> = {};

vi.mock('../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: { getState: () => mockState },
	selectIsLeaderboardRegistered: (state: {
		leaderboardRegistration?: { emailConfirmed?: boolean } | null;
	}) => state.leaderboardRegistration?.emailConfirmed === true,
}));

const HOUR = 3_600_000;
/** A run ends partway through a minute, which the 60s timer never credits. */
const REST = 40_000;

const REGISTRATION = {
	email: 'user@example.com',
	displayName: 'User',
	emailConfirmed: true,
	authToken: 'token123',
};
const OTHER_ACCOUNT = { ...REGISTRATION, email: 'other@example.com', authToken: 'token456' };

let settings: Record<string, unknown>;
/** Main answers a settings write with false, and saves nothing, when the disk refuses it. */
let diskFull: boolean;
let serverMs: number;
let submit: Mock;
let sync: Mock;

const localMs = () => (mockState.autoRunStats as { cumulativeTimeMs: number }).cumulativeTimeMs;
const setLocalMs = (cumulativeTimeMs: number) => {
	mockState.autoRunStats = { cumulativeTimeMs, totalRuns: 3, longestRunMs: 500 };
};
const outbox = () => (settings[LEADERBOARD_OUTBOX_KEY] as PendingLeaderboardDelta[]) ?? [];
const seedOutbox = (...deltas: number[]) => {
	settings[LEADERBOARD_OUTBOX_KEY] = deltas.map((deltaMs, i) => ({
		id: `queued-${i}`,
		deltaMs,
		deltaRuns: 0,
		queuedAt: 0,
	}));
};

const queued = (overrides: Partial<PendingLeaderboardDelta>): PendingLeaderboardDelta => ({
	id: 'x',
	deltaMs: 60_000,
	deltaRuns: 0,
	source: 'cue',
	queuedAt: 1,
	...overrides,
});
const sentIds = () => submit.mock.calls.map(([payload]) => payload.deltaId);

/** What the 60s timer does: credit the local total and note it as unshipped. */
function tick(ms: number): Promise<void> {
	setLocalMs(localMs() + ms);
	return noteAutoRunCreditAccrued(ms);
}

/** What a finished run does. */
function finish(elapsedMs: number): Promise<void> {
	return shipAutoRunCredit(elapsedMs, postRun);
}

/** The request a finished run makes, answered the way `useBatchHandlers` answers it. */
async function postRun(deltaMs: number, deltaId: string): Promise<DeltaPostOutcome> {
	return { landed: (await submit({ deltaMs, deltaRuns: 1, deltaId })).success, posted: true };
}

/** The page's lock manager. Newer Node versions have one too, so each test gets it from here. */
const setLockManager = (value: Pick<LockManager, 'request'> | undefined) =>
	Object.defineProperty(navigator, 'locks', { configurable: true, value });

beforeEach(() => {
	setLockManager(undefined);
	settings = {};
	diskFull = false;
	resetLeaderboardTicksForTests();
	mockState.leaderboardRegistration = REGISTRATION;
	mockState.setLeaderboardRegistration = vi.fn();
	serverMs = 1000 * HOUR;
	setLocalMs(1000 * HOUR);
	// A server that follows the rule production shows: it adds `deltaMs`, and
	// ignores a total sent without one.
	submit = vi.fn(async (data: { deltaMs?: number }) => {
		serverMs += data.deltaMs ?? 0;
		return { success: true, message: 'ok' };
	});
	sync = vi.fn(async () => ({
		success: true,
		found: true,
		data: { cumulativeTimeMs: serverMs },
	}));
	window.maestro.settings.get = vi.fn(async (key: string) => settings[key]);
	window.maestro.settings.set = vi.fn(async (key: string, value: unknown) => {
		if (diskFull) return false;
		settings[key] = value;
		return true;
	});
	window.maestro.leaderboard.submit = submit as never;
	window.maestro.leaderboard.sync = sync as never;
});

describe('submitLeaderboardTimeDelta', () => {
	it.each([
		['the server rejects it', () => submit.mockResolvedValue({ success: false, message: 'no' })],
		['the request throws', () => submit.mockRejectedValue(new Error('offline'))],
		[
			'the auth token has not arrived yet',
			() => (mockState.leaderboardRegistration = { ...REGISTRATION, authToken: undefined }),
		],
	])('keeps the delta when %s', async (_label, arrange) => {
		arrange();

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, deltaRuns: 1, source: 'auto-run' });

		expect(outbox()).toEqual([
			expect.objectContaining({ deltaMs: 60_000, deltaRuns: 1, source: 'auto-run' }),
		]);
	});

	it('delivers an earlier failure once a submission gets through', async () => {
		seedOutbox(7000);

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		expect(serverMs).toBe(1000 * HOUR + 67_000);
		expect(outbox()).toHaveLength(0);
	});

	it('keeps a profile edit made during the request', async () => {
		const edited = { ...REGISTRATION, displayName: 'New name' };
		submit.mockImplementationOnce(async () => {
			mockState.leaderboardRegistration = edited;
			return { success: true, message: 'ok' };
		});

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		expect(mockState.setLeaderboardRegistration).toHaveBeenCalledExactlyOnceWith({
			...edited,
			lastSubmissionAt: expect.any(Number),
		});
	});

	it.each([
		['cleared', null],
		['moved to another email', { ...REGISTRATION, email: 'other@example.com' }],
		['given another token', { ...REGISTRATION, authToken: 'token456' }],
	])('leaves a registration %s during the request alone', async (_label, now) => {
		submit.mockImplementationOnce(async () => {
			mockState.leaderboardRegistration = now;
			return { success: true, message: 'ok' };
		});

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		expect(outbox()).toEqual([]);
		expect(mockState.setLeaderboardRegistration).not.toHaveBeenCalled();
	});

	it('stops at the first queued delta the server refuses and keeps the rest', async () => {
		seedOutbox(1000, 2000, 3000);
		submit.mockResolvedValueOnce({ success: true, message: 'ok' });
		submit.mockResolvedValue({ success: false, message: 'still down' });

		expect(await flushLeaderboardOutbox()).toEqual({ sent: 1, pending: 2 });
		expect(outbox().map((entry) => entry.deltaMs)).toEqual([2000, 3000]);
	});

	it('sends each queued delta once, however often it was flushed while the disk refused writes', async () => {
		seedOutbox(1000, 2000);
		diskFull = true;
		await flushLeaderboardOutbox();
		await flushLeaderboardOutbox();
		diskFull = false;
		await flushLeaderboardOutbox();

		expect(serverMs).toBe(1000 * HOUR + 3000);
		expect(outbox()).toEqual([]);
	});
});

describe('the id of a delta', () => {
	it('is the one its request carried when the delta is queued', async () => {
		submit.mockResolvedValue({ success: false, message: 'x', error: 'Server error: 500' });

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		expect(sentIds()).toEqual([expect.any(String)]);
		expect(outbox()).toEqual([expect.objectContaining({ id: sentIds()[0], posted: true })]);
	});

	it('is the one its request carried when a finished run is queued', async () => {
		submit.mockResolvedValue({ success: false, message: 'x' });

		await finish(60_000);

		expect(sentIds()).toEqual([expect.any(String)]);
		expect(outbox()).toEqual([expect.objectContaining({ id: sentIds()[0], posted: true })]);
	});

	it('goes with it when the server answers again', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [queued({ id: 'queued-1', posted: true })];

		await finish(60_000);

		expect(sentIds()).toEqual([expect.any(String), 'queued-1']);
		expect(outbox()).toEqual([]);
	});

	it('stays through a flush, which keeps the rest after a failure', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [
			queued({ id: 'a', posted: true }),
			queued({ id: 'b', posted: false }),
			queued({ id: 'c', posted: true }),
		];
		submit
			.mockResolvedValueOnce({ success: true, message: 'ok' })
			.mockResolvedValueOnce({ success: false, message: 'x', error: 'down' });

		expect(await flushLeaderboardOutbox()).toEqual({ sent: 1, pending: 2 });

		expect(sentIds()).toEqual(['a', 'b']);
		// `b` went out, so the server may hold it: it can no longer be merged.
		expect(outbox().map((entry) => [entry.id, entry.posted])).toEqual([
			['b', true],
			['c', true],
		]);
	});
});

describe('the queue past its cap', () => {
	it('merges only entries no request carried', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = [
			...Array.from({ length: 150 }, (_, i) => queued({ id: `sent-${i}`, posted: true })),
			...Array.from({ length: 50 }, (_, i) => queued({ id: `unsent-${i}`, posted: false })),
		];
		// No token yet, so this delta is queued without a request.
		mockState.leaderboardRegistration = { ...REGISTRATION, authToken: undefined };

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		const sent = outbox().filter((entry) => entry.posted === true);
		const unsent = outbox().filter((entry) => entry.posted === false);
		expect(sent.map((entry) => entry.id)).toEqual(
			Array.from({ length: 150 }, (_, i) => `sent-${i}`)
		);
		expect(unsent).toHaveLength(1);
		expect(unsent[0].deltaMs).toBe(51 * 60_000);
	});

	it('keeps posted entries one by one even when they alone pass the cap', async () => {
		settings[LEADERBOARD_OUTBOX_KEY] = Array.from({ length: 200 }, (_, i) =>
			queued({ id: `sent-${i}`, posted: true })
		);
		submit.mockResolvedValue({ success: false, message: 'no' });

		await submitLeaderboardTimeDelta({ deltaMs: 60_000, source: 'cue' });

		expect(outbox()).toHaveLength(201);
		expect(outbox().at(-1)?.id).toBe(sentIds()[0]);
	});
});

describe('a finished Auto Run', () => {
	const post = vi.fn(async (_deltaMs: number, _deltaId: string) => ({
		landed: true,
		posted: true,
	}));

	beforeEach(() => post.mockClear());

	it('ships whole, the part since the last tick included', async () => {
		await noteAutoRunCreditAccrued(120_000);

		await shipAutoRunCredit(150_000, post);

		expect(post).toHaveBeenCalledWith(150_000, expect.any(String));
		// Nothing is left for the next launch to recover.
		expect(await recoverUncommittedAutoRunCredit()).toBe(0);
	});

	it('is queued whole when the server does not take it', async () => {
		await noteAutoRunCreditAccrued(120_000);

		await shipAutoRunCredit(150_000, async () => ({ landed: false, posted: true }));

		expect(outbox()).toEqual([
			expect.objectContaining({ deltaMs: 150_000, deltaRuns: 1, source: 'auto-run' }),
		]);
		expect(settings[LEADERBOARD_UNCOMMITTED_KEY]).toBe(0);
	});

	it('ships whole when the timer never got to credit it', async () => {
		// Short concurrent runs: each start and finish resets the 60s timer.
		await shipAutoRunCredit(50_000, post);
		await shipAutoRunCredit(150_000, post);

		expect(post.mock.calls.map(([deltaMs]) => deltaMs)).toEqual([50_000, 150_000]);
	});

	it('leaves out what another window already pushed', async () => {
		await noteAutoRunCreditAccrued(600_000);
		settings[LEADERBOARD_UNCOMMITTED_KEY] = 0; // the counter is shared; a push there took it
		await noteAutoRunCreditAccrued(60_000);

		await shipAutoRunCredit(670_000, post);

		expect(post).toHaveBeenCalledWith(70_000, expect.any(String));
	});

	it('leaves out what registering already sent', async () => {
		// A registration sends the local total, a run that is still going included.
		mockState.leaderboardRegistration = null;
		await noteAutoRunCreditAccrued(600_000);
		mockState.leaderboardRegistration = REGISTRATION;
		await noteAutoRunCreditAccrued(60_000);

		await shipAutoRunCredit(670_000, post);

		expect(post).toHaveBeenCalledWith(70_000, expect.any(String));
	});

	it('ships whole after a run that ended before the user registered', async () => {
		mockState.leaderboardRegistration = null;
		await tick(600_000);
		await retireAutoRunTicks(600_000 + REST);
		mockState.leaderboardRegistration = REGISTRATION;

		await finish(30_000);

		expect(serverMs).toBe(1000 * HOUR + 30_000);
	});

	it('still counts as a run when all of its time was already pushed', async () => {
		await noteAutoRunCreditAccrued(600_000);
		settings[LEADERBOARD_UNCOMMITTED_KEY] = 0;

		await shipAutoRunCredit(600_000, post);

		// The server only adds a run to its totals along with a positive delta.
		expect(post).toHaveBeenCalledWith(1, expect.any(String));
	});

	it('leaves the time of a run that is still going for that run', async () => {
		await noteAutoRunCreditAccrued(600_000); // two runs, 5 minutes each

		await shipAutoRunCredit(300_000, post);

		expect(settings[LEADERBOARD_UNCOMMITTED_KEY]).toBe(300_000);
	});

	it('leaves a tick the disk refused to save for the next push', async () => {
		diskFull = true;
		await tick(1 * HOUR);
		diskFull = false;
		await tick(1 * HOUR);

		await finish(2 * HOUR + REST);
		expect(serverMs).toBe(1001 * HOUR + REST);

		await pushLocalTimeToLeaderboard();
		expect(serverMs).toBe(localMs());
	});

	it('waits for the next launch when the disk refuses to record that it was sent', async () => {
		await tick(10 * HOUR);
		diskFull = true;
		await finish(10 * HOUR + REST);
		expect(submit).not.toHaveBeenCalled();

		diskFull = false;
		expect(await recoverUncommittedAutoRunCredit()).toBe(10 * HOUR);
	});

	it('is recovered at the next launch when the app quit before it finished', async () => {
		await noteAutoRunCreditAccrued(60_000);
		await noteAutoRunCreditAccrued(60_000);

		expect(await recoverUncommittedAutoRunCredit()).toBe(120_000);
		expect(outbox()).toEqual([
			expect.objectContaining({ deltaMs: 120_000, deltaRuns: 0, source: 'auto-run' }),
		]);
		expect(await recoverUncommittedAutoRunCredit()).toBe(0);
	});
});

// Registering sends the account the local total, which already has this time in it.
describe.each([
	['a finished run', () => finish(100_000)],
	['a Cue credit', () => submitLeaderboardTimeDelta({ deltaMs: 100_000, source: 'cue' })],
])('%s of an account the user has left', (_name, send) => {
	const LEFT = [
		['opted out', null],
		['registered another email', OTHER_ACCOUNT],
	] as const;

	it.each(LEFT)('is dropped when the user %s before its turn', async (_label, now) => {
		const done = send();
		mockState.leaderboardRegistration = now;
		await done;

		expect(submit).not.toHaveBeenCalled();
		expect(outbox()).toEqual([]);
	});

	it.each(LEFT)('is not queued when the user %s during the request', async (_label, now) => {
		submit.mockImplementationOnce(async () => {
			mockState.leaderboardRegistration = now;
			return { success: false, message: 'no' };
		});

		await send();

		expect(submit).toHaveBeenCalledOnce();
		expect(outbox()).toEqual([]);
	});
});

describe('pushLocalTimeToLeaderboard', () => {
	it('sends the time the server is missing as a delta', async () => {
		setLocalMs(1002 * HOUR);

		expect(await pushLocalTimeToLeaderboard()).toBe(2 * HOUR);

		expect(submit).toHaveBeenCalledWith(
			expect.objectContaining({ deltaMs: 2 * HOUR, deltaRuns: 0 })
		);
		expect(serverMs).toBe(localMs());
	});

	it.each([
		['next to a gap', 5],
		['and nothing else', 2],
	])('counts queued time %s in what it says it sent', async (_label, hours) => {
		setLocalMs((1000 + hours) * HOUR);
		seedOutbox(2 * HOUR);

		expect(await pushLocalTimeToLeaderboard()).toBe(hours * HOUR);
		expect(serverMs).toBe(localMs());
	});

	it('sends nothing when the disk refuses to record it', async () => {
		await tick(10 * HOUR);
		diskFull = true;

		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(submit).not.toHaveBeenCalled();
	});

	it.each([
		['stops when the user opts out', null, null],
		['stops when the user registers another email', OTHER_ACCOUNT, null],
		['goes on after a profile edit', { ...REGISTRATION, displayName: 'New name' }, 10 * HOUR],
	])('%s while it measures the gap', async (_label, now, pushedMs) => {
		await tick(10 * HOUR);
		sync.mockImplementationOnce(async () => {
			mockState.leaderboardRegistration = now;
			return { success: true, found: true, data: { cumulativeTimeMs: serverMs } };
		});

		expect(await pushLocalTimeToLeaderboard()).toBe(pushedMs);
		expect(serverMs).toBe(1000 * HOUR + (pushedMs ?? 0));
		expect(settings[LEADERBOARD_UNCOMMITTED_KEY]).toBe(pushedMs ? 0 : 10 * HOUR);
	});

	it('sends nothing to an account registered while it was being recorded', async () => {
		await tick(10 * HOUR);
		vi.mocked(window.maestro.settings.set).mockImplementationOnce(async () => {
			mockState.leaderboardRegistration = OTHER_ACCOUNT;
			return true;
		});

		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(submit).not.toHaveBeenCalled();
	});

	it('counts a tick the disk refused to save once', async () => {
		diskFull = true;
		await tick(1 * HOUR);
		diskFull = false;

		expect(await pushLocalTimeToLeaderboard()).toBe(1 * HOUR);
		await finish(1 * HOUR + REST);

		expect(serverMs).toBe(1001 * HOUR + REST);
	});

	it('sends nothing when the server is level with or ahead of this machine', async () => {
		expect(await pushLocalTimeToLeaderboard()).toBe(0);
		serverMs += 5 * HOUR;
		expect(await pushLocalTimeToLeaderboard()).toBe(0);

		expect(submit).not.toHaveBeenCalled();
	});

	it('counts a run pushed while it was going once, not again when it finishes', async () => {
		await tick(30 * HOUR);

		expect(await pushLocalTimeToLeaderboard()).toBe(30 * HOUR);
		expect(serverMs).toBe(1030 * HOUR);

		await tick(2 * HOUR);
		await finish(32 * HOUR + REST);

		expect(serverMs).toBe(1032 * HOUR + REST);
	});

	it('counts a run pushed while it was going once when the app quits instead', async () => {
		await tick(30 * HOUR);
		await pushLocalTimeToLeaderboard();
		await tick(2 * HOUR);

		await recoverUncommittedAutoRunCredit();
		await flushLeaderboardOutbox();

		expect(serverMs).toBe(1032 * HOUR);
	});

	it('keeps concurrent runs exact', async () => {
		await tick(3 * 10 * HOUR);
		await pushLocalTimeToLeaderboard();
		await tick(3 * HOUR);

		await finish(11 * HOUR + REST);
		await finish(11 * HOUR + REST);
		await finish(11 * HOUR + REST);

		// The second one found nothing left to ship, and a delta is never below 1ms.
		expect(serverMs).toBe(1033 * HOUR + 3 * REST + 1);
	});

	it('counts a run once when the startup recovery runs again while it is going', async () => {
		// It does when the auth token changes, e.g. after the token was recovered.
		await tick(10 * HOUR);
		await recoverUncommittedAutoRunCredit();
		await flushLeaderboardOutbox();
		await tick(1 * HOUR);

		await finish(11 * HOUR + REST);

		expect(serverMs).toBe(1011 * HOUR + REST);
	});

	it('ships the rest at completion when another device hides part of the gap', async () => {
		await tick(10 * HOUR);
		serverMs += 4 * HOUR; // another device submitted; this one has not pulled it

		expect(await pushLocalTimeToLeaderboard()).toBe(6 * HOUR);
		await finish(10 * HOUR + REST);

		expect(serverMs).toBe(1014 * HOUR + REST);
	});

	it('does not count a push twice when it timed out but had landed', async () => {
		await tick(30 * HOUR);
		submit.mockImplementationOnce(async (data: { deltaMs: number }) => {
			serverMs += data.deltaMs;
			return { success: false, message: 'Request timed out' };
		});

		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(await pushLocalTimeToLeaderboard()).toBe(0);
		await finish(30 * HOUR + REST);

		expect(serverMs).toBe(1030 * HOUR + REST);
	});

	it('sends the full gap on a retry when the first push never landed', async () => {
		await tick(30 * HOUR);
		submit.mockResolvedValueOnce({ success: false, message: 'nope', error: 'Server error: 500' });

		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(await pushLocalTimeToLeaderboard()).toBe(30 * HOUR);

		expect(serverMs).toBe(1030 * HOUR);
	});

	it('does not send a run that another window is submitting at that moment', async () => {
		// In Chromium all windows of the app share one lock, first come, first served.
		setLockManager({ request: createKeyedWriteQueue().enqueue as LockManager['request'] });
		// Its own copy of the module, over the same settings and server.
		vi.resetModules();
		const otherWindow = await import('../../../renderer/services/leaderboard');
		setLocalMs(localMs() + 600_000);
		await otherWindow.noteAutoRunCreditAccrued(600_000);
		let land!: () => void;
		const onItsWay = new Promise<void>((resolve) => (land = resolve));

		const shipped = otherWindow.shipAutoRunCredit(600_000, async (deltaMs, deltaId) => {
			await onItsWay;
			return postRun(deltaMs, deltaId);
		});
		const pushed = pushLocalTimeToLeaderboard();
		// Long enough for a push that does not wait to be done.
		await new Promise((resolve) => setTimeout(resolve, 0));
		land();

		await shipped;
		expect(await pushed).toBe(0);
		expect(serverMs).toBe(localMs());
	});

	it('does not send a Cue credit that is still on its way to the server', async () => {
		setLocalMs(1005 * HOUR);
		const cue = submitLeaderboardTimeDelta({ deltaMs: 5 * HOUR, source: 'cue' });

		expect(await pushLocalTimeToLeaderboard()).toBe(0);
		await cue;

		expect(serverMs).toBe(1005 * HOUR);
	});

	it('leaves time the server refuses in the queue and pushes the rest', async () => {
		setLocalMs(1005 * HOUR);
		seedOutbox(2 * HOUR);
		submit.mockResolvedValueOnce({ success: false, message: 'refused' });

		// Not everything arrived, so it must not answer as if it had.
		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(serverMs).toBe(1003 * HOUR);
		expect(outbox()).toHaveLength(1);

		await flushLeaderboardOutbox();
		expect(serverMs).toBe(localMs());
	});

	it('does not answer "nothing missing" while refused time sits in the queue', async () => {
		setLocalMs(1002 * HOUR);
		seedOutbox(2 * HOUR);
		submit.mockResolvedValueOnce({ success: false, message: 'refused' });

		expect(await pushLocalTimeToLeaderboard()).toBeNull();
		expect(serverMs).toBe(1000 * HOUR);
	});

	it('sends nothing and forgets nothing when the server total cannot be read', async () => {
		await tick(30 * HOUR);
		sync.mockResolvedValue({ success: false, found: false, error: 'offline' });

		expect(await pushLocalTimeToLeaderboard()).toBeNull();

		expect(submit).not.toHaveBeenCalled();
		expect(settings[LEADERBOARD_UNCOMMITTED_KEY]).toBe(30 * HOUR);
	});
});
