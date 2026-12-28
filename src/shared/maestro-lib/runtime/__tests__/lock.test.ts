import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsModule, * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** What another process does, or Windows does, inside this process's next write or read. One use each. */
const during = vi.hoisted(() => ({
	/** Runs once a file has been opened for writing and holds nothing yet. */
	write: undefined as (() => void) | undefined,
	/** Runs instead of a read, and may do the read. */
	read: undefined as ((read: () => string) => string) | undefined,
}));
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	const writeFileSync = ((target, data, options) => {
		const run = during.write;
		if (!run || typeof target !== 'string') return actual.writeFileSync(target, data, options);
		during.write = undefined;
		const flag = typeof options === 'object' && options?.flag ? options.flag : 'w';
		const fd = actual.openSync(target, flag);
		try {
			run();
			actual.writeFileSync(fd, data);
		} finally {
			actual.closeSync(fd);
		}
	}) as typeof actual.writeFileSync;
	const readFileSync = ((target: string, options: 'utf-8') => {
		const run = during.read;
		during.read = undefined;
		const read = () => actual.readFileSync(target, options);
		return run ? run(read) : read();
	}) as typeof actual.readFileSync;
	const mocked = { ...actual, writeFileSync, readFileSync };
	return { ...mocked, default: mocked };
});

import { FileLockTimeoutError } from '../../../crossProcessLock';
import {
	createProcessLock,
	inspectProcessLockContent,
	startLockHeartbeat,
	type ProcessLockAcquireResult,
	type ProcessLockDeps,
	type ProcessLockSpec,
} from '../lock';

// The real fs, except that a test can refuse the exclusive create of the lock file.
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
		if (typeof options === 'object' && options?.flag === 'wx') refuseLockCreate?.();
		actual.writeFileSync(file, data, options);
	};
	return { ...actual, writeFileSync };
});

/** Runs before each lock create; throw from it to refuse the create. */
let refuseLockCreate: (() => void) | null = null;
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(value: NodeJS.Platform): void {
	Object.defineProperty(process, 'platform', { ...realPlatform, value });
}
/** The error Windows gives for a lock that is deleted but still open elsewhere. */
function deletePending(syscall: string): Error {
	return Object.assign(new Error(`EPERM: operation not permitted, ${syscall}`), {
		code: 'EPERM',
		syscall,
	});
}
afterEach(() => {
	refuseLockCreate = null;
	Object.defineProperty(process, 'platform', realPlatform);
});

const SPEC: ProcessLockSpec = {
	fileName: 'test.lock',
	heartbeatMs: 1_000,
	staleMs: 6_000,
	bootToleranceMs: 500,
};

const T0 = Date.parse('2026-10-04T12:00:00Z');
const BOOT = T0 - 3_600_000;

