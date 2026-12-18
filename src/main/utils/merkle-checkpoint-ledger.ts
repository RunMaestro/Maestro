/**
 * Canonical 16-level sparse Merkle + HMAC-SHA256 checkpointed SQLite ledger.
 *
 * Shared by HostReceiptLedger (`src/main/plugins/host-receipt-ledger.ts`) and
 * CuePolicyReceiptLedger (`src/main/cue/policy/cue-policy-receipt-ledger.ts`)
 * without coupling Cue Policy to plugins (INV-CUE-POL-01) or Electron.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { canonicalJson } from '../../shared/canonicalJson';
import type { Anchor, AnchorStore } from './keyring-anchor';

export interface MerkleCheckpoint {
	key: string;
	root: string;
	pending?: { root: string; epoch: number };
}

export interface MerkleEntryRow {
	key: string;
	kind: string;
	value: string;
	proof: string;
	bucket: number;
}

export interface MerkleDomainTags {
	emptyLeaf: string;
	nodePrefix: string;
	entry: string;
	bucket: string;
}

export type MerkleErrorKind = 'unavailable' | 'integrity';
export type MerkleErrorFactory = (kind: MerkleErrorKind, message: string) => Error;

export interface MerkleSession<TContext = undefined> {
	db: Database.Database;
	checkpoint: MerkleCheckpoint;
	epoch: number;
	anchor: AnchorStore;
	context: TContext;
}

export interface MerkleResolveAnchorHelpers {
	baseDir: string;
	dbFile: string;
	emptyRoot: string;
	createInitialAnchor: () => { anchor: Anchor; key: string };
}

export interface MerkleResolveAnchorResult<TContext = undefined> {
	anchor: AnchorStore;
	context: TContext;
	validateCheckpoint?: (checkpoint: MerkleCheckpoint) => void;
}

export interface MerkleCheckpointLedgerOptions<TContext = undefined> {
	baseDir: string;
	dbFilename: string;
	lockFilename: string;
	extraPrivateFiles?: string[];
	pages: number;
	bucketEntries: number;
	label: string;
	tags: MerkleDomainTags;
	schemaSql: string;
	createError?: MerkleErrorFactory;
	/** Latch the ledger as failed on a direct row HMAC mismatch (default true). */
	latchOnRowMismatch?: boolean;
	resolveAnchor: (helpers: MerkleResolveAnchorHelpers) => MerkleResolveAnchorResult<TContext>;
}

const defaultErrorFactory: MerkleErrorFactory = (_kind, message) => new Error(message);

