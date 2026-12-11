/**
 * Tests for the reader behind `fs:directorySize`: when it walks, when it
 * answers from what it remembers, and what it keeps across a restart.
 *
 * The walk itself is a stand-in the test finishes by hand, and `Date.now` is
 * the test's clock, so "this walk took four seconds" costs no real time.
 *
 * `directoryBytes`, the plain byte total Local Models reports disk with, runs
 * against a real temp directory: what is being tested is how the walk treats
 * the filesystem, so mocking `fs` would test the mock.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

// The real writer, with a gate a test can hold one write behind and tracking so
// afterEach can drain background saves before removing `tmp`.
const writeGate = vi.hoisted(() => ({
	holds: [] as Promise<void>[],
	inFlight: new Set<Promise<unknown>>(),
}));
vi.mock('../../../main/utils/atomic-json-store', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../main/utils/atomic-json-store')>();
	return {
		...actual,
		atomicWriteJson: vi.fn((file: string, data: unknown) => {
			const pending = (async () => {
				await writeGate.holds.shift();
				return actual.atomicWriteJson(file, data);
			})();
			writeGate.inFlight.add(pending);
			void pending.finally(() => writeGate.inFlight.delete(pending)).catch(() => {});
			return pending;
		}),
	};
});

// Stand-in worker threads: the default walk's tests answer or end them by hand.
const workers = vi.hoisted(() => [] as any[]);
vi.mock('worker_threads', async () => {
	const { EventEmitter } = await import('events');
	class Worker extends EventEmitter {
		unref = vi.fn();
		constructor(
			public script: string,
			public options: { workerData: unknown }
		) {
			super();
			workers.push(this);
		}
	}
	return { Worker };
});

import {
	createDirectorySizeReader,
	directoryBytes,
	DIRECTORY_SIZE_MAX_CONCURRENT_WALKS,
} from '../../../main/utils/directory-size';
import type {
	DirectorySizeLimits,
	DirectorySizeResult,
} from '../../../main/utils/directory-size-walk';
import { captureException } from '../../../main/utils/sentry';

const LIMITS: DirectorySizeLimits = { maxDepth: 10 };

const totals = (fileCount: number): DirectorySizeResult => ({
	totalSize: fileCount * 10,
	fileCount,
	folderCount: 1,
});

let tmp: string;
let cacheFile: string;
let now: number;

interface StartedWalk {
	dirPath: string;
	ignorePatterns: string[];
	/** Finish the walk `tookMs` after it started. */
	finish(result: DirectorySizeResult, tookMs: number): void;
	fail(error: Error): void;
}

/** A reader over walks the test finishes by hand. */
function readerWithControlledWalks() {
	const walks: StartedWalk[] = [];
	const walk = vi.fn(
		(dirPath: string, ignorePatterns: string[]) =>
			new Promise<DirectorySizeResult>((resolve, reject) => {
				walks.push({
					dirPath,
					ignorePatterns,
					finish: (result, tookMs) => {
						now += tookMs;
						resolve(result);
					},
					fail: reject,
				});
			})
	);
	const read = createDirectorySizeReader({ limits: LIMITS, walk, cacheFile });
	const started = (count: number) => vi.waitFor(() => expect(walk).toHaveBeenCalledTimes(count));
	return { read, walk, walks, started };
}

