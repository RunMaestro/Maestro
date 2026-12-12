/**
 * Dedicated worker-thread wrapper for `CuePolicyReceiptLedger` (`PM-01`).
 *
 * Keeps SQLite + OS keyring I/O off the main thread and enforces a strict
 * 8-method allowlist with zero coupling to plugin receipt workers.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
	CUE_POLICY_KEYRING_SERVICE,
	CuePolicyError,
	CuePolicyReceiptLedger,
	type CuePolicyReceiptLedgerLimits,
} from './cue-policy-receipt-ledger';
import { createKeyringAnchor } from '../../utils/keyring-anchor';

interface WorkerConfig {
	baseDir: string;
	cueDbPath?: string;
	policyKeyFilePath?: string;
	allowLocalFileFallback?: boolean;
	limits?: Partial<CuePolicyReceiptLedgerLimits>;
}

const port = parentPort;
if (!port) {
	throw new Error('Cue policy receipt worker requires a parent');
}

const config = workerData as WorkerConfig;
const account = createHash('sha256').update(path.resolve(config.baseDir)).digest('hex');

const ledger = new CuePolicyReceiptLedger({
	baseDir: config.baseDir,
	cueDbPath: config.cueDbPath,
	keyringAnchor: createKeyringAnchor(CUE_POLICY_KEYRING_SERVICE, account),
	policyKeyFilePath: config.policyKeyFilePath,
	allowLocalFileFallback: config.allowLocalFileFallback,
	limits: config.limits,
});

export const CUE_POLICY_WORKER_ALLOWED_METHODS = [
	'anchorInfo',
	'putWaiver',
	'getWaiver',
	'casWaiver',
	'appendAudit',
	'listByPrefix',
	'installReaderFloor',
	'verifyIntegrity',
] as const;

type AllowedMethod = (typeof CUE_POLICY_WORKER_ALLOWED_METHODS)[number];

port.on('message', (request: { id: number; method: string; args: unknown[] }) => {
	try {
		if (!CUE_POLICY_WORKER_ALLOWED_METHODS.includes(request.method as AllowedMethod)) {
			throw new CuePolicyError(
				'CUE_SAFETY_FLOOR_VIOLATION',
				'Invalid Cue policy receipt operation'
			);
		}
		const fn = ledger[request.method as AllowedMethod] as (...args: unknown[]) => unknown;
		const value = fn.apply(ledger, request.args);
		port.postMessage({ id: request.id, value });
	} catch (error) {
		if (error instanceof CuePolicyError) {
			port.postMessage({
				id: request.id,
				error: error.message,
				errorCode: error.code,
			});
			return;
		}
		port.postMessage({
			id: request.id,
			error: error instanceof Error ? error.message : 'Cue policy receipts unavailable',
		});
	}
});
