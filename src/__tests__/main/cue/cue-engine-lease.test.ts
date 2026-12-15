// @vitest-environment node
/**
 * Tests for src/main/cue/cue-engine-lease.ts
 *
 * Real files in a temp dir and real child processes as the "other Maestro":
 * whether a holder is alive, dead, or an unrelated process that inherited its
 * pid can only be shown with actual processes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	createCueEngineLease,
	type CueEngineLeaseRecord,
} from '../../../main/cue/cue-engine-lease';
import { readProcessStartToken } from '../../../shared/processIdentity';
import { formatUnreadableLeaseReason } from '../../../shared/cue/lease-reason';
import { bundleForChildProcess, runChildren } from '../../helpers/childProcessBundle';

const tokensSupported = process.platform === 'linux' || process.platform === 'darwin';

function readRecord(lockPath: string): CueEngineLeaseRecord {
	return JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
}

describe('cue-engine-lease', () => {
	let dir: string;
	let lockPath: string;
	const children: ChildProcess[] = [];

	/** A live process standing in for another Maestro holding the lease. */
	function otherProcess(): ChildProcess {
		const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
			stdio: 'ignore',
		});
		children.push(child);
		return child;
	}

	function writeHolder(overrides: Partial<CueEngineLeaseRecord>): CueEngineLeaseRecord {
		const record: CueEngineLeaseRecord = {
			pid: 1,
			instanceId: 'other-instance',
			acquiredAt: Date.now(),
			heartbeatAt: Date.now(),
			...overrides,
		};
		fs.writeFileSync(lockPath, JSON.stringify(record));
		return record;
	}

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-cue-lease-'));
		lockPath = path.join(dir, 'cue-engine.lock');
	});

	afterEach(() => {
		for (const child of children.splice(0)) child.kill('SIGKILL');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	describe('acquire', () => {
		it('creates the lease with this process identity', () => {
			const lease = createCueEngineLease({ lockPath, version: '1.2.3' });
			expect(lease.acquire()).toEqual({ ok: true });

			const record = readRecord(lockPath);
			expect(record.pid).toBe(process.pid);
			expect(record.version).toBe('1.2.3');
			expect(record.startToken).toBe(readProcessStartToken(process.pid) ?? undefined);
			expect(record.heartbeatAt).toBe(record.acquiredAt);
		});

		it('is idempotent while held', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const first = readRecord(lockPath).instanceId;
			expect(lease.acquire()).toEqual({ ok: true });
			expect(readRecord(lockPath).instanceId).toBe(first);
		});

		it('refuses while another live, verified process holds it', () => {
			const other = otherProcess();
			const holder = writeHolder({
				pid: other.pid!,
				startToken: readProcessStartToken(other.pid!) ?? undefined,
				version: '9.9.9',
			});

			const result = createCueEngineLease({ lockPath }).acquire();

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.holder?.instanceId).toBe(holder.instanceId);
				expect(result.reason).toContain(`pid ${other.pid}`);
				expect(result.reason).toContain('v9.9.9');
			}
			expect(readRecord(lockPath).instanceId).toBe(holder.instanceId);
		});

		it.runIf(tokensSupported)(
			'never reclaims a verified live holder on heartbeat age alone (sleep-safe)',
			() => {
				const other = otherProcess();
				writeHolder({
					pid: other.pid!,
					startToken: readProcessStartToken(other.pid!)!,
					heartbeatAt: Date.now() - 24 * 60 * 60 * 1000,
				});
				expect(createCueEngineLease({ lockPath }).acquire().ok).toBe(false);
			}
		);

		it('reclaims from a holder that has exited', async () => {
			const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
			await new Promise((resolve) => exited.once('exit', resolve));
			writeHolder({ pid: exited.pid! });

			const lease = createCueEngineLease({ lockPath });
			expect(lease.acquire()).toEqual({ ok: true });
			expect(readRecord(lockPath).pid).toBe(process.pid);
		});

		it.runIf(tokensSupported)('reclaims from a holder whose pid was recycled', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid!, startToken: '1' });
			expect(createCueEngineLease({ lockPath }).acquire()).toEqual({ ok: true });
		});

		it('reclaims a leftover lease from an earlier engine cycle in this process', () => {
			writeHolder({ pid: process.pid, instanceId: 'previous-cycle' });
			expect(createCueEngineLease({ lockPath }).acquire()).toEqual({ ok: true });
			expect(readRecord(lockPath).instanceId).not.toBe('previous-cycle');
		});

		// On Windows, records have no startToken. Production holds the
		// single-instance lock while `dev:prod-data` skips it, so a live holder
		// without a token must not be reclaimed while its heartbeat is fresh, and
		// a crashed holder whose pid was recycled is reclaimed once the TTL expires.
		it('does NOT reclaim a live holder without a start token while its heartbeat is fresh, even when owning the data directory', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid!, heartbeatAt: Date.now() - 1_000 });
			const lease = createCueEngineLease({
				lockPath,
				leaseTtlMs: 60_000,
				ownsDataDirectory: () => true,
			});
			const result = lease.acquire();
			expect(result.ok).toBe(false);
			expect(readRecord(lockPath).pid).toBe(other.pid);
		});

		it('reclaims a holder without a start token once its heartbeat is stale, even when owning the data directory', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid!, heartbeatAt: Date.now() - 120_000 });
			const lease = createCueEngineLease({
				lockPath,
				leaseTtlMs: 60_000,
				ownsDataDirectory: () => true,
			});
			expect(lease.acquire()).toEqual({ ok: true });
			expect(readRecord(lockPath).pid).toBe(process.pid);
		});

		// Dev skips `requestSingleInstanceLock()` entirely (`setupDeepLinkHandling`
		// in src/main/deep-links.ts), so under `dev:prod-data` production holds the
		// lock while dev holds the lease. Letting the lock win there judges a live
		// dev engine stale and both engines fire, which is what the lease exists to
		// prevent.
		it.skipIf(!tokensSupported)(
			'does NOT reclaim a verified live holder even while owning the data directory',
			() => {
				const other = otherProcess();
				const startToken = readProcessStartToken(other.pid!) ?? undefined;
				expect(startToken).toBeDefined();
				writeHolder({ pid: other.pid!, startToken });

				const lease = createCueEngineLease({ lockPath, ownsDataDirectory: () => true });
				const result = lease.acquire();

				expect(result.ok).toBe(false);
				expect(readRecord(lockPath).pid).toBe(other.pid);
			}
		);

		it('falls back to the lease clock for a holder it cannot verify (no start token)', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid!, heartbeatAt: Date.now() - 1_000 });
			expect(createCueEngineLease({ lockPath, leaseTtlMs: 60_000 }).acquire().ok).toBe(false);

			writeHolder({ pid: other.pid!, heartbeatAt: Date.now() - 120_000 });
			expect(createCueEngineLease({ lockPath, leaseTtlMs: 60_000 }).acquire()).toEqual({
				ok: true,
			});
		});

		it('reclaims an unparseable/corrupt lease file immediately', () => {
			fs.writeFileSync(lockPath, '{"pid":');
			expect(createCueEngineLease({ lockPath }).acquire()).toEqual({ ok: true });
			expect(readRecord(lockPath).pid).toBe(process.pid);
		});

		it.runIf(process.platform !== 'win32')(
			'does not throw when a live verified holder has an out-of-range heartbeatAt',
			() => {
				const other = otherProcess();
				writeHolder({
					pid: other.pid!,
					startToken: readProcessStartToken(other.pid!) ?? undefined,
					heartbeatAt: 8640000000000001,
				});
				const result = createCueEngineLease({ lockPath }).acquire();
				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.reason).toContain(`pid ${other.pid}`);
				}
			}
		);

		it('treats a tokenless holder with a future-dated heartbeatAt past leaseTtlMs as stale', () => {
			const other = otherProcess();
			writeHolder({
				pid: other.pid!,
				startToken: undefined,
				heartbeatAt: Date.now() + 120_000,
			});
			expect(createCueEngineLease({ lockPath, leaseTtlMs: 60_000 }).acquire()).toEqual({
				ok: true,
			});
			expect(readRecord(lockPath).pid).toBe(process.pid);
		});

		it('falls back to O_CREAT|O_EXCL when hard links are unsupported', () => {
			const err = Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
			const spy = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
				throw err;
			});
			try {
				expect(createCueEngineLease({ lockPath }).acquire()).toEqual({ ok: true });
				expect(readRecord(lockPath).pid).toBe(process.pid);
			} finally {
				spy.mockRestore();
			}
		});

		it('returns a retryable timed-out result when the guard lock is held', () => {
			const other = otherProcess();
			fs.writeFileSync(
				`${lockPath}.guard`,
				JSON.stringify({
					pid: other.pid!,
					startToken: readProcessStartToken(other.pid!) ?? undefined,
					instanceId: 'guard-holder',
					acquiredAt: Date.now(),
				})
			);
			const result = createCueEngineLease({ lockPath }).acquire();
			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.reason).toContain('Timed out');
				expect(result.holder).toBeNull();
			}
		});

		it('returns retryable unreadable result when an existing lease file hits EBUSY', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid! });
			const realReadFileSync = fs.readFileSync;
			let busyOnce = true;
			const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((p, options) => {
				if (p === lockPath && busyOnce) {
					busyOnce = false;
					throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
				}
				return realReadFileSync(p, options as any);
			});

			try {
				const lease = createCueEngineLease({ lockPath });
				const first = lease.acquire();
				expect(first).toEqual({
					ok: false,
					holder: null,
					unreadable: true,
					reason: formatUnreadableLeaseReason('EBUSY'),
				});

				// Once EBUSY clears, the live peer is seen normally.
				const second = lease.acquire();
				expect(second.ok).toBe(false);
				if (!second.ok) {
					expect(second.unreadable).toBeUndefined();
					expect(second.holder?.pid).toBe(other.pid);
				}
			} finally {
				spy.mockRestore();
			}
		});

		it('refuses a live peer even when temp-file publication fails (ENOSPC)', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid! });
			const realWriteFileSync = fs.writeFileSync;
			const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((p, data, options) => {
				if (typeof p === 'string' && p.startsWith(`${lockPath}.`)) {
					throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
				}
				return realWriteFileSync(p, data, options as any);
			});

			try {
				const result = createCueEngineLease({ lockPath }).acquire();
				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.holder?.pid).toBe(other.pid);
				}
			} finally {
				spy.mockRestore();
			}
		});

		it('refuses a live peer when guard file creation fails (ENOSPC)', () => {
			const other = otherProcess();
			writeHolder({ pid: other.pid! });
			const guardPath = `${lockPath}.guard`;
			const realOpenSync = fs.openSync;
			const spy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
				if (p === guardPath && flags === 'wx') {
					throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
				}
				return realOpenSync(p, flags, mode);
			});

			try {
				const result = createCueEngineLease({ lockPath }).acquire();
				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.holder?.pid).toBe(other.pid);
				}
			} finally {
				spy.mockRestore();
			}
		});

		it('still throws (fails open) when guard file creation fails and no lease file exists', () => {
			const guardPath = `${lockPath}.guard`;
			const realOpenSync = fs.openSync;
			const spy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
				if (p === guardPath && flags === 'wx') {
					throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
				}
				return realOpenSync(p, flags, mode);
			});

			try {
				expect(() => createCueEngineLease({ lockPath }).acquire()).toThrow(/no space left/);
			} finally {
				spy.mockRestore();
			}
		});

		it('retries when the guard lock hits transient EPERM (Windows delete-pending) and succeeds', () => {
			const guardPath = `${lockPath}.guard`;
			const realOpenSync = fs.openSync;
			let transientLeft = 3;
			const spy = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
				if (p === guardPath && flags === 'wx' && transientLeft > 0) {
					transientLeft--;
					throw Object.assign(new Error('delete-pending'), { code: 'EPERM' });
				}
				return realOpenSync(p, flags, mode);
			});

			try {
				expect(createCueEngineLease({ lockPath }).acquire()).toEqual({ ok: true });
				expect(transientLeft).toBe(0);
				expect(readRecord(lockPath).pid).toBe(process.pid);
			} finally {
				spy.mockRestore();
			}
		});
	});

	describe('renew', () => {
		it('refreshes heartbeatAt while held', async () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const before = readRecord(lockPath);
			await new Promise((resolve) => setTimeout(resolve, 5));

			expect(lease.renew()).toBe(true);
			const after = readRecord(lockPath);
			expect(after.instanceId).toBe(before.instanceId);
			expect(after.heartbeatAt).toBeGreaterThan(before.heartbeatAt);
			expect(fs.readdirSync(dir)).toEqual(['cue-engine.lock']);
		});

		it('reports the loss when a peer has taken the lease', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const peer = writeHolder({ pid: 1, instanceId: 'peer' });

			expect(lease.renew()).toBe(false);
			expect(readRecord(lockPath).instanceId).toBe(peer.instanceId);
			// Once lost, it stays lost until acquired again.
			expect(lease.renew()).toBe(false);
		});

		it('re-takes a lease file that was deleted out from under it', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			fs.unlinkSync(lockPath);

			expect(lease.renew()).toBe(true);
			expect(readRecord(lockPath).pid).toBe(process.pid);
		});

		it('returns false when never acquired', () => {
			expect(createCueEngineLease({ lockPath }).renew()).toBe(false);
		});

		// An unreadable file is the cheapest real stand-in for the EBUSY a Windows
		// scanner produces. `chmod` does nothing on Windows, and root ignores the
		// mode, so the branch is asserted where it can actually be provoked.
		const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;

		it.skipIf(!canDenyRead)('keeps the lease when the file cannot be read', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const before = readRecord(lockPath);
			fs.chmodSync(lockPath, 0o000);

			try {
				// A read failure says nothing about who holds the lease, so it must
				// not come back as "a peer took over", which stops Cue for good.
				expect(() => lease.renew()).toThrow(/EACCES/);
			} finally {
				fs.chmodSync(lockPath, 0o600);
			}

			// The lease was never given up: the next tick carries on.
			expect(lease.renew()).toBe(true);
			expect(readRecord(lockPath).instanceId).toBe(before.instanceId);
		});

		it.each([
			['empty', ''],
			['partial', '{"pid":'],
			['not a record', '[]'],
		])('writes its record back over a held lease file that is %s (#2346)', (_label, contents) => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const before = readRecord(lockPath);
			// What a crash leaves behind. Every writer publishes under the guard
			// renew holds, so no peer can be part way through writing this.
			fs.writeFileSync(lockPath, contents);

			expect(lease.renew()).toBe(true);
			const after = readRecord(lockPath);
			expect(after.instanceId).toBe(before.instanceId);
			expect(after.heartbeatAt).toBeGreaterThanOrEqual(before.heartbeatAt);

			// Healed for good: the next heartbeat is an ordinary renew.
			expect(lease.renew()).toBe(true);
		});

		it('gives the lease up when the file names another instance in a shape it cannot parse', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			// A peer on a build whose record lacks fields this build requires.
			const foreign = JSON.stringify({ instanceId: 'other-instance', pid: 'not-a-number' });
			fs.writeFileSync(lockPath, foreign);

			expect(lease.renew()).toBe(false);
			// The peer's file is left alone.
			expect(fs.readFileSync(lockPath, 'utf-8')).toBe(foreign);
		});
	});

	describe('release', () => {
		it('removes the lease it holds', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			lease.release();
			expect(fs.existsSync(lockPath)).toBe(false);
		});

		it("leaves a peer's lease alone", () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			writeHolder({ pid: 1, instanceId: 'peer' });

			lease.release();
			expect(readRecord(lockPath).instanceId).toBe('peer');
		});

		it('is a no-op when not held', () => {
			expect(() => createCueEngineLease({ lockPath }).release()).not.toThrow();
		});

		it('skips unlink without throwing when the guard lock times out', () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();
			const other = otherProcess();
			fs.writeFileSync(
				`${lockPath}.guard`,
				JSON.stringify({
					pid: other.pid!,
					startToken: readProcessStartToken(other.pid!) ?? undefined,
					instanceId: 'guard-holder',
					acquiredAt: Date.now(),
				})
			);
			expect(() => lease.release()).not.toThrow();
			expect(fs.existsSync(lockPath)).toBe(true);
		});

		it('waits past acquire guard timeout (500ms) and still unlinks when guard clears within 2000ms', async () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();

			const lockBundle = bundleForChildProcess(
				'shared/crossProcessLock.ts',
				dir,
				'lock-release-wait'
			);
			const guardPath = `${lockPath}.guard`;
			const readyFile = path.join(dir, 'release-guard-held');
			const child = spawn(
				process.execPath,
				[
					'-e',
					`
const fs = require('fs');
const { withFileLockSync } = require(${JSON.stringify(lockBundle)});
withFileLockSync(${JSON.stringify(guardPath)}, () => {
	fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
	const end = Date.now() + 700;
	while (Date.now() < end) {}
});
`,
				],
				{ stdio: 'ignore' }
			);
			children.push(child);

			while (!fs.existsSync(readyFile)) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			lease.release();
			await new Promise((resolve) => child.once('exit', resolve));
			expect(fs.existsSync(lockPath)).toBe(false);
		}, 15_000);
	});

	describe('race conditions', () => {
		it('paused writer mid-publish loses to a peer and leaves no temp file', () => {
			const peer = otherProcess();
			const peerRecord: CueEngineLeaseRecord = {
				pid: peer.pid!,
				startToken: readProcessStartToken(peer.pid!) ?? undefined,
				instanceId: 'peer-winner',
				acquiredAt: Date.now(),
				heartbeatAt: Date.now(),
			};
			const realLinkSync = fs.linkSync;
			const spy = vi.spyOn(fs, 'linkSync').mockImplementationOnce((existing, newPath) => {
				// Simulate a peer winning right before our linkSync executes.
				fs.writeFileSync(lockPath, JSON.stringify(peerRecord));
				return realLinkSync(existing, newPath);
			});

			try {
				const result = createCueEngineLease({ lockPath }).acquire();
				expect(result.ok).toBe(false);
				if (!result.ok) {
					expect(result.holder?.instanceId).toBe('peer-winner');
				}
				expect(readRecord(lockPath).instanceId).toBe('peer-winner');
				expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
			} finally {
				spy.mockRestore();
			}
		});

		it('recheck under guard blocks reclaim when a tokenless holder renews in between', async () => {
			const holder = otherProcess();
			writeHolder({
				pid: holder.pid!,
				instanceId: 'tokenless-holder',
				heartbeatAt: Date.now() - 120_000,
			});

			const lockBundle = bundleForChildProcess('shared/crossProcessLock.ts', dir, 'lock-renew');
			const guardPath = `${lockPath}.guard`;
			const readyFile = path.join(dir, 'renew-guard-held');
			const child = spawn(
				process.execPath,
				[
					'-e',
					`
const fs = require('fs');
const { withFileLockSync, atomicWriteFileSync } = require(${JSON.stringify(lockBundle)});
withFileLockSync(${JSON.stringify(guardPath)}, () => {
	fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
	const end = Date.now() + 80;
	while (Date.now() < end) {}
	atomicWriteFileSync(${JSON.stringify(lockPath)}, JSON.stringify({
		pid: ${holder.pid!},
		instanceId: 'tokenless-holder',
		acquiredAt: Date.now() - 120_000,
		heartbeatAt: Date.now(),
	}));
});
`,
				],
				{ stdio: 'ignore' }
			);
			children.push(child);

			while (!fs.existsSync(readyFile)) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			// Contender tries to acquire while holder is renewing under the guard:
			// it must see the fresh heartbeat once the guard is released and refuse.
			const result = createCueEngineLease({ lockPath, leaseTtlMs: 60_000 }).acquire();
			expect(result.ok).toBe(false);
			expect(readRecord(lockPath).instanceId).toBe('tokenless-holder');
			await new Promise((resolve) => child.once('exit', resolve));
		}, 15_000);

		it('peer acquiring between release read and unlink is not deleted', async () => {
			const lease = createCueEngineLease({ lockPath });
			lease.acquire();

			const lockBundle = bundleForChildProcess('shared/crossProcessLock.ts', dir, 'lock');
			const guardPath = `${lockPath}.guard`;
			const readyFile = path.join(dir, 'guard-held');
			const child = spawn(
				process.execPath,
				[
					'-e',
					`
const fs = require('fs');
const { withFileLockSync, atomicWriteFileSync } = require(${JSON.stringify(lockBundle)});
withFileLockSync(${JSON.stringify(guardPath)}, () => {
	atomicWriteFileSync(${JSON.stringify(lockPath)}, JSON.stringify({
		pid: process.pid,
		instanceId: 'peer-takeover',
		acquiredAt: Date.now(),
		heartbeatAt: Date.now(),
	}));
	fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
	const end = Date.now() + 100;
	while (Date.now() < end) {}
});
`,
				],
				{ stdio: 'ignore' }
			);
			children.push(child);

			// Wait until the child holds the guard and has replaced lockPath.
			while (!fs.existsSync(readyFile)) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			// A's release waits for the guard, re-reads lockPath, sees peer-takeover, and leaves it alone.
			lease.release();
			await new Promise((resolve) => child.once('exit', resolve));

			expect(fs.existsSync(lockPath)).toBe(true);
			expect(readRecord(lockPath).instanceId).toBe('peer-takeover');
		}, 15_000);

		it('lets at most one contender win when multiple processes race to reclaim a dead lease', async () => {
			const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
			await new Promise((resolve) => exited.once('exit', resolve));
			writeHolder({ pid: exited.pid!, instanceId: 'dead-holder' });

			const bundle = bundleForChildProcess('main/cue/cue-engine-lease.ts', dir, 'lease-reclaim');
			const results = await runChildren(
				`
const fs = require('fs');
const { createCueEngineLease } = require(${JSON.stringify(bundle)});
let won = false;
try {
	const result = createCueEngineLease({ lockPath: ${JSON.stringify(lockPath)} }).acquire();
	won = result.ok;
	process.stdout.write(result.ok ? 'won' : 'lost');
} catch (err) {
	console.error(err && err.stack ? err.stack : err);
	process.exitCode = 1;
} finally {
	fs.writeFileSync(${JSON.stringify(dir)} + '/reclaim-reported-' + process.env.CHILD_INDEX, '');
}
if (won) {
	const waitStart = Date.now();
	const timer = setInterval(() => {
		const reported = fs.readdirSync(${JSON.stringify(dir)}).filter((f) => f.startsWith('reclaim-reported-'));
		if (reported.length >= 6 || Date.now() - waitStart >= 10_000) clearInterval(timer);
	}, 20);
}
`,
				6,
				{ dir }
			);

			for (const result of results) {
				expect(result.stderr).toBe('');
				expect(result.code).toBe(0);
			}
			expect(results.filter((r) => r.stdout === 'won')).toHaveLength(1);
			expect(results.filter((r) => r.stdout === 'lost')).toHaveLength(5);
			expect(readRecord(lockPath).instanceId).not.toBe('dead-holder');
		}, 30_000);
	});

	describe('across processes', () => {
		it('lets exactly one of several simultaneous starts win', async () => {
			const bundle = bundleForChildProcess('main/cue/cue-engine-lease.ts', dir, 'lease');
			const results = await runChildren(
				`
const fs = require('fs');
const { createCueEngineLease } = require(${JSON.stringify(bundle)});
let won = false;
try {
	const result = createCueEngineLease({ lockPath: ${JSON.stringify(lockPath)} }).acquire();
	won = result.ok;
	process.stdout.write(result.ok ? 'won' : 'lost');
} catch (err) {
	console.error(err && err.stack ? err.stack : err);
	process.exitCode = 1;
} finally {
	fs.writeFileSync(${JSON.stringify(dir)} + '/reported-' + process.env.CHILD_INDEX, '');
}
// The winner stays alive until every child has reported (bounded at 10s), so
// a slow starter sees a live holder rather than a dead one it could reclaim.
if (won) {
	const waitStart = Date.now();
	const timer = setInterval(() => {
		const reported = fs.readdirSync(${JSON.stringify(dir)}).filter((f) => f.startsWith('reported-'));
		if (reported.length >= 8 || Date.now() - waitStart >= 10_000) clearInterval(timer);
	}, 20);
}
`,
				8,
				{ dir }
			);

			for (const result of results) {
				expect(result.stderr).toBe('');
				expect(result.code).toBe(0);
			}
			expect(results.filter((r) => r.stdout === 'won')).toHaveLength(1);
			expect(results.filter((r) => r.stdout === 'lost')).toHaveLength(7);
		}, 30_000);
	});
});
