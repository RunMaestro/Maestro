/**
 * Dedicated, plugin-free Merkle + HMAC-SHA256 policy receipt ledger (`PM-01`).
 *
 * Stores policy waivers (`cue-policy:waiver:<id>`) and hash-chained audit events
 * (`cue-policy:audit:<zeroPadded12Seq>:<eventId>`) in `<baseDir>/policy-receipts.sqlite`,
 * with zero coupling to plugin `AuthorizationStore` or plugin `ownerMessages=4096`.
 *
 * Enforces `INV-CUE-POL-06` via an immutable `<baseDir>/anchor.meta.json` sentinel:
 * once a data directory initializes with `'keyring'` or `'managed-host'` anchoring,
 * no process may silently downgrade it to `'local-file'`.
 * `anchor.intent.json` reserves the storage kind during first-open retries without
 * claiming that a checkpoint has been verified or a receipt database initialized.
 */

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { canonicalJson } from '../../../shared/canonicalJson';
import {
	CuePolicyError,
	type CueActorSurface,
	type CuePolicyAuditEvent,
	type CuePolicyAuditEventKind,
	type CuePolicyChokePoint,
	type CuePolicyTier,
	type CueReceiptAnchorKind,
	type CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import type { Anchor, AnchorStore } from '../../utils/keyring-anchor';
import {
	assertPrivatePath,
	MerkleCheckpointLedger,
	type MerkleCheckpoint,
	type MerkleEntryRow,
	type MerkleErrorFactory,
	type MerkleSession,
} from '../../utils/merkle-checkpoint-ledger';
import { installCueReceiptReaderFloor } from '../cue-receipt-schema';

export const CUE_POLICY_KEYRING_SERVICE = 'com.maestro.cue-policy-receipts';
export const CUE_POLICY_WAIVER_KEY_PREFIX = 'cue-policy:waiver:';
export const CUE_POLICY_AUDIT_KEY_PREFIX = 'cue-policy:audit:';
export const CUE_POLICY_META_AUDIT_HEAD_KEY = 'cue-policy:meta:audit-head';
export const CUE_POLICY_META_COUNTS_KEY = 'cue-policy:meta:counts';
export const CUE_POLICY_META_AUDIT_EPOCH_PREFIX = 'cue-policy:meta:audit-epoch:';

const ANCHOR_META_FILENAME = 'anchor.meta.json';
const ANCHOR_INTENT_FILENAME = 'anchor.intent.json';
const LEDGER_DB_FILENAME = 'policy-receipts.sqlite';
const LEDGER_LOCK_FILENAME = 'policy-receipt-lock.sqlite';
const DEFAULT_LOCAL_KEY_FILENAME = 'cue-policy-anchor.key';

const VALID_ANCHOR_KINDS = new Set<CueReceiptAnchorKind>(['keyring', 'managed-host', 'local-file']);

export { CuePolicyError };

export interface CuePolicyReceiptLedgerLimits {
	/** Total authenticated entries allowed across waivers, audit events, and metadata. */
	messages: number;
	/** Per-entry UTF-8 JSON payload limit in bytes (64 KB). */
	valueBytes: number;
	/** Maximum SQLite pages (4096 bytes/page). */
	pages: number;
	/** Maximum entries per 16-bit Merkle hash bucket. */
	bucketEntries: number;
}

export const CUE_POLICY_RECEIPT_LEDGER_LIMITS: Readonly<CuePolicyReceiptLedgerLimits> =
	Object.freeze({
		messages: 250_000,
		valueBytes: 64 * 1024,
		pages: 131_072,
		bucketEntries: 512,
	});

interface CuePolicyAnchorBinding {
	version: 1;
	anchorKind: CueReceiptAnchorKind;
	createdAt: number;
}

export interface CuePolicyAnchorMeta extends CuePolicyAnchorBinding {
	keyFingerprint: string;
}

export interface CuePolicyAnchorInfo {
	anchorKind: CueReceiptAnchorKind;
	keyFingerprint: string;
	/** True when Tier 3 waivers are permitted (`keyring`, `managed-host`, or explicit `--policy-key-file`). */
	allowsTier3: boolean;
	explicitPolicyKeyFile: boolean;
}

export interface CuePolicyListByPrefixOptions {
	limit?: number;
	cursor?: string;
	reverse?: boolean;
}

export interface CuePolicyListByPrefixResult {
	items: Array<{ key: string; value: string }>;
	nextCursor: string | null;
}

export interface CuePolicyAuditAppendInput {
	eventId?: string;
	timestamp?: number;
	kind: CuePolicyAuditEventKind;
	policyId: string;
	tier: CuePolicyTier;
	chokePoint: CuePolicyChokePoint;
	actorSurface: CueActorSurface;
	waiverId?: string;
	escalationId?: string;
	runId?: string;
	sessionId?: string;
	subscriptionName?: string;
	managedPolicyRevision: number | null;
	details?: Record<string, string | number | boolean | null>;
}

export interface CuePolicyIntegrityReport {
	ok: true;
	epoch: number;
	root: string;
	anchorKind: CueReceiptAnchorKind;
	keyFingerprint: string;
	auditHeadSeq: number;
	waiverCount: number;
	auditCount: number;
}

export interface CuePolicyReceiptLedgerOptions {
	/** Dedicated policy-receipts directory (typically `<dataDir>/policy-receipts`). */
	baseDir: string;
	/** Optional `cue.db` path used by `installReaderFloor()`. */
	cueDbPath?: string;
	/** Primary OS keyring anchor (when available). */
	keyringAnchor?: AnchorStore;
	/** Optional managed-host attestation anchor. */
	managedHostAnchor?: AnchorStore;
	/** Optional explicit anchor override (primarily for tests or custom host adapters). */
	anchor?: AnchorStore;
	/** Anchor kind associated with `anchor` override. */
	anchorKind?: CueReceiptAnchorKind;
	/** Explicit `--policy-key-file <path>` (`0o400`/`0o600`) for headless Tier 3 support. */
	policyKeyFilePath?: string;
	/** Allow fresh headless dataDirs without keyring/managed attestation to initialize as `'local-file'` (Tier 1-2 only). Default `true`. */
	allowLocalFileFallback?: boolean;
	limits?: Partial<CuePolicyReceiptLedgerLimits>;
}

interface AuditHeadState {
	seq: number;
	lastHash: string;
	count: number;
}

interface CountsState {
	total: number;
	waiver: number;
	audit: number;
	meta: number;
}

const POLICY_SCHEMA_SQL = `
	CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, proof TEXT NOT NULL, bucket INTEGER NOT NULL);
	CREATE INDEX IF NOT EXISTS policy_bucket ON entries(bucket);
`;

const policyErrorFactory: MerkleErrorFactory = (kind, message) =>
	new CuePolicyError(
		kind === 'unavailable' ? 'CUE_ANCHOR_UNAVAILABLE' : 'CUE_SAFETY_FLOOR_VIOLATION',
		message
	);

function computeKeyFingerprint(hmacKey: string): string {
	return createHash('sha256').update(`cue-policy-key-fp-v1:${hmacKey}`).digest('hex');
}

function assertPolicyPrivatePath(candidate: string, expectDir: boolean): void {
	assertPrivatePath(candidate, expectDir, policyErrorFactory, 'Policy receipt');
}

function atomicWritePrivateFile(filePath: string, content: string, mode = 0o600): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertPolicyPrivatePath(dir, true);
	assertPolicyPrivatePath(filePath, false);
	const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmpPath, 'wx', mode);
	try {
		fs.writeFileSync(fd, content, { encoding: 'utf-8' });
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	try {
		fs.renameSync(tmpPath, filePath);
	} catch (error) {
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			/* best-effort cleanup */
		}
		throw error;
	}
	try {
		fs.chmodSync(filePath, mode);
	} catch {
		/* best-effort on NTFS / non-POSIX filesystems */
	}
}

