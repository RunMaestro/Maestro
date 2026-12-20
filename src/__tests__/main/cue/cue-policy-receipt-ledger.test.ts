import { nodeSqliteBetterSqlite3Mock } from '../../helpers/nodeSqlite';
import { vi, afterEach, beforeEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
vi.mock('better-sqlite3', () => nodeSqliteBetterSqlite3Mock());
vi.mock('../../../main/utils/sentry', () => ({ captureException() {} }));

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fakeAnchor } from '../../helpers/mockAnchor';
import { receiptWorkerFixture } from '../../helpers/receiptWorkerFixture';
import { noAnchor } from '../../../main/utils/keyring-anchor';
import {
	CUE_POLICY_AUDIT_KEY_PREFIX,
	CUE_POLICY_WAIVER_KEY_PREFIX,
	CuePolicyError,
	CuePolicyReceiptLedger,
} from '../../../main/cue/policy/cue-policy-receipt-ledger';
import { CuePolicyReceiptStore } from '../../../main/cue/policy/cue-policy-receipt-store';
import {
	CUE_RECEIPT_GUARDED_TABLES,
	cuePhysicalTable,
	installCueReceiptReaderFloor,
	registerCueReceiptReader,
} from '../../../main/cue/cue-receipt-schema';
import * as cueDb from '../../../main/cue/cue-db';
import { CueReceiptLedger } from '../../../main/cue/cue-receipt-ledger';
import type { CueWaiverRecord } from '../../../shared/cue/policy-contracts';

function makeWaiver(id: string, overrides: Partial<CueWaiverRecord> = {}): CueWaiverRecord {
	return {
		waiverId: id,
		receiptId: `wr_${id}`,
		policyId: 'cue.risk.shell-untrusted-payload',
		tier: 2,
		scope: 'subscription',
		subscriptionName: 'pr-triage',
		managedPolicyRevision: null,
		actorSurface: 'desktop-ui',
		reason: 'Approved shell triage',
		confirmPhraseVerified: false,
		anchorKind: 'keyring',
		createdAt: 1_700_000_000_000,
		expiresAt: null,
		remainingUses: null,
		revokedAt: null,
		...overrides,
	};
}

let dir: string;
let policyDir: string;
let cueDbFile: string;

beforeEach(() => {
	vi.clearAllMocks();
	fs.mkdirSync('.maestro/scratch', { recursive: true });
	dir = fs.mkdtempSync(path.resolve('.maestro/scratch/cue-policy-ledger-'));
	policyDir = path.join(dir, 'policy-receipts');
	cueDbFile = path.join(dir, 'cue.db');
});

