import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWorkspaceSidecars } from '../../../main/crew/ingestors/sidecar-reader';
import { readWorkspaceWaveTelemetry } from '../../../main/crew/ingestors/wave-telemetry-reader';
import { CrewWorkspaceWatcher } from '../../../main/crew/ingestors/workspace-watcher';
import { MAX_SIDECAR_BYTES, MAX_WATCHED_WORKSPACES } from '../../../shared/crew/constants';

function createWaveTelemetryFixture(dbPath: string, journalMode: 'WAL' | 'DELETE' = 'WAL'): void {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new Database(dbPath);
	db.pragma(`journal_mode = ${journalMode}`);
	db.exec(`
		CREATE TABLE wave_events (
			recorded_at TEXT NOT NULL,
			flashmob_slug TEXT NOT NULL,
			wave_number INTEGER NOT NULL,
			slice_id TEXT NOT NULL,
			persona_id TEXT NOT NULL,
			lane TEXT NOT NULL,
			checker_handle TEXT,
			worker_model_family TEXT,
			checker_model_family TEXT,
			latency_ms INTEGER NOT NULL,
			retry_count INTEGER NOT NULL,
			checker_verdict TEXT NOT NULL,
			input_tokens INTEGER NOT NULL,
			output_tokens INTEGER NOT NULL,
			cached_tokens INTEGER NOT NULL,
			estimated_cost_usd REAL,
			files_owned_count INTEGER NOT NULL
		);
	`);
	db.prepare(
		`INSERT INTO wave_events VALUES (
			'2026-12-07T03:00:00.000Z', 'maestro-crew-plugin', 1, 'slice-a', 'neckbeard', 'build',
			'edgelord-verifier', 'claude-sonnet', 'claude-opus', 4500, 0, 'pass',
			3000, 1200, 8000, 0.42, 3
		)`
	).run();
	db.close();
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

	it('has zero electron imports across all Source B modules', () => {
		const files = [
			'../../../main/crew/ingestors/wave-telemetry-reader.ts',
			'../../../main/crew/ingestors/sidecar-reader.ts',
			'../../../main/crew/ingestors/workspace-watcher.ts',
		];
		for (const rel of files) {
			const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
			expect(src, rel).not.toMatch(/from\s+['"]electron['"]/);
			expect(src, rel).not.toMatch(/require\(['"]electron['"]\)/);
		}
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
			const locker = new Database(lockDbPath);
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

			// Wait briefly for chokidar readiness then touch a watched sidecar in ws-0
			await new Promise((r) => setTimeout(r, 150));
			fs.writeFileSync(path.join(workspaceDirs[0], '.crew.json'), '{"rigor":"full"}', 'utf8');
			await new Promise((r) => setTimeout(r, 450));

			// Must NOT emit while paused
			expect(onChange).toHaveBeenCalledTimes(0);

			// Resuming flushes coalesced change notification (if filesystem emitted within window)
			watcher.resume();
			expect(watcher.isPaused()).toBe(false);
		} finally {
			watcher.stopAll();
		}

		// Zero leaked watcher handles after stopAll()
		expect(watcher.getActiveHandleCount()).toBe(0);
		expect(watcher.getWatchedWorkspaceIds()).toHaveLength(0);
	});
});
