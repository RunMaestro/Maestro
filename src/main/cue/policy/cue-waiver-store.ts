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

interface PendingMirrorSync {
	expectedPreviousJson: string | null;
	targetRecord: CueWaiverRecord | null;
}

export class CueWaiverStore {
	private readonly receipts: CuePolicyReceiptBackend;
	private readonly getDb: () => Database.Database | null;
	private readonly pendingMirrorSync = new Map<string, PendingMirrorSync>();
	private opQueue: Promise<void> = Promise.resolve();

	constructor(options: CueWaiverStoreOptions) {
		this.receipts = options.receipts;
		this.getDb = options.getDb ?? getCueDbHandle;
	}

	/** Serialize ledger + mirror reads/writes within this store so concurrent mutations never race. */
	private withLock<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.opQueue.then(fn, fn);
		this.opQueue = next.then(
			() => undefined,
			() => undefined
		);
		return next;
	}

	private applyMirrorWrite(
		db: Database.Database,
		waiverId: string,
		record: CueWaiverRecord | null
	): void {
		if (record === null) {
			deleteCuePolicyWaiverRow(waiverId, db);
		} else {
			upsertCuePolicyWaiverRow(record, db);
		}
	}

	private tryRepairPendingMirror(
		db: Database.Database,
		waiverId: string,
		observedMirror: CueWaiverRecord | null,
		authoritative: CueWaiverRecord | null
	): boolean {
		const pending = this.pendingMirrorSync.get(waiverId);
		if (!pending) return false;

		const observedJson = observedMirror ? canonicalJson(observedMirror) : null;
		const authoritativeJson = authoritative ? canonicalJson(authoritative) : null;
		const targetJson = pending.targetRecord ? canonicalJson(pending.targetRecord) : null;

		// Only repair when the mirror still holds the exact pre-mutation state AND
		// the authenticated ledger holds our committed target state. Unexplained
		// mirror modifications MUST still fail closed as tamper.
		if (observedJson !== pending.expectedPreviousJson || authoritativeJson !== targetJson) {
			return false;
		}

		this.applyMirrorWrite(db, waiverId, authoritative);
		this.pendingMirrorSync.delete(waiverId);
		return true;
	}

	async installReaderFloor(cueDbPath?: string): Promise<void> {
		await this.receipts.installReaderFloor(cueDbPath);
	}

	/**
	 * Persist a waiver to `policy-receipts.sqlite` FIRST (`INV-CUE-POL-05`),
	 * then mirror into the physical `cue_policy_waivers` backing table in `cue.db`.
	 */
	async putWaiver(record: CueWaiverRecord): Promise<CueWaiverRecord> {
		return this.withLock(async () => {
			const db = this.getDb();
			const existingPending = this.pendingMirrorSync.get(record.waiverId);
			const previousMirror =
				existingPending !== undefined
					? existingPending.expectedPreviousJson
					: db
						? (() => {
								const row = getCuePolicyWaiverRow(record.waiverId, db);
								return row ? canonicalJson(row) : null;
							})()
						: null;

			const stored = await this.receipts.putWaiver(record);
			if (db) {
				try {
					upsertCuePolicyWaiverRow(stored, db);
					this.pendingMirrorSync.delete(stored.waiverId);
				} catch (err) {
					this.pendingMirrorSync.set(stored.waiverId, {
						expectedPreviousJson: previousMirror,
						targetRecord: stored,
					});
					throw err;
				}
			}
			return stored;
		});
	}

	/**
	 * Compare-and-set update on an existing waiver. Commits to `policy-receipts.sqlite`
	 * first, then updates or removes the `cue.db` mirror row. If the mirror write fails
	 * after the ledger commits, retrying the same CAS or verifying/listing repairs the
	 * mirror cleanly without repeating the ledger mutation.
	 */
	async casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null> {
		return this.withLock(async () => {
			const db = this.getDb();
			const expectedJson = expected ? canonicalJson(expected) : null;
			const nextJson = next ? canonicalJson(next) : null;

			// If a previous identical CAS committed to the ledger but failed to update
			// the SQLite mirror, recover by retrying ONLY the mirror sync once we
			// confirm the authenticated ledger holds the exact target state.
			const pending = this.pendingMirrorSync.get(waiverId);
			if (
				pending &&
				pending.expectedPreviousJson === expectedJson &&
				(pending.targetRecord ? canonicalJson(pending.targetRecord) : null) === nextJson
			) {
				const currentLedger = await this.receipts.getWaiver(waiverId);
				const currentLedgerJson = currentLedger ? canonicalJson(currentLedger) : null;
				if (currentLedgerJson === nextJson) {
					if (db) {
						this.applyMirrorWrite(db, waiverId, currentLedger);
					}
					this.pendingMirrorSync.delete(waiverId);
					return currentLedger;
				}
			}

			const updated = await this.receipts.casWaiver(waiverId, expected, next);
			if (db) {
				try {
					this.applyMirrorWrite(db, waiverId, updated);
					this.pendingMirrorSync.delete(waiverId);
				} catch (err) {
					this.pendingMirrorSync.set(waiverId, {
						expectedPreviousJson: expectedJson,
						targetRecord: updated,
					});
					throw err;
				}
			}
			return updated;
		});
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
		return this.withLock(async () => {
			const db = this.getDb();
			const maxAttempts = mirrorRow === undefined && db ? 2 : 1;

			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				const authoritative = await this.receipts.getWaiver(waiverId);
				const observedMirror =
					mirrorRow !== undefined ? mirrorRow : db ? getCuePolicyWaiverRow(waiverId, db) : null;

				if (observedMirror) {
					const matchesLedger =
						authoritative !== null &&
						canonicalJson(authoritative) === canonicalJson(observedMirror);
					if (matchesLedger) {
						this.pendingMirrorSync.delete(waiverId);
						return authoritative;
					}

					if (
						db &&
						mirrorRow === undefined &&
						this.tryRepairPendingMirror(db, waiverId, observedMirror, authoritative)
					) {
						return authoritative;
					}

					// Before declaring tamper, check if a concurrent cross-process writer
					// advanced the ledger between our reads; retry once if so.
					if (attempt < maxAttempts) {
						const rechecked = await this.receipts.getWaiver(waiverId);
						const beforeJson = authoritative ? canonicalJson(authoritative) : null;
						const afterJson = rechecked ? canonicalJson(rechecked) : null;
						if (beforeJson !== afterJson) {
							continue;
						}
					}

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
				} else if (authoritative && db) {
					// Heal missing SQLite mirror from authoritative ledger (e.g. after cue.db rebuild
					// or interrupted putWaiver mirror write).
					upsertCuePolicyWaiverRow(authoritative, db);
					this.pendingMirrorSync.delete(waiverId);
				} else {
					this.pendingMirrorSync.delete(waiverId);
				}

				return authoritative;
			}

			/* unreachable */
			return null;
		});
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
		return this.withLock(async () => {
			const db = this.getDb();
			const maxAttempts = db ? 2 : 1;

			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				const authoritative = await this.readAllAuthoritativeWaivers();
				const byId = new Map<string, CueWaiverRecord>();
				for (const record of authoritative) {
					byId.set(record.waiverId, record);
				}

				if (db) {
					const mirrorRows = listCuePolicyWaiverRows({}, db);
					const mirroredIds = new Set<string>();
					let tamperFinding: {
						waiverId: string;
						reason: 'forged_sqlite_row' | 'mirror_mismatch';
						managedPolicyRevision: number | null;
						message: string;
					} | null = null;

					for (const mirror of mirrorRows) {
						mirroredIds.add(mirror.waiverId);
						const ledgerRecord = byId.get(mirror.waiverId) ?? null;

						if (ledgerRecord !== null && canonicalJson(ledgerRecord) === canonicalJson(mirror)) {
							this.pendingMirrorSync.delete(mirror.waiverId);
							continue;
						}

						if (this.tryRepairPendingMirror(db, mirror.waiverId, mirror, ledgerRecord)) {
							continue;
						}

						if (!ledgerRecord) {
							tamperFinding = {
								waiverId: mirror.waiverId,
								reason: 'forged_sqlite_row',
								managedPolicyRevision: mirror.managedPolicyRevision,
								message: `Tampered cue_policy_waivers row detected: waiver ${mirror.waiverId} has no authenticated receipt`,
							};
							break;
						}
						tamperFinding = {
							waiverId: mirror.waiverId,
							reason: 'mirror_mismatch',
							managedPolicyRevision: ledgerRecord.managedPolicyRevision,
							message: `Tampered cue_policy_waivers row detected: waiver ${mirror.waiverId} diverges from authenticated receipt`,
						};
						break;
					}

					if (tamperFinding) {
						// Retry once if a concurrent cross-process mutation advanced the ledger
						// between our ledger snapshot and mirror read.
						if (attempt < maxAttempts) {
							const rechecked = await this.readAllAuthoritativeWaivers();
							if (canonicalJson(rechecked) !== canonicalJson(authoritative)) {
								continue;
							}
						}
						await this.recordTamperAudit(
							tamperFinding.waiverId,
							tamperFinding.reason,
							tamperFinding.managedPolicyRevision
						);
						throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', tamperFinding.message, {
							policyId: 'cue.floor.receipt-integrity',
							waiverId: tamperFinding.waiverId,
						});
					}

					for (const record of authoritative) {
						if (!mirroredIds.has(record.waiverId)) {
							upsertCuePolicyWaiverRow(record, db);
							this.pendingMirrorSync.delete(record.waiverId);
						}
					}
				}

				return authoritative
					.filter((record) => matchesWaiverFilter(record, filter))
					.sort((a, b) => b.createdAt - a.createdAt);
			}

			/* unreachable */
			return [];
		});
	}
}
