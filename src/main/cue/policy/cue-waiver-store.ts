/**
 * Synchronized policy waiver store bridging the Merkle-authenticated
 * `CuePolicyReceiptBackend` (`policy-receipts.sqlite`) and the guarded SQLite
 * query mirror (`cuePhysicalTable(db, 'cue_policy_waivers')` in `cue.db`).
 *
 * Security invariants (`PM-01`, `PM-02`, `INV-CUE-POL-05`):
 * - Every write commits to `policy-receipts.sqlite` BEFORE mirroring to `cue.db`.
 * - Every read cross-verifies canonical equality against `policy-receipts.sqlite`.
 *   A direct SQLite `INSERT`/`UPDATE` into `cue.db` without a matching Merkle-authenticated
 *   receipt fails closed with `CUE_SAFETY_FLOOR_VIOLATION` (`cue.floor.receipt-integrity`)
 *   and logs a tamper audit event.
 * - All DDL and DML on `cue_policy_waivers` route through `cuePhysicalTable`,
 *   while SELECT queries read the guarded view `cue_policy_waivers`.
 */

import type Database from 'better-sqlite3';
import { canonicalJson } from '../../../shared/canonicalJson';
import type { CueWaiverRecord } from '../../../shared/cue/policy-contracts';
import {
	deleteCuePolicyWaiverRow,
	getCueDbHandle,
	getCuePolicyWaiverRow,
	listCuePolicyWaiverRows,
	upsertCuePolicyWaiverRow,
} from '../cue-db';
import { CUE_POLICY_WAIVER_KEY_PREFIX, CuePolicyError } from './cue-policy-receipt-ledger';
import type { CuePolicyReceiptBackend } from './cue-policy-receipt-store';

export interface CueWaiverListFilter {
	policyId?: string;
	tier?: 1 | 2 | 3;
	projectRoot?: string;
	subscriptionName?: string;
	activeOnly?: boolean;
	now?: number;
}

export interface CueWaiverStoreOptions {
	receipts: CuePolicyReceiptBackend;
	/** Optional `cue.db` accessor. Defaults to the singleton from `cue-db.ts`. */
	getDb?: () => Database.Database | null;
}

function matchesWaiverFilter(record: CueWaiverRecord, filter: CueWaiverListFilter): boolean {
	if (filter.policyId !== undefined && record.policyId !== filter.policyId) return false;
	if (filter.tier !== undefined && record.tier !== filter.tier) return false;
	if (filter.projectRoot !== undefined && record.projectRoot !== filter.projectRoot) return false;
	if (
		filter.subscriptionName !== undefined &&
		record.subscriptionName !== filter.subscriptionName
	) {
		return false;
	}
	if (filter.activeOnly) {
		const now = filter.now ?? Date.now();
		if (record.revokedAt !== null) return false;
		if (record.expiresAt !== null && now >= record.expiresAt) return false;
		if (record.remainingUses !== null && record.remainingUses <= 0) return false;
	}
	return true;
}

export class CueWaiverStore {
	private readonly receipts: CuePolicyReceiptBackend;
	private readonly getDb: () => Database.Database | null;

	constructor(options: CueWaiverStoreOptions) {
		this.receipts = options.receipts;
		this.getDb = options.getDb ?? getCueDbHandle;
	}

	async installReaderFloor(cueDbPath?: string): Promise<void> {
		await this.receipts.installReaderFloor(cueDbPath);
	}

	/**
	 * Persist a waiver to `policy-receipts.sqlite` FIRST (`INV-CUE-POL-05`),
	 * then mirror into the physical `cue_policy_waivers` backing table in `cue.db`.
	 */
	async putWaiver(record: CueWaiverRecord): Promise<CueWaiverRecord> {
		const stored = await this.receipts.putWaiver(record);
		const db = this.getDb();
		if (db) {
			upsertCuePolicyWaiverRow(stored, db);
		}
		return stored;
	}

	/**
	 * Compare-and-set update on an existing waiver. Commits to `policy-receipts.sqlite`
	 * first, then updates or removes the `cue.db` mirror row.
	 */
	async casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null> {
		const updated = await this.receipts.casWaiver(waiverId, expected, next);
		const db = this.getDb();
		if (db) {
			if (updated === null) {
				deleteCuePolicyWaiverRow(waiverId, db);
			} else {
				upsertCuePolicyWaiverRow(updated, db);
			}
		}
		return updated;
	}