afterEach(() => {
	vi.restoreAllMocks();
	cueDb.closeCueDb();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('CuePolicyReceiptLedger core storage, prefix listing, and audit hash chain', () => {
	it('stores waivers and hash-chained audit events with native listByPrefix pagination', () => {
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			cueDbPath: cueDbFile,
			keyringAnchor: anchor,
		});

		const info = ledger.anchorInfo();
		expect(info.anchorKind).toBe('keyring');
		expect(info.allowsTier3).toBe(true);
		expect(info.keyFingerprint).toMatch(/^[0-9a-f]{64}$/);

		// Write 5 waivers (idempotent on duplicate exact put, rejects divergent put).
		for (let i = 1; i <= 5; i++) {
			const w = makeWaiver(`w-0${i}`, { createdAt: 1_700_000_000_000 + i * 1000 });
			expect(ledger.putWaiver(w)).toEqual(w);
		}
		expect(ledger.putWaiver(makeWaiver('w-01', { createdAt: 1_700_000_001_000 }))).toEqual(
			makeWaiver('w-01', { createdAt: 1_700_000_001_000 })
		);
		expect(() => ledger.putWaiver(makeWaiver('w-01', { reason: 'Divergent payload' }))).toThrow(
			CuePolicyError
		);

		// Paginate waivers via native listByPrefix (ascending).
		const page1 = ledger.listByPrefix(CUE_POLICY_WAIVER_KEY_PREFIX, { limit: 2 });
		expect(page1.items.map((item) => item.key)).toEqual([
			'cue-policy:waiver:w-01',
			'cue-policy:waiver:w-02',
		]);
		expect(page1.nextCursor).toBe('cue-policy:waiver:w-02');

		const page2 = ledger.listByPrefix(CUE_POLICY_WAIVER_KEY_PREFIX, {
			limit: 2,
			cursor: page1.nextCursor!,
		});
		expect(page2.items.map((item) => item.key)).toEqual([
			'cue-policy:waiver:w-03',
			'cue-policy:waiver:w-04',
		]);
		expect(page2.nextCursor).toBe('cue-policy:waiver:w-04');

		const page3 = ledger.listByPrefix(CUE_POLICY_WAIVER_KEY_PREFIX, {
			limit: 2,
			cursor: page2.nextCursor!,
		});
		expect(page3.items.map((item) => item.key)).toEqual(['cue-policy:waiver:w-05']);
		expect(page3.nextCursor).toBeNull();

		// Hash-chained audit events.
		const a1 = ledger.appendAudit({
			kind: 'waiver_granted',
			policyId: 'cue.risk.shell-untrusted-payload',
			tier: 2,
			chokePoint: 'config-save',
			actorSurface: 'desktop-ui',
			waiverId: 'w-01',
			managedPolicyRevision: null,
			details: { scope: 'subscription' },
		});
		const a2 = ledger.appendAudit({
			kind: 'waiver_revoked',
			policyId: 'cue.risk.shell-untrusted-payload',
			tier: 2,
			chokePoint: 'config-save',
			actorSurface: 'cli-ws',
			waiverId: 'w-01',
			managedPolicyRevision: null,
			details: { revokedBy: 'cli-ws' },
		});
		expect(a1.seq).toBe(1);
		expect(a1.prevHash).toBe('0'.repeat(64));
		expect(a2.seq).toBe(2);
		expect(a2.prevHash).not.toBe(a1.prevHash);
		expect(a2.prevHash).toMatch(/^[0-9a-f]{64}$/);

		// Reverse prefix scan returns newest audit first.
		const auditDesc = ledger.listByPrefix(CUE_POLICY_AUDIT_KEY_PREFIX, {
			limit: 10,
			reverse: true,
		});
		expect(auditDesc.items).toHaveLength(2);
		expect(JSON.parse(auditDesc.items[0].value).seq).toBe(2);
		expect(JSON.parse(auditDesc.items[1].value).seq).toBe(1);

		const report = ledger.verifyIntegrity();
		expect(report).toMatchObject({
			ok: true,
			anchorKind: 'keyring',
			auditHeadSeq: 2,
			waiverCount: 5,
			auditCount: 2,
		});
	});

	it('enforces the 64 KB per-entry payload cap and supports CAS updates', () => {
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: anchor,
		});

		const oversized = makeWaiver('big', { reason: 'x'.repeat(70 * 1024) });
		expect(() => ledger.putWaiver(oversized)).toThrow(/65536 byte limit/);

		const w = makeWaiver('cas-1', { remainingUses: 1, scope: 'once' });
		ledger.putWaiver(w);
		const consumed = ledger.casWaiver('cas-1', w, { ...w, remainingUses: 0 });
		expect(consumed?.remainingUses).toBe(0);
		expect(() => ledger.casWaiver('cas-1', w, { ...w, remainingUses: 0 })).toThrow(
			expect.objectContaining({ code: 'CUE_ESCALATION_CONFLICT' })
		);
	});

	it('detects SQLite rollback and entry tampering via Merkle + HMAC verification', () => {
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: anchor,
		});

		ledger.putWaiver(makeWaiver('w-1'));
		const dbFile = path.join(policyDir, 'policy-receipts.sqlite');
		const snapshot = fs.readFileSync(dbFile);

		ledger.putWaiver(makeWaiver('w-2'));
		fs.writeFileSync(dbFile, snapshot);

		expect(() => ledger.getWaiver('w-1')).toThrow(
			expect.objectContaining({ code: 'CUE_SAFETY_FLOOR_VIOLATION' })
		);
	});
});

