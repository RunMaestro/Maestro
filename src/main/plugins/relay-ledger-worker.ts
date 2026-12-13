/** No Electron imports: filesystem, SQLite, hashing and native receipt checkpoints stay off main. */
import { workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { RelayLedger } from './relay-ledger';
import { createKeyringAnchor } from '../utils/keyring-anchor';
import { serveWorkerRpc } from '../utils/worker-rpc';
const ledger = new RelayLedger(
	workerData.baseDir,
	createKeyringAnchor(
		'com.maestro.relay-receipts',
		createHash('sha256').update(path.resolve(workerData.baseDir)).digest('hex')
	),
	workerData.limits
);
serveWorkerRpc({
	target: ledger,
	allowedMethods: [
		'get',
		'set',
		'reserveTurn',
		'finishTurn',
		'settleTurn',
		'mappingKeys',
		'assertProviderAvailable',
		'deletePending',
		'purgeMappings',
	] as const,
	missingParentMessage: 'Relay ledger worker requires a parent',
	createInvalidMethodError: () => Error('Invalid receipt operation'),
	fallbackErrorMessage: 'Relay receipts unavailable',
});
