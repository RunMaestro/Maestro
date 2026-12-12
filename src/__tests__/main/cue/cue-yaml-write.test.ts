/**
 * @file cue-yaml-write.test.ts
 * @description Unit tests for the shared write-side cue.yaml helpers extracted
 * from `cue-self-destruct.ts` and `cli/commands/cue-schedule.ts` so the
 * comment-preservation and atomic-write logic lives in one place.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import {
	CueYamlLockBusyError,
	extractLeadingCommentBlock,
	guardedCueYamlWriteSync,
	lockedCueYamlWriteSync,
	writeCueYamlAtomicSync,
} from '../../../main/cue/cue-yaml-write';
import { withCueYamlLock, withCueYamlLocks } from '../../../main/cue/config/cue-yaml-lock';

describe('extractLeadingCommentBlock', () => {
	it('captures the leading comment + blank lines including the trailing newline', () => {
		const raw = '# Pipeline: Tasks (color: #abc)\n# second line\n\nsubscriptions:\n  - name: x\n';
		expect(extractLeadingCommentBlock(raw)).toBe(
			'# Pipeline: Tasks (color: #abc)\n# second line\n\n'
		);
	});

	it('returns an empty string when the file opens with content', () => {
		expect(extractLeadingCommentBlock('subscriptions:\n  - name: x\n')).toBe('');
	});

	it('stops at the first non-comment, non-blank line', () => {
		const raw = '# header\nsubscriptions: []\n# trailing comment is NOT part of the header\n';
		expect(extractLeadingCommentBlock(raw)).toBe('# header\n');
	});
});

describe('writeCueYamlAtomicSync', () => {
	let dir = '';

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-write-'));
	});

	afterEach(() => {
		if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('writes the content and leaves no temp file behind', () => {
		const target = path.join(dir, 'cue.yaml');
		writeCueYamlAtomicSync(target, 'subscriptions: []\n');
		expect(fs.readFileSync(target, 'utf-8')).toBe('subscriptions: []\n');
		expect(fs.existsSync(target + '.tmp')).toBe(false);
	});

	it('overwrites an existing file in place', () => {
		const target = path.join(dir, 'cue.yaml');
		fs.writeFileSync(target, 'old\n', 'utf-8');
		writeCueYamlAtomicSync(target, 'new\n');
		expect(fs.readFileSync(target, 'utf-8')).toBe('new\n');
	});

	it('rethrows and preserves the original file when the rename target is unwritable', () => {
		// Point at a path whose parent does not exist so writeFileSync throws; the
		// original (here, absent) file must be left untouched and the error surfaced.
		const target = path.join(dir, 'no-such-subdir', 'cue.yaml');
		expect(() => writeCueYamlAtomicSync(target, 'data\n')).toThrow();
		expect(fs.existsSync(target)).toBe(false);
		expect(fs.existsSync(target + '.tmp')).toBe(false);
	});

	it('writes through a unique O_EXCL 0o600 temp file without touching a pre-existing .tmp sentinel', () => {
		const target = path.join(dir, 'cue.yaml');
		// Pre-create the old fixed `.tmp` filename to prove writeCueYamlAtomicSync
		// uses a unique PID+random temp path and never clobbers or collides with it.
		const legacyTmp = target + '.tmp';
		fs.writeFileSync(legacyTmp, 'untouched-sentinel', 'utf-8');

		writeCueYamlAtomicSync(target, 'subscriptions: []\n');

		expect(fs.readFileSync(target, 'utf-8')).toBe('subscriptions: []\n');
		expect(fs.readFileSync(legacyTmp, 'utf-8')).toBe('untouched-sentinel');
		const entries = fs.readdirSync(dir).sort();
		expect(entries).toEqual(['cue.yaml', 'cue.yaml.tmp']);
		if (process.platform !== 'win32') {
			const mode = fs.statSync(target).mode & 0o777;
			expect(mode).toBe(0o600);
		}
	});
});

describe('withCueYamlLock', () => {
	it('serializes concurrent writers targeting the same projectRoot', async () => {
		const order: string[] = [];
		const first = withCueYamlLock('/tmp/shared-root', async () => {
			order.push('first:start');
			await new Promise((resolve) => setTimeout(resolve, 25));
			order.push('first:end');
			return 'a';
		});
		const second = withCueYamlLock('/tmp/shared-root/', async () => {
			order.push('second:start');
			order.push('second:end');
			return 'b';
		});

		const results = await Promise.all([first, second]);
		expect(results).toEqual(['a', 'b']);
		expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
	});

	it('supports re-entrant nested locks on the same projectRoot without deadlocking', async () => {
		const result = await withCueYamlLock('/tmp/reentrant-root', async () => {
			return await withCueYamlLock('/tmp/reentrant-root', async () => 'nested-ok');
		});
		expect(result).toBe('nested-ok');
	});

	it('does not poison subsequent writers when an earlier writer throws', async () => {
		const failing = withCueYamlLock('/tmp/error-root', async () => {
			throw new Error('boom');
		});
		const succeeding = withCueYamlLock('/tmp/error-root', async () => 'recovered');

		await expect(failing).rejects.toThrow('boom');
		await expect(succeeding).resolves.toBe('recovered');
	});

	it('expires AsyncLocalStorage re-entry permission once the owning acquisition finishes', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-lock-expire-'));
		try {
			const order: string[] = [];
			let detachedPromise: Promise<void> | undefined;

			await withCueYamlLock(root, async () => {
				order.push('ownerA:start');
				// Schedule a detached callback that inherits ownerA's AsyncLocalStorage
				// context but runs AFTER ownerA has released the lock.
				detachedPromise = new Promise<void>((resolve, reject) => {
					setTimeout(() => {
						withCueYamlLock(root, async () => {
							order.push('detachedA:run');
						}).then(resolve, reject);
					}, 15);
				});
				order.push('ownerA:end');
			});

			// Acquire ownerB immediately; ownerB holds the lock across the timer firing.
			await withCueYamlLock(root, async () => {
				order.push('ownerB:start');
				await new Promise((resolve) => setTimeout(resolve, 45));
				order.push('ownerB:end');
			});

			await detachedPromise;
			expect(order).toEqual([
				'ownerA:start',
				'ownerA:end',
				'ownerB:start',
				'ownerB:end',
				'detachedA:run',
			]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('recovers stale cross-process lock files and removes lock files on release', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-lock-stale-'));
		try {
			const maestroDir = path.join(root, '.maestro');
			fs.mkdirSync(maestroDir, { recursive: true });
			const lockPath = path.join(maestroDir, '.cue-yaml.lock');
			// Dead PID + expired timestamp -> must be recovered cleanly.
			fs.writeFileSync(
				lockPath,
				JSON.stringify({ pid: 99999999, token: 'stale', acquiredAt: Date.now() - 120_000 }),
				'utf-8'
			);

			let lockExistsDuringWork = false;
			await withCueYamlLock(root, () => {
				lockExistsDuringWork = fs.existsSync(lockPath);
			});

			expect(lockExistsDuringWork).toBe(true);
			expect(fs.existsSync(lockPath)).toBe(false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it('acquires multiple root locks in sorted order without deadlocking on reversed inputs', async () => {
		const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-lock-multi-a-'));
		const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-lock-multi-b-'));
		try {
			const events: string[] = [];
			const job1 = withCueYamlLocks([rootA, rootB], async () => {
				events.push('job1:start');
				await new Promise((resolve) => setTimeout(resolve, 25));
				events.push('job1:end');
			});
			const job2 = withCueYamlLocks([rootB, rootA], async () => {
				events.push('job2:start');
				events.push('job2:end');
			});
			await Promise.all([job1, job2]);
			expect(events).toEqual(['job1:start', 'job1:end', 'job2:start', 'job2:end']);
		} finally {
			fs.rmSync(rootA, { recursive: true, force: true });
			fs.rmSync(rootB, { recursive: true, force: true });
		}
	});

	it('keeps backoff sleep timers referenced while waiting on an active cross-process lock', async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-lock-ref-'));
		const maestroDir = path.join(root, '.maestro');
		fs.mkdirSync(maestroDir, { recursive: true });
		const lockPath = path.join(maestroDir, '.cue-yaml.lock');
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: process.pid, token: 'external-holder', acquiredAt: Date.now() }),
			'utf-8'
		);

		const originalSetTimeout = globalThis.setTimeout;
		const lockWaitTimers: ReturnType<typeof setTimeout>[] = [];
		let unrefCalledCount = 0;

		const releaseTimer = originalSetTimeout(() => {
			try {
				fs.unlinkSync(lockPath);
			} catch {
				// ignore
			}
		}, 35);

		const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
			fn: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			const timer = originalSetTimeout(fn, delay, ...args);
			const origUnref = timer.unref?.bind(timer);
			if (origUnref) {
				timer.unref = () => {
					unrefCalledCount++;
					return origUnref();
				};
			}
			lockWaitTimers.push(timer);
			return timer;
		}) as typeof setTimeout);

		try {
			const ran = await withCueYamlLock(root, () => 'acquired-after-wait');
			expect(ran).toBe('acquired-after-wait');
			expect(lockWaitTimers.length).toBeGreaterThan(0);
			expect(unrefCalledCount).toBe(0);
			for (const timer of lockWaitTimers) {
				if (typeof timer.hasRef === 'function') {
					expect(timer.hasRef()).toBe(true);
				}
			}
		} finally {
			clearTimeout(releaseTimer);
			setTimeoutSpy.mockRestore();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('guardedCueYamlWriteSync stale lock', () => {
	let dir = '';
	let lockPath = '';

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-lock-'));
		fs.mkdirSync(path.join(dir, '.maestro'));
		lockPath = path.join(dir, '.maestro', 'cue.yaml.lock');
		fs.writeFileSync(lockPath, '');
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(lockPath, old, old);
	});

	afterEach(() => {
		if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('takes over a stale lock and performs the write', () => {
		const write = vi.fn();
		guardedCueYamlWriteSync(dir, null, write);
		expect(write).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('reclaims a fresh lock at once when its holder process is dead', () => {
		// A reaped child's pid is guaranteed dead. The lock is brand new, so only
		// the dead-holder probe (not the stale age) can free it.
		const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: deadPid, instanceId: 'crashed', acquiredAt: Date.now() })
		);
		const write = vi.fn();
		const started = Date.now();
		guardedCueYamlWriteSync(dir, null, write);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(write).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('does not delete a lock another writer took over while it was writing', () => {
		// The review case: a writer stalls past the stale window, a peer reclaims
		// the lock, and the first writer must not remove the peer's lock on release.
		const peer = { pid: process.pid, instanceId: 'peer', acquiredAt: Date.now() };
		guardedCueYamlWriteSync(dir, null, () => {
			fs.writeFileSync(lockPath, JSON.stringify(peer));
		});
		expect(JSON.parse(fs.readFileSync(lockPath, 'utf-8'))).toEqual(peer);
	});
});

describe('lockedCueYamlWriteSync', () => {
	let dir = '';
	let lockPath = '';

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-yaml-locked-'));
		lockPath = path.join(dir, '.maestro', 'cue.yaml.lock');
	});

	afterEach(() => {
		if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it('runs the write while holding the lock, with no conflict check, and releases it', () => {
		fs.mkdirSync(path.join(dir, '.maestro'));
		fs.writeFileSync(path.join(dir, '.maestro', 'cue.yaml'), 'subscriptions: []\n');
		let heldDuringWrite = false;
		lockedCueYamlWriteSync(dir, () => {
			heldDuringWrite = fs.existsSync(lockPath);
		});
		expect(heldDuringWrite).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('creates the .maestro folder for a first save', () => {
		const write = vi.fn();
		lockedCueYamlWriteSync(dir, write);
		expect(write).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(path.join(dir, '.maestro'))).toBe(true);
	});

	it('throws CueYamlLockBusyError and skips the write when a live writer holds the lock', () => {
		fs.mkdirSync(path.join(dir, '.maestro'));
		const holder = { pid: process.pid, instanceId: 'live-peer', acquiredAt: Date.now() };
		fs.writeFileSync(lockPath, JSON.stringify(holder));
		const write = vi.fn();
		expect(() => lockedCueYamlWriteSync(dir, write)).toThrow(CueYamlLockBusyError);
		expect(write).not.toHaveBeenCalled();
		expect(JSON.parse(fs.readFileSync(lockPath, 'utf-8'))).toEqual(holder);
	});
});