describe('INV-CUE-POL-06 anchor.meta.json anti-downgrade sentinel', () => {
	it.each(['keyring', 'managed-host'] as const)(
		'preserves the intended %s binding across failed initialization and another opener',
		(kind) => {
			const anchor = fakeAnchor({ value: null });
			vi.spyOn(anchor, 'write').mockImplementationOnce(() => {});
			const options =
				kind === 'keyring' ? { keyringAnchor: anchor } : { managedHostAnchor: anchor };
			const desktop = new CuePolicyReceiptLedger({ baseDir: policyDir, ...options });
			expect(() => desktop.anchorInfo()).toThrow(
				expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
			);
			const intentPath = path.join(policyDir, 'anchor.intent.json');
			const originalIntent = fs.readFileSync(intentPath, 'utf8');
			expect(JSON.parse(originalIntent)).toEqual({
				version: 1,
				anchorKind: kind,
				createdAt: expect.any(Number),
			});

			const override = path.join(dir, 'override.key');
			for (const fallback of [{ allowLocalFileFallback: true }, { policyKeyFilePath: override }]) {
				const headless = new CuePolicyReceiptLedger({
					baseDir: policyDir,
					keyringAnchor: noAnchor(),
					...fallback,
				});
				expect(() => headless.anchorInfo()).toThrow(
					expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
				);
			}
			expect(fs.existsSync(override)).toBe(false);
			expect(fs.existsSync(path.join(policyDir, 'cue-policy-anchor.key'))).toBe(false);
			expect(fs.existsSync(path.join(policyDir, 'anchor.meta.json'))).toBe(false);
			expect(fs.existsSync(path.join(policyDir, 'policy-receipts.sqlite'))).toBe(false);

			const retry = new CuePolicyReceiptLedger({ baseDir: policyDir, ...options });
			expect(retry.anchorInfo()).toMatchObject({ anchorKind: kind, allowsTier3: true });
			expect(retry.verifyIntegrity()).toMatchObject({ ok: true });
			expect(fs.readFileSync(intentPath, 'utf8')).toBe(originalIntent);
		}
	);

	it.each(['{', 'null', '{"version":1,"anchorKind":"unknown","createdAt":0}'])(
		'refuses corrupt initialization intent before writing an anchor: %s',
		(content) => {
			fs.mkdirSync(policyDir, { recursive: true });
			fs.writeFileSync(path.join(policyDir, 'anchor.intent.json'), content);
			const anchor = fakeAnchor({ value: null });
			const write = vi.spyOn(anchor, 'write');
			const ledger = new CuePolicyReceiptLedger({ baseDir: policyDir, keyringAnchor: anchor });

			expect(() => ledger.anchorInfo()).toThrow(
				expect.objectContaining({ code: 'CUE_SAFETY_FLOOR_VIOLATION' })
			);
			expect(write).not.toHaveBeenCalled();
		}
	);

	it('refuses initialized metadata that conflicts with the reserved anchor kind', () => {
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({ baseDir: policyDir, keyringAnchor: anchor });
		ledger.anchorInfo();
		fs.writeFileSync(
			path.join(policyDir, 'anchor.intent.json'),
			JSON.stringify({ version: 1, anchorKind: 'local-file', createdAt: 0 })
		);
		const write = vi.spyOn(anchor, 'write');

		expect(() => ledger.anchorInfo()).toThrow(
			expect.objectContaining({ code: 'CUE_SAFETY_FLOOR_VIOLATION' })
		);
		expect(write).not.toHaveBeenCalled();
	});

	it.each(['missing', 'different'] as const)(
		'does not publish initialization metadata when the initial checkpoint readback is %s',
		(mode) => {
			const holder: Parameters<typeof fakeAnchor>[0] = { value: null };
			const anchor = fakeAnchor(holder);
			vi.spyOn(anchor, 'write').mockImplementationOnce((initial) => {
				holder.value = mode === 'missing' ? null : { ...initial, epoch: initial.epoch + 1 };
			});
			const ledger = new CuePolicyReceiptLedger({
				baseDir: policyDir,
				keyringAnchor: anchor,
			});

			expect(() => ledger.anchorInfo()).toThrow(
				expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
			);
			expect(fs.existsSync(path.join(policyDir, 'anchor.meta.json'))).toBe(false);
			expect(fs.existsSync(path.join(policyDir, 'policy-receipts.sqlite'))).toBe(false);

			if (mode === 'missing') {
				// A failed first write must not prevent a later healthy attempt.
				expect(ledger.anchorInfo()).toMatchObject({ anchorKind: 'keyring' });
				expect(ledger.verifyIntegrity()).toMatchObject({ ok: true });
			}
		}
	);

	it.each([false, true])(
		'does not recreate a missing checkpoint (database missing: %s)',
		(missing) => {
			const holder: Parameters<typeof fakeAnchor>[0] = { value: null };
			const anchor = fakeAnchor(holder);
			const ledger = new CuePolicyReceiptLedger({
				baseDir: policyDir,
				keyringAnchor: anchor,
			});
			ledger.anchorInfo();
			const metaPath = path.join(policyDir, 'anchor.meta.json');
			const originalMeta = fs.readFileSync(metaPath, 'utf8');
			if (missing) fs.unlinkSync(path.join(policyDir, 'policy-receipts.sqlite'));
			holder.value = null;
			const write = vi.spyOn(anchor, 'write');

			expect(() => ledger.anchorInfo()).toThrow(
				expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
			);
			expect(write).not.toHaveBeenCalled();
			expect(fs.readFileSync(metaPath, 'utf8')).toBe(originalMeta);
		}
	);

	it('refuses silent keyring -> local-file downgrade when headless process opens Desktop dataDir', () => {
		const keyring = fakeAnchor({ value: null });
		const desktopLedger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: keyring,
		});
		desktopLedger.putWaiver(makeWaiver('w-desktop'));

		// Headless process without keyring tries to open the exact same baseDir.
		const headlessLedger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: noAnchor(),
			allowLocalFileFallback: true,
		});
		expect(() => headlessLedger.anchorInfo()).toThrow(
			expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
		);
		expect(() => headlessLedger.getWaiver('w-desktop')).toThrow(
			expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
		);
	});

	it('allows local-file fallback on fresh headless dir (Tier 1-2 only) and Tier 3 with explicit --policy-key-file or managed-host', () => {
		const headlessDir = path.join(dir, 'headless-default');
		const localLedger = new CuePolicyReceiptLedger({
			baseDir: headlessDir,
			keyringAnchor: noAnchor(),
			allowLocalFileFallback: true,
		});
		expect(localLedger.anchorInfo()).toMatchObject({
			anchorKind: 'local-file',
			allowsTier3: false,
			explicitPolicyKeyFile: false,
		});

		const keyFileDir = path.join(dir, 'headless-keyfile');
		const explicitKeyFile = path.join(dir, 'custom-policy.key');
		const keyFileLedger = new CuePolicyReceiptLedger({
			baseDir: keyFileDir,
			keyringAnchor: noAnchor(),
			policyKeyFilePath: explicitKeyFile,
		});
		expect(keyFileLedger.anchorInfo()).toMatchObject({
			anchorKind: 'local-file',
			allowsTier3: true,
			explicitPolicyKeyFile: true,
		});

		const managedDir = path.join(dir, 'managed-host');
		const managedAnchor = fakeAnchor({ value: null });
		const managedLedger = new CuePolicyReceiptLedger({
			baseDir: managedDir,
			keyringAnchor: noAnchor(),
			managedHostAnchor: managedAnchor,
		});
		expect(managedLedger.anchorInfo()).toMatchObject({
			anchorKind: 'managed-host',
			allowsTier3: true,
		});
	});
});