	/**
	 * Atomically consume one use of a `'once'` waiver (`remainingUses: 1 -> 0`).
	 */
	async consumeOnce(waiver: CueWaiverRecord): Promise<CueWaiverRecord> {
		if (waiver.remainingUses === null || waiver.remainingUses <= 0) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Waiver ${waiver.waiverId} has no remaining uses`
			);
		}
		const updated = await this.casWaiver(waiver.waiverId, waiver, {
			...waiver,
			remainingUses: waiver.remainingUses - 1,
		});
		if (!updated) {
			throw new CuePolicyError(
				'CUE_WAIVER_INVALID',
				`Waiver ${waiver.waiverId} consumption failed`
			);
		}
		return updated;
	}

	private async recordTamperAudit(
		waiverId: string,
		reason: 'forged_sqlite_row' | 'mirror_mismatch',
		managedPolicyRevision: number | null
	): Promise<void> {
		try {
			await this.receipts.appendAudit({
				kind: 'floor_violation',
				policyId: 'cue.floor.receipt-integrity',
				tier: 0,
				chokePoint: 'execute',
				actorSurface: 'system',
				waiverId,
				managedPolicyRevision,
				details: {
					tamperDetected: true,
					reason,
				},
			});
		} catch {
			/* never mask tamper rejection */
		}
	}

	/**
	 * Verify a single waiver against `policy-receipts.sqlite` and detect any
	 * unauthorized modification or injection in `cue.db`.
	 */
	async verifyWaiver(
		waiverId: string,
		mirrorRow?: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null> {
		const db = this.getDb();
		const observedMirror =
			mirrorRow !== undefined ? mirrorRow : db ? getCuePolicyWaiverRow(waiverId, db) : null;
		const authoritative = await this.receipts.getWaiver(waiverId);

		if (observedMirror) {
			if (!authoritative) {
				await this.recordTamperAudit(
					waiverId,
					'forged_sqlite_row',
					observedMirror.managedPolicyRevision
				);
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					`Tampered cue_policy_waivers row detected: waiver ${waiverId} has no authenticated receipt in policy-receipts.sqlite`,
					{ policyId: 'cue.floor.receipt-integrity', waiverId }
				);
			}
			if (canonicalJson(authoritative) !== canonicalJson(observedMirror)) {
				await this.recordTamperAudit(
					waiverId,
					'mirror_mismatch',
					authoritative.managedPolicyRevision
				);
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					`Tampered cue_policy_waivers row detected: waiver ${waiverId} does not match authenticated receipt`,
					{ policyId: 'cue.floor.receipt-integrity', waiverId }
				);
			}
		} else if (authoritative && db) {
			// Heal missing SQLite mirror from authoritative ledger (e.g. after cue.db rebuild).
			upsertCuePolicyWaiverRow(authoritative, db);
		}

		return authoritative;
	}

	/** Read all authoritative waivers from `policy-receipts.sqlite` via `listByPrefix`. */
	private async readAllAuthoritativeWaivers(): Promise<CueWaiverRecord[]> {
		const waivers: CueWaiverRecord[] = [];
		let cursor: string | undefined;
		for (;;) {
			const page = await this.receipts.listByPrefix(CUE_POLICY_WAIVER_KEY_PREFIX, {
				limit: 500,
				cursor,
			});
			for (const item of page.items) {
				waivers.push(JSON.parse(item.value) as CueWaiverRecord);
			}
			if (!page.nextCursor) break;
			cursor = page.nextCursor;
		}
		return waivers;
	}

	/**
	 * List verified waivers. When `cue.db` is initialized, cross-checks every
	 * mirror row against `policy-receipts.sqlite` to detect forged/tampered rows,
	 * and heals any missing mirror rows from the authoritative ledger.
	 */
	async listWaivers(filter: CueWaiverListFilter = {}): Promise<CueWaiverRecord[]> {
		const authoritative = await this.readAllAuthoritativeWaivers();
		const byId = new Map<string, CueWaiverRecord>();
		for (const record of authoritative) {
			byId.set(record.waiverId, record);
		}

		const db = this.getDb();
		if (db) {
			const mirrorRows = listCuePolicyWaiverRows({}, db);
			const mirroredIds = new Set<string>();
			for (const mirror of mirrorRows) {
				mirroredIds.add(mirror.waiverId);
				const ledgerRecord = byId.get(mirror.waiverId);
				if (!ledgerRecord) {
					await this.recordTamperAudit(
						mirror.waiverId,
						'forged_sqlite_row',
						mirror.managedPolicyRevision
					);
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						`Tampered cue_policy_waivers row detected: waiver ${mirror.waiverId} has no authenticated receipt`,
						{ policyId: 'cue.floor.receipt-integrity', waiverId: mirror.waiverId }
					);
				}
				if (canonicalJson(ledgerRecord) !== canonicalJson(mirror)) {
					await this.recordTamperAudit(
						mirror.waiverId,
						'mirror_mismatch',
						ledgerRecord.managedPolicyRevision
					);
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						`Tampered cue_policy_waivers row detected: waiver ${mirror.waiverId} diverges from authenticated receipt`,
						{ policyId: 'cue.floor.receipt-integrity', waiverId: mirror.waiverId }
					);
				}
			}

			for (const record of authoritative) {
				if (!mirroredIds.has(record.waiverId)) {
					upsertCuePolicyWaiverRow(record, db);
				}
			}
		}

		return authoritative
			.filter((record) => matchesWaiverFilter(record, filter))
			.sort((a, b) => b.createdAt - a.createdAt);
	}
}
