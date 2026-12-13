import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CrewLedgerReader } from '../../../main/crew/ingestors/crew-ledger-reader';
import { unifyCrewTelemetry } from '../../../main/crew/unifier';
import { hasForbiddenCrewDtoKeys } from '../../../shared/crew/types';
import {
	CREW_LEDGER_V6_DDL,
	seedCrewLedgerDb,
	sha256File,
	tryCreateSymlink,
} from '../../helpers/crewFixtures';

function createFixtureLedgerDb(dbPath: string, journalMode: 'WAL' | 'DELETE' = 'WAL'): void {
	const db = seedCrewLedgerDb(dbPath, {
		journalMode,
		userVersion: 6,
		ddl: CREW_LEDGER_V6_DDL,
		keepOpen: true,
		openDb: (p) => new Database(p),
	}) as Database.Database;

	// Teams: one commercial, one CMMC regulated enclave
	db.prepare(
		`INSERT INTO teams VALUES ('team-comm', 'Core Commercial', 'commercial', '["neckbeard","edgelord"]', NULL)`
	).run();
	db.prepare(
		`INSERT INTO teams VALUES ('team-cmmc', 'Defense Enclave', 'cmmc', '["edgelord"]', 'enclave-cmmc-01')`
	).run();

	// Efforts: one commercial, one CMMC regulated (with sensitive title & canonical root)
	db.prepare(
		`INSERT INTO efforts VALUES (
			'eff-comm', 'Maestro Crew Plugin', 'platform', 'on_track', 'Ship Crew HQ',
			'/Users/alice/private/maestro-commercial-root', 'Maestro',
			50.0, 12.5, 10000, 3000, 40000, 4.2, 24.0, 'neckbeard', 'claude-code',
			'v1.0.0', 'verified', 'team-comm', 1700000000000, 1700000100000
		)`
	).run();
	db.prepare(
		`INSERT INTO efforts VALUES (
			'eff-cmmc', 'CLASSIFIED-ITARS-RADAR-UPGRADE', 'defense', 'on_track', 'Classified Radar',
			'/Users/alice/classified/cmmc-enclave-root', 'RadarEnclave',
			500.0, 80.0, 50000, 9000, 100000, 10.0, 99.0, 'edgelord', 'claude-code',
			'v0.1.0-cmmc', 'verified', 'team-cmmc', 1700000000000, 1700000200000
		)`
	).run();

	// Runs: standard commercial run, fast commercial run, and regulated run
	db.prepare(
		`INSERT INTO runs VALUES ('run-std', 'eff-comm', 'neckbeard', 'claude-code', 'sess-1', 'slice-1', 'completed', 1700000010000, 1700000020000, 0, 'standard')`
	).run();
	db.prepare(
		`INSERT INTO runs VALUES ('run-fast', 'eff-comm', 'neckbeard', 'claude-code', 'sess-2', 'slice-fast', 'completed', 1700000030000, 1700000040000, 0, 'fast')`
	).run();
	db.prepare(
		`INSERT INTO runs VALUES ('run-cmmc', 'eff-cmmc', 'edgelord', 'claude-code', 'sess-cmmc', 'slice-cmmc', 'completed', 1700000050000, 1700000060000, 0, 'standard')`
	).run();

	// persona_run_stats:
	// 1. Standard accepted run
	db.prepare(
		`INSERT INTO persona_run_stats VALUES (
			1, 'idem-1', 'eff-comm', 'run-std', 'neckbeard', 'claude-code', 'm1', 'Built path safety',
			4000, 1200, 15000, 1.25, 0.4, 10000, 2100, 12.0, 'rainmaker', 1, 0,
			0, 3, 0, 1, 0, 1700000020000
		)`
	).run();
	// 2. NULL run_id row (MUST NOT be dropped by LEFT JOIN runs!)
	db.prepare(
		`INSERT INTO persona_run_stats VALUES (
			2, 'idem-null-run', 'eff-comm', NULL, 'edgelord', 'claude-code', 'm1', 'Manual security audit',
			2000, 800, 8000, 0.75, 0.2, 6000, 1800, 8.0, 'executive', 1, 0,
			0, 2, 0, 4, 1, 1700000025000
		)`
	).run();
	// 3. Go Fast run (MUST be excluded by COALESCE(runs.workflow_mode, 'standard') != 'fast')
	db.prepare(
		`INSERT INTO persona_run_stats VALUES (
			3, 'idem-fast', 'eff-comm', 'run-fast', 'neckbeard', 'claude-code', NULL, 'Fast spike',
			1000, 400, 2000, 0.25, 0.1, 3000, 900, 5.0, 'rainmaker', 1, 0,
			0, 0, 0, 0, 0, 1700000040000
		)`
	).run();
	// 4. Retry churn row (INV-14 -> effectiveVerifiedValueVv MUST be 0.0)
	db.prepare(
		`INSERT INTO persona_run_stats VALUES (
			4, 'idem-churn', 'eff-comm', 'run-std', 'neckbeard', 'claude-code', 'm1', 'Retry attempt',
			1500, 500, 3000, 0.4, 0.1, 4000, 1200, 9.5, 'rainmaker', 1, 1,
			0, 0, 0, 0, 0, 1700000045000
		)`
	).run();
	// 5. Regulated enclave stat (MUST be withheld from commercial snapshot)
	db.prepare(
		`INSERT INTO persona_run_stats VALUES (
			5, 'idem-cmmc', 'eff-cmmc', 'run-cmmc', 'edgelord', 'claude-code', 'm-cmmc', 'CLASSIFIED-RADAR-FIX',
			9000, 3000, 20000, 3.5, 0.9, 15000, 3000, 40.0, 'executive', 1, 0,
			0, 5, 0, 9, 0, 1700000060000
		)`
	).run();

	// Team contributions (one verified, one pending -> pending yields 0.0)
	db.prepare(
		`INSERT INTO team_contributions VALUES ('tc-1', 'team-comm', 'Maestro', 'eff-comm', 'Shared Path Safety', 'library', 6.5, 4.0, 250.0, 5000, 'verified', 1700000050000)`
	).run();
	db.prepare(
		`INSERT INTO team_contributions VALUES ('tc-2', 'team-comm', 'Maestro', 'eff-comm', 'Pending Draft', 'rfc', 9.0, 2.0, 100.0, 2000, 'pending', 1700000055000)`
	).run();

	// Canon decisions (matched via owner_slug)
	db.prepare(
		`INSERT INTO canon_decisions VALUES ('canon-1', 'Hard Privacy Floor', 'edgelord', 'Ban workspace_root_canonical from DTOs', 'active', 1700000060000)`
	).run();

	// Effort releases (one commercial, one regulated)
	db.prepare(
		`INSERT INTO effort_releases VALUES ('rel-1', 'eff-comm', 'v1.0.0', 'desktop', 'verified', 1, 20.0, 'Clean ship', 1700000070000)`
	).run();
	db.prepare(
		`INSERT INTO effort_releases VALUES ('rel-cmmc', 'eff-cmmc', 'v0.1.0-cmmc', 'enclave', 'verified', 1, 40.0, 'CLASSIFIED-NOTES', 1700000075000)`
	).run();

	// Harness sessions cache
	db.prepare(
		`INSERT INTO harness_sessions_cache VALUES ('hs-1', 'claude-code', '/Users/alice/private/maestro-commercial-root', 'Maestro', '["neckbeard"]', 4000, 1200, 15000, 300, 1.25, 1700000080000)`
	).run();

	db.close();
}