describe('PM-02 cuePhysicalTable DDL/DML and plugin-free / plugin-enabled boot order', () => {
	it('includes cue_policy_waivers in CUE_RECEIPT_GUARDED_TABLES and upgrades cleanly on plugin-free DB', () => {
		expect(CUE_RECEIPT_GUARDED_TABLES).toContain('cue_policy_waivers');

		// Plugin-free install: initCueDb() registers reader + creates all 4 physical tables.
		cueDb.initCueDb(undefined, cueDbFile);

		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			cueDbPath: cueDbFile,
			keyringAnchor: anchor,
		});

		// Install reader floor idempotently twice on a plugin-free DB.
		expect(() => ledger.installReaderFloor()).not.toThrow();
		expect(() => ledger.installReaderFloor()).not.toThrow();

		const db = cueDb.getCueDbHandle()!;
		expect(cuePhysicalTable(db, 'cue_policy_waivers')).toBe('cue_policy_waivers_receipt_v1');

		// Re-running schema ensure + physical DML never attempts DDL/DML on the VIEW.
		expect(() => cueDb.ensureCuePolicyWaiversSchema(db)).not.toThrow();
		const w = makeWaiver('view-safe-1');
		expect(() => cueDb.upsertCuePolicyWaiverRow(w, db)).not.toThrow();
		expect(cueDb.getCuePolicyWaiverRow('view-safe-1', db)).toEqual(w);
		expect(cueDb.listCuePolicyWaiverRows({ activeOnly: true }, db)).toEqual([w]);
		expect(() => cueDb.deleteCuePolicyWaiverRow('view-safe-1', db)).not.toThrow();
		expect(cueDb.getCuePolicyWaiverRow('view-safe-1', db)).toBeNull();

		// Unregistered external reader fails on guarded view SELECT.
		const unregistered = new Database(cueDbFile);
		try {
			expect(() => unregistered.prepare('SELECT * FROM cue_policy_waivers').all()).toThrow(
				/no such function/
			);
		} finally {
			unregistered.close();
		}

		// Re-opening via initCueDb() after floor install also succeeds cleanly.
		cueDb.closeCueDb();
		expect(() => cueDb.initCueDb(undefined, cueDbFile)).not.toThrow();
		expect(cueDb.listCuePolicyWaiverRows({}, cueDb.getCueDbHandle()!)).toEqual([]);
	});

	it('coexists idempotently with plugin-enabled CueReceiptLedger cutover', () => {
		cueDb.initCueDb(undefined, cueDbFile);

		const pluginAnchor = fakeAnchor({ value: null });
		const pluginLedger = new CueReceiptLedger(
			path.join(dir, 'plugin-receipts'),
			cueDbFile,
			pluginAnchor
		);
		pluginLedger.prepare('com.example.plugin', {
			rows: [],
			coverage: 'retained-authenticated-only',
		});

		const policyAnchor = fakeAnchor({ value: null });
		const policyLedger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			cueDbPath: cueDbFile,
			keyringAnchor: policyAnchor,
		});
		expect(() => policyLedger.installReaderFloor()).not.toThrow();

		const db = cueDb.getCueDbHandle()!;
		registerCueReceiptReader(db);
		expect(() => installCueReceiptReaderFloor(db)).not.toThrow();
		expect(cuePhysicalTable(db, 'cue_policy_waivers')).toBe('cue_policy_waivers_receipt_v1');
		expect(cuePhysicalTable(db, 'cue_plugin_receipts')).toBe('cue_plugin_receipts_receipt_v1');
	});

	it('allows first-time plugin CueReceiptLedger cutover AFTER policy floor ran on a plugin-free DB', () => {
		cueDb.initCueDb(undefined, cueDbFile);

		const policyAnchor = fakeAnchor({ value: null });
		const policyLedger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			cueDbPath: cueDbFile,
			keyringAnchor: policyAnchor,
		});
		expect(() => policyLedger.installReaderFloor()).not.toThrow();

		const db = cueDb.getCueDbHandle()!;
		expect(cuePhysicalTable(db, 'cue_policy_waivers')).toBe('cue_policy_waivers_receipt_v1');
		expect(cuePhysicalTable(db, 'cue_event_queue')).toBe('cue_event_queue_receipt_v1');

		// Later, the user installs their first plugin: CueReceiptLedger initializes and prepares cleanly.
		const pluginAnchor = fakeAnchor({ value: null });
		const pluginLedger = new CueReceiptLedger(
			path.join(dir, 'plugin-receipts-later'),
			cueDbFile,
			pluginAnchor
		);
		expect(() =>
			pluginLedger.prepare('com.example.late-plugin', {
				rows: [],
				coverage: 'retained-authenticated-only',
			})
		).not.toThrow();
		expect(cuePhysicalTable(db, 'cue_plugin_receipts')).toBe('cue_plugin_receipts_receipt_v1');
		expect(cuePhysicalTable(db, 'cue_policy_waivers')).toBe('cue_policy_waivers_receipt_v1');
	});

	it('persists and migrates additive policy_receipt_id and policy_id columns on cue_events', () => {
		// Create a legacy cue_events table without policy_receipt_id / policy_id.
		const raw = new Database(cueDbFile);
		raw.exec(`
			CREATE TABLE cue_events (
				id TEXT PRIMARY KEY,
				type TEXT NOT NULL,
				trigger_name TEXT NOT NULL,
				session_id TEXT NOT NULL,
				subscription_name TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				completed_at INTEGER,
				payload TEXT
			);
		`);
		raw.close();

		cueDb.initCueDb(undefined, cueDbFile);
		cueDb.recordCueEvent({
			id: 'evt-pol-1',
			type: 'github.pull_request',
			triggerName: 'pr-triage',
			sessionId: 'sess-1',
			subscriptionName: 'pr-triage',
			status: 'blocked_policy',
			policyReceiptId: 'pr_abc123',
			policyId: 'cue.critical.unattended-full-access',
		});

		const events = cueDb.getRecentCueEvents(10);
		expect(events).toHaveLength(1);
		expect(events[0].policyReceiptId).toBe('pr_abc123');
		expect(events[0].policyId).toBe('cue.critical.unattended-full-access');

		cueDb.updateCueEventStatus('evt-pol-1', 'completed', null, {
			errorMessage: null,
			exitCode: 0,
			outputExcerpt: 'Done',
			fullOutput: 'Done',
			policyReceiptId: 'wr_override999',
			policyId: 'cue.critical.unattended-full-access',
		});
		const updated = cueDb.getRecentCueEvents(10);
		expect(updated[0].policyReceiptId).toBe('wr_override999');
	});
});

