/**
 * Tests for CueRecoveryService.
 *
 * The recovery service owns three previously-scattered concerns:
 *  - DB init + event prune at engine start
 *  - Sleep gap detection (heartbeat-based)
 *  - Missed-event reconciliation after wake
 *
 * Pulling them behind one façade lets the engine become a thin coordinator.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockInitCueDb = vi.fn();
const mockCloseCueDb = vi.fn();
const mockPruneCueEvents = vi.fn();
const mockGetLastHeartbeat = vi.fn<() => number | null>();
const mockFailOrphanedRunningEvents = vi.fn<(message: string) => number>(() => 0);
const mockQuarantineCorruptCueDb = vi.fn<() => string | null>();

vi.mock('../../../main/cue/cue-db', () => ({
	initCueDb: (...args: unknown[]) => mockInitCueDb(...args),
	closeCueDb: () => mockCloseCueDb(),
	pruneCueEvents: (...args: unknown[]) => mockPruneCueEvents(...args),
	failOrphanedRunningEvents: (message: string) => mockFailOrphanedRunningEvents(message),
	getLastHeartbeat: () => mockGetLastHeartbeat(),
	quarantineCorruptCueDb: () => mockQuarantineCorruptCueDb(),
}));

const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

import {
	createCueRecoveryService,
	EVENT_PRUNE_AGE_MS,
	ORPHANED_RUN_MESSAGE,
	SLEEP_THRESHOLD_MS,
} from '../../../main/cue/cue-recovery-service';
import type { CueConfig, CueEvent, CueSubscription } from '../../../main/cue/cue-types';

const pruneOptions = expect.objectContaining({ orphanedMessage: ORPHANED_RUN_MESSAGE });

function baseConfig(subscriptions: CueSubscription[]): CueConfig {
	return {
		subscriptions,
		settings: {
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
		},
	};
}

describe('cue-recovery-service', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('init', () => {
		it('returns ok and initializes the DB + prunes events', () => {
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			const result = service.init();

			expect(result.ok).toBe(true);
			expect(mockInitCueDb).toHaveBeenCalledOnce();
			expect(mockPruneCueEvents).toHaveBeenCalledWith(EVENT_PRUNE_AGE_MS, pruneOptions);
		});

		it('settles runs a killed engine left running, and says so', () => {
			mockFailOrphanedRunningEvents.mockReturnValueOnce(2);
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			expect(service.init().ok).toBe(true);
			expect(mockFailOrphanedRunningEvents).toHaveBeenCalledWith(ORPHANED_RUN_MESSAGE);
			expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('Marked 2 run(s)'));
		});

		it('logs nothing about orphans when there are none', () => {
			const onLog = vi.fn();
			createCueRecoveryService({ onLog, getSessions: () => new Map(), onDispatch: vi.fn() }).init();
			expect(onLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('Marked'));
		});

		it('prunes with the user configured retention window', () => {
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
				getCueHistoryRetentionDays: () => 30,
			});

			service.init();

			expect(mockPruneCueEvents).toHaveBeenCalledWith(30 * 24 * 60 * 60 * 1000, pruneOptions);
		});

		it('falls back to EVENT_PRUNE_AGE_MS when the setting is unusable', () => {
			// 0 would mean "delete every row" - the resolver must swallow it.
			for (const bad of [undefined, 0, -1, NaN, 'abc']) {
				mockPruneCueEvents.mockClear();
				const service = createCueRecoveryService({
					onLog: vi.fn(),
					getSessions: () => new Map(),
					onDispatch: vi.fn(),
					getCueHistoryRetentionDays: () => bad,
				});

				service.init();

				expect(mockPruneCueEvents).toHaveBeenCalledWith(EVENT_PRUNE_AGE_MS, pruneOptions);
			}
		});

		it('re-reads the setting on every init so a change needs no app restart', () => {
			let days: unknown = 7;
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
				getCueHistoryRetentionDays: () => days,
			});

			service.init();
			days = 21;
			service.init();

			expect(mockPruneCueEvents).toHaveBeenNthCalledWith(1, 7 * 24 * 60 * 60 * 1000, pruneOptions);
			expect(mockPruneCueEvents).toHaveBeenNthCalledWith(2, 21 * 24 * 60 * 60 * 1000, pruneOptions);
		});

		it('hands the prune the resolver that finds tokens and providers', () => {
			const resolveRunAttribution = vi.fn();
			createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
				resolveRunAttribution,
			}).init();

			expect(mockPruneCueEvents).toHaveBeenCalledWith(
				EVENT_PRUNE_AGE_MS,
				expect.objectContaining({ resolveAttribution: resolveRunAttribution })
			);
		});

		it('starts anyway and reports it when the background prune fails', async () => {
			const pruneError = new Error('stats database is not ready');
			mockPruneCueEvents.mockRejectedValueOnce(pruneError);
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			expect(service.init().ok).toBe(true);
			await vi.waitFor(() =>
				expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining(pruneError.message))
			);
			expect(mockCaptureException).toHaveBeenCalledWith(pruneError, {
				extra: { operation: 'cue.pruneHistory' },
			});
		});

		it('returns ok=false and logs/captures when DB init throws', () => {
			const dbError = new Error('disk full');
			mockInitCueDb.mockImplementation(() => {
				throw dbError;
			});
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			const result = service.init();

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error).toBe(dbError);
			}
			expect(onLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('Failed to initialize Cue database')
			);
			expect(mockCaptureException).toHaveBeenCalledWith(
				dbError,
				expect.objectContaining({ extra: { operation: 'cue.dbInit' } })
			);
			// pruneCueEvents must NOT be called after init failed.
			expect(mockPruneCueEvents).not.toHaveBeenCalled();
		});

		it('wraps non-Error throw values in an Error', () => {
			mockInitCueDb.mockImplementation(() => {
				throw 'plain string failure';
			});
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			const result = service.init();

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error).toBeInstanceOf(Error);
				expect(result.error.message).toBe('plain string failure');
			}
		});

		it('explains a database fenced by a newer build, without reporting it to Sentry', () => {
			// What 1.0.5 hit after a 1.1.x-RC installed the receipt reader floor.
			const fenced = Object.assign(new Error('no such function: maestro_cue_receipt_reader'), {
				code: 'SQLITE_ERROR',
			});
			mockInitCueDb.mockImplementation(() => {
				throw fenced;
			});
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			const result = service.init();

			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toBe(fenced);
			expect(onLog).toHaveBeenCalledWith(
				'warn',
				expect.stringContaining('upgraded by a newer Maestro build')
			);
			expect(mockCaptureException).not.toHaveBeenCalled();
			// Not corruption: the newer build's data must never be moved aside.
			expect(mockQuarantineCorruptCueDb).not.toHaveBeenCalled();
		});
	});

	describe('init with a corrupt database', () => {
		function corruptError(): Error {
			return Object.assign(new Error('database disk image is malformed'), {
				code: 'SQLITE_CORRUPT',
			});
		}

		function makeService(onLog = vi.fn()) {
			return createCueRecoveryService({ onLog, getSessions: () => new Map(), onDispatch: vi.fn() });
		}

		beforeEach(() => {
			mockInitCueDb.mockReset();
			mockPruneCueEvents.mockReset();
			mockQuarantineCorruptCueDb.mockReset();
			mockQuarantineCorruptCueDb.mockReturnValue('/data/cue.corrupt-stamp.db');
		});

		it('moves the file aside and starts on a new one when init finds corruption', () => {
			const dbError = corruptError();
			mockInitCueDb.mockImplementationOnce(() => {
				throw dbError;
			});
			const onLog = vi.fn();

			const result = makeService(onLog).init();

			expect(result.ok).toBe(true);
			expect(mockQuarantineCorruptCueDb).toHaveBeenCalledOnce();
			expect(mockInitCueDb).toHaveBeenCalledTimes(2);
			expect(mockPruneCueEvents).toHaveBeenCalledOnce();
			expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('moved it aside'));
			expect(mockCaptureException).toHaveBeenCalledWith(dbError, {
				extra: { operation: 'cue.dbCorruptRecovered' },
			});
		});

		it('recovers when corruption only shows on the first write (prune)', () => {
			mockPruneCueEvents.mockImplementationOnce(() => {
				throw corruptError();
			});

			const result = makeService().init();

			expect(result.ok).toBe(true);
			expect(mockQuarantineCorruptCueDb).toHaveBeenCalledOnce();
			expect(mockInitCueDb).toHaveBeenCalledTimes(2);
			expect(mockPruneCueEvents).toHaveBeenCalledTimes(2);
		});

		it('fails as before when the file cannot be moved aside', () => {
			const dbError = corruptError();
			mockInitCueDb.mockImplementation(() => {
				throw dbError;
			});
			mockQuarantineCorruptCueDb.mockReturnValue(null);

			const result = makeService().init();

			expect(result.ok).toBe(false);
			expect(mockInitCueDb).toHaveBeenCalledOnce();
			expect(mockCaptureException).toHaveBeenCalledWith(dbError, {
				extra: { operation: 'cue.dbInit' },
			});
		});

		it('fails when the new database fails too, and tries only once', () => {
			const retryError = new Error('disk I/O error');
			mockInitCueDb
				.mockImplementationOnce(() => {
					throw corruptError();
				})
				.mockImplementationOnce(() => {
					throw retryError;
				});

			const result = makeService().init();

			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toBe(retryError);
			expect(mockQuarantineCorruptCueDb).toHaveBeenCalledOnce();
			expect(mockInitCueDb).toHaveBeenCalledTimes(2);
		});

		it('never moves the file aside for an error that is not corruption', () => {
			mockInitCueDb.mockImplementationOnce(() => {
				throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
			});

			expect(makeService().init().ok).toBe(false);
			expect(mockQuarantineCorruptCueDb).not.toHaveBeenCalled();
		});
	});

	describe('detectSleepAndReconcile', () => {
		it('does nothing when there is no last heartbeat (first ever start)', () => {
			mockGetLastHeartbeat.mockReturnValue(null);
			const onDispatch = vi.fn();
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch,
			});

			service.detectSleepAndReconcile();

			expect(onDispatch).not.toHaveBeenCalled();
		});

		it('does nothing when the gap is below the sleep threshold', () => {
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			// Gap of just 1 minute - well under SLEEP_THRESHOLD_MS (2 minutes).
			mockGetLastHeartbeat.mockReturnValue(now - 60_000);

			const onDispatch = vi.fn();
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () =>
					new Map([
						[
							's1',
							{
								config: baseConfig([
									{
										name: 'beat',
										event: 'time.heartbeat',
										enabled: true,
										prompt: 'tick',
										interval_minutes: 1,
									},
								]),
								sessionName: 'Test',
							},
						],
					]),
				onDispatch,
			});

			service.detectSleepAndReconcile();

			expect(onDispatch).not.toHaveBeenCalled();
			expect(onLog).not.toHaveBeenCalledWith('cue', expect.stringContaining('Sleep detected'));
		});

		it('dispatches a catch-up event for each missed time.heartbeat subscription', () => {
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			// 10-minute gap - well over both the threshold and the 1-min interval.
			mockGetLastHeartbeat.mockReturnValue(now - 10 * 60_000);

			const onDispatch =
				vi.fn<(sessionId: string, sub: CueSubscription, event: CueEvent) => void>();
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () =>
					new Map([
						[
							's1',
							{
								config: baseConfig([
									{
										name: 'beat',
										event: 'time.heartbeat',
										enabled: true,
										prompt: 'tick',
										interval_minutes: 1,
									},
								]),
								sessionName: 'Test',
							},
						],
					]),
				onDispatch,
			});

			service.detectSleepAndReconcile();

			expect(onLog).toHaveBeenCalledWith('cue', expect.stringContaining('Sleep detected'));
			expect(onDispatch).toHaveBeenCalledOnce();
			const [sessionId, sub, event] = onDispatch.mock.calls[0];
			expect(sessionId).toBe('s1');
			expect(sub.name).toBe('beat');
			expect(event.type).toBe('time.heartbeat');
			expect(event.payload).toMatchObject({
				reconciled: true,
				missedCount: 10,
			});
		});

		it('logs a gap at engine start as downtime, not sleep, and reconciles the same way', () => {
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			mockGetLastHeartbeat.mockReturnValue(now - 10 * 60_000);

			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			service.detectSleepAndReconcile({ atEngineStart: true });

			expect(onLog).toHaveBeenCalledWith(
				'cue',
				'[CUE] Engine was not running for 10m. Reconciling missed events.'
			);
			expect(onLog).not.toHaveBeenCalledWith('cue', expect.stringContaining('Sleep detected'));
		});

		it('survives errors thrown by getLastHeartbeat', () => {
			mockGetLastHeartbeat.mockImplementation(() => {
				throw new Error('db read failed');
			});
			const onLog = vi.fn();
			const service = createCueRecoveryService({
				onLog,
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			expect(() => service.detectSleepAndReconcile()).not.toThrow();
			expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('Sleep detection failed'));
		});

		it('uses the documented sleep threshold value', () => {
			expect(SLEEP_THRESHOLD_MS).toBe(120_000);
		});
	});

	describe('shutdown', () => {
		it('closes the DB', () => {
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			service.shutdown();

			expect(mockCloseCueDb).toHaveBeenCalledOnce();
		});

		it('does not throw when DB close fails (e.g. never initialized)', () => {
			mockCloseCueDb.mockImplementation(() => {
				throw new Error('not open');
			});
			const service = createCueRecoveryService({
				onLog: vi.fn(),
				getSessions: () => new Map(),
				onDispatch: vi.fn(),
			});

			expect(() => service.shutdown()).not.toThrow();
		});
	});
});
