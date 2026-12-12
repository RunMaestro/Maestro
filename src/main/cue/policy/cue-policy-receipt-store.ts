/**
 * Plugin-free client for `CuePolicyReceiptLedger` (`PM-01`).
 *
 * Provides:
 * - `CuePolicyReceiptStore`: worker-thread transport talking to `cue-policy-receipt-worker.js`
 *   with zero coupling to plugin `AuthorizationStore` or `HostReceiptLedgerClient`.
 * - `InProcessCuePolicyReceiptStore`: direct async wrapper around `CuePolicyReceiptLedger`
 *   for offline CLI utilities and isolated tests.
 */

import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type {
	CuePolicyAuditEvent,
	CuePolicyErrorCode,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import {
	CuePolicyError,
	type CuePolicyAnchorInfo,
	type CuePolicyAuditAppendInput,
	type CuePolicyIntegrityReport,
	type CuePolicyListByPrefixOptions,
	type CuePolicyListByPrefixResult,
	type CuePolicyReceiptLedger,
	type CuePolicyReceiptLedgerLimits,
} from './cue-policy-receipt-ledger';

export interface CuePolicyReceiptBackend {
	anchorInfo(): Promise<CuePolicyAnchorInfo>;
	putWaiver(record: CueWaiverRecord): Promise<CueWaiverRecord>;
	getWaiver(waiverId: string): Promise<CueWaiverRecord | null>;
	casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null>;
	appendAudit(input: CuePolicyAuditAppendInput): Promise<CuePolicyAuditEvent>;
	listByPrefix(
		prefix: string,
		options?: CuePolicyListByPrefixOptions
	): Promise<CuePolicyListByPrefixResult>;
	installReaderFloor(cueDbPath?: string): Promise<void>;
	verifyIntegrity(): Promise<CuePolicyIntegrityReport>;
	dispose(): Promise<void>;
}

export interface CuePolicyReceiptStoreOptions {
	baseDir: string;
	cueDbPath?: string;
	policyKeyFilePath?: string;
	allowLocalFileFallback?: boolean;
	limits?: Partial<CuePolicyReceiptLedgerLimits>;
	/** Override worker script path (used by tests with bundled worker fixtures). */
	scriptPath?: string;
}

const MAX_PENDING_CALLS = 128;
const WORKER_IDLE_MS = 30_000;

interface WorkerResponse {
	id: number;
	value: unknown;
	error?: string;
	errorCode?: CuePolicyErrorCode;
}

/**
 * Main-process/CLI worker-thread client backed by `cue-policy-receipt-worker.js`.
 * Strictly Electron-free and decoupled from plugin stores.
 */
export class CuePolicyReceiptStore implements CuePolicyReceiptBackend {
	private worker?: Worker;
	private seq = 0;
	private readonly pending = new Map<
		number,
		{ resolve: (value: unknown) => void; reject: (error: Error) => void }
	>();
	private idleTimer?: ReturnType<typeof setTimeout>;
	private readonly scriptPath: string;
	private readonly workerData: Record<string, unknown>;

	constructor(options: CuePolicyReceiptStoreOptions) {
		this.scriptPath = options.scriptPath ?? path.join(__dirname, 'cue-policy-receipt-worker.js');
		this.workerData = {
			baseDir: options.baseDir,
			...(options.cueDbPath !== undefined ? { cueDbPath: options.cueDbPath } : {}),
			...(options.policyKeyFilePath !== undefined
				? { policyKeyFilePath: options.policyKeyFilePath }
				: {}),
			...(options.allowLocalFileFallback !== undefined
				? { allowLocalFileFallback: options.allowLocalFileFallback }
				: {}),
			...(options.limits !== undefined ? { limits: options.limits } : {}),
		};
	}

	private call<T>(method: string, ...args: unknown[]): Promise<T> {
		if (this.pending.size >= MAX_PENDING_CALLS) {
			return Promise.reject(
				new CuePolicyError(
					'CUE_SAFETY_FLOOR_VIOLATION',
					'Cue policy receipt queue capacity reached'
				)
			);
		}
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (!this.worker) {
			const worker = new Worker(this.scriptPath, {
				workerData: this.workerData,
			});
			this.worker = worker;
			const failAll = (reason?: unknown) => {
				if (this.worker !== worker) return;
				this.worker = undefined;
				const message =
					reason instanceof Error
						? `Cue policy receipt worker unavailable: ${reason.message}`
						: 'Cue policy receipt worker unavailable';
				for (const item of this.pending.values()) {
					item.reject(new CuePolicyError('CUE_ANCHOR_UNAVAILABLE', message));
				}
				this.pending.clear();
			};
			worker.on('error', failAll);
			worker.on('exit', () => failAll());
			worker.on('message', (response: WorkerResponse) => {
				const item = this.pending.get(response.id);
				if (!item) return;
				this.pending.delete(response.id);
				if (response.error) {
					if (response.errorCode) {
						item.reject(new CuePolicyError(response.errorCode, response.error));
					} else {
						item.reject(new Error(response.error));
					}
				} else {
					item.resolve(response.value);
				}
				if (this.pending.size === 0) {
					this.idleTimer = setTimeout(() => {
						if (this.worker === worker) {
							this.worker = undefined;
							void worker.terminate();
						}
					}, WORKER_IDLE_MS).unref();
				}
			});
			worker.unref();
		}

		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
			try {
				this.worker!.postMessage({ id, method, args });
			} catch (error) {
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	anchorInfo(): Promise<CuePolicyAnchorInfo> {
		return this.call('anchorInfo');
	}

	putWaiver(record: CueWaiverRecord): Promise<CueWaiverRecord> {
		return this.call('putWaiver', record);
	}

	getWaiver(waiverId: string): Promise<CueWaiverRecord | null> {
		return this.call('getWaiver', waiverId);
	}

	casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null> {
		return this.call('casWaiver', waiverId, expected, next);
	}

	appendAudit(input: CuePolicyAuditAppendInput): Promise<CuePolicyAuditEvent> {
		return this.call('appendAudit', input);
	}

	listByPrefix(
		prefix: string,
		options?: CuePolicyListByPrefixOptions
	): Promise<CuePolicyListByPrefixResult> {
		return this.call('listByPrefix', prefix, options);
	}

	installReaderFloor(cueDbPath?: string): Promise<void> {
		return this.call('installReaderFloor', cueDbPath);
	}

	verifyIntegrity(): Promise<CuePolicyIntegrityReport> {
		return this.call('verifyIntegrity');
	}

	async dispose(): Promise<void> {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		const worker = this.worker;
		this.worker = undefined;
		for (const item of this.pending.values()) {
			item.reject(new CuePolicyError('CUE_ANCHOR_UNAVAILABLE', 'Cue policy receipt worker closed'));
		}
		this.pending.clear();
		await worker?.terminate();
	}
}

/**
 * Direct in-process backend wrapping `CuePolicyReceiptLedger`.
 * Useful for short-lived offline CLI commands and deterministic unit tests.
 */
export class InProcessCuePolicyReceiptStore implements CuePolicyReceiptBackend {
	constructor(private readonly ledger: CuePolicyReceiptLedger) {}

	async anchorInfo(): Promise<CuePolicyAnchorInfo> {
		return this.ledger.anchorInfo();
	}

	async putWaiver(record: CueWaiverRecord): Promise<CueWaiverRecord> {
		return this.ledger.putWaiver(record);
	}

	async getWaiver(waiverId: string): Promise<CueWaiverRecord | null> {
		return this.ledger.getWaiver(waiverId);
	}

	async casWaiver(
		waiverId: string,
		expected: CueWaiverRecord | null,
		next: CueWaiverRecord | null
	): Promise<CueWaiverRecord | null> {
		return this.ledger.casWaiver(waiverId, expected, next);
	}

	async appendAudit(input: CuePolicyAuditAppendInput): Promise<CuePolicyAuditEvent> {
		return this.ledger.appendAudit(input);
	}

	async listByPrefix(
		prefix: string,
		options?: CuePolicyListByPrefixOptions
	): Promise<CuePolicyListByPrefixResult> {
		return this.ledger.listByPrefix(prefix, options);
	}

	async installReaderFloor(cueDbPath?: string): Promise<void> {
		this.ledger.installReaderFloor(cueDbPath);
	}

	async verifyIntegrity(): Promise<CuePolicyIntegrityReport> {
		return this.ledger.verifyIntegrity();
	}

	async dispose(): Promise<void> {
		/* no open handles held across calls */
	}
}