describe('CuePolicyReceiptStore real worker-thread transport', () => {
	let workerDir: string;
	let scriptPath: string;

	beforeAll(async () => {
		fs.mkdirSync('.maestro/scratch', { recursive: true });
		workerDir = fs.mkdtempSync(path.resolve('.maestro/scratch/cue-policy-worker-'));
		scriptPath = await receiptWorkerFixture(
			workerDir,
			'src/main/cue/policy/cue-policy-receipt-worker.ts'
		);
	});

	afterAll(() => {
		fs.rmSync(workerDir, { recursive: true, force: true });
	});

	it('round-trips waivers, prefix scans, audit chain, and reader floor across worker restarts', async () => {
		cueDb.initCueDb(undefined, cueDbFile);

		const store1 = new CuePolicyReceiptStore({
			baseDir: path.join(dir, 'worker-policy-receipts'),
			cueDbPath: cueDbFile,
			scriptPath,
		});
		try {
			const info = await store1.anchorInfo();
			expect(info.anchorKind).toBe('keyring');
			expect(info.allowsTier3).toBe(true);

			await store1.installReaderFloor();
			const w = makeWaiver('worker-w1');
			await store1.putWaiver(w);
			await store1.appendAudit({
				kind: 'waiver_granted',
				policyId: w.policyId,
				tier: w.tier,
				chokePoint: 'config-save',
				actorSurface: 'desktop-ui',
				waiverId: w.waiverId,
				managedPolicyRevision: null,
				details: { scope: w.scope },
			});
		} finally {
			await store1.dispose();
		}

		const store2 = new CuePolicyReceiptStore({
			baseDir: path.join(dir, 'worker-policy-receipts'),
			cueDbPath: cueDbFile,
			scriptPath,
		});
		try {
			expect(await store2.getWaiver('worker-w1')).toEqual(makeWaiver('worker-w1'));
			const listed = await store2.listByPrefix(CUE_POLICY_WAIVER_KEY_PREFIX, { limit: 10 });
			expect(listed.items).toHaveLength(1);
			const integrity = await store2.verifyIntegrity();
			expect(integrity.ok).toBe(true);
			expect(integrity.waiverCount).toBe(1);
			expect(integrity.auditCount).toBe(1);
		} finally {
			await store2.dispose();
		}
	});
});