beforeEach(() => {
	vi.clearAllMocks();
	workers.length = 0;
	writeGate.holds.length = 0;
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-directory-size-reader-'));
	cacheFile = path.join(tmp, 'directory-size-cache.json');
	now = 1_000_000;
	vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(async () => {
	// Drain queued fire-and-forget cache saves before deleting `tmp`, otherwise an
	// in-flight rename from one test can fail with ENOENT during the next test and
	// trigger unexpected `captureException` calls.
	await new Promise((resolve) => setImmediate(resolve));
	while (writeGate.inFlight.size > 0) {
		await Promise.allSettled([...writeGate.inFlight]);
		await new Promise((resolve) => setImmediate(resolve));
	}
	vi.restoreAllMocks();
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe('createDirectorySizeReader', () => {
	// The Files panel asks from several places inside one refresh cycle.
	it('collapses identical back-to-back requests into one walk', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const a = read('/dedupe', ['node_modules']);
		const b = read('/dedupe', ['node_modules']);
		await started(1);
		walks[0].finish(totals(1), 5);
		expect(await a).toEqual(totals(1));
		expect(await b).toEqual(totals(1));

		now += 1_000;
		expect(await read('/dedupe', ['node_modules'])).toEqual(totals(1));
		expect(walk).toHaveBeenCalledTimes(1);
	});

	it('does not reuse one directory answer for a different request', async () => {
		const { read, walks, started } = readerWithControlledWalks();

		const one = read('/one', ['x']);
		const two = read('/two', ['x']);
		const twoOtherPatterns = read('/two', ['y']);
		await started(2);
		walks.find((w) => w.dirPath === '/one')!.finish(totals(1), 5);
		walks.find((w) => w.dirPath === '/two' && w.ignorePatterns[0] === 'x')!.finish(totals(2), 5);
		await started(3);
		walks.find((w) => w.dirPath === '/two' && w.ignorePatterns[0] === 'y')!.finish(totals(3), 5);

		expect((await one).fileCount).toBe(1);
		expect((await two).fileCount).toBe(2);
		expect((await twoOtherPatterns).fileCount).toBe(3);
	});

	// Several agents on large volumes must not read the same disk all at once.
	it('runs at most DIRECTORY_SIZE_MAX_CONCURRENT_WALKS walks, and times a queued walk from its start', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const answers = ['/v1', '/v2', '/v3'].map((dir) => read(dir, []));
		await started(DIRECTORY_SIZE_MAX_CONCURRENT_WALKS);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(walk).toHaveBeenCalledTimes(DIRECTORY_SIZE_MAX_CONCURRENT_WALKS);

		// The queued walk waits ten seconds for a slot, then runs in 50ms.
		walks[0].finish(totals(1), 10_000);
		await started(3);
		walks[2].finish(totals(3), 50);
		walks[1].finish(totals(2), 5);
		expect((await Promise.all(answers)).map((r) => r.fileCount)).toEqual([1, 2, 3]);

		// Quick, so it is walked again after the short reuse window rather than
		// answered from stale totals as a slow directory would be.
		now += 2_000;
		const again = read('/v3', []);
		await started(4);
		walks[3].finish(totals(4), 5);
		expect(await again).toEqual(totals(4));
	});

	// A walk of a huge directory runs for minutes. Every refresh in that time
	// must join it, not start another walk on top of it.
	it('joins a walk that is still running, however long it has run', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const first = read('/slow', []);
		await started(1);
		now += 60_000;
		const late = read('/slow', []);
		walks[0].finish(totals(9), 1_000);

		expect(await late).toEqual(totals(9));
		expect(await first).toEqual(totals(9));
		expect(walk).toHaveBeenCalledTimes(1);
	});

	it('walks a quick directory again after the reuse window and waits for the new totals', async () => {
		const { read, walks, started } = readerWithControlledWalks();

		const first = read('/repo', []);
		await started(1);
		walks[0].finish(totals(1), 50);
		expect(await first).toEqual(totals(1));

		now += 2_000;
		const second = read('/repo', []);
		await started(2);
		walks[1].finish(totals(2), 50);
		expect(await second).toEqual(totals(2));
	});

	it('answers a slow directory from its last totals and refreshes it in the background', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const first = read('/volume', []);
		await started(1);
		walks[0].finish(totals(100), 4_000);
		expect(await first).toEqual(totals(100));

		// Ten times a four-second walk has not passed: no new walk.
		now += 30_000;
		expect(await read('/volume', [])).toEqual(totals(100));
		expect(walk).toHaveBeenCalledTimes(1);

		// Past it: the last totals come back at once and a walk starts behind them.
		now += 15_000;
		expect(await read('/volume', [])).toEqual(totals(100));
		await started(2);
		expect(await read('/volume', [])).toEqual(totals(100));
		expect(walk).toHaveBeenCalledTimes(2);

		walks[1].finish(totals(101), 4_000);
		await vi.waitFor(async () => expect(await read('/volume', [])).toEqual(totals(101)));
		expect(walk).toHaveBeenCalledTimes(2);
	});

	it('remembers a slow directory across a restart, and only a slow one', async () => {
		const before = readerWithControlledWalks();
		const slow = before.read('/volume', ['node_modules']);
		await before.started(1);
		before.walks[0].finish(totals(100), 4_000);
		await slow;
		const quick = before.read('/repo', ['node_modules']);
		await before.started(2);
		before.walks[1].finish(totals(1), 50);
		await quick;
		await vi.waitFor(() => expect(fs.existsSync(cacheFile)).toBe(true));
		const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
		expect(Object.values(saved.entries)).toEqual([
			expect.objectContaining({ result: totals(100), walkMs: 4_000 }),
		]);

		// The next launch, an hour later.
		now += 3_600_000;
		const after = readerWithControlledWalks();
		expect(await after.read('/volume', ['node_modules'])).toEqual(totals(100));
		await after.started(1);
		expect(after.walks[0].dirPath).toBe('/volume');

		const quickAgain = after.read('/repo', ['node_modules']);
		await after.started(2);
		after.walks[1].finish(totals(2), 50);
		expect(await quickAgain).toEqual(totals(2));
	});

	// Two slow walks finishing back to back start two writes. If the first write
	// lands last, its older snapshot is what stays on disk.
	it('keeps both directories in the cache file when the first of two saves lands last', async () => {
		let releaseFirstWrite!: () => void;
		writeGate.holds.push(new Promise<void>((resolve) => (releaseFirstWrite = resolve)));
		try {
			const { read, walks, started } = readerWithControlledWalks();

			const first = read('/volume-a', []);
			const second = read('/volume-b', []);
			await started(2);
			walks.find((w) => w.dirPath === '/volume-a')!.finish(totals(1), 4_000);
			await first;
			walks.find((w) => w.dirPath === '/volume-b')!.finish(totals(2), 4_000);
			await second;
		} finally {
			releaseFirstWrite();
		}

		await vi.waitFor(() => {
			const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
			expect(Object.keys(saved.entries).sort()).toEqual(['/volume-a\u0000', '/volume-b\u0000']);
		});
	});

	// A one-second walk answers for ten seconds. Asking for another directory in
	// that time must not throw its totals away.
	it('keeps totals inside their reuse window when another directory is asked for', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const a = read('/a', []);
		await started(1);
		walks[0].finish(totals(1), 1_000);
		await a;

		now += 2_500;
		const b = read('/b', []);
		await started(2);
		walks[1].finish(totals(2), 5);
		await b;

		expect(await read('/a', [])).toEqual(totals(1));
		expect(walk).toHaveBeenCalledTimes(2);
	});

	// Slow totals are kept past their reuse window, but not without limit: memory
	// holds as many as the cache file does, newest first.
	it('holds no more slow directories than the cache file keeps', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		for (let i = 0; i < 65; i++) {
			const answer = read(`/volume-${i}`, []);
			await started(i + 1);
			walks[i].finish(totals(i), 4_000);
			await answer;
		}
		// A new directory is what prunes. The oldest slow one is the one let go.
		const fresh = read('/fresh', []);
		await started(66);
		walks[65].finish(totals(0), 5);
		await fresh;

		now += 3_600_000;
		// Still held: answered at once from its last totals, refreshed behind them.
		expect(await read('/volume-64', [])).toEqual(totals(64));
		await started(67);
		// Let go: nothing to answer with until its new walk finishes.
		const oldest = read('/volume-0', []);
		await started(68);
		walks[67].finish(totals(100), 5);
		expect(await oldest).toEqual(totals(100));
		expect(walk).toHaveBeenCalledTimes(68);
	});

	it('hands every walk the limits it was built with', async () => {
		const { read, walk, walks, started } = readerWithControlledWalks();

		const answer = read('/repo', ['node_modules']);
		await started(1);
		walks[0].finish(totals(1), 5);
		await answer;

		expect(walk).toHaveBeenCalledWith('/repo', ['node_modules'], LIMITS);
	});

	// Saved totals missing a count are not an answer.
	it('ignores saved totals that lack a field', async () => {
		fs.writeFileSync(
			cacheFile,
			JSON.stringify({
				version: 1,
				entries: {
					'/volume\u0000': {
						result: { totalSize: 1, fileCount: 1 },
						settledAt: now,
						walkMs: 4_000,
					},
				},
			})
		);
		const { read, walks, started } = readerWithControlledWalks();

		const answer = read('/volume', []);
		await started(1);
		walks[0].finish(totals(7), 50);
		expect(await answer).toEqual(totals(7));
	});

	it('starts clean from a cache file that is not valid', async () => {
		fs.writeFileSync(cacheFile, '{"version":1,"entries":{"bad":{"result":{"fileCount":"many"}}}');
		const { read, walks, started } = readerWithControlledWalks();

		const answer = read('/repo', []);
		await started(1);
		walks[0].finish(totals(4), 50);
		expect(await answer).toEqual(totals(4));
		expect(captureException).not.toHaveBeenCalled();
	});

	it('reports a failed walk and tries again on the next request', async () => {
		const { read, walks, started } = readerWithControlledWalks();

		const failing = read('/repo', []);
		await started(1);
		walks[0].fail(new Error('worker died'));
		await expect(failing).rejects.toThrow('worker died');
		expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
			operation: 'fs:directorySize',
		});

		const retry = read('/repo', []);
		await started(2);
		walks[1].finish(totals(3), 50);
		expect(await retry).toEqual(totals(3));
	});

	it('keeps the last totals of a slow directory when its background walk fails', async () => {
		const { read, walks, started } = readerWithControlledWalks();

		const first = read('/volume', []);
		await started(1);
		walks[0].finish(totals(100), 4_000);
		await first;

		now += 60_000;
		expect(await read('/volume', [])).toEqual(totals(100));
		await started(2);
		walks[1].fail(new Error('worker died'));
		await vi.waitFor(() => expect(captureException).toHaveBeenCalledTimes(1));

		expect(await read('/volume', [])).toEqual(totals(100));
		await started(3);
	});

	// The wiring `fs:directorySize` depends on: with no walk handed in, the count
	// runs in a worker thread, not in the main process.
	describe('the default walk', () => {
		const startedWorker = () => vi.waitFor(() => expect(workers).toHaveLength(1));

		it('counts on a worker thread started with the directory, the patterns and the limits', async () => {
			const read = createDirectorySizeReader({ limits: LIMITS, cacheFile });

			const answer = read('/repo', ['node_modules']);
			await startedWorker();
			expect(path.basename(workers[0].script)).toBe('directory-size-worker.js');
			expect(workers[0].options.workerData).toEqual({
				dirPath: '/repo',
				ignorePatterns: ['node_modules'],
				limits: LIMITS,
			});
			// A count still running must not hold the app open at quit.
			expect(workers[0].unref).toHaveBeenCalledOnce();

			workers[0].emit('message', totals(5));
			workers[0].emit('exit', 0);
			expect(await answer).toEqual(totals(5));
			expect(captureException).not.toHaveBeenCalled();
		});

		it('fails the request, and reports it, when the worker ends without answering', async () => {
			const read = createDirectorySizeReader({ limits: LIMITS, cacheFile });

			const answer = read('/repo', []);
			await startedWorker();
			workers[0].emit('exit', 1);

			await expect(answer).rejects.toThrow('exited with code 1 before answering');
			expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
				operation: 'fs:directorySize',
			});
		});

		it('fails the request with the worker error', async () => {
			const read = createDirectorySizeReader({ limits: LIMITS, cacheFile });

			const answer = read('/repo', []);
			await startedWorker();
			workers[0].emit('error', new Error('worker script missing'));

			await expect(answer).rejects.toThrow('worker script missing');
		});
	});
});