describe('createProcessLock', () => {
	let dir: string;
	let now: number;
	let alive: Set<number>;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-lock-test-'));
		now = T0;
		alive = new Set([100, 200]);
	});
	afterEach(() => {
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A lock as process `pid`, with the injected clock and pid probe. */
	function as(pid: number, extra: Partial<ProcessLockDeps> = {}) {
		return createProcessLock<'a' | 'b'>(dir, SPEC, {
			pid,
			now: () => now,
			bootTime: () => BOOT,
			isPidAlive: (p) => alive.has(p),
			hostname: () => 'testhost',
			...extra,
		});
	}

	/** Process `pid` starting while this one is inside a step. `waiting`: it is kept out until that ends. */
	function startMeanwhile(pid: number): ProcessLockAcquireResult | 'waiting' {
		vi.useFakeTimers({ toFake: ['Date'] });
		const pause = vi.spyOn(Atomics, 'wait').mockImplementation((_array, _index, _value, ms) => {
			vi.setSystemTime(Date.now() + ms!);
			return 'timed-out';
		});
		try {
			return as(pid).acquire('b');
		} catch (error) {
			if (error instanceof FileLockTimeoutError) return 'waiting';
			throw error;
		} finally {
			pause.mockRestore();
			vi.useRealTimers();
		}
	}

	const file = () => path.join(dir, SPEC.fileName);
	const written = () => JSON.parse(fs.readFileSync(file(), 'utf-8'));

	it('acquires a missing lock, creating the directory, and records pid, mode, boot, and host', () => {
		const nested = path.join(dir, 'deep', 'er');
		const lock = createProcessLock<'a'>(nested, SPEC, {
			pid: 100,
			now: () => now,
			bootTime: () => BOOT,
			isPidAlive: (p) => alive.has(p),
			hostname: () => 'testhost',
		});
		expect(lock.acquire('a')).toEqual({ acquired: true });
		const info = JSON.parse(fs.readFileSync(path.join(nested, SPEC.fileName), 'utf-8'));
		expect(info).toMatchObject({ pid: 100, mode: 'a', bootTime: BOOT, host: 'testhost' });
		expect(info.startedAt).toBe(new Date(T0).toISOString());
		expect(info.heartbeatAt).toBe(info.startedAt);
	});

	it('refuses while another live process holds it, and names the holder', () => {
		as(100).acquire('a');
		const result = as(200).acquire('b');
		expect(result.acquired).toBe(false);
		if (!result.acquired) expect(result.heldBy).toMatchObject({ pid: 100, mode: 'a' });
		expect(written().pid).toBe(100);
	});

	it('re-acquiring a lock this process holds is a success', () => {
		const lock = as(100);
		lock.acquire('a');
		expect(lock.acquire('b')).toEqual({ acquired: true });
		expect(written().mode).toBe('b');
	});

	describe('reclaiming a stale lock', () => {
		it('takes over from a pid that is gone', () => {
			as(100).acquire('a');
			alive.delete(100);
			expect(as(200).acquire('b')).toEqual({ acquired: true });
			expect(written()).toMatchObject({ pid: 200, mode: 'b' });
		});

		it('takes over from a live pid written in an earlier boot (a reused pid)', () => {
			fs.writeFileSync(
				file(),
				JSON.stringify({
					pid: 100,
					mode: 'a',
					startedAt: new Date(T0).toISOString(),
					bootTime: BOOT - 86_400_000,
				})
			);
			expect(as(200).acquire('b')).toEqual({ acquired: true });
		});

		it('takes over from a live pid whose heartbeat went quiet', () => {
			as(100).acquire('a');
			now += SPEC.staleMs + 1;
			expect(as(200).acquire('b')).toEqual({ acquired: true });
		});

		it('still honors a heartbeat exactly at the stale window', () => {
			as(100).acquire('a');
			now += SPEC.staleMs;
			expect(as(200).acquire('b').acquired).toBe(false);
		});

		it('takes over from a corrupt file, once it is too old to be one still being written', () => {
			fs.writeFileSync(file(), '{oops');
			expect(() => as(200).acquire('b')).toThrow('still being written');
			expect(fs.readFileSync(file(), 'utf-8')).toBe('{oops');

			const old = (Date.now() - 60_000) / 1000;
			fs.utimesSync(file(), old, old);
			expect(as(200).acquire('b')).toEqual({ acquired: true });
		});

		it('tolerates a small boot-time drift', () => {
			fs.writeFileSync(
				file(),
				JSON.stringify({
					pid: 100,
					mode: 'a',
					startedAt: new Date(T0).toISOString(),
					bootTime: BOOT + 400,
				})
			);
			expect(as(200).acquire('b').acquired).toBe(false);
		});
	});

	describe('a stale lock Windows is still deleting', () => {
		/** Leave a dead owner's lock behind, so `acquire` deletes it and then creates its own. */
		function leaveStaleLock() {
			as(100).acquire('a');
			alive.delete(100);
		}

		it('is waited out, not raced through in three immediate attempts', () => {
			leaveStaleLock();
			setPlatform('win32');
			let closesAt = 0;
			refuseLockCreate = () => {
				closesAt ||= Date.now() + 25;
				if (Date.now() < closesAt) throw deletePending('open');
			};
			expect(as(200).acquire('b')).toEqual({ acquired: true });
			expect(written()).toMatchObject({ pid: 200, mode: 'b' });
		});

		it('surfaces the refusal when it lasts, and names no holder', () => {
			leaveStaleLock();
			setPlatform('win32');
			const refusal = deletePending('open');
			const create = vi.fn(() => {
				throw refusal;
			});
			refuseLockCreate = create;
			let thrown: unknown;
			try {
				as(200).acquire('b');
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBe(refusal);
			expect(create).toHaveBeenCalledTimes(3);
		});

		it('names a rival that took the lock during the refusals', () => {
			leaveStaleLock();
			setPlatform('win32');
			let creates = 0;
			refuseLockCreate = () => {
				if (++creates < 3) throw deletePending('open');
				refuseLockCreate = null;
				alive.add(300);
				as(300).acquire('a');
				throw deletePending('open');
			};
			expect(as(200).acquire('b')).toMatchObject({ acquired: false, heldBy: { pid: 300 } });
		});

		it('is not assumed on other platforms or for a failed write', () => {
			const create = vi.fn();
			refuseLockCreate = create;
			setPlatform('linux');
			create.mockImplementation(() => {
				throw deletePending('open');
			});
			expect(() => as(200).acquire('b')).toThrow('EPERM');
			setPlatform('win32');
			create.mockImplementation(() => {
				throw deletePending('write');
			});
			expect(() => as(200).acquire('b')).toThrow('EPERM');
			expect(create).toHaveBeenCalledTimes(2);
		});
	});

	describe('inspect and holder', () => {
		it('says none for a missing file and unreadable for corrupt or pid-less content', () => {
			expect(as(100).inspect()).toEqual({ state: 'none' });
			fs.writeFileSync(file(), '{oops');
			expect(as(100).inspect()).toEqual({ state: 'unreadable' });
			fs.writeFileSync(file(), JSON.stringify({ mode: 'a' }));
			expect(as(100).inspect()).toEqual({ state: 'unreadable' });
		});

		it('says live for a fresh lock, and stale with the first reason that applies', () => {
			as(100).acquire('a');
			expect(as(200).inspect()).toMatchObject({ state: 'live', info: { pid: 100 } });

			now += SPEC.staleMs + 1;
			expect(as(200).inspect()).toMatchObject({ state: 'stale', reason: 'heartbeat quiet' });

			alive.delete(100);
			expect(as(200).inspect()).toMatchObject({ state: 'stale', reason: 'process gone' });
		});

		it('reports an earlier boot ahead of a quiet heartbeat', () => {
			as(100).acquire('a');
			now += SPEC.staleMs + 1;
			const state = as(200, { bootTime: () => BOOT + 3_600_000 }).inspect();
			expect(state).toMatchObject({ state: 'stale', reason: 'earlier boot' });
		});

		it('holder is the live holder only', () => {
			expect(as(200).holder()).toBeNull();
			as(100).acquire('a');
			expect(as(200).holder()).toMatchObject({ pid: 100 });
			alive.delete(100);
			expect(as(200).holder()).toBeNull();
		});

		it('reads a missing startedAt as epoch 0, which is stale', () => {
			fs.writeFileSync(file(), JSON.stringify({ pid: 100, mode: 'a' }));
			expect(as(200).inspect()).toMatchObject({ state: 'stale', reason: 'heartbeat quiet' });
		});
	});

	// A busy machine can pause a process between any two system calls. Another Maestro that runs in
	// that pause must never take a live lock for a corrupt one, and take over.
	describe('two processes at the lock at one moment', () => {
		it('keeps the lock when another process starts in the middle of a beat', () => {
			const lock = as(100);
			lock.acquire('a');
			let other: ProcessLockAcquireResult | undefined;
			during.write = () => (other = as(200).acquire('b'));

			expect(lock.touch('a')).toBe('held');

			expect(other).toMatchObject({ acquired: false, heldBy: { pid: 100 } });
			expect(written().pid).toBe(100);
		});

		it('keeps a second process out while the first is in the middle of an acquire', () => {
			let other: ProcessLockAcquireResult | 'waiting' | undefined;
			during.write = () => (other = startMeanwhile(200));

			expect(as(100).acquire('a')).toEqual({ acquired: true });

			expect(other).toBe('waiting');
			expect(written().pid).toBe(100);
		});

		it('keeps a second process out while a late owner is in the middle of its beat', () => {
			const lock = as(100);
			lock.acquire('a');
			let other: ProcessLockAcquireResult | 'waiting' | undefined;
			during.write = () => {
				// The owner read its lock, then stood still until its beat counted as quiet.
				now += SPEC.staleMs + 1;
				other = startMeanwhile(200);
			};

			expect(lock.touch('a')).toBe('held');

			expect(other).toBe('waiting');
			expect(written().pid).toBe(100);
		});

		describe('an owner that stood still inside its guard until another process reclaimed it', () => {
			/** The owner stands still past the stale window, and process 200 takes the lock meanwhile. */
			function standStill(): void {
				now += SPEC.staleMs + 1;
				vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + SPEC.staleMs + 1 });
				try {
					expect(as(200).acquire('b')).toEqual({ acquired: true });
				} finally {
					vi.useRealTimers();
				}
			}

			it('leaves the new owner its lock when it wakes before its write', () => {
				const lock = as(100);
				lock.acquire('a');
				during.read = (read) => {
					const own = read();
					standStill();
					return own;
				};
				expect(lock.touch('a')).toBe('lost');
				expect(written().pid).toBe(200);
			});

			it('answers lost when it wakes in the middle of its write', () => {
				const lock = as(100);
				lock.acquire('a');
				during.write = standStill;
				expect(lock.touch('a')).toBe('lost');
			});

			it('does not acquire when it wakes in the middle of its write', () => {
				during.write = standStill;
				expect(() => as(100).acquire('a')).toThrow('took');
			});
		});

		// Windows can refuse to open the guard for a moment. That says nothing about who holds it.
		it.each([
			['once before the write', 0, 1],
			['once after the write', 1, 1],
			['for good', 0, Infinity],
		])('does not call the lock lost when its guard cannot be read %s', (_when, skip, refusals) => {
			const lock = as(100);
			lock.acquire('a');
			const real = fsModule.readFileSync;
			let reads = 0;
			const spy = vi.spyOn(fsModule, 'readFileSync').mockImplementation(((target, options) => {
				if (String(target).endsWith('.guard') && ++reads > skip && reads <= skip + refusals) {
					throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
				}
				return real(target, options);
			}) as typeof real);
			now += 1_000;
			try {
				expect(lock.touch('a')).toBe('held');
			} finally {
				spy.mockRestore();
			}
			expect(reads).toBeGreaterThan(skip);
			// One refusal is waited out; a guard that stays unreadable leaves the beat to the next one.
			const beat = refusals === 1 ? now : now - 1_000;
			expect(written().heartbeatAt).toBe(new Date(beat).toISOString());

			// The guard that could not be released is not left in the way of the next beat.
			now += 1_000;
			expect(lock.touch('a')).toBe('held');
			expect(written().heartbeatAt).toBe(new Date(now).toISOString());
		});

		// An older Maestro creates the lock in place, so it is empty for a moment.
		it('leaves an empty lock that another process has only just created', () => {
			fs.writeFileSync(file(), '');
			expect(() => as(200).acquire('b')).toThrow('still being written');
			expect(as(100).touch('a')).toBe('held');
			expect(fs.readFileSync(file(), 'utf-8')).toBe('');
		});

		it('leaves a lock that was created just after it found none', () => {
			during.read = (read) => {
				try {
					return read();
				} finally {
					as(100).acquire('a');
				}
			};
			expect(as(200).acquire('b')).toMatchObject({ acquired: false, heldBy: { pid: 100 } });
			expect(written().pid).toBe(100);
		});

		it('does not take over a lock Windows refuses to open while a beat replaces it', () => {
			as(100).acquire('a');
			during.read = () => {
				throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
			};
			expect(as(200).acquire('b')).toMatchObject({ acquired: false, heldBy: { pid: 100 } });
			expect(written().pid).toBe(100);
		});
	});

	describe('touch', () => {
		it('refreshes the heartbeat and keeps this process startedAt', () => {
			const lock = as(100);
			lock.acquire('a');
			const startedAt = written().startedAt;
			now += 4_000;
			expect(lock.touch('a')).toBe('held');
			expect(written().startedAt).toBe(startedAt);
			expect(written().heartbeatAt).toBe(new Date(now).toISOString());
		});

		it('answers lost, leaving the file alone, when another live process owns it', () => {
			as(100).acquire('a');
			alive.add(200);
			now += SPEC.staleMs + 1;
			as(200).acquire('b');
			alive.add(100);
			expect(as(100).touch('a')).toBe('lost');
			expect(written().pid).toBe(200);
		});

		it('rewrites a lock that was deleted by hand', () => {
			const lock = as(100);
			lock.acquire('a');
			fs.unlinkSync(file());
			expect(lock.touch('a')).toBe('held');
			expect(written().pid).toBe(100);
		});

		it('ignores a failed write: the next beat retries', () => {
			const lock = as(100);
			lock.acquire('a');
			// A directory where the file belongs makes every write fail.
			fs.unlinkSync(file());
			fs.mkdirSync(file());
			expect(lock.touch('a')).toBe('held');
		});
	});

	describe('release', () => {
		it('removes this process lock, and an absent lock is a no-op', () => {
			const lock = as(100);
			lock.acquire('a');
			lock.release();
			expect(fs.existsSync(file())).toBe(false);
			expect(() => lock.release()).not.toThrow();
		});

		it('leaves another live holder lock in place', () => {
			as(100).acquire('a');
			as(200).release();
			expect(written().pid).toBe(100);
		});

		it('removes a stale lock of a dead process', () => {
			as(100).acquire('a');
			alive.delete(100);
			as(200).release();
			expect(fs.existsSync(file())).toBe(false);
		});
	});
});

