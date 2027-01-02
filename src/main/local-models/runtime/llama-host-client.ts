/**
 * The app side of the llama host process.
 *
 * Implements {@link LlamaTextHost} by forwarding each call to a utilityProcess
 * running `llama-host-entry.ts`, which holds the model. Why the model lives
 * there and not in the app's main process is written at the top of that file.
 *
 * The process exists only while a model is resident: the first `open` starts
 * it, and `unload` (an idle unload, a swap, a server takeover) ends it, which
 * is also the surest way to hand every byte of the model back to the system.
 * A host that dies on its own fails the call in flight with the stage it was
 * on, and the next call starts a fresh one.
 */

import * as path from 'path';
import { logger } from '../../utils/logger';
import {
	isLlamaHostResponse,
	type LlamaHostRequest,
	type LlamaHostResponse,
} from './llama-host-protocol';
import {
	LlamaSessionFailure,
	type LlamaFailureStage,
	type LlamaOpenRequest,
	type LlamaTextHost,
	type LlamaTurnReply,
	type LlamaTurnRequest,
} from './llama-text-session';

const LOG_CONTEXT = 'LocalModels';

/** How long an ended host may take to exit before the client stops waiting. */
const EXIT_WAIT_MS = 5_000;

/** The part of Electron's `UtilityProcess` the client uses. */
export interface LlamaHostProcess {
	postMessage(message: LlamaHostRequest): void;
	on(event: 'message', listener: (message: unknown) => void): unknown;
	on(event: 'exit', listener: (code: number) => void): unknown;
	kill(): boolean;
}

export interface LlamaHostClientOptions {
	/**
	 * Validate the llama runtime and return the specifier the host imports it
	 * by. A refusal it throws passes through untouched.
	 */
	prepareRuntime: () => Promise<string>;
	/** Injected in tests; production forks a utilityProcess. */
	spawn?: () => LlamaHostProcess;
}

interface PendingCall {
	stage: LlamaFailureStage;
	resolve: (response: LlamaHostResponse) => void;
	reject: (error: Error) => void;
}

/** Fork the llama host. Electron is required lazily: nothing else here needs it. */
export function spawnLlamaHostProcess(): LlamaHostProcess {
	const { utilityProcess } = require('electron') as typeof import('electron');
	return utilityProcess.fork(path.join(__dirname, 'llama-host-entry.js'), [], {
		serviceName: 'Maestro Local Model',
		// The llama runtime is downloaded at run time, so it is not signed with the
		// app. The plugin helper carries the library-validation exemption that the
		// main process already has.
		...(process.platform === 'darwin' ? { allowLoadingUnsignedLibraries: true } : {}),
	}) as unknown as LlamaHostProcess;
}

export class LlamaHostClient implements LlamaTextHost {
	private readonly prepareRuntime: () => Promise<string>;
	private readonly spawn: () => LlamaHostProcess;
	private proc: LlamaHostProcess | null = null;
	private exited: Promise<void> | null = null;
	private resident: string | null = null;
	private nextId = 1;
	private readonly pending = new Map<number, PendingCall>();

	constructor(options: LlamaHostClientOptions) {
		this.prepareRuntime = options.prepareRuntime;
		this.spawn = options.spawn ?? spawnLlamaHostProcess;
	}

	get loadedModelId(): string | null {
		return this.resident;
	}

	async open(request: LlamaOpenRequest): Promise<void> {
		// One resident model: the old host goes before the next model opens.
		await this.unload();
		const runtimeSpecifier = await this.prepareRuntime();
		try {
			await this.call({ type: 'open', runtimeSpecifier, ...request }, 'open');
		} catch (error) {
			// Whatever the host got partway through loading goes with it.
			await this.unload();
			throw error;
		}
		this.resident = request.modelId;
	}

	async growContext(contextTokens: number): Promise<void> {
		if (!this.resident) return;
		try {
			await this.call({ type: 'grow-context', contextTokens }, 'context');
		} catch (error) {
			// The host freed the model; the next call reloads it at the size it asks for.
			await this.unload();
			throw error;
		}
	}

	async turn(request: LlamaTurnRequest, signal?: AbortSignal): Promise<LlamaTurnReply> {
		// The id `call` assigns next, synchronously: the cancel names this turn.
		const id = this.nextId;
		const onAbort = () => this.post({ id, type: 'cancel' });
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			const response = await this.call({ type: 'turn', request }, 'turn');
			if (response.type !== 'reply') {
				throw new LlamaSessionFailure('turn', 'The llama host returned no reply.');
			}
			return response.reply;
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
	}

	/** End the host process, and with it the model. Never throws. */
	async unload(): Promise<void> {
		const proc = this.proc;
		const exited = this.exited;
		this.resident = null;
		if (!proc) return;
		this.proc = null;
		this.exited = null;
		this.failPending(new LlamaSessionFailure('turn', 'The llama host was stopped.'));
		try {
			proc.kill();
		} catch {
			/* already gone */
		}
		await waitAtMost(exited, EXIT_WAIT_MS);
	}

	// -- Internals -----------------------------------------------------------

	private ensureProcess(): LlamaHostProcess {
		if (this.proc) return this.proc;
		const proc = this.spawn();
		this.proc = proc;
		this.exited = new Promise<void>((resolve) => {
			proc.on('exit', (code: number) => {
				resolve();
				// A host this client already ended was settled by `unload`.
				if (this.proc !== proc) return;
				this.proc = null;
				this.exited = null;
				this.resident = null;
				logger.warn(`llama host process exited unexpectedly (code ${code})`, LOG_CONTEXT);
				this.failPending(null, `The llama host process stopped (exit code ${code}).`);
			});
		});
		proc.on('message', (message: unknown) => {
			if (this.proc !== proc || !isLlamaHostResponse(message)) return;
			const call = this.pending.get(message.id);
			if (!call) return;
			this.pending.delete(message.id);
			if (message.type === 'failed') {
				call.reject(
					new LlamaSessionFailure(message.failure.stage, message.failure.message, {
						...(message.failure.contextTokens !== undefined
							? { contextTokens: message.failure.contextTokens }
							: {}),
					})
				);
			} else {
				call.resolve(message);
			}
		});
		return proc;
	}

	private call(
		request: DistributiveOmit<Exclude<LlamaHostRequest, { type: 'cancel' }>, 'id'>,
		stage: LlamaFailureStage
	): Promise<LlamaHostResponse> {
		const proc = this.ensureProcess();
		const id = this.nextId++;
		return new Promise<LlamaHostResponse>((resolve, reject) => {
			this.pending.set(id, { stage, resolve, reject });
			try {
				proc.postMessage({ ...request, id } as LlamaHostRequest);
			} catch (error) {
				this.pending.delete(id);
				reject(new LlamaSessionFailure(stage, (error as Error).message, { cause: error }));
			}
		});
	}

	private post(message: LlamaHostRequest): void {
		try {
			this.proc?.postMessage(message);
		} catch {
			/* the host is gone; its exit fails the call */
		}
	}

	/**
	 * Fail every call in flight. With `error`, each gets it as is; without, each
	 * gets `message` under the stage it was on, so a host that died mid-open
	 * reads as a model that would not open.
	 */
	private failPending(error: Error | null, message = ''): void {
		for (const call of this.pending.values()) {
			call.reject(error ?? new LlamaSessionFailure(call.stage, message));
		}
		this.pending.clear();
	}
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

async function waitAtMost(promise: Promise<void> | null, ms: number): Promise<void> {
	if (!promise) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		promise,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, ms);
			timer.unref?.();
		}),
	]);
	if (timer) clearTimeout(timer);
}