describe('Full ledger integrity, POSIX key permissions, and atomic anchor sentinel', () => {
	it('verifyIntegrity() detects corruption of an ordinary waiver row outside metadata buckets', () => {
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: anchor,
		});

		ledger.putWaiver(makeWaiver('waiver-corrupt-1'));
		expect(ledger.verifyIntegrity().ok).toBe(true);

		// Directly tamper with the waiver payload in policy-receipts.sqlite while keeping row count identical.
		const rawDb = new Database(path.join(policyDir, 'policy-receipts.sqlite'));
		try {
			const row = rawDb
				.prepare('SELECT key, value FROM entries WHERE key = ?')
				.get(`${CUE_POLICY_WAIVER_KEY_PREFIX}waiver-corrupt-1`) as { key: string; value: string };
			const tampered = JSON.parse(row.value) as Record<string, unknown>;
			tampered.reason = 'Tampered without updating HMAC or Merkle tree';
			rawDb
				.prepare('UPDATE entries SET value = ? WHERE key = ?')
				.run(JSON.stringify(tampered), row.key);
		} finally {
			rawDb.close();
		}

		// A fresh ledger instance MUST fail verifyIntegrity() on the corrupted waiver row.
		const verifyLedger = new CuePolicyReceiptLedger({
			baseDir: policyDir,
			keyringAnchor: anchor,
		});
		expect(() => verifyLedger.verifyIntegrity()).toThrow(
			expect.objectContaining({ code: 'CUE_SAFETY_FLOOR_VIOLATION' })
		);
	});

	it('rejects an existing POSIX local anchor key file with group/other permissions (0644) before reading', () => {
		if (process.platform === 'win32') return;
		const keyFile = path.join(dir, 'weak-policy.key');
		const ledgerDir = path.join(dir, 'weak-key-ledger');

		// First initialize cleanly (writes 0600 key file).
		const initLedger = new CuePolicyReceiptLedger({
			baseDir: ledgerDir,
			keyringAnchor: noAnchor(),
			policyKeyFilePath: keyFile,
		});
		expect(initLedger.anchorInfo().allowsTier3).toBe(true);

		// Loosen permissions to 0644 -> subsequent open MUST fail closed.
		fs.chmodSync(keyFile, 0o644);
		const reopened = new CuePolicyReceiptLedger({
			baseDir: ledgerDir,
			keyringAnchor: noAnchor(),
			policyKeyFilePath: keyFile,
		});
		expect(() => reopened.anchorInfo()).toThrow(
			expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
		);

		// Also reject a brand-new ledger pointed at a pre-existing 0644 key file.
		const freshDir = path.join(dir, 'fresh-weak-key-ledger');
		const freshLedger = new CuePolicyReceiptLedger({
			baseDir: freshDir,
			keyringAnchor: noAnchor(),
			policyKeyFilePath: keyFile,
		});
		expect(() => freshLedger.anchorInfo()).toThrow(
			expect.objectContaining({ code: 'CUE_ANCHOR_UNAVAILABLE' })
		);
	});

	it('publishes anchor.meta.json atomically and leaves no leftover temp files', () => {
		const metaLedgerDir = path.join(dir, 'atomic-meta-ledger');
		const anchor = fakeAnchor({ value: null });
		const ledger = new CuePolicyReceiptLedger({
			baseDir: metaLedgerDir,
			keyringAnchor: anchor,
		});

		const info = ledger.anchorInfo();
		expect(info.anchorKind).toBe('keyring');

		const files = fs.readdirSync(metaLedgerDir);
		expect(files).toContain('anchor.meta.json');
		expect(files.filter((f) => f.endsWith('.tmp'))).toEqual([]);
	});
});
