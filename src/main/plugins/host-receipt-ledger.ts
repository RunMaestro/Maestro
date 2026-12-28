/** Indexed host-private receipts shared by Cue and Relay. Responses expire; execution fences do not. */
import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import type { AnchorStore } from '../utils/keyring-anchor';
import { MerkleCheckpointLedger } from '../utils/merkle-checkpoint-ledger';

export interface HostReceiptLedgerLimits {
	messages: number;
	mappings: number;
	responseBytes: number;
	responseCount: number;
	valueBytes: number;
	pages: number;
	/** Optional per-owner admission bound, used by Cue. */
	ownerMessages?: number;
}
export const HOST_RECEIPT_LEDGER_LIMITS: Readonly<HostReceiptLedgerLimits> = Object.freeze({
	messages: 1_000_000,
	mappings: 10_000,
	responseBytes: 32 * 1024 * 1024,
	responseCount: 256,
	valueBytes: 256 * 1024,
	pages: 65536,
});

const HOST_SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY,kind TEXT NOT NULL,value TEXT NOT NULL,proof TEXT NOT NULL,agent_id TEXT,provider_id TEXT,bucket INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS relay_bucket ON entries(bucket);
	CREATE INDEX IF NOT EXISTS relay_kind ON entries(kind);
	CREATE INDEX IF NOT EXISTS relay_provider ON entries(agent_id,provider_id) WHERE kind='mapping';
	CREATE TABLE IF NOT EXISTS responses (key TEXT PRIMARY KEY,body TEXT NOT NULL,bytes INTEGER NOT NULL,seq INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS relay_response_order ON responses(seq);
`;

/** Owns one connection per synchronous operation: no open handle survives app shutdown.
 * An independent credential-store checkpoint detects file rollback/deletion. It never
 * reads or changes plugin grants, their epoch, or provider authorization.
 */
export class HostReceiptLedger {
	private readonly limits: HostReceiptLedgerLimits;
	private readonly core: MerkleCheckpointLedger<undefined>;
	private readonly turnReserveBytes = 2 * 1024 * 1024;
	constructor(baseDir: string, anchor: AnchorStore, limits: Partial<HostReceiptLedgerLimits> = {}) {
		this.limits = { ...HOST_RECEIPT_LEDGER_LIMITS, ...limits };
		for (const value of Object.values(this.limits))
			if (!Number.isSafeInteger(value) || value < 1) throw Error('Invalid Relay ledger limit');
		this.core = new MerkleCheckpointLedger<undefined>({
			baseDir,
			dbFilename: 'receipts.sqlite',
			lockFilename: 'receipt-checkpoint-lock.sqlite',
			pages: this.limits.pages,
			bucketEntries: 256,
			label: 'Relay receipt',
			tags: {
				emptyLeaf: 'relay-empty-leaf-v1',
				nodePrefix: 'relay-node-v1:',
				entry: 'relay-ledger-v1',
				bucket: 'relay-bucket-v1',
			},
			schemaSql: HOST_SCHEMA_SQL,
			latchOnRowMismatch: false,
			resolveAnchor: ({ baseDir: resolvedBase, dbFile, emptyRoot, createInitialAnchor }) => {
				if (!anchor.available()) throw Error('Relay receipt checkpoint unavailable');
				const existing = anchor.read();
				if (!existing) {
					// Never bless an existing unauthenticated database or legacy JSON as empty.
					if (
						fs.existsSync(dbFile) ||
						fs.existsSync(path.join(resolvedBase, 'sh.maestro.relay', 'store.json'))
					)
						throw Error('Relay receipts require authenticated migration before admission');
					anchor.write(createInitialAnchor().anchor);
				} else if (
					!fs.existsSync(dbFile) &&
					!(existing.epoch === 0 && JSON.parse(existing.installSecret).root === emptyRoot)
				) {
					throw Error('Relay receipt database was removed');
				}
				return { anchor, context: undefined };
			},
		});
	}
	get(key: string): string | null {
		return this.core.use(({ db, checkpoint }) => {
			const row = this.core.verifyKey(db, checkpoint, key);
			if (!row) return null;
			const value = JSON.parse(row.value);
			if (row.kind === 'receipt' && value.result) {
				const body = db.prepare('SELECT body FROM responses WHERE key=?').get(key) as
					| { body: string }
					| undefined;
				if (
					body &&
					this.core.digest(checkpoint, key, 'response', body.body) === value.responseProof
				)
					value.result.response = body.body;
				else value.result.response = null;
			}
			return JSON.stringify(value);
		});
	}
	mappingKeys(): string[] {
		return this.core.use(({ db, checkpoint }) => {
			const state = this.core.verifyKey(db, checkpoint, 'system:counts');
			const counts = state ? JSON.parse(state.value) : {};
			const rows = db
				.prepare("SELECT key FROM entries WHERE kind='mapping' LIMIT ?")
				.all(this.limits.mappings + 1) as { key: string }[];
			if (rows.length !== (counts.mapping ?? 0))
				throw Error('Relay mapping index integrity failure');
			return rows.map((row) => {
				const item = this.core.verifyKey(db, checkpoint, row.key);
				if (!item || item.kind !== 'mapping') throw Error('Relay mapping integrity failure');
				return row.key;
			});
		});
	}
	private providerKey(agentId: string, providerId: string): string {
		return (
			'binding:' +
			createHash('sha256')
				.update(canonicalJson([agentId, providerId]))
				.digest('hex')
		);
	}
	assertProviderAvailable(agentId: string, providerId: string, conversationId: string): void {
		const prior = this.get(this.providerKey(agentId, providerId));
		if (prior && JSON.parse(prior).conversationId !== conversationId)
			throw Error('Provider session already maps to another Relay conversation');
	}
	private availableBytes(db: Database.Database): number {
		return (
			(this.limits.pages -
				Number(db.pragma('page_count', { simple: true })) +
				Number(db.pragma('freelist_count', { simple: true }))) *
			4096
		);
	}
	private ensureCapacity(db: Database.Database, inflight: number): void {
		const required = inflight * this.turnReserveBytes;
		for (
			let dropped = 0;
			this.availableBytes(db) < required && dropped < this.limits.responseCount;
			dropped++
		) {
			const oldest = db.prepare('SELECT key FROM responses ORDER BY seq LIMIT 1').get() as
				| { key: string }
				| undefined;
			if (!oldest) break;
			db.prepare('DELETE FROM responses WHERE key=?').run(oldest.key);
		}
		if (this.availableBytes(db) < required)
			throw Error('Relay physical outcome capacity reached; new admission refused');
	}
	/** Essential rows commit together. Two MiB per in-flight turn stays unavailable to
	 * other admissions/cache writes until its bounded outcome, mapping and binding commit.
	 * This exceeds their three 64KiB metadata rows plus bounded Merkle/index splits.
	 * Message count is an upper bound; the physical page budget can refuse earlier.
	 * This reserves SQLite pages, not OS disk space or keyring availability. */
	private mutate(
		changes: { key: string; value: string | null }[],
		admissionKey?: string,
		expected?: { key: string; value: string | null }
	): void {
		const bodies: { key: string; body: string }[] = [];
		this.core.use((session) => {
			const { db, checkpoint } = session;
			if (expected) {
				const actual = this.core.verifyKey(db, checkpoint, expected.key)?.value ?? null;
				if (
					canonicalJson(actual === null ? null : JSON.parse(actual)) !==
					canonicalJson(expected.value === null ? null : JSON.parse(expected.value))
				)
					throw Error('Receipt compare-and-set conflict');
			}
			const countsRow = this.core.verifyKey(db, checkpoint, 'system:counts');
			const counts: Record<string, number> = countsRow ? JSON.parse(countsRow.value) : {};
			const rows = changes.map(({ key, value }) => {
				const old = this.core.verifyKey(db, checkpoint, key);
				if (key === admissionKey && old) throw Error('Relay admission already exists');
				const prior = old ? JSON.parse(old.value) : {};
				const parsed = value === null ? {} : JSON.parse(value);
				const kind =
					value === null
						? (old?.kind ?? '')
						: typeof parsed.tabId === 'string' && typeof parsed.agentId === 'string'
							? 'mapping'
							: parsed.providerBinding === true
								? 'binding'
								: parsed.receiptControl === true
									? 'control'
									: 'receipt';
				if (
					old?.kind === 'binding' &&
					value !== null &&
					parsed.conversationId !== prior.conversationId
				)
					throw Error('Provider session already maps to another Relay conversation');
				if (old && value !== null && old.kind !== kind)
					throw Error('Relay ledger entry kind conflict');
				if (old?.kind === 'receipt' && typeof prior.receiptOwner === 'string')
					counts['owner:' + prior.receiptOwner] = (counts['owner:' + prior.receiptOwner] ?? 0) - 1;
				if (kind === 'receipt' && value !== null && typeof parsed.receiptOwner === 'string') {
					if (parsed.receiptOwner.length > 128) throw Error('Receipt owner too large');
					const ownerKey = 'owner:' + parsed.receiptOwner;
					counts[ownerKey] = (counts[ownerKey] ?? 0) + 1;
					if (
						this.limits.ownerMessages !== undefined &&
						counts[ownerKey] > this.limits.ownerMessages
					)
						throw Error('Receipt owner capacity reached');
				}
				if (old) counts[old.kind] = (counts[old.kind] ?? 0) - 1;
				if (value !== null) counts[kind] = (counts[kind] ?? 0) + 1;
				if (old?.kind === 'receipt' && prior.outcomeReservation === true && !prior.result)
					counts.inflight = (counts.inflight ?? 0) - 1;
				if (
					kind === 'receipt' &&
					value !== null &&
					parsed.outcomeReservation === true &&
					!parsed.result
				)
					counts.inflight = (counts.inflight ?? 0) + 1;
				if (old?.kind === 'receipt' && prior.providerReservation === true) {
					counts.reservations = (counts.reservations ?? 0) - 1;
					if (!prior.result) counts.inflight = (counts.inflight ?? 0) - 1;
				}
				if (kind === 'receipt' && value !== null && parsed.providerReservation === true) {
					counts.reservations = (counts.reservations ?? 0) + 1;
					if (!parsed.result) counts.inflight = (counts.inflight ?? 0) + 1;
				}
				if (kind === 'receipt' && parsed.result) {
					const body =
						typeof parsed.result.response === 'string' ? parsed.result.response : undefined;
					parsed.result = {
						success: parsed.result.success === true,
						response: null,
						sessionId: parsed.result.sessionId ?? null,
						...(parsed.result.error ? { error: String(parsed.result.error).slice(0, 2000) } : {}),
						// Exactly one host-generated receipt, retained within the bounded outcome reservation.
						...(Array.isArray(parsed.result.originalAttachments) &&
						parsed.result.originalAttachments.length === 1
							? {
									originalAttachments: parsed.result.originalAttachments.map(
										(receipt: { filename: string; bytes: number; sha256: string }) => ({
											filename: String(receipt.filename).slice(0, 255),
											bytes: receipt.bytes,
											sha256: String(receipt.sha256).slice(0, 64),
										})
									),
								}
							: {}),
						...(parsed.result.tabId ? { tabId: parsed.result.tabId } : {}),
						...(parsed.result.conversationId
							? { conversationId: parsed.result.conversationId }
							: {}),
					};
					if (body !== undefined && Buffer.byteLength(body) <= this.limits.valueBytes) {
						parsed.responseProof = this.core.digest(checkpoint, key, 'response', body);
						bodies.push({ key, body });
					}
				}
				const stored = value === null ? null : JSON.stringify(parsed);
				if (
					((old?.kind === 'receipt' && prior.result) ||
						(old?.kind === 'control' && prior.controlFinal === true)) &&
					(stored === null || canonicalJson(JSON.parse(stored)) !== canonicalJson(prior))
				)
					throw Error('Cannot replace an executed Relay receipt');
				if (stored !== null && Buffer.byteLength(stored) > 64 * 1024)
					throw Error('Relay ledger metadata too large');
				return {
					key,
					kind,
					stored,
					agentId: kind === 'mapping' ? parsed.agentId : null,
					providerId: kind === 'mapping' ? (parsed.providerSessionId ?? null) : null,
				};
			});
			if (
				(counts.receipt ?? 0) > this.limits.messages ||
				(counts.control ?? 0) > 1025 ||
				(counts.mapping ?? 0) > this.limits.mappings ||
				(counts.binding ?? 0) + (counts.reservations ?? 0) > this.limits.mappings
			)
				throw Error('Relay receipt capacity reached; new admission refused');
			this.core.commitTransaction(session, () => {
				let root = checkpoint.root;
				this.ensureCapacity(db, counts.inflight ?? 0);
				for (const { key, kind, stored, agentId, providerId } of rows) {
					if (stored === null) {
						db.prepare('DELETE FROM entries WHERE key=?').run(key);
						db.prepare('DELETE FROM responses WHERE key=?').run(key);
					} else {
						const proof = this.core.digest(checkpoint, key, kind, stored);
						db.prepare(
							'INSERT INTO entries VALUES (?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=excluded.value,proof=excluded.proof,agent_id=excluded.agent_id,provider_id=excluded.provider_id,bucket=excluded.bucket'
						).run(key, kind, stored, proof, agentId, providerId, this.core.bucketOf(key));
					}
					root = this.core.updateTree(db, checkpoint, key);
				}
				const countValue = JSON.stringify(counts),
					countKey = 'system:counts';
				db.prepare(
					'INSERT INTO entries VALUES (?,?,?,?,NULL,NULL,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,proof=excluded.proof'
				).run(
					countKey,
					'system',
					countValue,
					this.core.digest(checkpoint, countKey, 'system', countValue),
					this.core.bucketOf(countKey)
				);
				root = this.core.updateTree(db, checkpoint, countKey);
				this.ensureCapacity(db, counts.inflight ?? 0);
				return root;
			});
		});
		// The response cache is not authority. It cannot prevent essential outcome ACK.
		for (const { key, body } of bodies) {
			try {
				this.core.use(({ db, checkpoint, epoch }) =>
					db.transaction(() => {
						const countsRow = this.core.verifyKey(db, checkpoint, 'system:counts');
						const counts = countsRow ? JSON.parse(countsRow.value) : {};
						db.prepare('DELETE FROM responses WHERE key=?').run(key);
						let total = db
							.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(bytes),0) AS bytes FROM responses')
							.get() as { n: number; bytes: number };
						while (
							total.n &&
							(total.n >= this.limits.responseCount ||
								total.bytes + Buffer.byteLength(body) > this.limits.responseBytes)
						) {
							const oldest = db
								.prepare('SELECT key,bytes FROM responses ORDER BY seq LIMIT 1')
								.get() as { key: string; bytes: number };
							db.prepare('DELETE FROM responses WHERE key=?').run(oldest.key);
							total = { n: total.n - 1, bytes: total.bytes - oldest.bytes };
						}
						if (Buffer.byteLength(body) > this.limits.responseBytes) return;
						db.prepare('INSERT INTO responses VALUES (?,?,?,?)').run(
							key,
							body,
							Buffer.byteLength(body),
							epoch
						);
						const available = this.availableBytes(db);
						if (available < (counts.inflight ?? 0) * this.turnReserveBytes)
							throw Error('Relay response cache capacity reached');
					})()
				);
			} catch {
				/* Preserve stable outcome/tombstone; an absent body is a silent replay. */
			}
		}
	}
	set(key: string, value: string): void {
		const mapping = JSON.parse(value);
		const changes = [{ key, value }];
		if (
			typeof mapping.agentId === 'string' &&
			typeof mapping.tabId === 'string' &&
			mapping.providerSessionId
		) {
			this.assertProviderAvailable(
				mapping.agentId,
				mapping.providerSessionId,
				mapping.conversationId
			);
			const binding = this.providerKey(mapping.agentId, mapping.providerSessionId);
			if (!this.get(binding))
				changes.unshift({
					key: binding,
					value: JSON.stringify({ providerBinding: true, conversationId: mapping.conversationId }),
				});
		}
		this.mutate(changes);
	}
	/** Native-lock CAS used by Cue admission/execution claims. No grant mutation. */
	compareAndSet(key: string, expected: string | null, value: string | null): void {
		this.mutate([{ key, value }], expected === null && value !== null ? key : undefined, {
			key,
			value: expected,
		});
	}
	reserveTurn(key: string, value: string, mappingKey?: string, mapping?: string): void {
		if (this.get(key) !== null) throw Error('Relay admission already exists');
		this.mutate(
			[
				{ key, value: JSON.stringify({ ...JSON.parse(value), providerReservation: true }) },
				...(mappingKey && mapping ? [{ key: mappingKey, value: mapping }] : []),
			],
			key
		);
	}
	finishTurn(receiptKey: string, receipt: string, mappingKey: string, mapping: string): void {
		const outcome = JSON.parse(receipt),
			owner = JSON.parse(mapping);
		delete owner.pendingReceiptKey;
		const pending = this.get(receiptKey);
		if (!pending || JSON.parse(pending).providerReservation !== true)
			throw Error('Relay outcome has no admission reservation');
		try {
			const changes = [
				{
					key: receiptKey,
					value: JSON.stringify({
						...outcome,
						providerReservation:
							!owner.providerSessionId &&
							owner.interrupted !== false &&
							outcome.result?.executionStarted !== false,
					}),
				},
				{ key: mappingKey, value: JSON.stringify(owner) },
			];
			if (owner.providerSessionId) {
				this.assertProviderAvailable(owner.agentId, owner.providerSessionId, owner.conversationId);
				const binding = this.providerKey(owner.agentId, owner.providerSessionId);
				if (!this.get(binding))
					changes.unshift({
						key: binding,
						value: JSON.stringify({ providerBinding: true, conversationId: owner.conversationId }),
					});
			}
			this.mutate(changes);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!/already maps to another Relay|index bucket capacity/.test(error.message)
			)
				throw error;
			// Unknown provider keys can hit a full Merkle bucket or conflict. Retain the
			// outcome under already reserved keys, fence continuation, and preserve the answer.
			this.mutate([
				{
					key: receiptKey,
					value: JSON.stringify({
						...outcome,
						providerReservation: true,
						result: {
							...outcome.result,
							success: false,
							error:
								'Provider ownership could not be committed; inspect the retained conversation answer',
						},
					}),
				},
				{
					key: mappingKey,
					value: JSON.stringify({ ...owner, interrupted: true, pendingReceiptKey: receiptKey }),
				},
			]);
			throw error;
		}
	}
	settleTurn(key: string, providerId?: string): void {
		const value = this.get(key);
		if (!value) return;
		const receipt = JSON.parse(value);
		if (receipt.result) return;
		this.mutate([
			{
				key,
				value: JSON.stringify({
					...receipt,
					result: {
						success: false,
						response: null,
						sessionId: providerId ?? null,
						error: 'Previous Relay execution interrupted; inspect conversation before retrying',
					},
				}),
			},
		]);
	}
	deletePending(key: string): void {
		const value = this.get(key);
		if (!value) return;
		if (value && JSON.parse(value).result) throw Error('Cannot delete an executed Relay receipt');
		this.mutate([{ key, value: null }]);
	}
	/** Uninstall removes mappings and payloads, preserving permanent execution tombstones. */
	purgeMappings(): void {
		for (const key of this.mappingKeys()) this.mutate([{ key, value: null }]);
		this.core.use(({ db }) => {
			db.prepare('DELETE FROM responses').run();
		});
	}
}
