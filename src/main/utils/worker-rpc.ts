/**
 * Shared Node worker-thread JSON-RPC transport (client + worker server).
 * Strictly Electron-free so worker entries remain safe in packaged Node workers.
 */
import { parentPort, type Worker } from 'node:worker_threads';
import { startWorkerThread } from './worker-isolation';

export interface WorkerRpcRequest {
	id: number;
	method: string;
	args: unknown[];
}

export interface WorkerRpcResponse {
	id: number;
	value?: unknown;
	error?: string;
	errorCode?: string;
}

export interface WorkerRpcClientOptions {
	scriptPath: string;
	workerData: Record<string, unknown> | (() => Record<string, unknown>);
	maxPending?: number;
	idleTimeoutMs?: number;
	requestTimeoutMs?: number;
	unrefWorker?: boolean;
	createCapacityError?: () => Error;
	createUnavailableError?: (reason?: unknown, exitCode?: number) => Error;
	createClosedError?: () => Error;
	createTimeoutError?: () => Error;
	deserializeError?: (message: string, errorCode?: string) => Error;
}

interface PendingRpcCall {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer?: ReturnType<typeof setTimeout>;
}

/** Lazy, bounded worker-thread RPC client with optional idle shutdown and timeouts. */
export class WorkerRpcClient {
	private worker?: Worker;
	private seq = 0;
	private readonly pending = new Map<number, PendingRpcCall>();
	private idleTimer?: ReturnType<typeof setTimeout>;

	constructor(private readonly options: WorkerRpcClientOptions) {}

	isRunning(): boolean {
		return this.worker !== undefined;
	}

	notify(message: unknown): void {
		this.worker?.postMessage(message);
	}

	call<T>(method: string, ...args: unknown[]): Promise<T> {
		if (this.options.maxPending !== undefined && this.pending.size >= this.options.maxPending) {
			return Promise.reject(
				this.options.createCapacityError?.() ?? new Error('Worker RPC queue capacity reached')
			);
		}
		this.clearIdleTimer();
		const worker = this.ensureWorker();
		const id = ++this.seq;
		return new Promise<T>((resolve, reject) => {
			const timer =
				this.options.requestTimeoutMs !== undefined
					? setTimeout(() => {
							this.pending.delete(id);
							reject(
								this.options.createTimeoutError?.() ?? new Error('Worker RPC operation timed out')
							);
						}, this.options.requestTimeoutMs)
					: undefined;
			this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
			try {
				worker.postMessage({ id, method, args } satisfies WorkerRpcRequest);
			} catch (error) {
				if (timer) clearTimeout(timer);
				this.pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	async dispose(): Promise<void> {
		this.clearIdleTimer();
		const worker = this.worker;
		this.worker = undefined;
		this.rejectAllPending(
			this.options.createClosedError?.() ?? new Error('Worker RPC client closed')
		);
		await worker?.terminate();
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}

	private ensureWorker(): Worker {
		if (this.worker) return this.worker;
		const workerData =
			typeof this.options.workerData === 'function'
				? this.options.workerData()
				: this.options.workerData;
		const worker = startWorkerThread(this.options.scriptPath, { workerData });
		this.worker = worker;

		const failAll = (reason?: unknown, exitCode?: number) => {
			if (this.worker !== worker) return;
			this.clearIdleTimer();
			this.worker = undefined;
			const error =
				this.options.createUnavailableError?.(reason, exitCode) ??
				(reason instanceof Error
					? reason
					: new Error(
							exitCode !== undefined ? `Worker exited with code ${exitCode}` : 'Worker unavailable'
						));
			this.rejectAllPending(error);
		};

		worker.on('error', (error) => failAll(error));
		worker.on('exit', (code) => failAll(undefined, code));
		worker.on('message', (response: WorkerRpcResponse) => {
			const item = this.pending.get(response.id);
			if (!item) return;
			if (item.timer) clearTimeout(item.timer);
			this.pending.delete(response.id);
			if (response.error !== undefined) {
				item.reject(
					this.options.deserializeError?.(response.error, response.errorCode) ??
						new Error(response.error)
				);
			} else {
				item.resolve(response.value);
			}
			if (this.pending.size === 0 && this.options.idleTimeoutMs !== undefined) {
				this.idleTimer = setTimeout(() => {
					if (this.worker === worker) {
						this.worker = undefined;
						void worker.terminate();
					}
				}, this.options.idleTimeoutMs).unref();
			}
		});
		if (this.options.unrefWorker) worker.unref();
		return worker;
	}

	private rejectAllPending(error: Error): void {
		for (const item of this.pending.values()) {
			if (item.timer) clearTimeout(item.timer);
			item.reject(error);
		}
		this.pending.clear();
	}
}

export interface ServeWorkerRpcBaseOptions {
	requireParent?: boolean;
	missingParentMessage?: string;
	serialize?: boolean;
	onNotification?: (message: unknown) => void;
	serializeError?: (error: unknown) => { error: string; errorCode?: string };
	fallbackErrorMessage?: string;
}

export type ServeWorkerRpcOptions<T extends object> = ServeWorkerRpcBaseOptions &
	(
		| {
				target: T;
				allowedMethods: readonly (keyof T & string)[];
				createInvalidMethodError?: (method: string) => Error;
				dispatch?: never;
		  }
		| {
				dispatch: (method: string, args: unknown[]) => unknown | Promise<unknown>;
				target?: never;
				allowedMethods?: never;
				createInvalidMethodError?: never;
		  }
	);

function isWorkerRpcRequest(message: unknown): message is WorkerRpcRequest {
	return (
		typeof message === 'object' &&
		message !== null &&
		typeof (message as WorkerRpcRequest).id === 'number' &&
		typeof (message as WorkerRpcRequest).method === 'string' &&
		Array.isArray((message as WorkerRpcRequest).args)
	);
}

/** Attach an allowlisted RPC message listener to `parentPort` inside a worker thread. */
export function serveWorkerRpc<T extends object>(options: ServeWorkerRpcOptions<T>): void {
	const port = parentPort;
	if (!port) {
		if (options.requireParent === false) return;
		throw new Error(options.missingParentMessage ?? 'Worker requires a parent');
	}

	const invoke = (request: WorkerRpcRequest): unknown | Promise<unknown> => {
		if ('dispatch' in options && options.dispatch)
			return options.dispatch(request.method, request.args);
		if (!options.allowedMethods.includes(request.method as keyof T & string)) {
			throw (
				options.createInvalidMethodError?.(request.method) ??
				new Error('Invalid worker RPC operation')
			);
		}
		const fn = options.target[request.method as keyof T & string] as unknown as (
			...args: unknown[]
		) => unknown;
		return fn.apply(options.target, request.args);
	};

	const postError = (id: number, error: unknown) => {
		const serialized = options.serializeError
			? options.serializeError(error)
			: {
					error:
						error instanceof Error
							? error.message
							: (options.fallbackErrorMessage ?? String(error)),
				};
		port.postMessage({
			id,
			error: serialized.error,
			...(serialized.errorCode !== undefined ? { errorCode: serialized.errorCode } : {}),
		} satisfies WorkerRpcResponse);
	};

	let queue = Promise.resolve();
	port.on('message', (message: unknown) => {
		if (!isWorkerRpcRequest(message)) {
			options.onNotification?.(message);
			return;
		}
		const run = async () => {
			try {
				port.postMessage({
					id: message.id,
					value: await invoke(message),
				} satisfies WorkerRpcResponse);
			} catch (error) {
				postError(message.id, error);
			}
		};
		if (options.serialize) {
			queue = queue.then(run);
		} else {
			void run();
		}
	});
}
