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
 */

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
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
import { installCueReceiptReaderFloor } from '../cue-receipt-schema';

export const CUE_POLICY_KEYRING_SERVICE = 'com.maestro.cue-policy-receipts';
export const CUE_POLICY_WAIVER_KEY_PREFIX = 'cue-policy:waiver:';
export const CUE_POLICY_AUDIT_KEY_PREFIX = 'cue-policy:audit:';
export const CUE_POLICY_META_AUDIT_HEAD_KEY = 'cue-policy:meta:audit-head';
export const CUE_POLICY_META_COUNTS_KEY = 'cue-policy:meta:counts';
export const CUE_POLICY_META_AUDIT_EPOCH_PREFIX = 'cue-policy:meta:audit-epoch:';

const ANCHOR_META_FILENAME = 'anchor.meta.json';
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

export interface CuePolicyAnchorMeta {
	version: 1;
	anchorKind: CueReceiptAnchorKind;
	keyFingerprint: string;
	createdAt: number;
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

interface EntryRow {
	key: string;
	kind: string;
	value: string;
	proof: string;
	bucket: number;
}

interface Checkpoint {
	key: string;
	root: string;
	pending?: { root: string; epoch: number };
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

function computeKeyFingerprint(hmacKey: string): string {
	return createHash('sha256').update(`cue-policy-key-fp-v1:${hmacKey}`).digest('hex');
}

function assertPrivatePath(candidate: string, expectDir: boolean): void {
	try {
		const stat = fs.lstatSync(candidate);
		if (stat.isSymbolicLink() || (expectDir ? !stat.isDirectory() : !stat.isFile())) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				`Policy receipt path must be a private ${expectDir ? 'directory' : 'regular file'}: ${path.basename(candidate)}`
			);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

function atomicWritePrivateFile(filePath: string, content: string, mode = 0o600): void {
	const dir = path.dirname(filePath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertPrivatePath(dir, true);
	assertPrivatePath(filePath, false);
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
	assertPrivatePath(candidate, false);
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
				assertPrivatePath(path.dirname(resolved), true);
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
				assertPrivatePath(resolved, false);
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

function readAnchorMeta(metaPath: string): CuePolicyAnchorMeta | null {
	assertPrivatePath(metaPath, false);
	if (!fs.existsSync(metaPath)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
	} catch {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			'Policy receipt anchor.meta.json is corrupt or unreadable'
		);
	}
	if (
		typeof parsed !== 'object' ||
		parsed === null ||
		(parsed as CuePolicyAnchorMeta).version !== 1 ||
		!VALID_ANCHOR_KINDS.has((parsed as CuePolicyAnchorMeta).anchorKind) ||
		typeof (parsed as CuePolicyAnchorMeta).keyFingerprint !== 'string' ||
		!/^[0-9a-f]{64}$/.test((parsed as CuePolicyAnchorMeta).keyFingerprint) ||
		typeof (parsed as CuePolicyAnchorMeta).createdAt !== 'number'
	) {
		throw new CuePolicyError(
			'CUE_SAFETY_FLOOR_VIOLATION',
			'Policy receipt anchor.meta.json failed schema verification'
		);
	}
	return parsed as CuePolicyAnchorMeta;
}

function writeAnchorMetaExclusive(metaPath: string, meta: CuePolicyAnchorMeta): void {
	const dir = path.dirname(metaPath);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertPrivatePath(dir, true);
	assertPrivatePath(metaPath, false);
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
	private readonly file: string;
	private readonly lockFile: string;
	private readonly metaFile: string;
	private readonly limits: CuePolicyReceiptLedgerLimits;
	private readonly empty: string[] = [];
	private readonly options: CuePolicyReceiptLedgerOptions;
	private failed = false;

	constructor(options: CuePolicyReceiptLedgerOptions) {
		this.options = options;
		this.baseDir = path.resolve(options.baseDir);
		this.cueDbPath = options.cueDbPath;
		this.file = path.join(this.baseDir, LEDGER_DB_FILENAME);
		this.lockFile = path.join(this.baseDir, LEDGER_LOCK_FILENAME);
		this.metaFile = path.join(this.baseDir, ANCHOR_META_FILENAME);
		this.limits = { ...CUE_POLICY_RECEIPT_LEDGER_LIMITS, ...options.limits };

		for (const value of Object.values(this.limits)) {
			if (!Number.isSafeInteger(value) || value < 1) {
				throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', 'Invalid policy ledger limit');
			}
		}

		this.empty[16] = createHash('sha256').update('cue-policy-empty-leaf-v1').digest('hex');
		for (let depth = 15; depth >= 0; depth--) {
			this.empty[depth] = this.node(this.empty[depth + 1], this.empty[depth + 1]);
		}
	}

	private digest(checkpoint: Checkpoint, key: string, kind: string, value: string): string {
		return createHmac('sha256', checkpoint.key)
			.update(canonicalJson(['cue-policy-ledger-v1', key, kind, value]))
			.digest('hex');
	}

	private node(left: string, right: string): string {
		return createHash('sha256').update(`cue-policy-node-v1:${left}${right}`).digest('hex');
	}

	private route(key: string): string {
		return [...createHash('sha256').update(key).digest().subarray(0, 2)]
			.map((n) => n.toString(2).padStart(8, '0'))
			.join('');
	}

	private resolveAnchorForOpen(existingMeta: CuePolicyAnchorMeta | null): {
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

		// When anchor.meta.json exists, EVERY process MUST match its anchorKind (INV-CUE-POL-06).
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

	private bucketHash(db: Database.Database, checkpoint: Checkpoint, bucket: number): string {
		const rows = db
			.prepare('SELECT key,kind,value,proof FROM entries WHERE bucket=? ORDER BY key LIMIT ?')
			.all(bucket, this.limits.bucketEntries + 1) as EntryRow[];
		if (rows.length > this.limits.bucketEntries) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Policy receipt index bucket capacity reached'
			);
		}
		if (rows.length === 0) return this.empty[16];
		for (const row of rows) {
			if (
				parseInt(this.route(row.key), 2) !== bucket ||
				this.digest(checkpoint, row.key, row.kind, row.value) !== row.proof
			) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt entry integrity failure'
				);
			}
		}
		return createHash('sha256')
			.update(canonicalJson(['cue-policy-bucket-v1', rows.map((r) => [r.key, r.proof])]))
			.digest('hex');
	}