function assertStrictPrivateKeyFile(candidate: string): void {
	assertPolicyPrivatePath(candidate, false);
	if (process.platform === 'win32') return;
	try {
		const stat = fs.lstatSync(candidate);
		if ((stat.mode & 0o077) !== 0) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				`Policy receipt local key file has overly permissive permissions (mode ${(stat.mode & 0o777).toString(8).padStart(4, '0')}; require 0600 or 0400): ${path.basename(candidate)}`
			);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

/**
 * Local-file `AnchorStore` used on headless servers without an OS keyring or
 * managed attestation (`0o600`, no symlinks, atomic temp-file writes).
 */
export function createLocalFileAnchor(keyFilePath: string): AnchorStore {
	const resolved = path.resolve(keyFilePath);
	return {
		available: () => {
			try {
				assertPolicyPrivatePath(path.dirname(resolved), true);
				assertStrictPrivateKeyFile(resolved);
				return true;
			} catch {
				return false;
			}
		},
		read: () => {
			try {
				assertStrictPrivateKeyFile(resolved);
				const raw = fs.readFileSync(resolved, 'utf-8');
				const parsed: unknown = JSON.parse(raw);
				if (
					typeof parsed !== 'object' ||
					parsed === null ||
					!('installSecret' in parsed) ||
					!('epoch' in parsed) ||
					typeof (parsed as Anchor).installSecret !== 'string' ||
					typeof (parsed as Anchor).epoch !== 'number'
				) {
					return null;
				}
				return {
					installSecret: (parsed as Anchor).installSecret,
					epoch: (parsed as Anchor).epoch,
				};
			} catch {
				return null;
			}
		},
		write: (anchor: Anchor) => {
			atomicWritePrivateFile(resolved, JSON.stringify(anchor), 0o600);
		},
		clear: () => {
			try {
				assertPolicyPrivatePath(resolved, false);
				fs.rmSync(resolved, { force: true });
			} catch {
				/* best-effort */
			}
		},
	};
}

/** Compute the exclusive upper bound for a lexicographical UTF-16 prefix scan. */
function prefixUpperBound(prefix: string): string | null {
	if (prefix.length === 0) return null;
	const codes = Array.from(prefix, (ch) => ch.charCodeAt(0));
	for (let i = codes.length - 1; i >= 0; i--) {
		if (codes[i] < 0xffff) {
			codes[i] += 1;
			return String.fromCharCode(...codes.slice(0, i + 1));
		}
	}
	return null;
}

function readAnchorBinding(metaPath: string): CuePolicyAnchorBinding | null {
	assertPolicyPrivatePath(metaPath, false);
	if (!fs.existsSync(metaPath)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
	} catch {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			`Policy receipt ${path.basename(metaPath)} is corrupt or unreadable`
		);
	}
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		(parsed as CuePolicyAnchorBinding).version !== 1 ||
		!VALID_ANCHOR_KINDS.has((parsed as CuePolicyAnchorBinding).anchorKind) ||
		typeof (parsed as CuePolicyAnchorBinding).createdAt !== 'number'
	) {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			`Policy receipt ${path.basename(metaPath)} failed schema verification`
		);
	}
	return parsed as CuePolicyAnchorBinding;
}

