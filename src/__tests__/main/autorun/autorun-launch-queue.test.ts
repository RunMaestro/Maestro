/**
 * @file autorun-launch-queue.test.ts
 * @description The per-agent queue behind `maestro-cli auto-run --queue`:
 * launch-now on an idle agent, drain on a natural finish, hold on a Stop or a
 * failed launch, never drop a run, and survive a restart via the store file.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

import { AutoRunStateTracker } from '../../../main/autorun/autorun-state-tracker';
import {
	AutoRunLaunchQueue,
	type AutoRunLaunchFn,
	type AutoRunLaunchQueueDeps,
	type AutoRunQueueNotice,
} from '../../../main/autorun/autorun-launch-queue';
import type { ConfigureAutoRunConfig } from '../../../shared/autoRunQueue';

const SETTLE_MS = 100;
const START_TIMEOUT_MS = 1000;

function docs(...names: string[]): ConfigureAutoRunConfig {
	return { documents: names.map((name) => ({ filename: `/repo/.maestro/playbooks/${name}.md` })) };
}

/** A launch that claims the agent the way the renderer's startBatchRun does. */
function claimingLaunch(tracker: AutoRunStateTracker): ReturnType<typeof vi.fn<AutoRunLaunchFn>> {
	return vi.fn<AutoRunLaunchFn>(async (agentId) => {
		tracker.tryClaimStart(agentId);
		tracker.update(agentId, { isRunning: true });
		return { success: true };
	});
}

/** End the agent's current run, naturally or by a Stop. */
function finishRun(tracker: AutoRunStateTracker, agentId: string, stopped = false): void {
	if (stopped) tracker.update(agentId, { isRunning: true, isStopping: true });
	tracker.update(agentId, null);
}