describe('inspectProcessLockContent', () => {
	const deps = { now: () => T0, bootTime: () => BOOT, isPidAlive: () => true };

	it('classifies text the caller read itself, as inspect() would', () => {
		const raw = JSON.stringify({
			pid: 7,
			mode: 'tui',
			startedAt: new Date(T0 - 1_000).toISOString(),
			bootTime: BOOT,
		});
		expect(inspectProcessLockContent(raw, SPEC, deps)).toMatchObject({
			state: 'live',
			info: { pid: 7, mode: 'tui' },
		});
		expect(inspectProcessLockContent('nope', SPEC, deps)).toEqual({ state: 'unreadable' });
	});
});

describe('startLockHeartbeat', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('beats on the spec interval until stopped', () => {
		const touch = vi.fn(() => 'held' as const);
		const stop = startLockHeartbeat({ touch }, 'a', SPEC, vi.fn());
		vi.advanceTimersByTime(3_000);
		expect(touch).toHaveBeenCalledTimes(3);
		expect(touch).toHaveBeenCalledWith('a');
		stop();
		vi.advanceTimersByTime(5_000);
		expect(touch).toHaveBeenCalledTimes(3);
	});

	it('calls onLost once, then stops beating', () => {
		const touch = vi
			.fn<() => 'held' | 'lost'>()
			.mockReturnValueOnce('held')
			.mockReturnValue('lost');
		const onLost = vi.fn();
		startLockHeartbeat({ touch }, 'a', SPEC, onLost);
		vi.advanceTimersByTime(10_000);
		expect(onLost).toHaveBeenCalledTimes(1);
		expect(touch).toHaveBeenCalledTimes(2);
	});
});