describe('CrewLedgerReader (Source A1 Ingestor)', () => {
	let tempDir: string;
	let ledgerPath: string;
	let reader: CrewLedgerReader;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ledger-reader-'));
		ledgerPath = path.join(tempDir, 'ledger.db');
	});

	afterEach(() => {
		reader?.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('degrades cleanly to not-installed when ledger.db is absent and NEVER creates it', () => {
		reader = new CrewLedgerReader({ configDirOverride: tempDir });
		const snap = reader.readSnapshot();
		expect(snap.ledgerStatus).toBe('not-installed');
		expect(fs.existsSync(ledgerPath)).toBe(false);
		expect(reader.isOpen()).toBe(false);
	});

	it('reads real SQLite WAL fixture read-only, preserves nullable run_id via LEFT JOIN, isolates regulated enclaves, and omits workspace_root_canonical', () => {
		createFixtureLedgerDb(ledgerPath, 'WAL');
		reader = new CrewLedgerReader({ configDirOverride: tempDir, idleCloseMs: 10_000 });

		const commercial = reader.readSnapshot();
		expect(commercial.ledgerStatus).toBe('connected');
		expect(commercial.userVersion).toBe(6);
		expect(commercial.regulatedEffortsWithheldCount).toBe(1);
		expect(commercial.efforts).toHaveLength(1);
		expect(commercial.efforts[0].effortId).toBe('eff-comm');
		expect(commercial.efforts[0].workspaceLabel).toBe('Maestro');

		// Regulated enclave wall: zero classified titles, notes, or canonical roots anywhere in commercial DTO!
		const serialized = JSON.stringify(commercial);
		expect(hasForbiddenCrewDtoKeys(commercial)).toBe(false);
		expect(serialized).not.toContain('CLASSIFIED-ITARS-RADAR-UPGRADE');
		expect(serialized).not.toContain('CLASSIFIED-RADAR-FIX');
		expect(serialized).not.toContain('CLASSIFIED-NOTES');
		expect(serialized).not.toContain('maestro-commercial-root');
		expect(serialized).not.toContain('cmmc-enclave-root');

		// Nullable run_id row (stat_id=2) MUST be preserved; fast run (stat_id=3) excluded; regulated (stat_id=5) excluded
		const statIds = commercial.personaRunStats.map((s) => s.statId).sort((a, b) => a - b);
		expect(statIds).toEqual([1, 2, 4]);

		const nullRunStat = commercial.personaRunStats.find((s) => s.statId === 2);
		expect(nullRunStat?.runId).toBeNull();
		expect(nullRunStat?.effectiveVerifiedValueVv).toBe(8.0);

		// Retry churn (stat_id=4) re-verified as 0.0 VV (INV-14)
		const churnStat = commercial.personaRunStats.find((s) => s.statId === 4);
		expect(churnStat?.effectiveVerifiedValueVv).toBe(0.0);

		// Pending team contribution yields 0.0 VV; verified yields 6.5 VV
		const tcVerified = commercial.teamContributions.find((c) => c.contribId === 'tc-1');
		const tcPending = commercial.teamContributions.find((c) => c.contribId === 'tc-2');
		expect(tcVerified?.vvContributed).toBe(6.5);
		expect(tcPending?.vvContributed).toBe(0.0);

		// Untagged canon_decisions and harness_sessions_cache are withheld when regulated teams exist (SEC-08)
		expect(commercial.canonDecisions).toHaveLength(0);
		expect(commercial.harnessSessionsCache).toHaveLength(0);

		// Explicit enclave query sees ONLY that enclave compartment (never commercial)
		const enclaveSnap = reader.readSnapshot({ enclaveId: 'enclave-cmmc-01' });
		expect(enclaveSnap.ledgerStatus).toBe('connected');
		expect(enclaveSnap.efforts).toHaveLength(1);
		expect(enclaveSnap.efforts[0].effortId).toBe('eff-cmmc');
		expect(enclaveSnap.personaRunStats.map((s) => s.statId)).toEqual([5]);
		expect(hasForbiddenCrewDtoKeys(enclaveSnap)).toBe(false);

		// Synchronous close releases handle cleanly
		expect(reader.isOpen()).toBe(true);
		reader.close();
		expect(reader.isOpen()).toBe(false);
	});

	it('degrades cleanly to schema-newer when user_version exceeds supported ceiling', () => {
		createFixtureLedgerDb(ledgerPath, 'WAL');
		reader = new CrewLedgerReader({
			configDirOverride: tempDir,
			maxSupportedUserVersion: 3,
		});
		const snap = reader.readSnapshot();
		expect(snap.ledgerStatus).toBe('schema-newer');
		expect(snap.userVersion).toBe(6);
		expect(reader.isOpen()).toBe(false);
	});

	it('degrades cleanly to busy when ledger.db is exclusively locked', () => {
		createFixtureLedgerDb(ledgerPath, 'DELETE');
		const locker = new Database(ledgerPath);
		locker.exec('BEGIN EXCLUSIVE');
		try {
			reader = new CrewLedgerReader({ configDirOverride: tempDir });
			const snap = reader.readSnapshot();
			expect(snap.ledgerStatus).toBe('busy');
		} finally {
			locker.exec('ROLLBACK');
			locker.close();
		}
	});

	it('refuses symlinked ledger.db (unsafe-path)', () => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-outside-ledger-'));
		try {
			const realDb = path.join(outside, 'real.db');
			createFixtureLedgerDb(realDb, 'WAL');
			try {
				fs.symlinkSync(realDb, ledgerPath);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
					return;
				}
				throw err;
			}

			reader = new CrewLedgerReader({ configDirOverride: tempDir });
			const snap = reader.readSnapshot();
			expect(snap.ledgerStatus).toBe('unsafe-path');
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}
	});

	it('fails closed on itar/cui/fedramp/airgap/govcloud/unknown postures and non-empty enclave_id with commercial posture, and gates canon/harness tables (SEC-08)', () => {
		createFixtureLedgerDb(ledgerPath, 'WAL');
		const db = new Database(ledgerPath);
		try {
			// Add teams for every regulated posture + unknown posture + commercial-with-enclave_id
			const extraTeams: Array<[string, string, string, string | null]> = [
				['team-itar', 'ITAR Team', 'itar', null],
				['team-cui', 'CUI Team', 'cui', null],
				['team-fedramp', 'FedRAMP Team', 'fedramp', null],
				['team-airgap', 'Airgap Team', 'airgap', null],
				['team-govcloud', 'GovCloud Team', 'govcloud', null],
				['team-unknown', 'Unknown Posture Team', 'future_classified', null],
				['team-comm-enclave', 'Commercial With Enclave', 'commercial', 'enclave-hidden-01'],
			];
			for (const [tid, name, posture, enclave] of extraTeams) {
				db.prepare(`INSERT INTO teams VALUES (?, ?, ?, '["edgelord"]', ?)`).run(
					tid,
					name,
					posture,
					enclave
				);
				db.prepare(
					`INSERT INTO efforts VALUES (
						?, ?, 'defense', 'on_track', 'Secret', '/tmp/sec', 'Sec',
						100, 10, 100, 100, 0, 0, 5, 'edgelord', 'claude-code',
						'v1', 'verified', ?, 1700000000000, 1700000200000
					)`
				).run(`eff-${tid}`, `SECRET-${tid}`, tid);
			}
			// Add effort_id column to canon_decisions and tag one commercial, one regulated
			db.exec(`ALTER TABLE canon_decisions ADD COLUMN effort_id TEXT`);
			db.prepare(
				`INSERT INTO canon_decisions VALUES ('canon-comm', 'Commercial Canon', 'neckbeard', 'Safe', 'active', 1700000060000, 'eff-comm')`
			).run();
			db.prepare(
				`INSERT INTO canon_decisions VALUES ('canon-cmmc', 'Classified Canon', 'edgelord', 'Secret', 'active', 1700000060000, 'eff-cmmc')`
			).run();
		} finally {
			db.close();
		}

		reader = new CrewLedgerReader({ configDirOverride: tempDir });
		const commercial = reader.readSnapshot();
		expect(commercial.ledgerStatus).toBe('connected');
		// Only eff-comm survives; all 8 regulated teams/efforts are withheld
		expect(commercial.efforts.map((e) => e.effortId)).toEqual(['eff-comm']);
		expect(commercial.regulatedEffortsWithheldCount).toBe(8);
		expect(commercial.teams.map((t) => t.teamId)).toEqual(['team-comm']);
		// Only explicitly commercial-tagged canon decision survives; untagged and regulated are withheld
		expect(commercial.canonDecisions.map((c) => c.canonId)).toEqual(['canon-comm']);
		expect(JSON.stringify(commercial)).not.toContain('Classified Canon');
		expect(JSON.stringify(commercial)).not.toContain('SECRET-team-');

		// Enclave query sees ONLY its tagged canon decision
		const enclaveSnap = reader.readSnapshot({ enclaveId: 'enclave-cmmc-01' });
		expect(enclaveSnap.canonDecisions.map((c) => c.canonId)).toEqual(['canon-cmmc']);

		// Pure commercial ledger (zero regulated teams) preserves untagged canon_decisions & harness_sessions_cache
		const pureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pure-comm-'));
		try {
			const pureDbPath = path.join(pureDir, 'ledger.db');
			createFixtureLedgerDb(pureDbPath, 'WAL');
			const pdb = new Database(pureDbPath);
			pdb.exec(`DELETE FROM teams WHERE team_id = 'team-cmmc'`);
			pdb.exec(`DELETE FROM efforts WHERE effort_id = 'eff-cmmc'`);
			pdb.close();
			const pureReader = new CrewLedgerReader({ configDirOverride: pureDir });
			try {
				const pureSnap = pureReader.readSnapshot();
				expect(pureSnap.canonDecisions).toHaveLength(1);
				expect(pureSnap.harnessSessionsCache).toHaveLength(1);
			} finally {
				pureReader.close();
			}
		} finally {
			fs.rmSync(pureDir, { recursive: true, force: true });
		}
	});

	it('classifies efforts & regulated existence independently of team rowLimit, fails closed on unresolvable teams, gates fast_runs/team_contributions/contradictory tags, bounds oversized text, and reopens replaced ledger.db', () => {
		createFixtureLedgerDb(ledgerPath, 'WAL');
		const db = new Database(ledgerPath);
		try {
			// Add 3 extra commercial teams BEFORE a regulated team so regulated team falls outside limit=2
			db.prepare(
				`INSERT INTO teams VALUES ('team-comm-2', 'Comm 2', 'commercial', '["neckbeard"]', NULL)`
			).run();
			db.prepare(
				`INSERT INTO teams VALUES ('team-comm-3', 'Comm 3', 'commercial', '["hipster"]', NULL)`
			).run();
			db.prepare(
				`INSERT INTO teams VALUES ('team-late-reg', 'Late Regulated', 'cmmc', '["edgelord"]', 'enclave-late')`
			).run();
			// Move regulated effort to the most recent timestamp so it is INSIDE limit=2 while its team is OUTSIDE limit=2
			db.prepare(
				`INSERT INTO efforts VALUES (
					'eff-late-reg', 'SECRET-LATE-REG-TITLE', 'defense', 'on_track', 'SECRET-NORTH-STAR',
					'/tmp/late', 'LateRepo', 100, 10, 100, 100, 0, 0, 10, 'edgelord', 'claude',
					'v1', 'verified', 'team-late-reg', 1700000900000, 1700000999000
				)`
			).run();
			// Effort tagged with a non-existent team_id MUST fail closed (withheld)
			db.prepare(
				`INSERT INTO efforts VALUES (
					'eff-orphan-team', 'SECRET-ORPHAN-TEAM', 'defense', 'on_track', 'Orphan',
					'/tmp/orphan', 'OrphanRepo', 100, 10, 100, 100, 0, 0, 5, 'edgelord', 'claude',
					'v1', 'verified', 'team-does-not-exist', 1700000800000, 1700000998000
				)`
			).run();
			// fast_runs row with NULL effort_id MUST NOT enter enclave snapshot
			db.exec(`
				CREATE TABLE fast_runs (
					fast_run_id TEXT PRIMARY KEY,
					effort_id TEXT,
					run_id TEXT,
					persona_id TEXT,
					route TEXT,
					adoption_state TEXT,
					budget_spent_usd REAL,
					created_at_ms INTEGER
				);
			`);
			db.prepare(
				`INSERT INTO fast_runs VALUES ('fr-unlinked', NULL, NULL, 'neckbeard', 'go_fast', NULL, 2.5, 1700000090000)`
			).run();
			db.prepare(
				`INSERT INTO fast_runs VALUES ('fr-enclave', 'eff-cmmc', 'run-cmmc', 'edgelord', 'go_fast', NULL, 4.0, 1700000091000)`
			).run();
			// team_contributions: regulated source -> commercial effort MUST be withheld from commercial view,
			// and unlinked to_effort_id=NULL MUST be withheld from enclave view
			db.prepare(
				`INSERT INTO team_contributions VALUES ('tc-reg-src', 'team-cmmc', 'Maestro', 'eff-comm', 'CLASSIFIED-DELIVERABLE', 'lib', 5.0, 1, 10, 100, 'verified', 1700000051000)`
			).run();
			db.prepare(
				`INSERT INTO team_contributions VALUES ('tc-unlinked', 'team-comm', 'Unknown', NULL, 'UNLINKED-DELIVERABLE', 'rfc', 2.0, 1, 10, 100, 'verified', 1700000052000)`
			).run();
			// Contradictory shared row: commercial effort_id + explicit regulated enclave_id -> MUST be rejected in ALL views
			db.exec(`ALTER TABLE canon_decisions ADD COLUMN effort_id TEXT`);
			db.exec(`ALTER TABLE canon_decisions ADD COLUMN enclave_id TEXT`);
			db.prepare(
				`INSERT INTO canon_decisions VALUES ('canon-conflict', 'Conflicting Canon', 'edgelord', 'Contradictory tags', 'active', 1700000060000, 'eff-comm', 'enclave-cmmc-01')`
			).run();
			// Oversized prose + oversized identity row
			db.prepare(
				`INSERT INTO efforts VALUES (
					'eff-huge-prose', ?, 'platform', 'on_track', ?,
					'/tmp/comm', 'Maestro', 50, 5, 100, 100, 0, 0, 1, 'neckbeard', 'claude',
					'v1', 'verified', 'team-comm', 1700000000000, 1700000500000
				)`
			).run('A'.repeat(20_000), 'B'.repeat(20_000));
			db.prepare(
				`INSERT INTO efforts VALUES (
					?, 'Oversized ID Effort', 'platform', 'on_track', 'Test',
					'/tmp/comm', 'Maestro', 50, 5, 100, 100, 0, 0, 1, 'neckbeard', 'claude',
					'v1', 'verified', 'team-comm', 1700000000000, 1700000600000
				)`
			).run('id-'.repeat(200));
		} finally {
			db.close();
		}

		reader = new CrewLedgerReader({ configDirOverride: tempDir, idleCloseMs: 60_000 });

		// With limit=2, team-late-reg is outside the display team list, yet eff-late-reg & eff-orphan-team MUST be withheld!
		const cappedCommercial = reader.readSnapshot({ limit: 2 });
		expect(cappedCommercial.efforts.map((e) => e.effortId)).not.toContain('eff-late-reg');
		expect(cappedCommercial.efforts.map((e) => e.effortId)).not.toContain('eff-orphan-team');
		expect(JSON.stringify(cappedCommercial)).not.toContain('SECRET-LATE-REG-TITLE');
		expect(JSON.stringify(cappedCommercial)).not.toContain('SECRET-ORPHAN-TEAM');
		expect(cappedCommercial.canonDecisions).toHaveLength(0);
		expect(cappedCommercial.harnessSessionsCache).toHaveLength(0);

		// Full commercial check: regulated source contribution withheld, contradictory canon rejected, oversized ID rejected, prose bounded
		const fullCommercial = reader.readSnapshot({ limit: 100 });
		expect(fullCommercial.teamContributions.map((c) => c.contribId)).not.toContain('tc-reg-src');
		expect(JSON.stringify(fullCommercial)).not.toContain('CLASSIFIED-DELIVERABLE');
		expect(fullCommercial.canonDecisions.map((c) => c.canonId)).not.toContain('canon-conflict');
		const hugeProseEffort = fullCommercial.efforts.find((e) => e.effortId === 'eff-huge-prose');
		expect(hugeProseEffort).toBeDefined();
		expect(hugeProseEffort!.title.length).toBeLessThanOrEqual(240);
		expect(fullCommercial.efforts.some((e) => e.title === 'Oversized ID Effort')).toBe(false);

		// Enclave snapshot check: unlinked fast_run and unlinked team_contribution excluded; linked enclave fast_run allowed
		const encSnap = reader.readSnapshot({ enclaveId: 'enclave-cmmc-01', limit: 100 });
		expect(encSnap.fastRuns.map((f) => f.fastRunId)).toEqual(['fr-enclave']);
		expect(encSnap.teamContributions.map((c) => c.contribId)).not.toContain('tc-unlinked');
		expect(encSnap.canonDecisions.map((c) => c.canonId)).not.toContain('canon-conflict');

		// Replaced ledger.db -> POSIX detects inode change while open; Windows NTFS requires releasing the handle before rename
		expect(reader.isOpen()).toBe(true);
		const replacementPath = path.join(tempDir, 'ledger-replacement.db');
		const repDb = new Database(replacementPath);
		repDb.pragma('user_version = 6');
		repDb.exec(`
			CREATE TABLE teams (team_id TEXT PRIMARY KEY, display_name TEXT, compliance_posture TEXT, member_persona_ids_json TEXT, enclave_id TEXT);
			CREATE TABLE efforts (effort_id TEXT PRIMARY KEY, title TEXT, domain TEXT, status TEXT, north_star TEXT, workspace_label TEXT, team_id TEXT, created_at_ms INTEGER, updated_at_ms INTEGER);
		`);
		repDb
			.prepare(`INSERT INTO teams VALUES ('team-new', 'New Team', 'commercial', '[]', NULL)`)
			.run();
		repDb
			.prepare(
				`INSERT INTO efforts VALUES ('eff-replaced', 'Replaced Ledger Effort', 'core', 'active', 'Fresh', 'Maestro', 'team-new', 1700001000000, 1700001000000)`
			)
			.run();
		repDb.close();
		if (process.platform === 'win32') {
			reader.close();
		}
		fs.renameSync(replacementPath, ledgerPath);

		const afterReplace = reader.readSnapshot();
		expect(afterReplace.ledgerStatus).toBe('connected');
		expect(afterReplace.efforts.map((e) => e.effortId)).toEqual(['eff-replaced']);
	});

	it('marks legacy v6 efforts without workspace_hash as unresolved (no basename hash) and matches them in current-workspace unifier output via active workspace label', () => {
		createFixtureLedgerDb(ledgerPath, 'WAL');
		reader = new CrewLedgerReader({ configDirOverride: tempDir });
		const snap = reader.readSnapshot();
		const commEffort = snap.efforts.find((e) => e.effortId === 'eff-comm');
		expect(commEffort).toBeDefined();
		expect(commEffort?.workspaceHash).toBe('');
		expect(commEffort?.workspaceHashResolved).toBe(false);

		// Unify for current workspace 'real-sha256-hash' whose label is 'Maestro'
		const unified = unifyCrewTelemetry({
			ledger: snap,
			workspaces: [{ workspaceHash: 'real-sha256-hash', workspaceLabel: 'Maestro' }],
			workspaceScope: 'current',
			workspaceHash: 'real-sha256-hash',
			nowMs: 1_700_000_200_000,
		});
		expect(unified.byPersona.neckbeard?.auditedMetrics.totalAuditedVv).toBe(12);
		expect(unified.byPersona.edgelord?.auditedMetrics.totalAuditedVv).toBe(8);
	});

	it('classifies regulated workspaces independently of rowLimit and uses exact unmodified effort IDs for child authorization', () => {
		const sharedPrefix = 'e'.repeat(128);
		const longCommId = `${sharedPrefix}A`;
		const longRegId = `${sharedPrefix}B`;
		seedCrewLedgerDb(ledgerPath, {
			userVersion: 12,
			openDb: (p) => new Database(p),
			seed: (db) => {
				db.prepare(
					`INSERT INTO teams (team_id, display_name, compliance_posture, member_persona_ids_json, enclave_id, workspace_hash) VALUES ('team-comm', 'Commercial', 'commercial', '[]', NULL, 'ws-comm-0001')`
				).run();
				db.prepare(
					`INSERT INTO teams (team_id, display_name, compliance_posture, member_persona_ids_json, enclave_id, workspace_hash) VALUES ('team-reg', 'Regulated', 'cmmc', '[]', 'enclave-old-01', 'ws-old-reg-0001')`
				).run();
				const insEffort = db.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, north_star, workspace_label, workspace_hash, team_id, enclave_id, compliance_posture, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				);
				insEffort.run(
					'eff-old-reg',
					'Old Regulated Effort',
					'defense',
					'done',
					'Secret',
					'OldRegRepo',
					'ws-old-reg-0001',
					'team-reg',
					'enclave-old-01',
					'cmmc',
					1700000000001,
					1700000000001
				);
				insEffort.run(
					'eff-new-1',
					'New Comm 1',
					'core',
					'active',
					'Ship',
					'CommRepo',
					'ws-comm-0001',
					'team-comm',
					null,
					'commercial',
					1700000001000,
					1700000001000
				);
				insEffort.run(
					'eff-new-2',
					'New Comm 2',
					'core',
					'active',
					'Ship',
					'CommRepo',
					'ws-comm-0001',
					'team-comm',
					null,
					'commercial',
					1700000002000,
					1700000002000
				);
				insEffort.run(
					longCommId,
					'Long Comm Effort',
					'core',
					'active',
					'Ship',
					'CommRepo',
					'ws-comm-0001',
					'team-comm',
					null,
					'commercial',
					1700000003000,
					1700000003000
				);
				insEffort.run(
					longRegId,
					'Long Reg Effort',
					'defense',
					'active',
					'Secret',
					'RegRepo',
					'ws-long-reg-0001',
					'team-reg',
					'enclave-old-01',
					'cmmc',
					1700000004000,
					1700000004000
				);
				db.prepare(
					`INSERT INTO persona_run_stats (stat_id, effort_id, persona_id, harness_type, current_focus, workflow_mode, tokens_input, tokens_output, verified_value_vv, accepted_by, gate_passed, is_retry_churn, created_at_ms)
					 VALUES (1, ?, 'edgelord', 'claude', 'CLASSIFIED-PREFIX-COLLISION-FOCUS', 'standard', 100, 50, 3.0, 'rainmaker', 1, 0, 1700000005000)`
				).run(longRegId);
			},
		});

		reader = new CrewLedgerReader({ configDirOverride: tempDir, idleCloseMs: 60_000 });

		// Even with limit=2 (where eff-old-reg is excluded from display rows), ws-old-reg-0001 and ws-long-reg-0001
		// MUST be present in withheldRegulatedWorkspaceHashes.
		const capped = reader.readSnapshot({ limit: 2 });
		expect(capped.withheldRegulatedWorkspaceHashes).toContain('ws-old-reg-0001');
		expect(capped.withheldRegulatedWorkspaceHashes).toContain('ws-long-reg-0001');

		// 129-char effort IDs are rejected rather than truncated to 128 chars, so longRegId's stat NEVER leaks.
		const full = reader.readSnapshot({ limit: 100 });
		expect(full.personaRunStats).toHaveLength(0);
		expect(JSON.stringify(full)).not.toContain('CLASSIFIED-PREFIX-COLLISION-FOCUS');
		expect(reader.isOpen()).toBe(true);
	});

	it('preserves stat slice_id when run_id is null, keys team/enclave authorization on exact raw IDs, and leaves zero WAL/SHM sidecars on closed WAL reads', () => {
		// 1. Closed WAL DB read MUST create zero -wal or -shm files in the source directory (open or after close)
		const db = new Database(ledgerPath);
		try {
			db.pragma('journal_mode = WAL');
			db.pragma('user_version = 12');
			db.exec(`
				CREATE TABLE teams (
					team_id TEXT PRIMARY KEY,
					display_name TEXT,
					compliance_posture TEXT,
					member_persona_ids_json TEXT,
					enclave_id TEXT,
					workspace_hash TEXT
				);
				CREATE TABLE efforts (
					effort_id TEXT PRIMARY KEY,
					title TEXT,
					domain TEXT,
					status TEXT,
					north_star TEXT,
					workspace_label TEXT,
					workspace_hash TEXT,
					team_id TEXT,
					enclave_id TEXT,
					compliance_posture TEXT,
					created_at_ms INTEGER,
					updated_at_ms INTEGER
				);
				CREATE TABLE runs (
					run_id TEXT PRIMARY KEY,
					effort_id TEXT,
					persona_id TEXT,
					harness_type TEXT,
					slice_id TEXT,
					status TEXT,
					started_at_ms INTEGER,
					workflow_mode TEXT
				);
				CREATE TABLE persona_run_stats (
					stat_id INTEGER PRIMARY KEY,
					effort_id TEXT,
					run_id TEXT,
					persona_id TEXT,
					harness_type TEXT,
					slice_id TEXT,
					current_focus TEXT,
					tokens_input INTEGER,
					tokens_output INTEGER,
					verified_value_vv REAL,
					accepted_by TEXT,
					gate_passed INTEGER,
					created_at_ms INTEGER
				);
			`);

			// Two distinct team IDs that normalize to the exact same safeCleanString ('team-alpha'):
			// commercial 'team-alpha' vs regulated 'team-alpha\u0007' (contains C0 control char stripped by safeCleanString)
			const regTeamId = 'team-alpha\u0007';
			db.prepare(
				`INSERT INTO teams VALUES (?, 'Commercial Alpha', 'commercial', '[]', NULL, 'ws-comm-01')`
			).run('team-alpha');
			db.prepare(
				`INSERT INTO teams VALUES (?, 'Secret Alpha', 'cmmc', '[]', 'enc-alpha\u0007', 'ws-sec-01')`
			).run(regTeamId);
			db.prepare(
				`INSERT INTO efforts VALUES ('eff-comm', 'Open Effort', 'core', 'active', 'Ship', 'Repo', 'ws-comm-01', 'team-alpha', NULL, 'commercial', 1700000001000, 1700000001000)`
			).run();
			db.prepare(
				`INSERT INTO efforts VALUES ('eff-reg', 'Classified Effort', 'defense', 'active', 'Secret', 'SecRepo', 'ws-sec-01', ?, 'enc-alpha\u0007', 'cmmc', 1700000002000, 1700000002000)`
			).run(regTeamId);
			// Stat with run_id = NULL and explicit s.slice_id = 'slice-direct-1' (when runs also has slice_id column)
			db.prepare(
				`INSERT INTO persona_run_stats VALUES (10, 'eff-comm', NULL, 'neckbeard', 'claude', 'slice-direct-1', 'Direct stat', 1000, 200, 4.5, 'rainmaker', 1, 1700000003000)`
			).run();
		} finally {
			db.close();
		}

		// Confirm closed WAL DB starts with only ledger.db
		expect(fs.readdirSync(tempDir).sort()).toEqual(['ledger.db']);

		reader = new CrewLedgerReader({ configDirOverride: tempDir, idleCloseMs: 60_000 });
		const commercial = reader.readSnapshot();
		expect(commercial.ledgerStatus).toBe('connected');
		// Commercial view sees ONLY eff-comm, never eff-reg (distinct raw team IDs did not collide!)
		expect(commercial.efforts.map((e) => e.effortId)).toEqual(['eff-comm']);
		expect(commercial.regulatedEffortsWithheldCount).toBe(1);
		// Stat with run_id = NULL preserved its explicit slice_id
		expect(commercial.personaRunStats).toHaveLength(1);
		expect(commercial.personaRunStats[0].sliceId).toBe('slice-direct-1');

		// Enclave query for display-normalized 'enc-alpha' MUST NOT match raw 'enc-alpha\u0007'
		const wrongEnclave = reader.readSnapshot({ enclaveId: 'enc-alpha' });
		expect(wrongEnclave.efforts).toHaveLength(0);

		// Zero sidecars created in source directory while open AND after close
		expect(fs.readdirSync(tempDir).sort()).toEqual(['ledger.db']);
		reader.close();
		expect(fs.readdirSync(tempDir).sort()).toEqual(['ledger.db']);
	});

	it('enforces raw enclave authorization, filters withheld workspaces from harness_sessions_cache without regulated teams, and applies effort limit after compartment filtering', () => {
		seedCrewLedgerDb(ledgerPath, {
			userVersion: 5,
			openDb: (p) => new Database(p),
			extraDdl: `
				DROP TABLE harness_sessions_cache;
				CREATE TABLE harness_sessions_cache (
					session_key TEXT PRIMARY KEY,
					harness_type TEXT,
					workspace_label TEXT,
					workspace_hash TEXT,
					attributed_personas_json TEXT,
					tokens_input INTEGER,
					tokens_output INTEGER,
					cost_usd REAL,
					effort_id TEXT,
					updated_at_ms INTEGER
				);
			`,
			seed: (db) => {
				db.prepare(
					`INSERT INTO teams (team_id, display_name, compliance_posture, member_persona_ids_json, enclave_id, workspace_hash) VALUES ('team-comm', 'Commercial', 'commercial', '["neckbeard"]', NULL, 'ws-comm-00000001')`
				).run();
				const insEffort = db.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, north_star, workspace_label, workspace_hash, team_id, enclave_id, compliance_posture, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				);
				insEffort.run(
					'eff-ctrl-enc',
					'Hidden Ctrl Enclave',
					'sec',
					'active',
					'Classified',
					'SecretWs',
					'ws-reg-000000002',
					null,
					'\u0007',
					'commercial',
					1700000020000,
					1700000020000
				);
				insEffort.run(
					'eff-comm-old',
					'Older Commercial Effort',
					'core',
					'active',
					'Ship',
					'OpenWs',
					'ws-comm-00000001',
					'team-comm',
					null,
					'commercial',
					1700000010000,
					1700000010000
				);
				const insStat = db.prepare(
					`INSERT INTO persona_run_stats (stat_id, effort_id, run_id, persona_id, harness_type, current_focus, tokens_input, tokens_output, verified_value_vv, accepted_by, gate_passed, created_at_ms)
					 VALUES (?, ?, NULL, ?, 'claude', ?, ?, ?, ?, 'rainmaker', 1, ?)`
				);
				insStat.run(1, 'eff-ctrl-enc', 'edgelord', 'Secret stat', 5000, 500, 9.0, 1700000021000);
				insStat.run(
					2,
					'eff-comm-old',
					'neckbeard',
					'Commercial stat',
					1000,
					200,
					4.0,
					1700000011000
				);
				db.prepare(
					`INSERT INTO harness_sessions_cache VALUES ('sess-reg-ws', 'claude', 'SecretWs', 'ws-reg-000000002', '["edgelord"]', 9999, 1111, 1.5, NULL, 1700000022000)`
				).run();
				db.prepare(
					`INSERT INTO harness_sessions_cache VALUES ('sess-comm-ws', 'claude', 'OpenWs', 'ws-comm-00000001', '["neckbeard"]', 1200, 300, 0.2, NULL, 1700000012000)`
				).run();
			},
		});

		reader = new CrewLedgerReader({ configDirOverride: tempDir });
		const snap = reader.readSnapshot({ limit: 1 });
		expect(snap.ledgerStatus).toBe('connected');
		// Control-char enclave_id effort is withheld, and limit: 1 returns the older commercial effort
		expect(snap.efforts.map((e) => e.effortId)).toEqual(['eff-comm-old']);
		expect(snap.regulatedEffortsWithheldCount).toBe(1);
		expect(snap.withheldRegulatedWorkspaceHashes).toContain('ws-reg-000000002');
		// Linked commercial stat passes allowedEffortIds and is not starved by the newer regulated stat
		expect(snap.personaRunStats.map((s) => s.statId)).toEqual([2]);
		// Cached session on regulated workspace is excluded even with zero regulated teams
		expect(snap.harnessSessionsCache.map((s) => s.sessionKey)).toEqual(['sess-comm-ws']);
	});

	describe('WAL contention, EXCLUSIVE lock degradation, and symlinked sidecar rejection', () => {
		function openWalWriter(dbPath: string): Database.Database {
			const db = seedCrewLedgerDb(dbPath, {
				journalMode: 'WAL',
				userVersion: 6,
				keepOpen: true,
				openDb: (p) => new Database(p),
			}) as Database.Database;
			db.pragma('wal_autocheckpoint = 0');
			return db;
		}

		it('reads committed WAL state concurrently during an active writer transaction with zero mutations or sidecar unlinks', () => {
			const configDir = path.join(tempDir, 'crew-wal-concurrent');
			const dbPath = path.join(configDir, 'ledger.db');
			const writerDb = openWalWriter(dbPath);
			const now = 1_750_000_000_000;

			writerDb
				.prepare(
					`INSERT INTO efforts (
						effort_id, title, domain, status, north_star, workspace_label,
						workspace_root_canonical, verified_value_vv, created_at_ms, updated_at_ms
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.run(
					'eff-wal-1',
					'Committed Effort',
					'platform',
					'active',
					'Zero data loss',
					'maestro-app',
					'/Users/secret/maestro-app',
					22.5,
					now - 10_000,
					now - 5_000
				);

			writerDb.exec('BEGIN IMMEDIATE');
			writerDb
				.prepare(
					`INSERT INTO efforts (
						effort_id, title, domain, status, north_star, workspace_label,
						workspace_root_canonical, verified_value_vv, created_at_ms, updated_at_ms
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.run(
					'eff-wal-uncommitted',
					'Uncommitted Writer Row',
					'platform',
					'active',
					'In flight',
					'maestro-app',
					'/Users/secret/maestro-app',
					99.0,
					now,
					now
				);

			const walPath = `${dbPath}-wal`;
			const shmPath = `${dbPath}-shm`;
			expect(fs.existsSync(walPath)).toBe(true);
			expect(fs.existsSync(shmPath)).toBe(true);
			const ledgerShaBefore = sha256File(dbPath);
			const walSizeBefore = fs.statSync(walPath).size;

			const concurrentReader = new CrewLedgerReader({ configDirOverride: configDir });
			try {
				const snapshot = concurrentReader.readSnapshot();
				expect(snapshot.ledgerStatus).toBe('connected');
				expect(snapshot.efforts.map((e) => e.effortId)).toEqual(['eff-wal-1']);

				const internalDb = (concurrentReader as unknown as { db: Database.Database | null }).db;
				expect(internalDb).not.toBeNull();
				expect(internalDb!.readonly).toBe(true);
				expect(internalDb!.pragma('query_only', { simple: true })).toBe(1);
				expect(() =>
					internalDb!.exec(
						"INSERT INTO efforts (effort_id, title) VALUES ('illegal-write', 'Must fail')"
					)
				).toThrow();

				expect(sha256File(dbPath)).toBe(ledgerShaBefore);
				expect(fs.existsSync(walPath)).toBe(true);
				expect(fs.existsSync(shmPath)).toBe(true);
				expect(fs.statSync(walPath).size).toBe(walSizeBefore);
			} finally {
				concurrentReader.close();
				writerDb.exec('ROLLBACK');
				writerDb.close();
			}
		});

		it('degrades gracefully to SQLITE_BUSY without throwing when a rollback-mode writer holds EXCLUSIVE lock', () => {
			const configDir = path.join(tempDir, 'crew-rollback-busy');
			const dbPath = path.join(configDir, 'ledger.db');
			const writerDb = openWalWriter(dbPath);
			writerDb.pragma('journal_mode = DELETE');
			const now = 1_750_000_000_000;

			writerDb
				.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, workspace_label, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.run('eff-rb-1', 'Locked Rollback Effort', 'core', 'active', 'repo', now, now);

			writerDb.pragma('locking_mode = EXCLUSIVE');
			writerDb.exec('BEGIN EXCLUSIVE');
			writerDb
				.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, workspace_label, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.run('eff-rb-2', 'Exclusive Rollback Write', 'core', 'active', 'repo', now + 1, now + 1);
			const ledgerShaBefore = sha256File(dbPath);

			const busyReader = new CrewLedgerReader({ configDirOverride: configDir });
			try {
				const snapshot = busyReader.readSnapshot();
				expect(snapshot.ledgerStatus).toBe('busy');
				expect(snapshot.efforts).toEqual([]);
				expect(sha256File(dbPath)).toBe(ledgerShaBefore);
			} finally {
				busyReader.close();
				writerDb.exec('ROLLBACK');
				writerDb.close();
			}
		});

		it('handles an EXCLUSIVE WAL writer without throwing, mutating source files, or leaking uncommitted rows', () => {
			const configDir = path.join(tempDir, 'crew-wal-busy');
			const dbPath = path.join(configDir, 'ledger.db');
			const writerDb = openWalWriter(dbPath);
			const now = 1_750_000_000_000;

			writerDb
				.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, workspace_label, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.run('eff-lock-1', 'Locked Effort', 'core', 'active', 'repo', now, now);

			writerDb.pragma('locking_mode = EXCLUSIVE');
			writerDb.exec('BEGIN EXCLUSIVE');
			writerDb
				.prepare(
					`INSERT INTO efforts (effort_id, title, domain, status, workspace_label, created_at_ms, updated_at_ms)
					 VALUES (?, ?, ?, ?, ?, ?, ?)`
				)
				.run('eff-lock-2', 'Exclusive WAL Write', 'core', 'active', 'repo', now + 1, now + 1);
			const walPath = `${dbPath}-wal`;
			const shmPath = `${dbPath}-shm`;
			const hadWal = fs.existsSync(walPath);
			const hadShm = fs.existsSync(shmPath);
			const ledgerShaBefore = sha256File(dbPath);

			const busyReader = new CrewLedgerReader({ configDirOverride: configDir });
			try {
				const snapshot = busyReader.readSnapshot();
				if (process.platform === 'darwin') {
					expect(snapshot.ledgerStatus).toBe('busy');
					expect(snapshot.efforts).toEqual([]);
				} else {
					// On Linux/Windows, CodeRabbit I2 avoids probing source WAL DBs with SQLite
					// so closed producers never get sidecars recreated; snapshot reads either
					// report busy or return only committed rows without touching source files.
					expect(['busy', 'connected']).toContain(snapshot.ledgerStatus);
					expect(snapshot.efforts.map((e) => e.effortId)).not.toContain('eff-lock-2');
				}
				expect(sha256File(dbPath)).toBe(ledgerShaBefore);
				if (hadWal) expect(fs.existsSync(walPath)).toBe(true);
				if (hadShm) expect(fs.existsSync(shmPath)).toBe(true);
			} finally {
				busyReader.close();
				writerDb.exec('ROLLBACK');
				writerDb.close();
			}
		});

		it('rejects symlinked -wal sidecars before opening SQLite', () => {
			const configDir = path.join(tempDir, 'crew-wal-symlink');
			const dbPath = path.join(configDir, 'ledger.db');
			const secretTarget = path.join(tempDir, 'outside-secret.txt');
			fs.writeFileSync(secretTarget, 'TOP_SECRET_OUTSIDE_FILE');

			const db = openWalWriter(dbPath);
			db.close();

			const walPath = `${dbPath}-wal`;
			if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
			if (!tryCreateSymlink(secretTarget, walPath)) return;

			const symReader = new CrewLedgerReader({ configDirOverride: configDir });
			try {
				const snapshot = symReader.readSnapshot();
				expect(snapshot.ledgerStatus).toBe('unsafe-path');
				expect(symReader.isOpen()).toBe(false);
				expect(fs.readFileSync(secretTarget, 'utf8')).toBe('TOP_SECRET_OUTSIDE_FILE');
			} finally {
				symReader.close();
			}
		});
	});
});
