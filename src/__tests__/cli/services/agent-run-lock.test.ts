/**
 * @file agent-run-lock.test.ts
 * @description Behavioral tests for withStoreLock (F0 store write-safety). Uses a
 * real temp MAESTRO_USER_DATA dir + real fs so the lock file, stale-lock
 * reclaim, owner-instance release guard, and timeout are exercised for real
 * (mocking fs would defeat the very mechanism under test).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { withStoreLock } from '../../../cli/services/agent-run-lock';

const LOCK_FILE_NAME = 'maestro-agent-store.lock.json';
const LEGACY_LOCK_DIR_NAME = 'maestro-agent-store.lock';
const STALE_LOCK_MS = 30_000;

/** A pid no process can hold (above every platform's pid ceiling). */
const DEAD_PID = 2 ** 30;

let tmpDir: string;
let lockPath: string;
let prevEnv: string | undefined;

function writeHolder(holder: { pid: number; instanceId: string; acquiredAt: number }): void {
	fs.writeFileSync(lockPath, JSON.stringify(holder), 'utf-8');
}

beforeEach(() => {
	prevEnv = process.env.MAESTRO_USER_DATA;
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-run-lock-'));
	process.env.MAESTRO_USER_DATA = tmpDir;
	lockPath = path.join(tmpDir, LOCK_FILE_NAME);
});

afterEach(() => {
	if (prevEnv === undefined) delete process.env.MAESTRO_USER_DATA;
	else process.env.MAESTRO_USER_DATA = prevEnv;
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('withStoreLock', () => {
	it('runs fn, returns its value, and releases the lock', () => {
		expect(fs.existsSync(lockPath)).toBe(false);

		let sawLockHeld = false;
		const result = withStoreLock(() => {
			sawLockHeld = fs.existsSync(lockPath);
			return 42;
		});

		expect(result).toBe(42);
		expect(sawLockHeld).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('releases the lock even when fn throws, and propagates the throw', () => {
		expect(() =>
			withStoreLock(() => {
				throw new Error('boom from inside fn');
			})
		).toThrow('boom from inside fn');

		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('times out when a live holder has the lock, without running fn', () => {
		// Held by this very test process under a different instance: alive, fresh.
		writeHolder({ pid: process.pid, instanceId: 'live-peer', acquiredAt: Date.now() });

		let fnRan = false;
		const start = Date.now();
		expect(() =>
			withStoreLock(
				() => {
					fnRan = true;
				},
				{ timeoutMs: 50 }
			)
		).toThrow(
			new RegExp(`agent-run store lock timeout after 50ms \\(held by pid ${process.pid}\\)`)
		);
		const elapsed = Date.now() - start;

		expect(fnRan).toBe(false);
		// It actually waited for (roughly) the timeout rather than failing instantly.
		expect(elapsed).toBeGreaterThanOrEqual(40);
		// The contended lock belongs to the other holder: not deleted.
		expect(fs.existsSync(lockPath)).toBe(true);
	});

	it('reclaims a FRESH lock at once when its holder crashed (relaunch right after a crash)', () => {
		// The field case: the app crashed holding the lock and was relaunched
		// seconds later, well inside the stale window. The holder pid is gone, so
		// the lock is reclaimed immediately instead of spinning to the timeout.
		writeHolder({ pid: DEAD_PID, instanceId: 'crashed-app', acquiredAt: Date.now() });

		const start = Date.now();
		const result = withStoreLock(() => 'ran', { timeoutMs: 5000 });

		expect(result).toBe('ran');
		expect(Date.now() - start).toBeLessThan(1000);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('reclaims a lock held past the stale window even when its holder looks alive', () => {
		writeHolder({
			pid: process.pid,
			instanceId: 'hung-peer',
			acquiredAt: Date.now() - (STALE_LOCK_MS + 60_000),
		});

		const result = withStoreLock(() => 'stolen-and-ran', { timeoutMs: 200 });

		expect(result).toBe('stolen-and-ran');
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('ignores a leftover directory lock from an older build', () => {
		fs.mkdirSync(path.join(tmpDir, LEGACY_LOCK_DIR_NAME));

		expect(withStoreLock(() => 'ran', { timeoutMs: 50 })).toBe('ran');
	});

	it('does not delete the lock in finally once ownership has changed hands', () => {
		// Simulate our lock being declared stale and reclaimed mid-run: the holder
		// instance no longer matches ours, so finally must NOT destroy the new
		// owner's lock.
		withStoreLock(() => {
			writeHolder({ pid: 12345, instanceId: 'a-different-owner', acquiredAt: Date.now() });
		});

		expect(fs.existsSync(lockPath)).toBe(true);
		const holder = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { instanceId?: string };
		expect(holder.instanceId).toBe('a-different-owner');
	});
});
