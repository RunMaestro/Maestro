import path from 'node:path';
import type { HostReceiptLedgerLimits } from './host-receipt-ledger';
import { WorkerRpcClient } from '../utils/worker-rpc';
/** Serialized, bounded host-private worker transport. No synchronous fallback. */
export class HostReceiptLedgerClient {
	private readonly rpc: WorkerRpcClient;
	constructor(
		baseDir: string,
		limits?: Partial<HostReceiptLedgerLimits>,
		script = path.join(__dirname, 'relay-ledger-worker.js'),
		workerOptions: Record<string, unknown> = {}
	) {
		this.rpc = new WorkerRpcClient({
			scriptPath: script,
			workerData: { ...workerOptions, baseDir, limits },
			maxPending: 128,
			idleTimeoutMs: 30_000,
			unrefWorker: true,
			createCapacityError: () => Error('Host receipt queue capacity reached'),
			createUnavailableError: () =>
				Error('Host receipt worker unavailable; execution state retained'),
			createClosedError: () => Error('Host receipt worker closed; execution state retained'),
		});
	}
	protected call<T>(method: string, ...args: unknown[]): Promise<T> {
		return this.rpc.call<T>(method, ...args);
	}
	async dispose(): Promise<void> {
		await this.rpc.dispose();
	}
}