describe('AutoRunLaunchQueue', () => {
	let tracker: AutoRunStateTracker;
	let queue: AutoRunLaunchQueue;
	let notify: ReturnType<typeof vi.fn<(notice: AutoRunQueueNotice) => void>>;

	function makeQueue(launch: AutoRunLaunchFn, extra: Partial<AutoRunLaunchQueueDeps> = {}) {
		queue = new AutoRunLaunchQueue({
			tracker,
			launch,
			notify,
			settleMs: SETTLE_MS,
			startTimeoutMs: START_TIMEOUT_MS,
			...extra,
		});
		return queue;
	}

	beforeEach(() => {
		vi.useFakeTimers();
		tracker = new AutoRunStateTracker();
		notify = vi.fn<(notice: AutoRunQueueNotice) => void>();
	});

	afterEach(() => {
		queue?.dispose();
		vi.useRealTimers();
	});

	it('launches at once on an idle agent with nothing queued', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);

		const outcome = await queue.enqueue('a', docs('one'));

		expect(outcome).toEqual({ started: true });
		expect(launch).toHaveBeenCalledWith('a', { ...docs('one'), launch: true });
		expect(queue.snapshot('a').items).toEqual([]);
	});

	it('reports an immediate launch failure to the caller without queueing the run', async () => {
		makeQueue(
			vi.fn<AutoRunLaunchFn>(async () => ({ success: false, error: 'Session a not found' }))
		);

		const outcome = await queue.enqueue('a', docs('one'));

		expect(outcome).toEqual({ started: false, queued: false, error: 'Session a not found' });
		expect(queue.snapshot('a')).toMatchObject({ held: false, running: false, items: [] });
	});

	it('queues behind a running Auto Run and reports the position', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });

		const first = await queue.enqueue('a', docs('one'));
		const second = await queue.enqueue('a', docs('two'));

		expect(first).toMatchObject({ started: false, queued: true, position: 1 });
		expect(second).toMatchObject({ started: false, queued: true, position: 2 });
		expect(launch).not.toHaveBeenCalled();
		expect(queue.snapshot('a')).toMatchObject({ running: true, held: false });
		expect(queue.snapshot('a').items).toHaveLength(2);
	});

	it('queues a second run sent while the first is still being launched', async () => {
		let release: (() => void) | undefined;
		const launch = vi.fn<AutoRunLaunchFn>(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ success: true });
				})
		);
		makeQueue(launch);

		const first = queue.enqueue('a', docs('one'));
		const second = await queue.enqueue('a', docs('two'));
		release?.();

		expect(await first).toEqual({ started: true });
		expect(second).toMatchObject({ queued: true, position: 1 });
		expect(launch).toHaveBeenCalledTimes(1);
	});

	it('launches the next run after the current one finishes on its own', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));
		await queue.enqueue('a', docs('two'));

		finishRun(tracker, 'a');
		// The settle delay lets the finished run's tail clear first.
		expect(launch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(launch).toHaveBeenCalledTimes(1);
		expect(launch.mock.calls[0][1].documents[0].filename).toContain('one.md');
		expect(queue.snapshot('a').items).toHaveLength(1);

		finishRun(tracker, 'a');
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(launch).toHaveBeenCalledTimes(2);
		expect(launch.mock.calls[1][1].documents[0].filename).toContain('two.md');
		expect(queue.snapshot('a').items).toEqual([]);
	});

	it('holds the queue when the user stops the run, and resume releases it', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));

		finishRun(tracker, 'a', true);
		await vi.advanceTimersByTimeAsync(SETTLE_MS * 5);

		expect(launch).not.toHaveBeenCalled();
		expect(queue.snapshot('a')).toMatchObject({ held: true, holdReason: 'stopped' });
		expect(notify).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'a', color: 'yellow' }));

		const resumed = await queue.resume('a');

		expect(resumed).toEqual({ started: true });
		expect(launch).toHaveBeenCalledTimes(1);
		expect(queue.snapshot('a')).toMatchObject({ held: false, items: [] });
	});

	it('resume on a busy agent only releases the hold', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));
		finishRun(tracker, 'a', true);
		tracker.update('a', { isRunning: true });

		expect(await queue.resume('a')).toEqual({ started: false, reason: 'running' });
		expect(queue.snapshot('a').held).toBe(false);
		expect(launch).not.toHaveBeenCalled();
	});

	it('resume with nothing queued says so', async () => {
		makeQueue(claimingLaunch(tracker));
		expect(await queue.resume('a')).toEqual({ started: false, reason: 'empty' });
	});

	it('puts a refused run back at the head and holds the queue', async () => {
		const launch = vi.fn<AutoRunLaunchFn>(async () => ({
			success: false,
			error: 'No Auto Run folder configured for this session',
		}));
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		const queued = await queue.enqueue('a', docs('one'));
		await queue.enqueue('a', docs('two'));
		if (queued.started || !queued.queued) throw new Error('expected the run to queue');

		finishRun(tracker, 'a');
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		const snapshot = queue.snapshot('a');
		expect(snapshot).toMatchObject({
			held: true,
			holdReason: 'launch-failed',
			lastError: 'No Auto Run folder configured for this session',
		});
		expect(snapshot.items.map((item) => item.id)).toEqual([queued.item.id, expect.any(String)]);
		expect(notify).toHaveBeenCalledWith(expect.objectContaining({ color: 'red' }));
	});

	it('holds the queue when an accepted launch never claims the agent', async () => {
		// The renderer acks, then refuses inside startBatchRun (Auto Run disabled).
		const launch = vi.fn<AutoRunLaunchFn>(async () => ({ success: true }));
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));

		finishRun(tracker, 'a');
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(launch).toHaveBeenCalledTimes(1);
		expect(queue.snapshot('a')).toMatchObject({ running: true, items: [] });

		await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS);

		expect(queue.snapshot('a')).toMatchObject({
			running: false,
			held: true,
			holdReason: 'launch-failed',
		});
		expect(queue.snapshot('a').items).toHaveLength(1);
	});

	it('does not time out a launch whose run claimed the agent', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));
		finishRun(tracker, 'a');
		await vi.advanceTimersByTimeAsync(SETTLE_MS + START_TIMEOUT_MS * 2);

		expect(queue.snapshot('a')).toMatchObject({ held: false, items: [] });
		expect(notify).not.toHaveBeenCalled();
	});

	it('ignores final edges for agents with nothing queued', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('b', { isRunning: true });
		finishRun(tracker, 'b');
		await vi.advanceTimersByTimeAsync(SETTLE_MS);
		expect(launch).not.toHaveBeenCalled();
	});

	it('removes a run by ID or unique prefix, and clears a queue', async () => {
		makeQueue(claimingLaunch(tracker));
		tracker.update('a', { isRunning: true });
		const one = await queue.enqueue('a', docs('one'));
		await queue.enqueue('a', docs('two'));
		await queue.enqueue('a', docs('three'));
		if (one.started || !one.queued) throw new Error('expected the run to queue');

		expect(queue.remove('a', one.item.id.slice(0, 4))?.id).toBe(one.item.id);
		expect(queue.remove('a', 'nope')).toBeNull();
		expect(queue.snapshot('a').items).toHaveLength(2);
		expect(queue.clear('a')).toBe(2);
		expect(queue.snapshot('a').items).toEqual([]);
	});

	it('lists only agents that have queued runs', async () => {
		makeQueue(claimingLaunch(tracker));
		tracker.update('a', { isRunning: true });
		tracker.update('b', { isRunning: true });
		await queue.enqueue('a', docs('one'));

		expect(queue.snapshots().map((snapshot) => snapshot.agentId)).toEqual(['a']);
	});

	it('forget drops a deleted agent queue without launching it', async () => {
		const launch = claimingLaunch(tracker);
		makeQueue(launch);
		tracker.update('a', { isRunning: true });
		await queue.enqueue('a', docs('one'));

		queue.forget('a');
		finishRun(tracker, 'a');
		await vi.advanceTimersByTimeAsync(SETTLE_MS);

		expect(launch).not.toHaveBeenCalled();
		expect(queue.snapshots()).toEqual([]);
	});

	describe('persistence', () => {
		let dir: string;

		beforeEach(() => {
			vi.useRealTimers();
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-queue-'));
		});

		afterEach(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});

		it('restores queued runs and holds from the store file', async () => {
			const storePath = path.join(dir, 'autorun-launch-queue.json');
			makeQueue(claimingLaunch(tracker), { storePath });
			tracker.update('a', { isRunning: true });
			await queue.enqueue('a', docs('one'));
			await queue.enqueue('a', docs('two'));
			finishRun(tracker, 'a', true);
			await queue.flush();
			queue.dispose();

			const restored = makeQueue(claimingLaunch(new AutoRunStateTracker()), { storePath });

			expect(restored.snapshot('a')).toMatchObject({ held: true, holdReason: 'stopped' });
			expect(restored.snapshot('a').items).toHaveLength(2);
		});

		it('starts empty from a corrupt store file', () => {
			const storePath = path.join(dir, 'autorun-launch-queue.json');
			fs.writeFileSync(storePath, '{not json');

			makeQueue(claimingLaunch(tracker), { storePath });

			expect(queue.snapshots()).toEqual([]);
		});
	});
});
