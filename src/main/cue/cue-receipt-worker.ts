/** Receipt I/O, Merkle checks and native checkpoints stay off the main thread. */
import { workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { CueReceiptLedger } from './cue-receipt-ledger';
import { createKeyringAnchor } from '../utils/keyring-anchor';
import { serveWorkerRpc } from '../utils/worker-rpc';
const ledger = new CueReceiptLedger(
	workerData.baseDir,
	workerData.cueDbPath,
	createKeyringAnchor(
		'com.maestro.cue-receipts',
		createHash('sha256').update(path.resolve(workerData.baseDir)).digest('hex')
	),
	workerData.limits
);
serveWorkerRpc({
	target: ledger,
	allowedMethods: [
		'transitionState',
		'prepare',
		'ready',
		'read',
		'historical',
		'reserve',
		'dispatch',
		'accepted',
		'cancelPublish',
		'claim',
		'settle',
	] as const,
	missingParentMessage: 'Cue receipt worker requires a parent',
	createInvalidMethodError: () => Error('Invalid Cue receipt operation'),
	fallbackErrorMessage: 'Cue receipts unavailable',
});
