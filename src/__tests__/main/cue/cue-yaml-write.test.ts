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