	private verifyKey(
		db: Database.Database,
		checkpoint: Checkpoint,
		key: string,
		verifiedBuckets?: Set<number>
	): EntryRow | undefined {
		const row = db
			.prepare('SELECT key,kind,value,proof,bucket FROM entries WHERE key=?')
			.get(key) as EntryRow | undefined;
		if (row && this.digest(checkpoint, row.key, row.kind, row.value) !== row.proof) {
			this.failed = true;
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Policy receipt HMAC verification failed'
			);
		}
		const route = this.route(key);
		const bucketNum = parseInt(route, 2);
		if (verifiedBuckets?.has(bucketNum)) {
			return row;
		}
		let root = this.bucketHash(db, checkpoint, bucketNum);
		for (let depth = 15; depth >= 0; depth--) {
			const bit = route[depth];
			const sibling = route.slice(0, depth) + (bit === '0' ? '1' : '0');
			const other = db.prepare('SELECT hash FROM tree WHERE prefix=?').get(sibling) as
				| { hash: string }
				| undefined;
			const hash = other?.hash ?? this.empty[depth + 1];
			root = bit === '0' ? this.node(root, hash) : this.node(hash, root);
		}
		if (root !== checkpoint.root) {
			this.failed = true;
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Policy receipt Merkle rollback or deletion detected'
			);
		}
		verifiedBuckets?.add(bucketNum);
		return row;
	}

	private updateTree(db: Database.Database, checkpoint: Checkpoint, key: string): string {
		const route = this.route(key);
		let root = this.bucketHash(db, checkpoint, parseInt(route, 2));
		const writeNode = (prefix: string, hash: string, depth: number) => {
			if (hash === this.empty[depth]) {
				db.prepare('DELETE FROM tree WHERE prefix=?').run(prefix);
			} else {
				db.prepare(
					'INSERT INTO tree VALUES (?,?) ON CONFLICT(prefix) DO UPDATE SET hash=excluded.hash'
				).run(prefix, hash);
			}
		};
		writeNode(route, root, 16);
		for (let depth = 15; depth >= 0; depth--) {
			const bit = route[depth];
			const sibling = route.slice(0, depth) + (bit === '0' ? '1' : '0');
			const other = db.prepare('SELECT hash FROM tree WHERE prefix=?').get(sibling) as
				| { hash: string }
				| undefined;
			const hash = other?.hash ?? this.empty[depth + 1];
			root = bit === '0' ? this.node(root, hash) : this.node(hash, root);
			writeNode(route.slice(0, depth), root, depth);
		}
		return root;
	}

	private use<T>(
		action: (ctx: {
			db: Database.Database;
			checkpoint: Checkpoint;
			epoch: number;
			anchor: AnchorStore;
			anchorInfo: CuePolicyAnchorInfo;
		}) => T
	): T {
		if (this.failed) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Policy receipt ledger failed prior integrity verification'
			);
		}
		let db: Database.Database | undefined;
		let lock: Database.Database | undefined;
		try {
			assertPrivatePath(this.baseDir, true);
			for (const candidate of [
				this.file,
				`${this.file}-wal`,
				`${this.file}-shm`,
				`${this.file}-journal`,
				this.lockFile,
				`${this.lockFile}-wal`,
				`${this.lockFile}-shm`,
				`${this.lockFile}-journal`,
				this.metaFile,
			]) {
				assertPrivatePath(candidate, false);
			}

			fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
			lock = new Database(this.lockFile, { timeout: 5000 });
			lock.exec('BEGIN EXCLUSIVE');

			let existingMeta = readAnchorMeta(this.metaFile);
			if (!existingMeta && fs.existsSync(this.file)) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt database exists without anchor.meta.json; refusing unauthenticated open'
				);
			}

			const { anchor, anchorKind, explicitPolicyKeyFile } = this.resolveAnchorForOpen(existingMeta);

			const priorAnchor = anchor.read();
			if (!priorAnchor) {
				if (existingMeta || fs.existsSync(this.file)) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						`Policy receipt anchor checkpoint is missing for existing '${existingMeta?.anchorKind ?? anchorKind}' ledger.`
					);
				}
				const key = randomBytes(32).toString('hex');
				const initial: Anchor = {
					installSecret: JSON.stringify({ key, root: this.empty[0] }),
					epoch: 0,
				};
				anchor.write(initial);
				const meta: CuePolicyAnchorMeta = {
					version: 1,
					anchorKind,
					keyFingerprint: computeKeyFingerprint(key),
					createdAt: Date.now(),
				};
				writeAnchorMetaExclusive(this.metaFile, meta);
				existingMeta = meta;
			} else if (!existingMeta) {
				// Anchor exists (e.g. reused keyring slot) while baseDir is fresh; bind meta if DB is still empty.
				if (fs.existsSync(this.file)) {
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt database exists without anchor.meta.json'
					);
				}
				const parsedSecret = JSON.parse(priorAnchor.installSecret) as Checkpoint;
				if (priorAnchor.epoch !== 0 || parsedSecret.root !== this.empty[0]) {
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
				writeAnchorMetaExclusive(this.metaFile, meta);
				existingMeta = meta;
			} else if (
				!fs.existsSync(this.file) &&
				!(priorAnchor.epoch === 0 && JSON.parse(priorAnchor.installSecret).root === this.empty[0])
			) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt database was removed'
				);
			}

			const current = anchor.read();
			if (!current) {
				throw new CuePolicyError('CUE_ANCHOR_UNAVAILABLE', 'Policy receipt checkpoint unavailable');
			}
			const checkpoint = JSON.parse(current.installSecret) as Checkpoint;
			if (
				!/^[0-9a-f]{64}$/.test(checkpoint.key) ||
				!/^[0-9a-f]{64}$/.test(checkpoint.root) ||
				!Number.isSafeInteger(current.epoch) ||
				current.epoch < 0 ||
				(checkpoint.pending !== undefined &&
					(!/^[0-9a-f]{64}$/.test(checkpoint.pending.root) ||
						checkpoint.pending.epoch !== current.epoch + 1))
			) {
				throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', 'Policy receipt checkpoint invalid');
			}

			const fingerprint = computeKeyFingerprint(checkpoint.key);
			if (fingerprint !== existingMeta.keyFingerprint) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt anchor key fingerprint does not match anchor.meta.json'
				);
			}

			db = new Database(this.file);
			if (db.pragma('page_size', { simple: true }) !== 4096) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt database page size unsupported'
				);
			}
			db.pragma('journal_mode = WAL');
			db.pragma('synchronous = FULL');
			db.pragma(`max_page_count = ${this.limits.pages}`);
			db.exec(`
				CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, root TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, proof TEXT NOT NULL, bucket INTEGER NOT NULL);
				CREATE INDEX IF NOT EXISTS policy_bucket ON entries(bucket);
				CREATE TABLE IF NOT EXISTS tree (prefix TEXT PRIMARY KEY, hash TEXT NOT NULL);
			`);

			const metaRow = db.prepare('SELECT epoch,root FROM meta WHERE id=1').get() as
				| { epoch: number; root: string }
				| undefined;
			if (!metaRow && current.epoch === 0 && checkpoint.root === this.empty[0]) {
				db.prepare('INSERT INTO meta VALUES (1,0,?)').run(checkpoint.root);
			} else if (
				!metaRow ||
				!(
					(metaRow.epoch === current.epoch && metaRow.root === checkpoint.root) ||
					(checkpoint.pending &&
						metaRow.epoch === checkpoint.pending.epoch &&
						metaRow.root === checkpoint.pending.root)
				)
			) {
				throw new CuePolicyError('CUE_SAFETY_FLOOR_VIOLATION', 'Policy receipt rollback detected');
			}

			let activeCheckpoint = checkpoint;
			let activeEpoch = current.epoch;
			if (checkpoint.pending) {
				const recovered = metaRow ?? { epoch: current.epoch, root: checkpoint.root };
				const stable: Anchor = {
					installSecret: JSON.stringify({ key: checkpoint.key, root: recovered.root }),
					epoch: recovered.epoch,
				};
				anchor.write(stable);
				if (canonicalJson(anchor.read()) !== canonicalJson(stable)) {
					throw new CuePolicyError(
						'CUE_ANCHOR_UNAVAILABLE',
						'Policy receipt checkpoint recovery failed'
					);
				}
				activeCheckpoint = { key: checkpoint.key, root: recovered.root };
				activeEpoch = recovered.epoch;
			}

			const anchorInfo: CuePolicyAnchorInfo = {
				anchorKind,
				keyFingerprint: fingerprint,
				allowsTier3:
					anchorKind === 'keyring' || anchorKind === 'managed-host' || explicitPolicyKeyFile,
				explicitPolicyKeyFile,
			};

			return action({
				db,
				checkpoint: activeCheckpoint,
				epoch: activeEpoch,
				anchor,
				anchorInfo,
			});
		} finally {
			try {
				db?.close();
			} finally {
				lock?.close();
			}
		}
	}

	private readCounts(db: Database.Database, checkpoint: Checkpoint): CountsState {
		const row = this.verifyKey(db, checkpoint, CUE_POLICY_META_COUNTS_KEY);
		if (!row) {
			return { total: 0, waiver: 0, audit: 0, meta: 0 };
		}
		return JSON.parse(row.value) as CountsState;
	}

	private commitChanges(
		db: Database.Database,
		checkpoint: Checkpoint,
		epoch: number,
		anchor: AnchorStore,
		changes: Array<{ key: string; kind: 'waiver' | 'audit' | 'meta'; value: string | null }>
	): void {
		if (epoch >= Number.MAX_SAFE_INTEGER) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Policy receipt checkpoint epoch exhausted'
			);
		}
		const counts = this.readCounts(db, checkpoint);
		const preparedRows = changes.map(({ key, kind, value }) => {
			if (value !== null && Buffer.byteLength(value, 'utf-8') > this.limits.valueBytes) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					`Policy receipt entry exceeds ${this.limits.valueBytes} byte limit`
				);
			}
			const existing = this.verifyKey(db, checkpoint, key);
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

		let root = checkpoint.root;
		db.transaction(() => {
			const current = anchor.read();
			const metaRow = db.prepare('SELECT epoch,root FROM meta WHERE id=1').get() as {
				epoch: number;
				root: string;
			};
			if (
				!current ||
				current.epoch !== epoch ||
				canonicalJson(JSON.parse(current.installSecret)) !== canonicalJson(checkpoint) ||
				metaRow.epoch !== epoch ||
				metaRow.root !== checkpoint.root
			) {
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt writer changed before commit'
				);
			}

			for (const { key, kind, value } of preparedRows) {
				if (value === null) {
					db.prepare('DELETE FROM entries WHERE key=?').run(key);
				} else {
					const proof = this.digest(checkpoint, key, kind, value);
					const bucket = parseInt(this.route(key), 2);
					db.prepare(
						'INSERT INTO entries VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=excluded.value,proof=excluded.proof,bucket=excluded.bucket'
					).run(key, kind, value, proof, bucket);
				}
				root = this.updateTree(db, checkpoint, key);
			}

			const countsJson = canonicalJson(counts);
			const countsProof = this.digest(checkpoint, CUE_POLICY_META_COUNTS_KEY, 'system', countsJson);
			db.prepare(
				'INSERT INTO entries VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=excluded.value,proof=excluded.proof,bucket=excluded.bucket'
			).run(
				CUE_POLICY_META_COUNTS_KEY,
				'system',
				countsJson,
				countsProof,
				parseInt(this.route(CUE_POLICY_META_COUNTS_KEY), 2)
			);
			root = this.updateTree(db, checkpoint, CUE_POLICY_META_COUNTS_KEY);

			db.prepare('UPDATE meta SET epoch=?,root=? WHERE id=1').run(epoch + 1, root);
			const preparedAnchor: Anchor = {
				installSecret: JSON.stringify({
					key: checkpoint.key,
					root: checkpoint.root,
					pending: { root, epoch: epoch + 1 },
				}),
				epoch,
			};
			anchor.write(preparedAnchor);
			if (canonicalJson(anchor.read()) !== canonicalJson(preparedAnchor)) {
				throw new CuePolicyError(
					'CUE_ANCHOR_UNAVAILABLE',
					'Policy receipt checkpoint write failed'
				);
			}
		})();

		const finalized: Anchor = {
			installSecret: JSON.stringify({ key: checkpoint.key, root }),
			epoch: epoch + 1,
		};
		anchor.write(finalized);
		if (canonicalJson(anchor.read()) !== canonicalJson(finalized)) {
			throw new CuePolicyError(
				'CUE_ANCHOR_UNAVAILABLE',
				'Policy receipt checkpoint finalize failed'
			);
		}
	}

	private waiverKey(waiverId: string): string {
		if (!waiverId || waiverId.length > 128 || /[\s\0]/.test(waiverId)) {
			throw new CuePolicyError('CUE_WAIVER_INVALID', 'Invalid waiverId');
		}
		return `${CUE_POLICY_WAIVER_KEY_PREFIX}${waiverId}`;
	}

	anchorInfo(): CuePolicyAnchorInfo {
		return this.use(({ anchorInfo }) => anchorInfo);
	}

	putWaiver(record: CueWaiverRecord): CueWaiverRecord {
		const key = this.waiverKey(record.waiverId);
		const serialized = canonicalJson(record);
		return this.use(({ db, checkpoint, epoch, anchor }) => {
			const existing = this.verifyKey(db, checkpoint, key);
			if (existing) {
				if (canonicalJson(JSON.parse(existing.value)) === serialized) {
					return JSON.parse(existing.value) as CueWaiverRecord;
				}
				throw new CuePolicyError(
					'CUE_WAIVER_INVALID',
					`Waiver ${record.waiverId} already exists with different payload`
				);
			}
			this.commitChanges(db, checkpoint, epoch, anchor, [
				{ key, kind: 'waiver', value: serialized },
			]);
			return JSON.parse(serialized) as CueWaiverRecord;
		});
	}

	getWaiver(waiverId: string): CueWaiverRecord | null {
		const key = this.waiverKey(waiverId);
		return this.use(({ db, checkpoint }) => {
			const row = this.verifyKey(db, checkpoint, key);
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
		return this.use(({ db, checkpoint, epoch, anchor }) => {
			const existing = this.verifyKey(db, checkpoint, key);
			const actualJson = existing ? canonicalJson(JSON.parse(existing.value)) : null;
			if (actualJson !== expectedJson) {
				throw new CuePolicyError(
					'CUE_ESCALATION_CONFLICT',
					`Waiver ${waiverId} compare-and-set conflict`
				);
			}
			this.commitChanges(db, checkpoint, epoch, anchor, [{ key, kind: 'waiver', value: nextJson }]);
			return nextJson ? (JSON.parse(nextJson) as CueWaiverRecord) : null;
		});
	}

	appendAudit(input: CuePolicyAuditAppendInput): CuePolicyAuditEvent {
		return this.use(({ db, checkpoint, epoch, anchor, anchorInfo }) => {
			const headRow = this.verifyKey(db, checkpoint, CUE_POLICY_META_AUDIT_HEAD_KEY);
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

			this.commitChanges(db, checkpoint, epoch, anchor, [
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

		return this.use(({ db, checkpoint }) => {
			// Verify counts entry so whole-table truncation cannot masquerade as an empty prefix.
			const counts = this.readCounts(db, checkpoint);
			const actualNonSystemCount = (
				db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind != 'system'").get() as {
					n: number;
				}
			).n;
			if (actualNonSystemCount !== counts.total) {
				this.failed = true;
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
				.all(...params) as EntryRow[];

			const hasMore = rows.length > limit;
			const slice = hasMore ? rows.slice(0, limit) : rows;
			const verifiedBuckets = new Set<number>();

			const items = slice.map((row) => {
				const verified = this.verifyKey(db, checkpoint, row.key, verifiedBuckets);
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
			assertPrivatePath(candidate, false);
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
		return this.use(({ db, checkpoint, epoch, anchorInfo }) => {
			const counts = this.readCounts(db, checkpoint);
			const allRows = db
				.prepare('SELECT key, kind, value, proof, bucket FROM entries ORDER BY bucket ASC, key ASC')
				.all() as EntryRow[];

			const observed: CountsState = { total: 0, waiver: 0, audit: 0, meta: 0 };
			const byBucket = new Map<number, EntryRow[]>();

			for (const row of allRows) {
				const expectedBucket = parseInt(this.route(row.key), 2);
				if (
					row.bucket !== expectedBucket ||
					this.digest(checkpoint, row.key, row.kind, row.value) !== row.proof
				) {
					this.failed = true;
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
				this.failed = true;
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt entry count integrity failure'
				);
			}

			// Reconstruct the full 16-level sparse Merkle tree from all verified entries
			// instead of trusting stored intermediate nodes in the `tree` table.
			let level = new Map<number, string>();
			for (const [bucket, bucketRows] of byBucket) {
				if (bucketRows.length > this.limits.bucketEntries) {
					this.failed = true;
					throw new CuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						'Policy receipt index bucket capacity exceeded'
					);
				}
				const leafHash = createHash('sha256')
					.update(canonicalJson(['cue-policy-bucket-v1', bucketRows.map((r) => [r.key, r.proof])]))
					.digest('hex');
				if (leafHash !== this.empty[16]) {
					level.set(bucket, leafHash);
				}
			}

			for (let depth = 15; depth >= 0; depth--) {
				const nextLevel = new Map<number, string>();
				const parents = new Set<number>();
				for (const idx of level.keys()) {
					parents.add(idx >> 1);
				}
				for (const parent of parents) {
					const left = level.get(parent << 1) ?? this.empty[depth + 1];
					const right = level.get((parent << 1) | 1) ?? this.empty[depth + 1];
					const hash = this.node(left, right);
					if (hash !== this.empty[depth]) {
						nextLevel.set(parent, hash);
					}
				}
				level = nextLevel;
			}

			const reconstructedRoot = level.get(0) ?? this.empty[0];
			if (reconstructedRoot !== checkpoint.root) {
				this.failed = true;
				throw new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Policy receipt full Merkle root reconstruction mismatch'
				);
			}

			const headRow = this.verifyKey(db, checkpoint, CUE_POLICY_META_AUDIT_HEAD_KEY);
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
