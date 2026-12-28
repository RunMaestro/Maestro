import { execFileSync } from 'child_process';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	assertPathContainedInRoot,
	createSafeSqliteReadSnapshot,
	createSafeSqliteReadSnapshotAsync,
	parseSafeJson,
	readBoundedFileSync,
	readBoundedJsonSync,
	sanitizeUntrustedText,
	stripPrototypePollution,
	validateSqliteDatabasePath,
} from '../../../main/crew/path-safety';
import { openReadOnlySqliteConnection } from '../../../main/crew/sqlite-reader-helpers';
import { openCrewSqliteDb, type SqliteLikeDb } from '../../helpers/crewFixtures';
import { canCreateFileSymlink } from '../../helpers/symlink';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

describe('Crew path-safety', () => {
	let tempRoot: string;
	let outsideRoot: string;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-path-safety-'));
		outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-'));
	});

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
		fs.rmSync(outsideRoot, { recursive: true, force: true });
	});

	it('reads a regular file inside allowedRoot cleanly and supports head/tail truncation', () => {
		const target = path.join(tempRoot, 'board.md');
		const body = '0123456789'.repeat(100); // 1000 bytes
		fs.writeFileSync(target, body, 'utf8');

		const full = readBoundedFileSync(target, { allowedRoot: tempRoot, maxBytes: 2048 });
		expect(full.ok).toBe(true);
		if (full.ok) {
			expect(full.truncated).toBe(false);
			expect(full.byteLength).toBe(1000);
			expect(full.content).toBe(body);
		}

		const head = readBoundedFileSync(target, {
			allowedRoot: tempRoot,
			maxBytes: 25,
			mode: 'head',
		});
		expect(head.ok).toBe(true);
		if (head.ok) {
			expect(head.truncated).toBe(true);
			expect(head.byteLength).toBe(25);
			expect(head.totalSize).toBe(1000);
			expect(head.content).toBe(body.slice(0, 25));
		}

		const tail = readBoundedFileSync(target, {
			allowedRoot: tempRoot,
			maxBytes: 25,
			mode: 'tail',
		});
		expect(tail.ok).toBe(true);
		if (tail.ok) {
			expect(tail.truncated).toBe(true);
			expect(tail.byteLength).toBe(25);
			expect(tail.content).toBe(body.slice(-25));
		}
	});

	it.skipIf(!canCreateFileSymlink)('rejects leaf symlinks', () => {
		const secretOutside = path.join(outsideRoot, 'secret.txt');
		fs.writeFileSync(secretOutside, 'top-secret', 'utf8');

		const leafLink = path.join(tempRoot, 'link.json');
		fs.symlinkSync(secretOutside, leafLink);

		const leafRes = readBoundedFileSync(leafLink, { allowedRoot: tempRoot });
		expect(leafRes.ok).toBe(false);
		if (!leafRes.ok) {
			expect(leafRes.reason).toBe('symlink');
		}
	});

	it('rejects intermediate directory symlinks and root escapes', () => {
		fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'top-secret', 'utf8');

		const dirLink = path.join(tempRoot, 'linked-dir');
		fs.symlinkSync(outsideRoot, dirLink, 'junction');
		const nestedViaDirLink = path.join(dirLink, 'secret.txt');
		const dirRes = readBoundedFileSync(nestedViaDirLink, { allowedRoot: tempRoot });
		expect(dirRes.ok).toBe(false);
		if (!dirRes.ok) {
			expect(dirRes.reason).toBe('symlink');
		}

		const escapeRes = assertPathContainedInRoot(
			path.join(tempRoot, '..', path.basename(outsideRoot), 'secret.txt'),
			tempRoot
		);
		expect(escapeRes.ok).toBe(false);
		if (!escapeRes.ok) {
			expect(escapeRes.reason).toBe('outside_root');
		}
	});

	it('rejects directories and POSIX FIFOs without blocking', () => {
		const subdir = path.join(tempRoot, 'subdir');
		fs.mkdirSync(subdir);
		const dirRes = readBoundedFileSync(subdir, { allowedRoot: tempRoot });
		expect(dirRes.ok).toBe(false);
		if (!dirRes.ok) {
			expect(dirRes.reason).toBe('not_regular_file');
		}

		if (process.platform !== 'win32') {
			const fifoPath = path.join(tempRoot, 'pipe.fifo');
			execFileSync('mkfifo', [fifoPath]);
			const fifoRes = readBoundedFileSync(fifoPath, { allowedRoot: tempRoot });
			expect(fifoRes.ok).toBe(false);
			if (!fifoRes.ok) {
				expect(fifoRes.reason).toBe('not_regular_file');
			}
		}
	});

	it('strips __proto__, constructor, and prototype during JSON parsing and fails closed on oversized JSON', () => {
		const malicious =
			'{"safe": 1, "__proto__": {"polluted": true}, "constructor": {"prototype": {"x": 1}}, "nested": {"prototype": "bad", "ok": "yes"}}';
		const parsed = parseSafeJson<Record<string, unknown>>(malicious);
		expect(parsed.safe).toBe(1);
		expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false);
		expect(Object.prototype.hasOwnProperty.call(parsed, 'constructor')).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		const nested = parsed.nested as Record<string, unknown>;
		expect(nested.ok).toBe('yes');
		expect(Object.prototype.hasOwnProperty.call(nested, 'prototype')).toBe(false);

		const bigJsonPath = path.join(tempRoot, 'oversized.json');
		fs.writeFileSync(bigJsonPath, JSON.stringify({ data: 'a'.repeat(400) }), 'utf8');
		const oversizedRes = readBoundedJsonSync(bigJsonPath, {
			allowedRoot: tempRoot,
			maxBytes: 128,
		});
		expect(oversizedRes.ok).toBe(false);
		if (!oversizedRes.ok) {
			expect(oversizedRes.reason).toBe('invalid_json');
		}
	});

	it('sanitizes bidi overrides and C0/C1 control characters cleanly', () => {
		const trojan = 'ok\u202Eevil\u2066hidden\u2069\u0000\u0007\u001B[31m\r\nline2';
		expect(sanitizeUntrustedText(trojan)).toBe('okevilhidden[31m\nline2');
		expect(sanitizeUntrustedText(trojan, { preserveNewlines: false })).toBe(
			'okevilhidden[31m line2'
		);
		expect(sanitizeUntrustedText('abcdef', { maxChars: 4 })).toBe('abcd');
	});

	it('validates SQLite database files with their sidecars', () => {
		const dbPath = path.join(tempRoot, 'ledger.db');
		fs.writeFileSync(dbPath, 'sqlite-bytes', 'utf8');
		fs.writeFileSync(`${dbPath}-wal`, 'wal-bytes', 'utf8');

		const okRes = validateSqliteDatabasePath(dbPath, { allowedRoot: tempRoot });
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.sidecarsPresent).toHaveLength(1);
		}
	});

	it.skipIf(!canCreateFileSymlink)('rejects symlinked DB or -wal/-shm/-journal sidecars', () => {
		const dbPath = path.join(tempRoot, 'ledger.db');
		fs.writeFileSync(dbPath, 'sqlite-bytes', 'utf8');

		// -wal sidecar is a symlink pointing outside
		const externalFile = path.join(outsideRoot, 'evil.wal');
		fs.writeFileSync(externalFile, 'evil', 'utf8');
		fs.symlinkSync(externalFile, `${dbPath}-wal`);

		const walLinkRes = validateSqliteDatabasePath(dbPath, { allowedRoot: tempRoot });
		expect(walLinkRes.ok).toBe(false);
		if (!walLinkRes.ok) {
			expect(walLinkRes.reason).toBe('sidecar_unsafe');
		}

		// Symlinked main DB file
		const dbLink = path.join(tempRoot, 'linked.db');
		fs.symlinkSync(externalFile, dbLink);
		const dbLinkRes = validateSqliteDatabasePath(dbLink, { allowedRoot: tempRoot });
		expect(dbLinkRes.ok).toBe(false);
		if (!dbLinkRes.ok) {
			expect(dbLinkRes.reason).toBe('symlink');
		}
	});

	it('fails closed on 15,000-level nested JSON and objects without throwing RangeError', () => {
		const nestedJson = '{"a":'.repeat(15_000) + '1' + '}'.repeat(15_000);
		expect(() => parseSafeJson(nestedJson)).toThrow(SyntaxError);

		const root: Record<string, unknown> = {};
		let cur = root;
		for (let i = 0; i < 15_000; i++) {
			const next: Record<string, unknown> = {};
			cur.child = next;
			cur = next;
		}
		Object.defineProperty(cur, '__proto__', {
			value: { pollutedDeep: true },
			enumerable: true,
			configurable: true,
		});

		expect(() => stripPrototypePollution(root)).not.toThrow();
		const cleaned = stripPrototypePollution(root);
		expect(({} as Record<string, unknown>).pollutedDeep).toBeUndefined();
		expect(typeof cleaned).toBe('object');
	});

	it('rejects symlinked allowedRoot and symlinked ancestor directories in validateSqliteDatabasePath (SEC-08)', () => {
		// Symlinked intermediate ancestor directory inside allowedRoot
		const realSub = path.join(outsideRoot, 'real-sub');
		fs.mkdirSync(realSub, { recursive: true });
		const realDb = path.join(realSub, 'wave-telemetry.sqlite');
		fs.writeFileSync(realDb, 'sqlite', 'utf8');

		const linkedAncestor = path.join(tempRoot, '.local');
		fs.symlinkSync(realSub, linkedAncestor, 'junction');
		const viaAncestor = path.join(linkedAncestor, 'wave-telemetry.sqlite');
		const ancRes = validateSqliteDatabasePath(viaAncestor, { allowedRoot: tempRoot });
		expect(ancRes.ok).toBe(false);
		if (!ancRes.ok) {
			expect(ancRes.reason).toBe('symlink');
		}

		// Symlinked allowedRoot itself must also fail closed
		const linkedRoot = path.join(tempRoot, 'linked-root');
		fs.symlinkSync(realSub, linkedRoot, 'junction');
		const rootRes = validateSqliteDatabasePath(path.join(linkedRoot, 'wave-telemetry.sqlite'), {
			allowedRoot: linkedRoot,
		});
		expect(rootRes.ok).toBe(false);
		if (!rootRes.ok) {
			expect(rootRes.reason).toBe('symlink');
		}
	});

	it('creates FD-pinned read snapshots without creating source sidecars', () => {
		const dbDir = path.join(tempRoot, 'snap-dir');
		fs.mkdirSync(dbDir, { recursive: true });
		const dbFile = path.join(dbDir, 'data.sqlite');
		fs.writeFileSync(dbFile, 'SQLite format 3\0test-payload', 'utf8');

		const snap = createSafeSqliteReadSnapshot(dbFile, { allowedRoot: tempRoot });
		expect(snap.ok).toBe(true);
		if (snap.ok) {
			expect(fs.existsSync(snap.snapshotDbPath)).toBe(true);
			expect(fs.readFileSync(snap.snapshotDbPath, 'utf8')).toBe('SQLite format 3\0test-payload');
			expect(fs.readdirSync(dbDir).sort()).toEqual(['data.sqlite']);
			const snapDir = path.dirname(snap.snapshotDbPath);
			snap.cleanup();
			expect(fs.existsSync(snapDir)).toBe(false);
		}
	});

	it.skipIf(!canCreateFileSymlink)('rejects symlinked sidecars at snapshot open time', () => {
		const dbDir = path.join(tempRoot, 'snap-dir');
		fs.mkdirSync(dbDir, { recursive: true });
		const dbFile = path.join(dbDir, 'data.sqlite');
		fs.writeFileSync(dbFile, 'SQLite format 3\0test-payload', 'utf8');

		// Symlinked -wal sidecar pointing outside root MUST fail closed at snapshot open time
		const outsideFile = path.join(outsideRoot, 'outside-wal');
		fs.writeFileSync(outsideFile, 'evil', 'utf8');
		fs.symlinkSync(outsideFile, `${dbFile}-wal`);
		const unsafeSnap = createSafeSqliteReadSnapshot(dbFile, { allowedRoot: tempRoot });
		expect(unsafeSnap.ok).toBe(false);
		if (!unsafeSnap.ok) {
			expect(unsafeSnap.reason).toBe('sidecar_unsafe');
		}
	});

	it('rejects premature EOF during bounded file reads instead of returning partial content (CodeRabbit I27)', () => {
		const target = path.join(tempRoot, 'shrinking.txt');
		fs.writeFileSync(target, 'A'.repeat(2048), 'utf8');
		const readSpy = vi.spyOn(fs, 'readSync').mockReturnValueOnce(0);
		try {
			const res = readBoundedFileSync(target, { allowedRoot: tempRoot, maxBytes: 4096 });
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.reason).toBe('io_error');
				expect(res.detail).toMatch(/premature EOF/i);
			}
		} finally {
			readSpy.mockRestore();
		}
	});

	it('never probes source WAL databases on Linux/Windows (CodeRabbit I2), copies -wal + -shm asynchronously, and sets PRAGMA trusted_schema = OFF', async () => {
		const dbDir = path.join(tempRoot, 'wal-snap');
		fs.mkdirSync(dbDir, { recursive: true });
		const dbPath = path.join(dbDir, 'active.sqlite');
		const writer = openCrewSqliteDb<SqliteLikeDb>(dbPath);
		writer.pragma('journal_mode = WAL');
		writer.pragma('wal_autocheckpoint = 0');
		writer.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
		writer.prepare('INSERT INTO items VALUES (1, ?)').run('committed-in-wal');

		try {
			// On Linux/Windows, probeExclusiveLock MUST NOT run on WAL sources even if -wal and -shm exist
			const probeSpy = vi.fn();
			const linuxSnap = createSafeSqliteReadSnapshot(dbPath, {
				allowedRoot: tempRoot,
				platform: 'linux',
				probeExclusiveLock: probeSpy,
			});
			expect(probeSpy).not.toHaveBeenCalled();
			expect(linuxSnap.ok).toBe(true);
			if (linuxSnap.ok) {
				expect(fs.existsSync(`${linuxSnap.snapshotDbPath}-wal`)).toBe(true);
				expect(fs.existsSync(`${linuxSnap.snapshotDbPath}-shm`)).toBe(true);
				const ro = openReadOnlySqliteConnection(linuxSnap.snapshotDbPath, {
					isPrivateSnapshot: true,
				});
				try {
					expect(ro.readonly).toBe(true);
					expect(ro.pragma('trusted_schema', { simple: true })).toBe(0);
					expect(ro.pragma('query_only', { simple: true })).toBe(1);
					const rows = ro.prepare('SELECT label FROM items').all() as Array<{ label: string }>;
					expect(rows).toEqual([{ label: 'committed-in-wal' }]);
				} finally {
					ro.close();
					linuxSnap.cleanup();
				}
			}

			// Async snapshot copies off the main thread and preserves WAL data cleanly
			const asyncSnap = await createSafeSqliteReadSnapshotAsync(dbPath, {
				allowedRoot: tempRoot,
				platform: 'linux',
				probeExclusiveLock: probeSpy,
			});
			expect(probeSpy).not.toHaveBeenCalled();
			expect(asyncSnap.ok).toBe(true);
			if (asyncSnap.ok) {
				const ro = openReadOnlySqliteConnection(asyncSnap.snapshotDbPath, {
					isPrivateSnapshot: true,
				});
				try {
					expect(ro.pragma('trusted_schema', { simple: true })).toBe(0);
					const rows = ro.prepare('SELECT label FROM items').all() as Array<{ label: string }>;
					expect(rows).toEqual([{ label: 'committed-in-wal' }]);
				} finally {
					ro.close();
					await asyncSnap.cleanupAsync();
				}
			}
		} finally {
			writer.close();
		}
	});
});