describe('directoryBytes', () => {
	let root: string;

	beforeEach(async () => {
		root = await fsp.mkdtemp(path.join(os.tmpdir(), 'maestro-dirsize-'));
	});

	afterEach(async () => {
		await fsp.rm(root, { recursive: true, force: true });
	});

	it('sums every file, nested directories included', async () => {
		await fsp.writeFile(path.join(root, 'a.bin'), Buffer.alloc(100));
		await fsp.mkdir(path.join(root, 'nested', 'deeper'), { recursive: true });
		await fsp.writeFile(path.join(root, 'nested', 'b.bin'), Buffer.alloc(250));
		await fsp.writeFile(path.join(root, 'nested', 'deeper', 'c.bin'), Buffer.alloc(7));

		expect(await directoryBytes(root)).toBe(357);
	});

	it('reads a missing directory as zero', async () => {
		expect(await directoryBytes(path.join(root, 'never-installed'))).toBe(0);
	});

	it('reads a path that is a file, not a directory, as zero', async () => {
		const file = path.join(root, 'plain.txt');
		await fsp.writeFile(file, 'hello');
		expect(await directoryBytes(file)).toBe(0);
	});

	it.skipIf(process.platform === 'win32')('does not follow symbolic links', async () => {
		const outside = await fsp.mkdtemp(path.join(os.tmpdir(), 'maestro-dirsize-outside-'));
		try {
			await fsp.writeFile(path.join(outside, 'big.bin'), Buffer.alloc(10_000));
			await fsp.writeFile(path.join(root, 'own.bin'), Buffer.alloc(10));
			await fsp.symlink(path.join(outside, 'big.bin'), path.join(root, 'link.bin'));
			await fsp.symlink(outside, path.join(root, 'linked-dir'));

			expect(await directoryBytes(root)).toBe(10);
		} finally {
			await fsp.rm(outside, { recursive: true, force: true });
		}
	});
});