function readAnchorMeta(metaPath: string): CuePolicyAnchorMeta | null {
	const parsed = readAnchorBinding(metaPath);
	if (!parsed) return null;
	if (
		typeof (parsed as CuePolicyAnchorMeta).keyFingerprint !== 'string' ||
		!/^[0-9a-f]{64}$/.test((parsed as CuePolicyAnchorMeta).keyFingerprint)
	) {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			'Policy receipt anchor.meta.json failed schema verification'
		);
	}
	return parsed as CuePolicyAnchorMeta;
}

function writeAnchorBindingExclusive(metaPath: string, meta: CuePolicyAnchorBinding): void {
	const dir = path.dirname(metaPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertPolicyPrivatePath(dir, true);
	assertPolicyPrivatePath(metaPath, false);
	const payload = canonicalJson(meta);
	const tmpPath = `${metaPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
	const fd = fs.openSync(tmpPath, 'wx', 0o600);
	try {
		fs.writeFileSync(fd, payload, { encoding: 'utf-8' });
		fs.fsyncSync(fd);
	} catch (err) {
		try {
			fs.closeSync(fd);
		} catch {
			/* ignore close error after write failure */
		}
		try {
			fs.rmSync(tmpPath, { force: true });
		} catch {
			/* best-effort temp cleanup */
		}
		throw err;
	}
	fs.closeSync(fd);

	try {
		// Atomic exclusive publish: hard-link fails with EEXIST if metaPath already exists.
		fs.linkSync(tmpPath, metaPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
			// Fallback on filesystems without hard-link support: exclusive create without overwrite.
			const exclusiveFd = fs.openSync(metaPath, 'wx', 0o600);
			try {
				fs.writeFileSync(exclusiveFd, payload, { encoding: 'utf-8' });
				fs.fsyncSync(exclusiveFd);
			} finally {
				fs.closeSync(exclusiveFd);
			}
		} else {
			throw err;
		}
	} finally {
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			/* best-effort temp cleanup */
		}
	}
	try {
		fs.chmodSync(metaPath, 0o600);
	} catch {
		/* best-effort on NTFS / non-POSIX filesystems */
	}
}

export class CuePolicyReceiptLedger {
	private readonly baseDir: string;
	private readonly cueDbPath?: string;
	private readonly metaFile: string;
	private readonly intentFile: string;
	private readonly limits: CuePolicyReceiptLedgerLimits;
	private readonly options: CuePolicyReceiptLedgerOptions;
	private readonly core: MerkleCheckpointLedger<CuePolicyAnchorInfo>;

	constructor(options: CuePolicyReceiptLedgerOptions) {
		this.options = options;
		this.baseDir = path.resolve(options.baseDir);
		this.cueDbPath = options.cueDbPath;
		this.metaFile = path.join(this.baseDir, ANCHOR_META_FILENAME);
		this.intentFile = path.join(this.baseDir, ANCHOR_INTENT_FILENAME);
		this.limits = { ...CUE_POLICY_RECEIPT_LEDGER_LIMITS, ...options.limits };

		for (const value of Object.values(this.limits)) {
			if (!Number.isSafeInteger(value) || value < 1) {
				throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', 'Invalid policy ledger limit');
			}
		}

		this.core = new MerkleCheckpointLedger<CuePolicyAnchorInfo>({
			baseDir: this.baseDir,
			dbFilename: LEDGER_DB_FILENAME,
			lockFilename: LEDGER_LOCK_FILENAME,
			extraPrivateFiles: [this.metaFile, this.intentFile],
			pages: this.limits.pages,
			bucketEntries: this.limits.bucketEntries,
			label: 'Policy receipt',
			tags: {
				emptyLeaf: 'cue-policy-empty-leaf-v1',
				nodePrefix: 'cue-policy-node-v1:',
				entry: 'cue-policy-ledger-v1',
				bucket: 'cue-policy-bucket-v1',
			},
			schemaSql: POLICY_SCHEMA_SQL,
			createError: policyErrorFactory,
			resolveAnchor: ({ dbFile, emptyRoot, createInitialAnchor }) => {
				let existingMeta = readAnchorMeta(this.metaFile);
				const intent = readAnchorBinding(this.intentFile);
				if (existingMeta && intent && existingMeta.anchorKind !== intent.anchorKind) {
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt anchor kind does not match initialization intent'
					);
				}
				if (!existingMeta && fs.existsSync(dbFile)) {
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt database exists without anchor.meta.json; refusing unauthenticated open'
					);
				}

				const { anchor, anchorKind, explicitPolicyKeyFile } = this.resolveAnchorForOpen(
					existingMeta ?? intent
				);
				if (!existingMeta && !intent) {
					// Reserve only the storage kind, not an unverified key or initialized ledger.
					writeAnchorBindingExclusive(this.intentFile, {
						version: 1,
						anchorKind,
						createdAt: Date.now(),
					});
				}

				const priorAnchor = anchor.read();
				if (!priorAnchor) {
					if (existingMeta || fs.existsSync(dbFile)) {
						throw new CuePolicyError(
							'CUE_ANCHOR_UNAVAILABLE',
							`Policy receipt anchor checkpoint is missing for existing '${existingMeta?.anchorKind ?? anchorKind}' ledger.`
						);
					}
					const { anchor: initial, key } = createInitialAnchor();
					anchor.write(initial);
					if (canonicalJson(anchor.read()) !== canonicalJson(initial)) {
						throw new CuePolicyError(
							'CUE_ANCHOR_UNAVAILABLE',
							'Policy receipt initial checkpoint readback failed; initialization metadata was not published'
						);
					}
					const meta: CuePolicyAnchorMeta = {
						version: 1,
						anchorKind,
						keyFingerprint: computeKeyFingerprint(key),
						createdAt: Date.now(),
					};
					writeAnchorBindingExclusive(this.metaFile, meta);
					existingMeta = meta;
				} else if (!existingMeta) {
					// Anchor exists (e.g. reused keyring slot) while baseDir is fresh; bind meta if DB is still empty.
					if (fs.existsSync(dbFile)) {
						throw new CuePolicyError(
							'CUE_SAFETY_FLOOR_VIOLATION',
							'Policy receipt database exists without anchor.meta.json'
						);
					}
					const parsedSecret = JSON.parse(priorAnchor.installSecret) as MerkleCheckpoint;
					if (priorAnchor.epoch !== 0 || parsedSecret.root !== emptyRoot) {
						throw new CuePolicyError(
							'CUE_SAFETY_FLOOR_VIOLATION',
							'Policy receipt database was removed after checkpoint advanced'
						);
					}
					const meta: CuePolicyAnchorMeta = {
						version: 1,
						anchorKind,
						keyFingerprint: computeKeyFingerprint(parsedSecret.key),
						createdAt: Date.now(),
					};
					writeAnchorBindingExclusive(this.metaFile, meta);
					existingMeta = meta;
				} else if (
					!fs.existsSync(dbFile) &&
					!(priorAnchor.epoch === 0 && JSON.parse(priorAnchor.installSecret).root === emptyRoot)
				) {
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt database was removed'
					);
				}

				const expectedFingerprint = existingMeta.keyFingerprint;
				const anchorInfo: CuePolicyAnchorInfo = {
					anchorKind,
					keyFingerprint: expectedFingerprint,
					allowsTier3:
						anchorKind === 'keyring' || anchorKind === 'managed-host' || explicitPolicyKeyFile,
					explicitPolicyKeyFile,
				};

				return {
					anchor,
					context: anchorInfo,
					validateCheckpoint: (checkpoint) => {
						if (computeKeyFingerprint(checkpoint.key) !== expectedFingerprint) {
							throw new CuePolicyError(
								'CUE_SAFETY_FLOOR_VIOLATION',
								'Policy receipt anchor key fingerprint does not match anchor.meta.json'
							);
						}
					},
				};
			},
		});
	}

	private resolveAnchorForOpen(existingMeta: CuePolicyAnchorBinding | null): {
		anchor: AnchorStore;
		anchorKind: CueReceiptAnchorKind;
		explicitPolicyKeyFile: boolean;
	} {
		const {
			anchor: explicitAnchor,
			anchorKind: explicitKind,
			keyringAnchor,
			managedHostAnchor,
			policyKeyFilePath,
			allowLocalFileFallback = true,
		} = this.options;

		const defaultLocalKeyPath = path.join(this.baseDir, DEFAULT_LOCAL_KEY_FILENAME);

		// Both completed initialization and a pending intent bind the storage kind (INV-CUE-POL-06).
		if (existingMeta) {
			const required = existingMeta.anchorKind;

			if (explicitAnchor && explicitKind) {
				if (explicitKind !== required) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						`Policy receipt ledger is bound to '${required}' anchoring; refusing '${explicitKind}' access (INV-CUE-POL-06).`
					);
				}
				if (!explicitAnchor.available()) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						`Required '${required}' anchor is unavailable in this process.`
					);
				}
				return {
					anchor: explicitAnchor,
					anchorKind: required,
					explicitPolicyKeyFile: Boolean(policyKeyFilePath) && required === 'local-file',
				};
			}

			if (required === 'keyring') {
				if (!keyringAnchor?.available()) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						'Policy receipt ledger was initialized with OS keyring anchoring; refusing silent downgrade to local-file. Route writes through the live Maestro desktop WS bridge or use a dedicated headless data directory with --policy-key-file.'
					);
				}
				return { anchor: keyringAnchor, anchorKind: 'keyring', explicitPolicyKeyFile: false };
			}

			if (required === 'managed-host') {
				if (!managedHostAnchor?.available()) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						'Policy receipt ledger requires managed-host attestation anchor, which is unavailable in this process.'
					);
				}
				return {
					anchor: managedHostAnchor,
					anchorKind: 'managed-host',
					explicitPolicyKeyFile: false,
				};
			}

			// required === 'local-file'
			const keyPath = policyKeyFilePath ?? defaultLocalKeyPath;
			const localAnchor = createLocalFileAnchor(keyPath);
			if (!localAnchor.available()) {
				throw new CuePolicyError(
					'CUE_ANCHOR_UNAVAILABLE',
					`Policy receipt local key file is unavailable: ${path.basename(keyPath)}`
				);
			}
			return {
				anchor: localAnchor,
				anchorKind: 'local-file',
				explicitPolicyKeyFile: Boolean(policyKeyFilePath),
			};
		}

		// Fresh initialization: select the strongest available anchor.
		if (explicitAnchor && explicitKind) {
			if (!explicitAnchor.available()) {
				throw new CuePolicyError(
					'CUE_ANCHOR_UNAVAILABLE',
					`Configured '${explicitKind}' policy anchor is unavailable.`
				);
			}
			return {
				anchor: explicitAnchor,
				anchorKind: explicitKind,
				explicitPolicyKeyFile: Boolean(policyKeyFilePath) && explicitKind === 'local-file',
			};
		}

		if (managedHostAnchor?.available()) {
			return {
				anchor: managedHostAnchor,
				anchorKind: 'managed-host',
				explicitPolicyKeyFile: false,
			};
		}

		if (keyringAnchor?.available()) {
			return { anchor: keyringAnchor, anchorKind: 'keyring', explicitPolicyKeyFile: false };
		}

		if (policyKeyFilePath) {
			const explicitFileAnchor = createLocalFileAnchor(policyKeyFilePath);
			if (!explicitFileAnchor.available()) {
				throw new CuePolicyError(
					'CUE_ANCHOR_UNAVAILABLE',
					`Explicit policy key file path is unavailable: ${path.basename(policyKeyFilePath)}`
				);
			}
			return {
				anchor: explicitFileAnchor,
				anchorKind: 'local-file',
				explicitPolicyKeyFile: true,
			};
		}

		if (allowLocalFileFallback) {
			const localAnchor = createLocalFileAnchor(defaultLocalKeyPath);
			if (!localAnchor.available()) {
				throw new CuePolicyError(
					'CUE_ANCHOR_UNAVAILABLE',
					'Policy receipt local-file fallback anchor is unavailable.'
				);
			}
			return { anchor: localAnchor, anchorKind: 'local-file', explicitPolicyKeyFile: false };
		}

		throw new CuePolicyError(
			'CUE_ANCHOR_UNAVAILABLE',
			'No policy receipt anchor (keyring, managed-host, or local key file) is available.'
		);
	}

	private readCounts(db: Database.Database, checkpoint: MerkleCheckpoint): CountsState {
		const row = this.core.verifyKey(db, checkpoint, CUE_POLICY_META_COUNTS_KEY);
		if (!row) {
			return { total: 0, waiver: 0, audit: 0, meta: 0 };
		}
		return JSON.parse(row.value) as CountsState;
	}

	private commitChanges(
		session: MerkleSession<CuePolicyAnchorInfo>,
		changes: Array<{ key: string; kind: 'waiver' | 'audit' | 'meta'; value: string | null }>
	): void {
		const { db, checkpoint } = session;
		const counts = this.readCounts(db, checkpoint);
		const preparedRows = changes.map(({ key, kind, value }) => {
			if (value !== null && Buffer.byteLength(value, 'utf-8') > this.limits.valueBytes) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					`Policy receipt entry exceeds ${this.limits.valueBytes} byte limit`
				);
			}
			const existing = this.core.verifyKey(db, checkpoint, key);
			if (existing) {
				counts.total -= 1;
				if (existing.kind === 'waiver') counts.waiver -= 1;
				else if (existing.kind === 'audit') counts.audit -= 1;
				else if (existing.kind === 'meta') counts.meta -= 1;
			}
			if (value !== null) {
				counts.total += 1;
				counts[kind] += 1;
			}
			return { key, kind, value };
		});

		if (counts.total > this.limits.messages) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				`Policy receipt capacity reached (${this.limits.messages} entries)`
			);
		}

		this.core.commitTransaction(session, () => {
			for (const { key, kind, value } of preparedRows) {
				if (value === null) {
					db.prepare('DELETE FROM entries WHERE key=?').run(key);
				} else {
					const proof = this.core.digest(checkpoint, key, kind, value);
					const bucket = this.core.bucketOf(key);
					db.prepare(
						'INSERT INTO entries VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=excluded.value,proof=excluded.proof,bucket=excluded.bucket'
					).run(key, kind, value, proof, bucket);
				}
				this.core.updateTree(db, checkpoint, key);
			}

			const countsJson = canonicalJson(counts);
			const countsProof = this.core.digest(
				checkpoint,
				CUE_POLICY_META_COUNTS_KEY,
				'system',
				countsJson
			);
			db.prepare(
				'INSERT INTO entries VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=excluded.value,proof=excluded.proof,bucket=excluded.bucket'
			).run(
				CUE_POLICY_META_COUNTS_KEY,
				'system',
				countsJson,
				countsProof,
				this.core.bucketOf(CUE_POLICY_META_COUNTS_KEY)
			);
			return this.core.updateTree(db, checkpoint, CUE_POLICY_META_COUNTS_KEY);
		});
	}

	private waiverKey(waiverId: string): string {
		if (!waiverId || waiverId.length > 128 || /[\s\0]/.test(waiverId)) {
			throw new CuePolicyError('CUE_WAIVER_INVALID', 'Invalid waiverId');
		}
		return `${CUE_POLICY_WAIVER_KEY_PREFIX}${waiverId}`;
	}

	anchorInfo(): CuePolicyAnchorInfo {
		return this.core.use(({ context }) => context);
	}

	putWaiver(record: CueWaiverRecord): CueWaiverRecord {
		const key = this.waiverKey(record.waiverId);
		const serialized = canonicalJson(record);
		return this.core.use((session) => {
			const existing = this.core.verifyKey(session.db, session.checkpoint, key);
			if (existing) {
				if (canonicalJson(JSON.parse(existing.value)) === serialized) {
					return JSON.parse(existing.value) as CueWaiverRecord;
				}
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Waiver ${record.waiverId} already exists with different payload`
				);
			}
			this.commitChanges(session, [{ key, kind: 'waiver', value: serialized }]);
			return JSON.parse(serialized) as CueWaiverRecord;
		});
	}

	getWaiver(waiverId: string): CueWaiverRecord | null {
		const key = this.waiverKey(waiverId);
		return this.core.use(({ db, checkpoint }) => {
			const row = this.core.verifyKey(db, checkpoint, key);
			return row ? (JSON.parse(row.value) as CueWaiverRecord) : null;
		});
	}

	casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): CueWaiverRecord | null {
		const key = this.waiverKey(waiverId);
		const expectedJson = expected === null ? null : canonicalJson(expected);
		const nextJson = next === null ? null : canonicalJson(next);
		return this.core.use((session) => {
			const existing = this.core.verifyKey(session.db, session.checkpoint, key);
			const actualJson = existing ? canonicalJson(JSON.parse(existing.value)) : null;
			if (actualJson !== expectedJson) {
				throw new CuePolicyError(
					'CUE_ESCALATION_CONFLICT',
					`Waiver ${waiverId} compare-and-set conflict`
				);
			}
			this.commitChanges(session, [{ key, kind: 'waiver', value: nextJson }]);
			return nextJson ? (JSON.parse(nextJson) as CueWaiverRecord) : null;
		});
	}

	appendAudit(input: CuePolicyAuditAppendInput): CuePolicyAuditEvent {
		return this.core.use((session) => {
			const { db, checkpoint, context: anchorInfo } = session;
			const headRow = this.core.verifyKey(db, checkpoint, CUE_POLICY_META_AUDIT_HEAD_KEY);
			const head: AuditHeadState = headRow
				? (JSON.parse(headRow.value) as AuditHeadState)
				: { seq: 0, lastHash: '0'.repeat(64), count: 0 };

			const seq = head.seq + 1;
			const eventId = input.eventId ?? randomUUID();
			const timestamp = input.timestamp ?? Date.now();
			const details = input.details ?? {};

			const receiptId =
				'pr_' +
				createHash('sha256')
					.update(
						canonicalJson([
							'cue-policy-audit-v1',
							seq,
							eventId,
							head.lastHash,
							timestamp,
							input.kind,
							input.policyId,
							input.tier,
							input.chokePoint,
							input.actorSurface,
							input.waiverId ?? null,
							input.escalationId ?? null,
							input.runId ?? null,
							input.sessionId ?? null,
							input.subscriptionName ?? null,
							input.managedPolicyRevision,
							anchorInfo.anchorKind,
							details,
						])
					)
					.digest('hex')
					.slice(0, 32);

			const event: CuePolicyAuditEvent = {
				seq,
				eventId,
				receiptId,
				prevHash: head.lastHash,
				timestamp,
				kind: input.kind,
				policyId: input.policyId,
				tier: input.tier,
				chokePoint: input.chokePoint,
				actorSurface: input.actorSurface,
				...(input.waiverId !== undefined ? { waiverId: input.waiverId } : {}),
				...(input.escalationId !== undefined ? { escalationId: input.escalationId } : {}),
				...(input.runId !== undefined ? { runId: input.runId } : {}),
				...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
				...(input.subscriptionName !== undefined
					? { subscriptionName: input.subscriptionName }
					: {}),
				managedPolicyRevision: input.managedPolicyRevision,
				anchorKind: anchorInfo.anchorKind,
				details,
			};

			const eventJson = canonicalJson(event);
			const eventHash = createHash('sha256').update(eventJson).digest('hex');
			const auditKey = `${CUE_POLICY_AUDIT_KEY_PREFIX}${String(seq).padStart(12, '0')}:${eventId}`;
			const nextHead: AuditHeadState = {
				seq,
				lastHash: eventHash,
				count: head.count + 1,
			};

			this.commitChanges(session, [
				{ key: auditKey, kind: 'audit', value: eventJson },
				{ key: CUE_POLICY_META_AUDIT_HEAD_KEY, kind: 'meta', value: canonicalJson(nextHead) },
			]);

			return event;
		});
	}

	listByPrefix(
		prefix: string,
		options: CuePolicyListByPrefixOptions = {}
	): CuePolicyListByPrefixResult {
		const rawLimit = options.limit ?? 100;
		const limit = Math.max(1, Math.min(1000, Math.floor(rawLimit)));
		const reverse = options.reverse === true;
		const cursor = options.cursor;
		const upper = prefixUpperBound(prefix);

		return this.core.use(({ db, checkpoint }) => {
			// Verify counts entry so whole-table truncation cannot masquerade as an empty prefix.
			const counts = this.readCounts(db, checkpoint);
			const actualNonSystemCount = (
				db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind != 'system'").get() as {
					n: number;
				}
			).n;
			if (actualNonSystemCount !== counts.total) {
				this.core.markFailed();
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt entry count mismatch detected'
				);
			}

			const clauses: string[] = [];
			const params: Array<string | number> = [];

			if (prefix.length > 0) {
				clauses.push('key >= ?');
				params.push(prefix);
			}
			if (upper !== null) {
				clauses.push('key < ?');
				params.push(upper);
			}
			if (cursor !== undefined) {
				clauses.push(reverse ? 'key < ?' : 'key > ?');
				params.push(cursor);
			}

			const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
			const orderSql = reverse ? 'ORDER BY key DESC' : 'ORDER BY key ASC';
			params.push(limit + 1);

			const rows = db
				.prepare(
					`SELECT key, kind, value, proof, bucket FROM entries ${whereSql} ${orderSql} LIMIT ?`
				)
				.all(...params) as MerkleEntryRow[];

			const hasMore = rows.length > limit;
			const slice = hasMore ? rows.slice(0, limit) : rows;
			const verifiedBuckets = new Set<number>();

			const items = slice.map((row) => {
				const verified = this.core.verifyKey(db, checkpoint, row.key, verifiedBuckets);
				if (!verified || verified.value !== row.value) {
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt prefix row verification failed'
					);
				}
				return { key: verified.key, value: verified.value };
			});

			const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].key : null;
			return { items, nextCursor };
		});
	}

	installReaderFloor(cueDbPathOverride?: string): void {
		const targetPath = cueDbPathOverride ?? this.cueDbPath;
		if (!targetPath) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'cueDbPath is required to install Cue receipt reader floor'
			);
		}
		// Ensure ledger checkpoint is valid and anchored before locking cue.db views.
		this.anchorInfo();
		for (const candidate of [
			targetPath,
			`${targetPath}-wal`,
			`${targetPath}-shm`,
			`${targetPath}-journal`,
		]) {
			assertPolicyPrivatePath(candidate, false);
		}
		const cueDb = new Database(targetPath, { fileMustExist: true, timeout: 5000 });
		try {
			// Guard cue_policy_waivers and cue_event_queue without prematurely flipping
			// cue_plugin_receipts on plugin-free installs (so a future first-time plugin
			// CueReceiptLedger cutover does not mistake the view for a deleted plugin ledger).
			installCueReceiptReaderFloor(cueDb, ['cue_policy_waivers', 'cue_event_queue']);
		} finally {
			cueDb.close();
		}
	}

	verifyIntegrity(): CuePolicyIntegrityReport {
		return this.core.use(({ db, checkpoint, epoch, context: anchorInfo }) => {
			const counts = this.readCounts(db, checkpoint);
			const allRows = db
				.prepare('SELECT key, kind, value, proof, bucket FROM entries ORDER BY bucket ASC, key ASC')
				.all() as MerkleEntryRow[];

			const observed: CountsState = { total: 0, waiver: 0, audit: 0, meta: 0 };
			const byBucket = new Map<number, MerkleEntryRow[]>();

			for (const row of allRows) {
				const expectedBucket = this.core.bucketOf(row.key);
				if (
					row.bucket !== expectedBucket ||
					this.core.digest(checkpoint, row.key, row.kind, row.value) !== row.proof
				) {
					this.core.markFailed();
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt entry HMAC or bucket routing integrity failure'
					);
				}

				if (row.kind !== 'system') {
					observed.total += 1;
					if (row.kind === 'waiver') observed.waiver += 1;
					else if (row.kind === 'audit') observed.audit += 1;
					else if (row.kind === 'meta') observed.meta += 1;
				}

				let bucketRows = byBucket.get(row.bucket);
				if (!bucketRows) {
					bucketRows = [];
					byBucket.set(row.bucket, bucketRows);
				}
				bucketRows.push(row);
			}

			if (
				observed.total !== counts.total ||
				observed.waiver !== counts.waiver ||
				observed.audit !== counts.audit ||
				observed.meta !== counts.meta
			) {
				this.core.markFailed();
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt entry count integrity failure'
				);
			}

			// Reconstruct the full 16-level sparse Merkle tree from all verified entries
			// instead of trusting stored intermediate nodes in the `tree` table.
			const reconstructedRoot = this.core.reconstructRoot(byBucket);
			if (reconstructedRoot !== checkpoint.root) {
				this.core.markFailed();
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt full Merkle root reconstruction mismatch'
				);
			}

			const headRow = this.core.verifyKey(db, checkpoint, CUE_POLICY_META_AUDIT_HEAD_KEY);
			const head: AuditHeadState = headRow
				? (JSON.parse(headRow.value) as AuditHeadState)
				: { seq: 0, lastHash: '0'.repeat(64), count: 0 };

			return {
				ok: true,
				epoch,
				root: checkpoint.root,
				anchorKind: anchorInfo.anchorKind,
				keyFingerprint: anchorInfo.keyFingerprint,
				auditHeadSeq: head.seq,
				waiverCount: counts.waiver,
				auditCount: counts.audit,
			};
		});
	}
}