/** Verify a path (if it exists) is not a symlink and matches the expected file/directory type. */
export function assertPrivatePath(
	candidate: string,
	expectDir: boolean,
	createError: MerkleErrorFactory = defaultErrorFactory,
	label = 'Ledger'
): void {
	try {
		const stat = fs.lstatSync(candidate);
		if (stat.isSymbolicLink() || (expectDir ? !stat.isDirectory() : !stat.isFile())) {
			throw createError(
				'integrity',
				`${label} path must be a private directory or regular file: ${path.basename(candidate)}`
			);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

export class MerkleCheckpointLedger<TContext = undefined> {
	readonly baseDir: string;
	readonly dbFile: string;
	readonly lockFile: string;
	readonly emptyRoot: string;

	private readonly extraPrivateFiles: string[];
	private readonly pages: number;
	private readonly bucketEntries: number;
	private readonly label: string;
	private readonly tags: MerkleDomainTags;
	private readonly schemaSql: string;
	private readonly createError: MerkleErrorFactory;
	private readonly latchOnRowMismatch: boolean;
	private readonly resolveAnchor: (
		helpers: MerkleResolveAnchorHelpers
	) => MerkleResolveAnchorResult<TContext>;
	private readonly empty: string[] = [];
	private failed = false;

	constructor(options: MerkleCheckpointLedgerOptions<TContext>) {
		this.baseDir = path.resolve(options.baseDir);
		this.dbFile = path.join(this.baseDir, options.dbFilename);
		this.lockFile = path.join(this.baseDir, options.lockFilename);
		this.extraPrivateFiles = options.extraPrivateFiles ?? [];
		this.pages = options.pages;
		this.bucketEntries = options.bucketEntries;
		this.label = options.label;
		this.tags = options.tags;
		this.schemaSql = options.schemaSql;
		this.createError = options.createError ?? defaultErrorFactory;
		this.latchOnRowMismatch = options.latchOnRowMismatch ?? true;
		this.resolveAnchor = options.resolveAnchor;

		this.empty[16] = createHash('sha256').update(this.tags.emptyLeaf).digest('hex');
		for (let depth = 15; depth >= 0; depth--) {
			this.empty[depth] = this.node(this.empty[depth + 1], this.empty[depth + 1]);
		}
		this.emptyRoot = this.empty[0];
	}

	markFailed(): void {
		this.failed = true;
	}

	digest(checkpoint: MerkleCheckpoint, key: string, kind: string, value: string): string {
		return createHmac('sha256', checkpoint.key)
			.update(canonicalJson([this.tags.entry, key, kind, value]))
			.digest('hex');
	}

	node(left: string, right: string): string {
		return createHash('sha256').update(`${this.tags.nodePrefix}${left}${right}`).digest('hex');
	}

	route(key: string): string {
		const prefixHex = createHash('sha256').update(key).digest('hex').slice(0, 4);
		return parseInt(prefixHex, 16).toString(2).padStart(16, '0');
	}

	bucketOf(key: string): number {
		return parseInt(this.route(key), 2);
	}

	bucketHash(db: Database.Database, checkpoint: MerkleCheckpoint, bucket: number): string {
		const rows = db
			.prepare('SELECT key,kind,value,proof FROM entries WHERE bucket=? ORDER BY key LIMIT ?')
			.all(bucket, this.bucketEntries + 1) as MerkleEntryRow[];
		if (rows.length > this.bucketEntries) {
			throw this.createError('integrity', `${this.label} index bucket capacity reached`);
		}
		if (rows.length === 0) return this.empty[16];
		for (const row of rows) {
			if (
				this.bucketOf(row.key) !== bucket ||
				this.digest(checkpoint, row.key, row.kind, row.value) !== row.proof
			) {
				throw this.createError('integrity', `${this.label} integrity failure`);
			}
		}
		return createHash('sha256')
			.update(canonicalJson([this.tags.bucket, rows.map((row) => [row.key, row.proof])]))
			.digest('hex');
	}

	verifyKey(
		db: Database.Database,
		checkpoint: MerkleCheckpoint,
		key: string,
		verifiedBuckets?: Set<number>
	): MerkleEntryRow | undefined {
		const row = db
			.prepare('SELECT key,kind,value,proof,bucket FROM entries WHERE key=?')
			.get(key) as MerkleEntryRow | undefined;
		if (row && this.digest(checkpoint, row.key, row.kind, row.value) !== row.proof) {
			if (this.latchOnRowMismatch) {
				this.failed = true;
			}
			throw this.createError('integrity', `${this.label} integrity failure`);
		}
		const route = this.route(key);
		const bucketNum = parseInt(route, 2);
		if (verifiedBuckets?.has(bucketNum)) {
			return row;
		}
		let root = this.bucketHash(db, checkpoint, bucketNum);
		const selectTreeHash = db.prepare('SELECT hash FROM tree WHERE prefix=?');
		for (let depth = 15; depth >= 0; depth--) {
			const bit = route[depth];
			const sibling = route.slice(0, depth) + (bit === '0' ? '1' : '0');
			const other = selectTreeHash.get(sibling) as { hash: string } | undefined;
			const hash = other?.hash ?? this.empty[depth + 1];
			root = bit === '0' ? this.node(root, hash) : this.node(hash, root);
		}
		if (root !== checkpoint.root) {
			this.failed = true;
			throw this.createError('integrity', `${this.label} rollback or deletion detected`);
		}
		verifiedBuckets?.add(bucketNum);
		return row;
	}

	updateTree(db: Database.Database, checkpoint: MerkleCheckpoint, key: string): string {
		const route = this.route(key);
		let root = this.bucketHash(db, checkpoint, parseInt(route, 2));
		const deleteTreeNode = db.prepare('DELETE FROM tree WHERE prefix=?');
		const upsertTreeNode = db.prepare(
			'INSERT INTO tree VALUES (?,?) ON CONFLICT(prefix) DO UPDATE SET hash=excluded.hash'
		);
		const selectTreeHash = db.prepare('SELECT hash FROM tree WHERE prefix=?');
		const writeNode = (prefix: string, hash: string, depth: number) => {
			if (hash === this.empty[depth]) {
				deleteTreeNode.run(prefix);
			} else {
				upsertTreeNode.run(prefix, hash);
			}
		};
		writeNode(route, root, 16);
		for (let depth = 15; depth >= 0; depth--) {
			const bit = route[depth];
			const sibling = route.slice(0, depth) + (bit === '0' ? '1' : '0');
			const other = selectTreeHash.get(sibling) as { hash: string } | undefined;
			const hash = other?.hash ?? this.empty[depth + 1];
			root = bit === '0' ? this.node(root, hash) : this.node(hash, root);
			writeNode(route.slice(0, depth), root, depth);
		}
		return root;
	}

	/** Reconstruct the full 16-level sparse Merkle root from verified bucket rows. */
	reconstructRoot(byBucket: Map<number, Array<{ key: string; proof: string }>>): string {
		let level = new Map<number, string>();
		for (const [bucket, bucketRows] of byBucket) {
			if (bucketRows.length > this.bucketEntries) {
				this.failed = true;
				throw this.createError('integrity', `${this.label} index bucket capacity exceeded`);
			}
			const leafHash = createHash('sha256')
				.update(canonicalJson([this.tags.bucket, bucketRows.map((r) => [r.key, r.proof])]))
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

		return level.get(0) ?? this.empty[0];
	}

	use<T>(action: (session: MerkleSession<TContext>) => T): T {
		if (this.failed) {
			throw this.createError(
				'integrity',
				`${this.label} ledger failed prior integrity verification`
			);
		}
		let db: Database.Database | undefined;
		let lock: Database.Database | undefined;
		try {
			assertPrivatePath(this.baseDir, true, this.createError, this.label);
			for (const candidate of [
				this.dbFile,
				`${this.dbFile}-wal`,
				`${this.dbFile}-shm`,
				`${this.dbFile}-journal`,
				this.lockFile,
				`${this.lockFile}-wal`,
				`${this.lockFile}-shm`,
				`${this.lockFile}-journal`,
				...this.extraPrivateFiles,
			]) {
				assertPrivatePath(candidate, false, this.createError, this.label);
			}

			// Hold a separate SQLite write lock across receipt commit AND native checkpoint
			// finalization/recovery. Another worker must never stabilize an obsolete base.
			// SQLite releases this kernel lock when a worker dies; it carries no authority.
			fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
			lock = new Database(this.lockFile, { timeout: 5000 });
			lock.pragma('cache_size = -1024');
			lock.exec('BEGIN EXCLUSIVE');

			const { anchor, context, validateCheckpoint } = this.resolveAnchor({
				baseDir: this.baseDir,
				dbFile: this.dbFile,
				emptyRoot: this.emptyRoot,
				createInitialAnchor: () => {
					const key = randomBytes(32).toString('hex');
					return {
						key,
						anchor: {
							installSecret: JSON.stringify({ key, root: this.emptyRoot }),
							epoch: 0,
						},
					};
				},
			});

			const current = anchor.read();
			if (!current) {
				throw this.createError('unavailable', `${this.label} checkpoint unavailable`);
			}
			const checkpoint = JSON.parse(current.installSecret) as MerkleCheckpoint;
			if (
				!/^[0-9a-f]{64}$/.test(checkpoint.key) ||
				!/^[0-9a-f]{64}$/.test(checkpoint.root) ||
				!Number.isSafeInteger(current.epoch) ||
				current.epoch < 0 ||
				(checkpoint.pending !== undefined &&
					(!/^[0-9a-f]{64}$/.test(checkpoint.pending.root) ||
						checkpoint.pending.epoch !== current.epoch + 1))
			) {
				throw this.createError('integrity', `${this.label} checkpoint invalid`);
			}

			validateCheckpoint?.(checkpoint);

			db = new Database(this.dbFile);
			if (db.pragma('page_size', { simple: true }) !== 4096) {
				throw this.createError('integrity', `${this.label} database page size unsupported`);
			}
			db.pragma('cache_size = -1024');
			db.pragma('journal_mode = WAL');
			db.pragma('synchronous = FULL');
			db.pragma(`max_page_count = ${this.pages}`);
			db.exec(`
				CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, root TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS tree (prefix TEXT PRIMARY KEY, hash TEXT NOT NULL);
				${this.schemaSql}
			`);

			const meta = db.prepare('SELECT epoch,root FROM meta WHERE id=1').get() as
				| { epoch: number; root: string }
				| undefined;
			if (!meta && current.epoch === 0 && checkpoint.root === this.emptyRoot) {
				db.prepare('INSERT INTO meta VALUES (1,0,?)').run(checkpoint.root);
			} else if (
				!meta ||
				!(
					(meta.epoch === current.epoch && meta.root === checkpoint.root) ||
					(checkpoint.pending &&
						meta.epoch === checkpoint.pending.epoch &&
						meta.root === checkpoint.pending.root)
				)
			) {
				throw this.createError('integrity', `${this.label} rollback detected`);
			}

			let activeCheckpoint = checkpoint;
			let activeEpoch = current.epoch;
			if (checkpoint.pending) {
				// A prepared transition was never acknowledged. Recover exactly its base or target;
				// stable checkpoints never accept their predecessor.
				const recovered = meta ?? { epoch: current.epoch, root: checkpoint.root };
				const stable: Anchor = {
					installSecret: JSON.stringify({ key: checkpoint.key, root: recovered.root }),
					epoch: recovered.epoch,
				};
				anchor.write(stable);
				if (canonicalJson(anchor.read()) !== canonicalJson(stable)) {
					throw this.createError('unavailable', `${this.label} checkpoint recovery failed`);
				}
				activeCheckpoint = { key: checkpoint.key, root: recovered.root };
				activeEpoch = recovered.epoch;
			}

			return action({
				db,
				checkpoint: activeCheckpoint,
				epoch: activeEpoch,
				anchor,
				context,
			});
		} finally {
			try {
				db?.close();
			} finally {
				lock?.close();
			}
		}
	}

	/**
	 * Execute a mutation callback inside a SQLite transaction with two-phase anchor
	 * prepare + finalize. The callback must return the new Merkle root.
	 */
	commitTransaction(session: MerkleSession<TContext>, mutate: () => string): string {
		const { db, checkpoint, epoch, anchor } = session;
		if (epoch >= Number.MAX_SAFE_INTEGER) {
			throw this.createError('integrity', `${this.label} checkpoint epoch exhausted`);
		}
		let root = checkpoint.root;
		db.transaction(() => {
			const current = anchor.read();
			const meta = db.prepare('SELECT epoch,root FROM meta WHERE id=1').get() as {
				epoch: number;
				root: string;
			};
			if (
				!current ||
				current.epoch !== epoch ||
				canonicalJson(JSON.parse(current.installSecret)) !== canonicalJson(checkpoint) ||
				meta.epoch !== epoch ||
				meta.root !== checkpoint.root
			) {
				throw this.createError('integrity', `${this.label} writer changed before commit`);
			}

			root = mutate();

			db.prepare('UPDATE meta SET epoch=?,root=? WHERE id=1').run(epoch + 1, root);
			const prepared: Anchor = {
				installSecret: JSON.stringify({
					key: checkpoint.key,
					root: checkpoint.root,
					pending: { root, epoch: epoch + 1 },
				}),
				epoch,
			};
			anchor.write(prepared);
			if (canonicalJson(anchor.read()) !== canonicalJson(prepared)) {
				throw this.createError('unavailable', `${this.label} checkpoint write failed`);
			}
		})();

		const finalized: Anchor = {
			installSecret: JSON.stringify({ key: checkpoint.key, root }),
			epoch: epoch + 1,
		};
		anchor.write(finalized);
		if (canonicalJson(anchor.read()) !== canonicalJson(finalized)) {
			throw this.createError('unavailable', `${this.label} checkpoint finalize failed`);
		}
		return root;
	}
}
