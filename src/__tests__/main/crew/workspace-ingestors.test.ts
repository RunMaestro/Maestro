import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceSidecars } from '../../../main/crew/ingestors/sidecar-reader';
import {
	readWorkspaceWaveTelemetry,
	readWorkspaceWaveTelemetryAsync,
} from '../../../main/crew/ingestors/wave-telemetry-reader';
import { CrewWorkspaceWatcher } from '../../../main/crew/ingestors/workspace-watcher';
import { MAX_SIDECAR_BYTES, MAX_WATCHED_WORKSPACES } from '../../../shared/crew/constants';
import {
	openCrewSqliteDb,
	seedWaveTelemetryDb,
	type SqliteLikeDb,
} from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

function createWaveTelemetryFixture(dbPath: string, journalMode: 'WAL' | 'DELETE' = 'WAL'): void {
	seedWaveTelemetryDb(dbPath, { journalMode, includeDefaultRow: true });
}

describe('Source B workspace ingestors (wave-telemetry, sidecar-reader, workspace-watcher)', () => {
	let tempRoot: string;
	let outsideRoot: string;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ws-ingestors-'));
		outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ws-outside-'));
	});

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
		fs.rmSync(outsideRoot, { recursive: true, force: true });
	});

	it('reads .local/wave-telemetry.sqlite strictly read-only, rejects symlinks, and degrades on SQLITE_BUSY', () => {
		// Missing DB -> 'missing', never creates it
		const missingSnap = readWorkspaceWaveTelemetry(tempRoot);
		expect(missingSnap.status).toBe('missing');
		expect(fs.existsSync(path.join(tempRoot, '.local', 'wave-telemetry.sqlite'))).toBe(false);

		// Valid WAL DB -> 'ok'
		const dbPath = path.join(tempRoot, '.local', 'wave-telemetry.sqlite');
		createWaveTelemetryFixture(dbPath, 'WAL');
		const okSnap = readWorkspaceWaveTelemetry(tempRoot);
		expect(okSnap.status).toBe('ok');
		expect(okSnap.events).toHaveLength(1);
		expect(okSnap.events[0].personaId).toBe('neckbeard');
		expect(okSnap.events[0].checkerVerdict).toBe('pass');
		expect(okSnap.events[0].estimatedCostUsd).toBeCloseTo(0.42, 4);

		// Exclusive lock -> 'busy'
		const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-wave-lock-'));
		try {
			const lockDbPath = path.join(lockDir, '.local', 'wave-telemetry.sqlite');
			createWaveTelemetryFixture(lockDbPath, 'DELETE');
			const locker = openCrewSqliteDb<SqliteLikeDb>(lockDbPath);
			locker.exec('BEGIN EXCLUSIVE');
			try {
				const busySnap = readWorkspaceWaveTelemetry(lockDir);
				expect(busySnap.status).toBe('busy');
			} finally {
				locker.exec('ROLLBACK');
				locker.close();
			}
		} finally {
			fs.rmSync(lockDir, { recursive: true, force: true });
		}

		// Symlinked DB -> 'unsafe_path'
		const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-wave-link-'));
		try {
			fs.mkdirSync(path.join(symlinkDir, '.local'), { recursive: true });
			fs.symlinkSync(dbPath, path.join(symlinkDir, '.local', 'wave-telemetry.sqlite'));
			const linkSnap = readWorkspaceWaveTelemetry(symlinkDir);
			expect(linkSnap.status).toBe('unsafe_path');
		} finally {
			fs.rmSync(symlinkDir, { recursive: true, force: true });
		}
	});

	it('reads root persona sidecars with allowlist schema, DLP/bidi scrubbing, 512 KB cap, and symlink refusal', () => {
		fs.writeFileSync(
			path.join(tempRoot, '.crew.json'),
			JSON.stringify({
				autonomyLevel: 'strategic',
				rigorLevel: 'full',
				activeSquad: ['rainmaker', 'edgelord'],
				evilUnexpectedField: 'dropped',
			}),
			'utf8'
		);
		const fakeStripeKey = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
		fs.writeFileSync(
			path.join(tempRoot, '.edgelord.json'),
			JSON.stringify({
				blockedVectors: ['Symlink escape', `Key ${fakeStripeKey}`],
				openRisks: ['\u202EHidden bidi risk'],
				__proto__: { polluted: true },
			}),
			'utf8'
		);
		// Oversized .hipster.json (> 512 KB) -> rejected cleanly
		fs.writeFileSync(
			path.join(tempRoot, '.hipster.json'),
			JSON.stringify({ uxVerdicts: ['x'.repeat(MAX_SIDECAR_BYTES + 1024)] }),
			'utf8'
		);
		// Symlinked .rainmaker.json -> refused cleanly
		const secretOutside = path.join(outsideRoot, 'secret.json');
		fs.writeFileSync(secretOutside, JSON.stringify({ activeOutcome: 'LEAKED' }), 'utf8');
		fs.symlinkSync(secretOutside, path.join(tempRoot, '.rainmaker.json'));

		// .rainmaker-inbox.jsonl with one valid line and one >4096 B line
		fs.writeFileSync(
			path.join(tempRoot, '.rainmaker-inbox.jsonl'),
			[
				JSON.stringify({
					id: 'in-1',
					from: 'edgelord',
					summary: 'Ship Floor #1',
					timestampMs: 1700000000000,
				}),
				JSON.stringify({ id: 'in-big', from: 'spam', summary: 'z'.repeat(5000) }),
			].join('\n'),
			'utf8'
		);

		const snap = readWorkspaceSidecars(tempRoot);
		expect(snap.crewConfig).toEqual({
			autonomyLevel: 'strategic',
			rigorLevel: 'full',
			activeSquad: ['rainmaker', 'edgelord'],
		});
		expect(snap.edgelord?.blockedVectors[0]).toBe('Symlink escape');
		expect(snap.edgelord?.blockedVectors[1]).toContain('[REDACTED_API_KEY]');
		expect(snap.edgelord?.openRisks[0]).toBe('Hidden bidi risk');
		expect(snap.hipster).toBeNull();
		expect(snap.rainmaker).toBeNull();
		expect(snap.rainmakerInbox).toHaveLength(1);
		expect(snap.rainmakerInbox[0].summary).toBe('Ship Floor #1');
		expect(snap.warnings.some((w) => w.includes('.rainmaker.json') && w.includes('symlink'))).toBe(
			true
		);
		expect(snap.warnings.some((w) => w.includes('.hipster.json'))).toBe(true);
	});

	it('enforces max-4-workspace cap, supports pause/resume coalescing, and leaks zero handles after stopAll()', async () => {
		const workspaceDirs: string[] = [];
		for (let i = 0; i < 6; i++) {
			const dir = path.join(tempRoot, `ws-${i}`);
			fs.mkdirSync(path.join(dir, '.crew', 'flashmob'), { recursive: true });
			workspaceDirs.push(dir);
		}

		const events: Array<{ kind: string; workspaceId?: string; changedPaths: string[] }> = [];
		const onChange = vi.fn((ev) => {
			events.push(ev);
		});

		const watcher = new CrewWorkspaceWatcher({
			debounceMs: 250,
			watchLedgerWal: false,
			onChange,
		});

		try {
			const result = watcher.setWorkspaces(
				workspaceDirs.map((dir, i) => ({ workspaceId: `ws-${i}`, workspaceRoot: dir }))
			);
			expect(result.watchedIds).toHaveLength(MAX_WATCHED_WORKSPACES);
			expect(result.omittedCount).toBe(2);
			expect(watcher.getActiveHandleCount()).toBe(MAX_WATCHED_WORKSPACES);

			// Pause suppresses live notifications until resume()
			watcher.pause();
			expect(watcher.isPaused()).toBe(true);

			// Drive debounce + pause/resume deterministically via fake timers (0ms wall clock)
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				const slot = (
					watcher as unknown as {
						slots: Map<string, { watcher: { emit: (ev: string, p: string) => void } }>;
					}
				).slots.get('ws-0');
				expect(slot).toBeDefined();
				slot!.watcher.emit('change', path.join(workspaceDirs[0], '.crew.json'));
				vi.advanceTimersByTime(300);

				// Must NOT emit while paused
				expect(onChange).toHaveBeenCalledTimes(0);

				// Resuming flushes the coalesced change notification immediately
				watcher.resume();
				expect(watcher.isPaused()).toBe(false);
				expect(onChange).toHaveBeenCalledTimes(1);
				expect(events[0].changedPaths).toContain('.crew.json');
			} finally {
				vi.useRealTimers();
			}
		} finally {
			await watcher.stopAll();
		}

		// Zero leaked watcher handles after stopAll()
		expect(watcher.getActiveHandleCount()).toBe(0);
		expect(watcher.getWatchedWorkspaceIds()).toHaveLength(0);
	});

	it('bounds wave-telemetry SQL text columns, rejects oversized identifiers, and guards sidecar coercion + MeasureUp overflow', () => {
		// 1. Wave telemetry: reject oversized core identifiers in SQL rather than merging truncated keys
		const dbPath = path.join(tempRoot, '.local', 'wave-telemetry.sqlite');
		createWaveTelemetryFixture(dbPath, 'WAL');
		const db = openCrewSqliteDb<SqliteLikeDb>(dbPath);
		db.prepare(
			`INSERT INTO wave_events VALUES (
				'2026-12-07T03:05:00.000Z', ?, 1, 'slice-oversized', 'neckbeard', 'build',
				'edgelord-verifier', 'claude-sonnet', 'claude-opus', 2500, 0, 'pass',
				1000, 500, 0, 0.1, 1
			)`
		).run('s'.repeat(500));
		db.prepare(
			`INSERT INTO wave_events VALUES (
				'2026-12-07T03:06:00.000Z', 'maestro-crew-plugin', 1, 'slice-neg-cost', 'neckbeard', 'build',
				'edgelord-verifier', ?, 'claude-opus', 2500, 0, 'pass',
				1000, 500, 0, -1.5, 1
			)`
		).run('m'.repeat(300));
		db.close();

		const waveSnap = readWorkspaceWaveTelemetry(tempRoot);
		expect(waveSnap.status).toBe('ok');
		// Oversized flashmob_slug row is rejected; valid rows remain with oversized optional family nulled & negative cost nulled
		expect(waveSnap.events.some((e) => e.sliceId === 'slice-oversized')).toBe(false);
		const negRow = waveSnap.events.find((e) => e.sliceId === 'slice-neg-cost');
		expect(negRow).toBeDefined();
		expect(negRow?.workerModelFamily).toBeNull();
		expect(negRow?.estimatedCostUsd).toBeNull();

		// 2. Sidecar reader: hostile objects like {"toString": null} never throw, and 1e307 MeasureUp values never overflow to Infinity
		const sidecarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-sidecar-adv-'));
		try {
			fs.writeFileSync(
				path.join(sidecarDir, '.rainmaker.json'),
				JSON.stringify({
					deliveredCount: { toString: null },
					cutCount: { valueOf: null },
					approvedBacklog: [
						{
							id: 'VAL-1',
							status: { toString: null },
							acceptanceProof: 'ok',
							valueScore: { toString: null },
							assignedTo: [{ toString: null }],
						},
						{
							id: 'VAL-2',
							status: 'delivered',
							acceptanceProof: 'unit tests pass',
							valueScore: 4.5,
							assignedTo: ['neckbeard'],
						},
					],
				}),
				'utf8'
			);
			fs.writeFileSync(
				path.join(sidecarDir, '.measureup.json'),
				JSON.stringify({
					verifiedValueTotal: 1e307,
					vvPerDollar: 1e306,
					vvPerMillionTokens: { toString: null },
					grossMarginPct: 1e307,
				}),
				'utf8'
			);

			const sidecarSnap = readWorkspaceSidecars(sidecarDir);
			expect(sidecarSnap.rainmaker?.deliveredCount).toBe(1);
			expect(sidecarSnap.rainmaker?.verifiedItems).toHaveLength(1);
			expect(sidecarSnap.rainmaker?.verifiedItems?.[0].id).toBe('VAL-2');
			expect(Number.isFinite(sidecarSnap.measureup?.verifiedValueTotal ?? 0)).toBe(true);
			expect(sidecarSnap.measureup?.verifiedValueTotal).toBe(0);
			expect(sidecarSnap.measureup?.vvPerDollar).toBeNull();
			expect(sidecarSnap.measureup?.vvPerMillionTokens).toBeNull();
			expect(sidecarSnap.measureup?.grossMarginPct).toBeNull();
		} finally {
			fs.rmSync(sidecarDir, { recursive: true, force: true });
		}
	});

	it('emits ledger invalidation on ledger.db unlink, keeps live watches active on macOS, and honors configDirOverride: null', async () => {
		const configDir = path.join(tempRoot, 'crew-config');
		fs.mkdirSync(configDir, { recursive: true });
		const ledgerFile = path.join(configDir, 'ledger.db');
		fs.writeFileSync(ledgerFile, 'initial-ledger-placeholder', 'utf8');

		const wsDir = path.join(tempRoot, 'live-ws');
		fs.mkdirSync(path.join(wsDir, '.crew', 'flashmob'), { recursive: true });

		const ledgerEvents: Array<{ kind: string; changedPaths: string[] }> = [];
		const watcher = new CrewWorkspaceWatcher({
			debounceMs: 250,
			ledgerDebounceMs: 500,
			configDirOverride: configDir,
			watchLedgerWal: true,
			onChange: (ev) => {
				if (ev.kind === 'ledger') {
					ledgerEvents.push(ev);
				}
			},
		});

		try {
			watcher.setWorkspaces([{ workspaceId: 'live-ws', workspaceRoot: wsDir }]);
			const ledgerWatcher = (
				watcher as unknown as {
					ledgerWatcher: {
						once: (ev: string, cb: () => void) => void;
						emit: (ev: string, p: string) => void;
						getWatched: () => Record<string, string[]>;
					} | null;
				}
			).ledgerWatcher;
			expect(ledgerWatcher).not.toBeNull();
			await new Promise<void>((resolve) => ledgerWatcher!.once('ready', resolve));
			expect(Object.values(ledgerWatcher!.getWatched()).flat()).toContain('ledger.db');

			// Unlink ledger.db -> watcher MUST emit a debounced ledger invalidation event (0ms wall clock)
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				fs.unlinkSync(ledgerFile);
				ledgerWatcher!.emit('unlink', ledgerFile);
				expect(ledgerEvents).toHaveLength(0);
				vi.advanceTimersByTime(550);
				expect(ledgerEvents.length).toBeGreaterThanOrEqual(1);
				expect(ledgerEvents.some((e) => e.changedPaths.includes('ledger.db'))).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		} finally {
			await watcher.stopAll();
		}

		// Explicit configDirOverride: null disables the ledger watcher even when watchLedgerWal defaults to true
		const disabledLedgerWatcher = new CrewWorkspaceWatcher({
			configDirOverride: null,
			onChange: () => {},
		});
		try {
			disabledLedgerWatcher.setWorkspaces([{ workspaceId: 'live-ws', workspaceRoot: wsDir }]);
			expect(disabledLedgerWatcher.getActiveHandleCount()).toBe(1);
		} finally {
			disabledLedgerWatcher.stopAll();
		}
	});

	it('sorts mixed ISO-8601 and numeric epoch wave_events chronologically before LIMIT and applies sinceMs consistently', () => {
		const dbPath = path.join(tempRoot, '.local', 'wave-telemetry.sqlite');
		const db = seedWaveTelemetryDb(dbPath, {
			journalMode: 'WAL',
			keepOpen: true,
		}) as SqliteLikeDb;

		const insert = db.prepare(
			`INSERT INTO wave_events VALUES (
				?, 'mixed-ts', 1, ?, 'neckbeard', 'build',
				'edgelord', 'claude-sonnet', 'claude-opus', 1200, 0, 'pass',
				500, 200, 100, 0.05, 1
			)`
		);

		const olderIso = '2026-04-01T03:00:00.000Z';
		const newerEpochMs = Date.parse('2026-04-01T03:05:00.000Z');
		// Lexicographically '2026-...' > '1775...' even though '1775...' is 5 minutes newer
		insert.run(olderIso, 'slice-older-iso');
		insert.run(String(newerEpochMs), 'slice-newer-epoch-ms');
		db.close();

		const topOne = readWorkspaceWaveTelemetry(tempRoot, { limit: 1 });
		expect(topOne.status).toBe('ok');
		expect(topOne.events).toHaveLength(1);
		expect(topOne.events[0].sliceId).toBe('slice-newer-epoch-ms');
		expect(topOne.events[0].recordedAtMs).toBe(newerEpochMs);

		// Add sub-second ISO newer than epoch-ms, plus an even newer epoch-seconds row
		const db2 = openCrewSqliteDb<SqliteLikeDb>(dbPath);
		const insert2 = db2.prepare(
			`INSERT INTO wave_events VALUES (
				?, 'mixed-ts', 1, ?, 'neckbeard', 'build',
				'edgelord', 'claude-sonnet', 'claude-opus', 1200, 0, 'pass',
				500, 200, 100, 0.05, 1
			)`
		);
		const subsecIso = '2026-04-01T03:05:00.250Z';
		const subsecEpochMs = Date.parse('2026-04-01T03:05:00.100Z');
		const newestEpochSec = Math.floor(Date.parse('2026-04-01T03:06:00.000Z') / 1000);
		insert2.run(String(subsecEpochMs), 'slice-subsec-epoch-ms');
		insert2.run(subsecIso, 'slice-subsec-iso');
		insert2.run(String(newestEpochSec), 'slice-newest-epoch-s');
		db2.close();

		const allOrdered = readWorkspaceWaveTelemetry(tempRoot);
		expect(allOrdered.status).toBe('ok');
		expect(allOrdered.events.map((e) => e.sliceId)).toEqual([
			'slice-newest-epoch-s',
			'slice-subsec-iso',
			'slice-subsec-epoch-ms',
			'slice-newer-epoch-ms',
			'slice-older-iso',
		]);

		// Verify sub-second ordering when excluding the 03:06 row via limit + sinceMs
		const sinceSubsec = readWorkspaceWaveTelemetry(tempRoot, {
			sinceMs: Date.parse(subsecIso),
		});
		expect(sinceSubsec.status).toBe('ok');
		expect(sinceSubsec.events.map((e) => e.sliceId)).toEqual([
			'slice-newest-epoch-s',
			'slice-subsec-iso',
		]);

		const topTwo = readWorkspaceWaveTelemetry(tempRoot, { limit: 2 });
		expect(topTwo.status).toBe('ok');
		expect(topTwo.events.map((e) => e.sliceId)).toEqual([
			'slice-newest-epoch-s',
			'slice-subsec-iso',
		]);
	});

	it('redacts complete sidecar lines containing CUI// past char 240 before truncating and leaves zero WAL sidecars on wave telemetry reads', () => {
		const longSensitivePrefix = `SensitiveMissionPayload-${'X'.repeat(260)}`;
		fs.writeFileSync(
			path.join(tempRoot, '.rainmaker.json'),
			JSON.stringify({
				activeOutcome: `${longSensitivePrefix} CUI//SP-EXPT`,
			}),
			'utf8'
		);
		fs.writeFileSync(
			path.join(tempRoot, '.rainmaker-inbox.jsonl'),
			`${JSON.stringify({ id: 'in-cui', from: 'rainmaker', summary: `${longSensitivePrefix} CUI//NOFORN`, timestampMs: 1_750_000_000_000 })}\n`,
			'utf8'
		);

		const snap = readWorkspaceSidecars(tempRoot);
		expect(snap.rainmaker?.activeOutcome).not.toContain('SensitiveMissionPayload');
		expect(snap.rainmaker?.activeOutcome).toContain('[REDACTED_REGULATED]');
		expect(snap.rainmakerInbox).toHaveLength(1);
		expect(snap.rainmakerInbox[0].summary).not.toContain('SensitiveMissionPayload');
		expect(snap.rainmakerInbox[0].summary).toContain('[REDACTED_REGULATED]');

		// Closed WAL wave-telemetry DB read creates zero -wal/-shm sidecars in .local/
		const walWs = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-wave-closed-wal-'));
		try {
			const localDir = path.join(walWs, '.local');
			const waveDbPath = path.join(localDir, 'wave-telemetry.sqlite');
			createWaveTelemetryFixture(waveDbPath, 'WAL');
			expect(fs.readdirSync(localDir).sort()).toEqual(['wave-telemetry.sqlite']);

			const waveSnap = readWorkspaceWaveTelemetry(walWs);
			expect(waveSnap.status).toBe('ok');
			expect(waveSnap.events).toHaveLength(1);
			expect(fs.readdirSync(localDir).sort()).toEqual(['wave-telemetry.sqlite']);
		} finally {
			fs.rmSync(walWs, { recursive: true, force: true });
		}
	});

	it('supports non-blocking async wave-telemetry snapshot reads and awaits watcher.close() in stopAll()', async () => {
		const dbPath = path.join(tempRoot, '.local', 'wave-telemetry.sqlite');
		createWaveTelemetryFixture(dbPath, 'WAL');
		const asyncSnap = await readWorkspaceWaveTelemetryAsync(tempRoot);
		expect(asyncSnap.status).toBe('ok');
		expect(asyncSnap.events).toHaveLength(1);
		expect(asyncSnap.events[0].personaId).toBe('neckbeard');

		fs.mkdirSync(path.join(tempRoot, '.crew', 'flashmob'), { recursive: true });
		const watcher = new CrewWorkspaceWatcher({
			watchLedgerWal: false,
			onChange: () => {},
		});
		watcher.setWorkspaces([{ workspaceId: 'ws-await', workspaceRoot: tempRoot }]);
		expect(watcher.getActiveHandleCount()).toBe(1);
		await watcher.stopAll();
		expect(watcher.getActiveHandleCount()).toBe(0);
	});
});
